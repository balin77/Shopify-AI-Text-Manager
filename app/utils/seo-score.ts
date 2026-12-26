/**
 * Pure SEO score core (Phase 0.3 of SEO_TAB_IMPLEMENTATION_PLAN.md).
 *
 * The scoring logic used to live inline in [ItemSidebar.tsx] as a `useMemo` that
 * produced *translated* strings, so it could only run in the browser. The store-
 * wide Audit-Dashboard (Phase 1) needs the exact same scoring server-side, so the
 * logic is extracted here as a framework-free, code-based function.
 *
 * Contract:
 *  - Output carries i18n **codes**, never translated strings — the UI maps them to
 *    `t.seo.issues.*` / `t.seo.recommendations.*` (the canonical, pre-existing
 *    Finding strings). This keeps Sidebar and Dashboard byte-identical.
 *  - Weights / thresholds are a 1:1 lift from the old `useMemo`
 *    (Title 15 / SEO-Title 15 / Description 20 / Meta 20 / Alt 30; normalization
 *    `round(score / maxScore * 100)`). The ≥70 / ≥40 tone thresholds live here too,
 *    as the single source for both Sidebar and Dashboard.
 *  - `seoTitleEffectiveLimit` (the suffix-adjusted budget) is computed by the
 *    **caller** — some callers (app.seo._index.tsx, ItemSidebar.tsx) still inline
 *    `suffix ? 60 - suffix.length : 60`; new/updated callers should use the
 *    exported `seoTitleEffectiveLimit()` helper below instead, which floors the
 *    result so a long suffix can't drive it to zero/negative. computeSeoScore
 *    also clamps defensively so an un-migrated caller's raw `<= 0` value can't
 *    make every seoTitle score as "too long".
 */

import { resolveSeoLimits, type SeoLimits } from "./character-limits";
import { stripTags } from "./text-bounds.js";

export type SeoSeverity = "error" | "warning" | "success";

/** A single scored finding — `code` is an i18n key under `t.seo.issues.*`. */
export interface SeoScoreFinding {
  code: string;
  severity: SeoSeverity;
  /** Points this finding contributed to the raw score (before normalization). */
  points: number;
  /** Placeholder values for the i18n message (e.g. `{ count: 3 }`). */
  data?: Record<string, string | number>;
}

export interface SeoScoreInput {
  title: string;
  description: string;
  seoTitle: string;
  metaDescription: string;
  imagesWithAlt?: number;
  totalImages?: number;
  /** Skip description from scoring (e.g. blog containers have no body). */
  excludeDescription?: boolean;
  /** Skip image alt-text from scoring (e.g. blog containers have no images). */
  excludeImages?: boolean;
  /** Effective SEO-title UPPER limit; defaults to 60. Caller subtracts the suffix length. */
  seoTitleEffectiveLimit?: number;
  /** Merchant-editable character caps (Pro+). Overrides the built-in
   * defaults for every length-based finding in this scorer. Callers pass
   * `AISettings.seoLimits`; anything omitted falls back to DEFAULT_SEO_LIMITS. */
  limits?: Partial<SeoLimits> | null;
}

/** A single recommendation — `code` is an i18n key under
 * `t.seo.recommendations.*`; `data` supplies `{placeholder}` values the
 * consumer substitutes into the localized string (min/max, limit, count). */
export interface SeoScoreRecommendation {
  code: string;
  data?: Record<string, string | number>;
}

export interface SeoScoreResult {
  /** Normalized 0–100 score. */
  score: number;
  /** Findings in evaluation order — `code` keys map to `t.seo.issues.*`. */
  findings: SeoScoreFinding[];
  /** Recommendation codes — keys map to `t.seo.recommendations.*`. */
  recommendations: SeoScoreRecommendation[];
}

/** Default SEO title character budget when no shop-name suffix is configured. */
export const DEFAULT_SEO_TITLE_LIMIT = 60;

/** Floor for the suffix-adjusted SEO-title budget (see seoTitleEffectiveLimit). */
const MIN_SEO_TITLE_LIMIT = 20;

/**
 * Suffix-adjusted SEO-title character budget. Callers historically inlined
 * `suffix ? 60 - suffix.length : 60` (app.seo._index.tsx, ItemSidebar.tsx) with
 * no floor, so a long enough shop-name suffix drove the limit to zero or
 * negative — which would make EVERY seoTitle "too long" (limit <= 0 means no
 * length can satisfy `0 < length <= limit`). Clamp to a sensible minimum
 * instead. Callers should switch to this helper instead of the inline formula.
 */
export function seoTitleEffectiveLimit(
  suffix: string | null | undefined,
  limits?: Partial<SeoLimits> | null,
): number {
  const suffixLength = suffix?.length ?? 0;
  const base = limits ? resolveSeoLimits(limits).seoTitleMax : DEFAULT_SEO_TITLE_LIMIT;
  return Math.max(MIN_SEO_TITLE_LIMIT, base - suffixLength);
}

// Named HTML entities stripHtml() decodes. Kept intentionally small — the
// common punctuation entities plus the German umlaut entities this app's
// merchant content regularly contains (descriptions/meta authored in German).
const NAMED_HTML_ENTITIES: Record<string, string> = {
  "&nbsp;": " ",
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&auml;": "ä",
  "&ouml;": "ö",
  "&uuml;": "ü",
  "&Auml;": "Ä",
  "&Ouml;": "Ö",
  "&Uuml;": "Ü",
  "&szlig;": "ß",
};

/**
 * Strip HTML down to plain text for scoring/matching. Shared by seo-score.ts
 * and keywords.service.ts so "how long is the description really" and
 * "does the keyword appear in the body" never disagree.
 *
 * Tags are replaced with a SPACE (not "") so adjacent block elements don't
 * concatenate into one word (e.g. `<p>A</p><p>B</p>` → "A B", not "AB").
 * Numeric entities (decimal + hex) and the common named entities above are
 * decoded, whitespace is collapsed, and the result trimmed — so HTML that is
 * only tags/whitespace/`&nbsp;` correctly strips down to "" (empty).
 */
// String.fromCodePoint throws a RangeError above 0x10FFFF (review W4) — and a
// single malformed entity like `&#99999999;` in ONE item's HTML would then
// crash the whole seoAudit task / the editor sidebar. Keep the original
// entity text instead of throwing.
function decodeCodePoint(code: number, original: string): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return original;
  try {
    return String.fromCodePoint(code);
  } catch {
    return original;
  }
}

export function stripHtml(html: string | null | undefined): string {
  if (!html) return "";
  return stripTags(html, " ")
    .replace(/&#x([0-9a-fA-F]+);/g, (m, hex: string) => decodeCodePoint(parseInt(hex, 16), m))
    .replace(/&#(\d+);/g, (m, dec: string) => decodeCodePoint(parseInt(dec, 10), m))
    .replace(/&[a-zA-Z]+;/g, (entity) => NAMED_HTML_ENTITIES[entity] ?? entity)
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Compute the SEO score for one resource. Pure: no i18n, no DOM, no Shopify.
 * Mirrors the former ItemSidebar `useMemo` exactly so Sidebar and Dashboard agree.
 */
export function computeSeoScore(input: SeoScoreInput): SeoScoreResult {
  const {
    title,
    description,
    seoTitle,
    metaDescription,
    imagesWithAlt = 0,
    totalImages = 0,
    excludeDescription = false,
    excludeImages = false,
    seoTitleEffectiveLimit: rawSeoTitleEffectiveLimit = DEFAULT_SEO_TITLE_LIMIT,
    limits: rawLimits = null,
  } = input;

  // Merchant-editable caps merged over the defaults. Un-passed limits fall
  // back to the built-in values so callers that haven't been updated yet
  // (or don't have an AISettings row) behave identically to the pre-limits
  // scorer.
  const l = resolveSeoLimits(rawLimits ?? null);

  // Defensive clamp: callers still compute the suffix-adjusted limit inline
  // (see seoTitleEffectiveLimit() above, which they should switch to) — a
  // limit <= 0 must not silently mean "any seoTitle length is fine".
  const seoTitleEffectiveLimit =
    rawSeoTitleEffectiveLimit > 0 ? rawSeoTitleEffectiveLimit : MIN_SEO_TITLE_LIMIT;

  const findings: SeoScoreFinding[] = [];
  let score = 0;
  let maxScore = 0;

  // Reusable placeholder bundles — kept next to the finding they annotate so
  // the i18n string and the numeric arg never drift apart.
  const titleRange = { min: l.titleMin, max: l.titleMax };
  const metaRange = { min: l.metaDescMin, max: l.metaDescMax };

  // 1. Title length (15 points max)
  maxScore += 15;
  const titleLength = title.length;
  if (titleLength >= l.titleMin && titleLength <= l.titleMax) {
    score += 15;
    findings.push({ code: "titleLengthGood", severity: "success", points: 15, data: titleRange });
  } else if (titleLength < l.titleMin) {
    findings.push({ code: "titleTooShort", severity: "warning", points: 0, data: titleRange });
  } else {
    findings.push({ code: "titleTooLong", severity: "warning", points: 0, data: titleRange });
  }

  // 2. SEO Title (15 points max) — upper limit adjusted for shop-name suffix,
  // lower limit from merchant setting (default 30). seoTitleMin === 1 means
  // "no floor" so a short SEO title still scores full points; anything
  // stricter emits the seoTitleTooShort finding.
  maxScore += 15;
  const seoTitleLength = seoTitle.length;
  const seoTitleMinEnforced = l.seoTitleMin > 1;
  const seoTitleData = { min: l.seoTitleMin, max: seoTitleEffectiveLimit };
  if (seoTitleLength === 0) {
    findings.push({ code: "seoTitleMissing", severity: "error", points: 0, data: seoTitleData });
  } else if (seoTitleLength > seoTitleEffectiveLimit) {
    findings.push({ code: "seoTitleTooLong", severity: "warning", points: 0, data: seoTitleData });
  } else if (seoTitleMinEnforced && seoTitleLength < l.seoTitleMin) {
    findings.push({ code: "seoTitleTooShort", severity: "warning", points: 0, data: seoTitleData });
  } else {
    score += 15;
    findings.push({ code: "seoTitleGood", severity: "success", points: 15, data: seoTitleData });
  }

  // 3. Description length (20 points max) — skipped for content without body
  let descriptionLength = 0;
  if (!excludeDescription) {
    maxScore += 20;
    descriptionLength = stripHtml(description).length;
    const descriptionData = { min: l.descriptionMin };
    if (descriptionLength >= l.descriptionMin) {
      score += 20;
      findings.push({ code: "descriptionGood", severity: "success", points: 20, data: descriptionData });
    } else if (descriptionLength === 0) {
      findings.push({ code: "descriptionMissing", severity: "error", points: 0, data: descriptionData });
    } else {
      findings.push({ code: "descriptionTooShort", severity: "warning", points: 0, data: descriptionData });
    }
  }

  // 4. Meta Description (20 points max)
  maxScore += 20;
  const metaDescLength = metaDescription.length;
  if (metaDescLength >= l.metaDescMin && metaDescLength <= l.metaDescMax) {
    score += 20;
    findings.push({ code: "metaDescriptionGood", severity: "success", points: 20, data: metaRange });
  } else if (metaDescLength === 0) {
    findings.push({ code: "metaDescriptionMissing", severity: "error", points: 0, data: metaRange });
  } else if (metaDescLength < l.metaDescMin) {
    findings.push({ code: "metaDescriptionTooShort", severity: "warning", points: 0, data: metaRange });
  } else {
    findings.push({ code: "metaDescriptionTooLong", severity: "warning", points: 0, data: metaRange });
  }

  // 5. Image Alt Texts (30 points max) — skipped for content without images
  if (!excludeImages && totalImages > 0) {
    maxScore += 30;
    const imageScore = Math.round((imagesWithAlt / totalImages) * 30);
    score += imageScore;
    if (imagesWithAlt === totalImages) {
      findings.push({ code: "allImagesHaveAlt", severity: "success", points: 30 });
    } else {
      findings.push({
        code: "someImagesMissingAlt",
        severity: "warning",
        points: imageScore,
        data: { count: totalImages - imagesWithAlt },
      });
    }
  }

  const normalizedScore = maxScore > 0 ? Math.round((score / maxScore) * 100) : 0;

  // Recommendations — same placeholder-substitution shape as findings so the
  // localized message can carry live limit numbers ("shorten to max. 60") that
  // stay in sync with the merchant setting.
  const recommendations: SeoScoreRecommendation[] = [];
  if (titleLength < l.titleMin) recommendations.push({ code: "expandTitle", data: titleRange });
  if (titleLength > l.titleMax) recommendations.push({ code: "shortenTitle", data: titleRange });
  if (seoTitleLength === 0) recommendations.push({ code: "addSeoTitle", data: seoTitleData });
  if (seoTitleLength > seoTitleEffectiveLimit) {
    recommendations.push({ code: "shortenSeoTitle", data: seoTitleData });
  }
  if (seoTitleMinEnforced && seoTitleLength > 0 && seoTitleLength < l.seoTitleMin) {
    recommendations.push({ code: "expandSeoTitle", data: seoTitleData });
  }
  if (!excludeDescription && descriptionLength < l.descriptionMin) {
    recommendations.push({ code: "expandDescription", data: { min: l.descriptionMin } });
  }
  if (metaDescLength === 0) recommendations.push({ code: "addMetaDescription", data: metaRange });
  if (metaDescLength < l.metaDescMin) {
    recommendations.push({ code: "expandMetaDescription", data: metaRange });
  }
  if (metaDescLength > l.metaDescMax) {
    recommendations.push({ code: "shortenMetaDescription", data: metaRange });
  }
  if (!excludeImages && totalImages > 0 && imagesWithAlt < totalImages) {
    recommendations.push({ code: "addImageAlt" });
  }

  return { score: normalizedScore, findings, recommendations };
}

/** Tone for a score — the single source of the ≥70 / ≥40 thresholds. */
export function scoreTone(score: number): "success" | "warning" | "critical" {
  if (score >= 70) return "success";
  if (score >= 40) return "warning";
  return "critical";
}

/** i18n key (under t.seo.scoreLabels) for a score band. */
export function scoreLabelKey(score: number): "good" | "medium" | "poor" {
  if (score >= 70) return "good";
  if (score >= 40) return "medium";
  return "poor";
}

/**
 * Tone for a Polaris <ProgressBar>, whose `tone` union is
 * `highlight | primary | success | critical` — it has NO `warning` (unlike
 * <Badge>). Mid-band maps to `highlight` so the bar still renders distinctly
 * instead of silently falling back to the default when given an invalid tone.
 */
export function progressTone(score: number): "success" | "highlight" | "critical" {
  if (score >= 70) return "success";
  if (score >= 40) return "highlight";
  return "critical";
}
