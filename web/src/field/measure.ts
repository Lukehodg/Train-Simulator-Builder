/** The field-test page's measuring and record keeping, kept apart from the page so Node can test it.
 *
 *  A test is a latency probe and a timed download of a file served from the site itself (so the far end is Cloudflare's
 *  nearest location, not some third party). The download is time-boxed and capped: a slow link costs little data and a
 *  fast one still runs long enough to be measured. A run's tests export as a CSV that `tcs train` reads as it is
 *  (tcs/sources/measurements.py, generic preset): timestamp, latitude, longitude, network, download_mbps, latency_ms;
 *  the other columns are notes for people. */

export type Country = 'GB' | 'US' | 'DE'
export type Mode = 'phone' | 'router' | 'wifi'

/** network names as config/networks.yaml and config/countries/<CC>/networks.yaml spell them, so `tcs train` matches them */
export const NETWORKS: Record<Country, string[]> = {
  GB: ['EE', 'O2', 'Vodafone', 'Three'],
  US: ['AT&T', 'Verizon', 'T-Mobile'],
  DE: ['Telekom', 'Vodafone', 'O2'],
}
export const COUNTRY_LABEL: Record<Country, string> = { GB: 'UK', US: 'USA', DE: 'Germany' }

/** what took the measurement: `device` is what `tcs train --device` wants for the file (train Wi-Fi has no network) */
export const MODES: Record<Mode, { label: string; short: string; device: string }> = {
  phone: { label: "My phone's mobile data", short: 'phone, mobile data', device: 'handset' },
  router: { label: 'A test router on one network, with a roof antenna', short: 'router, roof antenna', device: 'rooftop' },
  wifi: { label: "The train's Wi-Fi", short: 'train Wi-Fi', device: 'train-wifi' },
}
export const WIFI_NETWORK = 'Train Wi-Fi'

export const EVERY_S = [15, 30, 60] as const
export const CAP_MB = [2, 8, 16] as const
export const BLOB_BYTES = 16 * 1024 * 1024     // the file a test downloads part of (field/blob.bin)
export const BLOB_PATH = 'field/blob.bin'
export const PING_PATH = 'field/ping.txt'
export const MAX_READ_S = 6                      // stop reading the file after this long, however much has come
export const HEADER_TIMEOUT_S = 10               // no answer by then: no connection
export const OUTAGE_MBPS = 0.5                   // as tcs/train.py: below this a test is an outage, not a slow link

export type Fail = 'no connection' | 'timed out' | 'stalled' | 'signed out' | 'test file missing' | 'server error'
/** failures that say nothing about the link (the row is kept, with no speed, and is not an outage) */
export const NOT_THE_LINK: Fail[] = ['signed out', 'test file missing', 'server error']

export interface Row {
  t: string                 // when the test started (ISO, UTC)
  lat?: number; lon?: number
  acc?: number              // the position's accuracy (m)
  age?: number              // how old the position was at the test (s)
  kmh?: number
  mbps: number | null       // null: no result that says anything about the link (see NOT_THE_LINK); 0: nothing came
  ms: number | null         // latency: median of the probes that answered
  bytes: number
  secs: number
  conn?: string             // the phone's own view of its connection, where the browser says (Android: wifi, cellular)
  err?: Fail
  isp?: number              // the network (AS number) the test's requests left through (/api/field/info; isp.ts)
  ispName?: string          // its name, as Cloudflare reports it
}
/** the train the run was on, from the live feed (detect.ts) or the line alone when no feed says which train */
export interface TrainPick {
  route?: string            // the simulator's route id the phone was on
  service?: string          // the live feed's id for the train ('gb-nr:P12345:2026-12-17', 'us-amtrak:…')
  headcode?: string         // '1A23', 'Texas Eagle 21'
  operator?: string
  origin?: string
  destination?: string
}
export interface Run {
  id: string
  started: string
  ended?: string
  country: Country
  mode: Mode
  network: string           // WIFI_NETWORK for the train's Wi-Fi
  train?: TrainPick
  sent?: { at: string; tests: number }   // sent to the simulator's store (/api/field/runs), and how many tests then
  service?: string          // the person's own note: train, coach
  every: number
  capMb: number
  rows: Row[]
}

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>
type Clock = () => number   // ms

const sleep = (ms: number) => new Promise<null>(r => setTimeout(() => r(null), ms))

/** What a response says when it is not the file: signed out of the site (Cloudflare Access sends a redirect to its
 *  login page, which `redirect: 'manual'` leaves unfollowed), the file missing, or the server failing. */
export function badResponse(res: Pick<Response, 'type' | 'status' | 'ok'>): Fail | undefined {
  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400) || res.status === 401 || res.status === 403) return 'signed out'
  if (res.status === 404) return 'test file missing'
  if (!res.ok) return 'server error'
  return undefined
}

export interface Speed { mbps: number | null; bytes: number; secs: number; err?: Fail }

/** Download up to capBytes of `url`, reading for at most maxReadS once the answer starts. Speed is what came over the
 *  time spent reading, so a link that stalls part-way is measured as slow, not as fast-then-nothing. */
export async function download(fetchFn: Fetch, url: string, o: { capBytes: number; maxReadS?: number; headerTimeoutS?: number; now?: Clock }): Promise<Speed> {
  const now = o.now ?? (() => performance.now())
  const maxRead = (o.maxReadS ?? MAX_READ_S) * 1000
  const ctl = new AbortController()
  const t0 = now()
  const timer = setTimeout(() => ctl.abort(), (o.headerTimeoutS ?? HEADER_TIMEOUT_S) * 1000)
  let res: Response
  try {
    res = await fetchFn(url, { cache: 'no-store', redirect: 'manual', signal: ctl.signal })
  } catch {
    clearTimeout(timer)
    return { mbps: 0, bytes: 0, secs: round((now() - t0) / 1000, 3), err: ctl.signal.aborted ? 'timed out' : 'no connection' }
  }
  clearTimeout(timer)
  const bad = badResponse(res)
  if (bad) { ctl.abort(); return { mbps: null, bytes: 0, secs: 0, err: bad } }
  const start = now()
  let bytes = 0
  let failed = false
  if (res.body) {
    const reader = res.body.getReader()
    try {
      while (bytes < o.capBytes) {
        const left = maxRead - (now() - start)
        if (left <= 0) break
        const r = await Promise.race([reader.read(), sleep(left)])
        if (!r || r.done) break
        bytes += r.value.byteLength
      }
    } catch { failed = true }   // the connection dropped mid-file: what came, came
    reader.cancel().catch(() => {})
  } else {
    bytes = (await res.arrayBuffer()).byteLength
  }
  ctl.abort()
  const secs = Math.max((now() - start) / 1000, 0.001)
  if (!bytes) return { mbps: 0, bytes: 0, secs: round(secs, 3), err: failed ? 'no connection' : 'stalled' }
  return { mbps: round(bytes * 8 / 1e6 / secs, 2), bytes, secs: round(secs, 3) }
}

/** Round-trip time to the site: the median of `n` small requests that answered (null when none did). The first can
 *  include setting up the connection; the median keeps that out. */
export async function latency(fetchFn: Fetch, url: (i: number) => string, o: { n?: number; timeoutS?: number; now?: Clock } = {}): Promise<number | null> {
  const now = o.now ?? (() => performance.now())
  const got: number[] = []
  for (let i = 0; i < (o.n ?? 3); i++) {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), (o.timeoutS ?? 5) * 1000)
    const t0 = now()
    try {
      const res = await fetchFn(url(i), { cache: 'no-store', redirect: 'manual', signal: ctl.signal })
      if (!badResponse(res)) { await res.arrayBuffer(); got.push(now() - t0) }
    } catch { /* no answer: not counted */ }
    clearTimeout(timer)
  }
  return got.length ? Math.round(median(got)) : null
}

export function median(xs: number[]): number {
  const v = [...xs].sort((a, b) => a - b)
  if (!v.length) return NaN
  const m = v.length >> 1
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2
}

const round = (x: number, d: number) => Math.round(x * 10 ** d) / 10 ** d

export type Band = 'good' | 'usable' | 'poor' | 'none' | 'unknown'
/** a single test's speed, in the viewer's colours: 10+ Mbps good, 3+ usable (the per-passenger target in
 *  config/simulation.yaml), anything less poor, under OUTAGE_MBPS no data */
export function band(mbps: number | null | undefined): Band {
  if (mbps == null || !Number.isFinite(mbps)) return 'unknown'
  return mbps < OUTAGE_MBPS ? 'none' : mbps < 3 ? 'poor' : mbps < 10 ? 'usable' : 'good'
}
export const BAND_LABEL: Record<Band, string> = { good: 'Good', usable: 'Usable', poor: 'Poor', none: 'No data', unknown: 'No result' }

/** great-circle distance (m) */
export function metres(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const r = Math.PI / 180, dLat = (bLat - aLat) * r, dLon = (bLon - aLon) * r
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(dLon / 2) ** 2
  return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(h)))
}

export interface Summary { tests: number; median: number | null; outages: number; km: number; minutes: number; mb: number; placed: number }
export function summary(run: Pick<Run, 'rows'>): Summary {
  const tested = run.rows.filter(r => r.mbps != null)
  let km = 0, prev: Row | undefined
  for (const r of run.rows) {
    if (r.lat == null || r.lon == null || (r.acc ?? 0) > 200) continue
    if (prev) km += metres(prev.lat!, prev.lon!, r.lat, r.lon) / 1000
    prev = r
  }
  const t = run.rows.map(r => Date.parse(r.t)).filter(Number.isFinite)
  return {
    tests: tested.length,
    median: tested.length ? round(median(tested.map(r => r.mbps!)), 1) : null,
    outages: tested.filter(r => r.mbps! < OUTAGE_MBPS).length,
    km: round(km, 1),
    minutes: t.length > 1 ? Math.round((Math.max(...t) - Math.min(...t)) / 60000) : 0,
    mb: round(run.rows.reduce((s, r) => s + r.bytes, 0) / 1e6, 1),
    placed: tested.filter(r => r.lat != null).length,
  }
}

/** the most data a run of these settings can use in an hour (MB), if every test reads its whole cap */
export const mbPerHour = (every: number, capMb: number) => Math.round(3600 / every * capMb)

// Column names stay clear of the words tcs's generic reader looks for (carrier, train, device, ...), so the new ones
// can't be mistaken for the network or the measuring device: isp_*, headcode, service_id, route_id.
export const CSV_HEADER = 'timestamp,latitude,longitude,gps_accuracy_m,gps_age_s,speed_kmh,network,measured_with,download_mbps,latency_ms,test_bytes,test_seconds,connection_type,error,service,isp_asn,isp_name,headcode,service_id,route_id'

const num = (x: number | null | undefined, d: number) => (x == null || !Number.isFinite(x) ? '' : String(round(x, d)))
/** a text field: quoted where it has to be, and never read as a formula by a spreadsheet */
export function csvText(s: string | undefined): string {
  if (!s) return ''
  let v = s.replace(/[\r\n]+/g, ' ')
  if (/^[=+\-@\t]/.test(v)) v = `'${v}`
  return /[",]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v
}

export function toCsv(run: Run): string {
  const device = MODES[run.mode].device
  const lines = run.rows.map(r => [
    r.t, num(r.lat, 6), num(r.lon, 6), num(r.acc, 0), num(r.age, 1), num(r.kmh, 1),
    csvText(run.network), device, num(r.mbps, 2), num(r.ms, 0), String(r.bytes), num(r.secs, 3),
    csvText(r.conn), csvText(r.err), csvText(run.service),
    r.isp != null ? String(r.isp) : '', csvText(r.ispName), csvText(run.train?.headcode), csvText(run.train?.service), csvText(run.train?.route),
  ].join(','))
  return [CSV_HEADER, ...lines].join('\n') + '\n'
}

export function fileName(run: Pick<Run, 'started' | 'network' | 'mode'>): string {
  const d = new Date(run.started)
  const p = (n: number) => String(n).padStart(2, '0')
  const when = Number.isFinite(d.getTime()) ? `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}` : 'run'
  const net = run.mode === 'wifi' ? 'train-wifi' : run.network.replace(/[^A-Za-z0-9]+/g, '')
  return `field-test-${when}-${net}-${MODES[run.mode].device}.csv`
}

/** The test file: the same bytes every build (so a deploy re-uploads nothing) that no link compresses. */
export function testBlob(bytes = BLOB_BYTES): Uint8Array {
  const out = new Uint8Array(bytes)
  const words = new Uint32Array(out.buffer, 0, bytes >> 2)
  let x = 0x9e3779b9
  for (let i = 0; i < words.length; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; words[i] = x >>> 0 }
  return out
}
