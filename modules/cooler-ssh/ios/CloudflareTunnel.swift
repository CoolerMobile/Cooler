import Foundation

/// options for reaching a server through cloudflare access, like `cloudflared access ssh`
struct CloudflareProxy {
  let hostname: String
  let clientId: String?
  let clientSecret: String?
}

/**
 * carries an ssh connection over a cloudflare access websocket
 *
 * the ssh client talks to one end of a unix socket pair, this tunnel relays
 * the other end as binary websocket frames, the same protocol cloudflared
 * uses. no port is opened, so other apps cannot reach the tunnel
 */
final class CloudflareTunnel: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
  private let localDescriptor: Int32
  private let queue = DispatchQueue(label: "app.getcooler.ssh.cloudflare")
  private var session: URLSession!
  private var task: URLSessionWebSocketTask!
  private var readSource: DispatchSourceRead?
  private var pingTimer: DispatchSourceTimer?
  private var opened: CheckedContinuation<Void, Error>?
  private let lock = NSLock()
  private var closed = false

  private init(localDescriptor: Int32) {
    self.localDescriptor = localDescriptor
    super.init()
  }

  /**
   * open the websocket and the socket pair
   *
   * @param proxy cloudflare options
   * @param timeoutMs time to wait for the websocket
   *
   * @returns the tunnel and the descriptor the ssh client should use
   */
  static func open(_ proxy: CloudflareProxy, timeoutMs: Int) async throws -> (tunnel: CloudflareTunnel, descriptor: Int32) {
    guard let url = URL(string: "wss://\(proxy.hostname)") else {
      throw SshFailure.connect("The Cloudflare hostname is not valid.")
    }

    var descriptors: [Int32] = [0, 0]
    guard Darwin.socketpair(AF_UNIX, SOCK_STREAM, 0, &descriptors) == 0 else {
      throw SshFailure.connect("Could not prepare the Cloudflare tunnel.")
    }

    // writes to a closed peer must fail instead of raising sigpipe
    var noSigPipe: Int32 = 1
    for descriptor in descriptors {
      setsockopt(descriptor, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
    }

    let tunnel = CloudflareTunnel(localDescriptor: descriptors[1])
    var request = URLRequest(url: url, timeoutInterval: TimeInterval(max(1_000, timeoutMs)) / 1_000)
    request.setValue("cooler", forHTTPHeaderField: "User-Agent")
    if let clientId = proxy.clientId, !clientId.isEmpty {
      request.setValue(clientId, forHTTPHeaderField: "Cf-Access-Client-Id")
    }
    if let clientSecret = proxy.clientSecret, !clientSecret.isEmpty {
      request.setValue(clientSecret, forHTTPHeaderField: "Cf-Access-Client-Secret")
    }

    tunnel.session = URLSession(configuration: .ephemeral, delegate: tunnel, delegateQueue: nil)
    tunnel.task = tunnel.session.webSocketTask(with: request)

    do {
      try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
        tunnel.lock.lock()
        tunnel.opened = continuation
        tunnel.lock.unlock()
        tunnel.task.resume()
      }
    } catch {
      Darwin.close(descriptors[0])
      tunnel.close()
      throw error
    }

    tunnel.startRelaying()
    return (tunnel, descriptors[0])
  }

  private func resumeOpened(_ result: Result<Void, Error>) {
    lock.lock()
    let continuation = opened
    opened = nil
    lock.unlock()
    continuation?.resume(with: result)
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
    resumeOpened(.success(()))
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    let status = (task.response as? HTTPURLResponse)?.statusCode
    resumeOpened(.failure(Self.failure(status: status, error: error)))
    close()
  }

  func urlSession(
    _ session: URLSession,
    webSocketTask: URLSessionWebSocketTask,
    didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
    reason: Data?
  ) {
    close()
  }

  /// a readable reason for a websocket that did not open
  private static func failure(status: Int?, error: Error?) -> SshFailure {
    switch status {
    case 301, 302, 303, 307, 401, 403:
      return SshFailure.connect(
        "Cloudflare Access protects this hostname. Add a service token to the connection settings."
      )
    case 404, 502, 503, 530:
      return SshFailure.connect("Cloudflare could not reach the tunnel for this hostname.")
    case let status?:
      return SshFailure.connect("Cloudflare refused the connection (\(status)).")
    default:
      if let urlError = error as? URLError, urlError.code == .timedOut {
        return SshFailure.timeout("Connecting through Cloudflare timed out.")
      }
      return SshFailure.connect("Could not reach the Cloudflare hostname.")
    }
  }

  private func startRelaying() {
    receive()

    // cloudflare closes websockets idle for about 100 seconds, a ping every 30 keeps quiet sessions open
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now() + .seconds(30), repeating: .seconds(30), leeway: .seconds(5))
    timer.setEventHandler { [weak self] in
      self?.task.sendPing { error in
        if error != nil { self?.close() }
      }
    }
    pingTimer = timer
    timer.resume()

    // ssh client to websocket
    let source = DispatchSource.makeReadSource(fileDescriptor: localDescriptor, queue: queue)
    source.setEventHandler { [weak self] in
      guard let self else { return }
      var buffer = [UInt8](repeating: 0, count: 32 * 1024)
      let count = read(self.localDescriptor, &buffer, buffer.count)
      if count <= 0 {
        self.close()
        return
      }
      self.task.send(.data(Data(buffer[0..<count]))) { [weak self] error in
        if error != nil { self?.close() }
      }
    }
    readSource = source
    source.resume()
  }

  // websocket to ssh client
  private func receive() {
    task.receive { [weak self] result in
      guard let self else { return }
      switch result {
      case .success(let message):
        let data: Data
        switch message {
        case .data(let bytes): data = bytes
        case .string(let text): data = Data(text.utf8)
        @unknown default: data = Data()
        }
        self.queue.async {
          if self.writeAll(data) { self.receive() } else { self.close() }
        }
      case .failure:
        self.close()
      }
    }
  }

  private func writeAll(_ data: Data) -> Bool {
    data.withUnsafeBytes { raw -> Bool in
      guard var pointer = raw.baseAddress else { return true }
      var remaining = raw.count
      while remaining > 0 {
        let written = write(localDescriptor, pointer, remaining)
        if written < 0 {
          if errno == EINTR { continue }
          return false
        }
        remaining -= written
        pointer += written
      }
      return true
    }
  }

  /// close the websocket and the socket pair end, the ssh client then sees the connection drop
  func close() {
    lock.lock()
    if closed {
      lock.unlock()
      return
    }
    closed = true
    lock.unlock()

    readSource?.cancel()
    readSource = nil
    pingTimer?.cancel()
    pingTimer = nil
    task?.cancel(with: .normalClosure, reason: nil)
    session?.invalidateAndCancel()
    Darwin.close(localDescriptor)
  }
}
