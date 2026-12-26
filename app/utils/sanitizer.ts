/**
 * HTML Sanitization Utility
 *
 * Provides secure HTML sanitization to prevent XSS attacks.
 * Uses DOMPurify to clean user-generated HTML content.
 * The sanitisers live in `html-sanitize.js`; on the server they are called in
 * the worker (`sanitizeHtmlValuesInWorker`), never here.
 */

export { sanitizeHTML, sanitizeFormatExample, stripHTML } from "./html-sanitize.js";

/** Escape HTML special characters to prevent XSS in plain-text contexts */
export function escapeHTML(text: string): string {
  if (!text) return '';
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
