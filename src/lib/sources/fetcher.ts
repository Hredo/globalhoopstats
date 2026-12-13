const DEFAULT_TIMEOUT_MS = 15_000

/**
 * Identifiable crawler User-Agent. We deliberately identify ourselves instead
 * of masquerading as a browser: it is good-faith, honest scraping, it lets a
 * data owner (FEB, ACB, leagues…) recognise — and if they ever wish, throttle
 * or contact — our traffic, and it keeps the door open to a future official
 * data agreement instead of looking like evasion. The contact URL resolves to
 * the public crawler-policy page at /bot.
 */
const DEFAULT_USER_AGENT =
  "GlobalHoopStatsBot/1.0 (+https://globalhoopstats.es/bot; data@globalhoopstats.es)"

function botUserAgent(): string {
  return process.env.SCRAPER_USER_AGENT?.trim() || DEFAULT_USER_AGENT
}

/**
 * Per-host politeness. We serialise every request to a given host and keep a
 * minimum gap between them, so we never send a source a burst of parallel
 * traffic — even when two leagues that share a host (the three FEB divisions
 * all read baloncestoenvivo.feb.es) sync at the same time.
 */
const MIN_HOST_INTERVAL_MS = Number(
  process.env.SCRAPER_MIN_HOST_INTERVAL_MS ?? 1200,
)

/**
 * Hosts that publish a stricter limit than our default gap. Sports-Reference
 * (basketball-reference.com) allows ~20 requests/minute and jails an offending
 * IP for up to a day, answering 403 until the jail lifts — the default 1.2 s
 * gap (~50/min) is the likely cause of the 403s the production sync started
 * getting there in 2026-10. 3.5 s ≈ 17/min.
 */
const HOST_MIN_INTERVAL_MS: Record<string, number> = {
  "www.basketball-reference.com": 3_500,
  // EuroLeague's shot-by-shot feed answers 429 when read faster than ~1 game
  // every 1.8 s (one request per game played).
  "live.euroleague.net": 2_000,
}

export function minIntervalFor(host: string): number {
  return Math.max(MIN_HOST_INTERVAL_MS, HOST_MIN_INTERVAL_MS[host] ?? 0)
}

const hostChains = new Map<string, Promise<void>>()
const lastHostHit = new Map<string, number>()

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/**
 * Run `fn` in the per-host queue: it waits its turn behind any in-flight request
 * to the same host, then waits out the remaining politeness interval before
 * firing. Concurrency per host is therefore exactly 1.
 */
async function withHostSlot<T>(host: string, fn: () => Promise<T>): Promise<T> {
  const prev = hostChains.get(host) ?? Promise.resolve()
  const run = prev.then(async () => {
    const since = Date.now() - (lastHostHit.get(host) ?? 0)
    const wait = minIntervalFor(host) - since
    if (wait > 0) await sleep(wait)
    try {
      return await fn()
    } finally {
      lastHostHit.set(host, Date.now())
    }
  })
  // Keep the chain alive but never let one failure poison the queue for the
  // next caller — swallow the settled result here, the awaited `run` still
  // surfaces the real error/value to the caller.
  hostChains.set(
    host,
    run.then(
      () => undefined,
      () => undefined,
    ),
  )
  return run
}

export class FetchError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly url?: string,
    /** Server-requested wait (from `Retry-After`) before retrying, in ms. */
    public readonly retryAfterMs?: number,
  ) {
    super(message)
    this.name = "FetchError"
  }
}

export type FetchInit = {
  method?: string
  body?: string
  headers?: Record<string, string>
  timeoutMs?: number
  retries?: number
  backoffMs?: number
}

/**
 * Whether a failed request is worth repeating. A 4xx is the server's answer,
 * not a hiccup: retrying a 403 only adds hits to an IP the source has already
 * blocked and keeps the block alive. Timeouts, 408, 429 and 5xx are transient.
 */
export function isRetryable(err: unknown): boolean {
  if (!(err instanceof FetchError) || err.status === undefined) return true
  if (err.status === 408 || err.status === 429) return true
  return err.status < 400 || err.status >= 500
}

/** Parse an HTTP `Retry-After` header (delta-seconds or HTTP-date) into ms. */
function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined
  const secs = Number(value)
  if (Number.isFinite(secs)) return Math.min(Math.max(secs, 0) * 1000, 60_000)
  const date = Date.parse(value)
  if (!Number.isNaN(date)) {
    return Math.min(Math.max(date - Date.now(), 0), 60_000)
  }
  return undefined
}

/**
 * Polite, identifiable HTTP fetch returning the raw response body as text.
 * Applies: honest UA, per-host rate limiting, timeout, bounded retries with
 * backoff (transient failures only), and respect for the server's
 * `Retry-After` on 429/503.
 */
async function politeFetch(url: string, init: FetchInit = {}): Promise<string> {
  const {
    method = "GET",
    body,
    headers = {},
    timeoutMs = DEFAULT_TIMEOUT_MS,
    retries = 2,
    backoffMs = 500,
  } = init

  const host = hostOf(url)
  const finalHeaders: Record<string, string> = {
    "User-Agent": botUserAgent(),
    Accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
    ...headers,
  }
  if (
    body &&
    !("Content-Type" in finalHeaders) &&
    !("content-type" in finalHeaders)
  ) {
    finalHeaders["Content-Type"] = "application/x-www-form-urlencoded"
  }

  let lastError: unknown
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await withHostSlot(host, async () => {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), timeoutMs)
        try {
          const res = await fetch(url, {
            method,
            body,
            headers: finalHeaders,
            signal: controller.signal,
          })
          // The host goes in the message: "HTTP 403" alone in the admin sync
          // log cannot say which of a league's sources refused us.
          if (res.status === 429 || res.status === 503) {
            throw new FetchError(
              `HTTP ${res.status} ${res.statusText} from ${host}`,
              res.status,
              url,
              parseRetryAfter(res.headers.get("retry-after")),
            )
          }
          if (!res.ok) {
            throw new FetchError(
              `HTTP ${res.status} ${res.statusText} from ${host}`,
              res.status,
              url,
            )
          }
          return await res.text()
        } finally {
          clearTimeout(timer)
        }
      })
    } catch (err) {
      lastError = err
      if (!isRetryable(err)) break
      if (attempt < retries) {
        const retryAfter =
          err instanceof FetchError ? err.retryAfterMs : undefined
        await sleep(retryAfter ?? backoffMs * (attempt + 1))
      }
    }
  }
  if (lastError instanceof Error) throw lastError
  throw new FetchError(`Unknown error fetching ${url}`)
}

/** Polite fetch returning the response body as text (HTML, etc.). */
export async function fetchText(
  url: string,
  init: FetchInit = {},
): Promise<string> {
  return politeFetch(url, init)
}

/**
 * Like `fetchText`, but returns null when the page does not exist (404).
 *
 * Season-scoped pages are published when a competition opens its season, not
 * before: Basketball-Reference has no `/2027_per_game.html` in August 2026, and
 * asking for one is a 404, not a failure. An adapter that lets that 404 escape
 * aborts the whole league sync, which is how a preseason roster ingest — the
 * one thing that has to work at the turn of a season — got taken down by a page
 * that simply is not out yet.
 *
 * Only 404 is swallowed. A timeout, a 5xx or a 429 is a real problem and still
 * throws, so a source outage can never be mistaken for an empty season.
 */
export async function fetchTextIfPublished(
  url: string,
  init: FetchInit = {},
): Promise<string | null> {
  try {
    return await politeFetch(url, init)
  } catch (err) {
    if (err instanceof FetchError && err.status === 404) return null
    throw err
  }
}

/** `fetchJson` with the 404 rule of `fetchTextIfPublished`. */
export async function fetchJsonIfPublished<T>(
  url: string,
  init: FetchInit = {},
): Promise<T | null> {
  try {
    return await fetchJson<T>(url, init)
  } catch (err) {
    if (err instanceof FetchError && err.status === 404) return null
    throw err
  }
}

/** Polite fetch that parses the response body as JSON. */
export async function fetchJson<T>(
  url: string,
  init: FetchInit = {},
): Promise<T> {
  const text = await politeFetch(url, {
    ...init,
    headers: { Accept: "application/json, text/plain, */*", ...init.headers },
  })
  try {
    return JSON.parse(text) as T
  } catch (parseErr) {
    throw new FetchError(
      `Invalid JSON from ${url}: ${(parseErr as Error).message}`,
      undefined,
      url,
    )
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
