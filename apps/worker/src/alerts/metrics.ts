/**
 * What the alerts loops publish (Postgres migration 0056).
 *
 * Counters for what happened, gauges for what is waiting. The two an operator
 * alerts on are `worker_alert_evaluation_lag_seconds` — how far the oldest due
 * rule is behind; it sits under two minutes on a healthy install — and
 * `worker_alert_delivery_oldest_pending_seconds`, which only grows when a
 * channel's provider is down or the drain is not running.
 */
export const ALERT_METRICS = {
  /** Rules one tick claimed and evaluated. */
  rulesEvaluated: 'worker_alert_rules_evaluated',
  /** Alerts recorded, labelled by `kind` (the rule's). */
  alertsRecorded: 'worker_alert_recorded',
  /** An evaluation that threw, labelled by `kind`. */
  evaluationFailed: 'worker_alert_evaluation_failed',
  /** An evaluation whose commit was refused, labelled by `reason`. */
  evaluationCommitRefused: 'worker_alert_evaluation_commit_refused',
  /** How long one evaluation tick took, and how many ran (the average is the ratio). */
  evaluationMs: 'worker_alert_evaluation_ms',
  evaluationTotal: 'worker_alert_evaluation_total',

  /** Enabled rules past their evaluation time. */
  rulesDue: 'worker_alert_rules_due',
  /** How far the oldest due rule is behind. */
  evaluationLagSeconds: 'worker_alert_evaluation_lag_seconds',

  /** One per settled attempt, labelled by `outcome`. */
  deliveryAttempts: 'worker_alert_delivery_attempts',
  /** A lease that lapsed and was put back. */
  deliveryLeaseReclaimed: 'worker_alert_delivery_lease_reclaimed',
  /** A send whose claim was no longer ours when it finished. */
  deliveryClaimLost: 'worker_alert_delivery_claim_lost',

  /** Deliveries due and waiting; of those, the ones being retried. */
  deliveriesPending: 'worker_alert_deliveries_pending',
  deliveriesRetrying: 'worker_alert_deliveries_retrying',
  deliveriesSending: 'worker_alert_deliveries_sending',
  /** Email in the outbox, not yet settled by the transport. */
  deliveriesQueued: 'worker_alert_deliveries_queued',
  /** How long the oldest due delivery has waited. */
  deliveryOldestPendingSeconds: 'worker_alert_delivery_oldest_pending_seconds',
} as const
