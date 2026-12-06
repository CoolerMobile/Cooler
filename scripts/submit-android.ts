import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

/**
 * uploads an android app bundle to google play
 *
 * the one submission step for every release, whether the aab was built locally
 * or on eas; it goes through eas submit, which authenticates with the google
 * service account key assigned to the app on expo
 *
 * the track and release status come from submit.production.android in eas.json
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

const [aab, ...extra] = Bun.argv.slice(2)
if (!aab || !existsSync(aab)) fail("Usage: bun scripts/submit-android.ts <path/to/app.aab> [eas submit flags]")
if (!aab!.endsWith(".aab")) fail(`Google Play only accepts app bundles (.aab), got ${aab}.`)

// the play track the eas submit profile targets
const eas = JSON.parse(readFileSync(join(root, "eas.json"), "utf8"))
const track: string | undefined = eas.submit?.production?.android?.track
if (!track) fail("No Google Play track at submit.production.android.track in eas.json.")

/**
 * reads the version code from an app bundle's manifest
 *
 * the manifest is aapt2's protobuf xml, where an attribute holds its name
 * (field 2) followed by its raw value (field 3), so the bytes read as
 * 0x12 0x0b "versionCode" 0x1a <length> "<digits>"
 *
 * @param bundle aab path
 *
 * @returns {number | undefined} version code, when it can be read
 */
const bundleVersionCode = (bundle: string): number | undefined => {
  const manifest = Bun.spawnSync(["unzip", "-p", bundle, "base/manifest/AndroidManifest.xml"], { stdout: "pipe" })
  const match = /\x12\x0bversionCode\x1a[\x01-\x0a](\d+)/.exec(manifest.stdout.toString("latin1"))
  return match ? Number(match[1]) : undefined
}

// a bundle shipped for testing first is already on internal testing when it
// goes to production
const versionCode = bundleVersionCode(aab!)
if (versionCode !== undefined) {
  const released = Bun.spawnSync(["bun", "scripts/play.ts", "version-codes", "--track", track!], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  })
  if (released.success && (JSON.parse(released.stdout.toString()) as number[]).includes(versionCode)) {
    console.log(`Version code ${versionCode} is already on the Google Play ${track} track, skipping the upload.`)
    process.exit(0)
  }
}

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
    aab!,
    "--non-interactive",
    "--wait",
    ...extra,
  ],
  { cwd: root, stdout: "inherit", stderr: "inherit" }
)
if (!upload.success) fail(`Uploading ${aab} to Google Play failed.`)

console.log(`Uploaded to Google Play on the ${track} track. Finish or promote the release in Play Console.`)
