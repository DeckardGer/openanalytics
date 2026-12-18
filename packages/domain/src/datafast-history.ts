import { normalizeCustomerEmail } from './customer-email.ts'
import { canonicalReferrerHost, isRedirectReferrer } from './referrer.ts'
import { scrubImportDimension } from './import-adapter.ts'
import { isIP } from 'node:net'
import { z } from 'zod'
import { redactPathSegments, sanitizePagePath } from './event-sanitize.ts'

// Validate again at the worker boundary. The ZIP is operator-supplied, and
// private contact and payment fields must never be spread into analytics rows.
export function historyLabel(value: string): string {
  return redactPathSegments(value)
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
      .transform(sanitizePagePath),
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

function normalizeAcquisition<T extends { referrer: string; ref: string }>(row: T): T {
  // Both the exporter and worker parse this schema, including the payer's
  // own acquisition and headers in older archives.
  const referrer = canonicalReferrerHost(row.referrer)
  return isRedirectReferrer(referrer) ? { ...row, referrer: '', ref: '' } : { ...row, referrer }
}

export const historyPaymentSource = z.strictObject(sourceFields).transform(normalizeAcquisition)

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
  .transform(normalizeAcquisition)
export type HistoryVisitor = z.infer<typeof historyVisitor>
