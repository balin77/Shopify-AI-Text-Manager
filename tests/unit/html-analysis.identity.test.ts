// @vitest-environment node
/** `analyzeStorefrontPage` must compute what the crawl used to compute inline. */

import * as cheerio from "cheerio";
import { describe, expect, it } from "vitest";
import {
  analyzeStorefrontPage,
  countImagesWithoutAlt,
  extractAppJsonLdTypes,
  extractJsonLdTypes,
  extractMetaRobots,
  extractSocialTags,
  MAX_LINKS_PER_PAGE,
} from "~/utils/html-analysis.js";

/** The computation as it stood inline in crawl.service.ts. */
function reference(html: string) {
  const $ = cheerio.load(html);
  const hasBody = $("body").length > 0;
  const clone = ((hasBody ? $("body") : $.root()) as any).clone();
  clone.find("nav, footer, script, style, noscript").remove();
  const text = clone.text().replace(/\s+/g, " ").trim();
  const images = countImagesWithoutAlt($);
  const social = extractSocialTags($);
  const links: { href: string; anchor: string | null }[] = [];
  $("a[href]").each((_, el) => {
    const href = $(el).attr("href");
    if (!href) return;
    links.push({ href, anchor: $(el).text().replace(/\s+/g, " ").trim().slice(0, 200) || null });
  });
  return {
    title: $("title").first().text().trim() || null,
    metaDesc: $('meta[name="description"]').attr("content")?.trim() || null,
    canonical: $('link[rel="canonical"]').attr("href")?.trim() || null,
    h1Count: $("h1").length,
    wordCount: text ? text.split(" ").length : 0,
    metaRobots: extractMetaRobots($),
    h1First: $("h1").first().text().replace(/\s+/g, " ").trim().slice(0, 300) || null,
    imgCount: images.imgCount,
    imgMissingAlt: images.imgMissingAlt,
    jsonLdTypes: extractJsonLdTypes($),
    jsonLdAppTypes: extractAppJsonLdTypes($),
    ogTags: social.og,
    twitterTags: social.twitter,
    ogAppTags: social.app,
    links,
    linksTruncated: false,
  };
}

const FIXTURES: Record<string, string> = {
  entities: `<!doctype html><html><head><title> A &amp; B &ndash; Shop </title>
    <meta name="description" content="  &quot;x&quot;  "><link rel="canonical" href=" https://x/a ">
    </head><body><h1>Ä <span>&uuml;</span></h1><a href="/a?x=1&amp;y=2">  R &amp; D </a></body></html>`,
  nestedNavFooter: `<body><nav><a href="/n">Nav</a><footer>in nav</footer></nav><main>one two<a href="/e"></a>
    <a href="">empty href</a><a>no href</a></main><footer><p>foot</p><a href="#">#</a></footer></body>`,
  noscript: `<body>words here<noscript><a href="/ns">ns</a> hidden words</noscript><script>var a=1</script><style>a{}</style></body>`,
  noHead: `<p>Just a paragraph</p><h1>One</h1><h1>Two</h1><img src=a><img src=b alt="  "><img src=c alt="c">`,
  uppercaseMeta: `<head><meta name="ROBOTS" content="noindex"><meta name="Googlebot" content="nofollow">
    <meta property="OG:Title" content="t" data-contentpilot="og"><meta name="twitter:card" content="s"><meta property="og:image" content=""></head>`,
  jsonLd: `<script type="application/ld+json" data-contentpilot="p">{"@type":["Product","Thing"]}</script>
    <script type="application/ld+json">{"@graph":[{"@type":"Organization"},{"@type":"Product"}]}</script>
    <script type="application/ld+json">not json</script>`,
  emptyDocument: "",
};

describe("analyzeStorefrontPage", () => {
  for (const [name, html] of Object.entries(FIXTURES)) {
    it(`matches the previous computation: ${name}`, () => {
      expect(analyzeStorefrontPage(html)).toEqual(reference(html));
    });
  }

  it("bounds what a result can carry", () => {
    const long = "x".repeat(10_000);
    const result = analyzeStorefrontPage(
      `<title>${long}</title><meta name="description" content="${long}"><link rel="canonical" href="/${long}">` +
        `<a href="/${long}">skipped</a>` +
        '<a href="/a">a</a>'.repeat(MAX_LINKS_PER_PAGE + 5),
    );
    expect(result.title).toHaveLength(2000);
    expect(result.metaDesc).toHaveLength(5000);
    expect(result.canonical).toHaveLength(4096);
    expect(result.links).toHaveLength(MAX_LINKS_PER_PAGE);
    expect(result.links[0].href).toBe("/a");
    expect(result.linksTruncated).toBe(true);
  });
});
