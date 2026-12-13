import { NativeModule, requireNativeView, requireOptionalNativeModule } from "expo"
import type { ComponentType } from "react"
import type { ViewProps } from "react-native"

/** reaches a server through cloudflare access, like `cloudflared access ssh --hostname` */
export type SshProxyOptions = {
  type: "cloudflare"
  /** hostname routed to the server's ssh port by a cloudflare tunnel */
  hostname: string
  /** cloudflare access service token, for hostnames protected by access */
  clientId?: string | null
  clientSecret?: string | null
}

/** options for opening an ssh connection */
export type SshConnectOptions = {
  host: string
  port: number
  username: string
  /** private key text, ed25519 or rsa */
  privateKey: string
  passphrase?: string | null
  /** sha256 fingerprint to pin, null accepts and reports the presented key */
  hostKeyFingerprint?: string | null
  /** key type of the pinned fingerprint, e.g. ssh-ed25519 */
  hostKeyAlgorithm?: string | null
  timeoutMs?: number
  /** reach the server through a proxy instead of a direct connection */
  proxy?: SshProxyOptions | null
}

/** a server host key */
export type SshHostKey = {
  algorithm: string
  /** openssh style fingerprint, e.g. SHA256:abc */
  fingerprint: string
}

export type SshConnectResult = {
  sessionId: string
  hostKey: SshHostKey
}

export type SshExecResult = {
  stdout: string
  stderr: string
  /** null when the server sent no exit status */
  exitCode: number | null
  /** whether output was dropped past the native cap */
  truncated: boolean
}

export type SshStreamDataEvent = {
  streamId: string
  stream: "stdout" | "stderr"
  data: string
}

export type SshStreamEndEvent = {
  streamId: string
  exitCode: number | null
}

export type SshDisconnectEvent = {
  sessionId: string
}

/** the app's own resource use */
export type SshProcessStats = {
  /** cpu time used by the whole app since launch, in ms */
  cpuMs: number
  /** memory footprint, in bytes */
  memoryBytes: number
  /** ios thermal state, 0 nominal to 3 critical, always 0 on android */
  thermalState: number
}

/** error codes thrown by the native module */
export type SshErrorCode =
  | "ERR_SSH_CONNECT"
  | "ERR_SSH_AUTH"
  | "ERR_SSH_KEY"
  | "ERR_SSH_TIMEOUT"
  | "ERR_SSH_SESSION"
  | "ERR_SSH_EXEC"
  | "ERR_SSH_HOST_KEY_MISMATCH"

type CoolerSshEvents = {
  onStreamData: (event: SshStreamDataEvent) => void
  onStreamEnd: (event: SshStreamEndEvent) => void
  onDisconnect: (event: SshDisconnectEvent) => void
}

declare class CoolerSshModule extends NativeModule<CoolerSshEvents> {
  connect(options: SshConnectOptions): Promise<SshConnectResult>
  exec(sessionId: string, command: string, timeoutMs: number): Promise<SshExecResult>
  startStream(sessionId: string, command: string): Promise<string>
  /** start an interactive login shell on an xterm-256color pseudo terminal */
  startShell(sessionId: string, cols: number, rows: number): Promise<string>
  /** send input to a shell stream */
  writeStream(streamId: string, data: string): Promise<void>
  /** tell a shell stream its terminal size changed */
  resizeStream(streamId: string, cols: number, rows: number): Promise<void>
  stopStream(streamId: string): Promise<void>
  disconnect(sessionId: string): Promise<void>
  isConnected(sessionId: string): boolean
  /** the app's cpu time, memory footprint and thermal state, for measurements */
  getProcessStats(): SshProcessStats
}

/** the native module, null in expo go and on the web */
export const CoolerSsh = requireOptionalNativeModule<CoolerSshModule>("CoolerSsh")

/** a terminal row for the native renderer */
export type TerminalRowsLine = {
  text: string
  /** triples of cells, utf16 length and style index */
  runs: number[]
}

export type TerminalRowsProps = ViewProps & {
  lines: TerminalRowsLine[]
  /** one `fg|bg|flags` entry per style index, flags add 1 bold, 2 italic, 4 underline */
  palette: string[]
  fontSize: number
  lineHeight: number
  /** index of the first given line among every row the view spans */
  firstRow: number
  /** every row the view spans, drawn or not */
  rowCount: number
  /** columns of a row */
  columns: number
  /** space between the view's edges and its rows */
  inset: number
  /**
   * ios only, the selected cells as start row, start col, end row and end col
   * (exclusive), empty for none
   */
  selection?: number[]
  /** ios only, the user changed the selection, `range` as in `selection` */
  onSelectionChange?: (event: { nativeEvent: { range: number[] } }) => void
  /** ios only, a tap that did not select */
  onTap?: () => void
}

/** native terminal rows, null when this build has no native module */
export const TerminalRowsNative: ComponentType<TerminalRowsProps> | null = CoolerSsh
  ? requireNativeView<TerminalRowsProps>("CoolerSsh")
  : null
