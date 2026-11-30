import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * The drift sweep's VALUE surfaces: metaobject fields, menu links, theme texts,
 * filters and shop metadata. The engine only decides "which resource moved
 * since we last looked" and hands it to the reconciliation; the reconciliation's
 * own rules (the brake, the claim and its rollback, the stand-down) are pinned
 * in stale-translation-sync.test.ts. What is pinned HERE is everything that can
 * make this pass expensive or destructive on its own: no handover without a
 * stored digest, nothing for a translation that is current, the per-type cap
 * and its rotation, the cost of one page, and what the surfaces refuse to touch.
 */

const { db } = vi.hoisted(() => ({
  db: {
    contentTranslation: { findMany: vi.fn(async (_args?: unknown): Promise<any[]> => []) },
    primaryDigestBaseline: {
      findMany: vi.fn(async (_args?: unknown): Promise<Array<{ resourceId: string; digests: unknown }>> => []),
      createMany: vi.fn(async (_args?: unknown) => ({ count: 0 })),
      updateMany: vi.fn(async (_args?: unknown) => ({ count: 0 })),
      findFirst: vi.fn(async (_args?: unknown): Promise<any> => null),
      upsert: vi.fn(async (_args?: unknown) => ({})),
      deleteMany: vi.fn(async (_args?: unknown) => ({ count: 0 })),
    },
    metaobjectDefinition: { findMany: vi.fn(async (_args?: unknown): Promise<any[]> => []) },
    metaobject: { findMany: vi.fn(async (_args?: unknown): Promise<any[]> => []) },
    themeContent: { findMany: vi.fn(async (_args?: unknown): Promise<any[]> => []) },
    themeTranslation: {
      findMany: vi.fn(async (_args?: unknown): Promise<any[]> => []),
      deleteMany: vi.fn(async (_args?: unknown) => ({ count: 0 })),
      upsert: vi.fn(async (_args?: unknown) => ({})),
    },
    metaobjectTranslation: { upsert: vi.fn(async (_args?: unknown) => ({})) },
  },
}));

vi.mock("../../app/db.server", () => ({ db, default: db }));

import {
  scanValueSurfaces,
  clearValueHandoverMemory,
  valueSweepPageSize,
  valueSweepPageCost,
  looksLikeLinkValue,
  METAOBJECT_SURFACE,
  MENU_SURFACE,
  THEME_SURFACE,
  FILTER_SURFACE,
  SHOP_SURFACE,
  VALUE_HANDOVERS,
  MAX_KEYS_PER_HANDOVER,
  MAX_SAME_SIGNATURE_HANDOVERS,
  type ValueSurface,
  type ValueNodeTarget,
} from "../../app/services/translations/translation-drift-value-surfaces.server";
import { scanTranslationDrift } from "../../app/services/translations/translation-drift-scan.server";

type ReconcileFn = NonNullable<Parameters<typeof scanValueSurfaces>[0]["reconcile"]>;
type ReconcileParams = Parameters<ReconcileFn>[0];

const SHOP = "test.myshopify.com";
const OLD = "digest-old";
const NEW = "digest-new";
const KEY = "label";

interface NodeSpec {
  resourceId: string;
  content?: Array<{ key: string; value: string; digest: string }>;
  /** locale -> key -> { value, outdated } */
  translated?: Record<string, Record<string, { value: string; outdated: boolean }>>;
}

function fakeGateway(nodesByType: Record<string, NodeSpec[] | Error | "noConnection">) {
  const queries: Array<{ type: string; query: string; variables: Record<string, unknown> }> = [];
  const gateway = {
    graphql: async (query: string, opts?: { variables?: Record<string, unknown> }) => {
      const type = /resourceType: (\w+)/.exec(query)?.[1] ?? "";
      queries.push({ type, query, variables: opts?.variables ?? {} });
      const spec = nodesByType[type];
      if (spec instanceof Error) throw spec;
      if (spec === "noConnection") return { json: async () => ({ data: {} }) } as unknown as Response;
      const locales = Object.keys(opts?.variables ?? {})
        .filter((name) => name.startsWith("loc"))
        .sort()
        .map((name) => String((opts?.variables ?? {})[name]));
      const edges = (spec ?? []).map((node) => {
        const content = node.content ?? [{ key: KEY, value: "Hello", digest: NEW }];
        const out: Record<string, unknown> = { resourceId: node.resourceId, translatableContent: content };
        locales.forEach((locale, index) => {
          // A row per translatable key, `value: null` where the locale has
          // nothing - plus a row for a key the primary no longer carries (a
          // CLEARED field still has its old translation).
          const keys = [...new Set([...content.map((entry) => entry.key), ...Object.keys(node.translated?.[locale] ?? {})])];
          out[`l${index}`] = keys.map((key) => {
            const held = node.translated?.[locale]?.[key];
            return { key, value: held ? held.value : null, outdated: held ? held.outdated : false };
          });
        });
        return { node: out };
      });
      return {
        json: async () => ({ data: { translatableResources: { edges, pageInfo: { hasNextPage: false, endCursor: null } } } }),
      } as unknown as Response;
    },
  };
  return { gateway: gateway as never, queries };
}

/** One surface, one type, a resolver that places every node. */
function testSurface(over: Partial<ValueNodeTarget> = {}, handovers = 25): ValueSurface {
  return {
    id: "test",
    types: [{ shopify: "METAOBJECT", handovers }],
    async prepare() {
      return {
        async resolve(_type, nodes) {
          return new Map(
            nodes.map((node) => [
              node.resourceId,
              { resourceType: "Metaobject", taskResourceType: "metaobject", context: "metaobject field values", ...over },
            ]),
          );
        },
      };
    },
  };
}

const reconcileFn = () => vi.fn<ReconcileFn>(async () => ({ removed: 0, retranslating: 0 }));

function baselineOf(resourceId: string, digests: Record<string, string>) {
  return { resourceId, digests };
}

const base = {
  shop: SHOP,
  foreignLocales: ["de", "fr"],
  primaryLocale: "en",
};

beforeEach(() => {
  clearValueHandoverMemory();
  for (const table of [db.primaryDigestBaseline, db.metaobjectDefinition, db.metaobject, db.themeContent, db.themeTranslation]) {
    for (const fn of Object.values(table)) (fn as ReturnType<typeof vi.fn>).mockClear();
  }
  db.primaryDigestBaseline.findMany.mockResolvedValue([]);
  db.metaobjectDefinition.findMany.mockResolvedValue([]);
  db.metaobject.findMany.mockResolvedValue([]);
  db.themeContent.findMany.mockResolvedValue([]);
});

afterEach(() => {
  delete process.env.TRANSLATION_DRIFT_VALUE_SURFACES_DISABLED;
});

describe("scanValueSurfaces - the engine", () => {
  it("does nothing at all on a single-language shop", async () => {
    const { gateway, queries } = fakeGateway({});
    const reconcile = reconcileFn();

    const result = await scanValueSurfaces({ ...base, gateway, foreignLocales: [], reconcile, surfaces: [testSurface()] });

    expect(result.handed).toBe(0);
    expect(queries).toEqual([]);
    expect(reconcile).not.toHaveBeenCalled();
  });

  it("RULE ONE: a first sweep only writes baselines (under every key) and hands nothing over", async () => {
    const { gateway } = fakeGateway({
      METAOBJECT: [{ resourceId: "gid://shopify/Metaobject/1", content: [{ key: KEY, value: "Hello", digest: NEW }, { key: "caption", value: "Hi", digest: NEW }] }],
    });
    const reconcile = reconcileFn();

    const result = await scanValueSurfaces({ ...base, gateway, reconcile, surfaces: [testSurface()] });

    expect(result.handed).toBe(0);
    expect(reconcile).not.toHaveBeenCalled();
    const created = (db.primaryDigestBaseline.createMany.mock.calls[0] as any[])[0];
    expect(created.skipDuplicates).toBe(true);
    expect(created.data).toEqual([
      { shop: SHOP, resourceId: "gid://shopify/Metaobject/1", resourceType: "Metaobject", digests: { [KEY]: NEW, caption: NEW } },
    ]);
  });

  it("a baseline that already says NEW costs nothing: no handover, no write", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([baselineOf("gid://shopify/Metaobject/1", { [KEY]: NEW })]);
    const { gateway } = fakeGateway({
      METAOBJECT: [{ resourceId: "gid://shopify/Metaobject/1", translated: { de: { [KEY]: { value: "Hallo", outdated: true } } } }],
    });
    const reconcile = reconcileFn();

    await scanValueSurfaces({ ...base, gateway, reconcile, surfaces: [testSurface()] });

    expect(reconcile).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.createMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });

  it("OUTDATED + a moved baseline hands the resource over with the surface's own target", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([baselineOf("gid://shopify/Metaobject/1", { [KEY]: OLD })]);
    const { gateway } = fakeGateway({
      METAOBJECT: [
        {
          resourceId: "gid://shopify/Metaobject/1",
          translated: {
            de: { [KEY]: { value: "Hallo", outdated: true } },
            fr: { [KEY]: { value: "Salut", outdated: true } },
          },
        },
      ],
    });
    const reconcile = reconcileFn();
    const mirror = { existing: vi.fn(), remove: vi.fn(), marketRows: vi.fn(), removeMarket: vi.fn(), write: vi.fn() };

    const result = await scanValueSurfaces({
      ...base,
      gateway,
      reconcile,
      surfaces: [testSurface({ mirror: mirror as never, resourceTitle: "Sizes", declinedKeys: new Set(["caption"]) })],
    });

    expect(result.handed).toBe(1);
    const params = reconcile.mock.calls[0][0] as ReconcileParams;
    expect(params).toMatchObject({
      shop: SHOP,
      resourceId: "gid://shopify/Metaobject/1",
      resourceType: "Metaobject",
      taskResourceType: "metaobject",
      resourceTitle: "Sizes",
      valueBaseline: true,
      foreignLocales: ["de", "fr"],
      previousPrimaryDigests: { [KEY]: OLD },
      translateAs: { kind: "values", context: "metaobject field values", sourceLocale: "en" },
    });
    expect(params.mirror).toBe(mirror);
    expect([...(params.declinedKeys ?? [])]).toEqual(["caption"]);
    expect(params.translations.map((row) => `${row.locale}:${row.key}:${row.outdated}`).sort()).toEqual([
      `de:${KEY}:true`,
      `fr:${KEY}:true`,
    ]);
    // The reconciliation writes this resource's baseline itself, after deciding.
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });

  it("a translation that is CURRENT (not outdated) in every language is left alone, and the baseline advances", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([baselineOf("gid://shopify/Metaobject/1", { [KEY]: OLD })]);
    const { gateway } = fakeGateway({
      METAOBJECT: [
        {
          resourceId: "gid://shopify/Metaobject/1",
          translated: {
            de: { [KEY]: { value: "Hallo", outdated: false } },
            fr: { [KEY]: { value: "Salut", outdated: false } },
          },
        },
      ],
    });
    const reconcile = reconcileFn();

    const result = await scanValueSurfaces({ ...base, gateway, reconcile, surfaces: [testSurface()] });

    expect(result.handed).toBe(0);
    expect(reconcile).not.toHaveBeenCalled();
    expect((db.primaryDigestBaseline.updateMany.mock.calls[0] as any[])[0]).toMatchObject({
      where: { shop: SHOP, resourceId: "gid://shopify/Metaobject/1" },
      data: { digests: { [KEY]: NEW } },
    });
  });

  it("an EMPTY language is filled: the moved baseline alone hands the resource over", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([baselineOf("gid://shopify/Metaobject/1", { [KEY]: OLD })]);
    const { gateway } = fakeGateway({
      METAOBJECT: [{ resourceId: "gid://shopify/Metaobject/1", translated: { de: { [KEY]: { value: "Hallo", outdated: false } } } }],
    });
    const reconcile = reconcileFn();

    const result = await scanValueSurfaces({ ...base, gateway, reconcile, surfaces: [testSurface()] });

    expect(result.handed).toBe(1);
  });

  it("a key with no stored digest is no evidence, even when another key has one", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([baselineOf("gid://shopify/Metaobject/1", { other: OLD })]);
    const { gateway } = fakeGateway({ METAOBJECT: [{ resourceId: "gid://shopify/Metaobject/1" }] });
    const reconcile = reconcileFn();

    await scanValueSurfaces({ ...base, gateway, reconcile, surfaces: [testSurface()] });

    expect(reconcile).not.toHaveBeenCalled();
    // The new key is recorded; the other one is kept.
    expect((db.primaryDigestBaseline.updateMany.mock.calls[0] as any[])[0].data.digests).toEqual({ other: OLD, [KEY]: NEW });
  });

  it("a baseline-only sweep (a shop nobody was sweeping) records and replays nothing", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([baselineOf("gid://shopify/Metaobject/1", { [KEY]: OLD })]);
    const { gateway } = fakeGateway({ METAOBJECT: [{ resourceId: "gid://shopify/Metaobject/1" }] });
    const reconcile = reconcileFn();

    const result = await scanValueSurfaces({ ...base, gateway, reconcile, baselineOnly: true, surfaces: [testSurface()] });

    expect(result.handed).toBe(0);
    expect(reconcile).not.toHaveBeenCalled();
    expect((db.primaryDigestBaseline.updateMany.mock.calls[0] as any[])[0].data.digests).toEqual({ [KEY]: NEW });
  });

  it("an empty translatableContent is no evidence: skipped, no baseline written from it", async () => {
    const { gateway } = fakeGateway({ METAOBJECT: [{ resourceId: "gid://shopify/Metaobject/1", content: [] }] });
    const reconcile = reconcileFn();

    await scanValueSurfaces({ ...base, gateway, reconcile, surfaces: [testSurface()] });

    expect(reconcile).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.createMany).not.toHaveBeenCalled();
  });

  it("a field CLEARED on Shopify (listed with value \"\" and the digest of the empty string, MEASURED 2026-11-30) is a removal, never a fill: the baseline is not advanced to it and the empty text is handed over as empty", async () => {
    const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    db.primaryDigestBaseline.findMany.mockResolvedValue([baselineOf("gid://shopify/Metaobject/1", { [KEY]: OLD })]);
    const { gateway } = fakeGateway({
      METAOBJECT: [
        {
          resourceId: "gid://shopify/Metaobject/1",
          content: [{ key: KEY, value: "", digest: EMPTY_SHA }],
          translated: { de: { [KEY]: { value: "Hallo", outdated: false } } },
        },
      ],
    });
    const reconcile = reconcileFn();

    await scanValueSurfaces({ ...base, gateway, reconcile, surfaces: [testSurface()] });

    // The empty text is never a baseline: the overlay keeps the digest of the last real text.
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
    for (const call of reconcile.mock.calls as any[]) {
      const primary = call[0].primaryContent as Record<string, { value: string }>;
      expect(primary[KEY].value).toBe("");
    }
    // Nothing is filled into the language that holds nothing (fr).
    expect(
      (reconcile.mock.calls as any[]).flatMap((call) => call[0].translations).filter((row: any) => row.locale === "fr" && row.value),
    ).toEqual([]);
  });

  it("keys a surface ignores never reach the baseline or the repair", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([
      baselineOf("gid://shopify/Metaobject/1", { [KEY]: NEW, link: OLD }),
    ]);
    const { gateway } = fakeGateway({
      METAOBJECT: [
        {
          resourceId: "gid://shopify/Metaobject/1",
          content: [
            { key: KEY, value: "Hello", digest: NEW },
            { key: "link", value: "https://example.com/x", digest: NEW },
          ],
          translated: { de: { link: { value: "https://example.com/de/x", outdated: true } } },
        },
      ],
    });
    const reconcile = reconcileFn();

    await scanValueSurfaces({
      ...base,
      gateway,
      reconcile,
      surfaces: [testSurface({ ignoreKey: (_key, value) => looksLikeLinkValue(value) })],
    });

    // `link` moved and its translation is outdated - but it is ignored, so the
    // resource is not a candidate for it, and no translation of it is read.
    expect(reconcile).not.toHaveBeenCalled();
  });

  it("a theme update moving MANY keys is handed over in slices: the rest is held, not advanced", async () => {
    const total = MAX_KEYS_PER_HANDOVER + 15;
    const keys = Array.from({ length: total }, (_, i) => `k${String(i).padStart(3, "0")}`);
    db.primaryDigestBaseline.findMany.mockResolvedValue([
      baselineOf("gid://shopify/Metaobject/1", Object.fromEntries(keys.map((key) => [key, OLD]))),
    ]);
    const { gateway } = fakeGateway({
      METAOBJECT: [
        {
          resourceId: "gid://shopify/Metaobject/1",
          content: keys.map((key) => ({ key, value: `text ${key}`, digest: NEW })),
          translated: Object.fromEntries(
            ["de", "fr"].map((locale) => [locale, Object.fromEntries(keys.map((key) => [key, { value: "x", outdated: true }]))]),
          ),
        },
      ],
    });
    const reconcile = reconcileFn();

    await scanValueSurfaces({ ...base, gateway, reconcile, surfaces: [testSurface()] });

    const params = reconcile.mock.calls[0][0] as ReconcileParams;
    // The first MAX keys (sorted) go; the 15 beyond are neither in the content
    // nor in the rows, so the reconciliation's baseline overlay never advances them.
    expect(Object.keys(params.primaryContent)).toEqual(keys.slice(0, MAX_KEYS_PER_HANDOVER));
    expect(new Set(params.translations.map((row) => row.key)).size).toBe(MAX_KEYS_PER_HANDOVER);
    expect(params.previousPrimaryDigests).toMatchObject({ [keys[total - 1]]: OLD });
  });

  it("a resource at or under the key cap is handed over whole", async () => {
    const keys = Array.from({ length: MAX_KEYS_PER_HANDOVER }, (_, i) => `k${i}`);
    db.primaryDigestBaseline.findMany.mockResolvedValue([
      baselineOf("gid://shopify/Metaobject/1", Object.fromEntries(keys.map((key) => [key, OLD]))),
    ]);
    const { gateway } = fakeGateway({
      METAOBJECT: [
        {
          resourceId: "gid://shopify/Metaobject/1",
          content: keys.map((key) => ({ key, value: key, digest: NEW })),
          translated: { de: Object.fromEntries(keys.map((key) => [key, { value: "x", outdated: true }])) },
        },
      ],
    });
    const reconcile = reconcileFn();

    await scanValueSurfaces({ ...base, gateway, reconcile, surfaces: [testSurface()] });

    expect(Object.keys((reconcile.mock.calls[0][0] as ReconcileParams).primaryContent)).toHaveLength(MAX_KEYS_PER_HANDOVER);
  });

  describe("a resource that keeps failing", () => {
    const id = "gid://shopify/Metaobject/1";
    const gatewayFor = (digest: string) =>
      fakeGateway({
        METAOBJECT: [
          {
            resourceId: id,
            content: [{ key: KEY, value: "Hello", digest }],
            translated: { de: { [KEY]: { value: "Hallo", outdated: true } } },
          },
        ],
      }).gateway;

    it("is handed over MAX_SAME_SIGNATURE_HANDOVERS nights in a row, then no more until its entries change", async () => {
      db.primaryDigestBaseline.findMany.mockResolvedValue([baselineOf(id, { [KEY]: OLD })]);
      const reconcile = reconcileFn();
      for (let night = 0; night < MAX_SAME_SIGNATURE_HANDOVERS + 2; night++) {
        await scanValueSurfaces({ ...base, gateway: gatewayFor(NEW), reconcile, surfaces: [testSurface()] });
      }
      // The same stale entries came back every night (the run failed and gave
      // its claim back): after the third attempt it is left alone.
      expect(reconcile).toHaveBeenCalledTimes(MAX_SAME_SIGNATURE_HANDOVERS);

      // The text moved again: a new signature, so it is handed over again.
      await scanValueSurfaces({ ...base, gateway: gatewayFor("digest-newer"), reconcile, surfaces: [testSurface()] });
      expect(reconcile).toHaveBeenCalledTimes(MAX_SAME_SIGNATURE_HANDOVERS + 1);
    });

    it("a managed stand-down is not a failed night", async () => {
      db.primaryDigestBaseline.findMany.mockResolvedValue([baselineOf(id, { [KEY]: OLD })]);
      const reconcile = vi.fn<ReconcileFn>(async () => ({
        removed: 0,
        retranslating: 0,
        startFailed: true,
        managedStandDown: "budgetExceeded" as never,
      }));
      for (let night = 0; night < MAX_SAME_SIGNATURE_HANDOVERS + 2; night++) {
        await scanValueSurfaces({ ...base, gateway: gatewayFor(NEW), reconcile, surfaces: [testSurface()] });
        // The next night is a new sweep: the stand-down is shop-wide per sweep.
      }
      // Night one hands it over (and learns of the refusal); later nights skip
      // translating candidates only when the CALLER passes the stand-down, so
      // here every night hands it over again - never given up.
      expect(reconcile.mock.calls.length).toBe(MAX_SAME_SIGNATURE_HANDOVERS + 2);
    });
  });

  it("the keys left out by the cap come FIRST the next night - key 61 is not starved", async () => {
    const total = MAX_KEYS_PER_HANDOVER + 10;
    const keys = Array.from({ length: total }, (_, i) => `k${String(i).padStart(3, "0")}`);
    db.primaryDigestBaseline.findMany.mockResolvedValue([
      baselineOf("gid://shopify/Metaobject/1", Object.fromEntries(keys.map((key) => [key, OLD]))),
    ]);
    const { gateway } = fakeGateway({
      METAOBJECT: [
        {
          resourceId: "gid://shopify/Metaobject/1",
          content: keys.map((key) => ({ key, value: key, digest: NEW })),
          translated: { de: Object.fromEntries(keys.map((key) => [key, { value: "x", outdated: true }])) },
        },
      ],
    });
    const reconcile = reconcileFn();

    // The first 60 keep failing (the baseline row never moves in this test).
    await scanValueSurfaces({ ...base, gateway, reconcile, surfaces: [testSurface()] });
    await scanValueSurfaces({ ...base, gateway, reconcile, surfaces: [testSurface()] });

    const first = Object.keys((reconcile.mock.calls[0][0] as ReconcileParams).primaryContent);
    const second = Object.keys((reconcile.mock.calls[1][0] as ReconcileParams).primaryContent);
    expect(first).toEqual(keys.slice(0, MAX_KEYS_PER_HANDOVER));
    for (const key of keys.slice(MAX_KEYS_PER_HANDOVER)) expect(second).toContain(key);
    expect(second).toHaveLength(MAX_KEYS_PER_HANDOVER);
  });

  describe("the handover cap", () => {
    const ids = [1, 2, 3, 4, 5].map((n) => `gid://shopify/Metaobject/${n}`);
    const moved = () => {
      db.primaryDigestBaseline.findMany.mockResolvedValue(ids.map((id) => baselineOf(id, { [KEY]: OLD })));
      return fakeGateway({
        METAOBJECT: ids.map((id) => ({
          resourceId: id,
          translated: { de: { [KEY]: { value: "Hallo", outdated: true } }, fr: { [KEY]: { value: "Salut", outdated: true } } },
        })),
      });
    };

    it("hands over at most the type's cap per sweep", async () => {
      const { gateway } = moved();
      const reconcile = reconcileFn();

      const result = await scanValueSurfaces({ ...base, gateway, reconcile, surfaces: [testSurface({}, 2)] });

      expect(result.handed).toBe(2);
      expect(reconcile).toHaveBeenCalledTimes(2);
    });

    it("ROTATES: a resource handed over (and left standing) goes behind the ones not yet looked at", async () => {
      const { gateway } = moved();
      const first = reconcileFn();
      await scanValueSurfaces({ ...base, gateway, reconcile: first, surfaces: [testSurface({}, 2)] });
      const second = reconcileFn();

      await scanValueSurfaces({ ...base, gateway, reconcile: second, surfaces: [testSurface({}, 2)] });

      const firstIds = first.mock.calls.map((call) => call[0].resourceId);
      const secondIds = second.mock.calls.map((call) => call[0].resourceId);
      expect(firstIds).toEqual([ids[0], ids[1]]);
      expect(secondIds).toEqual([ids[2], ids[3]]);
    });
  });

  it("a MANAGED stand-down stops the translating resources, never one that needs only removals", async () => {
    // r1 needs a translation; r2 is CLEARED (key gone from translatableContent) with an outdated row: a removal.
    db.primaryDigestBaseline.findMany.mockResolvedValue([
      baselineOf("gid://shopify/Metaobject/1", { [KEY]: OLD }),
      baselineOf("gid://shopify/Metaobject/2", { [KEY]: NEW, gone: OLD }),
      baselineOf("gid://shopify/Metaobject/3", { [KEY]: OLD }),
    ]);
    const { gateway } = fakeGateway({
      METAOBJECT: [
        { resourceId: "gid://shopify/Metaobject/1", translated: { de: { [KEY]: { value: "Hallo", outdated: true } } } },
        {
          resourceId: "gid://shopify/Metaobject/2",
          content: [{ key: KEY, value: "Hello", digest: NEW }],
          translated: { de: { gone: { value: "weg", outdated: true } } },
        },
        { resourceId: "gid://shopify/Metaobject/3", translated: { de: { [KEY]: { value: "Hallo", outdated: true } } } },
      ],
    });
    const reconcile = vi.fn<ReconcileFn>(async (params) =>
      params.resourceId.endsWith("/1")
        ? { removed: 0, retranslating: 0, startFailed: true, managedStandDown: "budgetExceeded" as never }
        : { removed: 0, retranslating: 0 },
    );

    const result = await scanValueSurfaces({ ...base, gateway, reconcile, surfaces: [testSurface({}, 5)] });

    expect(result.managedStandDown).toBe(true);
    const handed = reconcile.mock.calls.map((call) => call[0].resourceId);
    // r1 (refused); r2 needs only a REMOVAL (its `gone` key was cleared), which
    // involves no AI call and is never refused; r3 would translate and is left
    // exactly as it is, baseline included.
    expect(handed).toEqual(["gid://shopify/Metaobject/1", "gid://shopify/Metaobject/2"]);
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });

  it("a stand-down the CALLER already saw stops translating from the first resource on", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([baselineOf("gid://shopify/Metaobject/1", { [KEY]: OLD })]);
    const { gateway } = fakeGateway({
      METAOBJECT: [{ resourceId: "gid://shopify/Metaobject/1", translated: { de: { [KEY]: { value: "Hallo", outdated: true } } } }],
    });
    const reconcile = reconcileFn();

    await scanValueSurfaces({ ...base, gateway, reconcile, standDown: true, surfaces: [testSurface()] });

    expect(reconcile).not.toHaveBeenCalled();
    // ...and its baseline was NOT advanced either: it is first in line when the budget returns.
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });

  it("a resource the surface cannot place is skipped, not repaired", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([baselineOf("gid://shopify/Metaobject/1", { [KEY]: OLD })]);
    const { gateway } = fakeGateway({ METAOBJECT: [{ resourceId: "gid://shopify/Metaobject/1" }] });
    const reconcile = reconcileFn();
    const none: ValueSurface = {
      id: "test",
      types: [{ shopify: "METAOBJECT", handovers: 5 }],
      prepare: async () => ({ resolve: async () => new Map() }),
    };

    const result = await scanValueSurfaces({ ...base, gateway, reconcile, surfaces: [none] });

    expect(result.handed).toBe(0);
    expect(reconcile).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });

  describe("nothing is reported as silence that was not established", () => {
    it("a failed query fails ITS type and the others still run", async () => {
      const { gateway } = fakeGateway({ METAOBJECT: new Error("Throttled"), LINK: [{ resourceId: "gid://shopify/Link/1" }] });
      const surfaces: ValueSurface[] = [
        testSurface(),
        { ...testSurface({ resourceType: "Link", taskResourceType: "menu" }), id: "menu2", types: [{ shopify: "LINK", handovers: 5 }] },
      ];

      const result = await scanValueSurfaces({ ...base, gateway, reconcile: reconcileFn(), surfaces });

      expect(result.failedTypes).toEqual(["METAOBJECT"]);
      expect(result.queriedTypes).toEqual(["METAOBJECT", "LINK"]);
      expect(db.primaryDigestBaseline.createMany).toHaveBeenCalledTimes(1);
    });

    it("an answer with no connection at all is a failure, not an empty catalogue", async () => {
      const { gateway } = fakeGateway({ METAOBJECT: "noConnection" });

      const result = await scanValueSurfaces({ ...base, gateway, reconcile: reconcileFn(), surfaces: [testSurface()] });

      expect(result.failedTypes).toEqual(["METAOBJECT"]);
    });

    it("a failed baseline read fails the type and writes no baseline over what it could not see", async () => {
      db.primaryDigestBaseline.findMany.mockRejectedValue(new Error("db down"));
      const { gateway } = fakeGateway({ METAOBJECT: [{ resourceId: "gid://shopify/Metaobject/1" }] });
      const reconcile = reconcileFn();

      const result = await scanValueSurfaces({ ...base, gateway, reconcile, surfaces: [testSurface()] });

      expect(result.failedTypes).toEqual(["METAOBJECT"]);
      expect(reconcile).not.toHaveBeenCalled();
      expect(db.primaryDigestBaseline.createMany).not.toHaveBeenCalled();
      expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
    });

    it("a surface that cannot even be prepared reports all its types", async () => {
      const broken: ValueSurface = {
        id: "broken",
        types: [{ shopify: "A", handovers: 1 }, { shopify: "B", handovers: 1 }],
        prepare: async () => {
          throw new Error("no definitions");
        },
      };
      const { gateway, queries } = fakeGateway({});

      const result = await scanValueSurfaces({ ...base, gateway, reconcile: reconcileFn(), surfaces: [broken] });

      expect(result.failedTypes).toEqual(["A", "B"]);
      expect(queries).toEqual([]);
    });

    it("reports a paging ceiling instead of reading the unseen rest as unchanged", async () => {
      // A gateway that always claims another page.
      let calls = 0;
      const gateway = {
        graphql: async () => {
          calls++;
          return {
            json: async () => ({
              data: { translatableResources: { edges: [], pageInfo: { hasNextPage: true, endCursor: `c${calls}` } } },
            }),
          } as unknown as Response;
        },
      } as never;

      const result = await scanValueSurfaces({ ...base, gateway, reconcile: reconcileFn(), surfaces: [testSurface()] });

      expect(result.truncatedTypes).toEqual(["METAOBJECT"]);
      expect(calls).toBe(20);
    });
  });

  it("the TRANSLATION_DRIFT_VALUE_SURFACES_DISABLED switch skips a surface without a redeploy", async () => {
    process.env.TRANSLATION_DRIFT_VALUE_SURFACES_DISABLED = "test, other";
    const { gateway, queries } = fakeGateway({ METAOBJECT: [{ resourceId: "gid://shopify/Metaobject/1" }] });

    await scanValueSurfaces({ ...base, gateway, reconcile: reconcileFn(), surfaces: [testSurface()] });

    expect(queries).toEqual([]);
  });
});

describe("the cost of one page", () => {
  it("stays under Shopify's 1000-point ceiling for every locale count, and shrinks with it", () => {
    for (let locales = 1; locales <= 40; locales++) {
      expect(valueSweepPageCost(locales), `${locales} locales`).toBeLessThan(1000);
    }
    expect(valueSweepPageSize(1)).toBe(100);
    expect(valueSweepPageSize(5)).toBe(20);
    expect(valueSweepPageSize(40)).toBe(10);
  });

  it("asks for exactly that many nodes, with one alias per locale", async () => {
    const { gateway, queries } = fakeGateway({ METAOBJECT: [] });

    await scanValueSurfaces({
      ...base,
      gateway,
      foreignLocales: ["de", "fr", "it", "es", "nl"],
      reconcile: reconcileFn(),
      surfaces: [testSurface()],
    });

    expect(queries[0].variables.first).toBe(20);
    expect((queries[0].query.match(/translations\(locale:/g) ?? []).length).toBe(5);
  });
});

describe("looksLikeLinkValue", () => {
  it.each(["https://example.com/a", "//cdn.example.com/x", "/collections/all", "mailto:a@b.c", "tel:+4112345", "shopify://pages/1"])(
    "%s is a link, never text",
    (value) => expect(looksLikeLinkValue(value)).toBe(true),
  );
  it.each(["Free shipping", "Over 50 / 100 items", "Visit https://example.com for more", ""])("%s is text", (value) =>
    expect(looksLikeLinkValue(value)).toBe(false),
  );
});

describe("the surfaces", () => {
  const node = (resourceId: string, keys: string[] = [KEY]) => ({
    resourceId,
    translatableContent: keys.map((key) => ({ key, value: "v", digest: NEW })),
  });

  describe("metaobject", () => {
    it("declines the fields the single-line prompt would corrupt, and keeps the bare key in the mirror", async () => {
      db.metaobjectDefinition.findMany.mockResolvedValue([
        {
          type: "size_guide",
          translatableCapability: null,
          fieldDefinitions: [
            { key: "label", type: { name: "single_line_text_field" } },
            { key: "body", type: { name: "multi_line_text_field" } },
            { key: "refs", type: { name: "list.product_reference" } },
          ],
        },
      ]);
      db.metaobject.findMany.mockResolvedValue([
        { id: "gid://shopify/Metaobject/1", type: "size_guide", displayName: "Sizes", fields: [] },
      ]);
      const resolver = await METAOBJECT_SURFACE.prepare({ shop: SHOP, primaryLocale: "en" });

      const targets = await resolver.resolve("METAOBJECT", [node("gid://shopify/Metaobject/1", ["label", "body", "refs", "unknown_field"])]);

      const target = targets.get("gid://shopify/Metaobject/1")!;
      expect(target).toMatchObject({ resourceType: "Metaobject", taskResourceType: "metaobject", resourceTitle: "Sizes" });
      // An unknown field type is declined too: guessing "text" corrupts a list.
      expect([...target.declinedKeys!].sort()).toEqual(["body", "refs", "unknown_field"]);
      expect(target.ignoreKey?.("label", "https://example.com")).toBe(true);
      expect(target.ignoreKey?.("label", "Hello")).toBe(false);
      await target.mirror!.write({ resourceId: "gid://shopify/Metaobject/1", resourceType: "Metaobject" }, "de", "label", "Hallo", "d");
      expect((db.metaobjectTranslation.upsert.mock.calls[0] as any[])[0].create).toMatchObject({
        metaobjectId: "gid://shopify/Metaobject/1",
        type: "size_guide",
        key: "label",
        value: "Hallo",
      });
    });

    it("falls back to the entry's own field type when the definition is not cached", async () => {
      db.metaobject.findMany.mockResolvedValue([
        { id: "gid://shopify/Metaobject/1", type: "t", displayName: "", fields: [{ key: "label", type: "single_line_text_field" }] },
      ]);
      const resolver = await METAOBJECT_SURFACE.prepare({ shop: SHOP, primaryLocale: "en" });

      const target = (await resolver.resolve("METAOBJECT", [node("gid://shopify/Metaobject/1")])).get("gid://shopify/Metaobject/1")!;

      expect(target.declinedKeys!.size).toBe(0);
    });

    it("skips a type whose Translations capability is KNOWN off, and an entry the cache does not know", async () => {
      db.metaobjectDefinition.findMany.mockResolvedValue([
        { type: "off", translatableCapability: false, fieldDefinitions: [] },
        { type: "unknown_state", translatableCapability: null, fieldDefinitions: [] },
      ]);
      db.metaobject.findMany.mockResolvedValue([
        { id: "gid://shopify/Metaobject/1", type: "off", displayName: "", fields: [] },
        { id: "gid://shopify/Metaobject/2", type: "unknown_state", displayName: "", fields: [] },
      ]);
      const resolver = await METAOBJECT_SURFACE.prepare({ shop: SHOP, primaryLocale: "en" });

      const targets = await resolver.resolve("METAOBJECT", [
        node("gid://shopify/Metaobject/1"),
        node("gid://shopify/Metaobject/2"),
        node("gid://shopify/Metaobject/3"),
      ]);

      // null is UNKNOWN and never read as "does not translate".
      expect([...targets.keys()]).toEqual(["gid://shopify/Metaobject/2"]);
    });
  });

  describe("menu", () => {
    it("addresses the link by its own GID, key title only, with the link's title for the Task row", async () => {
      const resolver = await MENU_SURFACE.prepare({ shop: SHOP, primaryLocale: "en" });
      const link = { resourceId: "gid://shopify/Link/7", translatableContent: [{ key: "title", value: "Shop", digest: NEW }] };

      const target = (await resolver.resolve("LINK", [link])).get("gid://shopify/Link/7")!;

      expect(target).toMatchObject({ resourceType: "Link", taskResourceType: "menu", resourceTitle: "Shop" });
      // The ContentTranslation default mirror: what the menu editor reads.
      expect(target.mirror).toBeUndefined();
      expect(target.ignoreKey?.("title", "x")).toBe(false);
      expect(target.ignoreKey?.("url", "x")).toBe(true);
    });
  });

  describe("theme", () => {
    const THEME = "gid://shopify/OnlineStoreTheme/9";
    const resourceId = `gid://shopify/OnlineStoreThemeJsonTemplate/index?theme_id=9`;

    it("maps every key to the group the editor reads it by, and refuses what must stay untouched", async () => {
      db.themeContent.findMany.mockResolvedValue([
        { resourceId, groupId: "index", groupName: "Index Page", themeId: THEME, translatableContent: [{ key: "section.index.hero.heading" }] },
        { resourceId, groupId: "misc_other", groupName: "Other", themeId: THEME, translatableContent: [{ key: "other.key" }] },
      ]);
      const resolver = await THEME_SURFACE.prepare({ shop: SHOP, primaryLocale: "en" });

      const target = (await resolver.resolve("ONLINE_STORE_THEME_JSON_TEMPLATE", [node(resourceId)])).get(resourceId)!;

      expect(target).toMatchObject({ resourceType: "OnlineStoreTheme", taskResourceType: "templates", resourceTitle: "Index Page" });
      // Text: swept. An image or video choice is a per-language replacement the
      // merchant picked; a link is not text; Shopify's own system strings are
      // not ours; a key the cache does not know cannot be mirrored.
      expect(target.ignoreKey?.("section.index.hero.heading", "Welcome")).toBe(false);
      expect(target.ignoreKey?.("section.index.hero.heading", "shopify://shop_images/hero.jpg")).toBe(true);
      expect(target.ignoreKey?.("section.index.hero.heading", "https://youtu.be/abc12345678")).toBe(true);
      expect(target.ignoreKey?.("section.index.hero.heading", "/collections/all")).toBe(true);
      expect(target.ignoreKey?.("shopify.checkout.title", "Checkout")).toBe(true);
      expect(target.ignoreKey?.("section.index.new.key", "Text")).toBe(true);

      // The mirror writes under the key's OWN group.
      await target.mirror!.write({ resourceId, resourceType: "OnlineStoreTheme" }, "de", "other.key", "Anderes", "d");
      expect((db.themeTranslation.upsert.mock.calls[0] as any[])[0].create).toMatchObject({
        groupId: "misc_other",
        domain: "theme",
        key: "other.key",
        themeId: THEME,
        marketId: "",
      });
      await expect(
        target.mirror!.write({ resourceId, resourceType: "OnlineStoreTheme" }, "de", "unmapped", "x", "d"),
      ).rejects.toThrow(/No theme group/);
    });

    it("skips a resource of ANOTHER theme and one the cache never saw", async () => {
      db.themeContent.findMany.mockResolvedValue([
        { resourceId, groupId: "index", groupName: "Index", themeId: "gid://shopify/OnlineStoreTheme/1", translatableContent: [{ key: "k" }] },
      ]);
      const resolver = await THEME_SURFACE.prepare({ shop: SHOP, primaryLocale: "en" });

      const targets = await resolver.resolve("ONLINE_STORE_THEME_JSON_TEMPLATE", [node(resourceId), node("gid://x/Other/1?theme_id=9")]);

      expect(targets.size).toBe(0);
    });

    it("sweeps the five published-theme types and no app embed", () => {
      expect(THEME_SURFACE.types.map((type) => type.shopify)).toEqual([
        "ONLINE_STORE_THEME_JSON_TEMPLATE",
        "ONLINE_STORE_THEME_SECTION_GROUP",
        "ONLINE_STORE_THEME_SETTINGS_CATEGORY",
        "ONLINE_STORE_THEME_SETTINGS_DATA_SECTIONS",
        "ONLINE_STORE_THEME_LOCALE_CONTENT",
      ]);
    });

    it("removes a translation by resource, key and locale - never by group", async () => {
      db.themeContent.findMany.mockResolvedValue([
        { resourceId, groupId: "index", groupName: "Index", themeId: THEME, translatableContent: [{ key: "k" }] },
      ]);
      const resolver = await THEME_SURFACE.prepare({ shop: SHOP, primaryLocale: "en" });
      const target = (await resolver.resolve("ONLINE_STORE_THEME_JSON_TEMPLATE", [node(resourceId)])).get(resourceId)!;

      await target.mirror!.remove({ resourceId, resourceType: "OnlineStoreTheme" }, "de", ["k"]);

      expect((db.themeTranslation.deleteMany.mock.calls[0] as any[])[0].where).toEqual({
        shop: SHOP,
        domain: "theme",
        marketId: "",
        resourceId,
        locale: "de",
        key: { in: ["k"] },
      });
    });
  });

  describe("filter and shop metadata", () => {
    it("use the flat rubric's own group, and never hand the shop NAME to the AI", async () => {
      db.themeContent.findMany.mockResolvedValue([
        { resourceId: "gid://shopify/Shop/1", groupId: "shop_metadata_1", groupName: "Shop", themeId: "", translatableContent: [] },
      ]);
      const resolver = await SHOP_SURFACE.prepare({ shop: SHOP, primaryLocale: "en" });

      const target = (await resolver.resolve("SHOP", [node("gid://shopify/Shop/1", ["name", "meta_description"])])).get("gid://shopify/Shop/1")!;

      // IGNORED, not declined: a hand-written translation of the brand name is
      // never deleted by a sweep either.
      expect(target.declinedKeys).toBeUndefined();
      expect(target.ignoreKey?.("name", "Acme")).toBe(true);
      expect(target.ignoreKey?.("meta_description", "Acme sells things")).toBe(false);
      expect(target.resourceType).toBe("Shop");
      expect((db.themeContent.findMany.mock.calls[0] as any[])[0].where.domain).toBe("online_store_extras");
      await target.mirror!.write({ resourceId: "gid://shopify/Shop/1", resourceType: "Shop" }, "de", "meta_description", "Beschreibung", "d");
      expect((db.themeTranslation.upsert.mock.calls[0] as any[])[0].create).toMatchObject({
        groupId: "shop_metadata_1",
        domain: "online_store_extras",
        themeId: "",
      });
    });

    it("a filter has no declined key and is skipped when the cache does not know it", async () => {
      db.themeContent.findMany.mockResolvedValue([
        { resourceId: "gid://shopify/Filter/1", groupId: "filter_1", groupName: "Filter", themeId: "", translatableContent: [] },
      ]);
      const resolver = await FILTER_SURFACE.prepare({ shop: SHOP, primaryLocale: "en" });

      const targets = await resolver.resolve("FILTER", [node("gid://shopify/Filter/1"), node("gid://shopify/Filter/2")]);

      expect([...targets.keys()]).toEqual(["gid://shopify/Filter/1"]);
      expect(targets.get("gid://shopify/Filter/1")!.declinedKeys).toBeUndefined();
    });
  });

  it("the per-type caps are a budget, not a free-for-all: the whole sweep stays small", () => {
    const perNight =
      VALUE_HANDOVERS.metaobject + VALUE_HANDOVERS.menu + 5 * VALUE_HANDOVERS.theme + 2 * VALUE_HANDOVERS.flat;
    expect(perNight).toBeLessThanOrEqual(40);
  });
});

describe("scanTranslationDrift reaches the value surfaces", () => {
  it("sweeps them only with a primary locale, and merges what they report", async () => {
    const queried: string[] = [];
    const gateway = {
      graphql: async (query: string) => {
        queried.push(/resourceType: (\w+)/.exec(query)?.[1] ?? "");
        return {
          json: async () => ({
            data: { translatableResources: { edges: [], pageInfo: { hasNextPage: false, endCursor: null } } },
          }),
        } as unknown as Response;
      },
    } as never;

    await scanTranslationDrift({ gateway, shop: SHOP, foreignLocales: ["de"] });
    expect(queried).toEqual(["PAGE", "ARTICLE", "BLOG", "SHOP_POLICY"]);

    queried.length = 0;
    // baselineOnly: the MEDIA_IMAGE pass (the last one) reads the policy for a
    // handover and answers "failed" without one - covered in its own test file.
    const result = await scanTranslationDrift({
      gateway,
      shop: SHOP,
      foreignLocales: ["de"],
      primaryLocale: "en",
      baselineOnly: true,
    });

    expect(queried).toEqual([
      "PAGE",
      "ARTICLE",
      "BLOG",
      "SHOP_POLICY",
      "METAOBJECT",
      "LINK",
      "ONLINE_STORE_THEME_JSON_TEMPLATE",
      "ONLINE_STORE_THEME_SECTION_GROUP",
      "ONLINE_STORE_THEME_SETTINGS_CATEGORY",
      "ONLINE_STORE_THEME_SETTINGS_DATA_SECTIONS",
      "ONLINE_STORE_THEME_LOCALE_CONTENT",
      "FILTER",
      "SHOP",
      "MEDIA_IMAGE",
    ]);
    expect(result.failedTypes).toEqual([]);
  });
});
