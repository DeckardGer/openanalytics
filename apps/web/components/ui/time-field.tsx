"use client";

import * as React from "react";
import { Input } from "@/components/ui/input";
import { parseTime, stepTime } from "@/lib/date-time-field";
import { cn } from "@/lib/utils";

/**
 * A time of day, typed: the app's stand-in for the hour/minute half of
 * `<input type="datetime-local">`.
 *
 * It holds the text as typed and tidies it to `HH:MM` on blur, so "905" or
 * "2:30 pm" become "09:05" and "14:30" once the person moves on. ArrowUp and
 * ArrowDown step the hour or the minute — whichever the caret is in — and
 * wrap round the day, as the native field's segments do. The clock is the
 * dashboard's 24-hour one.
 *
 * What the time means (which zone, which day) is the caller's: this only
 * ever says "HH:MM". `parseTime(value)` is null while the text is not a time,
 * and the field marks itself invalid then.
 */
export function TimeField({
  id,
  value,
  onChange,
  label,
  disabled = false,
  size = "default",
  className,
}: {
  id?: string;
  value: string;
  onChange: (text: string) => void;
  label: string;
  disabled?: boolean;
  size?: "sm" | "default";
  className?: string;
}) {
  const ref = React.useRef<HTMLInputElement>(null);
  /** After an arrow step, the part to keep selected once React re-renders. */
  const keep = React.useRef<"hour" | "minute" | null>(null);
  const valid = parseTime(value) !== null;

  React.useLayoutEffect(() => {
    const part = keep.current;
    keep.current = null;
    if (part && ref.current === document.activeElement) {
      ref.current?.setSelectionRange(part === "hour" ? 0 : 3, part === "hour" ? 2 : 5);
    }
  });

  return (
    <Input
      aria-invalid={!valid || undefined}
      aria-label={label}
      autoComplete="off"
      className={cn("w-20 shrink-0", className)}
      disabled={disabled}
      id={id}
      inputMode="numeric"
      maxLength={8}
      nativeInput
      onBlur={() => {
        const tidy = parseTime(value);
        if (tidy !== null && tidy !== value) onChange(tidy);
      }}
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={(event) => {
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        const caret = event.currentTarget.selectionStart ?? 0;
        const colon = value.indexOf(":");
        const part = caret <= (colon === -1 ? 2 : colon) ? "hour" : "minute";
        keep.current = part;
        onChange(stepTime(value, part, event.key === "ArrowUp" ? 1 : -1));
      }}
      placeholder="HH:MM"
      ref={ref}
      size={size}
      spellCheck={false}
      style={{ fontVariantNumeric: "tabular-nums" }}
      value={value}
    />
  );
}
