/** GET /api/live?country=GB&stations=MAN,HUD,LDS: the trains running on a route now, as one LiveFeed. Runs in the
 *  site's Cloudflare Worker (worker/index.ts) and in the Vite dev server, so the Realtime Trains token stays on the
 *  server: RTT's terms forbid putting it in a page. The viewer fetches Amtraker itself (no key, open to browsers) and
 *  comes here for the US only when that fails. */
import { AMTRAKER_ATTRIBUTION, AMTRAKER_URL, fromAmtraker, fromRttBoards, fromRttService, RTT_ATTRIBUTION, RTT_BASE, type LiveFeed } from './feed'

export interface LiveEnv { RTT_TOKEN?: string }
export interface LiveAnswer { status: number; feed: LiveFeed; maxAge: number }

/** A board per station is one API call, so a long route asks at most this many stations, spread along it. */
export const MAX_BOARDS = 12
const CODE = /^[A-Z0-9]{2,8}$/
const TIMEOUT_MS = 8000
const UA = 'train-link-simulator (live trains on the route map)'

/** Up to `max` of the codes, evenly spread and always both ends. */
export function anchors(codes: string[], max = MAX_BOARDS): string[] {
  if (codes.length <= max) return codes
  const out: string[] = []
  for (let k = 0; k < max; k++) out.push(codes[Math.round(k * (codes.length - 1) / (max - 1))])
  return [...new Set(out)]
}

// An RTT token is either a long-life access token or a refresh token that buys short-life access tokens (the free
// tokens from api-portal.rtt.io are refresh tokens: /api/get_access_token swaps one for an access token for 20 minutes).
let exchanged: { from: string; token: string; until: number } | null = null
let swapping: Promise<string | null> | null = null

/** One swap at a time: boards asked in parallel all wait for the same new access token. */
function swapToken(token: string, doFetch: typeof fetch, now: number): Promise<string | null> {
  return (swapping ??= (async () => {
    try {
      const r = await doFetch(`${RTT_BASE}/api/get_access_token`, { headers: { authorization: `Bearer ${token}`, accept: 'application/json', 'user-agent': UA }, signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(() => null)
      const body = r?.ok ? await r.json().catch(() => null) as { token?: string; validUntil?: string } | null : null
      if (!body?.token) return null
      exchanged = { from: token, token: body.token, until: Date.parse(body.validUntil ?? '') || now + 10 * 60_000 }
      return body.token
    } finally { swapping = null }
  })())
}

async function rttGet(path: string, token: string, doFetch: typeof fetch, now: number): Promise<Response> {
  const go = (t: string) => doFetch(`${RTT_BASE}${path}`, { headers: { authorization: `Bearer ${t}`, accept: 'application/json', 'user-agent': UA }, signal: AbortSignal.timeout(TIMEOUT_MS) })
  const cached = () => (exchanged && exchanged.from === token && exchanged.until > now + 60_000 ? exchanged.token : null)
  const used = cached()
  const first = await go(used ?? token)
  if (first.status !== 401) return first
  // a refresh token, or an access token that has stopped working early (a newer swap, a revoked token): take the one
  // another board has just bought, else swap
  const latest = cached()
  const fresh = latest && latest !== used ? latest : await swapToken(token, doFetch, now)
  return fresh ? go(fresh) : first
}

const isoMinute = (ms: number) => new Date(ms).toISOString().slice(0, 16) + ':00Z'

export async function liveFeed(q: URLSearchParams, env: LiveEnv, doFetch: typeof fetch = fetch, now = Date.now()): Promise<LiveAnswer> {
  const country = (q.get('country') ?? '').toUpperCase()
  const codes = [...new Set((q.get('stations') ?? '').toUpperCase().split(',').filter(c => CODE.test(c)))].slice(0, 80)
  const at = new Date(now).toISOString()
  const answer = (status: number, f: Omit<LiveFeed, 'fetchedAt'>, maxAge = 60): LiveAnswer => ({ status, feed: { ...f, fetchedAt: at }, maxAge })
  if (q.has('service')) return serviceFeed(country, q.get('service') ?? '', env, doFetch, answer, now)
  if (!codes.length) return answer(400, { status: 'unavailable', source: '', attribution: '', message: 'Give the route\'s station codes as ?stations=A,B,C.', trains: [] }, 0)

  if (country === 'US') {
    const base = { source: 'Amtraker', attribution: AMTRAKER_ATTRIBUTION }
    try {
      const res = await doFetch(AMTRAKER_URL, { headers: { accept: 'application/json', 'user-agent': UA }, signal: AbortSignal.timeout(TIMEOUT_MS) })
      if (!res.ok) return answer(200, { ...base, status: 'unavailable', message: `Amtraker answered ${res.status}.`, trains: [] }, 30)
      return answer(200, { ...base, status: 'ok', trains: fromAmtraker(await res.json(), new Set(codes)) })
    } catch (e) {
      return answer(200, { ...base, status: 'unavailable', message: `Amtraker could not be reached (${(e as Error).name}).`, trains: [] }, 30)
    }
  }

  if (country === 'GB') {
    const base = { source: 'Realtime Trains', attribution: RTT_ATTRIBUTION }
    const token = env.RTT_TOKEN?.trim()
    if (!token) return answer(200, { ...base, status: 'no_key', message: 'GB live trains need a Realtime Trains API token, kept on the server as RTT_TOKEN (see docs/hosting.md).', trains: [] }, 300)
    // A window from 75 minutes back to 45 ahead holds each train's last station behind it and its next one ahead.
    const from = isoMinute(now - 75 * 60_000), to = isoMinute(now + 45 * 60_000)
    const board = async (code: string) => {
      let res = await rttGet(`/gb-nr/location?code=${code}&timeFrom=${from}&timeTo=${to}`, token, doFetch, now)
      // a token whose time window is limited refuses a custom one: fall back to the default hour from 30 minutes back
      if (res.status === 400) res = await rttGet(`/gb-nr/location?code=${code}&timeFrom=${isoMinute(now - 30 * 60_000)}`, token, doFetch, now)
      if (res.status === 204) return { code, status: 200, body: { services: [] } as unknown, retry: 0 }
      return { code, status: res.status, body: res.ok ? await res.json().catch(() => null) : null, retry: Number(res.headers.get('retry-after')) || 0 }
    }
    let got: Awaited<ReturnType<typeof board>>[]
    try {
      // the first board alone, so a refresh token is swapped for an access token once rather than once per board
      const [head, ...rest] = anchors(codes)
      const first = await board(head)
      got = [first, ...await Promise.all(rest.map(board))]
    } catch (e) {
      return answer(200, { ...base, status: 'unavailable', message: `Realtime Trains could not be reached (${(e as Error).name}).`, trains: [] }, 30)
    }
    if (got.some(g => g.status === 401 || g.status === 403)) return answer(200, { ...base, status: 'no_key', message: 'Realtime Trains refused the token in RTT_TOKEN: check it at api-portal.rtt.io.', trains: [] }, 300)
    const ok = got.filter(g => g.status === 200 && g.body)
    const limited = got.filter(g => g.status === 429)
    if (!ok.length) {
      if (limited.length) { const wait = Math.max(60, ...limited.map(g => g.retry)); return answer(200, { ...base, status: 'rate_limited', retryAfterS: wait, message: 'Realtime Trains asked us to slow down.', trains: [] }, Math.min(wait, 3600)) }
      return answer(200, { ...base, status: 'unavailable', message: `Realtime Trains answered ${[...new Set(got.map(g => g.status))].join(', ')}.`, trains: [] }, 30)
    }
    const missing = got.length - ok.length
    return answer(200, { ...base, status: 'ok', trains: fromRttBoards(ok.map(g => ({ code: g.code, body: g.body }))),
      ...(missing ? { message: `${missing} of ${got.length} station boards did not load; trains near those stations may be missing.` } : {}) }, limited.length ? 120 : 60)
  }

  return answer(200, {
    status: 'unsupported', source: '', attribution: '', trains: [],
    message: country === 'DE' ? 'Live trains for Germany are not connected yet: Deutsche Bahn\'s Timetables API needs DB API Marketplace keys.' : `There is no live train feed for ${country || 'this country'} yet.`,
  }, 3600)
}

/** GET /api/live?country=GB&service=gb-nr:P12345:2026-12-17: one train with all its calls (for the train being followed:
 *  the boards only see it at the stations they ask). */
async function serviceFeed(country: string, id: string, env: LiveEnv, doFetch: typeof fetch,
  answer: (status: number, f: Omit<LiveFeed, 'fetchedAt'>, maxAge?: number) => LiveAnswer, now: number): Promise<LiveAnswer> {
  const base = { source: 'Realtime Trains', attribution: RTT_ATTRIBUTION }
  const m = /^(?:gb-nr:)?([A-Za-z0-9]{1,12}):(\d{4}-\d{2}-\d{2})$/.exec(id)
  if (country !== 'GB' || !m) return answer(400, { ...base, status: 'unavailable', message: 'Give a GB service as ?service=gb-nr:<identity>:<date>.', trains: [] }, 0)
  const token = env.RTT_TOKEN?.trim()
  if (!token) return answer(200, { ...base, status: 'no_key', message: 'GB live trains need a Realtime Trains API token, kept on the server as RTT_TOKEN (see docs/hosting.md).', trains: [] }, 300)
  try {
    const res = await rttGet(`/gb-nr/service?identity=${m[1]}&departureDate=${m[2]}`, token, doFetch, now)
    if (res.status === 401 || res.status === 403) return answer(200, { ...base, status: 'no_key', message: 'Realtime Trains refused the token in RTT_TOKEN: check it at api-portal.rtt.io.', trains: [] }, 300)
    if (res.status === 429) { const wait = Math.max(60, Number(res.headers.get('retry-after')) || 0); return answer(200, { ...base, status: 'rate_limited', retryAfterS: wait, message: 'Realtime Trains asked us to slow down.', trains: [] }, Math.min(wait, 3600)) }
    const train = res.ok ? fromRttService(await res.json().catch(() => null), id.startsWith('gb-nr:') ? id : `gb-nr:${id}`) : null
    if (!train) return answer(200, { ...base, status: 'unavailable', message: `Realtime Trains answered ${res.status} for this train.`, trains: [] }, 30)
    return answer(200, { ...base, status: 'ok', trains: [train] }, 60)
  } catch (e) {
    return answer(200, { ...base, status: 'unavailable', message: `Realtime Trains could not be reached (${(e as Error).name}).`, trains: [] }, 30)
  }
}
