import { isSshCredentialRemoving, onSshCredentialChange } from "@/lib/ssh/credentials"
import { SshError, toSshError } from "@/lib/ssh/errors"
import { readSshSecret } from "@/lib/ssh/secrets"
import { useSshStore } from "@/lib/stores/ssh"
import type { SshHostKey } from "@/lib/types/ssh"
import {
  CoolerSsh,
  type SshExecResult,
  type SshStreamDataEvent,
  type SshStreamEndEvent,
} from "@/modules/cooler-ssh"

const CONNECT_TIMEOUT_MS = 15_000
const DEFAULT_EXEC_TIMEOUT_MS = 20_000

// connections stay open briefly after their last user, so screens can hand over without reconnecting
const IDLE_CLOSE_MS = 30_000

// stream events can arrive before the native call that started the stream resolves
const ORPHAN_EVENT_TTL_MS = 10_000

export type SshStreamHandlers = {
  /** raw output as it arrives */
  onData?: (data: string, stream: "stdout" | "stderr") => void
  /** complete stdout lines */
  onLine?: (line: string) => void
  /** called once when the command ends or the stream is stopped */
  onEnd?: (exitCode: number | null) => void
}

/** a running command */
export type SshStream = {
  stop: () => void
}

/** an interactive shell on a pseudo terminal */
export type SshShell = SshStream & {
  /**
   * send input, including control characters such as `\x03` for ctrl+c
   *
   * @param data text to send
   */
  write: (data: string) => Promise<void>
  /**
   * tell the shell its terminal size changed
   *
   * @param cols columns
   * @param rows rows
   */
  resize: (cols: number, rows: number) => void
}

/** a shared connection to a server, release it when done */
export type SshSession = {
  instanceId: string
  hostKey: SshHostKey
  /**
   * run a command and collect its output
   *
   * @param command shell command
   * @param options time before the command is stopped
   */
  exec: (command: string, options?: { timeoutMs?: number }) => Promise<SshExecResult>
  /**
   * run a long lived command and stream its output
   *
   * @param command shell command
   * @param handlers output callbacks
   */
  stream: (command: string, handlers: SshStreamHandlers) => Promise<SshStream>
  /**
   * start an interactive login shell
   *
   * @param cols terminal columns
   * @param rows terminal rows
   * @param handlers output callbacks, shell output arrives as stdout
   */
  shell: (cols: number, rows: number, handlers: SshStreamHandlers) => Promise<SshShell>
  release: () => void
}

type Pooled = {
  instanceId: string
  sessionId: string | null
  hostKey: SshHostKey | null
  connecting: Promise<string> | null
  refs: number
  idleTimer: ReturnType<typeof setTimeout> | null
}

type StreamListener = {
  onData: (event: SshStreamDataEvent) => void
  onEnd: (event: SshStreamEndEvent) => void
}

type OrphanEvent = { at: number } & (
  { kind: "data"; event: SshStreamDataEvent } | { kind: "end"; event: SshStreamEndEvent }
)

const pool = new Map<string, Pooled>()
const streamListeners = new Map<string, StreamListener>()
const orphanEvents = new Map<string, OrphanEvent[]>()
let isListening = false

/** whether this build includes the native ssh module */
export const isSshAvailable = (): boolean => CoolerSsh !== null

const requireModule = () => {
  if (!CoolerSsh)
    throw new SshError(
      "ERR_SSH_UNAVAILABLE",
      "SSH needs a development or store build of Cooler."
    )
  return CoolerSsh
}

const keepOrphan = (streamId: string, orphan: OrphanEvent) => {
  const now = Date.now()
  for (const [id, events] of orphanEvents) {
    if (now - (events[0]?.at ?? now) > ORPHAN_EVENT_TTL_MS) orphanEvents.delete(id)
  }

  orphanEvents.set(streamId, [...(orphanEvents.get(streamId) ?? []), orphan])
}

const listen = () => {
  if (isListening || !CoolerSsh) return
  isListening = true

  CoolerSsh.addListener("onStreamData", (event) => {
    const listener = streamListeners.get(event.streamId)
    if (listener) listener.onData(event)
    else keepOrphan(event.streamId, { kind: "data", event, at: Date.now() })
  })

  CoolerSsh.addListener("onStreamEnd", (event) => {
    const listener = streamListeners.get(event.streamId)
    if (listener) listener.onEnd(event)
    else keepOrphan(event.streamId, { kind: "end", event, at: Date.now() })
  })

  CoolerSsh.addListener("onDisconnect", ({ sessionId }) => {
    for (const pooled of pool.values()) {
      if (pooled.sessionId === sessionId) pooled.sessionId = null
    }
  })
}

const closePooled = (pooled: Pooled) => {
  if (pooled.idleTimer) clearTimeout(pooled.idleTimer)
  pool.delete(pooled.instanceId)
  if (pooled.sessionId) void CoolerSsh?.disconnect(pooled.sessionId)
  pooled.sessionId = null
}

// a changed or removed credential must not keep using a connection made with the old one
onSshCredentialChange((instanceId) => {
  const pooled = pool.get(instanceId)
  if (pooled) closePooled(pooled)
})

/**
 * connect with the saved credential, pinning the host key on first use
 *
 * @param instanceId scoped coolify server id
 *
 * @returns native session id and host key
 */
const connect = async (
  pooled: Pooled
): Promise<{ sessionId: string; hostKey: SshHostKey }> => {
  const { instanceId } = pooled
  const native = requireModule()
  const credential = useSshStore.getState().credentials[instanceId]
  if (!credential || isSshCredentialRemoving(instanceId))
    throw new SshError("ERR_SSH_NOT_CONFIGURED", "SSH isn't set up for this server.")

  const secret = await readSshSecret(instanceId, credential.secretGeneration ?? null)
  if (!secret)
    throw new SshError(
      "ERR_SSH_NOT_CONFIGURED",
      "The SSH key for this server is missing. Set it up again."
    )

  try {
    const result = await native.connect({
      host: credential.host,
      port: credential.port,
      username: credential.username,
      privateKey: secret.privateKey,
      passphrase: secret.passphrase,
      hostKeyFingerprint: credential.hostKey?.fingerprint ?? null,
      hostKeyAlgorithm:
        credential.hostKey?.algorithm === "unknown"
          ? null
          : (credential.hostKey?.algorithm ?? null),
      timeoutMs: CONNECT_TIMEOUT_MS,
      proxy: credential.proxy
        ? {
            type: credential.proxy.type,
            hostname: credential.proxy.hostname,
            clientId: credential.proxy.clientId,
            clientSecret: secret.proxyClientSecret,
          }
        : null,
    })

    // trust on first use, only while this attempt still belongs to the saved credential
    if (!credential.hostKey && pool.get(instanceId) === pooled) {
      // the pin must be on disk before the session is used, or a restart would trust the next key again
      try {
        await useSshStore
          .getState()
          .pinHostKey(instanceId, { ...result.hostKey, pinnedAt: Date.now() }, credential)
      } catch {
        void native.disconnect(result.sessionId)
        throw new SshError(
          "ERR_SSH_SESSION",
          "Could not save the server's host key. Try again."
        )
      }
    }

    return result
  } catch (error) {
    throw toSshError(error)
  }
}

/**
 * a live native session for a pooled connection, reconnecting when it dropped
 *
 * @param pooled pool entry
 *
 * @returns native session id
 */
const ensureSession = (pooled: Pooled): Promise<string> => {
  if (pooled.sessionId && CoolerSsh?.isConnected(pooled.sessionId))
    return Promise.resolve(pooled.sessionId)

  pooled.connecting ??= connect(pooled)
    .then(({ sessionId, hostKey }) => {
      // the entry may have been dropped while connecting, e.g. after a credential change
      if (pool.get(pooled.instanceId) !== pooled) {
        void CoolerSsh?.disconnect(sessionId)
        throw new SshError("ERR_SSH_SESSION", "The SSH connection was closed.")
      }

      pooled.sessionId = sessionId
      pooled.hostKey = hostKey
      return sessionId
    })
    .finally(() => {
      pooled.connecting = null
    })

  return pooled.connecting
}

const splitLines = (onLine: (line: string) => void) => {
  let pending = ""
  return {
    push: (data: string) => {
      const lines = (pending + data).split(/\r?\n/)
      pending = lines.pop() ?? ""
      for (const line of lines) onLine(line)
    },
    flush: () => {
      if (pending) onLine(pending)
      pending = ""
    },
  }
}

/**
 * open a shared connection to a coolify server
 *
 * connections are pooled per server and closed shortly after their last
 * session is released
 *
 * @param instanceId scoped coolify server id
 *
 * @returns session, release it when done
 */
export const openSshSession = async (instanceId: string): Promise<SshSession> => {
  const native = requireModule()
  listen()

  let pooled = pool.get(instanceId)
  if (!pooled) {
    pooled = {
      instanceId,
      sessionId: null,
      hostKey: null,
      connecting: null,
      refs: 0,
      idleTimer: null,
    }
    pool.set(instanceId, pooled)
  }

  const entry = pooled
  entry.refs++
  if (entry.idleTimer) clearTimeout(entry.idleTimer)
  entry.idleTimer = null

  let released = false
  const release = () => {
    if (released) return
    released = true
    entry.refs--
    if (entry.refs > 0 || pool.get(instanceId) !== entry) return

    entry.idleTimer = setTimeout(() => {
      if (entry.refs === 0) closePooled(entry)
    }, IDLE_CLOSE_MS)
  }

  try {
    await ensureSession(entry)
  } catch (error) {
    release()
    throw toSshError(error)
  }

  return {
    instanceId,
    hostKey: entry.hostKey!,
    release,
    exec: async (command, { timeoutMs = DEFAULT_EXEC_TIMEOUT_MS } = {}) => {
      if (released)
        throw new SshError("ERR_SSH_SESSION", "This SSH session was released.")
      try {
        return await native.exec(await ensureSession(entry), command, timeoutMs)
      } catch (error) {
        throw toSshError(error)
      }
    },
    stream: (command, handlers) =>
      attachStream(handlers, async () =>
        native.startStream(await ensureSession(entry), command)
      ),
    shell: async (cols, rows, handlers) => {
      const stream = await attachStream(handlers, async () =>
        native.startShell(await ensureSession(entry), cols, rows)
      )
      return {
        ...stream,
        write: async (data) => {
          try {
            await native.writeStream(stream.streamId, data)
          } catch (error) {
            throw toSshError(error)
          }
        },
        resize: (nextCols, nextRows) =>
          void native.resizeStream(stream.streamId, nextCols, nextRows).catch(() => {}),
      }
    },
  }

  /**
   * route a native stream's events to its handlers
   *
   * @param handlers output callbacks
   * @param start starts the native stream
   *
   * @returns stream with its id
   */
  async function attachStream(
    { onData, onLine, onEnd }: SshStreamHandlers,
    start: () => Promise<string>
  ): Promise<SshStream & { streamId: string }> {
    if (released) throw new SshError("ERR_SSH_SESSION", "This SSH session was released.")

    const lines = onLine ? splitLines(onLine) : null
    let ended = false
    const end = (exitCode: number | null) => {
      if (ended) return
      ended = true
      lines?.flush()
      onEnd?.(exitCode)
    }
    const listener: StreamListener = {
      onData: ({ data, stream }) => {
        if (ended) return
        onData?.(data, stream)
        if (stream === "stdout") lines?.push(data)
      },
      onEnd: ({ streamId, exitCode }) => {
        streamListeners.delete(streamId)
        end(exitCode)
      },
    }

    let streamId: string
    try {
      streamId = await start()
    } catch (error) {
      throw toSshError(error)
    }

    streamListeners.set(streamId, listener)
    for (const orphan of orphanEvents.get(streamId) ?? []) {
      if (orphan.kind === "data") listener.onData(orphan.event)
      else listener.onEnd(orphan.event)
    }
    orphanEvents.delete(streamId)

    return {
      streamId,
      stop: () => {
        if (ended) return
        end(null)
        void native.stopStream(streamId)

        // the listener swallows the native end event, then goes, or goes anyway if it never comes
        setTimeout(() => streamListeners.delete(streamId), ORPHAN_EVENT_TTL_MS)
      },
    }
  }
}

/**
 * check that a server can be reached with its saved credential
 *
 * @param instanceId scoped coolify server id
 *
 * @returns host key and round trip time of a trivial command
 */
export const testSshConnection = async (
  instanceId: string
): Promise<{ hostKey: SshHostKey; latencyMs: number; system: string }> => {
  const session = await openSshSession(instanceId)
  try {
    const startedAt = Date.now()
    const result = await session.exec("uname -sr", { timeoutMs: 10_000 })
    return {
      hostKey: session.hostKey,
      latencyMs: Date.now() - startedAt,
      system: result.stdout.trim(),
    }
  } finally {
    session.release()
  }
}
