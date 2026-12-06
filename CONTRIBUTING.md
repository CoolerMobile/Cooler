# Contributing

Contributions and bug reports are welcome. For a large change, open an issue first so implementation decisions and scope can be aligned before work begins.

## Stack & Tooling

### Stack

- [React Native](https://reactnative.dev) and [Expo](https://expo.dev)
- [Expo Router](https://docs.expo.dev/router/introduction) for file-based navigation
- [TypeScript](https://www.typescriptlang.org)
- [Expo Development Builds](https://docs.expo.dev/develop/development-builds/introduction)
- [Expo UI](https://docs.expo.dev/versions/latest/sdk/ui/) for native platform components
- [React Native Reanimated](https://docs.swmansion.com/react-native-reanimated/)
- [EAS Build](https://docs.expo.dev/build/introduction/) for release artifacts
- [Bun](https://bun.sh) for package management and scripts

### Requirements

- [Bun](https://bun.sh)
- The platform tooling required by Expo for Android or iOS development
- A local or remote Coolify instance for integration work

### Install dependencies

```bash
bun install
```

### Start the development server

```bash
bun run dev
```

The project uses `expo-dev-client`. Create and install a development build before opening it for the first time:

```bash
bunx expo run:android
# or
bunx expo run:ios
```

After the native build is installed, `bun run dev` is enough for regular JavaScript and TypeScript development.

### Type-check

```bash
bunx tsc --noEmit
```

## Building release artifacts

Stable releases build locally by default. This bumps and commits the version, builds the Android artifact with the local native toolchain, pushes the release commit, and publishes the GitHub Release:

```bash
bun release
# Optional override: patch, minor, major, or an exact x.y.z version
bun release minor
```

Use EAS cloud builds when the local toolchains are unavailable or unwanted:

```bash
bun release --eas
bun release --eas minor
```

Nightly releases are explicit and follow the same local/EAS and version-bump rules:

```bash
bun release --nightly
bun release --nightly --eas
# Version overrides can be combined with either form
bun release --nightly --eas patch
```

With `--eas`, the local command only pushes the selected branch and dispatches `.github/workflows/release.yml`. The workflow bumps and commits the version, queues EAS builds for both platforms (unless `--android` or `--ios` narrows it), downloads the artifacts, and publishes the GitHub Release. Nightly releases are prereleases and are never scheduled automatically. They also carry the Android app bundle, so a later local store release can ship a tested nightly as is: it asks whether to use an existing GitHub release or build a new one, re-signs the nightly IPA for the App Store, and uploads the same app bundle to Google Play.

The Android build is retried at most once if it fails. Release profiles produce installable `.apk` files named `Cooler-<channel>-<version>-android.apk`. Cloud builds require the repository's `EXPO_TOKEN` secret and EAS signing credentials; local builds require locally configured signing credentials.

### Submitting to TestFlight

iOS submissions (`--ios --submit`) upload the `.ipa` straight to App Store Connect with [`asc`](https://asccli.sh), the same way for local and EAS builds, so they never wait in a build service queue. The shared step is `scripts/submit-ios.ts`, which can also upload an existing build:

```bash
bun scripts/submit-ios.ts artifacts/Cooler-release-1.3.4-ios.ipa
```

Locally it uses the signed-in `asc` profile (`asc auth login`). The EAS workflow authenticates with an App Store Connect API key stored as the repository secrets `ASC_KEY_ID`, `ASC_ISSUER_ID`, and `ASC_PRIVATE_KEY_B64` (the base64-encoded `.p8` file).
