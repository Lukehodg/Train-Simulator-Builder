/** The Statistics view's deeper sections, all from the browser simulation:
 *  - what the connection is good for: share of passenger time each activity works, its drops, and a timeline;
 *  - station to station: the same, leg by leg between calling points;
 *  - which networks to fit: every mix of this route's links re-run through the model and ranked;
 *  - how far the figures could move: every mobile network moved by the model's measured error, both ways.
 *  The last two re-run simulate(), so they fill in after the page has drawn and are cached. */
import { esc } from '../html'
import { linkFitted } from '../data'
import { simulate } from '../sim/model'
import { USABLE_MBPS, bondedOf, pause, quantile, sampleSeconds, servingSatellites, summarise, withLinks, withSignalShift, type Summary } from '../sim/whatif'
import { STATE_LABELS, causeAt, clockAt, dur, km, mbps, netVar, pct, placeOf, stateOf, statusStrip } from './stats-fmt'
import type { Meta, RouteData, Scenario, SimResult, StationMeta } from '../types'

// ---- what counts as working --------------------------------------------------------------------------------------
export type ActivityId = 'msg' | 'web' | 'call' | 'hd'
export interface Need { mbps: number; ms: number; loss: number }
export interface Thresholds { need: Record<ActivityId, Need>; dropS: number }

export const ACTIVITIES: { id: ActivityId; name: string }[] = [
  { id: 'msg', name: 'Messaging & email' }, { id: 'web', name: 'Web browsing' }, { id: 'call', name: 'Video call' }, { id: 'hd', name: 'HD streaming, 720p' },
]
/** per passenger: download Mbps, round-trip ms, packet loss %. Common guidance for each use (video calls ~1.5 Mbps
 *  and under 150 ms; 720p streaming ~2.5 Mbps, which buffers so tolerates delay). Editable on the page. */
const DEFAULTS: Thresholds = {
  need: { msg: { mbps: 0.25, ms: 500, loss: 5 }, web: { mbps: 1, ms: 250, loss: 2 }, call: { mbps: 1.5, ms: 150, loss: 1 }, hd: { mbps: 2.5, ms: 400, loss: 2 } },
  dropS: 5,
}
const KEY = 'tls-stats-needs'
const copy = (t: Thresholds): Thresholds => JSON.parse(JSON.stringify(t))
const FIELDS = ['mbps', 'ms', 'loss'] as const

function load(): Thresholds {
  const t = copy(DEFAULTS)
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? 'null')
    for (const a of ACTIVITIES) for (const f of FIELDS) { const v = Number(s?.need?.[a.id]?.[f]); if (s?.need?.[a.id]?.[f] != null && Number.isFinite(v) && v >= 0) t.need[a.id][f] = v }
    const d = Number(s?.dropS); if (s?.dropS != null && Number.isFinite(d) && d >= 0) t.dropS = d
  } catch { /* storage blocked or unreadable: the defaults */ }
  return t
}
let th = load()
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(th)) } catch { /* not kept: fine */ } }
export const isDefault = () => JSON.stringify(th) === JSON.stringify(DEFAULTS)

/** a threshold input changed: `name` is "call.mbps" or "dropS" */
export function setThreshold(name: string, raw: string): boolean {
  const v = Number(raw)
  if (raw.trim() === '' || !Number.isFinite(v) || v < 0) return false
  if (name === 'dropS') th.dropS = v
  else { const [a, f] = name.split('.') as [ActivityId, keyof Need]; if (!th.need[a] || !FIELDS.includes(f)) return false; th.need[a][f] = v }
  save(); return true
}
export function resetThresholds() { th = copy(DEFAULTS); try { localStorage.removeItem(KEY) } catch { /* fine */ } }

const num = (v: number) => String(Number(v.toFixed(2)))
const needText = (n: Need) => `${num(n.mbps)} Mbps · ${num(n.ms)} ms · ${num(n.loss)} %`

// ---- passenger time ----------------------------------------------------------------------------------------------
interface Track { id: string; name: string; needs: string; ok: Uint8Array }

function tracks(data: RouteData, sim: SimResult): Track[] {
  const n = data.n, bc = bondedOf(sim)
  const out: Track[] = [{ id: 'link', name: `Train link ≥ ${USABLE_MBPS} Mbps`, needs: `${USABLE_MBPS} Mbps bonded`, ok: Uint8Array.from(bc, v => (v >= USABLE_MBPS ? 1 : 0)) }]
  for (const a of ACTIVITIES) out.push({ id: a.id, name: a.name, needs: needText(th.need[a.id]), ok: okFor(sim, th.need[a.id]) })
  return out
}
function okFor(sim: SimResult, nd: Need): Uint8Array {
  const n = sim.bonded.length, ok = new Uint8Array(n)
  for (let i = 0; i < n; i++) ok[i] = sim.perUser[i] >= nd.mbps && sim.lat[i] <= nd.ms && sim.loss[i] <= nd.loss ? 1 : 0   // no link: lat is NaN, so never
  return ok
}

/** seconds on each sample and their running total (cum[i] = start of sample i; cum[n] = journey time). Without a
 *  timetable every sample counts the same. */
function clock(data: RouteData): { dt: Float64Array; cum: Float64Array; timed: boolean } {
  let dt = sampleSeconds(data), timed = true
  if (!(dt.reduce((a, v) => a + v, 0) > 0)) { dt = new Float64Array(data.n).fill(1); timed = false }
  const cum = new Float64Array(data.n + 1)
  for (let i = 0; i < data.n; i++) cum[i + 1] = cum[i] + dt[i]
  return { dt, cum, timed }
}

interface Drop { d: number; i: number }
interface Runs { ok: number; total: number; drops: Drop[]; longestOk: number }

/** time working, the drops (a stretch not working that lasts `minDrop` s or more) and the longest stretch between drops */
function runsOf(ok: Uint8Array, dt: Float64Array, from: number, to: number, minDrop: number): Runs {
  let total = 0, okT = 0, since = 0, longestOk = 0, k = from
  const drops: Drop[] = []
  while (k < to) {
    let e = k, d = 0
    while (e < to && ok[e] === ok[k]) { d += dt[e]; e++ }
    total += d
    if (ok[k]) { okT += d; since += d }
    else if (d >= minDrop && d > 0) { drops.push({ d, i: (k + e - 1) >> 1 }); longestOk = Math.max(longestOk, since); since = 0 }
    else since += d                                  // a blip shorter than a drop does not break the stretch
    k = e
  }
  return { ok: okT, total, drops, longestOk: Math.max(longestOk, since) }
}

/** works / patchy / mostly down in `nb` equal slices of time between samples `from` and `to` */
function slices(ok: Uint8Array, cum: Float64Array, from: number, to: number, nb: number): number[] {
  const a0 = cum[from], span = cum[to] - a0
  if (!(span > 0) || nb < 1) return []
  const w = span / nb, all = new Float64Array(nb), good = new Float64Array(nb)
  for (let i = from; i < to; i++) {
    let a = cum[i] - a0
    const b = cum[i + 1] - a0
    while (a < b) {
      const k = Math.min(nb - 1, Math.floor(a / w)), e = Math.min(b, (k + 1) * w), d = e - a
      if (!(d > 0)) break
      all[k] += d; if (ok[i]) good[k] += d
      a = e
    }
  }
  let prev = 0
  return Array.from(all, (v, k) => (prev = v > 0 ? stateOf(good[k] / v) : prev))
}

const code = (s: StationMeta) => (s.crs && s.crs.length <= 5 ? s.crs : s.name.slice(0, 3)).toUpperCase()
const stopsOf = (m: Meta) => { const s = m.stations.filter(x => x.stop); return (s.length >= 2 ? s : [m.stations[0], m.stations[m.stations.length - 1]].filter(Boolean)).sort((a, b) => a.sample_id - b.sample_id) }

/** what stops an activity at sample i, in a few words */
function why(data: RouteData, sim: SimResult, nd: Need | null, i: number): string {
  const fitted = data.meta.providers.filter(p => linkFitted(data.meta, p)).map(p => p.id)
  if (!nd) return causeAt(data, sim, fitted, i, USABLE_MBPS)
  const ap: number = data.meta.sim.passenger_wifi?.ap_capacity_mbps ?? Infinity, up = sim.active[i] ? sim.bonded[i] : 0
  if (sim.perUser[i] < nd.mbps || !Number.isFinite(sim.lat[i])) {
    if (up >= ap) return 'Wi-Fi full'                                       // the link is fine; the access points are shared out
    if (up >= USABLE_MBPS) return `${Math.round(up)} Mbps shared by ${Math.round(sim.activeUsers[i])}`   // a fair link, a full train
    return causeAt(data, sim, fitted, i, USABLE_MBPS) || 'weak signal'
  }
  return sim.lat[i] > nd.ms ? `latency ${Math.round(sim.lat[i])} ms` : `packet loss ${num(sim.loss[i])} %`
}

/** where a drop is and what causes it, without naming a tunnel twice */
function placeWhy(data: RouteData, sim: SimResult, nd: Need | null, i: number): string {
  const p = placeOf(data, i), w = why(data, sim, nd, i)
  return p && w && p.toLowerCase().includes(w.toLowerCase()) ? p : [p, w].filter(Boolean).join(' · ')
}

function timeAxis(data: RouteData, cum: Float64Array, timed: boolean): { top: string; bottom: string } {
  const m = data.meta, span = cum[data.n] || 1, at = (s: number) => `${(Math.min(1, s / span) * 100).toFixed(2)}%`
  let top = '', last = -10
  const stops = stopsOf(m)
  stops.forEach((s, k) => {
    const p = cum[Math.min(data.n, s.sample_id)] / span * 100, end = k === stops.length - 1
    if (k > 0 && !end && (p - last < 5 || 100 - p < 6)) return
    top += `<span class="st-hm-stn" style="${k === 0 ? 'left:0' : end ? 'right:0' : `left:${p.toFixed(2)}%;transform:translateX(-50%)`}" title="${esc(s.name)}">${esc(code(s))}</span>`
    last = p
  })
  if (!timed) return { top, bottom: '' }
  const stepMin = [15, 30, 60, 120, 180, 240, 360, 480, 720, 1440].find(s => span / 60 / s <= 6) ?? 2880
  let bottom = `<span style="left:0">${esc(clockAt(m.departure, 0))}</span>`
  for (let v = stepMin * 60; v < span * 0.93; v += stepMin * 60) bottom += `<span style="left:${at(v)}">${esc(clockAt(m.departure, v))}</span>`
  return { top, bottom: bottom + `<span style="right:0">${esc(clockAt(m.departure, span))}</span>` }
}

const actCell = (k: Track) => `<th scope="row"><span class="st-act">${esc(k.name)}</span><small class="st-where st-needs">${esc(k.needs)}</small></th>`

/** the readiness table and timeline: everything in the card that depends on the thresholds */
export function readinessBody(data: RouteData, sim: SimResult): string {
  const { dt, cum, timed } = clock(data), list = tracks(data, sim)
  const rows: string[] = [], strips: string[] = []
  list.forEach((k, j) => {
    const r = runsOf(k.ok, dt, 0, data.n, th.dropS), share = r.total ? r.ok / r.total : 0
    const longest = r.drops.reduce<Drop | null>((a, d) => (!a || d.d > a.d ? d : a), null)
    const nd = k.id === 'link' ? null : th.need[k.id as ActivityId]
    const where = longest ? placeWhy(data, sim, nd, longest.i) : ''
    if (r.ok === 0 && r.total > 0) {               // never works: one "drop" the length of the journey says nothing
      const dash = '<td><span class="st-dim">–</span></td>'
      rows.push(`<tr${j === 0 ? ' class="st-ref"' : ''}>${actCell(k)}<td class="st-strong">${pct(0)}</td>`
        + `${dash}${dash}${dash}<td class="st-l">never works<small class="st-where">${esc(why(data, sim, nd, longest?.i ?? 0))}</small></td>${dash}</tr>`)
      strips.push(`<div class="st-tl-name${j === 0 ? ' st-dim' : ''}">${esc(k.name)}</div>${statusStrip(slices(k.ok, cum, 0, data.n, 360), `${k.name}: never works on this journey.`)}`)
      return
    }
    rows.push(`<tr${j === 0 ? ' class="st-ref"' : ''}>${actCell(k)}`
      + `<td class="st-strong">${pct(share)}</td><td>${r.drops.length}</td><td>${r.drops.length ? dur(r.total / r.drops.length) : '<span class="st-dim">–</span>'}</td>`
      + `<td>${r.drops.length ? dur(quantile(r.drops.map(d => d.d), 0.5)) : '<span class="st-dim">–</span>'}</td>`
      + `<td class="st-l">${longest ? `${dur(longest.d)}<small class="st-where" title="${esc(where)}">${esc(where)}</small>` : '<span class="st-dim">none</span>'}</td><td>${dur(r.longestOk)}</td></tr>`)
    const label = `${k.name}: works ${pct(share)} of the journey time, ${r.drops.length} drop${r.drops.length === 1 ? '' : 's'}${longest ? `, longest ${dur(longest.d)}${where ? ` (${where})` : ''}` : ''}.`
    strips.push(`<div class="st-tl-name${j === 0 ? ' st-dim' : ''}">${esc(k.name)}</div>${statusStrip(slices(k.ok, cum, 0, data.n, 360), label)}`)
  })
  const ax = timeAxis(data, cum, timed)
  const head = ['Activity and what it needs', 'Works', 'Drops', 'One every', 'Typical drop', 'Longest drop', 'Longest unbroken']
  return `<div class="st-scroll st-tbox"><table class="st-table st-rtable"><thead><tr>${head.map((h, k) => `<th scope="col"${k === 0 || k === 5 ? ' class="st-l"' : ''}>${h}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>
    <p class="st-note st-cap">A drop is ${num(th.dropS)} s or more without it; shorter blips count against “Works” but do not end an unbroken stretch.</p>
    <div class="st-scroll"><div class="st-tl"><div class="st-tl-name st-dim">${timed ? 'Time' : 'Samples'}</div><div class="st-hm-axis st-hm-top">${ax.top}</div>${strips.join('')}${ax.bottom ? `<div></div><div class="st-hm-axis">${ax.bottom}</div>` : ''}</div></div>`
}

export function thresholdForm(): string {
  const cell = (name: string, v: number, step: string, label: string) => `<td><input class="st-in" type="number" inputmode="decimal" min="0" step="${step}" name="${name}" value="${num(v)}" aria-label="${esc(label)}"></td>`
  const rows = ACTIVITIES.map(a => `<tr><th scope="row">${esc(a.name)}</th>${cell(`${a.id}.mbps`, th.need[a.id].mbps, '0.05', `${a.name}: least Mbps per passenger`)}${cell(`${a.id}.ms`, th.need[a.id].ms, '10', `${a.name}: most latency, ms`)}${cell(`${a.id}.loss`, th.need[a.id].loss, '0.1', `${a.name}: most packet loss, %`)}</tr>`).join('')
  return `<details class="st-th" id="stTh"><summary>Change what counts as working${isDefault() ? '' : ' <span class="st-tag">changed</span>'}</summary>
    <div class="st-th-body"><div class="st-scroll"><table class="st-table st-ttable"><thead><tr><th scope="col" class="st-l">Activity</th><th scope="col">At least, Mbps</th><th scope="col">Latency at most, ms</th><th scope="col">Loss at most, %</th></tr></thead><tbody>${rows}</tbody></table></div>
    <div class="st-th-foot"><label class="st-th-drop">Count a drop when it lasts <input class="st-in" type="number" inputmode="decimal" min="0" step="1" name="dropS" value="${num(th.dropS)}"> s or more</label><button type="button" class="st-use" id="stThReset">Reset to defaults</button></div>
    <p class="st-note">Kept in this browser only.</p></div></details>`
}

/** the per-passenger ceiling the on-board Wi-Fi sets on this run, whatever the link: in words */
export function wifiNote(m: Meta, sim: SimResult): string {
  const wf = m.sim.passenger_wifi
  if (!wf) return ''
  let uLo = Infinity, uHi = 0
  for (const u of sim.activeUsers) if (u > 0) { uLo = Math.min(uLo, u); uHi = Math.max(uHi, u) }
  if (!(uHi > 0)) return ''
  const ceil = (u: number) => Math.min(wf.per_user_cap_mbps, wf.ap_capacity_mbps * 0.85 / u), lo = ceil(uHi), hi = ceil(uLo)
  const users = Math.round(uLo) === Math.round(uHi) ? `${Math.round(uHi)}` : `${Math.round(uLo)}–${Math.round(uHi)}`
  return `Each passenger's share is capped at ${num(wf.per_user_cap_mbps)} Mbps and the on-board Wi-Fi's ${wf.ap_capacity_mbps} Mbps is shared by ${users} active users on this run, so even on a perfect link a passenger gets at most ${num(lo) === num(hi) ? num(hi) : `${num(lo)}–${num(hi)}`} Mbps.`
}

// ---- station to station ------------------------------------------------------------------------------------------
let legActivity: ActivityId | 'link' = 'call'
export const setLegActivity = (v: string) => { if (v === 'link' || ACTIVITIES.some(a => a.id === v)) legActivity = v as ActivityId | 'link' }

export function legPicker(): string {
  const opts = [['link', `Train link ≥ ${USABLE_MBPS} Mbps`], ...ACTIVITIES.map(a => [a.id, a.name])]
  return `<label class="st-pick"><span class="lbl">Show</span><select class="select" id="stLegAct">${opts.map(([v, n]) => `<option value="${v}"${v === legActivity ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select></label>`
}

export function legsBody(data: RouteData, sim: SimResult): string {
  const m = data.meta, stops = stopsOf(m)
  if (stops.length < 2) return '<p class="st-note">This route has no calling points to split it by.</p>'
  const { dt, cum } = clock(data), bc = bondedOf(sim)
  const nd = legActivity === 'link' ? null : th.need[legActivity]
  const ok = nd ? okFor(sim, nd) : Uint8Array.from(bc, v => (v >= USABLE_MBPS ? 1 : 0))
  const name = legActivity === 'link' ? `≥ ${USABLE_MBPS} Mbps` : ACTIVITIES.find(a => a.id === legActivity)!.name
  const t0 = cum[0]
  const legs = stops.slice(0, -1).map((a, k) => {
    const b = stops[k + 1], from = Math.max(0, Math.min(data.n - 1, a.sample_id)), to = Math.max(from + 1, Math.min(data.n, b.sample_id))
    const r = runsOf(ok, dt, from, to, th.dropS)
    let usable = 0, tot = 0
    const vals: number[] = []
    for (let i = from; i < to; i++) { tot += dt[i]; if (bc[i] >= USABLE_MBPS) usable += dt[i]; vals.push(bc[i]) }
    const longest = r.drops.reduce<Drop | null>((x, d) => (!x || d.d > x.d ? d : x), null)
    return { a, b, from, to, r, share: r.total ? r.ok / r.total : 0, usable: tot ? usable / tot : 0, med: quantile(vals, 0.5), longest }
  })
  const worst = legs.reduce((w, l, k) => (l.share < legs[w].share ? k : w), 0)
  const rows = legs.map((l, k) => {
    const dep = l.a.scheduled ?? clockAt(m.departure, cum[l.from] - t0), arr = l.b.scheduled ?? clockAt(m.departure, cum[l.to] - t0)
    const mins = (cum[l.to] - cum[l.from]) / 60
    const where = l.longest ? placeWhy(data, sim, nd, l.longest.i) : ''
    const label = `${l.a.name} to ${l.b.name}: ${name} works ${pct(l.share)} of the time${l.longest ? `, longest drop ${dur(l.longest.d)}` : ''}.`
    return `<tr${k === worst && legs.length > 2 && l.share < 0.999 ? ' class="st-worst"' : ''}><th scope="row"><span class="st-leg">${esc(l.a.name)} <span aria-hidden="true">→</span><span class="sr"> to </span> ${esc(l.b.name)}</span><small class="st-where">${esc(dep)}–${esc(arr)}${k === worst && legs.length > 2 && l.share < 0.999 ? ' · weakest leg' : ''}</small></th>`
      + `<td>${km((l.b.distance_m - l.a.distance_m) / 1000)} km</td><td>${Math.round(mins)} min</td><td>${pct(l.usable)}</td><td>${mbps(l.med)}</td>`
      + `<td class="st-strong">${pct(l.share)}</td><td>${l.r.drops.length}</td>`
      + `<td class="st-l">${l.longest ? `${dur(l.longest.d)}<small class="st-where" title="${esc(where)}">${esc(where)}</small>` : '<span class="st-dim">none</span>'}</td>`
      + `<td class="st-l"><span class="st-legstrip">${statusStrip(slices(ok, cum, l.from, l.to, 48), label)}</span></td></tr>`
  }).join('')
  const head = ['Leg', 'Distance', 'Time', `≥ ${USABLE_MBPS} Mbps`, 'Median Mbps', `${esc(name)} works`, 'Drops', 'Longest drop', 'Along the leg']
  return `<div class="st-scroll st-tbox"><table class="st-table st-ltable"><thead><tr>${head.map((h, k) => `<th scope="col"${k === 0 || k >= 7 ? ' class="st-l"' : ''}>${h}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div>`
}

export const statusLegend = () => `<div class="st-legend" aria-hidden="true">${STATE_LABELS.map((l, k) => `<span><i class="st-key st-s${k}"></i>${l}</span>`).join('')}</div>`

// ---- which networks to fit ---------------------------------------------------------------------------------------
const mixCache = new Map<string, Map<string, Summary>>()

/** everything that changes the mixes' results except which links are fitted now */
function fingerprint(data: RouteData, sc: Scenario): string {
  const { fitted_networks: _f, ...cell } = data.meta.sim.cellular ?? {}
  const { satcom_enabled: _s, cellular: _c, active_preset: _p, ...rest } = data.meta.sim
  return JSON.stringify([data.meta.route.id, data.n, sc, cell, rest, data.meta.providers.map(({ enabled: _e, ...p }) => p)])
}

function mixIds(m: Meta): { cell: string[]; sats: string[]; mixes: string[][] } {
  const cell = m.providers.filter(p => p.type === 'cellular').map(p => p.id).slice(0, 6)
  const sats = servingSatellites(m).slice(0, Math.max(0, Math.min(2, 6 - cell.length)))
  const ids = [...cell, ...sats], mixes: string[][] = []
  for (let mask = 1; mask < 1 << ids.length; mask++) mixes.push(ids.filter((_, k) => mask & (1 << k)))
  return { cell, sats, mixes }
}
const keyOf = (ids: string[]) => ids.join('+')

export function mixCount(m: Meta): number { return mixIds(m).mixes.length }
export function cachedMixes(data: RouteData, sc: Scenario): Map<string, Summary> | null {
  const got = mixCache.get(fingerprint(data, sc))
  return got && got.size >= mixIds(data.meta).mixes.length ? got : null
}

/** run every mix not yet cached, yielding between runs; null if `alive` turns false first */
export async function runMixes(data: RouteData, sc: Scenario, alive: () => boolean, progress: (done: number, total: number) => void): Promise<Map<string, Summary> | null> {
  const fp = fingerprint(data, sc), { mixes } = mixIds(data.meta)
  let got = mixCache.get(fp)
  if (!got) { if (mixCache.size >= 6) mixCache.delete(mixCache.keys().next().value!); got = new Map(); mixCache.set(fp, got) }
  for (const ids of mixes) {
    const key = keyOf(ids)
    if (got.has(key)) continue
    await pause()
    if (!alive()) return null
    const d = withLinks(data, new Set(ids))
    got.set(key, summarise(d, simulate(d, sc)))
    progress(got.size, mixes.length)
  }
  return got
}

/** ranking: share at 20 Mbps to a tenth of a point, then Wi-Fi good or better (which keeps separating mixes once the
 *  link share saturates, as on most GB routes), then the 10th percentile */
const better = (a: Summary, b: Summary) => (Math.round(a.usable * 1000) - Math.round(b.usable * 1000)) || (a.wifiGood - b.wifiGood) || (a.p10 - b.p10)

export function mixBody(data: RouteData, cur: Summary, res: Map<string, Summary>): string {
  const m = data.meta, { cell, sats, mixes } = mixIds(m), byId = new Map(m.providers.map(p => [p.id, p]))
  const curIds = m.providers.filter(p => linkFitted(m, p) && (p.type === 'cellular' || sats.includes(p.id))).map(p => p.id)
  const curKey = keyOf(curIds)
  const all = mixes.map(ids => ({ ids, key: keyOf(ids), s: res.get(keyOf(ids))! })).filter(x => x.s)
  const bestOf = (f: (ids: string[]) => boolean) => all.filter(x => f(x.ids)).sort((a, b) => better(b.s, a.s))[0]
  const nCell = (ids: string[]) => ids.filter(id => cell.includes(id)).length, hasSat = (ids: string[]) => ids.some(id => sats.includes(id))
  const names = (ids: string[]) => `<span class="st-mix">${ids.map(id => `<span><i class="st-sw" style="background:${netVar(id)}"></i>${esc(byId.get(id)?.name ?? id)}</span>`).join('')}</span>`
  const action = (x: { ids: string[]; key: string }) => (x.key === curKey ? '<span class="st-tag">Fitted now</span>' : `<button type="button" class="st-use" data-mix="${esc(x.ids.join(','))}" aria-label="${esc(`Fit ${x.ids.map(id => byId.get(id)?.name ?? id).join(', ')}`)}">Fit these</button>`)
  const figs = (s: Summary) => `<td class="st-strong">${pct(s.usable)}</td><td>${km(s.belowKm)} km</td><td>${mbps(s.median)}</td><td>${mbps(s.p10)}</td><td>${km(s.dipKm)} km</td><td>${pct(s.wifiGood)}</td>`
  const row = (label: string, x: { ids: string[]; key: string; s: Summary }) => `<tr${x.key === curKey ? ' class="st-cur"' : ''}><th scope="row">${label}</th><td class="st-l">${names(x.ids)}</td>${figs(x.s)}<td class="st-l">${action(x)}</td></tr>`
  const head = `<thead><tr><th scope="col" class="st-l">Mix</th><th scope="col" class="st-l">Links</th><th scope="col">≥ ${USABLE_MBPS} Mbps</th><th scope="col">Below ${USABLE_MBPS}</th><th scope="col">Median Mbps</th><th scope="col">10th pct</th><th scope="col">Longest dip</th><th scope="col">Wi-Fi good+</th><th scope="col" class="st-l"><span class="sr">Action</span></th></tr></thead>`
  const word = ['', 'One network', 'Two networks', 'Three networks', 'Four networks', 'Five networks', 'Six networks']
  const mobile: string[] = [], withSat: string[] = [], steps: string[] = []
  let prev: Summary | null = null
  for (let k = 1; k <= cell.length; k++) {
    const b = bestOf(ids => !hasSat(ids) && nCell(ids) === k)
    if (!b) continue
    mobile.push(row(k === cell.length && k > 1 ? `All ${k} networks` : word[k] ?? `${k} networks`, b))
    const gain = (now: number, was: number | undefined) => (was == null ? '' : `<em>${now - was >= 0 ? '+' : '−'}${Math.abs((now - was) * 100).toFixed(1)}</em>`)
    steps.push(`<li><span class="st-step-k">${k}</span>${names(b.ids)}<span class="st-step-v"><b class="st-num">${pct(b.s.usable)}</b> at ≥ ${USABLE_MBPS} Mbps ${gain(b.s.usable, prev?.usable)}</span>`
      + `<span class="st-step-v"><b class="st-num">${pct(b.s.wifiGood)}</b> Wi-Fi good+ ${gain(b.s.wifiGood, prev?.wifiGood)}</span></li>`)
    prev = b.s
  }
  if (sats.length) for (let k = 0; k <= cell.length; k++) {
    const b = bestOf(ids => hasSat(ids) && nCell(ids) === k)
    if (b) withSat.push(row(k === 0 ? 'Satellite only' : `${word[k] ?? `${k} networks`} + satellite`, b))
  }
  const top = all.find(x => x.key === curKey)
  const inBest = [...mobile, ...withSat].some(r => r.includes('class="st-cur"'))
  const nowRow = top && !inBest ? row('Fitted now', top) : !curIds.length ? `<tr class="st-cur"><th scope="row">Fitted now</th><td class="st-l st-dim">no links</td>${figs(cur)}<td></td></tr>` : ''
  const ranked = [...all].sort((a, b) => better(b.s, a.s)).map((x, k) => row(`${k + 1}`, x)).join('')
  const sat = sats.map(id => byId.get(id)?.name ?? id).join(' or ')
  const bestAll = bestOf(() => true)
  return `${steps.length > 1 ? `<div class="st-steps-box"><p class="lbl">Best mix as networks are added, with the gain in points</p><ol class="st-steps">${steps.join('')}</ol></div>` : ''}
    <div class="st-scroll st-tbox"><table class="st-table st-mtable">${head}
      ${nowRow ? `<tbody>${nowRow}</tbody>` : ''}
      <tbody><tr class="st-group"><th scope="rowgroup" colspan="9">Mobile networks only</th></tr>${mobile.join('')}</tbody>
      ${withSat.length ? `<tbody><tr class="st-group"><th scope="rowgroup" colspan="9">With ${esc(sat)}</th></tr>${withSat.join('')}</tbody>` : ''}
    </table></div>
    <details class="st-more" id="stMixAll"><summary>All ${all.length} mixes, ranked</summary><div class="st-scroll st-tbox"><table class="st-table st-mtable">${head.replace('>Mix<', '>Rank<')}<tbody>${ranked}</tbody></table></div></details>
    ${bestAll ? `<p class="st-note">Ranked by the share of the journey at ≥ ${USABLE_MBPS} Mbps, then Wi-Fi good or better, then the 10th percentile. Best overall: ${esc(bestAll.ids.map(id => byId.get(id)?.name ?? id).join(' + '))}, ${pct(bestAll.s.usable)}.${sats.length === 0 && m.providers.some(p => p.type !== 'cellular') ? ' No satellite service in the bundle covers this route.' : ''}</p>` : ''}`
}

// ---- how far the figures could move ------------------------------------------------------------------------------
export interface RangeRuns { db: number; measured: boolean; lo: SimResult; hi: SimResult }
const rangeCache = new WeakMap<SimResult, RangeRuns>()

/** the error to apply: the calibration's mean absolute error, or 14 dB (the model's error on GB routes before calibration) */
export function rangeDb(m: Meta): { db: number; measured: boolean } {
  const mae = m.calibration?.overall?.mae_db
  return mae != null && mae > 0 ? { db: Math.round(mae * 10) / 10, measured: true } : { db: 14, measured: false }
}
export const cachedRange = (sim: SimResult) => rangeCache.get(sim) ?? null

export async function runRange(data: RouteData, sim: SimResult, sc: Scenario, alive: () => boolean): Promise<RangeRuns | null> {
  const got = rangeCache.get(sim)
  if (got) return got
  const { db, measured } = rangeDb(data.meta)
  await pause(); if (!alive()) return null
  const lo = simulate(withSignalShift(data, -db), sc)
  await pause(); if (!alive()) return null
  const hi = simulate(withSignalShift(data, db), sc)
  const r = { db, measured, lo, hi }
  rangeCache.set(sim, r)
  return r
}

export function rangeBody(data: RouteData, sim: SimResult, r: RangeRuns): string {
  const S = [summarise(data, r.lo), summarise(data, sim), summarise(data, r.hi)]
  const { dt } = clock(data), nd = th.need.call
  const callShare = [r.lo, sim, r.hi].map(s => { const ok = okFor(s, nd); let a = 0, t = 0; for (let i = 0; i < data.n; i++) { t += dt[i]; if (ok[i]) a += dt[i] } return t ? a / t : 0 })
  const rows: [string, number[], (v: number) => string, number][] = [
    [`Journey at ≥ ${USABLE_MBPS} Mbps`, S.map(s => s.usable), v => pct(v), 1],
    [`Below ${USABLE_MBPS} Mbps`, S.map(s => s.belowKm), v => `${km(v)} km`, 0],
    ['Bonded capacity, median', S.map(s => s.median), v => `${mbps(v)} Mbps`, 0],
    ['10th percentile', S.map(s => s.p10), v => `${mbps(v)} Mbps`, 0],
    ['Longest dip', S.map(s => s.dipKm), v => `${km(v)} km`, 0],
    ['Wi-Fi good or better', S.map(s => s.wifiGood), v => pct(v), 1],
    ['Per passenger, median', S.map(s => s.perUser), v => `${mbps(v)} Mbps`, 0],
    ['Video call works', callShare, v => pct(v), 1],
  ]
  const body = rows.map(([name, v, f, fixed]) => {
    const max = fixed || Math.max(...v.filter(Number.isFinite), 1e-9) * 1.08, p = (x: number) => (Number.isFinite(x) ? Math.max(0, Math.min(100, x / max * 100)) : 0)
    const lo = Math.min(p(v[0]), p(v[2])), hi = Math.max(p(v[0]), p(v[2]))
    return `<tr><th scope="row">${name}</th><td>${f(v[0])}</td><td class="st-strong">${f(v[1])}</td><td>${f(v[2])}</td>`
      + `<td class="st-l"><span class="st-rg" aria-hidden="true"><i style="left:${lo.toFixed(1)}%;width:${Math.max(0.5, hi - lo).toFixed(1)}%"></i><b style="left:${p(v[1]).toFixed(1)}%"></b></span></td></tr>`
  }).join('')
  const head = `<thead><tr><th scope="col" class="st-l">Figure</th><th scope="col">${r.db} dB weaker</th><th scope="col">As modelled</th><th scope="col">${r.db} dB stronger</th><th scope="col" class="st-l">Range</th></tr></thead>`
  return `<div class="st-scroll st-tbox"><table class="st-table st-gtable">${head}<tbody>${body}</tbody></table></div>`
}

export function rangeNote(m: Meta, db: number, measured: boolean): string {
  const cal = m.calibration, bias = cal?.overall?.bias_db
  const lead = measured
    ? `The model's signal is off by ${db} dB on average against <span class="st-num">${(cal?.overall?.points ?? 0).toLocaleString()}</span> drive-measurement points it was checked on.`
    : `No drive measurements calibrate this route, so the range assumes ${db} dB, the error the model had on GB routes before they were calibrated.`
  const lean = measured && bias != null && Math.abs(bias) >= 1
    ? ` Measured signal has averaged ${Math.abs(bias).toFixed(1)} dB ${bias < 0 ? 'stronger' : 'weaker'} than predicted, so if these figures are wrong they are more likely too ${bias < 0 ? 'low' : 'high'}.` : ''
  return `${lead} Here every mobile network is moved that much weaker, then that much stronger, along the whole route; the satellite stays as it is. Real errors vary from place to place and partly cancel, so this is the outer bound, not the likely spread.${lean}`
}
