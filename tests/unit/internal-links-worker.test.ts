// @vitest-environment node
/** Internal linking through the worker: the run, the already-linked lookup and
 *  the translation carry step. */

import { afterAll, describe, expect, it, vi } from "vitest";
import {
  htmlAlreadyLinksTo,
  runInternalLinkSuggestions,
} from "~/services/seo/internal-links.service";
import { carryLinkIntoTranslations } from "~/services/seo/internal-links-translate.server";
import { configureHtmlWorkersForTests } from "~/services/seo/html-worker.server";

afterAll(async () => {
  await configureHtmlWorkersForTests();
});

/** A body that takes far longer to parse than the job limit. */
const UNFINISHED = Array.from({ length: 5000 }, (_, i) => `<p><b a=${i}></p>`).join("");

describe("the already-linked lookup", () => {
  const linked = (href: string, handle = "vase") =>
    htmlAlreadyLinksTo(`<a href="${href}">x</a>`, { resourceType: "Product", handle });

  it("compares the trailing segments exactly", () => {
    expect(linked("/products/vase")).toBe(true);
    expect(linked("/products/vase/")).toBe(true);
    expect(linked("https://s.example/de/products/vase?x=1")).toBe(true);
    expect(linked("/collections/all/products/vase")).toBe(true);
    expect(linked("/products/vase-large")).toBe(false);
    expect(linked("/collections/vase")).toBe(false);
    expect(linked("/products/v%C3%A4se", "v%C3%A4se")).toBe(true);
    expect(linked("/products/väse", "väse")).toBe(false); // as before: the path is encoded
  });
});

describe("runInternalLinkSuggestions", () => {
  it("counts a source that cannot be processed and goes on", { timeout: 40_000 }, async () => {
    const created: any[] = [];
    const none = { findMany: async () => [] };
    const db = {
      product: {
        findMany: async ({ select }: any) =>
          select.descriptionHtml
            ? []
            : [{ id: "p1", handle: "vase", title: "Vase" }],
      },
      collection: none,
      article: {
        findMany: async () => [
          { id: "a1", body: UNFINISHED },
          { id: "a2", body: "<p>A nice Vase.</p>" },
        ],
      },
      page: none,
      seoKeywordAssignment: none,
      seoKeyword: none,
      seoInternalLinkSuggestion: {
        findMany: async () => [],
        count: async () => 0,
        create: async ({ data }: any) => created.push(data),
      },
    } as any;
    const summary = await runInternalLinkSuggestions("s.myshopify.com", { db });
    expect(summary).toMatchObject({ sourcesScanned: 2, sourcesSkipped: 1, created: 1 });
    expect(created[0]).toMatchObject({ fromResourceId: "a2", toResourceId: "p1" });
  });
});

describe("carrying a link into translations", () => {
  it("registers a translation it cannot process verbatim", { timeout: 40_000 }, async () => {
    const registered: any[] = [];
    const json = (data: unknown) => ({ json: async () => ({ data }) });
    const gateway = {
      graphql: vi.fn(async (query: string, options: any) => {
        if (query.includes("internalLinksTranslations")) {
          return json({
            translatableResource: {
              t0: options.variables.resourceId === "src" ? [{ key: "body_html", value: UNFINISHED }] : [],
            },
          });
        }
        if (query.includes("internalLinksMarketRootUrls")) return json({ markets: { edges: [] } });
        if (query.includes("translationsRegister")) {
          const translations = options.variables.translations;
          registered.push(...translations);
          return json({ translationsRegister: { translations, userErrors: [] } });
        }
        return json({ translatableResource: { translatableContent: [{ key: "body_html", digest: "d" }] } });
      }),
    } as any;
    const outcome = await carryLinkIntoTranslations({
      gateway,
      db: { contentTranslation: { upsert: async () => ({}) } } as any,
      shop: "s.myshopify.com",
      source: { resourceId: "src", resourceType: "Article" },
      target: { resourceId: "p", resourceType: "Product", handle: "vase", title: "Vase" },
      translationKey: "body_html",
      anchorText: "Vase",
      primaryLocale: "de",
      foreignLocales: ["en"],
    });
    expect(outcome).toEqual({ linked: [], unlinked: ["en"] });
    expect(registered).toHaveLength(1);
    expect(registered[0].value).toBe(UNFINISHED);
  });
});
