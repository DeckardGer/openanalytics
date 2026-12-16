import {
  Code,
  DocArticle,
  DocCode,
  DocLink,
  DocList,
  DocNote,
  DocSection,
} from "@/components/docs/doc-prose";
import { docPage, docsMetadata } from "@/lib/docs";

const page = docPage("revenue");
export const metadata = docsMetadata(page);

export default function RevenueDocsPage() {
  return (
    <DocArticle page={page}>
      <DocSection title="Connecting Stripe">
        <p>
          Under your site&apos;s Settings, Integrations, connect Stripe with
          a restricted, read-only key: a couple of minutes, no code changes.
          From then on payments, refunds, disputes and fees flow into the
          Revenue tab, joined to the visits that produced them where a
          signal exists. Disconnecting stops the flow immediately.
        </p>
      </DocSection>

      <DocSection title="Connecting Polar">
        <p>
          Polar connects the same way, with an Organization Access Token that
          has three scopes: <Code>orders:read</Code>,{" "}
          <Code>refunds:read</Code> and <Code>subscriptions:read</Code>.
          Payments, refunds and subscriptions flow in, so the subscriptions
          card shows MRR, churn and trials for a Polar site, and each payment
          is labelled as new, a renewal, a plan change or a one-off from the
          order&apos;s own billing reason. Add the webhook the panel offers
          with the Raw format so changes arrive in seconds.
        </p>
        <p>
          MRR is the monthly-normalized list price. Discounts and metered usage
          are left out, and a paused subscription counts as active with no MRR
          until it resumes.
        </p>
      </DocSection>

      <DocSection title="Attribution is opt-in, and it asks something of you">
        <p>
          Revenue totals need nothing from your visitors. Tying a payment back
          to the visit that produced it is different on both counts: you turn{" "}
          <strong>Attributed revenue</strong> on when connecting Stripe — until
          you do, the script sends no <Code>order_id</Code> at all and the
          conversion is just a count — and the linking itself carries a consent
          obligation you meet as the controller of your site.
        </p>
        <p>
          The switch decides whether the link happens at all, not just what the
          script sends. An <Code>order_id</Code> that reaches us while it is off,
          from a cached copy of the script or a request you wrote yourself, is
          dropped before the event is stored; and the matcher skips your site
          entirely, so a payment is not linked through your own Stripe
          integration either (a <Code>client_reference_id</Code>, an id on the
          customer). Conversions are still counted and revenue totals are
          unaffected — what stops is the journey.
        </p>
        <p>
          Switching it off leaves the journeys you already have; it stops new
          ones. Switching it back on picks up roughly the last month of payments
          on the next pass — that is how far back the matcher re-reads — and
          older ones stay as they are.
        </p>
        <DocCode caption="wherever you record the visitor's choice">{`oa.consent("granted"); // or "denied", which stops collection entirely`}</DocCode>
        <p>
          We do not hold the hint back on a consent state we cannot see, so
          wiring this is yours to do. The best place to ask is your own checkout
          page: consent collected inside Stripe Checkout is consent for taking
          payment, and the analytics link is a different purpose with a
          different controller — you.
        </p>
      </DocSection>

      <DocSection title="Recipe 1: the order_id conversion (the strong one)">
        <p>Fire a conversion on your success page carrying the order:</p>
        <DocCode caption="success page">{`oa.conversion("purchase", { order_id: "cs_live_a1B2c3" });`}</DocCode>
        <DocList
          items={[
            <span key="ids">
              <Code>order_id</Code> is the Stripe Checkout Session (
              <Code>cs_…</Code>), PaymentIntent (<Code>pi_…</Code>) or
              charge id (<Code>ch_…</Code>), whichever your page has.
            </span>,
            "The join is exact: the transaction and its journey get confidence “exact”, the strongest the system issues.",
            "A conversion is a billable custom event, one unit; nothing about the recipe bills twice.",
          ]}
        />
      </DocSection>

      <DocSection title="Recipe 2: identify plus client_reference_id">
        <p>
          When your success page cannot know the order, pass the same stable
          user reference to both sides:
        </p>
        <DocCode caption="browser">{`oa.identify("user_8f21c4");`}</DocCode>
        <DocCode caption="server, creating the checkout">{`stripe.checkout.sessions.create({
  client_reference_id: "user_8f21c4",
  // ...
});`}</DocCode>
        <p>
          Both sides are hashed with the same site-scoped derivation and
          joined without either value ever being stored raw. This yields
          confidence &quot;linked&quot;: it identifies the person rather
          than the order, which is exactly what makes it the fallback. See{" "}
          <DocLink slug="identify">identify</DocLink> for the rules.
        </p>
      </DocSection>

      <DocSection title="What the reports show">
        <DocList
          items={[
            "Net revenue with its parts printed: gross, refunds, disputes, fees. A flat month of quiet trading and a flat month of heavy refunds look different here, on purpose.",
            "Gross and net share one chart; the gap between the lines is the cost of doing business.",
            "Payments the join could not attribute still count in every total; they simply have no journey. There is no IP matching and no time-proximity guessing, by policy.",
            "Currencies that could not be converted are listed beside the totals rather than silently dropped.",
            "Revenue by source or entry page groups paid orders by the first or last touch's referrer, UTM source, medium, campaign or landing page. Subscription renewals and plan changes count toward a row's revenue but not its orders or buyers, so the conversion rate is about first purchases. For ranges up to 92 days each row also shows visitors, conversion rate and revenue per visitor.",
            "On the overview, the Sources card and the Entry pages cut show each row's last-touch revenue beside its visitors, and can rank the rows by it. Only the site's owner sees it. While a filter is on it is the revenue of the visits the filter selects.",
            "Revenue follows the overview's filters. A payment belongs to the buyer's last visit at or before it, and a filtered figure counts the payments of the visits the filter selects; a refund follows its payment. Payments tied to no visit are left out and counted on the card (“3 payments not attributed, left out”), so a filtered total is at least what is shown. Lifetime value, over the API, selects customers by the visit of their first payment. Subscriptions and ad campaigns take no filter. A filtered revenue figure covers at most 92 days.",
            "Most valuable traffic ranks visitor segments, one per source, country and device, by what a visit is worth: conversion rate, average order value and value per visitor, over new subscriptions and one-off purchases at the last touch. Small segments are pulled toward the site's average (as if each had 200 extra visitors at the site's rates), so a handful of visits can't look like a sure thing. A buyer counts only when their last visit before buying was in the range, so every buyer is also one of its visitors; the buyers whose last visit came earlier are counted under the table. Segments with fewer than 20 visitors are left out and counted (when only one is, the smallest shown segment is left out with it), and the ranking needs at least 10 attributed buyers in the range, which is at most 92 days.",
            "Over the API and MCP every revenue read but subscriptions takes the same filters parameter as the analytics reads, and says in meta.revenue.filter how many payments it left out.",
            "Over MCP, revenue_segments answers the same segment ranking, revenue_by_source answers the source breakdown and events_before_purchase lists the custom events buyers fired before their first purchase (a new subscription or a one-off, not a renewal), next to how often visitors who did not buy fired them.",
          ]}
        />
      </DocSection>

      <DocSection title="Customer lifetime value">
        <p>
          The Customer lifetime value card on the Revenue page takes the
          customers whose <em>first</em> payment fell in the selected range and
          shows what they have paid since, up to now. It works the same for
          Stripe and Polar. A customer is the payment provider&apos;s customer,
          read through the same pseudonym the transactions carry; no customer
          is ever named or listed.
        </p>
        <DocList
          items={[
            "Lifetime value is realised revenue to date, never a prediction: a customer's charges minus their refunds and the disputes held or lost against them, renewals and plan changes included, before provider fees. A customer acquired last week has a week of value, which is why the cohort table exists.",
            "Average lifetime value is revenue to date divided by customers; the median is the middle customer (the mean of the middle two for an even count). Orders per customer counts every paid charge, renewals included.",
            "Lifetime is measured in days from a customer's first payment: to now for a subscriber who is still paying, to their churn for one who stopped, and to their last payment for everybody else (so a single purchase is a lifetime of 0 days).",
            "For subscriptions: MRR still paying is the monthly recurring revenue these customers bring in today, and churned is the share of the subscribers acquired in the range with no paying subscription left. That is not a monthly churn rate: the older the range, the higher it gets.",
            "Which traffic brings the most valuable customers groups the same customers by the first visit of the payment that made them a customer: its channel, referrer, campaign, UTM source or medium, entry page, country or device. Each row's average is pulled toward the site's average as if it had ten more customers at the site's average, and its dot says how many customers stand behind it (hollow under 5, filled at 30). Customers whose first payment could not be tied to a visit are their own row, Unattributed.",
            "The cohort table puts each month's new customers on a row and shows, for each month after, what they had paid per customer by the end of it. It covers the last twelve months whatever the selected range, in the site's timezone.",
            "Left out, and said so under the figures: payments with no customer at all (a guest checkout), and customers whose earliest payment on record is a renewal, who were paying before the history this install holds. Reconnecting the provider loads its full history.",
            "Over MCP, lifetime_value, lifetime_value_by_acquisition and lifetime_value_cohorts answer the same three questions, for the site owner only.",
          ]}
        />
      </DocSection>

      <DocSection title="Privacy">
        <DocNote>
          Card numbers never touch our servers, provider payloads are never
          persisted, and the customer reference is stored only as a
          non-joinable pseudonym. Revenue aggregates are readable over the
          API by the site owner; individual transactions never leave the
          dashboard.
        </DocNote>
      </DocSection>
    </DocArticle>
  );
}
