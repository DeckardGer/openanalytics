"use client";

import * as React from "react";
import { MentionGlyph } from "@/components/dashboard/chart-marker-glyphs";
import { MentionAvatar } from "@/components/dashboard/mention-avatar";
import {
  DeleteIcon,
  FlagIcon,
  PencilEditIcon,
  PlusIcon,
  XIcon,
} from "@/components/icons/hugeicons";
import { Button } from "@/components/ui/button";
import { DateField } from "@/components/ui/date-field";
import { Textarea } from "@/components/ui/textarea";
import { TimeField } from "@/components/ui/time-field";
import type { ChartNote } from "@/lib/api";
import {
  fromZonedInput,
  type NoteLanding,
  type NoteLandingAction,
  type NoteLandingView,
  normalizeNoteText,
  NOTE_TEXT_MAX,
  noteTextLength,
  noteTextProblem,
  toZonedInput,
} from "@/lib/chart-notes";
import { parseTime, todayIn } from "@/lib/date-time-field";
import { cn } from "@/lib/utils";

/**
 * Chart notes on the dashboard: the section a marker's popover shows, and the
 * one form that adds or edits a note, in the popover and behind the legend's
 * "Add note" button alike.
 *
 * Presentational: the writes come in as `actions`, already bound to the site,
 * and a viewer gets `actions: null`, so their popover has nothing to click.
 * Nothing is shown before the server confirms; a failed write keeps the form
 * open with the reason above its buttons.
 */

/** The writes a member with `site:settings` may make; null for a viewer. */
export type NoteActions = {
  /** The zone the chart is drawn in; the form's time field uses its clock. */
  timeZone: string;
  create: (body: { at: string; text: string }) => Promise<void>;
  update: (id: string, body: { at?: string; text?: string }) => Promise<void>;
  remove: (id: string) => Promise<void>;
  /** A failed write, in words for the person who tried it. */
  describeError: (raised: unknown) => string;
};

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

const FORM_ID_PREFIX = "chart-note";

/** From here on the counter is read out as it changes; below it, it is quiet. */
const NOTE_TEXT_ANNOUNCE_FROM = 260;

export function NoteForm({
  timeZone,
  initialAtMs,
  initialText = "",
  submitLabel,
  onSubmit,
  onCancel,
}: {
  timeZone: string;
  initialAtMs: number;
  initialText?: string;
  submitLabel: string;
  /**
   * Resolves once the server confirmed; rejects with the reason shown.
   * `atChanged` is whether the time field differs from where it started, to
   * the minute it shows: a note pinned at 09:00:30 opens at 09:00, and saving
   * only new text must not move it.
   */
  onSubmit: (body: { atMs: number; atChanged: boolean; text: string }) => Promise<void>;
  onCancel: () => void;
}) {
  const id = `${FORM_ID_PREFIX}-${React.useId()}`;
  const [initialWhen] = React.useState(() => toZonedInput(initialAtMs, timeZone));
  // The day and the time are two fields now, the app's own rather than the
  // browser's `datetime-local`; together they make the same wall-clock
  // value it held ("2026-07-11T12:00"), read on the chart's zone as before.
  const [day, setDay] = React.useState(() => initialWhen.slice(0, 10));
  const [time, setTime] = React.useState(() => initialWhen.slice(11));
  // The calendar marks today on the chart's clock, read once as the form opens.
  const [today] = React.useState(() => todayIn(Date.now(), timeZone));
  const typedTime = parseTime(time);
  const when = typedTime === null ? "" : `${day}T${typedTime}`;
  const [text, setText] = React.useState(initialText);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const textRef = React.useRef<HTMLTextAreaElement | null>(null);

  const atMs = fromZonedInput(when, timeZone);
  const problem = noteTextProblem(text);
  const length = noteTextLength(text);
  const over = length > NOTE_TEXT_MAX;

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (atMs === null || problem !== null || busy) return;
    // Save is about to wait disabled, and a disabled button drops focus to
    // the page, which the popover answers by taking focus to its container a
    // frame later, over wherever the close puts it. The text field stays
    // usable while the save waits, so focus waits there.
    const active = document.activeElement;
    if (active instanceof HTMLButtonElement && active.type === "submit") {
      textRef.current?.focus({ preventScroll: true });
    }
    setBusy(true);
    setError(null);
    onSubmit({ atMs, atChanged: when !== initialWhen, text }).then(
      () => setBusy(false),
      (raised: unknown) => {
        setBusy(false);
        setError(raised instanceof Error ? raised.message : String(raised));
      }
    );
  };

  return (
    <form
      className="flex flex-col gap-2.5"
      onKeyDown={(event) => {
        // Escape leaves the form, not the whole popover.
        if (event.key === "Escape") {
          event.stopPropagation();
          onCancel();
        }
      }}
      onSubmit={submit}
    >
      <div className="flex flex-col gap-1">
        <div className="flex items-baseline justify-between gap-2 text-xs">
          <label className="font-medium" htmlFor={`${id}-when`}>
            When
          </label>
          <span className="truncate text-muted-foreground">{timeZone}</span>
        </div>
        <div className="flex gap-1.5">
          <DateField
            className="flex-1"
            id={`${id}-when`}
            label="Date"
            onChange={setDay}
            size="sm"
            today={today}
            value={day}
          />
          <TimeField label="Time" onChange={setTime} size="sm" value={time} />
        </div>
      </div>
      <div className="flex flex-col gap-1">
        <div className="flex items-baseline justify-between gap-2 text-xs">
          <label className="font-medium" htmlFor={`${id}-text`}>
            Note
          </label>
          <span
            className={cn("tabular-nums", over ? "text-destructive-foreground" : "text-muted-foreground")}
            id={`${id}-count`}
          >
            {length}/{NOTE_TEXT_MAX}
          </span>
          {/* Read out only near the limit: a count announced on every
              keystroke from the first would drown the typing. */}
          <span aria-live="polite" className="sr-only">
            {length >= NOTE_TEXT_ANNOUNCE_FROM ? `${length} of ${NOTE_TEXT_MAX} characters` : ""}
          </span>
        </div>
        <Textarea
          aria-describedby={`${id}-count`}
          aria-invalid={over || problem === "control_characters" || undefined}
          autoFocus
          id={`${id}-text`}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            // ⌘/Ctrl+Enter saves, as in most note fields; Enter is a new line.
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
          placeholder="Launched the new pricing page"
          ref={textRef}
          rows={3}
          size="sm"
          value={text}
        />
      </div>
      {error ? (
        <p className="text-xs leading-5 text-destructive-foreground" role="alert">
          {error}
        </p>
      ) : null}
      <div className="flex justify-end gap-1.5">
        <Button onClick={onCancel} size="xs" type="button" variant="ghost">
          Cancel
        </Button>
        <Button
          disabled={atMs === null || problem !== null}
          loading={busy}
          size="xs"
          type="submit"
        >
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}

/**
 * A note's pencil or trash: a small icon button at the end of its top line,
 * quiet until pointed at. `danger` turns the trash red under the pointer.
 * The name a screen reader hears is `aria-label`; `title` is the word a
 * pointer gets on hover.
 */
function IconAction({
  children,
  className,
  danger = false,
  ...props
}: React.ComponentProps<"button"> & { danger?: boolean }) {
  // `ref` is an ordinary prop in React 19, carried by the spread below.
  return (
    <button
      className={cn(
        "flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none transition-colors duration-150 ease-out focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-3.5",
        danger
          ? "[@media(hover:hover)]:hover:bg-destructive/8 [@media(hover:hover)]:hover:text-destructive-foreground"
          : "[@media(hover:hover)]:hover:bg-black/5 [@media(hover:hover)]:hover:text-foreground",
        className
      )}
      type="button"
      {...props}
    >
      {children}
    </button>
  );
}

/**
 * The marker popover's first line: the day, then what it holds, each count
 * by its own mark ("Wed, Nov 18 · 2 mentions · 1 note"). One quiet line in
 * place of a heading per kind, so the notes themselves are what reads first.
 */
export function MarkerDayHeader({
  day,
  notes,
  mentions,
}: {
  /** "Wed, Nov 18" — the chart tooltip's own title for the bucket. */
  day: string;
  notes: number;
  mentions: number;
}) {
  const counts = [
    mentions > 0
      ? {
          key: "mention",
          mark: <MentionGlyph />,
          words: plural(mentions, "mention", "mentions"),
        }
      : null,
    notes > 0
      ? {
          key: "note",
          mark: <FlagIcon aria-hidden="true" className="block" size={12} strokeWidth={2} />,
          words: plural(notes, "note", "notes"),
        }
      : null,
  ].filter((entry) => entry !== null);
  return (
    <p className="flex flex-wrap items-center gap-x-1.5 text-xs leading-5 text-muted-foreground">
      <span className="font-medium text-foreground/80">{day}</span>
      {counts.map((count) => (
        <React.Fragment key={count.key}>
          <span aria-hidden="true">·</span>
          <span className="inline-flex items-center gap-1">
            <span aria-hidden="true" className="flex size-3 items-center justify-center">
              {count.mark}
            </span>
            {count.words}
          </span>
        </React.Fragment>
      ))}
    </p>
  );
}

type Mode =
  | { kind: "idle" }
  | { kind: "adding" }
  | { kind: "editing"; id: string }
  | { kind: "deleting"; id: string; busy: boolean; error: string | null };

/**
 * Where focus goes after the next render: the button that opened a form or a
 * confirmation once it closes, or the confirmation's Cancel once it opens.
 */
type FocusTarget =
  | { kind: "edit"; id: string }
  | { kind: "delete"; id: string }
  | { kind: "add" }
  | { kind: "confirm" };

/**
 * A bucket's notes in its marker popover. Each note is a small top line (the
 * author's initials, name and time) over its text, which is the one thing at
 * reading size; a hairline parts one note from the next, and there is no
 * heading (the popover's `MarkerDayHeader` counts them). With `actions`, each
 * note's line ends in a pencil and a trash, shown while the note is hovered or
 * holds focus and always on a touch screen, and the bucket gets a full-width
 * "Add note" that starts at the bucket's own start. Delete asks in place.
 *
 * `onEngagedChange` tells the popover a form or a confirmation is open, so a
 * pointer drifting off it does not throw away what was typed.
 *
 * Focus follows the person: a confirmation opens on its Cancel, and a form or
 * confirmation that closes hands focus back to the button that opened it, or
 * to "Add note" when that button went with its note. It never drops to the
 * page, where the popover would read it as focus leaving and close.
 */
export function NotesSection({
  notes,
  bucketStartMs,
  timeLabel,
  actions,
  onEngagedChange,
}: {
  notes: readonly ChartNote[];
  bucketStartMs: number;
  /** "14:15" — a note's time, in the chart's zone. */
  timeLabel: (date: Date) => string;
  actions: NoteActions | null;
  onEngagedChange?: (engaged: boolean) => void;
}) {
  const [mode, setModeState] = React.useState<Mode>({ kind: "idle" });
  const setMode = (next: Mode) => {
    setModeState(next);
    onEngagedChange?.(next.kind !== "idle");
  };

  const editButtons = React.useRef(new Map<string, HTMLButtonElement>());
  const deleteButtons = React.useRef(new Map<string, HTMLButtonElement>());
  const addButton = React.useRef<HTMLButtonElement | null>(null);
  const confirmCancel = React.useRef<HTMLButtonElement | null>(null);
  const confirmGroup = React.useRef<HTMLDivElement | null>(null);
  const focusNext = React.useRef<FocusTarget | null>(null);
  // Whether focus is somewhere in this section, or was until the element
  // holding it was removed (which moves it to the page, not anywhere else).
  const holdsFocus = React.useRef(false);

  /** Back to idle, and focus to `opener` (or "Add note" if it is gone). */
  const close = (opener: FocusTarget) => {
    focusNext.current = opener;
    setMode({ kind: "idle" });
  };

  // After every render, before paint: a form or confirmation that just
  // closed has unmounted whatever held focus.
  //
  // The dashboard drops a deleted or moved note from its list a render before
  // the write's promise lets the close run, so the row holding focus can go
  // on its own. Focus then sits on the page, and the popover would take it to
  // its container on the next frame; catching it here, in the same commit,
  // keeps it in the section.
  React.useLayoutEffect(() => {
    const lost =
      holdsFocus.current &&
      (document.activeElement === null || document.activeElement === document.body);
    const target = focusNext.current ?? (lost ? ({ kind: "add" } as const) : null);
    if (target === null) return;
    focusNext.current = null;
    const element =
      target.kind === "edit"
        ? editButtons.current.get(target.id)
        : target.kind === "delete"
          ? deleteButtons.current.get(target.id)
          : target.kind === "confirm"
            ? confirmCancel.current
            : null;
    (element ?? addButton.current)?.focus();
  });

  if (notes.length === 0 && actions === null) return null;

  const fail = (raised: unknown) =>
    new Error(actions ? actions.describeError(raised) : String(raised));

  return (
    <section
      className="flex flex-col"
      onBlur={(event) => {
        // Only a move to a real element elsewhere is leaving; a removed
        // element blurs to nothing.
        const next = event.relatedTarget;
        if (next !== null && !event.currentTarget.contains(next)) holdsFocus.current = false;
      }}
      onFocus={() => {
        holdsFocus.current = true;
      }}
    >
      {notes.length > 0 ? (
        // One left edge for every line in the popover: no indent under a
        // heading, and a hairline between notes instead of a gap.
        <ul className="flex flex-col divide-y divide-border">
          {notes.map((note) => {
            const at = new Date(note.at);
            if (actions && mode.kind === "editing" && mode.id === note.id) {
              return (
                <li className="py-2.5 first:pt-0 last:pb-0" key={note.id}>
                  <NoteForm
                    initialAtMs={at.getTime()}
                    initialText={note.text}
                    onCancel={() => close({ kind: "edit", id: note.id })}
                    onSubmit={async ({ atMs, atChanged, text }) => {
                      // Only what changed: the time when its field was
                      // touched, the text when it differs once stored.
                      const body = {
                        ...(atChanged ? { at: new Date(atMs).toISOString() } : {}),
                        ...(normalizeNoteText(text) === note.text ? {} : { text }),
                      };
                      if (body.at !== undefined || body.text !== undefined) {
                        try {
                          await actions.update(note.id, body);
                        } catch (raised) {
                          throw fail(raised);
                        }
                      }
                      close({ kind: "edit", id: note.id });
                    }}
                    submitLabel="Save"
                    timeZone={actions.timeZone}
                  />
                </li>
              );
            }
            const deleting = mode.kind === "deleting" && mode.id === note.id ? mode : null;
            const author = note.created_by?.name?.trim() || null;
            const excerpt = note.text.slice(0, 40);
            return (
              <li
                className="group/note flex flex-col gap-1 py-2.5 first:pt-0 last:pb-0"
                key={note.id}
              >
                <div
                  className="flex min-h-6 items-center gap-2 text-xs leading-5 text-muted-foreground"
                  data-note-meta=""
                >
                  {author ? (
                    <MentionAvatar
                      author={{ name: author, handle: "", avatar_url: null }}
                      size={20}
                    />
                  ) : null}
                  <span className="min-w-0 truncate">
                    {author ? (
                      <>
                        <span className="font-medium text-foreground/80">{author}</span>
                        {" · "}
                      </>
                    ) : null}
                    <span className="tabular-nums">{timeLabel(at)}</span>
                  </span>
                  {actions && !deleting ? (
                    // Out of the way until the note is pointed at or holds
                    // focus; a touch screen has no hover, so there they stay.
                    <span
                      className="-my-0.5 -mr-1 ml-auto flex shrink-0 items-center gap-0.5 transition-opacity duration-150 ease-out group-focus-within/note:opacity-100 group-hover/note:opacity-100 [@media(hover:hover)]:opacity-0"
                      data-note-actions=""
                    >
                      <IconAction
                        aria-label={`Edit note: ${excerpt}`}
                        onClick={() => setMode({ kind: "editing", id: note.id })}
                        ref={(node) => {
                          // Runs when React attaches the button, never in render.
                          if (node) editButtons.current.set(note.id, node);
                          else editButtons.current.delete(note.id);
                        }}
                        title="Edit note"
                      >
                        <PencilEditIcon aria-hidden="true" />
                      </IconAction>
                      <IconAction
                        aria-label={`Delete note: ${excerpt}`}
                        danger
                        onClick={() => {
                          focusNext.current = { kind: "confirm" };
                          setMode({ kind: "deleting", id: note.id, busy: false, error: null });
                        }}
                        ref={(node) => {
                          if (node) deleteButtons.current.set(note.id, node);
                          else deleteButtons.current.delete(note.id);
                        }}
                        title="Delete note"
                      >
                        <DeleteIcon aria-hidden="true" />
                      </IconAction>
                    </span>
                  ) : null}
                </div>
                <p
                  className="whitespace-pre-line text-sm leading-5 text-foreground select-text [overflow-wrap:anywhere]"
                  data-note-text=""
                >
                  {note.text}
                </p>
                {actions && deleting ? (
                  <div
                    className="mt-1 flex flex-col gap-1.5 rounded-md bg-destructive/6 px-2 py-1.5 outline-none"
                    onKeyDown={(event) => {
                      // Escape leaves the confirmation, not the whole popover.
                      if (event.key !== "Escape") return;
                      event.stopPropagation();
                      if (!deleting.busy) close({ kind: "delete", id: note.id });
                    }}
                    ref={confirmGroup}
                    role="group"
                    aria-busy={deleting.busy || undefined}
                    aria-label="Confirm delete"
                    // Focus waits here while the delete runs (see below).
                    tabIndex={-1}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-xs leading-5 font-medium">Delete this note?</p>
                      <div className="flex shrink-0 gap-1">
                        <Button
                          onClick={() => close({ kind: "delete", id: note.id })}
                          ref={confirmCancel}
                          size="xs"
                          variant="ghost"
                        >
                          Cancel
                        </Button>
                        <Button
                          loading={deleting.busy}
                          onClick={() => {
                            // This button waits disabled; a focused button that
                            // turns disabled drops focus to the page, and the
                            // popover would take it from there. The
                            // confirmation itself holds it instead.
                            confirmGroup.current?.focus({ preventScroll: true });
                            setMode({ ...deleting, busy: true, error: null });
                            actions.remove(note.id).then(
                              // The note's own buttons went with it.
                              () => close({ kind: "add" }),
                              (raised: unknown) => {
                                focusNext.current = { kind: "confirm" };
                                setMode({ ...deleting, busy: false, error: fail(raised).message });
                              }
                            );
                          }}
                          size="xs"
                          variant="destructive"
                        >
                          Delete
                        </Button>
                      </div>
                    </div>
                    {deleting.error ? (
                      <p className="text-xs leading-5 text-destructive-foreground" role="alert">
                        {deleting.error}
                      </p>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {actions && mode.kind === "adding" ? (
        <div className={cn(notes.length > 0 && "mt-2.5 border-t border-border pt-2.5")}>
          <NoteForm
            initialAtMs={bucketStartMs}
            onCancel={() => close({ kind: "add" })}
            onSubmit={async ({ atMs, text }) => {
              try {
                await actions.create({ at: new Date(atMs).toISOString(), text });
              } catch (raised) {
                throw fail(raised);
              }
              close({ kind: "add" });
            }}
            submitLabel="Add note"
            timeZone={actions.timeZone}
          />
        </div>
      ) : null}
      {actions && mode.kind !== "adding" ? (
        <Button
          className={cn(
            "w-full border border-border text-foreground/80 [@media(hover:hover)]:hover:bg-black/4",
            notes.length > 0 && "mt-3"
          )}
          onClick={() => setMode({ kind: "adding" })}
          ref={addButton}
          size="xs"
          variant="ghost"
        >
          <PlusIcon aria-hidden="true" className="size-3.5" />
          Add note
        </Button>
      ) : null}
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* After a save: where the note went                                   */
/* ------------------------------------------------------------------ */

/** A confirmed save, and what is left to show about it. */
export type LandedNote<K extends string = string> = NoteLanding<K> & {
  /** One per save, so a second save to the same moment rings again. */
  key: number;
  /** The marker's ring is still to play (or playing). */
  ring: boolean;
  /** The person put the notice away, or acted on it. */
  dismissed: boolean;
};

/**
 * A ring that never draws (its bucket is not on screen, or the person moved
 * to a range that does not hold it) stops waiting after this long, so a
 * range picked much later does not ring a note saved long before.
 */
const RING_WAIT_MS = 15_000;

/**
 * The dashboard's note writes, wrapped to remember where each confirmed save
 * put its note: a new note, and an edit that moved one (an edit of the text
 * alone stays where it was, and says nothing). A failed save remembers
 * nothing; its form shows the reason.
 *
 * `landingFor` is asked at the moment of the save, with the range on screen
 * then. What to show is worked out at render from `landed` and what the
 * chart draws (`noteLandingView`).
 */
export function useNoteLanding<K extends string>({
  actions,
  landingFor,
}: {
  actions: NoteActions | null;
  landingFor: (atMs: number) => NoteLanding<K>;
}): {
  actions: NoteActions | null;
  landed: LandedNote<K> | null;
  /** The ring for save `key` has played (or will not). */
  endRing: (key: number) => void;
  dismiss: () => void;
} {
  const [landed, setLanded] = React.useState<LandedNote<K> | null>(null);
  const counter = React.useRef(0);
  const timers = React.useRef(new Set<ReturnType<typeof setTimeout>>());

  React.useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending) clearTimeout(timer);
      pending.clear();
    };
  }, []);

  const endRing = React.useCallback((key: number) => {
    setLanded((current) =>
      current && current.key === key && current.ring ? { ...current, ring: false } : current
    );
  }, []);

  const dismiss = React.useCallback(() => {
    setLanded((current) => (current ? { ...current, dismissed: true } : current));
  }, []);

  const wrapped = React.useMemo<NoteActions | null>(() => {
    if (actions === null) return null;
    const land = (at: string) => {
      const atMs = Date.parse(at);
      if (!Number.isFinite(atMs)) return;
      counter.current += 1;
      const key = counter.current;
      setLanded({ ...landingFor(atMs), key, ring: true, dismissed: false });
      const timer = setTimeout(() => {
        timers.current.delete(timer);
        endRing(key);
      }, RING_WAIT_MS);
      timers.current.add(timer);
    };
    return {
      ...actions,
      create: async (body) => {
        await actions.create(body);
        land(body.at);
      },
      update: async (id, body) => {
        await actions.update(id, body);
        if (body.at !== undefined) land(body.at);
      },
    };
  }, [actions, landingFor, endRing]);

  return { actions: wrapped, landed, endRing, dismiss };
}

/**
 * What a save says. A polite live region that is always in the page, so the
 * next save is heard: a note the chart draws is announced only (its marker
 * rings for the eyes); one it does not draw gets a small card with why, the
 * way to see it, and a close.
 */
export function NoteLandingStatus<K extends string>({
  view,
  onAction,
  onDismiss,
  className,
}: {
  view: NoteLandingView<K> | null;
  onAction: (action: NoteLandingAction<K>) => void;
  onDismiss: () => void;
  className?: string;
}) {
  const notice = view?.kind === "notice" ? view : null;
  return (
    <div
      aria-live="polite"
      className={cn(
        notice
          ? "flex max-w-[calc(100%-1.5rem)] items-center gap-1 rounded-lg border bg-popover py-1 pr-1 pl-2.5 text-xs text-popover-foreground shadow-md/5"
          : "sr-only",
        className
      )}
      role="status"
    >
      {view?.kind === "shown" ? <span className="sr-only">{view.message}</span> : null}
      {notice ? (
        <>
          <FlagIcon
            aria-hidden="true"
            className="block shrink-0 text-muted-foreground"
            size={12}
            strokeWidth={2}
          />
          <span className="min-w-0 px-1 leading-5">{notice.message}</span>
          {notice.action ? (
            <Button
              className="shrink-0 text-foreground [@media(hover:hover)]:hover:bg-black/5"
              onClick={() => onAction(notice.action as NoteLandingAction<K>)}
              size="xs"
              variant="ghost"
            >
              {notice.action.label}
            </Button>
          ) : null}
          <IconAction aria-label="Dismiss" className="shrink-0" onClick={onDismiss} title="Dismiss">
            <XIcon aria-hidden="true" />
          </IconAction>
        </>
      ) : null}
    </div>
  );
}
