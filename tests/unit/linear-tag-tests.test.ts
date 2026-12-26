// @vitest-environment node
/**
 * The tag and placeholder tests run on long texts in the shared server process:
 * same matches as the plain regexes, in linear time.
 */

import { describe, expect, it } from "vitest";
import { hasHtmlTags } from "~/utils/richtext-normalize.server";
import { detectFieldType } from "~/utils/templates-field-factory";
import { survivesValuePrompt } from "~/services/translations/stale-translations.shared";
import { hasHtml, protectedTokens, verifyTranslation } from "~/services/bulk-editor/translate-package-verify.shared";

const SURVIVES_TAG = /<\/?[a-zA-Z][^>]*>/;
const FIELD_TAG = /<(p|h[1-6]|div|span|ul|ol|li|br|strong|em|a|b|i|u)\b[^>]*>/i;
const ANY_TAG = /<[a-z][\s\S]*?>/i;
const TOKEN =
  /\{\{[^}]*\}\}|\{%[^%]*%\}|(?<![A-Za-z0-9%])%[sd](?![A-Za-z0-9])|%\([a-z_]+\)s|\[[a-z][a-z_]*(?:\s[^\]]*)?\]|\{\d+\}/g;

let seed = 4711;
const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
const word = (alphabet: string[], max: number) =>
  Array.from({ length: random(max) }, () => alphabet[random(alphabet.length)]).join("");

describe("same results as the plain regexes", () => {
  it("tag tests on random short strings", () => {
    const alphabet = ["<", "<", "/", ">", ">", "a", "p", "B", "1", '"', " ", "\n", "-", "_", "h", "li"];
    for (let i = 0; i < 20_000; i++) {
      const value = word(alphabet, 14);
      const at = JSON.stringify(value);
      expect(hasHtmlTags(value), at).toBe(ANY_TAG.test(value));
      expect(hasHtml(value), at).toBe(SURVIVES_TAG.test(value));
      expect(detectFieldType(value) === "html", at).toBe(FIELD_TAG.test(value));
      expect(survivesValuePrompt(value), at).toBe(!/[\r\n]/.test(value) && !SURVIVES_TAG.test(value));
    }
  });

  it("protected tokens on random short strings", () => {
    const alphabet = ["{", "}", "%", "[", "]", "(", ")", "s", "d", "a", "_", "1", " ", "\n", "{{", "{%", "}}", "%}", "[a", "%(", "x"];
    for (let i = 0; i < 20_000; i++) {
      const value = word(alphabet, 16);
      expect(protectedTokens(value), JSON.stringify(value)).toEqual([...value.matchAll(TOKEN)].map((m) => m[0]));
    }
  });
});

describe("long values", () => {
  const long = (unit: string, tail = "") => unit.repeat(Math.ceil(200_000 / unit.length)) + tail;
  const within = (run: () => unknown) => {
    const started = performance.now();
    run();
    expect(performance.now() - started).toBeLessThan(200);
  };

  it.each(["<a ", "<p ", "</a ", "{{ ", "{% ", "[a ", 'href="'])("finishes on a long run of %s", (unit) => {
    for (const value of [long(unit), ">" + long(unit), long(unit, ">"), long(unit, "}}]")]) {
      within(() => hasHtmlTags(value));
      within(() => detectFieldType(value));
      within(() => survivesValuePrompt(value));
      within(() => verifyTranslation({ kind: "long", source: value, translation: value + " x", strictNumbers: true }));
    }
  });
});
