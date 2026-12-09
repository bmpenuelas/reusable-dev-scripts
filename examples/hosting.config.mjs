import { defineConfig } from '../dist/index.js'

export default defineConfig({
  version: 1,
  cloudflare: {
    credentialsFile: '.secrets/deployment.env',
    targets: {
      web: { kind: 'pages', directory: 'web/dist', projectName: 'example-app' },
      media: {
        kind: 'r2', bucket: 'example-media', accountId: '0123456789abcdef0123456789abcdef', locationHint: 'weur',
        cors: [{ origins: ['https://app.example.com'], methods: ['GET', 'PUT'], headers: ['content-type'], maxAgeSeconds: 3600 }],
        lifecycle: [{ id: 'abort-multipart', abortMultipartAfterDays: 7 }],
        credentials: { file: '.secrets/r2.env', tokenName: 'example-media-s3' },
      },
      worker: { kind: 'worker', root: 'worker', config: 'wrangler.jsonc', d1Database: 'example-db', d1Seed: 'seed/dev.sql', typesFile: 'worker-configuration.d.ts' },
    },
  },
  hostinger: {
    credentialsFile: '.secrets/deployment.env',
    targets: {
      api: {
        domain: 'api.example.com', username: 'account_example',
        directory: 'deploy/api', envFile: 'backend/.env.{env}',
        excludeEnv: ['PORT'], databaseVariable: 'DATABASE_URL', nodeVersion: 24,
        // `prisma migrate` runs on the host over this connection (see prisma.hostingerTarget in the project config).
        ssh: { host: 'ssh.example.com', port: 65002, appDir: 'domains/api.example.com/nodejs', envFile: '.env' },
        // Managed by name: added, updated and (when dropped from the list) removed; other cron jobs are left alone.
        cron: [
          { name: 'jobs', schedule: '* * * * *', command: '/opt/node/bin/node --env-file=/srv/example/.env /srv/example/dist/jobs.js' },
          { name: 'backup', schedule: '0 3 * * *', command: '/opt/node/bin/node --env-file=/srv/example/.env /srv/example/backup.js' },
        ],
      },
    },
  },
})
