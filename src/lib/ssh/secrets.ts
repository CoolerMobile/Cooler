import * as SecureStore from "expo-secure-store"

// securestore can reject values above 2048 bytes on some devices
const CHUNK_SIZE = 1_800

const OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK,
}

/**
 * every generation written per instance, with its chunk count
 *
 * entries are added before any chunk is written and removed after the last one
 * is deleted, so interrupted writes and removals can always be found again
 */
const INDEX_KEY = "ssh-secrets"

// keys of the first version, still read and deleted so earlier setups keep working
const LEGACY_PREFIX = "ssh-key."

/**
 * index name of a first version key waiting to be deleted
 *
 * generated names are base36, so this one never collides
 */
export const LEGACY_GENERATION = "legacy"

/** what is kept in the keychain for a credential */
export type SshSecret = {
  privateKey: string
  passphrase: string | null
  /** cloudflare access service token secret */
  proxyClientSecret: string | null
}

type IndexEntry = { generation: string; chunks: number }
type SecretIndex = Record<string, IndexEntry[]>

/**
 * scoped id as hex
 *
 * securestore keys may only hold letters, digits and `._-`, hex keeps every
 * id distinct within that alphabet
 *
 * @param instanceId scoped coolify server id
 *
 * @returns hex string
 */
const encodeId = (instanceId: string): string =>
  Array.from(new TextEncoder().encode(instanceId), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("")

// counts and chunks live in separate namespaces, so no chunk can alias a count
const countKey = (instanceId: string, generation: string) =>
  `ssh-secret.${encodeId(instanceId)}.${generation}`

const chunkKey = (instanceId: string, generation: string, index: number) =>
  `ssh-chunk.${encodeId(instanceId)}.${generation}.${index}`

const legacyKey = (instanceId: string) =>
  `${LEGACY_PREFIX}${instanceId.replace(/[^A-Za-z0-9._-]/g, "_")}`

const newGeneration = () =>
  `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`

/** generations written but not yet referenced by a saved credential */
const held = new Set<string>()
const holdKey = (instanceId: string, generation: string) => `${instanceId}\n${generation}`

const readIndex = async (): Promise<SecretIndex> => {
  const raw = await SecureStore.getItemAsync(INDEX_KEY, OPTIONS)
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object") return {}

    const index: SecretIndex = {}
    for (const [instanceId, entries] of Object.entries(parsed)) {
      if (!Array.isArray(entries)) continue
      index[instanceId] = entries.filter(
        (entry): entry is IndexEntry =>
          typeof entry?.generation === "string" && Number.isInteger(entry?.chunks)
      )
    }
    return index
  } catch {
    return {}
  }
}

// index changes run one at a time, so concurrent saves never drop each other's entries
let indexQueue: Promise<unknown> = Promise.resolve()

/**
 * change the index
 *
 * @param change returns the new entries of one instance
 * @param instanceId scoped coolify server id
 */
const updateIndex = (
  instanceId: string,
  change: (entries: IndexEntry[]) => IndexEntry[]
): Promise<void> => {
  const run = indexQueue.then(async () => {
    const index = await readIndex()
    const entries = change(index[instanceId] ?? [])
    if (entries.length > 0) index[instanceId] = entries
    else delete index[instanceId]
    await SecureStore.setItemAsync(INDEX_KEY, JSON.stringify(index), OPTIONS)
  })
  indexQueue = run.catch(() => undefined)
  return run
}

const chunkCount = async (key: string): Promise<number> => {
  const count = Number(await SecureStore.getItemAsync(key, OPTIONS))
  return Number.isInteger(count) && count > 0 ? count : 0
}

/**
 * delete one generation of a secret
 *
 * its count goes first, so a generation that is only partly deleted never
 * reads as complete, and it leaves the index last, so a failure can be retried
 *
 * @param instanceId scoped coolify server id
 * @param generation generation to delete
 */
export const deleteSshSecretGeneration = async (
  instanceId: string,
  generation: string
): Promise<void> => {
  if (generation === LEGACY_GENERATION) {
    await deleteLegacySecret(instanceId)
    await updateIndex(instanceId, (entries) =>
      entries.filter((item) => item.generation !== LEGACY_GENERATION)
    )
    return
  }

  const entry = (await readIndex())[instanceId]?.find(
    (item) => item.generation === generation
  )
  const count = Math.max(
    entry?.chunks ?? 0,
    await chunkCount(countKey(instanceId, generation))
  )

  await SecureStore.deleteItemAsync(countKey(instanceId, generation), OPTIONS)
  await Promise.all(
    Array.from({ length: count }, (_, index) =>
      SecureStore.deleteItemAsync(chunkKey(instanceId, generation, index), OPTIONS)
    )
  )
  await updateIndex(instanceId, (entries) =>
    entries.filter((item) => item.generation !== generation)
  )
}

/**
 * delete a secret stored by the first version
 *
 * @param instanceId scoped coolify server id
 */
async function deleteLegacySecret(instanceId: string): Promise<void> {
  const key = legacyKey(instanceId)
  const count = await chunkCount(key)
  // the count is the only record of these chunks, so it goes last and a failure can be retried
  await Promise.all(
    Array.from({ length: count }, (_, index) =>
      SecureStore.deleteItemAsync(`${key}.${index}`, OPTIONS)
    )
  )
  await SecureStore.deleteItemAsync(key, OPTIONS)
}

/**
 * delete every generation of a secret, e.g. when its credential is removed
 *
 * @param instanceId scoped coolify server id
 */
export const deleteSshSecret = async (instanceId: string): Promise<void> => {
  // the first version's key goes too, listed or not
  await deleteLegacySecret(instanceId)
  const entries = (await readIndex())[instanceId] ?? []
  for (const { generation } of entries) {
    await deleteSshSecretGeneration(instanceId, generation)
  }
}

/**
 * list the first version's key for deletion, before a credential stops pointing at it
 *
 * once listed, cleanup finishes the deletion even if the app closes first
 *
 * @param instanceId scoped coolify server id
 */
export const listLegacySecretForRetirement = (instanceId: string): Promise<void> =>
  updateIndex(instanceId, (entries) =>
    entries.some((item) => item.generation === LEGACY_GENERATION)
      ? entries
      : [...entries, { generation: LEGACY_GENERATION, chunks: 0 }]
  )

/**
 * replace an older generation once the credential uses a newer one
 *
 * @param instanceId scoped coolify server id
 * @param generation generation to drop, null for the first version's key
 */
export const retireSshSecret = (
  instanceId: string,
  generation: string | null
): Promise<void> => deleteSshSecretGeneration(instanceId, generation ?? LEGACY_GENERATION)

/**
 * store a secret as a new generation, split into chunks small enough for every device
 *
 * the generation it replaces stays untouched, so a failed write never loses a
 * working key. the new one is held from cleanup until `releaseSshSecret`
 *
 * @param instanceId scoped coolify server id
 * @param secret private key and passphrase
 *
 * @returns generation the credential should reference
 */
export const writeSshSecret = async (
  instanceId: string,
  secret: SshSecret
): Promise<string> => {
  const generation = newGeneration()
  const value = JSON.stringify(secret)
  const chunks = Array.from(
    { length: Math.ceil(value.length / CHUNK_SIZE) },
    (_, index) => value.slice(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE)
  )

  held.add(holdKey(instanceId, generation))
  try {
    // listed first, so even an interrupted write can be found and deleted
    await updateIndex(instanceId, (entries) => [
      ...entries,
      { generation, chunks: chunks.length },
    ])
    await Promise.all(
      chunks.map((chunk, index) =>
        SecureStore.setItemAsync(chunkKey(instanceId, generation, index), chunk, OPTIONS)
      )
    )

    // the count is written last, so a partial write never reads as a complete secret
    await SecureStore.setItemAsync(
      countKey(instanceId, generation),
      String(chunks.length),
      OPTIONS
    )
    return generation
  } catch (error) {
    held.delete(holdKey(instanceId, generation))
    await deleteSshSecretGeneration(instanceId, generation).catch(() => undefined)
    throw error
  }
}

/**
 * end the hold on a written generation, once its credential was saved or dropped
 *
 * @param instanceId scoped coolify server id
 * @param generation generation from `writeSshSecret`
 */
export const releaseSshSecret = (instanceId: string, generation: string) => {
  held.delete(holdKey(instanceId, generation))
}

const parseSecret = (value: string): SshSecret | null => {
  try {
    const secret = JSON.parse(value) as Partial<SshSecret>
    if (typeof secret.privateKey !== "string" || !secret.privateKey) return null

    return {
      privateKey: secret.privateKey,
      passphrase: typeof secret.passphrase === "string" ? secret.passphrase : null,
      proxyClientSecret:
        typeof secret.proxyClientSecret === "string" ? secret.proxyClientSecret : null,
    }
  } catch {
    return null
  }
}

/**
 * read the secret a credential references
 *
 * @param instanceId scoped coolify server id
 * @param generation generation from the credential, null for the first version's key
 *
 * @returns secret, or null when none is stored or it is incomplete
 */
export const readSshSecret = async (
  instanceId: string,
  generation: string | null
): Promise<SshSecret | null> => {
  const count = await chunkCount(
    generation === null ? legacyKey(instanceId) : countKey(instanceId, generation)
  )
  if (count === 0) return null

  const chunks = await Promise.all(
    Array.from({ length: count }, (_, index) =>
      SecureStore.getItemAsync(
        generation === null
          ? `${legacyKey(instanceId)}.${index}`
          : chunkKey(instanceId, generation, index),
        OPTIONS
      )
    )
  )
  if (chunks.some((chunk) => chunk === null)) return null

  return parseSecret(chunks.join(""))
}

/**
 * delete generations no saved credential references
 *
 * catches writes and removals that were interrupted, e.g. by the app closing
 *
 * @param isInUse whether a credential references a generation
 */
export const cleanupSshSecrets = async (
  isInUse: (instanceId: string, generation: string) => boolean
): Promise<void> => {
  const index = await readIndex()
  for (const [instanceId, entries] of Object.entries(index)) {
    for (const { generation } of entries) {
      if (held.has(holdKey(instanceId, generation)) || isInUse(instanceId, generation))
        continue
      await deleteSshSecretGeneration(instanceId, generation).catch((error) =>
        console.warn("[ssh] could not delete an unused key:", error)
      )
    }
  }
}
