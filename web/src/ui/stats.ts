/** Route statistics: a scrolling page laid over the map with whole-route figures for the scenario on screen. Every
 *  number is computed here from the bundle and the browser simulation, so the antenna, the links and the scenario
 *  controls change it at once. Model predictions, not measurements, and the page says so. */
import { esc } from '../html'
import { LIVE_COVERAGE_MIN, isGB, linkFitted, liveCoverageShare } from '../data'
import { capClass, WIFI_CLASSES } from '../sim/classify'
import { USABLE_MBPS, longestRun, quantile, summarise } from '../sim/whatif'
import type { Store } from '../state'
import type { Accuracy, CalibrationMeta, Meta, ProviderMeta, RouteData, SimResult, Vehicle } from '../types'
import { CAUSES, causeKey, km, mbps, netVar, niceStep, pct, placeOf } from './stats-fmt'
import {
  cachedMixes, cachedRange, legPicker, legsBody, mixBody, mixCount, rangeBody, rangeDb, rangeNote, readinessBody, resetThresholds, runMixes, runRange,
  isDefault, setLegActivity, setThreshold, statusLegend, thresholdForm, wifiNote, type RangeRuns,
} from './stats-extra'

export interface StatsHooks {
  setVehicle: (v: Vehicle) => void
  setLinkFitted: (id: string, on: boolean) => void
  /** fit exactly these links (ids not named keep their state) */
  setLinks: (on: Record<string, boolean>) => void
  /** the scenario in one line, as the app bar's pill states it */
  describe: () => string
  onToggle: (open: boolean) => void
  /** the field tests sent from phones (field-view.ts): the section's body, and a call when they arrive */
  field: { section: () => string; onChange: (f: () => void) => void }
}

const ANTENNAS: [Vehicle, string][] = [['EXTERNAL_ROOFTOP_ANTENNA', 'Rooftop'], ['PASSENGER_HANDSET_INSIDE_CARRIAGE', 'Handset in carriage'], ['EDGE_RAIL_ACTIVE_ANTENNA', 'Active antenna']]
const CLASS_LABELS = ['Strong ≥ 50 Mbps', 'Usable 20–50', 'Poor 5–20', 'Outage < 5']
const CLASS_NAMES = ['strong', 'usable', 'poor', 'outage']
/** heat-map steps (Mbps): the class edges at 5, 20 and 50, then wider bands for the fast links */
const HEAT_EDGES = [5, 20, 50, 100, 150, 200]
const BANDS: [number, number, string][] = [[0, 5, '< 5'], [5, 20, '5–20'], [20, 50, '20–50'], [50, 100, '50–100'], [100, 200, '100–200'], [200, 400, '200–400'], [400, Infinity, '400+']]
const SOURCE_NAMES: Record<string, string> = {
  ofcom_predicted: 'Ofcom predicted', ofcom_connected_nations: 'Ofcom Connected Nations', no_coverage_record: 'no record', fcc_bdc: 'FCC filings',
  opencellid_sites: 'OpenCellID site distance', opencellid_sites_roaming: 'roaming estimate', arcep_roaming: 'ARCEP (France, roaming)', bnetza_mobilfunk: 'Bundesnetzagentur', synthetic: 'synthetic',
}
const TERRAIN_NAMES: Record<string, string> = { copernicus_glo30: 'Copernicus GLO-30', synthetic_terrain: 'synthetic' }
const PRESET_NAMES: Record<string, string> = { global_view_4g: 'Global View 4G', yellow_train: 'Yellow Train' }
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// ---- numbers ----------------------------------------------------------------------------------------------------
const month = (iso?: string) => (iso ? `${MONTHS[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}` : '')
const day = (iso?: string) => (iso ? `${Number(iso.slice(8, 10))} ${MONTHS[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}` : '')

interface LinkStat {
  p: ProviderMeta
  avail: number; usable: number; median: number; p10: number
  gapKm: number; handovers: number; measured: number | null; fiveG: number | null; scanned: boolean; conf: number
  cls: number[]                     // share of samples per class: strong, usable, poor, outage
  causes: Record<string, number>    // km below 20 Mbps by cause
}

export interface RouteStats {
  stepKm: number
  links: LinkStat[]
  bonded: { median: number; p10: number; usableShare: number; belowKm: number; belowTunnelShare: number; dipKm: number; dipFrom: number; dipWhere: string; cls: number[]; bands: number[] }
  wifi: { excellent: number; good: number }
  perUser: number; users: number; latency: number; loss: number; handovers: number
}

export function routeStats(data: RouteData, sim: SimResult): RouteStats {
  const m = data.meta, n = data.n, stepKm = m.route.sample_spacing_m / 1000
  const cal = m.calibration, fg = cal?.five_g
  const links: LinkStat[] = []
  for (const p of m.providers) {
    if (!linkFitted(m, p)) continue
    const L = sim.links[p.id], b = data.base[p.id]
    const cap = new Float32Array(n), up: number[] = []
    const cls = [0, 0, 0, 0], causes: Record<string, number> = {}
    let avail = 0, usable = 0, ho = 0
    for (let i = 0; i < n; i++) {
      const c = L.avail[i] ? L.cap[i] : 0
      cap[i] = c
      if (L.avail[i]) { avail++; up.push(c) }
      if (c >= USABLE_MBPS) usable++
      cls[capClass(c)]++
      if (c < USABLE_MBPS) {
        const r = causeKey(L.reason[i])
        causes[r] = (causes[r] ?? 0) + stepKm
      }
      if (i > 0 && b.hp[i] > 0 && !(b.hp[i - 1] > 0)) ho++
    }
    const gap = longestRun(n, i => cap[i] < 5)
    const meas = b.meas ? b.meas.reduce((a, v) => a + (Number.isFinite(v) ? 1 : 0), 0) / n : null
    const scanned = p.type === 'cellular' && (fg?.networks?.[p.name] ?? 0) > 0     // a network never seen: its 5G bands were not scanned
    links.push({
      p, avail: avail / n, usable: usable / n, median: quantile(up, 0.5), p10: quantile(cap, 0.1),
      gapKm: gap.len * stepKm, handovers: ho, measured: p.type === 'cellular' ? meas : null,
      fiveG: scanned ? fg?.route?.networks?.[p.name] ?? null : null, scanned,
      conf: b.conf.reduce((a, v) => a + (Number.isFinite(v) ? v : 0), 0) / n, cls: cls.map(c => c / n), causes,
    })
  }
  const bc = new Float32Array(n)
  for (let i = 0; i < n; i++) bc[i] = sim.active[i] ? sim.bonded[i] : 0
  const cls = [0, 0, 0, 0], bands = BANDS.map(() => 0)
  let below = 0, belowTunnel = 0, ex = 0, good = 0
  for (let i = 0; i < n; i++) {
    cls[capClass(bc[i])]++
    bands[BANDS.findIndex(([lo, hi]) => bc[i] >= lo && bc[i] < hi)]++
    if (bc[i] < USABLE_MBPS) { below++; if (data.inTunnel[i]) belowTunnel++ }
    if (sim.wifiClass[i] === 0) ex++; else if (sim.wifiClass[i] === 1) good++
  }
  const dip = longestRun(n, i => bc[i] < USABLE_MBPS)
  const mid = dip.start >= 0 ? dip.start + (dip.len >> 1) : -1
  return {
    stepKm, links,
    bonded: {
      median: quantile(bc, 0.5), p10: quantile(bc, 0.1), usableShare: 1 - below / n, belowKm: below * stepKm, belowTunnelShare: below ? belowTunnel / below : 0,
      dipKm: dip.len * stepKm, dipFrom: dip.start >= 0 ? data.distance[dip.start] / 1000 : 0, dipWhere: mid >= 0 ? placeOf(data, mid) : '',
      cls: cls.map(c => c / n), bands: bands.map(c => c / n),
    },
    wifi: { excellent: ex / n, good: good / n },
    perUser: quantile(sim.perUser, 0.5), users: quantile(sim.activeUsers, 0.5), latency: quantile(sim.lat, 0.5), loss: quantile(sim.loss, 0.5),
    handovers: links.filter(l => l.p.type === 'cellular').reduce((a, l) => a + l.handovers, 0),
  }
}

// ---- along the route --------------------------------------------------------------------------------------------
const W = 1200, X0 = 52, X1 = 1188, Y0 = 18, Y1 = 216

interface AlongBin { from: number; to: number; med: number; min: number; worst: number }

function alongBins(data: RouteData, sim: SimResult): { bins: AlongBin[]; binKm: number } {
  const L = data.meta.length_m / 1000
  const binKm = L <= 600 ? 1 : Math.ceil(L / 600)
  const nb = Math.max(1, Math.ceil(L / binKm)), vals: number[][] = Array.from({ length: nb }, () => []), worst = new Int32Array(nb).fill(-1)
  for (let i = 0; i < data.n; i++) {
    const b = Math.min(nb - 1, Math.floor(data.distance[i] / 1000 / binKm)), v = sim.active[i] ? sim.bonded[i] : 0
    vals[b].push(v)
    if (worst[b] < 0 || v < (sim.active[worst[b]] ? sim.bonded[worst[b]] : 0)) worst[b] = i
  }
  const bins: AlongBin[] = []
  for (let b = 0; b < nb; b++) if (vals[b].length) bins.push({ from: b * binKm, to: Math.min(L, (b + 1) * binKm), med: quantile(vals[b], 0.5), min: Math.min(...vals[b]), worst: worst[b] })
  return { bins, binKm }
}

/** station names under the chart, dropped where they would overlap one already placed (first and last always stay) */
function placeLabels(items: { x: number; text: string }[], charW: number): { x: number; text: string; anchor: string }[] {
  const taken: [number, number][] = [], out: { x: number; text: string; anchor: string }[] = []
  if (!items.length) return out                                 // a route with no passing stations (or no stops) has none to place
  const order = items.length > 1 ? [0, items.length - 1, ...items.map((_, k) => k).slice(1, -1)] : [0]
  for (const k of order) {
    const it = items[k], w = it.text.length * charW
    const anchor = k === 0 && items.length > 1 ? 'start' : k === items.length - 1 && items.length > 1 ? 'end' : 'middle'
    const a = anchor === 'start' ? it.x : anchor === 'end' ? it.x - w : it.x - w / 2
    if (a < X0 - 30 || taken.some(([l, r]) => a < r + 10 && a + w > l - 10)) continue
    taken.push([a, a + w]); out.push({ ...it, anchor })
  }
  return out
}

/** the range band: the 1 km medians with every mobile network weaker and stronger by the model's error */
export interface Band { lo: number[]; hi: number[]; db: number }
const bandOf = (data: RouteData, r: RangeRuns): Band => ({ lo: alongBins(data, r.lo).bins.map(b => b.med), hi: alongBins(data, r.hi).bins.map(b => b.med), db: r.db })

function alongChart(data: RouteData, sim: SimResult, band: Band | null = null): { svg: string; bins: AlongBin[]; ymax: number } {
  const m = data.meta, L = m.length_m / 1000
  const { bins } = alongBins(data, sim)
  const med = Math.max(10, ...bins.map(b => b.med))
  const top = band ? Math.max(med, Math.min(Math.max(...band.hi), med * 1.6)) : med        // room for the band, but the line keeps most of the height
  const step = niceStep(top / 5), ymax = Math.ceil(top / step) * step
  const x = (k: number) => X0 + Math.max(0, Math.min(1, k / L)) * (X1 - X0)
  const y = (v: number) => Y1 - Math.min(Math.max(v, 0), ymax) / ymax * (Y1 - Y0)
  const f = (v: number) => v.toFixed(1)
  let h = ''
  for (const t of m.tunnels) h += `<rect class="st-tun" x="${f(x(t.from_m / 1000))}" y="${Y0}" width="${f(Math.max(1.5, x(t.to_m / 1000) - x(t.from_m / 1000)))}" height="${Y1 - Y0}"></rect>`
  const longest = [...m.tunnels].sort((a, b) => (b.to_m - b.from_m) - (a.to_m - a.from_m))[0]
  if (longest && longest.to_m - longest.from_m >= 1000) {
    const label = `${longest.name} · ${((longest.to_m - longest.from_m) / 1000).toFixed(1)} km`, right = x(longest.to_m / 1000) + 6
    const fits = right + label.length * 6 < X1
    h += `<text class="st-ann" x="${f(fits ? right : x(longest.from_m / 1000) - 6)}" y="${Y0 + 10}" text-anchor="${fits ? 'start' : 'end'}">${esc(label)}</text>`
  }
  for (let v = step; v <= ymax + 1e-9; v += step) h += `<line class="st-grid" x1="${X0}" x2="${X1}" y1="${f(y(v))}" y2="${f(y(v))}"></line>`
  for (let v = 0; v <= ymax + 1e-9; v += step) h += `<text class="st-tick" x="${X0 - 8}" y="${f(y(v) + 4)}" text-anchor="end">${v}</text>`
  h += `<text class="st-tick" x="8" y="11">Mbps</text>`
  if (band && band.lo.length === bins.length) {
    const up = bins.map((b, k) => `${f(x((b.from + b.to) / 2))},${f(y(band.hi[k]))}`), down = bins.map((b, k) => `${f(x((b.from + b.to) / 2))},${f(y(band.lo[k]))}`).reverse()
    h += `<path class="st-band" d="M${up.join(' L')} L${down.join(' L')} Z"></path>`
  }
  const pts = bins.map(b => `${f(x((b.from + b.to) / 2))},${f(y(b.med))}`)
  h += `<path class="st-area" d="M${X0},${Y1} L${pts.join(' L')} L${X1},${Y1} Z"></path><polyline class="st-med" points="${pts.join(' ')}"></polyline>`
  h += `<polyline class="st-min" points="${bins.map(b => `${f(x((b.from + b.to) / 2))},${f(y(b.min))}`).join(' ')}"></polyline>`
  if (ymax >= 2 * USABLE_MBPS) h += `<line class="st-floor" x1="${X0}" x2="${X1}" y1="${f(y(USABLE_MBPS))}" y2="${f(y(USABLE_MBPS))}"></line><text class="st-floor-t" x="${X1 - 2}" y="${f(y(USABLE_MBPS) - 5)}" text-anchor="end">${USABLE_MBPS} Mbps usable floor</text>`
  h += `<line class="st-base" x1="${X0}" x2="${X1}" y1="${Y1}" y2="${Y1}"></line>`
  const stops = m.stations.filter(s => s.stop), passes = m.stations.filter(s => !s.stop)
  for (const s of m.stations) h += `<line class="st-base" x1="${f(x(s.distance_m / 1000))}" x2="${f(x(s.distance_m / 1000))}" y1="${Y1}" y2="${Y1 + (s.stop ? 7 : 4)}"></line>`
  for (const l of placeLabels(stops.map(s => ({ x: x(s.distance_m / 1000), text: s.name })), 6.6)) h += `<text class="st-stn" x="${f(l.x)}" y="238" text-anchor="${l.anchor}">${esc(l.text)}</text>`
  for (const l of placeLabels(passes.map(s => ({ x: x(s.distance_m / 1000), text: s.name })), 6)) h += `<text class="st-pass" x="${f(l.x)}" y="256" text-anchor="${l.anchor === 'middle' ? 'middle' : l.anchor}">${esc(l.text)}</text>`
  h += `<line class="st-cross" id="stCross" x1="0" x2="0" y1="${Y0}" y2="${Y1}" visibility="hidden"></line><circle class="st-dot" id="stDot" r="4.5" cx="0" cy="0" visibility="hidden"></circle>`
  const worst = bins.reduce((a, b) => (b.med < a.med ? b : a), bins[0])
  const label = `Bonded capacity per ${bins.length > 1 ? `${(bins[0].to - bins[0].from).toFixed(0)} km` : 'route'} from ${m.stations[0]?.name ?? 'start'} to ${m.stations[m.stations.length - 1]?.name ?? 'end'}: median ${mbps(quantile(bins.map(b => b.med), 0.5))} Mbps, lowest ${mbps(worst?.med ?? NaN)} Mbps at km ${worst?.from.toFixed(0)}.`
    + (band ? ` Shaded: the range with every mobile network ${band.db} dB weaker or stronger, median ${mbps(quantile(band.lo, 0.5))} to ${mbps(quantile(band.hi, 0.5))} Mbps.` : '')
  return { svg: `<svg class="st-svg" viewBox="0 0 ${W} 266" data-ymax="${ymax}" role="img" aria-label="${esc(label)}">${h}</svg>`, bins, ymax }
}

// ---- heat map ---------------------------------------------------------------------------------------------------
function heatMap(data: RouteData, sim: SimResult, stats: RouteStats): string {
  const m = data.meta, L = m.length_m / 1000
  let binKm = 1
  for (const s of [1, 2, 5, 10, 20, 25, 50, 100, 200, 500]) { binKm = s; if (L / s <= 60) break }
  const nb = Math.max(1, Math.ceil(L / binKm)), span = nb * binKm
  const at = (k: number) => `${(k / span * 100).toFixed(2)}%`
  let head = ''
  for (const t of m.tunnels) head += `<span class="st-hm-tun" style="left:${at(t.from_m / 1000)};width:max(2px,${((t.to_m - t.from_m) / 1000 / span * 100).toFixed(2)}%)" title="${esc(t.name)}"></span>`
  let lastPct = -10
  const stops = m.stations.filter(s => s.stop)
  stops.forEach((s, k) => {                                   // first and last always; the rest where they clear both
    const p = s.distance_m / 1000 / span * 100, last = k === stops.length - 1
    if (k > 0 && !last && (p - lastPct < 5 || 100 - p < 6)) return
    const code = (s.crs && s.crs.length <= 5 ? s.crs : s.name.slice(0, 3)).toUpperCase()
    head += `<span class="st-hm-stn" style="${k === 0 ? 'left:0' : last ? 'right:0' : `left:${p.toFixed(2)}%;transform:translateX(-50%)`}" title="${esc(s.name)}">${esc(code)}</span>`
    lastPct = p
  })
  let rows = '', lowest: string[] = []
  for (const l of stats.links) {
    const L2 = sim.links[l.p.id], vals: number[][] = Array.from({ length: nb }, () => [])
    for (let i = 0; i < data.n; i++) vals[Math.min(nb - 1, Math.floor(data.distance[i] / 1000 / binKm))].push(L2.avail[i] ? L2.cap[i] : 0)
    const med = vals.map(v => (v.length ? quantile(v, 0.5) : NaN))
    let worst = 0
    med.forEach((v, b) => { if (v < med[worst]) worst = b })
    lowest.push(`${l.p.name} ${mbps(med[worst])} Mbps at km ${worst * binKm}–${Math.min(L, (worst + 1) * binKm).toFixed(0)}`)
    const cells = med.map((v, b) => {
      const q = Number.isFinite(v) ? HEAT_EDGES.filter(e => v >= e).length : -1
      const tip = `${l.p.name} · km ${b * binKm}–${Math.min(L, (b + 1) * binKm).toFixed(0)} · ${Number.isFinite(v) ? `${mbps(v)} Mbps median` : 'no samples'}`
      return `<i class="${q < 0 ? 'st-hm-none' : `st-q${q}`}" title="${esc(tip)}"></i>`
    }).join('')
    rows += `<div class="st-hm-name"><i class="st-sw" style="background:${netVar(l.p.id)}"></i>${esc(l.p.name)}</div><div class="st-hm-cells" style="grid-template-columns:repeat(${nb},minmax(0,1fr))">${cells}</div>`
  }
  const tstep = niceStep(L / 4), ticks = [0]
  for (let v = tstep; v < L * 0.92; v += tstep) ticks.push(v)
  const axis = ticks.map((v, k) => `<span style="left:${at(v)}">${v}${k === 0 ? ' km' : ''}</span>`).join('') + `<span style="right:0">${L.toFixed(0)}</span>`
  const legend = HEAT_EDGES.map((_, k) => `<i class="st-q${k}"></i>`).join('') + `<i class="st-q${HEAT_EDGES.length}"></i>`
  return `<div class="st-card-h"><div><h2 class="st-h2" id="stHeatH" tabindex="-1">Capacity by link, every ${binKm} km</h2><p class="st-note">Median Mbps in each ${binKm} km stretch. The 0 end of the scale is where a link drops out.</p></div>
    <div class="st-legend st-ramp" aria-hidden="true"><span>0</span><span class="st-ramp-sw">${legend}</span><span>${HEAT_EDGES[HEAT_EDGES.length - 1]}+ Mbps</span></div></div>
    <div class="st-scroll"><div class="st-hm" role="img" aria-labelledby="stHeatH" aria-describedby="stHeatD">
      <div></div><div class="st-hm-axis st-hm-top">${head}</div>${rows || '<div></div><p class="st-note">No links fitted.</p>'}<div></div><div class="st-hm-axis">${axis}</div></div></div>
    <p class="sr" id="stHeatD">Lowest stretch per link: ${esc(lowest.join('; '))}.</p>`
}

// ---- smaller pieces ---------------------------------------------------------------------------------------------
function classBar(name: string, cls: number[], bold = false): string {
  const segs = cls.map((v, k) => (v >= 0.0005 ? `<i class="st-c${k}" style="flex:${(v * 1000).toFixed(2)} 1 0" title="${CLASS_NAMES[k]} ${pct(v)}"></i>` : '')).join('')
  const label = `${name}: ${cls.map((v, k) => `${CLASS_NAMES[k]} ${pct(v)}`).join(', ')}`
  return `<div class="st-qrow"><span class="${bold ? 'st-strong' : ''}">${esc(name)}</span><div class="st-qbar" role="img" aria-label="${esc(label)}">${segs}</div><span class="st-num">${pct(cls[0])}</span></div>`
}

function histogram(stats: RouteStats): string {
  const top = Math.max(...stats.bonded.bands, 1e-9)
  const cols = stats.bonded.bands.map((v, k) => `<div class="st-hcol"><span class="st-num${v === top ? ' st-strong' : ''}">${pct(v)}</span><i class="st-c${k >= 3 ? 0 : 3 - k}" style="height:${v > 0 ? `max(2px, ${(v / top * 100).toFixed(1)}%)` : '0'}"></i></div>`).join('')
  const label = `Share of the journey by bonded capacity: ${BANDS.map(([, , n], k) => `${n} Mbps ${pct(stats.bonded.bands[k])}`).join(', ')}.`
  return `<div class="st-hist" role="img" aria-label="${esc(label)}">${cols}</div><div class="st-hist-x" aria-hidden="true">${BANDS.map(b => `<span>${b[2]}</span>`).join('')}</div>`
}

function linkTable(stats: RouteStats): string {
  const head = ['Link', 'Available', `≥ ${USABLE_MBPS} Mbps`, 'Median Mbps', '10th pct', 'Longest gap', 'Handovers', 'Measured', '5G seen', 'Confidence']
  const rows = stats.links.map(l => `<tr><th scope="row"><span class="st-lname"><i class="st-sw" style="background:${netVar(l.p.id)}"></i>${esc(l.p.name)}</span></th>`
    + `<td>${pct(l.avail)}</td><td>${pct(l.usable)}</td><td class="st-strong">${mbps(l.median)}</td><td>${mbps(l.p10)}</td><td>${km(l.gapKm)} km</td><td>${l.handovers}</td>`
    + `<td class="${!l.measured ? 'st-dim' : ''}">${!l.measured ? 'none' : pct(l.measured)}</td>`
    + `<td class="${l.fiveG == null ? 'st-dim' : ''}" ${l.p.type === 'cellular' && !l.scanned ? 'title="Its 5G bands were not scanned"' : ''}>${l.fiveG == null ? '–' : pct(l.fiveG)}</td>`
    + `<td class="${l.conf < 0.4 ? 'st-warn' : ''}">${l.conf.toFixed(2)}</td></tr>`).join('')
  return `<div class="st-scroll st-tbox"><table class="st-table"><thead><tr>${head.map((h, k) => `<th scope="col"${k === 0 ? ' class="st-l"' : ''}>${h}</th>`).join('')}</tr></thead><tbody>${rows || `<tr><td colspan="${head.length}" class="st-l">No links fitted.</td></tr>`}</tbody></table></div>`
}

function causeTable(stats: RouteStats): string {
  const used = CAUSES.filter(([k]) => stats.links.some(l => (l.causes[k] ?? 0) > 0))
  if (!used.length) return `<p class="st-note">No fitted link falls below ${USABLE_MBPS} Mbps on this route.</p>`
  const total = (l: LinkStat) => used.reduce((a, [k]) => a + (l.causes[k] ?? 0), 0)
  const top = Math.max(...stats.links.map(total), 1e-9)
  const rows = stats.links.map(l => `<tr><th scope="row">${esc(l.p.name)}</th>${used.map(([k]) => (l.causes[k] ? `<td>${l.causes[k].toFixed(2)}</td>` : '<td class="st-dim">–</td>')).join('')}`
    + `<td class="st-l">${total(l) > 0 ? `<span class="st-tot"><i style="width:${(total(l) / top * 60).toFixed(1)}%"></i><span class="st-num">${total(l).toFixed(2)}</span></span>` : '<span class="st-dim">–</span>'}</td></tr>`).join('')
  return `<div class="st-scroll st-tbox"><table class="st-table st-ctable"><thead><tr><th scope="col" class="st-l">Link</th>${used.map(([, n]) => `<th scope="col">${n}</th>`).join('')}<th scope="col" class="st-l">Total km</th></tr></thead><tbody>${rows}</tbody></table></div>`
}

function sources(data: RouteData): string {
  const m = data.meta, kv: [string, string][] = []
  const straight = m.geometry_straight_legs ?? []
  const file = String(m.provenance?.route?.source ?? '').replace(/^file:/, '')
  const track = m.geometry_source === 'osm' ? 'OpenStreetMap rail network' : m.geometry_source === 'file' ? `Route file${file ? ` <span class="st-mono">${esc(file)}</span>` : ''}`
    : m.geometry_source === 'ntad' ? 'US DOT NTAD line (generalised)' : 'Synthetic spline through the stations'
  kv.push(['Track', `${track} · ${straight.length ? `${straight.length} leg${straight.length > 1 ? 's' : ''} drawn straight (${esc(straight.join(', '))})` : 'no straight-line legs'}`])
  kv.push(['Terrain', `${esc(TERRAIN_NAMES[m.terrain_source] ?? m.terrain_source)}${m.lidar_share != null && (m.lidar_share > 0 || isGB(m)) && m.terrain_source !== 'synthetic_terrain' ? ` · open LiDAR near <span class="st-num">${pct(m.lidar_share, 0)}</span> of the track` : ''}`])
  const share = m.coverage_share ?? Object.fromEntries(m.coverage_sources.map(s => [s, 1 / Math.max(1, m.coverage_sources.length)]))
  const live = liveCoverageShare(m), parts = Object.entries(share).sort((a, b) => b[1] - a[1])
  kv.push(['Coverage', `<span class="st-cov" role="img" aria-label="${esc(`Live coverage source on ${pct(live)} of the route`)}"><i style="flex:${(live * 1000).toFixed(0)} 1 0"></i><i style="flex:${((1 - live) * 1000).toFixed(0)} 1 0"></i></span>`
    + `${parts.map(([k, v]) => `${esc(SOURCE_NAMES[k] ?? k.replace(/_/g, ' '))} <span class="st-num">${pct(v)}</span>`).join(' · ')}${live < LIVE_COVERAGE_MIN ? ' · <b>partly a stand-in</b>' : ''}`])
  const mc = m.measured_corrections
  if (mc) kv.push(['Measured fixes', `<span class="st-num">${pct(mc.share)}</span> of samples · ${mc.sources.map(s => `${esc(PRESET_NAMES[s.preset] ?? s.preset)}${s.from ? ` (${day(s.from)}–${day(s.to)})` : ''}${s.weight < 1 ? `, weight ${s.weight}` : ''}`).join(' · ') || 'scanner logs'}`])
  kv.push(['Cell sites', `${m.cell_source === 'opencellid' ? 'OpenCellID' : esc(m.cell_source)}, <span class="st-num">${data.cells.length.toLocaleString()}</span> cells${m.fitted_masts?.masts ? ` · <span class="st-num">${m.fitted_masts.masts}</span> fitted masts serve <span class="st-num">${pct(m.fitted_masts.serving_share)}</span>` : ''}`])
  const cal = m.calibration
  kv.push(['Calibration', cal ? `${cal.scope === 'national' ? `National, ${cal.routes ?? '?'} routes` : 'This route\'s own measurements'}${cal.fitted_on ? `, fitted ${day(cal.fitted_on)}` : ''}` : 'None yet'])
  const tt = m.timetable
  kv.push(['Timetable', `${tt?.source === 'network_rail' ? 'Network Rail' : tt?.source === 'gtfs' ? 'Operator GTFS' : 'Route file'}${tt?.train ? ` train ${esc(tt.train)}` : ''} · <span class="st-num">${esc(m.departure)}</span> from ${esc(m.stations[0]?.name ?? '')}`])
  kv.push(['Model', `<span class="st-num">${esc(m.model_version)}</span> · <span class="st-num">${m.n_samples.toLocaleString()}</span> samples at ${m.route.sample_spacing_m} m`])
  return `<dl class="st-kv">${kv.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>`
}

function dumbbell(label: string, before: number, after: number, lo: number, hi: number, fmt: (v: number) => string, unit: string): string {
  const p = (v: number) => Math.max(0, Math.min(100, (v - lo) / (hi - lo) * 100))
  const a = p(before), b = p(after)
  return `<div class="st-db" role="img" aria-label="${esc(`${label}: ${fmt(before)} ${unit} uncalibrated, ${fmt(after)} ${unit} calibrated`)}">
    <div class="st-db-h"><span>${label}</span><span class="st-num">${fmt(before)} → <b>${fmt(after)} ${unit}</b></span></div>
    <div class="st-db-track"><i class="st-db-span" style="left:${Math.min(a, b).toFixed(1)}%;width:${Math.abs(a - b).toFixed(1)}%"></i><i class="st-db-before" style="left:${a.toFixed(1)}%"></i><i class="st-db-after" style="left:${b.toFixed(1)}%"></i></div>
    <div class="st-db-x"><span>${fmt(lo)}</span><span>${fmt(hi)} ${unit}</span></div></div>`
}

function barList(rows: [string, number, string][], max: number, fmt: (v: number) => string): string {
  return `<div class="st-bars">${rows.map(([name, v, color]) => `<span>${esc(name)}</span><i style="width:${(v / max * 100).toFixed(1)}%;background:${color}"></i><span class="st-num">${fmt(v)} dB</span>`).join('')}</div>`
}

function accuracy(m: Meta): string {
  const cal: CalibrationMeta | null | undefined = m.calibration
  if (!cal?.overall?.points) return `<p class="st-note">No field measurements calibrate this route's networks yet, so there is no accuracy figure for it. The Sources tab says what its coverage rests on.</p>`
  const b = cal.overall_before, a = cal.overall
  const blocks: string[] = []
  if (b?.points && a.mae_db != null && b.mae_db != null) {
    const dbs: string[] = []
    const f1 = (v: number) => v.toFixed(1)
    dbs.push(dumbbell('Mean abs. error', b.mae_db, a.mae_db, 0, Math.max(20, Math.ceil(Math.max(b.mae_db, a.mae_db) / 5) * 5), f1, 'dB'))
    if (a.bias_db != null && b.bias_db != null) dbs.push(dumbbell('Bias', b.bias_db, a.bias_db, Math.min(-15, Math.floor(Math.min(a.bias_db, b.bias_db))), Math.max(0, Math.ceil(Math.max(a.bias_db, b.bias_db))), f1, 'dB'))
    if (a.within_6db != null && b.within_6db != null) dbs.push(dumbbell('Within ±6 dB', b.within_6db * 100, a.within_6db * 100, 0, Math.max(60, Math.ceil(Math.max(a.within_6db, b.within_6db) * 10) * 10), f1, '%'))
    if (a.usable_agreement != null && b.usable_agreement != null) dbs.push(dumbbell('Usable / not usable agrees', b.usable_agreement * 100, a.usable_agreement * 100, Math.min(90, Math.floor(Math.min(a.usable_agreement, b.usable_agreement) * 20) * 5), 100, f1, '%'))
    blocks.push(`<div class="st-acc"><div><p class="lbl">Before → after calibration</p><p class="st-note">${esc(cal.source?.split(' (')[0] ?? 'Measurements')} test set${cal.test_period ? `, ${month(cal.test_period.from)}–${month(cal.test_period.to)}` : ''} · <span class="st-num">${a.points.toLocaleString()}</span> points</p></div>
      <div class="st-legend"><span><i class="st-key st-key-before"></i>Uncalibrated</span><span><i class="st-key st-key-after"></i>Calibrated</span></div>${dbs.join('')}</div>`)
  }
  const cc = cal.current_check, byNet = cc?.networks ?? cal.networks
  if (byNet && Object.values(byNet).some(v => v.mae_db != null)) {
    const rows = Object.entries(byNet).filter(([, v]) => v.mae_db != null).sort((x, y) => x[1].mae_db! - y[1].mae_db!)
      .map(([name, v]) => [name, v.mae_db!, netVar(m.providers.find(p => p.name === name)?.id ?? name.toLowerCase())] as [string, number, string])
    const max = Math.max(...rows.map(r => r[1])) * 1.15
    let box = ''
    const wc = cc?.with_measured_corrections?.overall
    if (cc?.overall?.mae_db != null) box = `<div class="st-box"><div><span>Mean abs. error, all networks</span><span class="st-num">${cc.overall.mae_db.toFixed(1)} dB</span></div>`
      + (wc?.mae_db != null ? `<div><span>… with measured corrections</span><span class="st-num st-good">${wc.mae_db.toFixed(1)} dB</span></div>` : '')
      + (wc?.within_6db != null ? `<div><span>Within ±6 dB, corrected</span><span class="st-num">${pct(wc.within_6db)}</span></div>` : '') + '</div>'
    const src = cc?.networks ? `${esc(cc.source?.split(' (')[0] ?? 'Later measurements')}${cc.test_period ? `, ${month(cc.test_period.from)}–${month(cc.test_period.to)}` : ''}${cc.overall?.points ? ` · <span class="st-num">${cc.overall.points.toLocaleString()}</span> points` : ''}` : 'Held-out test set'
    blocks.push(`<div class="st-acc"><div><p class="lbl">Error by network${cc?.networks ? ', latest check' : ''}</p><p class="st-note">${src}</p></div>${barList(rows, max, v => v.toFixed(1))}${box}</div>`)
  }
  const st = cal.settings
  const order = st ? ['open', 'cutting', 'tunnel'].filter(k => st[k]?.mae_db != null) : []
  if (st && order.length) {
    const name = (k: string) => k[0].toUpperCase() + k.slice(1)
    const rows = order.map(k => [name(k), st[k].mae_db!, k === 'tunnel' ? 'var(--ink)' : 'var(--muted)'] as [string, number, string])
    const max = Math.max(...rows.map(r => r[1])) * 1.1
    const agree = (k: string, label: string) => (st[k]?.usable_agreement != null ? `<div><span>${label}</span><span class="st-num${(st[k] as Accuracy).usable_agreement! < 0.8 ? ' st-bad' : ''}">${pct(st[k].usable_agreement!)}</span></div>` : '')
    blocks.push(`<div class="st-acc"><div><p class="lbl">Error by setting</p><p class="st-note">${esc(cal.source?.split(' (')[0] ?? 'Measurements')} test set</p></div>${barList(rows, max, v => v.toFixed(1))}
      <div class="st-box">${agree('open', 'Usable call right, open line')}${agree('cutting', '… in cuttings')}${agree('tunnel', '… in tunnels')}</div></div>`)
  }
  return `<div class="st-acc-grid">${blocks.join('')}</div>`
}

/** the page's sections, for the row of jump buttons under the headline figures */
const JUMP: [string, string][] = [['stAlongH', 'Along the route'], ['stUseH', 'Good for'], ['stLegsH', 'Station to station'], ['stHeatH', 'Heat map'], ['stMixH', 'Which networks'], ['stQH', 'Quality'], ['stLinkH', 'Link by link'], ['stWhyH', 'Causes'], ['stSrcH', 'Sources'], ['stRangeH', 'Range'], ['stFieldH', 'Field tests'], ['stAccH', 'Accuracy']]

// ---- the page ---------------------------------------------------------------------------------------------------
function kpi(label: string, value: string, unit: string, sub: string): string {
  return `<div class="st-kpi"><span class="lbl">${label}</span><b>${value}<u>${unit}</u></b><small>${sub}</small></div>`
}

function render(store: Store, hooks: StatsHooks): { bins: AlongBin[]; band: Band | null } {
  const { data, sim, scenario } = store.state, m = data.meta
  const s = routeStats(data, sim)
  const first = m.stations[0], last = m.stations[m.stations.length - 1]
  const mins = Math.round(m.duration_s / 60), calls = m.stations.filter(x => x.stop).length
  const sub = `${esc(first?.name ?? m.route.origin_crs)} → ${esc(last?.name ?? m.route.destination_crs)} · <span class="st-num">${(m.length_m / 1000).toFixed(1)} km</span> · <span class="st-num">${Math.floor(mins / 60)} h ${mins % 60} min</span>`
    + `${m.route.direction ? ` · ${esc(m.route.direction)}` : ''} <span class="st-num">${esc(m.departure)}</span> · ${calls} calling points · model <span class="st-num">${esc(m.model_version)}</span>`
  const ant = ANTENNAS.map(([v, label]) => `<button type="button" data-vehicle="${v}" class="${scenario.vehicle === v ? 'on' : ''}" aria-pressed="${scenario.vehicle === v}">${label}</button>`).join('')
  const chips = m.providers.map(p => { const on = linkFitted(m, p); return `<button type="button" class="st-chip" data-link="${esc(p.id)}" aria-pressed="${on}"><i class="st-sw" style="background:${netVar(p.id)}"></i>${esc(p.name)}</button>` }).join('')
  const b = s.bonded
  const belowSub = b.belowKm === 0 ? `never under ${USABLE_MBPS} Mbps` : `${km(b.belowKm)} km below${b.belowTunnelShare >= 0.999 ? ', all in tunnels' : b.belowTunnelShare > 0.5 ? ', mostly in tunnels' : ''}`
  const kpis = [
    kpi('Bonded capacity, median', mbps(b.median), 'Mbps', `10th percentile <span class="st-num">${mbps(b.p10)} Mbps</span>`),
    kpi(`Journey at ≥ ${USABLE_MBPS} Mbps`, (b.usableShare * 100).toFixed(1), '%', belowSub),
    kpi('Longest dip', b.dipKm ? km(b.dipKm) : '0', 'km', b.dipKm ? `under ${USABLE_MBPS} Mbps from km <span class="st-num">${b.dipFrom.toFixed(1)}</span>${b.dipWhere ? `, ${esc(b.dipWhere)}` : ''}` : `no stretch under ${USABLE_MBPS} Mbps`),
    kpi('Wi-Fi good or better', ((s.wifi.excellent + s.wifi.good) * 100).toFixed(1), '%', `excellent ${pct(s.wifi.excellent)} · good ${pct(s.wifi.good)}`),
    kpi('Per passenger', mbps(s.perUser), 'Mbps', `median, ${Number.isFinite(s.users) ? Math.round(s.users) : '–'} active users`),
    kpi('Latency, median', Number.isFinite(s.latency) ? s.latency.toFixed(0) : '–', 'ms', `packet loss <span class="st-num">${Number.isFinite(s.loss) ? s.loss.toFixed(2) : '–'} %</span> · ${s.handovers} handovers`),
  ]
  const runs = cachedRange(sim), band = runs ? bandOf(data, runs) : null       // worked out before for this simulation: drawn at once
  const chart = alongChart(data, sim, band)
  const mixes = cachedMixes(data, scenario), rd = rangeDb(m)
  const h2 = (id: string, text: string) => `<h2 class="st-h2" id="${id}" tabindex="-1">${text}</h2>`
  const html = `<div class="st-wrap">
  <header class="st-head">
    <div class="st-title"><p class="lbl">Route statistics</p><h1 id="statsTitle" tabindex="-1">${esc(m.route.name)}</h1><p class="st-sub">${sub}</p></div>
    <div class="st-controls">
      <div class="st-ctl"><span class="lbl" id="stAntL">Antenna</span><div class="seg st-seg" role="group" aria-labelledby="stAntL">${ant}</div></div>
      <div class="st-ctl"><span class="lbl" id="stLinkL">Links</span><div class="st-chips" role="group" aria-labelledby="stLinkL">${chips}</div></div>
    </div>
  </header>
  <section class="st-kpis" aria-label="Headline figures">${kpis.join('')}</section>
  <nav class="st-jump" aria-label="Sections">${JUMP.map(([id, n]) => `<button type="button" data-jump="${id}">${n}</button>`).join('')}</nav>
  <section class="st-card" aria-labelledby="stAlongH">
    <div class="st-card-h"><div>${h2('stAlongH', 'Bonded capacity along the route')}<p class="st-note">Every fitted link bonded, per ${chart.bins.length > 1 ? (chart.bins[0].to - chart.bins[0].from).toFixed(0) : ''} km. Hover or use the arrow keys for the links in use.</p></div>
      <div class="st-legend"><span><i class="st-key st-key-area"></i>Median</span><span><i class="st-key st-key-min"></i>Minimum</span><span id="stBandKey"${band ? '' : ' hidden'}><i class="st-key st-key-band"></i>Range ±${rd.db} dB</span><span><i class="st-key st-key-tun"></i>Tunnel</span></div></div>
    <div class="st-scroll"><div class="st-chart" id="stChart" tabindex="0" aria-describedby="stChartHelp">${chart.svg}<div class="st-tip" id="stTip" hidden></div></div></div>
    <p class="sr" id="stChartHelp">Left and right arrow keys step along the route; shift steps ten at a time.</p>
  </section>
  <section class="st-card" aria-labelledby="stUseH">
    <div class="st-card-h"><div>${h2('stUseH', 'What the connection is good for')}<p class="st-note">Share of the journey's time each activity works for one passenger on the train's Wi-Fi, needing at least the speed and at most the latency and loss shown. ${esc(wifiNote(m, sim))}</p></div>${statusLegend()}</div>
    <div class="st-body" id="stUseBody">${readinessBody(data, sim)}</div>
    ${thresholdForm()}
  </section>
  <section class="st-card" aria-labelledby="stLegsH">
    <div class="st-card-h"><div>${h2('stLegsH', 'Station to station')}<p class="st-note">Each leg between calling points, by journey time: what a passenger boarding there gets until the next stop.</p></div>${legPicker()}</div>
    <div class="st-body" id="stLegsBody">${legsBody(data, sim)}</div>
  </section>
  <section class="st-card" aria-labelledby="stHeatH">${heatMap(data, sim, s)}</section>
  <section class="st-card" aria-labelledby="stMixH">
    <div>${h2('stMixH', 'Which networks to fit')}<p class="st-note">Every mix of this route's links run through the same model, with the antenna and scenario above, to show what each extra modem or terminal is worth.</p></div>
    <div class="st-body" id="stMixBody" aria-busy="${mixes ? 'false' : 'true'}">${mixes ? mixBody(data, summarise(data, sim), mixes) : `<p class="st-note st-wait">Working out ${mixCount(m)} mixes…</p>`}</div>
  </section>
  <div class="st-two">
    <section class="st-card" aria-labelledby="stQH">
      <div>${h2('stQH', 'Share of the journey by link quality')}<p class="st-note">Capacity class at every ${m.route.sample_spacing_m} m sample. The figure on the right is the strong share.</p></div>
      <div class="st-legend">${CLASS_LABELS.map((l, k) => `<span><i class="st-key st-c${k}"></i>${l}</span>`).join('')}</div>
      <div class="st-qrows">${classBar('Bonded', b.cls, true)}${s.links.map(l => classBar(l.p.name, l.cls)).join('')}</div>
    </section>
    <section class="st-card" aria-labelledby="stHistH">
      <div>${h2('stHistH', 'How much bandwidth, how often')}<p class="st-note">Share of the journey in each bonded-capacity band, Mbps.</p></div>
      ${histogram(s)}
    </section>
  </div>
  <section class="st-card" aria-labelledby="stLinkH">
    <div>${h2('stLinkH', 'Link by link')}<p class="st-note">Gap = longest run under 5 Mbps. Measured = share of samples corrected by drive data. 5G seen = share of measured points with usable 5G, where its bands were scanned.</p></div>
    ${linkTable(s)}
  </section>
  <div class="st-two">
    <section class="st-card" aria-labelledby="stWhyH">
      <div>${h2('stWhyH', `Why links fall below ${USABLE_MBPS} Mbps`)}<p class="st-note">Kilometres lost to each cause.</p></div>
      ${causeTable(s)}
    </section>
    <section class="st-card" aria-labelledby="stSrcH">
      <div>${h2('stSrcH', 'Where these numbers come from')}<p class="st-note">The inputs behind this route, and how much of it rests on real measurements.</p></div>
      ${sources(data)}
    </section>
  </div>
  <section class="st-card" aria-labelledby="stRangeH">
    <div>${h2('stRangeH', 'How much could these figures move?')}<p class="st-note">${rangeNote(m, rd.db, rd.measured)}</p></div>
    <div class="st-body" id="stRangeBody" aria-busy="${runs ? 'false' : 'true'}">${runs ? rangeBody(data, sim, runs) : '<p class="st-note st-wait">Working out the range…</p>'}</div>
  </section>
  <section class="st-card" aria-labelledby="stFieldH">
    <div>${h2('stFieldH', 'Field tests: measured against the model')}<p class="st-note">Speed tests sent from phones with the field test page, on this line, next to what the model predicts for the same network, antenna and place; and where tests would help the model most.</p></div>
    <div class="st-body" id="stFieldBody">${hooks.field.section()}</div>
  </section>
  <section class="st-card" aria-labelledby="stAccH">
    <div>${h2('stAccH', 'How accurate is the model?')}<p class="st-note">Predicted signal checked against drive measurements the model never saw.</p></div>
    ${accuracy(m)}
  </section>
  <p class="st-foot">Model predictions, not measurements. Scenario: ${esc(hooks.describe())}.</p>
</div>`
  const view = document.getElementById('statsView')!
  const scroll = view.scrollTop, a = document.activeElement as HTMLElement | null
  // the control that had the keyboard keeps it once the page is redrawn (a mix just fitted: its section's heading)
  const key = a && view.contains(a)
    ? (a.dataset.vehicle ? `[data-vehicle="${a.dataset.vehicle}"]` : a.dataset.link ? `[data-link="${CSS.escape(a.dataset.link)}"]` : a.dataset.mix ? '#stMixH'
      : a.dataset.jump ? `[data-jump="${a.dataset.jump}"]` : a instanceof HTMLInputElement && a.name ? `input[name="${CSS.escape(a.name)}"]` : a.id ? `#${CSS.escape(a.id)}` : null)
    : null
  const opened = [...view.querySelectorAll<HTMLDetailsElement>('details[id]')].filter(d => d.open).map(d => d.id)
  view.innerHTML = html
  for (const id of opened) { const d = document.getElementById(id) as HTMLDetailsElement | null; if (d) d.open = true }
  view.scrollTop = scroll
  if (key) (view.querySelector(key) as HTMLElement | null)?.focus({ preventScroll: true })
  return { bins: chart.bins, band }
}

export function initStats(store: Store, hooks: StatsHooks) {
  const view = document.getElementById('statsView')!
  const app = document.getElementById('app')!
  const buttons = [...document.querySelectorAll<HTMLButtonElement>('#viewSwitch button')]
  const covered = () => [...app.querySelectorAll<HTMLElement>('.iconrail, .panelhost, .stage, .inspector, .dock')]
  let open = false, dirty = true, queued = false, bins: AlongBin[] = [], band: Band | null = null, at = -1, gen = 0

  const draw = () => { queued = false; if (!open) { dirty = true; return } dirty = false; ({ bins, band } = render(store, hooks)); at = -1; void extras(++gen) }
  const schedule = () => { if (queued) return; queued = true; requestAnimationFrame(draw) }

  // the range and the network mixes re-run the model: after the page has drawn, a run at a time, dropped if the
  // simulation changes or the page closes first (what is done stays cached)
  const applyRange = (r: RangeRuns) => {
    const { data, sim } = store.state
    band = bandOf(data, r)
    const svg = document.querySelector('#stChart svg')
    if (svg) svg.outerHTML = alongChart(data, sim, band).svg
    const key = document.getElementById('stBandKey'); if (key) key.hidden = false
    const body = document.getElementById('stRangeBody')
    if (body) { body.innerHTML = rangeBody(data, sim, r); body.setAttribute('aria-busy', 'false') }
    if (at >= 0 && !(document.getElementById('stTip')?.hidden ?? true)) show(at)
  }
  async function extras(g: number) {
    const { data, sim, scenario } = store.state
    const alive = () => open && g === gen && store.state.sim === sim
    if (!cachedRange(sim)) {
      const r = await runRange(data, sim, scenario, alive)
      if (!r || !alive()) return
      applyRange(r)
    }
    if (!cachedMixes(data, scenario)) {
      const res = await runMixes(data, scenario, alive, (done, total) => {
        const w = document.querySelector('#stMixBody .st-wait'); if (w) w.textContent = `Working out ${total} mixes… ${done} done`
      })
      if (!res || !alive()) return
      const body = document.getElementById('stMixBody')
      if (body) { body.innerHTML = mixBody(data, summarise(data, sim), res); body.setAttribute('aria-busy', 'false') }
    }
  }
  /** the parts that hang on the thresholds or the leg picker, redrawn without touching the form */
  const refresh = () => {
    const { data, sim } = store.state
    const use = document.getElementById('stUseBody'); if (use) use.innerHTML = readinessBody(data, sim)
    const legs = document.getElementById('stLegsBody'); if (legs) legs.innerHTML = legsBody(data, sim)
    const r = cachedRange(sim), rg = document.getElementById('stRangeBody'); if (r && rg) rg.innerHTML = rangeBody(data, sim, r)
    const sum = document.querySelector('#stTh summary'); if (sum) sum.innerHTML = `Change what counts as working${isDefault() ? '' : ' <span class="st-tag">changed</span>'}`
  }
  let refreshQueued = false
  const queueRefresh = () => { if (refreshQueued) return; refreshQueued = true; requestAnimationFrame(() => { refreshQueued = false; refresh() }) }

  const set = (on: boolean, focus = false) => {
    if (on === open) return
    open = on
    view.hidden = !on
    app.dataset.view = on ? 'stats' : 'map'
    for (const el of covered()) el.inert = on
    for (const b of buttons) { const pressed = (b.dataset.view === 'stats') === on; b.classList.toggle('on', pressed); b.setAttribute('aria-pressed', String(pressed)) }
    const u = new URL(location.href)
    if (on) u.searchParams.set('view', 'stats'); else u.searchParams.delete('view')
    history.replaceState(null, '', u)
    if (on) { if (dirty) draw(); else void extras(++gen) }       // finish what an earlier visit left half done
    else gen++
    if (on && focus) (document.getElementById('statsTitle') as HTMLElement | null)?.focus({ preventScroll: true })
    hooks.onToggle(on)
  }
  for (const b of buttons) b.addEventListener('click', () => set(b.dataset.view === 'stats', true))
  store.on((_, changed) => { if (changed.has('sim') || changed.has('data')) { dirty = true; if (open) schedule() } })
  hooks.field.onChange(() => { const b = document.getElementById('stFieldBody'); if (open && b) b.innerHTML = hooks.field.section() })

  view.addEventListener('click', e => {
    const t = (e.target as HTMLElement).closest('button')
    if (!t) return
    if (t.dataset.vehicle && t.dataset.vehicle !== store.state.scenario.vehicle) hooks.setVehicle(t.dataset.vehicle as Vehicle)
    if (t.dataset.link) hooks.setLinkFitted(t.dataset.link, t.getAttribute('aria-pressed') !== 'true')
    if (t.dataset.mix) {
      const ids = new Set(t.dataset.mix.split(','))
      hooks.setLinks(Object.fromEntries(store.state.data.meta.providers.map(p => [p.id, ids.has(p.id)])))
    }
    if (t.dataset.jump) {
      const h = document.getElementById(t.dataset.jump), reduce = matchMedia('(prefers-reduced-motion: reduce)').matches
      h?.closest('section')?.scrollIntoView({ block: 'start', behavior: reduce ? 'auto' : 'smooth' })
      h?.focus({ preventScroll: true })
    }
    if (t.id === 'stThReset') {
      resetThresholds()
      const d = document.getElementById('stTh') as HTMLDetailsElement | null
      if (d) { d.outerHTML = thresholdForm(); (document.getElementById('stTh') as HTMLDetailsElement).open = true }
      refresh()
      ;(document.getElementById('stThReset') as HTMLElement | null)?.focus()
    }
  })
  view.addEventListener('input', e => {
    const t = e.target as HTMLInputElement
    if (t.matches('#stTh input[name]') && setThreshold(t.name, t.value)) queueRefresh()
  })
  view.addEventListener('change', e => {
    const t = e.target as HTMLSelectElement
    if (t.id === 'stLegAct') { setLegActivity(t.value); const legs = document.getElementById('stLegsBody'); if (legs) legs.innerHTML = legsBody(store.state.data, store.state.sim) }
  })

  // crosshair + tooltip on the along-route chart, by pointer or by the arrow keys
  const show = (k: number) => {
    const chart = document.getElementById('stChart'), tip = document.getElementById('stTip'), svg = chart?.querySelector('svg')
    if (!chart || !tip || !svg || !bins.length) return
    k = Math.max(0, Math.min(bins.length - 1, k)); at = k
    const { data, sim } = store.state, m = data.meta, bin = bins[k], L = m.length_m / 1000
    const x = X0 + ((bin.from + bin.to) / 2) / L * (X1 - X0)
    const ymax = Number(svg.dataset.ymax ?? 0) || Math.max(...bins.map(b => b.med))
    const cross = svg.querySelector('#stCross'), dot = svg.querySelector('#stDot')
    cross?.setAttribute('x1', String(x)); cross?.setAttribute('x2', String(x)); cross?.setAttribute('visibility', 'visible')
    dot?.setAttribute('cx', String(x)); dot?.setAttribute('cy', String(Y1 - Math.min(bin.med, ymax) / ymax * (Y1 - Y0))); dot?.setAttribute('visibility', 'visible')
    const i = bin.worst, mask = sim.active[i]
    const up = m.providers.filter((_, j) => mask & (1 << j)).map(p => p.name)
    const where = placeOf(data, i)
    tip.innerHTML = `<b>km ${bin.from.toFixed(0)}–${bin.to.toFixed(0)}${where ? ` · ${esc(where)}` : ''}</b>`
      + `<div><span>Bonded, median</span><span class="st-num">${mbps(bin.med)} Mbps</span></div><div><span>Lowest</span><span class="st-num">${mbps(bin.min)} Mbps</span></div>`
      + (band && band.lo.length === bins.length ? `<div><span>Range ±${band.db} dB</span><span class="st-num">${mbps(band.lo[k])}–${mbps(band.hi[k])} Mbps</span></div>` : '')
      + `<div><span>Links up at lowest</span><span>${up.length ? esc(up.join(', ')) : 'none'}</span></div><div><span>Wi-Fi there</span><span>${WIFI_CLASSES[sim.wifiClass[i]].toLowerCase()}</span></div>`
    tip.hidden = false
    const box = svg.getBoundingClientRect(), px = x / W * box.width, tw = tip.offsetWidth
    tip.style.left = `${px + 14 + tw > box.width ? px - 14 - tw : px + 14}px`
    tip.style.top = `${Math.max(4, (Y0 / 266) * box.height)}px`
  }
  const hide = () => {
    const tip = document.getElementById('stTip'), svg = document.querySelector('#stChart svg')
    if (tip) tip.hidden = true
    svg?.querySelector('#stCross')?.setAttribute('visibility', 'hidden'); svg?.querySelector('#stDot')?.setAttribute('visibility', 'hidden')
  }
  const binAt = (clientX: number) => {
    const svg = document.querySelector('#stChart svg') as SVGSVGElement | null
    if (!svg || !bins.length) return -1
    const r = svg.getBoundingClientRect(), xv = (clientX - r.left) / r.width * W
    if (xv < X0 || xv > X1) return -1
    const kmAt = (xv - X0) / (X1 - X0) * (store.state.data.meta.length_m / 1000)
    let k = bins.findIndex(b => kmAt < b.to)
    if (k < 0) k = bins.length - 1
    return k
  }
  view.addEventListener('pointermove', e => {
    if (!(e.target as HTMLElement).closest?.('#stChart')) return
    const k = binAt(e.clientX)
    if (k < 0) hide(); else show(k)
  })
  view.addEventListener('pointerleave', hide)
  view.addEventListener('pointerout', e => { if ((e.target as HTMLElement).closest?.('#stChart') && !(e.relatedTarget as HTMLElement | null)?.closest?.('#stChart')) hide() })
  view.addEventListener('focusin', e => { if ((e.target as HTMLElement).id === 'stChart' && bins.length) show(at >= 0 ? at : bins.reduce((w, b, k) => (b.med < bins[w].med ? k : w), 0)) })
  view.addEventListener('focusout', e => { if ((e.target as HTMLElement).id === 'stChart') hide() })
  view.addEventListener('keydown', e => {
    if ((e.target as HTMLElement).id !== 'stChart' || !bins.length) return
    const stepK = e.shiftKey ? 10 : 1
    if (e.key === 'ArrowRight') { e.preventDefault(); show(Math.max(at, 0) + stepK) }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); show(Math.max(at, 0) - stepK) }
    else if (e.key === 'Home') { e.preventDefault(); show(0) }
    else if (e.key === 'End') { e.preventDefault(); show(bins.length - 1) }
  })

  if (new URLSearchParams(location.search).get('view') === 'stats') set(true)
  return { isOpen: () => open, set }
}
