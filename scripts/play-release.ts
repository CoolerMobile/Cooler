import { readFileSync } from "node:fs"
import { join } from "node:path"
import { api, connect, json, PlayApiError, readPackageName } from "./play-api"
import { readReleaseNotes } from "./release-notes"

/**
 * releases the bundle eas submit just uploaded to the internal track on every
 * google play track the release needs, in one edit
 *
 * internal testing gets it rolled out, production gets it sent for review (play
 * sends committed production changes for review unless managed publishing is on);
 * the release notes are the reviewed what's new from store.config.json
 *
 * an app that was never published only accepts draft releases, so the release
 * falls back to drafts there and the rollout is finished in play console
 *
 * --notes-only adds the release notes to the newest release already on each
 * track and keeps its status, which is how every upload gets its notes
 *
 * usage: bun scripts/play-release.ts [--tracks internal,production] [--notes-only] [--dry-run]
 */

const root = join(import.meta.dir, "..")

// play caps release notes per language
const releaseNotesLimit = 500

const usage = "Usage: bun scripts/play-release.ts [--tracks internal,production] [--notes-only] [--dry-run]"

/**
 * stops with a message
 *
 * @param message what went wrong and how to fix it
 */
const fail = (message: string): never => {
  console.error(message)
  process.exit(1)
}

type Release = {
  name?: string
  versionCodes?: string[]
  status?: string
  releaseNotes?: { language: string; text: string }[]
  [key: string]: unknown
}
type Track = { track: string; releases?: Release[] }

const args = Bun.argv.slice(2)
const dryRun = args.includes("--dry-run")
const notesOnly = args.includes("--notes-only")
const tracksIndex = args.indexOf("--tracks")
const tracks = (tracksIndex >= 0 ? (args[tracksIndex + 1] ?? "") : "internal,production").split(",").filter(Boolean)
if (!tracks.length) fail(usage)

const app = JSON.parse(readFileSync(join(root, "app.json"), "utf8"))
const version: string = app.expo.version

const releaseNotes = readReleaseNotes(releaseNotesLimit)
const notesField = releaseNotes ? { releaseNotes: [{ language: "en-US", text: releaseNotes }] } : {}
if (notesOnly && !releaseNotes) fail("No release notes in store.config.json to add.")

let packageName = ""
let call: Awaited<ReturnType<typeof connect>>
try {
  packageName = readPackageName()
  call = await connect()
} catch (error) {
  fail((error as Error).message)
}

/**
 * finds the newest version code in a track's releases
 *
 * @param track play track
 *
 * @returns {number | undefined} version code, when the track has one
 */
const newestVersionCode = (track: Track): number | undefined => {
  const codes = (track.releases ?? []).flatMap((entry) => entry.versionCodes ?? []).map(Number)
  return codes.length ? Math.max(...codes) : undefined
}

/**
 * runs one edit and commits it, or validates and discards it on a dry run
 *
 * @param change edits the open edit at base
 *
 * @returns {Promise<T>} what change returned
 */
const inEdit = async <T>(change: (base: string) => Promise<T>): Promise<T> => {
  const edit = await call<{ id: string }>(`${api}/${packageName}/edits`, { method: "POST" })
  const base = `${api}/${packageName}/edits/${edit.id}`

  try {
    const result = await change(base)
    if (dryRun) {
      await call(`${base}:validate`, { method: "POST" })
      await call(base, { method: "DELETE" })
    } else {
      await call(`${base}:commit`, { method: "POST" })
    }
    return result
  } catch (error) {
    // never leave a half built edit behind
    await call(base, { method: "DELETE" }).catch(() => undefined)
    throw error
  }
}

/**
 * puts the latest internal bundle on every requested track
 *
 * @param status play release status, completed or draft
 *
 * @returns {Promise<number>} the released version code
 */
const release = (status: "completed" | "draft"): Promise<number> =>
  inEdit(async (base) => {
    // eas submit uploads to the internal track, so its newest bundle is this release
    const versionCode = newestVersionCode(await call<Track>(`${base}/tracks/internal`))
    if (!versionCode) throw Error("No bundle on the internal track. Submit one first with scripts/submit-android.ts.")

    for (const track of tracks) {
      await call(
        `${base}/tracks/${track}`,
        json("PUT", { track, releases: [{ name: version, versionCodes: [String(versionCode)], status, ...notesField }] })
      )
    }
    return versionCode
  })

/**
 * adds the release notes to the newest release on every requested track, keeping
 * its status and every other field
 *
 * @returns {Promise<string[]>} one summary line per track
 */
const addNotes = (): Promise<string[]> =>
  inEdit(async (base) => {
    const summary: string[] = []
    for (const name of tracks) {
      const track = await call<Track>(`${base}/tracks/${name}`)
      const versionCode = newestVersionCode(track)
      const releases = track.releases ?? []
      const index = releases.findIndex((entry) => (entry.versionCodes ?? []).map(Number).includes(versionCode ?? -1))
      if (index < 0) throw Error(`No release on the ${name} track to add notes to.`)

      releases[index] = { ...releases[index], ...notesField }
      await call(`${base}/tracks/${name}`, json("PUT", { track: name, releases }))
      summary.push(`${name}: ${versionCode} (${releases[index].status})`)
    }
    return summary
  })

if (notesOnly) {
  try {
    const summary = await addNotes()
    console.log(`${dryRun ? "Dry run: " : ""}Release notes added on ${summary.join(", ")}.`)
  } catch (error) {
    fail((error as Error).message)
  }
  process.exit(0)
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
