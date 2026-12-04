// Expo (React Native) app in a workspace, with its web export on Cloudflare Pages.
import { defineConfig } from 'reusable-dev-scripts'

export default defineConfig({
  version: 1,
  production: { environments: ['production'] },
  expo: {
    root: 'apps/mobile',
    platforms: ['android', 'ios', 'web'],
    // app.config.ts reads APP_ENV to choose bundle ids, names and the API URL per environment.
    environment: { APP_ENV: '{env}' },
    start: { devClient: true },
    export: { output: 'dist' },
    build: { provider: 'local' },
    eas: { buildProfiles: { staging: 'preview', production: 'store' }, submitProfiles: { production: 'store' }, channels: { staging: 'preview', production: 'production' } },
    assets: { source: 'artwork/icon.png', outputs: [{ path: 'assets/images/icon.png', width: 1024 }, { path: 'assets/images/splash-icon.png', width: 512 }] },
  },
  android: { appId: 'com.example.app' },
  cloudflare: { targets: { web: { kind: 'pages', directory: 'apps/mobile/dist', projectName: 'example-web' } } },
})
