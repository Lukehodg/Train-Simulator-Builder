/** Puts live trains on the route: a GPS fix snapped to the track where the feed has one (the US), else a position
 *  worked out from the train's times at the route's stations (GB: between its last station and its next). */
import type { RouteData } from '../types'
import { callArr, callDep, delayMinutes, type LiveTrain } from './feed'

export interface PlacedTrain {
  train: LiveTrain
  i: number                     // the route sample nearest the train
  dist: number                  // metres along the route
  dir: 1 | -1                   // 1 = the way the route runs, -1 = the other way
  from: 'gps' | 'times'
  fixAgeS: number | null        // seconds since the GPS fix (gps only)
  delay: number | null          // minutes late (negative = early)
  at?: string                   // station code while standing at it
  next?: { code: string; at: number }   // the next station ahead on the route and when the train is expected there (ms)
}

/** A GPS fix further than this from the track belongs to another line. */
export const GPS_MAX_OFF_M = 3000
/** A fix older than this is not trusted for position; the times take over. */
export const GPS_STALE_S = 20 * 60

/** The route's station codes and how far along the route each one is (first occurrence). */
export function stationDistances(data: RouteData): Map<string, number> {
  const m = new Map<string, number>()
  for (const s of data.meta.stations) { const c = (s.crs ?? '').toUpperCase(); if (c && !m.has(c)) m.set(c, s.distance_m) }
  return m
}

const R = 6371008.8, RAD = Math.PI / 180
/** Nearest route sample to a point and how far off it is (equirectangular metres: fine at a few km). */
export function nearestSample(data: RouteData, lat: number, lon: number): { i: number; off: number } {
  const k = Math.cos(lat * RAD)
  let best = 0, bd = Infinity
  for (let i = 0; i < data.n; i++) {
    const dx = (data.lon[i] - lon) * k, dy = data.lat[i] - lat, d = dx * dx + dy * dy
    if (d < bd) { bd = d; best = i }
  }
  return { i: best, off: Math.sqrt(bd) * RAD * R }
}

function sampleAt(data: RouteData, dist: number): number {
  let lo = 0, hi = data.n - 1
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (data.distance[mid] <= dist) lo = mid; else hi = mid - 1 }
  return lo
}

export function placeTrain(t: LiveTrain, data: RouteData, where: Map<string, number>, now: number): PlacedTrain | null {
  const calls = t.calls.filter(c => !c.cancelled && where.has(c.code))
  if (!calls.length) return null
  const d0 = where.get(calls[0].code)!, d1 = where.get(calls[calls.length - 1].code)!
  const dir: 1 | -1 = calls.length > 1 && d1 < d0 ? -1 : 1
  const lo = Math.min(d0, d1), hi = Math.max(d0, d1)
  const delay = delayMinutes(t)
  const nextAfter = (dist: number) => {
    const c = calls.find(c => (where.get(c.code)! - dist) * dir > 50 && callArr(c) >= now - 60_000)
    return c ? { code: c.code, at: callArr(c) } : undefined
  }
  const base = { train: t, dir, delay }

  // a fresh GPS fix decides: near the track, within the stretch the train calls on (plus a margin for the line
  // beyond), it is on this line; anywhere else it is on another line that shares some of these stations
  if (t.gps) {
    const fixAt = Date.parse(t.gps.at ?? '')
    const age = Number.isNaN(fixAt) ? null : Math.max(0, (now - fixAt) / 1000)
    if (age == null || age <= GPS_STALE_S) {
      const { i, off } = nearestSample(data, t.gps.lat, t.gps.lon)
      const dist = data.distance[i]
      if (off > GPS_MAX_OFF_M || dist < lo - 10_000 || dist > hi + 10_000) return null
      const here = calls.find(c => c.status === 'AT_PLATFORM' && Math.abs(where.get(c.code)! - dist) < 2000)
      return { ...base, i, dist, from: 'gps', fixAgeS: age, ...(here ? { at: here.code } : {}), next: nextAfter(dist) }
    }
  }

  // otherwise from the times: standing at a station, or between the last one left and the next one ahead
  for (let k = 0; k < calls.length; k++) {
    const c = calls[k], a = callArr(c), dpt = callDep(c), dist = where.get(c.code)!
    if (!Number.isNaN(a) && !Number.isNaN(dpt) && a <= now && now <= dpt && !c.pass) return { ...base, i: sampleAt(data, dist), dist, from: 'times', fixAgeS: null, at: c.code, next: nextAfter(dist) }
    const n = calls[k + 1]; if (!n) break
    if (c.seq != null && n.seq != null && n.seq !== c.seq + 1) continue   // it stops off this line in between
    const leave = callDep(c), reach = callArr(n)
    if (Number.isNaN(leave) || Number.isNaN(reach) || reach <= leave || now < leave || now >= reach) continue
    const da = dist, db = where.get(n.code)!
    const pos = da + (db - da) * (now - leave) / (reach - leave)
    return { ...base, i: sampleAt(data, pos), dist: pos, from: 'times', fixAgeS: null, next: { code: n.code, at: reach } }
  }
  // the one station the boards saw it at, with the feed saying it is there now
  const here = calls.find(c => c.status === 'AT_PLATFORM')
  if (here) { const dist = where.get(here.code)!; return { ...base, i: sampleAt(data, dist), dist, from: 'times', fixAgeS: null, at: here.code, next: nextAfter(dist) } }
  return null
}

/** Every train in the feed that is on the route now, in route order. */
export function placeAll(trains: LiveTrain[], data: RouteData, now: number): PlacedTrain[] {
  const where = stationDistances(data)
  const out: PlacedTrain[] = []
  const seen = new Set<string>()
  for (const t of trains) {
    if (seen.has(t.id)) continue
    const p = placeTrain(t, data, where, now)
    if (p) { out.push(p); seen.add(t.id) }
  }
  return out.sort((a, b) => a.dist - b.dist)
}
