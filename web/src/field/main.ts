/** Field test (field.html): measure the connection on a train from a phone, and keep the readings to calibrate the
 *  simulator with (`tcs train`). Every `every` seconds: the network the phone's connection goes through, the latency
 *  to this site, a timed download from it and the phone's position. The train is found from the position and the live
 *  train times (detect.ts). Runs stay in this browser's storage until deleted; each exports as CSV and can be sent to
 *  the site's store, which the weekly training workflow learns from. */
import '../tokens.css'
import './field.css'
import {
  BAND_LABEL, BLOB_PATH, CAP_MB, COUNTRY_LABEL, EVERY_S, MODES, NETWORKS, NOT_THE_LINK, PING_PATH, WIFI_NETWORK,
  band, download, fileName, latency, mbPerHour, metres, summary, toCsv,
  type Country, type Mode, type Row, type Run, type TrainPick,
} from './measure'
import { agrees, seen, seenLabel, type Isp, type Seen } from './isp'
import { MAX_OFF_M, describe, direction, gapText, locate, match, nearCodes, type Detected, type Guess, type OnLine } from './detect'
import { linesPath, type FieldLine } from './lines'
import { APPS, MAX_FILE_BYTES, type App } from './server'
import { AMTRAKER_URL, fromAmtraker, type LiveFeed, type LiveTrain } from '../live/feed'

interface Setup { country: Country; mode: Mode; network: string; service: string; every: number; capMb: number; autoSend: boolean; app: App }
interface Fix { lat: number; lon: number; acc: number; at: number; kmh: number | null }

const SETUP_KEY = 'tls-field-setup', RUNS_KEY = 'tls-field-runs', THEME_KEY = 'tls-theme'
const BARS = 48
const MAX_KMH = 400                 // faster than any train here: a speed above it is a GPS jump
const NET_VAR: Record<string, string> = { EE: '--net-ee', O2: '--net-o2', Vodafone: '--net-vodafone', Three: '--net-three', Telekom: '--net-telekom', 'AT&T': '--net-att', Verizon: '--net-verizon', 'T-Mobile': '--net-tmobile' }

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const read = (k: string) => { try { return localStorage.getItem(k) } catch { return null } }
const write = (k: string, v: string) => { try { localStorage.setItem(k, v); return true } catch { return false } }
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))
const fmtMbps = (m: number) => (m < 10 ? m.toFixed(1) : String(Math.round(m)))
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
const day = (iso: string) => new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const duration = (min: number) => (min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`)

// ---------------------------------------------------------------- theme: the viewer's choice, else the phone's
const metaTheme = document.querySelector('meta[name="theme-color"]')
function setTheme(t: 'light' | 'dark') {
  document.documentElement.dataset.theme = t
  metaTheme?.setAttribute('content', t === 'dark' ? '#0f1215' : '#ffffff')
}
const savedTheme = read(THEME_KEY)
setTheme(savedTheme === 'light' || savedTheme === 'dark' ? savedTheme : matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark')
$('btnTheme').addEventListener('click', () => {
  const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'
  setTheme(t); write(THEME_KEY, t)
})

// ---------------------------------------------------------------- state
function loadSetup(): Setup {
  // the UK unless the phone speaks German; the choice is remembered, so this only decides the first visit
  const d: Setup = { country: /^de\b/i.test(navigator.language ?? '') ? 'DE' : 'GB', mode: 'phone', network: '', service: '', every: 30, capMb: 8, autoSend: true, app: 'network_survey' }
  try { Object.assign(d, JSON.parse(read(SETUP_KEY) ?? '{}')) } catch { /* defaults */ }
  if (!(d.country in NETWORKS)) d.country = 'GB'
  if (!(d.mode in MODES)) d.mode = 'phone'
  if (!NETWORKS[d.country].includes(d.network)) d.network = NETWORKS[d.country][0]
  if (!(EVERY_S as readonly number[]).includes(d.every)) d.every = 30
  if (!(CAP_MB as readonly number[]).includes(d.capMb)) d.capMb = 8
  d.service = String(d.service ?? '').slice(0, 60)
  d.autoSend = d.autoSend !== false
  if (!(d.app in APPS)) d.app = 'network_survey'
  return d
}
function loadRuns(): Run[] {
  let runs: Run[] = []
  try { const v = JSON.parse(read(RUNS_KEY) ?? '[]'); if (Array.isArray(v)) runs = v.filter(r => r && typeof r.id === 'string' && Array.isArray(r.rows)) } catch { /* none */ }
  for (const r of runs) if (!r.ended) r.ended = r.rows.at(-1)?.t ?? r.started   // the page closed mid-run
  return runs
}

const setup = loadSetup()
const runs = loadRuns()
let active: Run | undefined          // the run being recorded
let shown: Run | undefined           // the run the chart and totals show: the active one, else the one just stopped
let last: Row | undefined            // the latest test, for the big number
let fix: Fix | undefined
let geo: 'off' | 'waiting' | 'ok' | 'denied' | 'unavailable' = 'off'
let watchId: number | undefined
let busy = false
let timer: ReturnType<typeof setTimeout> | undefined
let nextAt = 0
let wake: { release(): Promise<void> } | null = null
let hiddenAt = 0
let gapMin = 0                       // minutes of tests missed while the page was in the background
let storageFull = false
// the network the connection goes through (/api/field/info), and whether the site can take runs
let isp: Isp | null = null
let via: Seen | null = null
let store = false
const sending = new Map<string, string>()   // run id -> 'busy' or why the last send failed

const saveSetup = () => write(SETUP_KEY, JSON.stringify(setup))
const saveRuns = () => { storageFull = !write(RUNS_KEY, JSON.stringify(runs)) }

// ---------------------------------------------------------------- set-up controls (native radios, styled)
function radios(host: HTMLElement, name: string, opts: { value: string; label: string; swatch?: string }[], checked: string, cls = 'fopt-r') {
  host.dataset.n = String(opts.length)
  host.innerHTML = opts.map(o => `<label class="${cls}"><input type="radio" name="${name}" value="${esc(o.value)}"${o.value === checked ? ' checked' : ''}><span>${o.swatch ? `<i style="--net: var(${o.swatch})"></i>` : ''}${esc(o.label)}</span></label>`).join('')
}
function renderSetup() {
  radios($('country'), 'country', (Object.keys(NETWORKS) as Country[]).map(c => ({ value: c, label: COUNTRY_LABEL[c] })), setup.country)
  radios($('mode'), 'mode', (Object.keys(MODES) as Mode[]).map(m => ({ value: m, label: MODES[m].label })), setup.mode, 'fmode')
  radios($('network'), 'network', NETWORKS[setup.country].map(n => ({ value: n, label: n, swatch: NET_VAR[n] })), setup.network)
  radios($('every'), 'every', EVERY_S.map(s => ({ value: String(s), label: `${s} s` })), String(setup.every))
  radios($('cap'), 'cap', CAP_MB.map(m => ({ value: String(m), label: `${m} MB` })), String(setup.capMb))
  $('networkRow').hidden = setup.mode === 'wifi'
  ;($('service') as HTMLInputElement).value = setup.service
  ;($('autoSend') as HTMLInputElement).checked = setup.autoSend
  renderSetupNotes()
}
function renderSetupNotes() {
  const hour = mbPerHour(setup.every, setup.capMb)
  $('capNote').textContent = `At most about ${hour >= 1000 ? `${(hour / 1000).toFixed(1)} GB` : `${hour} MB`} an hour, if every test reads its whole ${setup.capMb} MB; a slow link uses far less.` +
    (setup.mode === 'wifi' && setup.capMb > 2 ? " Train Wi-Fi often limits data per passenger: 2 MB is safest." : '')
  $('setupLine').textContent = `${what(setup)} · every ${setup.every} s · ${setup.capMb} MB`
}
const what = (s: { mode: Mode; network: string }) => (s.mode === 'wifi' ? WIFI_NETWORK : `${s.network} · ${MODES[s.mode].short.split(',')[0]}`)

$('setupFields').addEventListener('change', e => {
  const t = e.target as HTMLInputElement
  if (t.name === 'country') {
    setup.country = t.value as Country
    if (!NETWORKS[setup.country].includes(setup.network)) setup.network = NETWORKS[setup.country][0]
    renderSetup()
    forgetTrain(); void loadLines(setup.country).then(renderTrain)
  } else if (t.name === 'mode') { setup.mode = t.value as Mode; $('networkRow').hidden = setup.mode === 'wifi' }
  else if (t.name === 'network') setup.network = t.value
  else if (t.name === 'every') setup.every = Number(t.value)
  else if (t.name === 'cap') setup.capMb = Number(t.value)
  else if (t.id === 'autoSend') setup.autoSend = t.checked
  saveSetup(); renderSetupNotes(); renderNow()
})
$('service').addEventListener('input', e => { setup.service = (e.target as HTMLInputElement).value.slice(0, 60); saveSetup() })

// ---------------------------------------------------------------- position and keeping the screen on
function startGeo() {
  if (!('geolocation' in navigator)) { geo = 'unavailable'; return }
  geo = 'waiting'
  watchId = navigator.geolocation.watchPosition(p => {
    const now = Date.now()
    let kmh = p.coords.speed != null && Number.isFinite(p.coords.speed) && p.coords.speed >= 0 ? p.coords.speed * 3.6 : null
    if (kmh == null && fix && fix.acc < 100 && p.coords.accuracy < 100 && now - fix.at >= 2000 && now - fix.at < 60_000) {
      kmh = metres(fix.lat, fix.lon, p.coords.latitude, p.coords.longitude) / ((now - fix.at) / 1000) * 3.6
    }
    if (kmh != null && kmh > MAX_KMH) kmh = null                    // a jump in the position, not the train
    fix = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy, at: now, kmh }
    geo = 'ok'
    onFix()
    renderNow()
  }, e => { geo = e.code === e.PERMISSION_DENIED ? 'denied' : 'unavailable'; renderNow() },
  { enableHighAccuracy: true, maximumAge: 5000, timeout: 30_000 })
}
function stopGeo() {
  if (watchId != null) navigator.geolocation.clearWatch(watchId)
  watchId = undefined; geo = 'off'; fix = undefined
  clearTimeout(geoOff)
}
// "Find my train" before a run starts turns location on for a while
let geoOff: ReturnType<typeof setTimeout> | undefined
function geoFor(ms: number) {
  if (watchId == null) startGeo()
  clearTimeout(geoOff)
  geoOff = setTimeout(() => { if (!active) { stopGeo(); renderNow() } }, ms)
}
async function wakeOn() {
  try { wake = await (navigator as unknown as { wakeLock?: { request(t: 'screen'): Promise<{ release(): Promise<void> }> } }).wakeLock?.request('screen') ?? null } catch { wake = null }
  renderNow()
}
function wakeOff() { wake?.release().catch(() => {}); wake = null }

document.addEventListener('visibilitychange', () => {
  if (!active) return
  if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return }
  const away = hiddenAt ? Date.now() - hiddenAt : 0
  hiddenAt = 0
  if (away > active.every * 1000) gapMin += Math.round(away / 60000)
  wakeOn()
  if (!busy && Date.now() >= nextAt) void runTest()
})
addEventListener('beforeunload', e => { if (active) e.preventDefault() })

// ---------------------------------------------------------------- a test
async function runTest() {
  const run = active
  if (!run || busy) return
  busy = true
  clearTimeout(timer)
  const began = Date.now()
  renderNow()
  const conn = (navigator as unknown as { connection?: { type?: string } }).connection?.type
  const net = await checkNetwork()                     // before the timed parts, so it doesn't share the link with them
  const ms = await latency(fetch, i => `${PING_PATH}?n=${began}-${i}`)
  const at = Date.now()
  const where = fix                                   // the position as the download starts
  const sp = await download(fetch, `${BLOB_PATH}?n=${at}`, { capBytes: run.capMb * 1e6 })
  const row: Row = { t: new Date(at).toISOString(), mbps: sp.mbps, ms: sp.mbps === 0 ? null : ms, bytes: sp.bytes, secs: sp.secs }
  if (where) {
    row.lat = Math.round(where.lat * 1e6) / 1e6; row.lon = Math.round(where.lon * 1e6) / 1e6
    row.acc = Math.round(where.acc); row.age = Math.max(0, Math.round((at - where.at) / 100) / 10)
    if (where.kmh != null) row.kmh = Math.round(where.kmh * 10) / 10
  }
  if (conn) row.conn = conn
  if (sp.err) row.err = sp.err
  if (net?.asn != null) row.isp = net.asn
  if (net?.org) row.ispName = net.org
  run.rows.push(row)                                   // kept even if the run was stopped while this test ran
  last = row
  saveRuns()
  busy = false
  if (active === run) {
    nextAt = began + run.every * 1000
    timer = setTimeout(() => void runTest(), Math.max(0, nextAt - Date.now()))
  }
  render()
}

function start() {
  const id = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
  active = {
    id, started: new Date().toISOString(), country: setup.country, mode: setup.mode,
    network: setup.mode === 'wifi' ? WIFI_NETWORK : setup.network, service: setup.service.trim() || undefined,
    every: setup.every, capMb: setup.capMb, rows: [],
    ...(pick ? { train: { ...pick } } : {}),
  }
  runs.unshift(active)
  shown = active; last = undefined; gapMin = 0
  saveRuns()
  ;($('setup') as HTMLDetailsElement).open = false
  if (watchId == null) startGeo()
  clearTimeout(geoOff)
  void wakeOn()
  render()
  void runTest()
}
function stop() {
  if (!active) return
  const run = active
  active.ended = new Date().toISOString()
  active = undefined
  clearTimeout(timer)
  stopGeo(); wakeOff()
  saveRuns()
  ;($('setup') as HTMLDetailsElement).open = true
  render()
  if (store && setup.autoSend && run.rows.length) void send(run)
}
$('btnGo').addEventListener('click', () => (active ? stop() : start()))
$('btnNow').addEventListener('click', () => void runTest())

// ---------------------------------------------------------------- the live card
function warning(): { text: string; tone?: 'info' } | undefined {
  const err = last?.err
  if (err === 'signed out') return { text: 'Your sign-in to this site has run out, so tests can\'t reach it. Open the site in a new tab to sign in again, then come back: the run carries on.' }
  if (err === 'test file missing') return { text: 'This copy of the site has no speed-test file. Use the hosted site for field tests.' }
  if (storageFull) return { text: "This phone's storage for the site is full, so the latest tests aren't saved. Export your runs and delete the old ones." }
  const net = active ? viaProblem(active) : undefined
  if (net) return { text: net }
  if (active && geo === 'denied') return { text: 'Location is off for this site, so tests can\'t be placed on the line. Allow location in your browser\'s settings for this site.' }
  if (active && geo === 'unavailable') return { text: 'No position from the phone yet. Tests are still saved, but they can\'t be placed on the line until the phone finds one.' }
  if (active && last?.conn === 'wifi' && active.mode === 'phone') return { text: `Your phone is on Wi-Fi. Turn Wi-Fi off to test ${active.network}'s mobile data.` }
  if (active && last?.conn === 'cellular' && active.mode === 'wifi') return { text: "Your phone is on mobile data, not the train's Wi-Fi. Join the Wi-Fi (and sign in to it) first." }
  if (active && fix && fix.acc > 150) return { text: `Position is rough (±${Math.round(fix.acc)} m). It usually sharpens by a window.`, tone: 'info' }
  if (active && gapMin) return { text: `No tests for about ${gapMin} min while the page was in the background. Keep it open with the screen on.`, tone: 'info' }
  return undefined
}
function renderNow() {
  const state = active ? (busy ? 'testing' : 'running') : shown ? 'stopped' : 'ready'
  $('nowState').parentElement!.parentElement!.dataset.state = state
  $('nowState').textContent = { testing: 'Testing…', running: 'Running', stopped: 'Stopped', ready: 'Ready' }[state]
  renderNext()
  const b = band(last?.mbps)
  $('nowMbps').textContent = last?.mbps != null ? fmtMbps(last.mbps) : '–'
  $('nowMbps').parentElement!.hidden = !last          // no reading yet: the hint says what to do instead
  const bandEl = $('nowBand')
  bandEl.textContent = last ? (last.mbps == null ? last.err ?? '' : BAND_LABEL[b]) : ''
  bandEl.className = `fband b-${b}`
  $('nowMs').textContent = last?.ms != null ? `${last.ms} ms` : '—'
  $('nowGps').textContent = fix ? `±${Math.round(fix.acc)} m` : geo === 'denied' ? 'Not allowed' : geo === 'waiting' ? 'Finding…' : geo === 'unavailable' ? 'None' : '—'
  $('nowKmh').textContent = fix?.kmh != null ? `${Math.round(fix.kmh)} km/h` : '—'
  $('nowWhat').textContent = what(active ?? setup)
  renderVia()
  const w = warning()
  const warn = $('warn')
  warn.hidden = !w
  if (w) { warn.textContent = w.text; if (w.tone) warn.dataset.tone = w.tone; else delete warn.dataset.tone }
  $('nowHint').hidden = !!shown
  $('nowHint').textContent = 'Pick what you\'re measuring below, then press Start. Each test downloads part of a file from this site and notes where you are.'
  if (active && !wake && !w) { $('nowHint').hidden = false; $('nowHint').textContent = 'Keep this page open with the screen on: phones pause pages when the screen locks.' }
  const go = $('btnGo')
  go.textContent = active ? 'Stop' : 'Start'
  if (active) go.dataset.stop = ''; else delete go.dataset.stop
  $('btnNow').hidden = !active
  ;($('btnNow') as HTMLButtonElement).disabled = busy
  ;($('setupFields') as HTMLFieldSetElement).disabled = !!active
}
function renderNext() {
  $('nowNext').textContent = active && !busy && nextAt ? `next in ${Math.max(0, Math.ceil((nextAt - Date.now()) / 1000))} s` : ''
}
setInterval(renderNext, 1000)

// ---------------------------------------------------------------- this run
function renderRecent() {
  const card = $('recentCard')
  card.hidden = !shown
  if (!shown) return
  $('recentH').textContent = active ? 'This run' : 'Last run'
  $('recentAside').textContent = `${what(shown)} · from ${clock(shown.started)}`
  const rows = shown.rows.slice(-BARS)
  const top = Math.max(10, ...rows.map(r => r.mbps ?? 0))
  const bars = $('bars')
  bars.dataset.top = `${fmtMbps(top)} Mbps`
  bars.innerHTML = rows.map(r => {
    const h = r.mbps == null || r.mbps < 0.5 ? 5 : Math.max(5, (r.mbps / top) * 100)
    const label = `${clock(r.t)}: ${r.mbps == null ? r.err ?? 'no result' : `${fmtMbps(r.mbps)} Mbps`}`
    return `<i class="b-${band(r.mbps)}" style="height:${h.toFixed(1)}%" title="${esc(label)}"></i>`
  }).join('')
  const s = summary(shown)
  bars.setAttribute('aria-label', s.tests ? `${s.tests} tests, median ${s.median} Mbps, ${s.outages} with no data` : 'No tests yet')
  $('barsFrom').textContent = rows.length ? clock(rows[0].t) : ''
  $('barsTo').textContent = active ? 'now' : rows.length ? clock(rows.at(-1)!.t) : ''
  $('totTests').textContent = String(s.tests)
  $('totMedian').textContent = s.median != null ? `${fmtMbps(s.median)} Mbps` : '—'
  $('totOut').textContent = s.tests ? `${s.outages} (${Math.round((100 * s.outages) / s.tests)}%)` : '—'
  $('totKm').textContent = s.km ? `${s.km.toFixed(1)} km` : '—'
  $('totMb').textContent = `${s.mb.toFixed(1)} MB`
}

// ---------------------------------------------------------------- saved runs
function renderRuns() {
  $('runsEmpty').hidden = runs.length > 0
  const canShare = typeof navigator.canShare === 'function'
  $('runs').innerHTML = runs.map(r => {
    const s = summary(r)
    const facts = [`${s.tests} test${s.tests === 1 ? '' : 's'}`, s.median != null ? `median ${fmtMbps(s.median)} Mbps` : '', s.tests ? `${s.outages} no data` : '', s.km ? `${s.km.toFixed(1)} km` : '', s.minutes ? duration(s.minutes) : ''].filter(Boolean).join(' · ')
    const live = r === active
    return `<li class="frun" data-id="${esc(r.id)}">
      <div class="frun-1"><b>${esc(day(r.started))}</b><span>${esc(r.mode === 'wifi' ? WIFI_NETWORK : `${r.network} · ${MODES[r.mode].short}`)}</span>${live ? '<span class="frun-live">Recording</span>' : ''}</div>
      <div class="frun-2">${esc(facts)}</div>
      ${r.train?.headcode || r.service ? `<div class="frun-3">${esc([r.train ? trainShort(r.train) : '', r.service ?? ''].filter(Boolean).join(' · '))}</div>` : ''}
      <div class="frun-act">${live ? '' : sendButton(r)}${canShare ? '<button type="button" data-act="share">Share</button>' : ''}<button type="button" data-act="download">Download CSV</button>${live ? '' : '<button type="button" data-act="delete">Delete</button>'}</div>
    </li>`
  }).join('')
}
$('runs').addEventListener('click', async e => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-act]')
  const id = btn?.closest<HTMLElement>('.frun')?.dataset.id
  const run = runs.find(r => r.id === id)
  if (!btn || !run) return
  const name = fileName(run)
  if (btn.dataset.act === 'send') {
    void send(run)
  } else if (btn.dataset.act === 'download') {
    const url = URL.createObjectURL(new Blob([toCsv(run)], { type: 'text/csv' }))
    const a = Object.assign(document.createElement('a'), { href: url, download: name })
    document.body.append(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
  } else if (btn.dataset.act === 'share') {
    const file = new File([toCsv(run)], name, { type: 'text/csv' })
    if (navigator.canShare?.({ files: [file] })) await navigator.share({ files: [file], title: name }).catch(() => {})
    else btn.textContent = "Can't share files here"
  } else if (btn.dataset.act === 'delete') {
    if (btn.dataset.armed == null) {
      btn.dataset.armed = ''; btn.textContent = 'Tap again to delete'
      setTimeout(() => { if (btn.isConnected) { delete btn.dataset.armed; btn.textContent = 'Delete' } }, 4000)
      return
    }
    runs.splice(runs.indexOf(run), 1)
    if (shown === run) { shown = undefined; last = undefined }
    saveRuns(); render()
  }
})

function render() { renderNow(); renderTrain(); renderRecent(); renderRuns(); renderLog() }

// ---------------------------------------------------------------- the network the connection goes through
async function checkNetwork(): Promise<Isp | null> {
  try {
    const r = await fetch(`api/field/info?n=${Date.now()}`, { cache: 'no-store', redirect: 'manual', signal: AbortSignal.timeout(5000) })
    if (!r.ok || !(r.headers.get('content-type') ?? '').includes('json')) return null
    const b = await r.json() as Partial<Isp> & { store?: boolean }
    isp = { asn: b.asn ?? null, org: b.org ?? null, country: b.country ?? null }
    via = seen(isp)
    if (store !== !!b.store) { store = !!b.store; renderRuns(); renderLog(); renderSetupStore() }
    renderVia()
    return isp
  } catch { return null }
}
/** what's wrong with where the tests are going, for the run being recorded */
function viaProblem(run: Run): string | undefined {
  if (!via || via.kind === 'other') return undefined
  if (run.mode === 'wifi') return via.kind === 'network' ? `Tests are going through ${via.network}'s mobile data, not the train's Wi-Fi. Join the Wi-Fi (and sign in to it) first.` : undefined
  if (via.kind !== 'network') return `Your phone is on the train's Wi-Fi (${seenLabel(via)}). Turn Wi-Fi off to test ${run.network}'s mobile data.`
  if (!agrees(via, run.country, run.network)) return `Tests are going through ${via.network}, not ${run.network}. Check which SIM is on mobile data, or stop and pick ${via.network}.`
  return undefined
}
function renderVia() {
  const el = $('nowVia')
  el.hidden = !via
  if (via) el.innerHTML = `Connected through <b>${esc(seenLabel(via))}</b>${isp?.asn ? ` · AS${isp.asn}` : ''}`
  // in the set-up: offer the network the phone is on when another is picked
  const seenNet = via?.kind === 'network' && via.country === setup.country ? via.network : null
  $('netSeen').hidden = !via || setup.mode === 'wifi'
  $('netSeenText').textContent = via ? `This phone is connected through ${seenLabel(via)}.` : ''
  const use = $('btnUseNet')
  use.hidden = !seenNet || seenNet === setup.network
  use.textContent = seenNet ? `Use ${seenNet}` : ''
}
$('btnUseNet').addEventListener('click', () => {
  if (via?.kind !== 'network' || active) return
  setup.network = via.network
  saveSetup(); renderSetup(); renderNow()
})
function renderSetupStore() { $('autoSendRow').hidden = !store }

// ---------------------------------------------------------------- your train
let lines: FieldLine[] | null = null
let linesOf: Country | null = null
let onLines: OnLine[] = []                  // the lines the phone is on now, nearest first
let mark: { id: string; d: number } | undefined   // an earlier position on the nearest line, to tell the direction
let dir: 1 | -1 | 0 = 0
let pick: TrainPick | undefined             // the train said yes to (or the line alone), for this run and the next
let sure = false                            // pick holds a train someone said yes to
let found: Detected | null = null
let state: 'idle' | 'locating' | 'off' | 'asking' | 'guess' | 'none' | 'nofeed' | 'error' = 'idle'
let feedNote = ''
let lastAsk = 0
let wantFind = false                        // asked before there was a position: look as soon as there is one
const skip = new Set<string>()
const ASK_EVERY_MS = 10 * 60_000             // while recording and not yet sure, look again this often

async function loadLines(country: Country) {
  if (linesOf === country && lines) return
  linesOf = country; lines = null
  try {
    const r = await fetch(linesPath(country), { signal: AbortSignal.timeout(20_000) })
    const b = r.ok ? await r.json() as { lines?: FieldLine[] } : null
    if (linesOf === country) lines = Array.isArray(b?.lines) ? b!.lines : []
  } catch { if (linesOf === country) lines = [] }
}
function forgetTrain() {
  pick = undefined; sure = false; found = null; state = 'idle'; skip.clear(); mark = undefined; dir = 0; onLines = []
}
const country = () => (active ?? setup).country

function onFix() {
  if (!fix || !lines?.length || fix.acc > 500) return
  onLines = locate(lines, fix.lat, fix.lon, MAX_OFF_M + Math.min(fix.acc, 400))
  const here = onLines[0]
  if (here) {
    if (mark?.id !== here.line.id) { mark = { id: here.line.id, d: here.d }; dir = 0 }
    const d = direction(mark.d, here.d)
    if (d) { dir = d; mark = { id: here.line.id, d: here.d } }
    // the line is worth keeping even when no train is found
    if (!sure && pick?.route !== here.line.id) { pick = { route: here.line.id }; if (active) { active.train = { ...pick }; saveRuns() } }
  }
  if (wantFind) { wantFind = false; void findTrain(); return }
  // while recording: look once moving along a line, and again now and then until someone says yes
  if (active && !sure && here && state !== 'asking' && (dir !== 0 || (fix.kmh ?? 0) < 5) && Date.now() - lastAsk > (found?.best ? ASK_EVERY_MS : 2 * 60_000)) void findTrain()
  else renderTrain()
}

async function findTrain() {
  if (state === 'asking') return
  lastAsk = Date.now()
  const c = country()
  await loadLines(c)
  if (!fix) { state = 'locating'; wantFind = true; if (!active) geoFor(3 * 60_000); renderTrain(); renderNow(); return }
  if (!onLines.length) onLines = lines?.length ? locate(lines, fix.lat, fix.lon, MAX_OFF_M + Math.min(fix.acc, 400)) : []
  if (!onLines.length) { state = 'off'; renderTrain(); return }
  if (c === 'DE') { state = 'nofeed'; feedNote = 'Germany has no live train feed here yet'; renderTrain(); return }
  state = 'asking'; renderTrain()
  try {
    const trains = await liveTrains(c, onLines)
    found = match(trains, onLines, dir, Date.now(), skip)
    state = found.best ? 'guess' : 'none'
  } catch (e) {
    state = (e as Error).message === 'no-feed' ? 'nofeed' : 'error'
  }
  renderTrain()
}
async function liveTrains(c: Country, on: OnLine[]): Promise<LiveTrain[]> {
  if (c === 'US') {
    // Amtraker is open to browsers (the map does the same); the site's /api/live is the fallback
    try {
      const r = await fetch(AMTRAKER_URL, { signal: AbortSignal.timeout(15_000) })
      if (r.ok) return fromAmtraker(await r.json(), new Set(on.flatMap(o => o.line.st.map(s => s[0]))))
    } catch { /* fall back */ }
  }
  const r = await fetch(`api/live?country=${c}&stations=${nearCodes(on).join(',')}`, { signal: AbortSignal.timeout(30_000) })
  if (!(r.headers.get('content-type') ?? '').includes('json')) { feedNote = 'The live train times aren\'t available on this copy of the site'; throw new Error('no-feed') }
  const f = await r.json() as LiveFeed
  if (f.status !== 'ok') { feedNote = f.message?.replace(/\s*\(see docs[^)]*\)/, '').replace(/\.$/, '') || 'The live train times aren\'t available right now'; throw new Error('no-feed') }
  return f.trains
}

function choose(g: Guess) {
  const t = g.train
  pick = { route: g.line.id, service: t.id, headcode: t.label, ...(t.operator ? { operator: t.operator } : {}), ...(t.origin ? { origin: t.origin } : {}), ...(t.destination ? { destination: t.destination } : {}) }
  sure = true
  if (active) { active.train = { ...pick }; saveRuns() }
  render()
}
function notThis() {
  if (!found?.best) return
  skip.add(found.best.train.id)
  const [next = null, ...rest] = found.others
  found = { best: next, sure: false, others: rest }
  state = next ? 'guess' : 'none'
  renderTrain()
}
const trainShort = (t: TrainPick) => [t.headcode, t.origin && t.destination ? `${t.origin} → ${t.destination}` : ''].filter(Boolean).join(' ')
const lineName = (id?: string) => lines?.find(l => l.id === id)?.name ?? onLines[0]?.line.name ?? ''
function nearStation(o: OnLine): string {
  const s = [...o.line.st].sort((a, b) => Math.abs(a[2] - o.d) - Math.abs(b[2] - o.d))[0]
  if (!s) return ''
  const km = Math.abs(s[2] - o.d) / 1000
  return km < 1 ? `at ${s[1]}` : `${km.toFixed(0)} km from ${s[1]}`
}

function renderTrain() {
  const main = $('trainMain'), note = $('trainNote'), act = $('trainAct'), aside = $('trainAside')
  const o = onLines[0]
  const button = (id: string, label: string, primary = false) => `<button type="button" data-train="${id}"${primary ? ' data-main' : ''}>${esc(label)}</button>`
  aside.textContent = o ? nearStation(o) : ''
  if (sure && pick) {
    main.innerHTML = `<b>${esc(pick.headcode ?? '')}</b> ${esc(pick.origin && pick.destination ? `${pick.origin} → ${pick.destination}` : '')}`
    note.textContent = [pick.operator, lineName(pick.route) && `on ${lineName(pick.route)}`].filter(Boolean).join(' · ')
    act.innerHTML = button('change', 'Not my train')
    return
  }
  switch (state) {
    case 'idle':
      main.textContent = 'Not known yet.'
      note.textContent = c2(country()) ? 'Found from where you are and the live train times. It runs by itself during a run; or look now.' : 'Found from where you are. Germany has no live train times yet, so only the line is found.'
      act.innerHTML = button('find', 'Find my train', true)
      break
    case 'locating':
      main.textContent = 'Finding where you are…'
      note.textContent = geo === 'denied' ? 'Location is off for this site: allow it in your browser\'s settings.' : ''
      act.innerHTML = ''
      break
    case 'off':
      main.textContent = "You're not on one of the simulator's lines."
      note.textContent = `${lines?.length ?? 0} ${COUNTRY_LABEL[country()]} line${lines?.length === 1 ? '' : 's'} are modelled. Tests here are kept, but can't calibrate a line.`
      act.innerHTML = button('find', 'Look again')
      break
    case 'asking':
      main.innerHTML = o ? `On <b>${esc(o.line.name)}</b>` : 'Looking…'
      note.textContent = 'Looking for your train in the live times…'
      act.innerHTML = ''
      break
    case 'guess': {
      const g = found!.best!
      main.innerHTML = `Looks like <b>${esc(describe(g.train))}</b>`
      note.textContent = [g.train.operator, `the live ${g.from === 'gps' ? 'position' : 'times'} put it ${gapText(g.gap, dir)}`, found!.sure ? '' : 'other trains are near, so check'].filter(Boolean).join(' · ')
      act.innerHTML = button('yes', 'Yes, this one', true) + button('no', 'Not this one')
      break
    }
    case 'none':
      main.innerHTML = o ? `On <b>${esc(o.line.name)}</b>` : 'No train found.'
      note.textContent = dir ? 'No train in the live times is near you going this way. It looks again in a while; or try now.' : 'No train in the live times is near you. Once you\'re moving, the direction narrows it down.'
      act.innerHTML = button('find', 'Look again')
      break
    case 'nofeed':
      main.innerHTML = o ? `On <b>${esc(o.line.name)}</b>` : 'On a modelled line.'
      note.textContent = `${feedNote}, so the line is noted but not the train. Type the train in the set-up if you know it.`
      act.innerHTML = button('find', 'Look again')
      break
    case 'error':
      main.innerHTML = o ? `On <b>${esc(o.line.name)}</b>` : 'No answer.'
      note.textContent = "Couldn't reach the live train times."
      act.innerHTML = button('find', 'Try again')
      break
  }
}
const c2 = (c: Country) => c !== 'DE'
$('trainAct').addEventListener('click', e => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-train]')
  if (!b) return
  const what = b.dataset.train
  if (what === 'find') void findTrain()
  else if (what === 'yes' && found?.best) choose(found.best)
  else if (what === 'no') notThis()
  else if (what === 'change') {
    if (pick?.service) skip.add(pick.service)
    sure = false; pick = onLines[0] ? { route: onLines[0].line.id } : undefined
    if (active) { active.train = pick ? { ...pick } : undefined; saveRuns() }
    found = null; state = 'idle'
    void findTrain()
  }
})

// ---------------------------------------------------------------- sending runs to the simulator
function sendButton(r: Run): string {
  if (!store || !r.rows.length) return ''
  const s = sending.get(r.id)
  if (s === 'busy') return '<button type="button" data-act="send" disabled>Sending…</button>'
  const err = s ? `<span class="frun-sent">Not sent: ${esc(s)}</span>` : ''
  if (r.sent && r.sent.tests >= r.rows.length) return `<span class="frun-sent">Sent ${esc(day(r.sent.at))}</span>`
  return `<button type="button" data-act="send">${r.sent ? 'Send again' : 'Send to the simulator'}</button>${err}`
}
async function send(run: Run) {
  if (sending.get(run.id) === 'busy') return
  sending.set(run.id, 'busy'); renderRuns()
  try {
    const r = await fetch('api/field/runs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ run }), redirect: 'manual', signal: AbortSignal.timeout(60_000) })
    const b = (r.headers.get('content-type') ?? '').includes('json') ? await r.json() as { ok?: boolean; tests?: number; error?: string } : null
    if (r.type === 'opaqueredirect' || r.status === 401 || r.status === 403) throw new Error('your sign-in to this site has run out; open it in a new tab, then try again')
    if (!r.ok || !b?.ok) throw new Error(b?.error ?? `the site answered ${r.status}`)
    run.sent = { at: new Date().toISOString(), tests: b.tests ?? run.rows.length }
    sending.delete(run.id)
    saveRuns()
  } catch (e) {
    sending.set(run.id, (e as Error).name === 'TimeoutError' ? 'no answer' : (e as Error).message || 'no connection')
  }
  renderRuns()
}

// ---------------------------------------------------------------- an Android app's log
let logFile: File | null = null
let logBusy = false
let logMsg = ''
radios($('logApp'), 'app', (Object.keys(APPS) as App[]).map(a => ({ value: a, label: APPS[a] })), setup.app)
$('logApp').addEventListener('change', e => { setup.app = (e.target as HTMLInputElement).value as App; saveSetup() })
$('logFile').addEventListener('change', e => {
  logFile = (e.target as HTMLInputElement).files?.[0] ?? null
  logMsg = logFile && logFile.size > MAX_FILE_BYTES ? `That file is ${(logFile.size / 1048576).toFixed(0)} MB; logs up to ${MAX_FILE_BYTES / 1048576} MB can be sent. Export a shorter stretch.` : ''
  renderLog()
})
function renderLog() {
  $('logFileName').textContent = logFile ? `${logFile.name} · ${(logFile.size / 1048576).toFixed(1)} MB` : 'Choose a CSV file'
  const btn = $('btnLog') as HTMLButtonElement
  btn.disabled = !store || !logFile || logFile.size > MAX_FILE_BYTES || logBusy
  btn.textContent = logBusy ? 'Sending…' : `Send the log (${COUNTRY_LABEL[setup.country]})`
  $('logState').textContent = logMsg || (store ? '' : "Sending logs isn't set up on this site yet. Export the log and send it to whoever runs the simulator.")
}
$('btnLog').addEventListener('click', async () => {
  if (!logFile || logBusy) return
  logBusy = true; logMsg = ''; renderLog()
  try {
    const q = new URLSearchParams({ country: setup.country, app: setup.app, name: logFile.name })
    const r = await fetch(`api/field/files?${q}`, { method: 'POST', headers: { 'content-type': 'text/csv' }, body: logFile, redirect: 'manual', signal: AbortSignal.timeout(180_000) })
    const b = (r.headers.get('content-type') ?? '').includes('json') ? await r.json() as { ok?: boolean; error?: string } : null
    if (r.type === 'opaqueredirect' || r.status === 401 || r.status === 403) throw new Error('Your sign-in to this site has run out. Open it in a new tab, then try again.')
    if (!r.ok || !b?.ok) throw new Error(b?.error ?? `The site answered ${r.status}.`)
    logMsg = `Sent ${logFile.name}. The simulator trains on it in its next weekly run.`
    logFile = null; ($('logFile') as HTMLInputElement).value = ''
  } catch (e) {
    logMsg = (e as Error).name === 'TimeoutError' ? 'No answer from the site. Try again on a better connection.' : (e as Error).message
  }
  logBusy = false; renderLog()
})

renderSetup()
renderSetupStore()
render()
void checkNetwork()
void loadLines(setup.country).then(renderTrain)
;(window as unknown as { __field: unknown }).__field = { get runs() { return runs }, get active() { return active } }
