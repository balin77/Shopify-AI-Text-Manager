/**
 * Per-entry verification of a package answer (PLAN_BULK_TRANSLATE_BATCHING
 * 3.1). A package puts many unrelated texts into one answer, which adds a
 * failure class the per-row path never had: entries swapped, merged or cut
 * off. Nothing is written unless EVERY check below passes for that entry and
 * language; a failing entry goes down the retry ladder, and the source is
 * never used as its translation.
 *
 * Pure and import-light: testable without a provider.
 */

import { TRANSLATION_BATCH } from "~/config/constants";
import { upToLastGt } from "~/utils/text-bounds.js";
import type { PackageItem, PackageKind } from "./translate-packages.shared";

export type VerifyFailure =
  | "missing"
  | "empty"
  | "newline"
  | "length"
  | "protectedTokens"
  | "numbers"
  | "echo"
  | "htmlSkeleton"
  | "lineCount";

export interface VerifyOptions {
  kind: PackageKind;
  source: string;
  translation: unknown;
  /** Compare digit runs / SKU-like tokens (swap detection). Off for a single
   *  entry answered alone: with nothing to swap with, spelling a number out is
   *  a legitimate translation. */
  strictNumbers: boolean;
  /** Compare placeholders ({{ }}, %s, [shortcode]). Default true; off on the
   *  single-entry rung, which is the pre-existing path and asked nothing of
   *  the kind before -- a text that cannot pass here must still be translatable
   *  alone. */
  checkProtectedTokens?: boolean;
}

// Placeholders a translation must carry over unchanged. Deliberately narrow:
// a case-insensitive shortcode pattern made "[NEU] Vase" / "[Sale]" protected
// (the model rightly translates those), and a bare "%s" matched "50%sale".
// Shortcodes are lowercase-underscore names ([gallery id="1"]); printf tokens
// must not touch a word character.
// The tokens, as one regex:
//   \{\{[^}]*\}\} | \{%[^%]*%\} | (?<![A-Za-z0-9%])%[sd](?![A-Za-z0-9])
//   | %\([a-z_]+\)s | \[[a-z][a-z_]*(?:\s[^\]]*)?\] | \{\d+\}
// Matched by hand in one pass (`protectedTokens`).
const SHORT_TOKEN = /(?<![A-Za-z0-9%])%[sd](?![A-Za-z0-9])|%\([a-z_]+\)s|\{\d+\}/y;
const SHORTCODE_NAME = /\[[a-z][a-z_]*/y;
const SPACE = /\s/;

/** `indexOf` for a position that only ever grows: each stretch is scanned once. */
function nextOf(text: string, ch: string): (from: number) => number {
  let found = -2;
  return (from) => {
    if (found === -2 || (found !== -1 && found < from)) found = text.indexOf(ch, from);
    return found;
  };
}

export function protectedTokens(text: string): string[] {
  const out: string[] = [];
  const brace = nextOf(text, "}");
  const percent = nextOf(text, "%");
  const bracket = nextOf(text, "]");
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    let end = -1;
    if (ch === "{" && (text[i + 1] === "{" || text[i + 1] === "%")) {
      const close = text[i + 1] === "{" ? brace(i + 2) : percent(i + 2);
      if (close >= 0 && text[close + 1] === "}") end = close + 2;
    } else if (ch === "[") {
      SHORTCODE_NAME.lastIndex = i;
      if (SHORTCODE_NAME.test(text)) {
        const after = SHORTCODE_NAME.lastIndex;
        if (text[after] === "]") end = after + 1;
        else if (SPACE.test(text[after] ?? "")) {
          const close = bracket(after + 1);
          if (close >= 0) end = close + 1;
        }
      }
    }
    if (end < 0 && (ch === "%" || ch === "{")) {
      SHORT_TOKEN.lastIndex = i;
      if (SHORT_TOKEN.test(text)) end = SHORT_TOKEN.lastIndex;
    }
    if (end < 0) i += 1;
    else {
      out.push(text.slice(i, end));
      i = end;
    }
  }
  return out;
}
const SKU_LIKE = /\b[A-Z0-9]{2,}(?:[-_./][A-Z0-9]+)+\b/g;
const DIGIT_RUN = /\d+/g;
const HTML_TAG = /<\/?([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*>/g;
const PRESERVED_ATTRS = /\b(href|src|id|class)\s*=\s*("[^"]*"|'[^']*')/gi;

function multiset(values: string[]): string {
  return [...values].sort().join("\u0001");
}

const matchAll = (text: string, re: RegExp): string[] => {
  const out: string[] = [];
  for (const m of text.matchAll(new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`))) out.push(m[0]);
  return out;
};

export function hasHtml(text: string): boolean {
  return /<\/?[a-zA-Z][^>]*>/.test(upToLastGt(text));
}

/** `null` = the translation passes; otherwise the first check it fails. */
export function verifyTranslation(opts: VerifyOptions): VerifyFailure | null {
  const { kind, source, translation, strictNumbers, checkProtectedTokens = true } = opts;
  if (translation === undefined || translation === null) return "missing";
  if (typeof translation !== "string") return "missing";
  const out = translation.trim();
  if (out === "") return "empty";
  const src = source.trim();

  if (kind !== "long" && /[\r\n]/.test(out)) return "newline";

  // A translation can be 4x longer for a short label and rarely more.
  if (kind !== "long" && out.length > src.length * 4 + 20) return "length";

  if (
    checkProtectedTokens &&
    multiset(protectedTokens(src)) !== multiset(protectedTokens(out))
  ) {
    return "protectedTokens";
  }

  if (strictNumbers && kind !== "handle") {
    if (multiset(matchAll(src, DIGIT_RUN)) !== multiset(matchAll(out, DIGIT_RUN))) return "numbers";
    if (multiset(matchAll(src, SKU_LIKE)) !== multiset(matchAll(out, SKU_LIKE))) return "numbers";
  }

  // A full paragraph never legitimately equals its source (N-H3).
  if (out === src && src.length >= TRANSLATION_BATCH.ECHO_FAILURE_MIN_CHARS) return "echo";

  if (kind === "long") {
    if (hasHtml(src)) {
      const tags = (text: string) =>
        [...upToLastGt(text).matchAll(new RegExp(HTML_TAG.source, "g"))].map(
          (m) => `${m[0].startsWith("</") ? "/" : ""}${m[1].toLowerCase()}`,
        );
      if (multiset(tags(src)) !== multiset(tags(out))) return "htmlSkeleton";
      const attrs = (text: string) => matchAll(text, PRESERVED_ATTRS).map((a) => a.replace(/\s+/g, "").toLowerCase());
      if (multiset(attrs(src)) !== multiset(attrs(out))) return "htmlSkeleton";
    } else {
      const lines = (text: string) => (text.match(/\n/g) ?? []).length;
      if (lines(src) !== lines(out)) return "lineCount";
    }
  }
  return null;
}

// ── Answer parsing ──────────────────────────────────────────────────────────

export interface ItemVerdict {
  /** Locales whose translation passed. */
  accepted: Record<string, string>;
  /** Locales that did not, with the first failing check. */
  rejected: Record<string, VerifyFailure>;
}

/**
 * The parsed model answer `{ localId: { locale: text } }` judged per item and
 * per language. Unknown ids and locales in the answer are ignored (never
 * written); `idOf` maps each item to the package-local id it was sent as.
 */
export function judgePackageAnswer(
  items: PackageItem[],
  idOf: Map<string, string>,
  parsed: unknown,
): Map<string, ItemVerdict> {
  const verdicts = new Map<string, ItemVerdict>();
  const root =
    parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  for (const item of items) {
    const verdict: ItemVerdict = { accepted: {}, rejected: {} };
    const rawBucket = root[idOf.get(item.key) ?? ""];
    const bucket =
      rawBucket !== null && typeof rawBucket === "object" && !Array.isArray(rawBucket)
        ? (rawBucket as Record<string, unknown>)
        : null;
    for (const locale of item.locales) {
      const failure = bucket
        ? verifyTranslation({
            kind: item.kind,
            source: item.source,
            translation: bucket[locale],
            // Swaps can only happen between entries: any multi-item package.
            strictNumbers: items.length > 1,
          })
        : "missing";
      if (failure) verdict.rejected[locale] = failure;
      else verdict.accepted[locale] = (bucket![locale] as string).trim();
    }
    verdicts.set(item.key, verdict);
  }
  return verdicts;
}
