# Hosting resources and deployments

## Cloudflare Pages

`rds cloudflare setup-pages --target web --env staging --yes` idempotently creates a Direct Upload project with production branch `main` and adds the configured custom domains. An existing Git-integrated project or another production branch fails rather than being changed. Custom-domain DNS records and certificate activation remain separate unless the target sets `zoneId`: then `setup-pages` also keeps a proxied CNAME from every configured domain to `<projectName>.pages.dev` (created, or made proxied; a record that points anywhere else is never re-pointed and fails the command), and `wwwRedirect: true` with exactly one apex domain adds a proxied `www` CNAME plus a Single Redirect rule (`redirectRef` names the rule, so an existing one can be adopted) that sends www to the apex with a 301, keeping path and query. The API token then also needs DNS Edit and Single Redirect (Rulesets) permissions on that zone. Certificate activation can still take a while; adding the Pages domain is not proof it is live. `deploy-pages` continues to use the consumer's installed Wrangler and the selected branch; existing deployment workflows are preserved.

```js
import { defineConfig } from 'reusable-dev-scripts'

export default defineConfig({
  version: 1,
  cloudflare: {
    credentialsFile: '.secrets/deployment.env',
    targets: {
      web: {
        kind: 'pages', directory: 'web/dist', projectName: 'example-app',
        environments: { production: { projectName: 'example-live' } },
      },
    },
  },
})
```

Provide `CLOUDFLARE_API_TOKEN` with account-scoped Pages Edit permission and `CLOUDFLARE_ACCOUNT_ID` in the shell or ignored credentials file. A target `accountId` overrides the account variable. Shell variables override file credentials. Each target can override settings by deployment environment; unknown fields are rejected. Project creation and domain attachment use the official HTTPS API. Asset upload uses the project's pinned Wrangler. Never pass token values as CLI arguments.


## Cloudflare R2

`rds cloudflare setup-r2 --target media --env staging --yes` idempotently prepares an R2 bucket for a `kind: 'r2'` target: it creates the bucket when missing (with `locationHint`, in `jurisdiction`), and replaces the bucket's CORS and lifecycle rules only when they differ from the configured sets. A bucket that already exists in another location or jurisdiction is reported, never recreated. With `credentials`, it also creates an account API token limited to object read/write (or read) on that bucket and writes the S3 keys R2 derives from it (`R2_ACCESS_KEY_ID` = token id, `R2_SECRET_ACCESS_KEY` = SHA-256 of the token value, plus `R2_TOKEN_ID`) to the Git-ignored file, only when the file has none. The provisioning token needs Workers R2 Storage Write and, for `credentials`, Account API Tokens Write; without the latter the command stops with the dashboard steps (R2 Object Storage > Manage API tokens > Create Account API token, scoped to the bucket) and the keys to fill in. Rotation is not automated: delete the token in the dashboard, remove its lines from the file and run again. Not tested against the real API: the tests use a fake provider built from Cloudflare's API reference.
## Cloudflare zone rules

`rds cloudflare setup-zone --target site --env staging --yes` makes a `kind: 'zone'` target's DNS records, Cache Rules, Single Redirect rules, response header Transform Rules and zone settings match the configuration (see [configuration](configuration.md#cloudflare-zone-rules) and [examples/zone.config.mjs](../examples/zone.config.mjs), a Node origin behind a proxied zone). `rds cloudflare zone-status --target site --env staging` is the read-only drift report and exits with an error when anything differs.

Ownership is by rule `ref`: rds creates or updates only the rules whose `ref` is configured and leaves all other rules of each phase untouched and in order. `--prune` additionally deletes rules whose `ref` starts with `rds_` and is no longer configured. Records are created when missing; a record of the same type and name with another content or proxying fails the run before anything changes, unless `--update-records` allows updating it; records are never deleted. Settings are patched only when different, so a second run makes only reads. `--yes` (or an `--interactive` answer) is required and protected environments need `--allow-production`; `--dry-run` makes no request and prints the intended changes.

API token permissions (scope the token to this zone, set `CLOUDFLARE_API_TOKEN` in the shell or credentials file; the dashboard's names vary): Zone DNS Edit for `records`, Zone Settings Edit for `settings`, Cache Rules edit for `cacheRules`, Transform Rules edit (response headers) for `headerRules`, and Single Redirect edit (Dynamic Redirect rules) for `redirectRules`; Config Rules access is not used. `zone-status` needs only the read side of the same permissions. Provider calls: DNS records, the rulesets phase entrypoints `http_request_cache_settings`, `http_request_dynamic_redirect` and `http_response_headers_transform`, and `/zones/{id}/settings`.

## Hostinger managed Node.js

`rds hostinger setup --target api --env staging --yes` ensures the named MySQL database/user (from `databaseVariable` in the backend env file) and the configured cron job(s). It does not rotate passwords, drop databases, change existing cron schedules, buy hosting, or provision a website. First create the intended website on a compatible Web/Cloud plan and obtain its exact domain and hosting username. An existing database with another user or a matching cron command with a different schedule fails for operator reconciliation.

`rds hostinger deploy --target api --env staging --yes` replaces the website's entire Node.js environment with the selected backend file, then uploads the prepared directory with the official Hostinger CLI and waits for its Node.js build. This replaces website files. The directory must contain a self-contained npm application; application-specific build/migration/seed commands are owned by that application. The Hostinger CLI skips `.env` and credentials while packing; environment values travel separately through the HTTPS API. Hostinger rejects empty environment values, so empty strings are omitted from its full-replacement payload; this removes any previously configured value for those keys. Applications must supply their own defaults for omitted optional settings. The deploy command locally validates the nonempty payload against the provider limits (1-1000 variables, uppercase names up to 255 characters, values up to 8192 characters) before invoking upload tools or changing the remote environment. Validation errors never print values. Configure exclusions such as `PORT` when the hosting platform owns them. Never use a credentials file as the backend env file.

```js
import { defineConfig } from 'reusable-dev-scripts'

export default defineConfig({
  version: 1,
  hostinger: {
    credentialsFile: '.secrets/deployment.env',
    targets: {
      api: {
        domain: 'api.example.com', username: 'account_example',
        directory: 'deploy/api', envFile: 'backend/.env.{env}',
        excludeEnv: ['PORT'], databaseVariable: 'DATABASE_URL',
        nodeVersion: 24, buildScript: 'build', entryFile: 'dist/main.js',
      },
    },
  },
})
```

Install the official [Hostinger CLI](https://github.com/hostinger/api-cli/releases) separately, ensure `hostinger` is on PATH, and set `HOSTINGER_API_TOKEN` from hPanel's API section in the shell or credentials file. The CLI must support `up`, JSON output, `--source`, `--entry-file`, `--output-directory`, `--root-directory`, and `--no-input`. Only a `completed` build is accepted; queued/failed/unknown results fail. CLI output is captured rather than printed because build failures can include secrets. Use hPanel for detailed diagnostics. A completed build is not an application health check.

Database creation requires a server-local `mysql://` or `mariadb://` URL using `127.0.0.1:3306`, full account-prefixed names, and a password. Existing databases retain their passwords and data; update mismatched credentials manually. Cron commands must fit Hostinger's 255-character limit and cannot contain percent signs or newlines. Cron does not inherit website variables: use its deployed env file explicitly or make the application load its own file. The schedule is UTC. A single `cron: { command, schedule }` keeps the old behavior: only the exactly matching command is deduplicated and nothing is removed.

For several jobs use a list, `cron: [{ name: 'runner', schedule: '* * * * *', command: '...' }, { name: 'backup', schedule: '0 3 * * *', command: '...' }]` (names are 1-40 letters, digits, dots, dashes, underscores). rds appends the marker ` # rds:<name>@<domain>` to each command (it counts toward the 255 characters) and manages only jobs that carry the marker for this domain: a missing job is created, a changed command or schedule is replaced (the new job is created before the old one is deleted), a marked job that is no longer configured is deleted, and jobs without the marker are never touched (a note is logged when one has the same command, so both would run). `--dry-run` lists every job. Do not put secrets in cron commands. Whether Hostinger accepts the trailing `#` comment through its API is unverified.

`rds hostinger deploy --bundle` first runs [`rds bundle node`](configuration.md#node-bundles) for the bundle named by the target's `bundle` setting, after approval and the production guard, and uploads its output directory, so a workspace package whose `workspace:` dependencies would not resolve outside the monorepo can be deployed in one command. The same bundle can be built on its own with `rds bundle node --target <name> --env <env>`; hosts other than Hostinger can upload or `npm install --omit=dev` the output directory. In a dry run the bundle plan is printed and nothing is written.

## Safety and verification

All setup/deploy operations need an environment: an explicit `--env`, or the top-level `defaultEnvironment` of a single-environment project. Resource creation and Hostinger replacement require `--yes` (or an answer under [`--interactive`](commands.md#non-interactive-and-interactive-runs), which also lets a hosting reset take typed names); protected environments additionally require `--allow-production` and execute the project's production verification hooks first. Dry-runs perform no HTTP requests, read no credential files, invoke no upload tools, and do not execute prepare hooks. They describe the selected domain/action, not secret values or request bodies. They are plans, not validation of remote credentials or resources.

Provider requests enforce HTTPS origins, reject redirects, use bounded timeouts, and report sanitized HTTP failures without printing response bodies or fetch errors. The API origins are fixed in the implementation. Credentials stay out of command arguments and backend environment payloads. Setup and uploads are separate, so partial failures are visible; no cross-provider rollback is attempted. Setup can safely be repeated; deployment restarts/replaces the selected application and must be deliberately invoked.

Tests use synthetic directories, fake credentials, injected HTTP responses and stub upload runners. They cover guards, repeated setup, conflicting resources, provider failures, incomplete builds, env/account selection and redaction. No live provider acceptance test is implied.

## Provider references

- [Cloudflare Pages API](https://developers.cloudflare.com/api/resources/pages/subresources/projects/methods/create/)
- [Hostinger CLI operations and API mapping](https://github.com/hostinger/api-cli)
`buildScript: false` on a target, or `skipHostBuild: true` on its bundle, uploads without `--build-script`, so the host runs no build; whether the Hostinger CLI then really skips building is unverified. The target's `ssh` block is used by `rds prisma migrate` (see [commands](commands.md#prisma-migrations)).

- [Hostinger Node.js cron](https://www.hostinger.com/support/how-to-run-cron-jobs-for-node-js-websites-at-hostinger/)

## Release inspection and control

Read provider state independently of application health. Run a named `rds wait http` check afterwards if you need to confirm what the application is serving.

```sh
rds cloudflare status --target worker --env staging
rds cloudflare d1-status --target worker --env staging
rds cloudflare status --target web --env production
rds hostinger status --target api --env staging
```

Local D1 migration and seeding, `wrangler types` and a bundle-only build (`migrate-d1 --local`, `seed-d1`, `types`, `check-worker`) and `backup-d1` need no approval and are described under [local D1, types and bundle checks](commands.md#local-d1-types-and-bundle-checks).

For Workers and D1, RDS reads the effective file and environment with the consumer-local Wrangler's `unstable_readConfig` export. Generate the configured Wrangler file separately if needed. These commands require `CLOUDFLARE_API_TOKEN` and an explicit account ID: Wrangler `account_id` takes precedence for Workers and D1, then RDS target `accountId`, then `CLOUDFLARE_ACCOUNT_ID`. Use the narrow permissions for the selected operation: Workers Scripts Read/Write, Pages Read/Write, or D1 Read for the read-only migration queries. Status does not execute preparation or production hooks. A Pages production status uses Cloudflare's canonical deployment, not the latest build; preview lookup is bounded to ten pages of deployment history. Hostinger status uses the exact domain and username and only needs `HOSTINGER_API_TOKEN`, not the backend env file.

Promotion and rollback require a selected environment (`--env` or `defaultEnvironment`), `--yes`, and an exact UUID. Protected environments also require `--allow-production` and run the project's `production.verify` before any provider request. These commands do not run deployment `prepare` hooks, build, upload, apply migrations, or change non-versioned settings. Worker rollback only accepts a version that served traffic in the recent deployments returned by Cloudflare. Pages rollback only accepts a successful production deployment of the exact project and configured branch; use `deploy-pages` to deploy a new artifact. RDS checks provider state after the write, never retries a write or rolls back automatically. If a write or its verification fails, check status before retrying. Worker rollback does not restore D1, KV, R2, Durable Object data or other backing resources.

```sh
rds cloudflare promote --target worker --env staging --version-id 00000000-0000-4000-8000-000000000001 --dry-run
rds cloudflare rollback --target worker --env staging --version-id 00000000-0000-4000-8000-000000000002 --yes
rds cloudflare rollback --target web --env production --deployment-id 00000000-0000-4000-8000-000000000003 --yes --allow-production
```

Dry-run describes the selected action without loading Wrangler, reading credentials, executing hooks, or contacting a provider. It cannot confirm that an ID exists or that a rollback is eligible. See [Worker deployment API](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/deployments/methods/create/), [Pages rollback](https://developers.cloudflare.com/pages/configuration/rollbacks/) and [Hostinger Node.js build endpoints](https://github.com/hostinger/api-python-sdk/blob/main/docs/HostingNodeJSApi.md).

## Verifying a published Bunny script

Use a project script to verify the selected script's identity, encrypted secret names and published source. Supply the Bunny API key from the shell or CI secret store. The IDs, expected names and reviewed bundle in this example are placeholders supplied by the consuming project. This reads metadata and the published release; it does not publish or purge anything and is not an HTTP smoke test.

```js
import { readFile } from 'node:fs/promises'
import { assertEdgeScript, bunnyClient, edgeScriptMatches, hasEdgeSecrets } from 'reusable-dev-scripts/bunny'

const accessKey = process.env.BUNNY_API_KEY
if (!accessKey) throw new Error('Set BUNNY_API_KEY')
const script = bunnyClient(accessKey).script(12345)
const expected = { name: 'example-edge', type: 2, zoneId: 67890, secretNames: ['ORIGIN_TOKEN'] }
const source = await readFile(new URL('./reviewed-edge.js', import.meta.url), 'utf8')
await assertEdgeScript(script, expected)
if (!hasEdgeSecrets(await script.secrets(), expected.secretNames) || !edgeScriptMatches(await script.release(), source)) {
  throw new Error('Published Bunny script does not match the reviewed release')
}
```

## Destructive hosted resource recreation

`rds hosting reset --env staging --hostinger-target api --pages-target web --yes --confirm-host api-stage.example.com --confirm-project example-stage --output .rds/hosting-reset-staging.json` deletes the exact Hostinger website and its data, its configured database (including remote connections), cron commands under that site's directory, and the whole Pages project/deployment history, then recreates a website on the same discovered hosting order and a Direct Upload Pages project on main. It initializes a secret-free managed Node placeholder through the official CLI; no manual ZIP or site recreation is needed. The consuming project must rotate application secrets, regenerate URLs/configuration, create its DB/cron, deploy its application and verify it. No subscription purchase, account deletion, DNS-zone deletion, token revocation or OS reimage is performed.

An unprotected hosted environment (`--env`, or `defaultEnvironment`) and exact host/project confirmations are mandatory. Production and configured protected environments are forbidden even with --allow-production. --dry-run performs no provider requests or credential/journal writes; --check reads both providers and checks CLI/inventory without mutation. The implementation preflights both providers before deleting anything, rejects aliases/subdomains, child sites, shared DB users, conflicting database ownership, Git-integrated Pages projects and protected-target collisions. Only site-path cron commands and the configured exact command are removed; other account-level jobs are not inferred to belong to the site.

Hostinger recreation uses its official async website deletion/onboarding APIs and polls boundedly for completion. Provider temporary hostingersite.com domains get a freshly generated domain, as old free names are not generally reusable. The output journal records the replacement domain/username/order and phase but no credentials. Use --resume with the same output and original confirmations after a partial failure; do not remove the journal and start another wipe. A failure has no cross-provider rollback. Custom domains are reattached by normal setup; DNS/cert propagation or DNS pointing to a changed origin may still require attention. The API cannot guarantee an identical Pages subdomain after project recreation: consumers must verify their configured frontend address.

This is resource recreation, not proof of incident eradication. Hostinger's website deletion removes site files/configuration/databases, but account-level hooks, provider-retained backups, other storage, third-party integrations, stolen tokens and browser service workers are outside this command. Rebuild only from trusted fixed code. The managed DB API does not expose independent database-user deletion; recreating the DB with a new generated password rotates the configured user's access, but is not a claim that all possible account-level grants/users were purged.

Provider contracts: [Hostinger website APIs](https://github.com/hostinger/api-python-sdk/blob/main/docs/HostingWebsitesApi.md), [onboarding request](https://github.com/hostinger/api-python-sdk/blob/main/docs/HostingV1OnboardingsStartOnboardingRequest.md), [database deletion](https://github.com/hostinger/api-python-sdk/blob/main/docs/HostingDatabasesApi.md), [Cloudflare Pages project API](https://developers.cloudflare.com/api/resources/pages/subresources/projects/).
### Drop now, recreate later

`rds hosting drop --env staging --yes --confirm-host api-stage.example.com --confirm-project example-stage --output .rds/hosting-reset-staging.json` executes only the destructive half and stops at journal phase 4: the whole API website, configured DB and scoped cron are removed and no Node placeholder, new website, domain reservation, frontend build or deployment is created. The default also removes Pages. `--keep-pages` preserves the exact Pages project/history/domains without any Pages writes; the configured database is still deleted. There is no keep-db option because Hostinger site deletion includes attached DBs. Drop does not require the upload CLI: no upload is performed. It still preflights both provider inventories and requires exact confirmations, and supports request/write-free --dry-run or read-only --check.

`rds hosting recreate --env staging --yes --confirm-host api-stage.example.com --confirm-project example-stage --output .rds/hosting-reset-staging.json` resumes ONLY a completed drop journal (phase 4 or later), automatically inheriting its Pages retention choice. It never repeats deletion. After recreation the consuming project must rotate app secrets, regenerate configuration and deploy. Keep the original confirmations and journal when the API address changes. --resume continues a failed drop; do not start a new reset on an offline environment. Full hosting reset remains the immediate combined workflow. Protected environments remain forbidden for all three operations.

Free Hostinger subdomain allocation is delayed until recreation so a site can remain absent for days without expiring a reserved temporary name. Static frontend retention does not preserve backend functionality: existing JS may keep calling its baked-in old API URL, and deleted/released API names must not be trusted indefinitely. No claim of frontend immutability, complete database isolation or account-level attack prevention is implied.


## Programmatic bootstrap and runtime-only updates

Projects can orchestrate initial provider provisioning without implementing HTTPS requests themselves. Import `createCloudflareProvisioner`, `discoverHostinger`, `provisionHostinger`, `setupHostingerSsh`, `setupHostingerMailbox`, `providerCredentials` and `writeOperatorFile` from `reusable-dev-scripts`. Policy (names, order/zone selection, credential custody, protection of public domains, and storing returned IDs) stays with the consuming project. `cloudflare.credentialsFile` and `hostinger.credentialsFile` may contain `{env}`, e.g. `.secrets/deployment.{env}.env`; literal paths still work. Shell variables override file values. Do not mix deployment tokens into application environments.

The Cloudflare provisioner accepts `{ environment, token: () => string | Promise<string>, yes?, allowProduction?, protectedEnvironments?, dryRun?, guard?, verify?, log? }` (and injectable `fetcher` for tests). `discoverZone({name,accountId?,create?})` returns zone/account IDs, status and nameservers; zone creation requires an explicit account and create choice. `ensureTurnstile({accountId,name,domains,siteKey?})` returns site key and secret and refuses conflicting/ambiguous widgets; `ensureAnalytics({accountId,hostname})` returns a manual-injection beacon token. `ensurePurgeToken({zoneId,name})` creates a zone-only cache-purge user token (requires user API tokens write; the value is only returned at creation; existing named tokens are not revoked), while `purgeUrls({zoneId,urls})` requests purge of only explicitly selected HTTPS URLs. `readR2Exposure({accountId,bucket})` reports managed and custom domains; `disableR2Dev({accountId,bucket})` disables the managed public URL. `ensureR2Domain({accountId,bucket,zoneId,domain,enabled,beforeEnable})` uses the non-legacy `/domains/custom` API and requires a consumer policy verification callback before enabling any public access, even on reruns. Consumers must verify every public path and prohibit unexpected hosts; this is not an ACL for private object prefixes. Dry runs skip network, credential getters and callbacks; writes require explicit approval and production approval.

Hostinger helpers take a `Context` and explicit options: `discoverHostinger(ctx,domain,credentialsFile?)` returns exact-site inventory; `provisionHostinger(ctx,{domain,orderId,username?,nodeVersion?,credentialsFile?})` creates on an existing order and uploads a secret-free Node placeholder or adopts an exact existing Node site without upload. No purchasing or destructive reset. An incomplete prior onboarding fails closed rather than overwriting unknown files. `setupHostingerSsh(ctx,{username,publicKey?,keyName?,credentialsFile?})` enables account-wide SSH and optionally adds an OpenSSH public key without replacing keys; callers must explicitly approve this account-wide grant. `setupHostingerMailbox(ctx,{orderId,domain,localPart,password,credentialsFile?})` creates or adopts a mailbox on the selected mail order without resetting existing passwords. Website inventory lacks a trustworthy origin IP and SSH status lacks an endpoint; actual Node paths must be verified by the operator. All helpers require the selected environment and use `Context.guard` before writes; pass a bootstrap-specific verification hook if full deploy inputs do not exist yet, not an unrestricted context. Dry-runs skip provider requests. Return values can contain secrets: never log raw results. No live acceptance testing.

`rds hostinger apply-env --target api --env staging --yes` sends the entire configured backend env (same validation/exclusions as `deploy`) to the Node environment API, restarting the running process, but does not build/upload or apply database migrations. Use only for runtime values; changes baked into a client require a normal deploy. Production requires `--allow-production` and runs the normal production verification hook. The dry run makes no requests or reads of credentials.

`writeOperatorFile(ctx, path, previous, content)` atomically updates an existing regular, Git-ignored, untracked project-relative file with mode 0600, checking the prior contents to prevent stale overwrites; the consumer controls serialization and locking. Do not use this API for tracked config or for secrets that have not been deliberately persisted. `reusable-dev-scripts/apple-secret` exposes `mintAppleClientSecret({privateKey,teamId,keyId,serviceId,days?,now?})` and `inspectAppleClientSecret(secret,{serviceId,now?,minimumDays?})`. These are local-only functions; inspection checks JWT metadata and expiry, not signature authenticity. The caller owns provider registration, key custody, expiry thresholds and applying the new secret.


`rds cloudflare r2-status --target media --env staging` checks the bucket's configured location/jurisdiction, CORS and lifecycle using the same normalized rules as setup, without writing or creating credentials. It does not audit public hostnames; use the provisioning API's exposure inventory for that.

For an npm bundle whose configuration includes a source lock as `package-lock.json`, `rds bundle node-lock --target api --env staging --yes` updates that lock from the standalone manifest and audits before copying. Review the diff and run a real standalone npm ci smoke test before releasing.
