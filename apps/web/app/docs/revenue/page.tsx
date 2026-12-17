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

      <DocSection title="Linking Polar payments to visits">
        <p>
          A payment counts toward a source, a campaign, a funnel or lifetime
          value by channel only when it is linked to the visit that produced
          it. For Polar there are two links, and you can use both: they name
          the same visitor, so a payment is never counted twice. Turn{" "}
          <strong>Attributed revenue</strong> on first (below); until you do,
          neither is sent. A subscription&apos;s renewals and plan changes
          need nothing of their own: each one takes the link of the
          subscription&apos;s first payment.
        </p>
        <p>
          <strong>1. The success page (no code).</strong> Send the buyer back
          to a page that has the script on it, with Polar&apos;s{" "}
          <Code>checkout_id</Code> in the address. The script sees it and
          sends an <Code>oa:purchase</Code> conversion carrying that id, and
          the order Polar creates carries the same id. On a checkout you
          create, set the success URL; on a checkout link, set it in the
          link&apos;s settings in Polar. The <Code>@polar-sh/nextjs</Code>{" "}
          Checkout handler adds <Code>checkout_id</Code> for you.
        </p>
        <DocCode caption="success URL">{`https://example.com/thanks?checkout_id={CHECKOUT_ID}`}</DocCode>
        <p>
          <strong>2. A checkout reference (survives a closed tab).</strong>{" "}
          <Code>oa.checkoutRef()</Code> returns a reference for this page
          (<Code>oa_</Code> and a random id; it names the checkout, not the
          person) and records it against the visitor. Put it in the
          checkout&apos;s metadata as <Code>oa_ref</Code>, or in a checkout
          link&apos;s <Code>reference_id</Code>; Polar copies it onto the
          order and the subscription. Call it when the visitor starts
          checkout, after the script has loaded.
        </p>
        <DocCode caption="Next.js, app/api/checkout/route.ts (your own route)">{`export async function POST(request: Request) {
  const { productId, ref } = await request.json();
  const response = await fetch("https://api.polar.sh/v1/checkouts/", {
    method: "POST",
    headers: {
      authorization: \`Bearer \${process.env.POLAR_ACCESS_TOKEN}\`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      products: [productId],
      success_url: "https://example.com/thanks?checkout_id={CHECKOUT_ID}",
      metadata: typeof ref === "string" ? { oa_ref: ref } : {},
    }),
  });
  const checkout = await response.json();
  return Response.json({ url: checkout.url });
}`}</DocCode>
        <DocCode caption="browser, on the buy button">{`const res = await fetch("/api/checkout", {
  method: "POST",
  body: JSON.stringify({ productId: "<product id>", ref: window.oa?.checkoutRef?.() }),
});
location.href = (await res.json()).url;`}</DocCode>
        <DocCode caption="with the @polar-sh/nextjs Checkout handler">{`const metadata = encodeURIComponent(JSON.stringify({ oa_ref: window.oa?.checkoutRef?.() }));
location.href = \`/api/checkout?products=<product id>&metadata=\${metadata}\`;`}</DocCode>
        <DocCode caption="a Polar checkout link">{`<a href="https://buy.polar.sh/polar_cl_..." data-polar-link>Buy</a>
<script>
  document.querySelectorAll("a[data-polar-link]").forEach((a) =>
    a.addEventListener("click", () => {
      const ref = window.oa?.checkoutRef?.();
      if (ref) a.href = a.href.split("?")[0] + "?reference_id=" + ref;
    }),
  );
</script>`}</DocCode>
        <p>
          Only a value of exactly that shape is read back, so a reference
          your own code stores under <Code>reference_id</Code> is left alone.
          You don&apos;t need to fire <Code>oa.conversion</Code> yourself on a
          Polar success page: the script already does, and a second one would
          count the purchase twice.
        </p>
      </DocSection>

      <DocSection title="Attribution is opt-in, and it asks something of you">
        <p>
          Revenue totals need nothing from your visitors. Tying a payment back
          to the visit that produced it is different on both counts: you turn{" "}
          <strong>Attributed revenue</strong> on when connecting Stripe or Polar — until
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
          joined on the hash. The reference your server gives the payment
          provider arrives with the payment and is kept as received in one
          place, the stored payment record (the service that receives it
          cannot hash it). The analytics store holds only hashes of it, and
          it is never shown, logged or returned. A reference that matches no
          identified visitor links nothing. This yields
          confidence &quot;linked&quot;: it identifies the person rather
          than the order, which is exactly what makes it the fallback. See{" "}
          <DocLink slug="identify">identify</DocLink> for the rules.
        </p>
      </DocSection>

      <DocSection title="What the reports show">
        <p>
          Open Revenue from the dashboard tab bar or choose “See all” on
          the Revenue card. Only site owners can view these reports. The
          date range and filter chips carry over from the overview.
        </p>
        <DocList
          items={[
            "Net revenue compares what you kept with the previous period. Gross is the full amount paid before refunds, disputes and provider fees. Average payment is gross divided by payments.",
            "Hover over the chart to compare gross and net by hour or day. When the breakdown is available, recurring gross includes renewals and plan changes. New gross includes first subscription payments and one-off purchases.",
            "Subscriptions shows end-of-range MRR and its change since the start, active subscriptions and churn. Churn divides subscriptions that ended by those active at the start. The card appears only for sites with subscription activity.",
            "Choose Sources, Segments, Lifetime value or Transactions below the chart. Transactions lists individual payments and adjustments in their original currencies. Open Journey on a matched payment to see its visits. Paying visitors lists the whole site's last 24 hours.",
            "Payments the join could not attribute still count in every total; they simply have no journey. There is no IP matching and no time-proximity guessing, by policy.",
            "A subscription's later payments (renewals and plan changes) take the visitor and touches of its first linked payment, so recurring revenue stays with the source that brought the subscriber. The transaction identifies the renewal or plan change.",
            "Currencies that could not be converted are listed beside the totals rather than silently dropped.",
            "Sources defaults to last touch, like the overview. Switch to first touch to compare which referrers, UTM sources, media, campaigns or entry pages first brought in buyers. Sources covers up to 400 days. Subscription renewals and plan changes count toward a row's revenue but not its orders or buyers, so the conversion rate is about first purchases. For ranges up to 92 days each row also shows visitors, conversion rate and revenue per visitor.",
            "On the overview, the Sources card and the Entry pages cut show each row's last-touch revenue beside its visitors, and can rank the rows by it. Only the site's owner sees it. While a filter is on it is the revenue of the visits the filter selects.",
            "Revenue follows the overview's filters. A payment belongs to the buyer's last visit at or before it, and a filtered figure counts the payments of the visits the filter selects; a refund follows its payment. A payment's visit is found from the payment itself, however long ago it was, so a renewal credited to a visit from months back is filtered like any other. What a filter cannot check is left out and counted on the card, payments and refunds or disputes separately (“Incomplete: 3 payments not attributed, left out · 1 refund or dispute left out”). That is incomplete coverage, not a minimum: a payment left out would raise the figure and a refund left out would lower it. A page, event or channel filter is answered from the range and the 31 days before it, so a payment whose visit is older is counted apart as beyond the lookup. Lifetime value selects customers by the visit of their first payment. Subscriptions, the cohort grid and ad campaigns take no filter and say “whole site” while one is on. A filtered revenue figure covers at most 92 days.",
            "A trial is not a sale. The zero-value order a provider writes when a trial starts is labelled Trial started and counts as neither revenue nor a conversion; the first paid cycle after it is the new purchase. The visit that started the trial is still the one the subscription's payments are credited to.",
            "Most valuable traffic ranks visitor segments, one per source, country and device, by what a visit is worth: conversion rate, average order value and value per visitor, over new subscriptions and one-off purchases at the last touch. Small segments are pulled toward the site's average (as if each had 200 extra visitors at the site's rates), so a handful of visits can't look like a sure thing. A buyer counts only when their last visit before buying was in the range, so every buyer is also one of its visitors; the buyers whose last visit came earlier are counted under the table. Segments with fewer than 20 visitors are left out and counted (when only one is, the smallest shown segment is left out with it), and the ranking needs at least 10 attributed buyers in the range, which is at most 92 days.",
            "Over the API and MCP every revenue read but subscriptions takes the same filters parameter as the analytics reads, and says in meta.revenue.filter what it left out: payments and adjustments with no visit, and those beyond the lookup reach, each on its own.",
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
        <p>
          The customer&apos;s email address is not stored either, unless you
          ask for it. With Show customer emails on (Settings → General), the
          address Polar or Stripe sends with an order, a checkout or a charge
          is kept, and each transaction, its journey and the paying-visitors
          list name the buyer by it. Turning it on means storing personal
          data, which your privacy notice has to say. See{" "}
          <DocLink slug="identify">identify</DocLink> for who sees an address
          and how to delete them.
        </p>
        <DocList
          items={[
            "Polar: the address comes from the order, the subscription or the confirmed checkout. If the Polar customer carries your user ID as its external ID, the buyer and the signed-in visitor are the same person in the dashboard.",
            "Stripe: the address comes from the completed Checkout Session or the charge's billing details. A guest checkout has no Stripe customer to file it under, so it shows no address.",
            "When the provider's address and the one your site passes to identify() differ for the same person, the identify() address is shown.",
            "Customers you had before turning it on get their address at their next payment event, or all at once when the provider is reconnected or backfilled.",
          ]}
        />
      </DocSection>
    </DocArticle>
  );
}
