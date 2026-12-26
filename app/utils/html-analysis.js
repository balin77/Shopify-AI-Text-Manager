/**
 * Everything that PARSES storefront HTML / XML.
 *
 * It runs inside a worker thread (`html-analysis.worker.js`), never on the main
 * thread: some documents take far longer to parse than their size suggests, and
 * only a worker can be terminated on a time or memory limit. Main-thread code
 * reaches it through `app/services/seo/html-worker.server.ts`.
 *
 * Plain JavaScript (ESM, JSDoc types) because the worker loads it from the
 * source tree at runtime, and in `app/utils` because the production image
 * copies that directory — a file in the project root would need its own COPY
 * line. Imports only cheerio and its leaf constants file; never a TS module.
 */

import * as cheerio from "cheerio";
import {
  MAX_JSON_LD_TYPES_PER_PAGE,
  SITEMAP_PAGE_URL_CAP,
  SITEMAP_SUB_SITEMAP_CAP,
} from "./html-analysis-limits.js";
import { cutText } from "./text-bounds.js";

/** @typedef {import("cheerio").CheerioAPI} CheerioAPI */

// ── Result bounds ──────────────────────────────────────────────────────────
// A result (and what the crawl keeps for up to 2000 pages) stays small.

const MAX_TITLE_LENGTH = 2000;
const MAX_META_DESC_LENGTH = 5000;
const MAX_CANONICAL_LENGTH = 4096;
/** Longer hrefs are skipped: no real link is that long (data: URIs usually are). */
const MAX_HREF_LENGTH = 4096;
export const MAX_LINKS_PER_PAGE = 10_000;

// ── JSON-LD detection (§ live structured-data coverage) ────────────────────

/** Defensive bound on a single @type string before it reaches the DB. */
const MAX_JSON_LD_TYPE_LENGTH = 64;

/**
 * Collect `@type` from one parsed JSON-LD node, following `@graph`.
 * @param {unknown} node
 * @param {string[]} out
 */
function collectJsonLdTypes(node, out) {
  if (out.length >= MAX_JSON_LD_TYPES_PER_PAGE) return;
  if (Array.isArray(node)) {
    for (const entry of node) collectJsonLdTypes(entry, out);
    return;
  }
  if (!node || typeof node !== "object") return;
  const obj = /** @type {Record<string, unknown>} */ (node);

  const rawType = obj["@type"];
  // `@type` is a string or an array of strings (a node can be several types).
  for (const t of Array.isArray(rawType) ? rawType : [rawType]) {
    if (typeof t !== "string") continue;
    const clean = cutText(t.trim(), MAX_JSON_LD_TYPE_LENGTH);
    if (clean && out.length < MAX_JSON_LD_TYPES_PER_PAGE) out.push(clean);
  }

  // A `@graph` wrapper is one script block holding many nodes — Shopify's own
  // `structured_data` filter and several themes emit that shape, so ignoring it
  // would report "no markup" for pages that are fully marked up.
  const graph = obj["@graph"];
  if (graph) collectJsonLdTypes(graph, out);
}

/**
 * Every schema.org `@type` served by the page, in document order, REPEATS
 * INCLUDED — two `Product` entries mean two blocks claim to describe the same
 * page, which is the single most common structured-data defect on a Shopify
 * storefront (the theme emits one and an app emits another).
 *
 * Nested types are deliberately NOT collected: an `Offer` inside a `Product`
 * or a `ListItem` inside a `BreadcrumbList` is part of that node, not markup
 * in its own right, and counting it would make every coverage number
 * meaningless. `@graph` members ARE collected — there the nesting is just a
 * container for several top-level nodes.
 *
 * @param {CheerioAPI} $
 * @returns {string[]}
 */
export function extractJsonLdTypes($) {
  return typesFromScripts($, 'script[type="application/ld+json"]');
}

/**
 * Only the blocks THIS app emitted, identified by the `data-contentpilot`
 * attribute its storefront block writes on every script tag. A data attribute
 * is inert for JSON-LD consumers, so marking costs nothing and buys the one
 * thing the delivered HTML otherwise cannot tell a merchant: when the same
 * type appears twice on a page, which copy is ours and which is the theme's.
 *
 * Empty on a shop whose theme still runs an older version of the block — the
 * summary treats "app emitted nothing anywhere" as unknown, not as proof the
 * embed is off.
 *
 * @param {CheerioAPI} $
 * @returns {string[]}
 */
export function extractAppJsonLdTypes($) {
  return typesFromScripts($, 'script[type="application/ld+json"][data-contentpilot]');
}

/** Cap per page, same purpose as MAX_JSON_LD_TYPES_PER_PAGE: a hostile or
 *  broken page must not be able to grow one DB row without bound. */
const MAX_SOCIAL_TAGS_PER_PAGE = 60;
const MAX_SOCIAL_TAG_LENGTH = 64;

/**
 * @typedef {object} SocialTagExtract
 * @property {string[]} og Every `og:*` property served, in document order, REPEATS INCLUDED.
 * @property {string[]} twitter Every `twitter:*` name served, same rule.
 * @property {string[]} app …of both, the subset THIS app emitted (data-contentpilot).
 */

/**
 * Open Graph / Twitter Card property names served by the page — the social
 * half of the same question `extractJsonLdTypes` answers for schema.org, and
 * for the same reason: most themes set `og:title` and `og:image` themselves,
 * and two `og:image` tags on one page are for Facebook and LinkedIn exactly
 * what two `Product` nodes are for Google.
 *
 * REPEATS ARE KEPT. Collapsing them would throw away the only thing this
 * measurement exists for.
 *
 * Both attribute spellings are read. Open Graph is defined on `property=` and
 * Twitter on `name=`, but real themes mix the two constantly (and both work in
 * practice), so keying off the attribute would report a shop's tags as absent
 * on the basis of a spelling nobody notices. The NAMESPACE decides which
 * bucket a tag lands in, never the attribute it arrived on.
 *
 * @param {CheerioAPI} $
 * @returns {SocialTagExtract}
 */
export function extractSocialTags($) {
  /** @type {string[]} */
  const og = [];
  /** @type {string[]} */
  const twitter = [];
  /** @type {string[]} */
  const app = [];

  $("meta[property], meta[name]").each((_, el) => {
    if (og.length + twitter.length >= MAX_SOCIAL_TAGS_PER_PAGE) return;
    const el$ = $(el);
    const raw = (el$.attr("property") || el$.attr("name") || "").trim().toLowerCase();
    if (!raw) return;
    const isOg = raw.startsWith("og:");
    const isTwitter = raw.startsWith("twitter:");
    if (!isOg && !isTwitter) return;
    // A tag with no content is not a delivered tag — an empty `og:image` gives
    // a scraper nothing, and counting it would report a card that never renders
    // as covered. It is also how a theme leaves a placeholder behind.
    if (!(el$.attr("content") || "").trim()) return;
    const clean = cutText(raw, MAX_SOCIAL_TAG_LENGTH);
    (isOg ? og : twitter).push(clean);
    if (el$.attr("data-contentpilot") !== undefined && app.length < MAX_SOCIAL_TAGS_PER_PAGE) {
      app.push(clean);
    }
  });

  return { og, twitter, app };
}

/**
 * @param {CheerioAPI} $
 * @param {string} selector
 * @returns {string[]}
 */
function typesFromScripts($, selector) {
  /** @type {string[]} */
  const out = [];
  $(selector).each((_, el) => {
    if (out.length >= MAX_JSON_LD_TYPES_PER_PAGE) return;
    const raw = $(el).contents().text().trim();
    if (!raw) return;
    try {
      collectJsonLdTypes(JSON.parse(raw), out);
    } catch {
      // Invalid JSON in a script block is a real defect, but this crawl pass
      // reports what IS served — the in-app validator covers correctness.
    }
  });
  return out;
}

// ── Indexability + on-page capture (§2.2 / §2.3) ───────────────────────────

/** Defensive bound before these strings reach the DB. */
const MAX_META_ROBOTS_LENGTH = 300;
/** Bound on the stored H1 text (§1.1). */
const MAX_H1_TEXT_LENGTH = 300;

/**
 * The page's robots meta directives (§2.2), as served.
 *
 * `name` is matched case-insensitively (`[name="robots" i]`) because the
 * attribute value is not case-sensitive in HTML and themes write `ROBOTS` /
 * `Robots` often enough to matter. A `name="googlebot"` tag is collected IN
 * ADDITION and appended with a comma: it OVERRIDES the generic tag for Google
 * and is the more common place for an accidental `noindex`, so dropping it
 * would hide exactly the finding this column exists for. The verdict is
 * derived later (`deriveIndexability`) — nothing is interpreted here.
 *
 * @param {CheerioAPI} $
 * @returns {string}
 */
export function extractMetaRobots($) {
  /** @type {string[]} */
  const parts = [];
  for (const selector of ['meta[name="robots" i]', 'meta[name="googlebot" i]']) {
    const raw = $(selector).attr("content")?.trim();
    if (raw) parts.push(raw);
  }
  return cutText(parts.join(","), MAX_META_ROBOTS_LENGTH);
}

/**
 * Image count and how many of them carry no usable alt text (§2.3). Costs no
 * extra request — the HTML is already parsed.
 *
 * `alt=""` counts as MISSING here, deliberately: it is valid HTML for a
 * decorative image, so this number is a "worth a look" signal, never an error
 * count. The UI must label it "without alt text" — a theme full of decorative
 * icons would otherwise produce hundreds of false alarms.
 *
 * @param {CheerioAPI} $
 * @returns {{ imgCount: number, imgMissingAlt: number }}
 */
export function countImagesWithoutAlt($) {
  const imgs = $("img");
  let missing = 0;
  imgs.each((_, el) => {
    if (!($(el).attr("alt") || "").trim()) missing += 1;
  });
  return { imgCount: imgs.length, imgMissingAlt: missing };
}

// ── Word count (§3.1) ──────────────────────────────────────────────────────

/**
 * @param {CheerioAPI} $
 * @returns {number}
 */
function countWords($) {
  const hasBody = $("body").length > 0;
  const root = /** @type {any} */ (hasBody ? $("body") : $.root());
  const clone = root.clone();
  clone.find("nav, footer, script, style, noscript").remove();
  const text = clone.text().replace(/\s+/g, " ").trim();
  return text ? text.split(" ").length : 0;
}

// ── Whole-document operations (the worker's ops) ───────────────────────────

/**
 * @typedef {object} StorefrontPageAnalysis
 * @property {string | null} title
 * @property {string | null} metaDesc
 * @property {string | null} canonical
 * @property {number} h1Count
 * @property {number} wordCount
 * @property {string} metaRobots
 * @property {string | null} h1First
 * @property {number} imgCount
 * @property {number} imgMissingAlt
 * @property {string[]} jsonLdTypes
 * @property {string[]} jsonLdAppTypes
 * @property {string[]} ogTags
 * @property {string[]} twitterTags
 * @property {string[]} ogAppTags
 * @property {{ href: string, anchor: string | null }[]} links In document order.
 * @property {boolean} linksTruncated More than MAX_LINKS_PER_PAGE links.
 */

/**
 * Everything the crawl reads off one storefront page, as plain data.
 *
 * @param {string} html
 * @returns {StorefrontPageAnalysis}
 */
export function analyzeStorefrontPage(html) {
  const $ = cheerio.load(html);
  const title = cutText($("title").first().text().trim(), MAX_TITLE_LENGTH) || null;
  const metaDesc =
    cutText($('meta[name="description"]').attr("content")?.trim() ?? "", MAX_META_DESC_LENGTH) || null;
  const canonical =
    cutText($('link[rel="canonical"]').attr("href")?.trim() ?? "", MAX_CANONICAL_LENGTH) || null;
  const h1Count = $("h1").length;
  const wordCount = countWords($);
  // §2.2-§2.3 — free: the HTML is parsed either way.
  const metaRobots = extractMetaRobots($);
  const h1First =
    cutText($("h1").first().text().replace(/\s+/g, " ").trim(), MAX_H1_TEXT_LENGTH) || null;
  const images = countImagesWithoutAlt($);
  // Free: the HTML is already fetched and parsed. This is the only place in
  // the app that sees what the storefront actually serves — the JSON-LD
  // section otherwise only validates what the app WOULD emit.
  const jsonLdTypes = extractJsonLdTypes($);
  const jsonLdAppTypes = extractAppJsonLdTypes($);
  // The social half of the same question, off the same parsed HTML.
  const social = extractSocialTags($);

  /** @type {{ href: string, anchor: string | null }[]} */
  const links = [];
  let linksTruncated = false;
  $("a[href]").each((_, el) => {
    const href = $(el).attr("href");
    if (!href || href.length > MAX_HREF_LENGTH) return;
    if (links.length >= MAX_LINKS_PER_PAGE) {
      linksTruncated = true;
      return false;
    }
    const anchor = cutText($(el).text().replace(/\s+/g, " ").trim(), 200) || null;
    links.push({ href, anchor });
  });

  return {
    title,
    metaDesc,
    canonical,
    h1Count,
    wordCount,
    metaRobots,
    h1First,
    imgCount: images.imgCount,
    imgMissingAlt: images.imgMissingAlt,
    jsonLdTypes,
    jsonLdAppTypes,
    ogTags: social.og,
    twitterTags: social.twitter,
    ogAppTags: social.app,
    links,
    linksTruncated,
  };
}

/**
 * @typedef {object} SitemapXml
 * @property {boolean} isIndex `sitemapindex` present or `sitemap > loc` found.
 * @property {boolean} hasUrlset
 * @property {number} urlCount Every `url > loc`, the empty ones included.
 * @property {string[]} pageUrls Non-empty `url > loc`, capped at SITEMAP_PAGE_URL_CAP.
 * @property {string[]} subSitemaps Non-empty `sitemap > loc`, capped.
 */

/**
 * One sitemap document, page entries and sub-sitemap references kept apart.
 *
 * Shopify's `/sitemap.xml` is ALWAYS an index: collecting every `<loc>` would
 * treat the sub-sitemap XML files as storefront pages.
 *
 * cheerio in xmlMode parses an HTML error/parking page happily and simply finds
 * no sitemap nodes, so `isIndex` / `hasUrlset` are what tell the two apart.
 *
 * @param {string} xml
 * @returns {SitemapXml}
 */
export function parseSitemapXml(xml) {
  const $ = cheerio.load(xml, { xmlMode: true });
  /** @type {string[]} */
  const subSitemaps = [];
  let subCount = 0;
  $("sitemap > loc").each((_, el) => {
    const loc = $(el).text().trim();
    if (!loc) return;
    subCount += 1;
    if (loc.length > MAX_HREF_LENGTH) return;
    if (subSitemaps.length < SITEMAP_SUB_SITEMAP_CAP) subSitemaps.push(loc.toWellFormed());
  });
  let urlCount = 0;
  /** @type {string[]} */
  const pageUrls = [];
  $("url > loc").each((_, el) => {
    urlCount += 1;
    const loc = $(el).text().trim();
    if (loc && loc.length <= MAX_HREF_LENGTH && pageUrls.length < SITEMAP_PAGE_URL_CAP) {
      pageUrls.push(loc.toWellFormed());
    }
  });
  return {
    isIndex: $("sitemapindex").length > 0 || subCount > 0,
    hasUrlset: $("urlset").length > 0,
    urlCount,
    pageUrls,
    subSitemaps,
  };
}
