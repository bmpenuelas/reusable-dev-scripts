// `rds seo check`: an SEO and social-sharing metadata audit for any website (server-rendered, static export or live).
// Everything here is synthetic: replace the URLs, paths and rule choices. Nothing is fetched except with `rds seo check`.
export default {
  version: 1,
  seo: {
    targets: {
      site: {
        // `{env}` is the --env name; `{lan-address}` is this machine's address (see `rds net address`).
        baseUrl: 'https://example.com',
        urls: ['/', '/about', '/blog/first-post'],
        // Also check up to 10 more URLs taken from the sitemap, spread over the whole list.
        crawl: { fromSitemap: 10, sample: 'spread' },
        // Fetch every page again as these crawlers and report a different status or different metadata.
        botUserAgents: ['Twitterbot/1.0', 'facebookexternalhit/1.1', 'Slackbot-LinkExpanding 1.0', 'Discordbot/2.0'],
        title: { min: 15, max: 60 },
        description: { min: 70, max: 160 },
        ogImage: { minWidth: 1200, minHeight: 630 },
        requireJsonLdTypes: ['Organization', 'WebSite'],
        // Raise, lower or switch off single rules by id (see docs/commands.md).
        rules: { 'og-site-name': 'warn', 'icon': 'off', 'response-time': 'error' },
        slowMs: 1000,
        // `seo check` without --env uses this environment's overrides (false: the base target as it is).
        defaultEnvironment: 'staging',
        environments: {
          // A staging site must stay out of search results: noindex is expected there.
          staging: { baseUrl: 'https://staging.example.com', expectIndexable: false, botUserAgents: [] },
          local: { baseUrl: 'http://{lan-address}:3000', robots: false, sitemap: false },
        },
      },
      // A static export checked offline, without a server: built HTML files are read from disk and judged as if served from baseUrl.
      // Use a glob such as dist/**/*.html so the part before the glob is the web root (dist/about/index.html is /about/).
      built: {
        baseUrl: 'https://example.com',
        files: ['dist/**/*.html'],
      },
    },
  },
}
