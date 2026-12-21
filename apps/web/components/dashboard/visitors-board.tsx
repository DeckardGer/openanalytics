"use client";

import { CoinsDollarIcon, Search01Icon, UserCheck01Icon } from "hugeicons-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import * as React from "react";
import { anonNames } from "@/components/dashboard/anon-identity";
import { relativeTime } from "@/components/dashboard/data-state";
import { useAnalyticsFilters } from "@/components/dashboard/filter-context";
import { HoverList, HoverRow } from "@/components/dashboard/hover-list";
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
  ingestSettings,
  LIVE_API,
  presentError,
  resolveSiteSlugCached,
  searchVisitors,
  sites,
  type ErrorPresentation,
  type VisitorSearchKind,
  type VisitorSearchRow,
} from "@/lib/api";
import { describeClause } from "@/lib/analytics-filters";
import {
  canManageCustomerEmails,
  mockCustomerEmails,
  personLabel,
} from "@/lib/customer-emails";
import { formatMoney } from "@/lib/currencies";
import { mockSiteBySlug } from "@/lib/mock";
import { useApi } from "@/lib/use-api";
import { cn } from "@/lib/utils";
import {
  MOCK_VISITOR_SEARCH,
  profileHref,
  searchBodyFor,
  type SearchMode,
} from "@/lib/visitor-profile";

/**
 * The Visitors screen: find one person, or browse who has been here.
 *
 * Any member may use it — per-visitor reads are a member's on the dashboard.
 * The "With revenue" browse and the money pill on each row are an owner's,
 * decided from the role (never by probing for the field), exactly as the
 * Revenue card decides.
 *
 * On a site that turned customer emails on, an owner or an admin also sees
 * each signed-in visitor's address in place of the generated name, and can
 * search by one. The server decides who is sent an address; this screen
 * shows what arrived and offers the email search only where it can answer.
 */

/** The three ways to find someone. Email only where the site keeps addresses. */
const SEARCH_MODES: readonly {
  value: SearchMode;
  label: string;
  inputLabel: string;
  placeholder: string;
  hint: string;
}[] = [
  {
    value: "email",
    label: "Email",
    inputLabel: "Email address",
    placeholder: "An email address, or part of one",
    hint: "Searches the addresses this site keeps for its signed-in visitors. It is sent in the request body, never in a link, and never logged.",
  },
  {
    value: "user",
    label: "User ID",
    inputLabel: "Your user ID",
    placeholder: "Your user ID, as passed to identify()",
    hint: "Searches the ID your site passes to identify(). It is hashed the way the collector stored it and never saved or logged.",
  },
  {
    value: "visitor",
    label: "Visitor ID",
    inputLabel: "Visitor ID",
    placeholder: "A visitor ID, or its first 6 characters",
    hint: "Cookieless IDs change at UTC midnight. Cookie IDs start with v_ and last across days. Either can open an Account profile when linked to one signed-in user.",
  },
];

const KINDS: { value: VisitorSearchKind; label: string; ownerOnly: boolean }[] = [
  { value: "recent", label: "Everyone", ownerOnly: false },
  { value: "identified", label: "Signed in", ownerOnly: false },
  { value: "revenue", label: "With revenue", ownerOnly: true },
];

const DAY_CHOICES = [7, 30, 90, "all"] as const;

type Page = {
  readonly items: readonly VisitorSearchRow[];
  readonly cursor: string | null;
};

const PILL =
  "cursor-pointer rounded-full px-3 py-1 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring";

export function VisitorsBoard() {
  const params = useParams<{ site: string }>();
  const slug = params.site ? decodeURIComponent(params.site) : "";
  const site = useApi(
    () => resolveSiteSlugCached(slug).then((found) => sites.get(found.site_id)),
    () => mockSiteBySlug(slug),
    slug
  );
  const siteId = site.data?.site_id ?? "";
  const isOwner = site.data?.role === "owner";
  // Whether the site keeps addresses, asked only for a role that may see
  // them: it decides one thing here, whether the email search is offered.
  // Read off the site's settings, which the same two roles may read, and not
  // off the customer-emails resource: that one also counts the stored
  // addresses for the settings page, a `count(*)` nobody here looks at.
  const canSeeEmails = canManageCustomerEmails(site.data?.role);
  const emailsEnabled = useApi(
    () =>
      canSeeEmails && siteId !== ""
        ? ingestSettings.get(siteId).then((settings) => settings.customer_emails)
        : Promise.resolve(false),
    () => mockCustomerEmails().enabled,
    `${siteId}:${String(canSeeEmails)}`
  );
  const emailSearch = canSeeEmails && emailsEnabled.data === true;
  const modes = SEARCH_MODES.filter((choice) => choice.value !== "email" || emailSearch);

  const { active: filtered, clauses, filtersParam } = useAnalyticsFilters();
  const [useFilters, setUseFilters] = React.useState(true);

  const [chosenMode, setMode] = React.useState<SearchMode>("user");
  // A mode that is not on offer (the email search, once the setting is seen
  // to be off) falls back to the user ID rather than searching for nothing.
  const mode = modes.some((choice) => choice.value === chosenMode) ? chosenMode : "user";
  const modeCopy = modes.find((choice) => choice.value === mode) ?? SEARCH_MODES[1]!;
  const [draft, setDraft] = React.useState("");
  // What was submitted: typing does not search, Enter does — a user id is
  // somebody's identifier, and half of one is not worth a request.
  const [submitted, setSubmitted] = React.useState<{ mode: SearchMode; query: string }>({
    mode: "user",
    query: "",
  });
  const [kind, setKind] = React.useState<VisitorSearchKind>("recent");
  const [days, setDays] = React.useState<number | "all">(30);

  const [pages, setPages] = React.useState<{ key: string; page: Page } | null>(null);
  const [error, setError] = React.useState<{ key: string; error: ErrorPresentation } | null>(
    null
  );
  /** The selection whose Load more is in flight, so another's button is not held. */
  const [busyKey, setBusyKey] = React.useState<string | null>(null);
  const [attempt, setAttempt] = React.useState(0);

  const filters = filtered && useFilters ? filtersParam : undefined;
  const key = JSON.stringify([siteId, submitted, kind, days, filters ?? "", attempt]);
  const first = React.useMemo(
    () =>
      searchBodyFor({ mode: submitted.mode, query: submitted.query, kind, days, filters }),
    [submitted, kind, days, filters]
  );
  // What is asked now, for an answer that arrives after the selection moved.
  const currentKey = React.useRef(key);
  React.useEffect(() => {
    currentKey.current = key;
  }, [key]);
  // Derived, not stored: a query too short to search is a sentence, not a request.
  const invalid = first.ok ? null : first.message;

  // The first page, whenever what is asked changes. State is written only
  // from the promise, so a stale answer (`cancelled`) never paints.
  React.useEffect(() => {
    if (siteId === "" || !first.ok) return;
    let cancelled = false;
    void Promise.resolve().then(async () => {
      try {
        const response = LIVE_API
          ? await searchVisitors(siteId, first.body)
          : MOCK_VISITOR_SEARCH;
        if (cancelled) return;
        setPages({ key, page: { items: response.items, cursor: response.next_cursor } });
        setError(null);
      } catch (raised) {
        if (!cancelled) setError({ key, error: presentError(raised) });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [siteId, first, key]);

  const loadMore = async (cursor: string) => {
    const next = searchBodyFor({
      mode: submitted.mode,
      query: submitted.query,
      kind,
      days,
      filters,
      cursor,
    });
    if (!next.ok) return;
    setBusyKey(key);
    try {
      const response = LIVE_API ? await searchVisitors(siteId, next.body) : MOCK_VISITOR_SEARCH;
      setPages((previous) =>
        previous?.key === key
          ? {
              key,
              page: {
                items: [...previous.page.items, ...response.items],
                cursor: response.next_cursor,
              },
            }
          : previous
      );
    } catch (raised) {
      // A late failure for a selection left behind is nobody's to show, and
      // must not replace the current selection's own error.
      if (currentKey.current === key) setError({ key, error: presentError(raised) });
    } finally {
      setBusyKey((current) => (current === key ? null : current));
    }
  };
  const busy = busyKey === key;

  const page = pages?.key === key ? pages.page : null;
  // Two different visitors on the list never wear one name.
  const names = anonNames((page?.items ?? []).map((row) => row.visitor));
  const failure = error?.key === key ? error.error : null;

  if (site.phase === "error") {
    return (
      <div className="mx-auto flex w-full max-w-2xl flex-col items-center gap-3 py-16 text-center">
        <p className="text-sm font-medium">{site.error.title}</p>
        <p className="text-sm text-muted-foreground">{site.error.body}</p>
      </div>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
      <form
        className="flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          setSubmitted({ mode, query: draft });
        }}
        role="search"
      >
        <div className="flex items-center gap-2 rounded-2xl border border-border bg-card px-3 py-1.5 focus-within:ring-2 focus-within:ring-ring">
          <Search01Icon className="size-4 shrink-0 text-muted-foreground" />
          <input
            aria-label={modeCopy.inputLabel}
            autoComplete="off"
            className="h-8 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground/70"
            onChange={(event) => setDraft(event.target.value)}
            placeholder={modeCopy.placeholder}
            spellCheck={false}
            type="search"
            value={draft}
          />
          <div className="flex shrink-0 rounded-full bg-secondary p-0.5">
            {modes.map(({ value, label }) => (
              <button
                aria-pressed={mode === value}
                className={cn(
                  PILL,
                  "px-2.5",
                  mode === value
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                )}
                key={value}
                onClick={() => setMode(value)}
                type="button"
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <p className="px-1 text-xs leading-5 text-muted-foreground">
          {modeCopy.hint}
          {invalid !== null ? (
            <span className="ml-1 font-medium text-destructive">{invalid}</span>
          ) : null}
        </p>
      </form>

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex rounded-full bg-secondary p-0.5">
          {KINDS.filter((choice) => !choice.ownerOnly || isOwner).map((choice) => (
            <button
              aria-pressed={kind === choice.value}
              className={cn(
                PILL,
                kind === choice.value
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              )}
              key={choice.value}
              onClick={() => setKind(choice.value)}
              type="button"
            >
              {choice.label}
            </button>
          ))}
        </div>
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

      {filtered ? (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl bg-secondary/60 px-3 py-2 text-xs text-muted-foreground">
          <span>
            {useFilters
              ? "Visitors matching your overview filters (Account totals cover the full range)"
              : "Your overview filters are not applied here:"}
          </span>
          <span className="font-medium text-foreground">
            {clauses.map(describeClause).join(" · ")}
          </span>
          <button
            className="ml-auto cursor-pointer font-medium text-foreground underline-offset-2 hover:underline"
            onClick={() => setUseFilters((value) => !value)}
            type="button"
          >
            {useFilters ? "Show everyone" : "Apply filters"}
          </button>
        </div>
      ) : null}

      {invalid !== null ? null : failure !== null ? (
        <div className="flex flex-col items-center gap-2 py-16 text-center">
          <p className="text-sm font-medium">{failure.title}</p>
          <p className="max-w-sm text-sm text-muted-foreground">{failure.body}</p>
          {failure.retryable ? (
            <Button onClick={() => setAttempt((n) => n + 1)} size="sm" variant="secondary">
              Try again
            </Button>
          ) : null}
        </div>
      ) : page === null ? (
        <div aria-busy="true" className="flex flex-col gap-1">
          {Array.from({ length: 6 }, (_, index) => (
            <div className="flex items-center gap-2.5 px-2.5 py-2" key={index}>
              <SkeletonBar className="size-6 rounded-full" />
              <SkeletonBar className="h-3.5 w-32" />
              <SkeletonBar className="ml-auto h-3 w-16" />
            </div>
          ))}
        </div>
      ) : page.items.length === 0 ? (
        <div className="flex flex-col items-center gap-2 py-16 text-center">
          <p className="text-sm font-medium">
            {submitted.query.trim() !== "" ? "Nobody matched" : "No visitors in this range"}
          </p>
          <p className="max-w-sm text-sm leading-6 text-muted-foreground">
            {submitted.mode === "user" && submitted.query.trim() !== ""
              ? `No visitor signed in with that ID in this range. IDs are matched exactly, as your site sent them.`
              : submitted.mode === "email" && submitted.query.trim() !== ""
                ? `No signed-in visitor with a matching address was here in this range. Only addresses your site passed to identify() or your payment provider sent are known.`
                : "Widen the range or clear the filters."}
          </p>
        </div>
      ) : (
        // The dashboard's one gliding highlight, in the grey these rows lit
        // up in on their own: white would not show on the white page.
        <HoverList
          className="flex flex-col [&>li>span]:rounded-[10px]"
          glideClassName="bg-accent/60"
        >
          {page.items.map((row) => (
            <VisitorRow
              href={profileHref(slug, row.visitor, row.identity_context, days === "all" ? undefined : days)}
              key={row.visitor}
              name={names.get(row.visitor) ?? ""}
              row={row}
              showRevenue={isOwner}
            />
          ))}
        </HoverList>
      )}

      {page !== null && page.cursor !== null ? (
        <Button
          className="self-center"
          disabled={busy}
          onClick={() => void loadMore(page.cursor as string)}
          size="sm"
          variant="secondary"
        >
          {busy ? "Loading…" : "Load more"}
        </Button>
      ) : null}
    </div>
  );
}

function VisitorRow({
  row,
  name,
  href,
  showRevenue,
}: {
  row: VisitorSearchRow;
  name: string;
  href: string;
  showRevenue: boolean;
}) {
  return (
    <HoverRow>
      <Link
        className="flex w-full cursor-pointer items-center gap-2.5 rounded-[10px] px-2.5 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
        href={href}
      >
        <UserAvatar seed={row.visitor} size={24} />
        {/* The address, for a caller the server sent one to; the generated
            name for everyone else. An address can be long, so it gives way. */}
        <span
          className={cn(
            "text-sm font-medium",
            row.email ? "min-w-0 max-w-[45%] truncate" : "min-w-0 shrink-0"
          )}
          title={row.email ? `${row.email} · ${name}` : undefined}
        >
          {personLabel(row.email, name)}
        </span>
        {row.is_account ? (
          <Badge size="sm" variant="success">Account</Badge>
        ) : row.identified ? (
          <UserCheck01Icon
            aria-label="Signed in"
            className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
          />
        ) : null}
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          {row.pageviews} {row.pageviews === 1 ? "page" : "pages"} · {row.sessions}{" "}
          {row.sessions === 1 ? "session" : "sessions"}
          {row.conversions > 0
            ? ` · ${row.conversions} ${row.conversions === 1 ? "goal" : "goals"}`
            : ""}
        </span>
        {showRevenue && row.revenue ? (
          <Badge
            className="shrink-0 tabular-nums"
            icon={<CoinsDollarIcon />}
            size="sm"
            variant="success"
          >
            {formatMoney(row.revenue.amount_minor, row.revenue.currency)}
          </Badge>
        ) : null}
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground/70">
          {relativeTime(row.last_seen)}
        </span>
        <span className="hidden items-center gap-1.5 sm:flex">
          <MarkCircle className="size-6">
            <FlagIcon className="size-4" code={row.country === "" ? "unknown" : row.country} />
          </MarkCircle>
          {row.browser !== "" ? (
            <MarkCircle className="size-6">
              <BrowserIcon className="size-4" family={row.browser} />
            </MarkCircle>
          ) : null}
          <MarkCircle className="size-6">
            {row.os !== "" ? (
              <OSIcon className="size-4" family={row.os} />
            ) : (
              <DeviceGlyph className="size-4" deviceType={row.device_type || "unknown"} />
            )}
          </MarkCircle>
        </span>
      </Link>
    </HoverRow>
  );
}
