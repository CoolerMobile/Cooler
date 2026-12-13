import { applyBump, commitsSince, releasable, resolveBump, type Bump } from "@danfq/nextver"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { ensureSynced } from "./preflight"
import { pickRelease, prepareReleaseArtifacts, reusableReleases, type ReusableRelease } from "./reuse-release"
import { draftWhatsNew } from "./whats-new"

type Platform = "android" | "ios"

type PackageJson = {
  version: string
  [key: string]: unknown
}

type AppJson = {
  expo: {
    version: string
    [key: string]: unknown
  }
  [key: string]: unknown
}

type StoreConfig = {
  apple?: {
    version?: string
    [key: string]: unknown
  }
  [key: string]: unknown
}

const root = join(import.meta.dir, "..")
const packagePath = join(root, "package.json")
const appConfigPath = join(root, "app.json")
const androidBuildGradlePath = join(root, "android", "app", "build.gradle")
const iosInfoPlistPath = join(root, "ios", "Cooler", "Info.plist")
const iosProjectPath = join(root, "ios", "Cooler.xcodeproj", "project.pbxproj")
const storeConfigPath = join(root, "store.config.json")
const versionedPaths = [packagePath, appConfigPath, androidBuildGradlePath, iosInfoPlistPath, iosProjectPath]
const versionedFiles = versionedPaths.map((path) => path.slice(root.length + 1))
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

const usage = [
  "Usage:",
  "  bun release [options] [patch|minor|major|x.y.z]",
  "",
  "Options:",
  "  --android     Build only for Android",
  "  --ios         Build only for iOS",
  "  --submit      Submit iOS to TestFlight and Android to Google Play",
  "  --nightly     Create a nightly/internal build",
  "  --eas           Dispatch the existing EAS GitHub workflow",
  "  --local         Build locally (the default)",
  "  --bump-only     Only update app and native versions, then print the new version",
  "  --push-metadata Also push the store listings: App Store Connect (listing + What's New)",
  "                  for iOS, Google Play (metadata/android) for Android",
  "  --review        Also send the release to every testing track and to store review:",
  "                  every TestFlight group (with beta app review) and App Store review",
  "                  for iOS, internal testing and production for Android. Needs",
  "                  --push-metadata; local builds only",
  "  --testing       Send a local store release to testing only (see below)",
  "  --production    Send a local store release to production without asking",
  "",
  "Every release and nightly, local or --eas, builds both platforms unless --android or",
  "--ios narrows it.",
  "",
  "A local store release first offers to ship an existing GitHub release (a tested",
  "nightly) instead of building: its IPA is re-signed for the App Store and its app",
  "bundle goes to Google Play as is, with no version bump. Only releases newer than the",
  "last stable one, on this branch and with binaries for every platform are offered.",
  "",
  "It then asks whether the release goes to testing or production (nightlies default to",
  "testing; --testing or --production skips the question). Testing sends the binaries to",
  "every TestFlight group (with beta app review) and Google Play internal testing only: no",
  "store listing, no store review, no stable release; a new build for testing is built",
  "as a nightly first. A later production release of the same binaries skips the uploads",
  "and the TestFlight steps already done. A nightly shipped to production becomes the",
  "stable GitHub release itself (vX.Y.Z tag, stable title and files, no nightly left).",
  "",
  "Every build first checks that the working tree is clean and in step with origin,",
  "offering to push unpushed commits (or fast-forward a branch that is behind).",
  "Set PREFLIGHT_YES=1 to accept those offers without a prompt.",
  "",
  "Every release is submitted: iOS to TestFlight, Android to the Google Play track set in",
  "eas.json. Only --nightly builds stay out of the stores. (--submit is still accepted.)",
  "",
  "Release notes go with every store submission: the \"What's New\" is shown",
  "for review and must be confirmed before building, then becomes the TestFlight What to",
  "Test, the Google Play release notes and, with --push-metadata, the App Store What's",
  "New. It reuses releaseNotes from store.config.json if edited since the last release",
  "(a `chore: update release notes` right after a stable release still counts as that",
  "release's notes), else opencode drafts user-facing copy from the commits since the",
  "last stable release (scripts/whats-new.ts; r at the prompt redrafts, k keeps the",
  "existing notes). Set WHATS_NEW_YES=1 to skip the prompt (non-interactive).",
  "",
  "Store listings are pushed only on demand: add --push-metadata.",
  "For Android, the Google Play listing (metadata/android, fastlane supply layout) goes",
  "up with the bundle. With --eas it is pushed from this machine at dispatch, since CI",
  "has no Play key.",
  "",
  "Google Play goes through fastlane supply (scripts/play.ts): fastlane, the Play key and",
  "the listing limits are checked before building.",
  "",
  "An Android release also builds an app bundle (.aab) with the production",
  "profile and uploads it to the Google Play track set in eas.json. The installable",
  ".apk is still attached to the GitHub release.",
  "",
  "An Android store submission also builds an app bundle (.aab) with the production",
  "profile and uploads it to the Google Play track set in eas.json. The installable",
  ".apk is still attached to the GitHub release.",
  "",
  "Examples:",
  "  bun release",
  "  bun release patch",
  "  bun release --nightly",
  "  bun release --ios",
  "  bun release --ios --push-metadata",
  "  bun release --android",
  "  bun release --android --ios",
  "  bun release --android --ios --push-metadata",
  "  bun release --android --ios --push-metadata --review",
  "  bun release --eas",
  "  bun release --eas --ios",
  "  bun release --local",
  "  bun release --ios --nightly",
].join("\n")

const args = Bun.argv.slice(2)

const useEas = args.includes("--eas")
const ios = args.includes("--ios")
const android = args.includes("--android")
const useLocal = args.includes("--local")
const nightly = args.includes("--nightly")
const bumpOnly = args.includes("--bump-only")

// triggering a release implies submitting it, only nightlies stay out of the
// stores; --submit is still accepted so older commands keep working
const submit = !nightly && !bumpOnly
const pushMetadata = args.includes("--push-metadata")
const review = args.includes("--review")
const forceTesting = args.includes("--testing")
const forceProduction = args.includes("--production")

// every release and nightly, local or --eas, builds both platforms unless
// --android or --ios narrows it; passing both flags also means both
const both = ios === android

const knownFlags = new Set([
  "--eas",
  "--local",
  "--android",
  "--ios",
  "--submit",
  "--nightly",
  "--bump-only",
  "--push-metadata",
  "--review",
  "--testing",
  "--production",
])

const unknownFlags = args.filter((arg) => arg.startsWith("--") && !knownFlags.has(arg))

const positionalArgs = args.filter((arg) => !arg.startsWith("--"))

if (unknownFlags.length > 0 || positionalArgs.length > 1) {
  throw new Error(usage)
}

if (useEas && bumpOnly) {
  throw new Error("--eas cannot be combined with --bump-only.\n\n" + usage)
}

if (useEas && useLocal) {
  throw new Error("--eas cannot be combined with --local.\n\n" + usage)
}

if (args.includes("--submit") && nightly) {
  throw new Error(
    "--submit cannot be used with --nightly because nightly builds are not submitted to app stores.\n\n" +
      usage
  )
}

if (pushMetadata && bumpOnly) {
  throw new Error("--push-metadata cannot be combined with --bump-only.\n\n" + usage)
}

if (pushMetadata && nightly) {
  throw new Error("--push-metadata cannot be combined with --nightly; nightly builds are not submitted.\n\n" + usage)
}

// store review needs the store version and its what's new, which --push-metadata writes
if (review && !(submit && pushMetadata)) {
  throw new Error("--review needs --push-metadata and cannot be combined with --nightly or --bump-only.\n\n" + usage)
}

if (review && useEas) {
  throw new Error("--review only runs with local builds; drop --eas.\n\n" + usage)
}

if (forceTesting && forceProduction) {
  throw new Error("--testing and --production cannot be combined.\n\n" + usage)
}

if ((forceTesting || forceProduction) && (!submit || useEas)) {
  throw new Error("--testing and --production only apply to local store releases.\n\n" + usage)
}

const requestedBump = positionalArgs[0] === "auto" ? undefined : positionalArgs[0]

if (
  requestedBump &&
  !["major", "minor", "patch"].includes(requestedBump) &&
  !versionPattern.test(requestedBump)
) {
  throw new Error(usage)
}

const fail = (message: string): never => {
  throw new Error(message)
}

const replaceVersion = (
  contents: string,
  pattern: RegExp,
  version: string,
  expectedMatches: number,
  file: string
) => {
  let matches = 0
  const updated = contents.replace(pattern, (_match, prefix: string, suffix: string) => {
    matches += 1
    return `${prefix}${version}${suffix}`
  })

  if (matches !== expectedMatches) {
    fail(`Expected ${expectedMatches} version field(s) in ${file}, found ${matches}.`)
  }

  return updated
}

const run = (command: string, commandArgs: string[], captureOutput = false) => {
  const result = Bun.spawnSync([command, ...commandArgs], {
    cwd: root,
    stdout: captureOutput ? "pipe" : "inherit",
    stderr: "inherit",
  })

  if (!result.success) {
    fail(`Command failed: ${command} ${commandArgs.join(" ")}`)
  }

  return captureOutput ? new TextDecoder().decode(result.stdout) : ""
}

const parseVersion = (version: string): [number, number, number] => {
  const match = versionPattern.exec(version)

  if (!match) {
    throw new Error(`Invalid semantic version: ${version}`)
  }

  return match.slice(1).map(Number) as [number, number, number]
}

const isGreaterVersion = (candidate: string, current: string) => {
  const candidateParts = parseVersion(candidate)
  const currentParts = parseVersion(current)

  for (let index = 0; index < candidateParts.length; index += 1) {
    if (candidateParts[index] !== currentParts[index]) {
      return candidateParts[index] > currentParts[index]
    }
  }

  return false
}

const latestReleaseTag = () =>
  run("git", ["tag", "--merged", "HEAD", "--list", "v[0-9]*", "nightly-v[0-9]*", "--sort=-creatordate"], true)
    .split("\n")
    .find((tag) => versionPattern.test(tag.startsWith("nightly-v") ? tag.slice(9) : tag.slice(1)))

const latestReleaseReference = () =>
  latestReleaseTag() ??
  (run("git", ["log", "HEAD", "--format=%H", "--grep=^chore: release ", "-n", "1"], true).trim() || undefined)

/**
 * finds the latest stable release tag reachable from a commit
 *
 * @param end commit to look back from
 *
 * @returns {string | undefined} tag
 */
const latestStableTag = (end = "HEAD") =>
  run("git", ["tag", "--merged", end, "--list", "v[0-9]*", "--sort=-creatordate"], true)
    .split("\n")
    .find((tag) => versionPattern.test(tag.slice(1)))

/**
 * finds the last stable release commit, which carries the what's new that
 * release shipped
 *
 * @returns {string | undefined} commit
 */
const lastStoreReleaseCommit = () =>
  run("git", ["log", "HEAD", "--format=%H", "--grep=^chore: release v[0-9]", "-n", "1"], true).trim() || undefined

/**
 * finds the last commit holding the notes of a shipped release
 *
 * that is the last stable release commit, or a later `chore: update release notes`
 * that corrected the shipped notes. once a nightly of the next version is out,
 * later note updates belong to the coming release instead (e.g. a nightly shipped
 * for testing, whose notes the production release reuses)
 *
 * @returns {string | undefined} commit
 */
const lastShippedNotesCommit = (): string | undefined => {
  const stable = lastStoreReleaseCommit()
  if (!stable) return undefined

  let shipped = stable
  const later = run("git", ["log", `${stable}..HEAD`, "--reverse", "--format=%H%x09%s"], true)
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("\t"))

  for (const [hash, subject] of later) {
    if (/^chore: release nightly v[0-9]/.test(subject)) break
    if (subject === "chore: update release notes") shipped = hash
  }

  return shipped
}

/**
 * lists the commits of a release as markdown
 *
 * @param previousRelease where the range starts, the last release by default
 * @param end where the range ends
 *
 * @returns {string} release notes
 */
const createReleaseNotes = (previousRelease = latestReleaseReference(), end = "HEAD") => {
  const revisionRange = previousRelease ? `${previousRelease}..${end}` : end

  const commits = run("git", ["log", revisionRange, "--format=%H%x09%h%x09%s%x09%an"], true)
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("\t"))

  const changes = commits.length
    ? commits
        .map(
          ([sha, shortSha, subject, author]) =>
            `- ${subject} - ${author} ([${shortSha}](https://github.com/CoolerMobile/Cooler/commit/${sha}))`
        )
        .join("\n")
    : "- No commits since the previous release."

  return `## Changes\n\n${changes}\n`
}

/**
 * picks the bump from every commit since the last release, through nextver
 *
 * breaking wins, then feat, everything else is a patch
 *
 * @returns {Promise<Bump>} the bump to apply
 */
const calculateBump = async (): Promise<Bump> => {
  const previousRelease = latestReleaseReference()

  const commits = releasable(await commitsSince(previousRelease ?? null, root))

  if (commits.length === 0) {
    throw new Error(
      `No commits found since ${previousRelease ?? "the first commit"}. ` +
        "Use bun release <patch|minor|major|x.y.z> to override."
    )
  }

  return resolveBump(commits)
}

const prepareVersion = async () => {
  for (const file of versionedFiles) {
    const changes = Bun.spawnSync(["git", "diff", "--quiet", "--", file], { cwd: root })
    const stagedChanges = Bun.spawnSync(["git", "diff", "--cached", "--quiet", "--", file], {
      cwd: root,
    })

    if (!changes.success || !stagedChanges.success) {
      fail(`${file} has uncommitted changes. Commit or discard them before releasing.`)
    }
  }

  const originalFiles = new Map(versionedPaths.map((path) => [path, readFileSync(path, "utf8")]))
  const originalPackage = originalFiles.get(packagePath) ?? fail("Could not read package.json.")

  const packageJson = JSON.parse(originalPackage) as PackageJson

  if (!versionPattern.test(packageJson.version)) {
    fail(`package.json has an invalid semantic version: ${packageJson.version}`)
  }

  let version: string
  let description: string

  if (!requestedBump) {
    const calculatedBump = await calculateBump()

    version = applyBump(packageJson.version, calculatedBump)

    description = `calculated ${calculatedBump} bump`
  } else if (["major", "minor", "patch"].includes(requestedBump)) {
    version = applyBump(packageJson.version, requestedBump as Bump)

    description = `manual ${requestedBump} bump`
  } else {
    if (!isGreaterVersion(requestedBump, packageJson.version)) {
      fail(`Manual version must be greater than ${packageJson.version}.`)
    }

    version = requestedBump
    description = "manual version override"
  }

  packageJson.version = version

  const originalAppConfig = originalFiles.get(appConfigPath) ?? fail("Could not read app.json.")
  const originalAndroidBuildGradle =
    originalFiles.get(androidBuildGradlePath) ?? fail("Could not read android/app/build.gradle.")
  const originalIosInfoPlist =
    originalFiles.get(iosInfoPlistPath) ?? fail("Could not read ios/Cooler/Info.plist.")
  const originalIosProject =
    originalFiles.get(iosProjectPath) ?? fail("Could not read ios/Cooler.xcodeproj/project.pbxproj.")

  const appConfig = JSON.parse(originalAppConfig) as AppJson

  if (!appConfig.expo || typeof appConfig.expo.version !== "string") {
    fail("app.json is missing expo.version.")
  }

  appConfig.expo.version = version

  const androidBuildGradle = replaceVersion(
    originalAndroidBuildGradle,
    /(\bversionName\s+["'])[^"']+(["'])/g,
    version,
    1,
    "android/app/build.gradle"
  )

  const iosInfoPlist = replaceVersion(
    originalIosInfoPlist,
    /(<key>CFBundleShortVersionString<\/key>\s*<string>)[^<]+(<\/string>)/g,
    version,
    1,
    "ios/Cooler/Info.plist"
  )

  // debug and release of the app and of the notification service extension
  const iosProject = replaceVersion(
    originalIosProject,
    /(\bMARKETING_VERSION = )[^;]+(;)/g,
    version,
    4,
    "ios/Cooler.xcodeproj/project.pbxproj"
  )

  writeFileSync(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`)
  writeFileSync(appConfigPath, `${JSON.stringify(appConfig, null, 2)}\n`)
  writeFileSync(androidBuildGradlePath, androidBuildGradle)
  writeFileSync(iosInfoPlistPath, iosInfoPlist)
  writeFileSync(iosProjectPath, iosProject)

  // bump the App Store version string (apple.version) in store.config.json so the
  // listing tracks the same version as git. kept out of the clean-check above because
  // store.config.json also carries releaseNotes that reviewWhatsNew may touch in the
  // same run; captured in originalFiles so a failed build restores it too.
  try {
    const originalStoreConfig = readFileSync(storeConfigPath, "utf8")
    const storeConfig = JSON.parse(originalStoreConfig) as StoreConfig

    if (storeConfig.apple && typeof storeConfig.apple.version === "string") {
      originalFiles.set(storeConfigPath, originalStoreConfig)
      storeConfig.apple.version = version
      writeFileSync(storeConfigPath, `${JSON.stringify(storeConfig, null, 2)}\n`)
    }
  } catch {
    // store.config.json is optional; skip the bump when it is absent
  }

  return {
    version,
    description,
    originalFiles,
  }
}

const restoreVersionFiles = (originalFiles: Map<string, string>) => {
  for (const [path, contents] of originalFiles) writeFileSync(path, contents)
}

const currentBranch = () => {
  const branch = run("git", ["branch", "--show-current"], true).trim()

  if (!branch) {
    fail("Cannot release from a detached HEAD. Check out a branch first.")
  }

  return branch
}

if (bumpOnly) {
  process.stdout.write((await prepareVersion()).version)
  process.exit(0)
}

// builds only see what is committed and ci only sees what is pushed, so make
// sure both match before anything is reviewed, bumped or dispatched
ensureSynced()

const branch = currentBranch()

const channel = nightly ? "nightly" : "release"

const platforms: Platform[] = both ? ["android", "ios"] : ios ? ["ios"] : ["android"]

// --push-metadata also covers the google play listing whenever android is submitted
const pushPlayListing = pushMetadata && submit && platforms.includes("android")

// local android releases go to google play through fastlane supply, and so does
// the listing an --eas release pushes from here; check fastlane, the play key and
// the listing limits before anything is reviewed, built or dispatched
if (submit && platforms.includes("android") && (!useEas || pushPlayListing)) {
  console.log("Checking Google Play (fastlane, key, metadata/android)...")
  run("bun", ["scripts/play.ts", "check"])
}

/**
 * reads the release notes store.config.json had at a git reference
 *
 * @param reference git tag or commit
 * @param locale store locale
 *
 * @returns {string} release notes, empty when there were none
 */
const releaseNotesAt = (reference: string, locale: string): string => {
  const result = Bun.spawnSync(["git", "show", `${reference}:store.config.json`], { cwd: root, stdout: "pipe", stderr: "ignore" })
  if (!result.success) return ""
  try {
    return (JSON.parse(result.stdout.toString()).apple?.info?.[locale]?.releaseNotes ?? "").trim()
  } catch {
    return ""
  }
}

// ── "What's New": generate (or reuse), SHOW, and confirm ──
// Runs for every store submission: the same notes become the App Store What's New,
// the TestFlight What to Test and the Google Play release notes. Reuses releaseNotes
// in store.config.json only when they were edited since the last release (e.g. notes
// polished by the app-store-submit skill), since the release commit keeps the previous
// release's notes; otherwise opencode drafts user-facing copy from the commits
// (scripts/whats-new.ts), falling back to the commit draft. No em-dashes.
// Returns whether store.config.json was modified (so the --eas path can commit it).
// Aborts the whole run (exit 0) if the notes are not approved.
// store users never saw nightlies, so the notes cover everything since the last
// stable release, up to `end` (the shipped commit when reusing a release).
const reviewWhatsNew = (end = "HEAD"): { wroteStoreConfig: boolean } => {
  const storeConfigPath = join(root, "store.config.json")

  let originalStoreConfig = ""
  try {
    originalStoreConfig = readFileSync(storeConfigPath, "utf8")
  } catch {
    fail("store.config.json not found. Run `eas metadata:pull` first (What's New lives there).")
  }

  const storeConfig = JSON.parse(originalStoreConfig) as {
    apple?: { info?: Record<string, { releaseNotes?: string } | undefined> }
  }

  const info = storeConfig.apple?.info ?? {}
  const locales = Object.keys(info)

  if (locales.length === 0) {
    fail("store.config.json has no apple.info locales. Run `eas metadata:pull` first.")
  }

  // Never emit em/en dashes in user-facing copy.
  const stripDashes = (text: string) => text.replace(/\s*[—–]\s*/g, ": ")

  const primaryLocale = locales.includes("en-US") ? "en-US" : locales[0]
  const existing = (info[primaryLocale]?.releaseNotes ?? "").trim()

  let notes: string
  let source: string
  let generated = false

  const reference = latestStableTag(end) ?? latestReleaseReference()
  // a short commit reads better in the notes source and git takes it all the same
  const shortEnd = /^[0-9a-f]{40}$/.test(end) ? end.slice(0, 7) : end
  const range = reference ? `${reference}..${shortEnd}` : shortEnd

  // notes left over from the previous release are stale, only reuse edited ones;
  // the release commit (or a correction made after it) carries what that release shipped
  const previousRelease = lastShippedNotesCommit() ?? reference
  const previous = previousRelease ? releaseNotesAt(previousRelease, primaryLocale) : ""

  if (existing && existing !== previous) {
    notes = stripDashes(existing)
    source = `existing store.config.json (${primaryLocale})`
  } else {
    ;({ notes, source } = draftWhatsNew(range))
    generated = true
  }

  const assumeYes = process.env.WHATS_NEW_YES === "1"

  if (!assumeYes && !process.stdin.isTTY) {
    fail(
      "Cannot confirm release notes without a terminal. Re-run `bun release` interactively, " +
        "or review store.config.json and set WHATS_NEW_YES=1."
    )
  }

  // a draft is only written once approved, so an interrupted run leaves nothing behind
  for (;;) {
    console.log(`\n===== Release notes ("What's New")  [${source}] =====\n`)
    console.log(notes)
    console.log(`\n==============================================\n`)

    if (assumeYes) {
      console.log("WHATS_NEW_YES=1 set; continuing without a prompt.")
      break
    }

    // notes already in store.config.json can still be picked over a draft
    const canKeep = generated && existing !== "" && existing !== notes
    const choices = generated ? `[y/N/r to redraft${canKeep ? "/k to keep the existing notes" : ""}]` : "[y/N]"
    const answer = (prompt(`Proceed with these release notes? ${choices}`) ?? "").trim().toLowerCase()

    if (answer === "y" || answer === "yes") {
      break
    }

    if (generated && (answer === "r" || answer === "redraft")) {
      ;({ notes, source } = draftWhatsNew(range))
      continue
    }

    if (canKeep && (answer === "k" || answer === "keep")) {
      notes = stripDashes(existing)
      source = `existing store.config.json (${primaryLocale})`
      generated = false
      continue
    }

    console.log(
      "Aborted. Edit releaseNotes in store.config.json (or run the app-store-submit skill to polish the notes), then re-run."
    )
    process.exit(0)
  }

  const wroteStoreConfig = generated

  if (generated) {
    for (const locale of locales) info[locale] = { ...info[locale], releaseNotes: notes }
    writeFileSync(storeConfigPath, `${JSON.stringify(storeConfig, null, 2)}\n`)
    run("bunx", ["eas-cli@latest", "metadata:lint"])
  }

  return { wroteStoreConfig }
}

/*
 * Android keeps the current behavior:
 *
 *   release -> EAS "release"
 *   nightly -> EAS "nightly"
 *
 * iOS is slightly different:
 *
 *   release -> EAS "production"
 *   nightly -> EAS "nightly"
 *
 * This lets normal iOS releases use App Store distribution
 * while nightly IPAs remain internally signed/sideloadable.
 */
if (useEas) {
  const bump = requestedBump ?? "auto"
  // "both" builds both platforms, and submit ships each one to its own store
  const platform = both ? "both" : ios ? "ios" : "android"
  const workflowSubmit = submit
  const pushMetadataRemote = pushMetadata && workflowSubmit && platform !== "android"

  // Review the What's New here in the terminal BEFORE dispatching to CI, then
  // commit store.config.json so the CI run (which checks out this branch) uses
  // exactly what you saw for every store's notes. CI itself has no interactive
  // prompt. We commit whenever the file has uncommitted content, whether
  // reviewWhatsNew regenerated it or it was just never tracked, otherwise CI
  // would not see it.
  if (workflowSubmit) {
    reviewWhatsNew()

    run("git", ["add", "store.config.json"])

    const staged = Bun.spawnSync(["git", "diff", "--cached", "--quiet", "--", "store.config.json"], {
      cwd: root,
    })

    // diff --cached --quiet exits non-zero when there are staged changes to commit.
    if (!staged.success) {
      run("git", ["commit", "-m", "chore: update release notes"])
    }
  }

  run("git", ["push", "origin", branch])

  run("gh", [
    "workflow",
    "run",
    "release.yml",
    "--ref",
    branch,
    "--field",
    `channel=${channel}`,
    "--field",
    `platform=${platform}`,
    "--field",
    `submit=${workflowSubmit}`,
    "--field",
    `push_metadata=${pushMetadataRemote}`,
    "--field",
    `bump=${bump}`,
  ])

  const submissionDescription = !submit
    ? ""
    : both
      ? ", TestFlight and Google Play submission enabled"
      : ios
        ? ", TestFlight submission enabled"
        : ", Google Play submission enabled"

  // ci has no play key, so the play listing goes out from here; supply needs a
  // release on the internal track for it, so a failure only warns, the ci run
  // is already dispatched
  let playListingPushed = false
  if (pushPlayListing) {
    console.log("Pushing the Google Play listing (metadata/android)...")
    playListingPushed = Bun.spawnSync(["bun", "scripts/play.ts", "listing"], {
      cwd: root,
      stdout: "inherit",
      stderr: "inherit",
    }).success
    if (!playListingPushed) {
      console.warn(
        "The Google Play listing was not pushed. Once the bundle is on internal testing, " +
          "push it with `bun scripts/play.ts listing`."
      )
    }
  }

  const metadataDescription = [
    pushMetadataRemote ? ", App Store metadata (listing + What's New) reviewed and queued for CI push" : "",
    playListingPushed ? ", Google Play listing pushed" : "",
  ].join("")

  console.log(
    `EAS ${channel} ${platform} release dispatched from ${branch} (${bump} bump${submissionDescription}${metadataDescription}).`
  )

  process.exit(0)
}

// a store release can ship a tested github release (a nightly) as is instead
// of rebuilding it; this asks before anything is reviewed or bumped
let reused = submit ? pickRelease(platforms) : undefined

/**
 * asks whether the release goes to testing or to production; nightlies default
 * to testing, everything else to production
 *
 * @param release release being shipped, if any
 *
 * @returns {boolean} true for testing
 */
const pickTesting = (release?: ReusableRelease): boolean => {
  if (forceTesting || forceProduction) {
    return forceTesting
  }

  const fallback = Boolean(release?.tag.startsWith("nightly-"))

  if (!process.stdin.isTTY) {
    return fallback
  }

  for (;;) {
    const answer = (prompt(`Submit for testing or production? ${fallback ? "[T/p]" : "[t/P]"}`) ?? "").trim().toLowerCase()

    if (!answer) {
      return fallback
    }

    if (["t", "testing"].includes(answer)) {
      return true
    }

    if (["p", "prod", "production"].includes(answer)) {
      return false
    }

    console.log("Answer t for testing or p for production.")
  }
}

// testing goes to testflight and google play internal testing only: no store
// listing, no store review, no stable release
const testing = submit && pickTesting(reused)

// testing ships tested binaries, so a new build for testing is a nightly first
if (testing && !reused) {
  console.log("Testing ships a nightly, building one first...")

  run("bun", ["scripts/release.ts", "--nightly", ...(both ? [] : ios ? ["--ios"] : ["--android"]), ...positionalArgs])

  const builtVersion = (JSON.parse(readFileSync(packagePath, "utf8")) as PackageJson).version

  reused =
    reusableReleases(platforms).find(({ tag }) => tag === `nightly-v${builtVersion}`) ??
    fail(`Could not find the nightly-v${builtVersion} release that was just built.`)
}

// Local path: review the What's New first. (The --eas path above already
// reviewed and committed it before dispatching to CI.) every store submission
// carries the notes, so they are always reviewed first; a reused release only
// ships the commits up to the one it was built from
if (submit) {
  reviewWhatsNew(reused?.commit)
}

const artifactDirectory = join(root, "artifacts")

const releaseNotesPath = join(artifactDirectory, "release-notes.md")

mkdirSync(artifactDirectory, {
  recursive: true,
})

type Artifact = {
  platform: Platform
  output: string
}

/**
 * ships an existing github release: its binaries become the stable release's,
 * tagged at the commit they were built from, with no version bump
 *
 * @param release release to ship
 *
 * @returns {{ version: string, artifacts: Artifact[] }} shipped version and artifacts
 */
const shipRelease = (release: ReusableRelease): { version: string; artifacts: Artifact[] } => {
  const { version } = release
  const artifacts = prepareReleaseArtifacts(release, platforms, artifactDirectory)

  // the app store listing tracks the shipped version
  try {
    const storeConfig = JSON.parse(readFileSync(storeConfigPath, "utf8")) as StoreConfig

    if (storeConfig.apple && storeConfig.apple.version !== version) {
      storeConfig.apple.version = version
      writeFileSync(storeConfigPath, `${JSON.stringify(storeConfig, null, 2)}\n`)
    }
  } catch {
    // store.config.json is optional; skip the version when it is absent
  }

  // committed even when nothing changed, it marks the what's new this release shipped
  run("git", ["add", "store.config.json"])

  run("git", ["commit", "--allow-empty", "-m", `chore: release v${version}`])

  run("git", ["push", "origin", branch])

  const title = `Cooler v${version}`

  const notes = createReleaseNotes(latestStableTag(release.commit), release.commit)

  writeFileSync(releaseNotesPath, `${notes}\nBuilt from commit \`${release.commit}\`, shipped from ${release.tag}.\n`)

  const tag = `v${version}`

  // stable releases keep installable files only
  const files = artifacts.filter(({ output }) => !output.endsWith(".aab")).map(({ output }) => output)

  if (!release.tag.startsWith("nightly-")) {
    run("gh", ["release", "create", tag, ...files, "--target", release.commit, "--title", title, "--notes-file", releaseNotesPath, "--latest"])
    console.log(`${title} published from ${release.tag} without rebuilding.`)

    return { version, artifacts }
  }

  // a shipped nightly becomes the stable release itself: the stable tag on the
  // same commit, stable title, notes and files, and no nightly left behind
  run("git", ["tag", tag, release.commit])

  run("git", ["push", "origin", `refs/tags/${tag}`])

  run("gh", [
    "release",
    "edit",
    release.tag,
    "--tag",
    tag,
    "--title",
    title,
    "--notes-file",
    releaseNotesPath,
    "--prerelease=false",
    "--latest",
  ])

  run("gh", ["release", "upload", tag, ...files, "--clobber"])

  for (const asset of [release.ipa, release.aab, release.apk]) {
    if (asset) {
      run("gh", ["release", "delete-asset", tag, asset, "--yes"])
    }
  }

  run("git", ["push", "origin", `:refs/tags/${release.tag}`])

  run("git", ["tag", "--delete", release.tag])

  console.log(`${release.name} is now ${title}, published without rebuilding.`)

  return { version, artifacts }
}

/**
 * bumps the version, builds every artifact locally and publishes the release
 *
 * @returns {Promise<{ version: string, artifacts: Artifact[] }>} built version and artifacts
 */
const buildRelease = async (): Promise<{ version: string; artifacts: Artifact[] }> => {
  const releaseNotes = createReleaseNotes()

  const { version, description: releaseDescription, originalFiles } = await prepareVersion()

  const artifacts = platforms.map((platform) => ({
    platform,
    buildProfile: platform === "ios" ? (nightly ? "nightly" : "production") : channel,
    output: join(
      artifactDirectory,
      `Cooler-${channel}-${version}-${platform}.${platform === "ios" ? "ipa" : "apk"}`
    ),
  }))

  // google play only takes app bundles, so a store submission also builds one
  // next to the installable apk that goes on the github release; a nightly builds
  // one too, so a store release can later ship the tested nightly as is
  if ((submit || nightly) && platforms.includes("android")) {
    artifacts.push({
      platform: "android",
      buildProfile: "production",
      output: join(artifactDirectory, `Cooler-${channel}-${version}-android.aab`),
    })
  }

  // stable releases keep installable files only, nightlies also carry the bundle
  const releaseArtifacts = artifacts.filter(({ output }) => nightly || !output.endsWith(".aab"))

  try {
    run("bun", ["scripts/licenses.ts"])

    for (const { platform, buildProfile, output } of artifacts) {
      let succeeded = false

      for (let attempt = 1; attempt <= 2; attempt += 1) {
        rmSync(output, {
          force: true,
        })

        console.log(`Starting local ${platform} build with profile "${buildProfile}" (attempt ${attempt}/2).`)

        const result = Bun.spawnSync(
          [
            "bunx",
            "eas-cli@latest",
            "build",
            "--local",
            "--platform",
            platform,
            "--profile",
            buildProfile,
            "--non-interactive",
            "--output",
            output,
          ],
          {
            cwd: root,
            stdout: "inherit",
            stderr: "inherit",
          }
        )

        if (result.success) {
          succeeded = true
          break
        }

        if (attempt === 1) {
          console.error(`Local ${platform} build failed; retrying once.`)
        }
      }

      if (!succeeded) {
        fail(`Local ${platform} build failed twice; stopping without further retries.`)
      }
    }
  } catch (error) {
    restoreVersionFiles(originalFiles)

    throw error
  }

  run("git", ["add", ...versionedFiles, "store.config.json"])

  run("git", ["commit", "-m", `chore: release ${nightly ? "nightly " : ""}v${version}`])

  run("git", ["push", "origin", branch])

  const releaseCommit = run("git", ["rev-parse", "HEAD"], true).trim()

  const tag = nightly ? `nightly-v${version}` : `v${version}`

  const title = nightly ? `Cooler (Nightly) v${version}` : `Cooler v${version}`

  writeFileSync(releaseNotesPath, `${releaseNotes}\nBuilt from commit \`${releaseCommit}\`.\n`)

  run("gh", [
    "release",
    "create",
    tag,
    ...releaseArtifacts.map(({ output }) => output),
    "--target",
    releaseCommit,
    "--title",
    title,
    "--notes-file",
    releaseNotesPath,
    ...(nightly ? ["--prerelease"] : ["--latest"]),
  ])

  console.log(`${title} built and published from ${branch} (${releaseDescription}).`)

  return { version, artifacts }
}

/**
 * stages an existing github release for testing: its binaries made store ready,
 * the reviewed notes committed, no tag and no stable release
 *
 * @param release release to ship
 *
 * @returns {{ version: string, artifacts: Artifact[] }} shipped version and artifacts
 */
const stageTesting = (release: ReusableRelease): { version: string; artifacts: Artifact[] } => {
  const artifacts = prepareReleaseArtifacts(release, platforms, artifactDirectory)

  run("git", ["add", "store.config.json"])

  // diff --cached --quiet exits non-zero when there are staged changes to commit
  if (!Bun.spawnSync(["git", "diff", "--cached", "--quiet", "--", "store.config.json"], { cwd: root }).success) {
    run("git", ["commit", "-m", "chore: update release notes"])
    run("git", ["push", "origin", branch])
  }

  console.log(`Shipping ${release.name} for testing without rebuilding.`)

  return { version: release.version, artifacts }
}

const { version, artifacts } = reused
  ? testing
    ? stageTesting(reused)
    : shipRelease(reused)
  : await buildRelease()

for (const { output } of artifacts) console.log(`Artifact: ${output}`)

const iosArtifact = artifacts.find(({ platform }) => platform === "ios")

if (submit && iosArtifact) {
  console.log(`Submitting Cooler v${version} to App Store Connect/TestFlight...`)

  // the shared submit step, the same one the eas workflow runs
  run("bun", ["scripts/submit-ios.ts", iosArtifact.output])

  if (testing) {
    console.log("Testing release: the App Store listing stays as is.")
  } else if (pushMetadata) {
    // Sync the store listing + the "What's New" (store.config.json) that was
    // reviewed and confirmed earlier in this run. Only on demand (--push-metadata).
    console.log("Pushing store metadata (listing + What's New) to App Store Connect...")
    run("bunx", ["eas-cli@latest", "metadata:push", "--non-interactive"])
    console.log("Store listing and What's New synced to App Store Connect.")
  } else {
    console.log(
      "Store metadata (listing + What's New) was not pushed. Push it on demand with " +
        "`bun release --ios --push-metadata`, or directly with `eas metadata:push` " +
        "after reviewing store.config.json (`eas metadata:lint`)."
    )
  }
}

const androidBundle = artifacts.find(({ output }) => output.endsWith(".aab"))

// store steps after the uploads run on, so one store failing never skips the other's
const failedSteps: string[] = []

/**
 * runs a store step, noting a failure instead of ending the release
 *
 * @param label what the step does, for the summary
 * @param step the step
 */
const storeStep = (label: string, step: () => void) => {
  try {
    step()
  } catch (error) {
    console.error(`${label} failed: ${error instanceof Error ? error.message : String(error)}`)
    failedSteps.push(label)
  }
}

if (submit && androidBundle) {
  console.log(`Submitting Cooler v${version} to Google Play...`)

  // the shared submit step, the same one the eas workflow runs
  run("bun", ["scripts/submit-android.ts", androidBundle.output])

  // supply needs a release on the internal track for the listing, which the
  // upload above just created
  if (testing) {
    console.log("Testing release: the Google Play listing stays as is.")
  } else if (pushPlayListing) {
    console.log("Pushing the Google Play listing (metadata/android)...")
    storeStep("Google Play listing (bun scripts/play.ts listing)", () =>
      run("bun", ["scripts/play.ts", "listing"])
    )
  } else {
    console.log(
      "The Google Play listing was not pushed. Push it on demand with " +
        "`bun release --android --push-metadata`, or directly with `bun scripts/play.ts listing`."
    )
  }
}

// testing hands the ios build to every testflight group (with beta app review);
// the android bundle is already on internal testing
if (testing && iosArtifact) {
  console.log(`Sending Cooler v${version} to TestFlight testers...`)
  run("bun", ["scripts/review-ios.ts", iosArtifact.output, "--testflight-only"])
}

// store review, once every upload and listing push is done; android first, since
// ios waits for apple's processing
if (review && !testing) {
  if (androidBundle) {
    console.log(`Promoting Cooler v${version} from Google Play internal testing to production...`)
    storeStep("Google Play production promotion (bun scripts/play.ts promote --to production)", () =>
      run("bun", ["scripts/play.ts", "promote", "--to", "production"])
    )
  }

  if (iosArtifact) {
    console.log(`Sending Cooler v${version} to TestFlight testers and App Store review...`)
    storeStep(`App Store review (bun scripts/review-ios.ts ${iosArtifact.output})`, () =>
      run("bun", ["scripts/review-ios.ts", iosArtifact.output])
    )
  }
}

if (failedSteps.length) {
  console.error(
    `\nThese store steps failed, the rest of the release went through. Re-run them once fixed:\n${failedSteps
      .map((step) => `  - ${step}`)
      .join("\n")}`
  )
  process.exit(1)
}
