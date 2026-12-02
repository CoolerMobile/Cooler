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

- `eas submit` and `bun release --submit` are **outward-facing** (they push git, create a GitHub release, and upload a binary to Apple). Get an explicit go-ahead for *this* release before running them. A build alone (`eas build`) is safe/reversible; submission is not.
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

The common iOS flows are aliased so you do not have to remember the flags. `:store` means "also push the App Store listing + What's New" (reviewed first); `:eas` means "build remotely in CI". A version can still be appended, e.g. `bun run release:store 1.3.3`.

| Script | Expands to | What it does |
| --- | --- | --- |
| `bun run release:ios` | `--ios --submit` | Local build → TestFlight |
| `bun run release:store` | `--ios --submit --push-metadata` | Local build → TestFlight, then push listing + What's New (review first) |
| `bun run release:eas` | `--eas --ios --submit` | Remote CI build → TestFlight |
| `bun run release:eas:store` | `--eas --ios --submit --push-metadata` | Review What's New locally, then CI build → TestFlight → push metadata |
| `bun run release:nightly` | `--ios --nightly` | Internal nightly (never submitted) |
| `bun run release:bump` | `--bump-only` | Just compute/write the next version |

Use bare `bun release …` with raw flags for anything else (Android, both platforms, explicit combos).

```bash
# iOS release, build locally, then submit to TestFlight:
bun release --ios --submit

# same, plus push the live App Store listing + What's New (reviewed first):
bun release --ios --submit --push-metadata

# iOS release built remotely by dispatching the EAS GitHub workflow (release.yml):
bun release --eas --ios --submit

# remote, and also push store metadata in CI (uses the committed store.config.json):
bun release --eas --ios --submit --push-metadata

# both platforms, explicit version:
bun release --android --ios --submit 1.3.3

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
- **Store metadata pushes only on demand.** A plain `--ios --submit` builds and ships to TestFlight but does **not** touch the live App Store listing; it just prints how to push. To also sync the listing + What's New, add **`--push-metadata`**.
- **What's New is wired in (on push), both locally and for `--eas`:** for `--ios --submit --push-metadata`, the script generates (or reuses) the App Store "What's New", **prints it in the terminal, and requires a `y/N` confirmation** before it does anything outward-facing. It reuses `store.config.json` → `releaseNotes` if already set (e.g. notes you polished via this skill), otherwise drafts them from commits with `whats-new.sh`. `WHATS_NEW_YES=1` skips the prompt for non-interactive runs. No em-dashes are ever emitted.
  - **Local** (`--ios --submit --push-metadata`): confirm → build → submit → `eas metadata:push`.
  - **Remote** (`--eas --ios --submit --push-metadata`): the review+confirm happens **on your machine first**; on approval the script commits `store.config.json` and pushes, then dispatches `release.yml` with `push_metadata=true`. The workflow's `metadata` job (after submit) runs `eas metadata:push` on that committed file, so CI publishes exactly the notes you reviewed. No prompt runs in CI.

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

`bun release --ios --submit` already does this and shows it for confirmation (see above). The steps below are for doing it by hand, or for polishing the copy so the release run reuses it instead of the mechanical draft.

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
4. Write the result into `store.config.json` → `apple.info.<locale>.releaseNotes` (use `\n` for line breaks). Now `bun release` will reuse it (it only auto-drafts when `releaseNotes` is empty).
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
| Submit profile | `submit.production.android`: `track: internal`, `releaseStatus: draft`. |
| Submit script | `scripts/submit-android.ts <aab>` wraps `eas submit --platform android --profile production --non-interactive --wait`. Used by both `bun release` and CI. |
| Signing | EAS manages the upload keystore per package name (`eas credentials --platform android`). Google re-signs with the Play App Signing key, so Play installs and GitHub APK installs can't update each other. |
| Target API | Play requires **API 36** for new apps and updates since Aug 31, 2026. Expo SDK 57 / RN 0.86 already targets 36. |
| EAS Metadata | **Does not support Google Play.** The listing lives in Play Console (or fastlane `supply` if it ever needs automating). |

### What EAS covers on Android, and what it doesn't

| Step | Tool |
| --- | --- |
| Build the `.aab` | `eas build --platform android --profile production` (or `bun release --android --submit`) |
| Upload to a Play track | `eas submit` via `scripts/submit-android.ts` |
| Upload keystore | `eas credentials` (EAS generates it on the first build for the package) |
| Play Console app, store listing, graphics | ❌ Play Console by hand |
| App content declarations (privacy, data safety, rating, ads, audience) | ❌ Play Console by hand |
| Promote internal to production, send for review | ❌ Play Console by hand |

### One-time setup (Play Console + Google Cloud)

Nothing here is automatable through EAS. Walk the user through it; don't guess on their behalf.

1. **Create the app** in [Play Console](https://play.google.com/console) > **Create app**: name "Cooler for Coolify", default language en-US, App, Free. Accept the declarations.
2. **Service account key for `eas submit`** ([expo.fyi guide](https://expo.fyi/creating-google-service-account)):
   1. Google Cloud Console > IAM & Admin > Service Accounts > **Create service account**, then **Manage keys > Create new key > JSON**. Keep the JSON out of git.
   2. Enable the **Google Play Android Developer API** for that Cloud project.
   3. Play Console > **Users and permissions > Invite new users** with the service account email. On **App permissions**, pick Cooler and grant: View app information; Edit and delete draft apps; Release to production, exclude devices, and use Play App Signing; Release apps to testing tracks; Manage testing tracks and edit tester lists; Manage store presence.
   4. Upload it to EAS: `eas credentials --platform android` > profile `production` > Google Service Account > *Manage your Google Service Account Key for Play Store Submissions* > *Set up*. (Or Expo dashboard > Credentials > Android > `app.getcooler.cooler` > Service credentials.) With the key assigned on EAS, CI needs only `EXPO_TOKEN`, which it already has.
3. **Dashboard > Set up your app**: all of these must be complete before a release can leave draft:
   - **App access**: Cooler needs a Coolify instance and API token, but the built-in demo covers every feature. Say so, and point reviewers at the demo (mirror the iOS review notes).
   - **Ads**: no ads.
   - **Content rating**: IARC questionnaire (category Utility/Productivity; no objectionable content).
   - **Target audience**: 18+ (avoids the Families policy).
   - **Data safety**: mirror `metadata/app-privacy.json` (the iOS privacy labels). Account for Sentry crash reports and CoolerCloud / CoolerBridge push data; the Coolify token stays on device.
   - **Privacy policy**: `https://getcooler.app/legal/privacy`.
   - **Government apps, financial features, health**: not applicable.
   - **App category**: Tools (Play has no "Developer Tools"), plus contact email and website `https://getcooler.app`.
4. **Main store listing** (Grow users > Store presence > Main store listing). Reuse the copy from `store.config.json`, adapted, no em-dashes:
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
bun release --android --submit

# both platforms, local builds
bun release --android --ios --submit

# both platforms on EAS cloud via release.yml
bun release --eas --submit
```

- `--submit` on Android adds a `production` profile build that outputs `artifacts/Cooler-release-<version>-android.aab`, then runs `scripts/submit-android.ts` on it. The `.aab` is **not** attached to the GitHub release; the `.apk` is.
- In CI (`release.yml`), the build matrix gets an extra `android aab` target when `submit=true`, and the `submit-android` job uploads it with `eas submit` (auth via `EXPO_TOKEN` and the service account key stored on EAS). iOS submission is the separate `submit-ios` job.
- `--push-metadata` only touches App Store Connect; it has no effect on Play.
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
- **Push notifications on Android** need FCM: `google-services.json` (registered for `app.getcooler.cooler`) is gitignored and not wired into the build yet (`android.googleServicesFile` in `app.json` plus an FCM v1 key in `eas credentials`). Without it, Android builds can't get push tokens. Separate from store submission, but check it before calling the Android app done.
- **Permissions Play may question**: `SYSTEM_ALERT_WINDOW` is in the merged manifest by default from Expo. It isn't a restricted permission, but if Cooler doesn't need it, add it to `android.blockedPermissions` in `app.json`. `CAMERA` is fine (QR sign-in).
- **Personal accounts created after Nov 13, 2023** would need 12 opted-in testers for 14 consecutive days plus Android device verification before production. Not the case for this account; note it if the app ever moves to a new account.

### Monitor

```bash
eas build:list --platform android --limit 5
eas submit:list --platform android --limit 5
```
Report status plainly: "uploaded to the internal track as a draft" is not "live on Google Play".
