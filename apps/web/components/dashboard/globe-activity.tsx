"use client";

import { ArrowDown01Icon, Target01Icon } from "hugeicons-react";
import { AnimatePresence, motion } from "motion/react";
import * as React from "react";
import {
  secondsSince,
  timeAgo,
  useClockBucket,
} from "@/components/dashboard/realtime-clock";
import { UserAvatar } from "@/components/ui/user-avatar";
import type { LiveActivity } from "@/lib/live-activity";
import type { RealtimeStatus } from "@/lib/realtime";
import { cn } from "@/lib/utils";

/** Rows the feed draws. Older ones are a visitor's preview away. */
const MAX_ROWS = 20;

/** What someone did, in the words the feed and the markers share. */
export function ActivityLabel({ item }: { item: LiveActivity }) {
  if (item.kind === "view") {
    return (
      <span className="truncate font-mono text-[11px] text-muted-foreground">
        {item.label}
      </span>
    );
  }
  return (
    <span className="flex min-w-0 items-center gap-1 text-xs font-medium text-primary">
      <Target01Icon aria-hidden="true" className="size-3 shrink-0" />
      <span className="truncate">{item.label}</span>
    </span>
  );
}

/**
 * The globe's running commentary: page views and events as they arrive, newest
 * on top. A row opens the same preview its marker does.
 */
export function GlobeActivity({
  activity,
  names,
  onSelect,
  online,
  selected,
  status,
}: {
  activity: readonly LiveActivity[];
  names: ReadonlyMap<string, string>;
  onSelect: (visitor: string) => void;
  online: number;
  selected: string | null;
  status: RealtimeStatus;
}) {
  const nowS = useClockBucket() * 10;
  const [open, setOpen] = React.useState(true);
  const bodyId = React.useId();
  const live = status === "live";
  const rows = activity.slice(0, MAX_ROWS);

  return (
    <section
      aria-label="Live activity"
      className={cn(
        "absolute inset-x-3 top-16 z-20 overflow-hidden rounded-2xl bg-card/90 shadow-[0_8px_24px_rgba(0,0,0,0.12)] ring-1 ring-border backdrop-blur sm:inset-x-auto sm:bottom-5 sm:left-5 sm:top-auto sm:w-72",
        // A phone has room for the feed or for a preview, not both.
        selected === null ? "" : "max-sm:hidden"
      )}
    >
      <button
        aria-controls={bodyId}
        aria-expanded={open}
        className="flex w-full cursor-pointer items-center gap-2 px-3.5 py-2.5 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={() => setOpen((value) => !value)}
        type="button"
      >
        <span
          aria-hidden="true"
          className={cn(
            "size-2 rounded-full",
            live ? "bp-pulse bg-primary" : "bg-muted-foreground"
          )}
        />
        <span className="font-medium tracking-tight">Live activity</span>
        <span className="ml-auto text-xs tabular-nums text-muted-foreground">
          {live ? `${online.toLocaleString("en-US")} online` : "Paused"}
        </span>
        <ArrowDown01Icon
          aria-hidden="true"
          className={cn(
            "size-4 text-muted-foreground transition-transform",
            open ? "" : "-rotate-90"
          )}
        />
      </button>

      <div hidden={!open} id={bodyId}>
        {rows.length === 0 ? (
          <p className="px-3.5 pb-3 text-xs leading-5 text-muted-foreground">
            Nothing in the last 15 minutes. Page views and events show up here
            as they happen.
          </p>
        ) : (
          <ul className="max-h-32 overflow-y-auto overscroll-contain px-1.5 pb-1.5 sm:max-h-80">
            <AnimatePresence initial={false}>
              {rows.map((item) => (
                <motion.li
                  animate={{ height: "auto", opacity: 1 }}
                  className="overflow-hidden"
                  exit={{ height: 0, opacity: 0 }}
                  initial={{ height: 0, opacity: 0 }}
                  key={item.id}
                  transition={{ type: "spring", stiffness: 420, damping: 38 }}
                >
                  <button
                    className={cn(
                      "flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-2 py-1.5 text-left outline-none transition-colors hover:bg-secondary focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      selected === item.visitor ? "bg-secondary" : ""
                    )}
                    onClick={() => onSelect(item.visitor)}
                    type="button"
                  >
                    <UserAvatar seed={item.visitor} size={24} />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-xs font-medium">
                        {names.get(item.visitor)}
                      </span>
                      <ActivityLabel item={item} />
                    </span>
                    <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                      {timeAgo(secondsSince(item.at, nowS))}
                    </span>
                  </button>
                </motion.li>
              ))}
            </AnimatePresence>
          </ul>
        )}
      </div>
    </section>
  );
}
