import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

/**
 * re-signs an ipa for app store distribution
 *
 * nightlies are ad hoc signed so testers can install them, which testflight
 * rejects. this swaps only the signature: the binary stays the tested one, the
 * app keeps its own entitlements and gains the app store ones (beta-reports-active)
 *
 * signs with the distribution identity in the login keychain, matched to its
 * apple certificate by fingerprint, and an app store profile per bundle id in
 * the ipa that includes that certificate, created through asc when missing
 *
 * auth is asc's own: the signed-in keychain profile
 *
 * usage: bun scripts/resign-ios.ts <path/to/adhoc.ipa> <path/to/output.ipa>
 */

type Certificate = {
  id: string
  attributes: { certificateType: string; certificateContent: string; expirationDate: string }
}

type Profile = {
  id: string
  attributes: { name: string; profileState: string }
  relationships?: {
    bundleId?: { data?: { id: string } }
    certificates?: { data?: { id: string }[] }
  }
}

/**
 * runs a command and returns its stdout
 *
 * @param command command and arguments
 *
 * @returns {string} stdout
 */
const run = (command: string[]): string => {
  const result = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe" })

  if (result.exitCode !== 0) {
    throw new Error(`${command.join(" ")} failed:\n${result.stderr.toString().trim()}`)
  }

  return result.stdout.toString()
}

/**
 * runs asc and parses its json output
 *
 * @param args asc arguments
 *
 * @returns {T} parsed output
 */
const asc = <T>(args: string[]): T => JSON.parse(run(["asc", ...args, "--output", "json"])) as T

/**
 * finds the distribution identity in the keychain and its apple certificate
 *
 * @returns {{ hash: string, name: string, certificateId: string }} identity
 */
const distributionIdentity = () => {
  const identities = [...run(["security", "find-identity", "-v", "-p", "codesigning"]).matchAll(/^\s*\d+\)\s+(\w+)\s+"([^"]+)"$/gm)]
    .map(([, hash, name]) => ({ hash, name }))
    .filter(({ name }) => /^(Apple|iPhone) Distribution:/.test(name))

  const certificates = asc<{ data: Certificate[] }>(["certificates", "list", "--paginate"]).data
    .filter(({ attributes }) => ["DISTRIBUTION", "IOS_DISTRIBUTION"].includes(attributes.certificateType))
    .sort((a, b) => b.attributes.expirationDate.localeCompare(a.attributes.expirationDate))

  // the newest certificate whose private key is in this keychain
  for (const certificate of certificates) {
    const hash = createHash("sha1")
      .update(Buffer.from(certificate.attributes.certificateContent, "base64"))
      .digest("hex")
      .toUpperCase()
    const identity = identities.find((candidate) => candidate.hash === hash)

    if (identity) {
      return { ...identity, certificateId: certificate.id }
    }
  }

  throw new Error(
    "No distribution certificate with its private key in the keychain. Create one in Xcode " +
      "(Settings > Accounts > Manage Certificates > Apple Distribution) and try again."
  )
}

/**
 * reads the bundle id of the app and of every extension in an ipa
 *
 * @param ipa ipa path
 *
 * @returns {string[]} bundle ids
 */
const bundleIds = (ipa: string): string[] =>
  run(["unzip", "-Z1", ipa])
    .split("\n")
    .filter((entry) => /^Payload\/[^/]+\.app\/(PlugIns\/[^/]+\.appex\/)?Info\.plist$/.test(entry))
    .map((entry) => {
      const plist = Bun.spawnSync(["unzip", "-p", ipa, entry], { stdout: "pipe" }).stdout
      const extracted = Bun.spawnSync(["plutil", "-extract", "CFBundleIdentifier", "raw", "-"], {
        stdin: plist,
        stdout: "pipe",
      })

      return extracted.stdout.toString().trim()
    })

/**
 * finds or creates an app store profile for a bundle id with the certificate,
 * then downloads it
 *
 * @param identifier bundle id
 * @param certificateId apple certificate id
 * @param directory where to save the profile
 *
 * @returns {string} profile path
 */
const appStoreProfile = (identifier: string, certificateId: string, directory: string): string => {
  const bundle = asc<{ data: { id: string; attributes: { identifier: string } }[] }>([
    "bundle-ids",
    "list",
    "--identifier",
    identifier,
    "--paginate",
  ]).data.find(({ attributes }) => attributes.identifier === identifier)

  if (!bundle) {
    throw new Error(`No App ID for ${identifier} on App Store Connect.`)
  }

  const existing = asc<{ data: Profile[] }>([
    "profiles",
    "list",
    "--profile-type",
    "IOS_APP_STORE",
    "--profile-state",
    "ACTIVE",
    "--include",
    "bundleId,certificates",
    "--paginate",
  ]).data.find(
    ({ relationships }) =>
      relationships?.bundleId?.data?.id === bundle.id &&
      relationships.certificates?.data?.some(({ id }) => id === certificateId)
  )

  const id =
    existing?.id ??
    asc<{ data: Profile }>([
      "profiles",
      "create",
      "--name",
      `Cooler App Store ${identifier}`,
      "--profile-type",
      "IOS_APP_STORE",
      "--bundle",
      bundle.id,
      "--certificate",
      certificateId,
    ]).data.id

  if (!existing) {
    console.log(`Created the App Store profile for ${identifier}.`)
  }

  const path = join(directory, `${identifier}.mobileprovision`)

  run(["asc", "profiles", "download", "--id", id, "--output", path])

  return path
}

/**
 * finds fastlane's resign script next to the installed fastlane
 *
 * @returns {string} resign.sh path
 */
const resignScript = (): string => {
  const fastlane = Bun.which("fastlane")

  if (!fastlane) {
    throw new Error("fastlane is not installed. Install it with `brew install fastlane`.")
  }

  // homebrew keeps the gems in libexec next to bin
  const prefix = dirname(dirname(realpathSync(fastlane)))
  const gems = join(prefix, "libexec", "gems")
  // fastlane-<version>, not companion gems such as fastlane-sirp
  const gem = existsSync(gems)
    ? readdirSync(gems)
        .filter((name) => /^fastlane-\d/.test(name))
        .sort()
        .at(-1)
    : undefined
  const script = gem ? join(gems, gem, "sigh", "lib", "assets", "resign.sh") : undefined

  if (!script || !existsSync(script)) {
    throw new Error(`Cannot find fastlane's resign.sh under ${prefix}.`)
  }

  return script
}

/**
 * re-signs an ipa for app store distribution
 *
 * @param input ad hoc ipa
 * @param output where to write the app store ipa
 */
export const resignForAppStore = (input: string, output: string) => {
  const source = resolve(input)
  const target = resolve(output)

  if (!existsSync(source)) {
    throw new Error(`No ipa at ${source}.`)
  }

  if (!Bun.which("asc")) {
    throw new Error("asc is not installed. Install it with `brew install asc`.")
  }

  const identity = distributionIdentity()
  const scratch = mkdtempSync(join(tmpdir(), "cooler-resign-"))

  try {
    const profiles = bundleIds(source).flatMap((identifier) => [
      "-p",
      `${identifier}=${appStoreProfile(identifier, identity.certificateId, scratch)}`,
    ])

    console.log(`Re-signing ${source} with "${identity.name}"...`)

    // resign.sh works in its current directory
    const result = Bun.spawnSync(
      ["bash", resignScript(), source, identity.hash, "--use-app-entitlements", ...profiles, target],
      { cwd: scratch, stdout: "pipe", stderr: "pipe" }
    )

    if (result.exitCode !== 0 || !existsSync(target)) {
      throw new Error(`Re-signing failed:\n${result.stdout.toString()}${result.stderr.toString()}`.trim())
    }

    // a strict deep check of the app inside the new ipa
    const unpacked = join(scratch, "verify")

    run(["unzip", "-q", target, "-d", unpacked])

    const app = readdirSync(join(unpacked, "Payload")).find((name) => name.endsWith(".app"))

    run(["codesign", "--verify", "--deep", "--strict", join(unpacked, "Payload", app ?? "")])
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }

  console.log(`Re-signed for the App Store: ${target}`)
}

if (import.meta.main) {
  const [input, output] = Bun.argv.slice(2)

  if (!input || !output) {
    console.error("Usage: bun scripts/resign-ios.ts <path/to/adhoc.ipa> <path/to/output.ipa>")
    process.exit(1)
  }

  try {
    resignForAppStore(input, output)
  } catch (error) {
    console.error((error as Error).message)
    process.exit(1)
  }
}
