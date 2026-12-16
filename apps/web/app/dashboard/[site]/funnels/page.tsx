import type { Metadata } from "next";
import { FirstEventGate } from "@/components/dashboard/awaiting-events";
import { FilterButton } from "@/components/dashboard/filter-builder";
import { FunnelsBoard } from "@/components/dashboard/funnels-board";

export const metadata: Metadata = {
  title: "Funnels | Open Analytics",
};

/**
 * Saved funnels over the funnel CRUD (`/v1/sites/{site_id}/funnels`) and the
 * compute read (`GET .../analytics/funnel`), which takes the site's session
 * filter. The list is any member's; defining and archiving need
 * `site:settings`.
 */
export default function FunnelsPage() {
  return (
    <div className="flex flex-col gap-6">
      {/* The overview's Filter button, over the same filter set: a funnel
          is read through the chips (`FunnelDetailModal`), which the tab
          bar's tray shows on this screen as it does on the overview. */}
      <div className="mx-auto flex w-full max-w-2xl items-center justify-between gap-4">
        <h1 className="text-xl font-medium tracking-tight">Funnels</h1>
        <FilterButton />
      </div>
      {/* Defining a funnel over a site with no events can only compute
          zeros, so the invitation waits for something to count. */}
      <FirstEventGate surface="funnels">
        <FunnelsBoard />
      </FirstEventGate>
    </div>
  );
}
