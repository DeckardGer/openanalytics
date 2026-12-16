import type { Metadata } from "next";
import { FirstEventGate } from "@/components/dashboard/awaiting-events";
import { FilterButton } from "@/components/dashboard/filter-builder";
import { FunnelsBoard } from "@/components/dashboard/funnels-board";
import { IntervalSelect } from "@/components/dashboard/interval-select";
import { HeaderTimezonePill } from "@/components/dashboard/timezone-pill";

export const metadata: Metadata = {
  title: "Funnels | Open Analytics",
};

/**
 * Saved funnels over the funnel CRUD (`/v1/sites/{site_id}/funnels`) and the
 * compute read (`GET .../analytics/funnel`), which takes the site's session
 * filter and the picked date range: the overview's, from the same providers
 * in the site layout. The list is any member's; defining and archiving need
 * `site:settings`.
 */
export default function FunnelsPage() {
  return (
    <div className="flex flex-col gap-6">
      {/* The clock the funnel's range is cut in, worn in the header as on
          the overview: the same provider, so a pick on either screen is
          the pick on both. */}
      <HeaderTimezonePill />
      {/* The overview's Filter button and range picker, over the same
          filter set and the same range: a funnel is read through the chips
          and over the picked range (`FunnelDetailModal`). The tab bar's
          tray shows the chips on this screen as it does on the overview. */}
      <div className="mx-auto flex w-full max-w-2xl flex-wrap items-center justify-between gap-x-4 gap-y-3">
        <h1 className="text-xl font-medium tracking-tight">Funnels</h1>
        <div className="flex flex-wrap items-center gap-2">
          <FilterButton />
          <IntervalSelect />
        </div>
      </div>
      {/* Defining a funnel over a site with no events can only compute
          zeros, so the invitation waits for something to count. */}
      <FirstEventGate surface="funnels">
        <FunnelsBoard />
      </FirstEventGate>
    </div>
  );
}
