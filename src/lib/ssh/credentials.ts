import type { ServerData } from "@/lib/hooks/servers/connection"
import { coolifyGet } from "@/lib/coolify/request"
import { isDemoServer } from "@/lib/demo/runtime"
import { cloudflareHostname, sshDestination, sshHostFor } from "@/lib/ssh/address"
import { SshError } from "@/lib/ssh/errors"
import {
  cleanupSshSecrets,
  deleteSshSecret,
  LEGACY_GENERATION,
  listLegacySecretForRetirement,
  readSshSecret,
  releaseSshSecret,
  retireSshSecret,
  writeSshSecret,
} from "@/lib/ssh/secrets"
import { readSavedServerIds, useDataStore } from "@/lib/stores/data"
import { useSshHydration, useSshStore } from "@/lib/stores/ssh"
import type { Instance } from "@/lib/types/coolify"
import type { SshCredential, SshHostKey } from "@/lib/types/ssh"
import { FetchError } from "ofetch"

type CoolifyServerDetails = {
  ip?: unknown
  user?: unknown
  port?: unknown
  private_key_id?: unknown
  private_key_uuid?: unknown
}

type CoolifyPrivateKey = {
  id?: unknown
  uuid?: unknown
  private_key?: unknown
}

/** proxy settings a caller provides, the secret goes to the keychain */
export type SshProxyInput = {
  type: "cloudflare"
  hostname: string
  clientId?: string | null
  /** omit to keep the saved secret */
  clientSecret?: string | null
}

/** what a caller provides to save a credential */
export type SshCredentialInput = {
  instanceId: string
  host: string
  port: number
  username: string
  privateKey: string
  passphrase?: string | null
  /** proxy to connect through, null for direct, omit to keep the saved one */
  proxy?: SshProxyInput | null
}

/** connection details that can change without a new key */
export type SshSettingsInput = Pick<
  SshCredentialInput,
  "host" | "port" | "username" | "proxy"
>

const listeners = new Set<(instanceId: string) => void>()

/**
 * get notified when a credential changes or is removed
 *
 * the session pool uses this to drop connections made with old details
 *
 * @param listener called with the scoped server id
 *
 * @returns unsubscribe
 */
export const onSshCredentialChange = (
  listener: (instanceId: string) => void
): (() => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

const notify = (instanceId: string) => {
  for (const listener of listeners) listener(instanceId)
}

/**
 * find a coolify server and its connection
 *
 * @param instanceId scoped coolify server id
 *
 * @returns server and connection
 */
export const resolveSshTarget = (
  instanceId: string
): { instance: Instance; connection: ServerData } => {
  const { instances, servers } = useDataStore.getState()
  const instance = instances.find((item) => item.id === instanceId)
  const connection =
    instance && servers.find((server) => server.id === instance.connectionId)
  if (!instance || !connection)
    throw new SshError("ERR_SSH_NOT_CONFIGURED", "This server is no longer available.")

  return { instance, connection }
}

const queues = new Map<string, Promise<unknown>>()

/**
 * run changes to one credential one at a time
 *
 * a save reads the credential it replaces and retires its key, so two saves
 * at once could pair settings with a key the other one deleted
 *
 * @param instanceId scoped coolify server id
 * @param change the change to run
 *
 * @returns what the change returns
 */
const serialized = <T>(instanceId: string, change: () => Promise<T>): Promise<T> => {
  const run = (queues.get(instanceId) ?? Promise.resolve()).then(change, change)
  const settled = run.then(
    () => undefined,
    () => undefined
  )
  queues.set(instanceId, settled)
  void settled.then(() => {
    if (queues.get(instanceId) === settled) queues.delete(instanceId)
  })
  return run
}

/**
 * save a credential and its key
 *
 * a trusted host key is kept only while the server the client connects to
 * stays the same
 *
 * @param input connection details and key
 * @param source where the credential came from
 * @param coolifyKeyUuid coolify key it was imported from
 *
 * @returns saved credential
 */
export const saveSshCredential = (
  input: SshCredentialInput,
  source: SshCredential["source"] = "manual",
  coolifyKeyUuid: string | null = null
): Promise<SshCredential> =>
  serialized(input.instanceId, () => saveCredential(input, source, coolifyKeyUuid))

const saveCredential = async (
  input: SshCredentialInput,
  source: SshCredential["source"],
  coolifyKeyUuid: string | null
): Promise<SshCredential> => {
  const { instance } = resolveSshTarget(input.instanceId)
  const host = input.host.trim()
  const username = input.username.trim()
  const privateKey = input.privateKey.trim()
  if (!host) throw new SshError("ERR_SSH_NOT_CONFIGURED", "Enter the server address.")
  if (!username) throw new SshError("ERR_SSH_NOT_CONFIGURED", "Enter the SSH user.")
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65_535) {
    throw new SshError("ERR_SSH_NOT_CONFIGURED", "Enter a port between 1 and 65535.")
  }
  if (!privateKey.includes("PRIVATE KEY")) {
    throw new SshError(
      "ERR_SSH_KEY",
      "Paste the full private key, including its BEGIN and END lines."
    )
  }

  const previous = useSshStore.getState().credentials[input.instanceId]
  const previousSecret = previous
    ? await readSshSecret(input.instanceId, previous.secretGeneration ?? null)
    : null
  const passphrase = input.passphrase?.length ? input.passphrase : null

  // omitted proxy settings carry over, so importing again keeps a configured tunnel
  let proxy: SshCredential["proxy"] = previous?.proxy ?? null
  let proxyClientSecret = previousSecret?.proxyClientSecret ?? null
  if (input.proxy === null) {
    proxy = null
    proxyClientSecret = null
  } else if (input.proxy) {
    const hostname = cloudflareHostname(input.proxy.hostname)
    if (!hostname)
      throw new SshError("ERR_SSH_NOT_CONFIGURED", "Enter the Cloudflare hostname.")
    const clientId = input.proxy.clientId?.trim() || null

    // the token is sent before the server is verified, so a saved secret only goes back to the same tunnel and token
    const sameToken =
      !!previous?.proxy &&
      cloudflareHostname(previous.proxy.hostname) === hostname &&
      previous.proxy.clientId === clientId
    if (input.proxy.clientSecret !== undefined) {
      proxyClientSecret = input.proxy.clientSecret?.trim() || null
    } else if (!sameToken) {
      proxyClientSecret = null
    }
    if (!clientId) proxyClientSecret = null
    proxy = {
      type: "cloudflare",
      hostname,
      clientId,
      hasClientSecret: proxyClientSecret !== null,
    }
  }

  // the new key is written beside the old one, which stays until the credential points at it
  const generation = await writeSshSecret(input.instanceId, {
    privateKey,
    passphrase,
    proxyClientSecret,
  })

  let replaced: SshCredential | undefined
  let credential: SshCredential
  try {
    // compared with the credential as it is now, a pin learned while saving is kept
    replaced = useSshStore.getState().credentials[input.instanceId]
    const keepsHostKey =
      replaced !== undefined &&
      sshDestination(replaced) === sshDestination({ host, port: input.port, proxy })

    credential = {
      instanceId: input.instanceId,
      connectionId: instance.connectionId,
      host,
      port: input.port,
      username,
      source,
      coolifyKeyUuid,
      hasPassphrase: passphrase !== null,
      proxy,
      hostKey: keepsHostKey ? (replaced?.hostKey ?? null) : null,
      secretGeneration: generation,
      updatedAt: Date.now(),
    }
    // a first version key is listed before nothing points at it, so cleanup can always find it
    if (replaced && replaced.secretGeneration == null)
      await listLegacySecretForRetirement(input.instanceId)
    await useSshStore.getState().commitCredential(credential)
  } catch (error) {
    await retireSshSecret(input.instanceId, generation).catch(() => undefined)
    throw error instanceof SshError
      ? error
      : new SshError("ERR_SSH_NOT_CONFIGURED", "Could not save the SSH settings.")
  } finally {
    releaseSshSecret(input.instanceId, generation)
  }

  // the old key goes only once the new one is saved, a failure leaves it for cleanup
  if (replaced) {
    void retireSshSecret(input.instanceId, replaced.secretGeneration ?? null).catch(
      (error) => console.warn("[ssh] could not delete the previous key:", error)
    )
  }
  notify(input.instanceId)

  return credential
}

/**
 * change how a server is reached, keeping its saved key
 *
 * @param instanceId scoped coolify server id
 * @param settings address, user and proxy
 *
 * @returns saved credential
 */
export const updateSshSettings = (
  instanceId: string,
  settings: SshSettingsInput
): Promise<SshCredential> =>
  serialized(instanceId, async () => {
    const previous = useSshStore.getState().credentials[instanceId]
    const secret = previous
      ? await readSshSecret(instanceId, previous.secretGeneration ?? null)
      : null
    if (!previous || !secret) {
      throw new SshError("ERR_SSH_NOT_CONFIGURED", "Set up SSH for this server first.")
    }

    return saveCredential(
      {
        instanceId,
        ...settings,
        privateKey: secret.privateKey,
        passphrase: secret.passphrase,
      },
      previous.source,
      previous.coolifyKeyUuid
    )
  })

const removals = new Map<string, Promise<void>>()

/**
 * forget a credential and delete its key
 *
 * open sessions close first. the credential stays listed until its key is
 * gone, so a failed deletion can be retried from the same screen
 *
 * @param instanceId scoped coolify server id
 */
export const removeSshCredential = (instanceId: string): Promise<void> => {
  const running = removals.get(instanceId)
  if (running) return running

  const removal = serialized(instanceId, async () => {
    notify(instanceId)
    try {
      await deleteSshSecret(instanceId)
      await useSshStore.getState().removeCredential(instanceId)
    } catch (error) {
      throw error instanceof SshError
        ? error
        : new SshError(
            "ERR_SSH_NOT_CONFIGURED",
            "Could not delete the SSH key from this device. Try again."
          )
    }
    notify(instanceId)
  }).finally(() => removals.delete(instanceId))

  removals.set(instanceId, removal)
  return removal
}

/**
 * whether a credential is being removed, its key may already be partly gone
 *
 * @param instanceId scoped coolify server id
 */
export const isSshCredentialRemoving = (instanceId: string): boolean =>
  removals.has(instanceId)

/**
 * trust a host key after the user confirmed it, e.g. after a server was rebuilt
 *
 * @param instanceId scoped coolify server id
 * @param hostKey key to trust
 * @param presentedTo the credential whose connection presented the key, it is only trusted for that one
 */
export const trustSshHostKey = async (
  instanceId: string,
  hostKey: SshHostKey,
  presentedTo?: SshCredential
): Promise<void> => {
  // reported as trusted only once it is on disk, a restart must not bring the old key back
  let pinned: boolean
  try {
    pinned = await useSshStore
      .getState()
      .pinHostKey(instanceId, { ...hostKey, pinnedAt: Date.now() }, presentedTo)
  } catch (error) {
    throw error instanceof SshError
      ? error
      : new SshError(
          "ERR_SSH_NOT_CONFIGURED",
          "Could not save the new host key. Try again."
        )
  }
  // the settings changed since the key was presented, it may belong to another server
  if (!pinned)
    throw new SshError(
      "ERR_SSH_HOST_KEY_MISMATCH",
      "The connection settings changed since this key was presented. Connect again to check it."
    )
  notify(instanceId)
}

const text = (value: unknown): string =>
  typeof value === "string" || typeof value === "number" ? String(value).trim() : ""

const importErrorMessage = (error: unknown): string => {
  if (error instanceof FetchError && error.status === 401)
    return "The Coolify API token is no longer valid."
  if (error instanceof FetchError && error.status === 403) {
    return "Importing the key needs a Coolify API token with read:sensitive permission."
  }
  if (error instanceof FetchError && error.status === 404)
    return "Coolify could not find this server."

  return "Could not load the server's SSH details from Coolify."
}

/**
 * import a server's ssh details and key from coolify
 *
 * coolify reports the key it uses to manage the server, which only tokens
 * with read:sensitive permission can read
 *
 * @param instanceId scoped coolify server id
 *
 * @returns saved credential
 */
export const importCoolifySshCredential = async (
  instanceId: string
): Promise<SshCredential> => {
  const { instance, connection } = resolveSshTarget(instanceId)
  if (isDemoServer(connection))
    throw new SshError("ERR_SSH_UNAVAILABLE", "SSH isn't available in the demo.")

  try {
    const server = await coolifyGet<CoolifyServerDetails>(
      connection,
      `servers/${encodeURIComponent(instance.uuid)}`
    )
    const keyUuid = text(server.private_key_uuid)
    const keyId = text(server.private_key_id)

    // only this server's key is fetched, the list holds every key of the team
    let key: CoolifyPrivateKey | undefined
    if (keyUuid) {
      key = await coolifyGet<CoolifyPrivateKey>(
        connection,
        `security/keys/${encodeURIComponent(keyUuid)}`
      ).catch((error: unknown) => {
        if (error instanceof FetchError && error.status === 404) return undefined
        throw error
      })
    }
    // older coolify versions only report the numeric id, which the list is searched for
    if (!key && keyId) {
      const keys = await coolifyGet<unknown>(connection, "security/keys")
      if (!Array.isArray(keys))
        throw new SshError("ERR_SSH_IMPORT", "Coolify returned invalid key data.")
      key = (keys as CoolifyPrivateKey[]).find((item) => text(item.id) === keyId)
    }
    if (!key)
      throw new SshError(
        "ERR_SSH_IMPORT",
        "Coolify did not report a key for this server."
      )

    const privateKey = text(key.private_key)
    if (!privateKey.includes("PRIVATE KEY")) {
      throw new SshError(
        "ERR_SSH_IMPORT",
        "Importing the key needs a Coolify API token with read:sensitive permission."
      )
    }

    const port = Number(text(server.port) || 22)
    return await saveSshCredential(
      {
        instanceId,
        host: sshHostFor(text(server.ip), connection.endpoint),
        port: Number.isInteger(port) ? port : 22,
        username: text(server.user) || "root",
        privateKey,
      },
      "coolify",
      text(key.uuid) || null
    )
  } catch (error) {
    throw error instanceof SshError
      ? error
      : new SshError("ERR_SSH_IMPORT", importErrorMessage(error))
  }
}

let cleanedUp = false
let pruning = false
let pruneRetry: ReturnType<typeof setTimeout> | null = null
let pruneRetries = 0

// how long until a removal that is not on disk yet is checked again, and how often
const PRUNE_RETRY_MS = 2_000
const MAX_PRUNE_RETRIES = 15

/**
 * forget every ssh credential of a coolify connection, deleting their keys
 *
 * @param connectionId removed coolify connection
 */
export const removeSshCredentialsForConnection = async (
  connectionId: string
): Promise<void> => {
  const ids = Object.values(useSshStore.getState().credentials)
    .filter((credential) => credential.connectionId === connectionId)
    .map((credential) => credential.instanceId)
  const results = await Promise.allSettled(ids.map((id) => removeSshCredential(id)))
  const failed = results.find((result) => result.status === "rejected")
  if (failed) throw failed.reason
}

/**
 * delete credentials of coolify connections that were removed
 *
 * runs whenever either store changes, once both have loaded. keys are only
 * erased once the connection is also gone from disk, so a removal that never
 * got saved cannot take its ssh access with it. a removal that failed keeps its
 * credential, so the next run tries again. once per launch, keys left behind
 * by interrupted saves or removals are deleted too
 */
const pruneOrphanedCredentials = () => {
  const data = useDataStore.getState()
  const ssh = useSshStore.getState()
  if (!data.hasHydrated || useSshHydration.getState().status !== "ready") return

  const connectionIds = new Set(data.servers.map((server) => server.id))
  const orphans = Object.values(ssh.credentials).filter(
    (credential) =>
      !connectionIds.has(credential.connectionId) && !removals.has(credential.instanceId)
  )
  if (orphans.length === 0) pruneRetries = 0
  if (orphans.length > 0 && !pruning) {
    pruning = true
    void readSavedServerIds()
      .then((saved) => {
        let pending = saved === null
        for (const credential of orphans) {
          if (saved?.has(credential.connectionId)) {
            // the removal is not on disk yet
            pending = true
            continue
          }
          if (!saved) continue
          void removeSshCredential(credential.instanceId).catch((error) =>
            console.warn("[ssh] could not remove a credential:", error)
          )
        }
        // after that, the next change to either store checks again
        if (pending && !pruneRetry && pruneRetries < MAX_PRUNE_RETRIES) {
          pruneRetries++
          pruneRetry = setTimeout(() => {
            pruneRetry = null
            pruneOrphanedCredentials()
          }, PRUNE_RETRY_MS)
        }
      })
      .finally(() => {
        pruning = false
      })
  }

  if (cleanedUp) return
  cleanedUp = true
  void cleanupSshSecrets((instanceId, generation) => {
    const credential = useSshStore.getState().credentials[instanceId]
    // a listed first version key stays while a credential still uses it
    return generation === LEGACY_GENERATION
      ? credential !== undefined && credential.secretGeneration == null
      : credential?.secretGeneration === generation
  }).catch((error) => console.warn("[ssh] key cleanup failed:", error))
}

useDataStore.subscribe(pruneOrphanedCredentials)
useSshStore.subscribe(pruneOrphanedCredentials)
useSshHydration.subscribe(pruneOrphanedCredentials)
