"use client";

import { familyLabel } from "@/lib/tech-label";
import {
  ArrowLeft01Icon,
  CoinsDollarIcon,
  Login01Icon,
  Target01Icon,
  UserCheck01Icon,
} from "hugeicons-react";
import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import * as React from "react";
import { anonName } from "@/components/dashboard/anon-identity";
import {
  BrowserIcon,
  DeviceGlyph,
  FlagIcon,
  MarkCircle,
  OSIcon,
} from "@/components/dashboard/tech-icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SkeletonBar } from "@/components/ui/skeleton-reveal";
import { UserAvatar } from "@/components/ui/user-avatar";
import {
  getVisitorProfile,
  resolveSiteSlugCached,
  type VisitorPayment,
  type VisitorProfile,
  type VisitorProfileSession,
  type VisitorSubscription,
  type VisitorTimelineEntry,
} from "@/lib/api";
import { formatMoney } from "@/lib/currencies";
import { personLabel } from "@/lib/customer-emails";
import { useApi } from "@/lib/use-api";
import { cn } from "@/lib/utils";
import {
  MOCK_VISITOR_PROFILE,
  acquisitionLabel,
  idKindNote,
  identityContextFrom,
  mergeTimeline,
  profileHref,
  sessionSummary,
  timelineEntries,
} from "@/lib/visitor-profile";

/**
 * One visitor's profile: who, from where, every session with its pages and
 * events, the goals they reached, and — for an owner — what they paid.
 *
 * Money renders from what the wire sent: the server sends `revenue`,
 * `payments` and `subscriptions` to an owner only and leaves them absent for
 * anyone else, so a non-owner's profile has no money-shaped holes to explain.
 * An absent `revenue` beside present `payments` is an owner whose payments
 * did not convert to the reporting currency — said in words, never as `0`.
 */

const DAY_CHOICES = [7, 30, 90, "all"] as const;

const DATE = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
  year: "numeric",
});
const DATE_TIME = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});
const TIME = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

const PILL =
  "cursor-pointer rounded-full px-3 py-1 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring";

function Section({
  title,
  aside,
  children,
}: {
  title: string;
  aside?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2 rounded-3xl border border-border bg-card p-4 sm:p-5">
      <div className="flex items-center gap-2">
        <h2 className="text-sm font-medium tracking-tight">{title}</h2>
        {aside ? <div className="ml-auto">{aside}</div> : null}
      </div>
      {children}
    </section>
  );
}

function Stat({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="truncate text-sm font-medium tabular-nums">{value}</span>
    </div>
  );
}

export function VisitorProfileView() {
  const params = useParams<{ site: string; visitor: string }>();
  const slug = params.site ? decodeURIComponent(params.site) : "";
  const visitor = params.visitor ? decodeURIComponent(params.visitor) : "";
  // Opened from a user ID or email search: follow that user, even on a shared ID.
  const search = useSearchParams();
  const context = identityContextFrom(search.get("context"));
  const [days, setDays] = React.useState<number | "all">(
    () => DAY_CHOICES.find((choice) => String(choice) === search.get("days")) ?? "all"
  );

  const profile = useApi(
    () =>
      resolveSiteSlugCached(slug).then((found) =>
        getVisitorProfile(found.site_id, {
          hash: visitor,
          ...(days === "all" ? {} : { days }),
          ...(context === undefined ? {} : { context }),
        })
      ),
    () => ({ ...MOCK_VISITOR_PROFILE, visitor }),
    `${slug}#${visitor}#${days}#${context ?? ""}`
  );

  const back = (
    <Link
      className="inline-flex items-center gap-1 text-sm text-muted-foreground transition-colors hover:text-foreground"
      href={`/dashboard/${encodeURIComponent(slug)}/visitors`}
    >
      <ArrowLeft01Icon className="size-4" />
      Visitors
    </Link>
  );

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
      <div className="flex items-center gap-2">
        {back}
        <div className="ml-auto flex rounded-full bg-secondary p-0.5">
          {DAY_CHOICES.map((choice) => (
            <button
              aria-pressed={days === choice}
              className={cn(
                PILL,
                days === choice
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              )}
              key={choice}
              onClick={() => setDays(choice)}
              type="button"
            >
              {choice === "all" ? "All time" : `${choice}d`}
            </button>
          ))}
        </div>
      </div>

      {profile.phase === "error" ? (
        <div className="flex flex-col items-center gap-2 py-16 text-center">
          <p className="text-sm font-medium">{profile.error.title}</p>
          <p className="max-w-sm text-sm text-muted-foreground">{profile.error.body}</p>
          {profile.error.retryable ? (
            <Button onClick={profile.reload} size="sm" variant="secondary">
              Try again
            </Button>
          ) : null}
        </div>
      ) : profile.phase === "loading" ? (
        <div aria-busy="true" className="flex flex-col items-center gap-3 py-10">
          <SkeletonBar className="size-16 rounded-full" />
          <SkeletonBar className="h-5 w-40" />
          <SkeletonBar className="h-3 w-64 max-w-full" />
        </div>
      ) : (
        <ProfileBody
          days={days}
          openedForUser={context !== undefined}
          key={JSON.stringify([slug, visitor, context, days])}
          initial={profile.data}
          loadOlder={async (timeline_cursor) => {
            const site = await resolveSiteSlugCached(slug);
            return getVisitorProfile(site.site_id, {
              hash: visitor,
              timeline_cursor,
              ...(days === "all" ? {} : { days }),
              ...(context === undefined ? {} : { context }),
            });
          }}
          slug={slug}
        />
      )}
    </div>
  );
}

function ProfileBody({
  initial,
  loadOlder,
  slug,
  days,
  openedForUser,
}: {
  initial: VisitorProfile;
  loadOlder: (cursor: string) => Promise<VisitorProfile>;
  slug: string;
  days: number | "all";
  /** Opened from a user ID or email search, with that row's identity context. */
  openedForUser: boolean;
}) {
  const [profile, setProfile] = React.useState(initial);
  const [loading, setLoading] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  const more = async () => {
    if (loading || !profile.next_timeline_cursor) return;
    setLoading(true);
    setFailed(false);
    try {
      const older = await loadOlder(profile.next_timeline_cursor);
      setProfile(mergeTimeline(profile, older));
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  };
  const { identity, activity, acquisition } = profile;
  const kind = identity.is_account ? "account" : identity.id_kind;
  const dailyOnly = kind === "daily" && identity.linked_visitors.length === 0;
  const countryNames = React.useMemo(
    () => new Intl.DisplayNames(["en"], { type: "region" }),
    []
  );
  const country = identity.country === "" ? "" : safeRegion(countryNames, identity.country);

  return (
    <>
      <div className="flex flex-col items-center gap-3 py-4 text-center">
        <UserAvatar seed={profile.visitor} size={64} />
        <div className="flex flex-col items-center gap-1">
          {/* The address, for a caller the server sent one to: an owner or
              admin of a site with customer emails on. The generated name
              then moves down a line, so the two lists still read alike. */}
          <h1 className="max-w-full truncate text-xl font-medium tracking-tight">
            {personLabel(identity.email, anonName(profile.visitor))}
          </h1>
          {identity.email ? (
            <p className="text-xs text-muted-foreground">{anonName(profile.visitor)}</p>
          ) : null}
          <p className="max-w-full truncate font-mono text-xs text-muted-foreground">
            {profile.visitor}
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-1.5">
          {identity.identified ? (
            <Badge icon={<UserCheck01Icon />} size="sm" variant="success">
              Signed in
            </Badge>
          ) : (
            <Badge size="sm" variant="secondary">
              Anonymous
            </Badge>
          )}
          <Badge size="sm" variant="outline">
            {kind === "account" ? "Account" : kind === "stable" ? "Cookie ID" : "Cookieless ID"}
          </Badge>
          {profile.revenue ? (
            <Badge icon={<CoinsDollarIcon />} size="sm" variant="success">
              {formatMoney(profile.revenue.amount_minor, profile.revenue.currency)} lifetime
            </Badge>
          ) : null}
        </div>
        <p className="max-w-md text-xs leading-5 text-muted-foreground">
          {idKindNote(kind, identity.linked_visitors.length)}
        </p>
        {identity.ambiguous ? (
          <p className="max-w-md text-xs leading-5 text-muted-foreground">
            {!openedForUser
              ? "More than one of your users signed in on this visitor ID — a shared device, or visitors behind one network. Its activity may be several people's, so it is not linked to any of them."
              : "More than one of your users signed in on this visitor ID. Shown for the user you searched for; its activity may include other people's."}
          </p>
        ) : null}
      </div>

      {!profile.found ? (
        <div className="flex flex-col items-center gap-2 py-10 text-center">
          <p className="text-sm font-medium">
            {days === "all" ? "No activity found" : `Nothing in the last ${days} days`}
          </p>
          <p className="max-w-sm text-sm leading-6 text-muted-foreground">
            {kind === "account"
              ? "This account has no activity in the range."
              : "This visitor has no activity in the range."}
            {dailyOnly ? " A cookieless ID covers just one UTC day." : null}
          </p>
        </div>
      ) : (
        <>
          <Section title="Summary">
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
              <Stat
                label="First seen"
                value={identity.first_seen ? DATE.format(new Date(identity.first_seen)) : "—"}
              />
              <Stat
                label="Last seen"
                value={identity.last_seen ? DATE_TIME.format(new Date(identity.last_seen)) : "—"}
              />
              <Stat label="Sessions" value={activity.sessions} />
              <Stat label="Pageviews" value={activity.pageviews} />
              <Stat label="Events" value={activity.events} />
              <Stat label="Goals" value={activity.conversions} />
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
              <MarkCircle className="size-6">
                <FlagIcon className="size-4" code={identity.country || "unknown"} />
              </MarkCircle>
              <span>{country || "Unknown country"}</span>
              {identity.browser !== "" ? (
                <>
                  <MarkCircle className="size-6">
                    <BrowserIcon className="size-4" family={identity.browser} />
                  </MarkCircle>
                  <span>{familyLabel(identity.browser)}</span>
                </>
              ) : null}
              {identity.os !== "" ? (
                <>
                  <MarkCircle className="size-6">
                    <OSIcon className="size-4" family={identity.os} />
                  </MarkCircle>
                  <span>{familyLabel(identity.os)}</span>
                </>
              ) : null}
              <MarkCircle className="size-6">
                <DeviceGlyph className="size-4" deviceType={identity.device_type || "unknown"} />
              </MarkCircle>
              <span>{familyLabel(identity.device_type || "unknown")}</span>
              <span className="ml-auto">Latest session</span>
            </div>
          </Section>

          {acquisition ? (
            <Section title="Acquisition">
              <div className="grid grid-cols-2 gap-4">
                <Stat label="First source" value={acquisitionLabel(acquisition)} />
                <Stat
                  label="First visit"
                  value={DATE_TIME.format(new Date(acquisition.first_touch_at))}
                />
                <Stat label="Entry page" value={<span className="font-mono">{acquisition.entry_page || "/"}</span>} />
                <Stat label="Campaign" value={acquisition.utm_campaign || "—"} />
              </div>
              {dailyOnly ? (
                <p className="text-xs text-muted-foreground">
                  The first page of this cookieless ID&apos;s day, not necessarily of
                  the person&apos;s first visit.
                </p>
              ) : null}
            </Section>
          ) : null}

          {profile.goals.length > 0 ? (
            <Section title="Goals">
              <ul className="flex flex-col">
                {profile.goals.map((goal) => (
                  <li className="flex items-center gap-2 py-1.5 text-sm" key={goal.name}>
                    <Target01Icon className="size-4 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate font-medium">{goal.name}</span>
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {goal.count}× · last {DATE_TIME.format(new Date(goal.last_at))}
                    </span>
                  </li>
                ))}
              </ul>
            </Section>
          ) : null}

          {profile.payments !== undefined ? (
            <PaymentsSection
              payments={profile.payments}
              paymentsCut={profile.truncation.payments}
              subscriptions={profile.subscriptions ?? []}
              subscriptionsCut={profile.truncation.subscriptions}
            />
          ) : null}

          {identity.linked_visitors.length > 0 ? (
            <Section title="Also seen as">
              <p className="text-xs text-muted-foreground">
                Other visitor IDs linked by a browser or sign-in.
                {profile.truncation.linked_visitors ? " The most recent 49 are shown." : ""}
              </p>
              <ul className="flex flex-wrap gap-1.5">
                {identity.linked_visitors.map((linked) => (
                  <li key={linked}>
                    <Link
                      className="inline-flex items-center gap-1.5 rounded-full bg-secondary px-2.5 py-1 text-xs font-medium transition-colors hover:bg-accent"
                      href={profileHref(slug, linked, null, days === "all" ? undefined : days)}
                    >
                      <UserAvatar seed={linked} size={16} />
                      {anonName(linked)}
                    </Link>
                  </li>
                ))}
              </ul>
            </Section>
          ) : null}

          <Section title="Sessions">
            {profile.sessions.length === 0 ? (
              <p className="text-sm text-muted-foreground">No sessions in this range.</p>
            ) : (
              <ol className="flex flex-col gap-3">
                {profile.sessions.map((session) => (
                  <SessionCard key={`${session.session_id}#${session.started_at}`} session={session} />
                ))}
              </ol>
            )}
          </Section>
          {profile.event_groups?.length ? (
            <Section title="Activity without a pageview in this timeline">
              <ol className="flex flex-col gap-3">
                {profile.event_groups.map((group) => (
                  <SessionCard key={group.session_id} session={group} />
                ))}
              </ol>
            </Section>
          ) : null}
          {profile.next_timeline_cursor ? (
            <Button disabled={loading} onClick={() => void more()} variant="secondary">
              {loading
                ? "Loading…"
                : failed
                  ? "Couldn’t load older activity. Try again"
                  : "Load older activity"}
            </Button>
          ) : null}
        </>
      )}
    </>
  );
}

function safeRegion(names: Intl.DisplayNames, code: string): string {
  try {
    return names.of(code.toUpperCase()) ?? code;
  } catch {
    return code;
  }
}

function SessionCard({ session }: { session: VisitorProfileSession }) {
  return (
    <li className="rounded-2xl bg-secondary/50 p-3">
      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        <span className="font-medium text-foreground">
          {DATE_TIME.format(new Date(session.started_at))}
        </span>
        <span>{sessionSummary(session)}</span>
      </p>
      <ol className="mt-2 flex flex-col">
        {timelineEntries(session).map((entry) => (
          <TimelineRow entry={entry} key={entry.event_id} />
        ))}
      </ol>
    </li>
  );
}

function TimelineRow({ entry }: { entry: VisitorTimelineEntry }) {
  const page = entry.type === "page_view";
  const properties = Object.entries(entry.properties);
  return (
    <li className="flex items-start gap-2 py-1 text-sm">
      <span className="w-12 shrink-0 pt-px text-xs tabular-nums text-muted-foreground/80">
        {TIME.format(new Date(entry.occurred_at))}
      </span>
      <span
        aria-hidden="true"
        className={cn(
          "mt-1.5 size-1.5 shrink-0 rounded-full",
          page
            ? "bg-muted-foreground/40"
            : entry.type === "conversion"
              ? "bg-emerald-500"
              : entry.type === "identify"
                ? "bg-blue-500"
                : "bg-purple-500"
        )}
      />
      <span className="min-w-0 flex-1">
        <span
          className={cn(
            "block truncate",
            page ? "font-mono text-xs leading-5" : "font-medium"
          )}
        >
          {entry.type === "identify" ? (
            <span className="inline-flex items-center gap-1">
              <Login01Icon className="size-3.5" />
              {entry.label}
            </span>
          ) : (
            entry.label
          )}
        </span>
        {page && entry.page_title !== "" ? (
          <span className="block truncate text-xs text-muted-foreground">{entry.page_title}</span>
        ) : null}
        {!page && properties.length > 0 ? (
          <span className="block truncate text-xs text-muted-foreground">
            {properties.map(([key, value]) => `${key}: ${String(value)}`).join(" · ")}
          </span>
        ) : null}
        {page && entry.referrer_domain !== "" ? (
          <span className="block truncate text-xs text-muted-foreground">
            from {entry.referrer_domain}
          </span>
        ) : null}
      </span>
    </li>
  );
}

const PURCHASE_KIND: Record<VisitorPayment["purchase_kind"], string> = {
  new: "New subscription",
  renewal: "Renewal",
  plan_change: "Plan change",
  one_off: "One-off",
  // The zero-value order a trial starts with (Polar): not a payment, listed
  // so the trial shows beside the payment that later converts it.
  trial: "Trial started",
};

function PaymentsSection({
  payments,
  paymentsCut,
  subscriptions,
  subscriptionsCut,
}: {
  payments: readonly VisitorPayment[];
  paymentsCut: boolean;
  subscriptions: readonly VisitorSubscription[];
  subscriptionsCut: boolean;
}) {
  const cut = [
    paymentsCut ? "the newest 200 payments" : null,
    subscriptionsCut ? "the 50 most recently updated subscriptions" : null,
  ].filter((part): part is string => part !== null);
  return (
    <Section
      aside={
        cut.length > 0 ? (
          <span className="text-xs text-muted-foreground">Showing {cut.join(" and ")}</span>
        ) : null
      }
      title="Payments"
    >
      {payments.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No payment is attributed to this visitor.
        </p>
      ) : (
        <ul className="flex flex-col">
          {payments.map((payment) => (
            <li className="flex items-center gap-3 py-1.5" key={payment.object_id}>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium tabular-nums">
                  {formatMoney(payment.amount_minor, payment.currency)}
                  {payment.reporting_amount_minor === null ? (
                    <span className="ml-1.5 text-xs font-normal text-muted-foreground">
                      not converted
                    </span>
                  ) : null}
                </span>
                <span className="block truncate text-xs text-muted-foreground">
                  {payment.product_name || PURCHASE_KIND[payment.purchase_kind]} ·{" "}
                  {PURCHASE_KIND[payment.purchase_kind]} ·{" "}
                  {DATE.format(new Date(payment.occurred_at))}
                </span>
              </span>
              <Badge
                size="sm"
                variant={payment.status === "succeeded" || payment.status === "paid" ? "success" : "secondary"}
              >
                {payment.status}
              </Badge>
            </li>
          ))}
        </ul>
      )}
      {subscriptions.length > 0 ? (
        <div className="mt-1 flex flex-col gap-1.5 border-t border-border pt-3">
          {subscriptions.map((subscription) => (
            <p className="flex items-center gap-2 text-xs" key={subscription.subscription_id}>
              <Badge
                size="sm"
                variant={
                  subscription.status === "active" || subscription.status === "trialing"
                    ? "success"
                    : "warning"
                }
              >
                {subscription.status}
              </Badge>
              <span className="text-muted-foreground">
                {subscription.billing_interval
                  ? `Billed every ${subscription.billing_interval}`
                  : "Subscription"}
                {subscription.mrr_minor > 0
                  ? ` · ${formatMoney(subscription.mrr_minor, subscription.currency)} MRR`
                  : ""}
                {" · since "}
                {DATE.format(new Date(subscription.started_at))}
              </span>
            </p>
          ))}
        </div>
      ) : null}
    </Section>
  );
}
