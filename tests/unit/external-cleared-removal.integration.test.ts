/**
 * The REAL `repairStaleTranslations` behind the cleared-text removal of Paket 3
 * (a product image's alt) and 7.1 (an option name): only the transport
 * (`translationsRemove` helpers), the database and the policy are faked. Owner
 * decision 2026-11-30: a text cleared outside is removed under the same
 * permission as the same clearing saved in the app - and never without it.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { db, policy, shopify } = vi.hoisted(() => {
  const db = {
    productImage: { findMany: vi.fn(async (_a?: unknown): Promise<any[]> => [{ id: "img-1", mediaId: "gid://shopify/MediaImage/11" }]) },
    productImageAltTranslation: {
      findMany: vi.fn(async (args: any): Promise<any[]> =>
        args?.where?.marketId?.not === "" ? [{ imageId: "img-1", locale: "en", marketId: "gid://shopify/Market/5" }] : [],
      ),
      deleteMany: vi.fn(async (_a?: unknown) => ({ count: 1 })),
      upsert: vi.fn(async (_a?: unknown) => ({})),
    },
    contentTranslation: {
      findMany: vi.fn(async (_a?: unknown): Promise<any[]> => []),
      deleteMany: vi.fn(async (_a?: unknown) => ({ count: 1 })),
    },
    primaryDigestBaseline: {
      findMany: vi.fn(async (_a?: unknown): Promise<any[]> => []),
      upsert: vi.fn(async (_a?: unknown) => ({})),
      createMany: vi.fn(async (_a?: unknown) => ({ count: 1 })),
      updateMany: vi.fn(async (_a?: unknown): Promise<{ count: number }> => ({ count: 1 })),
    },
    task: { upsert: vi.fn(async () => ({})), create: vi.fn(async () => ({})), findFirst: vi.fn(async () => null) },
    aISettings: { findUnique: vi.fn(async () => ({})) },
    autoTranslateRetry: { findUnique: vi.fn(async () => null), upsert: vi.fn(async () => ({})) },
  };
  const policy = {
    purgeOnPrimaryChange: false,
    purgeUnreconciledSurfaces: false,
    autoTranslateExternalChanges: false,
    autoTranslateHandles: false,
    autoTranslateDailyLimit: null as number | null,
    plan: "max",
  };
  const shopify = {
    /** Pairs `locale\0key` Shopify confirms; null = everything asked for. */
    confirm: null as null | string[],
    removeCalls: [] as Array<{ resourceId: string; keys: string[]; locales: string[]; marketId: string }>,
  };
  return { db, policy, shopify };
});

vi.mock("../../app/db.server", () => ({ db, default: db }));
vi.mock("~/utils/logger.server", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../app/utils/logger.server", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../app/services/translations/translation-change-policy.server", () => ({
  DEFAULT_POLICY: { sentinel: true },
  loadTranslationChangePolicy: vi.fn(async () => policy),
  isPurgeOnPrimaryChangeEnabled: vi.fn(async () => policy.purgeOnPrimaryChange),
}));
vi.mock("../../app/services/translations/verified-translations.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../app/services/translations/verified-translations.server")>();
  return {
    ...actual,
    removeAndVerify: vi.fn(async () => ({ confirmedKeys: new Set<string>(), userErrors: [] })),
    removeAndVerifyAcrossLocales: vi.fn(
      async (_gw: unknown, resourceId: string, keys: string[], locales: string[], marketId?: string) => {
        shopify.removeCalls.push({ resourceId, keys, locales, marketId: marketId ?? "" });
        const confirmedPairs = new Set<string>();
        for (const locale of locales)
          for (const key of keys) {
            const pair = `${locale}\u0000${key}`;
            if (shopify.confirm === null || shopify.confirm.includes(pair)) confirmedPairs.add(pair);
          }
        return { confirmedPairs, userErrors: [] };
      },
    ),
  };
});

import { reconcileExternalAltChanges } from "../../app/services/translations/external-alt-sync.server";
import { reconcileExternalSubResourceChanges } from "../../app/services/translations/external-sub-resource-sync.server";

const SHOP = "s.myshopify.com";
const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const MARKET = "gid://shopify/Market/5";
let n = 0;
let MEDIA = "gid://shopify/MediaImage/11";
let OPT = "gid://shopify/ProductOption/1";

const client = { graphql: vi.fn() } as never;

function altParams() {
  return {
    client,
    shop: SHOP,
    productId: `gid://shopify/Product/${n}`,
    productTitle: "Box",
    content: new Map([[MEDIA, { value: "", digest: EMPTY_SHA }]]),
    translations: [
      { mediaId: MEDIA, locale: "en", altText: "Old alt", marketId: "", outdated: false },
      { mediaId: MEDIA, locale: "fr", altText: "Ancien alt", marketId: "", outdated: false },
      { mediaId: MEDIA, locale: "en", altText: "Old alt GB", marketId: MARKET, outdated: false },
    ],
    foreignLocales: ["en", "fr"],
    unreadLocales: [] as string[],
    primaryLocale: "de",
  } as Parameters<typeof reconcileExternalAltChanges>[0];
}

beforeEach(() => {
  vi.clearAllMocks();
  n++;
  MEDIA = `gid://shopify/MediaImage/${n}1`;
  OPT = `gid://shopify/ProductOption/${n}2`;
  shopify.confirm = null;
  shopify.removeCalls = [];
  policy.autoTranslateExternalChanges = false;
  policy.purgeOnPrimaryChange = false;
  policy.purgeUnreconciledSurfaces = false;
  db.productImage.findMany.mockResolvedValue([{ id: "img-1", mediaId: MEDIA }]);
  db.productImageAltTranslation.findMany.mockImplementation(async (args: any) =>
    args?.where?.marketId?.not === "" ? [{ imageId: "img-1", locale: "en", marketId: MARKET }] : [],
  );
  db.primaryDigestBaseline.findMany.mockResolvedValue([{ resourceId: MEDIA, digests: { alt: "D-old" } }]);
  db.primaryDigestBaseline.updateMany.mockResolvedValue({ count: 1 });
});

describe("Paket 3 - a product image's alt cleared outside, REAL repair", () => {
  it("auto-translate off + delete-on-change on: translationsRemove carries the right key and language pairs, the market override goes too, confirmed local rows are dropped", async () => {
    policy.purgeUnreconciledSurfaces = true;
    policy.purgeOnPrimaryChange = true;
    await reconcileExternalAltChanges(altParams());
    const global = shopify.removeCalls.filter((c) => c.marketId === "");
    expect(global).toHaveLength(1);
    expect(global[0]).toMatchObject({ resourceId: MEDIA, keys: ["alt"] });
    expect([...global[0].locales].sort()).toEqual(["en", "fr"]);
    const market = shopify.removeCalls.filter((c) => c.marketId === MARKET);
    expect(market.map((c) => [c.resourceId, c.keys, c.locales])).toEqual([[MEDIA, ["alt"], ["en"]]]);
    expect(db.productImageAltTranslation.deleteMany).toHaveBeenCalled();
  });

  it("an UNCONFIRMED removal drops no local row and hands the baseline claim back", async () => {
    policy.purgeUnreconciledSurfaces = true;
    policy.purgeOnPrimaryChange = true;
    shopify.confirm = [];
    await reconcileExternalAltChanges(altParams());
    expect(shopify.removeCalls.length).toBeGreaterThan(0);
    expect(db.productImageAltTranslation.deleteMany).not.toHaveBeenCalled();
    const calls = db.primaryDigestBaseline.updateMany.mock.calls as any[];
    expect(calls.some((c) => c[0]?.data?.digests?.alt === "D-old")).toBe(true);
  });

  it("auto-translate off + delete-on-change off: no translationsRemove at all, only the baseline moves", async () => {
    await reconcileExternalAltChanges(altParams());
    expect(shopify.removeCalls).toEqual([]);
    expect(db.productImageAltTranslation.deleteMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.updateMany).toHaveBeenCalledTimes(1);
  });
});

describe("7.1 - an option name cleared outside, REAL repair", () => {
  const subParams = () =>
    ({
      client,
      shop: SHOP,
      productId: `gid://shopify/Product/${n}`,
      productTitle: "Box",
      content: new Map([[OPT, { value: "", digest: EMPTY_SHA }]]),
      translations: [
        { resourceId: OPT, key: "name", locale: "en", value: "Size", marketId: "", outdated: false },
        { resourceId: OPT, key: "name", locale: "fr", value: "Taille", marketId: "", outdated: false },
      ],
      metafieldTypes: new Map<string, string>(),
      foreignLocales: ["en", "fr"],
      unreadLocales: [] as string[],
      primaryLocale: "de",
    }) as Parameters<typeof reconcileExternalSubResourceChanges>[0];

  beforeEach(() => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([{ resourceId: OPT, digests: { name: "D-old" } }]);
  });

  it("auto-translate off + delete-on-change on: translationsRemove carries the pairs, only confirmed local rows go", async () => {
    policy.purgeUnreconciledSurfaces = true;
    policy.purgeOnPrimaryChange = true;
    shopify.confirm = ["en\u0000name"];
    await reconcileExternalSubResourceChanges(subParams());
    const global = shopify.removeCalls.filter((c) => c.marketId === "");
    expect(global).toHaveLength(1);
    expect(global[0]).toMatchObject({ resourceId: OPT, keys: ["name"] });
    expect([...global[0].locales].sort()).toEqual(["en", "fr"]);
    // Only the confirmed pair (en) is dropped locally.
    const deleted = (db.contentTranslation.deleteMany.mock.calls as any[]).map((c) => c[0].where.locale);
    expect(deleted).toEqual(["en"]);
    // A partial confirmation hands the baseline claim back.
    const calls = db.primaryDigestBaseline.updateMany.mock.calls as any[];
    expect(calls.some((c) => c[0]?.data?.digests?.name === "D-old")).toBe(true);
  });

  it("auto-translate off + delete-on-change off: no translationsRemove", async () => {
    await reconcileExternalSubResourceChanges(subParams());
    expect(shopify.removeCalls).toEqual([]);
    expect(db.contentTranslation.deleteMany).not.toHaveBeenCalled();
  });
});
