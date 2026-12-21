import { describe, expect, it } from "vitest"

import {
  FILTER_DIMENSIONS,
  canAddClause,
  describeClause,
  filterValueLabel,
  hasFilterValue,
  operatorsFor,
  parseFilters,
  restrictClauses,
  serializeFilters,
  withClause,
  withFilterValue,
  withoutClause,
  withoutFilterValues,
  type FilterClause,
} from "./analytics-filters"

/**
 * The filter model as the URL carries it.
 *
 * The URL is the durable copy of a filtered view: it is what survives a
 * reload and what gets pasted to a teammate. So the properties pinned here
 * are about the round trip — what goes in comes back meaning the same thing —
 * and about a link this build did not write opening instead of crashing.
 */

/** What the page URL does to the value: `searchParams.set`, then `.get`. */
function throughUrl(clauses: readonly FilterClause[]): FilterClause[] {
  const url = new URL("https://app.example/dashboard/site")
  const serialized = serializeFilters(clauses)
  if (serialized !== undefined) url.searchParams.set("filters", serialized)
  return parseFilters(new URL(url.toString()).searchParams.get("filters"))
}

describe("the URL round trip", () => {
  it("has no parameter at all for no filters", () => {
    // An absent parameter is the unfiltered read at its unfiltered cost. An
    // empty array would still be a parameter the server has to parse.
    expect(serializeFilters([])).toBeUndefined()
    expect(parseFilters(null)).toEqual([])
    expect(parseFilters("")).toEqual([])
  })

  it("brings every dimension back under every operator it takes", () => {
    for (const dimension of FILTER_DIMENSIONS) {
      for (const operator of operatorsFor(dimension)) {
        const clause: FilterClause = {
          dimension,
          operator,
          values:
            dimension === "channel"
              ? ["paid", "organic_search"]
              : dimension === "visitor_type"
                ? ["new", "returning"]
                : dimension === "datacenter"
                  ? ["marked", "aws"]
                  : ["a", "b c"],
        }
        expect(throughUrl([clause]), `${dimension} ${operator}`).toEqual([clause])
      }
    }
  })

  it("carries the characters a real value has", () => {
    const clauses: FilterClause[] = [
      { dimension: "city", operator: "is", values: ["N'Djamena", "Saint-Étienne", "São Paulo"] },
      { dimension: "page", operator: "contains", values: ["/a?b=c&d=e#f", "100%_off", "a,b:c"] },
      { dimension: "referrer_domain", operator: "is", values: [""] },
      {
        dimension: "event",
        operator: "is_not",
        values: ["signup"],
        where: { key: "plan", value: 'pro "annual"' },
      },
    ]
    expect(throughUrl(clauses)).toEqual(clauses)
  })

  it("keeps the order the chips were added in", () => {
    const clauses: FilterClause[] = [
      { dimension: "event", operator: "is", values: ["signup"] },
      { dimension: "country", operator: "is_not", values: ["US"] },
      { dimension: "referrer_domain", operator: "contains", values: ["google"] },
    ]
    expect(throughUrl(clauses).map((clause) => clause.dimension)).toEqual([
      "event",
      "country",
      "referrer_domain",
    ])
  })
})

describe("a link this build did not write", () => {
  it("opens unfiltered rather than throwing on anything malformed", () => {
    for (const raw of ["not json", "{}", "42", '"x"', "[1,2]", '[{"dimension":"country"}]']) {
      expect(parseFilters(raw), raw).toEqual([])
    }
  })

  it("reads a link from before the operators existed as is", () => {
    // No operator, `eq` and `in` all meant the same thing.
    expect(
      parseFilters(
        JSON.stringify([
          { dimension: "country", values: ["US"] },
          { dimension: "device_type", operator: "eq", values: ["mobile"] },
          { dimension: "city", operator: "in", values: ["Berlin", "Paris"] },
        ])
      )
    ).toEqual([
      { dimension: "country", operator: "is", values: ["US"] },
      { dimension: "device_type", operator: "is", values: ["mobile"] },
      { dimension: "city", operator: "is", values: ["Berlin", "Paris"] },
    ])
  })

  it("drops what it does not know, clause by clause, and keeps the rest", () => {
    expect(
      parseFilters(
        JSON.stringify([
          { dimension: "region", values: ["CA"] },
          { dimension: "country", operator: "regex", values: ["U."] },
          { dimension: "channel", operator: "contains", values: ["paid"] },
          { dimension: "channel", values: ["carrier_pigeon", "paid"] },
          { dimension: "page", values: [""] },
          { dimension: "browser", values: ["Safari", 7, "Safari"] },
        ])
      )
    ).toEqual([
      { dimension: "channel", operator: "is", values: ["paid"] },
      { dimension: "browser", operator: "is", values: ["Safari"] },
    ])
  })

  it("takes a property condition only on an event, and only one", () => {
    const parsed = parseFilters(
      JSON.stringify([
        { dimension: "event", values: ["signup"], where: { plan: "pro" } },
        { dimension: "page", values: ["/a"], where: { plan: "pro" } },
        { dimension: "event", values: ["purchase"], where: { a: "1", b: "2" } },
      ])
    )
    expect(parsed).toEqual([
      { dimension: "event", operator: "is", values: ["signup"], where: { key: "plan", value: "pro" } },
      { dimension: "page", operator: "is", values: ["/a"] },
      { dimension: "event", operator: "is", values: ["purchase"] },
    ])
  })

  it("shows the query the server will run: merged where it merges, apart where it does not", () => {
    const parsed = parseFilters(
      JSON.stringify([
        { dimension: "country", values: ["US"] },
        { dimension: "country", values: ["CA"] },
        { dimension: "page", values: ["/pricing"] },
        { dimension: "page", values: ["/signup"] },
        { dimension: "page", operator: "is_not", values: ["/a"] },
        { dimension: "page", operator: "is_not", values: ["/b"] },
        { dimension: "utm_campaign", operator: "contains", values: ["spring"] },
        { dimension: "utm_campaign", operator: "contains", values: ["2026"] },
      ])
    )
    expect(parsed).toEqual([
      // One value per session, so two `is` clauses could match nothing: an OR.
      { dimension: "country", operator: "is", values: ["US", "CA"] },
      // Viewed both — two requirements, two chips.
      { dimension: "page", operator: "is", values: ["/pricing"] },
      { dimension: "page", operator: "is", values: ["/signup"] },
      // "Never either" is the same answer merged or not.
      { dimension: "page", operator: "is_not", values: ["/a", "/b"] },
      { dimension: "utm_campaign", operator: "contains", values: ["spring"] },
      { dimension: "utm_campaign", operator: "contains", values: ["2026"] },
    ])
  })
})

describe("pressing a row", () => {
  it("adds the value to the chip its dimension already has, as an OR", () => {
    let clauses: readonly FilterClause[] = []
    clauses = withFilterValue(clauses, "country", "DE")
    clauses = withFilterValue(clauses, "country", "FR")
    clauses = withFilterValue(clauses, "page", "/pricing")
    clauses = withFilterValue(clauses, "page", "/signup")
    expect(clauses).toEqual([
      { dimension: "country", operator: "is", values: ["DE", "FR"] },
      { dimension: "page", operator: "is", values: ["/pricing", "/signup"] },
    ])
  })

  it("returns the same set for a value that is already there", () => {
    const clauses = withFilterValue([], "country", "DE")
    expect(withFilterValue(clauses, "country", "DE")).toBe(clauses)
    expect(hasFilterValue(clauses, "country", "DE")).toBe(true)
    expect(hasFilterValue(clauses, "country", "DE", "is_not")).toBe(false)
  })

  it("excludes with the modifier, and moves a value that was included", () => {
    let clauses = withFilterValue([], "country", "DE")
    clauses = withFilterValue(clauses, "country", "FR")
    // A row cannot be both "is" and "is not". Pressing the other way is how a
    // person changes their mind.
    clauses = withFilterValue(clauses, "country", "DE", "is_not")
    expect(clauses).toEqual([
      { dimension: "country", operator: "is", values: ["FR"] },
      { dimension: "country", operator: "is_not", values: ["DE"] },
    ])
    clauses = withFilterValue(clauses, "country", "FR", "is_not")
    expect(clauses).toEqual([{ dimension: "country", operator: "is_not", values: ["DE", "FR"] }])
  })

  it("leaves a clause with a property condition alone", () => {
    const withCondition: FilterClause[] = [
      { dimension: "event", operator: "is", values: ["signup"], where: { key: "plan", value: "pro" } },
    ]
    expect(withFilterValue(withCondition, "event", "purchase")).toEqual([
      ...withCondition,
      { dimension: "event", operator: "is", values: ["purchase"] },
    ])
  })

  it("refuses what the server would refuse instead of sending it", () => {
    const none: readonly FilterClause[] = []
    expect(withFilterValue(none, "page", "")).toBe(none)
    expect(withFilterValue(none, "channel", "carrier_pigeon")).toBe(none)
    expect(withFilterValue(none, "country", "", "contains")).toBe(none)
    // The empty source is Direct, and that is a real thing to ask for.
    expect(withFilterValue(none, "referrer_domain", "")).toHaveLength(1)
  })
})

describe("the builder", () => {
  it("adds a second requirement on a page as its own chip", () => {
    let clauses: readonly FilterClause[] = []
    clauses = withClause(clauses, { dimension: "page", operator: "is", values: ["/pricing"] })
    clauses = withClause(clauses, { dimension: "page", operator: "is", values: ["/signup"] })
    expect(clauses).toHaveLength(2)
    // The same clause twice is still one.
    expect(withClause(clauses, { dimension: "page", operator: "is", values: ["/signup"] })).toBe(
      clauses
    )
  })

  it("holds the server's caps", () => {
    let clauses: readonly FilterClause[] = []
    for (let index = 0; index < 6; index += 1) {
      clauses = withClause(clauses, {
        dimension: "page",
        operator: "contains",
        values: [`/p${index}`],
      })
    }
    expect(clauses).toHaveLength(4)
    expect(canAddClause(clauses, "event")).toBe(false)
    expect(canAddClause(clauses, "country")).toBe(true)
    for (let index = 0; index < 10; index += 1) {
      clauses = withClause(clauses, {
        dimension: "utm_campaign",
        operator: "contains",
        values: [`c${index}`],
      })
    }
    expect(clauses).toHaveLength(10)
    expect(canAddClause(clauses, "country")).toBe(false)

    let wide: readonly FilterClause[] = []
    for (let index = 0; index < 25; index += 1) {
      wide = withFilterValue(wide, "city", `City ${index}`)
    }
    expect(wide[0]?.values).toHaveLength(20)
  })
})

describe("removing", () => {
  const clauses: FilterClause[] = [
    { dimension: "country", operator: "is", values: ["DE", "FR"] },
    { dimension: "page", operator: "is_not", values: ["/pricing"] },
  ]

  it("takes one value and keeps the chip, or the chip with its last value", () => {
    expect(withoutFilterValues(clauses, 0, ["DE"])).toEqual([
      { dimension: "country", operator: "is", values: ["FR"] },
      clauses[1],
    ])
    expect(withoutFilterValues(clauses, 1, ["/pricing"])).toEqual([clauses[0]])
    expect(withoutClause(clauses, 0)).toEqual([clauses[1]])
  })
})

describe("a screen that filters by less", () => {
  it("drops the clauses it may not show, and keeps the reference when none are dropped", () => {
    const clauses: FilterClause[] = [
      { dimension: "country", operator: "is", values: ["DE"] },
      { dimension: "event", operator: "is", values: ["signup"] },
    ]
    expect(restrictClauses(clauses, ["country", "page"])).toEqual([clauses[0]])
    expect(restrictClauses(clauses, ["country", "event"])).toBe(clauses)
  })
})

describe("how a clause reads", () => {
  it("spells an event-scoped negative as never, which is what it means", () => {
    expect(describeClause({ dimension: "page", operator: "is_not", values: ["/pricing"] })).toBe(
      "Never viewed /pricing"
    )
    expect(
      describeClause({
        dimension: "event",
        operator: "is",
        values: ["signup"],
        where: { key: "plan", value: "pro" },
      })
    ).toBe("Fired signup with plan = pro")
    expect(describeClause({ dimension: "country", operator: "is_not", values: ["DE", "FR"] })).toBe(
      "Country is not Germany or France"
    )
    // A fragment is shown as typed: `de` is not Germany there.
    expect(describeClause({ dimension: "country", operator: "contains", values: ["de"] })).toBe(
      "Country contains de"
    )
    expect(describeClause({ dimension: "referrer_domain", operator: "is", values: [""] })).toBe(
      "Source is Direct"
    )
  })

  it("names the tracker's own events as the Custom events card does", () => {
    // Pressing the "Scrolled 50%" row makes `event is oa:scroll_50`; the chip
    // must say what the row said, not the reserved name.
    expect(filterValueLabel("event", "oa:scroll_50")).toBe("Scrolled 50%")
    expect(
      describeClause({ dimension: "event", operator: "is_not", values: ["oa:outbound_link"] })
    ).toBe("Never fired Outbound link click")
    // Typed text is shown as typed, and a site's own event keeps its name.
    expect(filterValueLabel("event", "oa:scroll", false)).toBe("oa:scroll")
    expect(filterValueLabel("event", "signup")).toBe("signup")
  })
})

describe("visitor type", () => {
  it("is a dimension with two operators and three values", () => {
    expect(FILTER_DIMENSIONS.slice(-2)).toEqual(["visitor_type", "datacenter"])
    expect(operatorsFor("visitor_type")).toEqual(["is", "is_not"])
  })

  it("survives the URL, and drops a value that is not a type", () => {
    const clause: FilterClause = {
      dimension: "visitor_type",
      operator: "is",
      values: ["returning"],
    }
    expect(throughUrl([clause])).toEqual([clause])
    expect(
      parseFilters(
        JSON.stringify([
          { dimension: "visitor_type", operator: "is", values: ["loyal", "new"] },
          { dimension: "visitor_type", operator: "contains", values: ["new"] },
        ])
      )
    ).toEqual([{ dimension: "visitor_type", operator: "is", values: ["new"] }])
  })

  it("reads as a sentence on a chip", () => {
    expect(filterValueLabel("visitor_type", "new")).toBe("New")
    expect(
      describeClause({
        dimension: "visitor_type",
        operator: "is_not",
        values: ["unknown", "new"],
      })
    ).toBe("Visitor type is not Unknown or New")
  })
})
