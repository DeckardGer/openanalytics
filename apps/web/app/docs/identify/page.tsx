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

      <DocSection title="Profile labels">
        <p>
          A profile shows <strong>Account</strong> when the visitor ID links
          to one signed-in user in the selected range. This also applies to
          imported visitor timelines. Anonymous and shared IDs keep their{" "}
          <strong>Cookie ID</strong> or <strong>Cookieless ID</strong> label.
          Shared IDs also carry a warning, even when opened from a search.
        </p>
      </DocSection>

      <DocSection title="Showing who they are: customer emails">
        <p>
          Out of the box a signed-in visitor is a generated name and a hash,
          and no email address is stored anywhere. If you want to see who each
          signed-in visitor and paying customer is, turn on{" "}
          <strong>Show customer emails</strong> in Settings → General (owner or
          admin), and pass the address as a second argument:
        </p>
        <DocCode caption="after your user signs in">{`oa.identify(user.id, { email: user.email });`}</DocCode>
        <DocNote>
          An email address is personal data. Turning this on means your
          install stores your users&apos; and customers&apos; addresses, and
          your site&apos;s privacy notice has to say so: what is stored, why,
          for how long, and how someone asks for it to be removed. The switch
          is off by default and it is yours to turn on.
        </DocNote>
        <DocList
          items={[
            "With the setting off, the address is dropped the moment it arrives and nothing is shown. It is safe to ship the two-argument call before you turn the setting on.",
            "With it on, the address is stored in Postgres, in one table, next to the same hash the analytics store already holds. The events, the reports and ClickHouse never contain an address.",
            "Turning it on reaches the collector within about half a minute; an identify sent before that is not captured, and the next one is.",
            "The ID in the first argument is still hashed and still must not be an email. The address goes in the second argument and nowhere else.",
            "The address is trimmed and lowercased. Anything that is not one address, or is longer than 254 characters, is ignored; the identify itself still counts.",
            "If you connected Polar or Stripe, the customer email the provider sends with an order, a checkout or a charge is stored too, and a backfill fills in customers you already had. When the provider's address and the one you pass to identify() differ for the same person, the identify() address is the one shown.",
          ]}
        />
      </DocSection>

      <DocSection title="Who sees an address, and where">
        <DocList
          items={[
            "Owners and admins of the site, signed in to the dashboard. Viewers never do.",
            "On Visitors (each signed-in row, and a search by email), on a visitor's profile, on Revenue transactions and their journey, and in the paying-visitors list. Revenue itself stays owner-only.",
            "Never on a public dashboard or its API, never through an API key, an OAuth application, the MCP tools or the assistant, and never in an export. Those keep working exactly as before, on hashes.",
            "A search by email is sent in the request body, so an address is never part of a URL, and the server does not write it to its logs.",
            "Turning the setting on or off, and deleting the stored addresses, are recorded in the site's audit trail with who did it. The record holds counts, never an address.",
          ]}
        />
      </DocSection>

      <DocSection title="Turning it off, and deleting">
        <DocList
          items={[
            "Turning the setting off stops storing and showing addresses. It deletes nothing: turning it back on shows what was stored before.",
            "Delete stored emails, on the same settings panel, removes every stored address of the site at once. Visitors, their history and their payments stay, under generated names. It cannot be undone.",
            "While the setting is on, a deleted address comes back the next time that person signs in or pays. To remove someone for good, stop passing their address (or turn the setting off) and then delete.",
            "There is no delete for one person's address on its own yet. To remove one, delete the stored addresses and let the others return as people sign in.",
            "Deleting the site deletes its addresses with everything else. An account cannot be deleted while it still owns a site, so deleting your account removes them too, by way of the site.",
          ]}
        />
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
            "The ID is yours: an internal account number, a database key. It must not be directly identifying: no emails, no names. An address belongs in the second argument, which is kept only if you turned customer emails on.",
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
