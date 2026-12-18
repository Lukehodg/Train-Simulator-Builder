/** Field tests in the viewer: the tests phones sent from field.html (GET /api/field/points, field/points.ts), on the
 *  route they were taken on. Two uses:
 *    before a trip: where the model is least sure and has few tests, network by network, so the next trip can be
 *                   planned to measure there (the "Where to test next" list and the map's highlighted stretches)
 *    after a trip:  what was measured next to what the model predicts for the same network, antenna and place,
 *                   kilometre by kilometre, with how far off it is (the statistics page's "Field tests" section and
 *                   the map's dots)
 *  A test belongs to this route when its position lies within SNAP_M (plus its accuracy, at most SNAP_MAX_M) of the
 *  line's nearest sample (plus half the sample spacing), whichever route the phone named: shared track has the same coverage. Only tests with a position good enough
 *  to train on (GOOD_ACC_M, GOOD_AGE_S, as tcs/field_store.py) are compared; the rest are counted and drawn faint. */
import { PathLayer, ScatterplotLayer } from '@deck.gl/layers'
import type { Layer, PickingInfo } from '@deck.gl/core'
import { esc } from '../html'
import { asPoint, type FieldPoint, type PointRow } from '../field/points'
import { elevationOf } from '../map/layers'
import { capClass, palette } from '../sim/classify'
import { simulate } from '../sim/model'
import { USABLE_MBPS, quantile } from '../sim/whatif'
import type { Store } from '../state'
import type { ProviderMeta, RouteData, Scenario, SimResult, Vehicle } from '../types'
import { mbps, netVar, niceStep, placeOf } from './stats-fmt'

export const SNAP_M = 300
export const SNAP_MAX_M = 600
export const GOOD_ACC_M = 100          // tcs/field_store.py MAX_ACCURACY_M
export const GOOD_AGE_S = 30           // tcs/field_store.py MAX_FIX_AGE_S
export const ENOUGH_TESTS = 3          // a stretch with fewer tests than this on a network still wants testing
const WIFI = 'train-wifi'
/** the antenna each kind of test measured with, as the simulation's vehicles name them */
const VEHICLE: Record<string, Vehicle> = { handset: 'PASSENGER_HANDSET_INSIDE_CARRIAGE', rooftop: 'EXTERNAL_ROOFTOP_ANTENNA' }
const DEV_LABEL: Record<string, string> = { handset: 'phone', rooftop: 'roof antenna', [WIFI]: 'train Wi-Fi' }

export interface OnRoute extends FieldPoint {
  i: number              // the nearest sample
  off: number            // metres off the line
  good: boolean          // position good enough to train on
  provider: string | null   // the route's link this test measured (null: train Wi-Fi or a network not on the route)
  pred: number | null    // the model's Mbps for that link, antenna and place (null: not compared)
}

// ---- matching tests to the route ----------------------------------------------------------------------------------
const M_PER_DEG = 111_320

/** The tests on this route: each joined to its nearest sample, if close enough. */
export function snap(data: RouteData, pts: FieldPoint[], providers: ProviderMeta[] = data.meta.providers): OnRoute[] {
  const n = data.n, cell = 0.01                      // ~1.1 km buckets of samples
  const buckets = new Map<string, number[]>()
  const key = (la: number, lo: number) => `${Math.floor(la / cell)},${Math.floor(lo / cell)}`
  for (let i = 0; i < n; i++) { const k = key(data.lat[i], data.lon[i]); let b = buckets.get(k); if (!b) buckets.set(k, b = []); b.push(i) }
  const byName = new Map(providers.filter(p => p.type === 'cellular').flatMap(p => [[p.name.toLowerCase(), p.id], [p.id.toLowerCase(), p.id]] as [string, string][]))
  const half = (data.meta.route?.sample_spacing_m ?? 50) / 2   // the line runs between samples: a test there is up to this from both
  const out: OnRoute[] = []
  for (const p of pts) {
    const la0 = Math.floor(p.lat / cell), lo0 = Math.floor(p.lon / cell), cos = Math.cos(p.lat * Math.PI / 180)
    let best = -1, bestD = Infinity
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
      for (const i of buckets.get(`${la0 + a},${lo0 + b}`) ?? []) {
        const dy = (data.lat[i] - p.lat) * M_PER_DEG, dx = (data.lon[i] - p.lon) * M_PER_DEG * cos, d = dx * dx + dy * dy
        if (d < bestD) { bestD = d; best = i }
      }
    }
    const off = Math.sqrt(bestD)
    if (best < 0 || off > Math.min(SNAP_MAX_M, SNAP_M + (p.acc ?? 0)) + half) continue
    const good = p.acc != null && p.acc <= GOOD_ACC_M && (p.age == null || p.age <= GOOD_AGE_S)
    const provider = p.dev === WIFI ? null : byName.get(p.net.toLowerCase()) ?? null
    out.push({ ...p, i: best, off, good, provider, pred: null })
  }
  return out.sort((x, y) => x.i - y.i)
}

/** The model's Mbps for each compared test: the link it measured, with the antenna it measured with. */
export function predict(on: OnRoute[], sims: Partial<Record<string, SimResult>>): OnRoute[] {
  for (const p of on) {
    const L = p.provider && p.good && p.mbps != null ? sims[p.dev]?.links[p.provider] : undefined
    p.pred = L ? (L.avail[p.i] ? L.cap[p.i] : 0) : null
  }
  return on
}

export interface NetCompare { id: string; name: string; tests: number; measured: number; predicted: number; ratio: number; agree: number; dev: string[] }

/** Per network: how many tests, the medians of what was measured and predicted, the median ratio, and how often the
 *  two agree on whether the link is usable (≥ USABLE_MBPS). */
export function compare(on: OnRoute[], providers: ProviderMeta[]): NetCompare[] {
  const out: NetCompare[] = []
  for (const p of providers) {
    const mine = on.filter(x => x.provider === p.id && x.pred != null && x.mbps != null)
    if (!mine.length) continue
    const ratio = mine.filter(x => x.pred! > 0.5).map(x => x.mbps! / x.pred!)
    out.push({
      id: p.id, name: p.name, tests: mine.length, measured: quantile(mine.map(x => x.mbps!), 0.5), predicted: quantile(mine.map(x => x.pred!), 0.5),
      ratio: ratio.length ? quantile(ratio, 0.5) : NaN,
      agree: mine.filter(x => (x.mbps! >= USABLE_MBPS) === (x.pred! >= USABLE_MBPS)).length / mine.length,
      dev: [...new Set(mine.map(x => x.dev))],
    })
  }
  return out
}

// ---- where to test next -------------------------------------------------------------------------------------------
export interface Stretch { provider: string; name: string; from: number; to: number; i0: number; i1: number; conf: number; tests: number; need: number }

/** Bins of binKm along the route, per cellular network: the model's mean confidence there and the good tests on it.
 *  A bin wants testing as much as the model is unsure (1 - confidence), less as tests come in (none from ENOUGH_TESTS).
 *  Neighbouring bins that want it are joined into stretches, best first. */
export function wanted(data: RouteData, on: OnRoute[], binKm: number, providers: ProviderMeta[] = data.meta.providers): { bins: { provider: string; conf: number[]; tests: number[]; need: number[] }[]; stretches: Stretch[] } {
  const L = data.distance[data.n - 1] / 1000, nb = Math.max(1, Math.ceil(L / binKm))
  const binOf = (i: number) => Math.min(nb - 1, Math.floor(data.distance[i] / 1000 / binKm))
  const bins: { provider: string; conf: number[]; tests: number[]; need: number[] }[] = []
  const stretches: Stretch[] = []
  for (const p of providers.filter(x => x.type === 'cellular')) {
    const c = data.base[p.id]?.conf
    if (!c) continue
    const sum = new Float64Array(nb), cnt = new Float64Array(nb), tests = new Array(nb).fill(0)
    for (let i = 0; i < data.n; i++) { const b = binOf(i); if (Number.isFinite(c[i])) { sum[b] += c[i]; cnt[b]++ } }
    for (const t of on) if (t.good && t.provider === p.id && t.mbps != null) tests[binOf(t.i)]++
    const conf = Array.from(sum, (s, b) => (cnt[b] ? s / cnt[b] : 0))
    const need = conf.map((v, b) => (1 - v) * Math.max(0, 1 - tests[b] / ENOUGH_TESTS))
    bins.push({ provider: p.id, conf, tests, need })
    const floor = 0.35                                  // a bin wants testing above this (confidence under ~0.65, no tests)
    for (let b = 0; b < nb;) {
      if (need[b] < floor) { b++; continue }
      let e = b
      while (e + 1 < nb && need[e + 1] >= floor) e++
      let cs = 0, cc = 0, ts = 0, ns = 0
      for (let k = b; k <= e; k++) { cs += sum[k]; cc += cnt[k]; ts += tests[k]; ns += need[k] }
      // the samples in it: the last bin also holds the route's last sample (binOf)
      const i0 = data.distance.findIndex(d => d / 1000 >= b * binKm)
      const j = e + 1 < nb ? data.distance.findIndex(d => d / 1000 >= (e + 1) * binKm) : -1
      const i1 = j < 0 ? data.n - 1 : Math.max(i0, j - 1)
      stretches.push({ provider: p.id, name: p.name, from: b * binKm, to: Math.min(L, (e + 1) * binKm), i0, i1, conf: cc ? cs / cc : 0, tests: ts, need: ns * binKm })
      b = e + 1
    }
  }
  stretches.sort((a, b) => b.need - a.need)
  return { bins, stretches }
}

// ---- loading ------------------------------------------------------------------------------------------------------
type Status = { state: 'idle' } | { state: 'loading' } | { state: 'ready'; points: FieldPoint[]; runs: number; more: boolean } | { state: 'off'; message: string } | { state: 'error'; message: string }

export function initField(store: Store) {
  const status = new Map<string, Status>()
  const listeners: (() => void)[] = []
  let onRoute: OnRoute[] = [], forData: RouteData | null = null, forPoints: FieldPoint[] | null = null
  let simCache: { key: string; sims: Partial<Record<string, SimResult>> } | null = null

  const country = () => (store.state.data.meta.route.country ?? 'GB').toUpperCase().replace('UK', 'GB')
  const get = (): Status => status.get(country()) ?? { state: 'idle' }

  async function load(): Promise<void> {
    const cc = country(), now = status.get(cc)
    if (now && now.state !== 'idle' && now.state !== 'error') return
    status.set(cc, { state: 'loading' }); listeners.forEach(f => f())
    try {
      const r = await fetch(`api/field/points?country=${encodeURIComponent(cc)}`, { headers: { accept: 'application/json' } })
      const body = await r.json().catch(() => ({})) as { rows?: PointRow[]; runs?: number; more?: boolean; error?: string }
      if (r.ok && Array.isArray(body.rows)) status.set(cc, { state: 'ready', points: body.rows.map(asPoint), runs: body.runs ?? 0, more: !!body.more })
      else status.set(cc, { state: r.status === 503 || r.status === 404 ? 'off' : 'error', message: body.error ?? `The site answered ${r.status}.` } as Status)
    } catch {
      status.set(cc, { state: 'error', message: 'The field tests could not be fetched (offline?).' })
    }
    listeners.forEach(f => f())
  }

  /** the antennas the tests measured with, simulated with the scenario's policy and weather (cached) */
  function sims(data: RouteData, sc: Scenario, devs: string[]): Partial<Record<string, SimResult>> {
    const key = `${sc.policy}|${sc.weather}|${devs.sort().join(',')}`
    if (simCache?.key === key && forData === data) return simCache.sims
    const out: Partial<Record<string, SimResult>> = {}
    for (const d of devs) if (VEHICLE[d]) out[d] = simulate(data, { ...sc, vehicle: VEHICLE[d] })
    simCache = { key, sims: out }
    return out
  }

  /** this route's tests, compared with the model (recomputed when the route, the points or the scenario change) */
  function tests(): OnRoute[] {
    const st = get(), { data, scenario } = store.state
    if (st.state !== 'ready') return []
    if (forData !== data || forPoints !== st.points) { onRoute = snap(data, st.points); forPoints = st.points; simCache = null }
    forData = data
    const devs = [...new Set(onRoute.filter(p => p.provider && p.good).map(p => p.dev))]
    return predict(onRoute, sims(data, scenario, devs))
  }

  const binKmOf = (data: RouteData) => niceStep(data.meta.length_m / 1000 / 60)

  // ---- the statistics page's section ----------------------------------------------------------------------------
  function section(): string {
    const st = get(), { data } = store.state, m = data.meta
    if (st.state === 'idle' || st.state === 'loading') { void load(); return `<p class="st-note st-wait">Fetching the field tests sent from phones…</p>` }
    const on = st.state === 'ready' ? tests() : []
    const binKm = binKmOf(data), w = wanted(data, on, binKm)
    const parts: string[] = []
    if (st.state !== 'ready') parts.push(`<p class="st-note">${esc(st.message)} The list of stretches to test below works without them.</p>`)
    else if (!on.length) parts.push(`<p class="st-note">No field tests on this line yet. Record a trip with the <a href="field.html">field test page</a> and send it; it shows here once sent.</p>`)
    else parts.push(summary(on, st.runs, st.more, m.providers), chart(data, on, m.providers))
    parts.push(wantedBody(data, w, binKm))
    return parts.join('')
  }

  function summary(on: OnRoute[], runs: number, more: boolean, providers: ProviderMeta[]): string {
    const good = on.filter(p => p.good), rough = on.length - good.length
    const days = [...new Set(on.map(p => p.t.slice(0, 10)))].sort()
    const trips = new Set(on.map(p => p.run)).size
    const rows = compare(on, providers)
    const wifi = good.filter(p => p.dev === WIFI && p.mbps != null)
    const other = good.filter(p => p.dev !== WIFI && !p.provider)
    const head = `<p class="st-note"><span class="st-num">${on.length.toLocaleString()}</span> tests on this line from <span class="st-num">${trips}</span> trip${trips === 1 ? '' : 's'}`
      + `${days.length ? `, ${esc(days[0])}${days.length > 1 ? ` to ${esc(days[days.length - 1])}` : ''}` : ''}`
      + `${rough ? `; <span class="st-num">${rough}</span> with a rough position are drawn but not compared` : ''}`
      + `${wifi.length ? `; <span class="st-num">${wifi.length}</span> on the train's Wi-Fi are shown, not compared (the simulated Wi-Fi is not that train's)` : ''}`
      + `${other.length ? `; <span class="st-num">${other.length}</span> on a network this route doesn't model` : ''}`
      + `${more ? '. Only the newest runs were read.' : '.'}</p>`
    if (!rows.length) return head
    const tr = rows.map(r => {
      const off = Number.isFinite(r.ratio) ? (r.ratio >= 1 ? `measured ${(r.ratio).toFixed(1)}× the model` : `measured ${(1 / r.ratio).toFixed(1)}× under the model`) : '–'
      return `<tr><th scope="row"><i class="st-sw" style="background:${netVar(r.id)}"></i>${esc(r.name)}</th><td class="st-num">${r.tests}</td>`
        + `<td class="st-num">${mbps(r.measured)}</td><td class="st-num">${mbps(r.predicted)}</td><td>${off}</td>`
        + `<td class="st-num">${(r.agree * 100).toFixed(0)} %</td><td>${esc(r.dev.map(d => DEV_LABEL[d] ?? d).join(', '))}</td></tr>`
    }).join('')
    return `${head}<div class="st-scroll"><table class="st-table st-field-table"><caption class="sr">Measured against predicted, by network</caption>
      <thead><tr><th scope="col">Network</th><th scope="col">Tests</th><th scope="col">Measured, median Mbps</th><th scope="col">Model, median Mbps</th><th scope="col">Typical gap</th><th scope="col">Usable agrees</th><th scope="col">Measured with</th></tr></thead>
      <tbody>${tr}</tbody></table></div>
      <p class="st-note">The model figure is for the same network, antenna and place as each test. A phone test downloads a few megabytes at most, so fast connections read low: read the gap on slow stretches first. Usable agrees: both at or above ${USABLE_MBPS} Mbps, or both under.</p>`
  }

  function chart(data: RouteData, on: OnRoute[], providers: ProviderMeta[]): string {
    const W = 1200, X0 = 52, X1 = 1188, Y0 = 14, Y1 = 214, L = data.meta.length_m / 1000
    const shown = on.filter(p => p.good && p.mbps != null)
    const nets = providers.filter(p => shown.some(x => x.provider === p.id))
    const ymaxRaw = Math.max(20, ...shown.map(p => p.mbps!), ...shown.map(p => p.pred ?? 0))
    const step = niceStep(ymaxRaw / 4), ymax = Math.ceil(ymaxRaw / step) * step
    const x = (kmv: number) => X0 + kmv / L * (X1 - X0), y = (v: number) => Y1 - Math.min(v, ymax) / ymax * (Y1 - Y0)
    let g = ''
    for (let v = 0; v <= ymax + 1e-9; v += step) g += `<line class="st-grid" x1="${X0}" x2="${X1}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}"></line><text class="st-tick" x="${X0 - 6}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end">${v}</text>`
    const kstep = niceStep(L / 8)
    for (let k = 0; k <= L + 1e-9; k += kstep) g += `<text class="st-tick" x="${x(k).toFixed(1)}" y="${Y1 + 16}" text-anchor="middle">${k}</text>`
    g += `<line class="st-use" x1="${X0}" x2="${X1}" y1="${y(USABLE_MBPS).toFixed(1)}" y2="${y(USABLE_MBPS).toFixed(1)}"></line>`
    // the model along the line for each network tested, with the antenna most of its tests used: a median per 1 km or more
    const sims = simCache?.sims ?? {}
    let lines = ''
    for (const p of nets) {
      const devs = shown.filter(t => t.provider === p.id).map(t => t.dev)
      const dev = devs.sort((a, b) => devs.filter(d => d === b).length - devs.filter(d => d === a).length)[0]
      const Lk = sims[dev]?.links[p.id]
      if (!Lk) continue
      const binKm = Math.max(1, niceStep(L / 150)), pts: string[] = []
      let b0 = 0
      for (let k = 0; k * binKm < L; k++) {
        const vals: number[] = []
        while (b0 < data.n && data.distance[b0] / 1000 < (k + 1) * binKm) { vals.push(Lk.avail[b0] ? Lk.cap[b0] : 0); b0++ }
        if (vals.length) pts.push(`${x((k + 0.5) * binKm).toFixed(1)},${y(quantile(vals, 0.5)).toFixed(1)}`)
      }
      lines += `<polyline class="st-fline" points="${pts.join(' ')}" style="stroke:${netVar(p.id)}"></polyline>`
    }
    const dots = shown.filter(p => p.provider).map(p => `<circle class="st-fdot" cx="${x(data.distance[p.i] / 1000).toFixed(1)}" cy="${y(p.mbps!).toFixed(1)}" r="3.5" style="fill:${netVar(p.provider!)}"><title>${esc(p.net)} ${mbps(p.mbps!)} Mbps measured, model ${mbps(p.pred ?? NaN)} · km ${(data.distance[p.i] / 1000).toFixed(1)} · ${esc(p.t.slice(0, 16).replace('T', ' '))} UTC</title></circle>`).join('')
    const legend = nets.map(p => `<span><i class="st-sw" style="background:${netVar(p.id)}"></i>${esc(p.name)}</span>`).join('')
    return `<div class="st-legend st-field-legend">${legend}<span><i class="st-key st-key-fline"></i>Model, same antenna</span><span><i class="st-key st-key-fdot"></i>Measured</span><span><i class="st-key st-key-use"></i>${USABLE_MBPS} Mbps</span></div>
      <div class="st-scroll"><div class="st-chart"><svg class="st-svg" viewBox="0 0 ${W} 250" role="img" aria-label="Measured speed against the model's prediction along the route, Mbps by km">${g}${lines}${dots}<text class="st-tick" x="${X1}" y="${Y1 + 30}" text-anchor="end">km</text></svg></div></div>`
  }

  function wantedBody(data: RouteData, w: ReturnType<typeof wanted>, binKm: number): string {
    const top = w.stretches.slice(0, 8)
    const strips = w.bins.map(b => {
      const p = data.meta.providers.find(x => x.id === b.provider)!
      const n = b.need.length, cw = 1000 / n
      const cells = b.need.map((v, k) => `<rect x="${(k * cw).toFixed(2)}" width="${cw.toFixed(2)}" y="0" height="12" class="st-want" style="opacity:${Math.min(1, v * 1.4).toFixed(2)}"></rect>`
        + (b.tests[k] ? `<rect x="${(k * cw + cw / 2 - 1).toFixed(2)}" width="2" y="0" height="12" class="st-tested"></rect>` : '')).join('')
      return `<div class="st-wrow"><span><i class="st-sw" style="background:${netVar(p.id)}"></i>${esc(p.name)}</span><svg class="st-strip" viewBox="0 0 1000 12" preserveAspectRatio="none" role="img" aria-label="${esc(p.name)}: where tests are wanted, per ${binKm} km">${cells}</svg></div>`
    }).join('')
    const list = top.length
      ? `<ol class="st-wlist">${top.map(s => `<li><b>${esc(s.name)}</b>, km <span class="st-num">${s.from.toFixed(0)}–${s.to.toFixed(0)}</span>${(() => { const a = placeOf(data, s.i0), b = placeOf(data, s.i1); return a || b ? ` (${esc(a || b)}${a && b && a !== b ? ` to ${esc(b.replace(/^near /, ''))}` : ''})` : '' })()}: model confidence <span class="st-num">${s.conf.toFixed(2)}</span>, ${s.tests ? `${s.tests} test${s.tests === 1 ? '' : 's'} so far` : 'no tests yet'}</li>`).join('')}</ol>`
      : '<p class="st-note">Nothing stands out: every stretch has tests or a confident model on every network.</p>'
    return `<h3 class="st-h3">Where to test next</h3>
      <p class="st-note">Darker where the model is less sure and fewer tests have been sent (none count after ${ENOUGH_TESTS} in a ${binKm} km stretch); a tick marks a stretch with tests. Turn on Field tests under Layers to see these stretches on the map.</p>
      <div class="st-wstrips">${strips}</div>${list}`
  }

  // ---- the map ----------------------------------------------------------------------------------------------------
  let layerCache: { key: unknown[]; layers: Layer[] } | null = null
  /** drawn every frame, so built once per route, answer, terrain, theme and scenario */
  function layers(useTerrain: boolean): Layer[] {
    if (!store.state.layers.field) return []
    const st = get()
    if (st.state === 'idle') { void load(); return [] }
    const { data } = store.state, s = store.state
    const key = [data, st, useTerrain, s.theme, s.scenario]
    if (layerCache && layerCache.key.every((v, k) => v === key[k])) return layerCache.layers
    const on = st.state === 'ready' ? tests() : []
    const pal = palette()
    const z = (i: number) => elevationOf(s, i, useTerrain) + 6
    const w = wanted(data, on, binKmOf(data))
    const paths = w.stretches.slice(0, 8).map(t => {
      const path: [number, number, number][] = []
      for (let i = t.i0; i <= t.i1; i++) path.push([data.lon[i], data.lat[i], z(i)])
      return { path, field: 'want', s: t }
    })
    const out: Layer[] = [
      new PathLayer<any>({ id: 'field-wanted', data: paths, getPath: d => d.path, getWidth: 14, widthUnits: 'pixels', capRounded: true,
        getColor: [...pal.cls[2], 70] as any, pickable: true, parameters: { depthTest: false } as any }),
      new ScatterplotLayer<OnRoute & { field: string }>({ id: 'field-tests', data: on.map(p => ({ ...p, field: 'test' })), getPosition: p => [p.lon, p.lat, z(p.i)],
        radiusUnits: 'pixels', getRadius: p => (p.good ? 5 : 3), stroked: true, lineWidthUnits: 'pixels', getLineWidth: 1,
        getFillColor: p => [...(p.mbps == null ? pal.cls[4] : pal.cls[capClass(p.mbps)]), p.good ? 235 : 110] as any,
        getLineColor: [...pal.text, 160] as any, pickable: true, parameters: { depthTest: false } as any }),
    ]
    layerCache = { key, layers: out }
    return out
  }

  function tooltip(info: PickingInfo): string | null {
    const o = info.object as any
    if (!o?.field) return null
    const data = store.state.data
    if (o.field === 'want') {
      const s: Stretch = o.s
      return `<b>Worth testing: ${esc(s.name)}</b><br>km ${s.from.toFixed(0)}–${s.to.toFixed(0)} · model confidence ${s.conf.toFixed(2)} · ${s.tests ? `${s.tests} test${s.tests === 1 ? '' : 's'}` : 'no tests yet'}`
    }
    const p: OnRoute = o
    return `<b>${esc(p.net)}${p.dev ? ` · ${esc(DEV_LABEL[p.dev] ?? p.dev)}` : ''}</b><br>`
      + `${p.mbps == null ? 'no result about the link' : `measured <b>${mbps(p.mbps)} Mbps</b>`}${p.pred != null ? ` · model ${mbps(p.pred)} Mbps` : ''}${p.ms != null ? ` · ${Math.round(p.ms)} ms` : ''}<br>`
      + `km ${(data.distance[p.i] / 1000).toFixed(1)} · ${esc(p.t.slice(0, 16).replace('T', ' '))} UTC${p.good ? '' : ' · rough position, not compared'}`
  }

  return {
    load, section, layers, tooltip,
    onChange: (f: () => void) => { listeners.push(f) },
    /** for checks and the help text */
    status: get, tests,
  }
}

