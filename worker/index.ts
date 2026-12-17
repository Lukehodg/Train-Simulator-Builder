/** The site's Worker. Cloudflare serves the viewer's files straight from web/dist and runs this script only for
 *  /api/* (wrangler.jsonc: assets.run_worker_first), so the static site costs nothing extra. The one route is
 *  /api/live: the trains running on a route now (web/src/live/server.ts), with any API key held here as a Worker
 *  secret, never in the page. The whole site, this route included, sits behind the Cloudflare Access rule. */
import { liveFeed } from '../web/src/live/server'

interface Env {
  ASSETS: { fetch(req: Request): Promise<Response> }
  RTT_TOKEN?: string          // Realtime Trains API token (wrangler secret put RTT_TOKEN, or the dashboard)
}
interface Ctx { waitUntil(p: Promise<unknown>): void }

const JSON_TYPE = 'application/json; charset=utf-8'

export default {
  async fetch(req: Request, env: Env, ctx: Ctx): Promise<Response> {
    const url = new URL(req.url)
    if (url.pathname !== '/api/live') {
      if (url.pathname.startsWith('/api/')) return new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers: { 'content-type': JSON_TYPE } })
      return env.ASSETS.fetch(req)
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('Method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } })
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
