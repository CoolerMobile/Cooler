import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { readReleaseNotes } from "./release-notes"

/**
 * uploads an ios build to app store connect for testflight
 *
 * the one submission step for every release, whether the ipa was built locally
 * or on eas; it talks to app store connect directly through asc, so it never
 * waits in a build service queue
 *
 * the release notes in store.config.json go along as the what to test
 *
 * auth is asc's own: the signed-in keychain profile locally, or ASC_KEY_ID,
 * ASC_ISSUER_ID and ASC_PRIVATE_KEY_B64 in ci
 *
 * usage: bun scripts/submit-ios.ts <path/to/app.ipa> [extra asc flags, e.g. --dry-run]
 */

const root = join(import.meta.dir, "..")

/**
 * stops with a message
 *
 * @param message what went wrong and how to fix it
 */
const fail = (message: string): never => {
  console.error(message)
  process.exit(1)
}

const [ipa, ...extra] = Bun.argv.slice(2)
if (!ipa || !existsSync(ipa)) fail("Usage: bun scripts/submit-ios.ts <path/to/app.ipa> [asc flags]")
if (!Bun.which("asc")) fail("asc is not installed. Install it with `brew install asc`.")

// the same app the eas submit profile targets
const eas = JSON.parse(readFileSync(join(root, "eas.json"), "utf8"))
const appId: string | undefined = eas.submit?.production?.ios?.ascAppId
if (!appId) fail("No App Store Connect app id at submit.production.ios.ascAppId in eas.json.")

/**
 * reads a key from the ipa's app info.plist
 *
 * @param key plist key
 *
 * @returns {string} value
 */
const readPlist = (key: string): string =>
  Bun.spawnSync(["sh", "-c", `unzip -p "$1" 'Payload/*.app/Info.plist' | plutil -extract "$2" raw -`, "sh", ipa!, key], {
    stdout: "pipe",
  })
    .stdout.toString()
    .trim()

const version = readPlist("CFBundleShortVersionString")
const buildNumber = readPlist("CFBundleVersion")

// a build shipped for testing first is already there when it goes to production
const existing = Bun.spawnSync(
  [
    "asc",
    "builds",
    "list",
    "--app",
    appId!,
    "--version",
    version,
    "--build-number",
    buildNumber,
    "--processing-state",
    "all",
    "--output",
    "json",
  ],
  { cwd: root, stdout: "pipe", stderr: "pipe" }
)
if (existing.success && (JSON.parse(existing.stdout.toString()).data ?? []).length > 0) {
  console.log(`Cooler ${version} (${buildNumber}) is already on App Store Connect, skipping the upload.`)
  process.exit(0)
}

// the reviewed release notes become the testflight what to test
const notes = readReleaseNotes()
if (!notes) console.warn("No release notes in store.config.json, uploading without What to Test.")

// watch briefly after the upload, so an immediate processing rejection fails the release
const upload = Bun.spawnSync(
  [
    "asc",
    "builds",
    "upload",
    "--app",
    appId!,
    "--ipa",
    ipa!,
    "--verify-timeout",
    "2m",
    ...(notes ? ["--test-notes", notes, "--locale", "en-US"] : []),
    "--output",
    "table",
    ...extra,
  ],
  { cwd: root, stdout: "inherit", stderr: "inherit" }
)
if (!upload.success) fail(`Uploading ${ipa} to App Store Connect failed.`)

console.log("Uploaded to App Store Connect. It appears in TestFlight once Apple finishes processing it.")
