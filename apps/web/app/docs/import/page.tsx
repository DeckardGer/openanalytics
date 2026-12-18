import {
  DocArticle,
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
    </DocArticle>
  );
}
