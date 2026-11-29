import { describe, expect, it, vi } from "vitest";

vi.mock("~/utils/logger.server", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { foreignLocalesForBulkSave } = await import("~/services/bulk-editor/foreign-locales.server");

describe("foreignLocalesForBulkSave", () => {
  it("takes every non-primary locale, unpublished included", async () => {
    const db = { contentTranslation: { findMany: vi.fn() } };
    const out = await foreignLocalesForBulkSave(db as never, "s", [
      { locale: "de", primary: true, published: true },
      { locale: "fr", primary: false, published: true },
      { locale: "it", primary: false, published: false },
    ]);
    expect(out).toEqual(["fr", "it"]);
    expect(db.contentTranslation.findMany).not.toHaveBeenCalled();
  });

  it("an EMPTY list is a failed lookup: the mirror's locales stand in, never 'no languages'", async () => {
    const db = {
      contentTranslation: { findMany: vi.fn(async () => [{ locale: "fr" }, { locale: "es" }]) },
      productImageAltTranslation: { findMany: vi.fn(async () => [{ locale: "es" }, { locale: "it" }]) },
      metaobjectTranslation: { findMany: vi.fn(async () => { throw new Error("db"); }) },
    };
    expect((await foreignLocalesForBulkSave(db as never, "s", [])).sort()).toEqual(["es", "fr", "it"]);
  });

  it("and a failing mirror read yields nothing rather than throwing", async () => {
    const boom = { findMany: vi.fn(async () => { throw new Error("db"); }) };
    const db = { contentTranslation: boom, productImageAltTranslation: boom, metaobjectTranslation: boom };
    expect(await foreignLocalesForBulkSave(db as never, "s", [])).toEqual([]);
  });
});
