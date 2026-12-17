import {
  Code,
  DocArticle,
  DocCode,
  DocLink,
  DocList,
  DocNote,
  DocSection,
} from "@/components/docs/doc-prose";
import { COLLECTOR_BASE_URL } from "@/lib/api";
import { docPage, docsMetadata } from "@/lib/docs";

const page = docPage("privacy");
export const metadata = docsMetadata(page);

export default function PrivacyDocsPage() {
  return (
    <DocArticle page={page}>
      <DocSection title="The short version">
        <p>
          By default the tracker sets no visitor cookie. A site-scoped hash
          rotates at UTC midnight and the collector discards raw IP addresses.
          The tracker uses browser storage for a per-tab session hint, offline
          retries, consent preferences and a five-minute configuration cache.
          Use <Code>data-storage=&quot;none&quot;</Code> for memory-only
          storage. This also disables persistent visitor IDs.
        </p>
      </DocSection>

      <DocSection title="Optional visitor cookie">
        <p>
          An owner or admin can enable First-party cookie in Settings → General
          → Visitor identity. The site still measures cookieless until the
          visitor gives specific permission. Your consent manager must apply the
          choice on every page and propagate withdrawals to open tabs.
        </p>
        <DocCode caption="After the script loads, in your consent callback">{`function onVisitorConsentChange(granted) {
  oa.visitorConsent(granted === true);
}`}</DocCode>
        <p>
          Pass <Code>true</Code> after consent and <Code>false</Code> on
          withdrawal to delete the ID and continue cookieless. If permission is
          already known, use the{" "}
          <DocLink slug="install">pre-consented snippet</DocLink> so the landing
          view can use the same identity. Early exits, slow or failed
          configuration and offline retries can still count cookieless.
        </p>
        <p>
          The random 128-bit ID lives in <Code>oa_v_&lt;tracking key&gt;</Code>
          for up to 365 days. Subdomains on the same registrable domain share
          the cookie with that key. It uses SameSite=Lax and Secure on HTTPS. If
          cookies fail, localStorage on that origin holds the ID with a 365-day
          age check. The collector stores a site-specific keyed hash. This is
          pseudonymous tracking. Anyone sharing a browser may share an ID.
        </p>
        <p>
          Returning browsers can count once across days, complete a visitor
          funnel or connect a purchase to an earlier visit. Changing modes or
          withdrawing permission can split a visit. Neither rewrites history.
          Configuration changes take effect as caches refresh.
        </p>
        <DocNote>
          Explain the purpose and duration in your privacy notice and make
          withdrawal easy. Check the rules where you operate, including{" "}
          <DocLink href="https://europa.eu/youreurope/business/growing/digitalising/online-privacy/index_en.htm">
            EU cookie guidance
          </DocLink>
          . If prior consent is needed for any device access or measurement,
          wait to load the script until you have it.
        </DocNote>
      </DocSection>

      <DocSection title="Customer emails">
        <p>
          By default no email address of anyone your site measures is stored.{" "}
          <Code>oa.identify()</Code> keeps a hash of your user ID, and a
          payment is kept under a hash of the provider&apos;s customer ID.
        </p>
        <p>
          An owner or admin can turn on Show customer emails in Settings →
          General. From then on the address your site passes to{" "}
          <Code>oa.identify(id, {"{"} email {"}"})</Code> and the customer
          email your payment provider sends are stored, and owners and admins
          see them in the dashboard. See{" "}
          <DocLink slug="identify">identify</DocLink> for the details.
        </p>
        <DocNote>
          Turning this on means storing personal data. Your privacy notice has
          to say that you keep your users&apos; and customers&apos; email
          addresses in your analytics, why, for how long, and how to have them
          removed. Check whether you need consent or another legal basis
          where you operate.
        </DocNote>
        <DocList
          items={[
            "Where it is stored: one Postgres table of your install, keyed by the hash the analytics store already holds. Not in ClickHouse, not in the event stream, not in an export, not in a log.",
            "Who sees it: owners and admins signed in to the dashboard. Not viewers, public dashboards, API keys, OAuth applications, the MCP tools or the assistant.",
            "How long: until an owner or admin deletes the stored emails, or the site is deleted. Turning the setting off stops storing and showing them and deletes nothing.",
            "Opt-out signals still apply: a visitor who sends Global Privacy Control, or who denied consent, is not measured, so no identify and no address from their browser is stored. A payment provider's address for a paying customer does not come from the browser and is stored while the setting is on.",
            "Your backups contain what your database contains. An address deleted here stays in a backup taken before until that backup expires.",
          ]}
        />
      </DocSection>

      <DocSection title="Opt-out signals">
        <DocList
          items={[
            "Global Privacy Control: a visitor sending GPC is not measured. Honoured in the browser and again at our servers, so no snippet configuration can override it. Only the install's operator can turn the server half off (INGEST_RESPECT_GPC=false on the collector); a site then also needs data-respect-gpc=\"false\" on the snippet. GPC is a legally binding opt-out in some places, so that is a decision to make on purpose.",
            "Do Not Track: honoured by default; a per-site setting on the snippet.",
            "One consequence worth knowing: privacy-signal visitors are simply absent from your numbers, which is one reason totals can sit below cookie-based tools.",
          ]}
        />
      </DocSection>

      <DocSection title="The consent API">
        <p>
          General collection consent is separate. Granting it alone never
          enables visitor cookies. Denying it also clears the visitor ID. Review{" "}
          <DocLink slug="identify">identify</DocLink> and attributed revenue
          separately because they can link activity to an account or order. To
          require consent for measurement, use the following tag.
        </p>
        <DocCode caption="gate collection until consent">{`<script
  async
  src="${COLLECTOR_BASE_URL}/oa.js"
  data-key="YOUR_TRACKING_KEY"
  data-collector="${COLLECTOR_BASE_URL}"
  data-require-consent="true"
></script>`}</DocCode>
        <DocCode caption="wire your banner to it">{`function onMeasurementConsentChange(granted) {
  oa.consent(granted ? "granted" : "denied");
}`}</DocCode>
        <DocList
          items={[
            "With data-require-consent, nothing is collected until granted.",
            "Denied is final for that visitor regardless of any other setting, and the choice persists in localStorage on their device — or for the page only, in strict mode.",
            "Every signal the script could send passes through one decision point; there is no path around it.",
            "With attributed revenue off, no payment is linked to a visitor at all: no order_id is sent, one that arrives anyway is dropped on the server, and the matcher skips the site — including the routes that come from your own payment integration rather than a browser.",
          ]}
        />
      </DocSection>

      <DocSection title="Where data lives">
        <p>
          Your self-hosted deployment determines where data is stored. Include
          your actual hosting, proxy and backup arrangements in your privacy
          notice.
        </p>
      </DocSection>
    </DocArticle>
  );
}
