// Bounded, read-only HTTP for the SEO audit: GET only, http(s) only, manual redirects (at most 5), a total deadline,
// a response size cap, no cookies and no credentials. Failures are reduced to short sanitized reasons.

export const maxRedirects = 5

export interface FetchedPage {
  /** The URL that was requested. */
  url: string
  /** The URL of the last response. */
  finalUrl: string
  /** Every redirect taken, in order. */
  redirects: { from: string; to: string; status: number }[]
  status: number
  headers: Headers
  body: Buffer
  /** The body was cut at the size limit. */
  truncated: boolean
  ms: number
  /** Why no usable response arrived (never includes the URL, headers or body). */
  error?: string
}

export interface GetOptions {
  fetcher: typeof fetch
  userAgent: string
  headers?: Record<string, string>
  /** Seconds for the whole request, redirects and body included. */
  timeout: number
  maxBytes: number
  accept?: string
}

export function httpUrl(value: string, base?: string): URL | undefined {
  if (!URL.canParse(value, base)) return undefined
  const url = new URL(value, base)
  return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password ? url : undefined
}

const redirectStatuses = new Set([301, 302, 303, 307, 308])

function reason(error: unknown, timeout: number): string {
  const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : ''
  if (name === 'TimeoutError' || name === 'AbortError') return `timed out after ${timeout}s`
  const cause = error && typeof error === 'object' && 'cause' in error ? error.cause : undefined
  const code = cause && typeof cause === 'object' && 'code' in cause ? String(cause.code) : ''
  return /^[A-Z0-9_]{3,40}$/u.test(code) ? `request failed (${code})` : 'request failed'
}

async function readBody(response: Response, limit: number): Promise<{ body: Buffer; truncated: boolean }> {
  if (!response.body) return { body: Buffer.alloc(0), truncated: false }
  const chunks: Buffer[] = []
  let size = 0
  const reader = response.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return { body: Buffer.concat(chunks), truncated: false }
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      if (size + chunk.length > limit) {
        chunks.push(chunk.subarray(0, limit - size))
        void reader.cancel().catch(() => {})
        return { body: Buffer.concat(chunks), truncated: true }
      }
      chunks.push(chunk); size += chunk.length
    }
  } finally { reader.releaseLock?.() }
}

export async function getPage(url: string, options: GetOptions): Promise<FetchedPage> {
  const started = performance.now()
  const signal = AbortSignal.timeout(Math.max(1, Math.ceil(options.timeout * 1000)))
  const result: FetchedPage = { url, finalUrl: url, redirects: [], status: 0, headers: new Headers(), body: Buffer.alloc(0), truncated: false, ms: 0 }
  let current = url
  try {
    for (;;) {
      const parsed = httpUrl(current)
      if (!parsed) { result.error = 'only http(s) URLs without credentials are fetched'; break }
      const sameOrigin = parsed.origin === new URL(url).origin
      const response = await options.fetcher(parsed, {
        method: 'GET', redirect: 'manual', signal, credentials: 'omit',
        headers: { 'user-agent': options.userAgent, accept: options.accept ?? 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', ...(sameOrigin ? options.headers : {}) },
      })
      result.status = response.status; result.headers = response.headers; result.finalUrl = current
      const location = response.headers.get('location')
      if (redirectStatuses.has(response.status) && location) {
        void response.body?.cancel().catch(() => {})
        const target = httpUrl(location, current)
        if (!target) { result.error = 'redirect to a URL that is not http(s)'; break }
        if (result.redirects.length >= maxRedirects) { result.error = `more than ${maxRedirects} redirects`; break }
        target.hash = ''
        result.redirects.push({ from: current, to: target.href, status: response.status })
        current = target.href
        continue
      }
      const { body, truncated } = await readBody(response, options.maxBytes)
      result.body = body; result.truncated = truncated
      break
    }
  } catch (error) { result.error = reason(error, options.timeout) }
  result.ms = Math.round(performance.now() - started)
  return result
}

/** Runs `work` over `items` with at most `limit` in flight; results keep the input order. */
export async function pool<T, R>(items: T[], limit: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (; next < items.length;) { const index = next++; results[index] = await work(items[index]!, index) }
  }))
  return results
}
