import { secureStorage } from "@/lib/hooks/secure"
import type { SshCredential, SshHostKeyPin } from "@/lib/types/ssh"
import { create } from "zustand"
import { createJSONStorage, persist } from "zustand/middleware"

type SshState = {
  /** credentials keyed by scoped coolify server id, private keys live in the keychain */
  credentials: Record<string, SshCredential>
  hasHydrated: boolean
  setCredential: (credential: SshCredential) => void
  pinHostKey: (instanceId: string, hostKey: SshHostKeyPin) => void
  removeCredential: (instanceId: string) => void
  setHasHydrated: (hasHydrated: boolean) => void
}

/**
 * ssh connection details per coolify server
 *
 * only metadata is kept here, the private key and passphrase are stored
 * separately through `@/lib/ssh/secrets`
 */
export const useSshStore = create<SshState>()(
  persist(
    (setState) => ({
      credentials: {},
      hasHydrated: false,
      setCredential: (credential) =>
        setState((state) => ({
          credentials: { ...state.credentials, [credential.instanceId]: credential },
        })),
      pinHostKey: (instanceId, hostKey) =>
        setState((state) => {
          const credential = state.credentials[instanceId]
          if (!credential) return state

          return {
            credentials: {
              ...state.credentials,
              [instanceId]: { ...credential, hostKey, updatedAt: Date.now() },
            },
          }
        }),
      removeCredential: (instanceId) =>
        setState((state) => {
          const { [instanceId]: _removed, ...credentials } = state.credentials
          return { credentials }
        }),
      setHasHydrated: (hasHydrated) => setState({ hasHydrated }),
    }),
    {
      name: "cooler-ssh",
      storage: createJSONStorage(() => secureStorage),
      partialize: ({ credentials }) => ({ credentials }),
      onRehydrateStorage: () => (state, error) => {
        if (error) console.error("[ssh] hydration failed:", error)
        state?.setHasHydrated(true)
      },
    }
  )
)
