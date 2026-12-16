import { describe, expect, it } from "vitest";

import {
  ALERT_RULE_ORDER,
  alertEventLabel,
  canManageAlerts,
  channelSummary,
  deliveryStatusText,
  emailChannelWarning,
  generateSigningSecret,
  ruleSummary,
} from "./alerts";

describe("who may manage alerts", () => {
  it("is an owner or an admin", () => {
    expect(canManageAlerts("owner")).toBe(true);
    expect(canManageAlerts("admin")).toBe(true);
    expect(canManageAlerts("viewer")).toBe(false);
  });
});

describe("rule summaries", () => {
  it("lists every kind once, revenue first", () => {
    expect(ALERT_RULE_ORDER).toEqual([
      "revenue",
      "tracking_stopped",
      "traffic_anomaly",
      "goal",
      "summary",
    ]);
  });

  it("says what each rule will send in a line", () => {
    expect(
      ruleSummary({
        kind: "revenue",
        enabled: true,
        settings: {
          sales: true,
          new_subscriptions: true,
          trials: false,
          renewals: false,
          plan_changes: false,
          cancellations: true,
        },
        channel_ids: null,
        updated_at: null,
      })
    ).toBe("New sales, new subscriptions and cancellations");
    expect(
      ruleSummary({
        kind: "tracking_stopped",
        enabled: true,
        settings: { hours: 6 },
        channel_ids: null,
        updated_at: null,
      })
    ).toBe("After 6 hours without an event");
    expect(
      ruleSummary({
        kind: "goal",
        enabled: false,
        settings: { events: [], mode: "each", daily_threshold: 10 },
        channel_ids: null,
        updated_at: null,
      })
    ).toBe("Pick the events to watch");
    expect(
      ruleSummary({
        kind: "goal",
        enabled: true,
        settings: { events: ["signup", "oa:outbound_link"], mode: "daily_count", daily_threshold: 25 },
        channel_ids: null,
        updated_at: null,
      })
    ).toBe("signup, oa:outbound_link — once a day reaches 25");
    expect(
      ruleSummary({
        kind: "summary",
        enabled: true,
        settings: { daily: false, weekly: true, hour: 8 },
        channel_ids: null,
        updated_at: null,
      })
    ).toBe("Weekly, Monday at 08:00");
  });
});

describe("channels and deliveries", () => {
  it("names a channel by what it is and where", () => {
    expect(
      channelSummary({
        id: "c",
        kind: "telegram",
        label: "Growth",
        enabled: true,
        include_revenue: false,
        detail: { chat_type: "supergroup" },
        last_delivered_at: null,
        last_error: null,
        created_at: "2026-12-16T00:00:00Z",
      })
    ).toBe("Telegram group · Growth");
    expect(
      channelSummary({
        id: "w",
        kind: "webhook",
        label: "hooks.example.com",
        enabled: true,
        include_revenue: false,
        detail: { host: "hooks.example.com" },
        last_delivered_at: null,
        last_error: null,
        created_at: "2026-12-16T00:00:00Z",
      })
    ).toBe("Webhook · hooks.example.com");
  });

  it("turns a delivery into a sentence, with the error category explained", () => {
    const base = {
      id: "d",
      channel_id: "c",
      channel_kind: "telegram" as const,
      channel_label: "Growth",
      attempts: 1,
      error: null,
      recipients: null,
      recipients_delivered: null,
      delivered_at: null,
    };
    expect(deliveryStatusText({ ...base, status: "delivered" })).toBe("Delivered");
    // Email says what happened to it, in the three states it can be in: in the
    // outbox, partly sent, and sent — "queued" is no longer called delivered.
    const email = { ...base, channel_kind: "email" as const, recipients: 2 };
    expect(deliveryStatusText({ ...email, status: "queued", recipients_delivered: 0 })).toBe(
      "Queued for 2 people"
    );
    expect(deliveryStatusText({ ...email, status: "queued", recipients_delivered: 1 })).toBe(
      "Queued for 2 people, sent to 1 so far"
    );
    expect(deliveryStatusText({ ...email, status: "delivered", recipients_delivered: 2 })).toBe(
      "Sent to 2 people"
    );
    // One of the two was demoted before the relay took it.
    expect(deliveryStatusText({ ...email, status: "delivered", recipients_delivered: 1 })).toBe(
      "Sent to 1 of 2 people"
    );
    expect(
      deliveryStatusText({ ...email, status: "suppressed", error: "no_recipients" })
    ).toBe("Not sent: nobody opted in to email could receive it");
    expect(deliveryStatusText({ ...base, status: "pending", error: "rate_limited" })).toBe(
      "Retrying: Telegram asked us to slow down"
    );
    expect(deliveryStatusText({ ...base, status: "failed", error: "chat_unavailable" })).toBe(
      "Failed: the bot was removed from the chat, or blocked"
    );
    expect(deliveryStatusText({ ...base, status: "suppressed", error: "rate_limited" })).toBe(
      "Not sent: this channel’s hourly limit was reached"
    );
    expect(deliveryStatusText({ ...base, status: "failed", error: "webhook_500" })).toBe(
      "Failed: the webhook answered 500"
    );
    // Email that went nowhere is never called sent.
    expect(
      deliveryStatusText({ ...email, status: "failed", error: "email_not_configured" })
    ).toBe("Failed: email is not set up on this install");
    expect(
      deliveryStatusText({ ...email, status: "suppressed", error: "alerts_disabled" })
    ).toBe("Not sent: alerts were switched off on this install");
  });

  it("warns on the email row when this install cannot send email", () => {
    const channel = {
      id: "c",
      kind: "email" as const,
      label: "Email",
      enabled: true,
      include_revenue: false,
      detail: {},
      last_delivered_at: null,
      last_error: null as string | null,
      created_at: "2026-12-01T00:00:00.000Z",
    };
    expect(emailChannelWarning(null)).toBeNull();
    expect(emailChannelWarning(channel)).toBeNull();
    expect(emailChannelWarning({ ...channel, last_error: "email_not_configured" })).toBe(
      "Email is not set up on this install, so nothing is sent. The operator adds a mail relay under Account → Deployment."
    );
    expect(emailChannelWarning({ ...channel, last_error: "email_failed" })).toBe(
      "Last delivery failed: the mail relay did not accept it"
    );
  });

  it("labels every event", () => {
    expect(alertEventLabel("traffic_spike")).toBe("Traffic spike");
    expect(alertEventLabel("summary_weekly")).toBe("Weekly summary");
  });

  it("generates a signing secret long enough to be accepted", () => {
    const secret = generateSigningSecret();
    expect(secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(generateSigningSecret()).not.toBe(secret);
  });
});
