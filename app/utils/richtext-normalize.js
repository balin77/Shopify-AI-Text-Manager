/**
 * Rewrites richtext theme values for Shopify's rule. Plain JavaScript because
 * only the server's worker runs it (`normalizeRichtextValuesInWorker`).
 * It loads `html-sanitize.js` on purpose: the server shares one DOMPurify
 * instance, so that module's hooks apply here too.
 */

import DOMPurify from "isomorphic-dompurify";
import "./html-sanitize.js";
import { hasHtmlTags } from "./text-bounds.js";

// The only tags Shopify accepts as TOP-LEVEL nodes of a richtext setting value.
const ALLOWED_TOP = new Set(["P", "UL", "OL", "H1", "H2", "H3", "H4", "H5", "H6"]);

// Keep the sanitizer's tag set aligned with the display sanitizer (utils/sanitizer.ts)
// so normalization never strips markup the editor legitimately produced.
const ALLOWED_TAGS = [
  "h1", "h2", "h3", "h4", "h5", "h6",
  "p", "br", "strong", "em", "b", "i", "u", "s",
  "ul", "ol", "li",
  "blockquote", "pre", "code",
  "a", "span", "div", "img",
];
const ALLOWED_ATTR = [
  "href", "target", "rel", "class", "style",
  "src", "alt", "title", "width", "height",
];

const TEXT_NODE = 3;
const ELEMENT_NODE = 1;
const MAX_DEPTH = 20;

/**
 * Rewrite `html` so every top-level node is a block tag Shopify accepts.
 * Returns the input unchanged when it has no HTML tags (plain-text settings must
 * never be wrapped — that would corrupt a non-richtext value).
 *
 * @param {string} html
 * @returns {string}
 */
export function normalizeShopifyRichtext(html) {
  if (!html || !hasHtmlTags(html)) return html;

  const body = /** @type {HTMLElement} */ (
    /** @type {unknown} */ (
      DOMPurify.sanitize(html, {
        ALLOWED_TAGS,
        ALLOWED_ATTR,
        ALLOW_DATA_ATTR: false,
        RETURN_DOM: true,
      })
    )
  );

  const doc = body.ownerDocument;
  const out = doc.createElement("div");
  /** @type {Node[]} */
  let buffer = [];

  // Empty block nodes are left out — e.g. the trailing <p></p> a contentEditable leaves
  // behind when you type "test" in front of the field's initial empty paragraph
  // (innerHTML "test<p></p>" → we'd otherwise emit "<p>test</p><p></p>"). Valid
  // for Shopify, but noise. A block is "empty" when it has no text and no child
  // other than <br>. If that leaves nothing, keep the original input
  // so an intentionally-empty value stays "<p></p>" and never collapses to "" —
  // an empty primary value would trip the irreversible-data-loss guard upstream.
  /** @param {Element} el */
  const isEmptyBlock = (el) => {
    if (!ALLOWED_TOP.has(el.tagName)) return false;
    if ((el.textContent || "").trim() !== "") return false;
    return !Array.from(el.children).some((c) => c.tagName !== "BR");
  };
  // Nodes are COPIED into `out`, never moved or removed: taking a child out of a
  // long sibling list costs time in proportion to its length in jsdom.
  /** @param {Element} block */
  const addBlock = (block) => {
    if (!isEmptyBlock(block)) out.appendChild(block);
  };

  const bufferHasMeaning = () =>
    buffer.some(
      (n) =>
        (n.nodeType === TEXT_NODE && (n.textContent || "").trim() !== "") ||
        (n.nodeType === ELEMENT_NODE && /** @type {Element} */ (n).tagName !== "BR"),
    );

  const flush = () => {
    if (buffer.length && bufferHasMeaning()) {
      const p = doc.createElement("p");
      for (const n of buffer) p.appendChild(n.cloneNode(true));
      addBlock(p);
    }
    buffer = [];
  };

  /** @param {Node[]} nodes @param {number} depth */
  const process = (nodes, depth) => {
    for (const node of nodes) {
      if (node.nodeType === ELEMENT_NODE) {
        const el = /** @type {Element} */ (node);
        const tag = el.tagName;
        if (ALLOWED_TOP.has(tag)) {
          flush();
          addBlock(/** @type {Element} */ (el.cloneNode(true)));
          continue;
        }
        if (tag === "DIV" && depth < MAX_DEPTH) {
          // contentEditable wraps each line in a <div>; treat it as a block
          // boundary and normalize its children as if they were top-level.
          flush();
          process(Array.from(el.childNodes), depth + 1);
          continue;
        }
        // inline element (a, span, strong, br, img, …) — accumulate into a <p>.
        buffer.push(node);
      } else {
        buffer.push(node);
      }
    }
  };

  process(Array.from(body.childNodes), 0);
  flush();

  if (!out.firstChild) return html;

  return out.innerHTML;
}
