import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { CohortTable } from "./cohort-table";

it("gives every month column of the cohort table the same width, empty months included", () => {
  const month = (revenue: number) => ({
    month: "2026-10",
    revenue_minor: revenue,
    paying_customers: 1,
    cumulative_revenue_per_customer_minor: revenue,
  });
  const html = renderToStaticMarkup(
    createElement(CohortTable, {
      data: {
        currency: "EUR",
        cohorts: [
          // The oldest cohort has three months; the newest only its first,
          // so the later columns hold nothing in most rows.
          { month: "2026-09", customers: 4, months: [month(123456), month(2500), month(10)] },
          { month: "2026-11", customers: 1, months: [month(900)] },
        ],
      } as never,
    })
  );

  // A fixed layout: the browser sizes columns from the <col>s, not from
  // what the cells happen to hold.
  expect(html).toMatch(/<table[^>]*class="[^"]*\btable-fixed\b/);
  const monthCols = [...html.matchAll(/<col data-month="\d+"[^>]*>/g)].map(
    (match) => match[0].replace(/data-month="\d+"/, "")
  );
  expect(monthCols).toHaveLength(3);
  expect(new Set(monthCols).size).toBe(1);
});
