import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { draftSteps, PlayError, playAvailable, upload } from "./play"

/**
 * uploads an android app bundle to google play internal testing
 *
 * the one submission step for every release, whether the aab was built locally
 * or on eas
 *
 * with a play service account key and fastlane (always the case locally), it
 * goes through fastlane supply (scripts/play.ts): rolled out on internal testing
 * with the reviewed release notes, or a draft while the app was never published,
 * plus the listing and images with --listing
 *
 * without them (ci without the GOOGLE_PLAY_SERVICE_ACCOUNT_JSON secret) it falls
 * back to eas submit, which uses the key stored on expo and the track and status
 * from submit.production.android in eas.json, without release notes or listing
 *
 * usage: bun scripts/submit-android.ts <path/to/app.aab> [--listing]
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

const args = Bun.argv.slice(2)
const input = args.find((arg) => !arg.startsWith("--"))
const withListing = args.includes("--listing")
if (!input) fail("Usage: bun scripts/submit-android.ts <path/to/app.aab> [--listing]")

// resolved against the caller's directory, the tools run from the repo root
const aab = resolve(input!)
if (!existsSync(aab)) fail(`No app bundle at ${aab}.`)
if (!aab.endsWith(".aab")) fail(`Google Play only accepts app bundles (.aab), got ${aab}.`)

if (playAvailable()) {
  try {
    const status = await upload(aab, { listing: withListing })
    console.log(
      `Uploaded to Google Play internal testing (${status === "draft" ? "draft" : "rolled out"}), with release notes` +
        `${withListing ? ", listing and images" : ""}.`
    )
    if (status === "draft") console.log(draftSteps)
  } catch (error) {
    if (!(error instanceof PlayError)) throw error
    fail(`Uploading ${aab} to Google Play failed.`)
  }
  process.exit(0)
}

// no play key or fastlane here: eas submit with the key stored on expo
console.warn(
  "No Play service account key or fastlane here, uploading with eas submit instead. " +
    `The release gets no release notes${withListing ? " and the listing is not pushed" : ""}.`
)

const eas = JSON.parse(readFileSync(join(root, "eas.json"), "utf8"))
const track: string | undefined = eas.submit?.production?.android?.track
if (!track) fail("No Google Play track at submit.production.android.track in eas.json.")

// prefer an installed eas, fall back to the latest one through bunx
const eascli = Bun.which("eas") ? ["eas"] : ["bunx", "eas-cli@latest"]

const submit = Bun.spawnSync(
  [...eascli, "submit", "--platform", "android", "--profile", "production", "--path", aab, "--non-interactive", "--wait"],
  { cwd: root, stdout: "inherit", stderr: "inherit" }
)
if (!submit.success) fail(`Uploading ${aab} to Google Play failed.`)

console.log(`Uploaded to Google Play on the ${track} track. Finish or promote the release in Play Console.`)
