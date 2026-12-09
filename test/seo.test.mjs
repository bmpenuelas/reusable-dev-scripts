import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import sharp from 'sharp'
import { checkSeo } from '../dist/seo.js'
import { scanHtml, metaValues } from '../dist/seo-html.js'
import { parseRobots, robotsDecision, parseSitemap, validLastmod } from '../dist/seo-site.js'
import { validateConfig } from '../dist/config.js'
import { main, parse } from '../dist/cli.js'
import { Context } from '../dist/context.js'
import { seoCheck } from '../dist/seo.js'

const description = 'A synthetic description that is long enough to satisfy the default minimum of fifty characters.'

function page(origin, path, { title = 'Example Product Page | Example', desc = description, head = '', body = '<h1>Heading</h1><img src="a.png" alt="A">', ogImage = `${origin}/og.png`, canonical = `${origin}${path}`, jsonLd } = {}) {
  const ld = jsonLd ?? JSON.stringify({ '@context': 'https://schema.org', '@graph': [{ '@type': 'Organization', name: 'Example', url: origin }, { '@type': 'WebSite', name: 'Example', url: origin }] })
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${title}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="${desc}">
<link rel="canonical" href="${canonical}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${desc}">
<meta property="og:url" content="${canonical}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Example">
<meta property="og:image" content="${ogImage}">
<meta property="og:image:alt" content="A synthetic preview">
<meta name="twitter:card" content="summary_large_image">
<meta name="theme-color" content="#112233">
<link rel="manifest" href="/site.webmanifest">
<link rel="icon" href="/favicon.ico">
<link rel="alternate" hreflang="en" href="${origin}${path}">
<link rel="alternate" hreflang="x-default" href="${origin}${path}">
<link rel="alternate" type="application/rss+xml" href="${origin}/feed.xml">
<script type="application/ld+json">${ld}</script>
${head}
</head>
<body>${body}<script>var text = "<h1>not a heading</h1>"</script><!-- <h1>nor this</h1> --></body>
</html>`
}

async function startServer() {
  const requests = []
  const big = await sharp({ create: { width: 1200, height: 630, channels: 3, background: '#336699' } }).png().toBuffer()
  const small = await sharp({ create: { width: 600, height: 315, channels: 3, background: '#336699' } }).png().toBuffer()
  const server = createServer((request, response) => {
    const origin = `http://127.0.0.1:${server.address().port}`
    const url = new URL(request.url, origin)
    requests.push({ method: request.method, path: url.pathname, headers: request.headers })
    const html = (text, status = 200, headers = {}) => { response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers }); response.end(text) }
    const xml = (text, status = 200) => { response.writeHead(status, { 'content-type': 'application/xml' }); response.end(text) }
    const redirect = (to, status = 301) => { response.writeHead(status, { location: to }); response.end() }
    const bot = /Twitterbot/u.test(request.headers['user-agent'] ?? '')
    switch (url.pathname) {
      case '/': return html(page(origin, '/'))
      case '/dup-a': case '/dup-b': return html(page(origin, url.pathname, { title: 'Duplicate Title For Two Pages', desc: 'The same synthetic description used on two different pages of the fixture site.' }))
      case '/missing': return html('<html><head></head><body><p>Nothing here</p><img src="x.png"><img src="y.png" alt=""></body></html>')
      case '/noindex': return html(page(origin, '/noindex', { head: '<meta name="robots" content="noindex, nofollow">' }))
      case '/noindex-header': return html(page(origin, '/noindex-header'), 200, { 'x-robots-tag': 'googlebot: noindex' })
      case '/badjsonld': return html(page(origin, '/badjsonld', { jsonLd: '{ "@context": "https://schema.org", "@type": "Article", ' }))
      case '/untyped': return html(page(origin, '/untyped', { jsonLd: JSON.stringify({ '@graph': [{ name: 'No type' }] }) }))
      case '/bad-canonical': return html(page(origin, '/bad-canonical', { canonical: 'https://other.example.com/x' }))
      case '/rel-canonical': return html(page(origin, '/rel-canonical', { canonical: '/rel-canonical' }))
      case '/other-canonical': return html(page(origin, '/other-canonical', { canonical: `${origin}/` }))
      case '/small-image': return html(page(origin, '/small-image', { ogImage: `${origin}/small.png` }))
      case '/broken-image': return html(page(origin, '/broken-image', { ogImage: `${origin}/nothing.png` }))
      case '/text-image': return html(page(origin, '/text-image', { ogImage: `${origin}/robots.txt` }))
      case '/r1': return redirect('/r2')
      case '/r2': return redirect('/r3')
      case '/r3': return redirect('/')
      case '/single': return redirect('/')
      case '/loop': return redirect('/loop')
      case '/gone': return html('gone', 404)
      case '/plain': response.writeHead(200, { 'content-type': 'text/plain' }); return response.end('hello')
      case '/slow': return setTimeout(() => html(page(origin, '/slow')), 400)
      case '/bot': return html(bot ? page(origin, '/bot', { title: 'Different Title For The Bot' }) : page(origin, '/bot'))
      case '/bot-blocked': return bot ? html('forbidden', 403) : html(page(origin, '/bot-blocked'))
      case '/private/page': return html(page(origin, '/private/page'))
      case '/og.png': response.writeHead(200, { 'content-type': 'image/png' }); return response.end(big)
      case '/small.png': response.writeHead(200, { 'content-type': 'image/png' }); return response.end(small)
      case '/robots.txt':
        response.writeHead(200, { 'content-type': 'text/plain' })
        return response.end(`# synthetic\nUser-agent: Googlebot\nDisallow: /\n\nUser-agent: *\nDisallow: /private/\nAllow: /private/open\nDisallow: /*.pdf$\nSitemap: ${origin}/sitemap.xml\n`)
      case '/sitemap.xml': return xml(`<?xml version="1.0" encoding="UTF-8"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>${origin}/sitemap-clean.xml</loc></sitemap><sitemap><loc>${origin}/sitemap-bad.xml</loc></sitemap></sitemapindex>`)
      case '/sitemap-clean.xml': return xml(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"><url><loc>${origin}/</loc><lastmod>2024-05-01</lastmod><image:image><image:loc>${origin}/og.png</image:loc></image:image></url><url><loc>${origin}/dup-a</loc><lastmod>2024-05-01T10:00:00+02:00</lastmod></url><url><loc>${origin}/dup-b</loc></url><url><loc>${origin}/untyped</loc></url></urlset>`)
      case '/sitemap-bad.xml': return xml(`<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"><url><loc>/relative</loc></url><url><loc>https://elsewhere.example.com/page</loc></url><url><loc>${origin}/ok</loc><lastmod>yesterday</lastmod><image:image><image:loc>img.png</image:loc></image:image></url></urlset>`)
      case '/sitemap-broken.xml': return xml('<urlset><url><loc>x</url></urlset>')
      case '/sitemap-wrongroot.xml': return xml('<feed><entry/></feed>')
      case '/no-robots-sitemap/robots.txt': return html('x', 404)
      default: return html('not found', 404)
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  return { origin, requests, close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve) }) }
}

const rules = report => report.findings.map(finding => `${finding.rule}@${new URL(finding.url, 'http://x').pathname}`)
const find = (report, rule, path) => report.findings.filter(finding => finding.rule === rule && (path === undefined || finding.url.endsWith(path)))
const quiet = { robots: false, sitemap: false }

test('the scanner reads attributes in any quote style and case, decodes entities and ignores scripts, styles and comments', () => {
  const scan = scanHtml(`<!DOCTYPE html><HTML LANG='fr'><HEAD>
    <TITLE>Caf&#233; &amp; Cr&#232;me &#x2014; &quot;Menu&quot;</TITLE>
    <META NAME=description CONTENT="A &lt;b&gt; tag &amp; more">
    <meta property='og:title' content=Unquoted>
    <meta name="robots" content='noindex, nofollow' >
    <link REL="Canonical" HREF=/a?b=1&amp;c=2>
    <!-- <meta name="description" content="commented out"> -->
    <style>h1 { content: "<meta name='description' content='in style'>" }</style>
    <script>var s = "<meta name='description' content='in script'><h1>x</h1>"</script>
    <script type="Application/LD+JSON">{"@type":"Thing"}</script>
    <meta name="twitter:card" content="summary"/><meta name=viewport content='a>b'>
    </HEAD><BODY><h1>One</h1><H1 class=x>Two</H1><img src=a><img src=b alt><img src=c alt=""></BODY></HTML>`)
  assert.equal(scan.lang, 'fr')
  assert.equal(scan.title, 'Café & Crème — "Menu"')
  assert.deepEqual(metaValues(scan, 'description', ['name']), ['A <b> tag & more'])
  assert.deepEqual(metaValues(scan, 'og:title'), ['Unquoted'])
  assert.deepEqual(metaValues(scan, 'robots'), ['noindex, nofollow'])
  assert.deepEqual(metaValues(scan, 'viewport'), ['a>b'])
  assert.equal(scan.links[0].href, '/a?b=1&c=2')
  assert.equal(scan.h1, 2)
  assert.deepEqual(scan.images, { total: 3, withoutAlt: 1 })
  assert.deepEqual(scan.jsonLd, ['{"@type":"Thing"}'])
  assert.doesNotThrow(() => scanHtml('<html><head><title>Unclosed <meta name="x" content="y'))
})

test('robots.txt evaluation uses the longest match with wildcards and end anchors', () => {
  const robots = parseRobots('User-agent: Other\nDisallow: /\n\nUser-agent: *\nUser-agent: Another\nDisallow: /private\nAllow: /private/open\nDisallow: /*.pdf$\nDisallow:\nSitemap: https://example.com/s.xml # comment\n')
  assert.deepEqual(robots.sitemaps, ['https://example.com/s.xml'])
  assert.equal(robotsDecision(robots, '/private/x').allowed, false)
  assert.equal(robotsDecision(robots, '/private/open/x').allowed, true)
  assert.equal(robotsDecision(robots, '/doc.pdf').allowed, false)
  assert.equal(robotsDecision(robots, '/doc.pdf?x=1').allowed, true)
  assert.equal(robotsDecision(robots, '/public').allowed, true)
  assert.equal(robotsDecision(parseRobots('User-agent: Other\nDisallow: /'), '/').allowed, true)
})

test('sitemap parsing validates shape and W3C dates', () => {
  const parsed = parseSitemap('<?xml version="1.0"?><urlset xmlns:image="i"><url><loc>https://example.com/a?x=1&amp;y=2</loc><image:image><image:loc>https://example.com/i.png</image:loc></image:image></url><url><loc><![CDATA[https://example.com/b]]></loc></url></urlset>')
  assert.equal(parsed.root, 'urlset')
  assert.deepEqual(parsed.entries.map(entry => entry.loc), ['https://example.com/a?x=1&y=2', 'https://example.com/b'])
  assert.deepEqual(parsed.entries[0].images, ['https://example.com/i.png'])
  assert.ok(parseSitemap('<urlset><url></urlset>').error)
  assert.ok(parseSitemap('').error)
  for (const good of ['2024', '2024-02', '2024-02-29', '2024-02-29T10:00:00Z', '2024-02-29T10:00+01:00', '2024-02-29T10:00:00.5-05:00']) assert.ok(validLastmod(good), good)
  for (const bad of ['yesterday', '2023-02-29', '2024-13-01', '2024-02-29T10:00:00', '24-01-01', '2024-02-29 10:00:00Z']) assert.ok(!validLastmod(bad), bad)
})

test('a well-formed page has no errors or warnings; discovery links are reported as info', async t => {
  const server = await startServer(); t.after(server.close)
  const report = await checkSeo({ baseUrl: server.origin, urls: ['/'], ...quiet, requireJsonLdTypes: ['Organization', 'WebSite'] })
  assert.deepEqual(report.findings.filter(finding => finding.level !== 'info'), [])
  assert.equal(report.ok, true)
  assert.deepEqual(report.findings.map(finding => finding.rule), ['feed-link'])
  assert.equal(report.pages[0].status, 200)
  assert.equal(report.pages[0].finalUrl, `${server.origin}/`)
  assert.ok(server.requests.every(request => request.method === 'GET'))
  assert.ok(server.requests.every(request => !request.headers.cookie && !request.headers.authorization))
  assert.match(server.requests[0].headers['user-agent'], /rds-seo-check/u)
})

test('missing tags are reported with stable rule ids and levels', async t => {
  const server = await startServer(); t.after(server.close)
  const report = await checkSeo({ baseUrl: server.origin, urls: ['/missing'], ...quiet })
  const levels = Object.fromEntries(report.findings.map(finding => [finding.rule, finding.level]))
  assert.deepEqual(levels, {
    'html-lang': 'warn', title: 'error', 'meta-description': 'warn', viewport: 'warn', canonical: 'warn', 'og-title': 'warn', 'og-description': 'warn', 'og-url': 'warn', 'og-type': 'warn',
    'og-site-name': 'info', 'og-image': 'warn', 'twitter-card': 'warn', h1: 'warn', 'img-alt': 'warn', 'theme-color': 'info', manifest: 'info', icon: 'warn',
  })
  assert.equal(find(report, 'img-alt')[0].value, '1')
  assert.equal(report.ok, false)
  assert.equal(report.summary.errors, 1)
  const relaxed = await checkSeo({ baseUrl: server.origin, urls: ['/missing'], ...quiet, rules: { title: 'warn', icon: 'off', 'og-site-name': 'error' } })
  assert.equal(find(relaxed, 'title')[0].level, 'warn')
  assert.equal(find(relaxed, 'icon').length, 0)
  assert.equal(find(relaxed, 'og-site-name')[0].level, 'error')
})

test('title and description length limits, canonical rules and og:image checks', async t => {
  const server = await startServer(); t.after(server.close)
  const report = await checkSeo({ baseUrl: server.origin, urls: ['/', '/bad-canonical', '/rel-canonical', '/other-canonical', '/small-image', '/broken-image', '/text-image'], ...quiet, title: { min: 5, max: 20 }, description: { min: 10, max: 40 } })
  assert.equal(find(report, 'title-length', '/')[0].value, 'Example Product Page | Example')
  assert.ok(find(report, 'meta-description-length', '/').length)
  assert.equal(find(report, 'canonical-origin', '/bad-canonical').length, 1)
  assert.equal(find(report, 'canonical-origin', '/bad-canonical')[0].level, 'error')
  assert.equal(find(report, 'canonical-absolute', '/rel-canonical')[0].level, 'error')
  assert.equal(find(report, 'canonical-mismatch', '/other-canonical')[0].level, 'warn')
  assert.equal(find(report, 'canonical-mismatch', '/').length, 0)
  assert.equal(find(report, 'og-image-size', '/small-image')[0].level, 'warn')
  assert.match(find(report, 'og-image-size', '/small-image')[0].message, /600x315.*1200x630/u)
  assert.equal(find(report, 'og-image-size', '/').length, 0)
  assert.equal(find(report, 'og-image-fetch', '/broken-image')[0].level, 'error')
  assert.match(find(report, 'og-image-fetch', '/text-image')[0].message, /text\/plain/u)
  const imageRequests = server.requests.filter(request => request.path === '/og.png')
  assert.equal(imageRequests.length, 1, 'the same og:image is fetched once')
  const off = await checkSeo({ baseUrl: server.origin, urls: ['/broken-image'], ...quiet, ogImage: { check: false } })
  assert.equal(find(off, 'og-image-fetch').length, 0)
  const sized = await checkSeo({ baseUrl: server.origin, urls: ['/small-image'], ...quiet, ogImage: { minWidth: 500, minHeight: 300 } })
  assert.equal(find(sized, 'og-image-size').length, 0)
})

test('noindex in a robots meta tag or X-Robots-Tag is an error unless indexing is not expected', async t => {
  const server = await startServer(); t.after(server.close)
  const report = await checkSeo({ baseUrl: server.origin, urls: ['/noindex', '/noindex-header', '/'], ...quiet })
  assert.deepEqual(find(report, 'robots-meta', '/noindex').map(finding => finding.level).sort(), ['error', 'warn'])
  assert.equal(find(report, 'x-robots-tag', '/noindex-header')[0].level, 'error')
  assert.equal(find(report, 'robots-meta', '/').length, 0)
  const staging = await checkSeo({ baseUrl: server.origin, urls: ['/noindex', '/'], ...quiet, expectIndexable: false })
  assert.equal(find(staging, 'robots-meta', '/noindex').length, 0)
  assert.equal(find(staging, 'robots-meta', '/').length, 1)
  assert.equal(find(staging, 'robots-meta', '/')[0].level, 'error')
})

test('JSON-LD blocks must parse, carry @context and @type (also inside @graph) and provide required types', async t => {
  const server = await startServer(); t.after(server.close)
  const report = await checkSeo({ baseUrl: server.origin, urls: ['/badjsonld', '/untyped', '/'], ...quiet, requireJsonLdTypes: ['Article'] })
  assert.equal(find(report, 'json-ld-parse', '/badjsonld')[0].level, 'error')
  assert.equal(find(report, 'json-ld-context', '/untyped')[0].level, 'warn')
  assert.equal(find(report, 'json-ld-type', '/untyped')[0].level, 'warn')
  assert.equal(find(report, 'json-ld-required', '/')[0].level, 'error')
  assert.equal(find(report, 'json-ld-required', '/badjsonld').length, 1)
  assert.equal(find(report, 'json-ld-parse', '/').length, 0)
})

test('redirects: one hop is info, a chain warns and names the final URL, loops and 404s are errors, other content types are refused', async t => {
  const server = await startServer(); t.after(server.close)
  const report = await checkSeo({ baseUrl: server.origin, urls: ['/single', '/r1', '/loop', '/gone', '/plain'], ...quiet })
  assert.equal(find(report, 'redirect', '/single')[0].level, 'info')
  assert.equal(find(report, 'redirect', '/r1')[0].level, 'warn')
  assert.equal(find(report, 'redirect', '/r1')[0].value, `${server.origin}/`)
  assert.match(find(report, 'redirect', '/r1')[0].message, /3 redirects/u)
  assert.equal(report.pages.find(entry => entry.url.endsWith('/r1')).finalUrl, `${server.origin}/`)
  assert.match(find(report, 'http-status', '/loop')[0].message, /more than 5 redirects/u)
  assert.match(find(report, 'http-status', '/gone')[0].message, /404/u)
  assert.equal(find(report, 'content-type', '/plain')[0].level, 'error')
  assert.equal(find(report, 'title', '/gone').length, 0, 'a failed page is not analyzed further')
  const slow = await checkSeo({ baseUrl: server.origin, urls: ['/slow'], ...quiet, slowMs: 100 })
  assert.equal(find(slow, 'response-time')[0].level, 'warn')
  const timeout = await checkSeo({ baseUrl: server.origin, urls: ['/slow'], ...quiet, timeout: 0.05 })
  assert.match(find(timeout, 'http-status')[0].message, /timed out/u)
})

test('bot user agents are fetched again and differences in status or metadata are reported', async t => {
  const server = await startServer(); t.after(server.close)
  const report = await checkSeo({ baseUrl: server.origin, urls: ['/bot', '/bot-blocked', '/'], ...quiet, botUserAgents: ['Twitterbot/1.0', 'Slackbot-LinkExpanding 1.0'] })
  assert.equal(find(report, 'bot-status', '/bot-blocked')[0].level, 'error')
  assert.match(find(report, 'bot-status', '/bot-blocked')[0].message, /Twitterbot gets HTTP 403/u)
  const meta = find(report, 'bot-meta', '/bot')
  assert.equal(meta.length, 1)
  assert.match(meta[0].message, /Twitterbot.*title/u)
  assert.equal(find(report, 'bot-meta', '/').length, 0)
  assert.ok(server.requests.some(request => /Slackbot/u.test(request.headers['user-agent'] ?? '')))
})

test('robots.txt and sitemap indexes are fetched and validated; disallowed URLs are errors', async t => {
  const server = await startServer(); t.after(server.close)
  const report = await checkSeo({ baseUrl: server.origin, urls: ['/', '/private/page', '/private/open'], ...{ ogImage: { check: false } } })
  assert.equal(find(report, 'robots-disallow', '/private/page')[0].level, 'error')
  assert.equal(find(report, 'robots-disallow', '/private/page')[0].value, '/private/')
  assert.equal(find(report, 'robots-disallow', '/').length, 0)
  assert.equal(find(report, 'robots-sitemap').length, 0)
  const bad = report.findings.filter(finding => finding.url.endsWith('/sitemap-bad.xml'))
  assert.deepEqual(bad.map(finding => finding.rule).sort(), ['sitemap-image', 'sitemap-lastmod', 'sitemap-loc', 'sitemap-loc'])
  assert.ok(bad.some(finding => /not on 127\.0\.0\.1/u.test(finding.message)))
  assert.equal(report.findings.filter(finding => finding.url.endsWith('/sitemap-clean.xml')).length, 0, 'the image extension is accepted')
  assert.ok(report.findings.every(finding => finding.rule !== 'sitemap-fetch'))
  assert.ok(server.requests.some(request => request.path === '/sitemap-bad.xml'), 'index children are followed')
  const none = await checkSeo({ baseUrl: server.origin, urls: ['/'], sitemap: false, robots: false, ogImage: { check: false } })
  assert.ok(!server.requests.slice(-4).some(request => request.path === '/robots.txt' && none))
})

test('sitemap problems: unreachable (warn by default, error when configured), malformed XML, wrong root; missing robots.txt Sitemap line', async t => {
  const server = await startServer(); t.after(server.close)
  const options = { baseUrl: server.origin, urls: ['/'], robots: false, ogImage: { check: false } }
  const implicit = await checkSeo({ ...options, sitemap: true, urls: ['/'] })
  assert.ok(implicit.findings.every(finding => finding.rule !== 'sitemap-fetch' || finding.level === 'warn'))
  const missing = await checkSeo({ ...options, sitemap: '/nope.xml' })
  assert.equal(find(missing, 'sitemap-fetch')[0].level, 'error')
  assert.equal(find(await checkSeo({ ...options, sitemap: '/sitemap-broken.xml' }), 'sitemap-format')[0].level, 'error')
  assert.match(find(await checkSeo({ ...options, sitemap: '/sitemap-wrongroot.xml' }), 'sitemap-format')[0].message, /<feed>/u)
  const noLine = await checkSeo({ baseUrl: server.origin, urls: ['/'], sitemap: false, ogImage: { check: false } })
  assert.equal(find(noLine, 'robots-sitemap').length, 0)
})

test('crawl.fromSitemap adds distinct same-origin URLs from the sitemap, first or spread, and maxUrls caps the total', async t => {
  const server = await startServer(); t.after(server.close)
  const options = { baseUrl: server.origin, urls: ['/'], robots: false, sitemap: '/sitemap-clean.xml', ogImage: { check: false } }
  const first = await checkSeo({ ...options, crawl: { fromSitemap: 2 } })
  assert.deepEqual(first.pages.filter(entry => entry.source === 'sitemap').map(entry => new URL(entry.url).pathname), ['/dup-a', '/dup-b'])
  const spread = await checkSeo({ ...options, crawl: { fromSitemap: 2, sample: 'spread' } })
  assert.deepEqual(spread.pages.filter(entry => entry.source === 'sitemap').map(entry => new URL(entry.url).pathname), ['/dup-a', '/untyped'])
  const capped = await checkSeo({ ...options, crawl: { fromSitemap: 3 }, maxUrls: 2 })
  assert.equal(capped.pages.length, 2)
})

test('duplicate titles and descriptions across checked URLs are reported once per URL', async t => {
  const server = await startServer(); t.after(server.close)
  const report = await checkSeo({ baseUrl: server.origin, urls: ['/dup-a', '/dup-b', '/', '/single'], ...quiet })
  assert.deepEqual(find(report, 'duplicate-title').map(finding => new URL(finding.url).pathname).sort(), ['/dup-a', '/dup-b'])
  assert.deepEqual(find(report, 'duplicate-description').map(finding => new URL(finding.url).pathname).sort(), ['/dup-a', '/dup-b'])
})

test('files are checked offline, with the web path derived from the glob, and never fetch', async t => {
  const root = await mkdtemp(join(tmpdir(), 'rds-seo-'))
  const write = async (path, content) => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), content) }
  const origin = 'https://www.example.com'
  await write('dist/index.html', page(origin, '/', { title: 'Home Page Title Example', desc: `Home. ${description}` }))
  await write('dist/about/index.html', page(origin, '/about', { title: 'About Page Title Example', desc: `About. ${description}` }))
  await write('dist/bad/index.html', page(origin, '/bad', { title: 'Bad Page Title Example', desc: `Bad. ${description}`, canonical: `${origin}/elsewhere`, head: '<meta name="robots" content="noindex">' }))
  await write('dist/ignored.txt', 'not html')
  const never = async () => { throw new Error('offline mode must not fetch') }
  const report = await checkSeo({ root, baseUrl: origin, files: ['dist/**/*.html'], fetch: never })
  assert.deepEqual(report.pages.map(entry => entry.url), ['dist/about/index.html', 'dist/bad/index.html', 'dist/index.html'])
  assert.equal(find(report, 'canonical-mismatch', 'dist/bad/index.html').length, 1)
  assert.equal(find(report, 'robots-meta', 'dist/bad/index.html')[0].level, 'error')
  assert.deepEqual(report.findings.filter(finding => finding.url.endsWith('dist/index.html') && finding.level !== 'info'), [])
  assert.deepEqual(report.findings.filter(finding => finding.url.endsWith('about/index.html') && finding.level !== 'info'), [])
  // Without a baseUrl the origin of the first absolute canonical link is assumed.
  const inferred = await checkSeo({ root, files: ['dist/index.html', 'dist/about/index.html'], fetch: never })
  assert.equal(inferred.summary.errors, 0)
  await assert.rejects(checkSeo({ root, files: ['dist/missing.html'], fetch: never }), /not found/u)
  await assert.rejects(checkSeo({ root, files: ['nothing/**/*.html'], fetch: never }), /No files match/u)
  await assert.rejects(checkSeo({ root, files: ['../outside.html'], fetch: never }), /files must be/u)
})

test('safety: credentials in URLs, non-http schemes and secret headers are refused; configured headers are sent only to the same origin', async t => {
  const server = await startServer(); t.after(server.close)
  await assert.rejects(checkSeo({ urls: ['https://user:pass@example.com/'] }), /without credentials/u)
  await assert.rejects(checkSeo({ urls: ['ftp://example.com/'] }), /not an http/u)
  await assert.rejects(checkSeo({ baseUrl: 'file:///tmp/x' }), /http/u)
  await assert.rejects(checkSeo({ baseUrl: server.origin, urls: ['/'], headers: { Authorization: 'Bearer x' } }), /credentials/u)
  await assert.rejects(checkSeo({ baseUrl: server.origin, urls: ['/'], headers: { 'X-Note': 'Bearer abc' } }), /credentials/u)
  await assert.rejects(checkSeo({ baseUrl: server.origin, urls: ['/'], headers: { 'X-Api-Key': 'k' } }), /credentials/u)
  await checkSeo({ baseUrl: server.origin, urls: ['/'], ...quiet, ogImage: { check: false }, headers: { 'X-Audit': 'fixture' }, userAgent: 'FixtureAgent/2' })
  const last = server.requests.at(-1)
  assert.equal(last.headers['x-audit'], 'fixture')
  assert.equal(last.headers['user-agent'], 'FixtureAgent/2')
  assert.equal(last.headers.cookie, undefined)
  const capped = await checkSeo({ baseUrl: server.origin, urls: ['/'], ...quiet, ogImage: { check: false }, maxBytes: 1024 })
  assert.equal(find(capped, 'page-size').length, 1)
  const values = JSON.stringify(await checkSeo({ baseUrl: server.origin, urls: ['/missing'], ...quiet, title: { min: 1, max: 2 } }))
  assert.ok(values.length > 0)
})

test('finding values are truncated to 120 characters', async t => {
  const server = await startServer(); t.after(server.close)
  const report = await checkSeo({ baseUrl: server.origin, urls: ['/dup-a'], ...quiet, ogImage: { check: false }, title: { max: 3 } })
  assert.ok(report.findings.every(finding => (finding.value ?? '').length <= 120))
  const long = await checkSeo({ baseUrl: server.origin, urls: ['/badjsonld'], ...quiet, ogImage: { check: false } })
  assert.ok(find(long, 'json-ld-parse')[0].value.length <= 120)
})

test('configuration: seo targets are typed and validated', () => {
  const ok = { version: 1, seo: { targets: { site: { baseUrl: 'https://{env}.example.com', urls: ['/'], rules: { 'og-image-alt': 'off' }, environments: { production: { baseUrl: 'https://example.com', botUserAgents: ['Twitterbot'] } } } } } }
  assert.doesNotThrow(() => validateConfig(ok))
  const bad = patch => () => validateConfig({ version: 1, seo: { targets: { site: { baseUrl: 'https://example.com', ...patch } } } })
  assert.throws(bad({ rules: { 'no-such-rule': 'warn' } }), /Unknown .*rules id/u)
  assert.throws(bad({ rules: { title: 'info' } }), /error, warn or off/u)
  assert.throws(bad({ headers: { Cookie: 'a=b' } }), /credentials/u)
  assert.throws(bad({ baseUrl: 'ftp://example.com' }), /http/u)
  assert.throws(bad({ baseUrl: 'https://user:pw@example.com' }), /credentials/u)
  assert.throws(bad({ title: { min: 20, max: 10 } }), /min must not exceed/u)
  assert.throws(bad({ crawl: { fromSitemap: 5 }, sitemap: false }), /needs the sitemap/u)
  assert.throws(bad({ files: ['/abs/path.html'] }), /files/u)
  assert.throws(bad({ unknown: 1 }), /Unknown seo target site field/u)
  assert.throws(bad({ timeout: 0 }), /timeout/u)
  assert.throws(bad({ concurrency: 100 }), /concurrency/u)
  assert.throws(() => validateConfig({ version: 1, seo: { targets: { site: { sitemap: true } } } }), /needs a baseUrl, urls or files/u)
})

test('CLI: repeated --url and --file are collected; other options may not repeat', () => {
  const parsed = parse(['seo', 'check', '--url', '/a', '--url=/b', '--file', 'dist/*.html', '--json'])
  assert.equal(parsed.key, 'seo check')
  assert.deepEqual(parsed.repeated, { url: ['/a', '/b'], file: ['dist/*.html'] })
  assert.throws(() => parse(['seo', 'check', '--target', 'a', '--target', 'b']), /Duplicate option/u)
})

async function project(t, seo) {
  const server = await startServer(); t.after(server.close)
  const root = await mkdtemp(join(tmpdir(), 'rds-seo-cli-'))
  await writeFile(join(root, 'reusable-dev-scripts.config.json'), JSON.stringify({ version: 1, seo: seo(server.origin) }))
  const logs = []
  const run = (...args) => main([...args, '--cwd', root], undefined, line => logs.push(line))
  return { server, root, logs, run }
}

test('CLI: --json prints only the report, errors fail the command, --strict also fails on warnings, --url works without configuration', async t => {
  const { server, root, logs, run } = await project(t, origin => ({ targets: { site: { baseUrl: origin, urls: ['/', '/missing'], robots: false, sitemap: false, ogImage: { check: false } }, clean: { baseUrl: origin, urls: ['/'], robots: false, sitemap: false, ogImage: { check: false } } } }))
  await assert.rejects(run('seo', 'check', '--target', 'site', '--json'), /SEO check found 1 error/u)
  const report = JSON.parse(logs.join('\n'))
  assert.equal(report.ok, false)
  assert.ok(report.findings.every(finding => ['rule', 'level', 'url', 'message'].every(key => key in finding)))
  assert.equal(logs.length, 1)
  logs.length = 0
  await run('seo', 'check', '--target', 'clean')
  assert.match(logs.at(-1), /^SEO check: 0 errors, 0 warnings, 1 info across 1 URL$/u)
  assert.match(logs[0], /^ok\s+http:\/\/127\.0\.0\.1:\d+\/ \(HTTP 200/u)
  const warnOnly = await project(t, origin => ({ targets: { warn: { baseUrl: origin, urls: ['/small-image'], robots: false, sitemap: false } } }))
  await warnOnly.run('seo', 'check')
  await assert.rejects(warnOnly.run('seo', 'check', '--strict'), /1 warning \(--strict\)/u)
  await assert.rejects(warnOnly.run('seo', 'check', '--strict', '--url', '/small-image'), /--strict/u)
  // --url replaces the configured URLs; a path needs the target baseUrl.
  logs.length = 0
  await run('seo', 'check', '--target', 'clean', '--url', '/dup-a', '--url', '/dup-b', '--max-urls', '1')
  assert.equal(logs.filter(line => /^(ok|WARN|FAIL)/u.test(line)).length, 1)
  assert.match(logs[0], /\/dup-a/u)
  // No configuration at all: an absolute URL, defaults for everything else (robots.txt and sitemap.xml are fetched).
  const bare = await mkdtemp(join(tmpdir(), 'rds-seo-bare-'))
  const bareLogs = []
  await assert.rejects(main(['seo', 'check', '--cwd', bare, '--url', `${server.origin}/`], undefined, line => bareLogs.push(line)), /SEO check found 2 errors/u)
  assert.match(bareLogs.join('\n'), /sitemap-bad\.xml/u)
  await assert.rejects(main(['seo', 'check', '--cwd', bare, '--url', '/relative'], undefined, () => {}), /needs a baseUrl/u)
  await assert.rejects(main(['seo', 'check', '--cwd', bare], undefined, () => {}), /Pass --url or --file/u)
  await assert.rejects(run('seo', 'check', '--target', 'site', '--max-urls', '0'), /--max-urls/u)
  await assert.rejects(run('seo', 'check', '--target', 'nope'), /Select a configured seo target/u)
  void root
})

test('CLI: --file works without configuration and checks offline', async t => {
  const root = await mkdtemp(join(tmpdir(), 'rds-seo-files-'))
  await mkdir(join(root, 'out'), { recursive: true })
  await writeFile(join(root, 'out/index.html'), page('https://www.example.com', '/'))
  const logs = []
  await main(['seo', 'check', '--cwd', root, '--file', 'out/*.html'], undefined, line => logs.push(line))
  assert.match(logs[0], /^ok\s+out\/index\.html/u)
})

test('CLI: environments override the target and expand {env}; the environment is required when the target has them', async t => {
  const { run, logs } = await project(t, origin => ({ targets: { site: { baseUrl: 'http://{env}.invalid', urls: ['/'], robots: false, sitemap: false, ogImage: { check: false }, environments: { local: { baseUrl: origin } } } } }))
  await assert.rejects(run('seo', 'check'), /explicit --env/u)
  await run('seo', 'check', '--env', 'local')
  assert.match(logs[0], /^ok\s+http:\/\/127\.0\.0\.1/u)
})

test('CLI: --dry-run prints the plan and makes no request', async t => {
  const { server, run, logs } = await project(t, origin => ({ targets: { site: { baseUrl: origin, urls: ['/', '/about'], botUserAgents: ['Twitterbot'], crawl: { fromSitemap: 3, sample: 'spread' }, headers: { 'X-Audit-Note': 'plainvalue' } } } }))
  await run('seo', 'check', '--dry-run', '--max-urls', '5')
  assert.equal(server.requests.length, 0)
  const text = logs.join('\n')
  assert.match(text, /\[plan\] SEO check of target "site"/u)
  assert.match(text, /URLs: \/, \/about/u)
  assert.match(text, /bot user agents: Twitterbot/u)
  assert.match(text, /3 more URLs from the sitemap \(spread\)/u)
  assert.match(text, /at most 5 URLs/u)
  assert.doesNotMatch(text, /Audit-Note|plainvalue/u)
})

test('library: seoCheck with a fake fetch never touches the network and receives manual-redirect GET options', async () => {
  const calls = []
  const fake = async (url, init) => {
    calls.push({ url: String(url), init })
    return new Response(page('https://example.com', '/'), { status: 200, headers: { 'content-type': 'text/html' } })
  }
  const report = await checkSeo({ baseUrl: 'https://example.com', urls: ['/'], robots: false, sitemap: false, ogImage: { check: false }, fetch: fake })
  assert.equal(report.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].init.method, 'GET')
  assert.equal(calls[0].init.redirect, 'manual')
  assert.equal(calls[0].init.credentials, 'omit')
  assert.ok(calls[0].init.signal instanceof AbortSignal)
  assert.equal(typeof Context, 'function')
  assert.equal(typeof seoCheck, 'function')
})

test('CLI: a target-level defaultEnvironment replaces --env; false runs the base target without overrides', async t => {
  const named = await project(t, origin => ({ targets: { site: { baseUrl: 'http://{env}.invalid', urls: ['/'], robots: false, sitemap: false, ogImage: { check: false }, defaultEnvironment: 'local', environments: { local: { baseUrl: origin } } } } }))
  await named.run('seo', 'check')
  assert.match(named.logs[0], /^ok\s+http:\/\/127\.0\.0\.1/u)
  const base = await project(t, origin => ({ targets: { site: { baseUrl: origin, urls: ['/'], robots: false, sitemap: false, ogImage: { check: false }, defaultEnvironment: false, environments: { production: { baseUrl: 'http://prod.invalid' } } } } }))
  await base.run('seo', 'check')
  assert.match(base.logs[0], /^ok\s+http:\/\/127\.0\.0\.1/u)
  await assert.rejects(base.run('seo', 'check', '--env', 'production'), /fetch|failed|error/iu)
  const bad = await project(t, () => ({ targets: { site: { baseUrl: 'http://{env}.invalid', urls: ['/'], defaultEnvironment: false } } }))
  await assert.rejects(bad.run('seo', 'check'), /cannot use \{env\}/u)
  assert.throws(() => validateConfig({ version: 1, seo: { targets: { site: { baseUrl: 'https://example.com', defaultEnvironment: 5 } } } }), /defaultEnvironment/u)
})
