// Field test: which network the connection goes through (isp.ts), the Worker's store for runs and Android logs
// (server.ts), the lines the phone is placed on (lines.ts) and which train it is on (detect.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

const moduleUrl = (file, deps = {}) => {
  let { outputText } = ts.transpileModule(readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } })
  for (const [spec, url] of Object.entries(deps)) outputText = outputText.replaceAll(`'${spec}'`, `'${url}'`)
  return `data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`
}
const measureUrl = moduleUrl('field/measure.ts')
const ispUrl = moduleUrl('field/isp.ts')
const isp = await import(ispUrl)
const pointsUrl = moduleUrl('field/points.ts', { './measure': measureUrl })
const points = await import(pointsUrl)
const server = await import(moduleUrl('field/server.ts', { './isp': ispUrl, './measure': measureUrl, './points': pointsUrl }))
const measure = await import(measureUrl)
const lines = await import(moduleUrl('field/lines.ts'))
const feedUrl = moduleUrl('live/feed.ts')
const placeUrl = moduleUrl('live/place.ts', { './feed': feedUrl })
const detect = await import(moduleUrl('field/detect.ts', { '../live/place': placeUrl }))

// ---- the network the connection goes through -------------------------------------------------------------------
test('a connection is put down to the network it leaves through, by AS number and else by name', () => {
  const s = (asn, org) => isp.seen({ asn, org, country: 'GB' })
  assert.deepEqual(s(12576, 'EE Limited'), { kind: 'network', country: 'GB', network: 'EE' })
  assert.deepEqual(s(60339, 'Hutchison 3G UK Limited'), { kind: 'network', country: 'GB', network: 'Three' })
  assert.deepEqual(s(21928, 'T-Mobile USA, Inc.'), { kind: 'network', country: 'US', network: 'T-Mobile' })
  assert.deepEqual(s(6805, 'Telefonica Germany GmbH & Co.OHG'), { kind: 'network', country: 'DE', network: 'O2' })
  assert.deepEqual(s(64999, 'Cellco Partnership DBA Verizon Wireless'), { kind: 'network', country: 'US', network: 'Verizon' })
  assert.deepEqual(s(398830, 'Icomera US, Inc.'), { kind: 'train-wifi', name: 'Icomera' })
  assert.deepEqual(s(64512, 'Nomad Digital Ltd'), { kind: 'train-wifi', name: 'Nomad Digital' })
  assert.deepEqual(s(14593, 'SpaceX Services, Inc.'), { kind: 'satellite', name: 'Starlink' })
  assert.deepEqual(s(2856, 'British Telecommunications PLC'), { kind: 'other', name: 'British Telecommunications PLC' })
  assert.equal(s(null, null), null)
  assert.equal(isp.seenLabel(s(14593, 'SpaceX')), 'Starlink (satellite)')
  assert.equal(isp.seenLabel(s(398830, '')), 'Icomera (train Wi-Fi)')
})

test('a test counts for the network picked unless the connection says otherwise', () => {
  const ee = isp.seen({ asn: 12576, org: 'EE Limited', country: 'GB' })
  assert.equal(isp.agrees(ee, 'GB', 'EE'), true)
  assert.equal(isp.agrees(ee, 'GB', 'O2'), false)
  assert.equal(isp.agrees(isp.seen({ asn: 398830, org: '', country: 'GB' }), 'GB', 'EE'), false)
  assert.equal(isp.agrees(isp.seen({ asn: 2856, org: 'BT', country: 'GB' }), 'GB', 'EE'), true)   // unknown: not held against it
  assert.equal(isp.agrees(null, 'GB', 'EE'), true)
})

test('only the network, never the address, goes back to the page', () => {
  assert.deepEqual(isp.cleanIsp('12576', 'EE Limited\u0000\n', 'GB'), { asn: 12576, org: 'EE Limited', country: 'GB' })
  assert.deepEqual(isp.cleanIsp(-1, 42, 'gb'), { asn: null, org: null, country: null })
  const a = server.info({ asn: 25135, asOrganization: 'Vodafone Limited', country: 'GB', clientIp: '203.0.113.9', city: 'Leeds' }, true)
  assert.deepEqual(a, { status: 200, body: { asn: 25135, org: 'Vodafone Limited', country: 'GB', store: true } })
  assert.deepEqual(server.info(undefined, false).body, { asn: null, org: null, country: null, store: false })
})

// ---- the store ---------------------------------------------------------------------------------------------------
const fakeStore = () => {
  const kept = new Map()
  return {
    kept,
    put: async (key, value, opts) => { kept.set(key, { value, metadata: opts?.metadata }) },
    get: async key => kept.get(key)?.value ?? null,
    // pages of `limit` keys, in key order, as Workers KV lists them
    list: async ({ prefix, cursor, limit = 1000 }) => {
      const names = [...kept.keys()].filter(k => k.startsWith(prefix)).sort(), from = cursor ? Number(cursor) : 0
      const keys = names.slice(from, from + limit).map(name => ({ name }))
      return from + limit < names.length ? { keys, list_complete: false, cursor: String(from + limit) } : { keys, list_complete: true }
    },
  }
}
const run = {
  id: 'a1b2c3d4-0000-4000-8000-000000000001', started: '2026-12-17T14:05:09.000Z', country: 'GB', mode: 'phone', network: 'EE',
  every: 30, capMb: 8, service: 'coach C', train: { route: 'tpe_man_ncl', headcode: '1P23', service: 'gb-nr:P1:2026-12-17', extra: 'x' },
  sent: { at: 'x', tests: 1 }, ended: '2026-12-17T15:00:00Z',
  rows: [
    { t: '2026-12-17T14:05:10.000Z', lat: 53.79, lon: -1.54, acc: 8, age: 1, kmh: 120, mbps: 23.4, ms: 41, bytes: 8e6, secs: 2.7, conn: 'cellular', isp: 12576, ispName: 'EE Limited' },
    { t: '2026-12-17T14:05:40.000Z', mbps: 0, ms: null, bytes: 0, secs: 10, err: 'no connection', junk: '<script>' },
  ],
}

test('a run sent from the page is kept as the CSV tcs train reads, one key a run', async () => {
  const store = fakeStore()
  const a = await server.saveRun(JSON.stringify({ run }), store, Date.parse('2026-12-17T16:00:00Z'))
  assert.deepEqual(a, { status: 200, body: { ok: true, tests: 2 } })
  const [[key, got]] = [...store.kept]
  assert.equal(key, 'runs/GB/2026-12-17/a1b2c3d4-0000-4000-8000-000000000001.csv')
  assert.equal(got.value.split('\n')[0], measure.CSV_HEADER)
  assert.match(got.value.split('\n')[1], /,EE,handset,23.4,41,.*,12576,EE Limited,1P23,gb-nr:P1:2026-12-17,tpe_man_ncl$/)
  assert.doesNotMatch(got.value, /script|extra/)
  assert.deepEqual(got.metadata, { kind: 'run', country: 'GB', device: 'handset', network: 'EE', tests: 2, started: '2026-12-17T14:05:09.000Z', sent: '2026-12-17T16:00:00.000Z', route: 'tpe_man_ncl' })
  await server.saveRun(JSON.stringify({ run: { ...run, rows: [...run.rows, run.rows[0]] } }), store)
  assert.equal(store.kept.size, 1)                                   // sent again: the same key, the later copy
})

test('a run that is not one is turned away', async () => {
  const store = fakeStore()
  const bad = async (r, code = 400) => assert.equal((await server.saveRun(JSON.stringify({ run: r }), store)).status, code)
  await bad({ ...run, id: '../../x' })
  await bad({ ...run, network: 'Telekom' })
  await bad({ ...run, rows: [] })
  await bad({ ...run, rows: [{ t: 'yesterday', mbps: 1 }] })
  await bad({ ...run, rows: [{ t: '2026-12-17T14:05:10Z', mbps: 'fast' }] })
  assert.equal((await server.saveRun('{', store)).status, 400)
  assert.equal((await server.saveRun('x'.repeat(server.MAX_RUN_BYTES + 1), store)).status, 413)
  assert.equal((await server.saveRun(JSON.stringify({ run }), undefined)).status, 503)   // no store bound: not set up
  assert.equal(store.kept.size, 0)
  const wifi = server.checkRun({ ...run, mode: 'wifi', network: 'anything' })
  assert.equal(wifi.network, 'Train Wi-Fi')
})

test('an Android app log is kept as it came, if it is a CSV of a sensible size', async () => {
  const store = fakeStore()
  const csv = new TextEncoder().encode('deviceTime,latitude,longitude,mcc,mnc,rsrp\n1734444000000,53.79,-1.54,234,30,-95\n')
  const q = { country: 'GB', app: 'network_survey', name: 'ns log (1).csv', size: csv.byteLength }
  const a = await server.saveFile(q, async () => csv.buffer, store, Date.parse('2026-12-17T16:00:00Z'), 'f1')
  assert.deepEqual(a, { status: 200, body: { ok: true, bytes: csv.byteLength } })
  assert.deepEqual([...store.kept.keys()], ['files/GB/2026-12-17/f1.csv'])
  assert.deepEqual(store.kept.get('files/GB/2026-12-17/f1.csv').metadata, { kind: 'file', country: 'GB', app: 'network_survey', device: 'handset', name: 'ns log 1.csv', bytes: csv.byteLength, sent: '2026-12-17T16:00:00.000Z' })
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])
  assert.equal((await server.saveFile(q, async () => png.buffer, store)).status, 415)
  assert.equal((await server.saveFile({ ...q, app: 'whatsapp' }, async () => csv.buffer, store)).status, 400)
  assert.equal((await server.saveFile({ ...q, size: server.MAX_FILE_BYTES + 1 }, async () => { throw new Error('not read') }, store)).status, 413)
  assert.equal((await server.saveFile(q, async () => csv.buffer, undefined)).status, 503)
  assert.equal(store.kept.size, 1)
  // a multi-byte character cut by the 4 KB sample doesn't make a good file look broken
  const long = new TextEncoder().encode('zeit,breite,länge,netz\n' + 'ä,'.repeat(3000) + '\n')
  assert.equal(server.looksLikeText(long), true)
})

// ---- read back for the viewer -------------------------------------------------------------------------------------
test('the CSV reader matches what toCsv writes, quotes and line breaks included', () => {
  assert.deepEqual(points.WRITTEN_COLS, measure.CSV_HEADER.split(','))
  assert.deepEqual(points.parseCsv('a,"b,c","say ""hi""\nthere"\r\n1,,3'), [['a', 'b,c', 'say "hi"\nthere'], ['1', '', '3']])
  assert.deepEqual(points.parseCsv('x,y\n'), [['x', 'y']])
})

test("a run's tests come back as compact rows: positioned tests only, no AS number, note or run id", () => {
  const csv = measure.toCsv({ ...run, service: 'coach "C", seat 12' })
  const rows = points.pointsFromCsv(csv, 7)
  assert.equal(rows.length, 1)                                       // the second test has no position
  assert.deepEqual(rows[0], ['2026-12-17T14:05:10.000Z', 53.79, -1.54, 8, 1, 'EE', 'handset', 23.4, 41, 'tpe_man_ncl', 7])
  assert.deepEqual(points.asPoint(rows[0]), { t: '2026-12-17T14:05:10.000Z', lat: 53.79, lon: -1.54, acc: 8, age: 1, net: 'EE', dev: 'handset', mbps: 23.4, ms: 41, route: 'tpe_man_ncl', run: 7 })
  assert.equal(points.POINT_COLS.length, rows[0].length)
  assert.doesNotMatch(JSON.stringify(rows), /12576|EE Limited|coach|a1b2c3d4/)
  assert.deepEqual(points.pointsFromCsv('not,a,run\n1,2,3\n', 0), [])
  assert.deepEqual(points.pointsFromCsv(`${measure.CSV_HEADER}\nyesterday,53.8,-1.5,,,,EE,handset,3,,0,0,,,,,,,,\n2026-12-17T14:00:00Z,95,-1.5,,,,EE,handset,3,,0,0,,,,,,,,\n`, 0), [])
})

test('the viewer reads the newest runs of one country, page by page, and is told when there were more', async () => {
  const store = fakeStore()
  const day = d => `2026-12-${String(d).padStart(2, '0')}`
  for (let d = 1; d <= 5; d++) await server.saveRun(JSON.stringify({ run: { ...run, id: `a1b2c3d4-0000-4000-8000-00000000000${d}`, started: `${day(d)}T14:05:09.000Z`, rows: [{ ...run.rows[0], t: `${day(d)}T14:05:10.000Z` }] } }), store, Date.parse(`${day(d)}T16:00:00Z`))
  await server.saveRun(JSON.stringify({ run: { ...run, country: 'DE', network: 'Telekom' } }), store)
  const pages = []
  const counting = { ...store, list: async o => { pages.push(o.cursor ?? null); return store.list({ ...o, limit: 2 }) } }
  const got = await points.listPoints('GB', counting)
  assert.equal(pages.length, 3)                                      // 5 keys, 2 a page
  assert.equal(got.runs, 5)
  assert.deepEqual(got.rows.map(r => r[0].slice(0, 10)), [1, 2, 3, 4, 5].map(day))   // oldest first, every network's
  assert.equal(got.more, false)
  const de = await server.points('DE', store)
  assert.deepEqual([de.status, de.body.runs, de.body.rows[0][5], de.body.cols], [200, 1, 'Telekom', [...points.POINT_COLS]])
  assert.equal((await server.points('FR', store)).status, 400)
  assert.equal((await server.points(null, store)).status, 400)
  assert.equal((await server.points('GB', undefined)).status, 503)  // no store bound: not set up
  assert.equal((await server.points('GB', { put: store.put })).status, 503)
})

test('a country with more runs than one answer reads says so, keeping the newest', async () => {
  const keys = Array.from({ length: points.MAX_RUNS + 3 }, (_, k) => `runs/GB/2026-${String(1 + Math.floor(k / 28)).padStart(2, '0')}-${String(1 + (k % 28)).padStart(2, '0')}/r${k}.csv`)
  const reads = []
  const store = { list: async () => ({ keys: keys.map(name => ({ name })), list_complete: true }), get: async k => { reads.push(k); return null } }
  const got = await points.listPoints('GB', store)
  assert.deepEqual([got.runs, got.more, reads.length], [points.MAX_RUNS, true, points.MAX_RUNS])
  assert.ok(!reads.includes([...keys].sort()[0]) && reads.includes([...keys].sort().at(-1)))
})

// ---- lines -------------------------------------------------------------------------------------------------------
test('a line keeps its corners and ends, and how far along each point is', () => {
  // a straight run east, a corner, then north: every third sample of a 50 m route
  const line = []
  for (let i = 0; i <= 40; i++) line.push([-1.6 + i * 0.002, 53.8])
  for (let i = 1; i <= 20; i++) line.push([-1.52, 53.8 + i * 0.00135])
  const keep = lines.simplify(line.map(p => p[0]), line.map(p => p[1]))
  assert.deepEqual(keep, [0, 40, 60])
  const l = lines.lineFromMeta({ route: { id: 'r', name: 'R', operator: 'Op', country: 'gb', sample_spacing_m: 50 }, length_m: 8950, line,
    stations: [{ crs: 'AAA', name: 'Aston', distance_m: 0 }, { crs: '', name: 'Junction', distance_m: 3000 }, { crs: 'ccc', name: 'Carr', distance_m: 8950.4 }] }, 'Aston', 'Carr')
  assert.deepEqual(l.d, [0, 6000, 8950])
  assert.deepEqual(l.pts, [-1.6, 53.8, -1.52, 53.8, -1.52, 53.827])
  assert.deepEqual(l.st, [['AAA', 'Aston', 0], ['CCC', 'Carr', 8950]])
  assert.equal(l.country, 'GB')
  assert.equal(lines.lineFromMeta({ route: { id: 'x' }, line: [[0, 0]] }), null)
})

// ---- which train -------------------------------------------------------------------------------------------------
// A line 13.1 km east from Aston through Bury to Carr, with GB trains placed from their times
const L = 13148
const line = { id: 'abc', name: 'Aston – Carr', operator: 'Op', country: 'GB', from: 'Aston', to: 'Carr', len: L,
  pts: [-1.6, 53.8, -1.5, 53.8, -1.4, 53.8], d: [0, L / 2, L], st: [['AAA', 'Aston', 0], ['BBB', 'Bury', L / 2], ['CCC', 'Carr', L]] }
const other = { ...line, id: 'far', name: 'Far away', pts: [0, 51, 0.1, 51] , d: [0, 7000], st: [['FFF', 'Far', 0]] }
const NOW = Date.parse('2026-12-17T14:00:00Z')
const at = mins => new Date(NOW + mins * 60_000).toISOString()
const train = (id, calls) => ({ id, label: id, operator: 'Op', origin: 'Aston', destination: 'Carr', calls: calls.map(([code, arr, dep]) => ({ code, ...(arr != null ? { arr: { sch: at(arr) } } : {}), ...(dep != null ? { dep: { sch: at(dep) } } : {}) })) })
const trains = [
  train('1A01', [['AAA', null, -4], ['BBB', 2, 3]]),     // 4 of 6 minutes from Aston to Bury: 4.4 km along, going east
  train('1A02', [['AAA', null, -1], ['BBB', 5, 6]]),     // 1.1 km along, going east
  train('1B01', [['CCC', null, -3], ['BBB', 3, 4]]),     // half way from Carr to Bury: 9.9 km along, going west
]
const lonAt = d => -1.6 + 0.1 * d / (L / 2)

test('the phone is placed on the lines it is near, and how far along them', () => {
  const on = detect.locate([other, line], 53.8012, lonAt(4000))
  assert.equal(on.length, 1)
  assert.equal(on[0].line.id, 'abc')
  assert.ok(Math.abs(on[0].d - 4000) < 5, on[0].d)
  assert.ok(Math.abs(on[0].off - 134) < 3, on[0].off)
  assert.deepEqual(detect.locate([line], 53.9, -1.5), [])          // 11 km off
  assert.equal(detect.direction(undefined, 4000), 0)
  assert.equal(detect.direction(4000, 4100), 0)                    // not far enough to say
  assert.equal(detect.direction(4000, 4300), 1)
  assert.equal(detect.direction(4300, 4000), -1)
  assert.deepEqual(detect.nearCodes(on, 1), ['AAA', 'BBB'])        // the nearest station each way
})

test('the nearest train going the same way is the guess', () => {
  const on = detect.locate([line], 53.8, lonAt(4000))
  const east = detect.match(trains, on, 1, NOW)
  assert.equal(east.best.train.id, '1A01')
  assert.ok(Math.abs(east.best.gap - 383) < 30, east.best.gap)
  assert.equal(east.best.from, 'times')
  assert.equal(east.sure, true)                                    // the next one east is 2.9 km back
  assert.deepEqual(east.others.map(g => g.train.id), ['1A02'])
  const west = detect.match(trains, on, -1, NOW)
  assert.equal(west.best.train.id, '1B01')
  const any = detect.match(trains, on, 0, NOW)
  assert.deepEqual([any.best.train.id, ...any.others.map(g => g.train.id)], ['1A01', '1A02', '1B01'])
  assert.equal(any.sure, false)                                    // no direction yet: never sure
  const skipped = detect.match(trains, on, 1, NOW, new Set(['1A01']))
  assert.equal(skipped.best.train.id, '1A02')                      // "not this one"
  assert.equal(detect.match(trains, detect.locate([line], 53.8, lonAt(12900)), 1, NOW).best, null)   // none near going east
})

test('a US train is placed by its GPS fix and matched within a GPS distance', () => {
  const on = detect.locate([line], 53.8, lonAt(6000))
  const gps = { id: 'us-1', label: 'Lake Shore 49', calls: [{ code: 'AAA', dep: { sch: at(-10) } }, { code: 'CCC', arr: { sch: at(10) } }],
    gps: { lat: 53.8, lon: lonAt(7000), at: at(0) } }
  const got = detect.match([gps], on, 1, NOW)
  assert.equal(got.best.from, 'gps')
  assert.ok(Math.abs(got.best.gap - 1000) < 60, got.best.gap)
  const far = { ...gps, gps: { ...gps.gps, lon: lonAt(10_000) } }
  assert.equal(detect.match([far], on, 1, NOW).best, null)          // 4 km off a fresh fix: another train
})

test('how the guess is put to the person', () => {
  assert.equal(detect.describe({ label: '1P23', origin: 'Manchester Airport', destination: 'Newcastle' }), '1P23 Manchester Airport → Newcastle')
  assert.equal(detect.describe({ label: 'Lake Shore 49', destination: 'Chicago' }), 'Lake Shore 49 to Chicago')
  assert.equal(detect.gapText(250, 1), 'right by you')
  assert.equal(detect.gapText(1240, 1), 'about 1.2 km ahead')
  assert.equal(detect.gapText(1240, -1), 'about 1.2 km behind')
  assert.equal(detect.gapText(-640, 1), 'about 600 m behind')
  assert.equal(detect.gapText(-640, 0), 'about 600 m away')
})
