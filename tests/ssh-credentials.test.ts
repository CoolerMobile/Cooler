import { beforeEach, describe, expect, mock, test } from "bun:test"
import { create } from "zustand"

// the keychain, with switches to make writes or deletes fail
const keychain = new Map<string, string>()
const failures = { set: null as RegExp | null, delete: null as RegExp | null }

mock.module("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK: 0,
  getItemAsync: async (key: string) => keychain.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    if (failures.set?.test(key)) throw new Error(`write failed: ${key}`)
    keychain.set(key, value)
  },
  deleteItemAsync: async (key: string) => {
    if (failures.delete?.test(key)) throw new Error(`delete failed: ${key}`)
    keychain.delete(key)
  },
}))

// the persisted credential metadata goes through the same keychain
const storage = {
  getItem: async (key: string) => keychain.get(`store:${key}`) ?? null,
  setItem: async (key: string, value: string) => {
    if (failures.set?.test(`store:${key}`)) throw new Error("store write failed")
    keychain.set(`store:${key}`, value)
  },
  removeItem: async (key: string) => {
    keychain.delete(`store:${key}`)
  },
}
// mocks are shared across test files, so both storages are provided
mock.module("@/lib/hooks/secure", () => ({
  secureStorage: storage,
  migratingSecureStorage: storage,
}))

mock.module("@/lib/demo/runtime", () => ({
  isDemoServer: () => false,
  demoCoolifyRequest: async () => ({}),
}))

const INSTANCE = "conn-1:server-a"
mock.module("@/lib/stores/data", () => ({
  useDataStore: create(() => ({
    hasHydrated: true,
    servers: [{ id: "conn-1", endpoint: "https://coolify.example.com" }],
    instances: [
      { id: INSTANCE, uuid: "server-a", connectionId: "conn-1" },
      { id: "conn-1:node:a", uuid: "node:a", connectionId: "conn-1" },
      { id: "conn-1:node_a", uuid: "node_a", connectionId: "conn-1" },
    ],
  })),
}))

const { useSshHydration, useSshStore } = await import("@/lib/stores/ssh")
const { readSshSecret, cleanupSshSecrets } = await import("@/lib/ssh/secrets")
const { saveSshCredential, updateSshSettings, removeSshCredential } =
  await import("@/lib/ssh/credentials")

const KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----"

const input = (overrides: Partial<Parameters<typeof saveSshCredential>[0]> = {}) => ({
  instanceId: INSTANCE,
  host: "203.0.113.10",
  port: 22,
  username: "root",
  privateKey: KEY,
  ...overrides,
})

const credential = (instanceId = INSTANCE) =>
  useSshStore.getState().credentials[instanceId]

const secretOf = (instanceId = INSTANCE) =>
  readSshSecret(instanceId, credential(instanceId)?.secretGeneration ?? null)

/** keychain keys that hold key material, the index and counts included */
const secretKeys = () => [...keychain.keys()].filter((key) => key.startsWith("ssh-"))

beforeEach(async () => {
  failures.set = null
  failures.delete = null
  keychain.clear()
  useSshHydration.setState({ status: "ready" })
  useSshStore.setState({ credentials: {} })
  // settle the persist write the reset above started
  await Promise.resolve()
})

describe("ssh secrets", () => {
  test("ids that only differ in punctuation keep separate keys", async () => {
    await saveSshCredential(input({ instanceId: "conn-1:node:a", privateKey: `${KEY}1` }))
    await saveSshCredential(input({ instanceId: "conn-1:node_a", privateKey: `${KEY}2` }))

    expect((await secretOf("conn-1:node:a"))?.privateKey).toBe(`${KEY}1`)
    expect((await secretOf("conn-1:node_a"))?.privateKey).toBe(`${KEY}2`)
  })

  test("a failed key write keeps the working key and settings", async () => {
    await saveSshCredential(input())
    const before = credential()
    const keysBefore = secretKeys().sort()

    failures.set = /^ssh-chunk\./
    await expect(saveSshCredential(input({ privateKey: `${KEY}new` }))).rejects.toThrow()

    expect(credential()).toBe(before)
    expect((await secretOf())?.privateKey).toBe(KEY)
    // nothing of the failed write is left behind
    expect(secretKeys().sort()).toEqual(keysBefore)
  })

  test("a failed settings write restores the previous credential and drops the new key", async () => {
    await saveSshCredential(input())
    const before = credential()
    const keysBefore = secretKeys().sort()

    failures.set = /^store:/
    await expect(
      updateSshSettings(INSTANCE, { host: "198.51.100.7", port: 22, username: "root" })
    ).rejects.toThrow("Could not save the SSH settings.")

    expect(credential()).toBe(before)
    expect((await secretOf())?.privateKey).toBe(KEY)
    expect(secretKeys().sort()).toEqual(keysBefore)
  })

  test("replacing a key deletes the old one only after the new one is saved", async () => {
    await saveSshCredential(input())
    const first = credential().secretGeneration!
    await saveSshCredential(input({ privateKey: `${KEY}2` }))
    const second = credential().secretGeneration!

    // the old key goes in the background
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(second).not.toBe(first)
    expect(await readSshSecret(INSTANCE, first)).toBeNull()
    expect((await readSshSecret(INSTANCE, second))?.privateKey).toBe(`${KEY}2`)
  })

  test("cleanup deletes keys no credential uses", async () => {
    await saveSshCredential(input())
    const used = credential().secretGeneration
    await saveSshCredential(input({ instanceId: "conn-1:node:a" }))
    useSshStore.setState({ credentials: { [INSTANCE]: credential() } })

    await cleanupSshSecrets(
      (instanceId, generation) => credential(instanceId)?.secretGeneration === generation
    )
    expect(secretKeys().some((key) => key.includes(used!))).toBe(true)
    expect(await readSshSecret("conn-1:node:a", null)).toBeNull()
    const index = JSON.parse(keychain.get("ssh-secrets") ?? "{}")
    expect(Object.keys(index)).toEqual([INSTANCE])
  })
})

describe("ssh credentials", () => {
  test("a host key pinned while settings are saved is kept", async () => {
    await saveSshCredential(input())
    const pin = { algorithm: "ssh-ed25519", fingerprint: "SHA256:abc", pinnedAt: 1 }

    const saving = updateSshSettings(INSTANCE, {
      host: "203.0.113.10",
      port: 22,
      username: "deploy",
    })
    useSshStore.getState().pinHostKey(INSTANCE, pin)
    await saving

    expect(credential().username).toBe("deploy")
    expect(credential().hostKey).toEqual(pin)
  })

  test("a pin is dropped when the destination changes", async () => {
    await saveSshCredential(input())
    useSshStore.getState().pinHostKey(INSTANCE, {
      algorithm: "ssh-ed25519",
      fingerprint: "SHA256:abc",
      pinnedAt: 1,
    })

    await updateSshSettings(INSTANCE, {
      host: "198.51.100.7",
      port: 22,
      username: "root",
    })
    expect(credential().hostKey).toBeNull()
  })

  test("a stale connection cannot pin a key on a newer credential", async () => {
    await saveSshCredential(input())
    const stale = credential()
    await updateSshSettings(INSTANCE, {
      host: "198.51.100.7",
      port: 22,
      username: "root",
    })

    const pinned = useSshStore
      .getState()
      .pinHostKey(
        INSTANCE,
        { algorithm: "ssh-ed25519", fingerprint: "SHA256:old", pinnedAt: 1 },
        stale
      )
    expect(pinned).toBe(false)
    expect(credential().hostKey).toBeNull()
  })

  test("a saved tunnel secret is only kept for the same hostname and token", async () => {
    const proxy = {
      type: "cloudflare" as const,
      hostname: "ssh.example.com",
      clientId: "id",
    }
    await saveSshCredential(input({ proxy: { ...proxy, clientSecret: "secret" } }))

    await updateSshSettings(INSTANCE, { ...input(), proxy })
    expect((await secretOf())?.proxyClientSecret).toBe("secret")
    expect(credential().proxy?.hasClientSecret).toBe(true)

    await updateSshSettings(INSTANCE, {
      ...input(),
      proxy: { ...proxy, hostname: "evil.example.net" },
    })
    expect((await secretOf())?.proxyClientSecret).toBeNull()
    expect(credential().proxy?.hasClientSecret).toBe(false)
  })

  test("a changed token id does not reuse the secret either", async () => {
    const proxy = {
      type: "cloudflare" as const,
      hostname: "ssh.example.com",
      clientId: "id",
    }
    await saveSshCredential(input({ proxy: { ...proxy, clientSecret: "secret" } }))

    await updateSshSettings(INSTANCE, {
      ...input(),
      proxy: { ...proxy, clientId: "other" },
    })
    expect((await secretOf())?.proxyClientSecret).toBeNull()
  })

  test("a failed removal keeps the credential so it can be retried", async () => {
    await saveSshCredential(input())

    failures.delete = /^ssh-chunk\./
    await expect(removeSshCredential(INSTANCE)).rejects.toThrow("Try again")
    expect(credential()).toBeDefined()

    failures.delete = null
    await removeSshCredential(INSTANCE)
    expect(credential()).toBeUndefined()
    expect(secretKeys().filter((key) => key !== "ssh-secrets")).toEqual([])
  })

  test("nothing is written while the saved settings could not be loaded", async () => {
    useSshHydration.setState({ status: "failed" })
    await expect(saveSshCredential(input())).rejects.toThrow("couldn't be loaded")
    expect(credential()).toBeUndefined()
  })
})
