"use client";

import * as React from "react";
import { CalendarIcon } from "@/components/icons/hugeicons";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverPopup, PopoverTrigger } from "@/components/ui/popover";
import { selectTriggerVariants } from "@/components/ui/select";
import {
  browserWeekStart,
  dateToDay,
  dayLabel,
  dayToDate,
} from "@/lib/date-time-field";
import { cn } from "@/lib/utils";

/**
 * A day, picked from the app's own calendar instead of the browser's.
 *
 * The value is a `YYYY-MM-DD` string, exactly what `<input type="date">`
 * held, so a caller swaps one for the other without touching what it stores.
 * The trigger wears the select's frame, so a form that has both reads as one
 * set of controls; the calendar opens in the app's popover, starts the week
 * where the visitor's locale does (as the native picker did), and moves by
 * keyboard the way any grid does — arrows, Home/End, PageUp/PageDown.
 *
 * `min` and `max` bound it like the native attributes: days outside are
 * shown but cannot be picked, and the months past them cannot be reached.
 */
export function DateField({
  id,
  value,
  onChange,
  label,
  min,
  max,
  today,
  disabled = false,
  invalid = false,
  placeholder = "Pick a day",
  size = "default",
  className,
}: {
  id?: string;
  /** `YYYY-MM-DD`, or "" for no day yet. */
  value: string;
  onChange: (day: string) => void;
  /** The field's name for a screen reader; the chosen day is read after it. */
  label: string;
  min?: string;
  max?: string;
  /** The day to mark as today, when "today" is not the machine's (`YYYY-MM-DD`). */
  today?: string;
  disabled?: boolean;
  invalid?: boolean;
  placeholder?: string;
  size?: "sm" | "default";
  className?: string;
}) {
  const [open, setOpen] = React.useState(false);
  const gridRef = React.useRef<HTMLDivElement>(null);
  const selected = dayToDate(value);
  const minDate = min ? dayToDate(min) : undefined;
  const maxDate = max ? dayToDate(max) : undefined;
  const todayDate = today ? dayToDate(today) : undefined;
  const disabledDays = [
    ...(minDate ? [{ before: minDate }] : []),
    ...(maxDate ? [{ after: maxDate }] : []),
  ];

  return (
    <Popover onOpenChange={setOpen} open={open}>
      <PopoverTrigger
        aria-invalid={invalid || undefined}
        aria-label={value ? `${label}: ${dayLabel(value, "long")}` : label}
        className={cn(
          selectTriggerVariants({ size }),
          "min-w-0 cursor-pointer data-popup-open:border-ring",
          className
        )}
        data-slot="date-field"
        disabled={disabled}
        id={id}
        type="button"
      >
        <span
          className={cn(
            "flex-1 truncate tabular-nums",
            !value && "text-muted-foreground/72"
          )}
        >
          {value ? dayLabel(value) : placeholder}
        </span>
        <CalendarIcon aria-hidden="true" className="-me-1 size-4 opacity-70" />
      </PopoverTrigger>
      <PopoverPopup
        align="start"
        // Focus lands on the chosen day (or today), not the month's arrows,
        // so the arrow keys move through days from the first press.
        initialFocus={() =>
          gridRef.current?.querySelector<HTMLElement>(
            "[data-selected] button, [data-today] button, td[data-day] button:not([disabled])"
          ) ?? true
        }
        positionerClassName="z-[70]"
      >
        <div ref={gridRef}>
          {open ? (
            <Calendar
              defaultMonth={selected ?? maxDate ?? todayDate}
              disabled={disabledDays}
              endMonth={maxDate}
              mode="single"
              onSelect={(date: Date | undefined) => {
                if (!date) return;
                onChange(dateToDay(date));
                setOpen(false);
              }}
              required
              selected={selected}
              startMonth={minDate}
              today={todayDate}
              weekStartsOn={browserWeekStart()}
            />
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
