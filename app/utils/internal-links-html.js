/**
 * The HTML half of internal linking: matching, insertion, the "already linked"
 * check. It runs inside the analysis worker (`html-analysis.worker.js`), never
 * on the main thread — see `app/services/seo/html-worker.server.ts`. The
 * algorithm is described in `app/services/seo/internal-links.service.ts`.
 *
 * Plain JavaScript for the same reason as `html-analysis.js`.
 */

import * as cheerio from "cheerio";

/** @typedef {import("domhandler").AnyNode} AnyNode */
/** @typedef {"Product" | "Collection"} TargetResourceType */
/** @typedef {"title" | "primary" | "secondary" | "synonym"} AnchorKind */
/** @typedef {{ text: string, kind: AnchorKind }} AnchorCandidate */
/**
 * @typedef {object} TargetItem
 * @property {TargetResourceType} resourceType
 * @property {string} resourceId
 * @property {string} handle
 * @property {string} title
 * @property {AnchorCandidate[]} anchors Priority-ordered: title, then primary keyword, then secondaries, then synonyms.
 */
/**
 * @typedef {object} LinkMatch
 * @property {TargetResourceType} toResourceType
 * @property {string} toResourceId
 * @property {string} anchorText The exact substring found in the source.
 * @property {number} confidence
 * @property {AnchorKind} matchKind
 */
/** @typedef {{ html: string, inserted: boolean }} InsertLinkResult */
/** @typedef {{ el: AnyNode, text: string }} TextNodeRef */

/** §4.1 "Cap": at most this many suggestions surface per source item per run. */
export const MAX_SUGGESTIONS_PER_SOURCE = 3;

/** @type {Record<AnchorKind, number>} */
const KIND_BASE_CONFIDENCE = {
  title: 0.95,
  primary: 0.85,
  secondary: 0.7,
  synonym: 0.55,
};

/**
 * `/products/<handle>` or `/collections/<handle>` — the storefront path used
 * both for the "already linked" check and the Accept-time href.
 *
 * @param {{ resourceType: TargetResourceType, handle: string }} target
 * @returns {string}
 */
export function targetUrlPath(target) {
  const segment = target.resourceType === "Product" ? "products" : "collections";
  return `/${segment}/${target.handle}`;
}

// ── cheerio text-node traversal ────────────────────────────────────────────

const EXCLUDED_ANCESTOR_SELECTOR = "a, h1, h2, h3, h4, h5, h6, script, style, title";
const EXCLUDED_ANCESTOR_TAGS = new Set(EXCLUDED_ANCESTOR_SELECTOR.split(",").map((t) => t.trim()));

/**
 * Every non-empty text node in the document EXCEPT ones nested inside an
 * `<a>`, a heading, or `<script>`/`<style>`/`<title>` — the eligible surface
 * for both matching (§4.1 "nur Text-Knoten... nicht innerhalb bestehender
 * <a>, nicht in Headings") and insertion (Accept flow, §4.2).
 *
 * The order is "grouped by parent", parents in document order (the root first):
 * that is the order the matching and insertion have always used, so "the first
 * occurrence" stays the same one. One linear, iterative walk that carries
 * "inside an excluded element" down (never one `closest` per node, which is
 * quadratic on nested markup). A `<template>`'s content is its own document
 * node: its direct text is not collected, and exclusions of the elements around
 * the template do not reach into it.
 *
 * @param {import("cheerio").CheerioAPI} $
 * @returns {TextNodeRef[]}
 */
export function collectTextNodes($) {
  /** @type {TextNodeRef[]} */
  const out = [];
  /** @type {any} */
  const root = $.root()[0];
  /** @type {{ node: any, excluded: boolean, collect: boolean }[]} */
  const stack = [{ node: root, excluded: false, collect: true }];
  while (stack.length > 0) {
    const { node, excluded, collect } = /** @type {any} */ (stack.pop());
    /** @type {any[]} */
    const children = node.children ?? [];
    for (const child of children) {
      if (child.type === "text" && collect && !excluded && child.data && child.data.trim()) {
        out.push({ el: child, text: child.data });
      }
    }
    // Pushed in reverse so they are visited in document order.
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (child.type === "tag" || child.type === "script" || child.type === "style") {
        stack.push({
          node: child,
          excluded: excluded || EXCLUDED_ANCESTOR_TAGS.has(child.name),
          collect: true,
        });
      } else if (child.type === "root") {
        stack.push({ node: child, excluded: false, collect: false });
      }
    }
  }
  return out;
}

/**
 * @param {import("cheerio").CheerioAPI} $
 * @returns {string[]}
 */
function collectHrefs($) {
  /** @type {string[]} */
  const hrefs = [];
  $("a[href]").each((_i, el) => {
    const href = $(el).attr("href");
    if (href) hrefs.push(href);
  });
  return hrefs;
}

/**
 * The trailing path segments of every link, parsed ONCE per source so that the
 * check per target is a lookup. Exact handle-segment comparison (§ fix 7): a
 * naive `includes` would treat `/products/vase-large` as a link to
 * `/products/vase`; tolerant of a trailing slash and of relative/absolute hrefs.
 *
 * @param {string[]} hrefs
 * @returns {Set<string>}
 */
function linkedTails(hrefs) {
  /** @type {Set<string>} */
  const tails = new Set();
  for (const h of hrefs) {
    let pathname;
    try {
      pathname = new URL(h, "https://placeholder.invalid").pathname;
    } catch {
      continue;
    }
    const segments = pathname.split("/").filter(Boolean);
    // A target path has two segments (one for an empty handle).
    for (let n = 1; n <= Math.min(2, segments.length); n++) {
      tails.add(segments.slice(segments.length - n).join("/"));
    }
  }
  return tails;
}

/**
 * @param {Set<string>} tails
 * @param {{ resourceType: TargetResourceType, handle: string }} target
 * @returns {boolean}
 */
function isAlreadyLinked(tails, target) {
  return tails.has(targetUrlPath(target).split("/").filter(Boolean).join("/"));
}

/**
 * The plain text an anchor could actually be placed in — the concatenated
 * ELIGIBLE text nodes, i.e. exactly what matching and insertion see (no text
 * from inside an existing `<a>`, a heading, `<script>`/`<style>`/`<title>`).
 *
 * Used to show a translated body to the AI when asking which wording it uses
 * for an anchor: feeding it the raw HTML would let it pick a phrase that sits
 * in a heading or an existing link, which insertLinkIntoHtml then refuses.
 *
 * @param {string | null | undefined} html
 * @returns {string}
 */
export function eligibleAnchorText(html) {
  if (!html || !html.trim()) return "";
  const $ = cheerio.load(html, null, false);
  return collectTextNodes($)
    .map((node) => node.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * True when `html` already contains a link to the target's storefront path —
 * the skip rule for callers that hold one HTML string (the translation carry
 * step). Only the trailing segments are compared, so a localized prefix like
 * `/de/products/vase` still matches.
 *
 * @param {string | null | undefined} html
 * @param {{ resourceType: TargetResourceType, handle: string }} target
 * @returns {boolean}
 */
export function htmlAlreadyLinksTo(html, target) {
  if (!html || !html.trim()) return false;
  const $ = cheerio.load(html, null, false);
  return isAlreadyLinked(linkedTails(collectHrefs($)), target);
}

/**
 * Unicode-aware whole-word/whole-phrase, case-insensitive match (same boundary
 * trick as keywords.service's `buildWordBoundaryRegex`, re-implemented because
 * this one needs the match INDEX).
 *
 * @param {string} anchorText
 * @returns {RegExp}
 */
function buildAnchorRegex(anchorText) {
  const escaped = anchorText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<=^|[^\\p{L}\\p{N}])(${escaped})(?=$|[^\\p{L}\\p{N}])`, "iu");
}

/**
 * First occurrence of `anchorText` across the text nodes, in document order,
 * plus its character offset into the concatenated eligible text (for the
 * position-based confidence penalty). Null when no eligible node matches.
 *
 * @param {TextNodeRef[]} textNodes
 * @param {string} anchorText
 * @returns {{ matchedText: string, charOffset: number } | null}
 */
function findFirstMatch(textNodes, anchorText) {
  if (!anchorText.trim()) return null;
  const re = buildAnchorRegex(anchorText);
  let offset = 0;
  for (const node of textNodes) {
    const m = node.text.match(re);
    if (m && typeof m.index === "number") {
      return { matchedText: m[1], charOffset: offset + m.index };
    }
    offset += node.text.length;
  }
  return null;
}

/**
 * @param {AnchorKind} kind
 * @param {number} positionRatio
 * @returns {number}
 */
function computeConfidence(kind, positionRatio) {
  const base = KIND_BASE_CONFIDENCE[kind];
  const positionPenalty = Math.min(0.15, Math.max(0, positionRatio) * 0.15);
  const raw = base - positionPenalty;
  return Math.max(0, Math.min(1, Math.round(raw * 100) / 100));
}

// ── Per-source matching ────────────────────────────────────────────────────

/**
 * Match every candidate target against one source's HTML, returning up to
 * `maxPerSource` matches sorted by confidence. `exclude` names the source item
 * itself (target === source is a §4.1 skip).
 *
 * @param {string | null | undefined} sourceHtml
 * @param {TargetItem[]} targets
 * @param {number} [maxPerSource]
 * @param {{ resourceType: string, resourceId: string } | null} [exclude]
 * @returns {LinkMatch[]}
 */
export function matchSourceAgainstTargets(sourceHtml, targets, maxPerSource = MAX_SUGGESTIONS_PER_SOURCE, exclude = null) {
  if (!sourceHtml || !sourceHtml.trim() || targets.length === 0) return [];

  const $ = cheerio.load(sourceHtml);
  const textNodes = collectTextNodes($);
  if (textNodes.length === 0) return [];
  const totalLength = textNodes.reduce((sum, n) => sum + n.text.length, 0) || 1;
  const tails = linkedTails(collectHrefs($));

  /** @type {LinkMatch[]} */
  const candidates = [];
  for (const target of targets) {
    if (exclude && target.resourceType === exclude.resourceType && target.resourceId === exclude.resourceId) continue;
    if (isAlreadyLinked(tails, target)) continue;
    for (const anchor of target.anchors) {
      const match = findFirstMatch(textNodes, anchor.text);
      if (!match) continue;
      candidates.push({
        toResourceType: target.resourceType,
        toResourceId: target.resourceId,
        anchorText: match.matchedText,
        confidence: computeConfidence(anchor.kind, match.charOffset / totalLength),
        matchKind: anchor.kind,
      });
      break; // priority order already encoded in target.anchors — first hit wins for this target
    }
  }

  candidates.sort((a, b) => b.confidence - a.confidence);
  return candidates.slice(0, maxPerSource);
}

// ── Accept-time insertion ──────────────────────────────────────────────────

/** @param {string} s */
function escapeHtmlText(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** @param {string} s */
function escapeHtmlAttr(s) {
  return escapeHtmlText(s).replace(/"/g, "&quot;");
}

/**
 * cheerio-based link insertion for the Accept flow (§4.2) — finds the FIRST
 * eligible text node (same exclusion rules as matching: not inside an `<a>`
 * or heading) containing `anchorText` and wraps just that substring in
 * `<a href="href">`, leaving every surrounding tag untouched. NEVER a regex
 * replace over the raw HTML string (would silently strip/garble the rest of
 * the markup on any real-world rich-text body).
 *
 * Returns `{ inserted: false }` unchanged when the anchor text is no longer
 * present (content changed since the suggestion was generated) — callers
 * must treat that as "suggestion stale", not silently save unrelated HTML.
 *
 * @param {string} sourceHtml
 * @param {string} anchorText
 * @param {string} href
 * @returns {InsertLinkResult}
 */
export function insertLinkIntoHtml(sourceHtml, anchorText, href) {
  if (!sourceHtml || !sourceHtml.trim() || !anchorText.trim()) {
    return { html: sourceHtml, inserted: false };
  }

  // Fragment mode (§ fix 3): `cheerio.load(sourceHtml)` (document mode)
  // hoists a leading `<style>`/`<meta>`/`<title>`/`<link>`/`<base>` into a
  // synthesized `<head>`, and `$("body").html()` then excludes it —
  // silently DELETING those elements from the saved content. Loading as a
  // fragment (`cheerio.load(sourceHtml, null, false)`) + serializing the
  // fragment root directly (`$.html()`, not `$("body").html()`) keeps
  // every element exactly where it was.
  const $ = cheerio.load(sourceHtml, null, false);
  const textNodes = collectTextNodes($);
  const re = buildAnchorRegex(anchorText);

  for (const { el, text } of textNodes) {
    const m = text.match(re);
    if (!m || typeof m.index !== "number") continue;

    const matchedText = m[1];
    const before = text.slice(0, m.index);
    const after = text.slice(m.index + matchedText.length);
    const linkHtml = `<a href="${escapeHtmlAttr(href)}">${escapeHtmlText(matchedText)}</a>`;
    const replacementHtml = `${escapeHtmlText(before)}${linkHtml}${escapeHtmlText(after)}`;

    $(/** @type {any} */ (el)).replaceWith(replacementHtml);
    return { html: $.html(), inserted: true };
  }

  return { html: sourceHtml, inserted: false };
}

/**
 * The translation carry step for ONE translated body: nothing if it already
 * links to the target (under either handle), else the first candidate wording
 * that can be linked. Null when there is none.
 *
 * @param {{ html: string, targetType: TargetResourceType, knownHandles: string[], href: string, candidates: string[] }} input
 * @returns {string | null}
 */
export function insertFirstCandidate({ html, targetType, knownHandles, href, candidates }) {
  for (const handle of knownHandles) {
    if (htmlAlreadyLinksTo(html, { resourceType: targetType, handle })) return null;
  }
  for (const candidate of candidates) {
    const result = insertLinkIntoHtml(html, candidate, href);
    if (result.inserted) return result.html;
  }
  return null;
}
