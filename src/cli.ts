import { resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { Context } from './context.js'
import { loadConfig } from './config.js'
import { requireValue } from './runtime.js'
import { vueBuild } from './vue.js'
import { expoCommand } from './expo.js'
import { capacitorSync, capacitorOpen, capacitorPrepare, capacitorLive, capacitorRun } from './capacitor.js'
import { versions } from './versions.js'
import { capacitorAssets, locales } from './images.js'
import { androidBuild, androidInstall, androidStartAdb } from './android.js'
import { requireLanAddress } from './network.js'
import { screenshots } from './screenshots.js'
import { store } from './store.js'
import { vscode, browserPackage } from './extensions.js'
import { cloudflare } from './cloudflare.js'
import { hostinger } from './hostinger.js'
import { bundleNode, refreshBundleLock } from './bundle.js'
import { hostingReset } from './hosting-reset.js'
import { electron, swift } from './desktop.js'
import { installSkill } from './skill.js'
import { devStart, devTabs } from './dev.js'
import { waitHttp, waitTcp } from './wait.js'
import { prepareRun } from './prepare.js'
import { env } from './env.js'
import { prisma } from './prisma.js'
import { platformio } from './platformio.js'
import { media } from './media.js'
import { appLinks } from './app-links.js'
import { checkLocaleRegistration, registerLocales } from './locale-registration.js'
import { androidInspect } from './apk.js'
import { firmwareSize } from './firmware-size.js'
import { esp32Ports } from './serial-ports.js'
import { vendor } from './vendor.js'
import { bunnyUpdate } from './bunny-update.js'
import { release } from './release.js'
import { artifactCheck } from './artifact-check.js'
import { doctor } from './doctor.js'
import { seoCheck } from './seo.js'
import type { Flags, Runner } from './types.js'

type OptionKind = 'boolean' | 'string'
const globalOptions: Record<string, OptionKind> = { cwd: 'string', config: 'string', env: 'string', 'dry-run': 'boolean', 'allow-production': 'boolean', banner: 'boolean', 'no-banner': 'boolean', interactive: 'boolean', 'non-interactive': 'boolean', help: 'boolean' }
const options: Record<string, OptionKind> = Object.fromEntries([
  ...['version-id', 'deployment-id', 'build-id'].map(key => [key, 'string'] as const),
  ...['platform', 'mode', 'bump', 'host', 'port', 'configuration', 'format', 'device', 'artifact', 'action', 'output', 'input', 'name', 'scope', 'version-code', 'text', 'only', 'track', 'status', 'groups', 'registry', 'arch', 'profile', 'target', 'branch', 'timeout', 'with', 'confirm-host', 'confirm-project', 'secrets-file', 'group', 'assets', 'locales', 'scenes', 'hostinger-target', 'pages-target', 'staple', 'kind', 'identity', 'partitions', 'slot', 'min-free-bytes', 'native-port', 'provider', 'channel', 'message', 'acknowledge', 'accepted', 'signing-properties-file', 'url', 'file', 'max-urls', 'flight', 'percent', 'rollout', 'mark', 'unmark'].map(key => [key, 'string'] as const),
  ...['open', 'skip-build', 'skip-typecheck', 'check', 'bump-build', 'https', 'skip-sync', 'clean', 'reveal', 'physical', 'replace', 'force', 'guided', 'strict', 'all-locales', 'include-changelogs', 'testflight-only', 'no-dependencies', 'unsigned', 'preflight', 'yes', 'resume', 'keep-pages', 'local', 'reuse-server', 'dev-client', 'clear', 'latest', 'source-maps', 'launch', 'skip-prepare', 'if-changed', 'no-auto', 'no-bundler', 'discard', 'no-bump', 'bundle', 'json', 'prune', 'update-records', 'via-ssh', 'tunnel', 'halt', 'finalize', 'wait', 'detect'].map(key => [key, 'boolean'] as const),
  ...Object.entries(globalOptions)
])
export const commands: Record<string, string[]> = {
  exec: [], platformio: [],
  release: ['resume', 'discard', 'no-bump', 'force', 'accepted', 'acknowledge', 'status', 'signing-properties-file'],
  'artifact check': ['artifact', 'profile'], doctor: [],
  'skill install': ['output'],
  'vue build': ['mode', 'skip-typecheck'],
  'expo start': ['platform', 'host', 'port', 'dev-client', 'clear'],
  'expo export': ['platform', 'output', 'check', 'configuration', 'source-maps', 'clear'],
  'expo prebuild': ['platform', 'clean', 'if-changed'],
  'expo run': ['platform', 'device', 'physical', 'configuration', 'clean', 'port', 'no-bundler'],
  'expo status': ['port', 'check'],
  'expo install': ['platform', 'device', 'physical', 'configuration', 'kind', 'clean', 'replace', 'launch'],
  'expo build': ['platform', 'provider', 'profile', 'local', 'output', 'format', 'configuration', 'kind', 'clean', 'reveal'],
  'expo submit': ['platform', 'profile', 'artifact', 'latest'],
  'expo update': ['platform', 'channel', 'message'],
  'expo versions': ['platform', 'check', 'bump', 'bump-build'],
  'expo assets': ['check'],
  'expo check': [],
  'capacitor sync': ['platform', 'open', 'skip-build', 'mode', 'skip-typecheck'],
  'capacitor copy': ['platform', 'open', 'skip-build', 'mode', 'skip-typecheck'],
  'capacitor open': ['platform'],
  'capacitor live': ['platform', 'device', 'host', 'port', 'https', 'skip-sync', 'skip-build', 'reuse-server', 'mode', 'skip-typecheck'],
  'capacitor run': ['platform', 'device', 'physical', 'skip-build', 'mode', 'skip-typecheck'],
  'capacitor versions': ['platform', 'check', 'bump', 'bump-build'],
  'capacitor prepare': ['platform', 'bump', 'open', 'mode', 'skip-typecheck'],
  'capacitor assets': ['check', 'platform'],
  'capacitor locales': ['check'],
  'capacitor check-locales': ['platform'],
  'capacitor register-locales': ['platform'],
  'capacitor screenshots': ['platform', 'action', 'device', 'output', 'input', 'name', 'force', 'guided', 'skip-build', 'mode', 'skip-typecheck'],
  'android build': ['configuration', 'format', 'kind', 'clean', 'reveal', 'signing-properties-file'],
  'android start-adb': [],
  'android inspect': ['artifact', 'format'],
  'android install': ['device', 'physical', 'artifact', 'replace', 'launch'],
  'net address': [],
  'store scaffold': ['platform'], 'store check': ['platform', 'scope', 'strict', 'all-locales'],
  'store changelog': ['platform', 'version-code', 'text', 'force'], 'store export': ['platform', 'output', 'format'],
  'store upload-listing': ['platform', 'only', 'include-changelogs', 'all-locales'],
  'store upload-build': ['platform', 'track', 'status', 'groups', 'testflight-only', 'all-locales', 'artifact', 'flight', 'rollout'],
  'store archive': ['platform', 'testflight-only', 'artifact'], 'store preflight': ['platform', 'bump', 'version-code', 'signing-properties-file'],
  'store pull': ['platform'], 'store doctor': ['platform'], 'store verify': ['platform', 'scope', 'version-code'],'store run': [],
  'store package': ['platform'], 'store submit': ['platform', 'flight', 'wait', 'timeout', 'yes'], 'store rollout': ['platform', 'percent', 'halt', 'finalize', 'flight', 'yes'],
  'store manual': ['platform', 'detect', 'mark', 'unmark', 'flight', 'json', 'check'], 'store install-help': ['platform'],
  'vscode package': ['output', 'no-dependencies', 'yes'], 'vscode publish': ['output', 'registry', 'bump', 'no-dependencies', 'yes', 'artifact'],
  'electron dev': [], 'electron assets': ['check'], 'electron clean': [], 'electron build': ['platform', 'arch', 'format', 'clean', 'unsigned'],
  'electron notarize': ['artifact', 'staple', 'profile', 'preflight'],
  'electron check-signing-identity': ['identity'],
  'esp32 check-size': ['artifact', 'partitions', 'slot', 'min-free-bytes', 'format'],
  'esp32 ports': ['port', 'native-port', 'no-auto', 'timeout', 'format'],
  'app-links generate': [], 'app-links check': [],
  'vendor update': ['only'], 'vendor install': ['only'], 'vendor lock': ['only'], 'vendor check': [],
  'swift icons': [], 'swift bundle': ['open'],
  'cloudflare setup-pages': ['target', 'yes'], 'cloudflare setup-r2': ['target', 'yes'], 'cloudflare r2-status': ['target'], 'cloudflare setup-zone': ['target', 'yes', 'prune', 'update-records'], 'cloudflare zone-status': ['target'],
  'hosting reset': ['hostinger-target', 'pages-target', 'confirm-host', 'confirm-project', 'output', 'check', 'yes', 'resume'],
  'hosting drop': ['hostinger-target', 'pages-target', 'confirm-host', 'confirm-project', 'output', 'check', 'yes', 'resume', 'keep-pages'],
  'hosting recreate': ['hostinger-target', 'pages-target', 'confirm-host', 'confirm-project', 'output', 'check', 'yes', 'resume', 'keep-pages'],
  'hostinger setup': ['target', 'yes'], 'hostinger deploy': ['target', 'yes', 'bundle'], 'hostinger status': ['target', 'build-id'], 'hostinger apply-env': ['target', 'yes'],
  'cloudflare status': ['target', 'branch'], 'cloudflare d1-status': ['target'],
  'cloudflare promote': ['target', 'version-id', 'yes'], 'cloudflare rollback': ['target', 'version-id', 'deployment-id', 'yes'],
  'cloudflare deploy-worker': ['target', 'yes'], 'cloudflare migrate-d1': ['target', 'yes', 'local'], 'cloudflare seed-d1': ['target'], 'cloudflare backup-d1': ['target', 'output', 'force'], 'cloudflare types': ['target', 'check'], 'cloudflare check-worker': ['target', 'output'], 'cloudflare deploy-pages': ['target', 'branch'], 'cloudflare push-secrets': ['target', 'secrets-file', 'yes', 'group'],
  'bundle node': ['target'], 'bundle node-lock': ['target', 'yes'],
  'browser package': ['output'],
  'bunny update': [],
  'seo check': ['target', 'url', 'file', 'json', 'strict', 'max-urls'],
  prepare: ['profile'], 'dev start': ['with', 'skip-prepare'], 'dev tabs': ['with', 'skip-prepare'], 'wait tcp': ['target', 'timeout'], 'wait http': ['target', 'timeout'],
  'env template': [], 'env validate': [], 'env generate': [], 'env check': [],
  'prisma migrate': ['confirm-host', 'via-ssh', 'tunnel', 'local', 'hostinger-target'], 'prisma status': ['via-ssh', 'tunnel', 'local', 'hostinger-target'],
  'media list': ['platform', 'assets'], 'media scaffold': ['platform', 'assets', 'force'], 'media capture': ['locales', 'scenes'],
  'media render': ['platform', 'assets', 'locales', 'force', 'check'], 'media check': ['platform', 'assets', 'locales', 'strict', 'all-locales'],
  'media sheet': ['platform', 'assets', 'locales'], 'media view': ['port', 'locales']
}
const passthroughCommands = ['exec', 'platformio', 'vue build', 'android build', 'store run']
/** Commands whose help is one explanatory sentence after the option list. */
const describedHelp: Record<string, string> = {
  'expo start': 'Start the Metro dev server for the selected environment (never a protected one). --platform opens one platform, --dev-client targets a development build instead of Expo Go, --host lan|tunnel|localhost.',
  'expo export': 'Export the static web site and/or native bundles to expo.export.output (default dist), then run expo.export.afterExport. --platform android,ios,web or all. --check bundles into a scratch folder and deletes it: a compile check that needs no device and changes no output.',
  'expo prebuild': 'Generate ios/ and android/ from the app config (managed workflow only). CocoaPods are installed only on macOS. --clean regenerates from scratch. --if-changed skips a platform whose native folder exists and whose inputs (app config, app.json, package.json, plugins/, expo.prebuildInputs) are what the last successful prebuild saw.',
  'expo run': 'Build, install and launch the app on one device or simulator with the local toolchain. --physical (Android) picks the only connected phone, never an emulator, and checks a --device serial against the phones adb lists. --device <name> or --physical is required with --non-interactive; --configuration release builds the release variant. A Metro server of this app that already answers on the Metro port (for example from rds dev start) is used instead of starting a second one (expo run --no-bundler; Expo can attach to port 8081 only); --no-bundler forces that, --port sets the port of a server it starts.',
  'expo status': 'Report whether a Metro dev server answers on the Metro port (--port, expo.start.port or 8081) and which project it serves. --check fails unless it is for this app.',
  'expo install': 'Build an APK with the local toolchain and install it on a connected Android device: prebuild (managed workflow), Gradle, then adb install with verification. --physical or --device <id> selects the device when several are connected, --replace removes the installed app and its data first, --launch starts it. --configuration debug (default) loads JavaScript from Metro; release embeds the bundle. Needs android.appId or android.appIdByEnv for --replace and --launch.',
  'net address': 'Print the private IPv4 address of this machine on the local network (real adapters before WSL/Hyper-V/Docker/VPN ones; override with RDS_LAN_ADDRESS). The same value fills {lan-address} in expo.environment, capacitor environment values and wait target URLs.',
  'expo build': 'Release build for one --platform. --provider local (default, or expo.build.provider): prebuild, then the Gradle build in <root>/android with the android build options; local iOS builds go through rds store. --provider eas: EAS Build with the environment\'s profile (expo.eas.buildProfiles or the environment name), --local builds on this machine.',
  'expo submit': 'Upload a build to the store with EAS Submit: --artifact <file> or --latest, using expo.eas.submitProfiles (default the environment name).',
  'expo update': 'Publish an over-the-air update with EAS Update to the environment\'s channel (expo.eas.channels or --channel). Requires --message.',
  'expo versions': 'Copy the package version and its derived build number into app.json (expo.version, ios.buildNumber, android.versionCode). --check verifies, --bump raises the package version first, --bump-build --platform ios raises only the iOS build.',
  'expo assets': 'Resize expo.assets outputs from one master image and write the explicit copies. --check verifies they are current.',
  'expo check': 'Read-only health checks: expo install --check, evaluate the app config, and expo-doctor when the project has it installed.',
  'capacitor run': 'Build, sync and run the app on one device: --device <id>, or --physical for the only connected physical Android device. Capacitor never asks which device with --non-interactive.',
  'capacitor check-locales': 'Read-only: verify that Android and Xcode declare every configured locale. Needs capacitor.localeRegistration. CFBundleLocalizations must match the iOS locales, or the bundleLocalizations of that Xcode target.',
  'capacitor register-locales': 'Update the Android locale list and manifest, Xcode localizations and CFBundleLocalizations (from the bundleLocalizations of a target that sets it). Writes nothing unless the result passes check-locales.',
  'android inspect': 'Read package, version, SDK levels and permissions from an APK with aapt2. --format text (default) or json.',
  'electron check-signing-identity': 'Check on macOS that the Developer ID Application identity named by --identity or CSC_NAME is installed. Signs nothing.',
  'esp32 ports': 'List the USB serial ports (native Espressif USB vs USB-UART bridge), or with --port <flash port> and/or --native-port <port> print the port the firmware output arrives on: a UART bridge waits up to --timeout seconds (default 30) for exactly one native port, --no-auto keeps --port as given. --format text (default) or json.',
  'esp32 check-size': 'Compare a built ESP32 binary with its app partitions: --artifact <firmware.bin> --partitions <partitions.csv>, optionally --slot <name> and --min-free-bytes <n>. --format text (default) or json.',
  'bunny update': 'Routine update of a live Bunny route for --env <name>. Reads the route first (the inspect step), refuses a parked or unprovisioned route and rule drift, publishes, connects settings only on drift, then verifies. The steps are bunny.update.<env> in the configuration; rds runs no provider call itself. Production needs --allow-production.',
  release: 'rds release <target>: run one release.targets entry through lock, preflight, bump, prepare, build, verify, publish and finalize. --no-bump keeps the package version; a fresh built-in Capacitor Android internal release still syncs it to Gradle. A rerun after a release that no destination received keeps the number that run bumped. An unfinished release is continued with --resume (destinations that have it are skipped) or dropped with --discard. When a destination\'s outcome is unknown, --accepted <destination> records that it has the release and --force sends it again. --dry-run lists every step.',
  'artifact check': 'Check a folder or ZIP container (AAB, APK, IPA, VSIX) against the required and forbidden content of artifactChecks.<profile>: --artifact <path> --profile <name>.',
  doctor: 'Read-only: check that the tools and credential files the configured modules need are present on this machine.',
  'store archive': 'Build the iOS .ipa (macOS) and write its build record, without uploading. --testflight-only exports it for TestFlight internal testing only. With --platform msstore it builds nothing: it checks the .msix, .msixbundle or .msixupload (--artifact, else store.msstorePackage) against the version and store.msstoreIdentity and records it.',
  'store package': 'Microsoft Store only (--platform msstore, the default here): make the package of the pwa route. msstore init has PWABuilder package the deployed PWA (store.msstorePwa.url) with the identity of the Partner Center app, at the version of the project, and the .msixbundle or .msix it returns is copied to release/msstore-pwa/package (store.msstorePwa.output) and checked against the project version and store.msstoreIdentity. It needs msstore signed in (rds never does it) and the site deployed with its current manifest; it uploads nothing. The electron routes build with rds electron build.',
  'store submit': 'Microsoft Store only (--platform msstore, the default here): submit the pending submission for certification and publication with msstore. Without --flight it publishes to everyone and needs --yes and the production guard; --flight <id> reaches only that package flight. --wait waits for the result (--timeout minutes), else the status is shown.',
  'store rollout': 'Microsoft Store only: read the gradual rollout of the public submission, or --percent <0-100>, --halt or --finalize it. --percent and --finalize change what users get and need --yes.',
  'store install-help': 'Microsoft Store only: print how to install Microsoft\'s msstore CLI on Windows, macOS and Linux (this computer first), what to do next (msstore reconfigure is yours to run), and whether msstore runs here. It installs nothing and needs no store.msstoreId.',
  'store manual': 'Microsoft Store only: list the steps rds cannot do (Partner Center account access, name, first submission, age rating, pricing, screenshots, ...). --detect asks Partner Center read-only which are done, --mark <id,...> and --unmark <id,...> record the rest in <store.root>/msstore-manual.json, --json prints them for scripts, --check exits non-zero while a required step is open.',
  'store preflight': 'Before a release changes anything: check the store key, signing inputs, Ruby, and that the version code or build number of the next release (--bump, or --version-code) is not already on the store. For --platform msstore: that msstore can read the app and the package version (major.minor.patch.0) is not below the Store\'s.',
  'app-links generate': 'Write assetlinks.json and apple-app-site-association from the appLinks configuration. Deploys nothing.',
  'app-links check': 'Read-only: compare both association files with the appLinks configuration.',
  'vendor update': 'Download the configured files, archives (unpacked) and GitHub release assets over HTTPS, write them and pin their SHA-256 in the lock file. The only command that trusts new content: review the diff. --only <path,...> limits it.',
  'vendor install': 'Download missing or changed files and refuse any content that differs from the lock. Never changes the lock.',
  'vendor lock': 'Pin single files that are already on disk, without downloading. Archives and release assets need vendor update.',
  'vendor check': 'Offline: compare the vendored files with the lock file and report every difference.',
  prepare: 'Run one profile of the configured prepare steps in order (steps in a nested group run together), so the project commands start from a current local system. A step with inputs or creates is skipped while its inputs are unchanged since its last successful run. Output is shown only for a failing step unless the step is verbose.',
  'dev start': 'Run the prepare profile named by dev.prepare (unless --skip-prepare), then start the configured processes together until one ends.',
  'wait tcp': 'Wait for a configured TCP target. Run its optional start command only when a loopback target is not answering; starting in a protected environment requires --allow-production.',
  'wait http': 'Wait for an exact HTTP status and optional response-header marker from a configured wait target. Does not follow redirects.',
  'bundle node-lock': 'Refresh the explicitly configured source package-lock.json through the built standalone npm bundle; audit before copying. Requires --yes; no deployment.',
  'bundle node': 'Build a self-contained npm application directory from one workspace package: the bundles entry chosen with --target (and --env when it uses {env} or environments). Copies the package files and extra includes, copies workspace:/link:/file: dependencies to vendor/ and rewrites them to file: references, resolves catalog: references, and drops devDependencies except keepDevDependencies. Cleans the output first (only inside the project) and writes bundle-manifest.json. --dry-run prints the plan and writes nothing. Needs no credentials, network or production approval.',
  'hostinger deploy': 'Replace the website contents and backend variables, then upload the directory with the Hostinger CLI and wait for the Node.js build. --bundle first builds the bundles entry named by the bundle setting of the target (the directory defaults to its output). Requires --yes; protected environments require --allow-production.',
  'seo check': 'Read-only SEO and social-sharing audit (GET requests only, no cookies or credentials) of a seo.targets entry (--target), or of the --url (absolute, or a path against the target baseUrl) and --file (built HTML file or glob) values, which are repeatable and replace the lists of the target. Checks status and redirects, title, description, canonical, robots, Open Graph and Twitter tags, og:image, JSON-LD, headings, hreflang, robots.txt and the sitemap; --max-urls caps the number checked. Exits non-zero on any error-level finding, --strict also on warnings; --json prints a machine-readable report. --dry-run prints the plan without requests.',
  'hostinger apply-env': 'Replace complete runtime environment and restart the selected Node application without uploading or rebuilding; requires --yes and production approval.',
  'hostinger status': 'Read the latest or specified Node.js build for the selected site, without checking application health.',
  'cloudflare r2-status': 'Read-only: compare bucket, CORS and lifecycle with configured R2 settings; no token creation or writes.',
  'cloudflare setup-r2': 'Create the R2 bucket of an r2 target if missing, then make its CORS and lifecycle rules match the configuration (only when they differ). With credentials, create a token scoped to that bucket and write its S3 keys to the Git-ignored file (mode 0600) unless the file has them. Requires --yes; protected environments require --allow-production; --dry-run makes no provider request.',
  'cloudflare setup-zone': 'Make a zone target match its configuration: create missing DNS records, then the Cache Rules, Single Redirect rules and response header Transform Rules whose ref is configured, then zone settings that differ. Other rules in each phase are kept in place. An existing record of the same type and name with different content or proxying is reported and the command fails before changing anything, unless --update-records. --prune removes rules with an rds_ ref that are no longer configured. Records are never deleted. Requires --yes; protected environments require --allow-production; --dry-run makes no provider request.',
  'cloudflare zone-status': 'Read-only: compare the DNS records, configured rules and settings of a zone target with the zone and report each difference. Exits with an error when there is any.',
  'cloudflare status': 'Read active Worker traffic or the selected Pages branch deployment, without checking application health.',
  'cloudflare d1-status': 'List pending migrations without applying migrations or initializing the migration table.',
  'cloudflare promote': 'Send 100% of Worker traffic to an existing version. Requires --version-id and --yes; protected environments require --allow-production.',
  'cloudflare rollback': 'Require --yes and --version-id for Workers or --deployment-id for a Pages production deployment. Protected environments require --allow-production. Does not restore backing data.',
  'cloudflare migrate-d1': 'Apply remote D1 migrations. --yes answers the Wrangler confirmation and is required with --non-interactive. --local applies them to the local database instead, with no approval and no production guard.',
  'cloudflare seed-d1': 'Run the target\'s d1Seed SQL file against the LOCAL D1 database. It can never write to the remote database.',
  'cloudflare backup-d1': 'Export the remote D1 database to a new file: --output <file> (inside the project; --force replaces an existing file). Read-only on the remote; the file holds database content.',
  'cloudflare types': 'Generate the Worker types file with Wrangler, or verify it with --check. Without --env it uses the base target settings and Wrangler\'s top-level configuration.',
  'cloudflare check-worker': 'Build and validate the Worker bundle without deploying (wrangler deploy --dry-run). Optional --output <directory> retains the local bundle inside the project. Needs no production approval.',
  'cloudflare deploy-worker': 'Deploy the Worker. With --non-interactive, conflicts with remote changes abort the upload unless --yes is given.',
  'cloudflare push-secrets': 'Upload allowlisted secrets (--group <name> selects one of the target\'s secretGroups). With --non-interactive, a Worker that cannot be confirmed to exist is not created unless --yes is given.',
}
/** Options that may be given more than once; Context.repeated holds every value. */
const repeatable = ['url', 'file']
export function parse(argv: string[]) {
  const positional: string[] = [], flags: Flags = {}, repeated: Record<string, string[]> = {}; let forwarded: string[] = []
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    if (arg === '--') { forwarded = argv.slice(index + 1); break }
    if (!arg.startsWith('--')) { requireValue(!arg.startsWith('-'), 'Use long options such as --help'); positional.push(arg); continue }
    const split = arg.indexOf('='), key = arg.slice(2, split < 0 ? undefined : split)
    requireValue(Object.hasOwn(options, key), `Unknown option --${key}`)
    requireValue(!Object.hasOwn(flags, key) || repeatable.includes(key), `Duplicate option --${key}`)
    if (options[key] === 'boolean') { requireValue(split < 0, `--${key} does not take a value`); flags[key] = true }
    else {
      const value = split < 0 ? argv[++index] : arg.slice(split + 1)
      requireValue(value !== undefined && value.length > 0 && !value.startsWith('--'), `--${key} needs a value`)
      flags[key] = value
      if (repeatable.includes(key)) (repeated[key] ??= []).push(value)
    }
  }
  const target = positional[0] === 'release' && positional.length === 2 ? positional[1]! : ''
  const key = target ? 'release' : positional.join(' ')
  requireValue(!(flags.banner && flags['no-banner']), 'Use only one of --banner or --no-banner')
  requireValue(!(flags.interactive && flags['non-interactive']), 'Use only one of --interactive or --non-interactive')
  return { key, flags, forwarded, ...(Object.keys(repeated).length ? { repeated } : {}), ...(target ? { target } : {}) }
}
export function help(key = ''): string {
  if (Object.hasOwn(describedHelp, key)) return `rds ${key}\nOptions: ${[...Object.keys(globalOptions), ...commands[key]!].map(x => `--${x}${options[x] === 'string' ? ' <value>' : ''}`).join(' ')}\n${describedHelp[key]}\n`
  if (key.startsWith('hosting ') && commands[key]) return `rds ${key}\nOptions: ${[...Object.keys(globalOptions), ...commands[key]!].map(x => `--${x}${options[x] === 'string' ? ' <value>' : ''}`).join(' ')}\n${key === 'hosting reset' ? 'Permanently delete and recreate' : key === 'hosting drop' ? 'Permanently delete (the database is always discarded)' : 'Continue the drop journal and recreate'} the exact hosted resources. Protected environments are forbidden. Temporary domains change automatically. Consumer deployment remains separate.\n`
  if (key && commands[key]) return `rds ${key}\nOptions: ${[...Object.keys(globalOptions), ...commands[key]!].map(x => `--${x}${options[x] === 'string' ? ' <value>' : ''}`).join(' ')}\n${passthroughCommands.includes(key) ? 'Pass literal tool arguments after --.\n' : ''}${['capacitor sync', 'capacitor copy', 'capacitor prepare'].includes(key) ? 'capacitor.afterBuild runs after each web build, before native sync/copy; --skip-build skips it.\n' : ''}${['capacitor versions', 'capacitor prepare', 'vscode publish'].includes(key) ? '--bump updates the owning package and its existing npm workspace lockfile entry without running npm lifecycle scripts or changing Git.\n' : ''}${['capacitor assets', 'electron assets'].includes(key) ? 'assets.copies paths are relative to the module root; sources stay inside it, destinations may be anywhere inside the config root.\n' : ''}${key === 'android build' ? '--reveal is best-effort; file-manager failure only warns after a verified build.\n' : ''}${key === 'android install' ? 'android.appId (or android.appIdByEnv for the selected environment) must match the APK application ID, including any debug suffix. --replace deletes only that configured package and its data. --launch starts the app after verification.\n' : ''}${key === 'electron notarize' ? 'A ZIP cannot be stapled: --staple names the .app inside it. --artifact/--staple may use * in the last path segment if it matches exactly one item. Profile: --profile, APPLE_NOTARY_PROFILE, then electron.notaryProfile.\n' : ''}${key === 'store upload-build' ? 'store.hooks.afterBuildUpload runs only after the store accepted the build.\n' : ''}`
  return `rds — type-specific development and release scripts\n\n${Object.keys(commands).map(x => `  rds ${x}`).join('\n')}\n\nGlobal: --cwd <directory> --config <file> --env <name> --dry-run --allow-production --banner --no-banner --non-interactive --interactive\n--non-interactive (or RDS_NON_INTERACTIVE=1) does not wait for input; the confirmations rds checks still need their flags, such as --yes.\nTools run through exec, platformio or project hooks are not checked and may answer their own questions, often yes.\n--interactive asks where a missing confirmation flag would otherwise fail.\nResult banners default to on; configure output.banners or RDS_BANNERS=0|1.\nUse rds <module> <command> --help for options. Dry-run redacts argv and secret values.\n`
}
export async function main(argv: string[], runner?: Runner, log: (message: string) => void = console.log, onContext?: (ctx: Context) => void): Promise<Context | undefined> {
  if (argv.length === 1 && argv[0] === '--version') { log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version); return }
  const parsed = parse(argv), { key, target, flags, forwarded } = parsed
  if (!key || flags.help) { log(help(key)); return }
  requireValue(Object.hasOwn(commands, key), `Unknown command: ${key}. Use rds --help`)
  for (const name of Object.keys(flags)) requireValue(Object.hasOwn(globalOptions, name) || commands[key]!.includes(name), `--${name} is not supported by ${key}`)
  requireValue(!forwarded.length || passthroughCommands.includes(key), 'This command does not accept passthrough arguments')
  const cwd = resolve(typeof flags.cwd === 'string' ? flags.cwd : process.cwd())
  if (key === 'skill install') {
    requireValue(flags.config === undefined, 'skill install does not load project configuration; use --cwd to select the project')
    const ctx = new Context(cwd, { version: 1 }, flags, runner, log)
    onContext?.(ctx)
    await installSkill(ctx)
    return ctx
  }
  if (typeof flags.config === 'string') flags.config = resolve(cwd, flags.config)
  const loaded = await loadConfig(cwd, typeof flags.config === 'string' ? flags.config : undefined)
  const ctx = new Context(loaded.root, loaded.config, flags, runner, log)
  ctx.repeated = parsed.repeated ?? {}
  onContext?.(ctx)
  const [family, action] = key.split(' ')
  switch (family) {
    case 'exec': requireValue(forwarded.length, 'Use rds exec -- <command> [arguments]'); await ctx.run(forwarded[0]!, forwarded.slice(1), { cwd, label: 'Requested command', passthrough: true }); break
    case 'vue': await vueBuild(ctx, undefined, undefined, undefined, forwarded); break
    case 'expo': await expoCommand(ctx, action!); break
    case 'capacitor':
      if (action === 'sync' || action === 'copy') await capacitorSync(ctx, action)
      else if (action === 'open') await capacitorOpen(ctx)
      else if (action === 'live') await capacitorLive(ctx)
      else if (action === 'run') await capacitorRun(ctx)
      else if (action === 'versions') { if (!ctx.boolean('check')) await ctx.guard(ctx.moduleRoot('capacitor')); await versions(ctx) }
      else if (action === 'prepare') await capacitorPrepare(ctx)
      else if (action === 'assets') await capacitorAssets(ctx)
      else if (action === 'locales') await locales(ctx)
      else if (action === 'check-locales') await checkLocaleRegistration(ctx)
      else if (action === 'register-locales') await registerLocales(ctx)
      else await screenshots(ctx)
      break
    case 'android':
      if (action === 'build') await androidBuild(ctx, forwarded)
      else if (action === 'start-adb') await androidStartAdb(ctx)
      else if (action === 'inspect') {
        // JSON output must be alone on stdout, so step lines go to stderr unless the caller supplied a logger.
        if (log === console.log && flags.format === 'json') ctx.log = message => console.error(message)
        await androidInspect(ctx, log)
      } else await androidInstall(ctx)
      break
    case 'net': log(requireLanAddress('net address')); break
    case 'release': await release(ctx, target ?? ''); break
    case 'artifact': await artifactCheck(ctx); break
    case 'doctor': await doctor(ctx); break
    case 'seo': await seoCheck(ctx); break
    case 'esp32':
      if (log === console.log && flags.format === 'json') ctx.log = message => console.error(message)
      await (action === 'ports' ? esp32Ports(ctx, log) : firmwareSize(ctx, log)); break
    case 'app-links': await appLinks(ctx, action === 'check'); break
    case 'vendor': await vendor(ctx, action!); break
    case 'store': requireValue(!flags.format || flags.format === 'csv', 'Only CSV store export is implemented'); await store(ctx, action!, forwarded); break
    case 'vscode': await vscode(ctx, action!); break
    case 'electron': await electron(ctx, action!); break
    case 'swift': await swift(ctx, action!); break
    case 'cloudflare': await cloudflare(ctx, action!); break
    case 'hosting': await hostingReset(ctx, undefined, undefined, action as 'reset' | 'drop' | 'recreate'); break
    case 'hostinger': await hostinger(ctx, action!); break
    case 'bundle': await (action === 'node-lock' ? refreshBundleLock(ctx) : bundleNode(ctx)); break
    case 'browser': await browserPackage(ctx); break
    case 'bunny': await bunnyUpdate(ctx); break
    case 'prepare': await prepareRun(ctx); break
    case 'dev': if (action === 'tabs') await devTabs(ctx); else await devStart(ctx); break
    case 'wait': if (action === 'http') await waitHttp(ctx); else await waitTcp(ctx); break
    case 'env': await env(ctx, action!); break
    case 'prisma': await prisma(ctx, action!); break
    case 'media': await media(ctx, action!); break
    case 'platformio':
      // The tool's stdout is often parsed by the caller, so the step line goes to stderr unless the caller supplied a logger.
      if (log === console.log) ctx.log = message => console.error(message)
      await platformio(ctx, forwarded); break
  }
  return ctx
}
