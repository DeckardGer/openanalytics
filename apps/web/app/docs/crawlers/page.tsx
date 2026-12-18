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

const page = docPage("crawlers");
export const metadata = docsMetadata(page);

export default function CrawlersDocsPage() {
  return (
    <DocArticle page={page}>
      <DocSection title="Why crawlers need their own road in">
        <p>
          GPTBot, ClaudeBot, ChatGPT-User, PerplexityBot and the rest fetch
          your pages without running JavaScript, so the tracker never sees
          one. Your server sees every one. Report those requests and the
          dashboard&apos;s <b>AI crawlers</b> card shows who fetched what, and
          why.
        </p>
        <p>
          Crawler hits are requests, not visitors. They are stored in a table
          of their own and are in no visitor, pageview or session number
          anywhere.
        </p>
      </DocSection>

      <DocSection title="Set it up">
        <DocList
          items={[
            <>
              Mint a <b>Server ingest</b> key under Settings, API keys. It is
              a secret; see <DocLink slug="server-events">server-side events</DocLink>{" "}
              for what the key is.
            </>,
            <>
              Copy{" "}
              <Code>docs/crawlers/openanalytics-crawlers.ts</Code> from the
              repository into your project. It is one file with no
              dependencies.
            </>,
            "Call it from your middleware or your edge, as below. It reports after the response, so it adds nothing to a page's latency, and it never throws.",
          ]}
        />
        <DocCode caption="Next.js: middleware.ts (or proxy.ts on Next.js 16)">{`import { NextResponse, type NextFetchEvent, type NextRequest } from "next/server";
import { reportCrawlerHit } from "./openanalytics-crawlers";

export function middleware(request: NextRequest, event: NextFetchEvent) {
  event.waitUntil(
    reportCrawlerHit(request, {}, {
      endpoint: process.env.OA_COLLECTOR_URL ?? "",
      ingestKey: process.env.OA_INGEST_KEY ?? "",
    }),
  );
  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};`}</DocCode>
        <DocCode caption="Cloudflare Worker, in front of any origin">{`import { reportCrawlerHit } from "./openanalytics-crawlers";

export default {
  async fetch(request, env, ctx) {
    ctx.passThroughOnException();
    const response = await fetch(request);
    ctx.waitUntil(
      reportCrawlerHit(request, { status: response.status }, {
        endpoint: env.OA_COLLECTOR_URL,
        ingestKey: env.OA_INGEST_KEY,
      }),
    );
    return response;
  },
};`}</DocCode>
        <p>Or send hits yourself, from anything that can make a request:</p>
        <DocCode caption="curl">{`curl -X POST https://YOUR-COLLECTOR/v1/server/crawler-hits \\
  -H "Authorization: Bearer $OA_INGEST_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"hits":[{"path":"/pricing","user_agent":"GPTBot/1.4","ip":"132.196.86.17","status":200}]}'`}</DocCode>
      </DocSection>

      <DocSection title="What is sent, and what is kept">
        <DocTable
          head={["Sent", "Kept"]}
          rows={[
            [
              "The URL, without its query string (or just the path)",
              "The path, without its query string. The host is checked against your hostname exclusions and not stored.",
            ],
            [
              "The user agent",
              "Only which documented crawler it names (for example gptbot). The string is not stored. A user agent that names no known crawler is dropped entirely.",
            ],
            [
              "The address the request came from",
              "Nothing but a verdict: verified, unverified or unknown. The address is compared with the vendor's published ranges and dropped.",
            ],
            ["The status you answered with", "The status."],
          ]}
        />
        <DocNote>
          Send everything that looks automated. The collector holds the
          directory of documented crawlers and keeps only those, so the helper
          can be generous without anything unknown being stored.
        </DocNote>
      </DocSection>

      <DocSection title="The three purposes">
        <DocTable
          head={["Tab", "What it means", "Examples"]}
          rows={[
            [
              "AI answers",
              "A live fetch a person triggered: they asked an assistant and it opened your page to answer.",
              "ChatGPT-User, Claude-User, Perplexity-User, DuckAssistBot, MistralAI-User, Google-Agent",
            ],
            [
              "Indexing",
              "Crawling for the search index an AI product answers from and links out of.",
              "OAI-SearchBot, PerplexityBot, Claude-SearchBot, Applebot",
            ],
            [
              "Training",
              "Crawling that may feed model training.",
              "GPTBot, ClaudeBot, CCBot, Amazonbot, meta-externalagent, Bytespider",
            ],
          ]}
        />
        <p>
          Googlebot and Bingbot count under Indexing, including earlier
          requests. Applebot also powers search in Siri, Safari and Spotlight.
          We count it under Indexing even when DataFast labels it Training.
          Imported names that match the directory use the same category as
          live requests. Other names keep their DataFast category.
        </p>
        <p>
          <Code>Google-Extended</Code> and <Code>Applebot-Extended</Code> will
          never appear. They are robots.txt settings that control how crawled
          content is used; neither has a crawler of its own.
        </p>
      </DocSection>

      <DocSection title="Verified, unknown and unverified">
        <p>
          User agents are easy to spoof. The card, API and MCP tools count
          only IP-verified requests by default, matching DataFast’s
          verified-only view. See all lets you inspect each group separately.
          OpenAI, Anthropic,
          Perplexity, Google, Amazon, Apple, Mistral, DuckDuckGo, Bing and
          Common Crawl publish the address ranges their crawlers use, so when
          you send the address:
        </p>
        <DocList
          items={[
            "Verified: the address is inside the vendor's published ranges.",
            "Unverified means the address fell outside the published ranges.",
            "Unknown: nothing could be checked. The vendor publishes no ranges (Meta, ByteDance), no address was sent, or the ranges have not been fetched yet. DataFast user-agent-only requests also appear here.",
          ]}
        />
        <p>
          The ranges are refreshed once a day. A list that could not be
          refreshed for a week stops being used, and those hits become
          unknown rather than spoofed.
        </p>
      </DocSection>

      <DocSection title="Crawled vs. sent visitors">
        <p>
          The See all view sets two numbers side by side for each page and
          company: how often the company&apos;s crawlers fetched the page, and
          how many visitors its assistant sent there (the same visits the AI
          referrals card counts). It answers whether the pages OpenAI crawls
          are the ones ChatGPT sends people to. A hit is a request and a
          visitor is a person, so read them together rather than dividing one
          by the other. This comparison covers at most 92 days.
        </p>
      </DocSection>

      <DocSection title="Limits">
        <DocList
          items={[
            "500 hits and 256 KiB per request.",
            "A hit_id makes a retry safe; without one a hit is stored each time it is sent. The helper sends one.",
            "Your site's path, hostname and IP exclusions apply to crawler hits too. A hostname exclusion needs the host, so it applies to hits sent with a url (the helper sends one), not to a bare path.",
            "The same rate limits and error answers as server-side events.",
          ]}
        />
      </DocSection>
    </DocArticle>
  );
}
