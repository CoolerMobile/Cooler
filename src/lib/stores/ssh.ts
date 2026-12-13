import { secureStorage } from "@/lib/hooks/secure"
import { sshDestination } from "@/lib/ssh/address"
import { SshError } from "@/lib/ssh/errors"
import type { SshCredential, SshHostKeyPin } from "@/lib/types/ssh"
import { create } from "zustand"
import { createJSONStorage, persist } from "zustand/middleware"

const STORE_NAME = "cooler-ssh"

/**
 * where loading the saved ssh settings stands
 *
 * - `loading` not read yet
 * - `ready` read, or nothing was saved
 * - `failed` the keychain could not be read, nothing may be written until a retry works
 */
export type SshHydrationStatus = "loading" | "ready" | "failed"

/**
 * loading state of the ssh store
 *
 * kept apart from it, since any change to a persisted store is written back
 * and would replace the settings that failed to load with an empty set
 */
export const useSshHydration = create<{ status: SshHydrationStatus }>(() => ({
  status: "loading",
}))

type SshState = {
  /** credentials keyed by scoped coolify server id, private keys live in the keychain */
  credentials: Record<string, SshCredential>
  /**
   * save a credential, resolving once it is on disk
   *
   * it only takes effect once written, so nothing connects with a credential
   * that failed to save and a failed write leaves the saved one in place
   */
  commitCredential: (credential: SshCredential) => Promise<void>
  /**
   * trust a host key for a credential, resolving once it is on disk
   *
   * @param expected only pin while this is still the saved credential
   *
   * @returns whether the key was pinned
   */
  pinHostKey: (
    instanceId: string,
    hostKey: SshHostKeyPin,
    expected?: SshCredential
  ) => Promise<boolean>
  /** forget a credential, resolving once that is on disk */
  removeCredential: (instanceId: string) => Promise<void>
}

/** refuse writes while the saved settings are unknown, they would replace them */
const requireLoaded = () => {
  if (useSshHydration.getState().status !== "ready")
    throw new SshError(
      "ERR_SSH_NOT_CONFIGURED",
      "SSH settings couldn't be loaded. Try again."
    )
}

/**
 * credentials with one changed
 *
 * @param credentials current credentials
 * @param instanceId credential that changes
 * @param next its new value, undefined to remove it
 */
const withChange = (
  credentials: Record<string, SshCredential>,
  instanceId: string,
  next: SshCredential | undefined
) => {
  const { [instanceId]: _current, ...rest } = credentials
  return next ? { ...rest, [instanceId]: next } : rest
}

/**
 * ssh connection details per coolify server
 *
 * only metadata is kept here, the private key and passphrase are stored
 * separately through `@/lib/ssh/secrets`. every server shares one record, so
 * all writes go through one queue that reads the latest set, writes it and
 * only then publishes it
 */
export const useSshStore = create<SshState>()(
  persist(
    (setState, getState) => {
      let writes: Promise<unknown> = Promise.resolve()

      /**
       * change the credentials, one change at a time
       *
       * @param change returns the new set from the latest one, or null to leave it
       *
       * @returns whether anything was written
       */
      const write = (
        change: (
          credentials: Record<string, SshCredential>
        ) => Record<string, SshCredential> | null
      ): Promise<boolean> => {
        const run = writes.then(async () => {
          requireLoaded()
          const next = change(getState().credentials)
          if (!next) return false

          const version = useSshStore.persist.getOptions().version ?? 0
          // the same shape the middleware reads back
          await secureStorage.setItem(
            STORE_NAME,
            JSON.stringify({ state: { credentials: next }, version })
          )
          setState({ credentials: next })
          return true
        })
        writes = run.catch(() => undefined)
        return run
      }

      /**
       * write a change to one credential
       *
       * @param instanceId credential that changes
       * @param next its new value, undefined to remove it
       */
      const commit = async (instanceId: string, next: SshCredential | undefined) => {
        await write((credentials) => {
          const current = credentials[instanceId]
          // a key pinned for the same destination before this write is kept
          const applied =
            next &&
            !next.hostKey &&
            current?.hostKey &&
            sshDestination(current) === sshDestination(next)
              ? { ...next, hostKey: current.hostKey }
              : next
          return withChange(credentials, instanceId, applied)
        })
      }

      return {
        credentials: {},
        commitCredential: (credential) => commit(credential.instanceId, credential),
        pinHostKey: (instanceId, hostKey, expected) =>
          write((credentials) => {
            const credential = credentials[instanceId]
            if (!credential || (expected && credential !== expected)) return null
            return withChange(credentials, instanceId, {
              ...credential,
              hostKey,
              updatedAt: Date.now(),
            })
          }),
        removeCredential: (instanceId) => commit(instanceId, undefined),
      }
    },
    {
      name: STORE_NAME,
      // the store writes on its own and waits for it, the middleware only loads
      storage: createJSONStorage(() => ({
        ...secureStorage,
        setItem: () => undefined,
      })),
      partialize: ({ credentials }) => ({ credentials }),
      onRehydrateStorage: () => (_state, error) => {
        if (error) console.error("[ssh] hydration failed:", error)
        useSshHydration.setState({ status: error ? "failed" : "ready" })
      },
    }
  )
)

/** read the saved settings again, after they failed to load */
export const retrySshHydration = () => {
  useSshHydration.setState({ status: "loading" })
  void useSshStore.persist.rehydrate()
}
