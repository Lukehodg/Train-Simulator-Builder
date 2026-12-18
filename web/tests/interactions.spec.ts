import { test, expect } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { tableFromIPC } from 'apache-arrow'
import path from 'node:path'

test.beforeEach(async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('response', response => {
    if (response.url().endsWith('/reports/index.json')) return   // a route without evidence packs is a normal state (the Report menu says so)
    if (response.url().includes('/api/field/points') && response.status() === 503) return   // field tests not set up (the dev server): the Field tests section says so
    if (response.url().startsWith('http://127.0.0.1:4178/') && response.status() >= 400) errors.push(`HTTP ${response.status()}: ${response.url()}`)
  })
  ;(page as any).appErrors = errors
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.hostname !== '127.0.0.1') {
      if (url.pathname.endsWith('style.json')) return route.fulfill({ json: { version: 8, sources: {}, layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#dbe3e9' } }] } })
      return route.abort()
    }
    const file = url.pathname.split('/').pop()!
    if (/\/data\/[^/]+\/(meta.json|route.arrow|cells.arrow)$/.test(url.pathname)) {
      return route.fulfill({ body: readFileSync(path.resolve('tests/.generated', file)), contentType: file.endsWith('.json') ? 'application/json' : 'application/octet-stream' })
    }
    if (url.pathname === '/data/index.json') return route.fulfill({ json: { routes: [{ id: 'ecml_kgx_edb', name: 'Test ECML', origin: 'London', destination: 'Edinburgh', length_km: 590 }, { id: 'second', name: 'Second test route', origin: 'A', destination: 'B', length_km: 590 }] } })
    return route.continue()
  })
  await page.goto('/')
  await expect(page.locator('#kpis .kpi')).toHaveCount(6)
  await expect(page.locator('#map canvas').first()).toBeVisible()
})

test.afterEach(async ({ page }) => { expect((page as any).appErrors).toEqual([]) })

test('playback, keyboard, scrubbing and station selection', async ({ page }) => {
  const clock = page.locator('#clock')
  const start = await clock.textContent()
  await page.locator('#play').click()
  await expect(clock).not.toHaveText(start!)
  await page.locator('#play').click()
  await page.locator('#scrub').fill('20000')
  const scrubbed = await page.locator('#scrub').inputValue()
  expect(scrubbed).toBe('20000')
  await page.locator('#clock').click()   // move focus off the scrubber so arrow keys reach the app
  const before = await clock.textContent()
  await page.keyboard.press('ArrowRight')
  await expect(clock).not.toHaveText(before!)
  await page.locator('#jump').selectOption('1')
  await expect(page.locator('#jump')).toHaveValue('')
})

test('scenario, theme, panels and help remain interactive', async ({ page }) => {
  await page.locator('#scenarioPill').click()
  await page.locator('#preset').selectOption('edge_rail_fleet_connect')
  await page.locator('#weather').selectOption('storm')
  await expect(page.locator('#scenarioSummary')).toContainText('storm')
  await page.keyboard.press('Escape')
  await expect(page.locator('#scenarioPopover')).toBeHidden()
  const theme = await page.locator('html').getAttribute('data-theme')
  await page.locator('#btnTheme').click()
  await expect(page.locator('html')).not.toHaveAttribute('data-theme', theme!)
  await page.locator('#btnInspector').click()
  await expect(page.locator('#app')).toHaveAttribute('data-inspector', 'closed')
  await page.locator('#btnInspector').click()
  await page.locator('#btnHelp').click()
  await expect(page.locator('#help')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.locator('#help')).toBeHidden()
})

test('valid design, rejected malformed design, reset and export', async ({ page }) => {
  await page.locator('[data-tab="train"]').click()
  await page.locator('#designExample').click()
  await expect(page.locator('#trainBody')).toContainText('Azuma')
  await expect(page.locator('#scenarioSummary')).toContainText('Train design')
  const summary = await page.locator('#scenarioSummary').textContent()
  await page.locator('#designFile').setInputFiles({ name: 'invalid.train.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ app: 'motion-applied-train-studio', version: 1, project: { cars: [{ aps: -1 }] } })) })
  await expect(page.locator('#notice')).toContainText('integer from 0 to 1000')
  await expect(page.locator('#scenarioSummary')).toHaveText(summary!)
  await page.locator('#designReset').click()
  await expect(page.locator('#scenarioSummary')).toContainText('Baseline')
  const downloadPromise = page.waitForEvent('download')
  await page.locator('#btnExport').click()
  const download = await downloadPromise
  expect(download.suggestedFilename()).toMatch(/\.(csv|json)$/)
  const stream = await download.createReadStream()
  const chunks = []; for await (const chunk of stream!) chunks.push(chunk)
  expect(Buffer.concat(chunks).length).toBeGreaterThan(100)
})

// `tcs report-all` places Word + Excel packs for the standard scenarios beside each route bundle, with an index.json.
test('the Report menu offers the pre-built packs and flags a scenario they do not cover', async ({ page }) => {
  const pack = (sc: string, label: string, xlsxBytes: number) => ({ scenario: sc, label,
    docx: { file: `evidence_ecml_kgx_edb_${sc}.docx`, bytes: 266861 }, xlsx: { file: `evidence_ecml_kgx_edb_${sc}.xlsx`, bytes: xlsxBytes } })
  const reports = [pack('baseline', 'Baseline (config defaults)', 4_100_000), pack('edge_rail_fleet_connect', 'EDGE Rail 5G active antenna + Fleet Connect', 708216)]
  await page.route(url => /\/data\/ecml_kgx_edb\/reports\//.test(url.pathname), route => {
    if (route.request().url().endsWith('/index.json')) return route.fulfill({ json: { route: 'ecml_kgx_edb', generated_at: '2026-09-27T12:00:00+00:00', reports } })
    return route.fulfill({ body: 'pack', contentType: 'application/octet-stream' })
  })
  const btn = page.locator('#btnReport'), menu = page.locator('#reportPopover')
  await btn.click()
  await expect(menu).toBeVisible()
  await expect(btn).toHaveAttribute('aria-expanded', 'true')
  await expect(menu.locator('.rp-item')).toHaveCount(2)
  await expect(menu.locator('.rp-item.on')).toContainText('Baseline')
  await expect(menu.locator('.rp-note')).toHaveCount(0)
  await expect(menu).toContainText(/Built 27 Sept? 2026/)
  const first = menu.locator('.rp-file').first()
  await expect(first).toBeFocused()                          // the pack matching the screen
  await expect(first).toHaveAttribute('href', 'data/ecml_kgx_edb/reports/evidence_ecml_kgx_edb_baseline.docx')
  await expect(menu.locator('.rp-file').nth(1)).toContainText('4.1 MB')
  const [download] = await Promise.all([page.waitForEvent('download'), first.click()])
  expect(download.suggestedFilename()).toBe('evidence_ecml_kgx_edb_baseline.docx')
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
  await expect(btn).toBeFocused()

  await page.locator('#scenarioPill').click()
  await page.locator('#preset').selectOption('edge_rail_fleet_connect')
  await btn.click()                                          // one header popover at a time
  await expect(page.locator('#scenarioPopover')).toBeHidden()
  await expect(menu.locator('.rp-item.on')).toContainText('EDGE Rail')
  await expect(menu.locator('.rp-item.on .rp-file').first()).toBeFocused()
  await page.keyboard.press('Escape')

  await page.locator('#scenarioPill').click()
  await page.locator('#weather').selectOption('storm')
  await btn.click()
  await expect(menu.locator('.rp-item.on')).toHaveCount(0)
  await expect(menu.locator('.rp-note')).toContainText('no pack')
  await expect(menu.locator('.rp-note')).toContainText('storm')
  const [csv] = await Promise.all([page.waitForEvent('download'), menu.getByRole('button', { name: 'Export on-screen scenario' }).click()])
  expect(csv.suggestedFilename()).toMatch(/\.(csv|json)$/)
  await expect(menu).toBeHidden()
})

test('the Report menu explains when a route has no evidence pack', async ({ page }) => {
  await page.route(url => url.pathname.endsWith('/reports/index.json'), route => route.fulfill({ status: 404, body: 'Not found' }))
  await page.locator('#btnReport').click()
  await expect(page.locator('#reportPopover')).toContainText('No evidence pack was published')
  await expect(page.locator('#reportPopover .rp-file')).toHaveCount(0)
  await expect(page.locator('#reportPopover').getByRole('button', { name: 'Export on-screen scenario' })).toBeFocused()
  await page.locator('#clock').click()                       // a click outside closes it
  await expect(page.locator('#reportPopover')).toBeHidden()
})

test('route selection reloads and timeline click inspects a sample', async ({ page }) => {
  await page.locator('#routePick').selectOption('second')
  await expect(page).toHaveURL(/route=second/)
  await expect(page.locator('#kpis .kpi')).toHaveCount(6)
  await page.locator('#tl').click({ position: { x: 200, y: 20 } })
  await expect(page.locator('#sampleBody')).not.toBeEmpty()
})

// The basemap is a third-party style. Offline, behind a proxy that blocks it, or during an outage, the viewer
// must still start on a plain map instead of waiting for it forever.
for (const [label, handle] of [
  ['is refused', (route: any) => route.abort()],
  ['never answers', () => {}],                                        // never answered: the style timeout has to kick in
] as const) {
  test(`the viewer starts when the basemap ${label}`, async ({ page }) => {
    test.setTimeout(60_000)
    await page.route(url => url.pathname.endsWith('style.json'), handle as any)   // registered last, so it overrides the stub
    await page.reload()
    await expect(page.locator('#kpis .kpi')).toHaveCount(6, { timeout: 25_000 })
    await expect(page.locator('#simState')).toHaveAttribute('data-state', 'paused')
    await expect(page.locator('#noticeMsg')).toContainText('basemap could not be loaded')
    await page.locator('#play').click()
    await expect(page.locator('#simState')).toHaveAttribute('data-state', 'running')
    await page.locator('#btnTheme').click()                  // a theme switch keeps the plain map rather than retrying the dead basemap
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
    await expect(page.locator('#simState')).toHaveAttribute('data-state', 'running')
  })
}

// Routes built with real elevation switch MapLibre's 3D terrain on, which exercises deck.gl's terrain code path
// (it used to throw on every render with MapLibre 6). The terrain tiles themselves are blocked here, as offline.
test('the viewer runs with 3D terrain switched on', async ({ page }) => {
  const meta = JSON.parse(readFileSync(path.resolve('tests/.generated', 'meta.json'), 'utf-8'))
  await page.route(url => /\/data\/[^/]+\/meta\.json$/.test(url.pathname), route => route.fulfill({ json: { ...meta, terrain_source: 'copernicus_glo30' } }))
  await page.reload()
  await expect(page.locator('#kpis .kpi')).toHaveCount(6)
  await page.locator('.rail-btn[data-panel="layers"]').click()
  await expect(page.locator('#ly_terrain')).toBeEnabled()
  await expect(page.locator('#ly_terrain')).toBeChecked()
  await page.locator('#play').click()
  await page.waitForTimeout(1500)                            // several map renders with terrain on; afterEach checks for page errors
  await expect(page.locator('#simState')).toHaveAttribute('data-state', 'running')
})

// Station, provider and route names come from OSM, OpenCelliD and route config; none of it may become markup.
test('names from the route data are shown as text, never as markup', async ({ page }) => {
  const meta = JSON.parse(readFileSync(path.resolve('tests/.generated', 'meta.json'), 'utf-8'))
  const tag = (id: string) => `<img id="${id}" src="data:," onerror="window.__xss=1">`
  meta.stations[1].name = `Halt ${tag('xss-station')}`
  meta.stations[0].name = `${meta.stations[0].name} ${tag('xss-stop')}`
  meta.providers[0].name = `${meta.providers[0].name} ${tag('xss-provider')}`
  meta.warnings = [...(meta.warnings ?? []), `Check ${tag('xss-warning')}`]
  await page.route(url => /\/data\/[^/]+\/meta\.json$/.test(url.pathname), route => route.fulfill({ json: meta }))
  await page.route(url => url.pathname === '/data/index.json', route => route.fulfill({ json: { routes: [{ id: 'ecml_kgx_edb', name: `Test ${tag('xss-route')}`, origin: 'London', destination: 'Edinburgh', length_km: 590 }] } }))
  await page.reload()
  await expect(page.locator('#kpis .kpi')).toHaveCount(6)
  await page.locator('.tab[data-tab="sources"]').click()
  await expect(page.locator('#sourcesBody')).toContainText('Check <img id="xss-warning"')
  await expect(page.locator('#jump option').nth(2)).toHaveText(/Halt <img id="xss-station"/)
  await expect(page.locator('#routePick option').first()).toHaveText(/Test <img id="xss-route"/)
  await expect(page.locator('#liveLinks')).toContainText('<img id="xss-provider"')
  await page.locator('#viewSwitch button[data-view="stats"]').click()
  await expect(page.locator('#statsView .st-chips')).toContainText('<img id="xss-provider"')
  await expect(page.locator('section[aria-labelledby="stLinkH"] .st-table')).toContainText('<img id="xss-provider"')
  await expect(page.locator('#stLegsBody')).toContainText('<img id="xss-stop"')
  await expect(page.locator('#stMixBody')).toHaveAttribute('aria-busy', 'false', { timeout: 30000 })
  await expect(page.locator('#stMixBody')).toContainText('<img id="xss-provider"')
  await expect(page.locator('[id^="xss-"]')).toHaveCount(0)
  expect(await page.evaluate(() => (window as any).__xss)).toBeUndefined()
})

// `tcs run --policy / --weather` records the scenario it simulated; the viewer opens on it, not on the defaults.
test('the viewer opens on the policy and weather the route was built with', async ({ page }) => {
  const meta = JSON.parse(readFileSync(path.resolve('tests/.generated', 'meta.json'), 'utf-8'))
  meta.sim = { ...meta.sim, weather: 'storm', wan: { ...meta.sim.wan, policy: 'FAILOVER' } }
  await page.route(url => /\/data\/[^/]+\/meta\.json$/.test(url.pathname), route => route.fulfill({ json: meta }))
  await page.reload()
  await expect(page.locator('#kpis .kpi')).toHaveCount(6)
  await expect(page.locator('#weather')).toHaveValue('storm')
  await expect(page.locator('#policy')).toHaveValue('FAILOVER')
})

// The satellite link can be switched off for a scenario without one; it then shows as not fitted.
test('the satellite link can be switched off and on again', async ({ page }) => {
  const starlink = page.locator('#liveLinks .lrow', { hasText: 'Starlink' })
  await page.locator('#scenarioPill').click()
  await page.locator('#satcom').selectOption('off')
  await expect(starlink).toContainText('not fitted')
  await expect(page.locator('#scenarioSummary')).toContainText('no satcom')
  await page.locator('#satcom').selectOption('on')
  await expect(starlink).not.toContainText('not fitted')
  await expect(page.locator('#scenarioSummary')).not.toContainText('no satcom')
  await page.keyboard.press('Escape')
})

// The ticks under Cellular and Satellite fit or remove a link: an unticked one leaves the onboard router.
test('unticking a network or the satellite takes it out of the onboard connection', async ({ page }) => {
  const o2Box = page.locator('#linkList .link-row', { hasText: 'O2' }).locator('input')
  const satBox = page.locator('#linkList .link-row', { hasText: 'Starlink' }).locator('input')
  await expect(o2Box).toBeChecked()
  await o2Box.uncheck()
  await satBox.uncheck()
  await expect(page.locator('#liveLinks .lrow', { hasText: 'O2' })).toContainText('not fitted')
  await expect(page.locator('#liveLinks .lrow', { hasText: 'Starlink' })).toContainText('not fitted')
  await expect(page.locator('#wanActive')).not.toContainText('O2')
  await expect(page.locator('#wanActive')).not.toContainText('Starlink')
  await expect(page.locator('#scenarioSummary')).toContainText('EE+Vodafone+Three')
  await expect(page.locator('#scenarioSummary')).toContainText('no satcom')
  await page.locator('#scenarioPill').click()
  await expect(page.locator('#satcom')).toHaveValue('off')                 // the satellite switch follows the tick
  await page.keyboard.press('Escape')
  await o2Box.check()
  await satBox.check()
  await expect(page.locator('#liveLinks .lrow', { hasText: 'O2' })).not.toContainText('not fitted')
  await expect(page.locator('#scenarioSummary')).not.toContainText('no satcom')
})

// Three EDGE Rail antennas, one network each: the preset leaves O2 without a modem, so the router never uses it.
test('the EDGE Rail preset fits EE, Vodafone and Three and shows O2 as not fitted', async ({ page }) => {
  await page.locator('#scenarioPill').click()
  await page.locator('#preset').selectOption('edge_rail_fleet_connect')
  await page.keyboard.press('Escape')
  const o2 = page.locator('#liveLinks .lrow', { hasText: 'O2' })
  await expect(o2).toContainText('not fitted')
  await expect(page.locator('#liveLinks .lrow', { hasText: 'Vodafone' })).not.toContainText('not fitted')
  await page.locator('#scenarioPill').click()
  await page.locator('#preset').selectOption('baseline')
  await page.keyboard.press('Escape')
  await expect(o2).not.toContainText('not fitted')
})

test('cell sites are shown by default', async ({ page }) => {
  await page.locator('.rail-btn[data-panel="layers"]').click()
  await expect(page.locator('#ly_cells')).toBeChecked()
  await page.locator('#ly_cells').uncheck()                  // and can still be switched off
  await expect(page.locator('#ly_cells')).not.toBeChecked()
})

test('each mobile network has its own colour, shown beside it in the links list', async ({ page }) => {
  const swatches = page.locator('.link-row .net-swatch')
  await expect(swatches).toHaveCount(4)                      // EE, O2, Vodafone, Three; none on the Wi-Fi or satellite rows
  const colours = await swatches.evaluateAll(els => els.map(e => getComputedStyle(e).backgroundColor))
  expect(new Set(colours).size).toBe(4)                      // the same colours draw each network's towers and serving lines
  const muted = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--muted').trim())
  expect(colours).not.toContain(muted)
})

test('the Sources tab says how much of the route the LiDAR covers, and from which surveys', async ({ page }) => {
  const meta = JSON.parse(readFileSync(path.resolve('tests/.generated', 'meta.json'), 'utf-8'))
  await page.route(url => /\/data\/[^/]+\/meta\.json$/.test(url.pathname), route => route.fulfill({
    json: { ...meta, terrain_source: 'copernicus_glo30', lidar_share: 0.93, lidar_sources: { lidar_ea: 0.8, lidar_scotland: 0.2 } } }))
  await page.reload()
  await expect(page.locator('#kpis .kpi')).toHaveCount(6)
  await page.locator('.tab[data-tab="sources"]').click()
  await expect(page.locator('#sourcesBody')).toContainText('open 2 m LiDAR (Environment Agency 80 %, Scottish Remote Sensing Portal 20 %; OGL) on 93 % of the route')
})

// Map / Statistics: whole-route figures for the scenario on screen, laid over the map, and back again.
test('the Statistics view shows whole-route figures and follows the antenna and links', async ({ page }) => {
  const view = page.locator('#statsView')
  await expect(view).toBeHidden()
  await page.locator('#viewSwitch button[data-view="stats"]').click()
  await expect(view).toBeVisible()
  await expect(page).toHaveURL(/view=stats/)
  await expect(page.locator('#viewSwitch button[data-view="stats"]')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('main.stage')).toHaveAttribute('inert', '')          // the map behind cannot take focus
  await expect(view.locator('.st-kpi')).toHaveCount(6)
  await expect(view.locator('#stChart svg')).toBeVisible()
  await expect(view.locator('.st-hm-name')).toHaveCount(5)                        // one heat-map row per fitted link
  await expect(view.locator('.st-table').first()).toBeVisible()
  await expect(view).toContainText('How accurate is the model?')

  // the hover layer on the along-route chart, and its keyboard route
  const svg = view.locator('#stChart svg')
  const box = (await svg.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await expect(page.locator('#stTip')).toBeVisible()
  await expect(page.locator('#stTip')).toContainText('Bonded, median')
  await page.mouse.move(box.x + box.width / 2, box.y - 40)
  await expect(page.locator('#stTip')).toBeHidden()
  await page.locator('#stChart').focus()
  await expect(page.locator('#stTip')).toBeVisible()
  await page.keyboard.press('ArrowRight')
  await expect(page.locator('#stTip')).toContainText('km')

  // the antenna switch re-runs the scenario like the Vehicle select does
  const median = view.locator('.st-kpi b').first()
  const rooftop = await median.textContent()
  await view.getByRole('button', { name: 'Handset in carriage' }).click()
  await expect(page.locator('#vehicle')).toHaveValue('PASSENGER_HANDSET_INSIDE_CARRIAGE')
  await expect(page.locator('#scenarioSummary')).toContainText('handset')
  await expect(median).not.toHaveText(rooftop!)
  await expect(view.getByRole('button', { name: 'Handset in carriage' })).toHaveAttribute('aria-pressed', 'true')

  // a link chip fits or removes the link, as the tick in the Links panel does
  await view.locator('.st-chip[data-link="o2"]').click()
  await expect(view.locator('.st-chip[data-link="o2"]')).toHaveAttribute('aria-pressed', 'false')
  await expect(view.locator('.st-hm-name')).toHaveCount(4)
  await expect(page.locator('#scenarioSummary')).toContainText('EE+Vodafone+Three')
  await view.locator('.st-chip[data-link="o2"]').click()
  await expect(view.locator('.st-hm-name')).toHaveCount(5)
  await expect(view.locator('.st-chip[data-link="o2"]')).toBeFocused()             // the re-drawn page keeps the keyboard where it was

  // playback keys belong to the map; back on the map, everything runs again
  await view.locator('h1').click()
  const clock = await page.locator('#clock').textContent()
  await page.keyboard.press('Space')
  await page.waitForTimeout(300)
  await expect(page.locator('#clock')).toHaveText(clock!)
  await page.locator('#viewSwitch button[data-view="map"]').click()
  await expect(view).toBeHidden()
  await expect(page).not.toHaveURL(/view=stats/)
  await expect(page.locator('main.stage')).not.toHaveAttribute('inert', '')
  await page.locator('#play').click()
  await expect(page.locator('#clock')).not.toHaveText(clock!)
})

test('a link with view=stats opens on the Statistics view, and a route without calibration says so', async ({ page }) => {
  const meta = JSON.parse(readFileSync(path.resolve('tests/.generated', 'meta.json'), 'utf-8'))
  await page.route(url => /\/data\/[^/]+\/meta\.json$/.test(url.pathname), route => route.fulfill({ json: { ...meta, calibration: null } }))
  await page.goto('/?view=stats')
  await expect(page.locator('#statsView')).toBeVisible()
  await expect(page.locator('#statsView .st-kpi')).toHaveCount(6)
  await expect(page.locator('#statsView')).toContainText('No field measurements calibrate this route')
  // with no calibration error to go on, the range assumes the model's uncalibrated error and says so
  await expect(page.locator('#stRangeBody')).toHaveAttribute('aria-busy', 'false', { timeout: 30000 })
  await expect(page.locator('#stRangeBody thead')).toContainText('14 dB weaker')
  await expect(page.locator('#statsView')).toContainText('No drive measurements calibrate this route, so the range assumes 14 dB')
})

// Many route files list only the calls: the along-route chart then has no passing stations to label.
test('the Statistics view opens on a route with no passing stations', async ({ page }) => {
  const meta = JSON.parse(readFileSync(path.resolve('tests/.generated', 'meta.json'), 'utf-8'))
  meta.stations = meta.stations.filter((s: { stop: boolean }) => s.stop)
  await page.route(url => /\/data\/[^/]+\/meta\.json$/.test(url.pathname), route => route.fulfill({ json: meta }))
  await page.goto('/?view=stats')
  await expect(page.locator('#statsView .st-kpi')).toHaveCount(6)
  await expect(page.locator('#statsView .st-pass')).toHaveCount(0)
  await expect(page.locator('#statsView .st-stn').first()).toBeVisible()
})

test('the Statistics view says what the connection is good for, leg by leg, with thresholds that can be changed', async ({ page }) => {
  await page.goto('/?view=stats')
  const use = page.locator('#stUseBody'), legs = page.locator('#stLegsBody')
  await expect(use.locator('tbody tr')).toHaveCount(5)                       // the train link, then four activities
  await expect(use.locator('tbody .st-act')).toHaveText(['Train link ≥ 20 Mbps', 'Messaging & email', 'Web browsing', 'Video call', 'HD streaming, 720p'])
  await expect(use.locator('.st-strip')).toHaveCount(5)
  await expect(use.locator('tbody tr').nth(3)).toContainText('1.5 Mbps · 150 ms · 1 %')
  await expect(legs.locator('tbody tr')).toHaveCount(6)                      // seven calling points
  await expect(legs.locator('thead')).toContainText('Video call works')
  await expect(legs.locator('tbody tr').first()).toContainText('09:00–09:45')

  // a video call that needs 1000 Mbps per passenger never works, here and leg by leg
  await page.locator('#stTh summary').click()
  await page.locator('input[name="call.mbps"]').fill('1000')
  await expect(use.locator('tbody tr').nth(3)).toContainText('never works')
  await expect(use.locator('tbody tr').nth(3)).toContainText('1000 Mbps · 150 ms · 1 %')
  await expect(legs.locator('tbody tr').first().locator('td.st-strong')).toHaveText('0.0 %')
  await expect(page.locator('#stTh summary')).toContainText('changed')
  await expect(page.locator('input[name="call.mbps"]')).toBeFocused()        // typing is not interrupted by the redraw
  expect(await page.evaluate(() => localStorage.getItem('tls-stats-needs'))).toContain('1000')

  // the leg table can follow another activity
  await page.locator('#stLegAct').selectOption('link')
  await expect(legs.locator('thead')).toContainText('≥ 20 Mbps works')

  // the thresholds are kept for the next visit, and reset puts the defaults back
  await page.reload()
  await expect(page.locator('#stUseBody tbody tr').nth(3)).toContainText('never works')
  await page.locator('#stTh summary').click()
  await page.locator('#stThReset').click()
  await expect(page.locator('#stUseBody tbody tr').nth(3)).not.toContainText('never works')
  await expect(page.locator('input[name="call.mbps"]')).toHaveValue('1.5')
  await expect(page.locator('#stTh')).toHaveAttribute('open', '')
  expect(await page.evaluate(() => localStorage.getItem('tls-stats-needs'))).toBeNull()

  // the jump row takes the keyboard to a section
  await page.locator('[data-jump="stLegsH"]').click()
  await expect(page.locator('#stLegsH')).toBeFocused()
})

test('the Statistics view runs every mix of links, and one can be fitted from it', async ({ page }) => {
  await page.goto('/?view=stats')
  const mix = page.locator('#stMixBody')
  await expect(mix).toHaveAttribute('aria-busy', 'false', { timeout: 30000 })
  await expect(mix.locator('.st-steps li')).toHaveCount(4)                     // best one, two, three and four networks
  const best = mix.locator('.st-mtable').first()                               // the best mix at each size (the full ranking is folded away)
  await expect(best.locator('tr.st-cur')).toContainText('Four networks + satellite')
  await expect(best.locator('tr.st-cur')).toContainText('Fitted now')
  await mix.locator('#stMixAll summary').click()
  await expect(mix.locator('#stMixAll summary')).toHaveText('All 31 mixes, ranked')
  await expect(mix.locator('#stMixAll tbody tr')).toHaveCount(31)

  // fit the best single network: the whole app follows, and the mixes need no re-run
  const one = best.locator('tbody tr', { hasText: 'One network' }).filter({ hasNotText: 'satellite' })
  const name = (await one.locator('.st-mix').textContent())!.trim()
  await one.locator('button[data-mix]').click()
  await expect(page.locator('#stMixBody .st-mtable').first().locator('tr.st-cur')).toContainText('One network')
  await expect(page.locator('#stMixBody')).toHaveAttribute('aria-busy', 'false')
  await expect(page.locator('#stMixH')).toBeFocused()
  await expect(page.locator('#statsView .st-chip[aria-pressed="true"]')).toHaveCount(1)
  await expect(page.locator('#statsView .st-chip[aria-pressed="true"]')).toHaveText(name)
  await expect(page.locator('#statsView .st-hm-name')).toHaveCount(1)
})

test('the Statistics view shows how far the figures could move with the calibration error', async ({ page }) => {
  await page.goto('/?view=stats')
  const range = page.locator('#stRangeBody')
  await expect(range).toHaveAttribute('aria-busy', 'false', { timeout: 30000 })
  await expect(range.locator('thead')).toContainText('10.7 dB weaker')
  await expect(range.locator('thead')).toContainText('10.7 dB stronger')
  await expect(range.locator('tbody tr')).toHaveCount(8)
  await expect(page.locator('#statsView')).toContainText('Measured signal has averaged 4.3 dB stronger than predicted')
  // the same range as a band on the along-route chart, in its legend and its tooltip
  await expect(page.locator('#stChart .st-band')).toHaveCount(1)
  await expect(page.locator('#stBandKey')).toBeVisible()
  await expect(page.locator('#stBandKey')).toHaveText('Range ±10.7 dB')
  await page.locator('#stChart').focus()
  await expect(page.locator('#stTip')).toContainText('Range ±10.7 dB')
})

test('live trains: without a Realtime Trains token the panel says what is needed', async ({ page }) => {
  await page.locator('.rail-btn[data-panel="live"]').click()
  await expect(page.locator('#liveStatus')).toContainText('Realtime Trains API token')
  await expect(page.locator('#liveList li')).toHaveCount(0)
  await expect(page.locator('a.live-field')).toHaveAttribute('href', './field.html')   // on a train: measure it instead
})

test('live trains are listed with the connection where they are, and one can be followed', async ({ page }) => {
  // a feed with two trains between the route's first two stations: one each way
  await page.route('**/api/live?**', async route => {
    const stations = new URL(route.request().url()).searchParams.get('stations')
    if (!stations) return route.fulfill({ json: { status: 'unavailable', source: 'Realtime Trains', attribution: '', fetchedAt: '', trains: [] } })   // one train's full calls: not part of these tests
    const [a, b] = stations.split(',')
    const at = (m: number) => new Date(Date.now() + m * 60_000).toISOString()
    const tag = '<img id="xss-live" src="data:," onerror="window.__xss=1">'
    return route.fulfill({ json: { status: 'ok', source: 'Realtime Trains', attribution: 'Times: Realtime Trains', fetchedAt: at(0), trains: [
      { id: 'gb-nr:P1:2026-12-17', label: '1S10', operator: `LNER ${tag}`, origin: 'London Kings Cross', destination: `Edinburgh ${tag}`,
        calls: [{ code: a, dep: { sch: at(-12), act: at(-10) } }, { code: b, arr: { sch: at(8), est: at(10) } }] },
      { id: 'gb-nr:P2:2026-12-17', label: '1E99', calls: [{ code: b, dep: { sch: at(-5), act: at(-5) } }, { code: a, arr: { sch: at(15), est: at(15) } }] },
    ] } })
  })
  await page.locator('.rail-btn[data-panel="live"]').click()
  const box = page.locator('#ly_live'), status = page.locator('#liveStatus'), rows = page.locator('.live-row')
  await box.uncheck()
  await expect(status).toContainText('Off')
  await box.check()                              // asks the feed again
  await expect(status).toContainText('2 trains on this line')
  await expect(rows).toHaveCount(2)
  await expect(rows.first()).toContainText('1S10')
  await expect(rows.first()).toContainText('2 min late')
  await expect(rows.first()).toContainText(/\d+ Mbps, Wi-Fi (Excellent|Good|Usable|Poor|Outage)/)
  await expect(page.locator('#liveSrc')).toContainText('Realtime Trains')
  await expect(page.locator('#xss-live')).toHaveCount(0)
  expect(await page.evaluate(() => (window as any).__xss)).toBeUndefined()

  // following the first moves the simulation to it and plays along in real time
  const clock = async () => page.evaluate(() => { const s = (window as any).__tls.store.state; return { t: s.t, playing: s.playing, speed: s.speed } })
  await rows.first().click()
  await expect(rows.first()).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('#liveChip')).toBeVisible()
  await expect(page.locator('#liveChipText')).toContainText('Following 1S10')
  const st = await clock()
  expect(st.playing).toBe(true)
  expect(st.speed).toBe(1)
  const tB = await page.evaluate(() => { const d = (window as any).__tls.store.state.data; return d.t[d.meta.stations[1].sample_id] })
  expect(st.t).toBeGreaterThan(0)
  expect(st.t).toBeLessThan(tB)                 // between the first two stations

  // taking the clock back stops following
  await page.locator('#scrub').fill('60000')
  await expect(page.locator('#liveChip')).toBeHidden()
  await expect(rows.first()).toHaveAttribute('aria-pressed', 'false')

  // a train coming the other way holds the clock where it is; the chip's button stops following
  await rows.nth(1).click()
  await expect(page.locator('#liveChipText')).toContainText('Following 1E99')
  expect((await clock()).playing).toBe(false)
  await page.locator('#liveChipStop').click()
  await expect(page.locator('#liveChip')).toBeHidden()
})

test('live trains can be filtered by operator, on the list and kept for the route', async ({ page }) => {
  await page.route('**/api/live?**', async route => {
    const stations = new URL(route.request().url()).searchParams.get('stations')
    if (!stations) return route.fulfill({ json: { status: 'unavailable', source: 'Realtime Trains', attribution: '', fetchedAt: '', trains: [] } })   // one train's full calls: not part of these tests
    const [a, b] = stations.split(',')
    const at = (m: number) => new Date(Date.now() + m * 60_000).toISOString()
    const run = (id: string, label: string, operator: string | undefined, from: string, to: string, off: number) =>
      ({ id, label, operator, calls: [{ code: from, dep: { sch: at(-off), act: at(-off) } }, { code: to, arr: { sch: at(20 - off), est: at(20 - off) } }] })
    return route.fulfill({ json: { status: 'ok', source: 'Realtime Trains', attribution: 'Times: Realtime Trains', fetchedAt: at(0), trains: [
      run('gb-nr:P1:2026-12-17', '1S10', 'LNER', a, b, 10), run('gb-nr:P3:2026-12-17', '1S12', 'LNER', a, b, 4),
      run('gb-nr:P2:2026-12-17', '1E99', 'Grand Central', b, a, 6), run('gb-nr:P4:2026-12-17', '5Z01', undefined, b, a, 12),
    ] } })
  })
  await page.locator('.rail-btn[data-panel="live"]').click()
  const status = page.locator('#liveStatus'), rows = page.locator('.live-row'), menu = page.locator('#liveOp')
  await page.locator('#ly_live').uncheck()
  await page.locator('#ly_live').check()           // asks the feed again, now with the trains above
  await expect(status).toContainText('4 trains on this line')
  // every operator, most trains first and trains with no operator last
  await expect(menu.locator('option')).toHaveText(['All (4)', 'LNER (2)', 'Grand Central (1)', 'Other (1)'])
  await expect(menu).toHaveValue('')

  await menu.selectOption('LNER')
  await expect(rows).toHaveCount(2)
  await expect(status).toContainText('2 of 4 trains on this line')
  await menu.selectOption('Grand Central')
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toContainText('1E99')

  // following a train and then filtering its operator out lets it go
  await rows.first().click()
  await expect(page.locator('#liveChipText')).toContainText('Following 1E99')
  await menu.selectOption('LNER')
  await expect(page.locator('#liveChip')).toBeHidden()
  await expect(rows).toHaveCount(2)

  // the filter is kept for this route
  await page.reload()
  await expect(page.locator('#kpis .kpi')).toHaveCount(6)
  await page.locator('.rail-btn[data-panel="live"]').click()
  await expect(status).toContainText('2 of 4 trains on this line')
  await expect(menu).toHaveValue('LNER')
  await menu.selectOption('')
  await expect(rows).toHaveCount(4)
  await expect(status).toContainText('4 trains on this line')
  expect(await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('tls-live-ops')))).toEqual([])
})

test('a followed train shows the Wi-Fi ahead and its stops; the list is grouped, sorted and summed up; the strip follows', async ({ page }) => {
  let serviceAsked = '', codes: string[] = []
  await page.route('**/api/live?**', async route => {
    const q = new URL(route.request().url()).searchParams
    if (q.get('service')) serviceAsked = q.get('service')!
    if (q.get('stations')) codes = q.get('stations')!.split(',')
    const [a, b] = codes
    const at = (m: number) => new Date(Date.now() + m * 60_000).toISOString()
    // three trains a → b at different points of the run, the middle one 6 minutes late; one b → a
    const run = (n: string, off: number, late = 0) => ({ id: `gb-nr:${n}:2026-12-17`, label: n, operator: 'LNER', origin: 'London Kings Cross', destination: 'Edinburgh',
      calls: [{ code: a, dep: { sch: at(-off - late), act: at(-off) } }, { code: b, arr: { sch: at(20 - off - late), est: at(20 - off) } }] })
    const trains = [run('1A01', 15), run('1A02', 10, 6), run('1A03', 5),
      { id: 'gb-nr:1B01:2026-12-17', label: '1B01', operator: 'LNER', calls: [{ code: b, dep: { sch: at(-5), act: at(-5) } }, { code: a, arr: { sch: at(15), est: at(15) } }] }]
    return route.fulfill({ json: { status: 'ok', source: 'Realtime Trains', attribution: 'Times: Realtime Trains', fetchedAt: at(0),
      trains: q.get('service') ? trains.filter(t => t.id === q.get('service')) : trains } })
  })
  await page.locator('.rail-btn[data-panel="live"]').click()
  await page.locator('#ly_live').uncheck()
  await page.locator('#ly_live').check()
  const status = page.locator('#liveStatus'), rows = page.locator('.live-row'), groups = page.locator('.live-grp-h')
  await expect(status).toContainText('4 trains on this line')
  // the whole line at a glance, then one group per direction, along the line by default
  await expect(page.locator('#liveSum')).toContainText(/Now.*\d+ (Excellent|Good|Usable|Poor|Outage)/)
  await expect(groups).toHaveCount(2)
  await expect(groups.first()).toContainText('Towards')
  await expect(groups.first()).toContainText('3')
  const order = () => rows.evaluateAll(bs => bs.map(b => b.querySelector('b')!.textContent))
  expect(await order()).toEqual(['1A03', '1A02', '1A01', '1B01'])
  await expect(rows.nth(1)).toContainText('+6')
  await page.locator('#liveSort').selectOption('delay')
  expect(await order()).toEqual(['1A02', '1A03', '1A01', '1B01'])   // the late one first, the rest in line order

  // following one opens what it meets next: the next 20 minutes of Wi-Fi and its stops (its full calls asked for)
  await rows.filter({ hasText: '1A01' }).click()
  const detail = page.locator('.live-detail')
  await expect(detail).toHaveCount(1)
  await expect(detail).toContainText('Next 20 min')
  await expect(detail.locator('.ld-lines li').first()).toContainText(/(Excellent|Good|Usable|Poor|Outage) (now|for the next)/)
  await expect(detail.locator('.ld-stops li')).toHaveCount(1)
  await expect(detail).toContainText('Last stop on this route')
  expect(serviceAsked).toBe('gb-nr:1A01:2026-12-17')
  await expect(page.locator('#liveChipText')).toContainText('Following 1A01')

  // the trains are on the strip too: a click on one follows it
  const strip = await page.evaluate(() => {
    const st = (window as any).__tls.store.state, c = document.getElementById('tl')!.getBoundingClientRect()
    const mk = (window as any).__tls.live.strip().find((m: any) => m.label === '1A03')
    return { x: c.left + 78 + mk.m / st.data.meta.length_m * (c.width - 78 - 12), y: c.top + 10 }
  })
  await page.mouse.click(strip.x, strip.y)
  await expect(page.locator('#liveChipText')).toContainText('Following 1A03')
  await expect(rows.filter({ hasText: '1A03' })).toHaveAttribute('aria-pressed', 'true')

  // the sort is kept
  await page.reload()
  await expect(page.locator('#kpis .kpi')).toHaveCount(6)
  await expect(page.locator('#liveSort')).toHaveValue('delay')
})

test('field tests: measured against the model on the Statistics view, and where to test next there and on the map', async ({ page }) => {
  // made-up tests along the test route: EE from a phone on samples 30 to 44, Vodafone from a roof antenna, one on the
  // train's Wi-Fi, one with a rough position and one far off the line
  const t = tableFromIPC(readFileSync(path.resolve('tests/.generated/route.arrow')))
  const lat = t.getChild('latitude')!.toArray() as Float64Array, lon = t.getChild('longitude')!.toArray() as Float64Array
  const row = (i: number, net: string, dev: string, mbps: number | null, acc = 12) => ['2026-12-17T14:00:00.000Z', lat[i], lon[i], acc, 2, net, dev, mbps, 45, 'ecml_kgx_edb', 0]
  const rows = [
    ...Array.from({ length: 15 }, (_, k) => row(30 + k, 'EE', 'handset', [3, 18, 42, 0, 9][k % 5])),
    row(60, 'Vodafone', 'rooftop', 55), row(61, 'Vodafone', 'rooftop', 61),
    row(70, 'Train Wi-Fi', 'train-wifi', 4), row(80, 'EE', 'handset', 12, 900),
    ['2026-12-17T14:00:00.000Z', 40.0, -3.7, 10, 1, 'EE', 'handset', 30, 40, null, 1],
  ]
  let asked = ''
  await page.route('**/api/field/points?**', route => { asked = new URL(route.request().url()).searchParams.get('country')!; return route.fulfill({ json: { country: 'GB', cols: [], runs: 2, rows, more: false } }) })

  await page.locator('#viewSwitch button[data-view="stats"]').click()
  await page.locator('.st-jump button', { hasText: 'Field tests' }).click()
  const body = page.locator('#stFieldBody')
  await expect(body.locator('.st-field-table tbody tr')).toHaveCount(2)
  expect(asked).toBe('GB')
  await expect(body).toContainText('19 tests on this line from 1 trip')          // the one far off the line is another line's
  await expect(body).toContainText('1 with a rough position')
  await expect(body).toContainText('1 on the train')
  await expect(body.locator('.st-field-table tbody tr').first()).toContainText('EE')
  await expect(body.locator('.st-field-table tbody tr').first().locator('td').first()).toHaveText('15')
  await expect(body.locator('.st-field-table tbody tr').nth(1)).toContainText('roof antenna')
  await expect(body.locator('circle.st-fdot')).toHaveCount(17)
  await expect(body.locator('polyline.st-fline')).toHaveCount(2)                 // the model for each network tested
  await expect(body.locator('h3')).toHaveText('Where to test next')
  await expect(body.locator('.st-wrow')).toHaveCount(4)                         // one strip per mobile network
  await expect(body.locator('rect.st-tested').first()).toBeAttached()

  // the same on the map: the tests as dots and the stretches that want testing
  await page.locator('#viewSwitch button[data-view="map"]').click()
  await page.locator('.rail-btn[data-panel="layers"]').click()
  await page.locator('#ly_field').check()
  await expect.poll(() => page.evaluate(() => (window as any).__tls.field.layers(false).map((l: any) => [l.id, l.props.data.length]))).toEqual([['field-wanted', expect.any(Number)], ['field-tests', 19]])
})

test('field tests: a site without the store says so, and still lists where to test', async ({ page }) => {
  await page.route('**/api/field/points?**', route => route.fulfill({ status: 503, json: { error: 'Field tests are not set up on this site yet.' } }))
  await page.locator('#viewSwitch button[data-view="stats"]').click()
  const body = page.locator('#stFieldBody')
  await expect(body).toContainText('Field tests are not set up on this site yet. The list of stretches to test below works without them.')
  await expect(body.locator('.st-field-table')).toHaveCount(0)
  await expect(body.locator('.st-wrow')).toHaveCount(4)
})
