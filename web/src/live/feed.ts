/** Live train feeds in one shape, whichever country they come from. Shared by the viewer and the site's /api/live
 *  Worker, so nothing here touches the DOM. Every string in a feed comes from outside: render it with esc(). */

/** ISO 8601 times for one event at a station: booked, expected (forecast or estimate) and actual. */
export interface LiveTime { sch?: string; est?: string; act?: string }
export interface LiveCall {
  code: string               // the route's station code (CRS in GB, Amtrak's code in the US)
  arr?: LiveTime
  dep?: LiveTime
  pass?: boolean             // runs through without stopping
  cancelled?: boolean
  status?: string            // 'APPROACHING', 'AT_PLATFORM', 'DEPARTING' where the feed says
  seq?: number               // the stop's place in the train's whole journey, where the feed gives it all (Amtraker)
}
export interface LiveTrain {
  id: string                 // unique for this train on this day
  label: string              // 'Texas Eagle 21', '1P23'
  operator?: string
  origin?: string
  destination?: string
  gps?: { lat: number; lon: number; at?: string; heading?: string; speedKmh?: number }
  calls: LiveCall[]          // this route's stations only, in the order the train reaches them
}
export type FeedStatus = 'ok' | 'no_key' | 'unsupported' | 'unavailable' | 'rate_limited'
export interface LiveFeed {
  status: FeedStatus
  source: string             // 'Amtraker', 'Realtime Trains'
  attribution: string
  fetchedAt: string
  message?: string
  retryAfterS?: number
  trains: LiveTrain[]
}

export const AMTRAKER_URL = 'https://api-v3.amtraker.com/v3/trains'
export const AMTRAKER_ATTRIBUTION = 'Positions: Amtraker, an unofficial feed of Amtrak, VIA Rail and Brightline train data'
export const RTT_BASE = 'https://data.rtt.io'
export const RTT_ATTRIBUTION = 'Times: Realtime Trains (realtimetrains.co.uk), from Network Rail data'

const str = (v: unknown, max = 80): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const obj = (v: unknown): Record<string, any> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : undefined)

/** The most certain time known for an event: actual, else expected, else booked (ms, NaN when none). */
export const bestTime = (x?: LiveTime) => Date.parse(x?.act ?? x?.est ?? x?.sch ?? '')
/** When the train reaches / leaves a call (a pass has one time; a call with one side uses it for both). */
export const callArr = (c: LiveCall) => { const a = bestTime(c.arr); return Number.isNaN(a) ? bestTime(c.dep) : a }
export const callDep = (c: LiveCall) => { const d = bestTime(c.dep); return Number.isNaN(d) ? bestTime(c.arr) : d }

const byTime = (a: LiveCall, b: LiveCall) => {
  const x = callArr(a), y = callArr(b)
  return Number.isNaN(x) ? (Number.isNaN(y) ? 0 : 1) : Number.isNaN(y) ? -1 : x - y
}

/** Minutes late at the latest call with an actual time, else at the next expected one (null when unknown). */
export function delayMinutes(t: LiveTrain): number | null {
  const late = (x?: LiveTime, which: 'act' | 'est' = 'act') => {
    const v = x?.[which], s = x?.sch
    return v && s ? Math.round((Date.parse(v) - Date.parse(s)) / 60000) : null
  }
  for (let k = t.calls.length - 1; k >= 0; k--) {
    const c = t.calls[k], d = late(c.dep) ?? late(c.arr)
    if (d != null && !Number.isNaN(d)) return d
  }
  for (const c of t.calls) {
    const d = late(c.arr, 'est') ?? late(c.dep, 'est')
    if (d != null && !Number.isNaN(d)) return d
  }
  return null
}

/** Amtraker v3 /trains: { "<train number>": [train, ...] }. Keeps running trains that call at two or more of `codes`
 *  (a thruway bus stop is not a call). Amtraker gives a GPS fix every few minutes and, per station, actual times for
 *  the stations passed and estimates for the rest. */
export function fromAmtraker(raw: unknown, codes: Set<string>): LiveTrain[] {
  const out: LiveTrain[] = []
  const all = obj(raw); if (!all) return out
  for (const list of Object.values(all)) {
    if (!Array.isArray(list)) continue
    for (const x of list) {
      const t = obj(x); if (!t || t.trainState !== 'Active') continue
      const calls: LiveCall[] = []
      const stops = Array.isArray(t.stations) ? t.stations : []
      for (let seq = 0; seq < stops.length; seq++) {
        const s = obj(stops[seq]), code = str(s?.code, 8)?.toUpperCase()
        if (!s || !code || !codes.has(code) || s.bus === true) continue
        const passed = s.status === 'Departed', here = s.status === 'Station'
        calls.push({
          code,
          arr: { sch: str(s.schArr, 40), [passed || here ? 'act' : 'est']: str(s.arr, 40) },
          dep: { sch: str(s.schDep, 40), [passed ? 'act' : 'est']: str(s.dep, 40) },
          ...(here ? { status: 'AT_PLATFORM' } : {}),
          seq,
        })
      }
      if (calls.length < 2) continue
      const lat = num(t.lat), lon = num(t.lon), mph = num(t.velocity)
      const num_ = str(t.trainNum, 12) ?? ''
      out.push({
        id: str(t.trainID, 40) ?? num_,
        label: `${str(t.routeName, 60) ?? 'Train'} ${num_}`.trim(),
        operator: str(t.provider, 40), origin: str(t.origName), destination: str(t.destName),
        gps: lat != null && lon != null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180
          ? { lat, lon, at: str(t.lastValTS, 40) ?? str(t.updatedAt, 40), heading: str(t.heading, 4), speedKmh: mph != null ? mph * 1.609344 : undefined }
          : undefined,
        calls,
      })
    }
  }
  return out
}

const rttTime = (v: unknown): LiveTime | undefined => {
  const x = obj(v); if (!x) return undefined
  const t: LiveTime = { sch: str(x.scheduleAdvertised, 40) ?? str(x.scheduleInternal, 40), est: str(x.realtimeForecast, 40) ?? str(x.realtimeEstimate, 40), act: str(x.realtimeActual, 40) }
  return t.sch || t.est || t.act ? t : undefined
}

/** One call from RTT temporal data: a pass-only location is a pass; cancelled and diverted calls are marked. */
function rttCall(code: string, td: Record<string, any>, seq?: number): LiveCall {
  const arr = rttTime(td.arrival), dep = rttTime(td.departure), pass = rttTime(td.pass)
  const cancelled = td.displayAs === 'CANCELLED' || td.displayAs === 'DIVERTED' || (!!obj(td.arrival)?.isCancelled && !!obj(td.departure)?.isCancelled)
  return {
    code, arr: arr ?? pass, dep: dep ?? pass,
    ...(pass && !arr && !dep ? { pass: true } : {}), ...(cancelled ? { cancelled: true } : {}),
    ...(typeof td.status === 'string' ? { status: str(td.status, 20) } : {}),
    ...(seq != null ? { seq } : {}),
  }
}

/** A Realtime Trains /gb-nr/service answer: one train with every location it calls at or passes, in its order (`seq`
 *  numbers them, so a gap between two of a route's stations shows where it leaves the route). Locations without a
 *  station code (junctions) count in the order but are not kept. */
export function fromRttService(body: unknown, id: string): LiveTrain | null {
  const s = obj(obj(body)?.service), md = obj(s?.scheduleMetadata)
  if (!s || !md || !Array.isArray(s.locations)) return null
  const place = (v: unknown) => str(obj(obj(Array.isArray(v) ? v[0] : undefined)?.location)?.description)
  const calls: LiveCall[] = []
  s.locations.slice(0, 400).forEach((y: unknown, seq: number) => {
    const l = obj(y), codes = obj(l?.location)?.shortCodes
    const code = Array.isArray(codes) ? str(codes[0], 8)?.toUpperCase() : undefined
    if (l && code && /^[A-Z0-9]{2,8}$/.test(code)) calls.push(rttCall(code, obj(l.temporalData) ?? {}, seq))
  })
  return { id, label: str(md.trainReportingIdentity, 8) ?? str(md.identity, 12) ?? 'Train', operator: str(obj(md.operator)?.name, 60), origin: place(s.origin), destination: place(s.destination), calls }
}

/** Realtime Trains /gb-nr/location boards, one per station: the same train turns up on several boards, and those
 *  sightings together are its calls on this route. Keeps passenger trains seen at two or more of the stations, or at
 *  one with a live status (at the platform, approaching). */
export function fromRttBoards(boards: { code: string; body: unknown }[]): LiveTrain[] {
  const byId = new Map<string, LiveTrain>()
  for (const b of boards) {
    const services = obj(b.body)?.services
    if (!Array.isArray(services)) continue
    for (const y of services) {
      const s = obj(y), md = obj(s?.scheduleMetadata); if (!s || !md) continue
      if (md.inPassengerService === false || (md.modeType && md.modeType !== 'TRAIN')) continue
      const id = str(md.uniqueIdentity) ?? [str(md.identity), str(md.departureDate)].filter(Boolean).join(':')
      if (!id) continue
      const td = obj(s.temporalData) ?? {}
      let t = byId.get(id)
      if (!t) {
        const place = (v: unknown) => str(obj(obj(Array.isArray(v) ? v[0] : undefined)?.location)?.description)
        t = { id, label: str(md.trainReportingIdentity, 8) ?? str(md.identity, 12) ?? 'Train', operator: str(obj(md.operator)?.name, 60), origin: place(s.origin), destination: place(s.destination), calls: [] }
        byId.set(id, t)
      }
      t.calls.push(rttCall(b.code, td))
    }
  }
  const out: LiveTrain[] = []
  for (const t of byId.values()) {
    t.calls.sort(byTime)   // the boards come in route order, not in the train's
    if (t.calls.length >= 2 || t.calls.some(c => c.status)) out.push(t)
  }
  return out
}
