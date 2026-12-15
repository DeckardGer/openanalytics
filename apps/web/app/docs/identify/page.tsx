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

const page = docPage("identify");
export const metadata = docsMetadata(page);

export default function IdentifyPage() {
  return (
    <DocArticle page={page}>
      <DocSection title="What identify does">
        <p>
          By default every visitor is anonymous and the identifier expires
          daily. If your site has signed-in users, you can attach your own
          stable reference to their events:
        </p>
        <DocCode caption="after your user signs in">{`oa.identify("user_8f21c4");`}</DocCode>
        <p>
          The collector stores a site-scoped hash on the identify event.
          Reports can link visits carrying the same reference, and revenue can be
          joined through Stripe&apos;s <Code>client_reference_id</Code> (see{" "}
          <DocLink slug="revenue">revenue attribution</DocLink>, recipe 2).
        </p>
      </DocSection>

      <DocSection title="It carries a consent obligation, and it is yours">
        <p>
          You control when your site sends an account reference. Review your
          consent obligations separately for this purpose. Cookie permission
          alone does not control <Code>identify()</Code>.
        </p>
        <p>
          Decide how you ask, then wire the answer. If you use a banner or a
          preference centre, tell the script:
        </p>
        <DocCode caption="wherever you record the visitor's choice">{`oa.consent("granted"); // or "denied" — denied stops everything, immediately`}</DocCode>
        <p>
          Calling <Code>oa.identify()</Code> only after your own consent check
          is the straightforward pattern, and it is the one our privacy notice
          template describes for site owners.
        </p>
      </DocSection>

      <DocSection title="The rules">
        <DocList
          items={[
            "The ID is yours: an internal account number, a database key. Our terms require it not be directly identifying; no emails, no names.",
            "It is hashed before storage with a site-scoped key, so the same reference on two sites produces unrelated values.",
            "1 to 128 characters. The identify event itself is always free; it never counts against your plan.",
            "Your reference stays stable across days. Explain this linking in your privacy notice.",
          ]}
        />
      </DocSection>

      <DocSection title="What it does not do">
        <DocNote>
          Existing events keep their original IDs. A matched conversion can
          include earlier sessions with the same browser ID. Cookieless IDs
          rotate daily, while a consented cookie can connect several days.
          On shared devices, activity under one cookie can belong to several
          people. Keep account references site-specific.
        </DocNote>
      </DocSection>
    </DocArticle>
  );
}
