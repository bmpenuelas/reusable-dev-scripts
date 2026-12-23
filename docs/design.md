# Design, development and publication

## Architecture

The CLI separates workflows by project kind. A change for a Swift bundle should not create switches in an Electron builder; browser ZIP packaging is separate from VSIX publication. Compose a few explicit commands instead of introducing a universal workflow language.

| Location | Responsibility |
| --- | --- |
| [src/cli.ts](../src/cli.ts) | Command registry, strict flag parsing, help and dispatch |
| [skills/reusable-dev-scripts/SKILL.md](../skills/reusable-dev-scripts/SKILL.md) / [src/skill.ts](../src/skill.ts) | Npm-distributed adoption skill and explicit, contained project installation |
| [src/types.ts](../src/types.ts) / [src/config.ts](../src/config.ts) | Public config contract, validation and discovery |
| [src/context.ts](../src/context.ts) | Environment selection, bounded hooks, guards and dry-run |
| [src/runtime.ts](../src/runtime.ts) | Consumer tool resolution, argv execution, signals, paths and safe writes |
| [src/result.ts](../src/result.ts) | Executable-only result banners, output preferences and exit-code preservation |
| [src/interaction.ts](../src/interaction.ts) | Non-interactive and interactive modes, `rds`'s own questions and approvals |
| [src/capacitor.ts](../src/capacitor.ts) / [src/android.ts](../src/android.ts) | Native workflow mechanics |
| [src/expo.ts](../src/expo.ts) | Expo/React Native: dev server, web and native exports, prebuild, device runs, local or EAS builds, EAS submit and update, app.json versions, assets |
| [src/metro.ts](../src/metro.ts) | Metro detection for `expo run`, `expo install` and `expo status`: a read-only `/status` probe of the loopback addresses that names the project served, and project-root comparison; injectable probe for tests |
| [src/release.ts](../src/release.ts) | `rds release`: the fixed stage order, built-in kinds, project steps, destination outcomes and resume |
| [src/artifact.ts](../src/artifact.ts) / [src/artifact-check.ts](../src/artifact-check.ts) | Build records checked before publishing; required and forbidden content of a build output |
| [src/lock.ts](../src/lock.ts) / [src/secret-scope.ts](../src/secret-scope.ts) | Project lock, and which child processes receive protected variables |
| [src/signing-inputs.ts](../src/signing-inputs.ts) / [src/doctor.ts](../src/doctor.ts) | Android upload signing inputs and credential files; read-only machine check |
| [src/versions.ts](../src/versions.ts) | Version preflight and monotonic native numbering |
| [src/images.ts](../src/images.ts) / [src/screenshots.ts](../src/screenshots.ts) | Normalized assets, locale outputs, capture and resizing |
| [src/locale-registration.ts](../src/locale-registration.ts) / [src/pbxproj.ts](../src/pbxproj.ts) | Read-only locale declaration checks, and verified, position-preserving Android/Xcode registration |
| [src/archive.ts](../src/archive.ts) | Zip and tar.gz reading that refuses unsafe paths, oversized archives and selected special tar entries; nothing is written there |
| [src/vendor.ts](../src/vendor.ts) | HTTPS downloads pinned by a SHA-256 lock file, with a size limit and redirect rules |
| [src/app-links.ts](../src/app-links.ts) | Association files from explicit identities, with refusal to drop unmanaged declarations |
| [src/serial-ports.ts](../src/serial-ports.ts) | `esp32 ports`: USB serial port listing, native/bridge classification and the choice of the firmware output port; read-only, injectable machine for tests |
| [src/apk.ts](../src/apk.ts) / [src/signing.ts](../src/signing.ts) / [src/firmware-size.ts](../src/firmware-size.ts) | Read-only artifact, keychain identity and firmware budget checks; policy stays with the consumer |
| [src/store.ts](../src/store.ts) / [support/store](../support/store/) | Metadata checks, locked shared Fastlane lanes and Ruby invocation |
| [src/store-msstore.ts](../src/store-msstore.ts) | The Microsoft Store through the `msstore` CLI: listing text, package upload, submit, rollout and the manual-steps checklist; no Ruby, no credentials |
| [src/desktop.ts](../src/desktop.ts) | Separate Electron and Swift operations |
| [src/extensions.ts](../src/extensions.ts) / [src/cloudflare.ts](../src/cloudflare.ts) | Extension publication and explicit deployment targets |
| [src/cloudflare-r2.ts](../src/cloudflare-r2.ts) | `cloudflare setup-r2`: idempotent R2 bucket, CORS and lifecycle reconciliation, bucket-scoped token and S3 credential file; injectable fetcher and Git check for tests |
| [src/cloudflare-zone.ts](../src/cloudflare-zone.ts) | `cloudflare setup-zone` and `zone-status`: validation, a read-then-write plan of DNS records, ref-owned Cache, Redirect and header rules and zone settings; injectable fetcher for tests |
| [src/bundle.ts](../src/bundle.ts) / [src/workspace.ts](../src/workspace.ts) | `bundle node`: self-contained npm application from a workspace package (file selection, vendoring and rewriting of workspace dependencies, manifest); workspace discovery, pnpm catalogs and the small YAML reader |
| [src/cloudflare-releases.ts](../src/cloudflare-releases.ts) | Scoped deployment reads and transitions, and SELECT-only D1 migration inspection |
| [src/seo.ts](../src/seo.ts) / [src/seo-rules.ts](../src/seo-rules.ts) | `seo check` and `checkSeo()`: the per-page and cross-page rules, the rule registry and configuration validation |
| [src/seo-html.ts](../src/seo-html.ts) / [src/seo-site.ts](../src/seo-site.ts) / [src/seo-fetch.ts](../src/seo-fetch.ts) | The tolerant HTML tag scanner, robots.txt and sitemap parsers, and the bounded read-only GET client (manual redirects, size and time limits, no credentials) |
| [src/dev.ts](../src/dev.ts) / [src/wait.ts](../src/wait.ts) | Concurrent prefixed dev processes and TCP/HTTP readiness waits (a local target can be started first) |
| [src/prepare.ts](../src/prepare.ts) | Ordered, partly parallel preparation profiles with skip-when-unchanged fingerprints (also used by `expo prebuild --if-changed`) |
| [src/stale.ts](../src/stale.ts) | Startup check for stale builds in source checkouts; warns and can rebuild before a live command |
| [src/network.ts](../src/network.ts) | LAN address detection behind `net address`, `{lan-address}` and `--host auto` |
| [src/bunny-update.ts](../src/bunny-update.ts) | Ordered routine update of a Bunny route from the project's steps: read, refuse, publish, conditional connect, verify |
| [src/env.ts](../src/env.ts) / [src/env-files.ts](../src/env-files.ts) / [src/prisma.ts](../src/prisma.ts) | Per-environment file lifecycle around a project module, the `@file:` references it resolves, and Prisma migrations from a generated file |
| `test/` (repository checkout) | Synthetic consumer fixtures and regression tests |
| `scripts/smoke-package.mjs` (repository checkout) | Packed distribution/API/CLI consumer checks |

Source is TypeScript; `npm run build` emits JavaScript and declarations to ignored `dist/`. The npm file allowlist ships the executable, compiled modules, shared support files, reference source, agent guidance, examples and docs—not development caches or private configuration. Consumers execute `dist/`; shipped source is for inspection, not an additional compilation requirement.

Process invocations require exit code 0 unless `Invocation.successExitCodes` explicitly lists a tool-specific success convention. Only Windows Explorer reveal currently opts into `[0, 1]`; Gradle, ADB, Capacitor, macOS `open`, Linux `xdg-open` and other tools remain strict. Launch errors, timeouts, output-limit failures and cancellation cannot be converted to success by this list. `Invocation.windowsHide` defaults to true for background tools; Explorer reveal explicitly requests false so its window is visible. These are typed process options, not new configuration fields or CLI flags.

## Make a change

```sh
npm ci
npm run typecheck
npm test
npm run test:package
npm run check
```

The test suite exercises fixture projects, fake external build/upload tools, native version edits, filesystem containment, real Node/npm process behavior, and Windows batch argument handling. It must not act on real application repos or remote accounts. Tests requiring unsupported host features may report an explicit skip; do not describe a skipped check as passed.

The package smoke test explicitly disables inherited npm dry-run mode only for its nested `npm pack --ignore-scripts`, which creates and removes a disposable local tarball. This lets `npm publish --dry-run` run the full prepack checks; it does not disable the outer publication dry-run or contact the registry to publish anything. A regression test runs the smoke with `npm_config_dry_run=true`.

Packing uses a complete buildable snapshot in the disposable smoke workspace, with the real package manifest and unchanged lifecycle definitions. Some npm 10 versions run `prepare` despite `--ignore-scripts`; any such compilation must remain inside that snapshot, never overwrite the live `dist` while parallel tests import it. The regression also checks live executable/module timestamps and sizes stay unchanged. Keep the ignore flag: isolation handles an older npm quirk, not permission to run arbitrary lifecycle hooks in the checkout.

Update the command registry, types/runtime validation, documentation, examples, and relevant tests together; [AGENTS.md](../AGENTS.md#files-to-update-with-a-change) lists the files to check for a change and for a new version. Example configs should be importable and generic. The [command reference](commands.md) describes behavior; do not rely on CLI names alone when changing sequencing or defaults.

## Shared store support

The metadata validator takes application locale/device/path data through an explicit adapter. It does not import application source or embed app identities. Shared Ruby lanes use a consumer-local import shim and gem cache. The [lockfile](../support/store/Gemfile.lock) pins Fastlane; store field/media rules in [specs.mjs](../support/store/specs.mjs) are a versioned snapshot, not permanently current store policy. Review both when upgrading.

Relevant external interfaces:

- [Node child processes](https://nodejs.org/api/child_process.html)
- [Capacitor Assets](https://github.com/ionic-team/capacitor-assets)
- [Fastlane shared Fastfiles](https://docs.fastlane.tools/advanced/Fastfile/)
- [VSCE](https://github.com/microsoft/vscode-vsce)

## Before publishing

1. Run `npm run check`; review failures and explicit skips. CI is configured in `.github/workflows/ci.yml` in the repository checkout, not a substitute for native/account acceptance testing.
2. Validate the relevant native artifacts and remote behavior separately, with appropriate operator approval. Never use a real deployment as a fixture test.
3. Inspect staged/tracked source and `npm pack --dry-run --json` for credentials, personal identities, absolute home/workspace paths, private project references, notes, caches, and accidental release files. Automated portability checks help, but do not prove a repository is free of every secret or personal name.
4. If private material was previously committed, inspect Git history before making a remote public. Removing a working-tree file does not erase history; coordinate any history rewrite with collaborators instead of doing it silently.
5. Confirm the intended package name and hosting metadata. The project uses the [MIT license](../LICENSE); preserve its notice when distributing the package. Verify registry availability and publish permissions before announcing a release; documenting npm installation is not evidence that publication has happened.
6. Build the versioned tarball with `npm pack`, inspect its contents, and install it in an isolated consumer. Commit lockfile/config changes as appropriate; `rds` never commits or publishes the toolkit for you.
7. When authorized to publish, run `npm publish ./reusable-dev-scripts-<version>.tgz` with the inspected tarball from the release commit. The manifest targets the public npm registry. Verify the published version with `npm view reusable-dev-scripts@<version> version` before announcing it. A Git push alone does not publish to npm.

Keep machine-specific paths and credentials in ignored local files or CI secret stores. Public fixtures and examples must use synthetic names and relative paths.

## Hosting automation

Cloudflare Pages project creation and Hostinger Web/Cloud deployment mechanics are shared commands. See [the hosting guide](hosting.md) for typed targets, credentials, dry-run behavior, provider prerequisites, and safety boundaries. Application seeds, mock/demo policy, database migrations at build time, and content-retention decisions remain in the consuming project.


### Provider provisioning modules

[src/cloudflare-provision.ts](../src/cloudflare-provision.ts) provides bounded, explicit Cloudflare API primitives; [src/hostinger-provision.ts](../src/hostinger-provision.ts) provides exact-identity site, SSH and mailbox setup. [src/operator-file.ts](../src/operator-file.ts) safely persists caller-serialized operator files and [src/apple-secret.ts](../src/apple-secret.ts) provides local OAuth signing and expiry inspection. They are public programmatic building blocks, not a generic task engine or provider policy layer.
