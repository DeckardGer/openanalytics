import { MentionsAvailabilityProbe } from "@/components/dashboard/mentions-availability";
import { FilterProvider } from "@/components/dashboard/filter-context";
import { IntervalProvider } from "@/components/dashboard/interval-context";
import { SiteLifecycleGate } from "@/components/dashboard/site-lifecycle-gate";
import { TabBar } from "@/components/dashboard/tab-bar";

/**
 * No `generateStaticParams`: the segment is a real site slug now, and the only
 * list of them is behind the session cookie, which the build has no way to
 * hold. Prerendering the mock domains would have produced static shells at
 * URLs no site answers to.
 */

export default function SiteLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    /* Here and not on the overview page, because the two consumers live in
       different trees: the cards under `children` read the clauses, and the
       tab bar renders them as its filter tray. The provider is the one
       ancestor both share. The overview, the funnels and Revenue read
       through it (`screenTakesFilters`), and the tray draws only on those;
       the Visitors tab narrows by it behind its own note and switch, and
       the other screens never send it. */
    <FilterProvider>
      {/* one step wider than the sites picker (5xl); the gate swaps the
          screens for the blocked/deleting lifecycle states (§15/§17) */}
      <div className="mx-auto w-full max-w-6xl">
        <SiteLifecycleGate>
          <MentionsAvailabilityProbe />
          {/* The date range, for the same reason the filter sits here: the
              overview and the funnels read one picked range, and moving
              between them must not drop it. Inside the gate, because the
              range waits on the site's own clock from the summary the gate
              reads. Revenue and mentions mount their own provider below
              this one, as before. */}
          <IntervalProvider>{children}</IntervalProvider>
        </SiteLifecycleGate>
      </div>
      <TabBar />
    </FilterProvider>
  );
}
