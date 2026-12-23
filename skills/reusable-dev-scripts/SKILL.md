---
name: reusable-dev-scripts
description: Adopt reusable-dev-scripts in an existing project by mapping duplicated build, release, store, desktop, local-development and hosting helpers to type-specific rds commands while retaining application-owned behavior.
---

# Adopt reusable-dev-scripts

Use this skill to integrate the installed npm toolkit, not to replace a project's stack or invent a universal task engine. Work only in the project the user selected.

## Find the installed contract

Run commands from the consuming project. If the dependency is missing, install `reusable-dev-scripts` as an exact, development-only dependency using the project's package manager and lockfile conventions. Do not download an unrelated package named after the `rds` executable.

Locate the installed entry point without executing it:

```sh
node --input-type=module -e "console.log(import.meta.resolve('reusable-dev-scripts'))"
```

The result points to `dist/index.js`; its parent package directory contains the version-matched guides below. For a linked checkout, use the resolved package directory, not a guessed sibling repository. Read these files there:

- `docs/agents.md`: integration procedure and completion report.
- `docs/adoption.md`: module boundaries and migration sequence.
- `docs/configuration.md`, `docs/commands.md`, and the relevant `examples/*.config.mjs`: supported configuration and execution order.
- `docs/hosting.md`: Cloudflare Pages, R2 buckets, Hostinger and the destructive `hosting reset|drop|recreate` lifecycle.
- `docs/safety.md`: before any workflow with side effects.
- `docs/troubleshooting.md` and `CHANGELOG.md`: known symptoms and behavior that changed between releases; compare the installed version with the one the project pinned.
- `src/types.ts`, `src/config.ts`, and `src/cli.ts`: when supported fields, validation, or flags need clarification.

Use `npm exec -- rds <module> <command> --help` after installing the dependency. If no toolkit workflow matches, keep the local implementation rather than inventing flags or repository presets.

## Look at every module family

Run `npm exec -- rds --help` and read the command list instead of relying on memory: new releases add families. Today they cover Vue, Expo / React Native (`expo start|export|prebuild|run|status|install|build|submit|update|versions|assets|check`: Metro (`run` attaches to a Metro server of the app that already runs, which Expo cannot detect on Windows; `run --physical` takes the only connected Android phone, never an emulator), web and native exports with a device-free `export --check`, prebuild, local or EAS builds, EAS submit and over-the-air updates, app.json versions; app variants come from `expo.environment` variables read by `app.config.*`), Capacitor (sync, run on a device, versions, assets with explicit `copies`, locales, read-only `check-locales` and optional `register-locales` for Android/Xcode language declarations, screenshots, live reload), Android (build, install, read-only APK `inspect`, ADB), per-platform build settings (`buildSettings`: compile-time flags for a build kind such as `android build --kind <name>` or `store upload-build --platform ios --testflight-only`), mobile stores (metadata checks, listing/build uploads, TestFlight internal-only uploads, read-only `store verify` of listing text, graphics and release notes), store media (`media scaffold|view|capture|render|check|sheet`: base designs, a local viewer with store mocks, app captures and every final image for Google Play, the App Store, the Mac App Store and the Microsoft Store), VS Code and browser extensions, Electron (dev, assets, build, notarize, `check-signing-identity`), Swift, app-link association files (`app-links generate|check`), a read-only SEO and social-sharing audit of live URLs or built HTML (`seo check` with `seo.targets`: status, redirects, canonical, robots, Open Graph/Twitter, JSON-LD, sitemap and robots.txt, bot user agents; `--json`, `--strict`; also `checkSeo()` as a library function), Cloudflare (Worker/Pages deployment, secrets, remote D1 migrations, local D1 (`migrate-d1 --local`, `seed-d1`), `d1-status`, `backup-d1`, `types`, `check-worker`, release `status`, explicit `promote`/`rollback`, Pages DNS and www redirect, R2 buckets with CORS, lifecycle and bucket-scoped S3 credentials (`setup-r2`), and a proxied zone's DNS records, cache/redirect/header rules and settings (`setup-zone`, read-only `zone-status`; rds owns only rules whose `ref` is configured, `--update-records` and `--prune` are opt-in)) and Hostinger deployment (`deploy --bundle` builds a `bundles` entry first) and build `status`, `bundle node` (a self-contained npm application directory from a workspace package, with its `workspace:`/`link:`/`file:`/`catalog:` dependencies vendored and rewritten; `--dry-run` shows the plan), destructive hosting reset, local development (`prepare` (profiles of steps that skip themselves when their inputs are unchanged, also run by `dev.prepare` before `dev start`), `dev start`, `dev tabs`, `net address`, `wait tcp`, `wait http`, `env`, `prisma`), pinned downloads (`vendor update|install|lock|check`: HTTPS files, unpacked archives and GitHub release assets with a SHA-256 lock, for vendored scripts and binaries), PlatformIO (`platformio -- <pio arguments>`) and ESP32 firmware budgets (`esp32 check-size|ports`). The `reusable-dev-scripts/bunny` subpath export serves project-owned Bunny.net scripts. Scan the project's scripts for each family, including ones that look unrelated to releases such as dev-server launchers, readiness loops, environment-file generators and migration runners. Environment files can reference downloaded secret files (`@file:<path>[#field]`, `@filename:<path>`, `*` in the file name) instead of copying keys into the editable file.

Releases: where a project has a script that bumps, builds, checks and uploads in sequence, map it to a `release.targets` entry (`android-internal`, `ios-testflight`, `msstore`, `vscode`, `custom`) with its checks as `before`/`after` steps, and keep every approval it had (`acknowledge`, `--allow-production`). Related: `android.signing`, `protectedEnv`, `store.requireExternalCredentials`, `artifactChecks` with `artifact check`, `store preflight`, `store archive` and `doctor`. Never run `release` itself to test a migration; use `--dry-run`.

Hosting details to check before inventing workarounds: Hostinger `cron` may be a named list (managed by name), a Hostinger target's `ssh` block lets `prisma migrate` run on the host (`--via-ssh`, default with `prisma.hostingerTarget`) or through a port forward (`--tunnel`), bundles have `keepScripts` and `skipHostBuild`, seo targets have `defaultEnvironment`, and `cloudflare setup-zone` manages `wafCustomRules` and `rateLimitRules`.

Bunny backup routes: `bunny update --env <name>` runs the project's own `bunny.update.<env>` steps (read the route, refuse parked or drifted routes, publish, connect only on settings drift, verify); rds makes no provider call. A project with only one environment sets `defaultEnvironment` once instead of passing `--env` to every cloudflare, hostinger, hosting, env and prisma command; do not invent a fake environment per alias. A project that configures no environments at all needs neither: cloudflare and hostinger use the neutral `default` environment (prisma, env and hosting reset still require an explicit one).

Application policy that must run around a shared command belongs in its documented hooks (for example `capacitor.afterBuild`, `store.hooks.beforeUpload` and `afterBuildUpload`, `production.verify`), not in a reimplementation of the command. `rds` never commits, pushes, tags or submits for review; keep those steps in a project hook or script.

## Map behavior before changing aliases

Read the project's instructions, manifests, and actual helper implementations. Record working directories, environment variants, version/lockfile ownership, generators, native transformations, checks, and side effects. Script names alone are not a behavior specification.

Propose a concise old-alias → rds-command mapping, listing retained local hooks and any unsupported behavior. If the user requested analysis only or an approval checkpoint, stop there; otherwise implement within the requested scope, one workflow at a time.

Add the smallest `reusable-dev-scripts.config.mjs` or JSON config, thin npm aliases, and an ignore rule for `.rds/`. Configure only relevant modules. Keep ordinary lint/test/dev-tool aliases direct when no duplicated mechanics need replacing.

Keep product-specific source generation, domain policy, approvals, signing choices, secrets, and native verification in the application. Hooks are argv arrays, not shell strings. Avoid recursion: a hook must not call the alias that invokes it. Version bumps must remain explicit; retrying a build/upload must not silently increment again.

When replacing a native localization script, adopt `check-locales` first and compare its findings with the existing script's output; use `register-locales` only if the user wants rds to edit the native project, and keep translation keys, Xcode target membership and store copy in the application. App-link identities and fingerprints must come from the project's reviewed configuration; never infer or invent them. Do not remove a project's APK or permission rules: `android inspect` only reports.

## Verify and report honestly

Start with help, configuration validation and dry-run, then existing local checks. Keep old helpers until equivalent behavior is demonstrated. Do not turn a plan into a claim that a native artifact or remote workflow succeeded.

For scripts and CI that must not stop at a question, use `--non-interactive` or `RDS_NON_INTERACTIVE=1` and read the per-command rules under "Non-interactive and interactive runs" in `docs/commands.md`. The confirmations `rds` checks still need their flags, but tools run through `exec`, `platformio` or hooks may answer "yes" by themselves, so review what they run first. Add `--yes` only where the user has decided the effect needs no confirmation, and never add it to make a failing job pass.

Store keys need no config field when they already come from `SUPPLY_JSON_KEY`/`APP_STORE_CONNECT_API_KEY_PATH` or sit at `fastlane/play-service-account.json`/`fastlane/app-store-connect-api-key.json` under the store root; set `store.playKey`/`store.appleKey` only for another location, and check that key files are ignored by Git.

The Microsoft Store is `store ... --platform msstore` with `store.msstoreId`, the listing in `fastlane/metadata/msstore/<language>/*.txt` like Play and the App Store, and raw screenshots in `artwork/msstore` (`media`, ids `msstore.*`; the old `windows` platform and `windows.*` ids from 0.17 are rejected, so rename them). It needs Microsoft's `msstore` CLI that the user configured with `msstore reconfigure`: never run that, never ask for or write its credentials, and never run `store submit`, `store rollout --percent|--finalize` or a release with `submit: 'commit'` without the user's explicit approval (they publish to the public listing). The package comes from `store.msstoreRoute`: `electron-appx` (default, uploads the electron-builder .appx as built), `electron-msix` (renamed to .msix) or `pwa` (`store package` runs `msstore init` so PWABuilder packages the deployed site with `store.msstorePwa.url`); which route Partner Center accepts is unverified, so try them before relying on one. `store manual --platform msstore [--detect]` lists what only Partner Center can do; relay it instead of attempting those steps.

For store commands a working key is not enough: the Play service account must be invited to the specific app, and the App Store Connect key needs the App Manager role. When `store doctor` reports `The caller does not have permission`, point the user to the [store account access](../../docs/configuration.md#store-account-access) checklist (Play Console app permissions *View app information*, *Manage store presence*, *Release apps to testing tracks*) rather than changing code or credentials.

Do not run deployments, store uploads, signing, device replacement/data clearing, release promotion or rollback, or production actions just to verify a migration. Obtain the user's approval for those effects separately. `--allow-production` is acknowledgement, not a substitute for the application's authorization boundary.

Report changed aliases/configuration, local behavior deliberately retained, checks actually run, and remaining native/account acceptance work. Never include credentials or unredacted invocation plans in reports. If the agent does not automatically discover this skill, read this file explicitly; a new session may be needed for automatic discovery.


For initial hosted setup and runtime-only updates, read `docs/hosting.md` (programmatic bootstrap). Reuse the Cloudflare/Hostinger provisioning primitives, per-environment credentials file paths, and `hostinger apply-env`; keep resource identity, policy, approvals, and secret custody in the project.
