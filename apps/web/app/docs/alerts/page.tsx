import {
  DocArticle,
  DocCode,
  DocList,
  DocNote,
  DocSection,
  DocTable,
} from "@/components/docs/doc-prose";
import { docPage, docsMetadata } from "@/lib/docs";

const page = docPage("alerts");
export const metadata = docsMetadata(page);

const VERIFY = `import { createHmac, timingSafeEqual } from "node:crypto";

// header: the X-OpenAnalytics-Signature value, "t=<unix>,v1=<hex>"
function verify(rawBody, header, secret, toleranceSeconds = 300) {
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=")));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || Math.abs(Date.now() / 1000 - t) > toleranceSeconds) return false;
  const expected = createHmac("sha256", secret).update(\`\${parts.t}.\${rawBody}\`).digest("hex");
  const given = Buffer.from(parts.v1 ?? "", "hex");
  return given.length === 32 && timingSafeEqual(given, Buffer.from(expected, "hex"));
}`;

const BODY = `{
  "id": "6f1c…",
  "delivery_id": "0b7e…",
  "type": "sale",
  "occurred_at": "2026-12-16T12:00:04.000Z",
  "site": { "id": "3f2a…", "name": "Shop" },
  "title": "New sale: $49.00",
  "text": "Shop · New sale: $49.00\\nProduct: Pro\\nSource: news.ycombinator.com (Social)",
  "url": "https://app.example.com/dashboard/shop",
  "data": { "amount_minor": 4900, "currency": "usd", "product": "Pro", "purchase_kind": "one_off" }
}`;

export default function AlertsDocsPage() {
  return (
    <DocArticle page={page}>
      <DocSection title="What can alert you">
        <DocTable
          head={["Alert", "Default", "When"]}
          rows={[
            [
              "Sales and subscriptions",
              "On",
              "A new sale, subscription or trial, or a cancellation, with the amount, the plan and the source once attribution knows it. Renewals and plan changes are off by default. Owners only.",
            ],
            [
              "Tracking stopped",
              "On",
              "No events for 6 hours (you choose 1–168) on a site that normally has them in that time, and again when events come back.",
            ],
            [
              "Traffic spikes and drops",
              "On",
              "An hour's visitors against the median of the same hour over the last four weeks. Sensitivity low, medium or high, and a minimum number of visitors so a small site is not told five is a spike.",
            ],
            [
              "Goals",
              "Off",
              "Events you name — custom events, conversions, oa: events — as they happen, or once a day's count reaches a number.",
            ],
            [
              "Summaries",
              "Weekly",
              "Monday morning in your reporting timezone (daily too, if you like): visitors and the change, top sources and pages, revenue, new and churned MRR.",
            ],
          ]}
        />
        <DocNote>
          One incident sends one alert: a spike that lasts three hours is one
          message, and tracking that stays off is one message plus one when it
          is back. Nothing that happened before you switched an alert on is
          sent.
        </DocNote>
      </DocSection>

      <DocSection title="Where they go">
        <DocList
          items={[
            "Telegram: Settings → Alerts → Telegram → Connect, then open the link and press Start. Use “Add to a group” for a group chat. The link works once, for 15 minutes. The install's operator adds the bot first, under Account → Deployment.",
            "Email: switch on “Email me”. Each owner and admin decides for themselves, and alerts go to their account address.",
            "Webhook: any https endpoint — your code, n8n, Zapier, a chat bridge. Each alert is a signed JSON POST.",
            "Each alert can go to every channel (the default) or to the ones you pick under Options. A channel takes at most 30 alerts an hour.",
          ]}
        />
        <DocNote>
          Revenue is owner-only. A new Telegram chat or webhook gets revenue
          alerts only after an owner turns its Revenue switch on, email sends
          them to owners only, and only an owner can change the URL or secret
          of a webhook that receives revenue. No alert ever contains anything
          about a visitor.
        </DocNote>
      </DocSection>

      <DocSection title="Checking a webhook">
        <p>
          The body, and three headers: <code>X-OpenAnalytics-Event</code> (the
          type), <code>X-OpenAnalytics-Delivery</code> and{" "}
          <code>X-OpenAnalytics-Signature</code>.
        </p>
        <p>
          A delivery is retried when your endpoint is slow or answers 5xx, so
          the same alert can arrive twice. Deduplicate on the body’s{" "}
          <code>delivery_id</code>, after checking the signature: it is the
          same on every attempt, and being in the body it is signed. The{" "}
          <code>X-OpenAnalytics-Delivery</code> header repeats it but is not
          signed, so do not key on the header.
        </p>
        <DocCode caption="body">{BODY}</DocCode>
        <p>
          The signature is <code>t=&lt;unix seconds&gt;,v1=&lt;hex&gt;</code>,
          an HMAC-SHA256 of <code>&lt;t&gt;.&lt;raw body&gt;</code> with your
          signing secret. Compute it over the body exactly as received, before
          parsing it.
        </p>
        <DocCode caption="verify in Node">{VERIFY}</DocCode>
        <DocList
          items={[
            "Answer 2xx to accept, within ten seconds (DNS and connect included). 408, 429 and 5xx are retried after 30 s, 2 min, 10 min, 30 min and 2 h; anything else, including a redirect, fails the delivery.",
            "A URL that resolves to a private, loopback or otherwise reserved address is refused, unless the operator allowed private networks.",
          ]}
        />
      </DocSection>

      <DocSection title="History">
        <p>
          Settings → Alerts → History lists every alert for 90 days with each
          channel’s result: delivered, queued (email on its way to the mail
          relay), retrying (and why), failed, or not sent on purpose (the
          hourly limit, a paused channel, nobody opted in).
          Use “Send test” on a channel to check it end to end. The{" "}
          <code>alert_history</code> MCP tool reads the same list.
        </p>
      </DocSection>
    </DocArticle>
  );
}
