/**
 * Normalize HTML to satisfy Shopify's richtext theme-setting rule:
 *   "All top level nodes must be '<p>', '<ul>', '<ol>' or '<h1>'-'<h6>' tags"
 *
 * The theme-content editor is a contentEditable div ([AIEditableHTMLField]) that
 * saves its raw innerHTML. Browsers routinely emit top-level bare text, <br> and
 * <div> nodes while typing — all rejected by Shopify's richtext settings (e.g.
 * Brand information → brand_description). Product body_html has no such rule, so
 * this only matters for the theme-settings save path in templates-update.action.ts.
 *
 * Strategy: wrap runs of top-level inline/text content in <p>, pass allowed block
 * tags through unchanged, and unwrap <div> (treating it as a line/block boundary)
 * so contentEditable's per-line <div> wrappers become individual <p> paragraphs.
 *
 * The rewrite itself is `richtext-normalize.js` and runs in the worker; this
 * module holds the cheap checks around it and imports no DOM library.
 */

export { hasHtmlTags } from "./text-bounds.js";

/** True for Shopify's "all top level nodes must be …" richtext rejection. */
export function isRichtextTopLevelError(message: string): boolean {
  return /top level nodes must be/i.test(message || "");
}
