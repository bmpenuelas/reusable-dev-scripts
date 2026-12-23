# Configuration patterns

Use an MJS config for imported catalogues and editor assistance, or JSON for data-only configuration. MJS is trusted executable code. The exported [Config type](../src/types.ts) is authoritative; runtime validation lives in [config.ts](../src/config.ts). `// @ts-check` enables JavaScript editor diagnostics where supported.

For a data-only alternative, save `reusable-dev-scripts.config.json`:

```json
{
  "version": 1,
  "vue": { "root": "frontend", "typecheck": "noEmit" }
}
```

Discovery searches upward from the working directory. Within a directory, MJS takes precedence over JSON. An explicit `--config` selects one file, and its directory becomes the configuration root. `--cwd` does not override module roots.

## Result banner preferences

Completion banners are enabled by default. This optional setting disables them for commands using the project configuration:

```js
export default {
  version: 1,
  output: { banners: false },
}
```

The value must be boolean. Use `--banner` to enable a banner for one invocation, `--no-banner` to suppress it, or `RDS_BANNERS=0` / `RDS_BANNERS=1` in CI. Flags override the environment, which overrides this setting. See [result banners](commands.md#result-banners) for nested commands, startup errors, color support and dry-run behavior. The setting changes presentation only; it does not skip checks or suppress underlying tool diagnostics.

## Single-environment projects

Commands that act on a named environment (`cloudflare`, `hostinger`, `hosting`, `env` and `prisma`) need one chosen on purpose, so a deploy or migration never silently targets the wrong place. A project with only one environment does not have to repeat it on every command: set `defaultEnvironment`, and `--env` becomes optional for exactly those commands. `--env` still wins when given.

```js
export default {
  version: 1,
  defaultEnvironment: 'live',
  cloudflare: {
    targets: {
      web: { kind: 'pages', directory: 'dist', projectName: 'example', branch: 'main' },
      api: { kind: 'worker', config: 'wrangler.toml', wranglerEnv: false },
    },
  },
}
```

Pages deployments use the target's `branch` (otherwise `main` for `production` and the environment name for anything else), and `wranglerEnv` chooses the Wrangler environment of a Worker (a name, or `false` for none). Builds, native commands, Capacitor, Android, stores and the other modules never use `defaultEnvironment`: their environment stays `development` unless `--env` is passed, so the default cannot switch on production guards for a build. Name the default `production` (or list it in `production.environments`) when its commands should keep requiring `--allow-production` and your verification hooks; any other name is unprotected. Hosting reset still refuses protected environments and needs its exact confirmations.

A project that has no notion of environments does not need a name at all. When the configuration has no `production` section, no `env` module and no per-environment target overrides (`environments` on a Cloudflare or Hostinger target), `cloudflare` and `hostinger` commands use the neutral environment `default` without `--env` or `defaultEnvironment`. In that case the Pages branch is `main` unless the target sets `branch`, and Workers get no Wrangler `--env` unless the target sets `wranglerEnv`. `prisma`, `env` and hosting reset never fall back: they touch data or per-environment files, so they always need `--env` or `defaultEnvironment`. As soon as the project configures environments, the fallback stops applying and an explicit environment is required again.

## External store credentials

Keys can remain outside a checkout. Explicitly opt in for the two credential filename fields, using absolute environment-provided paths:

```js
export default {
  version: 1,
  store: {
    root: 'store',
    locales: ['en-US'],
    androidId: 'com.example.app',
    allowExternalCredentials: true,
    playKey: process.env.PLAY_SERVICE_ACCOUNT_KEY,
    appleKey: process.env.APP_STORE_CONNECT_KEY,
  },
}
```

Only `playKey`/`appleKey` accept this exception. Relative filenames still resolve inside the config root; `../` traversal is not enabled. Key contents are not loaded by config import or dry-run, copied into the project, or printed by rds. Fastlane reads them only during the requested real operation. Leave the opt-in off when project-contained keys are sufficient. Outputs and cleanup paths always remain contained. An undefined field falls back to `SUPPLY_JSON_KEY`/`APP_STORE_CONNECT_API_KEY_PATH` and then to the default key file, `fastlane/play-service-account.json` or `fastlane/app-store-connect-api-key.json` under the store root, so neither field is needed for those standard sources. Keep a key file in the checkout ignored by Git.

To refuse keys inside the checkout, set `requireExternalCredentials: true`: the key must then be an existing file outside the project (absolute paths are accepted). `android.signing.requireExternal` does the same for the keystore.

## Keep secrets from other tools

Child processes inherit the whole environment by default. List variables that only certain tools may see; every other child that rds starts, hooks and prepare steps included, gets an environment without them:

```js
protectedEnv: {
  SUPPLY_JSON_KEY: ['fastlane'],
  APP_STORE_CONNECT_API_KEY_PATH: ['fastlane'],
  CLOUDFLARE_API_TOKEN: ['wrangler'],
  'MY_PRIVATE_*': [],
}
```

Tools: `gradle`, `fastlane`, `vsce`, `ovsx`, `wrangler`, `electron-builder`, `eas`. The variables of `android.signing` are protected for `gradle` without being listed. A release step receives one only by naming it in `secrets`. `rds exec` and `platformio` run your own command and pass everything through. This limits accidents and careless logging; it does not stop a malicious script from reading files.

## Releases

```js
android: {
  appId: 'com.example.app',
  signing: { variables: { storeFile: 'UPLOAD_STORE_FILE', storePassword: 'UPLOAD_STORE_PASSWORD', keyAlias: 'UPLOAD_KEY_ALIAS', keyPassword: 'UPLOAD_KEY_PASSWORD' }, propertiesFile: 'android/keystore.properties', requireExternal: true },
},
artifactChecks: {
  'app-staging': { require: [{ files: 'base/assets/**', contains: ['https://api-staging.example.com'] }], forbid: [{ files: '**/*.map' }] },
},
release: {
  targets: {
    android: {
      kind: 'android-internal',
      bump: 'patch',
      environments: {
        staging: { after: { build: [{ command: ['rds', 'artifact', 'check', '--artifact', '{artifact}', '--profile', 'app-staging', '--env', '{env}'] }] } },
      },
    },
    npm: {
      kind: 'custom',
      bump: 'patch',
      build: { command: ['npm', 'pack', '--pack-destination', 'release'], artifact: 'release/example-{version}.tgz' },
      publish: { command: ['npm', 'publish', '{artifact}'], check: ['node', 'scripts/is-published.mjs', '{version}'], secrets: ['NPM_TOKEN'] },
      after: { publish: [{ command: ['node', 'scripts/tag-release.mjs', '{version}'] }] },
    },
  },
},
```

`{artifact}` inside a step is the absolute path of the built file. See [Releases](commands.md#releases) for stages, resume and unknown outcomes.

A Microsoft Store target is `{ kind: 'msstore', submit?: 'draft' | 'commit', flight?: '<flight id>', rollout?: 0-100, arch?: 'x64' | 'arm64', listing?: boolean }`. `submit: 'draft'` (the default) leaves a pending submission for you to look at in Partner Center. `submit: 'commit'` submits it for certification: with `flight` to that package flight only, without it to everyone, which needs `acknowledge` on the target and `--acknowledge` on the command. `listing: false` skips the listing text upload (a flight never uploads it).

## Store account access

A working key is only half of the setup: the account behind it must be allowed to touch the app. The labels below are the Play Console and App Store Connect names at the time of writing, not an official Google or Apple reference, so check the console if one differs.

**Google Play.** Enable the *Google Play Android Developer API* in the Google Cloud project that owns the service account, then invite the service account's email in Play Console → *Users and permissions* → *Invite new users*. Prefer **App permissions** for this one app over account-wide access, and do not make the account an admin. Tick:

| Checkbox (App permissions) | Needed for |
| --- | --- |
| View app information and download bulk reports (read-only) | `store doctor`, `pull`, `verify` (`verify` opens a Play edit and always aborts it) |
| Manage store presence | `upload-listing` (text and graphics) |
| Release apps to testing tracks | `upload-build --platform android` (internal track) |
| Manage testing tracks and edit tester lists | Some setups need it for track uploads; tick it if the build upload is refused |

*Create, edit, and delete draft apps* (an account-level permission) is only needed while the app is still a draft in Play Console. rds never releases to production or other public tracks, so *Release to production, exclude devices, and use Play App Signing* is not needed; add it only if Play itself refuses an operation. The app must already exist with at least one uploaded build, and new permissions can take a while to apply.

`The caller does not have permission` from `store doctor` means the service account has no access to this app yet, for example a key shared with another app of the same developer account that was never invited to this one.

**App Store Connect.** Use a team API key (Users and Access → Integrations → App Store Connect API) with the **App Manager** role, which covers `upload-listing` and TestFlight uploads. A narrower role is not guaranteed to work. The key is saved as Fastlane JSON (`key_id`, `issuer_id`, `key`, `in_house`), and one team key serves every app of that team.

**Microsoft Store.** Set `store.msstoreId` (the 12-character product ID of the app reserved in Partner Center) to turn on `--platform msstore`; the rest is optional:

```js
store: {
  root: 'store',
  locales: ['en-US', 'it', { app: 'pt', android: 'pt-BR', ios: 'pt-BR', msstore: 'pt-br' }],
  msstoreId: '9EXAMPLE0000',
  msstoreRoute: 'electron-appx', // how the package is made: electron-appx (default), electron-msix or pwa
  msstorePwa: { url: 'https://app.example.com/', publisherDisplayName: 'Example Ltd' }, // the pwa route: the deployed site (PWABuilder fetches it)
  msstorePackage: 'release/desktop/*.appx', // .msix, .msixbundle, .msixupload or .appx; {env} and {version} expand; default by route
  msstoreIdentity: { name: 'Example.App', publisher: 'CN=00000000-0000-0000-0000-000000000000' }, // Partner Center → Product identity
},
```

`msstoreRoute` chooses how the package is made, and all three routes end in the same `store archive`, `upload-build`, `upload-listing` and `submit`. `electron-appx` (default) builds with electron-builder's `appx` target (`electron build --platform windows --format appx`) and uploads the `.appx` as it is, through msstore's Electron project route. `electron-msix` builds the same package, renames it to `.msix` and uploads that file; Partner Center accepts `.appx` itself, and whether it takes a renamed file is unverified. `pwa` has PWABuilder package the deployed site (`rds store package`, which runs `msstore init <url>`): it needs `msstorePwa.url` (public HTTPS; PWABuilder cannot reach localhost) and takes the package identity from the Partner Center app (nothing to copy into the build); `msstorePwa.publisherDisplayName` (else the one saved with `msstore settings setpdn`) and `msstorePwa.output` (default `release/msstore-pwa`, a folder rds owns and cleans) are optional. A package made another way, such as one you built with PWABuilder by hand, is named with `msstorePackage`.

`msstoreLocales: ['en-US', 'fr']` (app codes from `locales`) limits the Store listing to those languages when the Store text exists in fewer languages than the apps; the others get no folder, check, upload or screenshot requirement, and the default Store language must be one of them. `defaultLocales.msstore` names the default Store language; otherwise it is the one whose App Store folder is the default. The package version is the `versionPackage` (or `electron.root`) `package.json` version as `major.minor.patch.0`.

**Microsoft Store account access.** `rds` never signs in to Partner Center and never stores or passes a credential: set the account up once with the `msstore` CLI. Install it (`winget install "Microsoft Store Developer CLI"`, Homebrew or the release archive), link a Microsoft Entra tenant to your Partner Center account (a plain Microsoft account is not enough), register an application in that tenant with a client secret or a certificate, add it in Partner Center → Account settings → User management → Microsoft Entra applications with the **Manager** role, and run `msstore reconfigure --tenantId <tenant ID> --sellerId <seller ID> --clientId <application ID> --clientSecret <secret>` yourself in your own terminal (`--certificateThumbprint <thumbprint>` replaces the secret; a secret typed on a command line stays in your shell history, so prefer a certificate or clear the history; `msstore reconfigure --help` lists the other options). The CLI keeps those in the operating system's credential store, never in a project file. Then `rds store doctor --platform msstore` proves the app can be read. `msstore` can only update an app that already exists and was published once, with a free price; the app name, first submission, age rating, privacy policy URL, support contact, prices and screenshots are Partner Center work (`rds store manual --platform msstore` lists them and detects what it can).

## Minimal Vue application

```js
// @ts-check
import { defineConfig } from 'reusable-dev-scripts'

export default defineConfig({
  version: 1,
  vue: { typecheck: 'noEmit' },
})
```

Run `npm exec -- rds vue build`. Keep normal development servers and simple lint/test aliases direct when they need no shared helper implementation.

## Expo application

```js
export default defineConfig({
  version: 1,
  production: { environments: ['production'] },
  expo: {
    root: 'apps/mobile',
    // app.config.* reads APP_ENV to choose the bundle id, name, API URL and icons of the environment.
    // {lan-address} is this machine's address on the local network, so app.config.* can point a phone at services on this computer.
    environment: { APP_ENV: '{env}', APP_LAN_ADDRESS: '{lan-address}' },
    export: { output: 'dist' },
    build: { provider: 'local' },
    eas: { buildProfiles: { production: 'store' }, channels: { staging: 'preview' } },
    assets: { source: 'artwork/icon.png', outputs: [{ path: 'assets/images/icon.png', width: 1024 }] },
  },
  cloudflare: { targets: { web: { kind: 'pages', directory: 'apps/mobile/dist', projectName: 'example-web' } } },
})
```

Keep `app.config.*` the single place that maps an environment to app identity; rds only sets the variables. With `workflow: 'managed'` (default) `ios/` and `android/` are generated by `expo prebuild` and belong in `.gitignore`; `bare` projects commit them and rds never regenerates them. EAS profiles live in the app's `eas.json`; `expo.eas` only names which profile or channel an environment uses.

Per-environment native client files that the provider issues, such as Firebase's `google-services.json` and `GoogleService-Info.plist`, can stay ignored files that the app config picks by environment. Pass the absolute path through `expo.environment` and let `app.config.*` use it only when it is set and exists (`{root}` and `{env}` expand):

```js
export default {
  expo: {
    environment: {
      APP_GOOGLE_SERVICES_FILE: '{root}/.gitignored/firebase/google-services.{env}.json',
      APP_GOOGLE_SERVICE_INFO_PLIST: '{root}/.gitignored/firebase/GoogleService-Info.{env}.plist',
    },
    prebuildInputs: ['.gitignored/firebase/*.{env}.*'],
  },
}
```

The `prebuildInputs` entry (`{env}` expands, `*` matches within a segment, missing files are fine) makes `prebuild --if-changed` regenerate when a file is added or replaced. Private provider keys (the FCM service account, the APNs `.p8`) are not app inputs: reference them from the environment files with `@file:` (see [commands](commands.md#environment-files)). EAS cloud builds only see files that are uploaded with the project, so an ignored file is missing there unless it is provided as an EAS file variable.

If the app config reads additional files, list them in `expo.prebuildInputs` for `expo prebuild --if-changed`, for example `['apps/mobile/.env.{env}']`. Use non-empty paths inside the config root; `{env}` expands to the selected environment.

## Workspace paths

For an app whose application ID differs per environment, set `android.appIdByEnv` (for example `{ development: 'com.example.app.development', production: 'com.example.app' }`); the selected `--env` picks the entry and `appId` is the fallback.

For APK installation, set `android.appId` to the APK's actual application ID, including a debug suffix when configured in Gradle. For example, an app whose release/Capacitor/store ID is `com.example.app` and whose debug variant adds `.debug` uses `android: { appId: 'com.example.app.debug' }` for its debug install workflow. This setting controls package verification and the target of an explicitly approved `--replace`; it does not rename the native project or store listing.

```js
export default {
  version: 1,
  vue: { root: 'apps/mobile', typecheck: 'build' },
  capacitor: {
    root: 'apps/mobile',
    packageJson: 'apps/mobile/package.json',
    platforms: ['android', 'ios'],
  },
  android: { root: 'apps/mobile/android', appId: 'com.example.app' },
}
```

Module `root` values are relative to the config directory. Module-internal paths are usually relative to that module root; explicitly documented exceptions such as `capacitor.packageJson` and store credential paths are config-root-relative. Paths must remain inside the project. Use `--cwd apps/mobile` to select a working directory while still discovering the root config.

## Environments are not platforms or distribution variants

| Concept | Example | Meaning |
| --- | --- | --- |
| Deployment environment | `--env staging` | Environment label for commands, mappings and protected-operation checks |
| Vite mode | `--mode production` | Vite configuration/env-file mode; not deployment authorization |
| Platform | `--platform ios` | Native target or desktop platform, as supported by the command |
| Distribution variant | generated Store/direct source roots | Application-owned source, entitlements, IDs and distribution policy |

`--env` does not rewrite `NODE_ENV`. Without an explicit mode, a Vue build uses the configured environment-to-mode mapping, then an explicit environment name, or production when neither flag was supplied.

```js
export default {
  version: 1,
  vue: {
    modes: { development: 'development', staging: 'staging', production: 'production' },
  },
  capacitor: {
    platforms: ['android', 'ios'],
    environment: { VITE_DEPLOY_ENV: '{env}' },
    environmentByPlatform: {
      android: { VITE_APP_TARGET: 'android' },
      ios: { VITE_APP_TARGET: 'ios' },
    },
  },
}
```

The variable names above are application conventions, not magic `rds` settings. Your frontend/native config must read them. Default web builds receive the mapping, and native CLI/post-sync steps receive it too.

## Connect bounded hooks

The script/alias names below stand for **your existing application-owned commands**. They are not generated by `rds`:

```js
export default {
  version: 1,
  production: {
    environments: ['production'],
    verify: [['node', 'scripts/verify-release-approval.mjs', '{env}']],
  },
  capacitor: {
    root: 'app',
    platforms: ['android', 'ios'],
    prepareByEnv: {
      staging: [['node', 'scripts/prepare-native-env.mjs', 'staging']],
      production: [['node', 'scripts/prepare-native-env.mjs', 'production']],
    },
    buildByPlatform: {
      android: ['npm', 'run', 'build:native:android'],
      ios: ['npm', 'run', 'build:native:ios'],
    },
    afterBuild: [['node', '{root}/scripts/generate-native-resources.mjs', '{platform}']],
    afterSync: [['node', '{root}/scripts/post-sync.mjs', '{platform}']],
    verify: [['node', '{root}/scripts/verify-native.mjs', '{platform}']],
  },
}
```

Hooks are argv arrays, not shell strings. Only `{root}`, `{env}`, and `{platform}` are substituted. Spaces remain within argument values; shell operators are not executed. Windows batch execution has additional control-character restrictions; prefer Node executables for hooks.

Production verification runs before protected mutations in the config root. Capacitor preparation runs there too. Builds, after-build hooks and post-sync verification run in the Capacitor root. Custom build hooks replace the default Vue build and must include their own typechecking. `--skip-build` does not skip preparation or verification. See [execution order](commands.md#capacitor).

Use `afterBuild` for application-owned resource generation that must follow the web build and precede Capacitor sync/copy. It also works with the default Vue build, so no custom build wrapper is needed just for that ordering. It is skipped with `--skip-build` and runs once per selected platform.

## Normalize native resources at the boundary

Keep catalogue parsing and artwork composition local. Pass normalized inputs rather than making shared tooling understand application-specific source layouts:

```js
export default {
  version: 1,
  capacitor: {
    assets: {
      source: 'assets/icon.png',
      background: '#ffffff',
      outputs: [{ path: 'public/icon-192.png', width: 192 }],
    },
    locales: {
      defaultLocale: 'en',
      locales: {
        en: { title: 'Example', greeting: 'Hello %1$s' },
        es: { title: 'Ejemplo', greeting: 'Hola %1$s' },
      },
      targets: [
        { format: 'android', directory: 'android/app/src/main/res', keys: { app_name: 'title', greeting: 'greeting' } },
        { format: 'apple', directory: 'ios/App/App', keys: { app_name: 'title', greeting: 'greeting' } },
      ],
    },
  },
}
```

An MJS config can import a local catalogue adapter that returns this data shape. Keep custom widget data and store copy in the application. Add separate targets to emit ordinary watch/widget string files, and `file: 'InfoPlist.strings'` to translate Info.plist values.

Two further pieces are optional. [Locale registration](commands.md#locale-registration) checks that Android and Xcode declare the languages, and `register-locales` maintains those declarations for the standard native layout. Asset `copies` place files that no generator places, and `capacitor assets --check` reports stale ones. Copy paths are relative to `capacitor.root`; in a monorepo a destination may leave it for a sibling folder, but never the config root:

```js
export default {
  version: 1,
  capacitor: {
    assets: {
      source: 'assets/icon.png',
      copies: [
        { source: 'assets/favicon.svg', path: 'public/favicon.svg' },
        { source: 'ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png', path: 'ios/App/WatchApp/Assets.xcassets/AppIcon.appiconset/AppIcon.png', normalize: 'png' },
      ],
    },
    localeRegistration: {
      locales: ['en', 'es'],
      android: {},
      ios: { targets: [{ name: 'App', files: ['InfoPlist.strings'] }] },
    },
  },
}
```

Run `rds capacitor check-locales` and `rds capacitor assets --check` in CI. Keep artwork composition, watch layouts, pruning of unused generator output and target membership decisions in the project.

## Separate deployment mechanics from application policy

```js
export default {
  version: 1,
  cloudflare: {
    targets: {
      api: {
        kind: 'worker',
        root: 'backend',
        config: 'wrangler.toml',
        secretsFile: '.secrets/worker.env',
        secretNames: ['SESSION_SECRET', 'SERVICE_API_KEY'],
        // Optional project rules for push-secrets (provenance, strength, derived values); see the Cloudflare command reference.
        secretsModule: 'scripts/worker-secrets.mjs',
        // Optional, for the local Worker commands (migrate-d1 --local, seed-d1, types): the D1 database, its local seed file and the generated types file.
        d1Database: 'example-db',
        d1Seed: 'seed/dev.sql',
        typesFile: 'worker-configuration.d.ts',
        // Alternatively to secretNames: named subsets for `push-secrets --group <name>`.
        secretGroups: { core: ['SESSION_SECRET'], payments: ['SERVICE_API_KEY'] },
      },
      website: {
        kind: 'pages',
        directory: 'web/dist',
        projectName: 'example-website',
      },
      // `rds cloudflare setup-r2 --target media --env staging --yes`
      media: {
        kind: 'r2',
        bucket: 'example-media-staging',
        accountId: '0123456789abcdef0123456789abcdef',
        jurisdiction: 'eu',
        locationHint: 'weur',
        cors: [{ origins: ['https://app.example.com'], methods: ['GET', 'PUT'], headers: ['content-type'], exposeHeaders: ['ETag'], maxAgeSeconds: 3600 }],
        lifecycle: [{ id: 'expire-uploads', prefix: 'tmp/', deleteAfterDays: 1 }, { id: 'abort-multipart', abortMultipartAfterDays: 7 }],
        credentials: { file: '.secrets/r2-staging.env', tokenName: 'example-media-staging-s3', access: 'read-write' },
        environments: { production: { bucket: 'example-media', credentials: { file: '.secrets/r2-production.env', tokenName: 'example-media-s3' } } },
      },
    },
  },
}
```

An `r2` target is used by `setup-r2` and read-only `r2-status`. `bucket` is 3-63 lowercase letters, digits and hyphens (no hyphen at either end). `accountId` (32 hexadecimal characters) can instead come from `CLOUDFLARE_ACCOUNT_ID` in `cloudflare.credentialsFile`, as for `setup-pages`. `jurisdiction` is `default`, `eu` or `fedramp`; `locationHint` is `wnam`, `enam`, `weur`, `eeur`, `apac` or `oc` and only matters when the bucket is created. `cors` is a non-empty list of rules: `origins` are `https://host[:port]` (no path or wildcard; `http://localhost[:port]` is accepted only when the command runs for `development`), `methods` are `GET`, `PUT`, `HEAD`, `POST`, `DELETE`, `headers` (`*` allowed) and `exposeHeaders` are header names, `maxAgeSeconds` is 0-86400. `lifecycle` rules have a distinct `id`, an optional `prefix` (default: every object) and at least one of `deleteAfterDays` and `abortMultipartAfterDays` (whole days). Both lists are the bucket's complete rule sets. `credentials.file` is a project-relative dotenv file that Git must ignore; `tokenName` names the account token; `access` is `read-write` (default) or `read`. The provisioning `CLOUDFLARE_API_TOKEN` needs Workers R2 Storage Write on the account, and Account API Tokens Write for `credentials` (otherwise the command prints the dashboard steps to create the token yourself).

Select a target and explicit environment when invoking a Cloudflare command (`types` needs none). Keep account configuration, domains, header policy and secret generation local. See [Cloudflare commands](commands.md#cloudflare) and the [safety model](safety.md) before deploying.

## Cloudflare zone rules

A `kind: 'zone'` target describes the DNS records, rules and settings of a proxied zone, for example a Node origin behind Cloudflare. [examples/zone.config.mjs](../examples/zone.config.mjs) is a complete configuration; this is its shape:

```js
cloudflare: {
  credentialsFile: '.secrets/deployment.env',
  targets: {
    site: {
      kind: 'zone', zoneId: '0123456789abcdef0123456789abcdef',
      records: [{ type: 'CNAME', name: 'app', content: 'origin.example.net', proxied: true }],
      cacheRules: [{ ref: 'rds_cache_html', expression: 'not http.cookie contains "session="', cache: true, edgeTtl: { mode: 'respect_origin' } }],
      redirectRules: [{ ref: 'rds_www', expression: '(http.host eq "www.example.com")', target: 'concat("https://example.com", http.request.uri.path)', status: 301, preserveQueryString: true }],
      headerRules: [{ ref: 'rds_headers', expression: 'true', set: { 'X-Content-Type-Options': 'nosniff' }, remove: ['Server'] }],
      settings: { alwaysUseHttps: true, minTlsVersion: '1.2', crawlerHints: true },
    },
  },
}
```

Run `rds cloudflare setup-zone --target site --env staging --yes` (`--dry-run` first), and `rds cloudflare zone-status --target site --env staging` to see drift. A zone target is used only by these two commands, and environments can override any field.

- `zoneId` is required (32 hexadecimal characters). `records` take `type` (`A`, `AAAA`, `CNAME`, `TXT`), `name` (`@`, a name relative to the zone, or a full host name), `content`, optional `proxied`, `ttl` (1 for automatic, else 30-86400; proxied records are automatic) and `comment`. Missing records are created. A record of the same type and name with other content or proxying is drift: the command fails unless `--update-records`. Nothing is ever deleted.
- `cacheRules` (phase `http_request_cache_settings`): `ref`, `description`, `expression`, `cache`, `edgeTtl` (`mode` `respect_origin`, `override_origin` (needs `default`) or `bypass_by_default`; `statusCodeTtl` as `{ code, ttl }`), `browserTtl` (`respect_origin`, `override_origin` with `default`, or `bypass`), `serveStale`, `respectStrongEtags` and `cacheKey` (`ignoreQueryStringsOrder`, `excludeQueryStrings` as names or `'*'`, `includeCookies`). TTLs are whole seconds up to 31536000. Matching cache rules apply in order and a later rule overrides an earlier one, so put a bypass (for example `/api/`) after the rules it must win over.
- `redirectRules` (phase `http_request_dynamic_redirect`): `target` is a static `http(s)` URL or path, or an expression that starts with a function such as `concat(` or `wildcard_replace(`; `status` is 301, 302, 307 or 308; `preserveQueryString` defaults to false.
- `headerRules` (phase `http_response_headers_transform`): `set` (name to value) and `remove` (names); a rule needs at least one.
- `wafCustomRules` (phase `http_request_firewall_custom`): `ref`, `description`, `expression`, `action` (`block`, `challenge`, `js_challenge`, `managed_challenge`, `log`) and, for `block`, an optional `response: { status (400-499), contentType, content }`.
- `rateLimitRules` (phase `http_ratelimit`): `ref`, `description`, `expression`, `action`, `requests`, `period` (seconds), `mitigationTimeout` (seconds), optional `characteristics` (default `['cf.colo.id', 'ip.src']`) and `countingExpression`.
- `plan` (default `free`): the Cloudflare plan the two lists above are checked against, before any request. A known plan that is exceeded fails (free) or warns (the others); an unknown plan name warns that the limits were not checked.

  | `plan` | WAF custom rules | Rate limit rules | `period` (s) | `mitigationTimeout` (s) | Status |
  | --- | --- | --- | --- | --- | --- |
  | `free` | 5 | 1 | 10 | 10 | from the task brief; not re-checked against the Cloudflare docs |
  | `pro` | 20 | 2 | 10, 60 | 10, 60, 3600, 86400 | unverified, warns only |
  | `business` | 100 | 5 | 10, 60, 120, 300, 600 | any | unverified, warns only |
  | `enterprise` | 1000 | 100 | 10, 60, 120, 300, 600, 3600 | any | unverified, warns only |

  The rule bodies follow the Rulesets API (`action`, `expression`, `action_parameters.response`, `ratelimit.{characteristics, period, requests_per_period, mitigation_timeout}`) from memory of the reference; they were not verified against the live API, and which actions the Free plan allows for rate limiting is not checked.
- `settings`: `alwaysUseHttps`, `tls13`, `http3`, `brotli`, `crawlerHints`, `earlyHints` (booleans), `minTlsVersion` (`'1.0'` to `'1.3'`) and `securityLevel`. Each is sent to the zone settings endpoint of the same name only when the current value differs.
- A `ref` is 1-50 lowercase letters, digits and underscores and must be distinct across all rule lists. `expression` is 1-4096 characters. rds manages exactly the rules whose `ref` is configured; all other rules in a phase keep their content and position, new rules are appended. `--prune` removes rules whose `ref` starts with `rds_` and is no longer configured, so give rules you want pruned that prefix. If you already manage a rule in the dashboard, give it the same `ref` to adopt it (an existing rule without a `ref` is never touched).

The token in `credentialsFile` (`CLOUDFLARE_API_TOKEN`) needs, for the zone: Zone DNS Edit (records), Zone Settings Edit (settings), and edit access to the rulesets that are configured: Cache Rules, Response Header Transform Rules (Transform Rules) and Single Redirect rules (the permission names in the dashboard vary a little, and "Config Rules" access is not needed unless you also manage those yourself). Scope the token to the one zone. See [the hosting guide](hosting.md#cloudflare-zone-rules).

## Pin downloaded files

```js
export default {
  version: 1,
  vendor: {
    lockFile: 'vendor.lock.json',
    files: [
      { path: 'localScripts/example.min.js', url: 'https://example.com/example.min.js' },
      { path: 'localScripts/skins/dark.js', url: 'https://example.com/skins/dark.js' },
    ],
  },
}
```

Run `rds vendor update` once and commit the files with `vendor.lock.json`; run `rds vendor check` in CI. See [pinned downloads](commands.md#pinned-downloads).

## Build settings

Add `buildSettings` to compile something into one kind of build only, for example diagnostics in a build that can never be released. Entries are `NAME=value` strings per platform: Xcode build settings on iOS (kinds `all`, `release`, `testflight-only`) and Gradle project properties on Android (kinds `all`, `debug`, `release` and any name you define, selected with `android build --kind <name>`). Nothing is applied unless configured, and signing, version and build-configuration settings are rejected. See [Build settings](commands.md#build-settings).

```js
buildSettings: {
  android: { 'internal-only': ['diagnostics=true'] },
  ios: { 'testflight-only': ['SWIFT_ACTIVE_COMPILATION_CONDITIONS=$(inherited) DIAGNOSTICS'] },
}
```

## Store media

Add `media` next to `store` to make every store image from designs you own, and run the steps in [Store media](commands.md#store-media). `locales` default to `store.locales`, so a project that already configures its store languages only chooses what to produce:

```js
media: {
  platforms: ['android', 'ios', 'msstore'],
  exclude: ['android.wear'],
  sizes: { 'ios.iphone': [1284, 2778] },
  designs: { 'android.icon': 'base/icon.svg' },
  capture: {
    module: 'scripts/media-capture.mjs',
    baseUrl: 'http://localhost:5173',
    scenes: [{ id: 'home', viewport: { width: 1920, height: 1080 } }],
  },
  scenes: { 'msstore.screenshots': ['home'] },
  custom: [{ id: 'web.share', platform: 'web', width: 1200, height: 630, format: 'jpeg', localized: false, directory: 'artwork/web' }],
  clock: '2026-01-01T09:00:00Z',
  viewer: { port: 5177 },
}
```

The capture module is yours:

```js
export async function prepare({ context, locale, baseUrl }) {
  await context.route('https://api.example.com/**', route => route.fulfill({ json: { demo: true } }))
}
export async function scene({ page, scene, locale, baseUrl }) {
  await page.goto(`${baseUrl}/?lang=${locale}&scene=${scene.id}`)
  await page.waitForLoadState('networkidle')
}
```

Keep what is specific to your app (the demo data, the layout, the words) in `media.root`, the capture module and these settings; rds only knows the stores' rules and the mechanics.

## SEO and social-sharing audit

`rds seo check` audits the metadata that search engines and link previews read, for any website. Targets are named; each is a `baseUrl` with optional `urls`, built `files`, and tuning. See [examples/seo.config.mjs](../examples/seo.config.mjs) and the [command reference](commands.md#seo-check) for every rule.

```js
seo: {
  targets: {
    site: {
      baseUrl: 'https://example.com',
      urls: ['/', '/about'],
      crawl: { fromSitemap: 10, sample: 'spread' },
      botUserAgents: ['Twitterbot/1.0', 'facebookexternalhit/1.1', 'Slackbot-LinkExpanding 1.0', 'Discordbot/2.0'],
      ogImage: { minWidth: 1200, minHeight: 630 },
      requireJsonLdTypes: ['Organization'],
      rules: { 'og-site-name': 'warn', icon: 'off' },
      environments: { staging: { baseUrl: 'https://staging.example.com', expectIndexable: false } },
    },
    built: { baseUrl: 'https://example.com', files: ['dist/**/*.html'] },
  },
}
```

Fields of a target (all optional, but a target needs a `baseUrl`, `urls` or `files`):

- `baseUrl`: an http(s) URL without credentials. `{env}` expands to the environment name and `{lan-address}` to this machine's [LAN address](commands.md#local-network-address), as in wait targets. Relative `urls` (and `robots.txt`, the sitemap and canonical origin checks) use it.
- `urls`: paths resolved against `baseUrl`, or absolute http(s) URLs. Without `urls` and `files`, the `baseUrl` itself is checked.
- `files`: built HTML files or globs, relative to the configuration root, checked offline. Use a glob such as `dist/**/*.html` so the web root is known.
- `sitemap`: `true` (default with a `baseUrl`; `/sitemap.xml`), a path or URL, or `false`. `robots`: `false` skips `robots.txt`. `crawl: { fromSitemap, sample }`: up to `fromSitemap` (default 0) more URLs from the sitemap, `'first'` (default) or `'spread'`.
- `userAgent` (default `rds-seo-check/1.0`), `botUserAgents` (each page is fetched again with these and differences are reported), `headers` (extra request headers for same-origin requests; credential-looking names such as `Authorization`, `Cookie` or `*-token` are refused).
- `expectIndexable` (default true), `title` and `description` (`{ min, max }` in characters, defaults 10-60 and 50-160), `ogImage` (`{ minWidth, minHeight, check }`, default 1200x630 and `check: true`), `requireJsonLdTypes`.
- `rules`: a map from [rule id](commands.md#seo-check) to `'error'`, `'warn'` or `'off'`. Unknown ids are rejected.
- `timeout` (seconds per page including redirects, default 10), `maxBytes` (largest HTML read, default 2 MiB), `slowMs` (response time that warns, default 1500) and `concurrency` (default 4, at most 16).
- `environments.<name>`: any of the fields above, replacing the target's value for that `--env`. `rules` and `headers` are merged key by key.
- `defaultEnvironment`: the environment whose overrides apply when `--env` is omitted; it wins over the top-level `defaultEnvironment`, and `--env` wins over it. `false` runs the base target with no override (it then cannot use `{env}` in `baseUrl`). Without it, a target that has `environments` or `{env}` still needs `--env` (or the top-level default).

## Local services, environment files and migrations

A backend/frontend repository can replace its hand-written dev, wait, environment and migration scripts with the sections it needs. `wait.targets.<name>.start` only runs for unresponsive loopback targets; a protected environment needs `--allow-production` before the start command runs. Project policy stays in the module referenced by `env.module`. See [services.config.mjs](../examples/services.config.mjs) and the [local development reference](commands.md#local-development).

```js
export default {
  version: 1,
  env: { module: 'scripts/environments.mjs' },
  dev: { processes: [{ name: 'api', command: ['npm', 'run', 'dev', '--workspace', 'backend'] }], prepare: 'dev' },
  wait: { targets: { database: { variable: 'DATABASE_URL', envFile: 'backend/.env', start: ['docker', 'compose', 'up', '-d', '--wait', 'db'] } } },
  prepare: { steps: { env: { command: ['rds', 'env', 'generate', '--env', 'development'] }, install: { command: ['npm', 'install'], inputs: ['package.json', 'backend/package.json'], creates: ['node_modules'] }, database: { command: ['rds', 'wait', 'tcp', '--target', 'database'] } }, profiles: { dev: ['install', 'env', 'database'] } },
  prisma: { root: 'backend', envFile: 'backend/.env.{env}' },
  bunny: { update: { staging: { inspect: ['npm', 'run', 'staging:bunny', '--', 'update-state'], publish: ['npm', 'run', 'staging:bunny', '--', 'deploy', '--confirm', 'example-zone'], connect: ['npm', 'run', 'staging:bunny', '--', 'apply', '--confirm', 'example-zone', '--approve-proxy'], verify: ['npm', 'run', 'staging:bunny', '--', 'test', '--live'] } } },
  platformio: { root: 'firmware' },
  production: { environments: ['production'], verify: [['rds', 'env', 'check', '--env', '{env}']] },
}
```

## Node bundles

`bundles` describes self-contained npm application directories built from one workspace package: for hosts that run `npm install --omit=dev && node entry` (such as Hostinger managed Node.js) and cannot resolve `workspace:`, `link:` or `file:` dependencies on sibling packages. [examples/bundle.config.mjs](../examples/bundle.config.mjs) is a complete configuration.

```js
bundles: {
  api: {
    package: 'apps/api',
    require: [{ path: 'apps/api/dist/main.js', hint: 'run the API build first' }],
    include: [{ from: 'apps/api/.env.{env}', to: '.env' }],
    keepDevDependencies: ['prisma'],
    scripts: { start: 'node dist/main.js', postinstall: null },
    packageJson: { engines: { node: '>=22' } },
    environments: { production: { output: 'deploy/api-production' } },
  },
}
```

Run `rds bundle node --target api --env staging` (add `--dry-run` for the plan). An existing lock explicitly included as `package-lock.json` can be refreshed with `rds bundle node-lock --target api --env staging --yes`; it audits before copying the source lock. Settings, which `environments.<env>` can override one by one:

- `package` (required): the workspace package directory, relative to the config root. `output`: default `deploy/{name}-{env}` (`deploy/{name}` when no environment is involved); `{name}` and `{env}` expand; it must stay inside the project (symlinks included), must not contain a copied file, and is deleted and rewritten on each run.
- `files`: paths or globs inside the package to copy; default the package.json `files` field, else `dist`. A literal path that does not exist is an error. `!pattern` excludes. `node_modules`, `*.tsbuildinfo` and symlinks are never copied (a symlink in a selected path is an error).
- `include`: `{ from, to?, optional? }` files or directories relative to the config root (`{env}` expands), copied to `to` (default the base name of `from`) inside the bundle. Two sources writing the same file are an error. `require`: `{ path, hint? }` paths that must exist, checked first.
- `workspaceDependencies`: `vendor` (default) copies each workspace dependency's `files` (else `dist`) to `vendor/<safe-name>/` (`@scope/name` becomes `scope-name`) with a minimal package.json (name, version, entry fields, resolved dependencies; no scripts or devDependencies) and rewrites the reference to `file:./vendor/<safe-name>`, transitively (`file:../<safe-name>` between vendored packages). The external dependencies of vendored packages are also merged into the output's `dependencies` unless it already names them. `error` fails on any workspace dependency instead.
- References resolved: `workspace:*`, `workspace:^`, `workspace:~`, `workspace:<path>`, `link:<path>` and `file:<path>` that point at a workspace package (found through `pnpm-workspace.yaml` `packages` globs, else `package.json` `workspaces`); pnpm `catalog:` and `catalog:<name>` from `pnpm-workspace.yaml` (`catalog` and `catalogs`). A reference that cannot be resolved, or a `link:`/`file:` path that is not a workspace package, fails and lists every problem. `pnpm-workspace.yaml` is read with a small YAML subset (maps, lists of scalars, quoted values, comments).
- `keepDevDependencies`: devDependencies the host needs at install or build time (for example `prisma`); they move to `dependencies`. All other `devDependencies`, `workspaces`, `pnpm` and `packageManager` are removed from the output package.json. `dependencies.add` / `dependencies.remove` edit the final dependencies. `scripts` overrides output scripts (`null` removes one); the other scripts of the package are kept, and install-time lifecycle scripts such as `postinstall` are reported because they run on the host. `packageJson` shallowly overrides fields such as `engines` or `type`.
- `keepScripts`: an allow-list of package.json scripts that stay in the output; every other script (dev, test, destructive database scripts) is dropped. Applied before `scripts`; install hooks such as `postinstall` must be listed to stay.
- `skipHostBuild` (default false): removes the `build` script and, with `hostinger deploy --bundle`, makes the upload pass no `--build-script`, for a bundle that is uploaded already built. Conflicts with a `scripts.build` command.
- `manifest` (default true): `bundle-manifest.json` with the source name and version, vendored packages, and every file's size and SHA-256 (the hash of `.env*` files is left out). It holds no secret values.

With a Hostinger target, `bundle: 'api'` lets `rds hostinger deploy --bundle` build the bundle first and upload its output (the target's `directory` then defaults to the bundle output, and must equal it when set). Without `--bundle` nothing changes and `directory` is used as given.


### Provider credentials per environment

Both `cloudflare.credentialsFile` and `hostinger.credentialsFile` accept `{env}` in a project-relative filename. It resolves to the explicit selected environment (for example `.secrets/deployment.staging.env`); shell variables retain precedence. A literal filename has unchanged behavior. See [the hosting guide](hosting.md#programmatic-bootstrap-and-runtime-only-updates) for programmatic provisioning options and runtime environment application.
