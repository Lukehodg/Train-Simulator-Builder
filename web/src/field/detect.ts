/** Which train is this phone on? The phone's position puts it on one of the simulator's lines (lines.ts); the live
 *  feed the map uses puts that line's trains on it too (live/place.ts: Realtime Trains times for GB, Amtraker GPS for
 *  the US); the train nearest the phone, going the same way, is the guess. Germany has no live feed yet, so there the
 *  line alone is known. Kept apart from the page so Node can test it. */
import type { RouteData } from '../types'
import type { LiveTrain } from '../live/feed'
import { placeAll, type PlacedTrain } from '../live/place'
import type { FieldLine } from './lines'

const RAD = Math.PI / 180, R = 6371008.8

export interface OnLine { line: FieldLine; d: number; off: number }

/** A phone further than this from a line's (simplified) track is not on it. */
export const MAX_OFF_M = 600
/** How far apart a times-based position (GB) and the phone may be and still be the same train: a train's position
 *  between stations is worked out from its times, so it can be a few km out. */
export const TIMES_GAP_M = 6000
/** The same for a GPS position (US), plus how far a train goes while its fix ages. */
export const GPS_GAP_M = 2500

const bboxes = new WeakMap<FieldLine, [number, number, number, number]>()
function bbox(l: FieldLine) {
  let b = bboxes.get(l)
  if (!b) {
    b = [Infinity, Infinity, -Infinity, -Infinity]
    for (let i = 0; i < l.pts.length; i += 2) {
      b[0] = Math.min(b[0], l.pts[i]); b[1] = Math.min(b[1], l.pts[i + 1]); b[2] = Math.max(b[2], l.pts[i]); b[3] = Math.max(b[3], l.pts[i + 1])
    }
    bboxes.set(l, b)
  }
  return b
}

/** Every line the point is within `maxOff` metres of, nearest first, with how far along it the point is. */
export function locate(lines: FieldLine[], lat: number, lon: number, maxOff = MAX_OFF_M): OnLine[] {
  const kx = Math.cos(lat * RAD) * RAD * R, ky = RAD * R
  const mLat = maxOff / ky, mLon = maxOff / kx
  const out: OnLine[] = []
  for (const line of lines) {
    const b = bbox(line)
    if (lon < b[0] - mLon || lon > b[2] + mLon || lat < b[1] - mLat || lat > b[3] + mLat) continue
    let best = Infinity, at = 0
    for (let i = 0; i + 3 < line.pts.length; i += 2) {
      const ax = (line.pts[i] - lon) * kx, ay = (line.pts[i + 1] - lat) * ky
      const bx = (line.pts[i + 2] - lon) * kx, by = (line.pts[i + 3] - lat) * ky
      const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy
      const t = L ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L)) : 0
      const off = Math.hypot(ax + t * dx, ay + t * dy)
      if (off < best) { best = off; const k = i >> 1; at = line.d[k] + t * (line.d[k + 1] - line.d[k]) }
    }
    if (best <= maxOff) out.push({ line, d: Math.round(at), off: Math.round(best) })
  }
  return out.sort((a, b) => a.off - b.off)
}

/** Which way along the line the phone is going, from two positions on it: 1 the way the route runs, -1 back, 0 not
 *  moved far enough to say. */
export function direction(dBefore: number | undefined, dNow: number, minMove = 150): 1 | -1 | 0 {
  if (dBefore == null || Math.abs(dNow - dBefore) < minMove) return 0
  return dNow > dBefore ? 1 : -1
}

/** The line as the little RouteData that live/place.ts needs (its track, distances and station codes), with a point
 *  every `stepM` metres again: a simplified line's points can be km apart, and place.ts snaps a GPS fix to the
 *  nearest point. */
export function lightRoute(line: FieldLine, stepM = 200): RouteData {
  const LON: number[] = [], LAT: number[] = [], D: number[] = []
  for (let k = 0; k < line.d.length; k++) {
    const last = k === line.d.length - 1
    const steps = last ? 1 : Math.max(1, Math.ceil((line.d[k + 1] - line.d[k]) / stepM))
    for (let j = 0; j < steps; j++) {
      const t = j / steps
      const b = last ? k : k + 1
      LON.push(line.pts[2 * k] + t * (line.pts[2 * b] - line.pts[2 * k]))
      LAT.push(line.pts[2 * k + 1] + t * (line.pts[2 * b + 1] - line.pts[2 * k + 1]))
      D.push(line.d[k] + t * (line.d[b] - line.d[k]))
    }
  }
  const n = D.length
  const lat = Float64Array.from(LAT), lon = Float64Array.from(LON), distance = Float64Array.from(D)
  const stations = line.st.map(([crs, name, d]) => ({ crs, name, distance_m: d, lat: 0, lon: 0, sample_id: 0, stop: true, trainshed: false, scheduled: null }))
  return { n, lat, lon, distance, meta: { stations } } as unknown as RouteData
}

/** The station codes to ask the live feed about: the ones nearest the phone on each line it may be on (a board at a
 *  station sees the trains about to reach it and those just gone). */
export function nearCodes(on: OnLine[], eachWay = 3, max = 12): string[] {
  const out: string[] = []
  for (const o of on) {
    const behind = o.line.st.filter(s => s[2] <= o.d).sort((a, b) => b[2] - a[2]).slice(0, eachWay)
    const ahead = o.line.st.filter(s => s[2] > o.d).sort((a, b) => a[2] - b[2]).slice(0, eachWay)
    for (const [code] of [...behind.reverse(), ...ahead]) if (!out.includes(code)) out.push(code)
  }
  return out.slice(0, max)
}

export interface Guess {
  train: LiveTrain
  line: FieldLine
  gap: number             // metres from the phone along the line (+ further along the route than the phone)
  from: 'gps' | 'times'
}
export interface Detected {
  best: Guess | null
  sure: boolean           // one train clearly nearest, going the same way
  others: Guess[]         // the next nearest, for "not this one"
}

/** The trains on these lines near the phone, nearest first. `dir` is the phone's direction on the nearest line
 *  (0 if not known); a train going the other way is left out when it is known. */
export function match(trains: LiveTrain[], on: OnLine[], dir: 1 | -1 | 0, now: number, skip: Set<string> = new Set()): Detected {
  const guesses: Guess[] = []
  const seen = new Set<string>()
  for (const [k, o] of on.entries()) {
    let placed: PlacedTrain[]
    try { placed = placeAll(trains, lightRoute(o.line), now) } catch { placed = [] }
    // a direction measured on the nearest line holds on another line only as far as it runs the same way there;
    // without that, any direction goes
    const want = k === 0 ? dir : 0
    const codes = new Set(o.line.st.map(s => s[0]))
    for (const p of placed) {
      if (seen.has(p.train.id) || skip.has(p.train.id)) continue
      // a train seen at one station only has no direction of its own (place.ts calls it 1)
      const known = p.from === 'gps' || p.train.calls.filter(c => codes.has(c.code)).length > 1
      if (want && known && p.dir !== want) continue
      const gap = p.dist - o.d
      const limit = p.from === 'gps' ? GPS_GAP_M + Math.min(5500, (p.fixAgeS ?? 0) * 40) : TIMES_GAP_M
      if (Math.abs(gap) > limit) continue
      seen.add(p.train.id)
      guesses.push({ train: p.train, line: o.line, gap: Math.round(gap), from: p.from })
    }
  }
  guesses.sort((a, b) => Math.abs(a.gap) - Math.abs(b.gap))
  const [best = null, ...others] = guesses
  // sure: the direction is known and the next train is at least twice as far away (or there is none)
  const sure = !!best && dir !== 0 && (!others.length || Math.abs(others[0].gap) > 2 * Math.abs(best.gap) + 1000)
  return { best, sure, others: others.slice(0, 3) }
}

/** '1P23 Manchester Airport → Newcastle' */
export function describe(t: LiveTrain): string {
  const ends = t.origin && t.destination ? ` ${t.origin} → ${t.destination}` : t.destination ? ` to ${t.destination}` : ''
  return `${t.label}${ends}`
}

/** 'about 1.2 km ahead', 'about 300 m behind', 'right by you' (along the way the phone is going, if known) */
export function gapText(gap: number, dir: 1 | -1 | 0): string {
  const m = Math.abs(gap)
  if (m < 400) return 'right by you'
  const size = m < 1000 ? `${Math.round(m / 100) * 100} m` : `${(m / 1000).toFixed(1)} km`
  if (!dir) return `about ${size} away`
  return `about ${size} ${gap * dir > 0 ? 'ahead' : 'behind'}`
}
