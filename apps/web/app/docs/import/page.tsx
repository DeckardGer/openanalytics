import {
  DocArticle,
  DocCode,
  DocLink,
  DocList,
  DocNote,
  DocSection,
} from "@/components/docs/doc-prose";
import { docPage, docsMetadata } from "@/lib/docs";

const page = docPage("import");
export const metadata = docsMetadata(page);

export default function ImportDocsPage() {
  return (
    <DocArticle page={page}>
      <DocSection title="How importing works">
        <p>
          Export your history from your current tool and upload it as a
          single ZIP under Settings → Import &amp; Export for daily totals.
          You can also import DataFast visitor timelines through the worker.
        </p>
        <DocList
          items={[
            "Nothing reaches your dashboard until you have reviewed exactly what the file contains: the date span, the metrics, the row counts.",
            "Imported history is stored separately and never overwrites your live events.",
            "One click rolls an import back, completely.",
          ]}
        />
      </DocSection>

      <DocSection title="What imported history can and cannot answer">
        <DocNote>
          Daily totals from tools such as Plausible, Umami and DataFast
          support daily charts and breakdowns. They cannot show individual
          visits or funnel steps. Panels show “Includes imported data” and,
          when totals are approximate, “Estimated”. For example, adding
          daily visitor counts can count a returning visitor twice.
        </DocNote>
        <DocNote>
          DataFast visitor timelines support profiles and funnels. Panels
          omit both badges even when the range also includes live traffic.
          Sessions and acquisition are inferred from visitor activity, and{" "}
          <DocLink slug="api">the read API</DocLink> still marks these
          results as reconstructed and estimated.
        </DocNote>
      </DocSection>
      <DocSection title="Bring DataFast crawler history along">
        <p>
          Add <code>--crawlers</code> to your visitor timeline export. Use the
          same private directory, dates, website and conversion flags to reuse
          cached profiles. Set DATAFAST_API_KEY privately or use the DataFast
          CLI login. Omit WEBSITE_ID for a website key.
        </p>
        <DocCode caption="From a built checkout with Node 24">{`node scripts/datafast-history.ts example.org 2026-01-01 2026-07-01 "$HOME/example-history" WEBSITE_ID --crawlers`}</DocCode>
        <p>
          Copy datafast-history.zip into the worker as /tmp/datafast.zip,
          readable by its node user. Replace the site slug and dates. Check
          the days, distinct crawlers and total requests across all verdicts
          before publishing the run ID printed during staging.
        </p>
        <DocCode caption="Inside the worker">{`CLI=apps/worker/dist/imports/import-file.js
node "$CLI" --site example-org --provider datafast --file /tmp/datafast.zip --cutover 2026-07-01
node "$CLI" --site example-org --review RUN_ID`}</DocCode>
        <DocCode caption="After review">{`node "$CLI" --site example-org --publish RUN_ID`}</DocCode>
        <p>
          Publication replaces the previous import. Use the same command with
          <code> --rollback RUN_ID</code> to undo both histories together.
          Live crawler counts start at midnight on the cutover date in the
          export timezone. Without the flag, all crawler counts stay live.
        </p>
        <p>
          DataFast provides counts by local day, path and crawler. Each day
          sits at its midpoint, so charts including history use daily buckets.
          Whole days in the original timezone give exact request counts.
          Partial days and other timezones can shift totals. HTTP statuses
          belong to pages, so error counts by crawler and verification are
          proportional estimates. Only IP-verified hits count on the{" "}
          <DocLink slug="crawlers">AI crawlers</DocLink> card. Requests known
          only by user agent appear under Unknown in See all.
        </p>
      </DocSection>
    </DocArticle>
  );
}
