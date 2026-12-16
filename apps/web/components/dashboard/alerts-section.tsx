"use client";

import * as React from "react";
import { ApiErrorPanel } from "@/components/dashboard/api-error";
import { relativeTime } from "@/components/dashboard/data-state";
import { ProviderMark } from "@/components/dashboard/provider-card";
import {
  SectionHeading,
  SettingsPanel,
} from "@/components/dashboard/settings-panel";
import { BellIcon, CircleDashedIcon } from "@/components/icons/hugeicons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectPrimitive,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { SkeletonBar, SkeletonReveal } from "@/components/ui/skeleton-reveal";
import { Switch } from "@/components/ui/switch";
import { useApiResource } from "@/hooks/use-api-resource";
import {
  ALERT_RULE_COPY,
  ALERT_RULE_ORDER,
  alertEventLabel,
  canManageAlerts,
  channelSummary,
  deliveryErrorText,
  deliveryStatusText,
  emailChannelWarning,
  generateSigningSecret,
  ruleSummary,
} from "@/lib/alerts";
import {
  alerts,
  LIVE_API,
  presentError,
  type AlertChannel,
  type AlertHistoryItem,
  type AlertHistoryPage,
  type AlertRule,
  type SiteAlerts,
  type SiteSummary,
} from "@/lib/api";
import { mockAlertHistory, mockSiteAlerts } from "@/lib/mock";
import { createTelegramConnect } from "@/lib/telegram-connect";
import { useAction } from "@/lib/use-api";
import { cn } from "@/lib/utils";

/**
 * Settings → Alerts (migration 0057): where a site's alerts go, which ones it
 * sends, and what was sent.
 *
 * Three panels, in the order a person sets this up: **Channels** (connect a
 * Telegram chat, opt in to email, add a signed webhook), **What to send**
 * (each kind on or off, with its options), and **History** (each alert and
 * whether every channel got it).
 *
 * Owners and admins only; a viewer sees a sentence. The revenue rule and a
 * channel's "revenue" switch are an owner's (`can_manage_revenue`), because
 * what they send is money. Every write re-reads, so fields the server owns —
 * a channel's last error, a rule's defaults — are never guessed here.
 */

const inputClass =
  "h-9 w-full min-w-0 rounded-xl border border-input bg-white px-3 text-sm outline-none transition-[box-shadow,border-color] focus-visible:border-ring focus-visible:[outline:2px_solid_var(--ring)] focus-visible:[outline-offset:-2px]";

export function AlertsSection({ site }: { site: SiteSummary }) {
  const canManage = canManageAlerts(site.role);
  const [version, setVersion] = React.useState(0);
  const reload = React.useCallback(() => setVersion((n) => n + 1), []);

  const load = React.useCallback(async (): Promise<SiteAlerts | null> => {
    void version;
    if (!canManage) return null;
    if (!LIVE_API) return mockSiteAlerts();
    return alerts.get(site.site_id);
  }, [canManage, site.site_id, version]);
  const resource = useApiResource(load);

  return (
    <>
      <SectionHeading
        description="Hear about a sale, a traffic spike or tracking that stopped, in Telegram, by email or at your own webhook."
        title="Alerts"
      />
      {!canManage ? (
        <SettingsPanel title="Alerts">
          <p className="p-5 text-sm text-muted-foreground">
            Owners and admins set up this site’s alerts.
          </p>
        </SettingsPanel>
      ) : (
        <SkeletonReveal
          ready={resource.status !== "loading"}
          skeleton={
            <div className="flex flex-col gap-3">
              <SkeletonBar className="h-32 w-full rounded-2xl" />
              <SkeletonBar className="h-64 w-full rounded-2xl" />
            </div>
          }
        >
          {resource.status === "error" ? (
            <ApiErrorPanel error={resource.error} onRetry={resource.retry} />
          ) : resource.status === "ready" && resource.data ? (
            <div className="flex flex-col gap-6">
              {resource.data.alerts_enabled ? null : (
                <SettingsPanel title="Alerts are off">
                  <p className="p-5 text-sm text-muted-foreground">
                    The operator of this install turned alerts off
                    (ALERTS_ENABLED=false). You can still set them up; nothing is
                    sent until they are turned back on.
                  </p>
                </SettingsPanel>
              )}
              <ChannelsPanel
                data={resource.data}
                onChanged={reload}
                siteId={site.site_id}
              />
              <RulesPanel
                data={resource.data}
                onChanged={reload}
                siteId={site.site_id}
              />
              <HistoryPanel siteId={site.site_id} version={version} />
            </div>
          ) : null}
        </SkeletonReveal>
      )}
    </>
  );
}

/* ------------------------------------------------------------------ */
/* Channels                                                           */
/* ------------------------------------------------------------------ */

function ChannelsPanel({
  siteId,
  data,
  onChanged,
}: {
  siteId: string;
  data: SiteAlerts;
  onChanged: () => void;
}) {
  const [adding, setAdding] = React.useState<"telegram" | "webhook" | null>(null);
  const [tested, setTested] = React.useState<string | null>(null);

  const emailOptIn = useAction(async (subscribed: boolean) => {
    if (LIVE_API) await alerts.setEmailOptIn(siteId, subscribed);
    onChanged();
  });
  const update = useAction(
    async (channelId: string, body: { enabled?: boolean; include_revenue?: boolean }) => {
      if (LIVE_API) await alerts.updateChannel(siteId, channelId, body);
      onChanged();
    }
  );
  const remove = useAction(async (channelId: string) => {
    if (LIVE_API) await alerts.deleteChannel(siteId, channelId);
    onChanged();
  });
  const test = useAction(async (channelId: string) => {
    if (LIVE_API) await alerts.testChannel(siteId, channelId);
    setTested(channelId);
    onChanged();
  });
  const error = emailOptIn.error ?? update.error ?? remove.error ?? test.error;

  const channels = data.channels.filter((channel) => channel.kind !== "email");
  const email = data.channels.find((channel) => channel.kind === "email") ?? null;
  const emailWarning = emailChannelWarning(email);

  return (
    <SettingsPanel title="Channels">
      <ul className="divide-y divide-border">
        {channels.map((channel) => (
          <ChannelRow
            canManageRevenue={data.can_manage_revenue}
            channel={channel}
            key={channel.id}
            onRemove={() => remove.run(channel.id)}
            onTest={() => test.run(channel.id)}
            onUpdate={(body) => update.run(channel.id, body)}
            tested={tested === channel.id}
          />
        ))}

        <li className="flex items-center gap-3 px-5 py-3">
          <ProviderMark>
            <BellIcon className="size-4 text-muted-foreground" />
          </ProviderMark>
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium">Email me</span>
            <span className="block text-xs text-muted-foreground">
              {data.email.recipients === 0
                ? "To your account address. Each owner and admin opts in for themselves."
                : `${String(data.email.recipients)} ${data.email.recipients === 1 ? "person gets" : "people get"} these by email. Revenue goes to owners only.`}
            </span>
            {emailWarning ? (
              <span className="block text-xs text-destructive-foreground">{emailWarning}</span>
            ) : null}
          </span>
          {email && data.email.subscribed ? (
            <Button
              onClick={() => test.run(email.id)}
              size="xs"
              variant="ghost"
            >
              {tested === email.id ? "Test queued" : "Send test"}
            </Button>
          ) : null}
          <Switch
            aria-label="Email me alerts for this site"
            checked={data.email.subscribed}
            disabled={emailOptIn.busy || !data.available.email}
            onCheckedChange={(checked) => emailOptIn.run(checked)}
          />
        </li>

        <li className="flex items-center gap-3 px-5 py-3">
          <ProviderMark alt="" src="/images/telegram.avif" />
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium">Telegram</span>
            <span className="block text-xs text-muted-foreground">
              {data.available.telegram
                ? "A private chat or a group, through this install’s bot."
                : "The operator adds a bot under Account → Deployment first."}
            </span>
          </span>
          {data.available.telegram ? (
            <Button
              onClick={() => setAdding(adding === "telegram" ? null : "telegram")}
              size="sm"
              variant="secondary"
            >
              Connect
            </Button>
          ) : (
            <Badge size="sm" variant="secondary">
              Not set up
            </Badge>
          )}
        </li>
        {adding === "telegram" ? (
          <li className="px-5 py-4">
            <TelegramConnect
              onConnected={() => {
                setAdding(null);
                onChanged();
              }}
              siteId={siteId}
            />
          </li>
        ) : null}

        <li className="flex items-center gap-3 px-5 py-3">
          <ProviderMark>
            <span className="font-mono text-[10px] font-semibold text-muted-foreground">{"{ }"}</span>
          </ProviderMark>
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium">Webhook</span>
            <span className="block text-xs text-muted-foreground">
              {data.available.webhook
                ? "Signed JSON to your own endpoint: n8n, Zapier, Discord bridges, your code."
                : "Needs OA_CREDENTIAL_KEYRING on this install."}
            </span>
          </span>
          {data.available.webhook ? (
            <Button
              onClick={() => setAdding(adding === "webhook" ? null : "webhook")}
              size="sm"
              variant="secondary"
            >
              Add
            </Button>
          ) : null}
        </li>
        {adding === "webhook" ? (
          <li className="px-5 py-4">
            <WebhookForm
              canManageRevenue={data.can_manage_revenue}
              onAdded={() => {
                setAdding(null);
                onChanged();
              }}
              siteId={siteId}
            />
          </li>
        ) : null}

        <li className="flex items-center gap-3 px-5 py-3">
          <ProviderMark alt="" inset src="/images/slack.avif" />
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium">Slack</span>
            <span className="block text-xs text-muted-foreground">
              Until then, a Slack incoming webhook works behind a small bridge.
            </span>
          </span>
          <Badge icon={<CircleDashedIcon />} size="sm" variant="secondary">
            Coming soon
          </Badge>
        </li>
      </ul>
      {error ? (
        <p className="px-5 pb-4 text-xs text-destructive-foreground">
          {error.title}. {error.body}
        </p>
      ) : null}
    </SettingsPanel>
  );
}

function ChannelRow({
  channel,
  canManageRevenue,
  tested,
  onUpdate,
  onRemove,
  onTest,
}: {
  channel: AlertChannel;
  canManageRevenue: boolean;
  tested: boolean;
  onUpdate: (body: { enabled?: boolean; include_revenue?: boolean }) => void;
  onRemove: () => void;
  onTest: () => void;
}) {
  const last = relativeTime(channel.last_delivered_at);
  const status = channel.last_error
    ? `Last delivery failed: ${deliveryErrorText(channel.last_error)}`
    : last
      ? `Last alert ${last}`
      : "Nothing sent yet";
  return (
    <li className="flex flex-col gap-2 px-5 py-3 sm:flex-row sm:items-center sm:gap-3">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        {channel.kind === "telegram" ? (
          <ProviderMark alt="" src="/images/telegram.avif" />
        ) : (
          <ProviderMark>
            <span className="font-mono text-[10px] font-semibold text-muted-foreground">{"{ }"}</span>
          </ProviderMark>
        )}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{channelSummary(channel)}</span>
          <span
            className={cn(
              "block truncate text-xs",
              channel.last_error ? "text-destructive-foreground" : "text-muted-foreground"
            )}
          >
            {channel.enabled ? status : "Paused"}
          </span>
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          Revenue
          <Switch
            aria-label="Send revenue alerts to this channel"
            checked={channel.include_revenue}
            disabled={!canManageRevenue}
            onCheckedChange={(checked) => onUpdate({ include_revenue: checked })}
          />
        </label>
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          On
          <Switch
            aria-label="Channel on"
            checked={channel.enabled}
            onCheckedChange={(checked) => onUpdate({ enabled: checked })}
          />
        </label>
        <Button onClick={onTest} size="xs" variant="ghost">
          {tested ? "Test queued" : "Send test"}
        </Button>
        <Button onClick={onRemove} size="xs" variant="ghost">
          Remove
        </Button>
      </div>
    </li>
  );
}

function TelegramConnect({
  siteId,
  onConnected,
}: {
  siteId: string;
  onConnected: () => void;
}) {
  // One controller per open block. It, not an effect, owns the sequence:
  // mint one link, poll it, stop. `start()` mints at most once however often
  // the effect below runs (see `createTelegramConnect`).
  const [connect] = React.useState(() =>
    createTelegramConnect({
      create: async () => {
        if (!LIVE_API) {
          return {
            id: "mock",
            url: "https://t.me/openanalytics_alerts_bot?start=mock",
            group_url: "https://t.me/openanalytics_alerts_bot?startgroup=mock",
            bot_username: "openanalytics_alerts_bot",
            expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
          };
        }
        return await alerts.createTelegramLink(siteId, {});
      },
      // The mock has no worker to see `/start`: it stays pending until it expires.
      poll: async (linkId) =>
        LIVE_API ? await alerts.telegramLink(siteId, linkId) : { status: "pending" as const },
      onConnected: () => undefined,
    })
  );
  // The parent passes a new function on every render. The controller is
  // handed the latest one; the connect flow does not restart because of it.
  React.useEffect(() => {
    connect.setOnConnected(onConnected);
  }, [connect, onConnected]);
  React.useEffect(() => {
    connect.start();
    return () => connect.dispose();
  }, [connect]);
  const state = React.useSyncExternalStore(
    connect.subscribe,
    connect.getState,
    connect.getState
  );

  if (state.phase === "error") {
    const error = presentError(state.error);
    return (
      <div className="flex flex-wrap items-center gap-3 text-xs">
        <span className="text-destructive-foreground">
          {error.title}. {error.body}
        </span>
        <Button onClick={() => connect.renew()} size="sm" variant="secondary">
          Try again
        </Button>
      </div>
    );
  }
  if (state.phase === "creating") return <SkeletonBar className="h-20 w-full rounded-xl" />;
  const link = state.link;
  if (state.phase === "expired") {
    return (
      <div className="flex items-center gap-3 text-sm">
        <span className="text-muted-foreground">That link expired.</span>
        <Button onClick={() => connect.renew()} size="sm" variant="secondary">
          New link
        </Button>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm">
        Open the link and press <strong>Start</strong>. For a group, pick the group
        to add <code className="font-mono">@{link.bot_username}</code> to.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button render={<a href={link.url} rel="noreferrer" target="_blank" />} size="sm">
          Open in Telegram
        </Button>
        <Button
          render={<a href={link.group_url} rel="noreferrer" target="_blank" />}
          size="sm"
          variant="secondary"
        >
          Add to a group
        </Button>
        <CopyButton label="Copy the link" text={link.url} />
      </div>
      <p className="text-xs leading-5 text-muted-foreground">
        Waiting for Telegram… The link works once and expires in 15 minutes.
        Revenue alerts reach a new chat only after an owner turns its Revenue
        switch on.
      </p>
    </div>
  );
}

function WebhookForm({
  siteId,
  canManageRevenue,
  onAdded,
}: {
  siteId: string;
  canManageRevenue: boolean;
  onAdded: () => void;
}) {
  const [url, setUrl] = React.useState("");
  const [secret, setSecret] = React.useState(() => generateSigningSecret());
  const [includeRevenue, setIncludeRevenue] = React.useState(false);
  const add = useAction(async () => {
    if (LIVE_API) {
      await alerts.createChannel(siteId, {
        kind: "webhook",
        url: url.trim(),
        signing_secret: secret,
        include_revenue: canManageRevenue && includeRevenue,
      });
    }
    onAdded();
  });
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        add.run();
      }}
    >
      <label className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-muted-foreground">URL</span>
        <input
          autoComplete="off"
          className={inputClass}
          onChange={(event) => setUrl(event.target.value)}
          placeholder="https://hooks.example.com/openanalytics"
          spellCheck={false}
          type="url"
          value={url}
        />
      </label>
      <label className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-muted-foreground">
          Signing secret — copy it now; it is never shown again
        </span>
        <div className="flex items-center gap-2">
          <input
            autoComplete="off"
            className={cn(inputClass, "font-mono text-xs")}
            onChange={(event) => setSecret(event.target.value)}
            spellCheck={false}
            value={secret}
          />
          <CopyButton label="Copy the signing secret" text={secret} />
          <Button onClick={() => setSecret(generateSigningSecret())} size="sm" type="button" variant="ghost">
            New
          </Button>
        </div>
      </label>
      {canManageRevenue ? (
        <label className="flex items-center gap-2 text-sm">
          <input
            checked={includeRevenue}
            onChange={(event) => setIncludeRevenue(event.target.checked)}
            type="checkbox"
          />
          Send revenue alerts here too
        </label>
      ) : null}
      <p className="text-xs leading-5 text-muted-foreground">
        Each alert is a JSON POST with{" "}
        <code className="font-mono">X-OpenAnalytics-Signature: t=…,v1=…</code>, an
        HMAC-SHA256 of <code className="font-mono">{"<t>.<body>"}</code> with this
        secret. See Docs → Alerts for checking it.
      </p>
      <div className="flex items-center gap-2">
        <Button loading={add.busy} size="sm" type="submit">
          Add webhook
        </Button>
        {add.error ? (
          <span className="text-xs text-destructive-foreground">
            {add.error.title}. {add.error.body}
          </span>
        ) : null}
      </div>
    </form>
  );
}

/* ------------------------------------------------------------------ */
/* Rules                                                              */
/* ------------------------------------------------------------------ */

function RulesPanel({
  siteId,
  data,
  onChanged,
}: {
  siteId: string;
  data: SiteAlerts;
  onChanged: () => void;
}) {
  const [open, setOpen] = React.useState<string | null>(null);
  const save = useAction(
    async (
      rule: AlertRule,
      body: { enabled: boolean; settings: Record<string, unknown>; channel_ids: string[] | null }
    ) => {
      if (LIVE_API) await alerts.saveRule(siteId, rule.kind, body);
      setOpen(null);
      onChanged();
    }
  );
  const byKind = new Map(data.rules.map((rule) => [rule.kind, rule]));

  return (
    <SettingsPanel title="What to send">
      <ul className="divide-y divide-border">
        {ALERT_RULE_ORDER.map((kind) => {
          const rule = byKind.get(kind);
          if (!rule) return null;
          const locked = kind === "revenue" && !data.can_manage_revenue;
          const needsEvents =
            kind === "goal" &&
            !(Array.isArray((rule.settings as Record<string, unknown>)["events"]) &&
              ((rule.settings as Record<string, unknown>)["events"] as unknown[]).length > 0);
          return (
            <li className="flex flex-col gap-3 px-5 py-3" key={kind}>
              <div className="flex items-start gap-3">
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium">{ALERT_RULE_COPY[kind].title}</span>
                  <span className="block text-xs text-muted-foreground">
                    {open === kind ? ALERT_RULE_COPY[kind].description : ruleSummary(rule)}
                  </span>
                </span>
                {locked ? null : (
                  <Button
                    onClick={() => setOpen(open === kind ? null : kind)}
                    size="xs"
                    variant="ghost"
                  >
                    {open === kind ? "Close" : "Options"}
                  </Button>
                )}
                <Switch
                  aria-label={`${ALERT_RULE_COPY[kind].title} on`}
                  checked={rule.enabled}
                  disabled={locked || save.busy || (needsEvents && !rule.enabled)}
                  onCheckedChange={(checked) =>
                    save.run(rule, {
                      enabled: checked,
                      settings: rule.settings as Record<string, unknown>,
                      channel_ids: rule.channel_ids === null ? null : [...rule.channel_ids],
                    })
                  }
                />
              </div>
              {open === kind ? (
                <RuleEditor
                  busy={save.busy}
                  channels={data.channels}
                  onSave={(settings, channelIds) =>
                    save.run(rule, {
                      enabled: kind === "goal" ? true : rule.enabled,
                      settings,
                      channel_ids: channelIds,
                    })
                  }
                  rule={rule}
                />
              ) : null}
            </li>
          );
        })}
      </ul>
      {save.error ? (
        <p className="px-5 pb-4 text-xs text-destructive-foreground">
          {save.error.title}. {save.error.body}
        </p>
      ) : null}
    </SettingsPanel>
  );
}

function Check({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex items-center gap-2 text-sm">
      <input checked={checked} onChange={(event) => onChange(event.target.checked)} type="checkbox" />
      {label}
    </label>
  );
}

const SENSITIVITY_ITEMS = [
  { value: "low", label: "Low — 3× or a third" },
  { value: "medium", label: "Medium — 2× or half" },
  { value: "high", label: "High — 1.5× or 60%" },
];

const HOUR_ITEMS = Array.from({ length: 24 }, (_, hour) => ({
  value: hour,
  label: `${String(hour).padStart(2, "0")}:00`,
}));

/** A rule's house select, as tall as the number fields in the same rows. */
const ruleSelectClass = "min-h-9 w-auto cursor-pointer bg-white sm:min-h-9";

export function RuleEditor({
  rule,
  channels,
  busy,
  onSave,
}: {
  rule: AlertRule;
  channels: readonly AlertChannel[];
  busy: boolean;
  onSave: (settings: Record<string, unknown>, channelIds: string[] | null) => void;
}) {
  const [settings, setSettings] = React.useState<Record<string, unknown>>({
    ...(rule.settings as Record<string, unknown>),
  });
  const [chosen, setChosen] = React.useState<string[] | null>(
    rule.channel_ids === null ? null : [...rule.channel_ids]
  );
  const [eventsText, setEventsText] = React.useState(
    Array.isArray(settings["events"]) ? (settings["events"] as string[]).join(", ") : ""
  );
  const hourZoneId = React.useId();
  const set = (key: string, value: unknown) => setSettings((prev) => ({ ...prev, [key]: value }));
  const bool = (key: string) => settings[key] === true;
  const num = (key: string, fallback: number) =>
    typeof settings[key] === "number" ? (settings[key] as number) : fallback;

  const submit = () => {
    const next = { ...settings };
    if (rule.kind === "goal") {
      next["events"] = eventsText
        .split(",")
        .map((name) => name.trim())
        .filter((name) => name !== "");
    }
    onSave(next, chosen);
  };

  return (
    <div className="flex flex-col gap-4 rounded-xl bg-muted/40 p-4">
      {rule.kind === "revenue" ? (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <Check checked={bool("sales")} label="New sales" onChange={(v) => set("sales", v)} />
          <Check
            checked={bool("new_subscriptions")}
            label="New subscriptions"
            onChange={(v) => set("new_subscriptions", v)}
          />
          <Check checked={bool("trials")} label="New trials" onChange={(v) => set("trials", v)} />
          <Check checked={bool("cancellations")} label="Cancellations" onChange={(v) => set("cancellations", v)} />
          <Check checked={bool("renewals")} label="Renewals" onChange={(v) => set("renewals", v)} />
          <Check checked={bool("plan_changes")} label="Plan changes" onChange={(v) => set("plan_changes", v)} />
        </div>
      ) : null}
      {rule.kind === "tracking_stopped" ? (
        <label className="flex items-center gap-2 text-sm">
          Alert after
          <input
            className={cn(inputClass, "w-20")}
            max={168}
            min={1}
            onChange={(event) => set("hours", Number(event.target.value))}
            type="number"
            value={num("hours", 6)}
          />
          hours without an event
        </label>
      ) : null}
      {rule.kind === "traffic_anomaly" ? (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap gap-4">
            <Check checked={bool("spikes")} label="Spikes" onChange={(v) => set("spikes", v)} />
            <Check checked={bool("drops")} label="Drops" onChange={(v) => set("drops", v)} />
          </div>
          <Select<string>
            items={SENSITIVITY_ITEMS}
            onValueChange={(next) => {
              if (next !== null) set("sensitivity", next);
            }}
            value={String(settings["sensitivity"] ?? "medium")}
          >
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <SelectPrimitive.Label>Sensitivity</SelectPrimitive.Label>
              <SelectTrigger className={ruleSelectClass}>
                <SelectValue />
              </SelectTrigger>
            </div>
            <SelectPopup>
              {SENSITIVITY_ITEMS.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <label className="flex flex-wrap items-center gap-2 text-sm">
            Only from
            <input
              className={cn(inputClass, "w-24")}
              min={1}
              onChange={(event) => set("min_visitors", Number(event.target.value))}
              type="number"
              value={num("min_visitors", 20)}
            />
            visitors an hour
          </label>
        </div>
      ) : null}
      {rule.kind === "goal" ? (
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">
              Events, comma-separated — custom events, conversions or oa: events, as sent
            </span>
            <input
              className={inputClass}
              onChange={(event) => setEventsText(event.target.value)}
              placeholder="signup, purchase_started, oa:outbound_link"
              spellCheck={false}
              value={eventsText}
            />
          </label>
          <div className="flex flex-col gap-2 text-sm">
            <label className="flex items-center gap-2">
              <input
                checked={settings["mode"] !== "daily_count"}
                name={`goal-mode-${rule.kind}`}
                onChange={() => set("mode", "each")}
                type="radio"
              />
              As they happen (batched each minute)
            </label>
            <label className="flex flex-wrap items-center gap-2">
              <input
                checked={settings["mode"] === "daily_count"}
                name={`goal-mode-${rule.kind}`}
                onChange={() => set("mode", "daily_count")}
                type="radio"
              />
              Once a day reaches
              <input
                className={cn(inputClass, "w-24")}
                min={1}
                onChange={(event) => set("daily_threshold", Number(event.target.value))}
                type="number"
                value={num("daily_threshold", 10)}
              />
            </label>
          </div>
        </div>
      ) : null}
      {rule.kind === "summary" ? (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap gap-4">
            <Check checked={bool("daily")} label="Daily" onChange={(v) => set("daily", v)} />
            <Check checked={bool("weekly")} label="Weekly (Mondays)" onChange={(v) => set("weekly", v)} />
          </div>
          <Select<number>
            items={HOUR_ITEMS}
            onValueChange={(next) => {
              if (next !== null) set("hour", next);
            }}
            value={num("hour", 8)}
          >
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <SelectPrimitive.Label>At</SelectPrimitive.Label>
              <SelectTrigger
                aria-describedby={hourZoneId}
                className={cn(ruleSelectClass, "min-w-24")}
              >
                <SelectValue />
              </SelectTrigger>
              <span id={hourZoneId}>in the site’s reporting timezone</span>
            </div>
            <SelectPopup
              alignItemWithTrigger={false}
              className="max-h-[min(20rem,var(--available-height))]"
            >
              {HOUR_ITEMS.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      ) : null}

      {channels.length > 0 ? (
        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium text-muted-foreground">Send to</span>
          <Check
            checked={chosen === null}
            label="Every channel"
            onChange={(all) => setChosen(all ? null : channels.map((c) => c.id))}
          />
          {chosen !== null
            ? channels.map((channel) => (
                <Check
                  checked={chosen.includes(channel.id)}
                  key={channel.id}
                  label={channelSummary(channel)}
                  onChange={(on) =>
                    setChosen((prev) =>
                      on ? [...(prev ?? []), channel.id] : (prev ?? []).filter((id) => id !== channel.id)
                    )
                  }
                />
              ))
            : null}
        </div>
      ) : null}

      <div>
        <Button loading={busy} onClick={submit} size="sm">
          Save
        </Button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* History                                                            */
/* ------------------------------------------------------------------ */

function HistoryPanel({
  siteId,
  version,
}: {
  siteId: string;
  version: number;
}) {
  const [refresh, setRefresh] = React.useState(0);

  const load = React.useCallback(async () => {
    void version;
    void refresh;
    if (!LIVE_API) return mockAlertHistory();
    return alerts.history(siteId);
  }, [siteId, version, refresh]);
  const first = useApiResource(load);
  const firstPage = first.status === "ready" ? first.data : null;

  // Older pages belong to the first page they were paged from: a re-read of
  // the first page starts the list over, derived rather than reset in an
  // effect.
  const [older, setOlder] = React.useState<{
    base: AlertHistoryPage | null;
    items: AlertHistoryItem[];
    cursor: string | null;
  }>({ base: null, items: [], cursor: null });
  const current =
    older.base === firstPage && firstPage !== null
      ? older
      : { base: firstPage, items: [], cursor: firstPage?.next_cursor ?? null };

  const more = useAction(async () => {
    if (current.cursor === null || !LIVE_API) return;
    const page = await alerts.history(siteId, current.cursor);
    setOlder({
      base: firstPage,
      items: [...current.items, ...page.items],
      cursor: page.next_cursor,
    });
  });

  const items = firstPage ? [...firstPage.items, ...current.items] : [];
  const cursor = current.cursor;

  return (
    <SettingsPanel
      action={
        <Button onClick={() => setRefresh((n) => n + 1)} size="xs" variant="ghost">
          Refresh
        </Button>
      }
      title="History"
    >
      <SkeletonReveal
        ready={first.status !== "loading"}
        skeleton={<SkeletonBar className="m-5 h-24 rounded-xl" />}
      >
        {first.status === "error" ? (
          <ApiErrorPanel error={first.error} onRetry={first.retry} />
        ) : items.length === 0 ? (
          <p className="p-5 text-sm text-muted-foreground">
            Nothing sent yet. Send a test from a channel to see one here. Kept for 90 days.
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {items.map((item) => (
              <li className="flex flex-col gap-1 px-5 py-3" key={item.id}>
                <div className="flex items-baseline gap-2">
                  <span className="text-xs font-medium text-muted-foreground">
                    {alertEventLabel(item.event)}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-sm">{item.title}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {relativeTime(item.occurred_at)}
                  </span>
                </div>
                <ul className="flex flex-col gap-0.5">
                  {item.deliveries.length === 0 ? (
                    <li className="text-xs text-muted-foreground">No channel was chosen for it.</li>
                  ) : (
                    item.deliveries.map((delivery) => (
                      <li
                        className={cn(
                          "text-xs",
                          delivery.status === "failed"
                            ? "text-destructive-foreground"
                            : "text-muted-foreground"
                        )}
                        key={delivery.id}
                      >
                        {delivery.channel_label}: {deliveryStatusText(delivery)}
                      </li>
                    ))
                  )}
                </ul>
              </li>
            ))}
          </ul>
        )}
        {cursor !== null ? (
          <div className="px-5 pb-4">
            <Button loading={more.busy} onClick={() => more.run()} size="xs" variant="ghost">
              Older alerts
            </Button>
          </div>
        ) : null}
      </SkeletonReveal>
    </SettingsPanel>
  );
}
