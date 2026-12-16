import type { Metadata } from "next";
import { VisitorsBoard } from "@/components/dashboard/visitors-board";

export const metadata: Metadata = {
  title: "Visitors | Open Analytics",
};

/**
 * Visitor search and browse (`POST .../analytics/visitors/search`). Any
 * member's, like every per-visitor read on the dashboard; the money on it is
 * an owner's.
 */
export default function VisitorsPage() {
  return (
    <div className="flex flex-col gap-6">
      <div className="mx-auto w-full max-w-2xl">
        <h1 className="text-xl font-medium tracking-tight">Visitors</h1>
      </div>
      <VisitorsBoard />
    </div>
  );
}
