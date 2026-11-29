/**
 * ContentSyncService — the featured-image alt joins the change-event
 * reconciliation (7.2): a collection's / article's alt edited in the Shopify
 * admin used to be excluded from the abort-free reconcile (`ownTranslations`).
 *
 * The private fetches and the cache write are stubbed; what is asserted is the
 * HANDOVER: which rows and which primary content reach `reconcileFeaturedAlt`,
 * and when nothing may.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { fetched, spies } = vi.hoisted(() => ({
  fetched: {
    parentRows: [] as any[],
    imageRows: [] as any[],
    imageFailsLocales: [] as string[],
    imageThrows: false,
  },
  spies: {
    reconcileStaleTranslations: vi.fn(async (_p: unknown) => ({ removed: 0, retranslating: 0 })),
    reconcileFeaturedAlt: vi.fn(async (_p: unknown) => ({ removed: 0, retranslating: 0 })),
  },
}));

vi.mock("~/utils/logger.server", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../app/utils/logger.server", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("~/db.server", () => ({ db: {}, default: {} }));
vi.mock("../../app/db.server", () => ({ db: {}, default: {} }));
vi.mock("~/services/sync-utils", async (orig) => ({
  ...(await orig<typeof import("~/services/sync-utils")>()),
  fetchShopLocales: vi.fn(async () => [
    { locale: "en", primary: true, published: true },
    { locale: "de", primary: false, published: true },
    { locale: "fr", primary: false, published: false },
  ]),
  fetchAllTranslations: vi.fn(
    async (
      _gql: unknown,
      resourceId: string,
      _locales: unknown,
      _type: string,
      _markets: unknown,
      _failedMarkets: unknown,
      primaryOut?: Record<string, { value: string; digest: string }>,
      failedLocales?: Set<string>,
    ) => {
      if (resourceId.includes("Image")) {
        if (fetched.imageThrows) throw new Error("boom");
        for (const locale of fetched.imageFailsLocales) failedLocales?.add(locale);
        if (primaryOut) primaryOut.alt = { value: "Ein Bild", digest: "d-new" };
        return fetched.imageRows;
      }
      if (primaryOut) primaryOut.title = { value: "Sommer", digest: "t-new" };
      return fetched.parentRows;
    },
  ),
}));
vi.mock("../../app/services/translations/stale-translation-sync.server", async (orig) => ({
  ...(await orig<typeof import("../../app/services/translations/stale-translation-sync.server")>()),
  loadPreviousTranslationDigests: vi.fn(async () => ({})),
  reconcileStaleTranslations: spies.reconcileStaleTranslations,
  reconcileFeaturedAlt: spies.reconcileFeaturedAlt,
}));

import { ContentSyncService } from "~/services/content-sync.service";

const SHOP = "test.myshopify.com";
const COLL = "gid://shopify/Collection/5";
const IMG = "gid://shopify/CollectionImage/50";

function service(withImage = true) {
  const s = new ContentSyncService({ graphql: vi.fn() } as any, SHOP);
  vi.spyOn(s as any, "fetchCollectionData").mockResolvedValue({
    id: COLL,
    title: "Sommer",
    handle: "sommer",
    descriptionHtml: "",
    updatedAt: new Date().toISOString(),
    ...(withImage ? { image: { id: IMG, url: "u", altText: "Ein Bild" } } : {}),
  });
  vi.spyOn(s as any, "getMarkets").mockResolvedValue([]);
  vi.spyOn(s as any, "graphqlFn").mockReturnValue(vi.fn());
  vi.spyOn(s as any, "saveCollectionToDatabase").mockResolvedValue(undefined);
  return s;
}

beforeEach(() => {
  spies.reconcileStaleTranslations.mockClear();
  spies.reconcileFeaturedAlt.mockClear();
  fetched.parentRows = [{ key: "title", value: "Summer", locale: "de", digest: "t-new", outdated: false, marketId: "", resourceType: "Collection" }];
  fetched.imageRows = [{ key: "alt", value: "Ein Bild de", locale: "de", digest: "d-new", outdated: true, marketId: "", resourceType: "Collection" }];
  fetched.imageFailsLocales = [];
  fetched.imageThrows = false;
});

describe("syncCollection — featured alt reconciliation", () => {
  it("hands the IMAGE's rows and content to the featured-alt reconciliation, beside the parent's", async () => {
    await service().syncCollection(COLL, true, { reconcileTranslations: true });

    // The parent's own pass never sees the alt rows (they live on another resource).
    const own = spies.reconcileStaleTranslations.mock.calls[0][0] as any;
    expect(own.translations.every((r: any) => r.key !== "image_alt_text" && r.key !== "alt")).toBe(true);

    const call = spies.reconcileFeaturedAlt.mock.calls[0][0] as any;
    expect(call).toMatchObject({ parentId: COLL, parentType: "Collection", imageId: IMG, sourceLocale: "en" });
    expect(call.rows.map((r: any) => `${r.locale}:${r.key}:${r.outdated}`)).toEqual(["de:alt:true"]);
    expect(call.primaryContent).toEqual({ alt: { value: "Ein Bild", digest: "d-new" } });
    // Every non-primary locale, published or not (a language being prepared).
    expect(call.foreignLocales).toEqual(["de", "fr"]);
  });

  it("a locale whose image read failed is handed over as UNREAD", async () => {
    fetched.imageFailsLocales = ["fr"];
    await service().syncCollection(COLL, true, { reconcileTranslations: true });
    expect((spies.reconcileFeaturedAlt.mock.calls[0][0] as any).unreadLocales).toContain("fr");
  });

  it("an image read that THREW is no evidence at all — nothing is handed over", async () => {
    fetched.imageThrows = true;
    await service().syncCollection(COLL, true, { reconcileTranslations: true });
    expect(spies.reconcileFeaturedAlt).not.toHaveBeenCalled();
  });

  it("a collection without an image has no alt to reconcile", async () => {
    await service(false).syncCollection(COLL, true, { reconcileTranslations: true });
    expect(spies.reconcileFeaturedAlt).not.toHaveBeenCalled();
  });

  it("a sync that is not a change event reconciles nothing (syncAll* must never mass-translate)", async () => {
    await service().syncCollection(COLL, true);
    expect(spies.reconcileStaleTranslations).not.toHaveBeenCalled();
    expect(spies.reconcileFeaturedAlt).not.toHaveBeenCalled();
  });
});

describe("syncArticle — featured alt reconciliation", () => {
  it("runs on the reload (the only event an article has) with the article's image", async () => {
    const ART = "gid://shopify/Article/8";
    const s = new ContentSyncService({ graphql: vi.fn() } as any, SHOP);
    vi.spyOn(s as any, "fetchArticleData").mockResolvedValue({
      id: ART, title: "t", handle: "h", body: "", updatedAt: new Date().toISOString(),
      blog: { id: "b", title: "B" }, image: { id: "gid://shopify/ArticleImage/80", url: "u", altText: "x" },
    });
    vi.spyOn(s as any, "getMarkets").mockResolvedValue([]);
    vi.spyOn(s as any, "graphqlFn").mockReturnValue(vi.fn());
    vi.spyOn(s as any, "saveArticleToDatabase").mockResolvedValue(undefined);

    await s.syncArticle(ART, true, { reconcileTranslations: true });

    const call = spies.reconcileFeaturedAlt.mock.calls[0][0] as any;
    expect(call).toMatchObject({ parentId: ART, parentType: "Article", imageId: "gid://shopify/ArticleImage/80" });
  });
});
