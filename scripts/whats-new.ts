import { readFileSync } from "node:fs"
import { join } from "node:path"

/**
 * drafts the user-facing "what's new" for a release
 *
 * commit subjects read like a changelog, so the user-facing changes since the
 * last release (whats-new.sh) go through opencode, which rewrites them as store
 * copy. falls back to the plain commit draft when opencode is missing or fails
 *
 * the same notes go to the app store, testflight and google play, so they stay
 * platform neutral (apple rejects metadata naming other platforms, guideline
 * 2.3.10) and within google play's 500 characters
 *
 * WHATS_NEW_MODEL picks the opencode model (provider/model), the default agent's
 * model otherwise
 *
 * usage: bun scripts/whats-new.ts [<git-range>]
 */

const root = join(import.meta.dir, "..")
const script = join(root, ".claude", "skills", "app-store-submit", "whats-new.sh")

export const notesLimit = 500

/**
 * runs a command from the repo root and returns its stdout
 *
 * @param command command and arguments
 *
 * @returns {string} stdout, empty on failure
 */
const run = (command: string[]): string => {
  const result = Bun.spawnSync(command, { cwd: root, stdout: "pipe", stderr: "pipe" })
  return result.success ? result.stdout.toString().trim() : ""
}

/**
 * never emit em or en dashes in user-facing copy
 *
 * @param text copy
 *
 * @returns {string} copy without dashes
 */
const stripDashes = (text: string): string => text.replace(/\s*[—–]\s*/g, ": ")

/**
 * reads what the app is, so the rewrite speaks to its users
 *
 * @returns {string} app subtitle and description
 */
const appContext = (): string => {
  try {
    const info = JSON.parse(readFileSync(join(root, "store.config.json"), "utf8")).apple?.info?.["en-US"] ?? {}
    return [info.subtitle, info.description].filter(Boolean).join("\n\n")
  } catch {
    return ""
  }
}

/**
 * builds the instructions for opencode
 *
 * @param changes grouped user-facing changes
 *
 * @returns {string} prompt
 */
const instructions = (changes: string): string =>
  [
    `Write the "What's New" release notes for a mobile app store listing. They are shown to end users, not developers.`,
    "",
    "About the app:",
    appContext() || "Cooler, a companion app for Coolify instances.",
    "",
    "Changes since the last release, taken from commit subjects (developer jargon, often granular and repetitive):",
    changes,
    "",
    "Rules:",
    "- Describe what users will notice and why it helps, in plain friendly language. Merge related commits into one point.",
    "- Leave out anything users cannot see: refactors, internal helpers, icons added for later use, component kits, library names.",
    "- No technical terms such as native, form, component, sheet, toolbar, fragment, keys, @expo/ui or UI kit.",
    "- Never mention iOS, iPhone, Android, Apple, Google, App Store or Google Play; the same text goes to both stores.",
    "- Never use em dashes or en dashes.",
    `- At most ${notesLimit} characters in total. Prefer 3 to 5 short points, most important first.`,
    '- Format: plain text, one point per line, each starting with "• ". No title, headings, markdown, intro or sign-off.',
    "- Reply with the notes only. Do not use any tools.",
  ].join("\n")

/**
 * asks opencode to rewrite the changes as store copy
 *
 * @param changes grouped user-facing changes
 *
 * @returns {string | undefined} notes, when opencode answered
 */
const rewrite = (changes: string): string | undefined => {
  if (!Bun.which("opencode")) {
    return undefined
  }

  const model = process.env.WHATS_NEW_MODEL
  const result = Bun.spawnSync(
    [
      "opencode",
      "run",
      "--archived",
      "--title",
      "Cooler release notes",
      "--format",
      "json",
      ...(model ? ["--model", model] : []),
      instructions(changes),
    ],
    // a neutral directory, so the agent has no project to wander into
    { cwd: "/tmp", stdout: "pipe", stderr: "pipe" }
  )

  if (!result.success) {
    return undefined
  }

  type Event = { type: string; part?: { type?: string; text?: string } }

  const events = result.stdout
    .toString()
    .split("\n")
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Event]
      } catch {
        return []
      }
    })

  // the answer is the text of the last step, after any tool use
  const lastStep = events.map(({ type }) => type).lastIndexOf("step_start")
  const text = events
    .slice(Math.max(lastStep, 0))
    .filter(({ type, part }) => type === "text" && part?.text)
    .map(({ part }) => part!.text!)
    .join("")
    .trim()

  return text ? stripDashes(text) : undefined
}

/**
 * drafts the what's new for a range of commits
 *
 * @param range git range
 *
 * @returns {{ notes: string, source: string }} notes and where they came from
 */
export const draftWhatsNew = (range: string): { notes: string; source: string } => {
  const changes = run(["bash", script, range])
  const draft = stripDashes(run(["bash", script, "--notes", range])) || "Bug fixes and improvements."

  if (!changes) {
    return { notes: draft, source: `no user-facing commits (${range})` }
  }

  console.log("Drafting the release notes with opencode...")

  const notes = rewrite(changes)

  if (!notes) {
    console.warn("opencode could not draft the release notes, falling back to the commit draft.")
    return { notes: draft, source: `commit draft (${range})` }
  }

  if (notes.length > notesLimit) {
    console.warn(`The draft is ${notes.length} characters; Google Play takes ${notesLimit}, so trim it before approving.`)
  }

  return { notes, source: `drafted by opencode from commits (${range})` }
}

if (import.meta.main) {
  const range = Bun.argv[2] ?? "HEAD"
  const { notes, source } = draftWhatsNew(range)

  console.log(`[${source}]\n\n${notes}`)
}
