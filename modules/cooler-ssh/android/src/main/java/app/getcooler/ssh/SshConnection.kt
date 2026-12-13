package app.getcooler.ssh

import expo.modules.kotlin.exception.CodedException
import net.schmizz.keepalive.KeepAliveProvider
import net.schmizz.keepalive.KeepAliveRunner
import net.schmizz.sshj.DefaultConfig
import net.schmizz.sshj.SSHClient
import net.schmizz.sshj.common.Buffer
import net.schmizz.sshj.common.DisconnectReason
import net.schmizz.sshj.common.KeyType
import net.schmizz.sshj.connection.ConnectionException
import net.schmizz.sshj.connection.channel.Channel
import net.schmizz.sshj.connection.channel.direct.Session
import net.schmizz.sshj.transport.TransportException
import net.schmizz.sshj.transport.verification.HostKeyVerifier
import net.schmizz.sshj.userauth.UserAuthException
import net.schmizz.sshj.userauth.keyprovider.KeyProvider
import net.schmizz.sshj.userauth.password.PasswordFinder
import net.schmizz.sshj.userauth.password.Resource
import org.bouncycastle.jce.provider.BouncyCastleProvider
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.nio.ByteBuffer
import java.nio.CharBuffer
import java.nio.charset.CodingErrorAction
import java.security.MessageDigest
import java.security.PublicKey
import java.security.Security
import java.util.Base64
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

/** a failure reported to javascript with a stable code */
class SshException(code: String, message: String, cause: Throwable? = null) : CodedException(code, message, cause) {
  companion object {
    fun connect(message: String, cause: Throwable? = null) = SshException("ERR_SSH_CONNECT", message, cause)
    fun auth(message: String, cause: Throwable? = null) = SshException("ERR_SSH_AUTH", message, cause)
    fun key(message: String, cause: Throwable? = null) = SshException("ERR_SSH_KEY", message, cause)
    fun timeout(message: String, cause: Throwable? = null) = SshException("ERR_SSH_TIMEOUT", message, cause)
    fun session(message: String, cause: Throwable? = null) = SshException("ERR_SSH_SESSION", message, cause)
    fun exec(message: String, cause: Throwable? = null) = SshException("ERR_SSH_EXEC", message, cause)
    fun hostKeyMismatch(algorithm: String, fingerprint: String) =
      SshException("ERR_SSH_HOST_KEY_MISMATCH", "The server's host key changed ($algorithm $fingerprint).")
  }
}

/** a server host key and its openssh style sha256 fingerprint */
data class HostKey(val algorithm: String, val fingerprint: String) {
  fun toMap() = mapOf("algorithm" to algorithm, "fingerprint" to fingerprint)

  companion object {
    fun of(key: PublicKey): HostKey {
      val blob = Buffer.PlainBuffer().putPublicKey(key).compactData
      val digest = MessageDigest.getInstance("SHA-256").digest(blob)
      val fingerprint = "SHA256:" + Base64.getEncoder().withoutPadding().encodeToString(digest)
      return HostKey(KeyType.fromKey(key).toString(), fingerprint)
    }
  }
}

/**
 * replace android's stripped bouncy castle with the full provider
 *
 * the platform registers a partial provider under the same name, which lacks
 * ed25519 and would shadow the bundled one
 */
object SshSecurity {
  @Volatile private var installed = false

  @Synchronized
  fun install() {
    if (installed) return
    Security.removeProvider(BouncyCastleProvider.PROVIDER_NAME)
    Security.addProvider(BouncyCastleProvider())
    installed = true
  }
}

/**
 * host key check pinned to a sha256 fingerprint
 *
 * without a pin every key is accepted and reported back, so javascript can
 * pin it on first use
 */
private class HostKeyPin(private val expected: String?, private val algorithm: String?) : HostKeyVerifier {
  @Volatile var presented: HostKey? = null
    private set

  override fun verify(hostname: String, port: Int, key: PublicKey): Boolean {
    val hostKey = HostKey.of(key)
    presented = hostKey
    return expected == null || expected == hostKey.fingerprint
  }

  // prefer the pinned key type, sshj still offers the other types after it so a changed key reaches verify
  override fun findExistingAlgorithms(hostname: String, port: Int): List<String> =
    if (expected != null && algorithm != null) listOf(algorithm) else emptyList()
}

/** turns byte chunks into text without splitting multi byte characters */
class Utf8Chunker {
  private val decoder = Charsets.UTF_8.newDecoder()
    .onMalformedInput(CodingErrorAction.REPLACE)
    .onUnmappableCharacter(CodingErrorAction.REPLACE)
  private var pending = ByteBuffer.allocate(0)

  fun decode(bytes: ByteArray, length: Int): String {
    val input = ByteBuffer.allocate(pending.remaining() + length)
    input.put(pending).put(bytes, 0, length).flip()

    val output = CharBuffer.allocate(input.remaining() + 1)
    decoder.decode(input, output, false)
    pending = input.slice()

    output.flip()
    return output.toString()
  }

  fun flush(): String {
    val output = CharBuffer.allocate(pending.remaining() + 2)
    decoder.decode(pending, output, true)
    decoder.flush(output)
    pending = ByteBuffer.allocate(0)
    output.flip()
    return output.toString()
  }
}

/**
 * batches stream output, so javascript gets at most one event per frame
 *
 * a flood arrives as many small reads, forwarding each one would cost a
 * bridge event and a js wake up apiece
 */
class OutputCoalescer(private val emit: (String, String) -> Unit) {
  companion object {
    /** one frame at 60hz */
    private const val INTERVAL_MS = 16L

    /** flushed early past this size, so memory stays bounded during a flood */
    private const val LIMIT = 64 * 1024

    private val timer = Executors.newSingleThreadScheduledExecutor { runnable ->
      Thread(runnable, "cooler-ssh-output").apply { isDaemon = true }
    }
  }

  private val stdout = StringBuilder()
  private val stderr = StringBuilder()
  private var scheduled = false
  private var finished = false

  /** held while draining and emitting, so a flush is never in flight when the stream ends */
  private val emitLock = Any()

  fun append(stream: String, text: String) {
    val full: Boolean
    val schedule: Boolean
    synchronized(this) {
      if (finished) return
      (if (stream == "stderr") stderr else stdout).append(text)
      full = stdout.length + stderr.length >= LIMIT
      schedule = !full && !scheduled
      if (schedule) scheduled = true
    }

    if (full) flush()
    else if (schedule) timer.schedule({ flush() }, INTERVAL_MS, TimeUnit.MILLISECONDS)
  }

  /** send whatever is buffered now */
  fun flush() {
    synchronized(emitLock) { drain() }
  }

  /**
   * send whatever is buffered then end, later output is dropped
   *
   * @param onEnd called once after the last chunk went out
   */
  fun finish(onEnd: () -> Unit) {
    synchronized(emitLock) {
      drain()
      synchronized(this) { finished = true }
      onEnd()
    }
  }

  /** must hold emitLock */
  private fun drain() {
    val out: String
    val err: String
    synchronized(this) {
      if (finished) return
      out = stdout.toString()
      err = stderr.toString()
      stdout.setLength(0)
      stderr.setLength(0)
      scheduled = false
    }

    if (out.isNotEmpty()) emit("stdout", out)
    if (err.isNotEmpty()) emit("stderr", err)
  }
}

/** a long lived command or shell whose output is streamed */
class SshStream(val id: String, private val session: Session, private val shell: Session.Shell? = null) {
  /** send input to a shell, ignored for plain commands */
  fun write(text: String) {
    val output = shell?.outputStream ?: return
    synchronized(output) {
      output.write(text.toByteArray(Charsets.UTF_8))
      output.flush()
    }
  }

  /** tell a shell its terminal size changed */
  fun resize(cols: Int, rows: Int) {
    runCatching { shell?.changeWindowDimensions(cols.coerceAtLeast(1), rows.coerceAtLeast(1), 0, 0) }
  }

  private val closed = AtomicBoolean(false)

  /** close once, an open channel off the caller thread since sshj waits for the server to confirm */
  fun close() {
    if (!closed.compareAndSet(false, true)) return
    if (session.isOpen) {
      thread(isDaemon = true, name = "cooler-ssh-stream-close") { runCatching { session.close() } }
    } else {
      runCatching { session.close() }
    }
  }
}

/** one authenticated ssh connection */
class SshConnection private constructor(private val client: SSHClient, val hostKey: HostKey) {
  val id: String = UUID.randomUUID().toString()
  private val readers = Executors.newCachedThreadPool()

  /** set as soon as close starts, while the disconnect itself runs in the background */
  private val closing = AtomicBoolean(false)

  /** a closing connection counts as gone, so it is never handed out again */
  val isActive: Boolean get() = !closing.get() && client.isConnected && client.isAuthenticated

  companion object {
    private const val READ_CHUNK = 8 * 1024
    private const val KEEP_ALIVE_SECONDS = 15

    /** unanswered keepalives before the connection counts as dead */
    private const val KEEP_ALIVE_MISSED = 3

    /** exec setup phases, see exec */
    private const val SETUP_OPENING = 0
    private const val SETUP_SENDING = 1
    private const val SETUP_ABANDONED = 2

    /**
     * connect and authenticate
     *
     * @param options connection options from javascript
     */
    fun open(options: SshConnectOptions): SshConnection {
      SshSecurity.install()

      // keepalive requests expect a reply, so a dead link is noticed instead of reused
      val client = SSHClient(DefaultConfig().apply { keepAliveProvider = KeepAliveProvider.KEEP_ALIVE })
      // sshj only starts the keepalive thread on connect when the interval is already set
      val keepAlive = client.connection.keepAlive
      keepAlive.keepAliveInterval = KEEP_ALIVE_SECONDS
      // the transport dies after this many unanswered requests, which reports the disconnect
      (keepAlive as? KeepAliveRunner)?.maxAliveCount = KEEP_ALIVE_MISSED
      val pin = HostKeyPin(options.hostKeyFingerprint, options.hostKeyAlgorithm)
      client.addHostKeyVerifier(pin)
      client.connectTimeout = options.timeoutMs.coerceAtLeast(1_000)

      val proxy = options.proxy
      if (proxy != null) {
        if (proxy.type != "cloudflare" || proxy.hostname.isBlank()) {
          throw SshException.connect("This proxy type is not supported.")
        }
        client.socketFactory = CloudflareSocketFactory(
          CloudflareProxy(proxy.hostname.trim(), proxy.clientId, proxy.clientSecret),
          options.timeoutMs
        )
      }

      val keys = loadKey(client, options.privateKey, options.passphrase)

      try {
        client.connect(options.host, options.port)
      } catch (error: CloudflareTunnelException) {
        client.disconnectQuietly()
        throw error.failure
      } catch (error: TransportException) {
        client.disconnectQuietly()
        if (error.disconnectReason == DisconnectReason.HOST_KEY_NOT_VERIFIABLE) {
          val presented = pin.presented
          throw SshException.hostKeyMismatch(
            presented?.algorithm?.takeIf { it.isNotEmpty() } ?: "unknown",
            presented?.fingerprint ?: "unknown"
          )
        }
        throw SshException.connect(
          if (proxy == null) {
            "Could not start an SSH session."
          } else {
            "Cloudflare connected, but no SSH server answered. Check that the tunnel points to ssh://localhost:22."
          },
          error
        )
      } catch (error: SocketTimeoutException) {
        client.disconnectQuietly()
        throw SshException.timeout("Connecting to the server timed out.", error)
      } catch (error: UnknownHostException) {
        client.disconnectQuietly()
        throw SshException.connect("Could not resolve the server address.", error)
      } catch (error: ConnectException) {
        client.disconnectQuietly()
        throw SshException.connect("Could not reach the server.", error)
      } catch (error: Exception) {
        client.disconnectQuietly()
        throw SshException.connect("Could not reach the server.", error)
      }

      try {
        client.authPublickey(options.username, keys)
      } catch (error: UserAuthException) {
        client.disconnectQuietly()
        throw SshException.auth("The server rejected the key for ${options.username}.", error)
      } catch (error: Exception) {
        client.disconnectQuietly()
        throw SshException.auth("Signing in to the server failed.", error)
      }

      val hostKey = pin.presented ?: run {
        client.disconnectQuietly()
        throw SshException.connect("The server did not present a host key.")
      }

      return SshConnection(client, hostKey)
    }

    /** parse the key up front, so a bad key is not reported as a failed sign in */
    private fun loadKey(client: SSHClient, privateKey: String, passphrase: String?): KeyProvider {
      val finder = object : PasswordFinder {
        override fun reqPassword(resource: Resource<*>?): CharArray? =
          passphrase?.takeIf { it.isNotEmpty() }?.toCharArray()

        override fun shouldRetry(resource: Resource<*>?) = false
      }

      return try {
        client.loadKeys(privateKey.trim() + "\n", null, finder).also { it.private }
      } catch (error: Exception) {
        throw SshException.key(
          if (passphrase.isNullOrEmpty()) {
            "This private key could not be read. It may need a passphrase."
          } else {
            "This private key could not be read. Check the passphrase."
          },
          error
        )
      }
    }

    private fun SSHClient.disconnectQuietly() {
      runCatching { disconnect() }
    }
  }

  /** called once when the transport drops, for any reason */
  fun onClose(callback: () -> Unit) {
    client.transport.setDisconnectListener { _, _ -> callback() }
  }

  /** disconnect once, off the caller thread since sshj may wait on the socket */
  fun close() {
    if (!closing.compareAndSet(false, true)) return
    thread(isDaemon = true, name = "cooler-ssh-close") {
      runCatching { client.disconnect() }
      readers.shutdownNow()
    }
  }

  private fun startSession(): Session {
    if (!isActive) throw SshException.session("The SSH connection is closed.")
    val session = try {
      client.startSession()
    } catch (error: Exception) {
      // sshj keeps an unanswered channel open registered, so the connection is not reused
      if (isTimeout(error)) dropInBackground()
      throw SshException.session("Could not open an SSH channel.", error)
    }
    // close started while the channel opened, the disconnect tears the channel down
    if (closing.get()) throw SshException.session("The SSH connection is closed.")
    return session
  }

  /**
   * read a stream to the end, keeping only what fits the shared byte budget
   *
   * @param budget bytes left, shared with the other stream
   * @param truncated set once anything is dropped
   */
  private fun readCapped(input: InputStream, budget: AtomicInteger, truncated: AtomicBoolean): ByteArray {
    val output = ByteArrayOutputStream()
    val chunk = ByteArray(READ_CHUNK)
    while (true) {
      val read = runCatching { input.read(chunk) }.getOrDefault(-1)
      if (read < 0) break
      val room = reserve(budget, read)
      if (room > 0) output.write(chunk, 0, room)
      // past the cap the stream is still drained, so the command never stalls
      if (read > room) truncated.set(true)
    }
    return output.toByteArray()
  }

  /** take up to `wanted` bytes from the budget, returns how many were taken */
  private fun reserve(budget: AtomicInteger, wanted: Int): Int {
    while (true) {
      val left = budget.get()
      val take = minOf(left, wanted)
      if (take <= 0) return 0
      if (budget.compareAndSet(left, left - take)) return take
    }
  }

  /** whether sshj gave up waiting, it chains a timeout into its own error */
  private fun isTimeout(error: Throwable): Boolean =
    generateSequence(error) { it.cause }.take(8).any { it is TimeoutException }

  /** close in the background, since sshj waits for the server to confirm */
  private fun closeInBackground(session: Session) {
    runCatching { readers.execute { runCatching { session.close() } } }
  }

  /**
   * run a command and collect its output
   *
   * @param command shell command
   * @param timeoutMs time before the channel is closed, opening it included
   * @param limit output cap in bytes, shared by stdout and stderr
   */
  fun exec(command: String, timeoutMs: Int, limit: Int): Map<String, Any?> {
    // one deadline covers opening the channel, the exec request and the command
    val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs.coerceAtLeast(1_000).toLong())
    // the worker moves opening to sending and the caller moves opening to abandoned, never both
    val setupLock = Any()
    var phase = SETUP_OPENING
    var opened: Session? = null

    // sshj waits on the connection wide timeout during setup, so it runs here and is bounded below
    val setup = try {
      readers.submit<Session.Command> {
        val session = startSession()
        val send = synchronized(setupLock) {
          if (phase == SETUP_ABANDONED) {
            false
          } else {
            phase = SETUP_SENDING
            opened = session
            true
          }
        }
        // the caller gave up before the request went out, so it is never sent
        if (!send) {
          runCatching { session.close() }
          throw SshException.timeout("The command timed out.")
        }
        try {
          session.exec(command)
        } catch (error: Exception) {
          throw SshException.exec("The server refused to run the command.", error)
        }
      }
    } catch (error: RejectedExecutionException) {
      throw SshException.session("The SSH connection is closed.", error)
    }

    var timedOut = false
    try {
      val running = try {
        setup.get(remainingMs(deadline), TimeUnit.MILLISECONDS)
      } catch (error: TimeoutException) {
        timedOut = true
        throw SshException.timeout("The command timed out.", error)
      } catch (error: ExecutionException) {
        val cause = error.cause
        throw if (cause is SshException) cause else SshException.exec("The server refused to run the command.", cause ?: error)
      }

      // both streams are drained at once, a full window on either would stall the command
      val budget = AtomicInteger(limit.coerceAtLeast(0))
      val truncated = AtomicBoolean(false)
      val stdout = readers.submit<ByteArray> { readCapped(running.inputStream, budget, truncated) }
      val stderr = readers.submit<ByteArray> { readCapped(running.errorStream, budget, truncated) }

      // sshj throws on expiry instead of returning
      try {
        running.join(remainingMs(deadline), TimeUnit.MILLISECONDS)
      } catch (error: ConnectionException) {
        if (!isTimeout(error)) throw error
        timedOut = true
        throw SshException.timeout("The command timed out.", error)
      }
      if (running.isOpen) {
        timedOut = true
        throw SshException.timeout("The command timed out.")
      }

      // the command finished in time, so the readers get a short grace past the deadline
      val collectBy = maxOf(deadline, System.nanoTime() + TimeUnit.SECONDS.toNanos(1))
      val output = try {
        Pair(stdout.get(remainingMs(collectBy), TimeUnit.MILLISECONDS), stderr.get(remainingMs(collectBy), TimeUnit.MILLISECONDS))
      } catch (error: TimeoutException) {
        timedOut = true
        throw SshException.timeout("The command timed out.", error)
      }

      return mapOf(
        "stdout" to String(output.first, Charsets.UTF_8),
        "stderr" to String(output.second, Charsets.UTF_8),
        "exitCode" to running.exitStatus,
        "truncated" to truncated.get(),
      )
    } finally {
      // a setup still opening is abandoned, so the worker closes whatever it gets later
      val (session, unanswered) = synchronized(setupLock) {
        val opening = phase == SETUP_OPENING
        if (opening) phase = SETUP_ABANDONED
        Pair(opened, opening)
      }
      // sshj keeps an unanswered channel open registered, so the connection is dropped instead of reused
      if (timedOut && unanswered) dropInBackground()
      // an open channel may never confirm the close, so the caller does not wait on it
      if (session != null) {
        if (session.isOpen) closeInBackground(session) else runCatching { session.close() }
      }
    }
  }

  /** drop the whole connection off the caller thread, the disconnect listener tells javascript */
  private fun dropInBackground() {
    close()
  }

  /** time left before the deadline, at least 1ms since sshj treats 0 as no limit */
  private fun remainingMs(deadline: Long): Long =
    TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime()).coerceAtLeast(1)

  /**
   * forward a channel's output until it ends
   *
   * @param session session the channel belongs to
   * @param channel running command or shell
   * @param onData called with the stream name and text
   * @param onEnd called once with the exit status
   */
  private fun pumpOutput(
    session: Session,
    channel: Channel,
    stdout: InputStream,
    stderr: InputStream,
    exitStatus: () -> Int?,
    onData: (String, String) -> Unit,
    onEnd: (Int?) -> Unit
  ) {
    val output = OutputCoalescer(onData)

    fun pump(input: InputStream, name: String) {
      val chunker = Utf8Chunker()
      val chunk = ByteArray(READ_CHUNK)
      while (true) {
        val read = runCatching { input.read(chunk) }.getOrDefault(-1)
        if (read < 0) break
        val text = chunker.decode(chunk, read)
        if (text.isNotEmpty()) output.append(name, text)
      }
      val rest = chunker.flush()
      if (rest.isNotEmpty()) output.append(name, rest)
    }

    val stderrDone = CountDownLatch(1)
    try {
      readers.execute {
        try {
          pump(stderr, "stderr")
        } finally {
          stderrDone.countDown()
        }
      }
      readers.execute {
        pump(stdout, "stdout")
        runCatching { channel.join(5, TimeUnit.SECONDS) }
        val status = runCatching { exitStatus() }.getOrNull()
        runCatching { session.close() }
        // closing the session ends stderr too, so this wait is short
        runCatching { stderrDone.await(5, TimeUnit.SECONDS) }
        // everything buffered goes out before the end event
        output.finish { onEnd(status) }
      }
    } catch (error: RejectedExecutionException) {
      // the connection closed while the stream started, the disconnect tears the channel down
      throw SshException.session("The SSH connection is closed.", error)
    }
  }

  /**
   * run a long lived command and stream its output
   *
   * @param id stream id
   * @param command shell command
   * @param onData called with the stream name and text
   * @param onEnd called once with the exit status
   */
  fun stream(
    id: String,
    command: String,
    onData: (String, String) -> Unit,
    onEnd: (Int?) -> Unit
  ): SshStream {
    val session = startSession()
    val running = try {
      session.exec(command)
    } catch (error: Exception) {
      closeInBackground(session)
      throw SshException.exec("The server refused to run the command.", error)
    }

    pumpOutput(session, running, running.inputStream, running.errorStream, { running.exitStatus }, onData, onEnd)
    return SshStream(id, session)
  }

  /**
   * start an interactive login shell on a pseudo terminal
   *
   * @param id stream id
   * @param cols terminal columns
   * @param rows terminal rows
   * @param onData called with the stream name and text
   * @param onEnd called once with the exit status
   */
  fun shell(
    id: String,
    cols: Int,
    rows: Int,
    onData: (String, String) -> Unit,
    onEnd: (Int?) -> Unit
  ): SshStream {
    val session = startSession()
    val shell = try {
      session.allocatePTY("xterm-256color", cols.coerceAtLeast(1), rows.coerceAtLeast(1), 0, 0, emptyMap())
      session.startShell()
    } catch (error: Exception) {
      closeInBackground(session)
      throw SshException.exec("The server refused to start a shell.", error)
    }

    pumpOutput(session, shell, shell.inputStream, shell.errorStream, { (shell as? Session.Command)?.exitStatus }, onData, onEnd)
    return SshStream(id, session, shell)
  }
}
