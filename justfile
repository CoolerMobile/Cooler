# Cooler task recipes. Run `just` (no args) to see this list.
#
# Most recipes take an optional version at the end, e.g.
#   just release patch        -> auto-bump to next patch
#   just release-store 1.3.3  -> explicit version
#
# Every build first checks that the tree is clean and in step with origin, and
# offers to push unpushed commits. PREFLIGHT_YES=1 accepts without prompting.

# Show every recipe with its description
default:
    @just --list --unsorted

# ─────────────────────────────────── Releasing ───────────────────────────────────

# Build locally, submit to TestFlight. The everyday release.
release *args:
    bun run release:ios {{args}}

# Full store release, both platforms: ships a tested GitHub release (e.g. a nightly) or builds locally, then asks testing or production (nightlies default to testing: TestFlight groups and Play internal only). Production pushes both store listings (you review the What's New first), sends the version to every testing track (TestFlight groups, Play internal) and to App Store and Google Play review.
release-store *args:
    bun run release:store {{args}}

# Build remotely in CI (EAS GitHub workflow), both platforms unless --android or --ios, submit to TestFlight and Google Play.
release-ci *args:
    bun run release:eas {{args}}

# CI release + metadata push, both platforms unless --android or --ios. Review the What's New before it dispatches.
release-ci-store *args:
    bun run release:eas:store {{args}}

# Internal nightly build (never submitted to a store).
nightly *args:
    bun run release:nightly {{args}}

# Just compute and write the next version, no build.
bump *args:
    bun run release:bump {{args}}

# ─────────────────────────────── Everyday dev ───────────────────────────────

# Start the Expo dev server (cleared cache, Expo Go).
dev:
    bun run dev

# Build and run the dev client on a connected device.
dev-device:
    bun run dev:native-build

# Build the dev client on EAS, both platforms unless --android or --ios.
dev-build-cloud *args:
    bun run dev:native-build:eas {{args}}

# Run the test suite.
test *args:
    bun run test {{args}}

# ─────────────────────────────── Maintenance ───────────────────────────────

# Remove everything generated: JS deps, Expo/Metro caches, native projects, Xcode build data.
clean:
    rm -rf node_modules .expo ios android
    rm -rf "${TMPDIR:-/tmp}"/metro-* "${TMPDIR:-/tmp}"/haste-map-*
    rm -rf ~/Library/Developer/Xcode/DerivedData/Cooler-*
    @echo "Clean. Run 'just sync' to restore as is, or 'just update' to also update dependencies."

# Install deps, regenerate ios/android from app.json + plugins, repair licenses, install pods.
# Restores everything after `just clean` without bumping any version.
sync:
    bun install
    EXPO_NO_GIT_STATUS=1 bunx expo prebuild --clean --no-install
    bun run fix:licenses
    cd ios && pod install --repo-update
    bunx expo install --check
    @echo "Synced. Review the native diff (git status ios android) before committing."

# Update deps within their ranges, align Expo SDK packages, then sync native projects and pods.
update:
    bun update
    bunx expo install --fix
    just sync
