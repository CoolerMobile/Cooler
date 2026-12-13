import type { SshCredential } from "@/lib/types/ssh"

/**
 * where a credential's connection actually goes
 *
 * through a cloudflare tunnel only the tunnel hostname decides it, the
 * address and port are then only shown in the terminal
 *
 * @param credential destination fields of a credential
 *
 * @returns destination key, equal for credentials that reach the same server
 */
export const sshDestination = (
  credential: Pick<SshCredential, "host" | "port" | "proxy">
): string =>
  // host names are case insensitive, a case only edit still reaches the same server
  credential.proxy
    ? `cloudflare:${cloudflareHostname(credential.proxy.hostname)}`
    : `direct:${credential.host.trim().toLowerCase()}:${credential.port}`

// addresses coolify uses for the server it runs on, unreachable from a phone
const LOCAL_ADDRESSES = ["host.docker.internal", "localhost", "127.0.0.1", "::1", ""]

/**
 * address to reach a server at from the phone
 *
 * coolify's own host is stored as a docker internal name, so the coolify
 * dashboard's host name is used instead
 *
 * @param ip address coolify reports
 * @param endpoint coolify dashboard url
 *
 * @returns host name or address
 */
export const sshHostFor = (ip: string, endpoint: string): string => {
  const host = ip.trim()
  if (!LOCAL_ADDRESSES.includes(host.toLowerCase())) return host

  try {
    return new URL(endpoint).hostname
  } catch {
    return host
  }
}

/**
 * normalize a cloudflare hostname
 *
 * accepts what users copy from `cloudflared access ssh --hostname` or a url,
 * lowercased since dns names are case insensitive
 *
 * @param hostname typed hostname
 *
 * @returns bare host name
 */
export function cloudflareHostname(hostname: string): string {
  return hostname
    .trim()
    .replace(/^[a-z]+:\/\//i, "")
    .replace(/[/?#].*$/, "")
    .toLowerCase()
}
