/**
 * Bounds shared by the storefront analysis (`html-analysis.js`, which runs in a
 * worker thread) and its readers on the main thread. A leaf module with no
 * imports: the worker loads it raw (it cannot import TypeScript), and
 * `crawl.shared.ts` re-exports it into the client bundle without dragging
 * cheerio along. It lives in `app/utils` because the production image copies
 * that tree (see the Dockerfile).
 */

/**
 * Per-page cap on collected JSON-LD `@type` values, for `jsonLdTypes` and
 * `jsonLdAppTypes` alike.
 *
 * Shared rather than duplicated because two readers now depend on the SAME
 * number: the crawl truncates at it, and the live audit refuses to read an
 * equal app/total count as proof on a page that reached it — two truncated
 * lists can match without meaning it. A second copy of this number would make
 * that guard silently wrong the day one of them moved.
 */
export const MAX_JSON_LD_TYPES_PER_PAGE = 50;

/** Page URLs kept from one sitemap document; the crawl seed and the sitemap
 *  section both stop at this number. */
export const SITEMAP_PAGE_URL_CAP = 5000;

/** Sub-sitemap references kept from one index (both consumers follow 25). */
export const SITEMAP_SUB_SITEMAP_CAP = 1000;
