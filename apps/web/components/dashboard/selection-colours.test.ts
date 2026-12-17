import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

// The focus-ring blue marks focus, never a chosen option. A selected card or
// pill uses the dashboard's own selection border (`border-foreground/24`), as
// revenue mode and visitor identity do. A bare `border-ring` is that mistake;
// a prefixed one (`focus-visible:`, `focus-within:`, `has-[…]:`) is a focus state.
describe("selection colours", () => {
  it("never draws a selected option in the focus-ring blue", () => {
    const dir = __dirname
    const offenders = readdirSync(dir)
      .filter((file) => file.endsWith(".tsx"))
      .flatMap((file) =>
        readFileSync(join(dir, file), "utf8")
          .split("\n")
          .flatMap((line, index) =>
            /(^|["'`\s])border-ring(?=[\s"'`/]|$)/.test(line) ? [`${file}:${index + 1}`] : []
          )
      )
    expect(offenders).toEqual([])
  })
})
