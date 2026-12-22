/**
 * Log redaction.
 *
 * Docs snapshot 02 §26 and 04 §2: structured logs must never carry credentials,
 * auth tokens, raw email/IP or arbitrary event properties. Redaction is applied
 * centrally rather than trusted to each call site, because the failure mode of a
 * missed call site is a permanent PII leak in log storage.
 */

export const REDACTED = '[redacted]'

/** Key names whose value is dropped regardless of nesting depth. */
const SENSITIVE_KEY_PATTERNS: readonly RegExp[] = [
  /pass(word|phrase)/i,
  /secret/i,
  /token/i,
  /^authorization$/i,
  /^cookie$/i,
  /^set-cookie$/i,
  /api[-_]?key/i,
  /private[-_]?key/i,
  /signature/i,
  /credential/i,
  /^email$/i,
  /^ip$/i,
  /ip[-_]?address/i,
  /^x-forwarded-for$/i,
  /^x-real-ip$/i,
  /client[-_]?secret/i,
  /webhook[-_]?secret/i,
  /^properties$/i,
  /^raw[-_]?body$/i,
  // Write-only ingest identifier (docs snapshot 01 §3.2). Not a read
  // credential, but a leaked one still forges events; logs carry `site_id`.
  /tracking[-_]?key/i,
  // The site's own id for a person, raw — the identify() lookup's body field
  // (`apps/collector/src/identify-lookup.ts`). Never logged, at any depth.
  /external[-_]?user[-_]?id/i,
  // The service-signature headers. The body hash matters most: the lookup's
  // body is two short fields, so its SHA-256 is a dictionary away from the
  // user id inside it. The rest travel with it and say nothing worth keeping.
  /^x-oa-(scheme|key-id|audience|issued-at|expires-at|nonce|body-sha256)$/i,
  /body[-_]?sha256/i,
  // Per-person pseudonyms of visitor search: the hashed user ids a search
  // binds, and the identity context a user-id search hands out.
  /^user[-_]?ids$/i,
  /^identity[-_]?context$/i,
  // The first-party proxy's two headers (`X-OA-Proxy-Key`, `X-OA-Client-IP`):
  // a secret server key, and a raw visitor address. Matched loosely enough to
  // catch them as a header map's keys and as camelCase fields.
  /proxy[-_]?key/i,
  /client[-_]?ip/i,
]

/**
 * Values that carry a credential regardless of the key they arrive under.
 *
 * Key-name redaction only helps when the secret is a field. It is not, in the
 * case this exists for: a thrown error's `message`/`stack` is a free-form string
 * a driver composed, and `connect ECONNREFUSED redis://user:pass@host:6379`
 * would otherwise reach log storage in full. Scrubbing runs before truncation,
 * so a secret can never be half-cut and half-published.
 */
const SECRET_VALUE_PATTERNS: readonly (readonly [RegExp, string])[] = [
  // URL userinfo — `scheme://user:pass@host`. The host stays: it is the useful
  // half of a connection error. `[^\s/@]+` cannot cross a path separator, so
  // `https://example.com/a@b` is left alone.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, `$1${REDACTED}@`],
  // Provider tokens with stable prefixes: Stripe secret keys (`sk_`), Stripe
  // webhook secrets (`whsec_`), Resend API keys (`re_`).
  [/\b(?:sk|whsec|re)_[A-Za-z0-9_-]{8,}/gi, REDACTED],
  // This product's secret keys: `oa_sk_` reads, `oa_ik_` ingests and vouches
  // for a first-party proxy. Their shape is the scheme and base64url.
  [/\boa_(?:sk|ik)_[A-Za-z0-9_-]{8,}/g, REDACTED],
  // `Authorization: Bearer …` echoed into an error or a request dump.
  [/\b(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, `$1${REDACTED}`],
  // Key-bearing query parameters in URL-shaped text — `?key=`, `&tracking_key=`,
  // `&api_key=`. The tracker config GET carries the write-only tracking key this
  // way (ADR-0008 addendum), and a logged request path must not republish it.
  [/([?&](?:[a-z0-9-]+[_-])?key=)[^&\s"']+/gi, `$1${REDACTED}`],
  // Any JWT-shaped triple; the payload segment is base64, not encryption.
  [/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]+/g, REDACTED],
]

/**
 * The bound values a Drizzle query error prints after its statement.
 *
 * `Failed query: … \nparams: a,b,c`, and they are the row itself: a session or
 * OAuth token, an invited address, an email body with a sign-in link in it. No
 * pattern can recognise all of those, so everything after the marker goes. The
 * statement stays, since it holds placeholders and says which query failed.
 */
const QUERY_PARAMS = /(\bFailed query: [\s\S]*?\nparams: )[\s\S]*/

/** Replaces credential-shaped substrings in free-form text. */
export function scrubSecrets(value: string): string {
  let out = value.replace(QUERY_PARAMS, `$1${REDACTED}`)
  for (const [pattern, replacement] of SECRET_VALUE_PATTERNS) {
    out = out.replace(pattern, replacement)
  }
  return out
}

/** Nesting depth beyond which values are collapsed instead of walked. */
const MAX_DEPTH = 6
/** Per-string cap; long strings in logs are almost always accidental payloads. */
const MAX_STRING_LENGTH = 512
/** Array element cap. */
const MAX_ARRAY_LENGTH = 50

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERNS.some((pattern) => pattern.test(key))
}

function truncate(value: string): string {
  if (value.length <= MAX_STRING_LENGTH) return value
  return `${value.slice(0, MAX_STRING_LENGTH)}…[${value.length - MAX_STRING_LENGTH} more chars]`
}

/** Scrub first, then truncate: a cut secret is still a leaked prefix. */
function safeString(value: string): string {
  return truncate(scrubSecrets(value))
}

/**
 * An error's stack, whose first lines repeat its message.
 *
 * The message is scrubbed before it is put back rather than scrubbing the whole
 * stack, because a query error's values are cut to the end of the text and the
 * frames come after them.
 */
function safeStack(error: Error): string | undefined {
  const { stack, message } = error
  if (!stack) return undefined
  const at = message === '' ? -1 : stack.indexOf(message)
  if (at === -1) return safeString(stack)
  return truncate(
    scrubSecrets(stack.slice(0, at) + message) + scrubSecrets(stack.slice(at + message.length)),
  )
}

/**
 * What kind of failure is underneath: the class and the driver's code (`57P01`,
 * `ECONNREFUSED`). Never its message, which can quote a value of the row.
 */
function causeOf(error: Error): { name: string; code?: string } | undefined {
  const { cause } = error
  if (!(cause instanceof Error)) return undefined
  const { code } = cause as { code?: unknown }
  return {
    name: cause.name,
    ...(typeof code === 'string' && /^\w{2,40}$/.test(code) ? { code } : {}),
  }
}

/**
 * Returns a structurally similar value with sensitive keys removed, deep
 * structures collapsed and long strings truncated. Never throws: a logger that
 * throws while formatting turns an observable error into an invisible one.
 */
export function redact(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value

  const type = typeof value
  if (type === 'string') return safeString(value as string)
  if (type === 'number' || type === 'boolean' || type === 'bigint') return value
  if (type === 'function' || type === 'symbol') return `[${type}]`

  if (value instanceof Date) return value.toISOString()
  if (value instanceof Error) {
    const cause = causeOf(value)
    return {
      name: value.name,
      message: safeString(value.message),
      stack: safeStack(value),
      ...(cause ? { cause } : {}),
    }
  }

  if (depth >= MAX_DEPTH) return '[max depth]'

  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ARRAY_LENGTH).map((item) => redact(item, depth + 1))
    if (value.length > MAX_ARRAY_LENGTH) {
      items.push(`[${value.length - MAX_ARRAY_LENGTH} more items]`)
    }
    return items
  }

  if (type === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSensitiveKey(key) ? REDACTED : redact(entry, depth + 1)
    }
    return out
  }

  return `[${type}]`
}
