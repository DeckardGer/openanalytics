// @vitest-environment happy-dom
import { act, createElement, useState, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { ChartNote } from "@/lib/api"
import {
  MarkerDayHeader,
  NoteForm,
  NoteLandingStatus,
  NotesSection,
  useNoteLanding,
  type NoteActions,
} from "./chart-notes"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const note = (overrides: Partial<ChartNote> = {}): ChartNote => ({
  id: "0190a3b4-0000-7000-8000-000000000001",
  at: "2026-07-11T09:00:00.000Z",
  text: "Launch post went live\nsecond line",
  created_by: { name: "Ada Lovelace" },
  created_at: "2026-07-11T09:05:00.000Z",
  updated_at: "2026-07-11T09:05:00.000Z",
  ...overrides,
})

const actions = () => ({
  timeZone: "Europe/Istanbul",
  create: vi.fn<NoteActions["create"]>(async () => {}),
  update: vi.fn<NoteActions["update"]>(async () => {}),
  remove: vi.fn<NoteActions["remove"]>(async () => {}),
  describeError: () => "Couldn't save",
})

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .trim()

/** Static markup as a DOM, to ask it about one element. */
const parse = (html: string) => {
  const box = document.createElement("div")
  box.innerHTML = html
  return box
}

const section = (canWrite: boolean, notes: ChartNote[] = [note()]) =>
  renderToStaticMarkup(
    createElement(NotesSection, {
      notes,
      bucketStartMs: Date.parse("2026-07-11T00:00:00.000Z"),
      timeLabel: () => "12:00",
      actions: canWrite ? actions() : null,
    })
  )

describe("the notes in a marker's popover", () => {
  it("lists each note's text, author and time, under no heading of its own", () => {
    const out = text(section(false, [note(), note({ id: "n2", created_by: null, text: "Ghost" })]))
    // The count is the popover's header line now (`MarkerDayHeader`).
    expect(out).not.toContain("2 notes")
    expect(out).toContain("Launch post went live second line")
    expect(out).toContain("Ada Lovelace")
    expect(out).toContain("12:00")
    // A note whose author is gone names nobody, and still shows.
    expect(out).toContain("Ghost")
  })

  it("puts the author's initials, name and time on a small top line, then the text", () => {
    const card = parse(section(false)).querySelector("li") as HTMLElement
    const meta = card.querySelector("[data-note-meta]") as HTMLElement
    const body = card.querySelector("[data-note-text]") as HTMLElement
    // The meta line comes first, then the text.
    expect(meta.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // The app's initials avatar, the one the mentions above it wear.
    expect(meta.textContent).toBe("ALAda Lovelace · 12:00")
    expect(meta.className).toContain("text-xs")
    // The text is what the card is for: reading size, not the meta's.
    expect(body.className).toContain("text-sm")
    expect(body.className).toContain("text-foreground")
  })

  it("gives a note with no author no initials, only its time", () => {
    const meta = parse(section(false, [note({ created_by: null })])).querySelector("[data-note-meta]")
    expect(meta?.textContent).toBe("12:00")
  })

  it("keeps the note's own line breaks, and breaks a word too long for the card", () => {
    const html = section(false)
    expect(html).toContain("whitespace-pre-line")
    expect(html).toContain("[overflow-wrap:anywhere]")
  })

  it("draws a thin line between notes", () => {
    expect(section(false, [note(), note({ id: "n2" })])).toMatch(/<ul[^>]*class="[^"]*divide-y/)
  })

  it("gives a viewer no way to add, edit or delete", () => {
    const html = section(false)
    expect(html).not.toContain("Edit note")
    expect(html).not.toContain("Delete note")
    expect(text(html)).not.toContain("Add note")
  })

  it("gives an owner or admin edit and delete on every note, as named icons", () => {
    const html = section(true, [note(), note({ id: "n2" })])
    expect(html.match(/aria-label="Edit note: /g)).toHaveLength(2)
    expect(html.match(/aria-label="Delete note: /g)).toHaveLength(2)
    // Icons, not words: nothing reads "Edit" or "Delete" on the card.
    expect(text(html)).not.toMatch(/\b(Edit|Delete)\b/)
    // Named per note, so a screen reader hears which one it is.
    expect(html).toContain('aria-label="Edit note: Launch post went live')
    expect(html).toContain('title="Edit note"')
    expect(html).toContain('title="Delete note"')
  })

  it("shows a note's actions on hover or focus, and always on a touch screen", () => {
    const actionsClass = parse(section(true)).querySelector("[data-note-actions]")?.className ?? ""
    expect(actionsClass).toContain("[@media(hover:hover)]:opacity-0")
    expect(actionsClass).toContain("group-hover/note:opacity-100")
    expect(actionsClass).toContain("group-focus-within/note:opacity-100")
  })

  it("turns the trash red under the pointer", () => {
    const box = parse(section(true))
    const trash = box.querySelector('button[aria-label^="Delete note"]')?.className ?? ""
    const pencil = box.querySelector('button[aria-label^="Edit note"]')?.className ?? ""
    expect(trash).toContain("hover:text-destructive-foreground")
    expect(pencil).not.toContain("destructive")
  })

  it("offers an owner or admin a full-width Add note, and one in a bucket with no notes yet", () => {
    expect(section(true)).toMatch(/<button[^>]*class="[^"]*\bw-full\b[^"]*"[^>]*>(<svg[\s\S]*?<\/svg>)?Add note<\/button>/)
    expect(text(section(true, []))).toContain("Add note")
    expect(section(false, [])).toBe("")
  })
})

describe("the popover's header line", () => {
  const header = (props: Parameters<typeof MarkerDayHeader>[0]) =>
    renderToStaticMarkup(createElement(MarkerDayHeader, props))

  it("is one quiet line: the day, then how many notes, by the flag", () => {
    const html = header({ day: "Wed, Nov 18", notes: 1, mentions: 0 })
    expect(text(html)).toBe("Wed, Nov 18 · 1 note")
    expect(html).toContain("<svg")
    expect(html).toContain("text-xs")
    expect(text(header({ day: "Wed, Nov 18", notes: 3, mentions: 0 }))).toBe("Wed, Nov 18 · 3 notes")
  })

  it("counts mentions the same way, before the notes", () => {
    expect(text(header({ day: "Wed, Nov 18", notes: 1, mentions: 2 }))).toBe(
      "Wed, Nov 18 · 2 mentions · 1 note"
    )
    expect(text(header({ day: "Wed, Nov 18", notes: 0, mentions: 1 }))).toBe("Wed, Nov 18 · 1 mention")
  })
})

describe("the note form", () => {
  const form = (props: Partial<Parameters<typeof NoteForm>[0]> = {}) =>
    renderToStaticMarkup(
      createElement(NoteForm, {
        timeZone: "Europe/Istanbul",
        initialAtMs: Date.parse("2026-07-11T09:00:00.000Z"),
        submitLabel: "Add note",
        onSubmit: async () => {},
        onCancel: () => {},
        ...props,
      })
    )

  it("starts on the chart's own clock and names the zone", () => {
    const html = form()
    // 09:00 UTC is 12:00 in Istanbul.
    expect(text(html)).toContain("Sat, Jul 11, 2026")
    expect(html).toMatch(/<input[^>]*aria-label="Time"[^>]*value="12:00"/)
    expect(text(html)).toContain("Europe/Istanbul")
  })

  it("uses the app's own date and time fields, not the browser's picker", () => {
    const html = form()
    expect(html).not.toContain('type="datetime-local"')
    expect(html).toContain('aria-label="Date: Saturday, July 11, 2026"')
  })

  it("starts on the zone's day when it is not UTC's", () => {
    // 03:00 UTC on the 11th is still the 10th, 20:00, in Los Angeles.
    const html = form({
      timeZone: "America/Los_Angeles",
      initialAtMs: Date.parse("2026-07-11T03:00:00.000Z"),
    })
    expect(text(html)).toContain("Fri, Jul 10, 2026")
    expect(html).toMatch(/aria-label="Time"[^>]*value="20:00"/)
  })

  it("starts the counter at the text it was given", () => {
    const html = form({ initialText: "Launch" })
    expect(text(html)).toContain("6/280")
    expect(html).toContain("Launch</textarea>")
  })

  it("cannot be saved empty", () => {
    expect(form()).toMatch(/<button[^>]*disabled=""[^>]*type="submit"|<button[^>]*type="submit"[^>]*disabled=""/)
  })
})

/* ------------------------------------------------------------------ */
/* In a DOM: keys, limits, what an edit sends, and where focus goes    */
/* ------------------------------------------------------------------ */

let root: Root | null = null
let host: HTMLElement | null = null

afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
  root = null
  host = null
})

const mount = (element: ReactElement): HTMLElement => {
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  act(() => root?.render(element))
  return host
}

/** Types into a controlled field the way React hears it. */
const typeInto = (field: HTMLTextAreaElement | HTMLInputElement, value: string) => {
  const proto =
    field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set
  act(() => {
    setter?.call(field, value)
    field.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

const press = (target: Element, init: KeyboardEventInit) =>
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }))
  })

/** The button whose accessible name (label or text) matches. */
const buttonNamed = (scope: ParentNode, name: string | RegExp): HTMLButtonElement => {
  const matches = (value: string) =>
    typeof name === "string" ? value === name : name.test(value)
  const found = [...scope.querySelectorAll("button")].find((candidate) =>
    matches(candidate.getAttribute("aria-label") ?? candidate.textContent?.trim() ?? "")
  )
  if (!found) throw new Error(`no button named ${String(name)}`)
  return found
}

const click = async (target: HTMLElement) => {
  await act(async () => {
    target.click()
    await Promise.resolve()
  })
}

const textarea = (scope: ParentNode) => scope.querySelector("textarea") as HTMLTextAreaElement
const timeField = (scope: ParentNode) =>
  scope.querySelector('input[aria-label="Time"]') as HTMLInputElement
const dateButton = (scope: ParentNode) => buttonNamed(scope, /^Date: /)
/** A day in the open calendar, by its number in the month on show. */
const calendarDay = (day: number) => {
  const found = [...document.querySelectorAll<HTMLButtonElement>("td[data-day] button")].find(
    (button) =>
      button.closest("td")?.hasAttribute("data-outside") !== true &&
      button.textContent?.trim() === String(day)
  )
  if (!found) throw new Error(`no day ${day} in the calendar`)
  return found
}
const submitButton = (scope: ParentNode) =>
  scope.querySelector('button[type="submit"]') as HTMLButtonElement

describe("the note form, in a DOM", () => {
  const formIn = (props: Partial<Parameters<typeof NoteForm>[0]> = {}) => {
    const onSubmit = vi.fn(async () => {})
    const onCancel = vi.fn()
    const outside = vi.fn()
    const el = mount(
      createElement(
        "div",
        { onKeyDown: outside },
        createElement(NoteForm, {
          timeZone: "Europe/Istanbul",
          initialAtMs: Date.parse("2026-07-11T09:00:00.000Z"),
          submitLabel: "Add note",
          onSubmit,
          onCancel,
          ...props,
        })
      )
    )
    return { el, onSubmit, onCancel, outside }
  }

  it("leaves only the form on Escape, never the popover around it", () => {
    const { el, onCancel, outside } = formIn({ initialText: "Launch" })
    press(textarea(el), { key: "Escape" })
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(outside).not.toHaveBeenCalled()
  })

  it("saves on ⌘+Enter and Ctrl+Enter, and Enter alone is a new line", async () => {
    const { el, onSubmit } = formIn()
    typeInto(textarea(el), "Launch")
    press(textarea(el), { key: "Enter" })
    expect(onSubmit).not.toHaveBeenCalled()
    await act(async () => {
      press(textarea(el), { key: "Enter", metaKey: true })
      await Promise.resolve()
    })
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ text: "Launch" }))
    await act(async () => {
      press(textarea(el), { key: "Enter", ctrlKey: true })
      await Promise.resolve()
    })
    expect(onSubmit).toHaveBeenCalledTimes(2)
  })

  it("holds 280 characters: 280 saves, 281 does not, and the counter says so", () => {
    const { el } = formIn()
    const counter = () => el.querySelector('[id$="-count"]') as HTMLElement
    typeInto(textarea(el), "a".repeat(280))
    expect(counter().textContent).toBe("280/280")
    expect(counter().className).not.toContain("text-destructive")
    expect(textarea(el).getAttribute("aria-invalid")).toBeNull()
    expect(submitButton(el).disabled).toBe(false)

    typeInto(textarea(el), "a".repeat(281))
    expect(counter().textContent).toBe("281/280")
    expect(counter().className).toContain("text-destructive")
    expect(textarea(el).getAttribute("aria-invalid")).toBe("true")
    expect(submitButton(el).disabled).toBe(true)
  })

  it("counts a Windows line break as one character, as the server does", () => {
    // 140 + CRLF + 140: 282 raw, 281 once folded, so one over.
    const over = formIn({ initialText: `${"a".repeat(140)}\r\n${"a".repeat(140)}` })
    expect(submitButton(over.el).disabled).toBe(true)
    act(() => root?.unmount())
    host?.remove()
    // 139 + CRLF + 140: 281 raw, 280 folded, so it fits.
    const fits = formIn({ initialText: `${"a".repeat(139)}\r\n${"a".repeat(140)}` })
    expect(submitButton(fits.el).disabled).toBe(false)
  })

  it("moves the note to a day picked in the calendar, on the zone's clock", async () => {
    // Los Angeles is UTC-7 in July: the note opens on the 10th at 20:00.
    const { el, onSubmit } = formIn({
      timeZone: "America/Los_Angeles",
      initialAtMs: Date.parse("2026-07-11T03:00:00.000Z"),
      initialText: "Launch",
    })
    await click(dateButton(el))
    expect(document.querySelector('[data-slot="calendar"]')).not.toBeNull()
    // The calendar opens on the note's own day, in its month, with focus
    // on it, so the arrow keys move from there.
    expect(document.querySelector("[data-selected] button")?.textContent?.trim()).toBe("10")
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(document.activeElement?.textContent?.trim()).toBe("10")
    await click(calendarDay(12))
    // Picking a day closes the calendar and keeps the time.
    expect(document.querySelector('[data-slot="calendar"]')).toBeNull()
    expect(dateButton(el).getAttribute("aria-label")).toBe("Date: Sunday, July 12, 2026")
    expect(timeField(el).value).toBe("20:00")
    await act(async () => {
      submitButton(el).click()
      await Promise.resolve()
    })
    // 20:00 on the 12th in Los Angeles is 03:00 on the 13th in UTC.
    expect(onSubmit).toHaveBeenLastCalledWith({
      atMs: Date.parse("2026-07-13T03:00:00.000Z"),
      atChanged: true,
      text: "Launch",
    })
  })

  it("keeps the instant when the day is picked again unchanged", async () => {
    const { el, onSubmit } = formIn({ initialText: "Launch" })
    await click(dateButton(el))
    await click(calendarDay(11))
    await act(async () => {
      submitButton(el).click()
      await Promise.resolve()
    })
    expect(onSubmit).toHaveBeenLastCalledWith({
      atMs: Date.parse("2026-07-11T09:00:00.000Z"),
      atChanged: false,
      text: "Launch",
    })
  })

  it("closes only the calendar on Escape, never the form around it", async () => {
    const { el, onCancel } = formIn({ initialText: "Launch" })
    await click(dateButton(el))
    const day = document.querySelector<HTMLElement>("[data-selected] button") as HTMLElement
    press(day, { key: "Escape" })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(onCancel).not.toHaveBeenCalled()
    expect(el.querySelector("form")).not.toBeNull()
    expect(document.querySelector('[data-slot="calendar"]')).toBeNull()
  })

  it("announces the count only near the limit", () => {
    const { el } = formIn()
    const live = () => el.querySelector('[aria-live="polite"]')
    typeInto(textarea(el), "a".repeat(6))
    // Nothing is read out while there is plenty of room.
    expect(live()?.textContent ?? "").toBe("")
    typeInto(textarea(el), "a".repeat(260))
    expect(live()?.textContent).toBe("260 of 280 characters")
    typeInto(textarea(el), "a".repeat(281))
    expect(live()?.textContent).toBe("281 of 280 characters")
  })
})

describe("editing and deleting in the popover, in a DOM", () => {
  const ZONE = "Europe/Istanbul"

  /** The section over a list the writes really change, like the dashboard's. */
  function Harness({
    initial,
    writes,
    control,
  }: {
    initial: ChartNote[]
    writes: ReturnType<typeof actions> & { outside: () => void }
    control: { setNotes?: (notes: ChartNote[]) => void }
  }) {
    const [notes, setNotes] = useState(initial)
    control.setNotes = setNotes
    return createElement(
      "div",
      { onKeyDown: writes.outside },
      createElement(NotesSection, {
        notes,
        bucketStartMs: Date.parse("2026-07-11T00:00:00.000Z"),
        timeLabel: () => "12:00",
        actions: {
          ...writes,
          remove: async (id: string) => {
            await writes.remove(id)
            setNotes((current) => current.filter((entry) => entry.id !== id))
          },
        },
      })
    )
  }

  const popover = (initial: ChartNote[] = [note()]) => {
    const writes = { ...actions(), timeZone: ZONE, outside: vi.fn() }
    const control: { setNotes?: (notes: ChartNote[]) => void } = {}
    const el = mount(createElement(Harness, { initial, writes, control }))
    return { el, writes, control }
  }

  it("sends nothing for an edit that changed nothing", async () => {
    const { el, writes } = popover()
    await click(buttonNamed(el, /^Edit note/))
    await click(buttonNamed(el, "Save"))
    expect(writes.update).not.toHaveBeenCalled()
    expect(el.querySelector("form")).toBeNull()
  })

  it("keeps the time when only the text changed, even a time off the minute", async () => {
    const { el, writes } = popover([note({ at: "2026-07-11T09:00:30.000Z" })])
    await click(buttonNamed(el, /^Edit note/))
    typeInto(textarea(el), "Launch post went live")
    await click(buttonNamed(el, "Save"))
    expect(writes.update).toHaveBeenCalledWith(note().id, { text: "Launch post went live" })
  })

  it("sends the time, and only the time, when only the time changed", async () => {
    const { el, writes } = popover()
    await click(buttonNamed(el, /^Edit note/))
    typeInto(timeField(el), "13:00")
    await click(buttonNamed(el, "Save"))
    // 13:00 in Istanbul is 10:00 UTC.
    expect(writes.update).toHaveBeenCalledWith(note().id, { at: "2026-07-11T10:00:00.000Z" })
  })

  it("reads a typed time on the chart's clock, however it was typed", async () => {
    const { el, writes } = popover()
    await click(buttonNamed(el, /^Edit note/))
    typeInto(timeField(el), "2:30 pm")
    act(() => timeField(el).dispatchEvent(new FocusEvent("focusout", { bubbles: true })))
    expect(timeField(el).value).toBe("14:30")
    await click(buttonNamed(el, "Save"))
    // 14:30 in Istanbul is 11:30 UTC.
    expect(writes.update).toHaveBeenCalledWith(note().id, { at: "2026-07-11T11:30:00.000Z" })
  })

  it("will not save a time it cannot read, and says the field is wrong", async () => {
    const { el, writes } = popover()
    await click(buttonNamed(el, /^Edit note/))
    typeInto(timeField(el), "25:00")
    expect(timeField(el).getAttribute("aria-invalid")).toBe("true")
    expect(buttonNamed(el, "Save").disabled).toBe(true)
    expect(writes.update).not.toHaveBeenCalled()
  })

  it("steps the hour or the minute under the caret with the arrow keys", async () => {
    const { el } = popover()
    await click(buttonNamed(el, /^Edit note/))
    const field = timeField(el)
    field.focus()
    field.setSelectionRange(1, 1)
    press(field, { key: "ArrowUp" })
    expect(field.value).toBe("13:00")
    field.setSelectionRange(4, 4)
    press(field, { key: "ArrowDown" })
    expect(field.value).toBe("13:59")
  })

  it("asks inline before deleting, and deletes nothing until confirmed", async () => {
    // happy-dom has no `confirm`; a stand-in shows whether it was asked.
    const confirmSpy = vi.fn(() => true)
    const realConfirm = window.confirm
    window.confirm = confirmSpy
    const { el, writes } = popover()
    await click(buttonNamed(el, /^Delete note/))
    expect(el.textContent).toContain("Delete this note?")
    expect(writes.remove).not.toHaveBeenCalled()
    await click(buttonNamed(el, "Cancel"))
    expect(el.textContent).not.toContain("Delete this note?")
    expect(writes.remove).not.toHaveBeenCalled()

    await click(buttonNamed(el, /^Delete note/))
    await click(buttonNamed(el, "Delete"))
    expect(writes.remove).toHaveBeenCalledTimes(1)
    // The page's own question, never the browser's.
    expect(confirmSpy).not.toHaveBeenCalled()
    window.confirm = realConfirm
  })

  it("puts focus on Cancel when Delete asks to confirm", async () => {
    const { el } = popover()
    await click(buttonNamed(el, /^Delete note/))
    expect(document.activeElement).toBe(buttonNamed(el, "Cancel"))
  })

  it("closes only the confirmation on Escape, and returns to its Delete", async () => {
    const { el, writes } = popover()
    await click(buttonNamed(el, /^Delete note/))
    press(buttonNamed(el, "Cancel"), { key: "Escape" })
    expect(writes.outside).not.toHaveBeenCalled()
    expect(el.textContent).not.toContain("Delete this note?")
    expect(document.activeElement).toBe(buttonNamed(el, /^Delete note/))
  })

  it("returns to Edit when an edit is cancelled or saved", async () => {
    const { el } = popover([note(), note({ id: "n2", text: "Second" })])
    await click(buttonNamed(el, "Edit note: Second"))
    await click(buttonNamed(el, "Cancel"))
    expect(document.activeElement).toBe(buttonNamed(el, "Edit note: Second"))

    await click(buttonNamed(el, "Edit note: Second"))
    typeInto(textarea(el), "Second, edited")
    await click(buttonNamed(el, "Save"))
    expect(document.activeElement).toBe(buttonNamed(el, "Edit note: Second"))
  })

  it("lands on Add note once a deleted note's own buttons are gone", async () => {
    const { el, writes } = popover([note(), note({ id: "n2", text: "Second" })])
    await click(buttonNamed(el, "Delete note: Second"))
    await click(buttonNamed(el, "Delete"))
    expect(writes.remove).toHaveBeenCalledWith("n2")
    expect(el.textContent).not.toContain("Second")
    expect(document.activeElement).toBe(buttonNamed(el, "Add note"))
  })

  // A focused button that turns disabled drops focus to the page, and the
  // popover then pulls it to its own container a frame later, over wherever
  // the close put it. So nothing the section disables may hold focus.
  it("moves focus off Save before Save waits disabled", async () => {
    const { el, writes } = popover()
    writes.update.mockImplementation(() => new Promise<void>(() => {}))
    await click(buttonNamed(el, /^Edit note/))
    typeInto(textarea(el), "Changed")
    const save = buttonNamed(el, "Save")
    save.focus()
    await click(save)
    expect(save.disabled).toBe(true)
    expect(document.activeElement).toBe(textarea(el))
  })

  it("moves focus off the confirming Delete before it waits disabled", async () => {
    const { el, writes } = popover()
    writes.remove.mockImplementation(() => new Promise<void>(() => {}))
    await click(buttonNamed(el, /^Delete note/))
    const confirm = buttonNamed(el, "Delete")
    confirm.focus()
    await click(confirm)
    expect(confirm.disabled).toBe(true)
    const active = document.activeElement as HTMLElement
    expect(active.getAttribute("aria-label")).toBe("Confirm delete")
    expect(active.contains(confirm)).toBe(true)
  })

  // The dashboard drops the note from its list before the delete's promise
  // settles, so the row that held focus goes one render before the close.
  it("catches focus in the same render when the row holding it goes", async () => {
    const { el, writes, control } = popover([note(), note({ id: "n2", text: "Second" })])
    writes.remove.mockImplementation(() => new Promise<void>(() => {}))
    await click(buttonNamed(el, "Delete note: Second"))
    const confirm = buttonNamed(el, "Delete")
    confirm.focus()
    await click(confirm)
    act(() => control.setNotes?.([note()]))
    expect(document.activeElement).toBe(buttonNamed(el, "Add note"))
  })

  it("puts focus back on Cancel when a delete fails", async () => {
    const { el, writes } = popover()
    writes.remove.mockRejectedValueOnce(new Error("500"))
    await click(buttonNamed(el, /^Delete note/))
    await click(buttonNamed(el, "Delete"))
    expect(el.textContent).toContain("Couldn't save")
    expect(document.activeElement).toBe(buttonNamed(el, "Cancel"))
  })

  it("returns to Add note when adding is cancelled", async () => {
    const { el } = popover()
    await click(buttonNamed(el, "Add note"))
    await click(buttonNamed(el, "Cancel"))
    expect(document.activeElement).toBe(buttonNamed(el, "Add note"))
  })
})

describe("telling the person where a saved note went", () => {
  it("offers a range that shows a note saved outside this one", async () => {
    const onAction = vi.fn()
    const onDismiss = vi.fn()
    const el = mount(
      createElement(NoteLandingStatus, {
        view: {
          kind: "notice",
          message: "Saved for Nov 18, outside this range",
          action: { kind: "range", key: "90d", label: "Show last 90 days" },
        },
        onAction,
        onDismiss,
      })
    )
    const status = el.querySelector('[role="status"]') as HTMLElement
    expect(status.textContent).toContain("Saved for Nov 18, outside this range")
    await click(buttonNamed(el, "Show last 90 days"))
    expect(onAction).toHaveBeenCalledWith({ kind: "range", key: "90d", label: "Show last 90 days" })
    await click(buttonNamed(el, "Dismiss"))
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })

  it("only tells a screen reader when the note is on the chart", () => {
    const el = mount(
      createElement(NoteLandingStatus, {
        view: { kind: "shown", message: "Note saved for Dec 12" },
        onAction: () => {},
        onDismiss: () => {},
      })
    )
    const status = el.querySelector('[role="status"]') as HTMLElement
    expect(status.textContent).toBe("Note saved for Dec 12")
    expect(status.querySelector(".sr-only")?.textContent).toBe("Note saved for Dec 12")
    expect(el.querySelectorAll("button")).toHaveLength(0)
  })

  it("keeps its live region in the page with nothing to say, so the next save is heard", () => {
    const el = mount(
      createElement(NoteLandingStatus, { view: null, onAction: () => {}, onDismiss: () => {} })
    )
    expect(el.querySelector('[role="status"]')?.textContent).toBe("")
  })

  /** The hook over writes that succeed or fail, its answer kept for the test. */
  function landingHarness(write: { fail?: boolean } = {}) {
    const base = actions()
    if (write.fail) base.create.mockRejectedValue(new Error("500"))
    const seen: { current: ReturnType<typeof useNoteLanding> | null } = { current: null }
    const landingFor = vi.fn((atMs: number) => ({
      atMs,
      inRange: false,
      rangeKey: "7d",
      widen: { key: "30d", label: "Last 30 days" },
    }))
    function Harness() {
      seen.current = useNoteLanding({ actions: base, landingFor })
      return null
    }
    mount(createElement(Harness))
    return { base, seen, landingFor }
  }

  it("records where a new note landed once the server has it", async () => {
    const { seen, landingFor } = landingHarness()
    await act(async () => {
      await seen.current?.actions?.create({ at: "2026-11-18T09:00:00.000Z", text: "Launch" })
    })
    expect(landingFor).toHaveBeenCalledWith(Date.parse("2026-11-18T09:00:00.000Z"))
    expect(seen.current?.landed).toMatchObject({
      atMs: Date.parse("2026-11-18T09:00:00.000Z"),
      rangeKey: "7d",
      ring: true,
      dismissed: false,
    })
  })

  it("records an edit that moved a note, and not one that only changed its text", async () => {
    const { seen } = landingHarness()
    await act(async () => {
      await seen.current?.actions?.update("n1", { text: "Reworded" })
    })
    expect(seen.current?.landed).toBeNull()
    await act(async () => {
      await seen.current?.actions?.update("n1", { at: "2026-12-01T10:00:00.000Z" })
    })
    expect(seen.current?.landed?.atMs).toBe(Date.parse("2026-12-01T10:00:00.000Z"))
  })

  it("records nothing for a save that failed", async () => {
    const { seen } = landingHarness({ fail: true })
    await act(async () => {
      await seen.current?.actions?.create({ at: "2026-11-18T09:00:00.000Z", text: "x" }).catch(() => {})
    })
    expect(seen.current?.landed).toBeNull()
  })

  it("ends the ring when its animation ends, or after a while if it never draws", async () => {
    vi.useFakeTimers()
    try {
      const { seen } = landingHarness()
      await act(async () => {
        await seen.current?.actions?.create({ at: "2026-11-18T09:00:00.000Z", text: "a" })
      })
      const first = seen.current?.landed?.key as number
      act(() => seen.current?.endRing(first))
      expect(seen.current?.landed?.ring).toBe(false)

      await act(async () => {
        await seen.current?.actions?.create({ at: "2026-11-19T09:00:00.000Z", text: "b" })
      })
      expect(seen.current?.landed?.ring).toBe(true)
      // A stale end, from the ring before, leaves this one alone.
      act(() => seen.current?.endRing(first))
      expect(seen.current?.landed?.ring).toBe(true)
      act(() => {
        vi.advanceTimersByTime(15_000)
      })
      expect(seen.current?.landed?.ring).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it("puts the notice away when dismissed", async () => {
    const { seen } = landingHarness()
    await act(async () => {
      await seen.current?.actions?.create({ at: "2026-11-18T09:00:00.000Z", text: "a" })
    })
    act(() => seen.current?.dismiss())
    expect(seen.current?.landed?.dismissed).toBe(true)
  })

  it("gives a viewer nothing to wrap", () => {
    const seen: { current: ReturnType<typeof useNoteLanding> | null } = { current: null }
    function Harness() {
      seen.current = useNoteLanding({ actions: null, landingFor: () => {
        throw new Error("never asked")
      } })
      return null
    }
    mount(createElement(Harness))
    expect(seen.current?.actions).toBeNull()
  })
})
