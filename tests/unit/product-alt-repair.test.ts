/**
 * The ONE implementation behind both alt-text save paths: re-translate the
 * changed alts with auto-translate on (filling locales that never held one),
 * otherwise follow the merchant's stored deletion answer.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("~/utils/logger.server", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const reconcileAfterPrimarySave = vi.fn(async () => ({ removed: 0, retranslating: 2, taskId: "t1" }));
const recordOwnMediaAltBaselines = vi.fn(async () => undefined);
vi.mock("~/services/translations/stale-translation-sync.server", () => ({
  reconcileAfterPrimarySave,
  recordOwnMediaAltBaselines,
  productImageAltMirror: vi.fn(() => ({ kind: "mirror" })),
}));
const purgeMarketOverrides = vi.fn(async () => undefined);
vi.mock("~/services/translations/market-layer-purge.server", () => ({ purgeMarketOverrides }));

const policy = { purgeOnPrimaryChange: false, purgeUnreconciledSurfaces: false, autoTranslateExternalChanges: true };
vi.mock("~/services/translations/translation-change-policy.server", () => ({
  loadTranslationChangePolicy: vi.fn(async () => policy),
}));
const fetchShopLocales = vi.fn(async () => [
  { locale: "de", primary: true, published: true },
  { locale: "en", primary: false, published: true },
  { locale: "fr", primary: false, published: false },
]);
vi.mock("~/services/sync-utils", () => ({ fetchShopLocales }));
const enqueueTranslationRetry = vi.fn(async () => undefined);
vi.mock("~/services/translations/translation-retry.server", () => ({ enqueueTranslationRetry }));
const removeAndVerifyAcrossLocales = vi.fn(async (_g: unknown, _id: string, _k: string[], locales: string[]) => ({
  confirmedPairs: new Set(locales.map((l) => `${l}\u0000alt`)),
  userErrors: [],
}));
const removeAndVerify = vi.fn(async () => ({ confirmedKeys: new Set<string>(), userErrors: [] }));
vi.mock("~/services/translations/verified-translations.server", async (importOriginal) => ({
  // The REAL local mirror helper (it only touches the db it is handed).
  mirrorProductMediaAlt: (
    (await importOriginal()) as typeof import("~/services/translations/verified-translations.server")
  ).mirrorProductMediaAlt,
  removeAndVerify,
  removeAndVerifyAcrossLocales,
  LOCALE_KEY_SEP: "\u0000",
}));

const { repairChangedProductAlts, altRepairRetranslates, repairAltsAfterWrite, repairAltRemainingLocales } = await import(
  "~/services/translations/product-alt-repair.server"
);

const base = { purgeOnPrimaryChange: false, purgeUnreconciledSurfaces: false, autoTranslateExternalChanges: false };

function deps() {
  return {
    gateway: {
      graphql: vi.fn(async () => ({
        json: async () => ({ data: { translationsRemove: { userErrors: [], translations: [] } } }),
      })),
    },
    db: {
      // Every cache row of the shop carrying the medium (one here).
      productImage: { findMany: vi.fn(async () => [{ id: "a" }]) },
      productImageAltTranslation: {
        deleteMany: vi.fn(async () => ({ count: 1 })),
        findMany: vi.fn(async () => [{ locale: "en" }]),
      },
      contentTranslation: {
        findMany: vi.fn(async () => [] as any[]),
        deleteMany: vi.fn(async () => ({ count: 0 })),
      },
    },
  };
}

beforeEach(() => vi.clearAllMocks());

describe("repairChangedProductAlts", () => {
  it("auto-translate on: one repair over every changed medium, into every foreign locale", async () => {
    const { gateway, db } = deps();
    const result = await repairChangedProductAlts({
      gateway: gateway as never,
      db: db as never,
      shop: "s",
      productId: "gid://shopify/Product/1",
      productTitle: "Box",
      changes: [
        { imageId: "a", mediaId: "gid://shopify/MediaImage/1", alt: "Eins" },
        { imageId: "b", mediaId: null },
      ],
      policy: { ...base, autoTranslateExternalChanges: true } as never,
      foreignLocales: ["en", "fr"],
      primaryLocale: "de",
    });
    expect(result).toEqual({ taskId: "t1" });
    const call = (reconcileAfterPrimarySave.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(call).toMatchObject({
      resourceId: "gid://shopify/Product/1",
      foreignLocales: ["en", "fr"],
      changed: [{ resourceId: "gid://shopify/MediaImage/1", resourceType: "MediaImage", key: "alt", expectedValue: "Eins" }],
      translateAs: { kind: "values", sourceLocale: "de" },
    });
    // Nothing deleted: auto-translate supersedes the purge.
    expect(gateway.graphql).not.toHaveBeenCalled();
  });

  it("M1: a multi-image save claims a PRIVATE run key and marks/watches each image's own key", async () => {
    const { gateway, db } = deps();
    await repairChangedProductAlts({
      gateway: gateway as never,
      db: db as never,
      shop: "s",
      productId: "gid://shopify/Product/1",
      productTitle: "Box",
      changes: [
        { imageId: "a", mediaId: "gid://shopify/MediaImage/1", alt: "Eins" },
        { imageId: "b", mediaId: "gid://shopify/MediaImage/2", alt: "Zwei" },
      ],
      policy: { ...base, autoTranslateExternalChanges: true } as never,
      foreignLocales: ["en"],
      primaryLocale: "de",
    });
    const call = (reconcileAfterPrimarySave.mock.calls[0] as unknown as [Record<string, any>])[0];
    expect(call.lockId).toMatch(/^gid:\/\/shopify\/Product\/1#altText:run:/);
    expect(call.lockId).not.toBe("gid://shopify/Product/1#altText");
    expect(call.alsoMark).toEqual([
      "gid://shopify/Product/1#altTextShield",
      "gid://shopify/Product/1#altText:gid://shopify/MediaImage/1",
      "gid://shopify/Product/1#altText:gid://shopify/MediaImage/2",
    ]);
    expect(call.entryLockOf("gid://shopify/MediaImage/2")).toBe("gid://shopify/Product/1#altText:gid://shopify/MediaImage/2");
    // Two saves never share a run key.
    const { gateway: g2, db: d2 } = deps();
    await repairChangedProductAlts({
      gateway: g2 as never,
      db: d2 as never,
      shop: "s",
      productId: "gid://shopify/Product/1",
      productTitle: "Box",
      changes: [{ imageId: "a", mediaId: "gid://shopify/MediaImage/1", alt: "Eins" }],
      policy: { ...base, autoTranslateExternalChanges: true } as never,
      foreignLocales: ["en"],
      primaryLocale: "de",
    });
    const second = (reconcileAfterPrimarySave.mock.calls[1] as unknown as [Record<string, any>])[0];
    expect(second.lockId).not.toBe(call.lockId);
  });

  it("auto-translate ON but no run (the bulk budget is spent): the written alt digest STILL reaches the baseline", async () => {
    const { gateway, db } = deps();
    await repairChangedProductAlts({
      gateway: gateway as never,
      db: db as never,
      shop: "s",
      productId: "gid://shopify/Product/1",
      productTitle: "Box",
      changes: [{ imageId: "a", mediaId: "gid://shopify/MediaImage/1", alt: "Eins" }],
      policy: { ...base, autoTranslateExternalChanges: true, purgeUnreconciledSurfaces: true } as never,
      foreignLocales: ["en"],
      primaryLocale: "de",
      allowRetranslate: false,
    });
    expect(reconcileAfterPrimarySave).not.toHaveBeenCalled();
    expect(recordOwnMediaAltBaselines).toHaveBeenCalledWith(gateway, "s", [
      { mediaId: "gid://shopify/MediaImage/1", expected: "Eins" },
    ]);
  });

  it("auto-translate ON, deletion OFF and the budget spent: the EARLY exit still records the digest", async () => {
    const { gateway, db } = deps();
    await repairChangedProductAlts({
      gateway: gateway as never,
      db: db as never,
      shop: "s",
      productId: "gid://shopify/Product/1",
      productTitle: "Box",
      changes: [{ imageId: "a", mediaId: "gid://shopify/MediaImage/1", alt: "Eins" }],
      policy: { ...base, autoTranslateExternalChanges: true } as never,
      foreignLocales: ["en"],
      primaryLocale: "de",
      allowRetranslate: false,
    });
    expect(recordOwnMediaAltBaselines).toHaveBeenCalledTimes(1);
  });

  it("auto-translate OFF: no baseline is written (the next change event only records it)", async () => {
    const { gateway, db } = deps();
    await repairChangedProductAlts({
      gateway: gateway as never,
      db: db as never,
      shop: "s",
      productId: "gid://shopify/Product/1",
      productTitle: "Box",
      changes: [{ imageId: "a", mediaId: "gid://shopify/MediaImage/1", alt: "Eins" }],
      policy: { ...base, purgeUnreconciledSurfaces: true } as never,
      foreignLocales: ["en"],
      primaryLocale: "de",
    });
    expect(recordOwnMediaAltBaselines).not.toHaveBeenCalled();
  });

  it("a MANAGED stand-down keeps the local rows of an image with no mediaId too", async () => {
    // The repair stood down (nothing deleted anywhere); deleting the
    // unaddressable image's rows first made this the one surface where it did.
    reconcileAfterPrimarySave.mockResolvedValueOnce({
      removed: 0,
      retranslating: 0,
      startFailed: true,
      managedStandDown: "budgetExceeded",
    } as never);
    const run = async () => {
      const { gateway, db } = deps();
      await repairChangedProductAlts({
        gateway: gateway as never,
        db: db as never,
        shop: "s",
        productId: "gid://shopify/Product/1",
        productTitle: "Box",
        changes: [
          { imageId: "a", mediaId: "gid://shopify/MediaImage/1", alt: "Eins" },
          { imageId: "b", mediaId: null },
        ],
        policy: { ...base, autoTranslateExternalChanges: true, purgeUnreconciledSurfaces: true } as never,
        foreignLocales: ["en"],
        primaryLocale: "de",
      });
      return db.productImageAltTranslation.deleteMany;
    };
    expect(await run()).not.toHaveBeenCalled();
    // …and without the stand-down the stored answer still applies.
    expect(await run()).toHaveBeenCalledWith({
      where: { imageId: { in: ["b"] }, marketId: "", locale: { in: ["en"] } },
    });
  });

  it("auto-translate off + deletion on: removes on Shopify and locally, global layer", async () => {
    const { gateway, db } = deps();
    await repairChangedProductAlts({
      gateway: gateway as never,
      db: db as never,
      shop: "s",
      productId: "p",
      productTitle: "Box",
      changes: [{ imageId: "a", mediaId: "gid://shopify/MediaImage/1" }],
      policy: { ...base, purgeUnreconciledSurfaces: true } as never,
      foreignLocales: ["en"],
      primaryLocale: "de",
    });
    expect(reconcileAfterPrimarySave).not.toHaveBeenCalled();
    expect(purgeMarketOverrides).toHaveBeenCalledTimes(1);
    expect(removeAndVerifyAcrossLocales).toHaveBeenCalledWith(gateway, "gid://shopify/MediaImage/1", ["alt"], ["en"], "");
    // Echo-confirmed ⇒ the local row goes.
    expect(db.productImageAltTranslation.deleteMany).toHaveBeenCalledWith({
      where: { imageId: { in: ["a"] }, locale: "en", marketId: "" },
    });
  });

  it("a confirmed removal of a SHARED medium clears every product's row of it", async () => {
    const { gateway, db } = deps();
    db.productImage.findMany.mockResolvedValue([{ id: "a" }, { id: "row-of-other-product" }]);
    await repairChangedProductAlts({
      gateway: gateway as never,
      db: db as never,
      shop: "s",
      productId: "p",
      productTitle: "Box",
      changes: [{ imageId: "a", mediaId: "gid://shopify/MediaImage/1" }],
      policy: { ...base, purgeUnreconciledSurfaces: true } as never,
      foreignLocales: ["en"],
      primaryLocale: "de",
    });
    expect(db.productImageAltTranslation.deleteMany).toHaveBeenCalledWith({
      where: { imageId: { in: ["a", "row-of-other-product"] }, locale: "en", marketId: "" },
    });
  });

  it("a locale held only on ANOTHER product's row of the medium is re-read too; one deleteMany clears all", async () => {
    const { gateway, db } = deps();
    db.productImage.findMany.mockResolvedValue([{ id: "a" }, { id: "row-of-other-product" }]);
    // The fold confirms only "en"; "fr" sits on the other product's row only.
    removeAndVerifyAcrossLocales.mockResolvedValueOnce({ confirmedPairs: new Set(["en\u0000alt"]), userErrors: [] });
    db.productImageAltTranslation.findMany.mockResolvedValue([{ locale: "en" }, { locale: "fr" }, { locale: "fr" }]);
    removeAndVerify.mockResolvedValueOnce({ confirmedKeys: new Set(["alt"]), userErrors: [] });
    await repairChangedProductAlts({
      gateway: gateway as never,
      db: db as never,
      shop: "s",
      productId: "p",
      productTitle: "Box",
      changes: [{ imageId: "a", mediaId: "gid://shopify/MediaImage/1" }],
      policy: { ...base, purgeUnreconciledSurfaces: true } as never,
      foreignLocales: ["en", "fr"],
      primaryLocale: "de",
    });
    // The local-row lookup spans every cache row of the medium in the shop.
    expect((db.productImageAltTranslation.findMany.mock.calls as unknown as [[{ where: unknown }]])[0][0].where).toMatchObject({
      image: { mediaId: "gid://shopify/MediaImage/1", product: { shop: "s" } },
    });
    expect(removeAndVerify).toHaveBeenCalledTimes(1);
    expect(removeAndVerify).toHaveBeenCalledWith(gateway, "gid://shopify/MediaImage/1", ["alt"], "fr", "");
    expect(db.productImage.findMany).toHaveBeenCalledTimes(1);
    expect(db.productImageAltTranslation.deleteMany).toHaveBeenCalledTimes(1);
    expect(db.productImageAltTranslation.deleteMany).toHaveBeenCalledWith({
      where: { imageId: { in: ["a", "row-of-other-product"] }, locale: { in: ["en", "fr"] }, marketId: "" },
    });
  });

  it("both switches off: nothing happens", async () => {
    const { gateway, db } = deps();
    await repairChangedProductAlts({
      gateway: gateway as never,
      db: db as never,
      shop: "s",
      productId: "p",
      productTitle: "Box",
      changes: [{ imageId: "a", mediaId: "gid://shopify/MediaImage/1" }],
      policy: base as never,
      foreignLocales: ["en"],
      primaryLocale: "de",
    });
    expect(reconcileAfterPrimarySave).not.toHaveBeenCalled();
    expect(gateway.graphql).not.toHaveBeenCalled();
    expect(db.productImageAltTranslation.deleteMany).not.toHaveBeenCalled();
  });

  it("an UNCONFIRMED removal keeps the local row", async () => {
    const { gateway, db } = deps();
    removeAndVerifyAcrossLocales.mockResolvedValueOnce({ confirmedPairs: new Set(), userErrors: [] });
    await repairChangedProductAlts({
      gateway: gateway as never,
      db: db as never,
      shop: "s",
      productId: "p",
      productTitle: "Box",
      changes: [{ imageId: "a", mediaId: "gid://shopify/MediaImage/1" }],
      policy: { ...base, purgeUnreconciledSurfaces: true } as never,
      foreignLocales: ["en"],
      primaryLocale: "de",
    });
    expect(removeAndVerify).toHaveBeenCalledTimes(1);
    expect(db.productImageAltTranslation.deleteMany).not.toHaveBeenCalled();
  });

  it("a locale held only by a leftover LIBRARY row is re-read, and its row goes on confirmation", async () => {
    const { gateway, db } = deps();
    db.productImageAltTranslation.findMany.mockResolvedValue([]);
    db.contentTranslation.findMany.mockResolvedValue([{ locale: "fr" }]);
    removeAndVerifyAcrossLocales.mockResolvedValueOnce({ confirmedPairs: new Set(), userErrors: [] });
    await repairChangedProductAlts({
      gateway: gateway as never,
      db: db as never,
      shop: "s",
      productId: "p",
      productTitle: "Box",
      changes: [{ imageId: "a", mediaId: "gid://shopify/MediaImage/1" }],
      policy: { ...base, purgeUnreconciledSurfaces: true } as never,
      foreignLocales: ["fr"],
      primaryLocale: "de",
    });
    expect(removeAndVerify).toHaveBeenCalledTimes(1);
  });

  it("without a primary locale nothing can be translated FROM", () => {
    expect(altRepairRetranslates({ ...base, autoTranslateExternalChanges: true } as never, ["en"], "")).toBe(false);
  });
});

describe("repairAltsAfterWrite — the per-image paths", () => {
  const snapshot = new Map([
    ["gid://shopify/MediaImage/1", { imageId: "a", productId: "p1", altText: "alt", productTitle: "One" }],
    ["gid://shopify/MediaImage/2", { imageId: "b", productId: "p1", altText: null, productTitle: "One" }],
    ["gid://shopify/MediaImage/3", { imageId: "c", productId: "p2", altText: "same", productTitle: "Two" }],
  ]);

  it("repairs only CHANGED alts, one run per product, unpublished locales included", async () => {
    const { gateway, db } = deps();
    const ids = await repairAltsAfterWrite({
      gateway: gateway as never,
      db: db as never,
      shop: "s",
      snapshot,
      written: [
        { mediaId: "gid://shopify/MediaImage/1", alt: "neu" },
        { mediaId: "gid://shopify/MediaImage/2", alt: "auch neu" },
        { mediaId: "gid://shopify/MediaImage/3", alt: " same " },
      ],
    });
    expect(ids).toEqual(["t1"]);
    expect(reconcileAfterPrimarySave).toHaveBeenCalledTimes(1);
    const call = (reconcileAfterPrimarySave.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    // M1: a private run key (not the product-wide one), per-medium keys marked
    // and watched per entry.
    expect(call).toMatchObject({ resourceId: "p1", foreignLocales: ["en", "fr"] });
    expect(call.lockId).toMatch(/^p1#altText:run:/);
    expect(call.alsoMark).toEqual(
      expect.arrayContaining(["p1#altText:gid://shopify/MediaImage/1", "p1#altText:gid://shopify/MediaImage/2"]),
    );
  });

  it("a single-image save takes a PER-MEDIUM lock — image 2 must not abort image 1's run", async () => {
    const { gateway, db } = deps();
    await repairAltsAfterWrite({
      gateway: gateway as never,
      db: db as never,
      shop: "s",
      snapshot,
      written: [{ mediaId: "gid://shopify/MediaImage/1", alt: "neu" }],
    });
    const call = (reconcileAfterPrimarySave.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(call.lockId).toBe("p1#altText:gid://shopify/MediaImage/1");
  });

  it("a spent repair budget starts NO run and follows the stored deletion answer", async () => {
    const { gateway, db } = deps();
    policy.purgeUnreconciledSurfaces = true;
    const take = vi.fn(() => false);
    const ids = await repairAltsAfterWrite({
      gateway: gateway as never,
      db: db as never,
      shop: "s",
      snapshot,
      written: [{ mediaId: "gid://shopify/MediaImage/1", alt: "neu" }],
      repairBudget: { take },
    });
    policy.purgeUnreconciledSurfaces = false;
    // One group per (product, medium): the per-image save's own run.
    expect(take).toHaveBeenCalledWith("productAlt", "p1", "gid://shopify/MediaImage/1");
    expect(reconcileAfterPrimarySave).not.toHaveBeenCalled();
    expect(ids).toEqual([]);
    // The stored answer applied instead: the stale alt translations were purged.
    expect(db.productImageAltTranslation.deleteMany).toHaveBeenCalled();
  });

  it("a budget with room changes nothing", async () => {
    const { gateway, db } = deps();
    const take = vi.fn(() => true);
    const ids = await repairAltsAfterWrite({
      gateway: gateway as never,
      db: db as never,
      shop: "s",
      snapshot,
      written: [{ mediaId: "gid://shopify/MediaImage/1", alt: "neu" }],
      repairBudget: { take },
    });
    expect(ids).toEqual(["t1"]);
  });
});


describe("repairAltRemainingLocales (accept-and-translate, M8)", () => {
  const MEDIA = "gid://shopify/MediaImage/1";
  const run = async (pol: Record<string, boolean>, keepLocales: string[]) => {
    const { loadTranslationChangePolicy } = await import("~/services/translations/translation-change-policy.server");
    (loadTranslationChangePolicy as unknown as { mockResolvedValueOnce: (v: unknown) => void }).mockResolvedValueOnce({
      ...base,
      ...pol,
    });
    const { gateway, db } = deps();
    const result = await repairAltRemainingLocales({
      gateway: gateway as never,
      db: db as never,
      shop: "s",
      productId: "gid://shopify/Product/1",
      productTitle: "Box",
      imageId: "a",
      mediaId: MEDIA,
      alt: "Neu",
      keepLocales,
    });
    return { result, gateway, db };
  };

  it("purge answer: removes the locales it did not write (echo-verified), never the written one, and purges the written one's market layer", async () => {
    const { result } = await run({ purgeUnreconciledSurfaces: true }, ["en"]);
    expect(result).toEqual({});
    // Market overrides: only the locale whose global row was rewritten.
    expect(purgeMarketOverrides).toHaveBeenCalledTimes(2); // kept (en) here, remaining (fr) inside the repair
    const marketLocales = purgeMarketOverrides.mock.calls.map((c) => (c as unknown as [{ locales: string[] }])[0].locales);
    expect(marketLocales).toContainEqual(["en"]);
    // Global removal: only the remaining locale (fr, unpublished is still a foreign locale).
    const removed = removeAndVerifyAcrossLocales.mock.calls.map((c) => c[3]);
    expect(removed).toEqual([["fr"]]);
  });

  it("auto-translate on: the remaining locales are RE-TRANSLATED, the written one is not", async () => {
    const { result } = await run({ autoTranslateExternalChanges: true }, ["en"]);
    expect(result).toEqual({ taskId: "t1" });
    const call = (reconcileAfterPrimarySave.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(call).toMatchObject({ foreignLocales: ["fr"], changed: [{ expectedValue: "Neu" }] });
  });

  it("both switches off: nothing is touched", async () => {
    await run({}, ["en"]);
    expect(purgeMarketOverrides).not.toHaveBeenCalled();
    expect(removeAndVerifyAcrossLocales).not.toHaveBeenCalled();
    expect(reconcileAfterPrimarySave).not.toHaveBeenCalled();
  });
});

describe("M4: the shop languages are unreadable", () => {
  const snap = new Map([["gid://shopify/MediaImage/1", { imageId: "a", productId: "p1", altText: "alt", productTitle: "One" }]]);
  it("a second read saves the repair; two failures with auto-translate on queue the medium for every locale", async () => {
    const { gateway, db } = deps();
    const fresh = [
      { locale: "de", primary: true, published: true },
      { locale: "en", primary: false, published: true },
    ];
    fetchShopLocales.mockRejectedValueOnce(new Error("429")).mockResolvedValueOnce(fresh);
    policy.autoTranslateExternalChanges = true;
    const ids = await repairAltsAfterWrite({ gateway: gateway as never, db: db as never, shop: "s", snapshot: snap, written: [{ mediaId: "gid://shopify/MediaImage/1", alt: "neu" }] });
    expect(ids).toEqual(["t1"]);

    vi.clearAllMocks();
    fetchShopLocales.mockRejectedValue(new Error("down"));
    const none = await repairAltsAfterWrite({ gateway: gateway as never, db: db as never, shop: "s", snapshot: snap, written: [{ mediaId: "gid://shopify/MediaImage/1", alt: "neu" }] });
    expect(none).toEqual([]);
    expect(reconcileAfterPrimarySave).not.toHaveBeenCalled();
    expect(enqueueTranslationRetry).toHaveBeenCalledWith(
      expect.objectContaining({ resourceId: "gid://shopify/MediaImage/1", resourceType: "MediaImage", pairs: [{ key: "alt", locale: "*" }] }),
    );
    fetchShopLocales.mockReset();
    fetchShopLocales.mockResolvedValue([
      { locale: "de", primary: true, published: true },
      { locale: "en", primary: false, published: true },
      { locale: "fr", primary: false, published: false },
    ]);
  });
});
