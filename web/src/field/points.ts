/** Field tests read back for the viewer: GET /api/field/points?country=GB lists the runs phones have sent (server.ts
 *  saveRun keeps each as the CSV measure.ts toCsv writes) and returns their tests as compact rows, for the route view's
 *  field-test layer and the statistics page's "Field tests" section (ui/field-view.ts).
 *
 *  Only what those need: when, where (to 5 decimals), how good the position was, the network and what measured it,
 *  the speed and latency, and the route the phone named. Not the network's AS number or name, the phone's own note,
 *  or the run's id. The site sits behind Cloudflare Access (docs/hosting.md), as do these answers. */
import { CSV_HEADER } from './measure'

export const POINT_COLS = ['t', 'lat', 'lon', 'acc', 'age', 'net', 'dev', 'mbps', 'ms', 'route', 'run'] as const
/** t ISO time; lat, lon; acc position accuracy (m) and age (s), null if unknown; net the network (or Train Wi-Fi); dev
 *  handset, rooftop or train-wifi; mbps null = no result about the link; ms latency; route the route id the phone
 *  named, or null; run the run's index in this answer */
export type PointRow = [string, number, number, number | null, number | null, string, string, number | null, number | null, string | null, number]

export interface FieldPoint {
  t: string; lat: number; lon: number; acc: number | null; age: number | null
  net: string; dev: string; mbps: number | null; ms: number | null; route: string | null; run: number
}

export const MAX_RUNS = 400            // the newest runs a country's answer reads (KV reads per request)
export const MAX_POINTS = 60_000

/** the store as read here: a Workers KV namespace's list and get */
export interface FieldReader {
  list(opts: { prefix: string; cursor?: string; limit?: number }): Promise<{ keys: { name: string }[]; list_complete: boolean; cursor?: string }>
  get(key: string, type: 'text'): Promise<string | null>
}

/** RFC 4180 CSV: quoted fields with "" for a quote, commas and line breaks inside quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = [], cell = '', q = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++ } else q = false }
      else cell += c
    } else if (c === '"' && cell === '') q = true
    else if (c === ',') { row.push(cell); cell = '' }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++
      row.push(cell); rows.push(row); row = []; cell = ''
    } else cell += c
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row) }
  return rows
}

const numOr = (s: string | undefined) => { if (s == null || s.trim() === '') return null; const v = Number(s); return Number.isFinite(v) ? v : null }

/** A run's CSV (measure.ts toCsv) as points: only the tests with a position. */
export function pointsFromCsv(text: string, run: number): PointRow[] {
  const rows = parseCsv(text)
  if (!rows.length) return []
  const head = rows[0], col = (name: string) => head.indexOf(name)
  const want = ['timestamp', 'latitude', 'longitude', 'gps_accuracy_m', 'gps_age_s', 'network', 'measured_with', 'download_mbps', 'latency_ms', 'route_id']
  const at = Object.fromEntries(want.map(n => [n, col(n)])) as Record<string, number>
  if (at.timestamp < 0 || at.latitude < 0 || at.longitude < 0 || at.download_mbps < 0) return []
  const out: PointRow[] = []
  for (const r of rows.slice(1)) {
    const lat = numOr(r[at.latitude]), lon = numOr(r[at.longitude])
    if (lat == null || lon == null || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue
    const t = r[at.timestamp] ?? ''
    if (!Number.isFinite(Date.parse(t))) continue
    out.push([
      new Date(Date.parse(t)).toISOString(), Math.round(lat * 1e5) / 1e5, Math.round(lon * 1e5) / 1e5,
      numOr(r[at.gps_accuracy_m]), numOr(r[at.gps_age_s]), (r[at.network] ?? '').slice(0, 40), (r[at.measured_with] ?? '').slice(0, 20),
      numOr(r[at.download_mbps]), numOr(r[at.latency_ms]), at.route_id >= 0 ? (r[at.route_id] || null) : null, run,
    ])
  }
  return out
}

/** The newest MAX_RUNS runs a country's phones sent, as point rows. */
export async function listPoints(country: string, store: FieldReader): Promise<{ runs: number; rows: PointRow[]; more: boolean }> {
  const keys: string[] = []
  let cursor: string | undefined
  for (let page = 0; page < 50; page++) {                       // 50 pages of 1,000 keys: far beyond a person's runs
    const got = await store.list({ prefix: `runs/${country}/`, cursor, limit: 1000 })
    keys.push(...got.keys.map(k => k.name))
    if (got.list_complete || !got.cursor) break
    cursor = got.cursor
  }
  keys.sort()                                                   // runs/<CC>/<YYYY-MM-DD>/<id>.csv: by day
  const take = keys.slice(-MAX_RUNS)
  const texts = await Promise.all(take.map(k => store.get(k, 'text')))
  const rows: PointRow[] = []
  texts.forEach((t, i) => { if (t && rows.length < MAX_POINTS) rows.push(...pointsFromCsv(t, i).slice(0, MAX_POINTS - rows.length)) })
  return { runs: take.length, rows, more: keys.length > take.length || rows.length >= MAX_POINTS }
}

export const asPoint = (r: PointRow): FieldPoint =>
  ({ t: r[0], lat: r[1], lon: r[2], acc: r[3], age: r[4], net: r[5], dev: r[6], mbps: r[7], ms: r[8], route: r[9], run: r[10] })

/** the columns toCsv writes, for a check that this reader still matches it */
export const WRITTEN_COLS = CSV_HEADER.split(',')
