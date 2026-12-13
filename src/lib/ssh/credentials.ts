import type { ServerData } from "@/lib/hooks/servers/connection"
import { coolifyGet } from "@/lib/coolify/request"
import { isDemoServer } from "@/lib/demo/runtime"
import { cloudflareHostname, sshHostFor } from "@/lib/ssh/address"
import { SshError } from "@/lib/ssh/errors"
import { deleteSshSecret, readSshSecret, writeSshSecret } from "@/lib/ssh/secrets"
import { useDataStore } from "@/lib/stores/data"
import { useSshStore } from "@/lib/stores/ssh"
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

/**
 * save a credential and its key
 *
 * a trusted host key is kept only while the address the client connects to
 * stays the same
 *
 * @param input connection details and key
 * @param source where the credential came from
 * @param coolifyKeyUuid coolify key it was imported from
 *
 * @returns saved credential
 */
export const saveSshCredential = async (
  input: SshCredentialInput,
  source: SshCredential["source"] = "manual",
  coolifyKeyUuid: string | null = null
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
  const previousSecret = previous ? await readSshSecret(input.instanceId) : null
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
    if (input.proxy.clientSecret !== undefined) {
      proxyClientSecret = input.proxy.clientSecret?.trim() || null
    }
    const clientId = input.proxy.clientId?.trim() || null
    if (!clientId) proxyClientSecret = null
    proxy = {
      type: "cloudflare",
      hostname,
      clientId,
      hasClientSecret: proxyClientSecret !== null,
    }
  }

  const keepsHostKey =
    previous?.host === host &&
    previous.port === input.port &&
    previous.proxy?.hostname === proxy?.hostname

  await writeSshSecret(input.instanceId, { privateKey, passphrase, proxyClientSecret })

  const credential: SshCredential = {
    instanceId: input.instanceId,
    connectionId: instance.connectionId,
    host,
    port: input.port,
    username,
    source,
    coolifyKeyUuid,
    hasPassphrase: passphrase !== null,
    proxy,
    hostKey: keepsHostKey ? previous.hostKey : null,
    updatedAt: Date.now(),
  }
  useSshStore.getState().setCredential(credential)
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
export const updateSshSettings = async (
  instanceId: string,
  settings: SshSettingsInput
): Promise<SshCredential> => {
  const previous = useSshStore.getState().credentials[instanceId]
  const secret = await readSshSecret(instanceId)
  if (!previous || !secret) {
    throw new SshError("ERR_SSH_NOT_CONFIGURED", "Set up SSH for this server first.")
  }

  return saveSshCredential(
    {
      instanceId,
      ...settings,
      privateKey: secret.privateKey,
      passphrase: secret.passphrase,
    },
    previous.source,
    previous.coolifyKeyUuid
  )
}

/**
 * forget a credential and delete its key
 *
 * @param instanceId scoped coolify server id
 */
export const removeSshCredential = async (instanceId: string): Promise<void> => {
  useSshStore.getState().removeCredential(instanceId)
  notify(instanceId)
  await deleteSshSecret(instanceId)
}

/**
 * trust a host key after the user confirmed it, e.g. after a server was rebuilt
 *
 * @param instanceId scoped coolify server id
 * @param hostKey key to trust
 */
export const trustSshHostKey = (instanceId: string, hostKey: SshHostKey) => {
  useSshStore.getState().pinHostKey(instanceId, { ...hostKey, pinnedAt: Date.now() })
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
    const [server, keys] = await Promise.all([
      coolifyGet<CoolifyServerDetails>(
        connection,
        `servers/${encodeURIComponent(instance.uuid)}`
      ),
      coolifyGet<unknown>(connection, "security/keys"),
    ])
    if (!Array.isArray(keys))
      throw new SshError("ERR_SSH_IMPORT", "Coolify returned invalid key data.")

    const keyUuid = text(server.private_key_uuid)
    const keyId = text(server.private_key_id)
    const key = (keys as CoolifyPrivateKey[]).find(
      (item) =>
        (keyUuid && text(item.uuid) === keyUuid) || (keyId && text(item.id) === keyId)
    )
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

/**
 * delete credentials of coolify connections that were removed
 *
 * runs whenever either store changes, once both have loaded
 */
const pruneOrphanedCredentials = () => {
  const data = useDataStore.getState()
  const ssh = useSshStore.getState()
  if (!data.hasHydrated || !ssh.hasHydrated) return

  const connectionIds = new Set(data.servers.map((server) => server.id))
  for (const credential of Object.values(ssh.credentials)) {
    if (!connectionIds.has(credential.connectionId))
      void removeSshCredential(credential.instanceId)
  }
}

useDataStore.subscribe(pruneOrphanedCredentials)
useSshStore.subscribe(pruneOrphanedCredentials)
