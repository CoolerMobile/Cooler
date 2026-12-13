package app.getcooler.ssh

import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/** connection options from javascript */
class SshConnectOptions : Record {
  @Field val host: String = ""
  @Field val port: Int = 22
  @Field val username: String = "root"
  @Field val privateKey: String = ""
  @Field val passphrase: String? = null

  /** sha256 fingerprint to pin, null accepts and reports the presented key */
  @Field val hostKeyFingerprint: String? = null

  /** key type of the pinned fingerprint, e.g. ssh-ed25519 */
  @Field val hostKeyAlgorithm: String? = null
  @Field val timeoutMs: Int = 15_000

  /** reach the server through cloudflare access instead of a direct connection */
  @Field val proxy: SshProxyOptions? = null
}

/** proxy options from javascript */
class SshProxyOptions : Record {
  /** only `cloudflare` is supported */
  @Field val type: String = "cloudflare"
  @Field val hostname: String = ""
  @Field val clientId: String? = null
  @Field val clientSecret: String? = null
}

// commands are capped so a runaway command cannot exhaust memory
private const val EXEC_OUTPUT_LIMIT = 8 * 1024 * 1024

class CoolerSshModule : Module() {
  private val connections = ConcurrentHashMap<String, SshConnection>()
  private val streams = ConcurrentHashMap<String, SshStream>()

  private fun connection(sessionId: String): SshConnection =
    connections[sessionId] ?: throw SshException.session("The SSH connection is closed.")

  /**
   * open a streaming channel and forward its output as events
   *
   * @param open starts the channel with its id and output callbacks
   *
   * @returns stream id
   */
  private fun openStream(
    open: (String, (String, String) -> Unit, (Int?) -> Unit) -> SshStream
  ): String {
    val streamId = UUID.randomUUID().toString()
    val stream = open(
      streamId,
      { name, text -> sendEvent("onStreamData", mapOf("streamId" to streamId, "stream" to name, "data" to text)) },
      { status ->
        streams.remove(streamId)
        sendEvent("onStreamEnd", mapOf("streamId" to streamId, "exitCode" to status))
      }
    )
    streams[streamId] = stream
    return streamId
  }

  override fun definition() = ModuleDefinition {
    Name("CoolerSsh")

    Events("onStreamData", "onStreamEnd", "onDisconnect")

    AsyncFunction("connect") Coroutine { options: SshConnectOptions ->
      withContext(Dispatchers.IO) {
        val connection = SshConnection.open(options)
        val id = connection.id
        connections[id] = connection
        connection.onClose {
          if (connections.remove(id) != null) sendEvent("onDisconnect", mapOf("sessionId" to id))
        }

        mapOf("sessionId" to id, "hostKey" to connection.hostKey.toMap())
      }
    }

    AsyncFunction("exec") Coroutine { sessionId: String, command: String, timeoutMs: Int ->
      withContext(Dispatchers.IO) {
        connection(sessionId).exec(command, timeoutMs, EXEC_OUTPUT_LIMIT)
      }
    }

    AsyncFunction("startStream") Coroutine { sessionId: String, command: String ->
      withContext(Dispatchers.IO) {
        openStream { streamId, onData, onEnd -> connection(sessionId).stream(streamId, command, onData, onEnd) }
      }
    }

    AsyncFunction("startShell") Coroutine { sessionId: String, cols: Int, rows: Int ->
      withContext(Dispatchers.IO) {
        openStream { streamId, onData, onEnd -> connection(sessionId).shell(streamId, cols, rows, onData, onEnd) }
      }
    }

    AsyncFunction("writeStream") Coroutine { streamId: String, data: String ->
      withContext(Dispatchers.IO) {
        val stream = streams[streamId] ?: throw SshException.session("The stream is closed.")
        try {
          stream.write(data)
        } catch (error: Exception) {
          throw SshException.session("The stream is closed.", error)
        }
      }
    }

    AsyncFunction("resizeStream") Coroutine { streamId: String, cols: Int, rows: Int ->
      withContext(Dispatchers.IO) {
        streams[streamId]?.resize(cols, rows)
      }
    }

    AsyncFunction("stopStream") { streamId: String ->
      streams.remove(streamId)?.close()
    }

    AsyncFunction("disconnect") { sessionId: String ->
      connections.remove(sessionId)?.close()
    }

    // the app's own resource use, for measuring what ssh costs
    Function("getProcessStats") {
      val memory = android.os.Debug.MemoryInfo().also { android.os.Debug.getMemoryInfo(it) }
      mapOf(
        "cpuMs" to android.os.Process.getElapsedCpuTime().toDouble(),
        "memoryBytes" to memory.totalPss * 1024.0,
        "thermalState" to 0,
      )
    }

    Function("isConnected") { sessionId: String ->
      connections[sessionId]?.isActive ?: false
    }

    // terminal rows drawn natively, see TerminalRowsView
    View(TerminalRowsView::class) {
      Prop("lines") { view: TerminalRowsView, lines: List<TerminalLineRecord> ->
        view.setLines(lines)
      }
      Prop("palette") { view: TerminalRowsView, palette: List<String> ->
        view.setPalette(palette)
      }
      Prop("fontSize") { view: TerminalRowsView, size: Double ->
        view.setFontSize(size)
      }
      Prop("lineHeight") { view: TerminalRowsView, height: Double ->
        view.setLineHeight(height)
      }
      Prop("firstRow") { view: TerminalRowsView, row: Int ->
        view.setFirstRow(row)
      }
      Prop("inset") { view: TerminalRowsView, inset: Double ->
        view.setInset(inset)
      }
    }

    OnDestroy {
      connections.values.forEach { it.close() }
      connections.clear()
      streams.clear()
    }
  }
}
