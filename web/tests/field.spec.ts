// Field test (field.html) on a phone: a run of tests with the phone's position, outages and sign-in failures told
// apart, kept on the phone and exported as the file `tcs train` reads (tests/test_field_csv.py reads the same header).
import { test, expect, devices } from '@playwright/test'
import { readFileSync } from 'node:fs'

const HEADER = 'timestamp,latitude,longitude,gps_accuracy_m,gps_age_s,speed_kmh,network,measured_with,download_mbps,latency_ms,test_bytes,test_seconds,connection_type,error,service,isp_asn,isp_name,headcode,service_id,route_id'
const { viewport, userAgent, deviceScaleFactor, isMobile, hasTouch } = devices['Pixel 7']
test.use({ viewport, userAgent, deviceScaleFactor, isMobile, hasTouch, locale: 'en-GB',
  permissions: ['geolocation'], geolocation: { latitude: 53.7955, longitude: -1.5491, accuracy: 10 } })

test.beforeEach(async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('response', r => { if (r.url().startsWith('http://127.0.0.1:4178/') && r.status() >= 400) errors.push(`HTTP ${r.status()}: ${r.url()}`) })
  ;(page as any).appErrors = errors
})
test.afterEach(async ({ page }) => { expect((page as any).appErrors).toEqual([]) })

test('a run on a phone: tests with a position, outages and sign-in failures told apart, saved and exported for tcs train', async ({ page }) => {
  await page.goto('/field.html')
  await expect(page.locator('#btnGo')).toHaveText('Start')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)   // no sideways scrolling
  expect((await page.locator('#network label').first().boundingBox())!.height).toBeGreaterThanOrEqual(44)   // thumb-sized
  await expect(page.locator('#country input:checked')).toHaveValue('GB')
  await page.locator('#network label', { hasText: 'O2' }).click()
  await page.locator('#every label', { hasText: '15 s' }).click()
  await page.locator('#cap label', { hasText: '2 MB' }).click()
  await page.fill('#service', '1A23 coach C')
  await expect(page.locator('#setupLine')).toHaveText('O2 · phone · every 15 s · 2 MB')

  await page.click('#btnGo')
  await expect(page.locator('#btnGo')).toHaveText('Stop')
  await expect(page.locator('#totTests')).toHaveText('1')
  await expect(page.locator('#nowMbps')).toHaveText(/^\d+(\.\d)?$/)
  await expect(page.locator('#nowGps')).toHaveText('±10 m')
  await expect(page.locator('#network input').first()).toBeDisabled()   // the set-up is fixed while a run records

  // nothing comes: an outage
  await page.route('**/field/blob.bin*', r => r.abort('internetdisconnected'))
  await page.click('#btnNow')
  await expect(page.locator('#totTests')).toHaveText('2')
  await expect(page.locator('#nowBand')).toHaveText('No data')
  await expect(page.locator('#totOut')).toHaveText('1 (50%)')
  // signed out of the site (Access redirects to its login page): no result, and not an outage
  await page.unroute('**/field/blob.bin*')
  await page.route('**/field/blob.bin*', r => r.fulfill({ status: 302, headers: { location: 'https://example.cloudflareaccess.com/cdn-cgi/access/login' } }))
  await page.click('#btnNow')
  await expect(page.locator('#warn')).toContainText('sign-in')
  await expect(page.locator('#totTests')).toHaveText('2')
  await page.unroute('**/field/blob.bin*')
  await page.click('#btnNow')
  await expect(page.locator('#totTests')).toHaveText('3')
  await expect(page.locator('#warn')).toBeHidden()
  await expect(page.locator('#bars i')).toHaveCount(4)

  // stopped: saved on the phone, and exported as the file tcs train reads
  await page.click('#btnGo')
  await expect(page.locator('#network input').first()).toBeEnabled()
  const run = page.locator('#runs li')
  await expect(run).toHaveCount(1)
  await expect(run).toContainText('O2 · phone, mobile data')
  await expect(run).toContainText('1A23 coach C')
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#runs button[data-act="download"]')])
  expect(dl.suggestedFilename()).toMatch(/^field-test-\d{4}-\d\d-\d\d-\d{4}-O2-handset\.csv$/)
  const lines = readFileSync((await dl.path())!, 'utf8').trim().split('\n')
  expect(lines[0]).toBe(HEADER)
  expect(lines).toHaveLength(5)
  const cols = HEADER.split(',')
  const rows = lines.slice(1).map(l => Object.fromEntries(l.split(',').map((v, i) => [cols[i], v])))   // this run's notes have no commas
  expect(rows.map(r => r.network)).toEqual(['O2', 'O2', 'O2', 'O2'])
  expect(rows.map(r => r.measured_with)).toEqual(['handset', 'handset', 'handset', 'handset'])
  expect(rows.map(r => r.error)).toEqual(['', 'no connection', 'signed out', ''])
  expect(Number(rows[0].download_mbps)).toBeGreaterThan(0)
  expect([rows[1].download_mbps, rows[2].download_mbps]).toEqual(['0', ''])
  expect([rows[0].latitude, rows[0].longitude, rows[0].gps_accuracy_m]).toEqual(['53.7955', '-1.5491', '10'])
  expect(Number(rows[0].test_bytes)).toBeGreaterThanOrEqual(2e6)
  expect(rows[0].service).toBe('1A23 coach C')

  // a reload keeps the run and the set-up; deleting takes two taps
  await page.reload()
  await expect(page.locator('#network input:checked')).toHaveValue('O2')
  await expect(page.locator('#runs li')).toHaveCount(1)
  const del = page.locator('#runs button[data-act="delete"]')
  await del.click()
  await expect(del).toHaveText('Tap again to delete')
  await del.click()
  await expect(page.locator('#runs li')).toHaveCount(0)
  await expect(page.locator('#runsEmpty')).toBeVisible()
})

test("the train's Wi-Fi needs no network, and the page says when the phone is on the wrong connection", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'connection', { value: { type: 'cellular' }, configurable: true }))
  await page.goto('/field.html')
  await page.locator('#mode label', { hasText: "train's Wi-Fi" }).click()
  await expect(page.locator('#networkRow')).toBeHidden()
  await expect(page.locator('#capNote')).toContainText('2 MB is safest')
  await page.click('#btnGo')
  await expect(page.locator('#totTests')).toHaveText('1')
  await expect(page.locator('#warn')).toContainText("not the train's Wi-Fi")
  await expect(page.locator('#nowWhat')).toHaveText('Train Wi-Fi')
  await page.click('#btnGo')
  await expect(page.locator('#runs li')).toContainText('Train Wi-Fi')
})

// ---- the train, the network and sending ------------------------------------------------------------------------
// A line east-west through Leeds (where the phone is), and the live times of two trains on it
const L = 19727
const LINE = { id: 'leeds_test', name: 'Huddersfield – York', operator: 'TransPennine Express', country: 'GB', from: 'Huddersfield', to: 'York', len: L,
  pts: [-1.7, 53.7955, -1.4, 53.7955], d: [0, L], st: [['HUD', 'Huddersfield', 0], ['LDS', 'Leeds', 9923], ['YRK', 'York', L]] }
const at = (mins: number) => new Date(Date.now() + mins * 60_000).toISOString()
const call = (code: string, arr: number | null, dep: number | null) => ({ code, ...(arr != null ? { arr: { sch: at(arr) } } : {}), ...(dep != null ? { dep: { sch: at(dep) } } : {}) })
const feed = () => ({ status: 'ok', source: 'Realtime Trains', attribution: 'Times: Realtime Trains', fetchedAt: at(0), trains: [
  { id: 'gb-nr:X99:2026-12-17', label: '9X99', operator: 'Northern', origin: 'Huddersfield', destination: 'Leeds', calls: [call('HUD', null, -15), call('LDS', -1, 2)] },   // standing at Leeds
  { id: 'gb-nr:P23:2026-12-17', label: '1P23', operator: 'TransPennine Express', origin: 'Manchester Airport', destination: 'Newcastle', calls: [call('LDS', -3, -1), call('YRK', 11, 12)] },
] })

async function mockSite(page: import('@playwright/test').Page, o: { asn?: () => number; sent?: unknown[]; logs?: string[] } = {}) {
  const orgs: Record<number, string> = { 12576: 'EE Limited', 25135: 'Vodafone Limited', 398830: 'Icomera US, Inc.' }
  await page.route('**/field/lines-GB.json', r => r.fulfill({ json: { lines: [LINE] } }))
  await page.route('**/api/live?*', r => r.fulfill({ json: feed() }))
  await page.route('**/api/field/info*', r => { const asn = o.asn?.() ?? 12576; return r.fulfill({ json: { asn, org: orgs[asn], country: 'GB', store: true } }) })
  await page.route('**/api/field/runs', r => { o.sent?.push(r.request().postDataJSON()); return r.fulfill({ json: { ok: true, tests: (r.request().postDataJSON() as any).run.rows.length } }) })
  await page.route('**/api/field/files?*', r => { o.logs?.push(`${r.request().url()} ${r.request().postData()}`); return r.fulfill({ json: { ok: true, bytes: 10 } }) })
}

test('finds the train from the position and the live times, notes the network, and sends the run and an app log', async ({ page }) => {
  const sent: any[] = [], logs: string[] = []
  await mockSite(page, { sent, logs })
  await page.goto('/field.html')
  // the network the phone is on: offered in the set-up when another is picked
  await expect(page.locator('#netSeenText')).toHaveText('This phone is connected through EE.')
  await page.locator('#network label', { hasText: 'O2' }).click()
  await expect(page.locator('#btnUseNet')).toHaveText('Use EE')
  await page.click('#btnUseNet')
  await expect(page.locator('#network input:checked')).toHaveValue('EE')
  await expect(page.locator('#btnUseNet')).toBeHidden()
  await expect(page.locator('#autoSendRow')).toBeVisible()           // the site can take runs

  // your train: the nearest one first; "not this one" moves to the next
  await page.click('#trainAct button[data-train="find"]')
  await expect(page.locator('#trainMain')).toContainText('Looks like 9X99 Huddersfield → Leeds')
  await expect(page.locator('#trainNote')).toContainText('other trains are near')
  await expect(page.locator('#trainAside')).toHaveText('at Leeds')
  await page.click('#trainAct button[data-train="no"]')
  await expect(page.locator('#trainMain')).toContainText('Looks like 1P23 Manchester Airport → Newcastle')
  await page.click('#trainAct button[data-train="yes"]')
  await expect(page.locator('#trainMain')).toHaveText('1P23 Manchester Airport → Newcastle')
  await expect(page.locator('#trainNote')).toHaveText('TransPennine Express · on Huddersfield – York')

  await page.click('#btnGo')
  await expect(page.locator('#totTests')).toHaveText('1')
  await expect(page.locator('#nowVia')).toHaveText('Connected through EE · AS12576')
  await expect(page.locator('#warn')).toBeHidden()
  await page.click('#btnGo')

  // sent by itself when it stops, with the train and the network on every test
  await expect(page.locator('#runs li .frun-sent')).toContainText('Sent')
  expect(sent).toHaveLength(1)
  expect(sent[0].run.train).toEqual({ route: 'leeds_test', service: 'gb-nr:P23:2026-12-17', headcode: '1P23', operator: 'TransPennine Express', origin: 'Manchester Airport', destination: 'Newcastle' })
  expect(sent[0].run.rows[0]).toMatchObject({ isp: 12576, ispName: 'EE Limited', lat: 53.7955 })
  await expect(page.locator('#runs li')).toContainText('1P23 Manchester Airport → Newcastle')
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#runs button[data-act="download"]')])
  const [head, first] = readFileSync((await dl.path())!, 'utf8').trim().split('\n')
  expect(head).toBe(HEADER)
  expect(first).toMatch(/,12576,EE Limited,1P23,gb-nr:P23:2026-12-17,leeds_test$/)

  // an Android app's log
  await page.locator('#logApp label', { hasText: 'NetTrack' }).click()
  await expect(page.locator('#btnLog')).toBeDisabled()
  await page.setInputFiles('#logFile', { name: 'journey.csv', mimeType: 'text/csv', buffer: Buffer.from('Timestamp,Latitude,Longitude,Operatorname,Level\n2026.12.17_14.05.10,53.79,-1.54,EE,-95\n') })
  await expect(page.locator('#logFileName')).toContainText('journey.csv')
  await page.click('#btnLog')
  await expect(page.locator('#logState')).toContainText('Sent journey.csv')
  expect(logs).toHaveLength(1)
  expect(logs[0]).toContain('country=GB&app=gnettrack&name=journey.csv')
  expect(logs[0]).toContain('Operatorname,Level')
})

test('the page says when tests go through another network or the train\'s Wi-Fi', async ({ page }) => {
  let asn = 25135
  await mockSite(page, { asn: () => asn })
  await page.goto('/field.html')
  await page.locator('#network label').filter({ hasText: /^EE$/ }).click()
  await page.click('#btnGo')
  await expect(page.locator('#warn')).toContainText('Tests are going through Vodafone, not EE')
  asn = 398830
  await page.click('#btnNow')
  await expect(page.locator('#warn')).toContainText("on the train's Wi-Fi (Icomera (train Wi-Fi))")
  await expect(page.locator('#nowVia')).toContainText('Icomera (train Wi-Fi)')
  // left running, the line is found by itself (no direction yet, so it asks)
  await expect(page.locator('#trainMain')).toContainText('Looks like')
  await page.click('#btnGo')
})
