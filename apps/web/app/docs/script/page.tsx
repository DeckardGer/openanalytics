import {
  Code,
  DocArticle,
  DocCode,
  DocLink,
  DocNote,
  DocSection,
  DocTable,
} from "@/components/docs/doc-prose";
import { COLLECTOR_BASE_URL } from "@/lib/api";
import { docPage, docsMetadata } from "@/lib/docs";

const page = docPage("script");
export const metadata = docsMetadata(page);

export default function ScriptOptionsPage() {
  return (
    <DocArticle page={page}>
      <DocSection title="Attributes">
        <p>
          Every option rides on the script tag itself. A missing attribute
          means the server decides; <Code>false</Code> and <Code>0</Code> are
          the only falsey values.
        </p>
        <DocTable
          head={["Attribute", "Effect"]}
          rows={[
            [
              <Code key="b">data-debug</Code>,
              "Logs transport failures to the browser console. Useful while installing, off in production.",
            ],
            [
              <Code key="c">data-respect-gpc</Code>,
              "Honour Global Privacy Control. On by default.",
            ],
            [
              <Code key="d">data-respect-dnt</Code>,
              "Honour Do Not Track, in any of its spellings. On by default.",
            ],
            [
              <Code key="e">data-require-consent</Code>,
              "Collect nothing until your consent banner calls oa.consent('granted'). Off by default, because measurement here is aggregate and first-party.",
            ],
            [
              <Code key="visitor">data-visitor-consent=&quot;granted&quot;</Code>,
              "Use only with prior permission on this page. Enables persistent identity only if the site also opted in. Strict storage and honoured opt-out signals still block it.",
            ],
            [
              <Code key="visitor-id">data-visitor-id=&quot;cookie&quot;</Code>,
              "Add when the site uses First-party cookie. Visitors with permission then have their ID from the first event, without waiting for configuration. It is not permission by itself. Remove it if you switch the site back to Cookieless.",
            ],
            [
              <Code key="f">data-storage=&quot;none&quot;</Code>,
              "Strict mode: the script neither writes to nor reads from localStorage and sessionStorage. The per-tab session hint, the offline queue and the consent state then last one page load, and #oa-ignore does not work.",
            ],
            [
              <Code key="g">data-outbound-links=&quot;false&quot;</Code>,
              "Stop recording clicks on links to other sites (the Outbound links card). On by default.",
            ],
            [
              <Code key="h">data-scroll-depth</Code>,
              "Record how far down each page visitors scroll, as the events oa:scroll_25, oa:scroll_50, oa:scroll_75 and oa:scroll_100, each once per pageview. Off by default.",
            ],
            [
              <Code key="i">data-auto-purchase=&quot;false&quot;</Code>,
              "Stop the script from linking a payment by itself on a success page (the oa:purchase signal sent when the address carries a Polar checkout_id). For a site that links its payments another way. On by default, and only ever sent with Attributed revenue on.",
            ],
          ]}
        />
        <DocNote>
          By default the collector also drops requests with <Code>Sec-GPC: 1</Code>.
          To measure GPC visitors, set <Code>data-respect-gpc=&quot;false&quot;</Code>{" "}
          on the tag and <Code>INGEST_RESPECT_GPC=false</Code> on the collector.
          In cookie mode these visitors also get the first-party cookie once they
          grant visitor storage consent. For DNT, setting{" "}
          <Code>data-respect-dnt=&quot;false&quot;</Code> on the tag alone has the
          same effect.
        </DocNote>
      </DocSection>

      <DocSection title="Example: staging install">
        <p>
          Create a separate site for staging and use its own tracking key, so
          staging traffic never mixes into production charts. (An older{" "}
          <Code>data-test-mode</Code> attribute is retired and ignored: traffic
          from snippets still carrying it is ordinary, visible and billable.)
        </p>
        <DocCode caption="<head> on staging">{`<script
  async
  src="${COLLECTOR_BASE_URL}/oa.js"
  data-key="YOUR_STAGING_SITE_KEY"
  data-collector="${COLLECTOR_BASE_URL}"
  data-debug="true"
></script>`}</DocCode>
      </DocSection>

      <DocSection title="What the script does on its own">
        <p>
          With no options at all, the tracker records pageviews (including
          client-side pathname changes), engagement time (visible time, and
          active time near a real interaction),{" "}
          <DocLink slug="web-vitals">Core Web Vitals</DocLink>, clicks on
          links to other sites, the events you mark up, including{" "}
          <DocLink slug="custom-events">scroll goals</DocLink>, where on the
          page clicks land, and a presence ping for{" "}
          <DocLink slug="realtime">realtime</DocLink> while the tab is
          visible. Pageviews and
          outbound clicks send immediately by default, because the page may be
          gone a moment later. With advance cookie consent but no{" "}
          <Code>data-visitor-id</Code>, the first pageview
          waits up to 10 seconds for configuration. If the wait expires, the
          request fails or the tab becomes hidden first, the tracker sends
          the view cookieless. When configuration arrives later, a returning
          browser goes back to its cookie ID and a new visitor stays
          cookieless until the next page load. Other events batch for
          about a second. The tracker uses sendBeacon to send pending events
          each time a tab hides or the page closes, including after a return.
        </p>
        <p>
          An outbound click is any way of following a link to another site: a
          plain click, a new tab or window, a middle click, the keyboard. A
          link to your own host, a subdomain or parent of it, or a domain on
          your site&apos;s allowlist is not outbound, and neither is a{" "}
          <Code>mailto:</Code> or <Code>tel:</Code> link. Only the host and
          path are recorded: the query string and fragment are never read,
          and anything in the path shaped like a token, an email address or a
          long number reads <Code>[redacted]</Code>.
        </p>
        <p>
          For a site with Attributed revenue on, a page whose address carries
          a Polar <Code>checkout_id</Code> (a checkout&apos;s success page)
          sends one <Code>oa:purchase</Code> signal with that id, and{" "}
          <Code>oa.checkoutRef()</Code> sends one <Code>oa:checkout</Code>{" "}
          signal with the reference it returns. That is how a payment is
          linked to its visit; see <DocLink slug="revenue">revenue</DocLink>.
          Neither is a conversion you tracked: they are left out of the
          events list and of every count of conversions, so a site that also
          sends its own purchase event sees each sale once. A site that
          redacts <Code>checkout_id</Code> (Settings, redacted query keys)
          sends no <Code>oa:purchase</Code>, and{" "}
          <Code>data-auto-purchase=&quot;false&quot;</Code> turns it off
          outright. Whatever the setting, <Code>checkout_id</Code> is removed
          from every page address and referrer the script records.
        </p>
        <p>
          Site-level behaviour (heartbeat cadence, redacted query keys,
          no-code rules, sampling) comes from your site&apos;s configuration
          and updates without touching the snippet.
        </p>
        <p>
          Four of those signals can be switched off per site under Settings ›
          General › Tracking features: web vitals, engagement time, click
          positions and live presence. Each row says where its data shows up.
          Engagement time is what bounce rate and visit duration are made of;
          click positions (the element, its redacted text and where it was
          clicked, up to 100 per pageview) are stored but no view in the
          dashboard shows them yet. The same panel sets how many clicks are
          kept and how often the presence ping is sent. Browsers pick a change
          up within about five minutes, on their next page load.
        </p>
      </DocSection>

      <DocSection title="What it never does">
        <p>
          No fingerprinting,
          no keystrokes, no form values, no session replay. The full list,
          with the reasons, is on the{" "}
          <DocLink slug="privacy">privacy and consent</DocLink> page.
        </p>
      </DocSection>
    </DocArticle>
  );
}
