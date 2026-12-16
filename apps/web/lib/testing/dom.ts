/**
 * Small DOM helpers for the web app's happy-dom tests: mount a React tree,
 * press and type the way React hears it, and find a control the way a
 * screen reader does, by its role and accessible name.
 *
 * The name is computed the way the browser does for the cases the app uses:
 * `aria-labelledby`, then `aria-label`, then a `<label>` (wrapping, or
 * pointing at the control's id), then the control's own text.
 */
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// happy-dom has no Web Animations; Base UI's scroll area asks an element for
// its running animations, and none is the true answer here.
if (typeof Element !== "undefined" && typeof Element.prototype.getAnimations !== "function") {
  Element.prototype.getAnimations = () => [];
}

const mounted: { root: Root; host: HTMLElement }[] = [];

export function mount(element: ReactElement): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(element));
  mounted.push({ root, host });
  return host;
}

/** Unmounts everything `mount` rendered; call it from `afterEach`. */
export function unmountAll(): void {
  for (const { root, host } of mounted.splice(0)) {
    act(() => root.unmount());
    host.remove();
  }
}

/** Lets effects, microtasks and a timer tick settle inside `act`. */
export async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

export async function click(target: Element): Promise<void> {
  await act(async () => {
    (target as HTMLElement).click();
    await Promise.resolve();
  });
  await settle();
}

export async function press(target: Element, init: KeyboardEventInit): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
    await Promise.resolve();
  });
  await settle();
}

/** Types into a controlled field the way React hears it. */
export async function typeInto(
  field: HTMLInputElement | HTMLTextAreaElement,
  value: string
): Promise<void> {
  const proto =
    field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  await act(async () => {
    setter?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
  await settle();
}

const IMPLICIT_ROLE: Record<string, string> = {
  BUTTON: "button",
  SELECT: "combobox",
  TEXTAREA: "textbox",
  A: "link",
};

function roleOf(element: Element): string | null {
  const explicit = element.getAttribute("role");
  if (explicit) return explicit;
  if (element instanceof HTMLInputElement) {
    if (element.type === "checkbox") return "checkbox";
    if (element.type === "radio") return "radio";
    if (["text", "search", "email", "url", "tel", ""].includes(element.type)) {
      return element.hasAttribute("list") ? "combobox" : "textbox";
    }
    return element.type;
  }
  return IMPLICIT_ROLE[element.tagName] ?? null;
}

const squash = (text: string | null | undefined) => (text ?? "").replace(/\s+/g, " ").trim();

/** The element's accessible name, for the cases the app uses. */
export function accessibleName(element: Element): string {
  const labelledBy = element.getAttribute("aria-labelledby");
  if (labelledBy) {
    return squash(
      labelledBy
        .split(/\s+/)
        .map((id) => element.ownerDocument.getElementById(id)?.textContent ?? "")
        .join(" ")
    );
  }
  const label = element.getAttribute("aria-label");
  if (label) return squash(label);
  if (element.id) {
    const forLabel = element.ownerDocument.querySelector(`label[for="${CSS.escape(element.id)}"]`);
    if (forLabel) return squash(forLabel.textContent);
  }
  const wrapping = element.closest("label");
  if (wrapping && wrapping !== element) return squash(wrapping.textContent);
  return squash(element.textContent);
}

/** Every element in `scope` with this role whose name matches. */
export function allByRole(
  role: string,
  name?: string | RegExp,
  scope: ParentNode = document
): HTMLElement[] {
  return [...scope.querySelectorAll<HTMLElement>("*")].filter((element) => {
    if (roleOf(element) !== role) return false;
    if (name === undefined) return true;
    const actual = accessibleName(element);
    return typeof name === "string" ? actual === name : name.test(actual);
  });
}

/** The one element with this role and name; throws when there is not one. */
export function byRole(role: string, name?: string | RegExp, scope: ParentNode = document): HTMLElement {
  const found = allByRole(role, name, scope);
  if (found.length !== 1) {
    const seen = allByRole(role, undefined, scope).map((element) => accessibleName(element));
    throw new Error(
      `expected one ${role} named ${String(name)}, found ${found.length}; ${role}s here: ${JSON.stringify(seen)}`
    );
  }
  return found[0] as HTMLElement;
}

/** The options a listbox shows, by name. */
export function optionNames(scope: ParentNode = document): string[] {
  return allByRole("option", undefined, scope).map((option) => accessibleName(option));
}
