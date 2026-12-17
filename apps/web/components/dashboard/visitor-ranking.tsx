"use client";

import { ArrowDown01Icon } from "hugeicons-react";
import * as React from "react";
import { breakdownShare, BreakdownRow } from "@/components/dashboard/analytics-card";
import { HoverList } from "@/components/dashboard/hover-list";
import { ModalList } from "@/components/dashboard/see-all-modal";
import { trafficBars } from "@/lib/row-bars";

type RankingRow = Pick<
  React.ComponentProps<typeof BreakdownRow>,
  "icon" | "name" | "description" | "onSelect"
> & {
  id: string;
  visitors: number;
  views: number;
};

/** These reports have both visitor counts and additive pageviews. The
 * share always describes visitors, even when the bars rank pageviews. */
export function VisitorRanking({
  rows,
  label,
  truncated,
}: {
  rows: RankingRow[];
  label: string;
  truncated: boolean;
}) {
  const [sort, setSort] = React.useState<"visitors" | "views">("visitors");
  const ranked = [...rows].sort((a, b) => b[sort] - a[sort]);
  const bar = trafficBars(rows.map((row) => row[sort]));
  const share = breakdownShare(rows.map((row) => row.visitors), truncated);
  const showShare = rows.some((row) => share(row.visitors) !== undefined);

  function heading(key: typeof sort, name: string) {
    return (
      <button
        aria-pressed={key === sort}
        className="flex cursor-pointer items-center justify-end gap-0.5 rounded-md py-1 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring aria-pressed:text-foreground"
        onClick={() => setSort(key)}
        type="button"
      >
        {sort === key && <ArrowDown01Icon aria-hidden="true" className="size-3" />}
        {name}
      </button>
    );
  }

  return (
    <ModalList
      rows={ranked}
      label={`Search ${label.toLowerCase()}`}
      text={(row) => [row.name, row.description, row.id].join(" ")}
    >
      {(visible) => (
        <>
          <div className="flex items-center justify-between px-3 text-xs text-muted-foreground sm:px-5">
            {label}
            <div className="flex items-center gap-2">
              {heading("visitors", "Visitors")}
              {showShare && <span className="w-10 text-right" title="Share of visitor counts">Share</span>}
              <span className="flex w-14 justify-end">{heading("views", "Views")}</span>
            </div>
          </div>
          <HoverList className="[&>li>span]:rounded-[10px]">
            {visible.map((row) => (
              <BreakdownRow
                bar={bar(row[sort])}
                description={row.description}
                icon={row.icon}
                key={row.id}
                name={row.name}
                onSelect={row.onSelect}
                pct={share(row.visitors)}
                trailing={
                  <span className="min-w-14 text-right text-sm tabular-nums">
                    {row.views.toLocaleString("en-US")}
                  </span>
                }
                value={row.visitors.toLocaleString("en-US")}
                wrapName
              />
            ))}
          </HoverList>
        </>
      )}
    </ModalList>
  );
}
