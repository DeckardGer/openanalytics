import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { formatMoney, formatMoneyCompact } from "@/lib/currencies";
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

it("shrinks a very large figure to fit its cell, with the exact one kept in the title", () => {
  const huge = 123_456_789_012; // €1,234,567,890.12 per customer
  const html = renderToStaticMarkup(
    createElement(CohortTable, {
      data: {
        currency: "EUR",
        cohorts: [
          {
            month: "2026-09",
            customers: 1,
            months: [
              {
                month: "2026-09",
                revenue_minor: huge,
                paying_customers: 1,
                cumulative_revenue_per_customer_minor: huge,
              },
              {
                month: "2026-10",
                revenue_minor: 1250,
                paying_customers: 1,
                cumulative_revenue_per_customer_minor: 1250,
              },
            ],
          },
        ],
      } as never,
    })
  );
  const cells = [...html.matchAll(/<td class="([^"]*)"[^>]*title="([^"]*)"[^>]*>(.*?)<\/td>/g)].map(
    ([, className, title, inner]) => ({
      className,
      title,
      // What is drawn; the screen-reader text is read separately.
      text: inner.replace(/<span class="sr-only">.*?<\/span>/, "").replace(/<[^>]+>/g, ""),
      spoken: /<span class="sr-only">(.*?)<\/span>/.exec(inner)?.[1] ?? inner,
    })
  );
  expect(cells).toHaveLength(2);
  const [large, small] = cells;
  const exact = formatMoney(huge, "EUR");

  // Shown compact: a dozen digits do not fit a 4.5rem column.
  expect(large.text).toBe(formatMoneyCompact(huge, "EUR"));
  expect(large.text.length).toBeLessThan(exact.length);
  expect(large.title).toContain(exact);
  expect(large.spoken).toBe(exact);
  // A figure that fits is shown exactly.
  expect(small.text).toBe(formatMoney(1250, "EUR"));
  // And nothing spills into the next cell if even the short form is long.
  for (const cell of cells) {
    expect(cell.className).not.toMatch(/\bwhitespace-nowrap\b/);
    expect(cell.className).toContain("[overflow-wrap:anywhere]");
  }
});
