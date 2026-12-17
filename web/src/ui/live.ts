/** Live trains: the trains running on this line now, on the map, on the journey strip and in the Live trains panel,
 *  each with the connection the simulation predicts where it is. Following one moves the simulation to it and keeps it
 *  there, and the panel shows what it meets next: the Wi-Fi ahead and its remaining stops on this route. */
import { IconLayer, ScatterplotLayer, TextLayer } from '@deck.gl/layers'
import type { Layer, PickingInfo } from '@deck.gl/core'
import { esc } from '../html'
import { aheadOf, describeAhead, nextTrouble, AHEAD_S, type Ahead } from '../live/ahead'
import { AMTRAKER_ATTRIBUTION, AMTRAKER_URL, fromAmtraker, type LiveCall, type LiveFeed, type LiveTrain } from '../live/feed'
import { placeAll, type PlacedTrain } from '../live/place'
import { poseAt } from '../map/environment'
import { labelFace } from '../map/layers'
import { CLASS_VARS, WIFI_CLASSES, palette, wifiToClass } from '../sim/classify'
import type { Store } from '../state'

const $ = (id: string) => document.getElementById(id)!
const REFRESH_MS = 60_000
const MOVE_MS = 10_000          // trains placed by their times move along between refreshes
const STORE_KEY = 'tls-live'
const OTHER = 'Other'           // trains the feed gives no operator for
const STOPS_SHOWN = 6
type Sort = 'line' | 'delay' | 'wifi'
const SORTS: Sort[] = ['line', 'delay', 'wifi']
// a train's front, drawn in the ring colour on the disc that carries the connection's colour
const GLYPH = { id: 'train', width: 48, height: 48, mask: true, url: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">'
  + '<path d="M8.5 4h7a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3h-7a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3Z"/><path d="M5.5 10.5h13M9.5 17l-1.8 3M14.5 17l1.8 3"/></svg>')}` }

export interface LiveHooks {
  seek(t: number): void
  setSpeed(v: number): void
  setPlaying(on: boolean): void
}
/** A live train on the journey strip. */
export interface StripMark { id: string; m: number; dir: 1 | -1; on: boolean; label: string; text: string }
interface Marker { live: true; p: PlacedTrain; position: [number, number, number]; cls: number; text: string }

const title = (s: string) => s.charAt(0) + s.slice(1).toLowerCase()
const bits = (v: number) => { let n = 0; while (v) { n += v & 1; v >>>= 1 } return n }
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`
export const delayText = (d: number | null) => (d == null ? '' : Math.abs(d) <= 1 ? 'on time' : d > 0 ? `${d} min late` : `${-d} min early`)
/** The short form on a badge: On time, +4, −2. */
const delayBadge = (d: number) => (Math.abs(d) <= 1 ? 'On time' : d > 0 ? `+${d}` : `−${-d}`)
const inMin = (ms: number) => { const m = Math.round(ms / 60000); return m <= 0 ? 'now' : m < 90 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}` }
const read = (key: string): unknown => { try { return JSON.parse(localStorage.getItem(key) ?? 'null') } catch { return null } }
const write = (key: string, v: unknown) => { try { v == null ? localStorage.removeItem(key) : localStorage.setItem(key, JSON.stringify(v)) } catch {} }

export function initLive(store: Store, hooks: LiveHooks) {
  const meta = store.state.data.meta
  const country = (meta.route.country || 'GB').toUpperCase()
  const codes = [...new Set(meta.stations.map(s => (s.crs ?? '').toUpperCase()).filter(c => /^[A-Z0-9]{2,8}$/.test(c)))]
  const nameOf = new Map(meta.stations.map(s => [(s.crs ?? '').toUpperCase(), s.name]))
  const name = (code: string) => nameOf.get(code) ?? code
  const box = $('ly_live') as HTMLInputElement, list = $('liveList'), status = $('liveStatus'), src = $('liveSrc'), sum = $('liveSum')
  const chip = $('liveChip'), chipText = $('liveChipText'), tools = $('liveTools')
  const opField = $('liveOpField'), opSel = $('liveOp') as HTMLSelectElement, sortField = $('liveSortField'), sortSel = $('liveSort') as HTMLSelectElement

  let enabled = true
  try { enabled = localStorage.getItem(STORE_KEY) !== 'off' } catch {}
  box.checked = enabled
  let feed: LiveFeed | null = null, failed = '', placed: PlacedTrain[] = []
  let following: string | null = null, lastFetch = 0, timer = 0, inFlight = false, version = 0, ourSeek = false
  // the followed GB train's full calls, from a service query (the boards only see it at the stations they ask)
  const detail = new Map<string, LiveCall[]>()

  // the operator filter (null shows every train) is kept per route, as each line has its own operators; the sort for all
  const opsKey = `${STORE_KEY}-ops:${meta.route.id}`, sortKey = `${STORE_KEY}-sort`
  const opOf = (t: LiveTrain) => t.operator?.trim() || OTHER
  const savedOp = read(opsKey), firstOp = Array.isArray(savedOp) ? savedOp[0] : savedOp   // an earlier version kept a list
  let only: string | null = typeof firstOp === 'string' && firstOp && firstOp.length <= 60 ? firstOp : null
  const savedSort = read(sortKey)
  let sort: Sort = SORTS.includes(savedSort as Sort) ? savedSort as Sort : 'line'
  sortSel.value = sort
  const shown = () => (only ? placed.filter(p => opOf(p.train) === only) : placed)

  // ---- the feed --------------------------------------------------------------------------------
  const load = async (): Promise<LiveFeed> => {
    if (country === 'US') {
      // Amtraker needs no key and is open to browsers; the site's /api/live is the fallback
      try {
        const r = await fetch(AMTRAKER_URL, { signal: AbortSignal.timeout(15_000) })
        if (r.ok) return { status: 'ok', source: 'Amtraker', attribution: AMTRAKER_ATTRIBUTION, fetchedAt: new Date().toISOString(), trains: fromAmtraker(await r.json(), new Set(codes)) }
      } catch {}
    }
    const r = await fetch(`api/live?country=${encodeURIComponent(country)}&stations=${codes.join(',')}`, { signal: AbortSignal.timeout(30_000) })
    if (!(r.headers.get('content-type') ?? '').includes('json')) throw new Error(r.ok || r.status === 404 ? 'no-api' : `HTTP ${r.status}`)
    return await r.json() as LiveFeed
  }
  const loadDetail = async (id: string) => {
    if (country !== 'GB') return
    try {
      const r = await fetch(`api/live?country=GB&service=${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(20_000) })
      const f = (r.headers.get('content-type') ?? '').includes('json') ? await r.json() as LiveFeed : null
      const t = f?.status === 'ok' ? f.trains.find(x => x.id === id) : undefined
      if (t?.calls?.length && following === id) { detail.set(id, t.calls); version++; render() }
    } catch {}
  }
  const poll = async () => {
    clearTimeout(timer)
    if (!enabled || inFlight) return
    if (document.visibilityState === 'hidden') { timer = window.setTimeout(poll, REFRESH_MS); return }
    inFlight = true
    let wait = REFRESH_MS
    try {
      feed = await load(); failed = ''
      if (feed.status === 'rate_limited' && feed.retryAfterS) wait = Math.max(REFRESH_MS, feed.retryAfterS * 1000)
      else if (feed.status === 'no_key' || feed.status === 'unsupported') wait = 30 * 60_000   // nothing will change soon
    } catch (e) {
      failed = (e as Error).message === 'no-api' ? 'no-api' : (e as Error).name === 'TimeoutError' ? 'the feed took too long to answer' : String((e as Error).message || e)
      if (failed === 'no-api') wait = 30 * 60_000
    }
    inFlight = false; lastFetch = Date.now()
    place(true)
    if (following && feed?.status === 'ok') loadDetail(following)
    if (enabled) timer = window.setTimeout(poll, wait)
  }

  // ---- placing, following ----------------------------------------------------------------------
  const place = (fresh = false) => {
    placed = enabled && feed?.status === 'ok' ? placeAll(feed.trains, store.state.data, Date.now()) : []
    version++
    if (following) {
      const p = placed.find(x => x.train.id === following)
      if (!p) { const gone = following; stopFollowing(); render(`${labelOf(gone)} has left the line or stopped reporting.`); return }
      if (fresh) goTo(p, false)
    }
    render()
  }
  const labels = new Map<string, string>()
  const labelOf = (id: string) => labels.get(id) ?? 'The train'
  const goTo = (p: PlacedTrain, first: boolean) => {
    ourSeek = true
    hooks.seek(store.state.data.t[p.i])
    ourSeek = false
    // the simulation runs one way: a train in that direction plays along in real time, one coming the other way holds
    // (only when following starts: play / pause stays the viewer's after that)
    if (first) { hooks.setPlaying(p.dir === 1); if (p.dir === 1) hooks.setSpeed(1) }
  }
  const follow = (id: string | null) => {
    if (!id || id === following) { stopFollowing(); render(); return }
    const p = shown().find(x => x.train.id === id); if (!p) return
    following = id
    if (store.state.camera !== 'chase') store.set({ camera: 'chase' })
    goTo(p, true); version++; render()
    loadDetail(id)
    // where the panel covers the map (phones), close it so the train and the chip are in view
    if (matchMedia('(max-width: 900px)').matches && document.getElementById('app')?.dataset.panel === 'live') document.querySelector<HTMLElement>('.rail-btn[data-panel="live"]')?.click()
  }
  const stopFollowing = () => { following = null; version++ }
  // taking the clock back (scrubbing, a station jump, the arrow keys) stops following
  store.on((_, changed) => { if (changed.has('t') && !ourSeek && following) { stopFollowing(); render() } })

  // ---- what each train has now, and what the followed one meets next ---------------------------
  const readout = (p: PlacedTrain) => {
    const sim = store.state.sim, i = p.i
    const wc = sim.wifiClass[i], links = bits(sim.active[i])
    return { wc, mbps: Math.round(sim.bonded[i]), text: `${title(WIFI_CLASSES[wc])} · ${sim.bonded[i].toFixed(0)} Mbps · ${plural(links, 'link')}` }
  }
  const stationNear = (dist: number, within: number) => {
    let best: string | null = null, bd = within
    for (const s of meta.stations) { const d = Math.abs(s.distance_m - dist); if (d <= bd) { bd = d; best = s.name } }
    return best
  }
  const whereShort = (p: PlacedTrain) => {
    if (p.at) return `At ${name(p.at)}`
    if (!p.next) return `km ${(p.dist / 1000).toFixed(0)}`
    const ms = p.next.at - Date.now()
    return `${name(p.next.code)} ${ms > 30_000 ? inMin(ms) : 'next'}`
  }
  const near = (p: PlacedTrain) => { if (p.at) return `at ${name(p.at)}`; const s = stationNear(p.dist, 8000); return s ? `near ${s}` : `at km ${(p.dist / 1000).toFixed(0)}` }
  const sourceText = (p: PlacedTrain) => (p.from === 'gps' ? (p.fixAgeS == null ? 'GPS' : `GPS ${p.fixAgeS < 90 ? 'just now' : `${Math.round(p.fixAgeS / 60)} min ago`}`) : 'from times')
  let ahead: { id: string; v: number; a: Ahead } | null = null
  const aheadFor = (p: PlacedTrain): Ahead => {
    if (ahead?.id === p.train.id && ahead.v === version) return ahead.a
    // its full calls where they were fetched and run along this route, else the ones the boards saw
    const full = detail.get(p.train.id), useFull = !!full?.some(c => nameOf.has(c.code))
    const a = aheadOf(p, useFull ? full! : p.train.calls, store.state.data, store.state.sim.wifiClass, Date.now(), { complete: country !== 'GB' || useFull })
    ahead = { id: p.train.id, v: version, a }
    return a
  }
  // a stretch's name: the tunnel it is in, else a station near it
  const placeOf = (from: number, to: number) => {
    const lo = Math.min(from, to), hi = Math.max(from, to)
    for (const t of meta.tunnels) if (t.to_m >= lo && t.from_m <= hi && t.name) return t.name
    const s = stationNear((lo + hi) / 2, 3000)
    return s ? `near ${s}` : null
  }

  // ---- panel -----------------------------------------------------------------------------------
  const bars = (wc: number) => {
    const on = 4 - Math.min(4, wc)           // Excellent 4 … Outage 0
    return `<span class="lr-bars" aria-hidden="true">${[0, 1, 2, 3].map(b => `<i${b < on ? ' class="on"' : ''}></i>`).join('')}</span>`
  }
  const row = (p: PlacedTrain) => {
    const t = p.train, r = readout(p), on = t.id === following
    const towards = t.destination ? `to ${t.destination}` : `to ${(p.dir === 1 ? meta.stations[meta.stations.length - 1] : meta.stations[0])?.name ?? ''}`
    const d = p.delay
    const badge = d == null ? '' : `<span class="lr-delay${d > 5 ? ' late' : d > 1 ? ' behind' : ''}"><span aria-hidden="true">${delayBadge(d)}</span><span class="sr">, ${esc(delayText(d))}</span></span>`
    return `<li${on ? ' class="on"' : ''}><button type="button" class="live-row${on ? ' on' : ''}" data-train="${esc(t.id)}" aria-pressed="${on}" title="${on ? 'Stop following' : 'Follow this train: the simulation moves to it'}">
        <span class="lr-1"><b>${esc(t.label)}</b><span class="lr-dest">${esc(towards)}</span>${badge}</span>
        <span class="lr-2"><span class="lr-where">${esc(whereShort(p))}</span><span class="lr-wifi" style="--c: var(${CLASS_VARS[wifiToClass(r.wc)]})" title="Wi-Fi ${esc(r.text)}">${bars(r.wc)}${r.mbps}<span class="sr"> Mbps, Wi-Fi ${esc(title(WIFI_CLASSES[r.wc]))}</span></span></span>
      </button>${on ? detailHtml(p) : ''}</li>`
  }
  const detailHtml = (p: PlacedTrain) => {
    const a = aheadFor(p), t = p.train, now = Date.now(), span = AHEAD_S
    const lines = describeAhead(a, placeOf, dist => stationNear(dist, 2500), name)
    const pct = (s: number) => (Math.max(0, Math.min(1, s / span)) * 100).toFixed(2)
    // a short outage is still drawn wide enough to see
    const segs = a.stretches.map(x => `<i${x.wc >= 3 ? ' class="bad"' : ''} style="left:${pct(x.start)}%;width:${Math.max(x.wc >= 3 ? 1.5 : 0.6, Number(pct(x.end)) - Number(pct(x.start))).toFixed(2)}%;--c: var(${CLASS_VARS[wifiToClass(x.wc)]})"></i>`).join('')
    const ticks = a.stops.filter(s => s.at - now > 0 && s.at - now < span * 1000).map(s => `<b style="left:${pct((s.at - now) / 1000)}%"></b>`).join('')
    const stops = a.stops.filter(s => Number.isNaN(s.at) || s.at > now - 60_000)
    const stopsHtml = stops.slice(0, STOPS_SHOWN).map(s => `<li><span class="ls-name">${esc(name(s.code))}</span><span class="ls-at">${Number.isNaN(s.at) ? '' : esc(inMin(s.at - now))}</span>`
      + `<span class="ls-late${s.late != null && s.late > 5 ? ' late' : ''}">${s.late == null ? '' : `<span aria-hidden="true">${delayBadge(s.late)}</span><span class="sr">${esc(delayText(s.late))}</span>`}</span></li>`).join('')
    const more = stops.length > STOPS_SHOWN ? `<p class="ld-more">and ${plural(stops.length - STOPS_SHOWN, 'more stop')} on this route</p>` : ''
    const foot = [t.operator, t.origin && t.destination ? `${t.origin} → ${t.destination}` : '', sourceText(p)].filter(Boolean).join(' · ')
    return `<div class="live-detail">
      <p class="ld-h">Next ${span / 60} min</p>
      ${a.stretches.length ? `<div class="ld-strip" role="img" aria-label="${esc(lines.join('. '))}">${segs}${ticks}</div><div class="ld-axis" aria-hidden="true"><span>now</span><span>${span / 120} min</span><span>${span / 60} min</span></div>` : ''}
      ${lines.length ? `<ul class="ld-lines">${lines.map(l => `<li>${esc(l)}</li>`).join('')}</ul>` : '<p class="ld-more">No times for it further along this route.</p>'}
      ${stopsHtml ? `<p class="ld-h">Next stops on this route</p><ol class="ld-stops">${stopsHtml}</ol>${more}` : ''}
      <p class="ld-foot">${esc(foot)}</p>
    </div>`
  }
  const summaryHtml = (xs: PlacedTrain[]) => {
    if (!xs.length) return ''
    const sim = store.state.sim, n = [0, 0, 0, 0, 0]
    for (const p of xs) n[sim.wifiClass[p.i]]++
    const parts = n.map((c, wc) => (c ? `<span class="ls-i"><i style="--c: var(${CLASS_VARS[wifiToClass(wc)]})"></i>${c} ${title(WIFI_CLASSES[wc])}</span>` : '')).filter(Boolean)
    const bad = xs.filter(p => sim.wifiClass[p.i] >= 3)
    const named = bad.slice(0, 2).map(p => `${p.train.label} ${sim.wifiClass[p.i] === 4 ? 'in an outage' : 'on a poor connection'} ${near(p)}`)
    if (bad.length > 2) named.push(`${bad.length - 2} more`)
    return `<span class="ls-row"><span class="ls-h">Now</span>${parts.join('')}</span>${named.length ? `<span class="ls-bad">${esc(named.join('; '))}</span>` : ''}`
  }
  const sorted = (xs: PlacedTrain[]) => {
    const sim = store.state.sim
    return [...xs].sort((a, b) => sort === 'delay' ? (b.delay ?? -1e9) - (a.delay ?? -1e9) || a.dist - b.dist
      : sort === 'wifi' ? sim.wifiClass[b.i] - sim.wifiClass[a.i] || sim.bonded[a.i] - sim.bonded[b.i] || a.dist - b.dist
      : a.dist - b.dist)
  }
  let opsHtml = '', sumHtml = ''
  const render = (note?: string) => {
    box.checked = enabled
    src.textContent = feed?.attribution ? `${feed.attribution}. The connection shown at each train is the simulation's prediction for that spot, not a measurement.` : ''
    const clock = lastFetch ? new Date(lastFetch).toTimeString().slice(0, 5) : ''
    const xs = shown()
    let msg: string
    if (!enabled) msg = 'Off. Tick the box to show the trains running on this line now.'
    else if (!lastFetch && inFlight) msg = 'Looking for trains…'
    else if (failed === 'no-api') msg = 'Live trains come from the published site (or npm run dev): this copy has no /api/live.'
    else if (failed) msg = `Live trains could not be loaded (${failed}). Trying again in a minute.`
    else if (!feed) msg = 'Looking for trains…'
    else if (feed.status !== 'ok') msg = feed.message ?? 'No live trains for this route.'
    else {
      const count = !placed.length ? 'No trains on this line right now'
        : !only ? `${plural(placed.length, 'train')} on this line`
        : xs.length ? `${xs.length} of ${plural(placed.length, 'train')} on this line`
        : `None from this operator right now (${plural(placed.length, 'train')} on this line)`
      msg = `${count} · updated ${clock}${feed.message ? `. ${feed.message}` : ''}`
    }
    const said = note ? `${note} ${msg}` : msg
    if (status.textContent !== said) status.textContent = said   // a live region: only a change is announced
    const s = enabled ? summaryHtml(xs) : ''
    if (s !== sumHtml) { sum.innerHTML = sumHtml = s; sum.hidden = !s }
    labels.clear()
    for (const p of placed) labels.set(p.train.id, p.train.label)
    renderTools()
    // the list is redrawn as the trains move: keep keyboard focus on the same train
    const focused = (document.activeElement as HTMLElement | null)?.closest?.('#liveList button[data-train]')?.getAttribute('data-train')
    const ends = [meta.stations[meta.stations.length - 1]?.name ?? 'the end of the line', meta.stations[0]?.name ?? 'the start of the line']
    list.innerHTML = ([1, -1] as const).map((dir, k) => {
      const group = sorted(xs.filter(p => p.dir === dir))
      if (!group.length) return ''
      return `<section class="live-grp"><h4 class="live-grp-h">Towards ${esc(ends[k])} <span>${group.length}</span></h4>
        <ol class="live-list" aria-label="Trains towards ${esc(ends[k])}">${group.map(row).join('')}</ol></section>`
    }).join('')
    if (focused) [...list.querySelectorAll<HTMLElement>('button[data-train]')].find(b => b.dataset.train === focused)?.focus()
    const f = following ? placed.find(x => x.train.id === following) : null
    chip.hidden = !f
    if (f) { const trouble = nextTrouble(aheadFor(f)); chipText.textContent = `Following ${f.train.label}${lateSuffix(f)} · ${readout(f).text}${trouble ? ` · ${trouble}` : ''}` }
  }
  // the Operator menu: every operator on the line now (and the one picked, if it has none right now), most trains first
  const renderTools = () => {
    const count = new Map<string, number>()
    for (const p of placed) count.set(opOf(p.train), (count.get(opOf(p.train)) ?? 0) + 1)
    if (only && !count.has(only)) count.set(only, 0)
    const names = [...count.keys()].sort((a, b) => (a === OTHER ? 1 : 0) - (b === OTHER ? 1 : 0) || count.get(b)! - count.get(a)! || a.localeCompare(b))
    // nothing to choose between: off, no trains, or one operator and no filter set
    const html = !enabled || !placed.length || (count.size < 2 && !only) ? ''
      : `<option value="">All (${placed.length})</option>` + names.map(o => `<option value="${esc(o)}">${esc(o)} (${count.get(o)})</option>`).join('')
    opField.hidden = !html
    if (html !== opsHtml) opSel.innerHTML = opsHtml = html   // unchanged: leave the menu alone (it may be open)
    opSel.value = only ?? ''
    sortField.hidden = !enabled || shown().length < 2
    tools.hidden = opField.hidden && sortField.hidden
  }
  const pickOp = (op: string | null) => {
    only = op
    write(opsKey, only)
    // a followed train that the filter now hides is let go
    if (following && !shown().some(p => p.train.id === following)) stopFollowing()
    version++; render()
  }
  const lateSuffix = (p: PlacedTrain) => { const d = delayText(p.delay); return d ? ` · ${d}` : '' }

  list.addEventListener('click', e => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-train]')
    if (b) follow(b.dataset.train!)
  })
  $('liveChipStop').addEventListener('click', () => { stopFollowing(); render() })
  opSel.addEventListener('change', () => pickOp(opSel.value || null))
  sortSel.addEventListener('change', () => { sort = SORTS.includes(sortSel.value as Sort) ? sortSel.value as Sort : 'line'; write(sortKey, sort === 'line' ? null : sort); render() })
  box.addEventListener('change', () => {
    enabled = box.checked
    try { localStorage.setItem(STORE_KEY, enabled ? 'on' : 'off') } catch {}
    if (!enabled) { stopFollowing(); clearTimeout(timer); place() } else poll()
  })
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && enabled && Date.now() - lastFetch > REFRESH_MS) poll() })
  // trains placed by their times move along, and the followed one's forecast counts down
  window.setInterval(() => { if (enabled && feed?.status === 'ok' && (following || placed.some(p => p.from === 'times'))) place() }, MOVE_MS)
  // the readouts follow the scenario on screen
  store.on((_, changed) => { if (changed.has('sim')) { version++; render() } })
  render()
  if (enabled) poll()

  // ---- journey strip ---------------------------------------------------------------------------
  const strip = (): StripMark[] => (enabled ? shown().map(p => {
    const r = readout(p), d = delayText(p.delay)
    return { id: p.train.id, m: p.dist, dir: p.dir, on: p.train.id === following, label: p.train.label,
      text: `${p.train.label}${p.train.destination ? ` to ${p.train.destination}` : ''}${d ? ` · ${d}` : ''} · Wi-Fi ${r.text}` }
  }) : [])

  // ---- map -------------------------------------------------------------------------------------
  let cache: { key: string; layers: Layer[] } | null = null
  const layers = (useTerrain: boolean, zoom: number): Layer[] => {
    const trains = shown()
    if (!enabled || !trains.length) return []
    const showLabels = zoom >= 7.5   // further out they crowd the station names; the list and the tooltips name them
    const key = `${version}|${useTerrain}|${showLabels}|${store.state.theme}`
    if (cache?.key === key) return cache.layers
    const pal = palette(), st = store.state
    const marks: Marker[] = trains.map(p => {
      const pose = poseAt(st, p.dist, useTerrain)
      const late = p.delay != null && p.delay > 1 ? ` +${p.delay}` : ''
      return { live: true, p, position: [pose.lon, pose.lat, pose.z + 8], cls: wifiToClass(st.sim.wifiClass[p.i]), text: `${p.train.label}${late}` }
    })
    const fol = marks.filter(m => m.p.train.id === following)
    const ring = st.theme === 'dark' ? [15, 18, 21, 255] : [255, 255, 255, 255]
    const out: Layer[] = [
      new ScatterplotLayer<Marker>({ id: 'live-trains', data: marks, getPosition: m => m.position, radiusUnits: 'pixels', getRadius: 10,
        getFillColor: m => [...pal.cls[m.cls], 255] as any, stroked: true, getLineColor: ring as any, lineWidthUnits: 'pixels', getLineWidth: 2,
        pickable: true, autoHighlight: true, highlightColor: [255, 255, 255, 80], parameters: { depthTest: false } as any,
        onClick: info => { if (info.object) { follow(info.object.p.train.id); return true } return false } }),
      new IconLayer<Marker>({ id: 'live-glyphs', data: marks, getPosition: m => m.position, getIcon: () => GLYPH, getSize: 15, sizeUnits: 'pixels',
        getColor: [15, 18, 21, 255], billboard: true, parameters: { depthTest: false } as any }),
    ]
    if (fol.length) out.push(new ScatterplotLayer<Marker>({ id: 'live-follow', data: fol, getPosition: m => m.position, radiusUnits: 'pixels', getRadius: 16, filled: false, stroked: true,
      getLineColor: [...pal.accent, 255] as any, lineWidthUnits: 'pixels', getLineWidth: 2, parameters: { depthTest: false } as any }))
    const labelled = showLabels ? marks : fol
    if (labelled.length) out.push(new TextLayer<Marker>({ id: 'live-labels', data: labelled, getPosition: m => m.position, getText: m => m.text, getSize: 11, sizeUnits: 'pixels',
      getColor: [...pal.text, 255] as any, background: true, getBackgroundColor: (st.theme === 'dark' ? [15, 18, 21, 220] : [255, 255, 255, 225]) as any, backgroundPadding: [5, 2, 5, 2],
      getPixelOffset: [0, -16], getTextAnchor: 'middle', getAlignmentBaseline: 'bottom', fontFamily: labelFace(), fontWeight: 600, characterSet: 'auto', billboard: true, parameters: { depthTest: false } as any }))
    cache = { key, layers: out }
    return out
  }
  const tooltip = (info: PickingInfo): string | null => {
    const m = info.object as Marker | undefined
    if (!m?.live) return null
    const p = m.p, t = p.train, r = readout(p), late = delayText(p.delay)
    return `<b>${esc(t.label)}</b>${t.operator ? ` · ${esc(t.operator)}` : ''}${t.origin && t.destination ? `<br>${esc(t.origin)} → ${esc(t.destination)}` : ''}`
      + `<br>${esc(whereShort(p))}${late ? ` · ${esc(late)}` : ''} · ${esc(sourceText(p))}`
      + `<br>Predicted Wi-Fi here: <b>${esc(r.text)}</b><br><small>${p.train.id === following ? 'Following · click to stop' : 'Click to follow'}</small>`
  }
  return { layers, tooltip, strip, follow: (id: string) => follow(id), isFollowing: () => following != null }
}
