import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { readReleaseNotes } from "./release-notes"

/**
 * google play through fastlane supply
 *
 * metadata/android/<locale>/ holds the listing in supply's layout (title.txt,
 * short_description.txt, full_description.txt, images/); the release notes are
 * the reviewed what's new from store.config.json, written as the changelog of
 * every release
 *
 * auth is the play service account key, from GOOGLE_PLAY_SERVICE_ACCOUNT (a path)
 * or GOOGLE_PLAY_SERVICE_ACCOUNT_JSON (the json itself, for ci), falling back to
 * ~/.config/cooler/play-service-account.json
 *
 * an app that was never published only accepts draft releases, so uploads and
 * promotions fall back to drafts there and the rollout is finished in play console
 *
 * usage:
 *   bun scripts/play.ts check                        key, fastlane and listing limits
 *   bun scripts/play.ts upload <aab> [--listing]     bundle to internal testing, with notes
 *   bun scripts/play.ts promote [--to production]    newest internal release to a track
 *   bun scripts/play.ts listing                      listing and images only
 *   bun scripts/play.ts version-codes [--track t]    version codes released on a track
 *   every command but check and version-codes takes --dry-run, which validates with google and commits nothing
 */

const root = join(import.meta.dir, "..")
const metadata = join(root, "metadata", "android")

// play's limits for the listing and the release notes
const limits = { "title.txt": 30, "short_description.txt": 80, "full_description.txt": 4000 }
const releaseNotesLimit = 500

export type ReleaseStatus = "completed" | "draft"

/** a failed play step */
export class PlayError extends Error {}

/** a failed fastlane run, its message is the output fastlane already printed */
class FastlaneError extends PlayError {}

/**
 * finds the play service account key
 *
 * @returns {{ path?: string; data?: string } | undefined} key file or inline json, when there is one
 */
const findKey = (): { path?: string; data?: string } | undefined => {
  // inline json wins, so an unused stale path never blocks it
  const data = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON
  if (data) return { data }
  const path = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT ?? join(homedir(), ".config", "cooler", "play-service-account.json")
  return existsSync(path) ? { path } : undefined
}

/**
 * checks whether play can be reached from here: a key and fastlane
 *
 * @returns {boolean} true when supply can run
 */
export const playAvailable = (): boolean => Boolean(findKey()) && Boolean(Bun.which("fastlane"))

/**
 * reads the android package from app.json, the one eas builds
 *
 * @returns {string} package name
 */
const packageName = (): string => {
  const app = JSON.parse(readFileSync(join(root, "app.json"), "utf8"))
  const name: string | undefined = app.expo?.android?.package
  if (!name) throw new PlayError("No android.package in app.json.")
  return name
}

/**
 * builds the environment fastlane runs with: the key, and no update checks,
 * analytics or prompts
 *
 * @returns {Record<string, string>} environment
 */
const fastlaneEnv = (): Record<string, string> => {
  const key = findKey()
  if (!key) {
    throw new PlayError(
      "No Play service account key. Set GOOGLE_PLAY_SERVICE_ACCOUNT to its path, GOOGLE_PLAY_SERVICE_ACCOUNT_JSON " +
        "to its contents, or put it at ~/.config/cooler/play-service-account.json."
    )
  }
  if (!Bun.which("fastlane")) throw new PlayError("fastlane is not installed. Install it with `brew install fastlane`.")

  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    FASTLANE_SKIP_UPDATE_CHECK: "1",
    FASTLANE_HIDE_TIMESTAMP: "1",
    FASTLANE_OPT_OUT_USAGE: "1",
    FASTLANE_DISABLE_COLORS: "1",
    CI: process.env.CI ?? "1",
    LC_ALL: "en_US.UTF-8",
    LANG: "en_US.UTF-8",
  }
  delete env.SUPPLY_JSON_KEY
  delete env.SUPPLY_JSON_KEY_DATA
  if (key.data) env.SUPPLY_JSON_KEY_DATA = key.data
  else env.SUPPLY_JSON_KEY = key.path!
  return env
}

/**
 * runs a fastlane command, streaming its output and keeping a copy
 *
 * @param args fastlane arguments
 *
 * @returns {Promise<string>} the combined output
 */
const fastlane = async (args: string[]): Promise<string> => {
  const child = Bun.spawn(["fastlane", ...args], { cwd: root, env: fastlaneEnv(), stdout: "pipe", stderr: "pipe" })

  let output = ""
  const tee = async (stream: ReadableStream<Uint8Array>, sink: NodeJS.WriteStream) => {
    const decoder = new TextDecoder()
    for await (const chunk of stream) {
      const text = decoder.decode(chunk, { stream: true })
      output += text
      sink.write(text)
    }
  }
  await Promise.all([tee(child.stdout, process.stdout), tee(child.stderr, process.stderr)])

  if ((await child.exited) !== 0) throw new FastlaneError(output)
  return output
}

/**
 * runs supply against the app
 *
 * @param args supply arguments
 * @param dryRun validate with google instead of committing
 *
 * @returns {Promise<string>} the output
 */
const supply = (args: string[], dryRun: boolean): Promise<string> =>
  fastlane(["supply", "--package_name", packageName(), "--timeout", "600", ...args, ...(dryRun ? ["--validate_only", "true"] : [])])

/**
 * matches google's refusal of a non-draft release on a never published app
 *
 * @param error failed play step
 *
 * @returns {boolean} true when only drafts are accepted
 */
const draftOnly = (error: unknown): boolean => error instanceof PlayError && /draft app/i.test(error.message)

/**
 * copies the listing to a temporary folder and writes the release notes as the
 * default changelog of every locale, so the repo never holds per release files
 *
 * @returns {{ path: string; cleanup: () => void }} metadata folder for supply
 */
const stageMetadata = (): { path: string; cleanup: () => void } => {
  const path = mkdtempSync(join(tmpdir(), "cooler-play-"))

  // supply treats every folder as a language, so only real locales are copied
  // (a stray empty folder, which git never shows, is enough to fail the upload)
  const locales = localesIn(metadata)
  for (const locale of locales) cpSync(join(metadata, locale), join(path, locale), { recursive: true })

  const notes = readReleaseNotes(releaseNotesLimit)
  if (notes) {
    for (const locale of locales) {
      mkdirSync(join(path, locale, "changelogs"), { recursive: true })
      writeFileSync(join(path, locale, "changelogs", "default.txt"), notes)
    }
  }
  return { path, cleanup: () => rmSync(path, { recursive: true, force: true }) }
}

/**
 * lists the locale folders of a metadata tree
 *
 * @param path metadata root
 *
 * @returns {string[]} locales
 */
const localesIn = (path: string): string[] =>
  Array.from(new Bun.Glob("*/title.txt").scanSync({ cwd: path })).map((file) => file.split("/")[0])

/**
 * checks the listing text against play's limits
 */
const checkListing = () => {
  const locales = localesIn(metadata)
  if (!locales.length) throw new PlayError("No listing in metadata/android/<locale>/title.txt.")
  for (const locale of locales) {
    for (const [file, max] of Object.entries(limits)) {
      const text = readFileSync(join(metadata, locale, file), "utf8").trim()
      if (!text) throw new PlayError(`metadata/android/${locale}/${file} is empty.`)
      if (text.length > max) throw new PlayError(`metadata/android/${locale}/${file} is ${text.length} characters, max ${max}.`)
    }
  }
}

/**
 * checks everything a release needs before anything is built: fastlane, the key
 * (signed in against google) and the listing limits
 */
export const check = async () => {
  checkListing()
  const key = findKey()
  await fastlane([
    "run",
    "validate_play_store_json_key",
    ...(key?.data ? [`json_key_data:${key.data}`] : [`json_key:${key?.path ?? ""}`]),
  ])
}

/**
 * lists the version codes released on a track, quietly
 *
 * @param track play track
 *
 * @returns {Promise<number[]>} version codes
 */
export const versionCodes = async (track = "internal"): Promise<number[]> => {
  const key = findKey()
  const child = Bun.spawn(
    [
      "fastlane",
      "run",
      "google_play_track_version_codes",
      `package_name:${packageName()}`,
      `track:${track}`,
      ...(key?.data ? [`json_key_data:${key.data}`] : [`json_key:${key?.path ?? ""}`]),
    ],
    { cwd: root, env: fastlaneEnv(), stdout: "pipe", stderr: "pipe" }
  )
  const output = await new Response(child.stdout).text()

  if ((await child.exited) !== 0) throw new PlayError(`Could not read the ${track} track version codes:\n${output}`)

  // fastlane prints the action's return value as "Result: [12, 15]"
  const result = /Result: \[([^\]]*)\]/.exec(output)?.[1] ?? ""

  return result
    .split(",")
    .map((code) => Number(code.trim()))
    .filter((code) => Number.isInteger(code) && code > 0)
}

/**
 * the newest version code on a track, the bundle the last upload added
 *
 * a track keeps older releases (internal still holds the one production got), so
 * supply has to be told which release a listing or promotion is about
 *
 * @param track play track
 *
 * @returns {Promise<number>} version code
 */
export const newestVersionCode = async (track = "internal"): Promise<number> => {
  const codes = await versionCodes(track)
  if (!codes.length)
    throw new PlayError(`No release on the ${track} track. Upload one first with scripts/submit-android.ts.`)
  return Math.max(...codes)
}

// the listing, images and screenshots stay untouched
const skipListing = [
  "--skip_upload_metadata",
  "true",
  "--skip_upload_images",
  "true",
  "--skip_upload_screenshots",
  "true",
]

/**
 * uploads a bundle to internal testing with the release notes, rolled out, or as
 * a draft while the app was never published
 *
 * @param aab app bundle path
 * @param options listing also pushes the listing and images, dryRun validates only
 *
 * @returns {Promise<ReleaseStatus>} the status the release got
 */
export const upload = async (aab: string, options: { listing?: boolean; dryRun?: boolean } = {}): Promise<ReleaseStatus> => {
  const bundle = resolve(aab)
  if (!existsSync(bundle)) throw new PlayError(`No app bundle at ${bundle}.`)
  if (options.listing) checkListing()

  const version = JSON.parse(readFileSync(join(root, "app.json"), "utf8")).expo.version as string
  const staged = stageMetadata()
  const attempt = (status: ReleaseStatus) =>
    supply(
      [
        "--aab",
        bundle,
        "--track",
        "internal",
        "--release_status",
        status,
        "--version_name",
        version,
        "--metadata_path",
        staged.path,
        "--ack_bundle_installation_warning",
        "true",
        ...(options.listing ? ["--sync_image_upload", "true"] : skipListing),
      ],
      Boolean(options.dryRun)
    )

  try {
    try {
      await attempt("completed")
      return "completed"
    } catch (error) {
      if (!draftOnly(error)) throw error
      console.log("Google Play only accepts drafts until the app is published, retrying as a draft.")
      await attempt("draft")
      return "draft"
    }
  } finally {
    staged.cleanup()
  }
}

/**
 * promotes the newest internal release to another track, keeping its release
 * notes; production changes go to google review
 *
 * @param to target track
 * @param options dryRun validates only
 *
 * @returns {Promise<ReleaseStatus>} the status the promoted release got
 */
export const promote = async (to = "production", options: { dryRun?: boolean } = {}): Promise<ReleaseStatus> => {
  // picked by version code, the internal track also keeps older releases, rolled out or drafts
  const versionCode = await newestVersionCode("internal")

  // the status the promoted release gets
  const attempt = (status: ReleaseStatus) =>
    supply(
      [
        "--track",
        "internal",
        "--version_code",
        String(versionCode),
        "--track_promote_to",
        to,
        "--track_promote_release_status",
        status,
        "--skip_upload_changelogs",
        "true",
        ...skipListing,
      ],
      Boolean(options.dryRun)
    )

  try {
    await attempt("completed")
    return "completed"
  } catch (error) {
    if (!draftOnly(error)) throw error
    // a never published app takes the promotion only as a draft
    console.log("Google Play only accepts drafts until the app is published, promoting as a draft.")
    await attempt("draft")
    return "draft"
  }
}

/**
 * pushes the listing and images only; supply needs a release on the internal
 * track for this, so it works once the first bundle was uploaded
 *
 * @param options dryRun validates only
 */
export const listing = async (options: { dryRun?: boolean } = {}) => {
  checkListing()
  // supply attaches the listing to one release, the track keeps older ones too
  const versionCode = await newestVersionCode("internal")
  const staged = stageMetadata()
  try {
    await supply(
      [
        "--track",
        "internal",
        "--version_code",
        String(versionCode),
        "--metadata_path",
        staged.path,
        "--skip_upload_aab",
        "true",
        "--skip_upload_apk",
        "true",
        "--skip_upload_changelogs",
        "true",
        "--sync_image_upload",
        "true",
      ],
      Boolean(options.dryRun)
    )
  } finally {
    staged.cleanup()
  }
}

/** the console steps a never published app needs after a draft release */
export const draftSteps = [
  "Cooler has never been published, so Google Play only accepted drafts. Finish it in Play Console:",
  "  1. Test and release > Internal testing: add testers, then roll out the draft.",
  "  2. Test and release > Production: set countries/regions, then review and roll out the draft.",
  "  3. Publishing overview: Send changes for review.",
  "Later releases go out without these steps.",
].join("\n")

if (import.meta.main) {
  const [command, ...rest] = Bun.argv.slice(2)
  const dryRun = rest.includes("--dry-run")
  const usage = "Usage: bun scripts/play.ts check | upload <aab> [--listing] | promote [--to <track>] | version-codes [--track <track>] | listing   [--dry-run]"

  try {
    if (command === "check") {
      await check()
      console.log("Google Play is ready: key signs in, listing is within limits.")
    } else if (command === "upload") {
      const aab = rest.find((arg) => !arg.startsWith("--"))
      if (!aab) throw new PlayError(usage)
      const status = await upload(aab, { listing: rest.includes("--listing"), dryRun })
      console.log(`${dryRun ? "Dry run: " : ""}Uploaded to internal testing (${status}).`)
      if (status === "draft" && !dryRun) console.log(draftSteps)
    } else if (command === "promote") {
      const toIndex = rest.indexOf("--to")
      const to = toIndex >= 0 ? rest[toIndex + 1] : "production"
      const status = await promote(to, { dryRun })
      console.log(`${dryRun ? "Dry run: " : ""}Promoted the internal release to ${to} (${status}).`)
      if (status === "draft" && !dryRun) console.log(draftSteps)
    } else if (command === "version-codes") {
      const trackIndex = rest.indexOf("--track")
      console.log(JSON.stringify(await versionCodes(trackIndex >= 0 ? rest[trackIndex + 1] : "internal")))
    } else if (command === "listing") {
      await listing({ dryRun })
      console.log(`${dryRun ? "Dry run: the listing is valid." : "Store listing synced to Google Play."}`)
    } else {
      throw new PlayError(usage)
    }
  } catch (error) {
    // fastlane already printed its own output
    if (!(error instanceof FastlaneError)) console.error((error as Error).message)
    console.error(`Google Play ${command ?? ""} failed.`)
    process.exit(1)
  }
}
