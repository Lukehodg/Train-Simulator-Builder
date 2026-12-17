/** What a live train meets next: the model's Wi-Fi along the line ahead of it, timed by the train's own times, and its
 *  remaining stops on this route. */
import type { RouteData } from '../types'
import { callArr, callDep, type LiveCall, type LiveTime } from './feed'
import { stationDistances, type PlacedTrain } from './place'

/** How far ahead the forecast looks. */
export const AHEAD_S = 20 * 60
/** Stretches shorter than this are folded into the one before: a few seconds at line speed, not worth a line of text. */
export const MIN_STRETCH_M = 200

/** A run of one Wi-Fi class: metres along the route, and seconds from now. */
export interface Stretch { wc: number; from: number; to: number; start: number; end: number }
export interface NextStop { code: string; at: number; late: number | null }
export interface Ahead {
  stretches: Stretch[]
  stops: NextStop[]
  until: number            // seconds of the horizon the stretches cover
  lastStop?: string        // its last stop on this route, when that comes within the horizon
}

/** Minutes late at a call (arrival, else departure): expected or actual against booked. */
export function lateAt(c: LiveCall): number | null {
  const x: LiveTime | undefined = c.arr?.sch ? c.arr : c.dep
  const v = x?.act ?? x?.est
  return x?.sch && v ? Math.round((Date.parse(v) - Date.parse(x.sch)) / 60000) : null
}

/** The train's calls on this route still ahead of it, in order; it stops at the first gap where the train leaves the
 *  route between two of them. */
export function callsAhead(calls: LiveCall[], p: PlacedTrain, where: Map<string, number>): LiveCall[] {
  const out: LiveCall[] = []
  let prev: LiveCall | undefined
  for (const c of calls) {
    if (c.cancelled || !where.has(c.code)) continue
    if ((where.get(c.code)! - p.dist) * p.dir > 50) {
      if (out.length && prev?.seq != null && c.seq != null && c.seq !== prev.seq + 1) break
      out.push(c)
    }
    prev = c
  }
  return out
}

/**
 * The forecast for a placed train. `calls` are its calls (the fuller list from a service query where there is one);
 * `complete` says they are all of its calls, so the last one on this route is where it leaves the route. Without that
 * the line beyond its last known time is timed by the simulation's own timetable.
 */
export function aheadOf(p: PlacedTrain, calls: LiveCall[], data: RouteData, wifiClass: ArrayLike<number>, now: number,
  { complete = true, horizonS = AHEAD_S } = {}): Ahead {
  const where = stationDistances(data)
  const next = callsAhead(calls, p, where)
  const stops = next.filter(c => !c.pass).map(c => ({ code: c.code, at: callArr(c), late: lateAt(c) }))

  // when the train is where: now here, then each call ahead (arrival, and departure where it stops)
  const knots: { d: number; t: number }[] = [{ d: p.dist, t: now }]
  const push = (d: number, t: number) => { if (!Number.isNaN(t) && t >= knots[knots.length - 1].t) knots.push({ d, t }) }
  if (p.at) { const c = calls.find(x => x.code === p.at && !x.cancelled && !x.pass); if (c) push(p.dist, callDep(c)) }
  for (const c of next) { const d = where.get(c.code)!; push(d, callArr(c)); if (!c.pass) push(d, callDep(c)) }

  const last = knots[knots.length - 1]
  let j = 0
  const timeAt = (s: number): number => {
    while (j + 1 < knots.length && (s - knots[j + 1].d) * p.dir > 0) j++
    if (j + 1 < knots.length) {
      const a = knots[j], b = knots[j + 1], span = (b.d - a.d) * p.dir
      return span <= 0 ? b.t : a.t + (b.t - a.t) * Math.max(0, (s - a.d) * p.dir) / span
    }
    if (complete) return NaN
    // beyond its last known time: the simulation's own running time from there
    const k0 = sampleNear(data, last.d), k1 = sampleNear(data, s)
    return last.t + Math.abs(data.t[k1] - data.t[k0]) * 1000
  }

  const out: Stretch[] = []
  let reachedEnd = true
  for (let k = p.i; k >= 0 && k < data.n; k += p.dir) {
    const s = data.distance[k]
    if (complete && (s - last.d) * p.dir > 0) break
    const t = timeAt(s)
    if (Number.isNaN(t)) break
    const sec = Math.max(0, (t - now) / 1000)
    if (sec > horizonS) { reachedEnd = false; break }
    const wc = wifiClass[k], cur = out[out.length - 1]
    if (cur && cur.wc === wc) { cur.to = s; cur.end = sec; continue }
    if (cur) { cur.to = s; cur.end = sec }
    out.push({ wc, from: s, to: s, start: sec, end: sec })
  }
  const stretches = tidy(out)
  const until = stretches.length ? stretches[stretches.length - 1].end : 0
  // with every call known and the horizon not reached, the line ends for this train at its last stop here
  const lastStop = !complete || !reachedEnd ? undefined : next.length ? [...next].reverse().find(c => !c.pass)?.code : p.at
  return { stretches, stops, until, ...(lastStop ? { lastStop } : {}) }
}

function sampleNear(data: RouteData, dist: number): number {
  let lo = 0, hi = data.n - 1
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (data.distance[mid] <= dist) lo = mid; else hi = mid - 1 }
  return lo
}

/** Folds stretches shorter than MIN_STRETCH_M into the one before, then joins neighbours of the same class. The first
 *  (where the train is now) is kept whatever its length. */
export function tidy(xs: Stretch[]): Stretch[] {
  const out: Stretch[] = []
  for (const x of xs) {
    const prev = out[out.length - 1]
    if (prev && (Math.abs(x.to - x.from) < MIN_STRETCH_M || prev.wc === x.wc)) { prev.to = x.to; prev.end = x.end; continue }
    out.push({ ...x })
  }
  return out
}

const CLASS_TEXT = ['Excellent', 'Good', 'Usable', 'Poor', 'Outage']
const mins = (s: number) => `${Math.max(1, Math.round(s / 60))} min`
const dur = (s: number) => (s < 90 ? `${Math.max(10, Math.round(s / 10) * 10)} s` : mins(s))
const km = (m: number) => (m < 1000 ? `${Math.round(m / 100) * 100} m` : `${(m / 1000).toFixed(1)} km`)

/**
 * The forecast in a few short lines: where it is now and until where, the poor stretches coming (up to two), how it is
 * at the end, and its last stop on this route. `place(from, to)` names a stretch (a tunnel, a station near it, or null);
 * `at(dist)` names a station at a point (or null); `name(code)` names a station.
 */
export function describeAhead(a: Ahead, place: (from: number, to: number) => string | null, at: (dist: number) => string | null,
  name: (code: string) => string, horizonS = AHEAD_S): string[] {
  const xs = a.stretches
  if (!xs.length) return a.lastStop ? [`Last stop on this route: ${name(a.lastStop)}`] : []
  const lines: string[] = []
  const [first] = xs, rest = xs.slice(1)
  if (!rest.length && a.until >= horizonS - 60) lines.push(`${CLASS_TEXT[first.wc]} for the next ${mins(horizonS)}`)
  else if (first.wc >= 3) lines.push(`${CLASS_TEXT[first.wc]} now${place(first.from, first.to) ? ` (${place(first.from, first.to)})` : ''}: about ${dur(first.end)} more`)
  else { const to = at(first.to); lines.push(`${CLASS_TEXT[first.wc]} now${to ? `, to ${to} (${mins(first.end)})` : `, for ${mins(first.end)}`}`) }
  const bad = rest.filter(x => x.wc >= 3)
  for (const x of bad.slice(0, 2)) {
    const where = place(x.from, x.to)
    lines.push(`${CLASS_TEXT[x.wc]} in ${mins(x.start)}${where ? ` (${where})` : ''}: ${km(Math.abs(x.to - x.from))}, about ${dur(x.end - x.start)}`)
  }
  if (bad.length > 2) lines.push(`${bad.length - 2} more poor ${bad.length - 2 === 1 ? 'stretch' : 'stretches'} after that`)
  // how it is once through the (last listed) trouble
  const after = xs[xs.indexOf(bad.length ? bad[Math.min(bad.length, 2) - 1] : first) + 1]
  if (after && after.wc < 3 && (bad.length || first.wc >= 3)) { const from = at(after.from); lines.push(`Then ${CLASS_TEXT[after.wc]}${from ? ` from ${from}` : ''}`) }
  if (!bad.length && rest.length) {
    const no = first.wc >= 3 ? 'No more poor stretches' : 'No poor stretches'
    lines.push(a.lastStop ? `${no} before then` : `${no} in the next ${mins(Math.max(a.until, 60))}`)
  }
  if (a.lastStop) lines.push(`Last stop on this route: ${name(a.lastStop)}`)
  return lines
}

/** The first poor stretch the train meets (or is in), for the follow chip: "Outage in 6 min", "Poor now". */
export function nextTrouble(a: Ahead): string | null {
  const x = a.stretches.find(s => s.wc >= 3)
  if (!x) return null
  return x.start < 30 ? `${CLASS_TEXT[x.wc]} now` : `${CLASS_TEXT[x.wc]} in ${mins(x.start)}`
}
