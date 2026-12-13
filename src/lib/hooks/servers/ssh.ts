import { isSshAvailable, testSshConnection } from "@/lib/ssh/client"
import {
  importCoolifySshCredential,
  removeSshCredential,
  saveSshCredential,
  trustSshHostKey,
  updateSshSettings,
  type SshCredentialInput,
  type SshSettingsInput,
} from "@/lib/ssh/credentials"
import { SshError, toSshError } from "@/lib/ssh/errors"
import { retrySshHydration, useSshHydration, useSshStore } from "@/lib/stores/ssh"
import type { SshCredential, SshHostKey } from "@/lib/types/ssh"
import { useCallback, useState } from "react"

export type SshTestResult = {
  hostKey: SshHostKey
  latencyMs: number
  /** kernel name and release, e.g. Linux 6.8.0 */
  system: string
}

/**
 * set up and check ssh access to a coolify server
 *
 * credentials can be imported from coolify, which needs an api token with
 * read:sensitive permission, or entered by hand. the host key is trusted on
 * the first connection and checked on every later one
 *
 * @param instanceId id of a coolify server from the data store
 *
 * @returns credential, last error and actions
 */
export const useSshAccess = (instanceId: string | undefined) => {
  const credential = useSshStore((state): SshCredential | null =>
    instanceId ? (state.credentials[instanceId] ?? null) : null
  )
  const hydration = useSshHydration((state) => state.status)
  const [isBusy, setIsBusy] = useState(false)
  const [error, setError] = useState<SshError | null>(null)

  const run = useCallback(
    async <T>(action: (id: string) => Promise<T>): Promise<T | null> => {
      if (!instanceId) {
        setError(new SshError("ERR_SSH_NOT_CONFIGURED", "No server was selected."))
        return null
      }

      setIsBusy(true)
      setError(null)
      try {
        return await action(instanceId)
      } catch (actionError) {
        setError(toSshError(actionError))
        return null
      } finally {
        setIsBusy(false)
      }
    },
    [instanceId]
  )

  /**
   * import host, user, port and key from coolify, then check the connection
   *
   * @returns connection check, or null when it failed
   */
  const importFromCoolify = useCallback(
    () =>
      run(async (id) => {
        await importCoolifySshCredential(id)
        return testSshConnection(id)
      }),
    [run]
  )

  /**
   * save connection details entered by hand, then check the connection
   *
   * @param input host, port, user and key
   *
   * @returns connection check, or null when it failed
   */
  const save = useCallback(
    (input: Omit<SshCredentialInput, "instanceId">) =>
      run(async (id) => {
        await saveSshCredential({ ...input, instanceId: id })
        return testSshConnection(id)
      }),
    [run]
  )

  /**
   * check the saved credential
   *
   * @returns connection check, or null when it failed
   */
  const test = useCallback(
    (): Promise<SshTestResult | null> => run(testSshConnection),
    [run]
  )

  /**
   * trust the key a server presented after a mismatch, e.g. after a rebuild
   *
   * @param hostKey key to trust, defaults to the one from the last mismatch
   * @param presentedTo the credential whose connection presented the key
   *
   * @returns connection check, or null when it failed
   */
  const trustHostKey = useCallback(
    (hostKey?: SshHostKey, presentedTo?: SshCredential) =>
      run(async (id) => {
        const fingerprint = hostKey?.fingerprint ?? error?.fingerprint
        if (!fingerprint)
          throw new SshError(
            "ERR_SSH_HOST_KEY_MISMATCH",
            "There is no new host key to trust."
          )

        // the type of the key being trusted, a rebuilt server may use a different one
        await trustSshHostKey(
          id,
          {
            fingerprint,
            algorithm:
              hostKey?.algorithm ?? (hostKey ? null : error?.algorithm) ?? "unknown",
          },
          presentedTo
        )
        return testSshConnection(id)
      }),
    [error?.algorithm, error?.fingerprint, run]
  )

  /**
   * change the address, user or proxy, keeping the saved key
   *
   * @param settings connection details
   *
   * @returns saved credential, or null when it failed
   */
  const updateSettings = useCallback(
    (settings: SshSettingsInput) => run((id) => updateSshSettings(id, settings)),
    [run]
  )

  /** forget the credential and delete its key */
  const remove = useCallback(() => run(removeSshCredential), [run])

  return {
    /** whether this build includes ssh, it is missing in expo go */
    isAvailable: isSshAvailable(),
    isLoading: hydration === "loading",
    /** saved settings could not be read, see `retryLoading` */
    loadFailed: hydration === "failed",
    retryLoading: retrySshHydration,
    isConfigured: credential !== null,
    credential,
    isBusy,
    error,
    importFromCoolify,
    save,
    test,
    trustHostKey,
    updateSettings,
    remove,
  }
}
