// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_CUSTOM_EVENTS } from "@/lib/mock";

/**
 * The Custom events See all lit its rows on its own, an instant white per
 * row, where every other list on the dashboard shares the one white glide
 * that slides between rows and fades. Its rows are the list's rows now; each
 * is still the button that opens its details, and an open row keeps its
 * details inside it.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("next/navigation", () => ({ useParams: () => ({ site: "demo" }) }));

const { CustomEventsModal } = await import("./custom-events-modal");

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root.render(
      createElement(CustomEventsModal, {
        events: MOCK_CUSTOM_EVENTS.items,
        onClose: () => {},
      })
    )
  );
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const rowButtons = () =>
  [...container.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")];
const hover = (el: Element) =>
  act(() => {
    el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body }));
  });

describe("the Custom events See all", () => {
  it("lists its events under the shared glide, rounded like the rows", () => {
    const button = rowButtons()[0]!;
    const list = button.closest("ul")!;
    hover(button);
    expect(list.firstElementChild?.hasAttribute("data-hover-glide")).toBe(true);
    expect(list.className).toContain("[&>li>span]:rounded-");
    expect(button.closest("li")?.getAttribute("data-hovered")).toBe("true");
  });

  it("no longer lights a row up on its own", () => {
    for (const button of rowButtons()) expect(button.className).not.toContain("hover:bg-");
  });

  it("still opens a row's details inside that row, and the glide moves with the pointer", () => {
    const [first, second] = rowButtons();
    act(() => second!.click());
    expect(second!.getAttribute("aria-expanded")).toBe("true");
    const row = second!.closest("li")!;
    expect(row.textContent).toContain("Last seen");
    hover(first!);
    expect(first!.closest("li")?.getAttribute("data-hovered")).toBe("true");
    expect(row.getAttribute("data-hovered")).toBeNull();
  });
});

it("only expands the selected event when a conversion shares its raw name", () => {
  const conversion = MOCK_CUSTOM_EVENTS.items[0]!;
  act(() => root.render(createElement(CustomEventsModal, {
    events: [conversion, { ...conversion, event_type: "custom" }],
    onClose: () => {},
  })));
  act(() => rowButtons()[0]!.click());
  expect(rowButtons().map((button) => button.getAttribute("aria-expanded"))).toEqual(["true", "false"]);
});
