// Field tests in the viewer (ui/field-view.ts): which tests lie on the route, what the model predicts for each, how
// the two compare per network, and where tests are wanted next. The map and the simulation are stubbed: only the
// pure functions are tested here (the page itself is in field.spec.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const stub = {
  name: 'stub',
  setup(b) {
    b.onResolve({ filter: /^@deck\.gl\/|\/map\/layers$|(^\.|\/sim)\/model$/ }, a => ({ path: a.path, namespace: 'stub' }))
    b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
      contents: 'export class PathLayer {}; export class ScatterplotLayer {}; export const elevationOf = () => 0; export const simulate = () => { throw new Error("not here") }',
      loader: 'js',
    }))
  },
}
const out = await build({ entryPoints: [new URL('../src/ui/field-view.ts', import.meta.url).pathname], bundle: true, write: false, format: 'esm', platform: 'neutral', plugins: [stub], logLevel: 'silent' })
const fv = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`)

// A 20 km line due east from (50.0, 8.0): a sample every 100 m. Two networks; the model is sure on the first half.
const N = 201, M_PER_DEG = 111_320, cos = Math.cos(50 * Math.PI / 180)
const lonAt = m => 8 + m / (M_PER_DEG * cos)
const conf = new Float32Array(N).map((_, i) => (i < 100 ? 0.9 : 0.3))
const data = {
  n: N,
  lat: Float64Array.from({ length: N }, () => 50),
  lon: Float64Array.from({ length: N }, (_, i) => lonAt(i * 100)),
  distance: Float64Array.from({ length: N }, (_, i) => i * 100),
  meta: {
    length_m: 20_000,
    providers: [{ id: 'tmo', name: 'Telekom', type: 'cellular' }, { id: 'vf', name: 'Vodafone', type: 'cellular' }, { id: 'wifi', name: 'Wi-Fi', type: 'wifi' }],
  },
  base: { tmo: { conf }, vf: { conf } },
}
const pt = (m, extra = {}) => ({ t: '2026-12-17T14:00:00.000Z', lat: 50, lon: lonAt(m), acc: 10, age: 2, net: 'Telekom', dev: 'handset', mbps: 30, ms: 40, route: null, run: 0, ...extra })

test('a test belongs to the route when it lies near the line, wherever the phone said it was', () => {
  const north = m => ({ lat: 50 + m / M_PER_DEG })
  const on = fv.snap(data, [
    pt(5_030),                                            // on the line, between samples 50 and 51
    pt(1_000, { ...north(250) }),                         // 250 m off: within SNAP_M
    pt(2_000, { ...north(500), acc: 300 }),               // 500 m off, but its position is only good to 300 m
    pt(3_000, { ...north(700), acc: 2000 }),              // past SNAP_MAX_M whatever its accuracy
    pt(4_000, { ...north(400) }),                         // 400 m off with a good fix: another line
    pt(30_000),                                           // past the end
  ])
  assert.deepEqual(on.map(p => p.i), [10, 20, 50])        // sorted along the line
  assert.ok(Math.abs(on[0].off - 250) < 1 && on[2].off < 50)
  assert.deepEqual(on.map(p => p.good), [true, false, true])
})

test('a test is matched to the route link it measured; Wi-Fi and other networks are not compared', () => {
  const on = fv.snap(data, [pt(100), pt(200, { net: 'vodafone' }), pt(300, { net: 'TMO' }), pt(400, { net: 'O2' }), pt(500, { dev: 'train-wifi', net: 'Train Wi-Fi' }), pt(600, { net: 'Wi-Fi' })])
  assert.deepEqual(on.map(p => p.provider), ['tmo', 'vf', 'tmo', null, null, null])
})

test('a good position is one tcs train would train on', () => {
  const on = fv.snap(data, [pt(100, { acc: fv.GOOD_ACC_M }), pt(200, { acc: fv.GOOD_ACC_M + 1 }), pt(300, { age: fv.GOOD_AGE_S + 1 }), pt(400, { acc: null }), pt(500, { age: null })])
  assert.deepEqual(on.map(p => p.good), [true, false, false, false, true])
})

test("the model's figure is the link the test measured, with the antenna it measured with, at that place", () => {
  const link = (cap, availFrom = 0) => ({ cap: new Float32Array(N).fill(cap), avail: Uint8Array.from({ length: N }, (_, i) => (i >= availFrom ? 1 : 0)) })
  const sims = { handset: { links: { tmo: link(12, 30), vf: link(4) } }, rooftop: { links: { tmo: link(80) } } }
  const on = fv.predict(fv.snap(data, [pt(1_000), pt(5_000), pt(5_000, { dev: 'rooftop' }), pt(5_000, { net: 'Vodafone', dev: 'rooftop' }), pt(6_000, { acc: 500 }), pt(7_000, { mbps: null })]), sims)
  assert.deepEqual(on.map(p => p.pred), [0, 12, 80, null, null, null])   // out of coverage before sample 30 reads 0
})

test('per network: medians, the typical gap, and how often both say usable', () => {
  const on = [
    ...[[30, 25], [40, 25], [2, 25], [10, 8]].map(([mbps, pred], k) => ({ ...pt(k * 100), i: k, provider: 'tmo', good: true, mbps, pred })),
    { ...pt(0), i: 0, provider: 'vf', good: true, mbps: 5, pred: 0, dev: 'rooftop' },
    { ...pt(0), i: 0, provider: 'vf', good: true, mbps: 5, pred: null },
  ]
  const [tmo, vf, ...rest] = fv.compare(on, data.meta.providers)
  assert.equal(rest.length, 0)
  assert.deepEqual([tmo.tests, tmo.measured, tmo.predicted, tmo.dev], [4, 20, 25, ['handset']])
  assert.equal(tmo.ratio, (1.2 + 1.25) / 2)                                      // 30/25, 40/25, 2/25, 10/8: the middle two
  assert.equal(tmo.agree, 0.75)                                                  // 2 Mbps measured where 25 were predicted
  assert.deepEqual([vf.tests, Number.isNaN(vf.ratio), vf.agree, vf.dev], [1, true, 1, ['rooftop']])   // predicted 0: no ratio
})

test('tests are wanted where the model is unsure, less as they come in, and none from ENOUGH_TESTS', () => {
  const tests = n => Array.from({ length: n }, () => ({ ...pt(15_000), i: 150, provider: 'tmo', good: true }))
  const none = fv.wanted(data, [], 2)
  assert.equal(none.bins.length, 2)                                              // the two cellular networks
  assert.equal(none.bins[0].need.length, 10)
  assert.ok(Math.abs(none.bins[0].need[0] - 0.1) < 1e-6 && Math.abs(none.bins[0].need[9] - 0.7) < 1e-6)
  // the unsure half joins into one stretch per network: km 10 to 20
  assert.deepEqual(none.stretches.map(s => [s.provider, s.from, s.to, s.i0, s.i1]), [['tmo', 10, 20, 100, 200], ['vf', 10, 20, 100, 200]])
  assert.ok(Math.abs(none.stretches[0].conf - 0.3) < 1e-6)
  const two = fv.wanted(data, tests(2), 2)
  assert.ok(Math.abs(two.bins[0].need[7] - 0.7 / 3) < 1e-6)
  assert.deepEqual(two.stretches.filter(s => s.provider === 'tmo').map(s => [s.from, s.to]), [[10, 14], [16, 20]])   // split around the tested bin
  const enough = fv.wanted(data, [...tests(fv.ENOUGH_TESTS), { ...pt(15_000), i: 150, provider: 'tmo', good: false }], 2)
  assert.equal(enough.bins[0].need[7], 0)
  assert.equal(enough.bins[0].tests[7], fv.ENOUGH_TESTS)                         // a rough position doesn't count
  assert.ok(enough.stretches[0].provider === 'vf' && enough.stretches[0].need > enough.stretches[1].need)   // best first
})
