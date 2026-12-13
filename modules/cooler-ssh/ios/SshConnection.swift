import Citadel
import CryptoKit
import Foundation
import NIO
@preconcurrency import NIOSSH

/// a failure reported to javascript with a stable code
struct SshFailure: Error {
  let code: String
  let message: String

  static func connect(_ message: String) -> SshFailure { SshFailure(code: "ERR_SSH_CONNECT", message: message) }
  static func auth(_ message: String) -> SshFailure { SshFailure(code: "ERR_SSH_AUTH", message: message) }
  static func key(_ message: String) -> SshFailure { SshFailure(code: "ERR_SSH_KEY", message: message) }
  static func timeout(_ message: String) -> SshFailure { SshFailure(code: "ERR_SSH_TIMEOUT", message: message) }
  static func session(_ message: String) -> SshFailure { SshFailure(code: "ERR_SSH_SESSION", message: message) }
  static func exec(_ message: String) -> SshFailure { SshFailure(code: "ERR_SSH_EXEC", message: message) }
}

/// a server host key and its openssh style sha256 fingerprint
struct HostKey {
  let algorithm: String
  let fingerprint: String

  var dictionary: [String: String] { ["algorithm": algorithm, "fingerprint": fingerprint] }
}

private struct HostKeyMismatch: Error {
  let algorithm: String
  let fingerprint: String
}

/**
 * host key check pinned to a sha256 fingerprint
 *
 * without a pin every key is accepted and reported back, so javascript can
 * pin it on first use
 */
private final class HostKeyPin: NIOSSHClientServerAuthenticationDelegate, @unchecked Sendable {
  private let expected: String?
  private let lock = NSLock()
  private var _presented: HostKey?

  init(expected: String?) {
    self.expected = expected
  }

  var presented: HostKey? {
    lock.lock()
    defer { lock.unlock() }
    return _presented
  }

  func validateHostKey(hostKey: NIOSSHPublicKey, validationCompletePromise: EventLoopPromise<Void>) {
    let parts = String(openSSHPublicKey: hostKey).split(separator: " ")
    guard parts.count >= 2, let blob = Data(base64Encoded: String(parts[1])) else {
      validationCompletePromise.fail(
        HostKeyMismatch(algorithm: parts.first.map { String($0) } ?? "unknown", fingerprint: "unknown")
      )
      return
    }

    let digest = Data(SHA256.hash(data: blob)).base64EncodedString()
    let key = HostKey(
      algorithm: String(parts[0]),
      fingerprint: "SHA256:" + digest.trimmingCharacters(in: CharacterSet(charactersIn: "="))
    )

    lock.lock()
    _presented = key
    lock.unlock()

    if let expected, expected != key.fingerprint {
      validationCompletePromise.fail(HostKeyMismatch(algorithm: key.algorithm, fingerprint: key.fingerprint))
    } else {
      validationCompletePromise.succeed(())
    }
  }
}

/// a parsed private key
private enum PrivateKey {
  case ed25519(Curve25519.Signing.PrivateKey)
  case rsa(Insecure.RSA.PrivateKey)

  /**
   * parse an openssh private key
   *
   * @param text key text
   * @param passphrase passphrase for encrypted keys
   */
  init(text: String, passphrase: String?) throws {
    let key = text.trimmingCharacters(in: .whitespacesAndNewlines) + "\n"
    let decryptionKey = passphrase.flatMap { $0.isEmpty ? nil : $0.data(using: .utf8) }

    if key.contains("BEGIN RSA PRIVATE KEY") || key.contains("BEGIN PRIVATE KEY") || key.contains("BEGIN EC PRIVATE KEY") {
      throw SshFailure.key("Only OpenSSH formatted keys are supported. Convert it with ssh-keygen -p -f <key>.")
    }

    let type: SSHKeyType
    do {
      type = try SSHKeyDetection.detectPrivateKeyType(from: key)
    } catch SSHKeyDetectionError.passphraseRequired, SSHKeyDetectionError.encryptedPrivateKey {
      throw SshFailure.key("This private key needs a passphrase.")
    } catch {
      throw SshFailure.key("This is not a valid OpenSSH private key.")
    }

    do {
      switch type {
      case .ed25519:
        self = .ed25519(try Curve25519.Signing.PrivateKey(sshEd25519: key, decryptionKey: decryptionKey))
      case .rsa:
        self = .rsa(try Insecure.RSA.PrivateKey(sshRsa: key, decryptionKey: decryptionKey))
      default:
        throw SshFailure.key("Only Ed25519 and RSA keys are supported.")
      }
    } catch let failure as SshFailure {
      throw failure
    } catch {
      throw SshFailure.key(
        decryptionKey == nil
          ? "This private key could not be read. It may need a passphrase."
          : "This private key could not be read. Check the passphrase."
      )
    }
  }

  /// a fresh authentication method, since citadel's keeps per attempt state
  func authentication(username: String) -> SSHAuthenticationMethod {
    switch self {
    case .ed25519(let key): return .ed25519(username: username, privateKey: key)
    case .rsa(let key): return .rsa(username: username, privateKey: key)
    }
  }
}

/// the server refused a channel request
private struct RequestRefused: Error {}

/// the channel closed before the server accepted its request
private struct ClosedBeforeReply: Error {}

/// a child channel's deadline passed
private struct ChannelExpired: Error {}

/**
 * a deadline for a child channel, armed before the channel is opened
 *
 * expiry fails every wait raced against it, so a silent server cannot hang startup
 */
private final class ChannelDeadline: @unchecked Sendable {
  private enum State {
    case armed
    case expired
    case disarmed
  }

  private let lock = NSLock()
  private let expiry: EventLoopPromise<Void>
  private var state = State.armed
  private var task: Scheduled<Void>?

  /**
   * @param eventLoop the connection's event loop
   * @param timeout time until expiry
   * @param onExpire called once on expiry, on the event loop
   */
  init(on eventLoop: EventLoop, in timeout: TimeAmount, onExpire: @escaping @Sendable () -> Void) {
    expiry = eventLoop.makePromise(of: Void.self)
    task = eventLoop.scheduleTask(in: timeout) { self.expire(onExpire) }
  }

  var isExpired: Bool {
    lock.lock()
    defer { lock.unlock() }
    return state == .expired
  }

  private func expire(_ onExpire: () -> Void) {
    lock.lock()
    let armed = state == .armed
    if armed { state = .expired }
    lock.unlock()
    guard armed else { return }

    expiry.fail(ChannelExpired())
    onExpire()
  }

  /**
   * stop the deadline, so it cannot touch a running channel
   *
   * @returns false when it already passed
   */
  @discardableResult
  func disarm() -> Bool {
    lock.lock()
    let armed = state == .armed
    if armed { state = .disarmed }
    let expired = state == .expired
    lock.unlock()

    if armed {
      task?.cancel()
      expiry.succeed(())
    }
    return !expired
  }

  /**
   * wait for a future, or fail once the deadline passes first
   *
   * @param future what startup waits on
   */
  func race<T: Sendable>(_ future: EventLoopFuture<T>) -> EventLoopFuture<T> {
    let promise = future.eventLoop.makePromise(of: T.self)
    future.cascade(to: promise)
    expiry.futureResult.whenFailure { error in promise.fail(error) }
    return promise.futureResult
  }
}

/**
 * output of a child channel running one command
 *
 * reports output as it arrives and the exit status once the channel closes,
 * only touched on the channel's event loop
 */
final class ExecHandler: ChannelDuplexHandler, @unchecked Sendable {
  typealias InboundIn = SSHChannelData
  typealias InboundOut = ByteBuffer
  typealias OutboundIn = ByteBuffer
  typealias OutboundOut = SSHChannelData

  enum Output {
    case stdout(ByteBuffer)
    case stderr(ByteBuffer)
  }

  private let onOutput: (Output) -> Void
  private let onExit: (Int?, Bool, Error?) -> Void
  private var exitStatus: Int?
  private var failed = false
  private var error: Error?
  private var accepted = false
  private var expired = false
  private var finished = false
  private var openPending = false
  private var reply: EventLoopPromise<Void>?
  private var channel: Channel?

  /**
   * @param onOutput called for every output chunk
   * @param onExit called once with the exit status, whether the server refused the command and any channel error
   */
  init(onOutput: @escaping (Output) -> Void, onExit: @escaping (Int?, Bool, Error?) -> Void) {
    self.onOutput = onOutput
    self.onExit = onExit
  }

  func handlerAdded(context: ChannelHandlerContext) {
    channel = context.channel

    // the deadline passed before the channel existed
    if expired {
      context.close(promise: nil)
      return
    }

    context.channel.setOption(ChannelOptions.allowRemoteHalfClosure, value: true).whenFailure { error in
      context.fireErrorCaught(error)
    }
  }

  /**
   * expect the server's answer to a request sent with want reply
   *
   * @param promise settled once the server accepts or refuses
   */
  func expectReply(_ promise: EventLoopPromise<Void>) {
    if finished {
      promise.fail(ClosedBeforeReply())
      return
    }
    reply = promise
  }

  /// settle the pending reply, if any
  private func settleReply(_ result: Result<Void, Error>) {
    guard let reply else { return }
    self.reply = nil
    reply.completeWith(result)
  }

  /// the open request went out
  func openRequested() {
    openPending = true
  }

  /// the server answered the open, either way
  func openAnswered() {
    openPending = false
  }

  /**
   * close the channel now, or as soon as it exists, and stop waiting for a reply
   *
   * @returns whether the server still had not answered the open
   */
  @discardableResult
  func expire() -> Bool {
    expired = true
    settleReply(.failure(ChannelExpired()))
    channel?.close(promise: nil)
    return openPending
  }

  func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
    switch event {
    case let status as SSHChannelRequestEvent.ExitStatus:
      exitStatus = status.exitStatus
    case is ChannelSuccessEvent:
      accepted = true
      settleReply(.success(()))
    case is ChannelFailureEvent:
      failed = true
      settleReply(.failure(RequestRefused()))
      context.close(promise: nil)
    default:
      context.fireUserInboundEventTriggered(event)
    }
  }

  func channelRead(context: ChannelHandlerContext, data: NIOAny) {
    let message = unwrapInboundIn(data)
    guard case .byteBuffer(let buffer) = message.data else { return }

    switch message.type {
    case .channel: onOutput(.stdout(buffer))
    case .stdErr: onOutput(.stderr(buffer))
    default: break
    }
  }

  func write(context: ChannelHandlerContext, data: NIOAny, promise: EventLoopPromise<Void>?) {
    let buffer = unwrapOutboundIn(data)
    context.write(wrapOutboundOut(SSHChannelData(type: .channel, data: .byteBuffer(buffer))), promise: promise)
  }

  func errorCaught(context: ChannelHandlerContext, error: Error) {
    // kept so exec rejects instead of returning partial output
    if self.error == nil { self.error = error }
    context.close(promise: nil)
  }

  func channelInactive(context: ChannelHandlerContext) {
    finish()
    context.fireChannelInactive()
  }

  func handlerRemoved(context: ChannelHandlerContext) {
    finish()
  }

  private func finish() {
    guard !finished else { return }
    finished = true
    channel = nil

    // a request the server never accepted never ran
    if !accepted && !failed && error == nil { error = ClosedBeforeReply() }
    settleReply(.failure(ClosedBeforeReply()))
    onExit(exitStatus, failed, error)
  }
}

/**
 * turns byte chunks into text without splitting multi byte characters
 */
final class Utf8Chunker {
  private var pending: [UInt8] = []

  func decode(_ buffer: ByteBuffer) -> String {
    // nothing new to decode, held bytes wait for the next chunk
    guard buffer.readableBytes > 0 else { return "" }
    pending.append(contentsOf: buffer.readableBytesView)

    // hold back an incomplete trailing character for the next chunk
    var cut = pending.count
    for back in 1...min(3, pending.count) {
      let byte = pending[pending.count - back]
      if byte & 0b1100_0000 == 0b1000_0000 { continue }
      let length = byte >= 0b1111_0000 ? 4 : byte >= 0b1110_0000 ? 3 : byte >= 0b1100_0000 ? 2 : 1
      if length > back { cut = pending.count - back }
      break
    }

    let text = String(decoding: pending[0..<cut], as: UTF8.self)
    pending.removeFirst(cut)
    return text
  }

  func flush() -> String {
    defer { pending.removeAll() }
    return String(decoding: pending, as: UTF8.self)
  }
}

/**
 * batches stream output, so javascript gets at most one event per frame
 *
 * a flood arrives as many small ssh packets, forwarding each one would cost a
 * bridge event and a js wake up apiece
 */
final class OutputCoalescer: @unchecked Sendable {
  /// one frame at 60hz
  static let interval = TimeAmount.milliseconds(16)
  /// flushed early past this size, so memory stays bounded during a flood
  static let limit = 64 * 1024

  private let lock = NSLock()
  private let eventLoop: EventLoop
  private let emit: (String, String) -> Void
  private var stdout = ""
  private var stderr = ""
  private var pendingBytes = 0
  private var scheduled = false

  init(eventLoop: EventLoop, emit: @escaping (String, String) -> Void) {
    self.eventLoop = eventLoop
    self.emit = emit
  }

  func append(_ stream: String, _ text: String) {
    lock.lock()
    if stream == "stderr" { stderr += text } else { stdout += text }
    pendingBytes += text.utf8.count
    let full = pendingBytes >= Self.limit
    let schedule = !full && !scheduled
    if schedule { scheduled = true }
    lock.unlock()

    if full {
      flush()
    } else if schedule {
      eventLoop.scheduleTask(in: Self.interval) { [weak self] in self?.flush() }
    }
  }

  /// send whatever is buffered now
  func flush() {
    lock.lock()
    let out = stdout
    let err = stderr
    stdout = ""
    stderr = ""
    pendingBytes = 0
    scheduled = false
    lock.unlock()

    if !out.isEmpty { emit("stdout", out) }
    if !err.isEmpty { emit("stderr", err) }
  }
}

/// runs a closure once, from whichever thread gets there first
private final class Once<T>: @unchecked Sendable {
  private let lock = NSLock()
  private var continuation: CheckedContinuation<T, Error>?
  private var deadline: ChannelDeadline?

  init(_ continuation: CheckedContinuation<T, Error>) {
    self.continuation = continuation
  }

  /// disarm this deadline once settled
  func disarmOnResume(_ deadline: ChannelDeadline) {
    lock.lock()
    let settled = continuation == nil
    if !settled { self.deadline = deadline }
    lock.unlock()
    if settled { deadline.disarm() }
  }

  func resume(with result: Result<T, Error>) {
    lock.lock()
    let continuation = self.continuation
    let deadline = self.deadline
    self.continuation = nil
    self.deadline = nil
    lock.unlock()
    deadline?.disarm()
    continuation?.resume(with: result)
  }
}

/// collected output of a command, capped so a noisy command cannot exhaust memory
private final class OutputBuffer: @unchecked Sendable {
  private let lock = NSLock()
  private let limit: Int
  private var stdout = ByteBuffer()
  private var stderr = ByteBuffer()
  private(set) var truncated = false

  init(limit: Int) {
    self.limit = limit
  }

  func append(_ output: ExecHandler.Output) {
    lock.lock()
    defer { lock.unlock() }

    switch output {
    case .stdout(var chunk):
      guard stdout.readableBytes + stderr.readableBytes + chunk.readableBytes <= limit else {
        truncated = true
        return
      }
      stdout.writeBuffer(&chunk)
    case .stderr(var chunk):
      guard stdout.readableBytes + stderr.readableBytes + chunk.readableBytes <= limit else {
        truncated = true
        return
      }
      stderr.writeBuffer(&chunk)
    }
  }

  func result(exitStatus: Int?) -> [String: Any] {
    lock.lock()
    defer { lock.unlock() }

    return [
      "stdout": String(buffer: stdout),
      "stderr": String(buffer: stderr),
      "exitCode": exitStatus as Any,
      "truncated": truncated,
    ]
  }
}

/// what a child channel runs
enum ChannelRequest {
  /// a single command
  case exec(String)
  /// an interactive login shell on a pseudo terminal
  case shell(cols: Int, rows: Int)
}

/// one authenticated ssh connection
/// a sign in that did not finish in time
private struct SignInTimeout: Error {}

/// the transport closed before the sign in finished
private struct ClosedBeforeSignIn: Error {}

/**
 * reports when the ssh sign in finishes
 *
 * only touched on the channel's event loop
 */
private final class SignInHandler: ChannelInboundHandler, @unchecked Sendable {
  typealias InboundIn = Any

  private let promise: EventLoopPromise<Void>
  private var finished = false

  init(promise: EventLoopPromise<Void>) {
    self.promise = promise
  }

  /// settle the sign in once, later calls are ignored
  func finish(_ result: Result<Void, Error>) {
    guard !finished else { return }
    finished = true
    promise.completeWith(result)
  }

  func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
    if event is UserAuthSuccessEvent { finish(.success(())) }
    context.fireUserInboundEventTriggered(event)
  }

  func errorCaught(context: ChannelHandlerContext, error: Error) {
    finish(.failure(error))
    context.fireErrorCaught(error)
  }

  func channelInactive(context: ChannelHandlerContext) {
    finish(.failure(ClosedBeforeSignIn()))
    context.fireChannelInactive()
  }
}

/// rsa keys need registering with nio ssh once, ed25519 is built in
private let registerAlgorithms: Void = {
  NIOSSHAlgorithms.register(publicKey: Insecure.RSA.PublicKey.self, signature: Insecure.RSA.Signature.self)
}()

/**
 * probes the server so a dead link closes instead of being reused
 *
 * nio ssh only exposes tcp forwarding global requests, so this cancels a forward
 * that never existed, servers refuse it, and any answer proves the link is alive.
 * only touched on the connection's event loop
 */
private final class KeepAlive: @unchecked Sendable {
  private var unanswered = 0

  /**
   * probe until the connection closes
   *
   * @param channel the connection's channel
   * @param interval time between probes
   * @param missed unanswered probes before the connection is closed
   */
  func start(on channel: Channel, interval: TimeAmount, missed: Int) {
    let task = channel.eventLoop.scheduleRepeatedTask(initialDelay: interval, delay: interval) { _ in
      self.probe(channel, missed: missed)
    }
    channel.closeFuture.whenComplete { _ in task.cancel() }
  }

  private func probe(_ channel: Channel, missed: Int) {
    // closing goes through close future, so javascript sees a disconnect
    guard unanswered < missed else {
      channel.close(promise: nil)
      return
    }
    guard let ssh = try? channel.pipeline.syncOperations.handler(type: NIOSSHHandler.self) else { return }

    unanswered += 1
    let reply = channel.eventLoop.makePromise(of: GlobalRequest.TCPForwardingResponse?.self)
    reply.futureResult.whenComplete { _ in self.unanswered = 0 }
    ssh.sendTCPForwardingRequest(.cancel(host: "localhost", port: 0), promise: reply)
  }
}

/// one authenticated ssh connection
final class SshConnection: @unchecked Sendable {
  /// time a stream gets for its channel to open and its requests to be accepted
  private static let startupTimeout = TimeAmount.seconds(15)
  /// time between keepalives, the same as android
  private static let keepAliveInterval = TimeAmount.seconds(15)
  /// unanswered keepalives before the connection counts as dead
  private static let keepAliveMissed = 3

  let id = UUID().uuidString
  let hostKey: HostKey
  private let channel: Channel
  private let tunnel: CloudflareTunnel?

  private init(channel: Channel, hostKey: HostKey, tunnel: CloudflareTunnel?) {
    self.channel = channel
    self.hostKey = hostKey
    self.tunnel = tunnel
    channel.closeFuture.whenComplete { _ in tunnel?.close() }
    KeepAlive().start(on: channel, interval: Self.keepAliveInterval, missed: Self.keepAliveMissed)
  }

  var isActive: Bool { channel.isActive }

  /**
   * connect and authenticate
   *
   * the ssh handlers are added in the bootstrap's channel initializer, which
   * nio runs on the channel's event loop as its pipeline requires
   *
   * @param options connection options from javascript
   */
  static func open(_ options: SshConnectOptions) async throws -> SshConnection {
    _ = registerAlgorithms
    let key = try PrivateKey(text: options.privateKey, passphrase: options.passphrase)
    let pin = HostKeyPin(expected: options.hostKeyFingerprint)
    let username = options.username
    let timeout = TimeAmount.milliseconds(Int64(max(1_000, options.timeoutMs)))

    let eventLoop = MultiThreadedEventLoopGroup.singleton.next()
    let signedIn = eventLoop.makePromise(of: Void.self)
    let signIn = SignInHandler(promise: signedIn)

    let bootstrap = ClientBootstrap(group: eventLoop).channelInitializer { channel in
      var configuration = SSHClientConfiguration(
        userAuthDelegate: key.authentication(username: username),
        serverAuthDelegate: pin
      )
      // older servers may only offer these, as with citadel's defaults
      configuration.transportProtectionSchemes.append(AES128CTR.self)
      configuration.keyExchangeAlgorithms.append(contentsOf: [
        DiffieHellmanGroup14Sha1.self,
        DiffieHellmanGroup14Sha256.self,
      ])

      do {
        try channel.pipeline.syncOperations.addHandlers(
          NIOSSHHandler(role: .client(configuration), allocator: channel.allocator, inboundChildChannelInitializer: nil),
          signIn
        )
        return channel.eventLoop.makeSucceededVoidFuture()
      } catch {
        return channel.eventLoop.makeFailedFuture(error)
      }
    }

    let channel: Channel
    var tunnel: CloudflareTunnel?
    if let proxy = options.proxy {
      guard proxy.type == "cloudflare", !proxy.hostname.isEmpty else {
        throw SshFailure.connect("This proxy type is not supported.")
      }

      let opened = try await CloudflareTunnel.open(
        CloudflareProxy(hostname: proxy.hostname, clientId: proxy.clientId, clientSecret: proxy.clientSecret),
        timeoutMs: options.timeoutMs
      )
      tunnel = opened.tunnel
      let descriptor = opened.descriptor

      // nio can only fail to adopt the descriptor on these two calls, so they are made and checked first
      var noSigPipe: Int32 = 1
      let flags = fcntl(descriptor, F_GETFL)
      guard
        setsockopt(descriptor, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size)) == 0,
        flags >= 0,
        fcntl(descriptor, F_SETFL, flags | O_NONBLOCK) >= 0
      else {
        Darwin.close(descriptor)
        opened.tunnel.close()
        throw SshFailure.connect("Could not start the Cloudflare tunnel.")
      }

      do {
        channel = try await bootstrap.withConnectedSocket(descriptor).get()
      } catch {
        // nio owns the descriptor from here and closes it itself on failure
        opened.tunnel.close()
        throw SshFailure.connect("Could not start the Cloudflare tunnel.")
      }
    } else {
      do {
        channel = try await bootstrap
          .connectTimeout(timeout)
          .channelOption(ChannelOptions.socket(SocketOptionLevel(IPPROTO_TCP), TCP_NODELAY), value: 1)
          // lets routers and the server see an idle session is still alive
          .channelOption(ChannelOptions.socket(SocketOptionLevel(SOL_SOCKET), SO_KEEPALIVE), value: 1)
          .connect(host: options.host, port: options.port)
          .get()
      } catch ChannelError.connectTimeout {
        throw SshFailure.timeout("Connecting to the server timed out.")
      } catch {
        throw SshFailure.connect("Could not reach the server.")
      }
    }

    // the sign in has its own deadline, a silent server must not hang forever
    eventLoop.scheduleTask(in: timeout) { signIn.finish(.failure(SignInTimeout())) }

    do {
      try await signedIn.futureResult.get()
      guard let hostKey = pin.presented else {
        channel.close(promise: nil)
        tunnel?.close()
        throw SshFailure.connect("The server did not present a host key.")
      }

      return SshConnection(channel: channel, hostKey: hostKey, tunnel: tunnel)
    } catch let failure as SshFailure {
      throw failure
    } catch {
      channel.close(promise: nil)
      tunnel?.close()

      if let mismatch = error as? HostKeyMismatch {
        throw SshFailure(
          code: "ERR_SSH_HOST_KEY_MISMATCH",
          message: "The server's host key changed (\(mismatch.algorithm) \(mismatch.fingerprint))."
        )
      }
      if let presented = pin.presented, let expected = options.hostKeyFingerprint, presented.fingerprint != expected {
        throw SshFailure(
          code: "ERR_SSH_HOST_KEY_MISMATCH",
          message: "The server's host key changed (\(presented.algorithm) \(presented.fingerprint))."
        )
      }
      if error is SignInTimeout {
        throw SshFailure.timeout(
          pin.presented == nil ? "The server did not answer in time." : "Signing in to the server timed out."
        )
      }
      if error is SSHClientError || error is AuthenticationFailed || pin.presented != nil {
        throw SshFailure.auth("The server rejected the key for \(username).")
      }
      throw SshFailure.connect(
        tunnel == nil
          ? "Could not start an SSH session."
          : "Cloudflare connected, but no SSH server answered. Check that the tunnel points to ssh://localhost:22."
      )
    }
  }

  /// called once when the connection closes, for any reason
  func onClose(_ callback: @escaping @Sendable () -> Void) {
    channel.closeFuture.whenComplete { _ in callback() }
  }

  func close() {
    channel.close(promise: nil)
  }

  /**
   * open a child channel running a command or a shell
   *
   * @param request what the channel runs
   * @param handler output handler
   * @param deadline every wait during startup gives up once it passes
   * @param commitsStartup disarm the deadline once the last request is accepted, for streams
   */
  private func openChannel(
    _ request: ChannelRequest,
    handler: ExecHandler,
    deadline: ChannelDeadline,
    commitsStartup: Bool
  ) async throws -> Channel {
    guard channel.isActive else { throw SshFailure.session("The SSH connection is closed.") }

    // an unanswered open cannot be cancelled in nio ssh, the race only stops us waiting on it
    let parent = channel
    let child: Channel
    do {
      child = try await deadline.race(parent.eventLoop.flatSubmit {
        parent.pipeline.handler(type: NIOSSHHandler.self).flatMap { ssh -> EventLoopFuture<Channel> in
          guard !deadline.isExpired else { return parent.eventLoop.makeFailedFuture(ChannelExpired()) }

          let promise = parent.eventLoop.makePromise(of: Channel.self)
          handler.openRequested()
          ssh.createChannel(promise, channelType: .session) { child, _ in
            child.pipeline.addHandler(handler)
          }
          promise.futureResult.whenComplete { _ in handler.openAnswered() }
          return promise.futureResult
        }
      }).get()
    } catch {
      if deadline.isExpired { throw SshFailure.timeout("Starting the command timed out.") }
      throw SshFailure.session("Could not open an SSH channel.")
    }

    // a written request only means it left, each one waits for the server to accept it
    do {
      switch request {
      case .exec(let command):
        try await sendRequest(on: child, handler: handler, deadline: deadline, commits: commitsStartup) {
          child.triggerUserOutboundEvent(SSHChannelRequestEvent.ExecRequest(command: command, wantReply: true))
        }
      case .shell(let cols, let rows):
        try await sendRequest(on: child, handler: handler, deadline: deadline) {
          child.triggerUserOutboundEvent(
            SSHChannelRequestEvent.PseudoTerminalRequest(
              wantReply: true,
              term: "xterm-256color",
              terminalCharacterWidth: max(1, cols),
              terminalRowHeight: max(1, rows),
              terminalPixelWidth: 0,
              terminalPixelHeight: 0,
              terminalModes: SSHTerminalModes([:])
            )
          )
        }
        try await sendRequest(on: child, handler: handler, deadline: deadline, commits: commitsStartup) {
          child.triggerUserOutboundEvent(SSHChannelRequestEvent.ShellRequest(wantReply: true))
        }
      }
    } catch {
      child.close(promise: nil)
      if deadline.isExpired {
        throw SshFailure.timeout("Starting the command timed out.")
      }
      if error is ClosedBeforeReply {
        throw SshFailure.session("The SSH channel closed before the command started.")
      }
      throw SshFailure.exec("The server refused to run the command.")
    }

    return child
  }

  /**
   * send a request with want reply and wait for the server to accept it
   *
   * the reply is registered before the request goes out, so it cannot be missed
   *
   * @param child child channel
   * @param handler the child's handler, which sees the answer
   * @param deadline stops the wait once it passes
   * @param commits disarm the deadline the moment the server accepts
   * @param trigger sends the request
   */
  private func sendRequest(
    on child: Channel,
    handler: ExecHandler,
    deadline: ChannelDeadline,
    commits: Bool = false,
    _ trigger: () -> EventLoopFuture<Void>
  ) async throws {
    guard !deadline.isExpired else { throw ChannelExpired() }

    let reply = try await child.eventLoop.submit {
      let promise = child.eventLoop.makePromise(of: Void.self)
      // disarmed on the event loop as the reply lands, so expiry cannot close an accepted channel
      if commits {
        promise.futureResult.whenSuccess { _ in _ = deadline.disarm() }
      }
      handler.expectReply(promise)
      return promise.futureResult
    }.get()

    try await deadline.race(trigger()).get()
    try await deadline.race(reply).get()
  }

  /**
   * expire a child channel, and drop the connection if the server never answered its open
   *
   * nio ssh cannot cancel an unanswered open, closing the connection reclaims it and
   * reports a disconnect, so the next attempt reconnects
   *
   * @param handler the child's handler
   * @param parent the connection's channel
   */
  private static func expire(_ handler: ExecHandler, parent: Channel) {
    if handler.expire() { parent.close(promise: nil) }
  }

  /**
   * run a command and collect its output
   *
   * @param command shell command
   * @param timeoutMs time before the caller gets a timeout and the channel is closed
   * @param limit output cap in bytes
   */
  func exec(_ command: String, timeoutMs: Int, limit: Int) async throws -> [String: Any] {
    let output = OutputBuffer(limit: limit)
    // child channels share the connection's event loop
    let parent = channel
    let eventLoop = parent.eventLoop

    return try await withCheckedThrowingContinuation { continuation in
      let once = Once(continuation)
      let handler = ExecHandler(
        onOutput: { output.append($0) },
        onExit: { status, failed, error in
          if failed {
            once.resume(with: .failure(SshFailure.exec("The server refused to run the command.")))
          } else if let error {
            once.resume(with: .failure(SshFailure.session(
              error is ClosedBeforeReply
                ? "The SSH channel closed before the command started."
                : "The SSH channel failed while running the command."
            )))
          } else {
            once.resume(with: .success(output.result(exitStatus: status)))
          }
        }
      )

      // started before the channel opens and also ends startup, so a server that never answers still settles the caller
      let deadline = ChannelDeadline(on: eventLoop, in: .milliseconds(Int64(max(1_000, timeoutMs)))) {
        once.resume(with: .failure(SshFailure.timeout("The command timed out.")))
        SshConnection.expire(handler, parent: parent)
      }
      once.disarmOnResume(deadline)

      Task {
        do {
          _ = try await openChannel(.exec(command), handler: handler, deadline: deadline, commitsStartup: false)
        } catch {
          once.resume(with: .failure(error))
        }
      }
    }
  }

  /**
   * run a long lived command or a shell and stream its output
   *
   * @param request what the channel runs
   * @param onData called with the stream name and text
   * @param onEnd called once with the exit status
   *
   * @returns the child channel, close it to stop the command
   */
  func stream(
    _ request: ChannelRequest,
    onData: @escaping (String, String) -> Void,
    onEnd: @escaping (Int?) -> Void
  ) async throws -> Channel {
    let stdout = Utf8Chunker()
    let stderr = Utf8Chunker()
    let output = OutputCoalescer(eventLoop: channel.eventLoop, emit: onData)
    let handler = ExecHandler(
      onOutput: { chunk in
        switch chunk {
        case .stdout(let bytes):
          let text = stdout.decode(bytes)
          if !text.isEmpty { output.append("stdout", text) }
        case .stderr(let bytes):
          let text = stderr.decode(bytes)
          if !text.isEmpty { output.append("stderr", text) }
        }
      },
      onExit: { status, _, _ in
        let restOut = stdout.flush()
        let restErr = stderr.flush()
        if !restOut.isEmpty { output.append("stdout", restOut) }
        if !restErr.isEmpty { output.append("stderr", restErr) }
        // everything buffered goes out before the end event
        output.flush()
        onEnd(status)
      }
    )

    let parent = channel
    let deadline = ChannelDeadline(on: parent.eventLoop, in: Self.startupTimeout) {
      SshConnection.expire(handler, parent: parent)
    }
    let child: Channel
    do {
      child = try await openChannel(request, handler: handler, deadline: deadline, commitsStartup: true)
    } catch {
      deadline.disarm()
      throw error
    }

    // the accepted reply already disarmed it, this only catches a startup that never committed
    guard deadline.disarm() else {
      child.close(promise: nil)
      throw SshFailure.timeout("Starting the command timed out.")
    }
    return child
  }

  /**
   * send input to a shell
   *
   * @param text text, including control characters such as ctrl+c
   * @param channel shell channel
   */
  static func write(_ text: String, to channel: Channel) {
    channel.writeAndFlush(ByteBuffer(string: text), promise: nil)
  }

  /**
   * tell a shell its terminal size changed
   *
   * @param channel shell channel
   * @param cols columns
   * @param rows rows
   */
  static func resize(_ channel: Channel, cols: Int, rows: Int) {
    channel.triggerUserOutboundEvent(
      SSHChannelRequestEvent.WindowChangeRequest(
        terminalCharacterWidth: max(1, cols),
        terminalRowHeight: max(1, rows),
        terminalPixelWidth: 0,
        terminalPixelHeight: 0
      ),
      promise: nil
    )
  }
}
