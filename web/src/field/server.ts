/** The field test's server side, run by the site's Worker (worker/index.ts):
 *    GET  /api/field/info   the network the request came through (isp.ts) and whether runs can be sent
 *    POST /api/field/runs   a finished run from field.html, kept as the CSV `tcs train` reads
 *    POST /api/field/files  a log from an Android app (Network Survey, G-NetTrack), kept as it came
 *    GET  /api/field/points the tests sent from a country, read back for the viewer (points.ts)
 *  Runs and logs go to the Worker's KV namespace (binding FIELD), where the training workflow
 *  (.github/workflows/train-field.yml) collects them. Nothing here keeps the sender's address or sign-in. */
import { cleanIsp, type Isp } from './isp'
import { MODES, NETWORKS, NOT_THE_LINK, WIFI_NETWORK, toCsv, type Country, type Fail, type Mode, type Row, type Run, type TrainPick } from './measure'
import { POINT_COLS, listPoints, type FieldReader } from './points'

/** the part of a Workers KV namespace used here */
export interface FieldStore extends Partial<FieldReader> {
  put(key: string, value: string | ArrayBuffer, opts?: { metadata?: Record<string, unknown> }): Promise<unknown>
}
export interface Answer { status: number; body: Record<string, unknown> }

export const MAX_RUN_BYTES = 8 * 1024 * 1024        // a day of tests every 15 s is about 1 MB
export const MAX_ROWS = 20_000
export const MAX_FILE_BYTES = 20 * 1024 * 1024      // under KV's 25 MiB a value
// labels for the page; G\u2011NetTrack keeps its hyphen from breaking the name over two lines
export const APPS = { network_survey: 'Network Survey', gnettrack: 'G\u2011NetTrack', other: 'Other' } as const
export type App = keyof typeof APPS

const FAILS: Fail[] = ['no connection', 'timed out', 'stalled', ...NOT_THE_LINK]
const ID = /^[A-Za-z0-9-]{8,64}$/

export function info(cf: { asn?: unknown; asOrganization?: unknown; country?: unknown } | undefined, store: boolean): Answer {
  const isp: Isp = cleanIsp(cf?.asn, cf?.asOrganization, cf?.country)
  return { status: 200, body: { ...isp, store } }
}

const str = (x: unknown, max: number) => (typeof x === 'string' && x.trim() ? x.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : undefined)
const num = (x: unknown, lo: number, hi: number) => (typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi ? x : undefined)
const iso = (x: unknown) => (typeof x === 'string' && x.length <= 40 && Number.isFinite(Date.parse(x)) ? new Date(Date.parse(x)).toISOString() : undefined)

/** A run as the page sends it, checked field by field and rebuilt from the fields it should have; or why not. */
export function checkRun(x: unknown): Run | string {
  if (!x || typeof x !== 'object') return 'not a run'
  const r = x as Record<string, unknown>
  const id = typeof r.id === 'string' && ID.test(r.id) ? r.id : null
  const started = iso(r.started)
  const country = typeof r.country === 'string' && r.country in NETWORKS ? r.country as Country : null
  const mode = typeof r.mode === 'string' && r.mode in MODES ? r.mode as Mode : null
  if (!id || !started || !country || !mode) return 'the run has no id, start, country or mode'
  const network = mode === 'wifi' ? WIFI_NETWORK : typeof r.network === 'string' && NETWORKS[country].includes(r.network) ? r.network : null
  if (!network) return `unknown network for ${country}`
  if (!Array.isArray(r.rows) || !r.rows.length) return 'the run has no tests'
  if (r.rows.length > MAX_ROWS) return `more than ${MAX_ROWS} tests`
  const rows: Row[] = []
  for (const raw of r.rows) {
    const o = (raw ?? {}) as Record<string, unknown>
    const t = iso(o.t)
    const mbps = o.mbps === null ? null : num(o.mbps, 0, 100_000)
    if (!t || mbps === undefined) return 'a test has no time or speed'
    const row: Row = { t, mbps, ms: num(o.ms, 0, 600_000) ?? null, bytes: Math.round(num(o.bytes, 0, 1e10) ?? 0), secs: num(o.secs, 0, 3600) ?? 0 }
    const lat = num(o.lat, -90, 90), lon = num(o.lon, -180, 180)
    if (lat != null && lon != null) { row.lat = lat; row.lon = lon }
    const acc = num(o.acc, 0, 1e6), age = num(o.age, 0, 1e6), kmh = num(o.kmh, 0, 1000)
    if (acc != null) row.acc = acc
    if (age != null) row.age = age
    if (kmh != null) row.kmh = kmh
    const conn = str(o.conn, 20); if (conn) row.conn = conn
    if (typeof o.err === 'string' && (FAILS as string[]).includes(o.err)) row.err = o.err as Fail
    const isp = num(o.isp, 1, 4_294_967_295); if (isp != null && Number.isInteger(isp)) row.isp = isp
    const ispName = str(o.ispName, 80); if (ispName) row.ispName = ispName
    rows.push(row)
  }
  const run: Run = { id, started, country, mode, network, every: num(r.every, 1, 3600) ?? 30, capMb: num(r.capMb, 0, 1000) ?? 0, rows }
  const ended = iso(r.ended); if (ended) run.ended = ended
  const service = str(r.service, 60); if (service) run.service = service
  if (r.train && typeof r.train === 'object') {
    const t = r.train as Record<string, unknown>
    const train: TrainPick = {}
    for (const k of ['route', 'service', 'headcode', 'operator', 'origin', 'destination'] as const) { const v = str(t[k], 80); if (v) train[k] = v }
    if (Object.keys(train).length) run.train = train
  }
  return run
}

const dayOf = (isoTime: string) => isoTime.slice(0, 10)

export async function saveRun(body: string, store: FieldStore | undefined, now = Date.now()): Promise<Answer> {
  if (!store) return { status: 503, body: { error: 'Sending runs is not set up on this site yet (docs/hosting.md, "Field tests").' } }
  if (body.length > MAX_RUN_BYTES) return { status: 413, body: { error: 'That run is too big to send in one go.' } }
  let parsed: unknown
  try { parsed = JSON.parse(body) } catch { return { status: 400, body: { error: 'Not JSON.' } } }
  const run = checkRun((parsed as { run?: unknown } | null)?.run)
  if (typeof run === 'string') return { status: 400, body: { error: run } }
  // one key per run: sending it again (with more tests) replaces the earlier copy
  const key = `runs/${run.country}/${dayOf(run.started)}/${run.id}.csv`
  await store.put(key, toCsv(run), { metadata: {
    kind: 'run', country: run.country, device: MODES[run.mode].device, network: run.network, tests: run.rows.length,
    started: run.started, sent: new Date(now).toISOString(), ...(run.train?.route ? { route: run.train.route } : {}),
  } })
  return { status: 200, body: { ok: true, tests: run.rows.length } }
}

/** Does this look like a text log (CSV or similar), not a picture or an archive? */
export function looksLikeText(bytes: Uint8Array): boolean {
  const head = bytes.subarray(0, 4096)
  if (!head.length || head.includes(0)) return false
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(head.length < bytes.length ? head.subarray(0, lastLineEnd(head)) : head) } catch { return false }
  const first = text.split(/\r?\n/, 1)[0]
  return /[,;\t]/.test(first)
}
// cut the sample at a line end, so a character split across the 4 KB boundary isn't read as broken UTF-8
const lastLineEnd = (b: Uint8Array) => { const i = b.lastIndexOf(10); return i > 0 ? i : b.length }

export async function saveFile(q: { country?: string | null; app?: string | null; name?: string | null; size?: number | null },
  bytes: () => Promise<ArrayBuffer>, store: FieldStore | undefined, now = Date.now(), id = crypto.randomUUID()): Promise<Answer> {
  if (!store) return { status: 503, body: { error: 'Sending logs is not set up on this site yet (docs/hosting.md, "Field tests").' } }
  const country = q.country && q.country in NETWORKS ? q.country as Country : null
  const app = q.app && q.app in APPS ? q.app as App : null
  if (!country || !app) return { status: 400, body: { error: 'Say which country and which app the log is from.' } }
  if (q.size != null && q.size > MAX_FILE_BYTES) return { status: 413, body: { error: `Logs up to ${MAX_FILE_BYTES / 1024 / 1024} MB can be sent; split a bigger one.` } }
  const buf = await bytes()
  if (buf.byteLength > MAX_FILE_BYTES) return { status: 413, body: { error: `Logs up to ${MAX_FILE_BYTES / 1024 / 1024} MB can be sent; split a bigger one.` } }
  if (!looksLikeText(new Uint8Array(buf))) return { status: 415, body: { error: 'That isn\'t a CSV log. Export the log as CSV from the app and send that file.' } }
  const name = (q.name ?? '').replace(/[^\w.\- ]+/g, '').slice(0, 80) || 'log.csv'
  const day = new Date(now).toISOString().slice(0, 10)
  await store.put(`files/${country}/${day}/${id}.csv`, buf, { metadata: {
    kind: 'file', country, app, device: 'handset', name, bytes: buf.byteLength, sent: new Date(now).toISOString(),
  } })
  return { status: 200, body: { ok: true, bytes: buf.byteLength } }
}

/** The tests a country's phones have sent, for the viewer (points.ts). */
export async function points(country: string | null, store: FieldStore | undefined): Promise<Answer> {
  if (!country || !(country in NETWORKS)) return { status: 400, body: { error: 'Say which country: GB, US or DE.' } }
  if (!store?.list || !store.get) return { status: 503, body: { error: 'Field tests are not set up on this site yet (docs/hosting.md, "Field tests").' } }
  const got = await listPoints(country, store as FieldReader)
  return { status: 200, body: { country, cols: [...POINT_COLS], ...got } }
}
