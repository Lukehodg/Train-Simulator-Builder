/** Live trains: the trains running on this line now, on the map and in the Live trains panel, each with the
 *  connection the simulation predicts where it is. Following one moves the simulation to it and keeps it there. */
import { IconLayer, ScatterplotLayer, TextLayer } from '@deck.gl/layers'
import type { Layer, PickingInfo } from '@deck.gl/core'
import { esc } from '../html'
import { AMTRAKER_ATTRIBUTION, AMTRAKER_URL, fromAmtraker, type LiveFeed } from '../live/feed'
import { placeAll, type PlacedTrain } from '../live/place'
import { poseAt } from '../map/environment'
import { labelFace } from '../map/layers'
import { CLASS_VARS, WIFI_CLASSES, palette, wifiToClass } from '../sim/classify'
import type { Store } from '../state'
import type { LiveTrain } from '../live/feed'

const $ = (id: string) => document.getElementById(id)!
const REFRESH_MS = 60_000
const MOVE_MS = 10_000          // trains placed by their times move along between refreshes
const STORE_KEY = 'tls-live'
const OTHER = 'Other'           // trains the feed gives no operator for
// a train's front, drawn in the ring colour on the disc that carries the connection's colour
const GLYPH = { id: 'train', width: 48, height: 48, mask: true, url: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">'
  + '<path d="M8.5 4h7a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3h-7a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3Z"/><path d="M5.5 10.5h13M9.5 17l-1.8 3M14.5 17l1.8 3"/></svg>')}` }

export interface LiveHooks {
  seek(t: number): void
  setSpeed(v: number): void
  setPlaying(on: boolean): void
}
interface Marker { live: true; p: PlacedTrain; position: [number, number, number]; cls: number; text: string }

const title = (s: string) => s.charAt(0) + s.slice(1).toLowerCase()
const bits = (v: number) => { let n = 0; while (v) { n += v & 1; v >>>= 1 } return n }
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`
export const delayText = (d: number | null) => (d == null ? '' : Math.abs(d) <= 1 ? 'on time' : d > 0 ? `${d} min late` : `${-d} min early`)

export function initLive(store: Store, hooks: LiveHooks) {
  const meta = store.state.data.meta
  const country = (meta.route.country || 'GB').toUpperCase()
  const codes = [...new Set(meta.stations.map(s => (s.crs ?? '').toUpperCase()).filter(c => /^[A-Z0-9]{2,8}$/.test(c)))]
  const nameOf = new Map(meta.stations.map(s => [(s.crs ?? '').toUpperCase(), s.name]))
  const box = $('ly_live') as HTMLInputElement, list = $('liveList'), status = $('liveStatus'), src = $('liveSrc')
  const chip = $('liveChip'), chipText = $('liveChipText'), ops = $('liveOps')

  let enabled = true
  try { enabled = localStorage.getItem(STORE_KEY) !== 'off' } catch {}
  box.checked = enabled
  let feed: LiveFeed | null = null, failed = '', placed: PlacedTrain[] = []
  let following: string | null = null, lastFetch = 0, timer = 0, inFlight = false, version = 0, ourSeek = false

  // the operator filter: none picked shows every train; it is kept per route, as each line has its own operators
  const opsKey = `${STORE_KEY}-ops:${meta.route.id}`
  const opOf = (t: LiveTrain) => t.operator?.trim() || OTHER
  let only = new Set<string>()
  try {
    const saved = JSON.parse(localStorage.getItem(opsKey) ?? '[]')
    if (Array.isArray(saved)) only = new Set(saved.filter((x): x is string => typeof x === 'string' && x.length <= 60).slice(0, 30))
  } catch {}
  const shown = () => (only.size ? placed.filter(p => only.has(opOf(p.train))) : placed)
  let opsHtml = ''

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
    const p = placed.find(x => x.train.id === id); if (!p) return
    following = id
    if (store.state.camera !== 'chase') store.set({ camera: 'chase' })
    goTo(p, true); version++; render()
    // where the panel covers the map (phones), close it so the train and the chip are in view
    if (matchMedia('(max-width: 900px)').matches && document.getElementById('app')?.dataset.panel === 'live') document.querySelector<HTMLElement>('.rail-btn[data-panel="live"]')?.click()
  }
  const stopFollowing = () => { following = null; version++ }
  // taking the clock back (scrubbing, a station jump, the arrow keys) stops following
  store.on((_, changed) => { if (changed.has('t') && !ourSeek && following) { stopFollowing(); render() } })

  // ---- panel -----------------------------------------------------------------------------------
  const readout = (p: PlacedTrain) => {
    const sim = store.state.sim, i = p.i
    const wc = sim.wifiClass[i], links = bits(sim.active[i])
    return { wc, text: `${title(WIFI_CLASSES[wc])} · ${sim.bonded[i].toFixed(0)} Mbps · ${plural(links, 'link')}` }
  }
  const whereText = (p: PlacedTrain) => {
    if (p.at) return `At ${nameOf.get(p.at) ?? p.at}`
    const next = p.next ? nameOf.get(p.next.code) ?? p.next.code : null
    const mins = p.next ? Math.round((p.next.at - Date.now()) / 60000) : null
    return `km ${(p.dist / 1000).toFixed(0)}${next ? ` · ${next} ${mins != null && mins > 0 ? `in ${mins} min` : 'next'}` : ''}`
  }
  const sourceText = (p: PlacedTrain) => (p.from === 'gps' ? (p.fixAgeS == null ? 'GPS' : `GPS ${p.fixAgeS < 90 ? 'just now' : `${Math.round(p.fixAgeS / 60)} min ago`}`) : 'from times')
  const render = (note?: string) => {
    box.checked = enabled
    src.textContent = feed?.attribution ? `${feed.attribution}. The connection shown at each train is the simulation's prediction for that spot, not a measurement.` : ''
    const clock = lastFetch ? new Date(lastFetch).toTimeString().slice(0, 5) : ''
    let msg: string
    if (!enabled) msg = 'Off. Tick the box to show the trains running on this line now.'
    else if (!lastFetch && inFlight) msg = 'Looking for trains…'
    else if (failed === 'no-api') msg = 'Live trains come from the published site (or npm run dev): this copy has no /api/live.'
    else if (failed) msg = `Live trains could not be loaded (${failed}). Trying again in a minute.`
    else if (!feed) msg = 'Looking for trains…'
    else if (feed.status !== 'ok') msg = feed.message ?? 'No live trains for this route.'
    else {
      const n = shown().length
      const count = !placed.length ? 'No trains on this line right now'
        : !only.size ? `${plural(placed.length, 'train')} on this line`
        : n ? `${n} of ${plural(placed.length, 'train')} on this line`
        : `None from the operators picked (${plural(placed.length, 'train')} on this line)`
      msg = `${count} · updated ${clock}${feed.message ? `. ${feed.message}` : ''}`
    }
    const said = note ? `${note} ${msg}` : msg
    if (status.textContent !== said) status.textContent = said   // a live region: only a change is announced
    labels.clear()
    for (const p of placed) labels.set(p.train.id, p.train.label)
    // the list is redrawn as the trains move: keep keyboard focus on the same train
    renderOps()
    const focused = (document.activeElement as HTMLElement | null)?.closest?.('#liveList button[data-train]')?.getAttribute('data-train')
    list.innerHTML = shown().map(p => {
      const t = p.train, r = readout(p), on = t.id === following
      const towards = t.destination ? `to ${t.destination}` : p.dir === 1 ? `towards ${meta.stations[meta.stations.length - 1]?.name ?? ''}` : `towards ${meta.stations[0]?.name ?? ''}`
      const late = delayText(p.delay)
      return `<li><button type="button" class="live-row${on ? ' on' : ''}" data-train="${esc(t.id)}" aria-pressed="${on}" title="${on ? 'Stop following' : 'Follow this train: the simulation moves to it'}">
        <i class="live-dot" style="--c: var(${CLASS_VARS[wifiToClass(r.wc)]})" aria-hidden="true"></i>
        <span class="live-main"><b>${esc(t.label)}</b> <small>${esc(towards)}</small>
          <span class="live-sub">${esc(whereText(p))}${late ? ` · <span class="${p.delay != null && p.delay > 5 ? 'late' : ''}">${esc(late)}</span>` : ''}</span>
          <span class="live-sub">Wi-Fi ${esc(r.text)}</span>
          <span class="live-sub faint">${esc([t.operator, sourceText(p)].filter(Boolean).join(' · '))}${on ? ' · following' : ''}</span></span>
      </button></li>`
    }).join('')
    if (focused) [...list.querySelectorAll<HTMLElement>('button[data-train]')].find(b => b.dataset.train === focused)?.focus()
    const f = following ? placed.find(x => x.train.id === following) : null
    chip.hidden = !f
    if (f) chipText.textContent = `Following ${f.train.label}${lateSuffix(f)} · ${readout(f).text}`
  }
  // one chip per operator on the line now (and any picked that have none right now), most trains first
  const renderOps = () => {
    const count = new Map<string, number>()
    for (const p of placed) count.set(opOf(p.train), (count.get(opOf(p.train)) ?? 0) + 1)
    for (const o of only) if (!count.has(o)) count.set(o, 0)
    const names = [...count.keys()].sort((a, b) => (a === OTHER ? 1 : 0) - (b === OTHER ? 1 : 0) || count.get(b)! - count.get(a)! || a.localeCompare(b))
    const chipHtml = (op: string | null, label: string, n: number, on: boolean) =>
      `<button type="button" class="live-op" ${op == null ? 'data-all' : `data-op="${esc(op)}"`} aria-pressed="${on}">${esc(label)} <span class="live-op-n">${n}</span></button>`
    // nothing to choose between: off, no trains, or one operator and no filter set
    const html = !enabled || !placed.length || (count.size < 2 && !only.size) ? ''
      : chipHtml(null, 'All', placed.length, !only.size) + names.map(o => chipHtml(o, o, count.get(o)!, only.has(o))).join('')
    ops.hidden = !html
    if (html === opsHtml) return                     // unchanged: leave the buttons (and keyboard focus) alone
    const el = document.activeElement as HTMLElement | null
    const focused = el && ops.contains(el) ? (el.dataset.op ?? (el.hasAttribute('data-all') ? '' : null)) : null
    ops.innerHTML = opsHtml = html
    if (focused != null) [...ops.querySelectorAll<HTMLElement>('button')].find(b => (b.dataset.op ?? '') === focused)?.focus()
  }
  const pickOp = (op: string | null) => {
    if (op == null) only.clear()
    else if (only.has(op)) only.delete(op)
    else only.add(op)
    try { only.size ? localStorage.setItem(opsKey, JSON.stringify([...only])) : localStorage.removeItem(opsKey) } catch {}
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
  ops.addEventListener('click', e => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button.live-op')
    if (b) pickOp(b.hasAttribute('data-all') ? null : b.dataset.op ?? null)
  })
  box.addEventListener('change', () => {
    enabled = box.checked
    try { localStorage.setItem(STORE_KEY, enabled ? 'on' : 'off') } catch {}
    if (!enabled) { stopFollowing(); clearTimeout(timer); place() } else poll()
  })
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && enabled && Date.now() - lastFetch > REFRESH_MS) poll() })
  window.setInterval(() => { if (enabled && feed?.status === 'ok' && placed.some(p => p.from === 'times')) place() }, MOVE_MS)
  // the readouts follow the scenario on screen
  store.on((_, changed) => { if (changed.has('sim')) { version++; render() } })
  render()
  if (enabled) poll()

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
      + `<br>${esc(whereText(p))}${late ? ` · ${esc(late)}` : ''} · ${esc(sourceText(p))}`
      + `<br>Predicted Wi-Fi here: <b>${esc(r.text)}</b><br><small>${p.train.id === following ? 'Following · click to stop' : 'Click to follow'}</small>`
  }
  return { layers, tooltip, isFollowing: () => following != null }
}
