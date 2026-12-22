"use client";

import type { RealtimePresentVisitor } from "@openanalytics/contracts";
import { ArrowRight02Icon, Cancel01Icon } from "hugeicons-react";
import { motion } from "motion/react";
import Link from "next/link";
import * as React from "react";
import { ActivityLabel } from "@/components/dashboard/globe-activity";
import {
  secondsSince,
  timeAgo,
  useClockBucket,
} from "@/components/dashboard/realtime-clock";
import {
  BrowserIcon,
  DeviceGlyph,
  FlagIcon,
  OSIcon,
} from "@/components/dashboard/tech-icons";
import { buttonVariants } from "@/components/ui/button";
import { SkeletonBar } from "@/components/ui/skeleton-reveal";
import { UserAvatar } from "@/components/ui/user-avatar";
import {
  getVisitorProfile,
  LIVE_API,
  resolveSiteSlugCached,
  type VisitorProfile,
} from "@/lib/api";
import { formatMoney } from "@/lib/currencies";
import { personLabel } from "@/lib/customer-emails";
import { countryName } from "@/lib/exclusions";
import type { LiveActivity } from "@/lib/live-activity";
import { resolveReferrer } from "@/lib/referrers";
import { familyLabel } from "@/lib/tech-label";
import { cn } from "@/lib/utils";
import {
  acquisitionLabel,
  MOCK_VISITOR_PROFILE,
  profileHref,
} from "@/lib/visitor-profile";

const DATE = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });

/** Things they did lately that the preview lists. */
const RECENT = 3;

type History =
  | { phase: "loading" }
  | { phase: "error" }
  | { phase: "ready"; profile: VisitorProfile };

/**
 * The visitor's history, asked for when the preview opens and dropped when it
 * closes. Looking from one person to the next leaves no read running behind.
 * The same all-time read the profile page makes, so the two agree and the
 * profile opens on an answer the server already holds.
 */
function useHistory(slug: string, visitor: string): History {
  const [settled, setSettled] = React.useState<{
    key: string;
    history: History;
  } | null>(null);
  const key = JSON.stringify([slug, visitor]);

  React.useEffect(() => {
    const abort = new AbortController();
    const load = LIVE_API
      ? resolveSiteSlugCached(slug).then((site) =>
          getVisitorProfile(site.site_id, { hash: visitor }, { signal: abort.signal })
        )
      : Promise.resolve({ ...MOCK_VISITOR_PROFILE, visitor });
    load.then(
      (profile) => {
        if (!abort.signal.aborted) {
          setSettled({ key, history: { phase: "ready", profile } });
        }
      },
      () => {
        if (!abort.signal.aborted) {
          setSettled({ key, history: { phase: "error" } });
        }
      }
    );
    return () => abort.abort();
  }, [key, slug, visitor]);

  return settled?.key === key ? settled.history : { phase: "loading" };
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-[11px] text-muted-foreground">{label}</dt>
      <dd className="truncate text-xs font-medium tabular-nums">{children}</dd>
    </div>
  );
}

/** The source alone, in the name people know it by. The channel is the profile's. */
function sourceName(
  acquisition: NonNullable<VisitorProfile["acquisition"]>
): string {
  if (acquisition.referrer_domain) {
    return resolveReferrer(acquisition.referrer_domain).name;
  }
  return acquisition.utm_source || acquisitionLabel(acquisition);
}

function HistoryFacts({ history }: { history: History }) {
  if (history.phase === "error") {
    return (
      <p className="text-xs leading-5 text-muted-foreground">
        Their history could not be loaded. The profile may still open.
      </p>
    );
  }
  if (history.phase === "loading") {
    return (
      <div aria-label="Loading history" className="grid grid-cols-3 gap-3" role="status">
        {[0, 1, 2].map((index) => (
          <SkeletonBar className="h-8 w-full" key={index} />
        ))}
      </div>
    );
  }
  const { acquisition, activity, identity, revenue } = history.profile;
  return (
    <dl className="grid grid-cols-3 gap-x-3 gap-y-2.5">
      <Fact label="Visits">{activity.sessions.toLocaleString("en-US")}</Fact>
      <Fact label="Pages">{activity.pageviews.toLocaleString("en-US")}</Fact>
      <Fact label="Goals">{activity.conversions.toLocaleString("en-US")}</Fact>
      <Fact label="First seen">
        {identity.first_seen ? DATE.format(new Date(identity.first_seen)) : "Just now"}
      </Fact>
      {acquisition ? (
        <Fact label="Came from">{sourceName(acquisition)}</Fact>
      ) : null}
      {/* Sent to an owner only, and only when there is some. */}
      {revenue ? (
        <Fact label="Spent">{formatMoney(revenue.amount_minor, revenue.currency)}</Fact>
      ) : null}
    </dl>
  );
}

/**
 * Who a marker is, without leaving the globe: where they are, what they are on
 * and doing, and a few facts about them. The header and the button open the
 * full profile.
 *
 * `present` is null once they have left. The preview stays, because it was being
 * read, and says so.
 */
export function GlobeVisitorPreview({
  activity,
  className,
  name,
  onClose,
  present,
  slug,
  visitor,
}: {
  /** The site's activity, newest first. */
  activity: readonly LiveActivity[];
  className?: string;
  name: string;
  onClose: () => void;
  present: RealtimePresentVisitor | null;
  slug: string;
  visitor: string;
}) {
  const nowS = useClockBucket() * 10;
  const history = useHistory(slug, visitor);
  const theirs = activity.filter((item) => item.visitor === visitor);
  const identity = history.phase === "ready" ? history.profile.identity : null;

  const country = present?.country ?? identity?.country ?? "";
  const known = country !== "" && country !== "unknown";
  const place = known
    ? [present?.city, countryName(country)].filter(Boolean).join(", ")
    : "Location unknown";
  const page = present?.path ?? theirs.find((item) => item.path !== null)?.path ?? null;
  const device = present?.device_type ?? identity?.device_type ?? "";
  const browser = present?.browser ?? identity?.browser ?? "";
  const os = present?.os ?? identity?.os ?? "";
  const tech = [
    { key: "device", value: device, icon: <DeviceGlyph className="size-3.5" deviceType={device} /> },
    { key: "os", value: os, icon: <OSIcon className="size-3.5" family={os} /> },
    { key: "browser", value: browser, icon: <BrowserIcon className="size-3.5" family={browser} /> },
  ].filter((item) => item.value !== "" && item.value !== "unknown");
  const href = profileHref(slug, visitor);
  const label = personLabel(identity?.email, name);

  return (
    <motion.div
      animate={{ opacity: 1, scale: 1, y: 0 }}
      aria-label={`About ${label}`}
      className={cn(
        "flex w-72 max-w-[calc(100vw-1.5rem)] cursor-default flex-col gap-3 rounded-2xl bg-card p-3.5 text-left text-card-foreground shadow-[0_12px_32px_rgba(0,0,0,0.18)] ring-1 ring-border",
        className
      )}
      initial={{ opacity: 0, scale: 0.94, y: 6 }}
      role="dialog"
      transition={{ type: "spring", stiffness: 420, damping: 30 }}
    >
      <div className="flex items-start gap-2">
        <Link
          className="group flex min-w-0 flex-1 items-center gap-2.5 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring"
          href={href}
        >
          <UserAvatar seed={visitor} size={36} />
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-sm font-medium tracking-tight group-hover:underline">
              {label}
            </span>
            <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
              {known ? <FlagIcon className="size-3.5" code={country} /> : null}
              <span className="truncate">{place}</span>
            </span>
          </span>
        </Link>
        <button
          aria-label="Close"
          className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground outline-none transition-colors hover:bg-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          onClick={onClose}
          type="button"
        >
          <Cancel01Icon className="size-3.5" />
        </button>
      </div>

      <div className="flex flex-col gap-1 rounded-xl bg-secondary/60 px-3 py-2">
        <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <span
            aria-hidden="true"
            className={cn(
              "size-1.5 rounded-full",
              present ? "bp-pulse bg-primary" : "bg-muted-foreground"
            )}
          />
          {present ? "On now" : "Left the site"}
        </span>
        <span className="truncate font-mono text-xs" title={page ?? undefined}>
          {page ?? "Page not recorded"}
        </span>
      </div>

      <HistoryFacts history={history} />

      {theirs.length > 0 ? (
        <ul aria-label="Latest activity" className="flex flex-col gap-1.5">
          {theirs.slice(0, RECENT).map((item) => (
            <li className="flex items-center gap-2" key={item.id}>
              <span className="flex min-w-0 flex-1">
                <ActivityLabel item={item} />
              </span>
              <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                {timeAgo(secondsSince(item.at, nowS))}
              </span>
            </li>
          ))}
        </ul>
      ) : null}

      {tech.length > 0 ? (
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
          {tech.map((item) => (
            <span className="flex items-center gap-1" key={item.key}>
              {item.icon}
              {familyLabel(item.value)}
            </span>
          ))}
        </div>
      ) : null}

      <Link className={buttonVariants({ size: "sm", variant: "secondary" })} href={href}>
        View profile
        <ArrowRight02Icon />
      </Link>
    </motion.div>
  );
}
