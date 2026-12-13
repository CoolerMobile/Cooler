package app.getcooler.ssh

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketAddress
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import javax.net.SocketFactory

/** options for reaching a server through cloudflare access, like `cloudflared access ssh` */
data class CloudflareProxy(val hostname: String, val clientId: String?, val clientSecret: String?)

/** a failed tunnel, carried through sshj as the io error it expects from a socket factory */
class CloudflareTunnelException(val failure: SshException) : IOException(failure.message)

/** websocket frames as a blocking stream, an empty chunk marks the end */
private class FrameInputStream : InputStream() {
  companion object {
    /** most bytes waiting for sshj before the tunnel is dropped */
    private const val LIMIT = 8L * 1024 * 1024
  }

  private val chunks = LinkedBlockingQueue<ByteArray>()
  private val queued = AtomicLong(0)
  private var current: ByteArray? = null
  private var offset = 0
  @Volatile private var ended = false
  @Volatile private var overflowed = false

  /**
   * queue a frame for sshj
   *
   * @returns false once the backlog is too large, the stream then fails
   */
  fun push(bytes: ByteArray): Boolean {
    if (bytes.isEmpty()) return true
    if (overflowed) return false
    if (queued.addAndGet(bytes.size.toLong()) > LIMIT) {
      overflowed = true
      chunks.clear()
      end()
      return false
    }
    chunks.put(bytes)
    return true
  }

  fun end() {
    ended = true
    chunks.put(ByteArray(0))
  }

  private fun nextChunk(): ByteArray? {
    while (current == null || offset >= current!!.size) {
      if (overflowed) throw IOException("The Cloudflare tunnel fell behind.")
      val chunk = chunks.take()
      if (overflowed) throw IOException("The Cloudflare tunnel fell behind.")
      if (chunk.isEmpty()) {
        chunks.put(chunk)
        return null
      }
      queued.addAndGet(-chunk.size.toLong())
      current = chunk
      offset = 0
    }
    return current
  }

  override fun read(): Int {
    val chunk = nextChunk() ?: return -1
    return chunk[offset++].toInt() and 0xff
  }

  override fun read(buffer: ByteArray, start: Int, length: Int): Int {
    if (length == 0) return 0
    val chunk = nextChunk() ?: return -1
    val count = minOf(length, chunk.size - offset)
    System.arraycopy(chunk, offset, buffer, start, count)
    offset += count
    return count
  }

  override fun available(): Int = current?.let { it.size - offset } ?: 0

  override fun close() {
    if (!ended) end()
  }
}

/**
 * a connected socket whose bytes travel as binary websocket frames
 *
 * sshj only connects sockets that are not connected yet, so handing it this
 * one skips the direct tcp connection entirely
 */
private class CloudflareSocket(private val webSocket: WebSocket, private val input: FrameInputStream) : Socket() {
  @Volatile private var closed = false

  private val output = object : OutputStream() {
    override fun write(byte: Int) = write(byteArrayOf(byte.toByte()), 0, 1)

    override fun write(buffer: ByteArray, start: Int, length: Int) {
      if (closed || !webSocket.send(buffer.toByteString(start, length))) throw IOException("The Cloudflare tunnel is closed.")
    }
  }

  override fun getInputStream(): InputStream = input
  override fun getOutputStream(): OutputStream = output
  override fun isConnected() = true
  override fun isClosed() = closed
  override fun connect(endpoint: SocketAddress?) {}
  override fun connect(endpoint: SocketAddress?, timeout: Int) {}
  override fun setSoTimeout(timeout: Int) {}
  override fun getSoTimeout() = 0
  override fun setTcpNoDelay(on: Boolean) {}
  override fun setKeepAlive(on: Boolean) {}
  override fun getInetAddress(): InetAddress? = null
  override fun getPort() = 443
  override fun getLocalPort() = -1
  override fun getLocalAddress(): InetAddress = InetAddress.getLoopbackAddress()
  override fun getRemoteSocketAddress(): SocketAddress? = null
  override fun getLocalSocketAddress(): SocketAddress = InetSocketAddress(InetAddress.getLoopbackAddress(), 0)

  override fun close() {
    if (closed) return
    closed = true
    webSocket.close(1000, null)
    input.end()
  }
}

/**
 * opens a cloudflare access websocket for each socket sshj asks for
 *
 * @param proxy cloudflare options
 * @param timeoutMs time to wait for the websocket
 */
class CloudflareSocketFactory(private val proxy: CloudflareProxy, private val timeoutMs: Int) : SocketFactory() {
  private val client = OkHttpClient.Builder()
    .readTimeout(0, TimeUnit.MILLISECONDS)
    .pingInterval(30, TimeUnit.SECONDS)
    // a redirect would carry the access headers to another host, so the upgrade fails instead
    .followRedirects(false)
    .followSslRedirects(false)
    .build()

  override fun createSocket(): Socket {
    val request = Request.Builder()
      .url("https://${proxy.hostname}")
      .header("User-Agent", "cooler")
      .apply {
        proxy.clientId?.takeIf { it.isNotEmpty() }?.let { header("Cf-Access-Client-Id", it) }
        proxy.clientSecret?.takeIf { it.isNotEmpty() }?.let { header("Cf-Access-Client-Secret", it) }
      }
      .build()

    val input = FrameInputStream()
    val opened = CountDownLatch(1)
    var failure: SshException? = null

    val webSocket = client.newWebSocket(request, object : WebSocketListener() {
      override fun onOpen(webSocket: WebSocket, response: Response) = opened.countDown()

      // a backlog sshj cannot keep up with fails the tunnel instead of growing without limit
      override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
        if (!input.push(bytes.toByteArray())) webSocket.cancel()
      }

      override fun onMessage(webSocket: WebSocket, text: String) {
        if (!input.push(text.toByteArray())) webSocket.cancel()
      }

      override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
        webSocket.close(1000, null)
        input.end()
      }

      override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = input.end()

      override fun onFailure(webSocket: WebSocket, error: Throwable, response: Response?) {
        if (opened.count > 0) {
          failure = failureFor(response?.code, error)
          opened.countDown()
        }
        input.end()
      }
    })

    if (!opened.await(timeoutMs.coerceAtLeast(1_000).toLong(), TimeUnit.MILLISECONDS)) {
      webSocket.cancel()
      throw CloudflareTunnelException(SshException.timeout("Connecting through Cloudflare timed out."))
    }
    failure?.let { throw CloudflareTunnelException(it) }

    return CloudflareSocket(webSocket, input)
  }

  override fun createSocket(host: String?, port: Int): Socket = createSocket()
  override fun createSocket(host: String?, port: Int, localHost: InetAddress?, localPort: Int): Socket = createSocket()
  override fun createSocket(host: InetAddress?, port: Int): Socket = createSocket()
  override fun createSocket(address: InetAddress?, port: Int, localAddress: InetAddress?, localPort: Int): Socket =
    createSocket()

  private fun failureFor(status: Int?, error: Throwable): SshException = when (status) {
    301, 302, 303, 307, 401, 403 -> SshException.connect(
      "Cloudflare Access protects this hostname. Add a service token to the connection settings."
    )
    404, 502, 503, 530 -> SshException.connect("Cloudflare could not reach the tunnel for this hostname.")
    null -> SshException.connect("Could not reach the Cloudflare hostname.", error)
    else -> SshException.connect("Cloudflare refused the connection ($status).")
  }
}
