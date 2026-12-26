/**
 * Worker-thread entry of the storefront analysis. Protocol:
 *   in   `{ id, op, input }`
 *   out  `{ id, ok: true, result, ms }` or `{ id, ok: false, error, ms }`
 *        (`ms`: the time the op took here, without any queue time)
 * and `{ ready: true }` once loaded. A throwing op is an answer, not a crash.
 * See `app/services/seo/html-worker.server.ts`.
 */

import { parentPort } from "node:worker_threads";
import { analyzeStorefrontPage, parseSitemapXml } from "./html-analysis.js";
import {
  eligibleAnchorText,
  insertFirstCandidate,
  insertLinkIntoHtml,
  matchSourceAgainstTargets,
} from "./internal-links-html.js";

/** @type {Record<string, (input: any) => unknown>} */
const OPS = {
  analyzeStorefrontPage,
  parseSitemapXml,
  matchSource: ({ html, targets, exclude }) => matchSourceAgainstTargets(html, targets, undefined, exclude),
  insertLink: ({ html, anchorText, href }) => insertLinkIntoHtml(html, anchorText, href),
  eligibleAnchorText: ({ html }) => eligibleAnchorText(html),
  insertFirstCandidate,
  // Loaded on first use: a worker that only analyses pages never pays for jsdom.
  sanitizeHtmlValues: async ({ values }) => {
    const { sanitizeHTML } = await import("./html-sanitize.js");
    return values.map((value) => sanitizeHTML(value));
  },
  normalizeRichtextValues: async ({ values }) => {
    const { normalizeShopifyRichtext } = await import("./richtext-normalize.js");
    return values.map((value) => normalizeShopifyRichtext(value));
  },
};

parentPort?.on("message", async (message) => {
  const { id, op, input } = message;
  const started = performance.now();
  try {
    const run = OPS[op];
    if (!run) throw new Error(`Unknown op: ${op}`);
    const result = await run(input);
    parentPort?.postMessage({ id, ok: true, result, ms: performance.now() - started });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    parentPort?.postMessage({ id, ok: false, error, ms: performance.now() - started });
  }
});

parentPort?.postMessage({ ready: true });
