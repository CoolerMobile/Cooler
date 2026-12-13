import ExpoModulesCore
import NIO

/// connection options from javascript
struct SshConnectOptions: Record {
  @Field var host: String = ""
  @Field var port: Int = 22
  @Field var username: String = "root"
  @Field var privateKey: String = ""
  @Field var passphrase: String? = nil
  /// sha256 fingerprint to pin, nil accepts and reports the presented key
  @Field var hostKeyFingerprint: String? = nil
  /// key type of the pinned fingerprint, only used by android to negotiate it
  @Field var hostKeyAlgorithm: String? = nil
  @Field var timeoutMs: Int = 15_000
  /// reach the server through cloudflare access instead of a direct connection
  @Field var proxy: SshProxyOptions? = nil
}

/// proxy options from javascript
struct SshProxyOptions: Record {
  /// only `cloudflare` is supported
  @Field var type: String = "cloudflare"
  @Field var hostname: String = ""
  @Field var clientId: String? = nil
  @Field var clientSecret: String? = nil
}

/// open connections and streams, shared across threads
private final class SshRegistry: @unchecked Sendable {
  private let lock = NSLock()
  private var connections: [String: SshConnection] = [:]
  private var streams: [String: Channel] = [:]

  func add(_ connection: SshConnection) {
    lock.lock()
    connections[connection.id] = connection
    lock.unlock()
  }

  func connection(_ id: String) -> SshConnection? {
    lock.lock()
    defer { lock.unlock() }
    return connections[id]
  }

  @discardableResult
  func removeConnection(_ id: String) -> SshConnection? {
    lock.lock()
    defer { lock.unlock() }
    return connections.removeValue(forKey: id)
  }

  func addStream(_ id: String, channel: Channel) {
    lock.lock()
    streams[id] = channel
    lock.unlock()
  }

  func stream(_ id: String) -> Channel? {
    lock.lock()
    defer { lock.unlock() }
    return streams[id]
  }

  @discardableResult
  func removeStream(_ id: String) -> Channel? {
    lock.lock()
    defer { lock.unlock() }
    return streams.removeValue(forKey: id)
  }

  func closeAll() {
    lock.lock()
    let open = Array(connections.values)
    connections.removeAll()
    streams.removeAll()
    lock.unlock()
    open.forEach { $0.close() }
  }
}

/// runs a body and turns ssh failures into coded javascript errors
private func bridged<T>(_ body: () async throws -> T) async throws -> T {
  do {
    return try await body()
  } catch let failure as SshFailure {
    throw Exception(name: "SshException", description: failure.message, code: failure.code)
  }
}

// commands are capped so a runaway command cannot exhaust memory
private let execOutputLimit = 8 * 1024 * 1024

public class CoolerSshModule: Module {
  private let registry = SshRegistry()

  /**
   * open a streaming channel and forward its output as events
   *
   * @param registry open connections and streams
   * @param sessionId connection to use
   * @param request what the channel runs
   *
   * @returns stream id
   */
  private func openStream(registry: SshRegistry, sessionId: String, request: ChannelRequest) async throws -> String {
    try await bridged {
      guard let connection = registry.connection(sessionId) else {
        throw SshFailure.session("The SSH connection is closed.")
      }

      let streamId = UUID().uuidString
      let channel = try await connection.stream(
        request,
        onData: { [weak self] stream, text in
          self?.sendEvent("onStreamData", ["streamId": streamId, "stream": stream, "data": text])
        },
        onEnd: { [weak self] status in
          registry.removeStream(streamId)
          self?.sendEvent("onStreamEnd", ["streamId": streamId, "exitCode": status as Any])
        }
      )
      registry.addStream(streamId, channel: channel)

      // a command can finish before it is registered
      if !channel.isActive { registry.removeStream(streamId) }
      return streamId
    }
  }

  public func definition() -> ModuleDefinition {
    // closures below capture the registry, never the module itself
    let registry = self.registry

    Name("CoolerSsh")

    Events("onStreamData", "onStreamEnd", "onDisconnect")

    AsyncFunction("connect") { [weak self] (options: SshConnectOptions) async throws -> [String: Any] in
      try await bridged {
        let connection = try await SshConnection.open(options)
        let id = connection.id
        registry.add(connection)
        connection.onClose { [weak self] in
          guard registry.removeConnection(id) != nil else { return }
          self?.sendEvent("onDisconnect", ["sessionId": id])
        }

        return ["sessionId": id, "hostKey": connection.hostKey.dictionary]
      }
    }

    AsyncFunction("exec") { (sessionId: String, command: String, timeoutMs: Int) async throws -> [String: Any] in
      try await bridged {
        guard let connection = registry.connection(sessionId) else {
          throw SshFailure.session("The SSH connection is closed.")
        }
        return try await connection.exec(command, timeoutMs: timeoutMs, limit: execOutputLimit)
      }
    }

    AsyncFunction("startStream") { [weak self] (sessionId: String, command: String) async throws -> String in
      try await self?.openStream(registry: registry, sessionId: sessionId, request: .exec(command)) ?? ""
    }

    AsyncFunction("startShell") { [weak self] (sessionId: String, cols: Int, rows: Int) async throws -> String in
      try await self?.openStream(registry: registry, sessionId: sessionId, request: .shell(cols: cols, rows: rows)) ?? ""
    }

    AsyncFunction("writeStream") { (streamId: String, data: String) in
      guard let channel = registry.stream(streamId) else {
        throw Exception(name: "SshException", description: "The stream is closed.", code: "ERR_SSH_SESSION")
      }
      SshConnection.write(data, to: channel)
    }

    AsyncFunction("resizeStream") { (streamId: String, cols: Int, rows: Int) in
      guard let channel = registry.stream(streamId) else { return }
      SshConnection.resize(channel, cols: cols, rows: rows)
    }

    AsyncFunction("stopStream") { (streamId: String) in
      registry.removeStream(streamId)?.close(promise: nil)
    }

    AsyncFunction("disconnect") { (sessionId: String) in
      registry.removeConnection(sessionId)?.close()
    }

    // the app's own resource use, for measuring what ssh costs
    Function("getProcessStats") { () -> [String: Any] in
      var usage = rusage()
      getrusage(RUSAGE_SELF, &usage)
      let cpuMs =
        Double(usage.ru_utime.tv_sec + usage.ru_stime.tv_sec) * 1_000
        + Double(usage.ru_utime.tv_usec + usage.ru_stime.tv_usec) / 1_000

      var info = task_vm_info_data_t()
      var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
      let result = withUnsafeMutablePointer(to: &info) {
        $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
          task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
        }
      }

      return [
        "cpuMs": cpuMs,
        "memoryBytes": result == KERN_SUCCESS ? Double(info.phys_footprint) : 0,
        "thermalState": ProcessInfo.processInfo.thermalState.rawValue,
      ]
    }

    Function("isConnected") { (sessionId: String) -> Bool in
      registry.connection(sessionId)?.isActive ?? false
    }

    // terminal rows drawn natively, see TerminalRowsView
    View(TerminalRowsView.self) {
      Events("onSelectionChange", "onTap")

      Prop("lines") { (view, lines: [TerminalLineRecord]) in
        view.setLines(lines)
      }
      Prop("palette") { (view, palette: [String]) in
        view.setPalette(palette)
      }
      Prop("fontSize") { (view, size: Double) in
        view.setFontSize(CGFloat(size))
      }
      Prop("lineHeight") { (view, height: Double) in
        view.setLineHeight(CGFloat(height))
      }
      Prop("firstRow") { (view, row: Int) in
        view.setFirstRow(row)
      }
      Prop("rowCount") { (view, count: Int) in
        view.setRowCount(count)
      }
      Prop("columns") { (view, count: Int) in
        view.setColumns(count)
      }
      Prop("inset") { (view, inset: Double) in
        view.setInset(CGFloat(inset))
      }
      Prop("selection") { (view, selection: [Int]) in
        view.setSelection(selection)
      }

      OnViewDidUpdateProps { view in
        view.didUpdateProps()
      }
    }

    OnDestroy {
      registry.closeAll()
    }
  }
}
