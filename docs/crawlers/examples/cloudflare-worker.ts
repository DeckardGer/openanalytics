/**
 * Cloudflare Worker: report AI crawler requests from the edge, in front of any
 * origin (a static site, WordPress, a server you cannot change).
 *
 * Copy `openanalytics-crawlers.ts` next to this file and add two bindings:
 *
 *   wrangler secret put OA_INGEST_KEY          # oa_ik_...
 *   # wrangler.toml
 *   [vars]
 *   OA_COLLECTOR_URL = "https://collect.example.com"
 *
 * Route the Worker on your zone (`example.com/*`). It passes every request
 * through untouched and reports automated ones after the response is on its
 * way, so the visitor and the crawler both get the origin's answer at the
 * origin's speed.
 */
import { reportCrawlerHit } from './openanalytics-crawlers'

interface Env {
  readonly OA_COLLECTOR_URL: string
  readonly OA_INGEST_KEY: string
}

interface WorkerContext {
  waitUntil(promise: Promise<unknown>): void
  passThroughOnException?(): void
}

export default {
  async fetch(request: Request, env: Env, ctx: WorkerContext): Promise<Response> {
    // If anything below throws, Cloudflare serves the origin directly.
    ctx.passThroughOnException?.()

    const response = await fetch(request)

    // After the response: the status is known here, which middleware in front
    // of a renderer cannot say. `cf-connecting-ip` carries the real client
    // address, which is what lets the collector verify the crawler.
    ctx.waitUntil(
      reportCrawlerHit(
        request,
        { status: response.status },
        { endpoint: env.OA_COLLECTOR_URL, ingestKey: env.OA_INGEST_KEY },
      ),
    )
    return response
  },
}
