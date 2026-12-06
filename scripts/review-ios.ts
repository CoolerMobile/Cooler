import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { readReleaseNotes } from "./release-notes"

/**
 * sends an uploaded ios build to every testflight group and to app store review
 *
 * runs after scripts/submit-ios.ts uploaded the ipa and `eas metadata:push`
 * created the app store version with its what's new:
 *
 * 1. waits for processing, adds the build to every group without access to all
 *    builds and submits it for beta app review, with the what's new as what to test
 *    (internal groups with access to all builds get it on their own); groups the
 *    build is already in and a beta review already sent are skipped, so a build
 *    shipped for testing first can go to production
 * 2. validates the app store version, then submits it for review with this build
 *
 * auth is asc's own: the signed-in keychain profile locally, or ASC_KEY_ID,
 * ASC_ISSUER_ID and ASC_PRIVATE_KEY_B64 in ci
 *
 * --testflight-only stops after step 1, for testing releases
 *
 * usage: bun scripts/review-ios.ts <path/to/app.ipa> [--testflight-only] [--dry-run]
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

/**
 * runs a command and fails the review on errors
 *
 * @param command command and arguments
 * @param capture return stdout instead of streaming it
 *
 * @returns {string} captured stdout, or an empty string
 */
const run = (command: string[], capture = false): string => {
  const result = Bun.spawnSync(command, { cwd: root, stdout: capture ? "pipe" : "inherit", stderr: "inherit" })
  if (!result.success) fail(`Command failed: ${command.join(" ")}`)
  return capture ? (result.stdout?.toString() ?? "") : ""
}

const args = Bun.argv.slice(2)
const dryRun = args.includes("--dry-run")
const testflightOnly = args.includes("--testflight-only")
const input = args.find((arg) => !arg.startsWith("--"))
if (!input) fail("Usage: bun scripts/review-ios.ts <path/to/app.ipa> [--testflight-only] [--dry-run]")
const ipa = resolve(input!)
if (!existsSync(ipa)) fail(`No ipa at ${ipa}.`)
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
const readPlist = (key: string): string => {
  const plist = run(["sh", "-c", `unzip -p "$1" 'Payload/*.app/Info.plist' | plutil -extract "$2" raw -`, "sh", ipa, key], true).trim()
  if (!plist) fail(`No ${key} in ${ipa}.`)
  return plist
}

const version = readPlist("CFBundleShortVersionString")
const buildNumber = readPlist("CFBundleVersion")

// what to test reuses the reviewed what's new
const notes = readReleaseNotes()

type BetaGroup = { id: string; attributes: { name: string; hasAccessToAllBuilds?: boolean } }

const groups = (JSON.parse(run(["asc", "testflight", "groups", "list", "--app", appId!, "--output", "json"], true)).data ??
  []) as BetaGroup[]
const targetGroups = groups.filter((group) => !group.attributes.hasAccessToAllBuilds)

console.log(`Cooler ${version} (${buildNumber})`)
console.log(`TestFlight groups: ${groups.map((group) => group.attributes.name).join(", ") || "none"}`)

if (dryRun) {
  console.log(
    `Dry run: would add the build to ${targetGroups.map((group) => group.attributes.name).join(", ") || "no groups"} ` +
      "and submit it for beta app review, then submit the app store version for review."
  )
  run(["asc", "review", "submit", "--app", appId!, "--version", version, "--build-number", buildNumber, "--dry-run", "--output", "table"])
  process.exit(0)
}

type Build = {
  relationships?: {
    betaGroups?: { data?: { id: string }[] }
    betaAppReviewSubmission?: { data?: { id: string } | null }
  }
}

// a build shipped for testing first already has its groups and beta review
const [build] = (JSON.parse(
  run(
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
      "--include",
      "betaGroups,betaAppReviewSubmission",
      "--output",
      "json",
    ],
    true
  )
).data ?? []) as Build[]
const attached = new Set((build?.relationships?.betaGroups?.data ?? []).map(({ id }) => id))
const betaSubmitted = Boolean(build?.relationships?.betaAppReviewSubmission?.data)
const missingGroups = targetGroups.filter((group) => !attached.has(group.id))

if (targetGroups.length > 0 && missingGroups.length === 0) {
  console.log("The build is already in every TestFlight group.")
}

// testflight: processing, groups, beta app review
console.log("Waiting for processing, then sending the build to TestFlight testers...")
run([
  "asc",
  "publish",
  "testflight",
  "--app",
  appId!,
  // asc only takes --version with --ipa, the build number picks the build here
  "--build-number",
  buildNumber,
  "--wait",
  "--timeout",
  "60m",
  ...(missingGroups.length
    ? ["--group", missingGroups.map((group) => group.id).join(","), ...(betaSubmitted ? [] : ["--submit", "--confirm"])]
    : []),
  ...(notes ? ["--test-notes", notes, "--locale", "en-US"] : []),
  "--output",
  "table",
])

if (testflightOnly) {
  console.log(`Cooler ${version} (${buildNumber}) is in TestFlight.`)
  process.exit(0)
}

// app store: attach this build, gate on validation (which needs the build
// attached), then submit
console.log(`Attaching build ${buildNumber} to App Store version ${version}...`)
run(["asc", "versions", "attach-build", "--app", appId!, "--version", version, "--build-number", buildNumber, "--output", "table"])

console.log(`Validating App Store version ${version}...`)
run(["asc", "validate", "--app", appId!, "--version", version, "--platform", "IOS", "--ipa", ipa, "--output", "table"])

console.log(`Submitting App Store version ${version} for review...`)
run(["asc", "review", "submit", "--app", appId!, "--version", version, "--build-number", buildNumber, "--wait", "--confirm", "--output", "table"])

console.log(`Cooler ${version} (${buildNumber}) is in TestFlight and submitted for App Store review.`)

// store.config.json sets manual releases, so an approved version waits for us
console.log(
  "Once Apple approves it, release it in App Store Connect, or with " +
    `\`asc versions release --version-id "$(asc versions list --app ${appId} --version ${version} --output json | jq -r '.data[0].id')" --confirm\`.`
)
