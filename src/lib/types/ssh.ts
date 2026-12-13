/** a server host key */
export type SshHostKey = {
  /** key type, e.g. ssh-ed25519 */
  algorithm: string
  /** openssh style fingerprint, e.g. SHA256:abc */
  fingerprint: string
}

/** a host key trusted for a server */
export type SshHostKeyPin = SshHostKey & {
  pinnedAt: number
}

/**
 * how a server is reached when it has no direct ssh access
 *
 * the service token secret is kept in the keychain, never here
 */
export type SshProxy = {
  type: "cloudflare"
  /** hostname routed to the server's ssh port by a cloudflare tunnel */
  hostname: string
  /** cloudflare access service token id */
  clientId: string | null
  hasClientSecret: boolean
}

/** where a credential came from */
export type SshCredentialSource = "coolify" | "manual"

/**
 * how to reach a coolify server over ssh
 *
 * the private key and passphrase are kept in the keychain, never here
 */
export type SshCredential = {
  /** scoped coolify server id, see `Instance.id` */
  instanceId: string
  /** saved coolify connection the server belongs to */
  connectionId: string
  host: string
  port: number
  username: string
  source: SshCredentialSource
  /** coolify private key the credential was imported from */
  coolifyKeyUuid: string | null
  hasPassphrase: boolean
  /** proxy to connect through, null for a direct connection */
  proxy: SshProxy | null
  /** trusted host key, pinned on first connect */
  hostKey: SshHostKeyPin | null
  /**
   * keychain generation holding the key, see `@/lib/ssh/secrets`
   *
   * missing on credentials saved by the first version, which used one fixed key
   */
  secretGeneration?: string | null
  updatedAt: number
}
