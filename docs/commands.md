# Commands and configuration

The exported `Config` TypeScript type and `defineConfig` provide editor checks; runtime validation rejects invalid sections, hook shapes, and command flags. An optional module is not required until its commands are used.

For a first integration, start with [adoption](adoption.md) and the complete [configuration patterns](configuration.md). Read the [safety model](safety.md) before signing, installing, uploading or deploying.

## Result banners

The executable prints one timestamped result banner to **stderr** after a command: `SUCCESS` on exit 0, `FAILED` on failure, or `PLAN COMPLETE` for a successful dry-run. The timestamp is ISO 8601 UTC. A banner describes this rds invocation, not an entire npm `&&` chain, and dry-run is not proof of a live operation. Help, version output and programmatic `main()`/`Context` use have no banners.

Banners default to on. Set `output: { banners: false }` in project configuration to disable them. Override with `--banner` or `--no-banner` on any command, or set `RDS_BANNERS=1` / `RDS_BANNERS=0` in the shell or CI environment. Precedence: CLI flag, environment variable, config, enabled default. Combining both flags is an error. Configuration only takes effect after it loads successfully; use the flag or environment variable to silence startup errors. The config-free `skill install` utility uses only flags/environment/defaults.

Nested rds processes inherit `RDS_BANNER_OWNER=1`, so only the outer invocation prints a banner (including when the outer banner is disabled). Ownership suppression takes precedence over `--banner`; do not set this internal variable as an application setting. Ordinary step logs and diagnostics remain enabled.

TTY output uses green/red/cyan when color is supported; redirected output is plain text unless `FORCE_COLOR` is set. `NO_COLOR`, `TERM=dumb`, and `FORCE_COLOR=0` disable color, not banners. Summaries contain the known rds command name and exit status, never forwarded argv, credentials, or unredacted invocation plans.

## Non-interactive and interactive runs

Every command accepts `--non-interactive` or `--interactive`; combining them is an error. Without either, commands and the tools they run behave as they always have. For a whole shell, npm chain or CI job set `RDS_NON_INTERACTIVE=1` (or `0`); the flags override it, and nested `rds` calls inherit the choice.

| Switch | Meaning |
| --- | --- |
| `--non-interactive` | Do not wait for input; fail when a confirmation `rds` checks is missing. [Pass-through tools and hooks](#non-interactive-and-interactive-runs) are not checked and may answer "yes" by themselves |
| `--yes` | Approve this command's own confirmation. A flag only: no variable or config field sets it |
| `--interactive` | Ask where a missing confirmation flag would otherwise fail the command |

`--allow-production` is separate from all three and stays required for protected environments.

```sh
npm exec -- rds cloudflare migrate-d1 --env staging --non-interactive --yes
```

With `npm run`, pass the flags after `--`. In an alias that chains commands with `&&`, they reach only the last one; set `RDS_NON_INTERACTIVE=1` for the others, and give each its own `--yes` in the alias where it needs one.

Under `--non-interactive`, tools and hooks receive `CI=true` and are not handed the terminal. Piped or redirected input is still passed to them. `dev tabs` windows are the exception, since they are opened to be worked in.

**`CI=true` is itself an answer for some tools.** Wrangler takes a preset answer to its questions, often "yes". The commands below check first where `rds` knows what would be asked. `exec`, `platformio` and project hooks have no such check: a Wrangler call made through them answers itself. `rds` also cannot stop a tool that reads the terminal directly (such as `ssh` or `sudo`) or opens a system dialog (such as a macOS keychain prompt).

| Command | Under `--non-interactive` | Effect of `--yes` |
| --- | --- | --- |
| `cloudflare migrate-d1` | Requires `--yes` | Answers Wrangler's migration confirmation |
| `cloudflare deploy-worker` | Adds Wrangler's `--strict`, so conflicting remote changes abort the upload | Overrides them without asking |
| `cloudflare push-secrets` | Uploads only if `wrangler secret list` confirms the Worker exists | Skips the check; Wrangler creates a missing Worker |
| `cloudflare deploy-pages` | Wrangler fails for a missing project; create it with `setup-pages` | Not accepted |
| `cloudflare setup-pages`, `setup-r2`, `setup-zone`, `promote`, `rollback`, `hostinger setup`, `deploy` | Require `--yes`, as always | Approves |
| `hosting reset`, `drop`, `recreate` | Require all three confirmation flags, as always | One of the three |
| `prisma migrate` | A protected environment requires `--confirm-host` | Not accepted |
| `bunny update` | A protected environment requires `--allow-production` and runs its `production.verify` hooks first | Not accepted |
| `vscode package`, `publish` | Refuses a missing `repository` field, the `*` activation event or a missing license file before any version bump; other `vsce` questions are answered "no" | Passes `--allow-missing-repository`, `--allow-star-activation` and `--skip-license`; never supplies a token |
| `capacitor live`, `capacitor screenshots --action open` | Require `--device` | Not accepted |
| `capacitor screenshots --action capture` | Rejects `--guided` | Not accepted |
| `store run` | Rejects `confirm:true` | Not accepted |

The remaining commands ask nothing of their own and need no extra flag. `dev start`, `electron dev`, `media view` and `capacitor live` still run until stopped. A dry-run does not require approvals.

Under `--interactive`, `rds` asks `[y/N]` for `setup-pages`, `setup-r2`, `setup-zone`, `promote`, `rollback` and `hostinger setup`/`deploy`, and asks before `push-secrets` when it cannot confirm that the Worker exists. For `hosting reset`, `drop` and `recreate` you type the domain and project names instead of passing the confirmation flags; a flag with a wrong value fails without asking. Wrangler, `vsce` and Capacitor keep asking their own questions. When there is nobody to ask (no terminal, or `CI` set), `migrate-d1`, `deploy-worker` and `vscode` apply the `--non-interactive` checks instead of letting the tool answer, and `rds`'s own questions fail.

## Paths, environments and hooks

Each module has an optional `root`, relative to the config file. File paths within the module (such as an image source or Swift plist) are relative to that module root. Explicit exceptions are documented below. Paths must stay inside their project; output paths must not be the project root.

Hooks are **argv arrays**, not strings interpreted by a shell:

```js
prepare: [['node', 'scripts/prepare-env.mjs', '--env', '{env}']]
```

Only `{env}`, `{platform}`, and `{root}` are substituted, inside individual argv elements. (Environment-variable values in `expo.environment` and `capacitor.environment`, and wait target URLs, also accept `{lan-address}`: see [Local network address](#local-network-address).) No interpolation into a shell takes place. Batch wrappers on Windows reject shell interpolation/control characters. Hooks cannot be disabled with `--skip-build` if they are preparation/verification hooks.

`production: { environments: ['production'], verify: [...] }` defines the authorization gate. It runs in the config root before production mutations. The default protected environment is `production`; custom protected names must be listed explicitly. The consumer still owns its security policy.

## Project lock

Commands that change versions, native files or build outputs hold `.rds/lock` for the project, so two of them cannot run at once: `capacitor sync`, `prepare` and `versions` (not `--check`), `expo prebuild` and `versions`, `android build`, `store archive`, `upload-build` and `run`, `vscode package` and `publish`, Electron build and clean, and `release`. A second command fails at once and names the holder; it never waits. The lock is re-entrant, so an `rds` started by a hook of the holder runs. It is removed when the command ends, fails or receives SIGINT or SIGTERM, and a lock left by a killed process on the same machine is replaced. A lock from another host (a shared folder) must be deleted by hand. Dry-run takes no lock. The lock covers one project folder, not one account or store, so two checkouts of the same app are not protected from each other.

## Releases

`rds release <name> [--env <env>]` runs one `release.targets.<name>` entry through a fixed order: **lock → preflight → bump → prepare → build → verify → publish → finalize**. Built-in kinds fill the stages with `rds` commands, each in its own process, so each applies its own guards and loads the configuration with the target's `environment` variables.

| Kind | preflight | bump | prepare | build | publish |
| --- | --- | --- | --- | --- | --- |
| `android-internal` | `store preflight` | `capacitor versions` or `expo versions` | `capacitor sync` or `expo prebuild` | `android build` (release AAB) | `store upload-build` to the Play internal track |
| `ios-testflight` | `store preflight` | the same | the same | `store archive` | `store upload-build` of that `.ipa` |
| `msstore` | `store preflight --platform msstore` | `npm version` | — | the build of `store.msstoreRoute` (`electron build --format appx` or `msix`, or `store package`), then `store archive --platform msstore` | `store upload-build`, then `store upload-listing`, then `store submit` when `submit: 'commit'` (see [Microsoft Store](#microsoft-store)) |
| `vscode` | — | `npm version` | — | `vscode package` | `vscode publish --artifact`, once per registry |
| `custom` | — | `npm version` | your step | your `build` step | your `publish` step |

Projects customize a target with `before.<stage>` and `after.<stage>` lists of steps on any stage, and can replace `bump`, `prepare`, `build` and `publish` with their own step. `environments` restricts the target to those names and overrides settings per name. A step is `{ command, root?, environment?, label?, secrets? }`; `{env}`, `{platform}`, `{root}`, `{version}` and `{artifact}` expand in its command and environment. With `bump` unset or `--no-bump`, rds does not change the package version. For a fresh `android-internal` release with built-in Capacitor prepare, build and publish, rds runs `capacitor versions --platform android` after successful preflight, before `capacitor sync`. This applies the package version that preflight checked to literal Gradle settings, including configured Android modules and their version-code offsets. A resume does not run this version sync. The lock, the production guard and the artifact record check are not steps and cannot be removed or reordered; a store kind with a custom `publish` skips the built-in preflight because rds does not know where it publishes.

- Protected environments need `--allow-production`. A target with `acknowledge: '<name>'` also needs `--acknowledge <name>`; `warning` is printed first.
- `--dry-run` lists every stage and step and runs nothing.
- The artifact that is published is the one that was built: its record (below) is checked after the build and again immediately before each destination.
- A failure before publishing leaves a bumped version in place; fix the cause and run the same command again. While no destination has received that release (nothing was sent, or each one said it does not have it), the new run keeps the number instead of bumping again, and builds from the current files. It first asks every destination that can answer (VS Code registries, a custom `publish.check`) and bumps as usual if one already has the number, for example after a publish made outside `rds release`. `--discard` starts over and bumps again. If you change the version yourself in between, the next run bumps from your number as usual.
- Once a destination accepted the release, or may have, the run is **unfinished** and a new release is refused until `--resume` finishes it or `--discard` drops it.
- `--resume` does not bump. It reuses the artifact if it is unchanged, otherwise prepares and builds again, and skips destinations that already have the release.
- A failed publish leaves the destination `accepted`, `failed` (it said it does not have the release) or `unknown`. VS Code registries are asked; a custom `publish.check` command answers by exiting 0 (has it) or 3 (does not), anything else meaning unknown; Google Play and TestFlight are never guessed. An unknown destination is not sent to again: check there and pass `--resume --accepted <destination>` (`google-play-internal`, `testflight`, `marketplace`, `openvsx` or `publish`) or `--resume --force`.
- `after.publish` and `finalize` steps run also when a resume finds everything published, so write them to be safe to repeat.
- State is `.rds/release/<name>-<env>.json`; each finished release adds a summary with the build record to `.rds/releases/`.

`--status draft|completed` and `--signing-properties-file` apply to `android-internal`. One target per run: sequence several with npm scripts. rds does not commit, tag or push; add a step if you want that.

## Build records and artifact checks

After a successful `android build` and `store archive`, rds writes `<artifact>.rds.json` beside the artifact: SHA-256, size, platform, environment, app version, Git commit, whether the tree was dirty, and the TestFlight restriction. `store upload-build` refuses an artifact without a record, with other bytes, built for another `--env`, or not archived with `--testflight-only` when that is asked. `store.hooks.verifyArtifact` argv hooks (`{artifact}` expands) run just before the check. The record shows what rds built, not who built it: it is no signature.

`artifact check --artifact <path> --profile <name>` checks a folder or a ZIP container (AAB, APK, IPA, VSIX, ZIP; at most 1 GiB unpacked) against `artifactChecks.<name>`: `require` rules fail when no file matches `files` or a string in `contains` is in none of them; `forbid` rules fail when a matching file contains a string, or exists at all if the rule has no `contains`. A `forbid` rule with `contains` that matches no file fails, so a changed layout cannot pass silently. `{env}` expands in `--profile` and in searched strings. Output names rules and files, never the strings. Strings are matched as bytes, so a value that is compiled, compressed or encoded differently is not found.

## Doctor

`doctor` is read-only and reports whether the tools and credential files that the configured modules need are present here: Node, Git, local CLIs, JDK, Android SDK, Gradle wrapper, signing inputs, Xcode, Ruby, store keys and PlatformIO. It signs in nowhere and prints no secret values; a pass does not prove an account has permission (`store doctor` and `store preflight` check that).

## Agent skill

`rds skill install [--output <directory>] [--dry-run]`

Installs the npm-bundled `reusable-dev-scripts` adoption skill. The complete destination skill directory defaults to `.agents/skills/reusable-dev-scripts`, relative to `--cwd` or the current directory, not a discovered config root. No config section is needed; this utility does not load project config or run hooks. `--config` is rejected. The output must remain inside the selected project.

Only `SKILL.md` is written. Identical content is a no-op; differing content is rejected without overwriting. There is no force/global installation mode. Dry-run validates paths and existing content but writes nothing. Other environment/production flags do not trigger hooks or authorize extra effects. For a different agent client, choose its project-local skill folder explicitly and ask it to read the installed file if automatic discovery is unavailable.

## Vue

`rds vue build [--mode <mode>] [--skip-typecheck] [-- <Vite arguments>]`

`vue.root` selects the frontend. `typecheck` is `noEmit` (default), `build`, or `false`. `modes` can map an environment to a Vite mode. Without a mapping/flag, an explicit `--env` supplies the mode; with neither flag, Vite builds production. No `NODE_ENV` rewriting is performed. Development servers, lint and tests can remain direct npm aliases.

Literal arguments after `--` are passed to Vite, never to the typechecker or a shell. A forwarded `--mode` or `-m` replaces the default; do not also specify the rds `--mode` option. Typechecking completes successfully before bundling begins.

## Expo

`expo.root` selects the Expo app (the folder with `app.json` or `app.config.*`); `expo.platforms` lists the platforms it ships to (default android, ios and web). `--platform` takes one of them, a comma-separated list, or `all`. Expo CLI and EAS CLI are resolved from the project's own `node_modules` (`expo`, `eas-cli`); nothing is installed globally.

The environment reaches the app through variables, not through a mode: `expo.environment` (and `environmentByPlatform`) are set for every Expo and EAS run, with `{env}`, `{platform}` and `{root}` expanded, so `app.config.*` can pick the bundle identifier, name, API URL and icons of that environment. A per-platform mapping needs one `--platform`. `expo.prepare` and `prepareByEnv` hooks run before exports, prebuilds, runs, builds, submissions and updates, not before `start`.

| Command | Behavior |
| --- | --- |
| `expo start [--platform] [--host lan\|tunnel\|localhost] [--port] [--dev-client] [--clear]` | Metro dev server (`expo.start` holds defaults). Refused for a protected environment. With `--host lan` (or no host) Metro is told to advertise this machine's [LAN address](#local-network-address) through `REACT_NATIVE_PACKAGER_HOSTNAME`, unless that variable is already set, so a machine with WSL, Docker or VPN adapters does not hand a phone an address it cannot reach. |
| `expo export [--platform] [--output] [--configuration debug\|release] [--source-maps] [--clear]` | Static web site and/or native bundles into `expo.export.output` (default `dist`), then `expo.export.afterExport` hooks with `{output}` set to the absolute output folder. Runs the production gate for a protected environment. |
| `expo export --check [--platform]` | Bundles every selected platform into a fresh `<root>/.expo/rds-export-check-*` directory and removes only that directory, even on failure. Proves the app resolves and compiles without a device. No gate, no retained output. |
| `expo prebuild [--platform] [--clean] [--if-changed]` | Generates `ios/` and `android/` (managed workflow, the default). With `--if-changed` a platform is skipped while its folder exists and the inputs are what the last successful prebuild saw: the app config (`app.config.*`), `app.json`, `package.json` and `plugins/` in `expo.root`, the files named by `expo.prebuildInputs` (paths relative to the config root, `{env}` expanded), the environment and `--clean`. The fingerprint is kept in `.rds/state/` (keep `.rds/` out of Git). Without the flag it always runs. CocoaPods are installed only on macOS (`--no-install` elsewhere). Refused when `expo.workflow` is `bare`, whose native projects are committed. |
| `expo run --platform android\|ios [--device <name>] [--physical] [--configuration debug\|release] [--clean] [--port] [--no-bundler]` | `expo run:<platform>`: build, install and launch with the local toolchain. Expo matches `--device` against device names (an AVD or simulator name). `--physical` (Android only) picks the only connected physical phone, never an emulator, or checks that the `--device` serial is one, before anything is built, and gives Expo that adb serial (the installed Expo CLI must accept a serial in `--device`; current releases do). `--device` or `--physical` is required with `--non-interactive`; release runs pass the production gate. See [Metro reuse](#metro-reuse). |
| `expo status [--port] [--check]` | Read-only: whether a Metro dev server answers on the Metro port and which project it serves. `--check` fails unless it is this app's. See [Metro reuse](#metro-reuse). |
| `expo install [--platform android] [--device <id> \| --physical] [--configuration debug\|release] [--replace] [--launch] [--kind] [--clean]` | Installs the app on a connected Android device: prebuild (managed workflow), the Gradle `assemble<Configuration>` task for an APK with the app variant variables, then [`android install`](#android) (device selection, verification, `--replace`, `--launch`). `debug` (default) loads its JavaScript from Metro, and a debug install ends with a warning when no Metro of this app answers on the Metro port; `release` embeds the bundle, so the app runs without the computer. Needs `android.appId` or `android.appIdByEnv` only for `--replace` and `--launch`. Release installs pass the production gate for a protected environment. iOS devices go through `expo run`. |
| `expo build --platform android\|ios [--provider local\|eas]` | Release build. `local` (default, or `expo.build.provider`): prebuild for the managed workflow, then the [Android](#android) Gradle build in `<root>/android` with `--format`, `--configuration`, `--kind`, `--clean` and `--reveal`, and with the app variant variables so Gradle evaluates the same config. Local iOS release builds are refused with a pointer to `expo prebuild` + `store upload-build`, which own Xcode signing. `eas`: `eas build` with the environment's profile (`expo.eas.buildProfiles[env]`, else the environment name, or `--profile`), `--local` to build on this machine, `--output` for the artifact. |
| `expo submit --platform android\|ios (--artifact <file> \| --latest) [--profile]` | EAS Submit with `expo.eas.submitProfiles[env]` (default the environment name). |
| `expo update --message <text> [--platform] [--channel]` | EAS Update (over-the-air JavaScript update) to `expo.eas.channels[env]` (default the environment name). |
| `expo versions [--check] [--bump patch\|minor\|major] [--platform ios --bump-build]` | Copies the package version (`expo.packageJson`, default `<root>/package.json`) into `<root>/app.json`: `expo.version`, `ios.buildNumber` and `android.versionCode`, using the same derived build number as `capacitor versions` (`major*1000000 + minor*1000 + patch`). The iOS build number never decreases. `app.config.*` receives these as its `config` argument. Projects that let EAS own build numbers (`appVersionSource: remote`) can skip this command. |
| `expo assets [--check]` | Resizes `expo.assets.outputs` from one master and writes `copies`, like `capacitor assets`. |
| `expo check` | Read-only: `expo install --check`, evaluates the public app config, and runs `expo-doctor` if the project has it installed. |

EAS commands pass `--non-interactive` in unattended runs; Expo commands get `CI=true`. Sign-in for EAS is the CLI's own (`eas login` or an `EXPO_TOKEN` in the environment); rds never reads or stores it. To publish the web export, point a Cloudflare Pages target's `directory` at the export folder and run `cloudflare deploy-pages` after `expo export --platform web`.

### Metro reuse

`expo run` builds and installs the app and, by default, also starts Metro on the Metro port (`--port`, else `expo.start.port`, else 8081). When `rds dev start` or `rds expo start` already runs Metro there, a second server cannot start. Expo is meant to notice that the port is held by this app's own server and attach to it, but it finds the process with `lsof` and `ps`, which Windows does not have, so on Windows it reports "Port 8081 is being used by another process" and offers or takes another port, which a device configured for 8081 never uses.

rds asks the server instead: before the build it requests `/status` on the loopback addresses (`127.0.0.1`, `::1`) of the Metro port. A Metro server answers `packager-status:running` and names its project in the `X-React-Native-Project-Root` header (Expo's does; a server that names none is never assumed to be this app's). The probe is read-only, never throws, gives up after two seconds and is skipped in a dry run.

| Metro on the port | `expo run` |
| --- | --- |
| nothing | Starts Metro itself. `--port <n>` (or `expo.start.port`) is passed on, so `run` and `start` agree on the port. |
| this app's server, on 8081 | Passes `--no-bundler` so Expo only builds, installs and launches the app against the running server, and says so. |
| this app's server, on another port | Fails with the reason: Expo can attach to port 8081 only. Stop it and start it on 8081. |
| another project's server | Leaves it alone and says so; Expo offers another port for its own server. |

`--no-bundler` forces the attach without asking (and still requires port 8081, because Expo rejects `--port` together with `--no-bundler` and falls back to 8081). `expo status` prints the same answer for scripts, and `--check` fails unless Metro for this app runs, for example to guard a step that needs a running server. `expo install` (debug) uses the probe to warn, after the install, when no Metro of this app answers.

## Capacitor

`capacitor.root` selects the native frontend. Set `platforms: ['android', 'ios']` explicitly, or let rds detect native project directories.

- `sync` / `copy`: preparation → assets/locales → **web build per platform** → after-build hooks → Capacitor → post-sync hooks → verification → optional IDE open.
- `--skip-build` skips assets/locales/web compilation and after-build hooks, not preparation, post-sync handling or verification. Use existing prebuilt resources intentionally.
- `open`: IDE only; opening iOS requires macOS.
- `prepare`: authorization/preparation → version synchronization (optional `--bump patch|minor|major`) → sync, optionally `--open`.
- `versions`: native version synchronization without building. Supports `--check`, `--bump patch|minor|major`, or `--platform ios --bump-build`. Check mode cannot bump and does not require production mutation authorization.
- `run --platform android|ios [--device <id>] [--physical]`: one platform; builds the web app, syncs (honoring `--skip-build`), then `cap run <platform> --no-sync --target <device>`. `--device` names the device (an Android serial or an iOS UDID); `--physical` picks the only connected physical Android device, as `android install --physical` does, and fails when there are several. With `--non-interactive` one of them is required, because Capacitor would ask. It is `sync` plus install and launch, not live reload.
- `live`: one platform (with `--non-interactive` also `--device`); owns a strict-port Vite server and waits for readiness, runs Capacitor with live reload, and cleans up its server on failure/termination. `--skip-sync` skips the initial sync. Host/port come from flags or `live` config; loopback Android uses forwarded ports. `--host auto` (or `live.host: 'auto'`) uses this machine's first private IPv4 address, for a phone on the same network. `--reuse-server` (or `live.reuseServer: true`) uses a dev server that already answers at the address, instead of failing on its busy port; rds then neither starts nor stops it. Public hosts require HTTPS. HTTPS requires the project's Vite HTTPS configuration; `live.ca` supplies a trusted PEM bundle for readiness checks. TLS verification is never disabled.

Bounded customization:

| Field | Purpose / working directory |
| --- | --- |
| `prepare`, `prepareByEnv` | argv lists before syncing, in config root |
| `build` | one build argv command, in Capacitor root |
| `buildByPlatform` | optional Android/iOS overrides of that build command |
| `afterBuild` | argv list after each successful default/custom build, before sync/copy, in Capacitor root |
| `environment` | literal environment mapping with argv-style placeholders, for the build and native CLI |
| `environmentByPlatform` | overrides for a platform's web build, native CLI and post-sync steps |
| `afterSync` | argv list for fonts/pruning and similar native adjustments, in Capacitor root |
| `verify` | argv list after each sync/copy, in Capacitor root |

After Capacitor runs for iOS, rds turns backslashes in the `path:` values of `ios/App/CapApp-SPM/Package.swift` into forward slashes, because Capacitor CLI writes the host's separator and Swift cannot parse a Windows one. This happens before `afterSync` and `verify`, also when Capacitor fails; nothing else in the file changes and a project without that file is left alone.

Default web builds use the Vue module. A custom build hook owns its own typechecking. Do not point a build hook back at an npm alias being replaced by `rds capacitor sync` (that would recurse).

`afterBuild` receives the same platform environment and `{env}`, `{platform}`, `{root}` argv substitutions as the build. It runs once per platform, also in `prepare` and the sync phase of `live`, but not for standalone `vue build`. A failed build or hook stops the pipeline before Capacitor; dry-run only plans it.

`capacitor.androidModules: [{ project, versionCodeOffset? }]` lists further Gradle modules, such as a Wear OS app, that share the package version. `project` is the module's `build.gradle` relative to the Capacitor root and must exist; it receives the same version name and the native build number plus `versionCodeOffset` (default 0), so each form factor can use its own version-code range. The Android limit applies to the number including the offset, `--check` covers these files, and they are only touched for Android or `all` platforms.

Version files default to `android/app/build.gradle` and `ios/App/App.xcodeproj/project.pbxproj`, relative to Capacitor root; override with `androidProject` / `iosProject`. `packageJson` is relative to **config root**. The native build formula is `major*1_000_000 + minor*1_000 + patch`, minimum 1; minor/patch must be <=999 and Android's integer bound is enforced. iOS's existing integer build numbers are never decreased. Gradle settings already derived from package.json remain expressions. Unsupported version settings fail before bumping.

With `--bump`, the version source must be the owning `package.json`. RDS also updates existing npm locks beside that manifest and the matching package entry in the nearest ancestor's npm workspace lockfiles (`package-lock.json` or `npm-shrinkwrap.json`) inside the config root. It does not create a lockfile, refresh the dependency graph, install packages, run npm version lifecycle scripts, or commit or tag changes. Keep the RDS config at or above the npm workspace root for shared lockfile updates.

### Assets

`capacitor.assets` accepts `source`, optional `background`, `native` (default true), and `outputs: [{ path, width, height? }]` for PNG/JPEG/WebP outputs. Source artwork composition remains local. rds stages a PNG logo for the consumer's `@capacitor/assets` CLI. `--platform` can restrict native generation. `--check` compares web outputs and checks the native input/output hash snapshot; generate once after adoption before using check mode. Changing or deleting a recorded native asset makes the check fail; a recorded `.json`, `.xml` or SVG source that differs only because Git checked it out with CRLF does not. No stale/unknown resource directories are automatically removed.

`assets.copies: [{ source, path, normalize? }]` copies one file to one destination, both relative to the module root, for icons and artwork the generators do not place themselves (a web favicon, a watch icon, a store listing icon). The source must be inside the module root; the destination may be anywhere inside the config root, so a monorepo module can feed a sibling app (`../web/public/favicon.png` from `capacitor.root: 'frontend'`). Traversal and symlinks that leave those boundaries are rejected. Resized `outputs` stay inside the module root. Copies are byte for byte; `normalize: 'png'` instead re-encodes the input (any format Sharp reads) as a maximum-compression PNG, which needs a `.png` destination. They run after the resized outputs and the native generator, so a copy can reuse a generated file, and `--check` compares every destination with its source byte for byte (line endings included) without writing. Each destination must be unique, differ from the master image and the other outputs, and not be the input of another copy; there are no globs, directory copies or pruning. `source` is only needed for `outputs` and native generation, so `native: false` with only `copies` is valid. Normalized bytes come from the installed Sharp version: regenerate after upgrading it.

### Locales

`capacitor.locales` is a normalized catalogue with `defaultLocale`, `locales: { en: { app_name: 'Example' }, ... }`, and output `targets`:

```js
targets: [
  { format: 'android', directory: 'android/app/src/main/res' },
  { format: 'apple', directory: 'ios/App/App' },
]
```

A target can map native keys to catalogue keys using `keys: { native_key: 'catalogue.key' }`. Additional targets can emit widget/watch/Wear resources. An Apple target writes `Localizable.strings` unless it sets `file: 'InfoPlist.strings'`, so a second target can translate `CFBundleDisplayName` and usage descriptions. Two targets that resolve to the same file are an error. Generation checks translated placeholders, escapes XML/Apple strings, and emits BCP47 Android qualifiers. `capacitor locales` only writes string files; declaring the languages to Android and Xcode is the separate, optional [locale registration](#locale-registration). App-specific translated data and store copy stay local. `--check` never writes and fails if a generated file differs. CRLF versus LF alone is not a difference, so a checkout that converts line endings (Git `core.autocrlf`) still passes.

### Locale registration

Translated files are not enough: Android's per-app language list, the Xcode project and `CFBundleLocalizations` must declare each language, and the stores read those declarations. Configure `capacitor.localeRegistration` to check them, and optionally to maintain them:

```js
localeRegistration: {
  locales: ['en', 'es', 'pt-BR'],
  android: {},
  ios: {
    targets: [
      { name: 'App', files: ['InfoPlist.strings', 'Localizable.strings'], bundleLocalizations: ['en', 'es', 'pt-BR', 'fr', 'de'] },
      { name: 'WidgetExtension', files: ['Localizable.strings'] },
    ],
  },
}
```

`locales` defaults to the keys of `capacitor.locales.locales`; `android.locales` and `ios.locales` override it when the platforms use different codes. Only the listed platforms are checked, and only the listed Xcode targets and files: target membership is your decision. Paths are relative to the Capacitor root and default to the standard layout: `android.manifest` is `android/app/src/main/AndroidManifest.xml`, `android.localeConfig` is `android/app/src/main/res/xml/locales_config.xml`, `ios.project` is `ios/App/App.xcodeproj`, a target's `directory` is `ios/App/<name>`, and `infoPlist` (`true`, a path or `false`) defaults to `<directory>/Info.plist` for the target named `App` and to `false` for the others.

`CFBundleLocalizations` lists the iOS locales unless a target sets `bundleLocalizations`. Use it when the app speaks more languages than its string files, typically because the web UI has its own translations (`fr` and `de` above); leave it out otherwise. It replaces the list for that target's `Info.plist` only, so it needs `infoPlist` to be enabled, and it must include every iOS locale. It does not add `.lproj` files, known regions or variant groups. Android's locale config has no string-file requirement: list those languages in `android.locales`.

- `capacitor check-locales [--platform android|ios|all]`: read-only. Android needs the locale config listing exactly the configured languages and `<application android:localeConfig="@xml/...">`. Xcode needs each language in `knownRegions`, each configured file as a localized variant group in the target's Copy Bundle Resources (or inside a synchronized folder of that target without a membership exception), exactly the configured `<locale>.lproj` entries (`Base` is ignored), the files on disk, and a `CFBundleLocalizations` that matches exactly (the target's `bundleLocalizations` when set, else the iOS locales). Every difference is listed and the command exits non-zero, so it can run in CI or as a verification hook. Two things only report missing languages, never extra ones: `knownRegions`, which is shared by the whole project, and synchronized folders, where Xcode includes whatever is on disk.
- `capacitor register-locales [--platform android|ios|all]`: writes those declarations. It creates or updates the locale config (keeping the root element's attributes), adds the manifest attribute, adds known regions, variant groups, file references and build files, removes variant group and locale config entries for languages you no longer list (`.lproj` files and `knownRegions` stay) and sets `CFBundleLocalizations` (from `bundleLocalizations` when set). The result is checked in memory first: if anything cannot be completed, nothing is written. It never creates string files (run `capacitor locales` or your own generator first), never creates Xcode targets, groups or build phases, and refuses a directly referenced strings file or a manifest that points `localeConfig` elsewhere. Running it again changes nothing, line endings are preserved, and `sync` never runs it for you.

The edits assume Xcode's own text format for `project.pbxproj` and an XML `Info.plist`. Projects that generate the project file (XcodeGen, Tuist) should declare languages in that generator, and projects using Gradle's `generateLocaleConfig` should not also register an Android locale config. Review the diff and build once in Xcode after the first registration: a passing check is not a native build.

### Screenshots

`screenshots --action open|capture|resize --platform android|ios` uses ADB or one booted iOS simulator. `open` syncs and launches via Capacitor. `capture` uses `--name`, `--output`, optional `--device` / `--guided`; `--force` permits replacing a named capture. [Non-interactive runs](#non-interactive-and-interactive-runs) reject `--guided`, and `open` then needs `--device`. `resize --input <directory>` uses configured `screenshots.sizes` and writes separate, non-cropped variants, leaving captures untouched. The output defaults to `screenshots.output` or `store/captures` relative to Capacitor root. This is capture/output mechanics, not a marketing screenshot designer.

## Android

With `android.signing`, a release build reads the four upload signing inputs and gives them to Gradle only, under the variable names in `signing.variables`, which your `build.gradle` reads. The source is the environment when any of those variables is set, else `--signing-properties-file <file>`, else `signing.propertiesFile`; sources are never mixed. A properties file has `storeFile`, `storePassword`, `keyAlias` and `keyPassword` with literal values; a relative `storeFile` is resolved from that file. A properties file inside the project must be Git-ignored and untracked, and with `requireExternal` the keystore, and any properties file other than the configured one, must be outside the project.

`android.root` defaults to `<capacitor.root>/android`; optional `module` defaults to `app`. Optional `javaHome` and `sdkRoot` override standard environment variables. Otherwise Android Studio's bundled JDK is discovered. `appIdByEnv` maps an environment name to its application ID when the ID differs between environments (an app variant per environment); it takes precedence over `appId` for the selected `--env`. `appId` is the installed APK's application ID for verification and explicit replacement; include any Gradle `applicationIdSuffix` (for example, `com.example.app.debug`). It need not equal the release/Capacitor/store ID and does not change those identities. `apk`, `aab`, `mapping` can override artifact paths relative to Android root.

- `build --configuration debug|release --format apk|aab [--kind <name>] [--clean] [--reveal]`: runs Gradle and verifies the expected artifact. Defaults to release AAB. The `buildSettings.android` lists for `all`, the configuration and the optional `--kind` are passed as `-PNAME=value` Gradle properties (see Build settings). `--reveal` is a best-effort file-manager action after verification. Windows Explorer launches visibly and its normal shell-handoff exit codes 0 and 1 are accepted without a warning; a genuine launch/other-exit failure logs a warning and leaves the successful build successful. Other tools still require exit code 0. Gradle failures and missing artifacts still fail the command. Custom Gradle tasks can follow `--`; artifact inference and reveal are skipped for them. After a verified release build, the R8 mapping (`android.mapping`, default `<module>/build/outputs/mapping/release/mapping.txt`) and native debug symbols (`<module>/build/outputs/native-debug-symbols/release/native-debug-symbols.zip`) are logged when they exist, ready for upload to the Play Console.
- `install [--artifact <config-root-relative-apk>] [--device <serial>] [--physical] [--replace] [--launch]`: installs an **already built** debug/custom APK and verifies it against `android.appId`. Device selection, existing-install lookup, explicit removal, APK installation and package verification have distinct step labels. `--launch` starts the app (a launcher intent through `adb shell monkey`) after verification and needs the application ID. No build, sync, uninstall, launch, or version bump is implicit. If installation reports success but final verification fails, compare the APK's actual application ID with `android.appId`; do not uninstall an unrelated release package to address a debug-ID mismatch.
- `start-adb`: starts the ADB server using the configured SDK or consumer PATH and Android environment. No device, app ID or native project is required. It does not select/install/uninstall an app. Dry-run plans the operation; protected environments still require authorization.
- `inspect --artifact <config-root-relative.apk> [--format text|json]`: read-only report of an existing APK from the Android SDK's `aapt2 dump badging`: package ID, version name and code, minimum and target SDK, whether it is debuggable, declared permissions and the permissions the platform implies. `aapt2` comes from the newest installed `build-tools` of `android.sdkRoot`, `ANDROID_SDK_ROOT` or `ANDROID_HOME`, else from PATH. With `--format json` stdout holds only the JSON object (`packageName`, `versionName`, `versionCode`, `minSdk`, `targetSdk`, `debuggable`, `permissions`, `impliedPermissions`; step lines and the banner go to stderr). It decides nothing: which permissions or versions are acceptable is a check in your project. App bundles are not supported, and it does not verify the signature.

## Stores

`store.root` defaults to config root; normally set it to `store`. The existing Fastlane metadata tree lives at `<store.root>/fastlane`. Required `locales` are strings or `{ app, android, ios, msstore? }` mappings (`msstore` is the Microsoft Store listing language; see [Microsoft Store](#microsoft-store)). `defaultLocale` / `defaultLocales` choose primary folders, `appLocales` can check catalogue coverage, and `iosDevices` selects required iPhone/iPad/watch screenshot groups (default iPhone).

`storeLocales(['en', 'es', 'zh'])` (exported by `reusable-dev-scripts`) turns app language codes into `{ app, android, ios }` entries with the Google Play and App Store folder names, so a project does not keep its own table. It maps the base language to the most widely used region (Spanish es-ES, Portuguese pt-BR, Chinese Simplified zh-CN and zh-Hans), accepts `overrides` for another region, and refuses Traditional Chinese or an unknown language instead of guessing.

Credentials and identities: `androidId`, `iosId`, `playKey`, `appleKey`; key paths are relative to **config root**, never shipped or generated here. A key is taken from `playKey`/`appleKey`, else from `SUPPLY_JSON_KEY`/`APP_STORE_CONNECT_API_KEY_PATH`, else from `fastlane/play-service-account.json`/`fastlane/app-store-connect-api-key.json` under the store root if that file exists; every source follows the same containment rule, and `verify` covers each store that has an ID and a key from any of them. By default they must stay inside the project. Explicit `allowExternalCredentials: true` also permits **absolute** external filenames for these two fields only. Relative traversal remains rejected. No key content is read/copied during config loading or dry-run; real Fastlane operations read the referenced files. This opt-in does not affect outputs, native artifacts, gem caches or other paths. `versionPackage` is also config-root-relative. Optional `iosProject` and `iosScheme` configure the TestFlight archive. Build-kind specific settings live in the top-level `buildSettings` section (see Build settings below). Android artifact settings use the Android module.

- `scaffold`: creates missing directories/text placeholders without overwriting.
- `check --platform android|ios|msstore|all --scope text|media|all [--strict] [--all-locales]`: text limits, required fields, locale layout, image sizes, screenshot sets, preview codecs/durations, etc. Preview probing requires ffprobe. Requirements are a versioned snapshot tied to the shipped Fastlane lockfile.
- `changelog [--platform android|msstore|all] [--version-code N] [--text <notes>] [--force]`: copies localized iOS release notes into Play changelogs (and, for a project with `store.msstoreId` or `--platform msstore`, into the Microsoft Store `release_notes.txt`), enforcing length and keeping existing copy.
- `export --platform android|ios|msstore [--output <store-relative-csv>]`: UTF-8 BOM CSV.
- `upload-listing --platform ... --only ...`: text (default), Android images, iOS screenshots/previews, or all. Strict scoped checks always run first.
- `preflight --platform android|ios [--bump patch|minor|major | --version-code N]`: before anything changes, checks the store key (and Android signing inputs), Ruby and the gems, and that the next version code is on no Play track, or that TestFlight has no equal or higher build of that version. Read-only towards the store; it cannot reserve the number.
- `archive --platform ios [--testflight-only] [--artifact <ipa>]`: macOS only. Archives and exports the `.ipa` (`store.ipa`, default `release/ios/App.ipa`; `{env}` expands) and records it. Nothing is uploaded and no App Store Connect key is needed.
- `upload-build --platform ... [--artifact <file>] [--testflight-only]`: Android internal AAB, or TestFlight (macOS). It uploads only an artifact whose build record matches (see Build records). iOS without `--artifact` archives first and then uploads exactly that file. A normal TestFlight build is an App Store archive that can also be chosen for a public release in App Store Connect. `--testflight-only` (iOS only; the lane option `testflight_only:true` does the same) exports it with Xcode's TestFlight internal-testing-only option (`testFlightInternalTestingOnly`), so App Store Connect never offers that build for an App Store version or external testing. It is opt-in and changes nothing by default. Apple reports that the setting is not applied in every setup, so confirm after the first upload that the build is marked internal and is absent from the version's build picker. The Play release defaults to `completed`, so internal testers get the build as soon as Play processes it; `--status draft` leaves it as a draft instead (needed while the app has never been published). TestFlight builds go to internal testers (automatic-distribution groups, plus any `--groups`) and never to external testers. These two are the only lanes that make anything available to testers: all listing uploads only fill the store drafts. Public tracks, partial rollouts and review submission are not supported. `--groups` selects TestFlight internal groups. These uploads do not require a finished marketing listing; `hooks.beforeUpload` can add app readiness checks. `store.hooks.afterBuildUpload` (argv hooks, project root, `{platform}` substituted) runs once the internal lane has succeeded, and only then: not for listings, not for a failed upload, and not when `commit:false` or `validate:true` is passed through `store run`. It is the place for project-owned follow-ups such as committing the bumped version files; `rds` itself never touches Git. `hooks.beforeUpload` runs before every upload as before.
- `pull` downloads metadata into `fastlane/downloaded`, not the source listing.
- `doctor` verifies authentication and the app/tracks/editable version.
- `verify [--platform android|ios|all] [--scope text|media|all] [--version-code N]`: read-only comparison of the local listing files with the draft in each store, so you can tell whether an upload is needed. Defaults to every configured store (`all`) and all content. Android compares title, short/full description and video per language plus every graphic by SHA-256 (the Play edit is always aborted). The `text` scope also compares the Play release notes: every language that has a non-empty `<locale>/changelogs/<versionCode>.txt` is compared with the notes of each track release (production, internal, ...) that contains that version code. The version code is `--version-code`, else the one derived from the package version as in `changelog`; when the build is on no track yet this is reported without failing, and a language missing from the release is a difference. iOS compares the editable version's description, keywords, promotional text, What's New and support/marketing URLs, the name, subtitle and privacy URL, and every screenshot and preview by MD5, and lists media still processing. Only items that have a non-empty local file are compared, and What's New is skipped on an app's first version, as in the upload. It prints a per-store summary plus each difference and exits non-zero on any difference, missing locale or extra store media, so it can serve as a `production.verify` step. It never uploads or submits.
- `run -- lanes` or `run -- <platform> <shared-lane> [key:value ...]`: controlled access to shared lanes only. `confirm:true` is rejected with `--non-interactive`. Cannot skip checks, commit, run arbitrary actions, or submit for review. TestFlight has no validation-only upload; use dry-run.

### Microsoft Store

`--platform msstore` drives the Microsoft Store (Partner Center) for a packaged (MSIX) app that already exists and was published once, through Microsoft's `msstore` CLI. It is named after the CLI, not after Windows: it is the Store listing, not an `.exe` build. The listing lives in the same layout as Google Play and the App Store: `<store.root>/fastlane/metadata/msstore/<language>/` holds one `.txt` per field (`title`, `description`, `short_description`, `release_notes`, `features` with one feature per line, `keywords` separated by commas) and `<store.root>/fastlane/metadata/msstore/notes_for_certification.txt` holds the notes for the certification testers. The language folder is the Store's lower case code (`en-us`, `pt-br`, `ja-jp`): `msstore` in a `store.locales` entry, else the App Store code in lower case (a bare language such as `it` becomes `it-it`, `zh-Hans` becomes `zh-cn`). Screenshots are raw captures of the app (never designs) at `<store.root>/artwork/msstore/<language>/screenshot-NN.png`: `media capture`, then `media render --platform msstore` copies them untouched. The Store takes 1 to 10 PNG screenshots of 1366×768 up to 3840×2160 and at most 50 MB each.

`rds` never signs in for you and never runs `msstore reconfigure`: the CLI keeps its own configuration (see [Store account access](configuration.md#store-account-access)), and every command here only uses it. `msstore` is run with its human output on stderr, no terminal and, for JSON it must read, through stdin, so listing text never appears in a process list or a log. Set `STORE_MSSTORE` to name another executable.

Local commands work without the CLI: `scaffold --platform msstore`, `check --platform msstore` (limits the Partner Center documents: description 10,000 characters, short description 1,000 with a warning past 270, What's new 1,500, at most 20 features of 200 characters; search terms and the title are only checked for empty and duplicate entries, because no limit is documented), `changelog --platform msstore` and `export --platform msstore`. `--platform all` includes the Store only when `store.msstoreId` is set.

- `doctor --platform msstore`: runs `msstore apps get`, which proves the CLI is configured and this account manages the app, and says whether the app was ever published. A failure tells you to run `msstore reconfigure` yourself, and `manual` prints the exact command line with its Entra and Partner Center prerequisites.
- `preflight --platform msstore [--bump patch|minor|major]`: `doctor` plus the version rule. The package version becomes `major.minor.patch.0` (the Store reserves the fourth part, and the first cannot be 0); it must not be lower than the newest package of the pending or last submission, and an equal one is warned about.
- `package --platform msstore` (the `pwa` route): `msstore init <store.msstorePwa.url> --output <dir> --appId <id> [--publisherDisplayName <name>] --version <project version>.0` has PWABuilder package the deployed web app with the identity of the Partner Center app. rds owns `store.msstorePwa.output` (default `release/msstore-pwa`): msstore writes its zip, the folder it unpacks to and `pwaAppInfo.json` below it, and the `.msixbundle` (else `.msix`) inside, never the `.sideload.msix` or the classic `.appxbundle`, is copied to `<output>/package`, where the default `store.msstorePackage` finds it, and checked against the project version and `store.msstoreIdentity` at once. It needs a signed-in `msstore` (the app is looked up through the Store API; rds never signs in), a public HTTPS site that is already deployed with its current manifest, and network access to PWABuilder; it uploads nothing. Zero or several candidate packages are an error.
- `archive --platform msstore [--artifact <file>]`: builds nothing. It takes `--artifact`, else `store.msstorePackage`, else the default of `store.msstoreRoute` (`electron-appx`, the default: `*.appx` in the electron output folder, `release/desktop` unless configured; `electron-msix`: `*.msix` there; `pwa`: `<output>/package/*`). `{env}` and `{version}` expand, one `*` in the last segment must match exactly one file, and build records (`*.rds.json`) are ignored. It requires `.msix`, `.msixbundle`, `.msixupload` or `.appx` (`msstore` accepts nothing else), reads the identity and version of a `.msix`, `.appx` or bundle, compares them with `store.msstoreIdentity` and the project version, and records the build (see Build records). `store` never renames or converts a package; `electron build --format msix` does the one rename.
- `upload-build --platform msstore [--artifact <file>] [--flight <id>] [--rollout <0-100>]`: `msstore publish <file> --appId <id> --noCommit` for a `.msix`, `.msixbundle` or `.msixupload`; for an `.appx`, which msstore refuses as a file, `msstore publish <electron root> --inputDirectory <the .appx folder> --appId <id> --noCommit`, msstore's Electron project route (it needs `electron`, runs `npm install` in the electron root while it detects the project, and uploads every `.appx` of the folder, so any other one there is an error: build with `--clean`). It stages the package as the pending submission (or flight submission) and stops. It uploads only a package whose build record matches. `msstore` discards a pending draft when the app also has a published submission, so run `upload-listing` after it, never before.
- `upload-listing --platform msstore`: reads the current submission, puts the non-empty local fields into it (an empty file never blanks the Store; images the Store holds stay as they are) and sends it back with `msstore submission updateMetadata`, only when something differs. Strict checks run first. Screenshots, logos and other images cannot be uploaded by the CLI: `--only` accepts `text` only.
- `verify --platform msstore [--scope text|media|all]`: read-only. Compares the local text with the submission and the number of local screenshots with the ones the Store holds per language, and fails on any difference.
- `pull --platform msstore`: writes the Store's text to `fastlane/downloaded/msstore`, not over the source listing.
- `submit [--flight <id>] [--wait [--timeout <minutes>]] [--yes]`: commits the pending submission for certification and publication (`msstore submission publish`, or the flight's). Without `--flight` it publishes to everyone, so it needs `--yes` (or an answer under `--interactive`) and the production guard. `--wait` polls until the Store reports the result; otherwise the status is printed.
- `rollout [--percent <0-100> | --halt | --finalize] [--yes]`: reads the gradual rollout of the public submission, or changes it. `--percent` and `--finalize` need `--yes`; `--halt` does not.
- `install-help`: prints how to install the `msstore` CLI on Windows (`winget`), macOS (Homebrew) and Linux (release archive), this computer's system first, the next steps and whether `msstore` runs here. It installs nothing and needs no `store.msstoreId`.
- `manual [--detect] [--flight <id>] [--mark <id,...>] [--unmark <id,...>] [--json] [--check]`: lists the steps rds cannot do. `--detect` asks Partner Center read-only whether it can see them done (the CLI is reachable, the app exists, a first submission was published, the price is free, the category is set, screenshots exist, a flight exists); the steps it cannot see (name reservation details, age rating, privacy URL and support contact, flight groups) stay open until you `--mark` them in `<store.root>/msstore-manual.json` (dates only; no identifiers). `--check` exits non-zero while a required step is open. The steps are `partner-center-access`, `reserve-name`, `package-identity`, `first-submission`, `age-rating`, `pricing-availability`, `category`, `properties` (optional), `screenshots`, `store-logos` (optional) and `flight-group` (optional).

What `msstore` cannot do, and rds therefore does not: create the app or reserve its name, make the first submission, set the age rating, privacy policy URL, website or support contact (the submission API ignores them), change prices (only free products can be updated), upload images, and sign or identify the package (electron-builder's `appx` target takes `appx.identityName` and `appx.publisher` from the builder configuration, which must carry the identity reserved in Partner Center; `electron build --format msix` runs that target and renames the `.appx` files it wrote to `.msix`, and `store archive` refuses a package whose identity differs from `store.msstoreIdentity`). A submission that was edited in the Partner Center web UI can no longer be committed through the API (the Store answers 409); do those edits there and submit there too.

A release target of kind `msstore` chains these commands: `submit: 'draft'` (default) stops with a draft submission, `submit: 'commit'` submits it, to a package `flight` or, with the target's `acknowledge`, to everyone, optionally with a `rollout` percentage. See [Releases](#releases).

Set `STORE_RUBY` if Ruby >=3.3 isn't on PATH. macOS Homebrew installations are discovered. Bundler must already be installed. rds checks/installs the shipped locked gems under `.rds/gems` and generates only a one-line local import shim. Use `--dry-run` to preview; it is not a store-side validation API.

## Store media

`media` makes, previews, checks and renders every store image from base designs you own. Configure `media` (see [Store media](configuration.md#store-media)); everything lives below `media.root` (default `media`): `base/` designs, `shared/` kit, `copy/<lang>.json` words, `captures/<lang>/` app screens, `review/` contact sheets. Final images go to the store tree when `store` is configured (`<store.root>/fastlane/...` for Google Play and App Store, `<store.root>/artwork/<platform>/...` for images uploaded by hand) and to `<media.root>/out` otherwise. The workflow is `scaffold`, then `view` while you design, `capture` when screens change, `render`, `check`, `sheet`, and finally the existing `store upload-listing`.

The built-in catalog covers Google Play (`android.icon`, `featureGraphic`, `phone`, `tablet7`, `tablet10`, `wear`), the App Store (`ios.iphone`, `ipad`, `watch`), the Mac App Store (`mac.screenshots`) and the Microsoft Store (`msstore.screenshots`, `tile`, `boxArt`, `poster`, `superHero`; named `windows.*` up to 0.17, and the old names are now refused with a message that gives the new one). Sizes and limits come from the stores' published specifications and, for Google Play and the App Store, from the table `store check` uses. `media.platforms` chooses catalogs (default android and ios), `media.assets` and `media.exclude` narrow them, `media.sizes` picks another accepted size, and `media.custom` adds images the catalog lacks (a site link preview, a promo banner). Google Play and App Store images are uploaded by the store lanes; the Mac and Microsoft Store images are written for a manual upload in App Store Connect and Partner Center.

A design is an HTML page at `base/<asset id>.html` (or another path in `media.designs`), or a `.png`/`.svg`/`.jpg`/`.webp` master that rds resizes. A page receives `?lang=<app code>&asset=<id>&width=&height=`, and every `[data-slide]` element on it becomes one image of the set (the whole page when it has none). A page that sets `<body data-ready="0">` and later `data-ready="1"` tells rds when it is finished; any other page is ready once it, its fonts and its images have loaded. Every media server also offers `/_rds/devices.css`, device frames for app screens (`<div class="rds-device" data-device="iphone|android|tablet|watch|watch-round" style="--device-width: 900px"><img class="rds-screen" src="…"></div>`, optionally with `<span class="rds-status" data-time="9:41"></span>` for a status bar): pure CSS that loads nothing, sized by `--device-width`, and part of the render fingerprint. Pages are rendered by headless Chromium through the project's own Playwright (`npm install --save-dev playwright`, `npx playwright install chromium`); rds bundles no browser.

Microsoft Store screenshots must be screenshots of the app itself, so `msstore.screenshots` never has a design: `media.scenes` lists captures that are copied untouched (no frames, text, padding or scaling) and refused when their size is outside the Store's range. Assets for which a store allows both can opt into captures with `media.sources`.

- `list [--platform p] [--assets a,b]`: the enabled assets, their sizes, counts, origin and how many files are rendered.
- `scaffold [--platform p] [--assets a,b] [--force]`: writes the shared kit, the default language's `copy/<lang>.json`, a blank correctly sized design for every design-sourced asset, and a documented `media.capture.module` skeleton. Nothing existing is overwritten without `--force`.
- `view [--port n] [--locales a,b]`: serves a local viewer on `127.0.0.1` (default port 5177, `media.viewer.port`) and prints its address. Choose an asset and a language, see the live design with the store's keep-clear guides, the exact final images, and a store listing mock (Google Play, App Store, Mac App Store, Microsoft Store) built from those renders and the listing text found under the store tree, and *Languages*: the asset's final images in every language at once, one row per language with the whole set side by side (the default language first, rendering one language after another). Every slide of a design and every final image is its own tile, so only the page scrolls: a header control zooms the whole view (relative to the size that fits the window; the listing mock relative to its own size, Ctrl + wheel outside an image does the same), and each tile has its own zoom under it (−, level, +, Reset), Ctrl + wheel over it zooms around the pointer, dragging pans and double-click resets. It refreshes when a file under `media.root` or `media.serve` changes and writes nothing.
- `capture [--locales a,b] [--scenes a,b]`: runs `media.capture.module` for every scene and language in its own browser context and writes `captures/<lang>/<scene>.png`. The module is project code, so it can mock the network, seed storage and drive the app; rds only supplies the browser and takes the picture. `baseUrl` must be a local address unless `capture.allowRemote` is true.
- `render [--platform p] [--assets a,b] [--locales a,b] [--force] [--check]`: renders every selected asset and language, applies the store's rules (exact size, no transparency where forbidden, file size limit, image count, ordered two-digit names), writes the files and removes numbered files left from an earlier, longer set. Work is incremental: a set is skipped while the content of its inputs (everything under `media.root` and `media.serve`, that language's copy and captures, the asset's settings and the rds version) is unchanged and its files exist; `--force` renders anyway. `--check` renders nothing and exits non-zero when any set is stale, for CI. All problems are reported together, and a set that breaks a rule is never written. Assets set once (the Play icon, text-free Microsoft Store art) are produced for the default language only.
- `check [--platform p] [--assets a,b] [--locales a,b] [--strict] [--all-locales]`: verifies finished images against the specifications (count, size, format, file size, transparency, mixed sizes) and compares each `copy/<lang>.json` with the default language's keys. Only the default language must be complete, because both stores show its images where a language has none; `--all-locales` requires every language, and `--strict` fails on anything still missing.
- `sheet [--platform p] [--assets a,b] [--locales a,b]`: one contact sheet per language, `review/<lang>.png`, with a row per asset.

`media.hooks.beforeRender` and `afterRender` run argv hooks around a render that has work to do. `media.clock` fixes the page's date and time, `media.offline` blocks every request except to rds's own local server, and `media.jobs` (default 2) sets how many sets render at once. The server behind `view` and `render` serves only `media.root` and the directories in `media.serve`, answers GET and HEAD only, and refuses requests whose Host is not its own loopback address. Preview video checks stay in `store check`; uploading stays in `store upload-listing`.

## VS Code and browser extensions

`vscode: { root?, prepare?, output?, noDependencies? }`: `package` builds one VSIX (default `{name}-{version}.vsix` in the extension root; `output` and `--output` accept `{name}` and `{version}` from the manifest, for example `.vsix/{name}-{version}.vsix` to keep every build in one ignored folder, and the folder is created); `publish --registry marketplace|openvsx|all` publishes that exact file. `publish --artifact <vsix>` publishes an already packaged file without building or bumping. `--bump` explicitly changes the version first, with the same npm lockfile behavior described under [Capacitor](#capacitor). Registry defaults to both. If anything fails after `--bump`, `package.json` and the npm lockfiles that were changed are restored byte for byte, with two exceptions: once a registry has accepted the version, and when a failed publish call leaves it unknown (the registry cannot be asked), the bump is kept, because going back would make a re-run fail with "already published". The message says to publish what is missing without `--bump`. A Marketplace version still being validated may not be listed yet; if the next publish then says it exists, bump again. Leave compilation/tests local and supply `prepare` argv commands if needed. Keep `vscode:prepublish` pointing to compilation, **not** `rds vscode package`, to avoid VSCE lifecycle recursion. Provide `VSCE_PAT` / `OVSX_PAT` via environment. Both commands accept `--yes` to accept the packaging warnings `vsce` asks about; see [non-interactive runs](#non-interactive-and-interactive-runs). Note that `vsce` answers those warnings "yes" by itself whenever its output is piped or redirected and neither mode flag is given.

`browser: { root?, directory, output, prepare? }`: `browser package` checks the manifest and archives its built directory as a ZIP. Symlinks, an output inside the input tree, and inputs exceeding 256 MiB are rejected. It neither signs CRX files nor uploads to a browser store.

## Electron

`electron: { root?, artifactName?, url?, start?, assets?, output?, builderConfig?, prepare?, notaryProfile? }`. Assets use the same image output shape as Capacitor's web outputs, plus `assets.ico` / `assets.icns` output paths for genuine multi-resolution Windows/macOS containers. `assets.windowsCornerRadius` optionally rounds ICO artwork (0–0.5). AppX tile composition remains an app-owned recipe. `prepare` contains the actual frontend build prerequisites.

- `dev` owns a local frontend server, waits for it, launches Electron, and stops its server when the app exits. `start` defaults to Vite; `url` must be loopback.
- `clean`: cleans only `electron.output` (default `release/desktop`), then recreates its ownership marker. An existing unmarked directory is rejected, including in dry-run. Never mark or delete old output automatically to bypass this check; an operator must choose a fresh output or handle legacy files.
- `build --platform mac|windows|linux --arch arm64|x64|all --format <format>` runs electron-builder with `--publish never`. `electron.artifactName` is an electron-builder name template (`${version}`, `${ext}`, `${arch}`) passed as `--config.artifactName`; as a map `{ arm64: '…-Apple-Silicon.${ext}', x64: '…-Intel.${ext}' }` it names each architecture, and `--arch all` then runs electron-builder once per architecture. Keyed by platform (`{ mac: { arm64: '…', x64: '…' } }`, also `windows` and `linux`) the names apply to that platform's builds only. The name applies to every format of the platform: a target section of the electron-builder config (`mas.artifactName`, `nsis.artifactName`, …) takes precedence over it. `--unsigned` explicitly disables identity discovery. `--clean` only cleans a rds-owned output directory.
- `notarize --artifact <file> [--staple <path>] [--profile <keychain-profile>] [--preflight]`: uses macOS notarytool, waits, then staples and validates. The profile comes from `--profile`, then `APPLE_NOTARY_PROFILE`, then `electron.notaryProfile`; Apple ID passwords are never accepted. A DMG or PKG is stapled itself. A ZIP cannot be stapled, so `--staple` names the contained `.app` (stapling a DMG or PKG other than the artifact also works). The staple target is resolved before submission, so a typo cannot waste a notarization. `--artifact` and `--staple` may use one `*` wildcard in the last path segment, which must match exactly one item (for example `release/desktop/*-mac-Intel.zip`). A full ZIP-then-DMG release is two invocations: the ZIP with `--staple` for the app, then the DMG.
- `check-signing-identity [--identity <name>]`: optional macOS preflight before a signed build. Takes the certificate name from `--identity`, else `CSC_NAME`, without the `Developer ID Application:` prefix (for example `Example Company (TEAMID1234)`), and fails unless `security find-identity -v -p codesigning` lists exactly that valid identity. It signs nothing, does not print the keychain's identities, and is separate from `notarize --preflight`, which checks notarization credentials. It does not apply when the certificate is supplied to electron-builder as a file (`CSC_LINK`), and it covers Developer ID only, not Mac App Store certificates.

`electron assets` also accepts `assets.copies` as described under [Assets](#assets), relative to `electron.root`; a copy may take a generated `ico` or `icns` as its input.

## Swift

`swift: { root?, executable, plist, entitlements, resources?, output?, identity?, icon?, iconOutput? }`. All operations require macOS, except dry-run.

- `icons`: PNG → iconset → ICNS using iconutil, without app-specific web copying.
- `bundle`: SwiftPM release product → `.app` layout → explicit entitlements → signing → codesign verification. Identity defaults to local ad-hoc `-`, not a distribution signature. `--open` launches the actual bundle, not `swift run`. Regenerate Store/direct source trees locally before bundling. Existing output directories must have been created by rds before rds will replace them.

## Cloudflare

`cloudflare.targets` maps names to `{ kind: 'worker'|'pages', root?, config?, directory?, projectName?, prepare?, secretsFile?, secretNames?, secretsModule?, commitDirty?, zoneId?, wwwRedirect?, redirectRef?, d1Database? }`.

Select `--target` when more than one exists. **An environment is required** (pass `--env`, or set the top-level `defaultEnvironment` for a project with only one) unless the project configures no environments at all, in which case the neutral `default` is used (see [single-environment projects](configuration.md#single-environment-projects)). Worker `config` and Pages `directory` are target-root-relative. Preparation hooks run in config root. Secrets files are **config-root-relative**.

- `deploy-worker`: explicit Wrangler config + environment; `--yes` and `--non-interactive` as described under [non-interactive runs](#non-interactive-and-interactive-runs) (`--strict` needs a Wrangler that supports it). The environment is passed to Wrangler as `--env`; set the target's `wranglerEnv` to another name, or to `false` when the Worker only has top-level configuration.
- `deploy-pages`: built directory + project name + branch; branch is the target's `branch`, else `main` for production, else the environment name. `commitDirty: true` adds `--commit-dirty=true` so Wrangler deploys from a working tree with uncommitted changes without its warning; the default leaves Wrangler's behavior unchanged.
- `migrate-d1`: `wrangler d1 migrations apply <d1Database> --remote` with the Worker target's explicit config and environment (`--env`, `wranglerEnv`), behind the same production guard and `prepare` hooks as `deploy-worker`. `d1Database` is the database name. Wrangler asks for confirmation in a terminal; `--yes` answers it, and is required when nobody can.
- `d1-status`: lists migration files not recorded in the selected remote database. Uses the same target, Wrangler config and environment resolution as `migrate-d1`, but requires an explicit `database_id` on the matching binding. Reads only the schema and migration table; it does not initialize the table, apply SQL files, or run hooks. If the table is absent, every matching local file is pending.
- `migrate-d1 --local`, `seed-d1`, `types`, `check-worker` and `backup-d1` are the Worker commands that need no `--yes` and no production approval; see [local D1, types and bundle checks](#local-d1-types-and-bundle-checks).
- `status [--branch <name>]`: shows the active Worker deployment and its version percentages, or the canonical production deployment / newest successful preview for the exact Pages branch. The optional branch override is only for Pages. Status makes no updates and does not run hooks.
- `promote --version-id <uuid> --yes`: sends 100% of the selected Worker's traffic to an existing version without building or uploading it. `rollback --version-id <uuid> --yes` does the same for a version that served traffic in that Worker's recent deployment history. For Pages, use `rollback --deployment-id <uuid> --yes` on the configured production branch; preview deployments cannot be rolled back or promoted. See [release inspection and control](hosting.md#release-inspection-and-control) for guards and prerequisites.
- `setup-pages`: creates the Direct Upload project and its custom domains (needs `--yes`). With `zoneId` it also keeps a proxied CNAME from each domain to `<projectName>.pages.dev`: a missing record is created, an unproxied one is made proxied, and a record that points anywhere else fails the command instead of being re-pointed. `wwwRedirect: true` (requires `zoneId` and exactly one domain, which must be the zone apex or the step is skipped) additionally keeps a proxied `www` CNAME to the apex and a Single Redirect rule identified by `redirectRef` (default `rds_www_redirect`): 301, path and query kept. Other redirect rules in the zone are never changed. A pre-existing `www` record that is not exactly that CNAME fails the command.
- `setup-r2`: for a target with `kind: 'r2'` (needs `--yes`; protected environments need `--allow-production`). Steps, in order, each printing one `[rds]` line: (1) the bucket is read and created with its `locationHint` only when missing; an existing bucket in another location or jurisdiction gets a warning and is never recreated. `jurisdiction` is sent as the `cf-r2-jurisdiction` header on every bucket request. (2) With `cors`, the remote rules are read and replaced by the configured set only when they differ (rule order, remote rule ids and header-name case are ignored). `http://localhost[:port]` origins are refused outside the `development` environment. (3) With `lifecycle`, the same for lifecycle rules; days become `Age` conditions in seconds. A replacement removes every rule that is not configured, including Cloudflare's default multipart abort rule, and `lifecycle: []` removes them all. (4) With `credentials`, and only when the file holds neither `R2_ACCESS_KEY_ID` nor `R2_SECRET_ACCESS_KEY`: an account API token named `tokenName` is created with the permission group "Workers R2 Storage Bucket Item Write" (or "... Read" for `access: 'read'`) on that one bucket, and `R2_ACCESS_KEY_ID` (the token id), `R2_SECRET_ACCESS_KEY` (the SHA-256 hex of the token value) and `R2_TOKEN_ID` are appended to the file, which is then mode 0600. A file with only part of these keys fails. Existing keys are never replaced: to rotate, delete the token in the dashboard, remove the three lines and run again. The credentials file must stay inside the project and must be Git-ignored and untracked (checked before any provider request; when Git or a repository is not available the check is skipped with a warning). When the provisioning token may not create tokens (HTTP 403), the command fails with the manual steps and writes nothing. `--dry-run` prints the plan and makes no provider request.
- `setup-zone [--update-records] [--prune]` (also manages `wafCustomRules` and `rateLimitRules`, see [configuration](configuration.md#cloudflare-zone-rules)): for a target with `kind: 'zone'` (needs `--yes`; protected environments need `--allow-production`; `--dry-run` prints the intended changes without any request). It reads the zone, plans every change, and only then writes, in this order: DNS records, the rules of each phase (`cacheRules` in `http_request_cache_settings`, `redirectRules` in `http_request_dynamic_redirect`, `headerRules` in `http_response_headers_transform`), then zone settings. Records: a missing record is created; an existing record of the same type and name whose content or proxying differs is reported and the command fails before changing anything, unless `--update-records` is given (then it is updated); a record that cannot coexist with another type at the same name (a CNAME) is a failure; records are never deleted. Rules: only rules whose `ref` is configured are created (appended after the existing rules) or updated in place when they differ; every other rule keeps its place and content. `--prune` also deletes rules whose `ref` starts with `rds_` and is no longer configured (it reads every phase, even one with nothing configured); without it they are reported and kept. Settings are patched only when the current value differs. A second run with no changes makes only reads.
- `zone-status`: read-only. Prints every record, rule and setting as current or different and fails when anything differs, so it can gate CI. Needs no `--yes`.
- `push-secrets [--secrets-file <path>] [--group <name>]`: reads the secrets file, optionally applies the project's own rules, checks an explicit name allowlist and sends JSON on stdin to `wrangler secret bulk`. Other variables cannot be uploaded. Because the values arrive on stdin, Wrangler cannot ask here: without `--non-interactive` or `--interactive` it creates a missing Worker without asking. With either, `rds` first runs `wrangler secret list` and, if that fails for any reason, stops (or asks) unless `--yes` is given. The order is: production guard, read and parse the file, `secretsModule`, then the `prepare` hooks, then the upload, so a rejected file causes no side effects. `--secrets-file` replaces `secretsFile` for one run and must stay inside the project.

  The file is `.json` (an object) or NAME=value lines read **strictly**: a line that is not `NAME=value`, a repeated name and an unterminated quoted value are errors (naming the line or variable, never a value); names are upper-case letters, digits and underscore; a value may be quoted with `"`, `'` or a backtick and then continues over lines until one ends with that quote; `
` becomes a newline; an unquoted value ends at the first `#`, as in Node's own dotenv parser. `parseSecretEnv` is exported from the package and from `reusable-dev-scripts/secret-env` so project scripts read the same file the same way.

  `secretGroups: { core: ['A', 'B'], stripe: ['C'] }` gives a target named subsets, so one target serves a project that enables providers one at a time: `--group <name>` uploads exactly that subset (an unknown name lists the target's groups; without `--group` a target with groups needs `secretNames` or a choice), and the project module receives `group`. Without `secretGroups` nothing changes.

  `secretsModule` names a project module (config-root-relative) that holds the rules rds cannot know. It exports `secrets({ environment, target, file, root, values })`, where `values` is the parsed file (a frozen copy) and `file` its absolute path. It throws to stop the upload (the message must not contain a value) and returns the values to upload: the input plus anything the project derives or overrides, for example a credential read from another reviewed file. Only names in `secretNames` are sent; every one must be present and non-empty. Typical rules: the file must declare which environment it belongs to, a development file is refused, strength and uniqueness checks, cross-environment reuse, and validity checks such as a PEM parse. A dry-run reads no file and loads no module.

### Local D1, types and bundle checks

These Worker commands use the same target, Wrangler config, `prepare` hooks and consumer-local Wrangler as `deploy-worker`, but they only change local state, only check the build, or only read the remote database. They run no `production.verify` hooks, need no `--allow-production` and no `--yes`, and pass no provider credentials except where a remote read needs them.

- `migrate-d1 --local`: `wrangler d1 migrations apply <d1Database> --local`. Without `--local` the command is the guarded remote migration described above.
- `seed-d1`: `wrangler d1 execute <d1Database> --local --file <d1Seed>`. `d1Seed` is a target-root-relative SQL file that must exist and stay inside the project. The command always passes `--local`, so it cannot write to the remote database; seeding a remote database stays a deliberate, project-owned step.
- `types [--check]`: `wrangler types [<typesFile>]`, or with `--check` verifies that file is current without writing. `typesFile` is target-root-relative and optional (Wrangler's default file name). The command needs no environment: without `--env` it uses the target's base settings and Wrangler's top-level configuration, with no Wrangler `--env`, because Wrangler generates different types per environment and a file generated one way fails `--check` the other way. Pass `--env` only when the types file is made for one environment. Wrangler writes the whole command into the header of the file, so rds passes `--config` only when the config is not one of Wrangler's default names (`wrangler.jsonc`, `wrangler.json`, `wrangler.toml`), and then relative to the target root: the header never holds a path of the machine that generated it.
- `check-worker`: `wrangler deploy --dry-run` for the selected environment. It builds and validates the bundle and uploads nothing; it is not a substitute for a staging deployment. Optional `--output <project-relative-directory>` passes a contained `--outdir` to Wrangler for local inspection; leave it unset for the usual temporary output.
- `backup-d1 --output <file>`: `wrangler d1 export <d1Database> --remote --output <file>`. The output must be inside the project and must not exist unless `--force` is given; its directory is created. `{timestamp}` in the path becomes the current UTC time in a file-name-safe form (for example `backup.{timestamp}.sql`), so each backup gets its own file. It needs provider credentials like `d1-status` does and only reads the remote database, so protected environments need no `--allow-production`. The file contains the database's content: keep it out of Git and shared folders.

Bunny.net has no command family: `reusable-dev-scripts/bunny` exports the mechanics (API client, edge script bundling, verified script deployment, DNS-only CNAME) for a project script that owns the zone, rule and check policy. See [verifying a published Bunny script](hosting.md#verifying-a-published-bunny-script).

No infrastructure provisioning, database wiping, app configuration generation or account inference is performed. Preserve existing security/header/domain policy in the consuming project.

## Local development

These families cover the mechanics most projects rewrite for local work. They hold no application policy: commands, endpoints, defaults and validation rules come from your configuration or your own module.

### Tool resolution

Commands and hooks resolve `pnpm` through the running pnpm when rds was started by it, so `rds exec -- pnpm …` and `dev.processes` work on Windows without a `.cmd` shim. `rds` resolves to the installed toolkit's own CLI, which allows a hook such as `['rds', 'env', 'check', '--env', '{env}']`. On Windows a bare command name is looked up on `PATH` as `.exe`, `.cmd` or `.bat` the way a shell would, and batch files keep the existing argument checks.

### Preparing the local system

`rds prepare --profile <name>`

When rds itself is a source checkout (a `link:` dependency or a clone, recognised by its `tsconfig.json`) whose `dist/` is older than `src/`, a live command first runs `npm run build` there and then runs the command again, printing a line on stderr. Dry-run, help and version only warn; they never rebuild. If the build fails the stale build runs after a warning. `RDS_AUTO_BUILD=0` disables the rebuild, `RDS_STALE_BUILD_CHECK=0` also the warning; an installed npm package is never checked.

`prepare: { steps: { <name>: { command, root?, environment?, label?, inputs?, creates?, verbose? } }, profiles: { <name>: [step | [step, step], …] } }`. A profile lists step names; they run in order, and the steps of a nested array run at the same time. The first failure stops the profile and is the command's result. Every `command` is an argv array, run in the config root (or `root` inside it) with `{env}` and `{root}` expanded in the command, `inputs`, `creates` and `environment` values. This is the same trust level as `dev.processes`: the commands are the project's own and are not checked by rds. A protected environment needs `--allow-production` and passes the production verification hooks. Use it to bring generated files, services, databases and builds up to date before a command that needs them, so none of them depends on remembering a separate command.

Output of a step is hidden unless the step fails (then it is printed) or has `verbose: true`; each step logs one line when it finishes with its duration. A step with `inputs` or `creates` is skipped when every `creates` path exists and the content of the `inputs` is what the last successful run saw (a fingerprint of the files and the command, kept per environment in `.rds/state/`). An `inputs` entry names a path inside the config root: a file, a directory (files below it, skipping links, `node_modules` and `.git`), or a path where a segment contains `*`, which matches within that one segment (`apps/*/package.json`). An explicit input or wildcard match that resolves outside the config root is refused. Missing paths count as empty. `creates` alone skips the step while its output exists. A failed step writes no fingerprint, so it runs again. Dry-run plans every step without checking or writing fingerprints. The same fingerprint containment and dry-run rules apply to `expo prebuild --if-changed`.

### Dev processes

`rds dev start [--skip-prepare]`

`dev: { root?, processes: [{ name, command, root?, environment?, optional? }], prepare? }`. When `dev.prepare` names a [prepare profile](#preparing-the-local-system), `dev start` and `dev tabs` run it first (`--skip-prepare` skips it), so the processes never start from an outdated system. Every process starts at once with an argv `command`, run in `dev.root` (or the process `root` inside it), and its output is printed line by line with a colored `[name]` prefix. `environment` accepts the same `{env}` / `{root}` placeholders as other environment mappings, and `FORCE_COLOR=1` is set so tools keep their colors in a pipe.

The first process to end ends the session: the others receive SIGTERM and the result is the first process's result. Ctrl+C is a normal stop and exits 0. Dry-run lists the processes without starting them. Names must be unique. Add `--env` to select the value of `{env}`.

An entry with `optional: true` is skipped unless `--with name[,name]` names it; an unknown or non-optional name is an error.

`rds dev tabs` opens each selected process in its own terminal tab and returns instead of supervising them: `{env}`/`{root}` substitution, working directories, environment values and `--with` work as for `dev start`. Each tab runs a shell line built from the argv (every argument quoted individually) and keeps the shell open when the process ends. Windows needs Windows Terminal (`wt`) and uses Git Bash when installed, otherwise PowerShell; macOS drives Terminal.app (it needs automation permission); Linux uses the first of gnome-terminal, konsole, xfce4-terminal (tabs), then x-terminal-emulator or xterm (one window per process). The launched processes are not stopped by rds. Dry-run plans the launch without opening anything.

### Waiting for a service

`rds wait tcp [--target <name>] [--timeout <seconds>]`

`wait: { targets: { <name>: { host?, port?, url?, variable?, envFile?, timeout?, hint?, start? } } }`. `start` is an argv command that `wait tcp` runs when the target is loopback (`localhost`, an IPv4 address in `127.0.0.0/8`, or `::1`) and nothing answers yet, for example `['docker', 'compose', 'up', '-d', '--wait', 'mysql']`; it must be safe to run when the service is already up. Starting in a protected environment requires `--allow-production` and runs the configured production verification first. A target on any other host is never started, and a local server that already answers is left alone. It does not apply to `wait http`. A target is a `host` and `port`, a `url`, or a `variable` holding a URL, read from the process environment first and then from `envFile` (dotenv, relative to the config root). The port falls back to the scheme default for HTTP, MySQL, PostgreSQL, Redis, MongoDB and AMQP. `--target` is optional when there is a single target. The default timeout is 90 seconds, retried every second.

Only the host and port are printed, never the URL or its credentials. `hint` is appended to the failure message. Dry-run does not connect.

`rds wait http [--target <name>] [--timeout <seconds>]`

A target `url` (or the URL read from `variable`) may contain `{lan-address}`, which is replaced by this machine's [LAN address](#local-network-address): useful to prove that the port a phone will use is reachable from the network and not only from `localhost`.

Uses a configured `url` or `variable` with optional `envFile` (same precedence as TCP), not a bare host and port. Sends GET, expects the exact `status` (default 200), and optionally checks an exact response-header value with `marker: { header: 'x-release', value: '2026-01' }`. Set the header in the application you want to check; the command does not interpret the body. It uses the first response without following redirects, always verifies HTTPS certificates, and rejects URL userinfo and fragments. URL contents, headers, response bodies and marker values are not printed. Each attempt is limited to five seconds within the overall timeout (default 90 seconds), with up to a second between attempts. Dry-run neither reads the URL variable/file nor makes a request.

### Local network address

A phone on the same Wi-Fi reaches a service on your computer through the computer's private IPv4 address, never `localhost`. `rds net address` prints it, and `{lan-address}` stands for it in `expo.environment` and `capacitor.environment` values (so the app config can learn it) and in `wait` target URLs. The value is looked up when a command runs and only when a value contains the token, so nothing machine-specific is committed. Without a network connection the token becomes an empty string in an environment value and fails the wait target.

Detection prefers real adapters over WSL, Hyper-V, Docker, VirtualBox, VMware and VPN adapters (by name and by MAC prefix), then Wi-Fi and Ethernet names, then `192.168.x.x` before `10.x.x.x` before `172.16-31.x.x` (Docker's default range). Virtual adapters are used only when nothing else exists. Link-local and carrier-grade NAT (`100.64.0.0/10`, VPN overlays) addresses are never chosen. Set `RDS_LAN_ADDRESS` to an IPv4 address to override detection on a machine whose adapters cannot be told apart. `capacitor live --host auto` uses the same detection.

The computer's firewall must still allow the port; rds cannot change that. A `wait http` target on `http://{lan-address}:<port>/...` is a quick check that the port is open to the network.

### Environment files

`rds env template|validate|generate|check --env <name>` (`--env` may be omitted when `defaultEnvironment` is configured)

`env: { module, directory?, environments?, autoCreate?, hints?, allowExternalFiles? }`. Each environment has an editable, uncommitted file at `<directory>/<name>.json5` (default `.gitignored/environments`; comments and trailing commas are allowed) and one or more generated files. `--env` is mandatory and must be one of `environments` (default `development`, `staging`, `production`).

The project owns policy in the module named by `module`, an ES module relative to the config root:

```js
import { randomSecret } from 'reusable-dev-scripts'

export const defaults = (env) => ({
  apiUrl: env === 'development' ? 'http://localhost:3000' : null,
  jwtSecret: randomSecret(),
})
export const validate = (env, config) => (config.jwtSecret.length < 32 ? ['jwtSecret must be at least 32 characters'] : [])
export const outputs = (env, config) => [{ path: `.env.${env}`, content: `API_URL=${config.apiUrl}\n` }]
```

- `template` creates or extends the file: existing values always win, new defaults are merged in, and a `null` marks a value a human must supply. Comments are not preserved when the file is rewritten.
- `validate` fails for every remaining `null` and for each problem returned by `validate`.
- `generate` validates, then writes the files returned by `outputs`. Only environments listed in `autoCreate` (default `development`) create a missing editable file; others stop with the command from `hints.template`.
- `check` validates and fails if a generated file is missing or differs, naming the command from `hints.generate`. It never writes, so it is suitable for `production.verify`.

File references keep downloaded secret files out of the editable file. A string value in `<name>.json5` that starts with one of these markers is replaced before `validate` and `outputs` run (the project module sees the result, the editable file keeps the reference, and `template` never resolves them):

| Value | Becomes |
| --- | --- |
| `@file:<path>` | The file's text, line endings normalized to LF and trailing whitespace removed (a PEM or `.p8` key). |
| `@file:<path>#<field.path>` | One field of a JSON or JSON5 file, for example `#private_key` or `#client_email` of a service-account file. The field must be a string, number or boolean. |
| `@filename:<path>` | The file's name without its extension, for example `AuthKey_ABC123DEFG` for the key id. The module extracts the id. |

The last segment of `<path>` may contain `*` and must then match exactly one file, so `.gitignored/apple/AuthKey_*.p8` keeps working when the key id changes. `{env}` expands to the environment. Paths are relative to the config root and must stay inside the project, also through symlinks; `env.allowExternalFiles: true` also allows absolute paths and `..`. An unreadable reference fails `validate`, `generate` and `check` with the value's dotted path and the file path (never contents), and the module's own rules are skipped until it is fixed. Keep the files Git-ignored, and remember that generated outputs then contain the secret values.

`hints` customizes the commands shown in messages, for example `{ generate: 'pnpm {env}:generate' }`. `parseJson5`, `mergeDefaults`, `randomSecret` and `resolveFileReferences(root, environment, config)` (returns `{ value, problems }`) are exported for modules and scripts that read the same files; read-modify-write scripts must keep using the unresolved file so references are not replaced by secrets. Generated files contain secrets: keep them and the editable files ignored by Git. Dry-run plans writes without performing them.

### Prisma migrations

`rds prisma migrate|status --env <name> [--confirm-host <host>] [--via-ssh | --tunnel | --local] [--hostinger-target <name>]` (`--env` may be omitted when `defaultEnvironment` is configured)

`prisma: { root?, envFile, variable?, hostingerTarget? }`. The database URL is read from `variable` (default `DATABASE_URL`) in `envFile`, a dotenv path relative to the config root where `{env}` becomes the environment. Generate that file first, for example with `rds env generate`. `migrate` runs `prisma migrate deploy` and `status` runs `prisma migrate status` from `root`, using the project's own `prisma` package. The URL is handed to Prisma through its environment, never logged; the host is shown.

`migrate` is a mutation guard: a protected environment needs `--allow-production` and passes the production verification hooks. It then needs the database host as confirmation, either typed at the prompt or given as `--confirm-host`; without a terminal or with `--non-interactive` the flag is required. A host that does not match stops the command before Prisma starts. Local development databases keep using your own `prisma migrate dev` script. Dry-run plans without reading anything beyond the environment file.

A hosted database URL is often server-local (`127.0.0.1:3306` on the host), which the local machine cannot reach. With `prisma.hostingerTarget` (or `--hostinger-target`) naming a Hostinger target that has an `ssh` block, there are three modes:

- `--via-ssh` (the default for such a target): runs `cd <appDir> && NODE_OPTIONS=--env-file=<envFile> npx --no-install prisma migrate deploy|status` on the host over the target's SSH connection. The migration uses the application bundle that is deployed (so `prisma` and the migrations must be in the bundle, see `keepDevDependencies`) and the host's own env file; no local env file is read and the URL never travels. The confirmation host for production is the SSH host. Trade-offs: needs SSH access and a deployed app, and migrates the deployed schema version, not your working tree.
- `--tunnel`: opens `ssh -N -L 127.0.0.1:<free port>:<url host>:<url port>`, waits for the port, runs the local `prisma migrate` with the URL rewritten to `127.0.0.1:<port>` for that run only, then closes the tunnel. It migrates with your local Prisma and migrations (no deploy needed), but needs a working local Prisma and a host that allows SSH port forwarding.
- `--local`: the previous behavior (the URL from `envFile` as it is). Only one of the three flags may be given.

The `ssh` block is `{ host, port? (65002), user? (the target username), identityFile?, appDir? (domains/<domain>/nodejs), envFile? (.env, relative to appDir), nodeBinDir? }`. The default port, app directory and the use of `NODE_OPTIONS=--env-file` on the host are unverified against a real Hostinger account.

### Bunny route update

`rds bunny update --env <name> [--allow-production] [--dry-run]`

`bunny.update.<env>` holds four argv steps; `{env}` becomes the environment and `{root}` the config root. `inspect` runs read-only and must print one JSON line, the last non-empty line of its output: `{"state":"live"|"parked"|"missing","settings":boolean,"rules":boolean}`. rds then:

1. refuses a `parked` or `missing` route, and a route with `rules: true`, before anything is written;
2. runs `publish`;
3. runs `connect` only when `settings` is `true`, otherwise prints that it was skipped;
4. runs `verify`.

Each step stops the command on failure. A protected environment needs `--allow-production` and passes `production.verify` before `inspect`. `--dry-run` lists every step through the plan and runs none, including `inspect`. rds never calls a provider itself: the steps are the project's own commands, so the zone name and the checks are the project's policy.

### PlatformIO

`rds platformio -- <pio arguments>`

`platformio: { root?, coreDir? }`. Runs the PlatformIO CLI from `root` (default: the config root) with exactly the arguments after `--`, for example `rds platformio -- run -e esp32` or `rds platformio -- pkg exec -p tool-esptoolpy -- esptool chip-id`. The executable is `PLATFORMIO_CMD` when set (an unusable value fails; it is never replaced by another installation), otherwise the `pio` in the `penv` of the PlatformIO home in use (`PLATFORMIO_CORE_DIR`, or `coreDir`) when it has one, then `pio` or `platformio` on PATH, the official installer's `~/.platformio/penv`, `~/.local/bin`, and on Windows the user Python Scripts folders. `coreDir` (absolute, or relative to the config root) is exported as `PLATFORMIO_CORE_DIR` unless it is already set, which is how a project keeps the toolchain cache outside the default location.

The tool's standard output is passed through unchanged so callers can parse it (for example JSON from `espefuse`); rds reports its own step line on standard error for this command, and result banners also go to standard error. The exit status is the tool's. The command has no environment, production guard or hooks: it is a launcher, and projects that flash or sign devices put their policy in the script that calls it. Dry-run plans without requiring PlatformIO to be installed.

### ESP32 firmware size

`rds esp32 check-size --artifact <firmware.bin> --partitions <partitions.csv> [--slot <name>] [--min-free-bytes <n>] [--format text|json]`

Read-only check of an already built binary against its partition table, for CI or before a release; it needs no configuration, PlatformIO installation or device. The budget is the smallest OTA app partition (`ota_0`…`ota_15`), or the app partition named by `--slot` for a layout without OTA. It fails when the binary leaves fewer than `--min-free-bytes` (default 0, plain bytes) in that budget. Both paths are relative to the config root (or the working directory without a config). Sizes may be decimal, hexadecimal or use `K`/`M`. It does not build, flash, sign or validate offsets, and does not know whether the table is the one the build used.

`--format text` (default) prints one line for people. With `--format json` stdout holds only a JSON object, so a script does not parse text (step lines, errors and the banner go to stderr):

```json
{ "artifactBytes": 912384, "budgetBytes": 1310720, "freeBytes": 398336, "minFreeBytes": 0, "fits": true, "slots": [{ "name": "ota_0", "bytes": 1310720 }, { "name": "ota_1", "bytes": 1310720 }] }
```

`slots` are the partitions that were considered and `budgetBytes` is the smallest of them. A binary that does not fit still prints the object, with `fits: false` and a possibly negative `freeBytes`, and the command exits non-zero. Invalid arguments, missing files and unusable partition tables print no JSON.

### ESP32 serial ports

`rds esp32 ports [--port <port>] [--native-port <port>] [--no-auto] [--timeout <seconds>] [--format text|json]`

Many ESP32-S3 boards have two USB connectors. A UART bridge (CH34x, CP210x, FTDI or Prolific) is the usual way to flash, but it carries only the ROM and ESP-IDF console. The application's own `Serial` output (and anything a provisioning tool reads from it) arrives on the chip's native USB (Espressif VID 303A), a different COM port or `/dev/tty` node that only exists while the firmware runs.

Without `--port` or `--native-port` the command lists the USB serial ports it can see with a `kind` of `native`, `bridge` or `other` (`--format json`: `{ "ports": [{ "path", "vid", "pid", "description", "kind" }] }`). With them it prints the port to read the firmware's output from:

- `--native-port <port>` is used exactly as given and is never searched for, because the native port can appear only after the freshly flashed firmware starts. It is refused only when it is listed as a UART bridge.
- `--port <port>` that is not a known UART bridge is printed unchanged. A UART bridge waits up to `--timeout` seconds (default 30) for exactly one other native port. Several native ports are an error that names them, never a guess, so a second board on the bench is not picked by mistake. `--no-auto` keeps `--port` whatever it is.

`--format json` prints `{ "port", "requestedPort", "detected" }` alone on stdout; the explanation of what is being waited for goes to stderr. Windows reads the PnP device list through PowerShell, Linux reads `/sys/class/tty`, and macOS has only the `/dev/cu.*` names to classify by. Nothing is opened or written, and no configuration is needed. `--dry-run` prints a plan without looking at the machine.

## Pinned downloads

`vendor` keeps files that come from the web (a vendored script, a skin, a release binary) reproducible and reviewable. Nothing is downloaded unless you run `update` or `install`.

```js
vendor: {
  root: '.',                       // base of every path; default the config root
  lockFile: 'vendor.lock.json',    // committed; default vendor.lock.json inside root
  maxBytes: 33554432,              // largest accepted download; default 64 MiB
  files: [
    { path: 'localScripts/wavedrom.min.js', url: 'https://example.com/wavedrom.min.js' },
  ],
}
```

- `vendor update [--only <path,...>]`: downloads each file, writes it and records its SHA-256, size and URL in the lock file. It is the only command that trusts new content: it prints `new`, `unchanged` or `changed <old> -> <new>` per file, so review the Git diff of the files and the lock before committing. Without `--only` it also drops lock entries for files that are no longer configured (the files themselves are left alone). A failed download writes no lock.
- `vendor install [--only <path,...>]`: for files that are missing or differ from the lock, downloads them and writes them only if the content matches the lock exactly. It never changes the lock, and fails when a file has no lock entry or the lock was made for another URL. Use it for artifacts that are not committed.
- `vendor lock [--only <path,...>]`: pins single files that are **already on disk**, without downloading: the lock records their hash and the configured URL and marks them `source: disk`. Use it when a project vendors files by hand today and you do not want adoption to change them. It does not compare them with the URL, so a later `vendor install` reports a remote that differs, and `vendor update` accepts it. Archives and release assets cannot be pinned from disk and are skipped with a message.
- `vendor check`: offline. Fails, listing every difference, for a file that is not in the lock, was made for another URL, is missing or differs from the lock, and for lock entries that are no longer configured. Use it as a CI step or `production.verify` hook.

An entry can unpack an archive and can name a GitHub release asset instead of a URL:

```js
files: [
  // .zip, .tar.gz and .tgz; `path` is the folder the files go into
  { path: 'tools/verible/linux', url: 'https://example.com/tool-1.2.tar.gz', extract: { strip: 1, exclude: ['share/**'] } },
  // latest release unless `tag` is given; {tag} in the asset name stands for the resolved tag
  { path: 'tools/verible/win', github: { repo: 'owner/tool', asset: 'tool-{tag}-win64.zip' }, extract: { strip: 1, include: ['bin/**'] } },
]
```

`strip` drops leading path segments (an archive's single top folder is usually 1); `include` and `exclude` take patterns with `*` (within a folder), `**` (across folders) and `?`. The lock pins the archive and every unpacked file. `update` removes only the files the previous version had and the new one lacks. An entry that would be extracted and is a link or a device is refused (links outside the selection are ignored, and rds never creates one), as are absolute paths and `..` anywhere in the archive and duplicate selected names; the unpacked size is limited by `maxExtractedBytes` (default 1 GiB), and tar permission bits (a tool that must stay executable) are applied on macOS and Linux. A release asset without `tag` is resolved by `vendor update` through the GitHub API (a `GITHUB_TOKEN` in the environment is sent to api.github.com only, never to a download); the lock then holds the exact download URL and `install` and `check` never ask GitHub again.

Downloads use HTTPS only: a `url` must be `https:` without credentials or a fragment, and a redirect is followed only to another HTTPS address (at most five). Requests send no credentials or cookies. Error messages name the file and host, never the URL or response text. Paths must stay inside the project and be unique, and the lock file cannot be one of them. Dry-run plans each file and makes no request.

## App links

`rds app-links generate` writes, and `rds app-links check` compares, the two files Android App Links and Apple Universal Links fetch from a website:

```js
appLinks: {
  directory: 'web/public',
  android: [{ packageName: 'com.example.app', fingerprints: ['00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF'] }],
  apple: [{ teamId: 'TEAMID1234', bundleId: 'com.example.app', paths: ['/open/*'] }],
}
```

Files go to `<directory>/.well-known/assetlinks.json` and `apple-app-site-association`, relative to the config root. Every identity, SHA-256 certificate fingerprint and path pattern is explicit: nothing is read from signing keys or native projects. Configure only the platforms you publish. `check` compares what the files declare, so formatting, line endings, component comments and an empty legacy `apps` list do not matter; order does, because Apple uses the first matching component. `generate` leaves an equivalent file untouched and refuses, before writing anything, to overwrite a file that declares something it does not manage (`webcredentials`, `appclips`, exclusions or query components, other Android relations or targets) or is not valid JSON; keep maintaining such a file yourself. Neither command changes DNS, headers, entitlements, manifests or signing, deploys, or verifies the hosted URL. Serve both files over HTTPS without redirects, with a JSON content type.

## SEO check

`rds seo check [--target <name>] [--env <name>] [--url <url-or-path>]... [--file <path>]... [--json] [--strict] [--max-urls <n>]`

A read-only SEO and social-sharing metadata audit of any website: server-rendered, a static export or a live site. It sends GET requests only (http and https, at most 5 redirects, a bounded timeout and response size, `concurrency` simultaneous requests, never cookies or credentials) and prints at most 120 characters of an offending value, never a response body. The command exits non-zero on any error-level finding; `--strict` also fails on warnings. `--dry-run` prints the plan (target, base URL, URLs, files, bot user agents) and makes no request. Configure targets under `seo.targets` (see [SEO and social-sharing audit](configuration.md#seo-and-social-sharing-audit)); `--url` alone works without any configuration.

- `--target <name>` selects an `seo.targets` entry (optional when exactly one is configured). With `--env`, the target's `environments.<name>` overrides apply, and `{env}` in `baseUrl` expands; a target with environments needs `--env` (or `defaultEnvironment`).
- `--url <url-or-path>` and `--file <path-or-glob>` may be repeated. They replace the target's `urls`, `files` and `crawl`; every other setting stays. A path needs a `baseUrl` from the target; an absolute URL works without configuration (its origin becomes the base URL, so `robots.txt` and the sitemap are read from it too).
- `--max-urls <n>` checks at most `n` URLs and files in total.
- `--json` prints only the report on stdout: `{ ok, summary: { urls, errors, warnings, info }, pages: [{ url, source, finalUrl, status, ms, bytes }], findings: [{ rule, level, url, message, value? }] }`. The human output groups findings by URL (site files such as `robots.txt` and sitemaps first) and ends with a one-line summary.
- `files` (`--file`) are built HTML files or globs (`*`, `**`, `?`) relative to the configuration root, read from disk and judged as if served from `baseUrl` (or, without one, from the origin of the first absolute canonical link). The part of the pattern before the first wildcard is the web root, so `dist/**/*.html` maps `dist/about/index.html` to `/about/`; a literal file maps relative to its own folder. File checks make no request: response, header, bot, robots.txt, sitemap and og:image fetch rules do not apply, and a trailing-slash difference between the canonical URL and the file's path is not reported. Symbolic links are skipped and every path must stay inside the project.
- The library function `checkSeo(options)` from `reusable-dev-scripts` runs the same checks (`options` are a target plus `root`, `maxUrls` and an injectable `fetch`) and returns the report, so a project can assert on its own pages in a test. `baseUrl` must already be expanded there.

With a `baseUrl`, the checker also reads `/robots.txt` (`robots: false` skips it) and the sitemap (`/sitemap.xml`, or `sitemap: '/path'`; `false` skips it; when the default path is missing it follows a `Sitemap:` line of `robots.txt`). A sitemap index is followed to its child sitemaps (up to 50). `crawl.fromSitemap: <n>` adds up to `n` more same-origin URLs from the sitemap, the first ones or spread evenly (`sample`).

Every finding has a stable rule id and a level. Set `rules: { <id>: 'error' | 'warn' | 'off' }` on a target to change one; a milder case of a rule (for example a single redirect) reports `info` unless the rule is configured. The default levels:

| Rule | Default | Reports |
| --- | --- | --- |
| `http-status` | error | The final response is not HTTP 200, or the request failed |
| `redirect` | warn | More than one redirect (a single redirect is info); reports the final URL |
| `content-type` | error | The response is not text/html |
| `response-time` | warn | The response took longer than slowMs |
| `page-size` | warn | The HTML is over 1 MiB or was cut at maxBytes |
| `html-lang` | warn | The <html lang> attribute is missing or malformed |
| `title` | error | No <title> |
| `title-length` | warn | The title is shorter or longer than title.min/max |
| `duplicate-title` | warn | Several checked URLs share a title |
| `meta-description` | warn | No meta description |
| `meta-description-length` | warn | The description is shorter or longer than description.min/max |
| `duplicate-description` | warn | Several checked URLs share a description |
| `viewport` | warn | No meta viewport with width=device-width |
| `canonical` | warn | No canonical link |
| `canonical-multiple` | error | More than one canonical link |
| `canonical-absolute` | error | The canonical URL is empty, relative or not http(s) |
| `canonical-origin` | error | The canonical URL is on another origin than baseUrl |
| `canonical-mismatch` | warn | The canonical URL differs from the final URL of the page |
| `robots-meta` | error | noindex (or, with expectIndexable false, a missing noindex) or nofollow in a robots meta tag |
| `x-robots-tag` | error | The same check on the X-Robots-Tag response header |
| `og-title` | warn | No og:title |
| `og-description` | warn | No og:description |
| `og-url` | warn | No og:url, or it differs from the canonical URL |
| `og-type` | warn | No og:type |
| `og-site-name` | info | No og:site_name |
| `og-image` | warn | No og:image (warn), a relative URL (error) or plain http (warn) |
| `og-image-fetch` | error | The og:image is unreachable or not an image/* response |
| `og-image-size` | warn | The og:image is smaller than ogImage.minWidth x minHeight, unreadable, or its declared size is wrong |
| `og-image-alt` | warn | No og:image:alt |
| `twitter-card` | warn | No twitter:card, or an unknown card type |
| `twitter-image` | warn | A summary card has neither twitter:image nor og:image |
| `json-ld-parse` | error | A JSON-LD block is not valid JSON |
| `json-ld-context` | warn | A JSON-LD block has no @context |
| `json-ld-type` | warn | A JSON-LD node has no @type |
| `json-ld-required` | error | A type in requireJsonLdTypes is missing |
| `h1` | warn | No <h1> |
| `h1-multiple` | warn | More than one <h1> |
| `img-alt` | warn | Images without an alt attribute (counted) |
| `hreflang` | error | An hreflang link has a relative URL, an invalid language code or a duplicate code |
| `hreflang-x-default` | warn | hreflang links without an x-default entry |
| `feed-link` | info | RSS or Atom discovery links found |
| `oembed-link` | info | oEmbed discovery links found |
| `theme-color` | info | No theme-color meta |
| `manifest` | info | No web app manifest link |
| `icon` | warn | No icon link |
| `bot-status` | error | A bot user agent gets another status than the default user agent |
| `bot-meta` | warn | A bot user agent sees different metadata than the default user agent |
| `robots-fetch` | warn | robots.txt could not be fetched |
| `robots-sitemap` | warn | robots.txt has no Sitemap: line |
| `robots-disallow` | error | robots.txt disallows a checked URL for User-agent: * |
| `sitemap-fetch` | warn | The sitemap could not be fetched (error when sitemap is configured explicitly) |
| `sitemap-format` | error | The sitemap is not well-formed XML with a urlset or sitemapindex root |
| `sitemap-limits` | error | More than 50,000 URLs or more than 50 MB in one sitemap file |
| `sitemap-loc` | error | A <loc> is missing, relative, or on another host than baseUrl |
| `sitemap-lastmod` | warn | A <lastmod> is not a W3C date |
| `sitemap-image` | warn | An image:image entry has no absolute image:loc |

Notes on specific rules:

- `redirect`: the redirect chain is followed manually; a chain of two or more hops warns, a single hop is info, and the final URL is the value. The final response is what every other rule checks. More than 5 redirects is an `http-status` error.
- `robots-meta` and `x-robots-tag`: with `expectIndexable` (default true), `noindex` is an error and `nofollow` a warning; with `expectIndexable: false` (staging), a page without `noindex` is the error. `none`, `googlebot:` and `bingbot:` directives are understood.
- `canonical-*`: the canonical link must be single, absolute, on the origin of `baseUrl` and equal to the final URL of the page (otherwise `canonical-mismatch` warns). `og-url` is compared with the canonical URL.
- `og-image*`: the image must be an absolute URL (https; plain http is not reported for `localhost` and `127.x`), reachable with HTTP 200 and an `image/*` content type, and at least `ogImage.minWidth` x `minHeight` (default 1200x630, read with `sharp`; declared `og:image:width/height` must match). `ogImage.check: false` skips the fetch. Each image URL is fetched once per run.
- `twitter-card` and `twitter-image`: X falls back to `og:title`, `og:description` and `og:image`, so only `twitter:card` is required; a `summary` or `summary_large_image` card needs `twitter:image` or an `og:image`.
- `json-ld-*`: every `application/ld+json` block must parse and have `@context`; every node (and every member of an `@graph`) needs `@type`; `requireJsonLdTypes` lists types that must appear anywhere in the page's JSON-LD (the `https://schema.org/` prefix is ignored).
- `duplicate-title` and `duplicate-description` compare the checked pages only; a page reached through two inputs counts once.
- `bot-status` and `bot-meta`: with `botUserAgents`, every page is fetched again with each user agent. A different status is an error; a different title, description, canonical, robots directive, Open Graph or Twitter tag, or redirect target is a warning. The label in the message is the first word of the user agent.
- Sitemap rules apply per file: well-formed XML with a `urlset` or `sitemapindex` root, at most 50,000 URLs and 50 MB (uncompressed, `.gz` is accepted), absolute `<loc>` values on the host of `baseUrl`, `<lastmod>` as a W3C date, and `image:image` entries with an absolute `image:loc`. Problems of one kind are reported once per file with the count and the first value. `sitemap-fetch` is a warning for the default sitemap and an error when `sitemap` is configured or for a child of an index.
- `robots-disallow`: a simple evaluation of the `User-agent: *` groups of `robots.txt` against each checked URL: the longest matching `Allow` or `Disallow` pattern wins (`Allow` on a tie), `*` and a trailing `$` are supported, and no match means allowed.

Not covered: JavaScript rendering (the HTML as served is what is checked), search-engine behavior, structured-data eligibility beyond the rules above, and any page behind a login. Safety: no `Cookie` or `Authorization` header is ever sent; `headers` rejects credential-looking names and values.

## Hosting resources and API-token deployments

Cloudflare Pages project creation and Hostinger Web/Cloud deployment mechanics are shared commands. See [the hosting guide](hosting.md) for typed targets, credentials, dry-run behavior, provider prerequisites, and safety boundaries. Application seeds, mock/demo policy, database migrations at build time, and content-retention decisions remain in the consuming project.

`rds hostinger status [--target <name>] [--build-id <uuid>]` reads the latest Node.js build or the specified build for the configured site and account. It prints only the site, ID and provider state (pending, running, completed or failed), or reports no builds. A failed build is a reported state, not a failed status lookup. No `envFile`, deployment CLI, build logs, hooks or production-write approval are needed; a completed build is not an application health check.

## Destructive hosting reset

Use `rds hosting reset --env staging --yes --confirm-host api-stage.example.com --confirm-project example-stage` only for explicitly disposable, dedicated targets. `--dry-run` is write/request-free, `--check` is read-only remote preflight, and `--resume` continues the ignored output journal after a partial failure. Protected environments are forbidden. See [hosting resource recreation](hosting.md#destructive-hosted-resource-recreation) for scope, confirmation flags, `--output`, temporary-domain changes and consumer responsibilities.


`rds hosting drop` stops after the destructive half (DB is always discarded); optional `--keep-pages` leaves frontend resources unchanged. `rds hosting recreate` continues that exact journal without repeating deletion. Both use reset's exact confirmations/guards/output and read-only preview modes. No keep-db flag is supported. See [split hosted lifecycle](hosting.md#drop-now-recreate-later).

## Build settings

The top-level `buildSettings` section lets a project change what is compiled per platform and kind of build, for example to include diagnostics in a build that can never be released while every other build stays the exact release binary. Entries are `NAME=value` strings, and nothing is applied unless configured.

```js
buildSettings: {
  android: {
    all: [],                                // every Android build
    debug: [],                              // --configuration debug
    release: [],                            // --configuration release
    'internal-only': ['diagnostics=true']  // any other lowercase name; selected with `android build --kind internal-only`
  },
  ios: {
    all: [],                                // every iOS archive
    release: [],                            // a normal App Store / TestFlight archive
    'testflight-only': ['SWIFT_ACTIVE_COMPILATION_CONDITIONS=$(inherited) DIAGNOSTICS'] // `store upload-build --testflight-only`
  }
}
```

- A build receives the platform's `all` list followed by the list of its own kind. Android applies the configuration list (`debug` or `release`) and then the `--kind` list; naming a kind that is not defined is an error. A kind that is not configured changes nothing.
- Android entries become Gradle project properties (`-PNAME=value`), read in `build.gradle` with `project.findProperty('NAME')`, for example to set a `BuildConfig` field or a manifest placeholder. iOS entries are appended to the Xcode archive arguments, shell-escaped so `$(inherited)` reaches Xcode literally.
- Signing, version and build-configuration settings (iOS `CODE_SIGN*`, `DEVELOPMENT_TEAM`, `PROVISIONING_PROFILE*`, `PRODUCT_BUNDLE_IDENTIFIER`, `MARKETING_VERSION`, `CURRENT_PROJECT_VERSION`, `CONFIGURATION`, `SDKROOT`, `ARCHS`; Android `android.injected.*` and names containing signing, keystore, password, alias or version code/name) are rejected when the configuration loads.
- iOS can enforce that a `testflight-only` build never ships: Xcode exports it as internal-testing-only. Android has no such enforcement; Google Play lets any internal-track build be promoted, so keep a custom Android kind out of production by process (never promote it) or distribute it outside Play.

## Node bundles

`rds bundle node --target <name> [--env <name>] [--dry-run]` builds a directory that installs and runs outside the monorepo, from the `bundles.<name>` entry. It makes no provider request, reads no credentials and needs no production approval; it writes only inside the project. `--env` is required only when the entry uses `{env}` or `environments` (an explicit `--env` also names the default output `deploy/<name>-<env>`; without any environment it is `deploy/<name>`). Order: select the settings and apply the environment override, check that every `require` path exists, discover the workspace (`pnpm-workspace.yaml` `packages`, else `package.json` `workspaces`), plan the files, rewrite dependencies, check that the output contains none of the files being read and stays inside the project (also through symlinks), print the plan, and only without `--dry-run` clean the output and write it. Any failure before the cleaning leaves an existing output untouched; `--dry-run` also fails on a missing `require` path or an unresolvable dependency. See [Node bundles](configuration.md#node-bundles) for the settings and rewriting rules.


## Provider bootstrap APIs and runtime configuration

`rds hostinger apply-env --target api --env staging --yes` is the runtime-only counterpart to deploy: full env replacement, process restart, no upload/build/migration; uses the same approval, production gate, exclusions and provider limits. For custom workflows, see the [programmatic bootstrap and runtime-only updates](hosting.md#programmatic-bootstrap-and-runtime-only-updates) guide for provisioning and secret-management APIs, including local Apple client-secret helpers.

`cloudflare r2-status --target media --env staging` reads bucket CORS and lifecycle and fails on drift without provider writes or token creation.

`rds bundle node-lock --target api --env staging --yes` rebuilds the standalone npm bundle from existing build outputs, runs npm lock-only install with scripts disabled and a production audit (high/critical gates), then atomically updates the existing source lock explicitly included as package-lock.json and rebuilds the manifest. Dry-run makes no registry requests or writes. Review the dependency diff including platform-specific optional packages; no deployment, publication or Git changes are made.
