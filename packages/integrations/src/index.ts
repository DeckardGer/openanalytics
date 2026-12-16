/**
 * External provider adapters.
 *
 * Milestone 0 fixes the boundary only. Stripe billing arrives in Milestone 3,
 * import providers in Milestone 11 and revenue providers in Milestone 12.
 *
 * Two rules hold for every adapter added here:
 *
 * - A provider failure is never flattened into an empty result. Legacy returned
 *   `[]` on error, so the dashboard showed a confident "0 revenue" for an
 *   outage (docs snapshot 01 §12.3). Adapters return an explicit outcome and the
 *   read layer reports `degraded`/`unavailable` with a last-successful-sync time.
 * - Providers are registered, not branched on. The revenue provider list grows
 *   through a registry rather than through `if/else` inside domain code
 *   (docs snapshot 02 §14).
 */

/** Explicit result type; there is no "empty means fine" case. */
export type ProviderResult<T> =
  | { readonly ok: true; readonly data: T; readonly fetchedAt: string }
  | {
      readonly ok: false
      readonly reason: 'unavailable' | 'rate_limited' | 'unauthorized' | 'invalid_response'
      /** Safe, categorized detail — never a raw provider error body. */
      readonly detail: string
      readonly lastSuccessfulSyncAt: string | null
    }

export interface ProviderAdapter<TConfig, TData> {
  readonly id: string
  fetch(config: TConfig, signal: AbortSignal): Promise<ProviderResult<TData>>
}

/**
 * Registry so adding a provider is a registration, not an edit to a switch.
 */
export class ProviderRegistry<TConfig, TData> {
  readonly #adapters = new Map<string, ProviderAdapter<TConfig, TData>>()

  register(adapter: ProviderAdapter<TConfig, TData>): void {
    if (this.#adapters.has(adapter.id)) {
      throw new Error(`Provider "${adapter.id}" is already registered`)
    }
    this.#adapters.set(adapter.id, adapter)
  }

  get(id: string): ProviderAdapter<TConfig, TData> | undefined {
    return this.#adapters.get(id)
  }

  ids(): string[] {
    return [...this.#adapters.keys()].sort()
  }
}

/**
 * Object storage (Milestone 1 item 10, G-001).
 *
 * The contract is fixed; the production provider is not. G-001 stays open until
 * private bucket, encryption, lifecycle, multipart, signed URL, region, egress
 * cost and a restore test have been compared — see
 * `docs/g-001-object-storage-comparison.md`.
 */
export {
  MULTIPART_MINIMUM_PART_BYTES,
  MULTIPART_THRESHOLD_BYTES,
  ObjectStorageError,
  SINGLE_PUT_MAXIMUM_BYTES,
  assertValidLifecycleRule,
  assertValidPartPlan,
  requiresMultipart,
  type BucketLifecycleRule,
  type GetObjectResult,
  type GetObjectStreamResult,
  type HeadObjectResult,
  type ListedObject,
  type MultipartUpload,
  type ObjectRef,
  type ObjectStorage,
  type ObjectStorageConfig,
  type PutObjectInput,
  type PutObjectResult,
  type SignedDownloadInput,
  type SignedUploadInput,
  type SignedUrl,
  type StorageFailureReason,
  type UploadedPart,
} from './object-storage.ts'

export { createS3ObjectStorage } from './object-storage-s3.ts'

/**
 * Transactional email (G-007: Resend behind an adapter, joined by SMTP so a
 * self-hosted install has a door to deliver its magic link through). The API
 * enqueues; the worker delivers by draining the outbox. Every send goes through
 * the outbox and a provider failure is a typed outcome, never a silent success
 * (docs snapshot 02 §6).
 */
export {
  createLogEmailTransport,
  createResendTransport,
  createSmtpTransport,
  selectEmailTransport,
  SMTP_DEFAULT_PORT,
  SMTP_IMPLICIT_TLS_PORT,
  type EmailLogFn,
  type EmailMessage,
  type EmailSendOptions,
  type EmailSendOutcome,
  type EmailTransport,
  type LogEmailTransport,
  type ResendTransportConfig,
  type SelectEmailTransportDeps,
  type SmtpEnvBlock,
  type SmtpMailer,
  type SmtpMailerFactory,
  type SmtpTransportConfig,
} from './email.ts'

/**
 * Stripe billing (Milestone 3). No SDK: the webhook signature is verified
 * directly and the REST calls go over `fetch`, so the security-critical path
 * carries no third-party code. The pure reconciliation decision is in
 * `@openanalytics/domain`; this adapter verifies, normalizes and calls the API.
 */

/**
 * The versioned credential keyring (ADR-0033, D3) and the Stripe revenue
 * adapter that is its first consumer. The keyring is the repository's first
 * encryption-at-rest primitive and is deliberately not revenue-specific: the
 * AAD is caller-supplied, so any future stored provider credential binds its own
 * row identity through the same cipher.
 */
export {
  CREDENTIAL_KEY_BYTES,
  CREDENTIAL_NONCE_BYTES,
  CREDENTIAL_TAG_BYTES,
  CredentialKeyringError,
  createCredentialVault,
  credentialLast4,
  parseCredentialKeyring,
  type CredentialDecryptFailure,
  type CredentialDecryptOutcome,
  type CredentialKeyringFailure,
  type CredentialVault,
  type EncryptedCredential,
} from './credential-vault.ts'

export {
  STRIPE_LIFECYCLE_API_VERSION,
  STRIPE_LIST_PAGE_SIZE,
  STRIPE_REVENUE_PROVIDER_ID,
  createStripeRevenueAdapter,
} from './stripe-revenue.ts'

/**
 * The second revenue provider (ADR-0033 D1's promise, and the D9 follow-up row
 * for Polar). An adapter and a catalog flip — no migration, no environment
 * variable, no OpenAPI change.
 */
export {
  POLAR_API_BASE,
  POLAR_LIST_PAGE_SIZE,
  POLAR_REVENUE_PROVIDER_ID,
  createPolarRevenueAdapter,
} from './polar-revenue.ts'

/**
 * The Standard Webhooks verifier, beside the Stripe one. Exported because the
 * webhook suites sign with it, and because the next provider on the D9 list that
 * uses the scheme should find it rather than write a second copy.
 */
export {
  STANDARD_WEBHOOK_TOLERANCE_SECONDS,
  verifyStandardWebhookSignature,
  type StandardWebhookFailure,
  type StandardWebhookResult,
  type StandardWebhookSecretEncoding,
} from './standard-webhooks-signature.ts'

/**
 * The assistant's model provider (ADR-0046, D6). No SDK, for the reason the
 * Stripe adapter has none: Chat Completions with streaming and tool calls is a
 * POST with an SSE response and a documented JSON shape, and a dependency in
 * the api's install path is a cost every CI run pays. Keeping the protocol here
 * is also what makes F-306's "the provider is configuration" true — an SDK is
 * the one thing that would make a provider hard to change.
 */
export {
  createOpenAiChatClient,
  type OpenAiChatClient,
  type OpenAiChatCompletion,
  type OpenAiChatConfig,
  type OpenAiChatMessage,
  type OpenAiFailureReason,
  type OpenAiOutcome,
  type OpenAiToolCall,
  type OpenAiToolDefinition,
  type OpenAiUsage,
  type StreamChatInput,
} from './openai.ts'

export {
  EMAIL_OUTBOX_TOPIC,
  alertEmailRefJson,
  buildBillingTransferOfferEmailPayload,
  buildDeploymentTestEmailPayload,
  buildFormNotificationEmailPayload,
  buildInviteEmailPayload,
  buildRapidBurnEmailPayload,
  buildMagicLinkEmailPayload,
  buildVerificationEmailPayload,
  parseEmailOutboxPayload,
  processEmailOutbox,
  toEmailMessage,
  type AlertEmailHooks,
  type AlertEmailOutcome,
  type AlertEmailRef,
  type DueOutboxRow,
  type EmailOutboxPayload,
  type EmailOutboxStore,
  type ProcessEmailOutboxDeps,
  type ProcessEmailOutboxResult,
} from './email-outbox.ts'

export {
  deploymentSettingAad,
  parseStoredEmailSettings,
  resolveStoredAssistantProvider,
  resolveStoredSecret,
  resolveStoredSmtpBlock,
  type DeploymentSettingScopeName,
  type ResolveStoredSecretDeps,
  type StoredAssistantProvider,
  type StoredDeploymentSetting,
} from './deployment-settings.ts'

/**
 * Telegram notifications (dashboard feedback → the operators' group). The same
 * outbox discipline as email: the API enqueues, the worker delivers, and the
 * destination chat is worker configuration a submitted value can never redirect.
 */

export {
  STRIPE_SIGNATURE_TOLERANCE_SECONDS,
  verifyStripeSignature,
  type StripeSignatureFailure,
  type StripeSignatureResult,
} from './stripe-signature.ts'

/**
 * X mentions search (migration 0048). An fxtwitter-compatible service at the
 * operator's `MENTIONS_X_API_URL`; no auth, no SDK, typed outcomes only.
 */
export {
  FXTWITTER_SEARCH_COUNT,
  createFxTwitterClient,
  type FxTwitterClient,
  type FxTwitterClientConfig,
  type FxTwitterSearchOptions,
  type FxTwitterSearchPage,
  type FxTwitterSearchResult,
} from './fxtwitter.ts'

/**
 * Meta Ads spend (migration 0052): the ad account probe and the daily
 * campaign insights, over `graph.facebook.com` with the token in a header.
 */
export {
  META_INSIGHTS_PAGE_LIMIT,
  createMetaAdsClient,
  type MetaAccountResult,
  type MetaAdsClient,
  type MetaAdsClientConfig,
  type MetaAdsRequestOptions,
  type MetaInsightsInput,
  type MetaInsightsResult,
} from './meta-ads.ts'

/**
 * Google Search Console (Postgres 0053, ClickHouse 0032): the OAuth code
 * exchange and refresh, the property list, Search Analytics and revocation.
 */
export {
  createGoogleSearchConsoleClient,
  type GoogleCodeExchangeResult,
  type GoogleFailure,
  type GooglePropertiesResult,
  type GoogleRefreshResult,
  type GoogleRequestOptions,
  type GoogleSearchConsoleClient,
  type GoogleSearchConsoleClientConfig,
  type SearchAnalyticsInput,
  type SearchAnalyticsResult,
} from './google-search-console.ts'

/**
 * X mention author pictures (migration 0049): one capped GET to
 * `pbs.twimg.com` and nowhere else, typed from the bytes.
 */
export {
  MENTION_AVATAR_MAX_BYTES,
  createMentionAvatarClient,
  type MentionAvatarClient,
  type MentionAvatarClientConfig,
  type MentionAvatarFetchOptions,
  type MentionAvatarFetchResult,
} from './mention-avatar.ts'

/**
 * Alerts (Postgres migration 0057): the Telegram Bot API client the worker
 * delivers and links chats with, and the signed, address-checked webhook.
 */
export {
  createTelegramBotClient,
  telegramBotIdFromToken,
  telegramChatLabel,
  type TelegramBotClient,
  type TelegramBotClientConfig,
  type TelegramChat,
  type TelegramFailure,
  type TelegramFailureReason,
  type TelegramUpdate,
} from './telegram.ts'

export {
  createTelegramBotResolution,
  type ResolvedTelegramBot,
  type TelegramBotResolution,
  type TelegramBotResolutionDeps,
  type TelegramBotSource,
} from './telegram-bot-source.ts'

export {
  createAlertWebhookSender,
  isBlockedWebhookAddress,
  normalizeAlertWebhookUrl,
  signAlertWebhook,
  type AlertWebhookOutcome,
  type AlertWebhookRequest,
  type AlertWebhookSendInput,
  type AlertWebhookSender,
  type AlertWebhookSenderConfig,
  type AlertWebhookTransportResult,
} from './alert-webhook.ts'
