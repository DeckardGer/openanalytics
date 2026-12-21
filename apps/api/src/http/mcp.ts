import { API_VERSION } from '@openanalytics/contracts'
import { GRANT_SCOPES, type GrantScope } from '@openanalytics/domain'
import type { Logger } from '@openanalytics/observability'
import type { RequestContextVariables } from '@openanalytics/observability/hono'
import { Hono } from 'hono'
import { SITE_HEADER } from './read-key.ts'

/**
 * The MCP server (ADR-0043 D10; plan 04 §Milestone 16 item 3).
 *
 * **Plan item 3 — "typed tools use the same service, metric and cost-limit
 * layer" — is met structurally here, not asserted.** Every tool call is
 * translated into an ordinary `Request` against this same api's `/v1/read/*`
 * route and dispatched through it, carrying the caller's own `Authorization`
 * header. So the tool does not *resemble* the read path; it **is** the read
 * path:
 *
 * - the same `readAuth` resolves the credential and charges the same limiter
 *   under the same `oauth:<id>` key;
 * - the same `X-OA-Site` membership check runs, per request, against live
 *   membership;
 * - the same scope checks, the same billing gate, the same declared-range
 *   ceiling and the same `elapsed_ms` ledger apply;
 * - the same `AnalyticsService`, the same query gateway, the same `cache_epoch`
 *   and the same import pointer produce the numbers.
 *
 * The alternative — tools that call the service methods directly — would have
 * been a second path that *starts* identical and drifts the first time somebody
 * adds a middleware to one and not the other. A test drives a tool and the route
 * with one credential and compares the bodies; another spends the cost budget
 * through a tool and watches the route refuse. Neither would be possible to write
 * honestly against a parallel implementation.
 *
 * ## Why the protocol is hand-written
 *
 * `@modelcontextprotocol/sdk` is not a dependency of this repository, and the
 * part of MCP this server needs is three JSON-RPC methods over one POST —
 * `initialize`, `tools/list`, `tools/call`. That is framing, not cryptography.
 * It is the opposite of D9's reasoning about the authorization server, where the
 * parts worth not re-deriving were PKCE, code replay and token hashing; there is
 * no security-critical algorithm here, and adding a dependency to the api's
 * install path to avoid ~120 lines of dispatch would be the worse trade.
 *
 * ## Authentication
 *
 * An OAuth access token, and **it is verified here rather than only where a tool
 * dispatches**. The first version checked that an `Authorization` header was
 * merely *present* and left validation to the `/v1/read` route each tool calls —
 * so `initialize` and `tools/list` answered `200` to an expired or revoked
 * token, and the client learned nothing was wrong until every tool call failed.
 * Found by presenting a token that had just been withdrawn, during this
 * milestone's production proof.
 *
 * That is not a data leak — `tools/list` is a static catalogue — it is a
 * *protocol* defect, and the protocol is the point: RFC 9728's `401` plus
 * `WWW-Authenticate` is precisely the signal that makes a client re-authorize.
 * A `200` in its place is a client that never refreshes.
 *
 * **Private keys are not accepted here, deliberately.** This endpoint is an
 * OAuth 2.1 protected resource by definition; its metadata names an
 * authorization server, and `WWW-Authenticate` sends a caller there. A key
 * holder has `/v1/read` directly and needs no tool catalogue. Keeping the rule
 * "OAuth tokens only" means the pointer we hand out is always the right advice.
 */

type Env = { Variables: RequestContextVariables }

/**
 * The MCP revision this server implements.
 *
 * Echoed back on `initialize` rather than negotiated: a client asking for a
 * revision we do not speak is better told what we do speak than silently handed
 * a shape it will misread.
 */
export const MCP_PROTOCOL_VERSION = '2025-06-18'

/**
 * MCP tool annotations (spec `2025-06-18`, ADR-0048 D3).
 *
 * A client like Claude or Cursor reads `readOnlyHint: false` and auto-prompts
 * the human for confirmation before the call — the behaviour Vercel's and
 * Stripe's MCP docs both push. They are hints the *client* acts on, never a
 * substitute for the server's own gate: the grant allowlist and the role check
 * refuse a write whatever a client does with the hint.
 */
export interface McpToolAnnotations {
  readonly readOnlyHint: boolean
  readonly destructiveHint?: boolean
  readonly idempotentHint?: boolean
}

export interface McpToolDefinition {
  readonly name: string
  /**
   * Human-readable display name (MCP spec `2025-06-18`, `Tool.title`).
   * Directory reviews (Anthropic's connector directory, ChatGPT's app review)
   * require every tool to carry one; clients show it in consent prompts where
   * `create_site` reads worse than "Create Site".
   */
  readonly title: string
  readonly description: string
  /**
   * The `/v1` path this tool dispatches into. A read tool names a `/read/*`
   * path; a write tool names a business path with `{...}` tokens
   * (`/sites/{site_id}/funnels`) that are substituted from the arguments.
   */
  readonly path: string
  /** The HTTP method the tool dispatches with. Absent means `GET` — every read
   * tool, unchanged. */
  readonly method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  /** Query parameters the tool forwards, in the order they are documented. */
  readonly params: readonly {
    readonly name: string
    readonly description: string
    readonly required: boolean
    /**
     * `list` for a parameter the route reads as repeated `name=` values (a
     * funnel's `steps`). The model sends a JSON array of strings, and each
     * entry becomes one query parameter. Absent means a single string.
     */
    readonly list?: true
  }[]
  /**
   * For a write tool, the JSON Schema of its request body. The model supplies
   * it under a `body` argument, which `buildToolRequest` sends as the request
   * body verbatim — the handler's own strict schema is the real validator, so
   * a body the handler rejects comes back as tool content the model reads.
   */
  readonly bodySchema?: Record<string, unknown>
  /**
   * Whether the tool needs a site selected via the `X-OA-Site` header (the read
   * arm). Write tools carry the site in a `{site_id}` path token instead, so
   * they leave this `false`.
   */
  readonly needsSite: boolean
  /** The scope the underlying route requires — for the tool's description only;
   * the route itself is what enforces it. */
  readonly scope: GrantScope
  /** Read-only unless stated. Read tools omit it and default to read-only. */
  readonly annotations?: McpToolAnnotations
}

/** The `{token}` path parameters a tool substitutes from its arguments. */
function pathTokens(path: string): string[] {
  return [...path.matchAll(/\{([^}]+)\}/gu)].map((match) => match[1] as string)
}

/** A tool the assistant and any read-only consumer may show (ADR-0048 D3): the
 * read tools, which either say so or say nothing. */
export function isReadOnlyTool(tool: McpToolDefinition): boolean {
  return tool.annotations?.readOnlyHint !== false
}

/**
 * Read-only annotations, the default every existing tool carries.
 *
 * All three hints are spelled out rather than left to a client's defaults.
 * The spec says `destructiveHint` is only consulted when `readOnlyHint` is
 * false, but ChatGPT's app review scans for the annotation itself and marks a
 * tool that omits it as unannotated (2026-08-29), and a reviewer reading
 * hints should never have to infer one from the absence of another.
 */
const READ_ONLY: McpToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
}

const TIMEZONE_PARAM = {
  name: 'timezone',
  description:
    'Optional IANA timezone the days and weeks are cut on (for example Asia/Kolkata). ' +
    "Defaults to the site's own reporting timezone, which is the zone its owner reads " +
    'the dashboard in — send one only to answer a question about a different calendar. ' +
    'A UTC offset such as +05:30 is refused; the answer names the zone it used in ' +
    '`meta.timezone`.',
  required: false,
} as const

const RANGE_PARAMS = [
  { name: 'from', description: 'Range start, ISO-8601 UTC (inclusive).', required: true },
  { name: 'to', description: 'Range end, ISO-8601 UTC (exclusive).', required: true },
  TIMEZONE_PARAM,
] as const

const LIMIT_PARAM = {
  name: 'limit',
  description: 'How many rows to return. Defaults to the API default.',
  required: false,
} as const

/**
 * The session-scoped filter set (ADR-0075, D-F1).
 *
 * Declared here so a model can ask the question the dashboard can ask, and
 * declared with the GRAIN RULE IN ITS DESCRIPTION rather than a bare schema —
 * because the rule is the part a model gets wrong. "Filter to sessions from
 * google.com" and "filter to pageviews whose referrer was google.com" are
 * different questions with different answers, and only the first one is what
 * this parameter does. A model that assumes the second will misreport a
 * customer's channel as bouncing.
 *
 * The value is a JSON string rather than a structured argument because every
 * tool parameter here forwards into a query string; the api parses and refuses
 * it in exactly one place, so a bad dimension comes back as a named
 * `VALIDATION_FAILED` in the tool content — which is something a model can read
 * and correct, rather than an empty result it would report as "no traffic".
 */
const FILTERS_PARAM = {
  name: 'filters',
  description:
    'Optional session filter, as a JSON array of {dimension, operator, values}. ' +
    'It selects SESSIONS and then reports everything those sessions did — so a visit ' +
    'that arrived from youtube.com and read five pages contributes all five, not just ' +
    'the landing one. ' +
    'Session attributes (one value per session, taken at its entry): referrer_domain ' +
    '("" is Direct), channel (paid, email, affiliate, ai, organic_search, social, ' +
    'referral, direct), utm_source, utm_medium, utm_campaign, utm_term, utm_content, ' +
    'country (ISO code), city, device_type, browser, os, entry_page, exit_page. ' +
    'visitor_type (new, returning or unknown, over the range being read: new is a ' +
    'visitor whose first session ever starts in the range, returning one who had a ' +
    'session before it, unknown a cookieless visitor who cannot be recognised across ' +
    'days). ' +
    'Event-scoped dimensions match what happened inside the session: page (a path it ' +
    'viewed), hostname (a host it viewed a page on), event (a custom event or ' +
    'conversion it fired, by name; add "where":{"key":"value"} for one property ' +
    'condition), datacenter (marked for any hosting network, or a source such as aws). ' +
    'Operators: is, is_not (exact, case-sensitive), contains, not_contains ' +
    '(case-insensitive substring). channel, datacenter and visitor_type take is and is_not only. ' +
    'Values within one clause are OR; clauses combine with AND. ' +
    'On an event-scoped dimension is means "at least once" and is_not means "never": ' +
    '{"dimension":"page","operator":"is_not","values":["/pricing"]} is the sessions ' +
    'that never viewed /pricing. ' +
    'At most 10 clauses (4 event-scoped) and 20 values per clause. ' +
    'A filtered read covers at most 92 days and reads live data only. ' +
    'Example: [{"dimension":"country","operator":"is","values":["US","CA"]},' +
    '{"dimension":"event","operator":"is","values":["signup"],"where":{"plan":"pro"}}]',
  required: false,
} as const

/**
 * The same filter on a revenue tool, with the one sentence a model needs to
 * read the answer correctly: WHICH visit a payment is filtered by, and that
 * what cannot be checked is left out and counted (incomplete coverage, in
 * either direction, never a floor).
 */
const REVENUE_FILTERS_PARAM = {
  name: 'filters',
  description:
    'Optional session filter, the same JSON array of {dimension, operator, values} the ' +
    'analytics tools take (see top_pages for the dimensions and operators). On a revenue ' +
    'tool it keeps the payments whose LAST-touch visit — the last visit at or before the ' +
    'payment — is a session the filter selects; a refund or a dispute follows its charge. ' +
    'For the lifetime-value tools it keeps the customers whose FIRST payment belongs to ' +
    'such a visit. A payment the filter cannot check is LEFT OUT, never guessed in, and ' +
    '`meta.revenue.filter` counts what was: `left_out` (in `left_out_unit`, payments or ' +
    'customers) and `adjustments_left_out` (refunds and disputes) had no visit at all; ' +
    '`outside_reach` and `adjustments_outside_reach` are attributed to a visit that began ' +
    'more than 31 days before the range, which a page, hostname, event or channel filter ' +
    'cannot check (a session-attribute filter can, and these are then 0). When any count is ' +
    'above zero say the coverage is INCOMPLETE and give the payments and the adjustments ' +
    'separately. Do not call the total a minimum: a payment left out would raise it and a ' +
    'refund or dispute left out would lower it. ' +
    'A filtered revenue read covers at most 92 days. ' +
    'Example: [{"dimension":"country","operator":"is","values":["US"]}]',
  required: false,
} as const

/**
 * Revenue's grain, and the one parameter no analytics row declares.
 *
 * The analytics reads have four resolutions and an automatic choice that is
 * almost always the right one; revenue has exactly **two** rollups (ADR-0033
 * D7), so "revenue per day last month" is a question a model can only ask by
 * naming the grain. A value the range cannot honestly serve comes back as
 * `RESOLUTION_NOT_AVAILABLE` in the tool content, which the model can act on.
 */
const REVENUE_RESOLUTION_PARAM = {
  name: 'resolution',
  description: 'Bucket grain: "hour" or "day". Omit to let the range choose.',
  required: false,
} as const

/**
 * A no-code rule's property extraction, as JSON Schema (ADR-0034 D8).
 *
 * Written out rather than left as a free-form object, because `source` is a
 * closed vocabulary and `argument` is conditional on it: a model that is shown
 * the eight sources and told which three take an argument writes a rule the
 * handler accepts, where one shown `{ "type": "object" }` writes
 * `{ "source": "innerText" }` and reads a validation error instead. The
 * conditional itself is not expressible here and is not restated — the domain
 * schema is the validator, and its message names the field.
 */
const RULE_PROPERTY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['key', 'source'],
  properties: {
    key: {
      type: 'string',
      description:
        'The property name, which must also appear in property_schema. May not start with oa_.',
    },
    source: {
      type: 'string',
      enum: [
        'text',
        'element_tag',
        'page_path',
        'page_url',
        'page_title',
        'attribute',
        'url_param',
        'constant',
      ],
      description: 'Where the value is read from.',
    },
    argument: {
      type: 'string',
      description:
        'Required by attribute (the attribute name), url_param (the query key) and constant (the literal); rejected by the other five sources.',
    },
  },
} as const

/**
 * The versioned content of an event definition, shared by the two tools that
 * write one.
 *
 * `create_event_definition` sends this plus `event_name`;
 * `draft_event_version` sends exactly this, because a version is immutable and
 * complete and a partial update would make "what did v3 contain" a question you
 * answer by replaying v1 and v2 (ADR-0034 D3). One constant rather than two
 * literals, for the reason the tool table itself is a table: two copies of the
 * property allowlist is how one of them stops matching the handler.
 */
const EVENT_DEFINITION_CONTENT_PROPERTIES = {
  display_name: { type: 'string', description: 'Human label for the event.' },
  description: { type: ['string', 'null'] },
  category: { type: ['string', 'null'], description: 'Optional grouping label.' },
  property_schema: {
    type: 'array',
    description:
      'The property allowlist. A rule may only map to a key declared here; an ingested property this does not declare is dropped.',
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['key'],
      properties: {
        key: { type: 'string' },
        type: { type: 'string', enum: ['string', 'number', 'boolean'] },
      },
    },
  },
  display_template: {
    type: ['string', 'null'],
    description:
      'A sentence with {{property}} placeholders, each naming a key declared in property_schema. Markup is refused.',
  },
  rules: {
    type: 'array',
    description:
      'What the tracker watches for. A click or submit rule carries a CSS selector; a url_pattern rule carries a url_pattern instead — never both.',
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['rule_id', 'trigger'],
      properties: {
        rule_id: {
          type: 'string',
          description:
            'A UUID, stable across versions: a rule edited in v2 keeps the id it had in v1. Reuse the existing id when editing a rule, mint a new one for a new rule.',
        },
        trigger: { type: 'string', enum: ['click', 'submit', 'url_pattern'] },
        selector: { type: 'string', description: 'CSS selector — click and submit only.' },
        url_pattern: { type: 'string', description: 'Path pattern — url_pattern trigger only.' },
        properties: { type: 'array', items: RULE_PROPERTY_SCHEMA },
      },
    },
  },
} as const

/** A chart note's fields, as the notes routes validate them (migration 0050). */
const CHART_NOTE_PROPERTIES = {
  at: {
    type: 'string',
    format: 'date-time',
    description: 'The moment the note is pinned to, ISO-8601 UTC ending in Z.',
  },
  text: {
    type: 'string',
    minLength: 1,
    maxLength: 280,
    description:
      'The note, 1 to 280 characters after trimming. Newlines are kept; other control characters are refused.',
  },
} as const

const CHART_NOTE_BODY_SCHEMA_CREATE = {
  type: 'object',
  additionalProperties: false,
  required: ['at', 'text'],
  properties: CHART_NOTE_PROPERTIES,
}

const CHART_NOTE_BODY_SCHEMA_UPDATE = {
  type: 'object',
  additionalProperties: false,
  minProperties: 1,
  properties: CHART_NOTE_PROPERTIES,
}

/**
 * The tools, as data.
 *
 * A table rather than a function per tool, because every one of them is the same
 * operation — forward these parameters to that path — and writing a handler per
 * row would be one opportunity per row for one of them to stop going through the
 * read route. The only thing that varies is what a model needs to be told, and
 * the argument gets stronger every time the table grows. How many rows there are
 * is deliberately not written here: the sentence that named a number went stale
 * inside one milestone and no test noticed. `tests/unit/mcp-write-tools.test.ts`
 * pins the roster as a literal list, which is the only place a count belongs.
 *
 * **Revenue's two aggregates are here since ADR-0049**, and they arrived the way
 * ADR-0046 D3 said they would have to: by a named one-decision ADR with a
 * privacy argument and a role story, not as two more entries somebody added
 * because the service method existed. What travels is `summary` and
 * `timeseries` — totals and buckets in the site's reporting currency, carrying
 * no per-customer dimension. What does not, and what ADR-0043 D15 still keeps
 * off this surface entirely, is `transactions` and its `journey`: an email, a
 * customer id, an order id. There is no row for them here because there is no
 * route for them there, which is the stronger of the two claims.
 *
 * The two revenue rows are safe to show every consumer of this table, including
 * an MCP host, and that is a property of the *route* rather than of the
 * catalogue: reaching it needs a credential carrying `revenue:read` **and** a
 * principal that resolves to an owner of the selected site (ADR-0043 D5's
 * intersection). Everyone the dashboard refuses is refused here, and the
 * refusal arrives as tool content the model has to read.
 *
 * **The person-only reads** (`custom_events`, `custom_event_properties`,
 * `outbound_links`, `performance`, `funnel_results`, `recent_visitors`,
 * `visitor`, `visitor_search`) dispatch into `/v1/read/analytics/*` paths a
 * private key cannot reach (`PERSON_ONLY_ANALYTICS_READS` in `read-key.ts`).
 * Every MCP caller is a person, so for this surface they are ordinary reads.
 * The visitor reads are pseudonymous rows, not customer rows: their route
 * drops the journey entries the dashboard serves, and their revenue marker
 * needs both the owner role and the `revenue:read` scope.
 *
 * Still deliberately **not** here: realtime. `/v1/read/realtime/token` mints a
 * *token*; a tool that hands a model a bearer credential is a category error
 * regardless of what the credential opens.
 */
const mcpTools: McpToolDefinition[] = [
  {
    name: 'list_sites',
    title: 'List Sites',
    description:
      'List the analytics sites this credential may read, with their slug, name, status and the caller’s role. Call this first: every other tool needs a site id from here.',
    path: '/read/sites',
    params: [],
    needsSite: false,
    scope: 'site:read',
  },
  {
    name: 'site_overview',
    title: 'Site Overview',
    description:
      'Totals for one site over a date range — events, pageviews, billable events, visitors — with data-freshness metadata.',
    path: '/read/analytics/overview',
    params: [...RANGE_PARAMS, FILTERS_PARAM],
    needsSite: true,
    scope: 'analytics:read',
  },
  {
    name: 'site_timeseries',
    title: 'Site Timeseries',
    description: 'The same totals bucketed over time, for trends and comparisons.',
    path: '/read/analytics/timeseries',
    params: [...RANGE_PARAMS, FILTERS_PARAM],
    needsSite: true,
    scope: 'analytics:read',
  },
  {
    name: 'top_pages',
    title: 'Top Pages',
    description: 'The most-viewed pages on one site over a range.',
    path: '/read/analytics/pages',
    params: [...RANGE_PARAMS, LIMIT_PARAM, FILTERS_PARAM],
    needsSite: true,
    scope: 'analytics:read',
  },
  {
    name: 'top_sources',
    title: 'Top Sources',
    description:
      'Where a site’s traffic came from — referrers and campaigns. Each row is a referrer host × utm source/medium/campaign tuple with its `channel`: paid, email, affiliate, ai, organic_search, social, referral or direct. Pass group_by "channel" for one row per channel instead. An ad click that carried only a click id (gclid, fbclid) and no utm tag counts as organic_search or social, not paid, because the sources data does not keep click ids.',
    path: '/read/analytics/sources',
    params: [
      ...RANGE_PARAMS,
      LIMIT_PARAM,
      FILTERS_PARAM,
      {
        name: 'group_by',
        description:
          '"channel" to collapse the rows into one per channel, views and visitors summed. Omit for the tuple list.',
        required: false,
      },
    ],
    needsSite: true,
    scope: 'analytics:read',
  },
  {
    name: 'ai_crawlers',
    title: 'AI Crawlers',
    description:
      'Which AI crawlers fetched a site and what for. Crawlers run no JavaScript, so these are server requests or imported DataFast counts, separate from visitor figures. Ranges including imported crawler days use daily buckets. Returns totals by purpose (answer = a live fetch a person triggered by asking an assistant, e.g. ChatGPT-User; index = search indexing, e.g. OAI-SearchBot, Googlebot, Bingbot, Applebot; train = may feed model training, e.g. GPTBot; other), one row per crawler with its company, and hits per crawler over time. A hit is verified when its address was inside the ranges the vendor publishes, unverified (spoofed) when the vendor publishes ranges and it was not, unknown when nothing could be checked; spoofed_hits is reported whatever the filter. Empty when the site sends no crawler hits. At most 367 days.',
    path: '/read/analytics/crawlers',
    params: [
      ...RANGE_PARAMS,
      {
        name: 'verdicts',
        description:
          'Which hits to count: "all", or a comma-separated list of verified, unverified, unknown. Omit for IP-verified hits only.',
        required: false,
      },
    ],
    needsSite: true,
    scope: 'analytics:read',
  },
  {
    name: 'ai_crawled_pages',
    title: 'AI Crawled Pages',
    description:
      'The paths AI crawlers fetched most, with how many distinct crawlers asked for each and how many answers were errors (4xx or 5xx). Paths carry no query string. DataFast error counts are apportioned by crawler and verification. Narrow with purpose (answer, index, train, other) or crawler (a key from ai_crawlers, e.g. gptbot).',
    path: '/read/analytics/crawlers/pages',
    params: [
      ...RANGE_PARAMS,
      LIMIT_PARAM,
      {
        name: 'verdicts',
        description:
          'Which hits to count: "all", or a comma-separated list of verified, unverified, unknown. Omit for IP-verified hits only.',
        required: false,
      },
      { name: 'purpose', description: 'answer, index, train or other.', required: false },
      {
        name: 'crawler',
        description: 'A crawler key as ai_crawlers rows spell it, e.g. "claudebot".',
        required: false,
      },
    ],
    needsSite: true,
    scope: 'analytics:read',
  },
  {
    name: 'ai_crawled_vs_referred',
    title: 'AI Crawled vs. Referred',
    description:
      'Per page and AI company: how often the company’s crawlers fetched the page (crawler_hits) beside how many visitors its assistant sent there (referred_visitors, the same visits top_sources labels channel "ai"). Answers "are the pages OpenAI crawls the ones ChatGPT sends people to". A hit is a request and a visitor is a person; the two are not the same unit. At most 92 days, because the visits are read from raw events.',
    path: '/read/analytics/crawlers/referrals',
    params: [
      ...RANGE_PARAMS,
      LIMIT_PARAM,
      {
        name: 'verdicts',
        description:
          'Which hits to count: "all", or a comma-separated list of verified, unverified, unknown. Omit for IP-verified hits only.',
        required: false,
      },
    ],
    needsSite: true,
    scope: 'analytics:read',
  },
  {
    name: 'referrer_paths',
    title: 'Referrer Paths',
    description:
      'The pages on a referring site that sent visits: for each named referrer host (as top_sources spells it), the top paths with views and unique visitors, ranked by visitors. Paths have no query string, fragment or ; parameters, a segment shaped like a token or an email address reads [redacted], and they are at most 200 characters. Most hosts send only their origin, and those return no rows. Read from raw events: the range is at most 92 days and covers live data only. Takes the same filters as top_sources.',
    path: '/read/analytics/sources/referrer-paths',
    params: [
      ...RANGE_PARAMS,
      {
        name: 'referrer_domain',
        description: 'One to 20 referrer hosts, e.g. ["lobste.rs"], as top_sources rows name them.',
        required: true,
        list: true,
      },
      {
        name: 'limit',
        description: 'Paths per host, 1 to 20. Defaults to 10.',
        required: false,
      },
      FILTERS_PARAM,
    ],
    needsSite: true,
    scope: 'analytics:read',
  },
  {
    name: 'geography',
    title: 'Geography',
    description: 'Visitors by country and city.',
    path: '/read/analytics/geography',
    params: [...RANGE_PARAMS, LIMIT_PARAM, FILTERS_PARAM],
    needsSite: true,
    scope: 'analytics:read',
  },
  {
    name: 'devices',
    title: 'Devices',
    description: 'Visitors by device, browser and operating system.',
    path: '/read/analytics/devices',
    params: [...RANGE_PARAMS, LIMIT_PARAM, FILTERS_PARAM],
    needsSite: true,
    scope: 'analytics:read',
  },
  {
    name: 'sessions',
    title: 'Sessions',
    description:
      'Session counts and durations, with the finalizer watermark that says how much of the range can still be revised.',
    path: '/read/analytics/sessions',
    params: [...RANGE_PARAMS, FILTERS_PARAM],
    needsSite: true,
    scope: 'analytics:read',
  },
  {
    name: 'new_vs_returning',
    title: 'New and Returning Visitors',
    description:
      'New, returning and unknown visitors of a range, each with its visitors, sessions, engaged sessions and page views, plus `visits` (first, repeat and unknown sessions). A visitor is new when their first session ever on the site starts inside the range and returning when they had a session before it. Only a stable identity can be recognised: a cookie-mode visitor or an identified user. A cookieless visitor rotates id every day and is reported as unknown, never guessed; `visitor_identity` says which mode the site is in, and on a cookieless site most visitors are unknown. At most 92 days. To see what one type did, pass {"dimension":"visitor_type","operator":"is","values":["returning"]} as a filter on any other read.',
    path: '/read/analytics/new-vs-returning',
    params: [...RANGE_PARAMS, FILTERS_PARAM],
    needsSite: true,
    scope: 'analytics:read',
  },
  {
    name: 'custom_events',
    title: 'Custom Events',
    description:
      'Custom events on one site over a range, by count: event name and type, events, billable events and unique visitors, plus `display_name` and the unrendered `display_template` where the event has a dashboard definition (null where it has none). Use it to read conversions and other tracked actions. Under a filter the last-seen sample fields are null. Needs a person’s credential: a site API key is refused.',
    path: '/read/analytics/custom-events',
    params: [...RANGE_PARAMS, LIMIT_PARAM, FILTERS_PARAM],
    needsSite: true,
    scope: 'analytics:read',
  },
  {
    name: 'custom_event_properties',
    title: 'Custom Event Properties',
    description:
      'One custom event’s properties broken down by value over a range: for each property key, the values with the most events (with unique visitors) and an `other` row for the rest (null when nothing was cut). Use it for questions like which plan people picked or which trigger opened a paywall. A number or boolean value reads as its JSON text. Keys an event definition does not declare are left out when it declares any; order_id and the reserved oa_ keys never appear. Needs a person’s credential: a site API key is refused.',
    path: '/read/analytics/custom-events/properties',
    params: [
      ...RANGE_PARAMS,
      {
        name: 'event_name',
        description: 'The custom event or conversion to break down, as custom_events names it.',
        required: true,
      },
      {
        name: 'limit',
        description: 'Values per property key before the other row, 1 to 50. Defaults to 10.',
        required: false,
      },
      FILTERS_PARAM,
    ],
    needsSite: true,
    scope: 'analytics:read',
  },
  {
    name: 'outbound_links',
    title: 'Outbound Links',
    description:
      'Where visitors went when they left by a link: clicks on links to other sites, which the tracker records as the reserved custom event oa:outbound_link. Without host, one row per destination host (github.com) with clicks and unique visitors; with host, the URLs under that host (github.com/openlabs). A URL is host and path only: no query string or fragment, a segment shaped like a token or an email address reads [redacted], at most 100 characters. Ranked by visitors. Takes the same filters as top_sources; filtered, the range is at most 92 days. Needs a person’s credential: a site API key is refused.',
    path: '/read/analytics/outbound-links',
    params: [
      ...RANGE_PARAMS,
      {
        name: 'host',
        description:
          'A destination host as an outbound_links row names it, e.g. "github.com", for the URLs under it. Omit for the hosts.',
        required: false,
      },
      {
        name: 'limit',
        description: 'Rows, 1 to 100. Defaults to 10.',
        required: false,
      },
      FILTERS_PARAM,
    ],
    needsSite: true,
    scope: 'analytics:read',
  },
  {
    name: 'performance',
    title: 'Web Vitals',
    description:
      'Web-vital measurements per metric and device type over a range: sample count, mean, p50/p75/p90/p95/p99 and the good / needs-improvement / poor split. Takes no filters: a web-vital sample belongs to no session. Needs a person’s credential: a site API key is refused.',
    path: '/read/analytics/performance',
    params: [...RANGE_PARAMS, LIMIT_PARAM],
    needsSite: true,
    scope: 'analytics:read',
  },
  {
    name: 'funnel_results',
    title: 'Funnel Results',
    description:
      'Run a funnel over a range and return, per step, the units that reached it and the conversion rate from the first step. Either name a stored funnel with funnel_id (from list_funnels), which runs its own steps, scope and window, or give ad-hoc steps with window_ms and optionally scope — never both. A step is a page path or custom event name matched exactly, or a JSON step object: {"page":"/discount/*"} for a path pattern where * matches anything, or {"event":"plan_selected","where":{"plan":"yearly"}} for an event whose properties equal the given text (up to 3 conditions). With scope "visitor" a signed-in person’s days count as one unit through identify(). For an owner whose grant includes revenue:read each step also carries buyers (visitors who reached it and have an attributed new subscription or one-off purchase in the range; a renewal or plan change alone does not make a buyer) and revenue_minor (every attributed charge of the visitors who reached it, renewals included), with the response’s currency; otherwise those fields are absent, never zero. With filters the funnel is computed over the events of the sessions the filter selects, and a step’s buyers and revenue_minor count only the payments whose last-touch visit is one of those sessions. The range is at most 92 days. Needs a person’s credential: a site API key is refused.',
    path: '/read/analytics/funnel',
    params: [
      ...RANGE_PARAMS,
      {
        name: 'funnel_id',
        description: 'A stored funnel to run, as returned by list_funnels.',
        required: false,
      },
      {
        name: 'steps',
        description:
          'Ad-hoc steps, in order: 2 to 8 page paths, custom event names or JSON step objects ({"page":"/x/*"} or {"event":"name","where":{"key":"value"}}). Not with funnel_id.',
        required: false,
        list: true,
      },
      {
        name: 'window_ms',
        description:
          'Ad-hoc conversion window in milliseconds (up to 30 days); a unit’s steps must fall within it. Required with steps.',
        required: false,
      },
      {
        name: 'scope',
        description:
          'Ad-hoc unit: "visitor" (default) or "session", the visitor plus the client session hint.',
        required: false,
      },
      FILTERS_PARAM,
    ],
    needsSite: true,
    scope: 'analytics:read',
  },
  {
    name: 'recent_visitors',
    title: 'Recent Visitors',
    description:
      'The individual visitors seen on one site in the last few hours (1 to 24, default 2), newest last-seen first: an anonymous visitor hash, country, device, browser, OS, first and last seen, pageviews. The hash rotates at UTC midnight, so one person can appear twice across midnight and the two rows cannot be linked; it is not a durable identity. Provisional data. For an owner whose grant includes revenue:read a row may carry a `revenue` marker (attributed revenue in the window); otherwise the field is absent, never zero. Needs a person’s credential: a site API key is refused.',
    path: '/read/analytics/recent-visitors',
    params: [
      {
        name: 'hours',
        description: 'How many hours back to look, 1 to 24. Defaults to 2.',
        required: false,
      },
      TIMEZONE_PARAM,
      {
        name: 'limit',
        description: 'How many visitors to return, 1 to 200. Defaults to 100.',
        required: false,
      },
    ],
    needsSite: true,
    scope: 'analytics:read',
  },
  {
    name: 'visitor',
    title: 'Visitor Profile',
    description:
      'One visitor’s profile over the configured read range or a shorter number of days: identity (whether they signed in with identify(), first and last seen, latest country, device, browser and OS — never an IP or a user id), acquisition (first referrer, utm tags, entry page and channel), every session newest first with its page views and events in order (tracker events such as scroll depth and outbound clicks come with a `label` in words), and the goals (conversions) they reached. Takes the `visitor` id from a recent_visitors or visitor_search row (and, from a user_id search row, its `identity_context` as `context`). "The visitor" includes every other anonymous id the same identify() user was seen under (`identity.linked_visitors`) — except when the id signed in as several users (`identity.ambiguous`, a shared device), which is never expanded unless `context` names the user. Event properties never include order, checkout, payment or reference ids. A cookieless id without identify() covers one UTC day only (`identity.id_kind` is `daily`). An unknown id answers `found: false`. An owner whose grant includes revenue:read also gets the lifetime `revenue` marker; individual payments are not returned by any tool. Needs a person’s credential: a site API key is refused.',
    path: '/read/analytics/visitor-profile',
    params: [
      {
        name: 'timeline_cursor',
        description:
          'Pass next_timeline_cursor for older activity with the same visitor, context and days. Each page covers up to 1,000 entries.',
        required: false,
      },
      {
        name: 'hash',
        description: 'The visitor id, from a recent_visitors or visitor_search row.',
        required: true,
      },
      {
        name: 'days',
        description: 'Days back to look. Defaults to the configured read limit.',
        required: false,
      },
      {
        name: 'context',
        description:
          'The `identity_context` of a visitor_search row found by user_id: the profile follows that user only.',
        required: false,
      },
    ],
    needsSite: true,
    scope: 'analytics:read',
  },
  {
    name: 'visitor_search',
    title: 'Visitor Search',
    description:
      'Find a site’s visitors, newest matching activity first. Each unambiguous account has one row (is_account) with full-range profile totals. Anonymous and shared browsers keep separate rows. Rows include country, device, first and last seen, pageviews, sessions, events, conversions and whether they signed in. Search by `user_id` — the site’s own id for a person, exactly as the site passed it to identify(); it is hashed server-side, never stored or echoed, and returns the account and any matching shared browsers — or by `visitor`, an anonymous id or its first 6+ characters. Or browse with `kind`: recent, identified (signed in), or revenue (has an attributed payment; owner-only). `days` is 1 to 92 (default 30), `limit` 1 to 100 (default 50); pass `next_cursor` back as `cursor` for the next page. `filters` takes the same JSON filter text as site_overview. Rows may carry a lifetime `revenue` marker for an owner whose grant includes revenue:read. Open one with the visitor tool. Needs a person’s credential: a site API key is refused.',
    path: '/read/analytics/visitors/search',
    // A POST although it is a read: `user_id` is somebody's identifier and
    // belongs in a body, never in a URL that a log could keep.
    method: 'POST',
    params: [],
    needsSite: true,
    scope: 'analytics:read',
    annotations: READ_ONLY,
    bodySchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        user_id: {
          type: 'string',
          maxLength: 128,
          description: 'The site’s own user id, as passed to identify(). Not with `visitor`.',
        },
        visitor: {
          type: 'string',
          description: 'An anonymous visitor id or its first 6+ characters. Not with `user_id`.',
        },
        kind: { type: 'string', enum: ['recent', 'identified', 'revenue'] },
        days: { type: 'integer', minimum: 1, maximum: 92 },
        filters: { type: 'string', description: 'Session filter JSON, as on site_overview.' },
        cursor: { type: 'string', description: 'The previous page’s `next_cursor`.' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: 'revenue_summary',
    title: 'Revenue Summary',
    description:
      'Revenue totals for one site over a date range: gross charges, refunds, withdrawn and reinstated disputes, provider fees and net, plus charge, refund and dispute counts. Every amount is an integer in the minor unit of the site’s reporting currency (`totals.currency`) — 91000 in USD is $910.00, never divide before you have said which currency. Owner-only: any other role is refused with FORBIDDEN, which you must report rather than work around. Read `meta.revenue.connection_status` before calling a zero "no sales": `not_connected` means no payment provider was ever connected.',
    path: '/read/revenue/summary',
    params: [...RANGE_PARAMS, REVENUE_RESOLUTION_PARAM, REVENUE_FILTERS_PARAM],
    needsSite: true,
    scope: 'revenue:read',
  },
  {
    name: 'revenue_timeseries',
    title: 'Revenue Timeseries',
    description:
      'The same revenue measures bucketed over time, one point per hour or per day, for trends. Each point also has `recurring_gross_minor`, the part of its gross from renewals and plan changes (the rest is new revenue), or null when the split was not read. Same currency, minor-unit and owner-only rules as revenue_summary, and the same `meta.revenue.connection_status` caveat. It returns no customer, order or transaction identifiers; individual transactions are not readable from any tool.',
    path: '/read/revenue/timeseries',
    params: [...RANGE_PARAMS, REVENUE_RESOLUTION_PARAM, REVENUE_FILTERS_PARAM],
    needsSite: true,
    scope: 'revenue:read',
  },
  // Perier fork, revenue by source and events before purchase: two more owner-only aggregates on the
  // same route subtree, with no customer, order or visitor id in either.
  {
    name: 'revenue_by_source',
    title: 'Revenue by Source',
    description:
      'Revenue grouped by where buyers came from: per value of the first or last touch’s referrer domain, UTM source, medium or campaign, or entry page, the converted revenue (`revenue_minor`, integer minor units of `currency`, every charge including subscription renewals and plan changes; `recurring_revenue_minor` is the renewal and plan-change part), orders and distinct buyers (conversions only: new subscriptions and one-off purchases, never renewals or plan changes), and unconverted orders (charges of any kind with no exchange rate, missing from revenue_minor). The row with `value: null` is unattributed revenue and always comes first; an empty string means no referrer or no UTM tag. For ranges up to 92 days each row also has visitors (sessions that entered with that value), conversion_rate (buyers / visitors) and revenue_per_visitor_minor; above 92 days `visitors_available` is false and those are null, never zero. Same owner-only rule and `meta.revenue.connection_status` caveat as revenue_summary.',
    path: '/read/revenue/attribution',
    params: [
      ...RANGE_PARAMS,
      {
        name: 'touch',
        description: '"first" (default) or "last": which touch of the attribution to group by.',
        required: false,
      },
      {
        name: 'dimension',
        description:
          'referrer_domain (default), utm_source, utm_medium, utm_campaign or entry_page.',
        required: false,
      },
      {
        name: 'limit',
        description: 'How many rows to return, 1 to 500. Defaults to 100.',
        required: false,
      },
      REVENUE_FILTERS_PARAM,
    ],
    needsSite: true,
    scope: 'revenue:read',
  },
  {
    name: 'events_before_purchase',
    title: 'Events Before Purchase',
    description:
      'Which custom events buyers fired before paying. A purchase is a new subscription or a one-off charge; renewals and plan changes are not purchases, and a customer who only renewed is neither a buyer nor a non-buyer. Per event name: buyers who fired it in the window_ms before their first purchase in the range, how often, and buyer_rate (share of all buyers); beside it non_buyer_visitors and non_buyer_rate, the share of visitors who did not buy and fired it in the range. Compare the two rates to see which in-product moments go with buying; it is correlation, not cause. non_buyer_rate is approximate (its denominator is the overview’s visitor estimate). The range is at most 92 days and the window at most 30 days. Owner-only, like revenue_summary.',
    path: '/read/revenue/events-before-purchase',
    params: [
      ...RANGE_PARAMS,
      {
        name: 'window_ms',
        description:
          'How far before each buyer’s first charge to look, in milliseconds: 60000 to 2592000000 (30 days). Defaults to 7 days.',
        required: false,
      },
      {
        name: 'limit',
        description: 'How many event rows to return, 1 to 200. Defaults to 50.',
        required: false,
      },
      REVENUE_FILTERS_PARAM,
    ],
    needsSite: true,
    scope: 'revenue:read',
  },

  // Revenue by segment: source × country × device, segment aggregates only.
  {
    name: 'revenue_segments',
    title: 'Revenue Segments',
    description:
      'Which kinds of visitors convert and what a visit from each is worth: visitor segments of one site over a date range, one per entry referrer domain × country × device type (empty source is Direct, empty country or device is unknown), with visitors, attributed buyers, orders and revenue (new subscriptions and one-off purchases only, last-touch attribution, integer minor units of `currency`; `unconverted_orders` had no exchange rate and are missing from revenue), conversion_rate, average_order_value_minor and value_per_visitor_minor. Small segments are pulled toward the site average: `smoothed_conversion_rate` and `smoothed_value_per_visitor_minor` are (count + k × site rate) / (visitors + k) with k in `prior.k`; rows are sorted by smoothed value per visitor, and `confidence` is low, medium or high. Quote the smoothed figures and the confidence, not the raw rate of a low-confidence segment. Only buyers whose last visit was a session of the range count, so every buyer is one of the visitors; `site.buyers_last_visit_before_range` and `site.buyers_last_visit_missing` count the buyers left out. Segments under 20 visitors are left out and counted in `hidden_segments` (with exactly one, the smallest shown segment is left out too). With fewer than 10 attributed buyers `status` is `insufficient_data` and there are no segments. Segment-level only: no visitor or customer is scored. The range is at most 92 days. Same owner-only rule and `meta.revenue.connection_status` caveat as revenue_summary.',
    path: '/read/revenue/segments',
    params: [
      ...RANGE_PARAMS,
      {
        name: 'limit',
        description: 'How many segments to return, 1 to 500. Defaults to 100.',
        required: false,
      },
      REVENUE_FILTERS_PARAM,
    ],
    needsSite: true,
    scope: 'revenue:read',
  },

  // Customer lifetime value: counts and sums over acquired customers, no
  // customer identifier, owner-only like every revenue read.
  {
    name: 'lifetime_value',
    title: 'Customer Lifetime Value',
    description:
      'Lifetime value of the customers one site acquired in a date range: the customers whose FIRST payment fell in the range, and what they have paid from then up to `as_of` (now, rounded up to the quarter hour). LTV is realised revenue to date, never a prediction: charges minus refunds and disputes held or lost, renewals included, before fees, integer minor units of `currency`. `totals` gives customers, revenue_minor, average_ltv_minor, median_ltv_minor, orders and average_orders, repeat_customers, average_lifetime_days (first payment to now for a subscriber still paying, to churn for a churned one, to the last payment otherwise), subscribers, active_subscribers, churned_subscribers, churn_share (churned / subscribers acquired in the range, not a monthly churn rate) and mrr_minor (their MRR now). A customer acquired last week has a week of value, so compare ranges of the same age or use lifetime_value_cohorts. `excluded` counts what is left out: guest payments with no customer, and customers whose earliest payment on record is a renewal (they were paying before the install has history). The range is at most 3,660 days, or 92 with filters. Owner-only and the same `meta.revenue.connection_status` caveat as revenue_summary. No customer identifiers are returned.',
    path: '/read/revenue/lifetime-value',
    params: [...RANGE_PARAMS, REVENUE_FILTERS_PARAM],
    needsSite: true,
    scope: 'revenue:read',
  },
  {
    name: 'lifetime_value_by_acquisition',
    title: 'Lifetime Value by Acquisition',
    description:
      'Which traffic brings the most valuable customers: the customers of lifetime_value grouped by the FIRST touch of the payment that made them a customer — `dimension` channel (default; paid, email, affiliate, ai, organic_search, social, referral, direct, the Sources card’s channels), referrer_domain, utm_source, utm_medium, utm_campaign, entry_page, country or device. Each row: value, customers, revenue_minor, average_ltv_minor, smoothed_average_ltv_minor ((revenue + k × site average) / (customers + k), k in `prior.k`), orders, average_lifetime_days, subscribers, churn_share, mrr_minor and `confidence` (low under 5 customers, high at 30). Rows are sorted by the smoothed average; quote it and the customers count, not the raw average of a low-confidence row. `site` is every customer, `unattributed` those whose first payment matched no visit. An empty value is real (Direct, no tag, unknown). Same range and owner-only rules as lifetime_value.',
    path: '/read/revenue/lifetime-value/acquisition',
    params: [
      ...RANGE_PARAMS,
      {
        name: 'dimension',
        description:
          'channel (default), referrer_domain, utm_source, utm_medium, utm_campaign, entry_page, country or device.',
        required: false,
      },
      {
        name: 'limit',
        description: 'How many values to return, 1 to 500. Defaults to 100.',
        required: false,
      },
      REVENUE_FILTERS_PARAM,
    ],
    needsSite: true,
    scope: 'revenue:read',
  },
  {
    name: 'lifetime_value_cohorts',
    title: 'Lifetime Value Cohorts',
    description:
      'Revenue retention by first-purchase month in the site’s timezone: one cohort per month of the range (at most 24), each with its customers and, for every month since (0 = the cohort’s own month, up to now, at most 24), revenue_minor moved that month (refunds and disputes in the month they happened), cumulative_revenue_minor, cumulative_revenue_per_customer_minor (LTV per customer by the end of that month) and paying_customers. Compare cohorts at the same month offset. With filters the range is at most 92 days, about three cohort months. Same customer rules and owner-only rule as lifetime_value.',
    path: '/read/revenue/lifetime-value/cohorts',
    params: [...RANGE_PARAMS, REVENUE_FILTERS_PARAM],
    needsSite: true,
    scope: 'revenue:read',
  },

  // Perier gap 7: subscription lifecycle. Aggregates only, owner-only, like
  // the two revenue reads above.
  {
    name: 'subscription_summary',
    title: 'Subscription Summary',
    description:
      'Subscriptions for one site over a date range: MRR, paying (`active_*`) and trialing subscriptions at the start and end of the range, and what moved in between — new, expansion, contraction and churned MRR, started and ended subscriptions, trials started/converted/expired, cancellations scheduled and undone. `purchase_kinds` splits the range’s charges into new, renewal, plan_change, one_off and trial (the zero-value order a provider writes when a trial starts: not revenue and not a conversion). MRR is list price normalized to a month, an integer in the minor unit of `totals.currency`; a churn rate is churned_subscriptions / active_start, computed by you. Owner-only and the same `meta.revenue.connection_status` caveat as revenue_summary. Takes no filters: MRR is a running total over subscriptions that began long before a filter can check their visit. No subscription or customer identifiers are returned.',
    path: '/read/revenue/subscriptions/summary',
    params: [...RANGE_PARAMS],
    needsSite: true,
    scope: 'revenue:read',
  },
  {
    name: 'subscription_timeseries',
    title: 'Subscription Timeseries',
    description:
      'MRR, paying and trialing subscriptions per day in the site’s timezone, every day of the range present, with each day’s movements (new, expansion, contraction, churned MRR; started and ended subscriptions). Levels are end-of-day. Same currency, minor-unit and owner-only rules as subscription_summary.',
    path: '/read/revenue/subscriptions/timeseries',
    params: [...RANGE_PARAMS],
    needsSite: true,
    scope: 'revenue:read',
  },

  // --- Account reads (ADR-0048 D3). These dispatch to the business subtree's
  // GET routes through the grant arm, not to `/read/*`, so their site id is a
  // path token, not the `X-OA-Site` header.
  {
    name: 'site_install',
    title: 'Install Snippet',
    description:
      'The tracking snippet and site key for one site — the public token that ships in page source. Read it to drop the tracker into a site’s HTML so it starts reporting. It is public by design; the private read key is never returned here.',
    path: '/read/site',
    params: [],
    needsSite: true,
    scope: 'site:read',
  },
  {
    name: 'team_members',
    title: 'Team Members',
    description:
      'The members of one site’s team — user id, role and email address. Needs the team:read scope, which is named on the consent screen because it carries emails.',
    path: '/sites/{site_id}/members',
    params: [],
    needsSite: false,
    scope: 'team:read',
  },
  {
    name: 'list_funnels',
    title: 'List Funnels',
    description:
      'The funnels defined on one site, for reading and analyzing their steps. Include archived ones with include_archived=true.',
    path: '/sites/{site_id}/funnels',
    params: [
      {
        name: 'include_archived',
        description: 'true to include archived funnels.',
        required: false,
      },
    ],
    needsSite: false,
    scope: 'analytics:read',
  },
  {
    name: 'list_event_definitions',
    title: 'List Event Definitions',
    description:
      'The dashboard-defined custom events on one site — each with its name, status and currently published version number. Read this before writing a definition: the version number is what publish and rollback need to state which change they expect to replace. Include archived ones with include_archived=true.',
    path: '/sites/{site_id}/event-definitions',
    params: [
      {
        name: 'include_archived',
        description: 'true to include archived definitions.',
        required: false,
      },
    ],
    needsSite: false,
    scope: 'analytics:read',
    annotations: READ_ONLY,
  },
  {
    name: 'list_widgets',
    title: 'List Widgets',
    description: 'The embeddable widgets configured on one site.',
    path: '/sites/{site_id}/widgets',
    params: [],
    needsSite: false,
    scope: 'analytics:read',
  },
  {
    name: 'share_settings',
    title: 'Share Settings',
    description:
      'One site’s public-dashboard settings: which surfaces are shared and the current public link.',
    path: '/sites/{site_id}/public-dashboard',
    params: [],
    needsSite: false,
    scope: 'analytics:read',
  },
  {
    name: 'list_mentions',
    title: 'List Mentions',
    description:
      'Public posts on X that mention one site, newest first, found by the mention poller for sites whose owner turned watching on. Each post carries its text, author handle and follower count (`author.avatar_url` is a path for the dashboard, which needs a browser session and cannot be fetched with this token), its like/repost/reply/quote/view counts as of `refreshed_at`, the term that found it (`matched_term`: the site domain or an extra search term), and `links_to_site` — true when the post links to the site rather than only naming it. Filter by `posted_at` in the half-open range [from, to). Page with the response’s `next_cursor` while `has_more` is true. An empty list can also mean watching is off for the site.',
    path: '/sites/{site_id}/mentions',
    params: [
      { name: 'from', description: 'Range start, ISO-8601 UTC (inclusive).', required: true },
      { name: 'to', description: 'Range end, ISO-8601 UTC (exclusive).', required: true },
      {
        name: 'cursor',
        description: 'The `next_cursor` from a previous page. Omit for the first page.',
        required: false,
      },
      {
        name: 'limit',
        description: 'How many posts to return, 1 to 200. Defaults to 50.',
        required: false,
      },
      {
        name: 'platform',
        description: 'Only posts from this platform. `x` is the only one today.',
        required: false,
      },
    ],
    needsSite: false,
    scope: 'analytics:read',
    annotations: READ_ONLY,
  },
  {
    name: 'list_notes',
    title: 'List Notes',
    description:
      'Notes the site’s team pinned to moments on its overview chart (a launch, a pricing change), newest first, with `at` in the half-open range [from, to). At most 500 come back; narrow the range for more. Each note carries its text, the moment it is pinned to, and its author’s display name (`created_by.name`), or `created_by: null` once the author’s account is gone. Read these before explaining a change in traffic: a note often says what caused it.',
    path: '/sites/{site_id}/notes',
    params: [
      { name: 'from', description: 'Range start, ISO-8601 UTC (inclusive).', required: true },
      { name: 'to', description: 'Range end, ISO-8601 UTC (exclusive).', required: true },
    ],
    needsSite: false,
    scope: 'analytics:read',
    annotations: READ_ONLY,
  },
  // Meta Ads (migration 0052): an owner-only aggregate like the revenue reads,
  // on the business route through the grant arm. No customer, order or
  // visitor id; campaign ids and names are the owner's own.
  {
    name: 'ads_campaigns',
    title: 'Ad Campaigns',
    description:
      'Meta ad spend per campaign for one site over a date range, beside the revenue it brought in and the return on ad spend. Spend is the ad account’s daily spend (`spend.amount_minor`, integer minor units of `spend.currency`, the ad account’s currency) and `spend_converted_minor` is the same spend in the site’s reporting currency (`currency`), converted at each day’s ECB rate, or null when a day had no rate. `revenue_minor` is last-touch revenue in the reporting currency whose utm_campaign equals the campaign’s name or id (trimmed, case-insensitive; `matched_by` says which). `roas` is revenue_minor / spend_converted_minor, null with `roas_unavailable` (`no_spend` or `no_rate`) when it cannot be computed — report it as unknown, never as zero. `unmatched` is spend of campaigns no utm_campaign matched. Revenue is read for the 499 utm_campaign values with the most revenue in the range; a campaign whose value ranks below them shows no revenue and counts as unmatched. `connection: null` means the site has no Meta Ads connection; `connection.status: needs_reconnect` means syncing stopped because Meta refused the token, and `connection.last_error: credential_undecryptable` means this install cannot read the stored token; either way recent spend may be missing. Owner-only: any other role is refused with FORBIDDEN.',
    path: '/sites/{site_id}/marketing/campaigns',
    params: [...RANGE_PARAMS],
    needsSite: false,
    scope: 'revenue:read',
    annotations: READ_ONLY,
  },
  // Google Search Console (Postgres 0053, ClickHouse 0032): Google's own
  // aggregates about the site's search presence, on the read door. Queries
  // are what people typed into Google; Google withholds rare ones itself.
  {
    name: 'search_console',
    title: 'Google Search Console',
    description:
      'Google Search Console clicks, impressions, CTR (0 to 1) and average position (1 is the top) for one site over a date range, by `dimension`: query (default), page, country (ISO 3166-1 alpha-3) or device. Pass `page` (a page URL, with dimension=query) for the queries that led to that page. `totals` and `timeseries` are Google’s per-day totals, which include anonymized queries; the `rows` are Google’s top rows and never include them, so rows add up to less than totals by design. Days are Pacific days cut in the given timezone, and Google’s final data is 2-3 days behind: `connection.synced_through` is the newest day stored. Pass compare=true for the same number of days before (`comparison.totals`, `previous` per row). `connection: null` means Search Console is not connected for the site; `connection.status: needs_reconnect` means Google refused the stored grant and syncing stopped. Answers NOT_FOUND when the deployment has not configured Search Console.',
    path: '/read/search-console/report',
    params: [
      ...RANGE_PARAMS,
      LIMIT_PARAM,
      {
        name: 'dimension',
        description: 'query, page, country or device. Defaults to query.',
        required: false,
      },
      {
        name: 'page',
        description: 'A page URL: with dimension=query, only the queries that led to it.',
        required: false,
      },
      {
        name: 'compare',
        description: '"true" to add the same number of days before the range.',
        required: false,
      },
    ],
    needsSite: true,
    scope: 'analytics:read',
  },
  {
    name: 'search_console_landing_pages',
    title: 'Search Console Landing Pages',
    description:
      'Google Search Console’s top pages for one site over a date range, grouped by path, each beside the site’s own unique visitors whose session entered on that path (`visitors`, ranges of 92 days or less) and the last-touch revenue whose last session entered there (`revenue_minor` in `currency`, and `orders`). Revenue is returned only to an owner with revenue:read; otherwise `revenue_available` is false and the column is null — report it as unknown, never as zero. Visitors and revenue count entries from every source while clicks are Google search clicks only, so the comparison is a lead, not an attribution.',
    path: '/read/search-console/landing-pages',
    params: [...RANGE_PARAMS, LIMIT_PARAM],
    needsSite: true,
    scope: 'analytics:read',
  },
  // Alerts (migration 0057): what was sent and whether it arrived. Read only;
  // the rules and channels have no grant row, because where this install
  // posts a site's numbers is not something a grant may read or change.
  {
    name: 'alert_history',
    title: 'Alert History',
    description:
      'Alerts this site sent, newest first: a sale, a cancellation, tracking that stopped or resumed, a traffic spike or drop, a goal reached, a daily or weekly summary, or a test. Each item has `event`, a short `title` and `deliveries` — one per channel (`channel_kind` telegram, email or webhook, and the channel’s name) with `status` delivered, queued, pending, sending, failed or suppressed (deliberately not sent: the channel’s hourly ceiling, a paused channel, nobody opted in) and `error`, a category such as rate_limited or chat_unavailable. Email shows `queued` until the mail transport has sent it, with `recipients` (queued for) and `recipients_delivered`. Kept 90 days. Revenue alerts (sales, subscriptions, trials, cancellations) are listed only to an owner whose authorization includes revenue:read; without it they are left out, not refused. Page with `next_cursor`. Owners and admins only: a viewer is refused with FORBIDDEN.',
    path: '/sites/{site_id}/alerts/history',
    params: [
      {
        name: 'limit',
        description: 'How many alerts to return, 1 to 100. Defaults to 25.',
        required: false,
      },
      {
        name: 'cursor',
        description: 'The `next_cursor` from a previous page. Omit for the first page.',
        required: false,
      },
    ],
    needsSite: false,
    scope: 'analytics:read',
    annotations: READ_ONLY,
  },

  // --- Writes (ADR-0048 D3): narrow, and none deletes collected data. All are
  // additive or reversible except `delete_note`, which removes a chart note
  // (text people wrote by hand) for good and is annotated destructive. A client
  // that is not read-only prompts the human for confirmation before each one.
  {
    name: 'create_site',
    title: 'Create Site',
    description:
      'Create a new analytics site. Returns its id and its tracking key, so the snippet can be installed in the same flow. There is deliberately no domain field: a new site accepts events from any origin until its owner sets an origin allowlist, and that allowlist is a dashboard-only setting, never writable over MCP. Rename or restyle later with update_site.',
    path: '/sites',
    method: 'POST',
    params: [],
    needsSite: false,
    scope: 'sites:write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    bodySchema: {
      type: 'object',
      additionalProperties: false,
      required: ['slug', 'name'],
      properties: {
        slug: { type: 'string', description: 'URL-safe short id, unique to the account.' },
        name: { type: 'string', description: 'Human display name.' },
      },
    },
  },
  {
    name: 'update_site',
    title: 'Update Site',
    description:
      'Change a site’s name or reporting timezone. This tool cannot change the domain allowlist or any other setting — those are not writable over MCP.',
    path: '/sites/{site_id}',
    method: 'PATCH',
    params: [],
    needsSite: false,
    scope: 'sites:write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    bodySchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string' },
        reporting_timezone: { type: 'string', description: 'An IANA timezone identifier.' },
      },
    },
  },
  {
    name: 'create_funnel',
    title: 'Create Funnel',
    description:
      'Create a funnel on one site from an ordered list of page-path or event-name steps.',
    path: '/sites/{site_id}/funnels',
    method: 'POST',
    params: [],
    needsSite: false,
    scope: 'funnels:write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    bodySchema: {
      type: 'object',
      additionalProperties: false,
      required: ['name', 'steps', 'window_ms'],
      properties: {
        name: { type: 'string' },
        steps: {
          type: 'array',
          items: { type: 'string' },
          description: 'Ordered step keys — a page path or a custom event name.',
        },
        window_ms: { type: 'integer', description: 'Conversion window in milliseconds.' },
        scope: { type: 'string', enum: ['visitor', 'session'] },
      },
    },
  },
  {
    name: 'update_funnel',
    title: 'Update Funnel',
    description: 'Edit a funnel’s name, steps, scope or window.',
    path: '/sites/{site_id}/funnels/{funnel_id}',
    method: 'PATCH',
    params: [],
    needsSite: false,
    scope: 'funnels:write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    bodySchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string' },
        steps: { type: 'array', items: { type: 'string' } },
        window_ms: { type: 'integer' },
        scope: { type: 'string', enum: ['visitor', 'session'] },
      },
    },
  },
  {
    name: 'archive_funnel',
    title: 'Archive Funnel',
    description: 'Archive a funnel. Reversible — an archived funnel is hidden, not deleted.',
    path: '/sites/{site_id}/funnels/{funnel_id}',
    method: 'DELETE',
    params: [],
    needsSite: false,
    scope: 'funnels:write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  // Event definitions (ADR-0034; allowlist rows in `grant-arm.ts`). The four
  // that ADR-0048 D3 named: create, draft, publish, rollback. `DELETE` is
  // deliberately absent, because it has no allowlist row: archiving a
  // definition stops its rules being served site-wide.
  {
    name: 'create_event_definition',
    title: 'Create Event Definition',
    description:
      'Define a new custom event on one site, with its first version’s content. The definition starts unpublished: nothing reaches a visitor’s browser until publish_event_definition names a version. The event name is permanent — it is the key every chart and funnel will refer to.',
    path: '/sites/{site_id}/event-definitions',
    method: 'POST',
    params: [],
    needsSite: false,
    scope: 'events:write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    bodySchema: {
      type: 'object',
      additionalProperties: false,
      required: ['event_name', 'display_name'],
      properties: {
        event_name: {
          type: 'string',
          description:
            'The permanent event key: starts with a letter, then letters, digits, underscore, dot or hyphen. Unique on the site.',
        },
        ...EVENT_DEFINITION_CONTENT_PROPERTIES,
      },
    },
  },
  {
    name: 'draft_event_version',
    title: 'Draft Event Version',
    description:
      'Save a new draft version of an existing event definition. The whole content is restated, not patched — a version is immutable and complete. A draft is in nobody’s browser until it is published, so this is the safe half of editing an event.',
    path: '/sites/{site_id}/event-definitions/{definition_id}/versions',
    method: 'POST',
    params: [],
    needsSite: false,
    scope: 'events:write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    bodySchema: {
      type: 'object',
      additionalProperties: false,
      required: ['display_name'],
      properties: { ...EVENT_DEFINITION_CONTENT_PROPERTIES },
    },
  },
  {
    name: 'publish_event_definition',
    title: 'Publish Event Definition',
    description:
      'Make one version of an event definition live — from this call on, visitors’ browsers evaluate its rules. Reversible with rollback_event_definition, which is why publishing is on this surface at all. `expected_published_version` is not optional bookkeeping: state the version you read from list_event_definitions (or null if nothing is published yet), and a concurrent publish by someone else comes back as a conflict naming what is actually live instead of silently overwriting it.',
    path: '/sites/{site_id}/event-definitions/{definition_id}/publish',
    method: 'POST',
    params: [],
    needsSite: false,
    scope: 'events:write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    bodySchema: {
      type: 'object',
      additionalProperties: false,
      required: ['version', 'expected_published_version'],
      properties: {
        version: { type: 'integer', description: 'The version number to publish.' },
        expected_published_version: {
          type: ['integer', 'null'],
          description:
            'The version you believe is currently live, or null for "nothing is published yet". A mismatch is refused.',
        },
      },
    },
  },
  {
    name: 'rollback_event_definition',
    title: 'Rollback Event Definition',
    description:
      'Republish an older version’s content as a new version — the undo for publish_event_definition. It rewinds nothing: calling it twice produces two versions, and the response says which one is now live. Same `expected_published_version` rule as publishing.',
    path: '/sites/{site_id}/event-definitions/{definition_id}/rollback',
    method: 'POST',
    params: [],
    needsSite: false,
    scope: 'events:write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    bodySchema: {
      type: 'object',
      additionalProperties: false,
      required: ['version', 'expected_published_version'],
      properties: {
        version: { type: 'integer', description: 'The version whose content to republish.' },
        expected_published_version: {
          type: ['integer', 'null'],
          description: 'The version you believe is currently live, or null. A mismatch is refused.',
        },
      },
    },
  },

  {
    name: 'create_widget',
    title: 'Create Widget',
    description: 'Create an embeddable widget on one site.',
    path: '/sites/{site_id}/widgets',
    method: 'POST',
    params: [],
    needsSite: false,
    scope: 'widgets:write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    bodySchema: {
      type: 'object',
      additionalProperties: true,
      description:
        'The widget configuration (surface, title, range and so on). See list_widgets for the shape a site already uses.',
    },
  },
  {
    name: 'update_widget',
    title: 'Update Widget',
    description:
      'Edit a widget, or enable/disable it. Disabling is the reversible way to take a widget down — there is no delete over MCP, because a widget id is never reissued.',
    path: '/sites/{site_id}/widgets/{widget_id}',
    method: 'PATCH',
    params: [],
    needsSite: false,
    scope: 'widgets:write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    bodySchema: {
      type: 'object',
      additionalProperties: true,
      description: 'The fields to change, e.g. { "enabled": false } to take a widget down.',
    },
  },
  {
    name: 'update_share_settings',
    title: 'Update Share Settings',
    description:
      'Change which surfaces a site’s public dashboard shows, and optionally rotate its public link. Rotating the link revokes the old one — the safe direction.',
    path: '/sites/{site_id}/public-dashboard',
    method: 'PUT',
    params: [],
    needsSite: false,
    scope: 'share:write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    bodySchema: {
      type: 'object',
      additionalProperties: true,
      description:
        'The full set of share flags (an omitted surface is turned off), plus rotate_slug:true to rotate the link. See share_settings for the current state.',
    },
  },

  // Chart notes (migration 0050; allowlist rows in `grant-arm.ts`). Every
  // member of the site sees a note on the overview chart, so the text should
  // be something the team would write themselves.
  {
    name: 'create_note',
    title: 'Create Note',
    description:
      'Pin a short note to a moment on one site’s overview chart, such as "Launched v2" or "Raised prices". Every member of the site sees it on the chart. The note is credited to the person who authorized this application. Requires owner or admin on the site.',
    path: '/sites/{site_id}/notes',
    method: 'POST',
    params: [],
    needsSite: false,
    scope: 'notes:write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    bodySchema: CHART_NOTE_BODY_SCHEMA_CREATE,
  },
  {
    name: 'update_note',
    title: 'Update Note',
    description:
      'Move a chart note to another moment, or change its text. Send only the fields to change. Get the note id from list_notes.',
    path: '/sites/{site_id}/notes/{note_id}',
    method: 'PATCH',
    params: [],
    needsSite: false,
    scope: 'notes:write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    bodySchema: CHART_NOTE_BODY_SCHEMA_UPDATE,
  },
  {
    name: 'delete_note',
    title: 'Delete Note',
    description:
      'Delete a chart note for good. It cannot be undone; to correct a note, use update_note instead. Get the note id from list_notes.',
    path: '/sites/{site_id}/notes/{note_id}',
    method: 'DELETE',
    params: [],
    needsSite: false,
    scope: 'notes:write',
    // The only destructive tool: the note is gone, not archived. The hint is
    // what makes a client ask the human before every call.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
]

/**
 * The tools this build serves.
 *
 * A live view of the table above rather than a frozen copy, because an optional
 * surface contributes tools for the routes it mounts (`registerMcpTools`): the
 * hosted deployment's `billing_usage` was declared inline here until the
 * open-core split, and a self-hosted build that advertised it would be offering
 * a model a plan and a usage window nothing in it computes.
 */
export const MCP_TOOLS: readonly McpToolDefinition[] = mcpTools

/**
 * Declares the tools an optional surface adds. Idempotent by name, so importing
 * the surface twice registers once; a name that is already taken is refused
 * rather than shadowed — two tools answering to one name would make which route
 * a model reached depend on import order.
 */
export function registerMcpTools(tools: readonly McpToolDefinition[]): void {
  for (const tool of tools) {
    const existing = mcpTools.find((candidate) => candidate.name === tool.name)
    if (existing === tool) continue
    if (existing) throw new Error(`an MCP tool named "${tool.name}" is already registered`)
    mcpTools.push(tool)
  }
}

/**
 * JSON Schema for a tool's arguments, derived from its table row.
 *
 * Exported since M17: the assistant shows the model the same schema this server
 * shows an MCP host (ADR-0046 D3). Two derivations of "what may this tool be
 * called with" would be two answers the day a parameter is added.
 */
export function inputSchema(tool: McpToolDefinition): Record<string, unknown> {
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  // A `{site_id}` (or `{funnel_id}`, …) path token becomes a required string
  // argument, substituted into the path by `buildToolRequest`.
  for (const token of pathTokens(tool.path)) {
    properties[token] = {
      type: 'string',
      description:
        token === 'site_id' ? 'The site, as returned by list_sites.' : `The ${token} to act on.`,
    }
    required.push(token)
  }
  // The read arm carries the site in a header instead of the path.
  if (tool.needsSite) {
    properties['site_id'] = {
      type: 'string',
      description: 'The site to read, as returned by list_sites.',
    }
    required.push('site_id')
  }
  for (const param of tool.params) {
    properties[param.name] =
      param.list === true
        ? { type: 'array', items: { type: 'string' }, description: param.description }
        : { type: 'string', description: param.description }
    if (param.required) required.push(param.name)
  }
  if (tool.bodySchema !== undefined) {
    properties['body'] = tool.bodySchema
    required.push('body')
  }
  return { type: 'object', properties, required, additionalProperties: false }
}

/**
 * The arguments a tool row requires but the caller did not supply, as the
 * sentence to hand back — or null when nothing is missing.
 *
 * Shared with the assistant for the reason `buildToolRequest` is (ADR-0046 D3):
 * "what may this tool be called with" is a property of the row, and the two
 * consumers differ only in how they *deliver* the refusal — a JSON-RPC
 * `invalidParams` here, a `tool` message the model has to read there.
 */
export function toolArgumentRefusal(
  tool: McpToolDefinition,
  args: Record<string, unknown>,
): string | null {
  for (const token of pathTokens(tool.path)) {
    if (typeof args[token] !== 'string' || (args[token] as string).length === 0) {
      return token === 'site_id'
        ? `${tool.name} requires site_id (see list_sites)`
        : `${tool.name} requires ${token}`
    }
  }
  if (tool.needsSite && typeof args['site_id'] !== 'string') {
    return `${tool.name} requires site_id (see list_sites)`
  }
  for (const param of tool.params) {
    const value = args[param.name]
    if (param.list === true) {
      // Refused rather than dropped: a funnel run on steps the model did not
      // mean to send would answer a different question without saying so.
      if (value === undefined) {
        if (param.required) return `${tool.name} requires ${param.name}`
      } else if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) {
        return `${tool.name} needs ${param.name} as an array of strings`
      }
    } else if (param.required && typeof value !== 'string') {
      return `${tool.name} requires ${param.name}`
    }
  }
  if (
    tool.bodySchema !== undefined &&
    (typeof args['body'] !== 'object' || args['body'] === null)
  ) {
    return `${tool.name} requires a body object`
  }
  return null
}

/**
 * Turn a tool row plus the model's arguments into a real `Request` against this
 * api's own `/v1/read/*` route.
 *
 * **One home, two consumers** (ADR-0046 D3). MCP copies the caller's
 * `Authorization`; the assistant copies the caller's `Cookie`. That single
 * header is the entire difference between them, and it is a parameter here
 * rather than a second function, because a copy of this logic is a second place
 * where a path could be named that the first one would never have named.
 *
 * What the built request carries is exactly three things: the caller's own
 * credential, the site selector, and `accept`. **There is no internal marker of
 * any kind** — no header, no flag saying "this request came from the
 * assistant". The moment a read path trusts something other than a real
 * credential, the tool loop stops being the route and starts being a bypass with
 * a header on it (ADR-0046 D4), and the one-row-in-the-ledger proof stops
 * meaning anything.
 */
export function buildToolRequest(input: {
  readonly tool: McpToolDefinition
  readonly args: Record<string, unknown>
  /** The api's own public origin — the URL the request is addressed to. */
  readonly resourceUrl: string
  /**
   * The site's own reporting timezone, for a ranged read whose caller named no
   * zone (ADR-0079 D5). Resolved by the surface, which is where a database and
   * a principal are; `undefined` falls back to `UTC`, which is what a caller
   * that cannot resolve one gets rather than a refusal.
   */
  readonly siteTimezone?: string
  /** The caller's credential, copied verbatim under the header it arrived on. */
  readonly credential: {
    readonly header: 'authorization' | 'cookie'
    readonly value: string
  }
  /** The caller's abort — a closed browser tab (ADR-0046 D10). */
  readonly signal?: AbortSignal
}): Request {
  const { tool, args } = input
  // Substitute `{token}` path parameters from the arguments. Each is
  // URL-encoded, so a value can never break out of its path segment.
  let path = tool.path
  for (const token of pathTokens(tool.path)) {
    const value = args[token]
    if (typeof value === 'string') {
      path = path.replace(`{${token}}`, encodeURIComponent(value))
    }
  }
  const url = new URL(`${input.resourceUrl}/${API_VERSION}${path}`)
  // Only what the row declares. The table is the allowlist, so an argument the
  // model invented is not forwarded rather than being refused.
  for (const param of tool.params) {
    const value = args[param.name]
    if (param.list === true && Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry === 'string') url.searchParams.append(param.name, entry)
      }
    } else if (typeof value === 'string' && value.length > 0) {
      url.searchParams.set(param.name, value)
    }
  }
  // Every ranged read names a zone, because the read route requires one. The
  // model's own `timezone` argument is already on the URL if it sent one — it is
  // a declared parameter like any other — and what fills the gap otherwise is
  // **the site's** reporting timezone (ADR-0079 D5): the calendar its owner
  // reads the dashboard on, so "last week" means to a model what it means to
  // them. `UTC` remains the floor for a caller that could not resolve one, which
  // is a defined zone rather than one invented from a token.
  if (tool.params.some((param) => param.name === 'timezone') && !url.searchParams.has('timezone')) {
    url.searchParams.set('timezone', input.siteTimezone ?? 'UTC')
  }

  const headers = new Headers({ accept: 'application/json' })
  headers.set(input.credential.header, input.credential.value)
  // The read arm carries the site in a header; a path-templated write tool
  // carries it in the path, so the header is only set when the row uses it.
  const siteId = args['site_id']
  if (tool.needsSite && typeof siteId === 'string') headers.set(SITE_HEADER, siteId)

  // A write tool sends its declared `body` argument as the request body. The
  // handler's own strict schema validates it — this forwards it verbatim, the
  // same way the read tools forward query params verbatim.
  const method = tool.method ?? 'GET'
  let body: string | undefined
  if (tool.bodySchema !== undefined && typeof args['body'] === 'object' && args['body'] !== null) {
    body = JSON.stringify(args['body'])
    headers.set('content-type', 'application/json')
  }

  return new Request(url, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
}

interface JsonRpcRequest {
  readonly jsonrpc?: string
  readonly id?: string | number | null
  readonly method?: string
  readonly params?: Record<string, unknown>
}

/** JSON-RPC 2.0's reserved codes, plus nothing of our own. */
const JSON_RPC = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
} as const

export interface McpRoutesDeps {
  /**
   * Dispatches a `Request` into this same api.
   *
   * The whole of plan item 3: a tool call becomes a real request against the
   * real `/v1/read` route, through every middleware that route carries. Injected
   * rather than imported so `app.ts` can hand over the assembled app without a
   * cycle.
   */
  readonly dispatch: (request: Request) => Promise<Response>
  /** The api's own public origin, for building the internal request's URL and
   * the RFC 9728 metadata. */
  readonly resourceUrl: string
  /**
   * The authorization server's issuer, exactly as its own metadata spells it.
   *
   * Better Auth issues as its configured `baseURL` — the api origin, not the
   * `/api/auth` path its endpoints live under — and an OAuth client compares
   * this string with the `issuer` in the document it fetches (RFC 8414 §3.3).
   * Any other spelling is an "issuer mismatch" and no MCP host gets further.
   */
  readonly authorizationServer: string
  /**
   * Where Better Auth serves its RFC 8414 document, which is not the issuer's
   * well-known URL: the plugin mounts it under its own base path. The root
   * aliases below forward here.
   */
  readonly authorizationServerMetadataUrl: string
  /**
   * Resolves a bearer to a live OAuth grant, or nothing.
   *
   * The *same* repository function the read arm's resolver uses, injected rather
   * than imported so this file keeps no database of its own. Sharing it is what
   * stops "is this token valid" from having two answers.
   */
  readonly verifyBearer: (token: string) => Promise<{ userId: string } | null>
  /**
   * The reporting timezone of a site **this caller is a member of**, or null.
   *
   * Injected for the same reason `verifyBearer` is: this file keeps no database.
   * Membership-scoped rather than by id alone, so answering "which calendar does
   * this tool read on" cannot become a way to ask about a site the caller may
   * not read (ADR-0079 D5).
   */
  readonly siteTimezone: (params: { siteId: string; userId: string }) => Promise<string | null>
  readonly logger?: Logger
}

export function createMcpRoutes(deps: McpRoutesDeps): Hono<Env> {
  const app = new Hono<Env>()

  /**
   * RFC 9728 protected-resource metadata, **at the resource's root**.
   *
   * Better Auth's `mcp` plugin serves this too, but under `/api/auth`, and RFC
   * 9728 §3 says a client discovers it at `/.well-known/oauth-protected-resource`
   * on the resource server's own origin. A client that has only our `/mcp` URL
   * looks there and nowhere else.
   */
  app.get('/.well-known/oauth-protected-resource', (c) =>
    c.json({
      resource: deps.resourceUrl,
      authorization_servers: [deps.authorizationServer],
      // The full grant vocabulary, not just the read arm: this document is
      // where an MCP client learns what it may ask for, so a scope missing
      // here never reaches the consent screen — which is how the write
      // scopes stayed invisible after ADR-0048 shipped them.
      scopes_supported: [...GRANT_SCOPES],
      bearer_methods_supported: ['header'],
    }),
  )

  /**
   * RFC 8414 authorization-server metadata, at the origin's root (ADR-0047 D7).
   *
   * The issuer is the bare origin, so RFC 8414 §3.1's well-known URL is the
   * root document; an issuer with a path gets the *path-insertion* spelling
   * too. `/.well-known/oauth-authorization-server/api/auth` stays as an alias
   * for clients that cached 0.8.0's advertisement of `<origin>/api/auth`. All of
   * them answer here, and none is a second authorship: the request
   * is forwarded through `dispatch` to Better Auth's own document, which
   * carries the ADR-0047 overrides (`registration_endpoint`, the full scope
   * list). An alias that re-stated the JSON would age the first time the
   * plugin's document moved.
   */
  const forwardAuthorizationServerMetadata = async (): Promise<Response> => {
    const response = await deps.dispatch(new Request(deps.authorizationServerMetadataUrl))
    // Re-wrapped rather than returned as-is: the inner response is the
    // dispatched app's, and returning it directly would carry that route's
    // context headers into this one.
    return new Response(await response.text(), {
      status: response.status,
      headers: { 'content-type': 'application/json' },
    })
  }
  const issuerPath = new URL(deps.authorizationServer).pathname.replace(/\/$/u, '')
  const metadataPaths = new Set([
    '/.well-known/oauth-authorization-server',
    `/.well-known/oauth-authorization-server${issuerPath}`,
    '/.well-known/oauth-authorization-server/api/auth',
  ])
  for (const path of metadataPaths) app.get(path, forwardAuthorizationServerMetadata)

  /**
   * `401` with the pointer RFC 9728 §5.1 requires.
   *
   * The header goes on **this** `Response`, not through `c.header()`. Hono's
   * context headers are applied to responses Hono builds; a handler that returns
   * its own `Response` gets exactly the headers it names, and the first version
   * of this set the header on the context and returned a fresh `Response` — so
   * the one thing that lets an MCP host start an authorization flow silently did
   * not travel. Caught by the test that reads the header back.
   */
  const unauthorized = (): Response =>
    new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: JSON_RPC.invalidRequest, message: 'Authentication required' },
      }),
      {
        status: 401,
        headers: {
          'content-type': 'application/json',
          'WWW-Authenticate': `Bearer resource_metadata="${deps.resourceUrl}/.well-known/oauth-protected-resource"`,
        },
      },
    )

  // The transport is POST-only (no SSE stream, no sessions), which streamable
  // HTTP permits; what it does not permit is a `404` for the other verbs on a
  // URL that plainly exists. `405` plus `Allow` tells a probing client "right
  // door, wrong verb" instead of "no such door". `GET` is the optional
  // server-to-client stream, `DELETE` the optional session teardown; refusing
  // both is within spec.
  app.on(
    ['GET', 'DELETE'],
    '/mcp',
    () => new Response(null, { status: 405, headers: { Allow: 'POST' } }),
  )

  app.post('/mcp', async (c) => {
    const authorization = c.req.header('authorization')
    if (!authorization) return unauthorized()

    // Verified before any method is answered — including `initialize` and
    // `tools/list`, which is where the first version let a dead token through.
    const bearer = /^Bearer (.+)$/iu.exec(authorization.trim())?.[1]
    const principal = bearer ? await deps.verifyBearer(bearer) : null
    if (!principal) return unauthorized()

    let body: JsonRpcRequest
    try {
      body = (await c.req.json()) as JsonRpcRequest
    } catch {
      return c.json(
        { jsonrpc: '2.0', id: null, error: { code: JSON_RPC.parseError, message: 'Invalid JSON' } },
        400,
      )
    }

    const id = body.id ?? null
    const reply = (result: unknown): Response => c.json({ jsonrpc: '2.0', id, result })
    const fail = (code: number, message: string): Response =>
      c.json({ jsonrpc: '2.0', id, error: { code, message } }, 200)

    switch (body.method) {
      case 'initialize':
        return reply({
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'openanalytics', version: API_VERSION },
        })

      case 'notifications/initialized':
        // A notification carries no id and expects no result. Answering `204`
        // rather than a JSON-RPC envelope, because an envelope with a null id is
        // a response to nothing.
        return new Response(null, { status: 204 })

      case 'ping':
        return reply({})

      case 'tools/list':
        return reply({
          tools: MCP_TOOLS.map((tool) => ({
            name: tool.name,
            title: tool.title,
            description: tool.description,
            inputSchema: inputSchema(tool),
            // A client reads the hints to decide whether to prompt for
            // confirmation (ADR-0048 D3). Read tools carry no `annotations`
            // field and default to read-only here. `openWorldHint` is stamped
            // in one place because it is uniformly false: every tool
            // dispatches into this same api, a closed system, and no tool
            // reaches the open internet.
            annotations: { openWorldHint: false, ...(tool.annotations ?? READ_ONLY) },
          })),
        })

      case 'tools/call': {
        const name = body.params?.['name']
        const args = (body.params?.['arguments'] ?? {}) as Record<string, unknown>
        const tool = MCP_TOOLS.find((candidate) => candidate.name === name)
        if (!tool) return fail(JSON_RPC.invalidParams, `No such tool: ${String(name)}`)

        const refusal = toolArgumentRefusal(tool, args)
        if (refusal !== null) return fail(JSON_RPC.invalidParams, refusal)

        // The site's own clock, for a ranged tool whose caller named no zone
        // (ADR-0079 D5). Read here rather than inside the builder because this
        // is where a principal and a database are, and only for the tools that
        // can use it — a listing takes no range and asks nothing.
        //
        // **Best-effort, and it has to be.** This resolves a presentational
        // *default*; the read itself is fine without it, because `UTC` is a
        // defined answer. A database hiccup here must therefore cost a caller
        // the site's calendar and nothing else — turning a working analytics
        // read into a 500 for the sake of a default would be a worse failure
        // than the one it reports.
        const siteId = args['site_id']
        let siteTimezone: string | null = null
        if (tool.params.some((param) => param.name === 'timezone') && typeof siteId === 'string') {
          try {
            siteTimezone = await deps.siteTimezone({ siteId, userId: principal.userId })
          } catch (err) {
            deps.logger?.warn('mcp_site_timezone_unresolved', { tool: tool.name, err })
          }
        }

        // **This is plan item 3.** Not a service call that resembles the route's
        // — the route itself, with its auth, its limiter, its membership check,
        // its scope check, its billing gate and its cost ledger. The `Request`
        // is built by the shared builder the assistant also uses (ADR-0046 D3),
        // so the two consumers cannot drift.
        const response = await deps.dispatch(
          buildToolRequest({
            tool,
            args,
            resourceUrl: deps.resourceUrl,
            credential: { header: 'authorization', value: authorization },
            ...(siteTimezone === null ? {} : { siteTimezone }),
          }),
        )
        const text = await response.text()

        deps.logger?.info('mcp_tool_called', { tool: tool.name, status: response.status })

        // A person-level route marks its answer unstorable (`personLevelResponse`).
        // The envelope carries that answer, so it carries the policy too.
        const cacheControl = response.headers.get('cache-control')
        if (cacheControl !== null && /\bno-store\b/iu.test(cacheControl)) {
          c.header('Cache-Control', cacheControl)
        }

        // A refusal comes back as tool content with `isError`, not as a
        // JSON-RPC error: the model has to *read* it — "you are not an owner of
        // this site", "narrow the range" — and a transport-level error would be
        // swallowed by the host before it ever reached the conversation.
        return reply({
          content: [{ type: 'text', text }],
          isError: !response.ok,
        })
      }

      default:
        return fail(JSON_RPC.methodNotFound, `Unsupported method: ${String(body.method)}`)
    }
  })

  return app
}
