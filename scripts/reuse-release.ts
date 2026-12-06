import { mkdirSync, renameSync, rmSync } from "node:fs"
import { join } from "node:path"
import { resignForAppStore } from "./resign-ios"

/**
 * ships the binaries of an existing github release instead of rebuilding them
 *
 * a store release can take a tested nightly as is: its ipa is re-signed for the
 * app store (scripts/resign-ios.ts) and its app bundle goes to google play
 * unchanged. only releases newer than the last stable one, reachable from HEAD
 * and carrying a binary for every platform being released are offered
 */

type Platform = "android" | "ios"

export type ReusableRelease = {
  tag: string
  name: string
  version: string
  commit: string
  createdAt: string
  ipa?: string
  aab?: string
  apk?: string
}

export type ReusedArtifact = {
  platform: Platform
  output: string
}

const root = join(import.meta.dir, "..")
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

/**
 * runs a command from the repo root and returns its stdout
 *
 * @param command command and arguments
 *
 * @returns {string} stdout
 */
const run = (command: string[]): string => {
  const result = Bun.spawnSync(command, { cwd: root, stdout: "pipe", stderr: "pipe" })

  if (result.exitCode !== 0) {
    throw new Error(`${command.join(" ")} failed:\n${result.stderr.toString().trim()}`)
  }

  return result.stdout.toString()
}

/**
 * runs a command from the repo root and reports whether it succeeded
 *
 * @param command command and arguments
 *
 * @returns {boolean} success
 */
const succeeds = (command: string[]): boolean => Bun.spawnSync(command, { cwd: root, stdout: "ignore", stderr: "ignore" }).success

/**
 * compares two semantic versions
 *
 * @param a version
 * @param b version
 *
 * @returns {number} negative, zero or positive like a sort comparator
 */
const compareVersions = (a: string, b: string): number => {
  const [left, right] = [a, b].map((version) => version.split(".").map(Number))

  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) {
      return left[index] - right[index]
    }
  }

  return 0
}

/**
 * lists the github releases a store release can ship
 *
 * @param platforms platforms being released
 *
 * @returns {ReusableRelease[]} newest first
 */
export const reusableReleases = (platforms: Platform[]): ReusableRelease[] => {
  // releases are tagged on github, so their tags may not be here yet
  run(["git", "fetch", "--tags", "--quiet", "origin"])

  const latestStable = run(["git", "tag", "--list", "v[0-9]*", "--sort=-v:refname"])
    .split("\n")
    .map((tag) => tag.slice(1))
    .find((version) => versionPattern.test(version))

  const listed = JSON.parse(run(["gh", "release", "list", "--limit", "20", "--json", "tagName,name,createdAt"])) as {
    tagName: string
    name: string
    createdAt: string
  }[]

  return listed.flatMap(({ tagName, name, createdAt }) => {
    const version = tagName.replace(/^(nightly-)?v/, "")

    // the stores only take versions newer than the last stable release
    if (!versionPattern.test(version) || (latestStable && compareVersions(version, latestStable) <= 0)) {
      return []
    }

    const commit = succeeds(["git", "rev-parse", "--verify", "--quiet", `${tagName}^{commit}`])
      ? run(["git", "rev-parse", `${tagName}^{commit}`]).trim()
      : undefined

    // the shipped code has to be on this branch
    if (!commit || !succeeds(["git", "merge-base", "--is-ancestor", commit, "HEAD"])) {
      return []
    }

    const assets = (
      JSON.parse(run(["gh", "release", "view", tagName, "--json", "assets"])) as { assets: { name: string }[] }
    ).assets.map(({ name: asset }) => asset)

    const release: ReusableRelease = {
      tag: tagName,
      name,
      version,
      commit,
      createdAt,
      ipa: assets.find((asset) => asset.endsWith("-ios.ipa")),
      aab: assets.find((asset) => asset.endsWith("-android.aab")),
      apk: assets.find((asset) => asset.endsWith("-android.apk")),
    }

    if ((platforms.includes("ios") && !release.ipa) || (platforms.includes("android") && !release.aab)) {
      return []
    }

    return [release]
  })
}

/**
 * asks whether to ship an existing github release or build a new one
 *
 * @param platforms platforms being released
 *
 * @returns {ReusableRelease | undefined} the release to ship, or undefined to build
 */
export const pickRelease = (platforms: Platform[]): ReusableRelease | undefined => {
  if (!process.stdin.isTTY) {
    console.log("No terminal to choose a GitHub release from; building a new release.")
    return undefined
  }

  console.log("Looking for GitHub releases to ship...")

  const releases = reusableReleases(platforms)

  if (releases.length === 0) {
    console.log(`No GitHub release newer than the last stable one has ${platforms.join(" and ")} binaries; building a new release.`)
    return undefined
  }

  console.log("\nShip an existing GitHub release, or build a new one?\n")

  releases.forEach(({ name, tag, commit, createdAt }, index) => {
    console.log(`  ${index + 1}) ${name}  (${tag}, built from ${commit.slice(0, 7)} on ${createdAt.slice(0, 10)})`)
  })

  console.log("  n) Build a new release\n")

  for (;;) {
    const range = releases.length === 1 ? "1" : `1-${releases.length}`
    const answer = (prompt(`Choice [${range}/n]:`) ?? "").trim().toLowerCase()

    if (answer === "n" || answer === "new") {
      return undefined
    }

    const release = releases[Number(answer) - 1]

    if (/^\d+$/.test(answer) && release) {
      return release
    }

    console.log(`Pick a number from 1 to ${releases.length}, or n to build.`)
  }
}

/**
 * downloads a release's binaries and makes them store ready under the stable
 * release's names: the ipa re-signed for the app store, the bundle and apk as is
 *
 * @param release release to ship
 * @param platforms platforms being released
 * @param directory artifacts directory
 *
 * @returns {ReusedArtifact[]} the store ready artifacts
 */
export const prepareReleaseArtifacts = (
  release: ReusableRelease,
  platforms: Platform[],
  directory: string
): ReusedArtifact[] => {
  const downloads = join(directory, "reused")

  rmSync(downloads, { recursive: true, force: true })
  mkdirSync(downloads, { recursive: true })

  const wanted = [
    ...(platforms.includes("ios") ? [release.ipa] : []),
    ...(platforms.includes("android") ? [release.aab, release.apk] : []),
  ].filter((asset): asset is string => Boolean(asset))

  console.log(`Downloading ${wanted.join(", ")} from ${release.tag}...`)

  run(["gh", "release", "download", release.tag, "--dir", downloads, "--clobber", ...wanted.flatMap((asset) => ["--pattern", asset])])

  const stableName = (extension: string, platform: Platform) =>
    join(directory, `Cooler-release-${release.version}-${platform}.${extension}`)

  const artifacts: ReusedArtifact[] = []

  if (platforms.includes("ios") && release.ipa) {
    const output = stableName("ipa", "ios")

    rmSync(output, { force: true })
    resignForAppStore(join(downloads, release.ipa), output)
    artifacts.push({ platform: "ios", output })
  }

  if (platforms.includes("android")) {
    for (const asset of [release.apk, release.aab]) {
      if (!asset) {
        continue
      }

      const output = stableName(asset.endsWith(".aab") ? "aab" : "apk", "android")

      renameSync(join(downloads, asset), output)
      artifacts.push({ platform: "android", output })
    }
  }

  rmSync(downloads, { recursive: true, force: true })

  return artifacts
}
