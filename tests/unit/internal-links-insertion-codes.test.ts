// @vitest-environment node
/** The preview answers coded failures when the insertion cannot run. */

import { beforeEach, describe, expect, it, vi } from "vitest";

const insert = vi.fn();
const pageBody = vi.hoisted(() => vi.fn(async () => ({ body: "<p>vase</p>" })));
vi.mock("~/services/seo/html-worker.server", async (original) => ({
  ...(await original<object>()),
  insertLinkInWorker: (...args: unknown[]) => insert(...args),
}));
vi.mock("../../app/shopify.server", () => ({
  authenticate: { admin: async () => ({ admin: {}, session: { shop: "s.myshopify.com" } }) },
}));
vi.mock("../../app/db.server", () => ({
  db: {
    aISettings: { findUnique: async () => ({ subscriptionPlan: "max" }) },
    seoInternalLinkSuggestion: {
      findFirst: async () => ({
        id: "s",
        fromResourceType: "Page",
        fromResourceId: "pg",
        toResourceType: "Product",
        toResourceId: "p",
        anchorText: "vase",
      }),
    },
    page: { findFirst: pageBody },
    product: { findFirst: async () => ({ handle: "vase", title: "Vase" }) },
  },
}));

import { action } from "../../app/routes/api.seo-internal-links";
import { HtmlAnalysisError } from "~/services/seo/html-worker.server";

async function preview() {
  const form = new FormData();
  form.set("actionType", "previewAccept");
  form.set("suggestionId", "s");
  const result: any = await action({
    request: new Request("https://app.example.com/api/seo-internal-links", { method: "POST", body: form }),
    params: {},
    context: {},
  } as any);
  return result.data ?? (await result.json());
}

describe("previewAccept", () => {
  beforeEach(() => {
    insert.mockReset();
  });

  it("names a content that cannot be processed", async () => {
    insert.mockRejectedValue(new HtmlAnalysisError("timeout", "slow"));
    expect(await preview()).toMatchObject({ success: false, code: "TOO_COMPLEX" });
  });

  it("answers TRY_AGAIN when the content changed while the worker was busy", async () => {
    insert.mockImplementation(async () => {
      pageBody.mockResolvedValueOnce({ body: "<p>vase, edited</p>" });
      return { inserted: true, html: '<p><a href="/products/vase">vase</a></p>' };
    });
    expect(await preview()).toMatchObject({ success: false, code: "TRY_AGAIN" });
  });

  it("shows the insertion when the content is unchanged", async () => {
    insert.mockResolvedValue({ inserted: true, html: '<p><a href="/products/vase">vase</a></p>' });
    expect(await preview()).toMatchObject({ success: true, before: "<p>vase</p>" });
  });

  it("asks to try again when there is no worker", async () => {
    insert.mockRejectedValue(new HtmlAnalysisError("unavailable", "none"));
    expect(await preview()).toMatchObject({ success: false, code: "TRY_AGAIN" });
  });
});
