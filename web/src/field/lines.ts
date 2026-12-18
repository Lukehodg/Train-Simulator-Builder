/** The simulator's lines, cut down for the field test to find which line (and so which train) a phone is on: each
 *  route's track simplified to within ~150 m, with how far along it each point is, and its stations. Made at build
 *  time from the route bundles' meta.json (vite.config.ts), one file per country: field/lines-GB.json. */

export interface FieldLine {
  id: string
  name: string
  operator: string
  country: string
  from: string
  to: string
  len: number                       // metres
  pts: number[]                     // lon, lat, lon, lat, ... (5 decimal places: about a metre)
  d: number[]                       // metres along the route at each point
  st: [string, string, number][]    // station code, name, metres along
}

export const linesPath = (country: string) => `field/lines-${country}.json`
export const SIMPLIFY_M = 150

const RAD = Math.PI / 180, R = 6371008.8

/** Douglas–Peucker on local metres: the indices of the points to keep (first and last always). */
export function simplify(lon: number[], lat: number[], tolM = SIMPLIFY_M): number[] {
  const n = lon.length
  if (n <= 2) return [...Array(n).keys()]
  const k = Math.cos((lat.reduce((s, x) => s + x, 0) / n) * RAD) * RAD * R, ky = RAD * R
  const keep = new Uint8Array(n); keep[0] = keep[n - 1] = 1
  const stack: [number, number][] = [[0, n - 1]]
  while (stack.length) {
    const [a, b] = stack.pop()!
    const ax = lon[a] * k, ay = lat[a] * ky, bx = lon[b] * k, by = lat[b] * ky
    const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy
    let far = -1, fd = tolM
    for (let i = a + 1; i < b; i++) {
      const px = lon[i] * k - ax, py = lat[i] * ky - ay
      const t = L ? Math.max(0, Math.min(1, (px * dx + py * dy) / L)) : 0
      const d = Math.hypot(px - t * dx, py - t * dy)
      if (d > fd) { fd = d; far = i }
    }
    if (far > 0) { keep[far] = 1; stack.push([a, far], [far, b]) }
  }
  const out: number[] = []
  for (let i = 0; i < n; i++) if (keep[i]) out.push(i)
  return out
}

interface MetaLike {
  route: { id: string; name?: string; operator?: string; country?: string; sample_spacing_m?: number }
  length_m?: number
  line?: [number, number][]
  stations?: { crs?: string; name?: string; distance_m: number }[]
}

/** One route's line from its meta.json. `line` holds every third route sample, so point k is 3k samples along. */
export function lineFromMeta(m: MetaLike, from = '', to = ''): FieldLine | null {
  const line = m.line ?? []
  if (line.length < 2) return null
  const step = 3 * (m.route.sample_spacing_m || 50)
  const len = m.length_m ?? step * (line.length - 1)
  const keep = simplify(line.map(p => p[0]), line.map(p => p[1]))
  const r5 = (x: number) => Math.round(x * 1e5) / 1e5
  const stations = (m.stations ?? []).filter(s => s.crs)
  return {
    id: m.route.id, name: m.route.name ?? m.route.id, operator: m.route.operator ?? '', country: (m.route.country ?? 'GB').toUpperCase(),
    from: from || stations[0]?.name || '', to: to || stations.at(-1)?.name || '', len: Math.round(len),
    pts: keep.flatMap(i => [r5(line[i][0]), r5(line[i][1])]),
    d: keep.map(i => Math.round(Math.min(len, i * step))),
    st: stations.map(s => [String(s.crs).toUpperCase(), s.name ?? String(s.crs), Math.round(s.distance_m)]),
  }
}
