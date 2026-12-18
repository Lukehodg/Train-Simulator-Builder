import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Connect, type Plugin } from 'vite'
import { liveFeed } from './src/live/server'
import { BLOB_PATH, PING_PATH, testBlob } from './src/field/measure'
import { lineFromMeta, linesPath, type FieldLine } from './src/field/lines'
import { info, points, saveFile, saveRun } from './src/field/server'

// /api/live in `npm run dev` and `npm run preview`: the same handler the site's Worker runs (worker/index.ts). A
// Realtime Trains token for GB is read from the RTT_TOKEN environment variable, never from the page.
const liveApi = (): Plugin => {
  const handle: Connect.NextHandleFunction = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    liveFeed(url.searchParams, { RTT_TOKEN: process.env.RTT_TOKEN }).then(({ status, feed }) => {
      res.statusCode = status
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.end(JSON.stringify(feed))
    }, e => { res.statusCode = 500; res.end(String(e)) })
  }
  return {
    name: 'tls-live-api',
    configureServer: server => { server.middlewares.use('/api/live', handle) },
    configurePreviewServer: server => { server.middlewares.use('/api/live', handle) },
  }
}

// The field test's files (field.html): a test file it downloads part of, and a tiny one for latency. Made at build time
// rather than kept in git; the same bytes every build, so a deploy finds them already uploaded. On the site they are
// plain static files, so a test costs the Worker nothing.
const fieldTestFiles = (): Plugin => {
  let blob: Uint8Array | undefined
  const files = (): Record<string, Uint8Array | string> => ({ [BLOB_PATH]: (blob ??= testBlob()), [PING_PATH]: 'ok\n' })
  const serve: Connect.NextHandleFunction = (req, res, next) => {
    const body = files()[(req.url ?? '').split('?')[0].replace(/^\//, '')]
    if (body === undefined) return next()
    res.setHeader('content-type', typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/octet-stream')
    res.setHeader('cache-control', 'no-store')
    res.end(body)
  }
  return {
    name: 'tls-field-test',
    configureServer: server => { server.middlewares.use(serve) },
    generateBundle() { for (const [fileName, source] of Object.entries(files())) this.emitFile({ type: 'asset', fileName, source }) },
  }
}

// The field test's lines (lines.ts), one file per country, from the route bundles in public/data at build time (the
// publish workflow puts them there before `npm run build`). In `npm run dev`, made from whatever bundles are there.
const DATA = fileURLToPath(new URL('./public/data/', import.meta.url))
function fieldLines(): Record<string, string> {
  const index = existsSync(`${DATA}index.json`) ? JSON.parse(readFileSync(`${DATA}index.json`, 'utf8')) as { routes?: { id: string; origin?: string; destination?: string }[] } : {}
  const by: Record<string, FieldLine[]> = { GB: [], US: [], DE: [] }
  for (const r of index.routes ?? []) {
    const path = `${DATA}${r.id}/meta.json`
    if (!/^[\w-]+$/.test(r.id) || !existsSync(path)) continue
    const line = lineFromMeta(JSON.parse(readFileSync(path, 'utf8')), r.origin, r.destination)
    if (line) (by[line.country] ??= []).push(line)
  }
  return Object.fromEntries(Object.entries(by).map(([c, lines]) => [linesPath(c), JSON.stringify({ lines })]))
}
const fieldLinesFiles = (): Plugin => ({
  name: 'tls-field-lines',
  configureServer: server => {
    server.middlewares.use((req, res, next) => {
      const path = (req.url ?? '').split('?')[0].replace(/^\//, '')
      if (!/^field\/lines-[A-Z]{2}\.json$/.test(path)) return next()
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.end(fieldLines()[path] ?? '{"lines":[]}')
    })
  },
  generateBundle() { for (const [fileName, source] of Object.entries(fieldLines())) this.emitFile({ type: 'asset', fileName, source }) },
})

// /api/field/* in `npm run dev` and `npm run preview`: the Worker's handlers with no store, so the page says sending
// isn't set up (the network check has nothing to report off Cloudflare)
const fieldApi = (): Plugin => {
  const handle: Connect.NextHandleFunction = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const done = (a: { status: number; body: unknown }) => {
      res.statusCode = a.status
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.end(JSON.stringify(a.body))
    }
    if (url.pathname === '/info') return done(info(undefined, false))
    if (url.pathname === '/runs' && req.method === 'POST') return void saveRun('', undefined).then(done)
    if (url.pathname === '/files' && req.method === 'POST') return void saveFile({}, async () => new ArrayBuffer(0), undefined).then(done)
    if (url.pathname === '/points') return void points(url.searchParams.get('country'), undefined).then(done)
    done({ status: 404, body: { error: 'not found' } })
  }
  return {
    name: 'tls-field-api',
    configureServer: server => { server.middlewares.use('/api/field', handle) },
    configurePreviewServer: server => { server.middlewares.use('/api/field', handle) },
  }
}

export default defineConfig({
  base: './',   // relative asset paths so the packaged site works from any folder
  plugins: [liveApi(), fieldTestFiles(), fieldLinesFiles(), fieldApi()],
  server: { port: 5173, strictPort: false },
  worker: { format: 'es' },
  build: {
    target: 'es2022', chunkSizeWarningLimit: 2500,
    rollupOptions: { input: { main: fileURLToPath(new URL('./index.html', import.meta.url)), field: fileURLToPath(new URL('./field.html', import.meta.url)) } },
  },
})
