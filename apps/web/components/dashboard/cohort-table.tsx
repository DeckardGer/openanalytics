import type { LifetimeValueCohortsResponse } from "@/lib/api";
import { formatMoney, formatMoneyCompact } from "@/lib/currencies";
import { cohortShade } from "@/lib/lifetime-value";

/**
 * The cohort grid on the Revenue page: one row per first-purchase month, one
 * column per month since, each cell the cumulative revenue per customer.
 * Its own module so it renders without the api client behind the card.
 */
/** The cohort label column ("Sep 26"), in rem. */
const COHORT_LABEL_REM = 4;
/** The customer count column, in rem. */
const COHORT_CUSTOMERS_REM = 5;
/** The narrowest a month column gets before the grid scrolls, in rem. */
const COHORT_MONTH_MIN_REM = 4.5;
/**
 * The longest figure a month cell shows in full. At the column's floor a
 * cell holds about nine characters of `text-xs` tabular digits; a longer
 * one ("€1,234,567.89") is shown compact ("€1.2M"), with the exact figure in
 * the cell's title and accessible name.
 */
const COHORT_CELL_MAX_CHARS = 9;

function cellMoney(minor: number, currency: string) {
  const exact = formatMoney(minor, currency);
  return {
    exact,
    shown:
      exact.length > COHORT_CELL_MAX_CHARS
        ? formatMoneyCompact(minor, currency)
        : exact,
  };
}

export function CohortTable({ data }: { data: LifetimeValueCohortsResponse }) {
  const width = Math.max(0, ...data.cohorts.map((cohort) => cohort.months.length));
  const max = Math.max(
    0,
    ...data.cohorts.flatMap((cohort) =>
      cohort.months.map((month) => month.cumulative_revenue_per_customer_minor ?? 0)
    )
  );
  const monthName = (month: string) =>
    new Date(`${month}-15T00:00:00.000Z`).toLocaleDateString("en-US", {
      month: "short",
      year: "2-digit",
      timeZone: "UTC",
    });

  return (
    <div className="overflow-x-auto">
      {/* A fixed layout, so every month column is the same width whatever it
          holds: under the auto layout the columns of the recent months, empty
          in most rows, came out narrower than the full ones beside them. The
          two label columns get their own widths and the months share the
          rest, with a floor (the min width) below which the grid scrolls
          rather than squeezes. */}
      <table
        className="w-full table-fixed border-separate border-spacing-0.5 text-xs tabular-nums"
        style={{ minWidth: `${COHORT_LABEL_REM + COHORT_CUSTOMERS_REM + width * COHORT_MONTH_MIN_REM}rem` }}
      >
        <colgroup>
          <col style={{ width: `${COHORT_LABEL_REM}rem` }} />
          <col style={{ width: `${COHORT_CUSTOMERS_REM}rem` }} />
          {Array.from({ length: width }, (_, offset) => (
            <col data-month={offset} key={offset} />
          ))}
        </colgroup>
        <thead>
          <tr className="text-muted-foreground">
            <th className="sticky left-0 bg-[#f6f6f6] pr-2 text-left font-normal">
              Cohort
            </th>
            <th className="pr-2 text-right font-normal">Customers</th>
            {Array.from({ length: width }, (_, offset) => (
              <th className="px-1 text-right font-normal" key={offset}>
                M{offset}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.cohorts.map((cohort) => (
            <tr key={cohort.month}>
              <th className="sticky left-0 whitespace-nowrap bg-[#f6f6f6] pr-2 text-left font-normal text-foreground/80">
                {monthName(cohort.month)}
              </th>
              <td className="pr-2 text-right text-muted-foreground">
                {cohort.customers.toLocaleString("en-US")}
              </td>
              {Array.from({ length: width }, (_, offset) => {
                const month = cohort.months[offset];
                const value = month?.cumulative_revenue_per_customer_minor ?? null;
                const money =
                  value === null ? null : cellMoney(Math.round(value), data.currency);
                return (
                  // Wraps rather than spilling into the next cell if even
                  // the compact figure is too wide for a narrow column.
                  <td
                    className="rounded px-1.5 py-1 text-right [overflow-wrap:anywhere]"
                    key={offset}
                    style={
                      month
                        ? {
                            backgroundColor: `color-mix(in srgb, #296FF0 ${Math.round(
                              cohortShade(value, max) * 35
                            )}%, transparent)`,
                          }
                        : undefined
                    }
                    title={
                      month
                        ? `${money === null ? "" : `${money.exact} per customer; `}${formatMoney(month.revenue_minor, data.currency)} in month ${offset}; ${month.paying_customers} paying`
                        : undefined
                    }
                  >
                    {month === undefined ? (
                      ""
                    ) : money === null ? (
                      "—"
                    ) : money.shown === money.exact ? (
                      money.exact
                    ) : (
                      <>
                        <span aria-hidden="true">{money.shown}</span>
                        <span className="sr-only">{money.exact}</span>
                      </>
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
