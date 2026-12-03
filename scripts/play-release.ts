import { readFileSync } from "node:fs"
import { join } from "node:path"
import { api, connect, json, PlayApiError, readPackageName } from "./play-api"

/**
 * releases the bundle eas submit just uploaded to the internal track on every
 * google play track the release needs, in one edit
 *
 * internal testing gets it rolled out, production gets it sent for review (play
 * sends committed production changes for review unless managed publishing is on);
 * the release notes are the app store what's new from store.config.json
 *
 * an app that was never published only accepts draft releases, so the release
 * falls back to drafts there and the rollout is finished in play console
 *
 * usage: bun scripts/play-release.ts [--tracks internal,production] [--dry-run]
 */

const root = join(import.meta.dir, "..")

// play caps release notes per language
const releaseNotesLimit = 500

/**
 * stops with a message
 *
 * @param message what went wrong and how to fix it
 */
const fail = (message: string): never => {
  console.error(message)
  process.exit(1)
}

type Release = { name?: string; versionCodes?: string[]; status?: string }
type Track = { track: string; releases?: Release[] }

const args = Bun.argv.slice(2)
const dryRun = args.includes("--dry-run")
const tracksIndex = args.indexOf("--tracks")
const tracks = (tracksIndex >= 0 ? args[tracksIndex + 1] ?? "" : "internal,production").split(",").filter(Boolean)
if (!tracks.length) fail("Usage: bun scripts/play-release.ts [--tracks internal,production] [--dry-run]")

const app = JSON.parse(readFileSync(join(root, "app.json"), "utf8"))
const version: string = app.expo.version

/**
 * reads the what's new from store.config.json, trimmed to play's limit
 *
 * @returns {string | undefined} release notes, when there are any
 */
const readReleaseNotes = (): string | undefined => {
  const storeConfig = JSON.parse(readFileSync(join(root, "store.config.json"), "utf8"))
  const info: Record<string, { releaseNotes?: string }> = storeConfig.apple?.info ?? {}
  const notes = (info["en-US"]?.releaseNotes ?? Object.values(info)[0]?.releaseNotes ?? "").trim()
  if (!notes) return undefined
  return notes.length > releaseNotesLimit ? `${notes.slice(0, releaseNotesLimit - 1).trimEnd()}…` : notes
}

let packageName = ""
let call: Awaited<ReturnType<typeof connect>>
try {
  packageName = readPackageName()
  call = await connect()
} catch (error) {
  fail((error as Error).message)
}

const releaseNotes = readReleaseNotes()

/**
 * puts the latest internal bundle on every requested track in one edit
 *
 * @param status play release status, completed or draft
 *
 * @returns {Promise<string>} the released version code
 */
const release = async (status: "completed" | "draft"): Promise<string> => {
  const edit = await call<{ id: string }>(`${api}/${packageName}/edits`, { method: "POST" })
  const base = `${api}/${packageName}/edits/${edit.id}`

  try {
    // eas submit uploads to the internal track, so its newest bundle is this release
    const internal = await call<Track>(`${base}/tracks/internal`)
    const versionCodes = (internal.releases ?? []).flatMap((entry) => entry.versionCodes ?? [])
    if (!versionCodes.length) throw Error("No bundle on the internal track. Submit one first with scripts/submit-android.ts.")
    const versionCode = versionCodes.map(Number).reduce((a, b) => Math.max(a, b)).toString()

    for (const track of tracks) {
      await call(
        `${base}/tracks/${track}`,
        json("PUT", {
          track,
          releases: [
            {
              name: version,
              versionCodes: [versionCode],
              status,
              ...(releaseNotes ? { releaseNotes: [{ language: "en-US", text: releaseNotes }] } : {}),
            },
          ],
        })
      )
    }

    if (dryRun) {
      await call(`${base}:validate`, { method: "POST" })
      await call(base, { method: "DELETE" })
    } else {
      await call(`${base}:commit`, { method: "POST" })
    }
    return versionCode
  } catch (error) {
    // never leave a half built edit behind
    await call(base, { method: "DELETE" }).catch(() => undefined)
    throw error
  }
}

try {
  const versionCode = await release("completed")
  console.log(
    dryRun
      ? `Dry run: ${version} (${versionCode}) can be released on ${tracks.join(", ")}.`
      : `Released ${version} (${versionCode}) on ${tracks.join(", ")}. Production changes go to Google review.`
  )
} catch (error) {
  // play only takes drafts until the app's first release is published
  const draftOnly = error instanceof PlayApiError && /draft app/i.test(error.body)
  if (!draftOnly) fail((error as Error).message)

  try {
    const versionCode = await release("draft")
    console.log(
      [
        `${dryRun ? "Dry run: " : ""}Cooler has never been published, so Google Play only accepts drafts.`,
        `${version} (${versionCode}) is a draft on ${tracks.join(", ")}. Finish it in Play Console:`,
        "  1. Test and release > Internal testing: add testers, then roll out the draft.",
        "  2. Test and release > Production: set countries/regions, then review and roll out the draft.",
        "  3. Publishing overview: Send changes for review.",
        "Later releases go out without these steps.",
      ].join("\n")
    )
  } catch (draftError) {
    fail((draftError as Error).message)
  }
}
