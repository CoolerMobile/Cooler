# cooler-ssh

A small local Expo module that gives Cooler SSH access to servers. It connects with a private key, pins the server's host key, runs commands and streams the output of long-running ones.

It is autolinked from `modules/`, so it is part of every development and store build. It is not available in Expo Go, where `CoolerSsh` is `null`.

## API

| Function | Description |
| --- | --- |
| `connect(options)` | Connects and signs in. Returns a session id and the host key the server presented. |
| `exec(sessionId, command, timeoutMs)` | Runs a command and returns `stdout`, `stderr` and the exit code. Output is capped at 8 MB. |
| `startStream(sessionId, command)` | Runs a long-lived command. Output arrives through `onStreamData`, the end through `onStreamEnd`. |
| `stopStream(streamId)` | Closes the stream's channel. |
| `disconnect(sessionId)` | Closes the connection. |
| `isConnected(sessionId)` | Whether the connection is still open. |

Events: `onStreamData`, `onStreamEnd` and `onDisconnect`.

Errors carry one of these codes: `ERR_SSH_CONNECT`, `ERR_SSH_AUTH`, `ERR_SSH_KEY`, `ERR_SSH_TIMEOUT`, `ERR_SSH_SESSION`, `ERR_SSH_EXEC` and `ERR_SSH_HOST_KEY_MISMATCH`. A mismatch message includes the fingerprint the server presented.

App code should use `src/lib/ssh` instead of the module directly. It adds connection pooling, credential storage and host key pinning.

## Host keys

Fingerprints use the OpenSSH format (`SHA256:` followed by unpadded base64), so they match `ssh-keygen -lf`. When `hostKeyFingerprint` is `null`, any key is accepted and returned, so the caller can pin it on first use. Afterwards a different key fails with `ERR_SSH_HOST_KEY_MISMATCH`.

## Keys

| Platform | Library | Supported keys |
| --- | --- | --- |
| iOS | [Citadel](https://github.com/orlandos-nl/Citadel) 0.11.1 (SwiftNIO SSH) | Ed25519 and RSA in OpenSSH format, optionally encrypted |
| Android | [SSHJ](https://github.com/hierynomus/sshj) 0.50.0 with Bouncy Castle 1.87 | Ed25519, RSA and ECDSA in OpenSSH, PKCS#1 or PKCS#8 format |

Keys created by Coolify are Ed25519 in OpenSSH format, so they work on both platforms. On iOS, a key in an older PEM format can be converted with `ssh-keygen -p -f <key>`.

## Dependency notes

- **Citadel is pinned to 0.11.1 on purpose.** Version 0.12 replaced its `swift-nio-ssh` dependency with a fork from an unrelated account and accepts any `0.3.x` tag from it. It also requires iOS 17, while the app supports iOS 16.4. Check both points again before upgrading.
- Citadel is added as a Swift package through React Native's `spm_dependency`. The resolved versions of every package are pinned in `ios/Cooler.xcworkspace/xcshareddata/swiftpm/Package.resolved`, which should be committed.
- On Android, the platform registers a reduced Bouncy Castle provider that lacks Ed25519. The module replaces it with the bundled provider before the first connection.
