import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { hasServiceAccount } from "./play-api"
import { readReleaseNotes } from "./release-notes"

/**
 * uploads an android app bundle to google play
 *
 * the one submission step for every release, whether the aab was built locally
 * or on eas; it goes through eas submit, which authenticates with the google
 * service account key assigned to the app on expo
 *
 * the track and release status come from submit.production.android in eas.json;
 * the release notes in store.config.json are added afterwards through the play
 * api (scripts/play-release.ts --notes-only), keeping the release status
 *
 * auth is eas's own: the signed-in eas account locally, or EXPO_TOKEN in ci
 *
 * usage: bun scripts/submit-android.ts <path/to/app.aab> [extra eas submit flags]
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

const [input, ...extra] = Bun.argv.slice(2)
if (!input) fail("Usage: bun scripts/submit-android.ts <path/to/app.aab> [eas submit flags]")

// resolved against the caller's directory, eas runs from the repo root
const aab = resolve(input!)
if (!existsSync(aab)) fail(`No app bundle at ${aab}.`)
if (!aab.endsWith(".aab")) fail(`Google Play only accepts app bundles (.aab), got ${aab}.`)

// the play track the eas submit profile targets
const eas = JSON.parse(readFileSync(join(root, "eas.json"), "utf8"))
const track: string | undefined = eas.submit?.production?.android?.track
if (!track) fail("No Google Play track at submit.production.android.track in eas.json.")

// prefer an installed eas, fall back to the latest one through bunx
const eascli = Bun.which("eas") ? ["eas"] : ["bunx", "eas-cli@latest"]

const upload = Bun.spawnSync(
  [
    ...eascli,
    "submit",
    "--platform",
    "android",
    "--profile",
    "production",
    "--path",
    aab,
    "--non-interactive",
    "--wait",
    ...extra,
  ],
  { cwd: root, stdout: "inherit", stderr: "inherit" }
)
if (!upload.success) fail(`Uploading ${aab} to Google Play failed.`)

console.log(`Uploaded to Google Play on the ${track} track.`)

// eas submit can't set release notes, so the reviewed ones are added through the
// play api; without notes or a play key (ci has none yet) the upload still stands
if (!readReleaseNotes()) {
  console.warn("No release notes in store.config.json, the release has none.")
} else if (!hasServiceAccount()) {
  console.warn("No Play service account key here, so the release notes were not added. Add them in Play Console.")
} else {
  const notes = Bun.spawnSync(["bun", "scripts/play-release.ts", "--tracks", track!, "--notes-only"], {
    cwd: root,
    stdout: "inherit",
    stderr: "inherit",
  })
  if (!notes.success) fail("The bundle was uploaded, but adding its release notes failed.")
}

console.log("Finish or promote the release in Play Console.")
