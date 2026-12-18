import { normalizeCustomerEmail } from './customer-email.ts'
import { canonicalReferrerHost, isRedirectReferrer } from './referrer.ts'
import { scrubImportDimension } from './import-adapter.ts'
import { isIP } from 'node:net'
import { z } from 'zod'
import { redactSensitiveText, PII_REDACTED } from './event-sanitize.ts'

// Validate again at the worker boundary. The ZIP is operator-supplied, and
// private contact and payment fields must never be spread into analytics rows.
export function historyLabel(value: string): string {
  return value
    .split('/')
    .map((part) => {
      let plain = part
      try {
        plain = decodeURIComponent(part)
      } catch {
        /* Check malformed escapes literally. */
      }
      return isIP(plain.replace(/^\[|\]$/g, '')) || redactSensitiveText(plain) !== plain
        ? PII_REDACTED
        : part
    })
    .join('/')
}
const label = z.string().max(256).transform(scrubImportDimension).transform(historyLabel)
const event = z
  .strictObject({
    at: z.number().int().positive(),
    host: z
      .string()
      .max(253)
      .transform((host) => (isIP(host.replace(/^\[|\]$/g, '')) ? '' : host))
      .pipe(z.string().regex(/^[a-z0-9.-]*$/i))
      .default(''),
    path: z
      .string()
      .max(4096)
      .regex(/^(?:\/[^?#\r\n]*)?$/)
      .transform(historyLabel),
    goal: label,
    /**
     * Import this goal as a conversion (a goal in OpenAnalytics) rather than
     * a plain custom event. Set by the exporter's `--conversions` list.
     */
    conversion: z.literal(true).optional(),
  })
  .refine((e) => Boolean(e.path) !== Boolean(e.goal))
  .refine((e) => !e.conversion || Boolean(e.goal))
export const historyPayment = z.strictObject({
  provider: z
    .string()
    .regex(/^[a-z0-9_-]{1,40}$/i)
    .toLowerCase(),
  providerRefId: z.string().max(255).regex(/\S/),
  at: z.number().int().positive(),
})

const sourceFields = {
  referrer: label,
  source: label,
  medium: label,
  campaign: label,
  term: label,
  content: label,
  ref: label,
}

function withoutRedirect<T extends { referrer: string; ref: string }>(row: T): T {
  return isRedirectReferrer(canonicalReferrerHost(row.referrer))
    ? { ...row, referrer: '', ref: '' }
    : row
}

export const historyPaymentSource = z.strictObject(sourceFields).transform(withoutRedirect)

export const historyVisitor = z
  .strictObject({
    id: z.string().regex(/^[a-f0-9]{64}$/),
    payments: z.array(historyPayment).max(100000).optional(),
    email: z.string().transform(normalizeCustomerEmail).optional(),
    user: z.string().trim().max(128),
    first: z.number().int().nonnegative(),
    country: label,
    region: label,
    city: label,
    browser: label,
    os: label,
    device: label,
    ...sourceFields,
    paymentSource: historyPaymentSource.optional(),
    events: z.array(event).max(100000),
  })
  .transform(withoutRedirect)
export type HistoryVisitor = z.infer<typeof historyVisitor>

// Project provider responses onto a small allowlist before caching or staging.
// Page IDs, hostnames, user-agent strings from requests and IPs aren't dimensions.
const count = z.number().int().nonnegative()
const crawlerLabel = label.pipe(
  z
    .string()
    .min(1)
    .regex(/^[^?#]+$/),
)
const crawler = z
  .object({
    company: crawlerLabel,
    userAgent: crawlerLabel,
    category: z.enum(['answer_fetch', 'search_index', 'training', 'ai_crawler']),
    requestCount: count.positive(),
    ipVerifiedRequests: count,
    userAgentOnlyRequests: count,
  })
  .refine((c) => c.ipVerifiedRequests + c.userAgentOnlyRequests === c.requestCount)
const status = z.object({
  statusCode: z.number().int().min(0).max(599).nullable(),
  requestCount: count.positive(),
})
export const historyCrawlerPage = z
  .object({
    path: z
      .string()
      .transform((value) => value.split(/[?#]/, 1)[0]!)
      .pipe(
        z
          .string()
          .max(4096)
          .regex(/^\/[^?#\r\n]*$/)
          .transform(historyLabel),
      ),
    requestCount: count.positive(),
    ipVerifiedRequests: count.optional(),
    userAgentOnlyRequests: count.optional(),
    crawlers: z.array(crawler).min(1).max(1000),
    statusCodes: z.array(status).max(600),
  })
  .refine(
    (page) =>
      page.crawlers.reduce((total, c) => total + c.requestCount, 0) === page.requestCount &&
      (page.ipVerifiedRequests === undefined ||
        page.ipVerifiedRequests === page.crawlers.reduce((n, c) => n + c.ipVerifiedRequests, 0)) &&
      (page.userAgentOnlyRequests === undefined ||
        page.userAgentOnlyRequests ===
          page.crawlers.reduce((n, c) => n + c.userAgentOnlyRequests, 0)) &&
      page.statusCodes.reduce((total, s) => total + s.requestCount, 0) <= page.requestCount,
  )

export type HistoryCrawlerPage = z.infer<typeof historyCrawlerPage>
