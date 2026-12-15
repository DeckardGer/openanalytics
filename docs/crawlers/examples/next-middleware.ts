/**
 * Next.js: report AI crawler requests from `middleware.ts` (Next.js 15) or
 * `proxy.ts` (Next.js 16, where the export is named `proxy`).
 *
 * Copy `openanalytics-crawlers.ts` next to this file. Set two server-side
 * environment variables (never `NEXT_PUBLIC_`):
 *
 *   OA_COLLECTOR_URL=https://collect.example.com
 *   OA_INGEST_KEY=oa_ik_...
 *
 * Middleware runs before the page is rendered, so the response status is not
 * known here and is left out; the crawler, the path and the verdict are all
 * still recorded. To record the status too, report from a place that has the
 * response (a custom server, or your CDN: see the Cloudflare Worker example).
 */
import { NextResponse, type NextFetchEvent, type NextRequest } from 'next/server'
import { reportCrawlerHit } from './openanalytics-crawlers'

export function middleware(request: NextRequest, event: NextFetchEvent) {
  // Fire and forget: `waitUntil` keeps the function alive for the send after
  // the response has gone, so this adds nothing to the page's latency.
  event.waitUntil(
    reportCrawlerHit(
      request,
      {},
      {
        // eslint-disable-next-line no-restricted-globals -- an example for your app, not a service of this repository
        endpoint: process.env.OA_COLLECTOR_URL ?? '',
        // eslint-disable-next-line no-restricted-globals -- as above
        ingestKey: process.env.OA_INGEST_KEY ?? '',
      },
    ),
  )
  return NextResponse.next()
}

export const config = {
  // Skip build output and images before the middleware even runs.
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
}
