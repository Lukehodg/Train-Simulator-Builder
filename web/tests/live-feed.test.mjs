// Live trains: the feed normalisers, the /api/live handler (with Realtime Trains and Amtraker stood in by a fake
// fetch whose answers follow their published schemas) and the placing of trains on the route.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

const moduleUrl = (file, deps = {}) => {
  let { outputText } = ts.transpileModule(readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } })
  for (const [spec, url] of Object.entries(deps)) outputText = outputText.replaceAll(`'${spec}'`, `'${url}'`)
  return `data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`
}
const feedUrl = moduleUrl('live/feed.ts')
const feed = await import(feedUrl)
const { liveFeed, anchors, MAX_BOARDS } = await import(moduleUrl('live/server.ts', { './feed': feedUrl }))
const placeUrl = moduleUrl('live/place.ts', { './feed': feedUrl })
const { placeAll, placeTrain, stationDistances } = await import(placeUrl)
const ahead = await import(moduleUrl('live/ahead.ts', { './feed': feedUrl, './place': placeUrl }))

const NOW = Date.parse('2026-12-17T14:00:00Z')
const iso = mins => new Date(NOW + mins * 60_000).toISOString()

// ---- Realtime Trains: /gb-nr/location boards ------------------------------------------------------
const rttService = (uid, headcode, { arr, dep, pass, status, passenger = true, mode = 'TRAIN', displayAs = 'CALL' } = {}) => ({
  scheduleMetadata: { uniqueIdentity: `gb-nr:${uid}:2026-12-17`, namespace: 'gb-nr', identity: uid, departureDate: '2026-12-17', operator: { code: 'TP', name: 'TransPennine Express' }, modeType: mode, inPassengerService: passenger, trainReportingIdentity: headcode },
  temporalData: {
    ...(arr ? { arrival: { scheduleAdvertised: iso(arr[0]), ...(arr[1] != null ? { realtimeActual: iso(arr[1]) } : {}), ...(arr[2] != null ? { realtimeForecast: iso(arr[2]) } : {}) } } : {}),
    ...(dep ? { departure: { scheduleAdvertised: iso(dep[0]), ...(dep[1] != null ? { realtimeActual: iso(dep[1]) } : {}), ...(dep[2] != null ? { realtimeForecast: iso(dep[2]) } : {}) } } : {}),
    ...(pass ? { pass: { scheduleInternal: iso(pass[0]), ...(pass[1] != null ? { realtimeActual: iso(pass[1]) } : {}) } } : {}),
    displayAs, ...(status ? { status } : {}),
  },
  origin: [{ location: { description: 'Manchester Airport', shortCodes: ['MIA'] } }],
  destination: [{ location: { description: 'Newcastle', shortCodes: ['NCL'] } }],
})
const boards = {
  HUD: [rttService('P10001', '1P23', { arr: [-12, -10], dep: [-10, -8] }), rttService('F99999', '6M12', { dep: [-5, -5], passenger: false })],
  LDS: [rttService('P10001', '1P23', { arr: [10, null, 12], dep: [14, null, 15] }), rttService('P20002', '1E55', { arr: [-2, -1], dep: [3, null, 3], status: 'AT_PLATFORM' })],
  YRK: [rttService('P10001', '1P23', { arr: [40, null, 42] }), rttService('P20002', '1E55', { arr: [25, null, 25], displayAs: 'CANCELLED' })],
}

test('Realtime Trains boards join into trains, in the order each one runs', () => {
  const trains = feed.fromRttBoards(Object.entries(boards).map(([code, services]) => ({ code, body: { services } })))
  const tp = trains.find(t => t.label === '1P23')
  assert.ok(tp, 'the TransPennine train is kept')
  assert.deepEqual(tp.calls.map(c => c.code), ['HUD', 'LDS', 'YRK'])
  assert.equal(tp.operator, 'TransPennine Express')
  assert.equal(tp.origin, 'Manchester Airport')
  assert.equal(tp.calls[1].arr.est, iso(12))
  assert.ok(!trains.some(t => t.label === '6M12'), 'a train not in passenger service is dropped')
  const e = trains.find(t => t.label === '1E55')
  assert.equal(e.calls.find(c => c.code === 'YRK').cancelled, true)
  assert.equal(e.calls.find(c => c.code === 'LDS').status, 'AT_PLATFORM')
  assert.equal(feed.delayMinutes(tp), 2)
})

test('a pass is one time for both sides', () => {
  const [t] = feed.fromRttBoards([{ code: 'DEW', body: { services: [rttService('P3', '1P31', { pass: [-3, -2] })] } }, { code: 'LDS', body: { services: [rttService('P3', '1P31', { arr: [8], dep: [10] })] } }])
  assert.equal(t.calls[0].pass, true)
  assert.equal(feed.callArr(t.calls[0]), feed.callDep(t.calls[0]))
})

// ---- the /api/live handler ------------------------------------------------------------------------
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
const fakeFetch = (handler) => { const calls = []; const f = async (url, init) => { calls.push({ url: String(url), auth: init?.headers?.authorization }); return handler(new URL(String(url)), init) }; f.calls = calls; return f }
const gb = new URLSearchParams({ country: 'GB', stations: 'HUD,LDS,YRK' })

test('GB without a token says so and asks nothing of Realtime Trains', async () => {
  const f = fakeFetch(() => json({}))
  const { status, feed: out } = await liveFeed(gb, {}, f, NOW)
  assert.equal(status, 200); assert.equal(out.status, 'no_key'); assert.equal(f.calls.length, 0)
})

test('GB with a token reads one board per station', async () => {
  const f = fakeFetch(u => (u.pathname === '/gb-nr/location' ? json({ services: boards[u.searchParams.get('code')] ?? [] }) : json({}, 404)))
  const { feed: out } = await liveFeed(gb, { RTT_TOKEN: 'tok' }, f, NOW)
  assert.equal(out.status, 'ok')
  assert.equal(f.calls.length, 3)
  assert.ok(f.calls.every(c => c.auth === 'Bearer tok'))
  const u = new URL(f.calls[0].url)
  assert.equal(u.searchParams.get('timeFrom'), '2026-12-17T12:45:00Z')
  assert.equal(u.searchParams.get('timeTo'), '2026-12-17T14:45:00Z')
  assert.deepEqual(out.trains.map(t => t.label).sort(), ['1E55', '1P23'])
  assert.match(out.attribution, /Realtime Trains/)
})

test('a refresh token is swapped for an access token once', async () => {
  const f = fakeFetch((u, init) => {
    if (u.pathname === '/api/get_access_token') return json({ token: 'short-life', validUntil: iso(60) })
    if (init.headers.authorization !== 'Bearer short-life') return json({}, 401)
    return json({ services: boards[u.searchParams.get('code')] ?? [] })
  })
  const { feed: out } = await liveFeed(gb, { RTT_TOKEN: 'refresh-1' }, f, NOW)
  assert.equal(out.status, 'ok')
  assert.equal(f.calls.filter(c => c.url.endsWith('/api/get_access_token')).length, 1)
})

test('an access token that stops working early is swapped for a new one', async () => {
  // as Realtime Trains answers: the refresh token is refused on a board ("Invalid or expired token") and swapped at
  // /api/get_access_token for { token, entitlements, validUntil }; here the first access token dies after one board
  let issued = 0, live = ''
  const f = fakeFetch((u, init) => {
    if (u.pathname === '/api/get_access_token') { live = `access-${++issued}`; return json({ token: live, entitlements: [], validUntil: '2026-12-17T14:20:00+00:00' }) }
    if (init.headers.authorization !== `Bearer ${live}`) return json({ error: 'Invalid or expired token' }, 401)
    const body = json({ services: boards[u.searchParams.get('code')] ?? [] })
    if (issued === 1) live = 'revoked'
    return body
  })
  const { feed: out } = await liveFeed(gb, { RTT_TOKEN: 'refresh-2' }, f, NOW)
  assert.equal(out.status, 'ok')
  assert.equal(out.trains.length, 2)
  assert.equal(issued, 2)
})

test('a refused token, a rate limit and a limited time window', async () => {
  let out = (await liveFeed(gb, { RTT_TOKEN: 'bad' }, fakeFetch(u => json({}, u.pathname === '/api/get_access_token' ? 401 : 403)), NOW)).feed
  assert.equal(out.status, 'no_key'); assert.match(out.message, /refused/)
  out = (await liveFeed(gb, { RTT_TOKEN: 'tok' }, fakeFetch(() => json({}, 429, { 'retry-after': '120' })), NOW)).feed
  assert.equal(out.status, 'rate_limited'); assert.equal(out.retryAfterS, 120)
  const f = fakeFetch(u => (u.searchParams.has('timeTo') ? json({}, 400) : json({ services: boards[u.searchParams.get('code')] ?? [] })))
  out = (await liveFeed(gb, { RTT_TOKEN: 'tok' }, f, NOW)).feed
  assert.equal(out.status, 'ok'); assert.equal(f.calls.length, 6)
})

test('a long route asks at most MAX_BOARDS stations, both ends included', () => {
  const codes = Array.from({ length: 30 }, (_, k) => `S${String(k).padStart(2, '0')}`)
  const a = anchors(codes)
  assert.equal(a.length, MAX_BOARDS); assert.equal(a[0], 'S00'); assert.equal(a.at(-1), 'S29')
})

test('stray input is ignored and other countries are explained', async () => {
  let r = await liveFeed(new URLSearchParams({ country: 'GB', stations: '<script>,../x' }), { RTT_TOKEN: 'tok' }, fakeFetch(() => json({})), NOW)
  assert.equal(r.status, 400)
  r = await liveFeed(new URLSearchParams({ country: 'DE', stations: 'FF,KK' }), {}, fakeFetch(() => json({})), NOW)
  assert.equal(r.feed.status, 'unsupported'); assert.match(r.feed.message, /DB API Marketplace/)
})

// ---- Amtraker -------------------------------------------------------------------------------------
const amStation = (code, status, sch, act, extra = {}) => ({ name: code, code, tz: 'America/Chicago', bus: false, schArr: iso(sch), schDep: iso(sch + 2), arr: iso(act), dep: iso(act + 2), status, ...extra })
const amtraker = {
  21: [{ routeName: 'Texas Eagle', trainNum: '21', trainID: '21-17', lat: 0.001, lon: 0.0185, heading: 'S', velocity: 50, trainState: 'Active', lastValTS: iso(-2), provider: 'Amtrak', origName: 'Chicago', destName: 'San Antonio',
    stations: [amStation('AAA', 'Departed', -30, -25), amStation('XXX', 'Departed', -20, -15, { bus: true }), amStation('BBB', 'Enroute', 20, 25), amStation('CCC', 'Enroute', 60, 65)] }],
  4: [{ routeName: 'Southwest Chief', trainNum: '4', trainID: '4-16', lat: 5, lon: 5, velocity: 70, trainState: 'Active', lastValTS: iso(-1), provider: 'Amtrak',
    stations: [amStation('AAA', 'Departed', -300, -300), amStation('ZZZ', 'Departed', -100, -100), amStation('CCC', 'Enroute', 600, 600)] }],
  9: [{ routeName: 'Early', trainNum: '9', trainID: '9-17', lat: 1, lon: 0, trainState: 'Predeparture', stations: [amStation('AAA', 'Enroute', 30, 30), amStation('BBB', 'Enroute', 60, 60)] }],
}

test('Amtraker: running trains that call at two of the route\'s stations, buses left out', () => {
  const trains = feed.fromAmtraker(amtraker, new Set(['AAA', 'BBB', 'CCC', 'XXX']))
  assert.deepEqual(trains.map(t => t.label).sort(), ['Southwest Chief 4', 'Texas Eagle 21'])
  const te = trains.find(t => t.id === '21-17')
  assert.deepEqual(te.calls.map(c => c.code), ['AAA', 'BBB', 'CCC'])
  assert.equal(te.calls[0].dep.act, iso(-23)); assert.equal(te.calls[1].arr.est, iso(25))
  assert.equal(Math.round(te.gps.speedKmh), 80)
  assert.equal(feed.delayMinutes(te), 5)
})

test('the handler serves Amtraker for the US too', async () => {
  const { feed: out } = await liveFeed(new URLSearchParams({ country: 'US', stations: 'AAA,BBB,CCC' }), {}, fakeFetch(() => json(amtraker)), NOW)
  assert.equal(out.status, 'ok'); assert.equal(out.trains.length, 2)
})

// ---- placing trains on the route ------------------------------------------------------------------
// A straight route along the equator: 0.1 degrees of longitude a sample (~11 km), stations at samples 0, 10 and 20.
const N = 21, M_PER_DEG = 111_195
const route = {
  n: N, distance: Float64Array.from({ length: N }, (_, i) => i * 0.1 * M_PER_DEG), lat: new Float64Array(N), lon: Float64Array.from({ length: N }, (_, i) => i * 0.1), t: Float64Array.from({ length: N }, (_, i) => i * 60),
  meta: { stations: ['AAA', 'BBB', 'CCC'].map((crs, k) => ({ crs, name: crs, distance_m: k * M_PER_DEG, sample_id: k * 10, stop: true })) },
}

test('a fresh GPS fix snaps to the track; one off the line drops the train', () => {
  const placed = placeAll(feed.fromAmtraker(amtraker, new Set(['AAA', 'BBB', 'CCC'])), route, NOW)
  assert.equal(placed.length, 1, 'the Southwest Chief, five degrees away, is on another line')
  const [p] = placed
  assert.equal(p.from, 'gps'); assert.equal(p.i, 0); assert.equal(p.dir, 1)
  assert.equal(p.next.code, 'BBB')
})

test('without GPS a train is placed from its times, and holds at a station while it stands there', () => {
  const where = stationDistances(route)
  const t = { id: 'x', label: '1P23', calls: [
    { code: 'AAA', dep: { sch: iso(-10), act: iso(-10) } },
    { code: 'BBB', arr: { sch: iso(10), est: iso(10) }, dep: { sch: iso(12), est: iso(12) } },
    { code: 'CCC', arr: { sch: iso(40) } }] }
  let p = placeTrain(t, route, where, NOW)
  assert.equal(p.from, 'times'); assert.ok(Math.abs(p.dist - M_PER_DEG / 2) < 1, 'halfway between AAA and BBB')
  p = placeTrain(t, route, where, NOW + 11 * 60_000)
  assert.equal(p.at, 'BBB')
  assert.equal(placeTrain(t, route, where, NOW + 60 * 60_000), null, 'gone past the last station')
  const back = { id: 'z', label: '1P24', calls: [{ code: 'CCC', dep: { sch: iso(-10) } }, { code: 'BBB', arr: { sch: iso(10) }, dep: { sch: iso(12) } }, { code: 'AAA', arr: { sch: iso(40) } }] }
  p = placeTrain(back, route, where, NOW)
  assert.equal(p.dir, -1); assert.ok(Math.abs(p.dist - 1.5 * M_PER_DEG) < 1, 'halfway between CCC and BBB, coming the other way')
})

test('times across a stop off this line are not interpolated', () => {
  const where = stationDistances(route)
  const t = { id: 'y', label: 'Other 7', calls: [{ code: 'AAA', seq: 0, dep: { act: iso(-10) } }, { code: 'CCC', seq: 5, arr: { est: iso(30) } }] }
  assert.equal(placeTrain(t, route, where, NOW), null)
})

// ---- one train's full calls (Realtime Trains /gb-nr/service) --------------------------------------
const serviceBody = {
  service: {
    scheduleMetadata: rttService('P10001', '1P23').scheduleMetadata,
    origin: [{ location: { description: 'Manchester Airport' } }], destination: [{ location: { description: 'Newcastle' } }],
    locations: [
      { location: { description: 'Huddersfield', shortCodes: ['HUD'] }, temporalData: { departure: { scheduleAdvertised: iso(-10), realtimeActual: iso(-8) } } },
      { location: { description: 'Heaton Lodge Junction', longCodes: ['HTNLJN'] }, temporalData: { pass: { scheduleInternal: iso(-5) } } },
      { location: { description: 'Dewsbury', shortCodes: ['DEW'] }, temporalData: { arrival: { scheduleAdvertised: iso(-2) }, departure: { scheduleAdvertised: iso(-1) } } },
      { location: { description: 'Leeds', shortCodes: ['LDS'] }, temporalData: { arrival: { scheduleAdvertised: iso(10), realtimeForecast: iso(13) }, departure: { scheduleAdvertised: iso(14) } } },
    ],
  },
}

test('a Realtime Trains service gives every call in order, numbered so a gap shows', () => {
  const t = feed.fromRttService(serviceBody, 'gb-nr:P10001:2026-12-17')
  assert.equal(t.label, '1P23'); assert.equal(t.operator, 'TransPennine Express'); assert.equal(t.destination, 'Newcastle')
  assert.deepEqual(t.calls.map(c => [c.code, c.seq]), [['HUD', 0], ['DEW', 2], ['LDS', 3]], 'the junction counts in the order but is not kept')
  assert.equal(t.calls[2].arr.est, iso(13))
  assert.equal(feed.fromRttService({ nothing: true }, 'x'), null)
})

test('the handler fetches one service for the train being followed', async () => {
  const f = fakeFetch(u => (u.pathname === '/gb-nr/service' ? json(serviceBody) : json({}, 404)))
  const q = new URLSearchParams({ country: 'GB', service: 'gb-nr:P10001:2026-12-17' })
  const { status, feed: out, maxAge } = await liveFeed(q, { RTT_TOKEN: 'svc' }, f, NOW)
  assert.equal(status, 200); assert.equal(out.status, 'ok'); assert.equal(maxAge, 60)
  assert.equal(out.trains[0].id, 'gb-nr:P10001:2026-12-17')
  assert.equal(f.calls.length, 1)
  const u = new URL(f.calls[0].url)
  assert.equal(u.searchParams.get('identity'), 'P10001'); assert.equal(u.searchParams.get('departureDate'), '2026-12-17')
  assert.equal((await liveFeed(new URLSearchParams({ country: 'GB', service: 'P1:2026-12-17&detailed=true' }), { RTT_TOKEN: 'svc' }, f, NOW)).status, 400, 'anything but identity:date is refused')
  assert.equal((await liveFeed(new URLSearchParams({ country: 'DE', service: 'P1:2026-12-17' }), { RTT_TOKEN: 'svc' }, f, NOW)).status, 400)
  assert.equal((await liveFeed(q, {}, f, NOW)).feed.status, 'no_key')
  const gone = await liveFeed(q, { RTT_TOKEN: 'svc' }, fakeFetch(() => new Response(null, { status: 404 })), NOW)
  assert.equal(gone.feed.status, 'unavailable')
})

// ---- what a followed train meets next ---------------------------------------------------------------
// A straight 100 km route, a sample every 100 m: AAA at 0, BBB at 50 km, CCC at 100 km. The model has Good everywhere
// but one 100 m Poor blip at 30 km (too short to mention) and a 2 km Outage at 60 km; its own timetable runs 60 km/h.
const AN = 1001
const fine = {
  n: AN, distance: Float64Array.from({ length: AN }, (_, i) => i * 100), lat: new Float64Array(AN), lon: Float64Array.from({ length: AN }, (_, i) => i * 100 / M_PER_DEG), t: Float64Array.from({ length: AN }, (_, i) => i * 6),
  meta: { stations: ['AAA', 'BBB', 'CCC'].map((crs, k) => ({ crs, name: `Station ${crs}`, distance_m: k * 50_000, sample_id: k * 500, stop: true })), tunnels: [] },
}
const wifi = Uint8Array.from({ length: AN }, (_, i) => (i === 300 ? 3 : i >= 600 && i < 620 ? 4 : 1))
const runner = { id: 'r', label: '1A01', calls: [
  { code: 'AAA', seq: 0, dep: { sch: iso(-10), act: iso(-10) } },
  { code: 'BBB', seq: 1, arr: { sch: iso(8), est: iso(10) }, dep: { sch: iso(10), est: iso(12) } },
  { code: 'CCC', seq: 2, arr: { sch: iso(38), est: iso(40) } }] }
const near = (from, to) => null, at = d => null, nameOf = c => `Station ${c}`

test('the Wi-Fi ahead of a train is timed by its own times, with short blips folded away', () => {
  const p = placeTrain(runner, fine, stationDistances(fine), NOW)
  assert.equal(p.from, 'times'); assert.ok(Math.abs(p.dist - 25_000) < 1)
  const a = ahead.aheadOf(p, runner.calls, fine, wifi, NOW)
  assert.deepEqual(a.stretches.map(x => x.wc), [1, 4, 1], 'Good, the outage, Good again: the Poor blip is folded away')
  const [, out] = a.stretches
  assert.ok(Math.abs(out.from - 60_000) <= 100 && Math.abs(out.to - 62_000) <= 100)
  // 25 km to BBB in 10 min, 2 min there, then 50 km in 28 min: the outage starts 10 km on, 5.6 min after leaving
  assert.ok(Math.abs(out.start / 60 - 17.6) < 0.2, `outage at ${out.start / 60} min`)
  assert.ok(a.until <= ahead.AHEAD_S && a.until > ahead.AHEAD_S - 60)
  assert.equal(a.lastStop, undefined, 'still on the route at the end of the horizon')
  assert.deepEqual(a.stops.map(s => [s.code, s.late]), [['BBB', 2], ['CCC', 2]])
  assert.equal(ahead.nextTrouble(a), 'Outage in 18 min')
  const lines = ahead.describeAhead(a, near, at, nameOf)
  assert.equal(lines[0], 'Good now, for 18 min')
  assert.match(lines[1], /^Outage in 18 min: 2\.0 km, about \d+ s$/)
  assert.equal(lines[2], 'Then Good')
})

test('a train whose last stop here is close says so; calls past a gap are not its route', () => {
  const late = { id: 'l', label: '1A02', calls: [
    { code: 'BBB', seq: 4, dep: { sch: iso(-20), act: iso(-20) } }, { code: 'CCC', seq: 5, arr: { sch: iso(8), est: iso(8) } }] }
  let p = placeTrain(late, fine, stationDistances(fine), NOW)
  let a = ahead.aheadOf(p, late.calls, fine, wifi, NOW)
  assert.equal(a.lastStop, 'CCC')
  assert.ok(a.until < 9 * 60)
  assert.equal(ahead.describeAhead(a, near, at, nameOf).at(-1), 'Last stop on this route: Station CCC')
  // a gap in its calls between BBB and CCC: it leaves this route after BBB
  const off = { ...runner, calls: runner.calls.map(c => (c.code === 'CCC' ? { ...c, seq: 7 } : c)) }
  p = placeTrain(off, fine, stationDistances(fine), NOW)
  a = ahead.aheadOf(p, off.calls, fine, wifi, NOW)
  assert.deepEqual(a.stops.map(s => s.code), ['BBB'])
  assert.equal(a.lastStop, 'BBB')
  // with only some of its calls known, the line past them is timed by the simulation's own timetable
  const few = { ...runner, calls: runner.calls.slice(0, 2) }
  a = ahead.aheadOf(p, few.calls, fine, wifi, NOW, { complete: false })
  assert.equal(a.lastStop, undefined)
  assert.ok(a.until > ahead.AHEAD_S - 60, 'the forecast still covers the horizon')
})

test('describing the forecast: in an outage now, and nothing poor ahead', () => {
  const s = (wc, from, to, start, end) => ({ wc, from, to, start, end })
  let lines = ahead.describeAhead({ stretches: [s(4, 0, 500, 0, 20), s(0, 500, 30_000, 20, 1200)], stops: [], until: 1200 }, () => 'Box Tunnel', d => (d === 500 ? 'Corsham' : null), nameOf)
  assert.deepEqual(lines, ['Outage now (Box Tunnel): about 20 s more', 'Then Excellent from Corsham', 'No more poor stretches in the next 20 min'])
  assert.equal(ahead.nextTrouble({ stretches: [s(4, 0, 500, 0, 20)], stops: [], until: 20 }), 'Outage now')
  lines = ahead.describeAhead({ stretches: [s(1, 0, 9000, 0, 300), s(0, 9000, 40_000, 300, 1200)], stops: [], until: 1200 }, near, at, nameOf)
  assert.deepEqual(lines, ['Good now, for 5 min', 'No poor stretches in the next 20 min'])
  assert.deepEqual(ahead.describeAhead({ stretches: [s(0, 0, 40_000, 0, 1200)], stops: [], until: 1200 }, near, at, nameOf), ['Excellent for the next 20 min'])
  assert.equal(ahead.nextTrouble({ stretches: [s(0, 0, 40_000, 0, 1200)], stops: [], until: 1200 }), null)
})
