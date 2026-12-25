# Safety model and operational limits

`reusable-dev-scripts` is a build/release tool, not a sandbox or an authorization service. It executes trusted project configuration and requested external tools with the operator's permissions. The project owns account access and application policy.

## Effects must be intentional

| Operation | Behavior to review before execution |
| --- | --- |
| Vue/native build and sync | Can write build outputs, generated resources and native project files |
| Native version synchronization | Writes version settings; `--bump` also changes the owning manifest and existing npm lockfile versions, including the matching workspace entry inside the config root |
| Android install | Replaces an installed APK with `adb install -r`; `--replace` explicitly uninstalls first and deletes local app data |
| Screenshots | Writes captures/resized files; opening a session can build and install the app |
| Store hooks | `store.hooks.beforeUpload` and `afterBuildUpload` run your commands (for example a Git commit) with your permissions; `afterBuildUpload` runs only after the store accepted a build |
| Microsoft Store commands | `check`, `scaffold`, `changelog`, `export` and `manual` (without `--detect`) are local; `doctor`, `preflight`, `verify`, `pull`, `manual --detect` and `rollout` without options only read through `msstore`; `upload-build` stages a draft package, `upload-listing` rewrites the pending submission's text, and `submit` and `rollout --percent/--finalize` change what the public gets and need `--yes`, so a script has to opt in on purpose |
| Store commands | `check` is local; `doctor` and `verify` read remote account state (`verify` aborts its Play edit and changes nothing); listing/build uploads and pull perform their documented remote/local effects |
| VS Code publish | Publishes to the requested registries, defaulting to both |
| Electron notarize | Submits an artifact to a remote service, then may staple it |
| Cloudflare commands | Deploy code/files or change allowlisted Worker secrets; `push-secrets` parses its file strictly, runs the project's `secretsModule` rules, and only then prepares and uploads |
| `cloudflare migrate-d1 --local`, `seed-d1`, `types`, `check-worker` | Change only local state (local D1, a generated types file) or build without uploading (`check-worker --output` can write the local bundle only inside the project); they need no `--yes` or `--allow-production`. `seed-d1` always passes `--local` |
| `cloudflare backup-d1` | Reads the remote database into a new local file; needs provider credentials and no production approval. The file holds database content: keep it out of Git |
| `vendor update` | Downloads over HTTPS and writes the files (or unpacks the archive) and the lock; it is the step that trusts new content, so review the diff. An archive whose selected entries (after `strip`, `include` and `exclude`) include a link or a device is refused, as is any absolute path or `..` anywhere in it; links are never created on disk, and unpacked size is limited. `install` writes only content that matches the lock, `check` is offline, `lock` hashes files already on disk without downloading |
| `capacitor run` | Builds, syncs, installs and launches the app on the selected device with your permissions; it never bumps versions |
| `vscode publish --bump` | Changes `package.json` and the npm lockfiles first and restores them if the publish fails before any registry accepted the version |
| Hostinger and Cloudflare Pages setup | `setup-pages`/`hostinger setup` create or change provider resources and need `--yes`; `deploy` uploads the built files |
| `cloudflare setup-r2` | Creates a missing R2 bucket and replaces its CORS and lifecycle rules when they differ (never deletes or recreates a bucket); needs `--yes`, and `--allow-production` for protected environments. With `credentials` it creates an account API token scoped to that one bucket and writes its S3 keys to a project file that Git must ignore |
| `cloudflare setup-zone` | Creates missing DNS records, creates or updates only the rules whose `ref` is configured, patches zone settings that differ; never deletes a record, changes a differing record only with `--update-records`, deletes `rds_` rules that are no longer configured only with `--prune`; needs `--yes`, and `--allow-production` for protected environments |
| `bundle node` | Writes (and first deletes) one output directory that must stay inside the project, also through symlinks, and must contain none of the files it copies; copies no symlinks; no network or credentials |
| `hosting reset`, `drop`, `recreate` | Permanently delete the configured website, database, cron jobs and (unless `--keep-pages`) the Pages project. Only unprotected environments and exact `--confirm-host`/`--confirm-project` values are accepted; `--dry-run` and `--check` change nothing |
| `wait tcp` | Opens TCP connections to the configured endpoint. With `wait.targets.<name>.start`, it can run that argv command if a loopback target is down; starting in a protected environment uses the production guard |
| `seo check` | Sends only GET requests (http and https, at most 5 redirects, bounded time and size, 4 at a time by default) to the configured site, its `robots.txt`, sitemaps and `og:image` URLs, and re-fetches pages with `botUserAgents`; never cookies or credentials, and configured `headers` are refused when they look like secrets. File checks read local HTML only. `--dry-run` makes no request. Pages choose the `og:image` and sitemap URLs that are fetched, so do not point it at untrusted sites from a machine with sensitive internal services |
| `wait http` | Sends GET requests to the configured URL without credentials or redirects; whatever that endpoint does on GET happens |
| `capacitor check-locales`, `app-links check`, `esp32 check-size`, `esp32 ports`, `android inspect` | Read local files and report; `inspect` runs the SDK's `aapt2` on the APK |
| `capacitor register-locales` | Edits the Android manifest and locale config, the Xcode project file and Info.plist; it writes only when the complete result passes the check. Review the diff |
| `app-links generate` | Writes the two local association files; refuses to overwrite declarations it does not manage. Publishing them is a separate step that changes which apps may open your links |
| `electron check-signing-identity` | Lists the macOS keychain's code signing identities without printing them; signs nothing |
| Swift bundle | Writes and signs an app bundle, ad-hoc unless an identity is configured |
| `dev start` | Runs the configured processes until one exits; it cannot stop what a process spawns on its own |
| `dev tabs` | Opens terminal windows that run the configured processes with your permissions; the processes outlive the command and are not stopped by it |
| `prepare` and dev commands that select a prepare profile | Run the selected project argv steps and write successful input fingerprints under `.rds/state/`. Fingerprint inputs cannot resolve outside the config root |
| `env generate` | Writes the files the project module returns, including secrets; keep them ignored by Git |
| `bunny update` | Publishes the project's edge scripts and, on settings drift, connects its settings; refuses parked, missing and rule-drifted routes before writing; protected environments need `--allow-production` and their verification hooks. Every write is the project's own command, and rds makes no provider call |
| `prisma migrate` | Changes the schema of the database named by the generated environment file; protected environments need `--allow-production` and the typed or `--confirm-host` host |
| `media` | `scaffold`, `capture`, `render` and `sheet` write files below `media.root` and the store tree; `capture` and `render` run the project's capture module and design pages in a headless browser with your permissions, and a design can reach the network unless `media.offline` is set. `view` serves `media.root` and `media.serve` read-only on 127.0.0.1 and writes nothing. No `media` command uploads anything or contacts a store |
| `platformio` | Runs whatever PlatformIO subcommand you pass after `--` (builds, uploads, erase, `pkg exec` tools) with your permissions and the real device attached; rds does not restrict or guard it, so flashing policy belongs in the calling script |
| `exec` and project hooks | Run exactly the requested tool/argv; they are not restricted to the other modules' effects |

## Expo and EAS

`expo export`, `prebuild`, `build`, `submit`, `update`, `versions` and release `run`s pass the production gate for a protected environment; `expo start` is refused there, and `expo export --check` writes only a scratch folder that it deletes. `expo run`, `expo install` and `expo status` ask the Metro port of this machine (loopback only, read-only, two-second limit) which project it serves and send nothing else anywhere. EAS Build uploads the project to Expo's servers and EAS Submit/Update publish to stores and installed apps: they are remote effects, so they need the same approval as any other release step. rds never reads, stores or logs EAS credentials (`eas login`, `EXPO_TOKEN`).

## Protected environments

Environment-bound commands (`cloudflare`, `hostinger`, `hosting`, `env`, `prisma`) require `--env` or the project's `defaultEnvironment`. The only exception is a project that configures no environments at all (no `production` section, no `env` module, no per-environment target overrides): `cloudflare` and `hostinger` then use the neutral, unprotected environment `default`, and `prisma`, `env` and hosting reset still refuse to guess. A default named `production` (or listed in `production.environments`) is protected like an explicit one.

Commands with mutation guards require `--allow-production` when their environment is protected. The default protected name is `production`; configure `production.environments` to protect additional names. Vue builds and local resource generators are not a global permission boundary, and neither is `exec`.

Configured production verification hooks execute before protected mutations. Keep stronger approval, identity, readiness and security checks in those hooks and/or post-sync verification. Do not assume an environment label proves which external account or deployment target a credential controls. Verify destination configuration before acting. Live reload is forbidden for the `production` environment.

## Unattended runs

`--non-interactive` (or `RDS_NON_INTERACTIVE=1`) removes the chance to answer a question. It is not consent for the confirmations `rds` checks, but a tool run through `exec`, `platformio` or a hook may take it as one and answer "yes". For the checked confirmations `--yes` is the consent, it is per command, and it does not replace `--allow-production` or the typed host and project confirmations. See [the per-command rules](commands.md#non-interactive-and-interactive-runs).

Tools receive `CI=true` and no terminal, which makes some of them, Wrangler in particular, answer their own questions. `rds` checks the questions it knows about in its own commands, as verified against the tool versions current when this was written; a newer tool can add a question `rds` does not know. `exec`, `platformio` and hooks are not checked at all, so review what they run before making a job unattended.

## Releases

In a fresh built-in Capacitor Play internal release, `--no-bump` leaves the package manifest and lockfile alone but can write the Gradle version fields. This happens under the release lock, after successful store preflight; it does not happen on a resume or dry run.

`rds release` publishes. It is one target per run, never retries a destination whose outcome is unknown, and never rolls a version back after a publish was attempted. A rerun reuses a bumped number only while every destination is recorded as not having it, and asks those that can answer first. The project lock, the protected-environment guard and the build record check cannot be configured away; project steps run with the project's own authority, so review them like any hook. `--force` sends again to a destination whose outcome is unknown, and `--accepted` records your own statement that it arrived: use either only after looking there. Build records and release state in `.rds/` are local bookkeeping, not signed evidence.

## Dry-run

`--dry-run` skips subprocess execution and toolkit file writes. It still loads configuration and can read/validate inputs; an MJS config can execute arbitrary code during import. Treat configurations and catalogue imports as trusted code.

Dry-run logs intentionally omit argv, environment values and stdin. The internal `Context.plan` retains those values for programmatic inspection/testing and is **not** a sanitized artifact. Dry-run does not validate native signatures, remote credentials, API availability, account policy, or resulting UI behavior.

## Secrets and logging

- Keep credentials outside committed configuration. Prefer CI/host secret stores and ignored local files; use placeholders in examples.
- `env` file references (`@file:`, `@filename:`) read only the files the editable environment file names, inside the project (symlinks that leave it are refused) unless `env.allowExternalFiles` is set. Error messages name the value and the path, never contents. The resolved secrets exist in memory and in the files the project module generates, which must stay Git-ignored.
- Cloudflare secret upload requires a filename and explicit name allowlist. It sends JSON on stdin instead of appending values to process arguments.
- `setup-r2` never prints the created token or the derived S3 secret, and writes them only to the configured credentials file: inside the project, refused when Git tracks it or does not ignore it (skipped with a warning when Git is unavailable), written to a temporary file with mode 0600 and renamed into place only after the token exists, so a refused or failed token creation leaves no file. Keys already in the file are never replaced; rotation is manual.
- rds's own step logs omit secret values and raw spawn errors. External tools, lifecycle scripts and hooks can emit their own output; review their behavior.
- Never place credentials in hook argv or publish full invocation plans.
- `protectedEnv` and the `android.signing` variables are removed from the environment of every child that does not need them. See [configuration](configuration.md#keep-secrets-from-other-tools).
- Signing inputs from a properties file are passed to Gradle in its environment and never printed.
- Do not automatically collect `.env` files, key material, caches, local configs, personal workspace notes, or release artifacts into the repository.

## Files and tools

Configured paths must remain inside the project. Linux and macOS also refuse a drive-qualified path such as `C:/x`, which would otherwise name a folder inside the project there. Output paths cannot replace a project root or escape through a symlink. Recursive cleaning is limited to explicitly configured, toolkit-marked output directories. Ownership markers are not a backup or a guarantee that an artifact is valid; retain important releases elsewhere.

One explicit read-only-reference exception exists: `store.allowExternalCredentials` permits absolute external `playKey`/`appleKey` filenames, including ones taken from their `SUPPLY_JSON_KEY`/`APP_STORE_CONNECT_API_KEY_PATH` fallback. It defaults to false, does not permit relative traversal, and never relaxes output/cleanup containment. Keep those files isolated; rds passes their paths to Fastlane rather than copying keys into the checkout. Configuration and dry-run do not read key contents.

JavaScript executables resolve from consumer dependencies. The process runner passes argv without a shell; validated Windows batch wrappers are the exception needed to invoke native batch scripts. An explicit `exec` or hook can still choose a shell—do not treat argv validation as isolation from trusted commands.

No automatic Git mutations, public Google Play or App Store rollout, review submission, or Electron publishing are implemented. The Microsoft Store is the one store where a script can go public: `store submit` (and a release target with `submit: 'commit'`) sends the pending submission to certification and publication, and it is gated by `--yes`, the production guard and, in a release, the target's `acknowledge`; a package `--flight` reaches only that flight's group. rds never signs in to Partner Center: the `msstore` CLI's own configuration is the only credential, and it is never read, copied, logged or passed on the command line. Store binary uploads are internal-only: the Play internal track (`completed` by default, `--status draft` to hold it back) and TestFlight internal testers are the only things made available instantly. Listing uploads only fill the drafts and never change a release's status or submit a version for review. (Google Play publishes listing edits straight away when an app has Managed publishing turned off; turn it on in the Play Console if listing changes must wait for review.) The pinned Fastlane rules are a maintained snapshot: review current store requirements when updating or preparing a release.

## Microsoft Store

`msstore` runs without a terminal, so a prompt of the CLI is a refusal, not a question rds answers. Listing text and the submission JSON reach it through stdin, never argv or logs. `store upload-build` publishes the package with `--noCommit` and nothing in rds ever commits except `store submit`. `msstore publish` discards a pending draft when the app already has a published submission, so rds uploads the package first and the listing after it; do not edit that draft in the Partner Center web UI before committing it from here, because the API refuses to commit a submission that was edited there. The package must match its build record (SHA-256) and, for a plain `.msix`, `store.msstoreIdentity` and the project version; rds never converts or re-signs a package (the Store signs it); the only rename is `electron build --format msix`, which you choose. An `.appx` goes through msstore's Electron project route, which runs `npm install` in the electron root and uploads every `.appx` of its folder (rds refuses a folder with another one), and `store package` sends the deployed site's URL and the app's Partner Center identity to PWABuilder's public service through msstore; use neither route for an app you do not want that service to see.

## Bundles and zone rules

- `bundle node` can copy secret files you list in `include` (for example a generated `.env`) into the output; the output is a deployment artifact that holds secrets: keep it out of Git. `bundle-manifest.json` lists sizes and SHA-256 values but omits the hash of files named `.env*` and never contains values. Workspace dependencies are copied only from workspace packages found by the workspace globs; a `link:` or `file:` reference to anything else fails instead of copying it.
- `setup-zone` and `zone-status` print names, record contents and rule references, never the token. Zone rules are evaluated by Cloudflare for every request to the zone: review `expression` values like code, because a broad expression in a cache rule can cache personalized responses. `--prune` deletes only rules with an `rds_` ref prefix, and never the redirect rule that `setup-pages` manages for the same zone (`rds_www_redirect`, or the `redirectRef` of a pages target with that `zoneId` in the same configuration); it reports that it skipped them.


### Initial provisioning and runtime secrets

Programmatic provider provisioning uses explicit resource identities, approval, dry-run and production gates. Public R2 domains need a consumer-supplied policy verification callback before enablement; SSH access changes are account-wide. Existing mailbox passwords, SSH keys and purge tokens are not implicitly rotated or replaced. Operator-file writes require an existing untracked ignored file and compare the prior contents; retain credentials in a trusted secret store. `hostinger apply-env` replaces the full backend environment and restarts the running app; it is not a partial patch. See [the hosting guide](hosting.md#programmatic-bootstrap-and-runtime-only-updates).

`bundle node-lock` may access npm registry metadata, but never executes npm install scripts; copies only the explicitly included existing source lock after successful audit and checks for concurrent edits. It requires `--yes` and normal protected-environment verification.
