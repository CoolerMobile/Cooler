import type { SshErrorCode } from "@/modules/cooler-ssh"

export type SshErrorKind =
  | SshErrorCode
  /** the native module is missing, e.g. in expo go */
  | "ERR_SSH_UNAVAILABLE"
  /** no credential is saved for the server */
  | "ERR_SSH_NOT_CONFIGURED"
  /** the credential could not be imported from coolify */
  | "ERR_SSH_IMPORT"

/** a failed ssh operation with a short, user facing message */
export class SshError extends Error {
  constructor(
    readonly code: SshErrorKind,
    message: string,
    /** fingerprint the server presented, set for host key mismatches */
    readonly fingerprint: string | null = null,
    /** key type the server presented, set for host key mismatches when known */
    readonly algorithm: string | null = null
  ) {
    super(message)
    this.name = "SshError"
  }
}

const NATIVE_CODES: readonly string[] = [
  "ERR_SSH_CONNECT",
  "ERR_SSH_AUTH",
  "ERR_SSH_KEY",
  "ERR_SSH_TIMEOUT",
  "ERR_SSH_SESSION",
  "ERR_SSH_EXEC",
  "ERR_SSH_HOST_KEY_MISMATCH",
]

/**
 * the message the module threw, without the wrappers expo adds
 *
 * ios reports `FunctionCallException: Calling the 'connect' function has
 * failed → Caused by: SshException: <message>`
 *
 * @param message native error message
 *
 * @returns innermost message
 */
export const nativeErrorMessage = (message: string): string => {
  const innermost = message.split(/→\s*Caused by:\s*/).at(-1) ?? message
  return innermost
    .replace(/^\s*\w*(Exception|Error):\s*/, "")
    .replace(/\s*\(at .+:\d+\)\s*$/, "")
    .trim()
}

/**
 * turn any thrown value into an ssh error
 *
 * @param error thrown value, usually a coded native error
 *
 * @returns classified error
 */
export const toSshError = (error: unknown): SshError => {
  if (error instanceof SshError) return error

  const code = (error as { code?: unknown } | null)?.code
  const message =
    error instanceof Error ? nativeErrorMessage(error.message) : "The SSH request failed."
  if (typeof code === "string" && NATIVE_CODES.includes(code)) {
    if (code !== "ERR_SSH_HOST_KEY_MISMATCH")
      return new SshError(code as SshErrorCode, message)

    // the module reports `(<algorithm> SHA256:...)`, the type lets a rebuilt server be pinned with its new key type
    const match = message.match(/\((?:([\w@.+-]+)\s+)?(SHA256:[A-Za-z0-9+/]+)\)/)
    const algorithm = match?.[1] && match[1] !== "unknown" ? match[1] : null
    const fingerprint = match?.[2] ?? message.match(/SHA256:[A-Za-z0-9+/]+/)?.[0] ?? null
    return new SshError(code, message, fingerprint, algorithm)
  }

  return new SshError("ERR_SSH_CONNECT", "The SSH request failed.")
}
