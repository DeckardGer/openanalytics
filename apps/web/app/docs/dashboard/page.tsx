import {
  Code,
  DocArticle,
  DocCode,
  DocHeading,
  DocLink,
  DocList,
  DocNote,
  DocSection,
  DocTable,
} from "@/components/docs/doc-prose";
import { docPage, docsMetadata } from "@/lib/docs";

const page = docPage("dashboard");
export const metadata = docsMetadata(page);

export default function DashboardDocsPage() {
  return (
    <DocArticle page={page}>
      <DocSection title="How the overview reads">
        <p>
          A site&apos;s overview reads top to bottom. The headline totals come
          first (visitors, pageviews, bounce rate, average visit), then the
          traffic chart, then the breakdowns: pages, sources, geography,
          devices and custom events. Every number answers the range picked in
          the header, and every breakdown is that same range cut a different
          way, so nothing on the page is measuring a different window than
          anything else.
        </p>
      </DocSection>

      <DocSection title="The headline numbers">
        <DocTable
          head={["Metric", "What it counts"]}
          rows={[
            [
              "Visitors",
              "Distinct visitor IDs with a pageview in the range. Cookieless IDs rotate daily. A consenting browser in cookie mode can count once across several days.",
            ],
            ["Pageviews", "Every page load and client-side route change."],
            [
              "Bounce rate",
              "The share of sessions with a single interaction, rebuilt server-side from the 30-minute session rule.",
            ],
            [
              "Average visit",
              "Mean session duration, from engagement time rather than raw tab-open time.",
            ],
          ]}
        />
      </DocSection>

      <DocSection title="The breakdowns">
        <p>
          Every row has a bar behind it, as long as the row&apos;s number
          against the biggest row in the list. The percentage beside it is the
          row&apos;s share of all the rows, so the first bar is always full and
          its percentage usually is not.
        </p>
        <p>
          Open See all to explore a breakdown. Use the tabs to switch between
          sections of the same card, such as Devices, Browsers and OS. The card
          keeps your selection when you close the list. With the keyboard,
          use the left and right arrows on a tab and Escape to close.
        </p>
        <p>
          Search narrows the rows already loaded for that section. It leaves
          the dashboard filters, percentages and bar lengths alone. In
          Locations, Technology and AI referrals, select Visitors or Views to
          rank the rows by that number. Share always refers to visitors.
        </p>
        <DocHeading>Web vitals</DocHeading>
        <p>
          See all shows how often each metric was good, needed improvement or
          was poor. The coloured bar shows the share of samples in each group.
          Choose a device to focus on its measurements. The percentiles stay
          separate for each device even with All devices selected.
        </p>
        <p>
          The p75 value means that 75% of samples measured that value or less.
          Compare it with p50 (the median) and p99 to see how much worse the
          slowest experiences were. Lower is better for all five metrics.
          Cumulative Layout Shift measures how much the layout moved and has
          no time unit.
        </p>
        <DocHeading>Pages</DocHeading>
        <p>
          Top paths by pageviews, with entries and exits, so you can see where
          people land and where they leave. The column you rank by is a
          question put to the server, not a re-sort of the rows on screen: a
          top-100-by-views page re-sorted by exits would present that
          page&apos;s biggest exits as the site&apos;s biggest.
        </p>
        <DocHeading>Sources</DocHeading>
        <p>
          Where visits come from, canonicalised: your own domain is dropped as
          a referrer, and hosts are folded to a channel name with a favicon, so
          Google&apos;s many subdomains read as one Google. Visits that arrive
          with no referrer at all read as Direct &mdash; tagging your links
          (just below) is how you give those a name. See{" "}
          <DocLink slug="troubleshooting">troubleshooting</DocLink> if a number
          looks lower than another tool&apos;s.
        </p>
        <p>
          The Channels cut groups the same visits by how they arrived, and the
          first rule that matches decides: Paid (a paid{" "}
          <Code>utm_medium</Code> such as <Code>cpc</Code>), Email (an email
          or newsletter tag, a newsletter tool as <Code>utm_source</Code>, or
          a webmail referrer), Affiliate (<Code>utm_medium=affiliate</Code> or{" "}
          <Code>partner</Code>), AI (the assistants in the AI referrals card),
          Organic search (a search engine, or{" "}
          <Code>utm_medium=organic</Code>), Social, Referral (any other site,
          or a source or medium tag no rule names) and Direct (no referrer and
          no source or medium tag; a link tagged with only{" "}
          <Code>utm_campaign</Code> stays Direct). An ad click that carries
          only the platform&apos;s click id, with no utm tag, is counted under
          the platform&apos;s site, so it reads as Organic search or Social
          rather than Paid; tag your ad links with a paid{" "}
          <Code>utm_medium</Code> to see them as Paid. Channels show no
          revenue.
        </p>
        <p>
          In the Referrers list under See all, a row whose site sent visits
          from a particular page opens to show those pages, such as a
          Lobsters story or a GitHub README. Most sites send only their
          address and no page, so most rows have nothing to open. Pages are
          shown without their query string, and a part of the address that
          looks like a token or an email address is shown as{" "}
          <Code>[redacted]</Code>, because those links can carry one. Pages
          are available for ranges up to 92 days.
        </p>
        <p>
          If you own the site and a payment provider is connected, the Sources
          card and the Entry pages cut of the Pages card also show revenue: a
          green part on each row&apos;s bar and the amount beside its number,
          with a toggle in the header to rank the rows by revenue instead. The
          revenue, renewals included, goes to the source or entry page of the
          buyer&apos;s last visit before the purchase. Hover or focus a row for
          its revenue and buyers and, for ranges up to 92 days, the visitors
          whose visit started there and the revenue per visitor. Orders in a
          currency with no exchange rate are left out, and the row says how
          many. While a filter is on, the revenue on the rows is the revenue
          of the visits it selects (see &ldquo;Revenue under a filter&rdquo;
          below). It is hidden for ranges over 400 days, or over 92 while a
          filter is on. See{" "}
          <DocLink slug="revenue">revenue</DocLink>.
        </p>
        <DocHeading>AI referrals</DocHeading>
        <p>
          The visits AI assistants sent: ChatGPT, Claude, Perplexity, Gemini
          and the rest, one row each, with the total and its share of all
          visitors on top. A visit counts when the assistant is its referrer,
          or, when it arrived with no referrer at all, when the utm tag the
          assistant added names it: ChatGPT writes{" "}
          <Code>utm_source=chatgpt.com</Code> and Claude writes{" "}
          <Code>utm_source=Claude AI</Code>, and a click from their apps
          carries the tag with no referrer, so it is counted here rather than
          filed under Direct. Each visit counts once, and it is the same set
          the Channels cut counts as AI: a visit whose link also carries a
          paid, email or affiliate tag is counted there instead. A referral is a click; being cited
          inside an answer without a click leaves no trace here, so a small
          number does not mean you are absent from AI answers. Clicks out of
          Google AI Overviews arrive as <Code>google.com</Code> and cannot be
          separated from search.
        </p>
        <DocHeading>AI crawlers</DocHeading>
        <p>
          The requests AI crawlers made to your site, as your own server
          reported them: crawlers run no JavaScript, so the tracker never
          sees one. Three tabs split them by what the fetch was for: AI
          answers (somebody asked an assistant and it opened your page),
          Indexing and Training. These are hits, not visitors, and they are
          in no other number on this screen. Hits whose address is outside
          the range the vendor publishes are left out and counted separately
          as spoofed. See all adds the hits over time per crawler, the pages
          crawled most, and each page&apos;s crawler hits beside the visitors
          the same company&apos;s assistant sent. The card stays empty, with
          setup steps, until your site reports hits; see{" "}
          <DocLink slug="crawlers">AI crawlers</DocLink>.
        </p>
        <DocHeading>Geography and technology</DocHeading>
        <p>
          Country-level geography from a privacy-preserving lookup, and one
          technology card that cuts the same visits by browser, operating
          system or device type, picked in its header, each over the same
          range.
        </p>
        <DocHeading>Custom events</DocHeading>
        <p>
          The events you defined, with counts, when they last fired and a
          sample of their properties. See{" "}
          <DocLink slug="custom-events">custom events</DocLink> to add them.
        </p>
        <DocHeading>Outbound links</DocHeading>
        <p>
          Where visitors went when they left by a link: one row per site they
          clicked through to, ranked by visitors. See all opens each host onto
          the pages visitors went to on it. The tracker counts every way of
          following a link to another site, new-tab and middle clicks
          included; links to your own host, its subdomains and the domains on
          your site&apos;s allowlist are not outbound. Turn it off with a{" "}
          <DocLink slug="script">script attribute</DocLink>. A click is the
          custom event{" "}
          <Code>oa:outbound_link</Code>, stored as its host and path only: no
          query string, no fragment, and anything in the path shaped like a
          token or an email address reads <Code>[redacted]</Code>. Being a
          custom event, it also works as a funnel step and a goal.
        </p>
        <DocHeading>New vs returning</DocHeading>
        <p>
          How many of the range&apos;s visitors came for the first time and
          how many came back. A visitor is <strong>new</strong> when their
          first visit ever to your site starts inside the range, and{" "}
          <strong>returning</strong> when they had a visit before it. The
          answer comes from a record of when each visitor was first seen, not
          from the range, so a longer range does not change who counts as
          new. It does depend on where the range starts: the same person is
          new in the month they arrived and returning the week after.
        </p>
        <p>
          Only a visitor the site can recognise from one day to the next can
          be told apart: one in{" "}
          <DocLink slug="privacy">cookie mode</DocLink> (the optional
          first-party cookie), or one you
          identified (a signed-in user), in either mode. A cookieless visitor
          is a different id every day, so the card counts them as{" "}
          <strong>Unknown</strong> and never guesses. On a cookieless site
          that is nearly everyone, and the card says so. Turning cookie mode
          on recognises visitors from that day on; anyone who came only
          before it is new on their first visit after.
        </p>
        <DocList
          items={[
            "A visitor with a cookie who signs up is not a new visitor that day: the cookie was here before. A known user on a new browser is not new either: the account was. Someone browsing signed out on a second device is that device's cookie until they sign in there.",
            "Each row is a filter. Click Returning to see what returning visitors read, where they came from and how they convert; Alt-click to leave them out. The Filter button has the same choice under Visitor type.",
            "A visitor has one type over the range, whatever else is filtered, and every one of their visits carries it. So the row you click and the list it opens are the same visitors and the same visits: someone who signed in on a known browser and again on a new one is one returning visitor with two visits, in both places.",
            "Hover a row for its visits, how many were engaged and the pages per visit. A new visitor has exactly one first visit in the range, so with no other filter first visits equal new visitors. Another filter can keep a later visit and leave the first one out.",
            "The three rows add up to the visitors who began a visit in the range. That is counted per visit, so it can sit slightly off the Visitors tile, which counts ids with a pageview.",
            "It covers at most 92 days, with or without filters, and live data only: imported days carry no visits.",
          ]}
        />
        <DocHeading>Filters</DocHeading>
        <p>
          A filter keeps only the visits that match it, and the whole
          overview re-reads for those visits: the totals, the chart, the
          comparison, bounce rate and visit length, pages, sources, referring
          pages, locations, devices, new and returning visitors, custom
          events and outbound links. What
          you have picked
          appears as marks on the bar at the bottom of the screen &mdash; a
          favicon, a flag, a device glyph &mdash; and each mark clears on its
          own. The filter is in the page address, so a filtered view survives
          a reload and can be sent to someone. The{" "}
          <DocLink slug="funnels">Funnels</DocLink> tab reads through the same
          filter, over the same date range.
        </p>
        <p>
          There are two ways to add one. <strong>Click a row</strong> in any
          breakdown to keep the visits that match it; its name underlines
          under the pointer to say so. <strong>Alt-click</strong>{" "}
          (Option-click on a Mac) to do the opposite and leave those visits
          out. Or press <strong>Filter</strong> beside the date range for
          everything a row cannot say: a value that is not on screen, text a
          value merely contains, a second page the same visit must have
          viewed, an event with a particular property.
        </p>
        <DocHeading>What a filter means</DocHeading>
        <DocList
          items={[
            "A filter selects visits, and the report then describes everything those visits did. Keeping the visits from Google shows every page they went on to read, not only the page they landed on.",
            "Source, channel, the UTM tags, country, city, device, browser, operating system, entry page and exit page are one value per visit, taken where the visit began. A filter compares that value.",
            "Visitor type is one value per visit too: whether its visitor is new, returning or unknown over the range on screen. It is relative to the range, so the previous period in a comparison is judged against its own start.",
            "Page, hostname and event are things that happened during a visit, and a visit has many. “Page is /pricing” keeps the visits that viewed /pricing at least once, and the Pages card then still lists every other page those visits viewed.",
            "“Page is not /pricing” keeps the visits that never viewed /pricing. It does not mean “viewed some other page”, which is nearly every visit. The same goes for “never fired signup”.",
            "An event filter matches any custom event or conversion by its name, and can also ask for one property: signup with plan = pro. The tracker's own events are names too: oa:outbound_link keeps the visits that left by a link (with host = github.com, the ones that left for GitHub), and oa:scroll_50 the visits that scrolled at least halfway down a page.",
            "“Is” and “is not” compare exactly. “Contains” and “does not contain” look for the text anywhere in the value and ignore case. The text is taken literally: % and _ and * are ordinary characters.",
            "Several values in one filter mean any of them (Germany or France). Several filters mean all of them (Germany and mobile and never viewed /pricing). Two “viewed” filters on Page mean the visit viewed both.",
          ]}
        />
        <DocHeading>Revenue under a filter</DocHeading>
        <DocList
          items={[
            "Revenue follows the filter. A payment belongs to the visit it is attributed to at last touch: the buyer's last visit at or before the payment. While a filter is on, every revenue figure on the overview counts the payments of the visits the filter selects: the Revenue tile and its bars on the chart, the Revenue card, the revenue on Sources and Entry pages rows, and the most valuable traffic card. Over the API the same holds for the transactions list, revenue by source, events before purchase, lifetime value and the buyers and revenue on a filtered funnel's steps.",
            "So “Country is Germany” shows the revenue of payments made from a German visit, and “Page is /pricing” the revenue of payments whose buying visit viewed /pricing at least once.",
            "A refund or a dispute follows its payment: it is counted when the payment it reverses belongs to a selected visit, in the period the refund happened.",
            "A payment's visit is found from the payment, however old it is: a subscription's renewal is credited to the visit that started the subscription, and it is filtered by that visit even when it was months before the range. So a month's days add up to the month.",
            "A payment that is tied to no visit cannot be on either side of a filter, so it is left out and counted. The card says “Incomplete: 3 payments not attributed, left out”, and lists refunds and disputes left out as their own item. That happens when the payment matched no visitor, or the visit it was tied to has since been withdrawn. This is incomplete coverage, not a minimum: a payment left out would raise the figure, a refund or dispute left out would lower it. Without a filter those payments are in every total as before.",
            "A page, event or channel filter is answered from the range and the 31 days before it. A payment whose visit began earlier is attributed but cannot be checked against such a filter, so it is left out too and counted apart (“beyond the 31-day lookup”). A country, device, source or entry-page filter reads the visit itself and has no such limit.",
            "Rates divide like by like: under a filter, revenue per visitor and conversion rates use the visitors of the selected visits.",
            "A filtered revenue figure is rebuilt from the payments and the visits rather than read off the revenue rollup, so it covers at most 92 days, like every filtered view.",
          ]}
        />
        <DocHeading>What a filter does not reach</DocHeading>
        <DocList
          items={[
            "Ad campaigns. Ad spend comes from the ad platform per campaign, not per visit, so there is nothing for a filter to select and a return on spend over filtered revenue would divide two different things. While a filter is on the card says “not filtered”.",
            "Subscriptions (MRR, active and trialing subscriptions, churn). MRR is a running total over every subscription since it began, and the visit that began most of them is far older than a filter can check. The API refuses a filter on these rather than answer for recent subscriptions only.",
            "Subscriptions and the cohort grid, on the Revenue page. MRR is a running total over every subscription since it began, and the cohort grid covers two years where a filtered read covers 92 days. While a filter is on both say “whole site”. The rest of the Revenue page follows the filter chips, and shows them.",
            "The Revenue card's “See all” on the overview. It lists the whole site's paying visitors of the last 24 hours, whatever range and filters the overview is on, and says so.",
            "Web vitals. A web-vital sample belongs to no visit. The card greys and says “not filtered”.",
            "AI crawlers and Google Search Console. A crawler hit is reported by your server and belongs to no visit, and Search Console’s numbers are Google’s, per query and page. While a filter is on these cards say “not filtered”.",
            "Realtime. It shows everyone on the site now, before there is a finished visit to select.",
            "Visits recorded without a session, such as events sent from your server. They belong to no visit, so they are outside every filtered view; this is why a filtered total can be a little lower than you expect.",
            "Imported history. Days imported from another provider carry no visits, so a filtered range that reaches into them shows live data only.",
            "A custom event’s “last seen” and sample are blank under a filter: they are kept per event, not per visit.",
          ]}
        />
        <DocNote>
          A filtered view is rebuilt from raw events rather than read off a
          rollup, so it covers at most 92 days where the unfiltered report
          answers a year. Past that the cards say so and offer the two ways
          out: shorten the range, or drop the filters and keep it. A view
          takes up to ten filters, four of them on pages, hostnames and
          events, and twenty values in each. A channel filter needs a range
          with no more than a thousand distinct sources; filter by source
          instead on a longer one. There is no region filter: the dashboard
          knows a visit&apos;s country and city, and nothing in between.
        </DocNote>
        <DocNote>
          On a public share the Filter button offers only what the share
          already publishes &mdash; sources, countries, devices or pages
          &mdash; and never cities or events.
        </DocNote>
      </DocSection>

      <DocSection title="Tag your own links">
        <p>
          Browsers send less and less referrer information every year, and
          some places send none at all &mdash; a link in a newsletter, a PDF,
          a chat app or an app&apos;s in-built browser usually arrives with
          nothing attached, which is why so much traffic reads as Direct.
          Adding a <Code>ref</Code> to the link fixes that, and there is
          nothing to turn on: if a visit arrives with no referrer of its own,
          the tag names the source.
        </p>
        <DocCode caption="Any link you control">{`https://example.com/?ref=twitter
https://example.com/pricing?ref=newsletter`}</DocCode>
        <DocList
          items={[
            "Known names are folded onto the site they mean, so ?ref=twitter lands in the same row as the visits X reports itself. A domain works too: ?ref=selfh.st.",
            "Anything else is kept exactly as you wrote it, so ?ref=newsletter is its own row in Sources — useful for the places that have no domain at all.",
            "A referrer the browser did send always wins. The tag only fills in what would otherwise be Direct, so a leftover ?ref on your own internal links cannot invent a visit.",
          ]}
        />
        <DocNote>
          Many sites already do this for you: Product Hunt appends{" "}
          <Code>?ref=producthunt</Code> to every outbound link, and so do most
          launch boards, directories and newsletters &mdash; those visits stop
          reading as Direct on their own. <Code>ref</Code> and UTM tags answer
          different questions and do not compete: <Code>utm_source</Code> and
          its companions are their own cuts of the Sources card, for campaigns
          you are running and measuring, while <Code>ref</Code> is a light way
          to name where a single link lives. A link may carry both. Tagging is
          only read going forward &mdash; it cannot relabel visits that already
          happened.
        </DocNote>
      </DocSection>

      <DocSection title="Ranges and comparisons">
        <DocList
          items={[
            "The interval picker covers today, yesterday, the last 7 and 30 days, month and year views, 6 and 12 months, and All time (anchored at your site's first event).",
            "Pin the ranges you use from the picker: pinned ones come first, in the order you put them, and Pinned only hides the rest behind More. From the keyboard, P pins or unpins the range in focus and Alt+↑/↓ moves a pinned one. Pins are yours and per site, kept in this browser. On a touchscreen the pin buttons are always shown.",
            "Comparisons show the preceding equal-length period beside the current one, so a delta is always against something concrete.",
            "The chart picks its own grain honestly: hours for a day, days for a month, ISO weeks for 6 and 12 months. Weekly unique visitors are merged server-side, never summed from days, so uniques stay true.",
          ]}
        />
      </DocSection>

      <DocSection title="Whose clock cuts the day">
        <p>
          Charts follow the site&apos;s reporting timezone, so Today means
          the same day for everyone on the team. To read the numbers on your
          own clock, switch the timezone from the dashboard header; it changes
          your view only. The{" "}
          <DocLink slug="timezones">timezones page</DocLink> has the details.
        </p>
      </DocSection>

      <DocSection title="Sessions and engagement">
        <p>
          A session is rebuilt server-side with a 30-minute inactivity rule;
          bounce rate and average visit duration come from it. Engagement
          time is measured with two clocks (visible time, and active time
          near a real interaction), so a tab parked in the background does
          not inflate anything.
        </p>
      </DocSection>

      <DocSection title="Freshness">
        <DocNote>
          Events typically land in charts within seconds. When the chip
          beside a card&apos;s title says Catching up, the pipeline is behind
          and the charts are honest about it; a site with no traffic simply
          shows its last visit&apos;s age. For the current moment, the{" "}
          <DocLink slug="realtime">realtime view</DocLink> is the faster
          surface.
        </DocNote>
      </DocSection>
    </DocArticle>
  );
}
