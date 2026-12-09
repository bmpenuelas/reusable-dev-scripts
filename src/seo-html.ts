// A small, forgiving HTML head/tag scanner for the SEO audit. It is not an HTML parser: it recognizes start tags
// (any quote style, any case), skips comments, <script> and <style> (keeping JSON-LD scripts), and decodes entities.
// It never throws on malformed input.

export type Attributes = Record<string, string>

export interface HtmlScan {
  /** Whether an <html> start tag was seen. */
  hasHtml: boolean
  lang?: string
  title?: string
  metas: Attributes[]
  links: Attributes[]
  /** Number of <h1> start tags. */
  h1: number
  images: { total: number; withoutAlt: number }
  /** Raw text of every `<script type="application/ld+json">`. */
  jsonLd: string[]
}

const named: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®', trade: '™', mdash: '—', ndash: '–',
  hellip: '…', laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', middot: '·', bull: '•', euro: '€', times: '×',
}

export function decodeEntities(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,9}));?/gu, (whole, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
    if (name !== undefined) return Object.hasOwn(named, name) ? named[name]! : whole
    const code = dec !== undefined ? Number(dec) : Number.parseInt(hex!, 16)
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : whole
  })
}

const isSpace = (char: string | undefined) => char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === '\f'

/** Reads attributes from `html[start..]` up to the closing `>`. Returns the end index (after `>`). The first occurrence of an attribute wins. */
function readTag(html: string, start: number): { attributes: Attributes; end: number } {
  const attributes: Attributes = Object.create(null)
  let index = start
  while (index < html.length) {
    while (index < html.length && (isSpace(html[index]) || html[index] === '/')) index++
    if (index >= html.length) break
    if (html[index] === '>') return { attributes, end: index + 1 }
    const nameStart = index
    while (index < html.length && !isSpace(html[index]) && html[index] !== '=' && html[index] !== '>' && html[index] !== '/') index++
    const name = html.slice(nameStart, index).toLowerCase()
    while (index < html.length && isSpace(html[index])) index++
    let value = ''
    if (html[index] === '=') {
      index++
      while (index < html.length && isSpace(html[index])) index++
      const quote = html[index]
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, index + 1)
        const stop = close < 0 ? html.length : close
        value = html.slice(index + 1, stop)
        index = close < 0 ? html.length : close + 1
      } else {
        const valueStart = index
        while (index < html.length && !isSpace(html[index]) && html[index] !== '>') index++
        value = html.slice(valueStart, index)
      }
    }
    if (name && !(name in attributes)) attributes[name] = decodeEntities(value)
  }
  return { attributes, end: html.length }
}

function endOfRawText(html: string, from: number, name: string): number {
  // A regular expression instead of lower-casing the text: case mapping can change string length and shift indices.
  const pattern = new RegExp(`</${name}`, 'giu')
  pattern.lastIndex = from
  const close = pattern.exec(html)
  return close ? close.index : html.length
}

export function scanHtml(html: string): HtmlScan {
  const scan: HtmlScan = { hasHtml: false, metas: [], links: [], h1: 0, images: { total: 0, withoutAlt: 0 }, jsonLd: [] }
  let index = 0
  while (index < html.length) {
    const open = html.indexOf('<', index)
    if (open < 0) break
    if (html.startsWith('<!--', open)) {
      const close = html.indexOf('-->', open + 4)
      index = close < 0 ? html.length : close + 3
      continue
    }
    const next = html[open + 1]
    if (next === '!' || next === '?') {
      const close = html.indexOf('>', open + 2)
      index = close < 0 ? html.length : close + 1
      continue
    }
    if (next === '/') {
      const close = html.indexOf('>', open + 2)
      index = close < 0 ? html.length : close + 1
      continue
    }
    if (next === undefined || !/[A-Za-z]/u.test(next)) { index = open + 1; continue }
    let nameEnd = open + 1
    while (nameEnd < html.length && /[A-Za-z0-9:-]/u.test(html[nameEnd]!)) nameEnd++
    const name = html.slice(open + 1, nameEnd).toLowerCase()
    const { attributes, end } = readTag(html, nameEnd)
    index = end
    switch (name) {
      case 'html': scan.hasHtml = true; if (scan.lang === undefined && attributes.lang !== undefined) scan.lang = attributes.lang.trim(); break
      case 'meta': scan.metas.push(attributes); break
      case 'link': scan.links.push(attributes); break
      case 'h1': scan.h1++; break
      case 'img': scan.images.total++; if (!('alt' in attributes)) scan.images.withoutAlt++; break
      case 'title': {
        const stop = endOfRawText(html, index, 'title')
        if (scan.title === undefined) scan.title = decodeEntities(html.slice(index, stop)).replace(/\s+/gu, ' ').trim()
        index = stop
        break
      }
      case 'script': {
        const stop = endOfRawText(html, index, 'script')
        if ((attributes.type ?? '').trim().toLowerCase() === 'application/ld+json') scan.jsonLd.push(html.slice(index, stop))
        index = stop
        break
      }
      case 'style': case 'textarea': case 'xmp': index = endOfRawText(html, index, name); break
    }
  }
  return scan
}

/** Values of `<meta>` tags whose `name` (or `property`) equals `key`, case-insensitively. */
export function metaValues(scan: HtmlScan, key: string, attributes: ('name' | 'property')[] = ['name', 'property']): string[] {
  const wanted = key.toLowerCase()
  return scan.metas.filter(meta => attributes.some(attribute => (meta[attribute] ?? '').trim().toLowerCase() === wanted) && meta.content !== undefined).map(meta => meta.content!.trim())
}

/** `<link>` tags whose space-separated `rel` contains `rel`. */
export function linksWithRel(scan: HtmlScan, rel: string): Attributes[] {
  return scan.links.filter(link => (link.rel ?? '').toLowerCase().split(/\s+/u).includes(rel))
}
