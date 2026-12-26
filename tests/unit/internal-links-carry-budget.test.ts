// @vitest-environment node
/** One carry step waits on the analysis worker only so long. */

import { afterAll, describe, expect, it, vi } from "vitest";

const insert = vi.hoisted(() => vi.fn());
vi.mock("~/services/seo/html-worker.server", async (original) => ({
  ...(await original<object>()),
  insertFirstCandidateInWorker: insert,
}));

import {
  CARRY_WORKER_BUDGET_MS,
  carryLinkIntoTranslations,
} from "~/services/seo/internal-links-translate.server";

afterAll(() => {
  vi.useRealTimers();
});

const locales = ["de", "fr", "it", "es", "nl"];

describe("carry step worker budget", () => {
  it("re-registers the remaining languages verbatim once the time is spent", async () => {
    expect(CARRY_WORKER_BUDGET_MS).toBe(60_000);
    vi.useFakeTimers({ toFake: ["Date"] });
    insert.mockImplementation(async ({ html }: { html: string }) => {
      vi.setSystemTime(Date.now() + 25_000);
      return `${html} linked`;
    });

    const registered: Array<{ locale: string; value: string }> = [];
    const json = (data: unknown) => ({ json: async () => ({ data }) });
    const gateway = {
      graphql: vi.fn(async (query: string, options: any) => {
        if (query.includes("internalLinksTranslations")) {
          const source = options.variables.resourceId === "src";
          return json({
            translatableResource: Object.fromEntries(
              locales.map((l, i) => [`t${i}`, source ? [{ key: "body_html", value: `<p>${l}</p>` }] : []]),
            ),
          });
        }
        if (query.includes("internalLinksMarketRootUrls")) return json({ markets: { edges: [] } });
        if (query.includes("translationsRegister")) {
          registered.push(...options.variables.translations);
          return json({
            translationsRegister: { userErrors: [], translations: options.variables.translations },
          });
        }
        return json({
          translatableResource: { translatableContent: [{ key: "body_html", digest: "d", value: "x" }] },
        });
      }),
    };

    const outcome = await carryLinkIntoTranslations({
      gateway: gateway as any,
      db: { contentTranslation: { upsert: vi.fn(async () => {}) } } as any,
      shop: "s.myshopify.com",
      source: { resourceId: "src", resourceType: "Page" },
      target: { resourceId: "tgt", resourceType: "Product", handle: "vase", title: "Vase" },
      translationKey: "body_html",
      anchorText: "Vase",
      primaryLocale: "en",
      foreignLocales: locales,
    });

    // 0 s, 25 s and 50 s start a job; at 75 s nothing more is started.
    expect(insert).toHaveBeenCalledTimes(3);
    expect(outcome).toEqual({ linked: ["de", "fr", "it"], unlinked: ["es", "nl"] });
    expect(registered.map((r) => r.value)).toEqual([
      "<p>de</p> linked",
      "<p>fr</p> linked",
      "<p>it</p> linked",
      "<p>es</p>",
      "<p>nl</p>",
    ]);
  });
});
