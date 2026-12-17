// @vitest-environment happy-dom
import { createElement } from "react"
import { afterEach, describe, expect, it } from "vitest"

import { allByRole, click, mount, unmountAll } from "@/lib/testing/dom"

const { OwnDomainPanel } = await import("./own-domain-panel")

afterEach(() => unmountAll())

/** The visible radios; the shared one also renders a hidden native input. */
const radios = () => allByRole("radio").filter((el) => el.tagName !== "INPUT")

/** A selection drawn in the focus-ring blue rather than the dashboard's own. */
function ringSelected(): Element[] {
  return [...document.querySelectorAll("[class]")].filter((el) =>
    el.getAttribute("class")!.split(/\s+/).includes("border-ring")
  )
}

describe("serve from your own domain", () => {
  it("picks a way with the standard radio and selection colours", async () => {
    mount(
      createElement(OwnDomainPanel, {
        siteId: "site",
        siteKey: "oa_pk_test",
        siteDomains: ["example.org"],
        keys: [],
        domainLabel: "example.org",
        onKeysChanged: () => {},
      })
    )
    expect(radios()).toHaveLength(2)
    expect(ringSelected()).toEqual([])

    await click(radios()[1]!)
    expect(radios()[1]!.getAttribute("aria-checked")).toBe("true")
    expect(radios()[1]!.closest("label")!.className).toContain("border-foreground/24")
    expect(ringSelected()).toEqual([])
  })
})
