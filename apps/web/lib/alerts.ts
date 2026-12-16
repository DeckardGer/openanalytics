import type {
  AlertChannel,
  AlertDelivery,
  AlertEvent,
  AlertRule,
  AlertRuleKind,
} from "@/lib/api";

/**
 * The words of Settings → Alerts (migration 0057), kept apart from the
 * components so the test runner checks them without rendering anything.
 */

export type SiteRole = "owner" | "admin" | "viewer";

/** Alerts are site configuration: owners and admins (`site:settings`). */
export function canManageAlerts(role: string): boolean {
  return role === "owner" || role === "admin";
}

export const ALERT_RULE_ORDER: readonly AlertRuleKind[] = [
  "revenue",
  "tracking_stopped",
  "traffic_anomaly",
  "goal",
  "summary",
];

export const ALERT_RULE_COPY: Readonly<
  Record<AlertRuleKind, { title: string; description: string }>
> = {
  revenue: {
    title: "Sales and subscriptions",
    description:
      "A new sale, a new subscription or trial, a cancellation — with the amount, the plan and, once attribution knows it, the source. Owners only.",
  },
  tracking_stopped: {
    title: "Tracking stopped",
    description:
      "No events for a while on a site that normally has them, and a message when they come back.",
  },
  traffic_anomaly: {
    title: "Traffic spikes and drops",
    description:
      "An hour’s visitors against the median of the same hour over the last four weeks, with the top referrer of a spike.",
  },
  goal: {
    title: "Goals",
    description:
      "Custom events, conversions or oa: events you pick — as they happen, or once a day’s count reaches a number.",
  },
  summary: {
    title: "Summaries",
    description:
      "Visitors and the change, top sources and pages, revenue and MRR movement, in your reporting timezone.",
  },
};

const EVENT_LABELS: Readonly<Record<AlertEvent, string>> = {
  sale: "New sale",
  subscription_new: "New subscription",
  trial_started: "New trial",
  renewal: "Renewal",
  plan_change: "Plan change",
  subscription_canceled: "Subscription canceled",
  tracking_stopped: "Tracking stopped",
  tracking_resumed: "Tracking resumed",
  traffic_spike: "Traffic spike",
  traffic_drop: "Traffic drop",
  goal_hit: "Goal",
  summary_daily: "Daily summary",
  summary_weekly: "Weekly summary",
  test: "Test",
};

export function alertEventLabel(event: AlertEvent): string {
  return EVENT_LABELS[event] ?? event;
}

function joinWords(words: string[]): string {
  if (words.length <= 1) return words.join("");
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** What a rule will send, in one line under its title. */
export function ruleSummary(rule: AlertRule): string {
  const s = rule.settings as Record<string, unknown>;
  switch (rule.kind) {
    case "revenue": {
      const parts: string[] = [];
      if (s["sales"]) parts.push("new sales");
      if (s["new_subscriptions"]) parts.push("new subscriptions");
      if (s["trials"]) parts.push("trials");
      if (s["renewals"]) parts.push("renewals");
      if (s["plan_changes"]) parts.push("plan changes");
      if (s["cancellations"]) parts.push("cancellations");
      if (parts.length === 0) return "Nothing selected";
      const text = joinWords(parts);
      return text.charAt(0).toUpperCase() + text.slice(1);
    }
    case "tracking_stopped":
      return `After ${String(s["hours"] ?? 6)} hours without an event`;
    case "traffic_anomaly": {
      const directions = [s["spikes"] ? "Spikes" : null, s["drops"] ? "drops" : null].filter(
        (x): x is string => x !== null
      );
      const what =
        directions.length === 2 ? "Spikes and drops" : directions[0] === "drops" ? "Drops" : directions[0] ?? "Nothing";
      return `${what}, ${String(s["sensitivity"] ?? "medium")} sensitivity, from ${String(s["min_visitors"] ?? 20)} visitors an hour`;
    }
    case "goal": {
      const events = Array.isArray(s["events"]) ? (s["events"] as string[]) : [];
      if (events.length === 0) return "Pick the events to watch";
      const names = events.join(", ");
      return s["mode"] === "daily_count"
        ? `${names} — once a day reaches ${String(s["daily_threshold"] ?? 10)}`
        : `${names} — as they happen`;
    }
    case "summary": {
      const cadences = [s["daily"] ? "Daily" : null, s["weekly"] ? "Weekly" : null].filter(
        (x): x is string => x !== null
      );
      if (cadences.length === 0) return "Nothing selected";
      const at = `${pad(Number(s["hour"] ?? 8))}:00`;
      if (cadences.length === 2) return `Daily and weekly, at ${at}`;
      return cadences[0] === "Weekly" ? `Weekly, Monday at ${at}` : `Daily, at ${at}`;
    }
  }
}

/** A channel as one line: what it is, and where it goes. */
export function channelSummary(channel: AlertChannel): string {
  switch (channel.kind) {
    case "telegram": {
      const type = channel.detail.chat_type;
      const what = type === "group" || type === "supergroup" ? "Telegram group" : "Telegram";
      return `${what} · ${channel.label}`;
    }
    case "webhook":
      return `Webhook · ${channel.detail.host ?? channel.label}`;
    case "email":
      return "Email";
  }
}

/** A failure category, as the person reading the history needs it. */
export function deliveryErrorText(error: string | null): string {
  if (error === null) return "unknown error";
  const webhook = /^webhook_(\d{3})$/.exec(error);
  if (webhook) return `the webhook answered ${webhook[1]}`;
  switch (error) {
    case "rate_limited":
      return "Telegram asked us to slow down";
    case "chat_unavailable":
      return "the bot was removed from the chat, or blocked";
    case "chat_migrated":
      return "the group became a supergroup; following it";
    case "telegram_not_configured":
      return "the deployment has no Telegram bot";
    case "telegram_token_rejected":
      return "Telegram refused the deployment’s bot token";
    case "telegram_rejected":
      return "Telegram refused the message";
    case "telegram_unavailable":
      return "Telegram did not answer";
    case "no_keyring":
    case "credential_undecryptable":
      return "this install cannot read the channel’s stored secret";
    case "webhook_blocked_address":
      return "the webhook host resolves to a private address";
    case "webhook_invalid_url":
      return "the webhook URL is not accepted";
    case "webhook_unresolvable":
      return "the webhook host does not resolve";
    case "webhook_timeout":
      return "the webhook did not answer in time";
    case "webhook_unavailable":
      return "the webhook could not be reached";
    case "channel_removed":
      return "the channel was removed";
    case "channel_disabled":
      return "the channel is paused";
    case "revenue_not_allowed":
      return "this channel does not receive revenue";
    case "no_recipients":
      return "nobody opted in to email could receive it";
    case "email_failed":
      return "the mail relay did not accept it";
    case "email_not_configured":
      return "email is not set up on this install";
    case "alerts_disabled":
      return "alerts were switched off on this install";
    default:
      return error.replace(/_/g, " ");
  }
}

/**
 * The line under "Email me" when email is not reaching anybody. The api cannot
 * see the worker's mail settings, so this comes from what the last send
 * reported: on an install with no mail relay that is `email_not_configured`,
 * and the row says so instead of looking like it works.
 */
export function emailChannelWarning(channel: AlertChannel | null): string | null {
  if (channel === null || channel.last_error === null) return null;
  if (channel.last_error === "email_not_configured") {
    return "Email is not set up on this install, so nothing is sent. The operator adds a mail relay under Account → Deployment.";
  }
  return `Last delivery failed: ${deliveryErrorText(channel.last_error)}`;
}

const people = (count: number): string => `${String(count)} ${count === 1 ? "person" : "people"}`;

export function deliveryStatusText(delivery: AlertDelivery): string {
  switch (delivery.status) {
    case "delivered":
      if (delivery.channel_kind === "email" && delivery.recipients !== null) {
        const sent = delivery.recipients_delivered ?? delivery.recipients;
        // Somebody left, was demoted or opted out between queueing and sending.
        return sent < delivery.recipients
          ? `Sent to ${String(sent)} of ${people(delivery.recipients)}`
          : `Sent to ${people(sent)}`;
      }
      return "Delivered";
    case "queued": {
      // Email only: in the outbox, not yet with the mail relay.
      const total = delivery.recipients ?? 0;
      const sent = delivery.recipients_delivered ?? 0;
      return sent > 0
        ? `Queued for ${people(total)}, sent to ${String(sent)} so far`
        : `Queued for ${people(total)}`;
    }
    case "pending":
    case "sending":
      return delivery.error === null ? "Sending" : `Retrying: ${deliveryErrorText(delivery.error)}`;
    case "failed":
      return `Failed: ${deliveryErrorText(delivery.error)}`;
    case "suppressed":
      return delivery.error === "rate_limited"
        ? "Not sent: this channel’s hourly limit was reached"
        : `Not sent: ${deliveryErrorText(delivery.error)}`;
  }
}

/**
 * A webhook signing secret, generated in the browser so the server never has
 * to hand one back: 32 random bytes, base64url, prefixed so it is recognizable
 * in a password manager.
 */
export function generateSigningSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const base64 = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `whsec_${base64}`;
}
