/**
 * H1 / L2 of docs/reviews/AUTO_TRANSLATION_GAPS.md: a changed PRIMARY alt of a
 * media-library file is RE-TRANSLATED with the auto-translation on - through
 * the very repair the bulk editor's `libraryImageAlt` group uses
 * (`reconcileAfterPrimarySave`, `libraryAltRepairShape`) - and removed
 * (echo-verified, the stored answer) with it off.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("~/utils/logger.server", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const policy = {
  autoTranslateExternalChanges: true,
  purgeOnPrimaryChange: false,
  purgeUnreconciledSurfaces: true,
  autoTranslateHandles: false,
  autoTranslateDailyLimit: null,
};
const loadTranslationChangePolicy = vi.fn(async () => ({ ...policy }));
const isPurgeOnPrimaryChangeEnabled = vi.fn(async () => true);
vi.mock("~/services/translations/translation-change-policy.server", () => ({
  loadTranslationChangePolicy,
  isPurgeOnPrimaryChangeEnabled,
}));
const fetchShopLocales = vi.fn(async () => [
  { locale: "de", primary: true, published: true },
  { locale: "en", primary: false, published: true },
  { locale: "fr", primary: false, published: false },
]);
vi.mock("~/services/sync-utils", () => ({ fetchShopLocales }));
const purgeMarketOverrides = vi.fn(async () => 0);
vi.mock("~/services/translations/market-layer-purge.server", () => ({ purgeMarketOverrides }));
const reconcileAfterPrimarySave = vi.fn(async (_p: Record<string, unknown>) => ({ taskId: "task-lib", retranslating: 2 }));
const mirror = { kind: "content-mirror" };
vi.mock("~/services/translations/stale-translation-sync.server", () => ({
  contentTranslationMirror: vi.fn(() => mirror),
  reconcileAfterPrimarySave,
}));
const recordLibraryAltBaseline = vi.fn(async () => true);
vi.mock("~/services/translations/library-alt-baseline.server", () => ({ recordLibraryAltBaseline }));
const removeAndVerifyAcrossLocales = vi.fn(async (_g: unknown, _id: string, _k: string[], locales: string[]) => ({
  confirmedPairs: new Set(locales.map((l) => `${l}\u0000alt`)),
  userErrors: [],
}));
vi.mock("~/services/translations/verified-translations.server", () => ({
  removeAndVerify: vi.fn(async () => ({ confirmedKeys: new Set<string>(), userErrors: [] })),
  removeAndVerifyAcrossLocales,
  LOCALE_KEY_SEP: "\u0000",
}));
const deferAltsToRetryList = vi.fn(async () => undefined);
vi.mock("~/services/translations/translation-retry.server", () => ({
  enqueueTranslationRetry: deferAltsToRetryList,
}));

const { repairLibraryAltsAfterWrite, snapshotLibraryAlts, isLibraryOnlyMedia } = await import(
  "~/services/translations/library-alt-repair.server"
);

const MEDIA = "gid://shopify/MediaImage/9";
const snapshot = new Map([[MEDIA, { altText: "old alt", filename: "box.jpg" }]]);
const gateway = { graphql: vi.fn() };
function makeDb() {
  return {
    contentTranslation: { findMany: vi.fn(async () => []), deleteMany: vi.fn(async () => ({ count: 1 })) },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(policy, { autoTranslateExternalChanges: true, purgeUnreconciledSurfaces: true });
  fetchShopLocales.mockResolvedValue([
    { locale: "de", primary: true, published: true },
    { locale: "en", primary: false, published: true },
    { locale: "fr", primary: false, published: false },
  ]);
});

describe("H1: auto-translate ON re-translates a library file through the shared repair", () => {
  it("one run under the file's own GID, every foreign locale (unpublished too), the shared shape, a task id back", async () => {
    const db = makeDb();
    const res = await repairLibraryAltsAfterWrite({
      gateway: gateway as never, db: db as never, shop: "s", snapshot, written: [{ mediaId: MEDIA, alt: "new alt" }],
    });
    expect(res).toEqual({ purged: [], taskIds: ["task-lib"] });
    expect(reconcileAfterPrimarySave).toHaveBeenCalledTimes(1);
    const call = reconcileAfterPrimarySave.mock.calls[0][0];
    expect(call).toMatchObject({
      shop: "s",
      resourceId: MEDIA,
      resourceType: "MediaImage",
      contentKind: "product",
      resourceTitle: "box.jpg",
      foreignLocales: ["en", "fr"],
      mirror,
      translateAs: { kind: "values", context: "image alt texts", sourceLocale: "de" },
      changed: [{ resourceId: MEDIA, resourceType: "MediaImage", key: "alt", expectedValue: "new alt" }],
    });
    // The lock is the file's own GID: no lockId override.
    expect(call).not.toHaveProperty("lockId");
    // No deletion beside the re-translation (the stored purge answer is not asked).
    expect(removeAndVerifyAcrossLocales).not.toHaveBeenCalled();
    expect(db.contentTranslation.deleteMany).not.toHaveBeenCalled();
    // The sweep must not prove this change again.
    expect(recordLibraryAltBaseline).toHaveBeenCalledWith(gateway, "s", MEDIA, "new alt");
  });

  it("the bulk editor's libraryImageAlt group is built from the SAME shape helper", async () => {
    const { libraryAltRepairShape } = await import("~/services/translations/library-alt-repair.server");
    expect(libraryAltRepairShape(mirror, "de")).toEqual({
      resourceType: "MediaImage",
      contentKind: "product",
      mirror,
      translateAs: { kind: "values", context: "image alt texts", sourceLocale: "de" },
    });
  });

  it("an unchanged alt (trimmed) or an unknown image repairs nothing", async () => {
    const db = makeDb();
    expect(
      await repairLibraryAltsAfterWrite({ gateway: gateway as never, db: db as never, shop: "s", snapshot, written: [{ mediaId: MEDIA, alt: " old alt " }] }),
    ).toEqual({ purged: [], taskIds: [] });
    expect(
      await repairLibraryAltsAfterWrite({ gateway: gateway as never, db: db as never, shop: "s", snapshot: new Map(), written: [{ mediaId: MEDIA, alt: "x" }] }),
    ).toEqual({ purged: [], taskIds: [] });
    expect(reconcileAfterPrimarySave).not.toHaveBeenCalled();
    expect(loadTranslationChangePolicy).not.toHaveBeenCalled();
  });

  it("past the per-call cap of detached runs the rest follows the stored deletion answer", async () => {
    const written: Array<{ mediaId: string; alt: string }> = [];
    const snap = new Map<string, { altText: string | null }>();
    for (let i = 0; i < 27; i++) {
      const id = `gid://shopify/MediaImage/${100 + i}`;
      snap.set(id, { altText: "old" });
      written.push({ mediaId: id, alt: "new" });
    }
    const db = makeDb();
    const res = await repairLibraryAltsAfterWrite({ gateway: gateway as never, db: db as never, shop: "s", snapshot: snap, written });
    expect(reconcileAfterPrimarySave).toHaveBeenCalledTimes(25);
    // The two over the cap: removal (echo-verified) and the market layer, as the purge answer.
    expect(removeAndVerifyAcrossLocales).toHaveBeenCalledTimes(2);
    expect(res.taskIds).toHaveLength(25);
    expect(res.purged).toHaveLength(2);
  });

  it("a repair that throws keeps the translations and never throws", async () => {
    reconcileAfterPrimarySave.mockRejectedValueOnce(new Error("boom"));
    const res = await repairLibraryAltsAfterWrite({
      gateway: gateway as never, db: makeDb() as never, shop: "s", snapshot, written: [{ mediaId: MEDIA, alt: "new alt" }],
    });
    expect(res).toEqual({ purged: [], taskIds: [] });
    expect(recordLibraryAltBaseline).not.toHaveBeenCalled();
  });
});

describe("auto-translate OFF keeps the old behaviour (removal as the stored answer says)", () => {
  it("removes echo-verified and deletes the confirmed local rows", async () => {
    policy.autoTranslateExternalChanges = false;
    loadTranslationChangePolicy.mockResolvedValueOnce({ ...policy });
    const db = makeDb();
    const res = await repairLibraryAltsAfterWrite({
      gateway: gateway as never, db: db as never, shop: "s", snapshot, written: [{ mediaId: MEDIA, alt: "new alt" }],
    });
    expect(reconcileAfterPrimarySave).not.toHaveBeenCalled();
    expect(removeAndVerifyAcrossLocales).toHaveBeenCalledWith(gateway, MEDIA, ["alt"], ["en", "fr"], "");
    expect(res).toEqual({ purged: [MEDIA], taskIds: [] });
  });

  it("deletion switched off: nothing is removed", async () => {
    policy.autoTranslateExternalChanges = false;
    loadTranslationChangePolicy.mockResolvedValueOnce({ ...policy });
    isPurgeOnPrimaryChangeEnabled.mockResolvedValueOnce(false);
    const res = await repairLibraryAltsAfterWrite({
      gateway: gateway as never, db: makeDb() as never, shop: "s", snapshot, written: [{ mediaId: MEDIA, alt: "new alt" }],
    });
    expect(res).toEqual({ purged: [], taskIds: [] });
    expect(removeAndVerifyAcrossLocales).not.toHaveBeenCalled();
  });
});

describe("M4: the shop languages could not be read", () => {
  it("is read a second time before it counts as failed", async () => {
    fetchShopLocales.mockRejectedValueOnce(new Error("throttled"));
    const res = await repairLibraryAltsAfterWrite({
      gateway: gateway as never, db: makeDb() as never, shop: "s", snapshot, written: [{ mediaId: MEDIA, alt: "new alt" }],
    });
    expect(fetchShopLocales).toHaveBeenCalledTimes(2);
    expect(res.taskIds).toEqual(["task-lib"]);
  });

  it("still unreadable with auto-translate on: the file goes on the retry list for every locale", async () => {
    fetchShopLocales.mockRejectedValue(new Error("down"));
    const res = await repairLibraryAltsAfterWrite({
      gateway: gateway as never, db: makeDb() as never, shop: "s", snapshot, written: [{ mediaId: MEDIA, alt: "new alt" }],
    });
    expect(res).toEqual({ purged: [], taskIds: [] });
    expect(reconcileAfterPrimarySave).not.toHaveBeenCalled();
    expect(deferAltsToRetryList).toHaveBeenCalledWith(
      expect.objectContaining({
        shop: "s",
        resourceId: MEDIA,
        resourceType: "MediaImage",
        pairs: [{ key: "alt", locale: "*" }],
        reason: "failed",
      }),
    );
  });
});

describe("L2: one rule for snapshot and routing", () => {
  const LIB = MEDIA;
  function db(libUsage: string | null, productRow = false) {
    return {
      productImage: {
        findFirst: vi.fn(async () => (productRow ? { id: "row" } : null)),
        findMany: vi.fn(async () => (productRow ? [{ mediaId: LIB }] : [])),
      },
      mediaLibraryImage: {
        findFirst: vi.fn(async () => (libUsage === null ? null : { usageKind: libUsage })),
        findMany: vi.fn(async () => (libUsage === null ? [] : [{ id: LIB, altText: "a", usageKind: libUsage, filename: "f.jpg" }])),
      },
    };
  }
  it.each(["unknown", "metaobject", "stale-value", "theme"])("usageKind %s without a ProductImage row: library in BOTH answers", async (kind) => {
    const d = db(kind);
    expect(await isLibraryOnlyMedia(d as never, "s", LIB)).toBe(true);
    expect((await snapshotLibraryAlts(d as never, "s", [LIB])).has(LIB)).toBe(true);
  });
  it("usageKind product, or any ProductImage row: product in BOTH answers", async () => {
    const product = db("product");
    expect(await isLibraryOnlyMedia(product as never, "s", LIB)).toBe(false);
    expect((await snapshotLibraryAlts(product as never, "s", [LIB])).has(LIB)).toBe(false);
    const backed = db("unknown", true);
    expect(await isLibraryOnlyMedia(backed as never, "s", LIB)).toBe(false);
    expect((await snapshotLibraryAlts(backed as never, "s", [LIB])).has(LIB)).toBe(false);
  });
  it("unknown to the library cache: neither", async () => {
    const d = db(null);
    expect(await isLibraryOnlyMedia(d as never, "s", LIB)).toBe(false);
    expect((await snapshotLibraryAlts(d as never, "s", [LIB])).has(LIB)).toBe(false);
  });
});
