/**
 * The product sync's part of the external-alt entrance: it reads the alt SOURCE
 * (`translatableContent`) and Shopify's `outdated` verdict in the call it makes
 * anyway, and hands them over - on a CHANGE EVENT only. A full sync only seeds.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { ProductSyncService } from "~/services/product-sync.service";
import { createMockShopifyAdmin } from "../mocks/shopify-graphql.mock";

const { external, mockDb } = vi.hoisted(() => {
  const mockDb: any = {
    product: { upsert: vi.fn().mockResolvedValue({}), findUnique: vi.fn().mockResolvedValue(null) },
    autoTranslateRetry: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    primaryDigestBaseline: {
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    contentTranslation: {
      findMany: vi.fn().mockResolvedValue([]),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    productImage: {
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      create: vi.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: `img-${data.mediaId}`, ...data })),
      findMany: vi.fn().mockResolvedValue([]),
    },
    productImageAltTranslation: {
      create: vi.fn().mockResolvedValue({}),
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      findMany: vi.fn().mockResolvedValue([]),
    },
    productOption: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }), createMany: vi.fn().mockResolvedValue({ count: 0 }) },
    productMetafield: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }), createMany: vi.fn().mockResolvedValue({ count: 0 }) },
    $transaction: vi.fn((arg: any) => (Array.isArray(arg) ? Promise.all(arg) : arg(mockDb))),
  };
  return { external: { call: vi.fn(async (_p: unknown) => ({})) }, mockDb };
});

vi.mock("~/db.server", () => ({ db: mockDb, upsertProductMetafields: vi.fn().mockResolvedValue(undefined) }));
vi.mock("~/utils/logger.server", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("~/services/translations/external-alt-sync.server", () => ({
  reconcileExternalAltChanges: external.call,
}));
vi.mock("~/services/translations/stale-translation-sync.server", () => ({
  loadPreviousTranslationDigests: vi.fn(async () => ({})),
  reconcileStaleTranslations: vi.fn(async () => ({})),
  seedPrimaryDigestBaselines: vi.fn(async () => 0),
}));

const SHOP = "test-shop.myshopify.com";
const PRODUCT = "gid://shopify/Product/123456789";

function admin() {
  const base = createMockShopifyAdmin();
  const inner = base.graphql.getMockImplementation()!;
  base.graphql.mockImplementation(async (query: string, opts?: any) => {
    if (query.includes("query getMediaImageTranslationsBulk")) {
      const locale = opts?.variables?.locale;
      return {
        json: async () => ({
          data: {
            translatableResourcesByIds: {
              edges: (opts?.variables?.resourceIds ?? ["gid://shopify/MediaImage/111"]).map((id: string) => ({
                node: {
                  resourceId: id,
                  ...(opts?.variables?.withSource === false
                    ? {}
                    : { translatableContent: [{ key: "alt", value: "Neuer Alt", digest: "D-alt" }] }),
                  translations:
                    locale === "en" ? [{ key: "alt", value: "Old alt", outdated: true }] : [{ key: "alt", value: null, outdated: null }],
                },
              })),
            },
          },
        }),
      } as any;
    }
    return inner(query, opts);
  });
  return base;
}

beforeEach(() => vi.clearAllMocks());

describe("syncProduct and the external alt entrance", () => {
  it("asks for the alt SOURCE and the outdated verdict in the call it makes anyway", async () => {
    const a = admin();
    await new ProductSyncService(a as any, SHOP).syncProduct(PRODUCT);
    const calls = (a.graphql.mock.calls as any[][]).filter((c) => String(c[0]).includes("query getMediaImageTranslationsBulk"));
    expect(calls.length).toBeGreaterThan(0);
    for (const [query] of calls) {
      expect(query).toContain("translatableContent");
      expect(query).toContain("outdated");
    }
  });

  it("the alt SOURCE is read only by a change event, and only until every image has answered", async () => {
    const withSource = async (opts: any) => {
      const a = admin();
      await new ProductSyncService(a as any, SHOP).syncProduct(PRODUCT, false, opts);
      return (a.graphql.mock.calls as any[][])
        .filter((c) => String(c[0]).includes("query getMediaImageTranslationsBulk"))
        .map((c) => c[1].variables.withSource);
    };
    expect((await withSource({})).every((v: boolean) => v === false)).toBe(true);
    const flags = await withSource({ reconcileTranslations: true });
    expect(flags[0]).toBe(true);
    expect(flags.slice(1).every((v: boolean) => v === false)).toBe(true);
  });

  it("a CHANGE EVENT hands the source, the rows and the unread locales over", async () => {
    const a = admin();
    await new ProductSyncService(a as any, SHOP).syncProduct(PRODUCT, false, { reconcileTranslations: true });
    expect(external.call).toHaveBeenCalledTimes(1);
    const params = external.call.mock.calls[0][0] as any;
    expect(params).toMatchObject({ shop: SHOP, productId: PRODUCT });
    expect(params.content.get("gid://shopify/MediaImage/111")).toEqual({ value: "Neuer Alt", digest: "D-alt" });
    expect(params.translations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ mediaId: "gid://shopify/MediaImage/111", locale: "en", marketId: "", outdated: true }),
      ]),
    );
    expect(params.foreignLocales.length).toBeGreaterThan(0);
    expect(params.unreadLocales).toEqual([]);
  });

  it("a plain sync (no change event) never hands anything over", async () => {
    await new ProductSyncService(admin() as any, SHOP).syncProduct(PRODUCT);
    expect(external.call).not.toHaveBeenCalled();
  });

  it("a locale whose alt read FAILED is reported as unread, never as empty", async () => {
    const a = admin();
    const inner = a.graphql.getMockImplementation()!;
    a.graphql.mockImplementation(async (query: string, opts?: any) => {
      if (query.includes("query getMediaImageTranslationsBulk") && opts?.variables?.locale === "fr" && !opts?.variables?.marketId) {
        return { json: async () => ({ errors: [{ message: "Throttled" }] }) } as any;
      }
      return inner(query, opts);
    });
    await new ProductSyncService(a as any, SHOP).syncProduct(PRODUCT, false, { reconcileTranslations: true });
    expect((external.call.mock.calls[0][0] as any).unreadLocales).toEqual(["fr"]);
  });

  it("a failing external entrance never fails the sync", async () => {
    external.call.mockRejectedValueOnce(new Error("boom"));
    await expect(
      new ProductSyncService(admin() as any, SHOP).syncProduct(PRODUCT, false, { reconcileTranslations: true }),
    ).resolves.toBeUndefined();
  });
});

describe("the FULL sync only SEEDS alt baselines (create-only)", () => {
  it("writes each image's first alt digest with skipDuplicates and never an update", async () => {
    const base = admin();
    const inner = base.graphql.getMockImplementation()!;
    base.graphql.mockImplementation(async (query: string, opts?: any) => {
      if (query.includes("query getProductsBulk")) {
        return {
          json: async () => ({
            data: {
              products: {
                pageInfo: { hasNextPage: false, endCursor: null },
                edges: [
                  {
                    node: {
                      id: PRODUCT,
                      title: "Box",
                      descriptionHtml: "",
                      handle: "box",
                      status: "ACTIVE",
                      productType: "",
                      updatedAt: new Date().toISOString(),
                      media: {
                        edges: [{ node: { id: "gid://shopify/MediaImage/111", alt: "Neuer Alt", image: { url: "https://cdn/x.jpg" } } }],
                      },
                      options: [],
                      metafields: { edges: [] },
                      variants: { edges: [], pageInfo: { hasNextPage: false } },
                    },
                  },
                ],
              },
            },
          }),
        } as any;
      }
      if (query.includes("query getBulkImageAltTranslations")) {
        expect(query).toContain("translatableContent");
        return {
          json: async () => ({
            data: {
              translatableResourcesByIds: {
                edges: [
                  {
                    node: {
                      resourceId: "gid://shopify/MediaImage/111",
                      translatableContent: [{ key: "alt", digest: "D-alt" }],
                      translations: [{ key: "alt", value: null }],
                    },
                  },
                ],
              },
            },
          }),
        } as any;
      }
      return inner(query, opts);
    });
    mockDb.productImage.findMany.mockResolvedValue([{ id: "img-1", mediaId: "gid://shopify/MediaImage/111" }]);
    mockDb.productImageAltTranslation.findMany.mockResolvedValue([]);

    await new ProductSyncService(base as any, SHOP).syncAllProducts({ maxProducts: 10, cacheProductImages: false });

    const seeded = (mockDb.primaryDigestBaseline.createMany.mock.calls as any[][])
      .flatMap((call) => call[0].data)
      .filter((row: any) => row.resourceType === "MediaImage");
    expect(seeded).toEqual([
      { shop: SHOP, resourceId: "gid://shopify/MediaImage/111", resourceType: "MediaImage", digests: { alt: "D-alt" } },
    ]);
    for (const call of mockDb.primaryDigestBaseline.createMany.mock.calls as any[][]) {
      expect(call[0].skipDuplicates).toBe(true);
    }
    // A full sync never reconciles - it never hands an image to the entrance.
    expect(external.call).not.toHaveBeenCalled();
  });
});
