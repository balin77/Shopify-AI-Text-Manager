/**
 * The product sync's part of the external sub-resource entrance: it reads the
 * source (`translatableContent`) and Shopify's `outdated` verdict of options,
 * option values and metafields in the call it makes anyway, and hands them over
 * - on a CHANGE EVENT only. A full sync only seeds baselines (create-only).
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  ProductSyncService,
  productTranslationCacheShielded,
  subResourceTranslationCacheShielded,
} from "~/services/product-sync.service";
import { markTranslationSaved } from "~/utils/translation-save-lock.server";
import { subResourceExternalRunLockId } from "~/services/translations/translation-locks.shared";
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
vi.mock("~/services/translations/external-sub-resource-sync.server", () => ({
  reconcileExternalSubResourceChanges: external.call,
}));
vi.mock("~/services/translations/stale-translation-sync.server", () => ({
  loadPreviousTranslationDigests: vi.fn(async () => ({})),
  reconcileStaleTranslations: vi.fn(async () => ({})),
  seedPrimaryDigestBaselines: vi.fn(async () => 0),
}));

const SHOP = "test-shop.myshopify.com";
const PRODUCT = "gid://shopify/Product/123456789";
const OPTION = "gid://shopify/ProductOption/1";
const METAFIELD = "gid://shopify/Metafield/1";

const sourceOf = (id: string) =>
  id.includes("/Metafield/")
    ? [{ key: "value", value: "Genuine Italian Leather", digest: "D-mf" }]
    : [{ key: "name", value: "Color", digest: `D-${id.split("/").pop()}` }];

function admin() {
  const base = createMockShopifyAdmin();
  const inner = base.graphql.getMockImplementation()!;
  base.graphql.mockImplementation(async (query: string, opts?: any) => {
    if (query.includes("query getSubResourceTranslationsBulk")) {
      const locale = opts?.variables?.locale;
      const wantsSource = opts?.variables?.withSource ?? opts?.variables?.withDigest;
      return {
        json: async () => ({
          data: {
            translatableResourcesByIds: {
              edges: (opts?.variables?.resourceIds ?? []).map((id: string) => ({
                node: {
                  resourceId: id,
                  ...(wantsSource === false ? {} : { translatableContent: sourceOf(id) }),
                  translations:
                    locale === "en"
                      ? [{ key: id.includes("/Metafield/") ? "value" : "name", value: "Old", outdated: true }]
                      : [],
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

describe("syncProduct and the external sub-resource entrance", () => {
  it("asks for the SOURCE and the outdated verdict in the call it makes anyway", async () => {
    const a = admin();
    await new ProductSyncService(a as any, SHOP).syncProduct(PRODUCT);
    const calls = (a.graphql.mock.calls as any[][]).filter((c) => String(c[0]).includes("query getSubResourceTranslationsBulk"));
    expect(calls.length).toBeGreaterThan(0);
    for (const [query] of calls) {
      expect(query).toContain("translatableContent");
      expect(query).toContain("outdated");
    }
  });

  it("the SOURCE is read only by a change event, and only until every sub-resource has answered", async () => {
    const flagsOf = async (opts: any) => {
      const a = admin();
      await new ProductSyncService(a as any, SHOP).syncProduct(PRODUCT, false, opts);
      return (a.graphql.mock.calls as any[][])
        .filter((c) => String(c[0]).includes("query getSubResourceTranslationsBulk"))
        .map((c) => c[1].variables.withSource);
    };
    expect((await flagsOf({})).every((v: boolean) => v === false)).toBe(true);
    const flags = await flagsOf({ reconcileTranslations: true });
    expect(flags[0]).toBe(true);
    expect(flags.slice(1).every((v: boolean) => v === false)).toBe(true);
  });

  it("a CHANGE EVENT hands the sources, the rows, the metafield types and the unread locales over", async () => {
    await new ProductSyncService(admin() as any, SHOP).syncProduct(PRODUCT, false, { reconcileTranslations: true });
    expect(external.call).toHaveBeenCalledTimes(1);
    const params = external.call.mock.calls[0][0] as any;
    expect(params).toMatchObject({ shop: SHOP, productId: PRODUCT });
    expect(params.content.get(OPTION)).toEqual({ value: "Color", digest: "D-1" });
    expect(params.content.get(METAFIELD)).toEqual({ value: "Genuine Italian Leather", digest: "D-mf" });
    expect(params.metafieldTypes.get(METAFIELD)).toBe("single_line_text_field");
    expect(params.translations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ resourceId: OPTION, resourceType: "ProductOption", key: "name", locale: "en", outdated: true }),
        expect.objectContaining({ resourceId: METAFIELD, resourceType: "Metafield", key: "value", locale: "en", outdated: true }),
      ]),
    );
    expect(params.unreadLocales).toEqual([]);
  });

  it("a plain sync (no change event) never hands anything over", async () => {
    await new ProductSyncService(admin() as any, SHOP).syncProduct(PRODUCT);
    expect(external.call).not.toHaveBeenCalled();
  });

  it("a locale whose read FAILED is reported as unread, never as empty", async () => {
    const a = admin();
    const inner = a.graphql.getMockImplementation()!;
    a.graphql.mockImplementation(async (query: string, opts?: any) => {
      if (query.includes("query getSubResourceTranslationsBulk") && opts?.variables?.locale === "fr" && !opts?.variables?.marketId) {
        return { json: async () => ({ errors: [{ message: "Throttled" }] }) } as any;
      }
      return inner(query, opts);
    });
    await new ProductSyncService(a as any, SHOP).syncProduct(PRODUCT, false, { reconcileTranslations: true });
    expect((external.call.mock.calls[0][0] as any).unreadLocales).toEqual(["fr"]);
  });

  it("a failing entrance never fails the sync", async () => {
    external.call.mockRejectedValueOnce(new Error("boom"));
    await expect(
      new ProductSyncService(admin() as any, SHOP).syncProduct(PRODUCT, false, { reconcileTranslations: true }),
    ).resolves.toBeUndefined();
  });
});

describe("the FULL sync only SEEDS sub-resource baselines (create-only)", () => {
  it("writes each sub-resource's first digest with skipDuplicates and never an update", async () => {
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
                      media: { edges: [] },
                      options: [
                        {
                          id: OPTION,
                          name: "Color",
                          position: 1,
                          linkedMetafield: null,
                          optionValues: [{ id: "gid://shopify/ProductOptionValue/9", name: "Red", linkedMetafieldValue: null }],
                        },
                      ],
                      metafields: {
                        edges: [{ node: { id: METAFIELD, namespace: "custom", key: "m", value: "v", type: "single_line_text_field" } }],
                      },
                      variants: { edges: [], pageInfo: { hasNextPage: false } },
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

    await new ProductSyncService(base as any, SHOP).syncAllProducts({ maxProducts: 10, cacheProductImages: false });

    const seeded = (mockDb.primaryDigestBaseline.createMany.mock.calls as any[][])
      .flatMap((call) => call[0].data)
      .filter((row: any) => ["ProductOption", "ProductOptionValue", "Metafield"].includes(row.resourceType));
    expect(seeded).toEqual(
      expect.arrayContaining([
        { shop: SHOP, resourceId: OPTION, resourceType: "ProductOption", digests: { name: "D-1" } },
        { shop: SHOP, resourceId: METAFIELD, resourceType: "Metafield", digests: { value: "D-mf" } },
      ]),
    );
    expect(seeded).toHaveLength(3);
    for (const call of mockDb.primaryDigestBaseline.createMany.mock.calls as any[][]) {
      expect(call[0].skipDuplicates).toBe(true);
    }
    expect(external.call).not.toHaveBeenCalled();
  });
});

describe("the external run's private lock", () => {
  it("shields ONLY the sub-resource cache rewrite, never the product's field translation cache", () => {
    const product = "gid://shopify/Product/lock-test";
    expect(subResourceTranslationCacheShielded(product)).toBe(false);
    markTranslationSaved(subResourceExternalRunLockId(product));
    expect(subResourceTranslationCacheShielded(product)).toBe(true);
    expect(productTranslationCacheShielded(product)).toBe(false);
  });
});
