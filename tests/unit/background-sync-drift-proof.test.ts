import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * F-A. The background sync (about once a minute for an active merchant) used to
 * overwrite the `digest` of every translation row with the CURRENT primary
 * digest. The nightly drift sweep proves "the source moved" by comparing those
 * very digests, so an admin edit followed by one background sync left it with
 * nothing to compare. These tests run the REAL page / article sync against an
 * in-memory mirror and then the REAL sweep over the result. Articles run the
 * real `ContentSyncService.syncArticle` (private fetches stubbed).
 */

interface Row {
  shop: string;
  resourceId: string;
  resourceType: string;
  key: string;
  locale: string;
  marketId: string;
  value: string;
  digest: string | null;
}

const { store, settings, fetched, db } = vi.hoisted(() => {
  const store = { rows: [] as any[], baselines: [] as any[], retries: [] as any[] };
  const settings = { autoTranslateExternalChanges: true, subscriptionPlan: "max" as string };
  const fetched = { translations: [] as any[] };
  const idOf = (r: any) => [r.shop, r.resourceId, r.key, r.locale, r.marketId ?? ""].join("|");
  const db: any = {
    contentTranslation: {
      findMany: async (args: any) =>
        store.rows
          .filter(
            (r: any) =>
              r.shop === args.where.shop &&
              r.resourceType === args.where.resourceType &&
              (args.where.resourceId === undefined || r.resourceId === args.where.resourceId) &&
              (args.where.marketId === undefined || r.marketId === args.where.marketId),
          )
          .map((r: any) => ({ ...r })),
      upsert: async (args: any) => {
        const w = args.where.shop_resourceId_key_locale_marketId;
        const existing = store.rows.find((r: any) => idOf(r) === idOf(w));
        if (existing) Object.assign(existing, args.update);
        else store.rows.push({ ...args.create });
      },
      createMany: async (args: any) => {
        for (const d of args.data) store.rows.push({ ...d });
      },
      updateMany: async (args: any) => {
        let count = 0;
        for (const r of store.rows) {
          const w = args.where;
          if (
            r.shop === w.shop && r.resourceId === w.resourceId && r.locale === w.locale &&
            r.key === w.key && r.marketId === (w.marketId ?? "") && (w.digest === undefined || r.digest === w.digest)
          ) {
            r.digest = args.data.digest;
            count++;
          }
        }
        return { count };
      },
      deleteMany: async (args: any) => {
        if (args.where.AND) return { count: 0 };
        store.rows = store.rows.filter(
          (r: any) => !(r.shop === args.where.shop && r.resourceId === args.where.resourceId && r.resourceType === args.where.resourceType),
        );
        return { count: 0 };
      },
    },
    page: { upsert: async () => ({}) },
    shopPolicy: { upsert: async () => ({}) },
    article: { upsert: async () => ({}) },
    aISettings: { findUnique: async () => ({ ...settings }) },
    autoTranslateRetry: { findMany: async () => store.retries.map((r: any) => ({ ...r })) },
    primaryDigestBaseline: {
      findMany: async () => store.baselines.map((b: any) => ({ ...b })),
      createMany: async () => ({ count: 0 }),
      updateMany: async () => ({ count: 0 }),
    },
    $transaction: async (fn: any) => fn(db),
  };
  return { store, settings, fetched, db };
});

vi.mock("~/utils/logger.server", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../app/utils/logger.server", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("~/db.server", () => ({ db, default: db }));
vi.mock("../../app/db.server", () => ({ db, default: db }));
vi.mock("~/services/sync-utils", async (orig) => ({
  ...(await orig<typeof import("~/services/sync-utils")>()),
  fetchAllTranslations: vi.fn(async () => fetched.translations),
  fetchShopLocales: vi.fn(async () => [{ locale: "en", primary: true, published: true }, { locale: "de", primary: false, published: true }]),
}));

import { BackgroundSyncService } from "~/services/background-sync.service";
import { clearDigestHoldPolicyCache } from "../../app/services/translations/stale-translation-sync.server";
import { holdProvenMoveDigests } from "../../app/services/translations/stale-translations.shared";
import { scanTranslationDrift, clearDriftHandoverMemory } from "../../app/services/translations/translation-drift-scan.server";

const SHOP = "test.myshopify.com";
const PAGE = "gid://shopify/Page/1";
const OLD = "digest-old";
const NEW = "digest-new";
const DE = [{ locale: "de", primary: false, published: true }] as any;

function seed(digest: string | null) {
  store.rows = [
    { shop: SHOP, resourceId: PAGE, resourceType: "Page", key: "title", locale: "de", marketId: "", value: "Ueber uns", digest },
  ];
}

function pageData() {
  return { id: PAGE, title: "About us (edited)", body: "", handle: "about", updatedAt: new Date().toISOString() } as any;
}

async function backgroundSyncRuns() {
  const service = new BackgroundSyncService({ graphql: vi.fn() } as any, SHOP);
  await (service as any).syncSinglePageInternal(pageData(), DE, []);
}

function sweepGateway(outdated: boolean) {
  return {
    graphql: async () =>
      ({
        json: async () => ({
          data: {
            translatableResources: {
              edges: [
                {
                  node: {
                    resourceId: PAGE,
                    translatableContent: [{ key: "title", value: "About us (edited)", digest: NEW }],
                    l0: [{ key: "title", value: "Ueber uns", outdated }],
                  },
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        }),
      }) as unknown as Response,
  } as any;
}

function fetchedDe(outdated: boolean) {
  fetched.translations = [
    { key: "title", value: "Ueber uns", locale: "de", digest: NEW, outdated, marketId: "", resourceType: "Page" },
  ];
}

beforeEach(() => {
  clearDriftHandoverMemory();
  store.baselines = [];
  store.retries = [];
  clearDigestHoldPolicyCache();
  settings.autoTranslateExternalChanges = true;
  settings.subscriptionPlan = "max";
});

describe("background sync keeps the drift sweep's proof", () => {
  it("an admin edit followed by a background sync is still handed over by the sweep", async () => {
    seed(OLD);
    fetchedDe(true);
    await backgroundSyncRuns();

    const reconcile = vi.fn(async () => ({ removed: 0, retranslating: 1 }));
    const result = await scanTranslationDrift({
      gateway: sweepGateway(true),
      shop: SHOP,
      foreignLocales: ["de"],
      reconcile: reconcile as any,
      translateHandles: false,
    });
    expect(result.handed).toBe(1);
    expect(reconcile).toHaveBeenCalledTimes(1);
  });

  it("a translation Shopify no longer reports as outdated advances to the new digest", async () => {
    seed(OLD);
    fetchedDe(false);
    await backgroundSyncRuns();
    expect(store.rows[0].digest).toBe(NEW);
  });

  it("with the auto-translation off the digest advances exactly as before", async () => {
    settings.autoTranslateExternalChanges = false;
    seed(OLD);
    fetchedDe(true);
    await backgroundSyncRuns();
    expect(store.rows[0].digest).toBe(NEW);
  });

  it("a row seen for the first time gets the current digest", async () => {
    store.rows = [];
    fetchedDe(true);
    await backgroundSyncRuns();
    expect(store.rows[0].digest).toBe(NEW);
  });

  it("a row with no stored digest is no evidence and takes the current one", async () => {
    seed(null);
    fetchedDe(true);
    await backgroundSyncRuns();
    expect(store.rows[0].digest).toBe(NEW);
  });
});

describe("shop policies", () => {
  it("keep the proof too", async () => {
    const POLICY = "gid://shopify/ShopPolicy/1";
    store.rows = [
      { shop: SHOP, resourceId: POLICY, resourceType: "ShopPolicy", key: "body", locale: "de", marketId: "", value: "alt", digest: OLD },
    ];
    fetched.translations = [
      { key: "body", value: "alt", locale: "de", digest: NEW, outdated: true, marketId: "", resourceType: "ShopPolicy" },
    ];
    const service = new BackgroundSyncService({ graphql: vi.fn() } as any, SHOP);
    await (service as any).syncSinglePolicyInternal({ id: POLICY, body: "neu", type: "REFUND_POLICY", url: "u" }, DE, []);
    expect(store.rows[0].digest).toBe(OLD);
  });
});

describe("holdProvenMoveDigests", () => {
  const primary = { title: { value: "x", digest: NEW } };
  it("holds on a cleared managed key and leaves market rows alone", () => {
    const prev = { [`de\u0000title`]: OLD, [`de\u0000body_html`]: OLD };
    const rows = [
      { key: "body_html", locale: "de", digest: undefined, outdated: false },
      { key: "title", locale: "de", digest: NEW, outdated: true, marketId: "gid://shopify/Market/1" },
    ];
    const out = holdProvenMoveDigests(rows as any, prev, primary);
    expect(out[0].digest).toBe(OLD);
    expect(out[1].digest).toBe(NEW);
  });
  it("holds on a cleared key that Shopify still LISTS with an empty value (MEASURED 2026-11-30)", () => {
    // CP_MESSBERICHT_2026-11-30.md: an emptied field is `{ value: "", digest: sha256("") }`, not absent.
    const emptySha = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const prev = { [`de\u0000body_html`]: OLD };
    const rows = [{ key: "body_html", locale: "de", digest: undefined, outdated: false }];
    const out = holdProvenMoveDigests(rows as any, prev, {
      title: { value: "x", digest: NEW },
      body_html: { value: "", digest: emptySha },
    });
    expect(out[0].digest).toBe(OLD);
  });
  it("never holds on an empty primary map (failed fetch)", () => {
    const prev = { [`de\u0000title`]: OLD };
    const out = holdProvenMoveDigests([{ key: "title", locale: "de", digest: undefined }] as any, prev, {});
    expect(out[0].digest).toBeUndefined();
  });
});

function pageNode(id: string, digests: { title?: string; body?: string }, locale = "l0") {
  return {
    resourceId: id,
    translatableContent: [
      ...(digests.title ? [{ key: "title", value: "T", digest: digests.title }] : []),
      ...(digests.body ? [{ key: "body_html", value: "B", digest: digests.body }] : []),
    ],
    [locale]: [
      { key: "title", value: "Ueber uns", outdated: true },
      { key: "body_html", value: "Ueber", outdated: true },
    ],
  };
}

function nodesGateway(nodes: any[]) {
  return {
    graphql: async (query: string) =>
      ({
        json: async () => ({
          data: {
            translatableResources: {
              edges: (/resourceType: PAGE/.test(query) ? nodes : []).map((node) => ({ node })),
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        }),
      }) as unknown as Response,
  } as any;
}

describe("handover bookkeeping of the sweep", () => {
  const sweep = (reconcile: any, gateway = sweepGateway(true)) =>
    scanTranslationDrift({ gateway, shop: SHOP, foreignLocales: ["de"], reconcile, translateHandles: false });

  it("never advances a row digest for an entry it handed over (a run that fails later keeps the proof)", async () => {
    seed(OLD);
    fetchedDe(true);
    await backgroundSyncRuns();
    // started a re-translation; the detached run then fails without purging
    const reconcile = vi.fn(async () => ({ removed: 0, retranslating: 1 }));
    expect((await sweep(reconcile)).handed).toBe(1);
    expect(store.rows[0].digest).toBe(OLD);
  });

  it("a resource handed over before with unchanged entries is NOT filtered: it is handed over again when slots are left", async () => {
    seed(OLD);
    fetchedDe(true);
    await backgroundSyncRuns();
    const reconcile = vi.fn(async () => ({ removed: 0, retranslating: 1 }));
    expect((await sweep(reconcile)).handed).toBe(1);
    expect((await sweep(reconcile)).handed).toBe(1);
    expect(reconcile).toHaveBeenCalledTimes(2);
  });

  it("repeated resources go AFTER new ones, so they cannot starve the type", async () => {
    const ids = Array.from({ length: 9 }, (_, i) => `gid://shopify/Page/${100 + i}`);
    store.rows = ids.map((id) => ({ shop: SHOP, resourceId: id, resourceType: "Page", key: "title", locale: "de", marketId: "", value: "a", digest: OLD }));
    const gw = nodesGateway(ids.map((id) => pageNode(id, { title: NEW, body: NEW })));
    const reconcile = vi.fn(async () => ({ removed: 0, retranslating: 1 }));
    const handedIds = () => reconcile.mock.calls.map((c: any) => c[0].resourceId);

    await sweep(reconcile, gw);
    const first = handedIds();
    expect(first).toEqual(ids.slice(0, 7));

    reconcile.mockClear();
    await sweep(reconcile, gw);
    // the two never handed over come first; the repeated ones fill what is left
    expect(handedIds().slice(0, 2)).toEqual(ids.slice(7));
    expect(handedIds()).toHaveLength(7);

    const second = handedIds();
    reconcile.mockClear();
    await sweep(reconcile, gw);
    // the repeats rotate: the ones handed over longest ago come first, so the
    // two that were left out of the second night are back in the third
    expect(handedIds().slice(0, 2)).toEqual(first.filter((id) => !second.includes(id)));
    expect(new Set([...first, ...second, ...handedIds()]).size).toBe(9);
  });

  it("a managed stand-down advances nothing", async () => {
    seed(OLD);
    fetchedDe(true);
    await backgroundSyncRuns();
    const reconcile = vi.fn(async () => ({ removed: 0, retranslating: 0, startFailed: true, managedStandDown: "budget" }));
    expect((await sweep(reconcile)).handed).toBe(1);
    expect(store.rows[0].digest).toBe(OLD);
    expect((await sweep(reconcile)).handed).toBe(1);
  });

  it("after a stand-down a resource that only needs REMOVALS is still repaired, and the stood-down one spends no slot", async () => {
    const P1 = "gid://shopify/Page/1";
    const P2 = "gid://shopify/Page/2";
    store.rows = [
      { shop: SHOP, resourceId: P1, resourceType: "Page", key: "title", locale: "de", marketId: "", value: "a", digest: OLD },
      // P2: its title was CLEARED in the admin (no entry any more) -> purge, no AI
      { shop: SHOP, resourceId: P2, resourceType: "Page", key: "title", locale: "de", marketId: "", value: "b", digest: OLD },
    ];
    const nodes = [pageNode(P1, { title: NEW, body: NEW }), pageNode(P2, { body: NEW })];
    const reconcile = vi.fn(async (params: any) =>
      params.resourceId === P1
        ? { removed: 0, retranslating: 0, startFailed: true, managedStandDown: "budget" }
        : { removed: 1, retranslating: 0 },
    );
    const result = await sweep(reconcile, nodesGateway(nodes));
    expect(reconcile.mock.calls.map((c: any) => c[0].resourceId)).toEqual([P1, P2]);
    expect(result.handed).toBe(2);
  });

  it("after a stand-down a second resource with something to translate is left alone", async () => {
    const P1 = "gid://shopify/Page/1";
    const P2 = "gid://shopify/Page/2";
    store.rows = [P1, P2].map((id) => ({ shop: SHOP, resourceId: id, resourceType: "Page", key: "title", locale: "de", marketId: "", value: "a", digest: OLD }));
    const nodes = [pageNode(P1, { title: NEW, body: NEW }), pageNode(P2, { title: NEW, body: NEW })];
    const reconcile = vi.fn(async () => ({ removed: 0, retranslating: 0, startFailed: true, managedStandDown: "budget" }));
    const result = await sweep(reconcile, nodesGateway(nodes));
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(result.handed).toBe(1);
  });

  it("a baseline-only sweep advances held digests, cleared keys included", async () => {
    store.rows = [
      { shop: SHOP, resourceId: PAGE, resourceType: "Page", key: "title", locale: "de", marketId: "", value: "a", digest: OLD },
      { shop: SHOP, resourceId: PAGE, resourceType: "Page", key: "body_html", locale: "de", marketId: "", value: "b", digest: OLD },
    ];
    // body_html was cleared: no entry in translatableContent
    const gw = nodesGateway([pageNode(PAGE, { title: NEW })]);
    await scanTranslationDrift({ gateway: gw, shop: SHOP, foreignLocales: ["de"], baselineOnly: true });
    expect(store.rows.map((r: any) => r.digest)).toEqual([NEW, null]);
  });

  it("the conditional advance never overwrites a digest a repair wrote meanwhile", async () => {
    seed(OLD);
    const gw = sweepGateway(true);
    const wrapped = {
      graphql: async (...a: any[]) => {
        const r = await gw.graphql(...a);
        store.rows[0].digest = "digest-written-by-repair";
        return r;
      },
    } as any;
    await scanTranslationDrift({ gateway: wrapped, shop: SHOP, foreignLocales: ["de"], baselineOnly: true });
    expect(store.rows[0].digest).toBe("digest-written-by-repair");
  });
});

describe("a failed policy lookup holds and is not cached", () => {
  it("the next call still holds", async () => {
    const { loadDigestsToHold } = await import("../../app/services/translations/stale-translation-sync.server");
    seed(OLD);
    const original = db.aISettings.findUnique;
    db.aISettings.findUnique = async () => {
      throw new Error("blink");
    };
    // a blink HOLDS: advancing would consume the proof for good
    expect(Object.values(await loadDigestsToHold(SHOP, PAGE, "Page"))).toEqual([OLD]);
    // …and is not cached: a real "switch off" answer is honoured at once
    db.aISettings.findUnique = async () => ({ autoTranslateExternalChanges: false, subscriptionPlan: "max" });
    expect(await loadDigestsToHold(SHOP, PAGE, "Page")).toEqual({});
    db.aISettings.findUnique = original;
  });
});

describe("articles", () => {
  it("syncArticle without reconcile keeps the proof of an outdated own row and not of the alt row", async () => {
    const { ContentSyncService } = await import("~/services/content-sync.service");
    const ART = "gid://shopify/Article/9";
    store.rows = [
      { shop: SHOP, resourceId: ART, resourceType: "Article", key: "title", locale: "de", marketId: "", value: "alt", digest: OLD },
    ];
    fetched.translations = [
      { key: "title", value: "alt", locale: "de", digest: NEW, outdated: true, marketId: "", resourceType: "Article" },
    ];
    const service = new ContentSyncService({ graphql: vi.fn() } as any, SHOP);
    vi.spyOn(service as any, "fetchArticleData").mockResolvedValue({
      id: ART, title: "t", handle: "h", body: "", updatedAt: new Date().toISOString(), blog: { id: "b", title: "B" },
    });
    vi.spyOn(service as any, "getMarkets").mockResolvedValue([]);
    vi.spyOn(service as any, "graphqlFn").mockReturnValue(vi.fn());
    await service.syncArticle(ART);
    const title = store.rows.find((r: any) => r.resourceId === ART && r.key === "title");
    expect(title.digest).toBe(OLD);
  });
});
