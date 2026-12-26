/**
 * The DOMPurify sanitisers and their hooks. Plain JavaScript because the server's
 * worker loads it from the source tree; the browser gets it through
 * `sanitizer.ts`. On the server it runs in the worker
 * (`html-worker.server.ts`).
 */

import DOMPurify from "isomorphic-dompurify";

/**
 * Sanitize HTML content for product descriptions and other rich text fields
 *
 * Allows only safe HTML tags that are commonly used in e-commerce:
 * - Headings: h1, h2, h3, h4, h5, h6
 * - Text formatting: p, strong, em, b, i, u, s, br
 * - Lists: ul, ol, li
 * - Block formatting: blockquote, pre, code
 * - Links: a (with href attribute)
 * - Other: span, div
 */
// Enforce rel="noopener noreferrer" on any <a target="..."> to prevent tab-napping
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A' && node.getAttribute('target')) {
    node.setAttribute('rel', 'noopener noreferrer');
  }
});

// Liquid placeholders (e.g. `{{ 'notifications/no-image.png' | shopify_asset_url }}`)
// inside src/href attributes are interpreted by the browser as relative URLs and
// trigger spurious requests against our Remix routes ("No route matches URL").
// Strip them so notification-template previews don't generate broken fetches.
const TRANSPARENT_PIXEL =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const LIQUID_TOKEN = /\{\{|\{%/;
/** `Node.ELEMENT_NODE`, spelled out: the constant lives on a DOM global too. */
const ELEMENT_NODE = 1;
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  // NOT `node instanceof Element`. On the server isomorphic-dompurify works
  // through jsdom, which does not put `Element` on globalThis, so that guard
  // threw `ReferenceError: Element is not defined`.
  if (!node || node.nodeType !== ELEMENT_NODE) return;
  const src = node.getAttribute('src');
  if (src && LIQUID_TOKEN.test(src)) {
    node.setAttribute('src', TRANSPARENT_PIXEL);
    node.setAttribute('data-liquid-src', src);
  }
  const href = node.getAttribute('href');
  if (href && LIQUID_TOKEN.test(href)) {
    node.setAttribute('href', '#');
    node.setAttribute('data-liquid-href', href);
  }
});

/**
 * Sanitize HTML for format examples — allows a broader set of tags including headings
 * @param {string} html
 * @returns {string}
 */
export function sanitizeFormatExample(html) {
  if (!html) return '';
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: [
      'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
      'p', 'br', 'strong', 'em', 'b', 'i', 'u', 's',
      'ul', 'ol', 'li',
      'blockquote', 'pre', 'code',
      'a', 'span', 'div', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
    ],
    ALLOWED_ATTR: ['href', 'target', 'rel', 'class'],
    ALLOW_DATA_ATTR: false,
  });
}

/**
 * Strip all HTML tags, returning plain text
 * @param {string} html
 * @returns {string}
 */
export function stripHTML(html) {
  if (!html) return '';
  return DOMPurify.sanitize(html, { ALLOWED_TAGS: [], ALLOWED_ATTR: [] });
}

/**
 * @param {string} html
 * @returns {string}
 */
export function sanitizeHTML(html) {
  if (!html) return '';

  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: [
      'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
      'p', 'br', 'strong', 'em', 'b', 'i', 'u', 's',
      'ul', 'ol', 'li',
      'blockquote', 'pre', 'code',
      'a', 'span', 'div',
      'img'
    ],
    ALLOWED_ATTR: [
      'href', 'target', 'rel', 'class', 'style',
      'src', 'alt', 'title', 'width', 'height', 'loading', 'srcset', 'sizes'
    ],
    ALLOW_DATA_ATTR: false,
  });
}
