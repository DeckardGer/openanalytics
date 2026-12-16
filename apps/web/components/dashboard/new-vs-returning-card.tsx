"use client";

import {
  UserAdd01Icon,
  UserMultipleIcon,
  UserQuestion01Icon,
  UserSwitchIcon,
} from "hugeicons-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import type * as React from "react";
import {
  AnalyticsCardBody,
  breakdownShare,
  BreakdownRow,
  useSiteAnalytics,
} from "@/components/dashboard/analytics-card";
import {
  useAnalyticsFilters,
  useRowFilter,
} from "@/components/dashboard/filter-context";
import { HoverList } from "@/components/dashboard/hover-list";
import { useAnalyticsInterval } from "@/components/dashboard/interval-context";
import { InfoTip } from "@/components/dashboard/stat-card";
import {
  SquircleCard,
  SquircleCardScroll,
} from "@/components/ui/squircle-card";
import { getNewVsReturning } from "@/lib/api";
import { MOCK_NEW_VS_RETURNING } from "@/lib/mock";
import {
  NEW_VS_RETURNING_CAVEAT,
  NEW_VS_RETURNING_TOO_LONG,
  newVsReturningSpanTooLong,
  visitorTypeDetail,
  visitorTypeNote,
  visitorTypeRows,
  type VisitorType,
} from "@/lib/new-vs-returning";
import { trafficBars } from "@/lib/row-bars";

/**
 * New, returning and unknown visitors of the range, from
 * `GET /v1/sites/{site_id}/analytics/new-vs-returning`.
 *
 * Rows and nothing else, like every other card: one per visitor type, with
 * the bar and the share the other breakdowns draw, and each row a filter
 * door. Pressing "Returning" puts `Visitor type is Returning` in the chip
 * row and every other card then describes what returning visitors did; with
 * Alt it excludes the type instead.
 *
 * Two things set it apart, and both are said on the card rather than left to
 * be discovered:
 *
 * - **Unknown is an answer, not a gap.** A cookieless visitor is a different
 *   id every day, so the site cannot say whether they have been here before,
 *   and the card says "Unknown" instead of calling them new. On a cookieless
 *   site that is nearly everyone, and the line under the rows says the
 *   first-party cookie (cookie mode) is what would change it.
 * - **92 days at most.** The read is answered from the session facts, not a
 *   rollup, so past that the card says so and asks for nothing.
 */

const TYPE_ICON: Record<VisitorType, React.ReactNode> = {
  new: <UserAdd01Icon aria-hidden="true" className="size-4" />,
  returning: <UserSwitchIcon aria-hidden="true" className="size-4" />,
  unknown: <UserQuestion01Icon aria-hidden="true" className="size-4" />,
};

const noteClass = "px-5 pb-2 pt-1.5 text-xs leading-5 text-muted-foreground";

function CookielessNote() {
  const params = useParams<{ site: string }>();
  return (
    <p className={noteClass}>
      This site is cookieless: a visitor is a new id every day, so the site
      cannot tell who came back and counts them as Unknown instead of
      guessing. The{" "}
      <Link
        className="underline underline-offset-2 hover:text-foreground"
        href={`/dashboard/${params.site ?? ""}/settings`}
      >
        first-party cookie
      </Link>{" "}
      in Settings recognises visitors from the day it is turned on.
    </p>
  );
}

function PartialNote() {
  return (
    <p className={noteClass}>
      Unknown visitors arrived without the cookie (not yet consented, or
      before it was turned on), so the site cannot tell whether they came
      back.
    </p>
  );
}

export function NewVsReturningCard() {
  const { filtersParam, active } = useAnalyticsFilters();
  const rowFilter = useRowFilter();
  const { range, rangePending } = useAnalyticsInterval();
  const pastCap = !rangePending && newVsReturningSpanTooLong(range);
  const resource = useSiteAnalytics(getNewVsReturning, MOCK_NEW_VS_RETURNING, {
    filters: filtersParam,
    // Held past the cap: the api would refuse it, and the card says why.
    enabled: !pastCap,
  });
  // The api's own refusal reads the same way, for a range this card measured
  // a hair differently than the server snapped it.
  const tooLong =
    pastCap ||
    (resource.status === "error" && resource.error.kind === "filtered_range");

  return (
    <SquircleCard
      hideSeeAll
      icon={<UserMultipleIcon aria-hidden="true" />}
      title="New vs returning"
      titleAside={<InfoTip text={NEW_VS_RETURNING_CAVEAT} width="w-72" />}
    >
      {tooLong ? (
        <p className="flex h-full items-center px-5 text-sm leading-6 text-muted-foreground">
          {NEW_VS_RETURNING_TOO_LONG}
        </p>
      ) : (
        <AnalyticsCardBody
          emptyBody={
            active
              ? "No visits match these filters."
              : "No visits in this range yet."
          }
          isEmpty={(data) => visitorTypeRows(data).length === 0}
          resource={resource}
        >
          {(data) => {
            const rows = visitorTypeRows(data);
            const share = breakdownShare(
              rows.map((row) => row.visitors),
              false
            );
            const bar = trafficBars(rows.map((row) => row.visitors));
            const note = visitorTypeNote(data);
            return (
              <SquircleCardScroll>
                <HoverList>
                  {rows.map((row) => (
                    <BreakdownRow
                      bar={bar(row.visitors)}
                      icon={TYPE_ICON[row.type]}
                      key={row.type}
                      name={row.label}
                      // A filter door: the press puts this type in the chip
                      // row (Alt excludes it), unless it is already there.
                      onSelect={rowFilter("visitor_type", row.type)}
                      pct={share(row.visitors)}
                      tooltip={visitorTypeDetail(data.types[row.type])}
                      value={row.visitors.toLocaleString("en-US")}
                    />
                  ))}
                </HoverList>
                {note === "cookieless" ? <CookielessNote /> : null}
                {note === "partial" ? <PartialNote /> : null}
              </SquircleCardScroll>
            );
          }}
        </AnalyticsCardBody>
      )}
    </SquircleCard>
  );
}
