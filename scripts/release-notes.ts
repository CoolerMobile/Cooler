import { readFileSync } from "node:fs"
import { join } from "node:path"

const root = join(import.meta.dir, "..")

/**
 * reads the reviewed release notes ("what's new") from store.config.json
 *
 * `bun release` writes and confirms them before every store submission, and the
 * same text goes to the app store, testflight and google play
 *
 * @param limit max length, longer notes are cut with an ellipsis
 *
 * @returns {string | undefined} release notes, when there are any
 */
export const readReleaseNotes = (limit?: number): string | undefined => {
  let storeConfig: { apple?: { info?: Record<string, { releaseNotes?: string } | undefined> } }
  try {
    storeConfig = JSON.parse(readFileSync(join(root, "store.config.json"), "utf8"))
  } catch {
    return undefined
  }

  const info = storeConfig.apple?.info ?? {}
  const notes = (info["en-US"]?.releaseNotes ?? Object.values(info)[0]?.releaseNotes ?? "").trim()
  if (!notes) return undefined
  return limit && notes.length > limit ? `${notes.slice(0, limit - 1).trimEnd()}…` : notes
}
