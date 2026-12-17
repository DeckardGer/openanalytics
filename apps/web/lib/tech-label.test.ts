import { describe, expect, it } from "vitest";

import { familyLabel } from "./tech-label";

/**
 * The visitor profile title-cased the stored family with CSS, so "macos"
 * read "Macos" there while the cards said "macOS". One helper names every
 * browser, OS and device family wherever it is shown.
 */
describe("a technology family's label", () => {
  it("uses the house spelling where title case is wrong", () => {
    expect(familyLabel("macos")).toBe("macOS");
    expect(familyLabel("ios")).toBe("iOS");
    expect(familyLabel("chromeos")).toBe("ChromeOS");
  });

  it("title-cases the rest, and names the unknown family", () => {
    expect(familyLabel("chrome")).toBe("Chrome");
    expect(familyLabel("windows")).toBe("Windows");
    expect(familyLabel("desktop")).toBe("Desktop");
    expect(familyLabel("unknown")).toBe("Other");
  });
});
