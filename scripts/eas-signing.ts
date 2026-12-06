import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/**
 * isolates the eas signing keychain for local ios builds
 *
 * eas signs with the generic "iPhone Distribution" identity and exports with
 * no signing certificate, which xcode also resolves to any other distribution
 * cert it can see. locally that picks the login keychain's "Apple
 * Distribution" cert over the one eas imports, and both the archive and the
 * export fail with "provisioning profile doesn't include signing certificate"
 *
 * `isolate` runs as the post-install hook, after eas imports its cert into a
 * temporary keychain, copies apple's wwdr intermediates into it and leaves
 * only that keychain in the user search list.
 * `restore` runs as the on-complete hook (on success and on error) and puts
 * the original list back. a list left over by an interrupted build is
 * restored on the next run. eas workers have no login keychain to clash with,
 * so it only isolates locally
 *
 * if a build is killed before restoring, run `bun scripts/eas-signing.ts restore`
 */

const statePath = join(tmpdir(), "cooler-eas-keychains.json")
const easKeychainPattern = /eas-build-[\w-]+\.keychain$/
const intermediateName = "Apple Worldwide Developer Relations Certification Authority"

/**
 * runs a command and returns its stdout
 *
 * @param command command and arguments
 *
 * @returns {string} stdout
 */
const run = (command: string[]): string => {
  const result = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe" })

  if (result.exitCode !== 0) {
    throw new Error(`${command.join(" ")} failed:\n${result.stderr.toString().trim()}`)
  }

  return result.stdout.toString()
}

/**
 * reads the user keychain search list
 *
 * @returns {string[]} keychain paths
 */
const searchList = (): string[] =>
  [...run(["security", "list-keychains", "-d", "user"]).matchAll(/"([^"]+)"/g)].map(([, path]) => path)

/**
 * replaces the user keychain search list
 *
 * @param keychains keychain paths
 */
const setSearchList = (keychains: string[]) => {
  run(["security", "list-keychains", "-d", "user", "-s", ...keychains])
}

/**
 * puts back the search list saved by `isolate`, skipping keychains eas has
 * since deleted
 *
 * @returns {boolean} whether a saved list was restored
 */
const restore = (): boolean => {
  if (!existsSync(statePath)) {
    return false
  }

  const saved = JSON.parse(readFileSync(statePath, "utf8")) as string[]
  const keychains = saved.filter((path) => !easKeychainPattern.test(path) || existsSync(path))

  setSearchList(keychains)
  rmSync(statePath)

  return true
}

/**
 * copies apple's wwdr intermediate certs into the eas keychain
 *
 * codesign needs them to build the signing chain, and xcode installs the
 * current ones in the login keychain, which isolation hides
 *
 * @param keychains keychains to copy from
 * @param target eas keychain path
 *
 * @returns {number} certs copied
 */
const copyIntermediates = (keychains: string[], target: string): number => {
  const scratch = mkdtempSync(join(tmpdir(), "cooler-wwdr-"))
  let copied = 0

  try {
    for (const keychain of keychains) {
      const pems = run(["security", "find-certificate", "-a", "-p", "-c", intermediateName, keychain]).match(
        /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g
      )

      for (const pem of pems ?? []) {
        const path = join(scratch, `${copied}.pem`)

        writeFileSync(path, `${pem}\n`)

        // a cert the keychain already has is reported as a duplicate, which is fine
        const result = Bun.spawnSync(["security", "import", path, "-k", target, "-t", "cert"], {
          stdout: "pipe",
          stderr: "pipe",
        })

        if (result.exitCode === 0) {
          copied += 1
        }
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }

  return copied
}

/**
 * leaves only this build's eas keychain in the search list
 */
const isolate = () => {
  if (process.env.EAS_BUILD_PLATFORM !== "ios") {
    console.log("Skipped keychain isolation because this is not an iOS build.")
    return
  }

  if (process.env.EAS_BUILD_RUNNER === "eas-build") {
    console.log("Skipped keychain isolation because EAS workers have no login keychain.")
    return
  }

  if (restore()) {
    console.log("Restored the keychain search list left over by an interrupted build.")
  }

  const original = searchList()

  // fastlane appends each new keychain, so the last one is this build's
  const keychain = original.filter((path) => easKeychainPattern.test(path)).at(-1)

  if (!keychain) {
    console.log("Skipped keychain isolation because no EAS keychain was found.")
    return
  }

  const copied = copyIntermediates(
    original.filter((path) => path !== keychain),
    keychain
  )

  writeFileSync(statePath, JSON.stringify(original))
  setSearchList([keychain])
  console.log(
    `Isolated ${keychain} for signing with ${copied} WWDR intermediate${copied === 1 ? "" : "s"}; the search list is restored when the build completes.`
  )
}

const command = Bun.argv[2]

if (command === "isolate") {
  isolate()
} else if (command === "restore") {
  console.log(restore() ? "Restored the keychain search list." : "No keychain search list to restore.")
} else {
  throw new Error("Usage: bun scripts/eas-signing.ts <isolate|restore>")
}
