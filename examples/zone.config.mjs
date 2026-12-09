import { defineConfig } from '../dist/index.js'

// `rds cloudflare setup-zone --target site --env staging --yes` fronts a Node origin with a proxied Cloudflare zone.
// Token permissions: Zone DNS Edit, Zone Settings Edit, and edit access to Cache Rules, Response Header Transform Rules and Single Redirect rules.
export default defineConfig({
  version: 1,
  cloudflare: {
    credentialsFile: '.secrets/deployment.env',
    targets: {
      site: {
        kind: 'zone', zoneId: '0123456789abcdef0123456789abcdef',
        records: [
          { type: 'CNAME', name: 'app', content: 'origin.example.net', proxied: true, comment: 'Node origin' },
        ],
        cacheRules: [
          // Matching cache rules apply in order and a later rule overrides an earlier one, so the API bypass comes last.
          { ref: 'rds_cache_html', description: 'Cache HTML for anonymous visitors, respecting the origin Cache-Control', expression: 'http.host eq "app.example.com" and not http.cookie contains "session="', cache: true, edgeTtl: { mode: 'respect_origin' }, browserTtl: { mode: 'respect_origin' }, serveStale: true },
          { ref: 'rds_static_assets', description: 'Immutable static assets', expression: 'starts_with(http.request.uri.path, "/assets/")', cache: true, edgeTtl: { mode: 'override_origin', default: 31536000 }, browserTtl: { mode: 'override_origin', default: 31536000 } },
          { ref: 'rds_bypass_api', description: 'Never cache the API', expression: 'starts_with(http.request.uri.path, "/api/")', cache: false },
        ],
        headerRules: [
          {
            ref: 'rds_security_headers', description: 'Security headers', expression: 'http.host eq "app.example.com"',
            set: { 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Frame-Options': 'DENY' },
            remove: ['X-Powered-By'],
          },
        ],
        plan: 'free',
        wafCustomRules: [{ ref: 'rds_block_probes', description: 'Block common probes', expression: 'starts_with(http.request.uri.path, "/wp-login")', action: 'block' }],
        rateLimitRules: [{ ref: 'rds_login_limit', description: 'Throttle login', expression: 'http.request.uri.path eq "/api/login"', action: 'block', requests: 10, period: 10, mitigationTimeout: 10 }],
        settings: { alwaysUseHttps: true, minTlsVersion: '1.2', tls13: true, http3: true, brotli: true, crawlerHints: true },
      },
    },
  },
})
