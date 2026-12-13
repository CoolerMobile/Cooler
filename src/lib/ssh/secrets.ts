import * as SecureStore from "expo-secure-store"

// securestore can reject values above 2048 bytes on some devices
const CHUNK_SIZE = 1_800

const OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK,
}

/** what is kept in the keychain for a credential */
export type SshSecret = {
  privateKey: string
  passphrase: string | null
  /** cloudflare access service token secret */
  proxyClientSecret: string | null
}

/**
 * securestore key for an instance
 *
 * keys may only hold letters, digits and `._-`
 *
 * @param instanceId scoped coolify server id
 *
 * @returns storage key
 */
const secretKey = (instanceId: string) =>
  `ssh-key.${instanceId.replace(/[^A-Za-z0-9._-]/g, "_")}`

const chunkCount = async (key: string): Promise<number> => {
  const count = Number(await SecureStore.getItemAsync(key, OPTIONS))
  return Number.isInteger(count) && count > 0 ? count : 0
}

/**
 * remove the secret of an instance
 *
 * @param instanceId scoped coolify server id
 */
export const deleteSshSecret = async (instanceId: string): Promise<void> => {
  const key = secretKey(instanceId)
  const count = await chunkCount(key)

  await Promise.all(
    Array.from({ length: count }, (_, index) =>
      SecureStore.deleteItemAsync(`${key}.${index}`, OPTIONS)
    )
  )
  await SecureStore.deleteItemAsync(key, OPTIONS)
}

/**
 * store the secret of an instance, split into chunks small enough for every device
 *
 * @param instanceId scoped coolify server id
 * @param secret private key and passphrase
 */
export const writeSshSecret = async (
  instanceId: string,
  secret: SshSecret
): Promise<void> => {
  const key = secretKey(instanceId)
  const value = JSON.stringify(secret)
  const chunks = Array.from(
    { length: Math.ceil(value.length / CHUNK_SIZE) },
    (_, index) => value.slice(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE)
  )

  await deleteSshSecret(instanceId)
  await Promise.all(
    chunks.map((chunk, index) =>
      SecureStore.setItemAsync(`${key}.${index}`, chunk, OPTIONS)
    )
  )

  // the count is written last, so a partial write never reads as a complete secret
  await SecureStore.setItemAsync(key, String(chunks.length), OPTIONS)
}

/**
 * read the secret of an instance
 *
 * @param instanceId scoped coolify server id
 *
 * @returns secret, or null when none is stored or it is incomplete
 */
export const readSshSecret = async (instanceId: string): Promise<SshSecret | null> => {
  const key = secretKey(instanceId)
  const count = await chunkCount(key)
  if (count === 0) return null

  const chunks = await Promise.all(
    Array.from({ length: count }, (_, index) =>
      SecureStore.getItemAsync(`${key}.${index}`, OPTIONS)
    )
  )
  if (chunks.some((chunk) => chunk === null)) return null

  try {
    const secret = JSON.parse(chunks.join("")) as Partial<SshSecret>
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
