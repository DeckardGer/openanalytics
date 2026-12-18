"use client";

import { useAnalyticsFilters } from "@/components/dashboard/filter-context";
import {
  RevenueFilterNote,
  RevenueReadError,
} from "@/components/dashboard/revenue-filter-note";
import { Cancel01Icon } from "hugeicons-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import * as React from "react";
import { CircleDashedIcon } from "@/components/icons/hugeicons";
import { Badge } from "@/components/ui/badge";
import { useAnalyticsInterval } from "@/components/dashboard/interval-context";
import { Button } from "@/components/ui/button";
import { SquircleSurface } from "@/components/ui/squircle-card";
import {
  ApiError,
  LIVE_API,
  presentError,
  revenue,
  type AnalyticsRange,
  type RevenueJourneyEntry,
  type RevenueJourneyResponse,
  type RevenueTouch,
  type RevenueTransaction,
  type RevenueFilterMeta,
} from "@/lib/api";
import { formatMoney } from "@/lib/currencies";
import { createPortal } from "react-dom";
import { HoverList, HoverRow } from "@/components/dashboard/hover-list";
import { mockJourney, mockRevenueTransactions } from "@/lib/mock";
import { cn } from "@/lib/utils";
import { profileHref } from "@/lib/visitor-profile";

/**
 * The transaction list, and one purchase's journey (frontend_tasks §25).
 *
 * **This is the app's first cursor-paginated list**, and the cursor is opaque:
 * it is passed back exactly as received, never parsed and never constructed. A
 * malformed one answers `400 VALIDATION_FAILED` naming `cursor` rather than
 * silently restarting at page one — so that code drops the cursor and restarts
 * *deliberately*, with the list visibly reset. A silent restart is how a paging
 * client loops forever over the same first page.
 *
 * **Each kind puts its money in a different field**, and the row renders the
 * field that belongs to its kind: a charge's amount is `gross`, a refund's is
 * `refund`, and a dispute's is in `net` alone — `gross` and `refund` are both
 * zero on it, because a dispute is neither. `net` is a magnitude; the sign
 * belongs to the kind. Adding a page up will not reproduce the summary, and
 * nothing here tries to.
 *
 * **Amounts are in each transaction's own original currency**, not the site's,
 * which is why every figure is formatted from its own `Money.currency` rather
 * than from one shared symbol.
 */

/* ------------------------------------------------------------------ */
/* Row vocabulary                                                      */
/* ------------------------------------------------------------------ */

/**
 * Provider status words we have copy for. The dispute list is deliberately
 * open — `warning_needs_response`, `warning_under_review` and whatever Stripe
 * adds next — so an unmapped key falls through to itself rather than being
 * collapsed. Rendering "still arguing" as "lost" destroys the distinction a
 * dispute row exists for.
 */
const STATUS_COPY: Record<string, string> = {
  succeeded: "Succeeded",
  pending: "Pending",
  failed: "Failed",
  refunded: "Refunded",
  partially_refunded: "Partly refunded",
  canceled: "Canceled",
  needs_response: "Needs response",
  under_review: "Under review",
  won: "Won",
  lost: "Lost",
};

function statusLabel(status: string): string {
  return STATUS_COPY[status] ?? status.replaceAll("_", " ");
}

const KIND_COPY: Record<RevenueTransaction["object_kind"], string> = {
  charge: "Charge",
  refund: "Refund",
  dispute: "Dispute",
};

/**
 * The money a row is *about*, from the field its kind uses.
 *
 * Reading `net` for everything would be wrong on a charge that was later
 * refunded — its `net` is the movement, its `gross` is what the customer
 * actually paid — and reading `gross` for everything would render every
 * dispute and refund as zero.
 */
function rowMoney(row: RevenueTransaction) {
  if (row.object_kind === "charge") return row.gross;
  if (row.object_kind === "refund") return row.refund;
  return row.net;
}

/**
 * A trial's start: the zero-value order a provider writes when a trial
 * begins. Not money and not a sale, so its row says what it is instead of
 * "€0.00 Charge · paid".
 */
function isTrialStart(row: RevenueTransaction): boolean {
  return row.object_kind === "charge" && row.purchase_kind === "trial";
}

/**
 * What a row is about, in words. A refund or a dispute has no product of its
 * own: it borrows the refunded charge's when that charge is in the list, and
 * otherwise says only what it is. Never the provider's object id, which is a
 * raw UUID to a reader; it stays on the row's tooltip for looking it up at
 * the provider.
 */
function rowTitle(
  row: RevenueTransaction,
  charges: ReadonlyMap<string, RevenueTransaction>
): string {
  const own = row.product_name?.trim() || null;
  if (row.object_kind === "charge") return own ?? "Payment";
  const parent =
    row.parent_object_id !== null ? charges.get(row.parent_object_id) : undefined;
  const product = own ?? (parent?.product_name?.trim() || null);
  const kind = KIND_COPY[row.object_kind];
  if (product === null) return kind;
  return row.object_kind === "refund"
    ? `Refund of ${product}`
    : `Dispute on ${product}`;
}

/** A touch's source, in the sources report's own convention. */
function touchSource(touch: RevenueTouch): string {
  if (touch.utm_campaign !== "") return touch.utm_campaign;
  if (touch.utm_source !== "") return touch.utm_source;
  // An empty referrer domain is Direct — the same sentinel the sources report
  // uses, and the reason ADR-0028 strips self-referrals server-side.
  return touch.referrer_domain === "" ? "Direct" : touch.referrer_domain;
}

/* ------------------------------------------------------------------ */
/* The list                                                            */
/* ------------------------------------------------------------------ */

type Page = {
  items: RevenueTransaction[];
  cursor: string | null;
  hasMore: boolean;
};

export function RevenueTransactions({ siteId }: { siteId: string }) {
  const { range, rangePending } = useAnalyticsInterval();
  // The dashboard's chips: the list is then the payments of the visits they
  // select, and it says what that could not cover.
  const { filtersParam } = useAnalyticsFilters();
  const [filterMeta, setFilterMeta] = React.useState<RevenueFilterMeta | null>(
    null
  );
  const [page, setPage] = React.useState<Page>({
    cursor: null,
    hasMore: false,
    items: [],
  });
  const [status, setStatus] = React.useState<"loading" | "ready" | "error">(
    "loading"
  );
  const [error, setError] = React.useState<ReturnType<
    typeof presentError
  > | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [active, setActive] = React.useState<RevenueTransaction | null>(null);
  /**
   * Bumped to start the list over. A rejected cursor restarts through this
   * rather than by calling the loader again from inside itself: a paging
   * client that re-enters its own fetch on an error is one bad response away
   * from a loop, and the counter makes the restart a single, visible event.
   */
  const [generation, setGeneration] = React.useState(0);

  /**
   * One loader for both the first page and every "load more". `cursor: null`
   * means "start over", which is also what a rejected cursor falls back to —
   * the list is cleared first so a reader sees the restart happen.
   */
  /**
   * The one request this list is waiting on. A new load — the first page, the
   * next one, or a restart — supersedes it, and so does a new range or filter
   * before its own load has even started. An answer that is no longer the
   * awaited one is dropped: a slow first page for the old filter must not
   * replace the new list, and an old filter's next page must not be appended
   * to it.
   */
  const inFlight = React.useRef<AbortController | null>(null);

  const load = React.useCallback(
    async (cursor: string | null) => {
      inFlight.current?.abort();
      const controller = new AbortController();
      inFlight.current = controller;
      const current = () => inFlight.current === controller;
      setBusy(true);
      try {
        const response = !LIVE_API ? mockRevenueTransactions(range, filtersParam, cursor) : await revenue.transactions(siteId, range, {
          signal: controller.signal,
          ...(cursor ? { cursor } : {}),
          ...(filtersParam !== undefined ? { filters: filtersParam } : {}),
        });
        if (!current()) return;
        setFilterMeta(response.meta.revenue?.filter ?? null);
        setPage((current) => ({
          cursor: response.next_cursor,
          // `has_more` is exact: the server over-fetches by one row rather
          // than counting, so the button binds to it directly.
          hasMore: response.has_more,
          items: cursor
            ? [...current.items, ...response.items]
            : response.items,
        }));
        setStatus("ready");
        setError(null);
      } catch (raised) {
        // Superseded (and usually aborted): the newer request owns the list.
        if (!current()) return;
        // A cursor the server will not accept is the one error worth handling
        // rather than showing: drop it and restart from the top, visibly.
        const badCursor =
          raised instanceof ApiError &&
          raised.code === "VALIDATION_FAILED" &&
          cursor !== null;
        if (badCursor) {
          setBusy(false);
          setGeneration((current) => current + 1);
          return;
        }
        setError(presentError(raised));
        setStatus("error");
      }
      inFlight.current = null;
      setBusy(false);
    },
    [siteId, range, filtersParam]
  );

  /**
   * The range is part of the query, so changing it is a new list rather than a
   * filter over the one already fetched.
   *
   * The work is deferred a tick because the reset is three setState calls and
   * an effect body may not make them synchronously — the hop is what keeps
   * this from cascading a render before the fetch has even started.
   */
  React.useEffect(() => {
    // All-time's anchor is still on its way — the list is already in its
    // loading state; fetching the placeholder range would run it twice.
    // A new selection: whatever the previous one still has in flight is not
    // an answer for this one, even before this one's own load starts.
    inFlight.current?.abort();
    inFlight.current = null;
    if (rangePending) return;
    const timer = setTimeout(() => {
      setActive(null);
      setFilterMeta(null);
      setStatus("loading");
      setPage({ cursor: null, hasMore: false, items: [] });
      void load(null);
    }, 0);
    return () => clearTimeout(timer);
  }, [load, generation, rangePending]);

  // Nothing is awaited by a list that is gone.
  React.useEffect(
    () => () => {
      inFlight.current?.abort();
    },
    []
  );

  // The charges on screen, by id, so a refund can name what it refunded.
  const charges = React.useMemo(
    () =>
      new Map(
        page.items
          .filter((row) => row.object_kind === "charge")
          .map((row) => [row.object_id, row])
      ),
    [page.items]
  );

  if (status === "loading") {
    return <p className="py-8 text-center text-sm text-muted-foreground">Loading transactions…</p>;
  }

  if (status === "error" && error) {
    return (
      <RevenueReadError error={error} onRetry={() => void load(null)} />
    );
  }

  if (status === "ready" && page.items.length === 0) {
    return (
      <div className="flex flex-col items-center gap-1 px-1 py-8">
        <p className="text-center text-sm text-muted-foreground">
          No transactions in this range.
        </p>
        <RevenueFilterNote filter={filterMeta} />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <RevenueFilterNote className="pt-1" filter={filterMeta} />
      <HoverList glideClassName="rounded-xl">
        {page.items.map((row) => (
          <TransactionRow
            key={`${row.object_id}-${row.object_kind}`}
            onOpen={() => setActive(row)}
            row={row}
            title={rowTitle(row, charges)}
          />
        ))}
      </HoverList>

      {page.hasMore ? (
        <Button
          className="self-center"
          disabled={busy}
          onClick={() => void load(page.cursor)}
          size="sm"
          variant="secondary"
        >
          {busy ? "Loading…" : "Load more"}
        </Button>
      ) : null}

      {active ? (
        createPortal(
          <JourneyDialog
            onClose={() => setActive(null)}
            range={range}
            siteId={siteId}
            transaction={active}
          />,
          document.body
        )
      ) : null}
    </div>
  );
}

function TransactionRow({
  row,
  title,
  onOpen,
}: {
  row: RevenueTransaction;
  title: string;
  onOpen: () => void;
}) {
  const money = rowMoney(row);
  const trial = isTrialStart(row);
  // `confidence: 'none'` is a normal row, not an error — it counts in every
  // total. It simply has no journey to open, because no exact signal tied the
  // payment to a visit and no IP or time-proximity guess exists by policy.
  const hasJourney = row.confidence !== "none";
  const { range } = useAnalyticsInterval();
  const kind = row.purchase_kind === "renewal" ? "Renewal"
    : row.purchase_kind === "plan_change" ? "Plan change"
    : row.purchase_kind === "new" ? "New subscription"
    : KIND_COPY[row.object_kind];

  return (
    <HoverRow>
      <div className="flex items-center gap-2 px-2 py-2.5">
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            {trial ? (
              <span className="text-sm font-medium">Trial started</span>
            ) : (
              <>
                <span className="text-sm font-medium tabular-nums">
                  {formatMoney(money.amount_minor, money.currency)}
                </span>
                <span className="text-xs text-muted-foreground">
                  {kind} · {statusLabel(row.status)}
                </span>
              </>
            )}
            {/* A provider test-mode object must never read as real money. */}
            {!row.livemode ? (
              <Badge size="sm" variant="warning">
                Test mode
              </Badge>
            ) : null}
            {/* `reporting` and `conversion` are null together when no usable
                rate existed. Null, not zero — these are exactly the rows behind
                the summary's unconverted remainder, so they are badged rather
                than left blank or shown as 0. */}
            {row.reporting === null ? (
              <Badge icon={<CircleDashedIcon />} size="sm" variant="secondary">
                Not converted
              </Badge>
            ) : null}
          </span>
          <span
            className="mt-0.5 block truncate text-xs text-muted-foreground"
            title={row.object_id}
          >
            {/* The buyer's address, for an owner of a site that keeps
                addresses; absent for everyone else and for a buyer the site
                holds none for. */}
            {row.email ? (
              <>
                <span className="font-medium text-foreground/80">{row.email}</span>
                {" · "}
              </>
            ) : null}
            {title}
            {" · "}
            {new Date(row.occurred_at).toLocaleString("en-US", { timeZone: range.timezone, dateStyle: "medium", timeStyle: "short" })}
          </span>
        </span>

        {hasJourney ? (
          <Button onClick={onOpen} size="xs" variant="secondary">
            Journey
          </Button>
        ) : (
          <span className="text-[11px] text-muted-foreground/70">
            No visit matched
          </span>
        )}
      </div>
    </HoverRow>
  );
}

/* ------------------------------------------------------------------ */
/* The journey                                                         */
/* ------------------------------------------------------------------ */

const SCOPE_COPY: Record<string, string> = {
  // Worded precisely: the cookieless id rotates daily, so this journey is that
  // day's activity — calling it "their 30-day journey" would promise tracking
  // the product deliberately does not do.
  anonymous_day: "Visits matched to this cookieless ID that day",
  anonymous_stable: "Visits matched to this cookie ID within the attribution window",
  identified: "Visits linked to the same signed-in account",
};

function JourneyDialog({
  transaction,
  siteId,
  range,
  onClose,
}: {
  transaction: RevenueTransaction;
  siteId: string;
  range: AnalyticsRange;
  onClose: () => void;
}) {
  const params = useParams<{ site: string }>();
  const slug = params.site ? decodeURIComponent(params.site) : "";
  const [data, setData] = React.useState<RevenueJourneyResponse | null>(null);
  const [failed, setFailed] = React.useState(false);

  React.useEffect(() => {
    let cancelled = false;
    // The range is load-bearing rather than decorative: it bounds which
    // partitions are read, so the journey is asked for with exactly the range
    // the list was showing. A charge from outside it answers 404.
    (LIVE_API ? revenue.journey(siteId, transaction.object_id, range) : Promise.resolve(mockJourney(transaction)))
      .then(
        (response) => {
          if (!cancelled) setData(response);
        },
        () => {
          if (!cancelled) setFailed(true);
        }
      );
    return () => {
      cancelled = true;
    };
  }, [siteId, transaction, range]);

  React.useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const money = rowMoney(transaction);

  return (
    <div className="fixed inset-0 z-[60]">
      <div
        className="absolute inset-0 bg-black/40"
        onClick={onClose}
        role="presentation"
      />
      <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-4">
        <SquircleSurface
          aria-label="Purchase journey"
          aria-modal="true"
          className="pointer-events-auto flex max-h-[80vh] w-full max-w-lg flex-col overflow-hidden rounded-[28px] border border-border bg-card"
          render={<div role="dialog" />}
        >
          <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
            <div>
              <p className="text-base font-medium tabular-nums tracking-tight">
                {isTrialStart(transaction)
                  ? "Trial started"
                  : formatMoney(money.amount_minor, money.currency)}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {isTrialStart(transaction)
                  ? "Trial"
                  : KIND_COPY[transaction.object_kind]}{" "}
                ·{" "}
                {new Date(transaction.occurred_at).toLocaleString("en-US", { timeZone: range.timezone })}
              </p>
              {transaction.email ? (
                <p className="mt-1 max-w-full truncate text-xs font-medium text-foreground/80">
                  {transaction.email}
                </p>
              ) : null}
              {/* The profile resolves the browser ID independently of this
                  payment's attribution window and identity scope. */}
              {transaction.visitor ? (
                <Link
                  className="mt-1 inline-block text-xs font-medium text-muted-foreground underline-offset-2 transition-colors hover:text-foreground hover:underline"
                  href={profileHref(slug, transaction.visitor)}
                >
                  View profile
                </Link>
              ) : null}
            </div>
            <button
              aria-label="Close"
              className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-black/4 text-muted-foreground transition-colors hover:bg-black/8"
              onClick={onClose}
              type="button"
            >
              <Cancel01Icon className="size-4" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto px-5 py-4">
            {failed ? (
              <p className="text-sm text-muted-foreground">
                That journey could not be loaded for this range.
              </p>
            ) : data === null ? (
              <p className="text-sm text-muted-foreground">Loading…</p>
            ) : (
              <JourneyBody data={data} timezone={range.timezone} />
            )}
          </div>
        </SquircleSurface>
      </div>
    </div>
  );
}

function JourneyBody({ data, timezone }: { data: RevenueJourneyResponse; timezone: string }) {
  // An unmatched transaction is a 200, not a 404: "we could not tie this
  // payment to a visit" is a real screen, and a 404 would mean no such
  // transaction on this site at all.
  if (data.matched_via === "none" || data.touchpoint_count === 0) {
    return (
      <p className="text-sm leading-6 text-muted-foreground">
        No visit is tied to this payment. Matching uses exact signals only (a
        conversion event, a checkout reference, or an identified customer) and
        never guesses from an address or a timestamp. The payment still
        counts in every total.
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1 rounded-xl bg-[#f6f6f6] p-3 text-xs">
        {data.identity_scope ? (
          <p className="text-muted-foreground">
            {SCOPE_COPY[data.identity_scope] ?? data.identity_scope}
          </p>
        ) : null}
        {data.first_touch ? (
          <p>
            <span className="text-muted-foreground">First touch · </span>
            {touchSource(data.first_touch)}
            {data.first_touch.entry_page !== ""
              ? ` → ${data.first_touch.entry_page}`
              : ""}
          </p>
        ) : null}
        {data.last_touch ? (
          <p>
            <span className="text-muted-foreground">Last touch · </span>
            {touchSource(data.last_touch)}
          </p>
        ) : null}
      </div>

      {/* Not a data-quality warning: first touch is computed *before* the cap,
          so a truncated journey costs the model nothing. It is a statement
          about how many rows are on screen. */}
      {data.journey_truncated ? (
        <p className="text-xs text-muted-foreground">
          Showing the last {data.entries.length} of {data.touchpoint_count}{" "}
          touchpoints.
        </p>
      ) : null}

      <ol className="flex flex-col gap-2.5">
        {data.entries.map((entry) => (
          <JourneyEntryRow
            entry={entry}
            timezone={timezone}
            key={`${entry.event_id}-${entry.occurred_at}`}
          />
        ))}
      </ol>
    </div>
  );
}

/**
 * One `RevenueJourneyEntry`, exactly as the wire composed it. Exported
 * because the realtime visitor modal renders the trail's `revenue_events`
 * (ADR-0036 CP7) and the contract says to reuse this renderer rather than
 * invent a second money sentence.
 */
export function JourneyEntryRow({ entry, timezone }: { entry: RevenueJourneyEntry; timezone?: string }) {
  return (
    <li className="flex gap-3">
      <span
        aria-hidden="true"
        className={cn(
          "mt-1.5 size-2 shrink-0 rounded-full",
          entry.display.kind === "session_entry"
            ? "bg-foreground/25"
            : "bg-primary"
        )}
      />
      <span className="min-w-0 flex-1">
        {/* Rendered from `display.text` verbatim — a server-composed
            sentence from a closed template. Inventing one from
            `entry.name` is the exact mistake this shape exists to
            prevent, and an unknown `kind` still has a `text`. */}
        <span className="block text-sm leading-6">
          {entry.display.text}
          {/* `text` never carries an amount: money crosses the wire as
              minor units plus a currency and is formatted here. */}
          <EntryAmount properties={entry.properties} />
        </span>
        <span className="block text-xs text-muted-foreground">
          {new Date(entry.occurred_at).toLocaleString(timezone ? "en-US" : undefined, { timeZone: timezone })}
        </span>
      </span>
    </li>
  );
}

/** The money an entry was rendered from, when it carried any. */
function EntryAmount({
  properties,
}: {
  properties: Record<string, unknown>;
}) {
  const minor = properties["amount_minor"];
  const currency = properties["currency"];
  if (typeof minor !== "number" || typeof currency !== "string") return null;
  return (
    <span className="font-medium tabular-nums">
      {" "}
      {formatMoney(minor, currency)}
    </span>
  );
}
