/** What-if runs for the Statistics view: the same simulation re-run on a changed copy of the bundle (another mix of
 *  links on the train, or every mobile network's signal moved by some dB), and the few figures that compare them.
 *  Copies are shallow: only the parts a variant changes are new, so a run costs one simulate() call. */
import { simulate } from './model'
import type { Meta, RouteData, Scenario, SimResult } from '../types'

export const USABLE_MBPS = 20

export function quantile(a: ArrayLike<number>, q: number): number {
  const v = Float64Array.from(a).filter(Number.isFinite).sort()
  if (!v.length) return NaN
  const pos = (v.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos)
  return v[lo] + (v[hi] - v[lo]) * (pos - lo)
}

/** the longest run of consecutive samples where `hit` holds: its length and first sample (-1 when none) */
export function longestRun(n: number, hit: (i: number) => boolean, from = 0, to = n): { len: number; start: number } {
  let best = 0, start = -1, cur = 0
  for (let i = from; i < to; i++) {
    cur = hit(i) ? cur + 1 : 0
    if (cur > best) { best = cur; start = i - cur + 1 }
  }
  return { len: best, start }
}

/** bonded capacity the train can use at each sample (0 where no link is up) */
export function bondedOf(sim: SimResult): Float32Array {
  const out = new Float32Array(sim.bonded.length)
  for (let i = 0; i < out.length; i++) out[i] = sim.active[i] ? sim.bonded[i] : 0
  return out
}

/** seconds the train spends on each sample (from the timetabled run, dwell included where the bundle has it) */
export function sampleSeconds(data: RouteData): Float64Array {
  const dt = new Float64Array(data.n)
  for (let i = 0; i < data.n - 1; i++) dt[i] = Math.max(0, data.t[i + 1] - data.t[i])
  return dt
}

/** satellite providers that serve this route's country (the others can never be up, so a mix with them is pointless) */
export function servingSatellites(meta: Meta): string[] {
  const c = meta.route.country.toUpperCase()
  return meta.providers.filter(p => p.type !== 'cellular' && (!p.service_area || p.service_area.countries.some(x => x.toUpperCase() === c))).map(p => p.id)
}

/** The bundle with exactly these links on the train: mobile networks by id, satellite terminals on or off. */
export function withLinks(data: RouteData, on: Set<string>): RouteData {
  const src = data.meta
  const m: Meta = { ...src, sim: { ...src.sim, cellular: { ...src.sim.cellular } }, providers: src.providers.map(p => ({ ...p })) }
  const cell = m.providers.filter(p => p.type === 'cellular').map(p => p.id)
  const fitted = cell.filter(id => on.has(id))
  m.sim.cellular.fitted_networks = fitted.length === cell.length ? null : fitted
  let anySat = false
  for (const p of m.providers) if (p.type !== 'cellular') { p.enabled = on.has(p.id); anySat ||= p.enabled }
  m.sim.satcom_enabled = anySat
  return { ...data, meta: m }
}

/** Every mobile network's signal moved by `db` along the whole route (negative = weaker); the satellite is unchanged. */
export function withSignalShift(data: RouteData, db: number): RouteData {
  const cfg = data.meta.sim.cellular, span = cfg.rsrp_dbm.at_one - cfg.rsrp_dbm.at_zero, base = { ...data.base }
  for (const p of data.meta.providers) {
    if (p.type !== 'cellular') continue
    const b = data.base[p.id], qb = new Float32Array(b.qb.length)
    for (let i = 0; i < qb.length; i++) qb[i] = b.qb[i] + db / (b.rsrpSlope?.[i] || span)     // quality is linear in dBm (model.ts)
    base[p.id] = { ...b, qb }
  }
  return { ...data, base }
}

export interface Summary {
  usable: number        // share of samples at ≥ 20 Mbps bonded
  belowKm: number       // km under 20 Mbps
  median: number; p10: number
  dipKm: number         // longest stretch under 20 Mbps
  wifiGood: number      // share of samples with Wi-Fi good or excellent
  perUser: number       // median Mbps per active passenger
}

export function summarise(data: RouteData, sim: SimResult): Summary {
  const n = data.n, stepKm = data.meta.route.sample_spacing_m / 1000, bc = bondedOf(sim)
  let below = 0, good = 0
  for (let i = 0; i < n; i++) { if (bc[i] < USABLE_MBPS) below++; if (sim.wifiClass[i] <= 1) good++ }
  return {
    usable: 1 - below / n, belowKm: below * stepKm, median: quantile(bc, 0.5), p10: quantile(bc, 0.1),
    dipKm: longestRun(n, i => bc[i] < USABLE_MBPS).len * stepKm, wifiGood: good / n, perUser: quantile(sim.perUser, 0.5),
  }
}

export const runAndSummarise = (data: RouteData, sc: Scenario) => { const sim = simulate(data, sc); return { sim, s: summarise(data, sim) } }

/** yield to the browser between runs so a long route never freezes the page */
export const pause = () => new Promise<void>(r => setTimeout(r, 0))
