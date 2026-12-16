<div align="center">
  <img src="assets/expo.icon/Assets/logo.svg" alt="Cooler logo" width="180" />
  <h1>Cooler</h1>
  <p>Cooler is a native mobile companion for <a href="https://coolify.io">Coolify</a>. It gives you a focused way to check infrastructure health and manage deployments from your phone without needing the full Coolify dashboard.</p>
</div>

> [!TIP]
> Cooler is available on the [App Store](https://apps.apple.com/app/cooler-for-coolify/id6821412351) and the [Play Store](https://play.google.com/store/apps/details?id=app.getcooler.cooler)!

## What Cooler does

- Connect to one or more Coolify instances.
- See servers, deployment targets, applications, databases, and services in one overview.
- Check connection, resource, and deployment health at a glance.
- Start, stop, and restart supported resources.
- Browse active deployments and deployment history.
- Filter deployments by server, project, and resource.
- Cancel, redeploy, or roll back deployments when supported by Coolify.
- Read deployment and resource logs.
- Watch a deployment and receive a local notification when it finishes.
- Configure notifications for deployments, backups, scheduled tasks, and server alerts.
- Protect sensitive actions and app access with biometrics.
- Hide sensitive values with a privacy control, including motion-based hiding where supported.
- Configure quiet hours and choose a light, dark, or system theme.

Cooler is designed for dependable day-to-day visibility and small operational actions while away from a desktop. It does not attempt to replace Coolify's complete administration dashboard.

## Download

The iOS app is now available on the [App Store](https://apps.apple.com/app/cooler-for-coolify/id6821412351), and the Android version is available on the [Play Store](https://play.google.com/store/apps/details?id=app.getcooler.cooler).

The latest release is available from the [GitHub Releases](https://github.com/CoolerMobile/Cooler/releases) page:

- `Cooler-<channel>-<version>-<system>.<apk|ipa>`

Nightly builds are created explicitly for testing the latest changes; stable releases are also created manually by project maintainers.

## Privacy and diagnostics

Cooler does not have user accounts and does not attach an identity or stable device identifier to diagnostic events. When an error, crash, or app hang occurs, Cooler may send the following limited technical data to Sentry:

- The error type, a sanitized error message, JavaScript call chain, and up to 100 frames per exception or native thread. When source maps are available, each frame may include its function, file, line and column, plus up to five lines of application source immediately before and after the failing line.
- The app identifier, version, build type, foreground state, and memory conditions.
- The device family, model, hardware architecture, manufacturer, brand, simulator state, memory conditions, processor details, and display characteristics.
- The operating system name, version, build, kernel version, and rooted or jailbroken state where available.
- The React Native, Expo, JavaScript engine, and Hermes versions and runtime configuration.
- Minimal event metadata needed to process and symbolicate the error, such as its timestamp, severity, platform, release, build, execution context, and source-map debug identifiers.

Common identifiers in JavaScript error text - including URLs, email addresses, IP addresses, UUIDs, long secret-like values, and local usernames - are redacted before transmission. Source snippets come from the shipped application code and never include runtime local-variable values. Cooler does not include names, email addresses, account or user IDs, IP addresses, device names, unique device identifiers, Coolify credentials, request URLs, headers, bodies, cookies, query parameters, local variables, breadcrumbs, screenshots, view hierarchies, console logs, session replays, analytics events, performance traces, profiles, locale, or timezone in Sentry events.

These diagnostics are used only to understand errors, prevent crashes, and improve app reliability. They are not used for advertising, analytics, profiling, or tracking, and are not linked to you. In Apple's App Privacy terminology, they are categorized as **Crash Data**, **Performance Data**, and **Other Diagnostic Data** for **App Functionality**, all **not linked to the user** and never used for tracking.

## Contributing

Read the [Contributing Guidelines](CONTRIBUTING.md) before doing any of the following:

1. Fork the repository and create a focused branch.
2. Keep each pull request limited to one feature or fix.
3. Follow the existing code style and project structure.
4. Run the relevant checks before submitting.
5. Explain what changed, why it changed, and how it was tested.
6. Include screenshots or recordings for visible UI changes.

Bug reports should include the platform, app version or commit, Coolify version, reproduction steps, expected behavior, and relevant sanitized logs.

Never include Coolify API tokens, instance credentials, private URLs, or other secrets in issues, logs, screenshots, commits, or pull requests.

## Disclaimer

Cooler is an independent project. It is not affiliated with, endorsed by, or sponsored by [Coolify](https://coolify.io).
