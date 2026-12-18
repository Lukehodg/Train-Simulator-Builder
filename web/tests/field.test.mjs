// Field test (field.html): the timed download, the latency probe, and the CSV `tcs train` reads.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

const src = readFileSync(new URL('../src/field/measure.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } })
const m = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)

/** a fetch that answers with `chunks` (byte counts), each after `gapMs`; aborting the request ends the body */
const streaming = (chunks, gapMs = 0, init = {}) => async (_url, opts = {}) => {
  let i = 0
  const body = new ReadableStream({
    async pull(c) {
      if (i >= chunks.length) return c.close()
      await new Promise(r => setTimeout(r, gapMs))
      c.enqueue(new Uint8Array(chunks[i++]))
    },
  })
  opts.signal?.addEventListener('abort', () => body.cancel().catch(() => {}))
  return new Response(body, { status: 200, ...init })
}

test('a download reads up to its cap and times what came', async () => {
  const r = await m.download(streaming([400_000, 400_000, 400_000, 400_000]), 'x', { capBytes: 1_000_000 })
  assert.equal(r.bytes, 1_200_000)                       // stops at the chunk that passes the cap
  assert.ok(r.mbps > 0 && r.secs > 0)
  assert.equal(r.err, undefined)
})

test('a download stops reading after its time box: a stalled link reads as slow, then as no data', async () => {
  const slow = await m.download(streaming([50_000, 50_000, 50_000, 50_000, 50_000], 120), 'x', { capBytes: 1e9, maxReadS: 0.3 })
  assert.ok(slow.bytes >= 50_000 && slow.bytes < 250_000, `read ${slow.bytes}`)
  assert.ok(slow.secs >= 0.29 && slow.secs < 0.6, `took ${slow.secs}`)
  const stalled = await m.download(async () => new Response(new ReadableStream({ pull: () => new Promise(() => {}) })), 'x', { capBytes: 1e6, maxReadS: 0.1 })
  assert.deepEqual([stalled.mbps, stalled.bytes, stalled.err], [0, 0, 'stalled'])
})

test('no answer is an outage (0 Mbps); an answer that is not the file is no result', async () => {
  const offline = await m.download(async () => { throw new TypeError('Failed to fetch') }, 'x', { capBytes: 1e6 })
  assert.deepEqual([offline.mbps, offline.err], [0, 'no connection'])
  const hang = (_u, o) => new Promise((_, reject) => o.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))
  const timedOut = await m.download(hang, 'x', { capBytes: 1e6, headerTimeoutS: 0.05 })
  assert.deepEqual([timedOut.mbps, timedOut.err], [0, 'timed out'])
  // Cloudflare Access sends a redirect to its login page when the sign-in has run out; fetch leaves it unfollowed
  const signedOut = await m.download(async () => ({ type: 'opaqueredirect', status: 0, ok: false }), 'x', { capBytes: 1e6 })
  assert.deepEqual([signedOut.mbps, signedOut.err], [null, 'signed out'])
  const missing = await m.download(async () => new Response('nope', { status: 404 }), 'x', { capBytes: 1e6 })
  assert.deepEqual([missing.mbps, missing.err], [null, 'test file missing'])
  assert.equal(m.badResponse({ type: 'basic', status: 503, ok: false }), 'server error')
  assert.equal(m.badResponse({ type: 'basic', status: 200, ok: true }), undefined)
  for (const e of ['signed out', 'test file missing', 'server error']) assert.ok(m.NOT_THE_LINK.includes(e))
})

test('latency is the median of the probes that answered', async () => {
  let t = 0
  const times = [90, 30, 40]                             // the first pays for setting up the connection
  let i = 0
  const now = () => t
  const fetchFn = async () => { t += times[i++]; return new Response('ok') }
  assert.equal(await m.latency(fetchFn, n => `p?${n}`, { now }), 40)
  assert.equal(await m.latency(async () => { throw new Error('x') }, n => `p?${n}`, { n: 2 }), null)
})

test('speed bands follow the viewer: 10+ good, 3+ usable, under 0.5 no data', () => {
  assert.deepEqual([12, 10, 9.9, 3, 2.9, 0.5, 0.4, 0, null].map(m.band), ['good', 'good', 'usable', 'usable', 'poor', 'poor', 'none', 'none', 'unknown'])
  assert.equal(m.OUTAGE_MBPS, 0.5)                       // as tcs/train.py OUTAGE_MBPS
})

const run = {
  id: 'r1', started: '2026-12-17T14:05:09.000Z', country: 'GB', mode: 'phone', network: 'Vodafone', service: '=1A23, coach "C"',
  every: 30, capMb: 8, train: { route: 'tpe_man_ncl', service: 'gb-nr:P12345:2026-12-17', headcode: '1P23', operator: 'TransPennine Express' },
  rows: [
    { t: '2026-12-17T14:05:10.000Z', lat: 53.79551, lon: -1.549103, acc: 8.4, age: 1.24, kmh: 152.33, mbps: 23.456, ms: 41.2, bytes: 8_000_000, secs: 2.7281, conn: 'cellular', isp: 25135, ispName: 'Vodafone Limited' },
    { t: '2026-12-17T14:05:40.000Z', lat: 53.80451, lon: -1.539103, acc: 12, age: 0.5, mbps: 0, ms: null, bytes: 0, secs: 10.001, err: 'no connection' },
    { t: '2026-12-17T14:06:10.000Z', mbps: null, ms: null, bytes: 0, secs: 0, err: 'signed out' },
    { t: '2026-12-17T14:06:40.000Z', lat: 53.81351, lon: -1.529103, acc: 900, mbps: 4.1, ms: 60, bytes: 1_500_000, secs: 2.9 },
  ],
}

// tests/test_field_csv.py reads a file with this header through `tcs train`'s reader: keep the two the same
const HEADER = 'timestamp,latitude,longitude,gps_accuracy_m,gps_age_s,speed_kmh,network,measured_with,download_mbps,latency_ms,test_bytes,test_seconds,connection_type,error,service,isp_asn,isp_name,headcode,service_id,route_id'

test('the CSV: the columns tcs train reads, numbers rounded, notes that no spreadsheet runs', () => {
  const csv = m.toCsv(run)
  const lines = csv.trimEnd().split('\n')
  assert.equal(lines[0], HEADER)
  assert.equal(lines[0], m.CSV_HEADER)
  assert.equal(lines.length, 5)
  assert.equal(lines[1], `2026-12-17T14:05:10.000Z,53.79551,-1.549103,8,1.2,152.3,Vodafone,handset,23.46,41,8000000,2.728,cellular,,"'=1A23, coach ""C""",25135,Vodafone Limited,1P23,gb-nr:P12345:2026-12-17,tpe_man_ncl`)
  assert.equal(lines[2], `2026-12-17T14:05:40.000Z,53.80451,-1.539103,12,0.5,,Vodafone,handset,0,,0,10.001,,no connection,"'=1A23, coach ""C""",,,1P23,gb-nr:P12345:2026-12-17,tpe_man_ncl`)
  assert.match(lines[3], /^2026-12-17T14:06:10.000Z,,,,,,Vodafone,handset,,,0,0,,signed out,/)
  const wifi = m.toCsv({ ...run, mode: 'wifi', network: m.WIFI_NETWORK, service: undefined })
  assert.match(wifi.split('\n')[1], /,Train Wi-Fi,train-wifi,23.46,/)
  assert.equal(m.csvText('-5'), "'-5")
  assert.equal(m.csvText('a\nb'), 'a b')
})

test('file names say when, which network and what measured', () => {
  assert.equal(m.fileName(run), 'field-test-2026-12-17-1405-Vodafone-handset.csv')
  assert.equal(m.fileName({ ...run, network: 'AT&T', mode: 'router' }), 'field-test-2026-12-17-1405-ATT-rooftop.csv')
  assert.equal(m.fileName({ ...run, network: m.WIFI_NETWORK, mode: 'wifi' }), 'field-test-2026-12-17-1405-train-wifi-train-wifi.csv')
})

test('a run sums up: tests with a result, outages, distance from good fixes only', () => {
  const s = m.summary(run)
  assert.equal(s.tests, 3)                               // the signed-out row says nothing about the link
  assert.equal(s.outages, 1)
  assert.equal(s.median, 4.1)
  assert.equal(s.placed, 3)                              // tests with a position, however rough
  assert.ok(Math.abs(s.km - 1.2) < 0.1, `km ${s.km}`)   // the ±900 m fix is left out
  assert.equal(s.minutes, 2)
  assert.equal(s.mb, 9.5)
  assert.equal(m.mbPerHour(30, 8), 960)
})

test('networks are spelt as the networks files spell them, and the test file is the same every build', () => {
  assert.deepEqual(m.NETWORKS, { GB: ['EE', 'O2', 'Vodafone', 'Three'], US: ['AT&T', 'Verizon', 'T-Mobile'], DE: ['Telekom', 'Vodafone', 'O2'] })
  for (const [cc, file] of [['GB', '../../config/networks.yaml'], ['US', '../../config/countries/US/networks.yaml'], ['DE', '../../config/countries/DE/networks.yaml']]) {
    const yaml = readFileSync(new URL(file, import.meta.url), 'utf8')
    for (const n of m.NETWORKS[cc]) assert.match(yaml, new RegExp(`\\n\\s+name: ${n.replace(/[&-]/g, '\\$&')}\\s*\\n`), `${n} in ${file}`)
  }
  const a = m.testBlob(1 << 16), b = m.testBlob(1 << 16)
  assert.deepEqual(a, b)
  assert.ok(new Set(a.subarray(0, 4096)).size > 200, 'bytes vary')
})
