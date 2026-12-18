/** The site's Worker. Cloudflare serves the viewer's files straight from web/dist and runs this script only for
 *  /api/* (wrangler.jsonc: assets.run_worker_first), so the static site costs nothing extra. Routes:
 *    /api/live          the trains running on a route now (web/src/live/server.ts), with any API key held here as a
 *                       Worker secret, never in the page
 *    /api/field/...     the field test's network check, the store runs and Android logs are sent to, and the tests
 *                       read back for the viewer (web/src/field/server.ts; KV binding FIELD, added by the publish
 *                       workflow when it can make one)
 *  The whole site, these routes included, sits behind the Cloudflare Access rule. */
import { liveFeed } from '../web/src/live/server'
import { MAX_RUN_BYTES, info, points, saveFile, saveRun, type Answer, type FieldStore } from '../web/src/field/server'

interface Env {
  ASSETS: { fetch(req: Request): Promise<Response> }
  RTT_TOKEN?: string          // Realtime Trains API token (wrangler secret put RTT_TOKEN, or the dashboard)
  FIELD?: FieldStore          // Workers KV: field-test runs and Android logs sent from phones
}
interface Ctx { waitUntil(p: Promise<unknown>): void }

const JSON_TYPE = 'application/json; charset=utf-8'
const json = (a: Answer) => new Response(JSON.stringify(a.body), { status: a.status, headers: { 'content-type': JSON_TYPE, 'cache-control': 'no-store' } })
const notAllowed = (allow: string) => new Response('Method not allowed', { status: 405, headers: { allow } })

async function field(req: Request, path: string, env: Env): Promise<Response> {
  const size = Number(req.headers.get('content-length')) || null
  if (path === '/api/field/info') {
    if (req.method !== 'GET') return notAllowed('GET')
    return json(info((req as unknown as { cf?: Record<string, unknown> }).cf, !!env.FIELD))
  }
  if (path === '/api/field/runs') {
    if (req.method !== 'POST') return notAllowed('POST')
    if (size != null && size > MAX_RUN_BYTES) return json({ status: 413, body: { error: 'That run is too big to send in one go.' } })
    return json(await saveRun(await req.text(), env.FIELD))
  }
  if (path === '/api/field/points') {
    if (req.method !== 'GET') return notAllowed('GET')
    return json(await points(new URL(req.url).searchParams.get('country'), env.FIELD))
  }
  if (path === '/api/field/files') {
    if (req.method !== 'POST') return notAllowed('POST')
    const q = new URL(req.url).searchParams
    return json(await saveFile({ country: q.get('country'), app: q.get('app'), name: q.get('name'), size },
      () => req.arrayBuffer(), env.FIELD))
  }
  return json({ status: 404, body: { error: 'not found' } })
}

export default {
  async fetch(req: Request, env: Env, ctx: Ctx): Promise<Response> {
    const url = new URL(req.url)
    if (url.pathname.startsWith('/api/field/')) return field(req, url.pathname, env)
    if (url.pathname !== '/api/live') {
      if (url.pathname.startsWith('/api/')) return json({ status: 404, body: { error: 'not found' } })
      return env.ASSETS.fetch(req)
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return notAllowed('GET, HEAD')
    // One upstream fetch per route a minute at most, however many people have the map open: the answer is cached at
    // this Cloudflare location under the request's own address (country + stations; nothing about who asked).
    const cache = (caches as unknown as { default: Cache }).default
    const key = new Request(`${url.origin}${url.pathname}${url.search}`, { method: 'GET' })
    const hit = await cache.match(key)
    if (hit) return hit
    const { status, feed, maxAge } = await liveFeed(url.searchParams, { RTT_TOKEN: env.RTT_TOKEN })
    const body = JSON.stringify(feed)
    if (status === 200 && maxAge > 0) {
      ctx.waitUntil(cache.put(key, new Response(body, { status, headers: { 'content-type': JSON_TYPE, 'cache-control': `public, max-age=${maxAge}` } })))
    }
    return new Response(body, { status, headers: { 'content-type': JSON_TYPE, 'cache-control': `private, max-age=${Math.min(maxAge, 30)}` } })
  },
}
