/** The one-pass helpers give the results of the patterns they replace. */

import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { stripDelimited, stripTags, stripTrailingSlashes } from "~/utils/text-bounds.js";
import { analyzeReadability, textBlocks } from "~/utils/readability";
import { stripLiquid, stripLiquidAndHtml } from "~/utils/liquid-strip";
import { stripHtml } from "~/utils/seo-score";
import { extractH1 } from "~/services/seo/keywords.service";
import { normalize404Path } from "~/services/seo/redirects.service";
import { normalizeReferralPath } from "~/services/seo/ai-referral.service";

const require = createRequire(import.meta.url);

/** Deterministic random strings from fragments that exercise the patterns. */
function samples(fragments: string[], count = 4000, seed = 7): string[] {
  let state = seed;
  const next = (n: number) => {
    state = (state * 48271) % 2147483647;
    return state % n;
  };
  return Array.from({ length: count }, () =>
    Array.from({ length: next(14) }, () => fragments[next(fragments.length)]).join(""),
  );
}

const TAGS = [
  "<", ">", "<>", "a", " ", "\n", "/", "=", '"', "'", "&nbsp;", "&amp;", ".",
  "<p>", "</p>", "<P class='x>y'>", "<br/>", "<b", "<li", "</h2>", "<h1", "<H1 a>", "</h1>",
  "</H1>", "<h2", "<h7>", "<script", "<SCRIPT>", "</script>", "</Script>", "<style>", "</style>",
  "<scripts>", "</",
];

describe("stripTags", () => {
  it("equals both tag patterns", () => {
    for (const s of samples(TAGS)) {
      expect(stripTags(s, " "), s).toBe(s.replace(/<[^>]*>/g, " "));
      expect(stripTags(s, ""), s).toBe(s.replace(/<[^>]*>/g, ""));
      expect(stripTags(s, " ", true), s).toBe(s.replace(/<[^>]+>/g, " "));
    }
  });
});

describe("the functions built on it", () => {
  const oldBlocks = (html: string) =>
    !html
      ? []
      : html
          .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
          .replace(/<\/?(p|div|br|li|ul|ol|h[1-6]|table|tr|blockquote|section|article)[^>]*>/gi, "\n")
          .replace(/<[^>]*>/g, " ")
          .replace(/&nbsp;/g, " ")
          .replace(/&amp;/g, "&")
          .split("\n")
          .map((block) => block.replace(/\s+/g, " ").trim())
          .filter((block) => block.length > 0);

  it("readability blocks and subheadings", () => {
    for (const s of samples(TAGS, 4000, 11)) {
      expect(textBlocks(s), s).toEqual(oldBlocks(s));
      expect(analyzeReadability(s, "en").hasSubheadings, s).toBe(/<h[2-6][^>]*>/i.test(s));
    }
  });

  it("the first h1", () => {
    for (const s of samples(TAGS, 4000, 13)) {
      const m = s.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
      expect(extractH1(s), s).toBe(m ? stripHtml(m[1]) : "");
    }
  });

  it("Liquid stripping", () => {
    const parts = ["{{", "}}", "{%", "%}", "{", "}", "%", "(", ")", "[", "]", " ", "a", "<", ">", "&amp;", "\n"];
    const old = (v: string) =>
      v
        .replace(/\{\{[\s\S]*?\}\}/g, " ")
        .replace(/\{%[\s\S]*?%\}/g, " ")
        .replace(/\(\s*\)/g, " ")
        .replace(/\[\s*\]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    for (const s of samples(parts)) {
      expect(stripLiquid(s), s).toBe(old(s));
      expect(stripLiquidAndHtml(s), s).toBe(old(s.replace(/<[^>]+>/g, " ").replace(/&[a-z#0-9]+;/gi, " ")));
      expect(stripDelimited(s, "{{", "}}", " "), s).toBe(s.replace(/\{\{[\s\S]*?\}\}/g, " "));
    }
  });
});

describe("trailing slashes", () => {
  const paths = samples(["/", "/", "//", "a", "b", " ", "?", "#", "http://h", ".data", "/app", "/admin", "/blog"], 3000, 17);

  it("equals the pattern", () => {
    for (const s of paths) expect(stripTrailingSlashes(s), s).toBe(s.replace(/\/+$/, ""));
  });

  it("keeps the CommonJS middleware results", () => {
    const { isContentPagePath, CONTENT_PAGE_PATHS } = require("../../app/middleware/content-page-paths.cjs");
    const { isAdminRequestPath } = require("../../app/middleware/referrer-policy.cjs");
    for (const s of paths) {
      let p = s.endsWith(".data") ? s.slice(0, -5) : s;
      if (p.length > 1) p = p.replace(/\/+$/, "");
      expect(isContentPagePath(s), s).toBe(CONTENT_PAGE_PATHS.some((b: string) => p === b || p.startsWith(b + "/")));
      const a = s.toLowerCase().replace(/\/+$/, "");
      expect(isAdminRequestPath(s), s).toBe(a === "/admin" || a === "/admin.data");
    }
  });

  it("keeps the beacon path normalisation", () => {
    for (const s of paths) {
      for (const normalize of [normalize404Path, normalizeReferralPath]) {
        let p = s.trim();
        if (p && /^https?:\/\//i.test(p)) {
          try {
            p = new URL(p).pathname;
          } catch {
            /* keep */
          }
        }
        if (p) {
          const q = p.indexOf("?");
          if (q >= 0) p = p.slice(0, q);
          if (normalize === normalizeReferralPath && p.indexOf("#") >= 0) p = p.slice(0, p.indexOf("#"));
          if (!p.startsWith("/")) p = "/" + p;
          if (p.length > 1) p = p.replace(/\/+$/, "");
        }
        expect(normalize(s), s).toBe(p.slice(0, 2000));
      }
    }
  });
});

describe("long unfinished input", () => {
  it("is handled in one pass", () => {
    const n = 200_000;
    const started = performance.now();
    stripTags("<".repeat(n), " ");
    textBlocks("<p".repeat(n / 2));
    textBlocks("<script>".repeat(n / 8));
    analyzeReadability("<h2".repeat(1000), "en");
    extractH1("<h1".repeat(n / 3));
    stripLiquid("{{".repeat(n / 2));
    normalize404Path("/".repeat(n) + "x");
    normalizeReferralPath("/".repeat(n) + "x");
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
