export { createApp, type AppDeps } from './app.ts'
export {
  CUSTOMER_EMAIL_METRICS,
  drainCustomerEmails,
  identityEmailsOf,
  startCustomerEmailDrain,
  type CustomerEmailDrain,
  type CustomerEmailDrainDeps,
  type CustomerEmailDrainResult,
} from './customer-email-drain.ts'
export {
  createEmailOutboxStore,
  startEmailDrain,
  type EmailDrain,
  type EmailDrainDeps,
} from './email-drain.ts'
export {
  DEFAULT_OUTBOX_TOPICS,
  drainOutboxTopic,
  publishOutboxBacklog,
  startOutboxDispatcher,
  type OutboxDispatcher,
  type OutboxDispatcherDeps,
  type OutboxDrainResult,
  type OutboxHandler,
  type OutboxTopicRegistration,
} from './outbox-dispatcher.ts'
export { bootstrapService } from './bootstrap.ts'
