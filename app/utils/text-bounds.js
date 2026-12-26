/**
 * String bounds for text that comes from a storefront. Plain JavaScript because
 * the analysis worker loads it from the source tree; imports nothing.
 */

/**
 * At most `max` UTF-16 units, and always well-formed: a cut through the middle
 * of a surrogate pair (or a lone surrogate out of JSON) is rejected by the
 * database, which would take the whole insert with it.
 *
 * @param {string} value
 * @param {number} max
 * @returns {string}
 */
export function cutText(value, max) {
  return value.slice(0, max).toWellFormed();
}

/**
 * The string without its trailing slashes. A loop, not `/\/+$/`: that regex is
 * quadratic on a long run of slashes followed by something else.
 *
 * @param {string} value
 * @returns {string}
 */
export function stripTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

/**
 * Same result as `html.replace(/<[^>]*>/g, replacement)` (with `nonEmpty`: as
 * `/<[^>]+>/g`), in one pass. The regex is quadratic when many `<` have no
 * closing `>`. The replacement is inserted literally.
 *
 * @param {string} html
 * @param {string} replacement
 * @param {boolean} [nonEmpty] leave `<>` alone
 * @returns {string}
 */
export function stripTags(html, replacement, nonEmpty = false) {
  let out = "";
  let copied = 0;
  let from = 0;
  for (;;) {
    const open = html.indexOf("<", from);
    if (open < 0) break;
    const close = html.indexOf(">", open + 1);
    if (close < 0) break;
    if (nonEmpty && close === open + 1) {
      from = open + 1;
      continue;
    }
    out += html.slice(copied, open) + replacement;
    copied = from = close + 1;
  }
  return copied === 0 ? html : out + html.slice(copied);
}

/**
 * Same result as replacing `start[\s\S]*?end` globally: each `start` with the
 * next `end` after it. Both markers are literal.
 *
 * @param {string} value
 * @param {string} start
 * @param {string} end
 * @param {string} replacement
 * @returns {string}
 */
export function stripDelimited(value, start, end, replacement) {
  let out = "";
  let copied = 0;
  for (;;) {
    const open = value.indexOf(start, copied);
    if (open < 0) break;
    const close = value.indexOf(end, open + start.length);
    if (close < 0) break;
    out += value.slice(copied, open) + replacement;
    copied = close + end.length;
  }
  return copied === 0 ? value : out + value.slice(copied);
}

/**
 * The part of `value` up to its last `>`. A tag regex such as `<[a-z][^>]*>`
 * can only match inside it, and there every opener finds a `>`, so it cannot
 * rescan the rest of the string once per opener. Same matches as on `value`.
 *
 * @param {string} value
 * @returns {string}
 */
export function upToLastGt(value) {
  const end = value.lastIndexOf(">") + 1;
  return end === value.length ? value : value.slice(0, end);
}

/**
 * Does the value contain any HTML tag at all (`/<[a-z][\s\S]*?>/i`)?
 *
 * @param {string} value
 * @returns {boolean}
 */
export function hasHtmlTags(value) {
  return /<[a-z][\s\S]*?>/i.test(upToLastGt(value || ""));
}
