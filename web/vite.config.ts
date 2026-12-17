import { fileURLToPath } from 'node:url'
import { defineConfig, type Connect, type Plugin } from 'vite'
import { liveFeed } from './src/live/server'
import { BLOB_PATH, PING_PATH, testBlob } from './src/field/measure'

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

export default defineConfig({
  base: './',   // relative asset paths so the packaged site works from any folder
  plugins: [liveApi(), fieldTestFiles()],
  server: { port: 5173, strictPort: false },
  worker: { format: 'es' },
  build: {
    target: 'es2022', chunkSizeWarningLimit: 2500,
    rollupOptions: { input: { main: fileURLToPath(new URL('./index.html', import.meta.url)), field: fileURLToPath(new URL('./field.html', import.meta.url)) } },
  },
})
