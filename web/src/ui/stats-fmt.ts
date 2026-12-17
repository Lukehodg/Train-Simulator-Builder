/** Number formats and small helpers shared by the Statistics view's sections (stats.ts, stats-extra.ts). */
import { esc } from '../html'
import type { RouteData, SimResult } from '../types'

export const pct = (v: number, digits = 1) => `${(v * 100).toFixed(digits)} %`
export const mbps = (v: number) => (Number.isFinite(v) ? (v >= 10 ? v.toFixed(0) : v.toFixed(1)) : '–')
export const km = (v: number) => (v >= 10 ? v.toFixed(0) : v >= 1 ? v.toFixed(1) : v.toFixed(2))
export const netVar = (id: string) => `var(--net-${esc(id)}, var(--muted))`
export const niceStep = (raw: number) => {
  const p = Math.pow(10, Math.floor(Math.log10(Math.max(raw, 1e-9))))
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= raw) return m * p
  return 10 * p
}
/** a duration in seconds as people say it: 45 s, 3 min 20 s, 1 h 05 min */
export const dur = (s: number) => {
  if (!Number.isFinite(s)) return '–'
  if (s < 60) return `${Math.round(s)} s`
  const m = Math.round(s / 60)
  if (s < 600) return `${Math.floor(s / 60)} min ${String(Math.round(s % 60)).padStart(2, '0')} s`
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`
}
/** clock time `t` seconds after a departure given as HH:MM */
export const clockAt = (dep: string, t: number) => {
  const [h, m] = dep.split(':').map(Number), mins = Math.round((h || 0) * 60 + (m || 0) + t / 60)
  return `${String(Math.floor(mins / 60) % 24).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`
}

/** why a link is below 20 Mbps: the simulation's reason, grouped (anything else is a weak signal) */
export const CAUSES: [string, string][] = [['TUNNEL', 'Tunnel'], ['DEEP_CUTTING', 'Deep cutting'], ['STATION_CANOPY', 'Station roof'], ['URBAN_OBSTRUCTION', 'Buildings'], ['NO_COVERAGE', 'No coverage'], ['SERVICE_UNAVAILABLE', 'No service'], ['WEAK', 'Weak signal']]
export const causeKey = (reason: string) => (CAUSES.some(([k]) => k === reason) ? reason : 'WEAK')

/** a sample's place in words: the tunnel it is in, else the nearest station within 5 km */
export function placeOf(data: RouteData, i: number): string {
  if (data.inTunnel[i] && data.tunnelName[i]) return data.tunnelName[i]!
  if (data.inTunnel[i]) return 'a tunnel'
  let best = '', bestD = 5000
  for (const s of data.meta.stations) { const d = Math.abs(s.distance_m - data.distance[i]); if (d < bestD) { bestD = d; best = s.name } }
  return best ? `near ${best}` : ''
}

/** what holds the fitted links back at a sample: its tunnel, else the commonest cause among the links under `floor` */
export function causeAt(data: RouteData, sim: SimResult, fitted: string[], i: number, floor: number): string {
  if (data.inTunnel[i]) return data.tunnelName[i] || 'a tunnel'
  const count: Record<string, number> = {}
  for (const id of fitted) { const L = sim.links[id]; if (!(L.avail[i] && L.cap[i] >= floor)) { const k = causeKey(L.reason[i]); count[k] = (count[k] ?? 0) + 1 } }
  const top = Object.entries(count).sort((a, b) => b[1] - a[1])[0]?.[0]
  return top ? (CAUSES.find(([k]) => k === top)![1]).toLowerCase() : ''
}

/** one row of status cells along a strip (0 works, 1 patchy, 2 down), merged into runs, as an SVG 1000 units wide */
export function statusStrip(states: number[], label: string): string {
  let h = '', k = 0
  const w = 1000 / Math.max(1, states.length)
  while (k < states.length) {
    let e = k
    while (e + 1 < states.length && states[e + 1] === states[k]) e++
    h += `<rect class="st-s${states[k]}" x="${(k * w).toFixed(2)}" width="${((e - k + 1) * w).toFixed(2)}" y="0" height="12"></rect>`
    k = e + 1
  }
  return `<svg class="st-strip" viewBox="0 0 1000 12" preserveAspectRatio="none" role="img" aria-label="${esc(label)}">${h}</svg>`
}
export const stateOf = (okShare: number) => (okShare >= 0.99 ? 0 : okShare >= 0.5 ? 1 : 2)
export const STATE_LABELS = ['Works', 'Patchy', 'Mostly down']
