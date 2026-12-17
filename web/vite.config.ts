import { defineConfig, type Connect, type Plugin } from 'vite'
import { liveFeed } from './src/live/server'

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

export default defineConfig({
  base: './',   // relative asset paths so the packaged site works from any folder
  plugins: [liveApi()],
  server: { port: 5173, strictPort: false },
  worker: { format: 'es' },
  build: { target: 'es2022', chunkSizeWarningLimit: 2500 },
})
