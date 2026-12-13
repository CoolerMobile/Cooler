import { secureStorage } from "@/lib/hooks/secure"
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
   * a failed write restores the credential it replaced
   */
  commitCredential: (credential: SshCredential) => Promise<void>
  /**
   * trust a host key for a credential
   *
   * @param expected only pin while this is still the saved credential
   *
   * @returns whether the key was pinned
   */
  pinHostKey: (
    instanceId: string,
    hostKey: SshHostKeyPin,
    expected?: SshCredential
  ) => boolean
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
 * ssh connection details per coolify server
 *
 * only metadata is kept here, the private key and passphrase are stored
 * separately through `@/lib/ssh/secrets`
 */
export const useSshStore = create<SshState>()(
  persist(
    (setState, getState) => {
      /**
       * write the credentials now, the middleware's own write cannot be awaited
       *
       * @param credentials credentials to write
       */
      const persistCredentials = async (credentials: Record<string, SshCredential>) => {
        const version = useSshStore.persist.getOptions().version ?? 0
        // the same shape the middleware writes and reads
        await secureStorage.setItem(
          STORE_NAME,
          JSON.stringify({ state: { credentials }, version })
        )
      }

      /**
       * apply a change and write it, undoing it when the write fails
       *
       * @param instanceId credential that changes
       * @param next its new value, undefined to remove it
       */
      const commit = async (instanceId: string, next: SshCredential | undefined) => {
        requireLoaded()
        const previous = getState().credentials[instanceId]
        const replace = (value: SshCredential | undefined) =>
          setState((state) => {
            const { [instanceId]: _current, ...rest } = state.credentials
            return { credentials: value ? { ...rest, [instanceId]: value } : rest }
          })

        replace(next)
        try {
          await persistCredentials(getState().credentials)
        } catch (error) {
          // only undone while nothing replaced it in the meantime
          if (getState().credentials[instanceId] === next) replace(previous)
          throw error
        }
      }

      return {
        credentials: {},
        commitCredential: (credential) => commit(credential.instanceId, credential),
        pinHostKey: (instanceId, hostKey, expected) => {
          const credential = getState().credentials[instanceId]
          if (!credential || (expected && credential !== expected)) return false
          if (useSshHydration.getState().status !== "ready") return false

          setState((state) => ({
            credentials: {
              ...state.credentials,
              [instanceId]: { ...credential, hostKey, updatedAt: Date.now() },
            },
          }))
          return true
        },
        removeCredential: (instanceId) => commit(instanceId, undefined),
      }
    },
    {
      name: STORE_NAME,
      // the middleware writes after every change without waiting, commits wait on their own write instead
      storage: createJSONStorage(() => ({
        ...secureStorage,
        setItem: (key: string, value: string) =>
          Promise.resolve(secureStorage.setItem(key, value)).catch((error: unknown) =>
            console.warn("[ssh] could not save ssh settings:", error)
          ),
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
