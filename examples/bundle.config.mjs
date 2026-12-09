import { defineConfig } from '../dist/index.js'

// `rds bundle node --target api --env staging` builds deploy/api-staging: a directory that installs with
// `npm install --omit=dev` outside the monorepo. Build the package first (pnpm --filter @example/api build).
export default defineConfig({
  version: 1,
  bundles: {
    api: {
      package: 'apps/api',
      require: [{ path: 'apps/api/dist/main.js', hint: 'run the API build first' }],
      include: [
        { from: 'apps/api/.env.{env}', to: '.env' },
        { from: 'apps/web/dist', to: 'public', optional: true },
      ],
      keepDevDependencies: ['prisma'],
      // Keep only what the host needs: dev and destructive scripts do not exist there. skipHostBuild: it is uploaded already built.
      keepScripts: ['start'],
      skipHostBuild: true,
      scripts: { start: 'node dist/main.js' },
      packageJson: { engines: { node: '>=22' } },
      environments: { production: { output: 'deploy/api-production' } },
    },
  },
  hostinger: {
    credentialsFile: '.secrets/deployment.env',
    targets: { api: { bundle: 'api', domain: 'api.example.com', username: 'account_example', envFile: 'backend/.env.{env}' } },
  },
})
