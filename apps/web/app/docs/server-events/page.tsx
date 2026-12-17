import {
  Code,
  DocArticle,
  DocCode,
  DocLink,
  DocList,
  DocNote,
  DocSection,
  DocTable,
} from "@/components/docs/doc-prose";
import { docPage, docsMetadata } from "@/lib/docs";

const page = docPage("server-events");
export const metadata = docsMetadata(page);

export default function ServerEventsDocsPage() {
  return (
    <DocArticle page={page}>
      <DocSection title="When to send from the server">
        <p>
          The tracker counts what happens in a browser. Some things do not
          happen there: a subscription renewing from a webhook, an import
          finishing in a queue, a page view on a site that ships no
          JavaScript. Send those from your own backend:
        </p>
        <DocCode caption="one event, with curl">{`curl -X POST https://YOUR-COLLECTOR/v1/server/events \\
  -H "Authorization: Bearer $OA_INGEST_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "events": [{
      "event_id": "order-1001",
      "type": "custom_event",
      "name": "purchase",
      "properties": { "plan": "pro", "seats": 3 }
    }]
  }'`}</DocCode>
        <p>
          The answer is <Code>202</Code> with{" "}
          <Code>{`{"accepted":1,"duplicate":0,"bot":0}`}</Code>, and only after
          the event is durably queued. Server events take the same road as
          tracker events from there: the same validation, exclusions, bot
          filter and reports.
        </p>
      </DocSection>

      <DocSection title="The key">
        <p>
          Server ingest uses its own key type: <b>Server ingest</b>, minted
          under Settings, API keys. It is a secret (<Code>oa_ik_…</Code>,
          shown once) and it only writes: it is refused by every read
          endpoint, and neither the tracking key nor a read key is accepted in
          its place.
        </p>
        <DocNote>
          Keep it on the server. This endpoint lets the caller say who the
          visitor was, by forwarding their address and user agent, which is
          exactly why the public tracking key cannot be used for it.
        </DocNote>
      </DocSection>

      <DocSection title="From Node">
        <DocCode caption="a page view on behalf of the visitor who made the request">{`await fetch(\`\${process.env.OA_COLLECTOR_URL}/v1/server/events\`, {
  method: "POST",
  headers: {
    authorization: \`Bearer \${process.env.OA_INGEST_KEY}\`,
    "content-type": "application/json",
  },
  body: JSON.stringify({
    events: [
      {
        event_id: crypto.randomUUID(),
        type: "page_view",
        url: "https://shop.example.com/pricing",
        referrer: req.headers.referer,
        user_agent: req.headers["user-agent"],
        ip: req.socket.remoteAddress,
      },
    ],
  }),
});`}</DocCode>
        <p>
          Up to 100 events per request, so a busy backend should batch. Retry
          on <Code>429</Code> and <Code>503</Code> after the{" "}
          <Code>Retry-After</Code> they carry, with the same{" "}
          <Code>event_id</Code>s: a retry is answered <Code>duplicate</Code>,
          never stored twice.
        </p>
      </DocSection>

      <DocSection title="The fields">
        <DocTable
          head={["Field", "Required", "What it is"]}
          rows={[
            [
              <Code key="a">event_id</Code>,
              "yes",
              "Your idempotency id: an order number, a request id, a UUID. Up to 128 characters. Scoped to your site and remembered for 7 days.",
            ],
            [
              <Code key="b">type</Code>,
              "yes",
              <>
                <Code>page_view</Code>, <Code>custom_event</Code> or{" "}
                <Code>conversion</Code>. A conversion is an outcome (a sign-up,
                an activation) and counts as a goal, like{" "}
                <Code>oa.conversion()</Code> in the browser.
              </>,
            ],
            [
              <Code key="c">name</Code>,
              "custom events and conversions",
              "The event name, as with the tracker.",
            ],
            [
              <Code key="d">url</Code>,
              "page views",
              "The page URL. Sanitized and redacted exactly as the tracker's is.",
            ],
            [
              <Code key="e">occurred_at</Code>,
              "no",
              "When it happened. Omitted, the moment it was accepted. Older than 24 hours is refused.",
            ],
            [
              <Code key="f">properties</Code>,
              "no",
              "Up to 32 keys, same rules as tracker properties.",
            ],
            [
              <Code key="g">user_agent</Code>,
              "no",
              "The visitor's user agent: device, browser, OS, and the bot filter.",
            ],
            [
              <Code key="h">ip</Code>,
              "no",
              "The visitor's address: country and city, your IP exclusions, and the anonymous visitor hash. Never stored.",
            ],
            [
              <Code key="i">referrer</Code>,
              "no",
              "The visitor's Referer header. Reduced to a domain.",
            ],
            [
              <Code key="j">visitor_id</Code>,
              "no",
              "In cookie mode, the tracker's visitor cookie; otherwise an opaque id from your own cookie. See below.",
            ],
            [
              <Code key="k">session_id</Code>,
              "no",
              "The tracker's session id, when you can forward it.",
            ],
          ]}
        />
      </DocSection>

      <DocSection title="Who the visitor is">
        <p>
          With an <Code>ip</Code> and a <Code>user_agent</Code>, a server event
          gets the same anonymous, daily-rotating visitor the tracker would
          give that person, so the two line up in one session.
        </p>
        <p>
          With no <Code>ip</Code> (a webhook has no visitor on the line),
          a <Code>visitor_id</Code> keeps different people apart: it stands in
          for the address inside the same hash, still site-scoped and still
          rotating at UTC midnight. With neither, the event is counted under
          one shared anonymous visitor.
        </p>
        <p>
          <strong>If the site uses the first-party cookie</strong> (Settings
          → General → Visitor identity), forward the tracker&apos;s own
          visitor cookie instead: the value of the cookie named{" "}
          <Code>oa_v_</Code> followed by your tracking key (for example{" "}
          <Code>oa_v_oa_pk_…</Code>), exactly as the browser sent it in the
          request&apos;s <Code>Cookie</Code> header, as{" "}
          <Code>visitor_id</Code>. It is 32 lowercase hexadecimal characters.
          The server event is then the same visitor as that browser&apos;s
          tracker events, on any day and from any address, so a purchase
          your backend records joins the visits that led to it. Forward it
          only when the request carries the cookie: the tracker sets it only
          for a visitor who consented and deletes it when they withdraw, so
          never mint one on the server. Any other <Code>visitor_id</Code>,
          and any <Code>visitor_id</Code> on a cookieless site, is treated as
          described above.
        </p>
        <DocNote>
          The address is used in memory, for geography, exclusions and that
          hash, and then dropped. It is not written to the queue, the
          database, a log or an error message. The <Code>visitor_id</Code> is
          not stored either: a cookie token is kept only as a site-scoped
          keyed hash, the same one the tracker&apos;s own events get. Keep
          your own request logs free of the <Code>Cookie</Code> header and
          of the forwarded body for the same reason.
        </DocNote>
      </DocSection>

      <DocSection title="What happens to bots">
        <p>
          An event whose forwarded <Code>user_agent</Code> is an automated
          client is dropped and counted in <Code>bot</Code> in the response,
          so forwarding every request is safe. An event with no user agent is
          kept: a backend has no browser to quote. To <i>see</i> the AI
          crawlers instead of only filtering them, send them to{" "}
          <DocLink slug="crawlers">the crawler endpoint</DocLink>.
        </p>
      </DocSection>

      <DocSection title="Limits and answers">
        <DocList
          items={[
            "100 events and 256 KiB per request (64 KiB if gzip or deflate encoded).",
            "All or nothing: one invalid event, or one event_id reused with different content (409), queues none of the batch.",
            "Rate limited per site, not per address: 60,000 events a minute by default, plus the site's daily safety ceiling. 429 carries Retry-After.",
            "401 for a missing, unknown, revoked or expired key, all alike. 404 for a site being deleted.",
            "Global Privacy Control is yours to honour here: the header belongs to a browser request this endpoint never sees.",
          ]}
        />
      </DocSection>
    </DocArticle>
  );
}
