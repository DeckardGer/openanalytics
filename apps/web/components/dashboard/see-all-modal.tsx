"use client";

import { Cancel01Icon, Search01Icon } from "hugeicons-react";
import { motion, type Variants } from "motion/react";
import * as React from "react";
import { ApiErrorPanel } from "@/components/dashboard/api-error";
import { FilteredRangePanel } from "@/components/dashboard/filter-context";
import type { ApiResource } from "@/hooks/use-api-resource";
import { SkeletonBar } from "@/components/ui/skeleton-reveal";
import { SquircleSurface } from "@/components/ui/squircle-card";
import {
  INTERVALS,
  useAnalyticsInterval,
} from "@/components/dashboard/interval-context";

/**
 * The shared "See all" modal: every overview card opens the same tall,
 * narrow panel — the realtime visitor modal's silhouette — with a white
 * identity band up top and the full list on the grey band below, with the
 * title and section controls always in reach.
 *
 * The list inside shows everything the card's read returned for the
 * interval the screen is on; the interval's name rides the subtitle from
 * context, so the modal never claims more range than the numbers carry.
 */

/** Bouncy pop entrance for the modal panel. */
const POP_SPRING = { type: "spring", stiffness: 400, damping: 26 } as const;

const MODAL_CONTAINER: Variants = {
  hidden: {},
  show: { transition: { staggerChildren: 0.09, delayChildren: 0.15 } },
};
const MODAL_ITEM: Variants = {
  hidden: { opacity: 0, y: 14 },
  show: {
    opacity: 1,
    y: 0,
    transition: { type: "spring", stiffness: 380, damping: 28 },
  },
};

/** The active interval's human name — "Last 7 days". */
export function useIntervalLabel(): string {
  const { interval } = useAnalyticsInterval();
  return (
    INTERVALS.find((entry) => entry.key === interval)?.label ?? "This range"
  );
}

/** Pulse rows in the list's shape, for a modal opened before its data. */
const SKELETON_WIDTHS = ["w-3/5", "w-1/2", "w-2/5", "w-1/2", "w-1/3", "w-2/5"];

export function SeeAllSkeleton() {
  return (
    <div aria-hidden="true">
      {SKELETON_WIDTHS.map((width, index) => (
        <div
          key={index}
          className="flex items-center justify-between gap-4 px-3 py-2.5"
        >
          <SkeletonBar className={`h-3.5 animate-pulse ${width}`} />
          <SkeletonBar className="h-3.5 w-10 animate-pulse" />
        </div>
      ))}
    </div>
  );
}

type Sections<Id extends string> = {
  options: readonly { id: Id; label: string; count?: number }[];
  value: Id;
  onChange: (value: Id) => void;
};

function SectionTabs<Id extends string>({
  sections: { options, value, onChange },
  panel,
  title,
}: {
  sections: Sections<Id>;
  panel: string;
  title: string;
}) {
  return (
    <div
      aria-label={title}
      className="flex flex-wrap gap-1 rounded-[17px] bg-black/4 p-1"
      role="tablist"
    >
      {options.map(({ id, label, count }, index) => (
        <button
          aria-controls={panel}
          aria-selected={value === id}
          className="flex grow cursor-pointer flex-col items-center justify-center rounded-[13px] px-1.5 py-1.5 sm:px-2 text-xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring aria-selected:bg-card aria-selected:text-foreground aria-selected:shadow-sm"
          id={panel + id}
          key={id}
          onClick={() => onChange(id)}
          onKeyDown={(event) => {
            let next;
            switch (event.key) {
              case "ArrowLeft": next = (index + options.length - 1) % options.length; break;
              case "ArrowRight": next = (index + 1) % options.length; break;
              case "Home": next = 0; break;
              case "End": next = options.length - 1; break;
              default: return;
            }
            event.preventDefault();
            const target = options[next]!;
            document.getElementById(panel + target.id)?.focus();
            onChange(target.id);
          }}
          role="tab"
          tabIndex={value === id ? 0 : -1}
          type="button"
        >
          {label}
          {count !== undefined && (
            <span className="font-normal tabular-nums text-muted-foreground">
              {count.toLocaleString("en-US")}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

/** Search only the loaded rows. Rank, bar scale and shares belong to the
 * full result and are computed by the caller before this step. */
export function ModalList<T>({
  rows,
  label,
  text,
  actions,
  children,
}: {
  rows: T[];
  label: string;
  text: (row: T) => string;
  actions?: React.ReactNode;
  children: (visible: T[]) => React.ReactNode;
}) {
  const [query, setQuery] = React.useState("");
  const searchable = rows.length > 5;
  const term = searchable ? query.trim().toLowerCase() : "";
  const visible = term ? rows.filter((row) => text(row).toLowerCase().includes(term)) : rows;
  return (
    <>
      {(searchable || actions) && (
        <div className="mb-2 flex items-center justify-end gap-1 px-1">
          {searchable && (
            <label className="flex min-w-0 flex-1 items-center gap-2 rounded-xl bg-card px-3 py-2 text-muted-foreground focus-within:ring-2 focus-within:ring-ring">
              <Search01Icon aria-hidden="true" className="size-4 shrink-0" />
              <input
                aria-label={label}
                className="min-w-0 flex-1 text-base text-foreground outline-none sm:text-sm"
                onChange={(event) => setQuery(event.target.value)}
                placeholder={label}
                type="search"
                value={query}
              />
            </label>
          )}
          {actions}
        </div>
      )}
      {term && visible.length === 0 ? (
        <p className="py-10 text-center text-sm text-muted-foreground" role="status">
          No matching rows. Try another search.
        </p>
      ) : children(visible)}
    </>
  );
}

/** Full amounts stay together, even when the currency needs a second line of cells. */
export function ModalFigures({ values }: { values: Record<string, string | number | undefined> }) {
  return (
    <dl className="mt-1.5 flex flex-wrap gap-x-2 gap-y-1 text-[13px] tabular-nums sm:gap-x-4 sm:text-sm">
      {Object.entries(values).map(([label, value]) => value !== undefined && (
        <div className="grow" key={label}>
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className="whitespace-nowrap">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function SeeAllModal<Id extends string>({
  title,
  sections,
  resource,
  subtitle,
  header,
  onClose,
  children,
}: {
  title: string;
  sections?: Sections<Id>;
  resource?: ApiResource<unknown>;
  /** One quiet line under the title — what the list is, over which range. */
  subtitle: React.ReactNode;
  /** Optional extra block in the white band (a snippet, a note). */
  header?: React.ReactNode;
  onClose: () => void;
  /** The grey band's content — the full list. */
  children: React.ReactNode;
}) {
  const panel = React.useId();
  const dialog = React.useRef<HTMLDivElement>(null);
  const close = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => {
    const previous = document.activeElement;
    close.current?.focus({ preventScroll: true });
    return () => {
      if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
    };
  }, []);

  // Keep keyboard navigation inside the dialog, including after a read
  // replaces its loading state with a new set of buttons.
  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
      if (event.key !== "Tab" || !dialog.current) return;
      const focusable = dialog.current.querySelectorAll<HTMLElement>(
        'button:enabled:not([tabindex="-1"]), a[href], input:enabled, [tabindex="0"]'
      );
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!dialog.current.contains(document.activeElement) ||
          document.activeElement === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    // z-[60]: above the floating tab bar (z-50)
    <div className="fixed inset-0 z-[60]">
      <motion.div
        key="see-all-scrim"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0, transition: { duration: 0.15 } }}
        onClick={onClose}
        className="absolute inset-0 bg-black/40"
      />
      <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-4">
        <motion.div
          key="see-all-panel"
          ref={dialog}
          role="dialog"
          aria-modal="true"
          aria-label={title}
          initial={{ opacity: 0, scale: 0.9 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.94, transition: { duration: 0.12 } }}
          transition={POP_SPRING}
          className="pointer-events-auto relative h-[min(85dvh,760px)] w-full max-w-lg rounded-[36px] shadow-[0_24px_80px_rgba(0,0,0,0.3)] sm:rounded-[48px]"
        >
          <SquircleSurface className="relative h-full w-full overflow-hidden rounded-[36px] border border-border bg-card [--card-clip-radius:20px] sm:rounded-[58px] sm:[--card-clip-handle:3px] sm:[--card-clip-radius:26px]">
            <button
              type="button"
              onClick={onClose}
              ref={close}
              aria-label="Close"
              className="absolute right-4 top-4 z-20 flex size-8 cursor-pointer items-center justify-center rounded-full bg-black/4 text-muted-foreground outline-none transition-colors hover:bg-black/8 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Cancel01Icon className="size-4" />
            </button>

            <motion.div
              variants={MODAL_CONTAINER}
              initial="hidden"
              animate="show"
              className="flex h-full flex-col bg-[#f6f6f6]"
            >
              <motion.div
                variants={MODAL_ITEM}
                className="flex max-h-[48%] shrink-0 flex-col gap-3 overflow-y-auto bg-card px-5 pb-4 pt-6 sm:px-7 sm:pt-8"
              >
                <div className="min-w-0">
                  <h2 className="pr-9 text-lg font-medium tracking-tight">{title}</h2>
                  <p className="mt-0.5 text-sm text-muted-foreground [overflow-wrap:anywhere]">
                    {subtitle}
                  </p>
                </div>
                {sections && <SectionTabs panel={panel} sections={sections} title={title} />}
              </motion.div>
              {/* Replace only the scroll area when changing sections. This
                  resets the search and scroll without losing tab focus. */}
              <div
                aria-labelledby={sections ? panel + sections.value : undefined}
                className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-width:none]"
                id={panel}
                key={sections?.value}
                role={sections ? "tabpanel" : undefined}
                tabIndex={0}
              >
                {header && <div className="bg-card px-5 pb-4 sm:px-7">{header}</div>}
                <motion.div variants={MODAL_ITEM} className="px-3 pb-6 pt-3 sm:px-4">
                  {resource?.status === "error" ? (
                    resource.error.kind === "filtered_range" ? (
                      <FilteredRangePanel />
                    ) : (
                      <ApiErrorPanel error={resource.error} onRetry={resource.retry} />
                    )
                  ) : children}
                </motion.div>
              </div>
            </motion.div>
          </SquircleSurface>
        </motion.div>
      </div>
    </div>
  );
}
