---
name: app-store-submit
description: Release Cooler to the App Store and Google Play with Expo/EAS. Bump the version, build (remote EAS or local), and submit to TestFlight and the Play Console via the repo's `bun release` flow and `eas build`/`eas submit`. Covers what EAS does and what it does not (screenshots, App Store review submission, Play Console setup and store listing).
user-invocable: true
---

# App Store & Google Play release & submission (Expo / EAS)

This project ships with **Expo / EAS** (eas-cli, credentials already configured for danfq). The canonical entry point is the repo's **`bun release`** script (`scripts/release.ts`), which bumps the version everywhere, builds with EAS, tags + creates a GitHub release, and submits iOS to TestFlight and Android to Google Play. Prefer it over hand-running commands.

> EAS account/config facts (from `eas.json`): submit profile `production` targets **`ascAppId: 6821412351`** (iOS) and the Google Play **`internal`** track with `releaseStatus: draft` (Android); `appVersionSource: remote` with `autoIncrement` on the `production` profile. Build profiles: `development`, `preview`, `production` (iOS ipa, Android **aab**), `release` (Android apk), `nightly`.
>
> **Google Play / Android** is covered in its own section below: [Google Play (Android)](#google-play-android).

## What EAS covers — and what it doesn't

| Step | Tool |
| --- | --- |
| Version bump (app.json, package.json, iOS/Android native) | `bun release` |
| Build IPA (remote on EAS servers, or `--local`) | `eas build` |
| Upload binary → App Store Connect → **TestFlight** | `eas submit` |
| iOS signing credentials | `eas credentials` (already set up) |
| Store listing **text** + **What's New** | `eas metadata:push` (via `store.config.json`, set up — see "Metadata") |
| App Store **screenshots** | ❌ **EAS can't** — see "Gaps" |
| **Submit for App Store review** (promote a build past TestFlight) | ❌ **EAS can't** — see "Gaps" |

So EAS gets a build to **TestFlight** and manages text metadata, but the final **App Store review submission** and **screenshots** are not part of EAS.

## Safety

- `eas submit` and `bun release` are **outward-facing** (they push git, create a GitHub release, and upload a binary to Apple). Get an explicit go-ahead for *this* release before running them. A build alone (`eas build`) is safe/reversible; submission is not.
- Confirm flags with `eas <cmd> --help`; prefer `--non-interactive` in automation.

## Preflight

```bash
export PATH="$HOME/.bun/bin:$PATH"
eas whoami                      # expect: danfq
eas build:list --platform ios --limit 5   # recent builds + their status
```
Confirm the working tree is clean for version files (the release script refuses to run if `package.json`, `app.json`, the native version files have uncommitted changes), and you're on the intended branch (it pushes to `origin/<branch>`).

## Primary path — `bun release`

`bun release [options] [patch|minor|major|x.y.z]` (omit the version to auto-bump from conventional commits).

### Convenience scripts (package.json)

The common flows are aliased so you do not have to remember the flags. `:store` means "also push the store listings": the App Store listing + What's New (reviewed first) and the Google Play listing (`metadata/android`, validated with a dry run before building); `:eas` means "build remotely in CI". A version can still be appended, e.g. `bun run release:store 1.3.3`.

| Script | Expands to | What it does |
| --- | --- | --- |
| `bun run release:ios` | `--ios` | Local build → TestFlight |
| `bun run release:store` (`just release-store`) | `--ios --android --push-metadata --review` | Full store release: local builds, both listings pushed (What's New reviewed first), then every testing track and both store reviews (see `--review` below) |
| `bun run release:eas` | `--eas` | Remote CI builds (both platforms) → TestFlight and Google Play |
| `bun run release:eas:store` | `--eas --push-metadata` | Review What's New locally and push the Play listing from this machine, then CI builds → TestFlight and Google Play → push App Store metadata |
| `bun run release:nightly` | `--ios --nightly` | Internal nightly (never submitted) |
| `bun run release:bump` | `--bump-only` | Just compute/write the next version |

Use bare `bun release …` with raw flags for anything else (Android, both platforms, explicit combos).

```bash
# iOS release, build locally, then submit to TestFlight:
bun release --ios

# same, plus push the live App Store listing + What's New (reviewed first):
bun release --ios --push-metadata

# iOS release built remotely by dispatching the EAS GitHub workflow (release.yml):
bun release --eas --ios

# remote, and also push store metadata in CI (uses the committed store.config.json):
bun release --eas --ios --push-metadata

# both platforms, explicit version:
bun release --android --ios 1.3.3

# internal nightly (never submitted):
bun release --ios --nightly

# just compute/write the next version (no build):
bun release --bump-only
```

Notes from `scripts/release.ts`:
- iOS release → EAS **`production`** profile; nightly → **`nightly`** profile.
- `--eas` dispatches `.github/workflows/release.yml` (remote CI build) instead of building on this machine; without it the script builds with `eas build --local`. The remote workflow mirrors the full flow: **prepare** (bump + commit + push), **build** (EAS cloud), **submit** (TestFlight), **metadata** (push store listing + What's New — only when dispatched with `--push-metadata`), and **release** (GitHub release). `--eas … --push-metadata` forwards `push_metadata=true` to the workflow.
- On submit it runs `eas submit --platform ios --path <artifact> --profile production --non-interactive`, i.e. straight to **TestFlight**.
- It creates a git tag `vX.Y.Z` and a GitHub release with generated notes.
- **The What's New review runs on your machine for both paths.** `--eas … --push-metadata` shows the notes and waits for `y/N` locally, commits the approved `store.config.json`, then dispatches; CI's `metadata` job pushes that committed file (no CI prompt). So you always see and approve the copy before it goes live, whether the build is local or remote.
- **Store metadata pushes only on demand.** A plain `--ios` builds and ships to TestFlight but does **not** touch the live App Store listing; it just prints how to push. To also sync the listing + What's New, add **`--push-metadata`**.
- **Every release is a store submission.** `bun release` (and every `just release*` recipe) submits iOS to TestFlight and Android to the Google Play track in `eas.json` without any flag; only `--nightly` builds stay out of the stores. `--submit` is still accepted as a no-op, and the `release.yml` dispatch defaults `submit` to true (ignored for nightly).
- **Release notes are always on, for every release (local and `--eas`, no flag):** the script generates (or reuses) the "What's New", **prints it in the terminal, and requires a `y/N` confirmation** before it does anything outward-facing. The same text becomes the TestFlight **What to Test** (`submit-ios.ts`, every upload), the Google Play **release notes** (`submit-android.ts` uploads them with the bundle as the `supply` changelog; 500 chars max) and, with `--push-metadata`, the App Store What's New. It reuses `store.config.json` → `releaseNotes` only if they were **edited since the last release** (e.g. notes you polished via this skill); the release commit keeps the previous release's notes, so unchanged ones are treated as stale and redrafted from commits with `whats-new.sh`. The draft only takes **user-facing** `feat`/`fix`/`perf` changes: commits touching app code (`src/`, `assets/`, `android/`, `ios/`, `plugins/`, `app.json`), squash merges through the `* type(scope): …` lines in their body, and never tooling scopes (`release`, `ci`, `skills`, `docs`, `scripts`, …). The GitHub release notes keep the full commit list. Drafts are still commit subjects, so for real store copy write `releaseNotes` by hand (or via this skill) before releasing; the notes go to **both** stores, so keep them platform-neutral (Apple rejects metadata mentioning other platforms, guideline 2.3.10). `WHATS_NEW_YES=1` skips the prompt for non-interactive runs. No em-dashes are ever emitted. In CI, Play release notes need the `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` repo secret (the Play key JSON); without it CI falls back to `eas submit`, so the upload still goes through, without notes.
  - **Local** (`--ios --push-metadata`): confirm → build → submit → `eas metadata:push`.
  - **Remote** (`--eas --ios --push-metadata`): the review+confirm happens **on your machine first**; on approval the script commits `store.config.json` and pushes, then dispatches `release.yml` with `push_metadata=true`. The workflow's `metadata` job (after submit) runs `eas metadata:push` on that committed file, so CI publishes exactly the notes you reviewed. No prompt runs in CI.

## Raw EAS equivalents (when not using the script)

Remote build on EAS servers (this is the "remote build" you normally use — omit `--local`):
```bash
eas build --platform ios --profile production
```
Submit the resulting build to TestFlight:
```bash
eas submit --platform ios --profile production --latest            # newest build, or:
eas submit --platform ios --profile production --path ./artifacts/Cooler-….ipa
# add --what-to-test "…" for the TestFlight testers' notes
```

## Metadata + What's New (EAS Metadata)

Store listing text is managed in **`store.config.json`** (bootstrapped from the live listing with `eas metadata:pull`). It holds title, subtitle, description, keywords, promo text, categories, URLs, age ratings, and **`info.<locale>.releaseNotes`** — the App Store "What's New".

Edit the fields, then validate and push:
```bash
eas metadata:lint      # validate locally — safe, no network writes
eas metadata:push      # ⚠️ OUTWARD-FACING: writes the LIVE App Store listing — get go-ahead first
```
`lint` is safe; `push` changes the live listing, so treat it like a submission (confirm first). Screenshots are NOT part of EAS Metadata (see Gaps).

### Auto-generate "What's New" from commits

`bun release --ios` already does this and shows it for confirmation (see above). The steps below are for doing it by hand, or for polishing the copy so the release run reuses it instead of the mechanical draft.

`whats-new.sh` has two modes:
```bash
.claude/skills/app-store-submit/whats-new.sh                 # grouped raw material for an LLM to rewrite
.claude/skills/app-store-submit/whats-new.sh --notes         # cleaned ready-to-use bullets (what bun release uses)
.claude/skills/app-store-submit/whats-new.sh --notes v1.2.5..v1.3.2   # explicit range
```
It keeps `feat`/`fix`/`perf`, flags breaking, and (in `--notes`) drops internal/infra commits (sentry, CI, build tooling, version bumps, deps, lint, etc.).

To hand-author polished notes:
1. Run the grouped mode for the range to see the raw changes.
2. **Rewrite** into concise, benefit-focused copy — lead with user value, group into a short bulleted list, friendly tone, under 4000 characters, and do **not** paste commit subjects verbatim.
3. **No em-dashes or en-dashes** (Dan's rule) — use a colon, comma, or period instead. Applies to all `releaseNotes` and listing copy.
4. Write the result into `store.config.json` → `apple.info.<locale>.releaseNotes` (use `\n` for line breaks). Now `bun release` will reuse it (it auto-drafts when `releaseNotes` is empty or unchanged since the last release).
5. `eas metadata:lint`, then `eas metadata:push` (outward-facing — get go-ahead) to sync.

(The `asc-whats-new-writer` skill has extra copywriting heuristics if wanted; the flow above keeps everything in EAS.)

## Gaps EAS doesn't handle (finish these to reach the public App Store)

Getting onto TestFlight is not the same as releasing on the App Store. After the build is processed:

1. **Screenshots** — EAS Metadata has no screenshot support. Upload the set produced by the `aso-appstore-screenshots` skill (`./screenshots/final/`, 1290×2796 = iPhone 6.7"):
   - Simplest: upload in **App Store Connect** (Media Manager) by hand, or
   - Automate with `asc screenshots upload --version-localization "LOC_ID" --path ./screenshots/final --device-type IPHONE_67` (the `asc` CLI is installed; see the `asc-shots-pipeline` / `asc-cli-usage` skills), or fastlane `deliver`.
   - `showcase.png` is a preview only — don't upload it.
2. **Submit for App Store review** — EAS stops at TestFlight. Create/select the App Store version and submit it for review in **App Store Connect**, or with the `asc` CLI (`asc review submit --app 6821412351 …`, see the `asc-release-flow` / `asc-submission-health` skills). Remember **Privacy Nutrition Labels** must be set once in ASC.

   (Store listing **text** is no longer a gap — it's managed via EAS Metadata; see the Metadata section above.)

## Monitor

```bash
eas build:list --platform ios --limit 5
eas submit:list --platform ios --limit 5   # submission status
```
After `eas submit`, the build appears in TestFlight once Apple finishes processing (minutes to ~an hour). Report status plainly; don't claim "submitted to the App Store" when it's only on TestFlight.

## Relationship to the asc skills

This repo also has `asc-*` skills (release-flow, submission-health, metadata-sync, shots-pipeline). With the EAS-first workflow, use EAS for build + TestFlight, and reach for `asc` only for the EAS gaps above (screenshots upload, store metadata if you prefer it over EAS Metadata, and the App Store review submission). Don't run both an `eas submit` and an `asc` upload for the same binary.

## Google Play (Android)

Researched December 2026 against the Expo Submit docs, the `eas.json` reference, and the Play Console Help Center. Re-check the policy numbers (target API, testing rules) before relying on them; Google changes them yearly.

### Facts for this app

| Thing | Value |
| --- | --- |
| Package name (`applicationId`) | **`app.getcooler.cooler`**. Permanent once the first bundle is uploaded to Play. Matches the Firebase `google-services.json` and the iOS bundle ID `app.getcooler.Cooler`. |
| Play Console account | Older personal account (created before Nov 13, 2023), so the **12 testers for 14 days closed-test rule does not apply**. |
| Store artifact | **`.aab`** from the `production` build profile. Google Play rejects `.apk` for new apps. The `release` profile still builds an `.apk` for the GitHub release (sideloading). |
| Play tooling | **fastlane `supply`**, wrapped by `scripts/play.ts` (`check`, `upload`, `promote`, `listing`, each with `--dry-run` = `--validate_only`). Needs `fastlane` (`brew install fastlane`) and the Play key. |
| Submit script | `scripts/submit-android.ts <aab> [--listing]`: uploads to **internal testing** through `supply` with the release notes (rolled out, or a draft while the app was never published), plus the listing and images with `--listing`. Without a Play key or fastlane (CI without the secret) it falls back to `eas submit` (`submit.production.android`: `track: internal`, `releaseStatus: draft`), without notes or listing. Used by both `bun release` and CI. |
| Signing | EAS manages the upload keystore per package name (`eas credentials --platform android`). Google re-signs with the Play App Signing key, so Play installs and GitHub APK installs can't update each other. |
| Target API | Play requires **API 36** for new apps and updates since Aug 31, 2026. Expo SDK 57 / RN 0.86 already targets 36. |
| EAS Metadata | **Does not support Google Play.** fastlane `supply` pushes the listing instead (see below). |
| Service accounts | Two different keys, both assigned on EAS. **Play submissions**: `eas-459@coolermobile.iam.gserviceaccount.com` (Cloud project `coolermobile`). **FCM v1 push**: `firebase-adminsdk-fbsvc@cooler-coolify.iam.gserviceaccount.com` (Firebase project `cooler-coolify`). The Firebase key has no Play access, so mixing them up makes `eas submit` fail with a 403. Local copies live in `~/.config/cooler/` (`play-service-account.json`, `fcm-service-account.json`), never in the repo. |
| Push (FCM) | `google-services.json` is committed through **git-crypt**, at the root (the `android.googleServicesFile` source for prebuild) and in `android/app` (what the committed native project builds with). The Google Services Gradle plugin is applied in `android/`. EAS gets the file after the `eas-build-pre-install` unlock. |

### What's automated on Android, and what isn't

| Step | Tool |
| --- | --- |
| Build the `.aab` | `eas build --platform android --profile production` (or `bun release --android`) |
| Upload to internal testing, with release notes | `supply` via `scripts/submit-android.ts` (`eas submit` fallback without a Play key) |
| Upload keystore | `eas credentials` (EAS generates it on the first build for the package) |
| Store listing text, icon, feature graphic, screenshots | `supply` from `metadata/android/<locale>/`, with the bundle (`--listing`) or alone (`bun scripts/play.ts listing`) |
| Promote internal to production (sends it for review) | `bun scripts/play.ts promote`, run by `--review` |
| Contact details, data safety, privacy policy URL, app access, ads, advertising ID, content rating, target audience, category, government/financial/health declarations | ❌ Play Console by hand (all done for this app). `supply` doesn't cover them. |
| First release only: roll out the drafts, set production countries, send for review | ❌ Play Console by hand (Google only accepts drafts from a never published app) |

### Store listing as code (fastlane `supply` layout)

The Android counterpart of `asc metadata push`. Sources in `metadata/android/<locale>/` (only `en-US` today):

- `title.txt` (max 30), `short_description.txt` (max 80), `full_description.txt` (max 4000). `bun scripts/play.ts check` verifies the limits, and runs before every release that touches Play.
- `images/`: `icon.png` (512 x 512, rendered from `icon.svg`), `featureGraphic.jpg` (1024 x 500, from `feature-graphic.svg`) and `phoneScreenshots/*.jpg` (sorted by name). git-crypt encrypted (`metadata/android/*/images/**`), like `screenshots/`. Uploads use `--sync_image_upload`, so unchanged images are skipped.
- **Release notes are not stored here.** `scripts/play.ts` copies the folder to a temp dir and writes the reviewed What's New (`store.config.json`, max 500 chars) as `changelogs/default.txt` for each locale, so every upload carries them and the repo never gets per-release files.

```bash
bun scripts/play.ts check                         # fastlane, key signs in, listing limits
bun scripts/play.ts upload <aab> --listing        # bundle + notes (+ listing, images) to internal testing
bun scripts/play.ts promote --to production       # newest internal release to production
bun scripts/play.ts listing                       # listing and images only
# every command but check takes --dry-run (supply --validate_only: validated by Google, nothing committed)
```

Known `supply` limits: a listing-only push needs a release on the internal track (fails before the very first upload), and `promote` from a track with no releases at all crashes inside fastlane instead of reporting it. Neither happens in the release flow, where the listing goes up with the bundle and promote runs right after it.

Re-taking screenshots: `android emulator create medium_phone`, `android emulator start medium_phone`, install a release APK, switch to dark mode (`adb shell cmd uimode night yes`), clean the status bar with SystemUI demo mode, start the demo, then `adb exec-out screencap -p`. Convert to JPEG (Play rejects alpha). Coordinate taps are more reliable than `uiautomator dump`, which fails while the demo's live deployment is animating.

### One-time setup (Play Console + Google Cloud)

Steps 1 and 2 are done for this app. They're kept here for reference.

1. **Create the app** in [Play Console](https://play.google.com/console) > **Create app**: name "Cooler for Coolify", default language en-US, App, Free. Accept the declarations.
2. **Service account key for `eas submit`** ([expo.fyi guide](https://expo.fyi/creating-google-service-account)):
   1. Google Cloud Console > IAM & Admin > Service Accounts > **Create service account**, then **Manage keys > Create new key > JSON**. Keep the JSON out of git.
   2. Enable the **Google Play Android Developer API** for that Cloud project.
   3. Play Console > **Users and permissions > Invite new users** with the service account email. On **App permissions**, pick Cooler and grant: View app information; Edit and delete draft apps; Release to production, exclude devices, and use Play App Signing; Release apps to testing tracks; Manage testing tracks and edit tester lists; Manage store presence.
   4. Upload it to EAS: `eas credentials --platform android` > profile `production` > Google Service Account > *Manage your Google Service Account Key for Play Store Submissions* > *Set up*. (Or Expo dashboard > Credentials > Android > `app.getcooler.cooler` > Service credentials.) Pick the **Play** key here, not the Firebase one. With the key assigned on EAS, CI needs only `EXPO_TOKEN`, which it already has.
3. **Dashboard > Set up your app**: all of these must be complete before a release can leave draft. The store listing comes from `supply`; the rest, including the contact details and privacy policy URL, was done by hand in Play Console:
   - **App access**: Cooler needs a Coolify instance and API token, but the built-in demo covers every feature. Say so, and point reviewers at the demo (mirror the iOS review notes).
   - **Ads**: no ads.
   - **Content rating**: IARC questionnaire (category Utility/Productivity; no objectionable content).
   - **Target audience**: 18+ (avoids the Families policy).
   - **Data safety** (filled in Play Console). Intended answers: collected, never shared, encrypted in transit, deletable in the app: name, email and user ID (optional CoolerCloud account; app functionality and account management), crash logs and diagnostics (self-hosted Sentry, always on; analytics), device IDs (Expo push token, optional; app functionality). The Coolify token stays on device.
   - **Privacy policy**: `https://getcooler.app/legal/privacy`.
   - **Government apps, financial features, health**: not applicable.
   - **App category**: Tools (Play has no "Developer Tools"), plus contact email and website `https://getcooler.app`.
4. **Main store listing**: pushed by `supply` from `metadata/android/`. The rules it was written against, for future edits (no em-dashes):
   - App name: max 30 chars ("Cooler for Coolify").
   - Short description: max **80 chars**, no emojis, no "best/#1/free" style claims, no calls to action.
   - Full description: max 4000 chars. Replace iOS-only wording ("iPhone", "Face ID", "iOS Keychain") with Android equivalents ("Android phone", "biometrics", "Android Keystore").
   - **App icon**: 512 x 512, 32-bit PNG with alpha, max 1 MB.
   - **Feature graphic**: 1024 x 500, JPEG or 24-bit PNG (no alpha). Required.
   - **Phone screenshots**: 2 to 8, PNG/JPEG (no alpha), each side 320 to 3840 px, long side at most 2.3x the short side. For promotion eligibility use at least four 9:16 shots at 1080 x 1920 or more. The iOS set in `screenshots/final/` (1290 x 2796, ratio 2.17) fits the ratio rule but shows iOS chrome; prefer real Android captures.

### Release flow

```bash
# preflight
eas whoami
eas build:list --platform android --limit 5

# android only: builds the apk (GitHub) and aab (Play) locally, submits the aab
bun release --android

# both platforms, local builds
bun release --android --ios

# both platforms on EAS cloud via release.yml
bun release --eas
```

- An Android release adds a `production` profile build that outputs `artifacts/Cooler-release-<version>-android.aab`, then runs `scripts/submit-android.ts` on it. The `.aab` is **not** attached to the GitHub release; the `.apk` is.
- In CI (`release.yml`), the build matrix gets an extra `android aab` target when `submit=true`, and the `submit-android` job runs `scripts/submit-android.ts`. With the `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` repo secret it installs fastlane and uploads through `supply` with release notes; without it, it uses `eas submit` (auth via `EXPO_TOKEN` and the key stored on EAS) and the release has no notes. iOS submission is the separate `submit-ios` job.
- **CI dry run**: dispatch `release.yml` with `dry_run=true` (`gh workflow run release.yml --ref <branch> -f platform=android -f submit=true -f dry_run=true`). It typechecks, resolves the version without committing or pushing, runs the real EAS cloud builds, then checks the artifacts (for the `.aab`: bundle structure and `google_app_id`, which proves `google-services.json` was decrypted) instead of submitting. No store upload, metadata push or GitHub release. EAS still consumes a build per target and bumps the remote versionCode.
- **`--review`** (needs `--push-metadata`, local builds only) sends the release to every testing track and to store review once all uploads and listing pushes are done, Android first:
  - **Android** (`bun scripts/play.ts promote`): the release the upload put on **internal** (rolled out, with notes) is promoted to **production** with `supply --track_promote_to`, notes included; the commit sends it for review. While the app has never been published, Play only accepts drafts: upload and promote fall back to drafts and print the Console steps (roll out internal, set production countries, roll out production, Publishing overview > Send changes for review). Later releases need none of that.
  - **iOS** (`scripts/review-ios.ts`): waits for processing (up to 60 minutes), adds the build to every TestFlight group without access to all builds (today **Public**, the internal **Team (Expo)** group gets every build on its own) and submits it for Beta App Review with the What's New as What to Test, then `asc validate` and `asc review submit` on the version `eas metadata:push` just created. `automaticRelease` in `store.config.json` releases it once approved.
  - Both take `--dry-run`. `release-ci-store` does not support `--review` yet.
- `--push-metadata` with Android submitted also pushes the Play listing: local releases send it with the bundle (`submit-android.ts --listing`); with `--eas` it is pushed from your machine at dispatch (`play.ts listing`, only warns if Play has no release yet), because CI has no Play key. `bun scripts/play.ts check` (fastlane, key, listing limits) runs before anything is built. The key defaults to `~/.config/cooler/play-service-account.json` (override with `GOOGLE_PLAY_SERVICE_ACCOUNT`, or `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` in CI).
- Raw equivalents, without the script:
  ```bash
  eas build --platform android --profile production          # remote, or add --local
  eas submit --platform android --profile production --latest
  ```

### First upload

- The very first `eas submit` creates the app's first release on the **internal** track. On an app that has never been published, the Play API only accepts **draft** releases, which is why `releaseStatus` is `draft`. After uploading, open Play Console > Test and release > Internal testing, add testers (an email list), and roll out the draft by hand.
- **Before the first upload, double-check the package name.** After it, `app.getcooler.cooler` is locked forever.
- When the first EAS build runs for a new package name, EAS generates a fresh upload keystore. Back it up (`eas credentials` > Download).

### Going to production

1. Finish every Dashboard setup task and the store listing.
2. Test on the internal track (the Pre-launch report runs automatically on uploaded bundles; review its crashes and warnings).
3. Promote: Test and release > Production > **Create new release** > *Add from library* (pick the tested bundle), or promote the internal release. Set countries/regions.
4. **Publishing overview > Send changes for review.** First reviews usually take a few days, sometimes up to a week or more.
5. Once the app is live, switch the submit profile to ship without a manual click, for example `"track": "production", "releaseStatus": "completed"` (or `"inProgress"` with `"rollout": 0.2` for a staged rollout). Leave it on `internal` + `draft` if every release should be promoted by hand.

### Gotchas

- **Package name is permanent.** So is the Play App Signing key once enrolled.
- **`releaseStatus: completed` fails on a never-published app** ("Only releases with status draft may be created on draft app"). Keep `draft` until the first production release is live.
- **versionCode** is remote (`appVersionSource: remote`), so every `production` and `release` build bumps it. Play rejects reused versionCodes; if a submit fails with "Version code N has already been used", just rebuild.
- **`android/` is committed**, so EAS builds it as-is and never runs prebuild. Any native change made through `app.json` (permissions, `googleServicesFile`, plugins) must also be made in `android/`, by hand or by re-running prebuild and committing the result.
- **Push notifications on Android** go through FCM. The setup is in the facts table above; if `google-services.json` is ever regenerated, update both copies (`firebase apps:sdkconfig ANDROID <appId> --project cooler-coolify`).
- **Permissions**: `SYSTEM_ALERT_WINDOW` is blocked in release builds (`android.blockedPermissions` plus `tools:node="remove"` in the main manifest); the debug manifest keeps it for the dev menu. `CAMERA` is fine (QR sign-in).
- **Personal accounts created after Nov 13, 2023** would need 12 opted-in testers for 14 consecutive days plus Android device verification before production. Not the case for this account; note it if the app ever moves to a new account.

### Monitor

```bash
eas build:list --platform android --limit 5
eas submit:list --platform android --limit 5
```
Report status plainly: "uploaded to the internal track as a draft" is not "live on Google Play".
