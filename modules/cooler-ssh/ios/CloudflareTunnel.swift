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
  /// inbound bytes held for the ssh client before the websocket stops reading
  private static let pendingLimit = 1024 * 1024
  /// time an ended websocket gets to hand its last bytes to the ssh client
  private static let drainTimeout = DispatchTimeInterval.seconds(5)

  private let localDescriptor: Int32
  private var session: URLSession!
  private var task: URLSessionWebSocketTask!
  private var opened: CheckedContinuation<Void, Error>?
  private let lock = NSLock()

  /// owns relay startup, i/o and teardown, the state below is only touched on it
  private let queue = DispatchQueue(label: "app.getcooler.ssh.cloudflare")
  private var readSource: DispatchSourceRead?
  private var writeSource: DispatchSourceWrite?
  private var writing = false
  private var liveSources = 0
  private var pingTimer: DispatchSourceTimer?
  private var drainTimer: DispatchSourceTimer?
  private var draining = false
  private var pending: [Data] = []
  private var pendingOffset = 0
  private var pendingBytes = 0
  private var receivePaused = false
  /// bytes handed to the websocket whose send has not completed
  private var sending = 0
  private var readPaused = false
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

    // the relay end never blocks its queue, writes wait for readiness instead
    let flags = fcntl(descriptors[1], F_GETFL)
    guard flags >= 0, fcntl(descriptors[1], F_SETFL, flags | O_NONBLOCK) >= 0 else {
      Darwin.close(descriptors[0])
      Darwin.close(descriptors[1])
      throw SshFailure.connect("Could not prepare the Cloudflare tunnel.")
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
    end()
  }

  func urlSession(
    _ session: URLSession,
    webSocketTask: URLSessionWebSocketTask,
    didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
    reason: Data?
  ) {
    end()
  }

  /// redirects are refused, so the access headers never reach another host and the upgrade fails instead
  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    completionHandler: @escaping @Sendable (URLRequest?) -> Void
  ) {
    completionHandler(nil)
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

  /// start relaying both ways, a no op once the tunnel closed
  private func startRelaying() {
    // held only while relaying starts, the handlers below hold the tunnel weakly
    queue.async { [self] in
      guard !self.closed else { return }

      // ssh client to websocket
      let reader = DispatchSource.makeReadSource(fileDescriptor: self.localDescriptor, queue: self.queue)
      reader.setEventHandler { [weak self] in
        guard let self, !self.closed, !self.draining else { return }
        var buffer = [UInt8](repeating: 0, count: 32 * 1024)
        let count = Darwin.read(self.localDescriptor, &buffer, buffer.count)
        if count < 0 && (errno == EAGAIN || errno == EINTR) { return }
        if count <= 0 {
          self.teardown()
          return
        }
        self.task.send(.data(Data(buffer[0..<count]))) { [weak self] error in
          guard let self else { return }
          if error != nil { self.end() }
          self.queue.async { self.sent(count) }
        }

        // a slow websocket stops the ssh reads instead of growing the send queue
        self.sending += count
        if self.sending >= Self.pendingLimit { self.pauseReading() }
      }
      reader.setCancelHandler { self.sourceCancelled() }

      // websocket to ssh client, only resumed while bytes wait for the socket
      let writer = DispatchSource.makeWriteSource(fileDescriptor: self.localDescriptor, queue: self.queue)
      writer.setEventHandler { [weak self] in
        guard let self, !self.closed else { return }
        self.flushPending()
      }
      writer.setCancelHandler { self.sourceCancelled() }

      self.readSource = reader
      self.writeSource = writer
      self.liveSources = 2
      reader.resume()

      // cloudflare closes websockets idle for about 100 seconds, a ping every 30 keeps quiet sessions open
      let timer = DispatchSource.makeTimerSource(queue: self.queue)
      timer.schedule(deadline: .now() + .seconds(30), repeating: .seconds(30), leeway: .seconds(5))
      timer.setEventHandler { [weak self] in
        guard let self, !self.closed, !self.draining else { return }
        self.task.sendPing { [weak self] error in
          if error != nil { self?.end() }
        }
      }
      self.pingTimer = timer
      timer.resume()

      self.receive()
    }
  }

  /// websocket to ssh client, one receive at a time, runs on the queue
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
          guard !self.closed else { return }
          self.deliver(data)
          guard !self.closed, !self.draining else { return }

          // a slow ssh client stops the websocket reads instead of growing the buffer
          if self.pendingBytes < Self.pendingLimit {
            self.receive()
          } else {
            self.receivePaused = true
          }
        }
      case .failure:
        self.end()
      }
    }
  }

  /// queue inbound bytes for the ssh client, keeping their order
  private func deliver(_ data: Data) {
    guard !data.isEmpty else { return }
    pending.append(data)
    pendingBytes += data.count
    flushPending()
  }

  /// write what the socket takes without blocking, the write source picks up the rest
  private func flushPending() {
    while let chunk = pending.first {
      let offset = pendingOffset
      let (written, failure) = chunk.withUnsafeBytes { raw -> (Int, Int32) in
        guard let base = raw.baseAddress else { return (0, 0) }
        let result = Darwin.write(localDescriptor, base + offset, raw.count - offset)
        return (result, result < 0 ? errno : 0)
      }

      if written < 0 {
        if failure == EINTR { continue }
        if failure == EAGAIN { break }
        teardown()
        return
      }

      pendingOffset += written
      pendingBytes -= written
      if pendingOffset >= chunk.count {
        pending.removeFirst()
        pendingOffset = 0
      }
    }

    // an ended websocket closes once its last bytes are out
    if draining && pending.isEmpty {
      teardown()
      return
    }

    if pending.isEmpty {
      pauseWriting()
    } else {
      resumeWriting()
    }

    if receivePaused && !draining && pendingBytes < Self.pendingLimit {
      receivePaused = false
      receive()
    }
  }

  private func resumeWriting() {
    guard !writing, let writeSource else { return }
    writing = true
    writeSource.resume()
  }

  private func pauseWriting() {
    guard writing, let writeSource else { return }
    writing = false
    writeSource.suspend()
  }

  /// a send completed, reads resume once the websocket caught up, runs on the queue
  private func sent(_ count: Int) {
    sending -= count
    guard readPaused, !closed, !draining, sending < Self.pendingLimit, let readSource else { return }
    readPaused = false
    readSource.resume()
  }

  private func pauseReading() {
    guard !readPaused, let readSource else { return }
    readPaused = true
    readSource.suspend()
  }

  /// a suspended source must be resumed to cancel and release it
  private func cancelReading() {
    guard let readSource else { return }
    if readPaused { readSource.resume() }
    readPaused = false
    readSource.cancel()
    self.readSource = nil
  }

  /// the descriptor closes once every source using it has stopped
  private func sourceCancelled() {
    liveSources -= 1
    if liveSources == 0 { Darwin.close(localDescriptor) }
  }

  /// close the websocket and the socket pair end, the ssh client then sees the connection drop
  func close() {
    queue.async { self.teardown() }
  }

  /// the websocket ended, bytes it already delivered still reach the ssh client
  private func end() {
    queue.async { self.drain() }
  }

  /**
   * stop talking to the websocket, then tear down once pending bytes are written
   *
   * runs on the queue, bounded so an ssh client that stopped reading cannot hold it open
   */
  private func drain() {
    guard !closed, !draining else { return }
    draining = true
    receivePaused = false

    pingTimer?.cancel()
    pingTimer = nil
    cancelReading()

    guard !pending.isEmpty else {
      teardown()
      return
    }

    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now() + Self.drainTimeout)
    timer.setEventHandler { [weak self] in self?.teardown() }
    drainTimer = timer
    timer.resume()
  }

  /// stop all i/o, runs on the queue
  private func teardown() {
    guard !closed else { return }
    closed = true

    drainTimer?.cancel()
    drainTimer = nil
    pingTimer?.cancel()
    pingTimer = nil
    cancelReading()
    if let writeSource {
      // a suspended or never started source must be resumed to cancel and release it
      if !writing { writeSource.resume() }
      writing = false
      writeSource.cancel()
    }
    writeSource = nil
    pending.removeAll()
    pendingOffset = 0
    pendingBytes = 0

    task?.cancel(with: .normalClosure, reason: nil)
    session?.invalidateAndCancel()

    // without sources nothing else uses the descriptor, otherwise the last cancel handler closes it
    if liveSources == 0 { Darwin.close(localDescriptor) }
  }
}
