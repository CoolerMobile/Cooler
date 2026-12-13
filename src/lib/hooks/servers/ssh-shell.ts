import { openSshSession, type SshSession, type SshShell } from "@/lib/ssh/client"
import { SshError, toSshError } from "@/lib/ssh/errors"
import { perfEnabled, recordFrame, recordWrite, startSampling } from "@/lib/ssh/perf"
import { TerminalEmulator, terminalText, type TerminalSnapshot } from "@/lib/ssh/terminal"
import { useSshStore } from "@/lib/stores/ssh"
import type { SshCredential } from "@/lib/types/ssh"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

export type SshShellStatus = "idle" | "connecting" | "connected" | "closed" | "error"

// dimmed and red notices printed into the terminal itself
const notice = (text: string) => `\x1b[2m${text}\x1b[0m\r\n`
const failure = (text: string) => `\x1b[31m${text}\x1b[0m\r\n`

// js time spent applying output per frame, leaves the rest of a 60hz frame for drawing and touches
const SLICE_BUDGET_MS = 8

// during a flood, more output is applied per pass and frames are drawn less often, the text
// scrolls by too fast to read and draining the backlog matters more than drawing every step
const FLOOD_BACKLOG_CHARS = 64 * 1024
const FLOOD_BUDGET_MS = 24
const FLOOD_FRAME_INTERVAL_MS = 100

// past this backlog, older output is skipped so a runaway flood cannot exhaust memory
const MAX_BACKLOG_CHARS = 8 * 1024 * 1024
const KEPT_BACKLOG_CHARS = 1024 * 1024

/**
 * marks where a new shell starts in the queued output
 *
 * the terminal forgets the previous shell's modes there, after that shell's
 * remaining output was applied
 */
const SESSION_START = Symbol("session start")

// output applied at once, small enough that one piece never overruns the budget by much
const SLICE_CHARS = 4 * 1024

/**
 * terminal frames for the view to subscribe to
 *
 * frames bypass react state on purpose, so terminal output only redraws the
 * terminal and never the screen around it, its header or toolbar
 */
export type TerminalSource = {
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => TerminalSnapshot | null
}

/**
 * an interactive ssh shell drawn by a terminal emulator
 *
 * connects once a terminal size is known, prints connection notices into the
 * terminal, and keeps the remote pseudo terminal sized like the view
 *
 * @param instanceId id of a coolify server from the data store
 * @param size terminal columns and rows, null until measured
 *
 * @returns terminal snapshot, status and controls
 */
export const useSshShell = (
  instanceId: string | undefined,
  size: { cols: number; rows: number } | null
) => {
  const credential = useSshStore((state) =>
    instanceId ? state.credentials[instanceId] : undefined
  )
  const [status, setStatus] = useState<SshShellStatus>("idle")
  const [error, setError] = useState<SshError | null>(null)
  // the credential the failed attempt used, a host key it reported belongs to that one only
  const [errorCredential, setErrorCredential] = useState<SshCredential | null>(null)
  const snapshotRef = useRef<TerminalSnapshot | null>(null)
  const listenersRef = useRef(new Set<() => void>())

  const terminalRef = useRef<TerminalEmulator | null>(null)
  const sessionRef = useRef<SshSession | null>(null)
  const shellRef = useRef<SshShell | null>(null)
  const frameRef = useRef<number | null>(null)
  const attemptRef = useRef(0)
  const sizeRef = useRef(size)
  sizeRef.current = size
  const statusRef = useRef(status)
  statusRef.current = status

  // output waiting to be applied, oldest first, and its size
  const pendingRef = useRef<(string | typeof SESSION_START)[]>([])
  const pendingCharsRef = useRef(0)
  const lastFrameAtRef = useRef(0)

  /**
   * apply queued output in slices, one per frame, then redraw
   *
   * a flood can hold megabytes, applying it in one go would block the js
   * thread for seconds, freezing the screen and every touch with it
   */
  const pump = useCallback(() => {
    frameRef.current = null
    const terminal = terminalRef.current
    const pending = pendingRef.current
    if (!terminal) return

    const flooding = pendingCharsRef.current > FLOOD_BACKLOG_CHARS
    const budget = flooding ? FLOOD_BUDGET_MS : SLICE_BUDGET_MS
    const startedAt = performance.now()
    while (pending.length > 0 && performance.now() - startedAt < budget) {
      const chunk = pending[0]
      if (chunk === SESSION_START) {
        pending.shift()
        terminal.startSession()
        continue
      }
      // a slice never ends between the two halves of a utf16 pair
      let cut = Math.min(chunk.length, SLICE_CHARS)
      const before = chunk.charCodeAt(cut - 1)
      if (cut < chunk.length && before >= 0xd800 && before <= 0xdbff) cut--
      const piece = cut < chunk.length ? chunk.slice(0, cut) : chunk
      if (piece.length < chunk.length) pending[0] = chunk.slice(cut)
      else pending.shift()
      pendingCharsRef.current -= piece.length

      const writeStartedAt = perfEnabled ? performance.now() : 0
      terminal.write(piece)
      if (perfEnabled) recordWrite(piece.length, performance.now() - writeStartedAt)
    }

    // the last frame of a flood is always drawn, frames in between only every so often
    const now = performance.now()
    if (pending.length === 0 || now - lastFrameAtRef.current >= FLOOD_FRAME_INTERVAL_MS) {
      lastFrameAtRef.current = now
      const snapshotStartedAt = perfEnabled ? performance.now() : 0
      snapshotRef.current = terminal.snapshot()
      if (perfEnabled) recordFrame(performance.now() - snapshotStartedAt)
      for (const listener of listenersRef.current) listener()
    }

    if (pending.length > 0) frameRef.current = requestAnimationFrame(pump)
  }, [])

  /** queue output, it is applied and drawn on the next frame */
  const print = useCallback(
    (text: string) => {
      if (!text) return
      pendingRef.current.push(text)
      pendingCharsRef.current += text.length

      if (pendingCharsRef.current > MAX_BACKLOG_CHARS) {
        // keeps the newest output, which is what the screen ends up showing anyway
        const queue = pendingRef.current
        // output of a previous shell is dropped first, the start of the new one is kept
        const startAt = queue.lastIndexOf(SESSION_START)
        const queued = queue
          .slice(startAt + 1)
          .filter((item): item is string => typeof item === "string")
          .join("")
        const kept = queued.slice(-KEPT_BACKLOG_CHARS)
        const skippedMb = ((pendingCharsRef.current - kept.length) / 1024 / 1024).toFixed(
          1
        )
        const skipped = `\r\n\x1b[0;2m[Skipped ${skippedMb} MB of output to keep up]\x1b[0m\r\n`
        pendingRef.current =
          startAt >= 0 ? [SESSION_START, skipped, kept] : [skipped, kept]
        pendingCharsRef.current = skipped.length + kept.length
      }
      frameRef.current ??= requestAnimationFrame(pump)
    },
    [pump]
  )

  const closeShell = useCallback(() => {
    attemptRef.current++
    shellRef.current?.stop()
    shellRef.current = null
    sessionRef.current?.release()
    sessionRef.current = null
  }, [])

  /** open a shell, replacing any open one */
  const connect = useCallback(async () => {
    const current = sizeRef.current
    if (!instanceId || !current || !credential) return

    closeShell()
    const attempt = attemptRef.current
    // what this attempt connects with, a save just before it may not have reached this render yet
    const attempted = useSshStore.getState().credentials[instanceId] ?? null

    terminalRef.current ??= new TerminalEmulator(current.cols, current.rows, {
      onReply: (data) => void shellRef.current?.write(data).catch(() => {}),
    })
    terminalRef.current.resize(current.cols, current.rows)
    // a new shell starts with default modes once the old one's output is applied, that output stays readable
    pendingRef.current.push(SESSION_START)
    frameRef.current ??= requestAnimationFrame(pump)

    setStatus("connecting")
    setError(null)
    setErrorCredential(null)
    print(notice(`Connecting to ${credential.username}@${credential.host}...`))

    try {
      const session = await openSshSession(instanceId)
      if (attempt !== attemptRef.current) {
        session.release()
        return
      }
      sessionRef.current = session

      const terminal = terminalRef.current
      // an end can be replayed before the shell call returns, the shell is then already gone
      let ended = false
      const startedCols = terminal.cols
      const startedRows = terminal.rows
      const shell = await session.shell(startedCols, startedRows, {
        onData: print,
        onEnd: () => {
          ended = true
          if (attempt !== attemptRef.current) return
          shellRef.current = null
          sessionRef.current?.release()
          sessionRef.current = null
          setStatus("closed")
          print(notice("\r\n[Connection closed]"))
        },
      })
      if (attempt !== attemptRef.current || ended) {
        shell.stop()
        return
      }

      shellRef.current = shell
      // a resize while the shell was starting had no shell to reach yet
      if (terminal.cols !== startedCols || terminal.rows !== startedRows)
        shell.resize(terminal.cols, terminal.rows)
      setStatus("connected")
    } catch (connectError) {
      if (attempt !== attemptRef.current) return

      const sshError = toSshError(connectError)
      sessionRef.current?.release()
      sessionRef.current = null
      setError(sshError)
      setErrorCredential(attempted)
      setStatus("error")
      print(failure(sshError.message))
      if (sshError.code === "ERR_SSH_CONNECT" || sshError.code === "ERR_SSH_TIMEOUT") {
        print(notice("Change how Cooler connects in Tools, Connection Settings."))
      }
    }
  }, [closeShell, credential, instanceId, print])

  /**
   * send input to the shell
   *
   * @param data text, including control characters such as `\x03` for ctrl+c
   */
  const write = useCallback((data: string) => {
    void shellRef.current?.write(data).catch(() => {})
  }, [])

  /**
   * plain text of the scrollback and screen, for copying
   *
   * @returns text with soft wrapped lines joined
   */
  const getText = useCallback(
    () => (terminalRef.current ? terminalText(terminalRef.current.snapshot().lines) : ""),
    []
  )

  /** close the shell, or cancel a connection still being made */
  const disconnect = useCallback(() => {
    if (statusRef.current !== "connecting" && statusRef.current !== "connected") return
    closeShell()
    setStatus("closed")
    print(notice("\r\n[Disconnected]"))
  }, [closeShell, print])

  // development builds log resource use every second while connected
  useEffect(() => (status === "connected" ? startSampling() : undefined), [status])

  // connect once measured, keep the remote terminal sized like the view
  const measured = size !== null
  useEffect(() => {
    if (measured && status === "idle" && credential) void connect()
  }, [connect, credential, measured, status])

  useEffect(() => {
    if (!size || !terminalRef.current) return
    terminalRef.current.resize(size.cols, size.rows)
    shellRef.current?.resize(size.cols, size.rows)
    frameRef.current ??= requestAnimationFrame(pump)
  }, [pump, size?.cols, size?.rows])

  useEffect(
    () => () => {
      closeShell()
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current)
    },
    [closeShell]
  )

  const source = useMemo<TerminalSource>(
    () => ({
      subscribe: (listener) => {
        listenersRef.current.add(listener)
        return () => listenersRef.current.delete(listener)
      },
      getSnapshot: () => snapshotRef.current,
    }),
    []
  )

  /** whether the terminal is in application cursor mode, arrow keys depend on it */
  const applicationCursorKeys = useCallback(
    () => terminalRef.current?.applicationCursorKeys ?? false,
    []
  )

  /** whether pasted text should be wrapped in bracketed paste markers */
  const bracketedPaste = useCallback(
    () => terminalRef.current?.bracketedPaste ?? false,
    []
  )

  // stable while the status stays the same, so the screen does not rerender with output
  return useMemo(
    () => ({
      status,
      error,
      errorCredential,
      source,
      applicationCursorKeys,
      bracketedPaste,
      connect,
      disconnect,
      write,
      getText,
    }),
    [
      status,
      error,
      errorCredential,
      source,
      applicationCursorKeys,
      bracketedPaste,
      connect,
      disconnect,
      write,
      getText,
    ]
  )
}
