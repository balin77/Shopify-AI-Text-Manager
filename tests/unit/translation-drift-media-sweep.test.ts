/**
 * The drift sweep's MEDIA_IMAGE pass (translation-drift-media-sweep.server.ts):
 * the alt texts of every image, noticed when they changed outside the app and
 * the products/update webhook (Paket 3) did not see it.
 *
 * Two layers are pinned. The sweep's own decisions (rule one, the cursor, the
 * cap, the grouping, the cost) run against a `reconcile` seam. The hand-over
 * itself - the claim, its rollback in every abort path, the collision with a
 * save or a webhook - runs through the REAL `reconcileExternalAltChanges`,
 * which this pass shares with Paket 3 (a library file through `library: true`).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { db, policy, repairs, gate, states } = vi.hoisted(() => {
  const db = {
    productImage: {
      findMany: vi.fn(async (_args?: unknown): Promise<any[]> => []),
    },
    mediaLibraryImage: {
      findMany: vi.fn(async (_args?: unknown): Promise<any[]> => []),
    },
    primaryDigestBaseline: {
      findMany: vi.fn(async (_args?: unknown): Promise<any[]> => []),
      findFirst: vi.fn(async (_args?: unknown): Promise<any> => null),
      upsert: vi.fn(async (_args?: unknown) => ({})),
      createMany: vi.fn(async (_args?: unknown) => ({ count: 1 })),
      updateMany: vi.fn(
        async (_args?: unknown): Promise<{ count: number }> => ({ count: 1 }),
      ),
      deleteMany: vi.fn(async (_args?: unknown) => ({ count: 1 })),
    },
    autoTranslateFillBudget: {
      createMany: vi.fn(async (_args?: unknown) => ({ count: 1 })),
      updateMany: vi.fn(
        async (_args?: unknown): Promise<{ count: number }> => ({ count: 1 }),
      ),
      findUnique: vi.fn(
        async (_args?: unknown): Promise<{ used: number } | null> => null,
      ),
    },
    $queryRaw: vi.fn(async (..._a: unknown[]) => [{ refused: 1 }]),
    autoTranslateRetry: {
      findUnique: vi.fn(async (_args?: unknown): Promise<any> => null),
      upsert: vi.fn(async (_args?: unknown) => ({})),
    },
    task: {
      upsert: vi.fn(async (_args?: unknown) => ({})),
      create: vi.fn(async (_args?: unknown) => ({})),
    },
    aISettings: { findUnique: vi.fn(async () => ({})) },
  };
  const policy = {
    purgeOnPrimaryChange: false,
    purgeUnreconciledSurfaces: false,
    autoTranslateExternalChanges: true,
    autoTranslateHandles: false,
    autoTranslateDailyLimit: null as number | null,
    plan: "max",
  };
  return {
    db,
    policy,
    repairs: [] as Array<{ target: any; entries: any[]; scope: any }>,
    gate: {
      refusal: null as string | null,
      repairThrows: false,
      standDown: false,
    },
    // locale -> mediaId -> what Shopify holds right now
    states: {
      byLocale: {} as Record<
        string,
        Record<string, { value: string; outdated: boolean | null }>
      >,
    },
  };
});

vi.mock("../../app/db.server", () => ({ db, default: db }));
vi.mock("../../app/utils/logger.server", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const policyRead = vi.hoisted(() => ({ failed: false }));
const DEFAULT_POLICY_SENTINEL = vi.hoisted(() => ({ sentinel: true }));
vi.mock(
  "../../app/services/translations/translation-change-policy.server",
  () => ({
    DEFAULT_POLICY: DEFAULT_POLICY_SENTINEL,
    loadTranslationChangePolicy: vi.fn(async () =>
      policyRead.failed ? DEFAULT_POLICY_SENTINEL : policy,
    ),
  }),
);
vi.mock(
  "../../app/services/translations/stale-translation-sync.server",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../app/services/translations/stale-translation-sync.server")
      >();
    return {
      ...actual,
      repairStaleTranslations: vi.fn(
        async (target: any, entries: any[], _policy: unknown, scope: any) => {
          if (gate.repairThrows) throw new Error("boom");
          repairs.push({ target, entries, scope });
          if (gate.standDown)
            return { removed: 0, retranslating: 0, managedStandDown: true };
          return {
            removed: 0,
            retranslating: entries.length,
            taskId: `task-${repairs.length}`,
          };
        },
      ),
      localeStatesOnShopify: vi.fn(
        async (_gw: unknown, ids: string[], locale: string) => {
          const out = new Map<
            string,
            { value: string; outdated: boolean | null }
          >();
          for (const id of ids)
            out.set(
              id,
              states.byLocale[locale]?.[id] ?? { value: "", outdated: null },
            );
          return out;
        },
      ),
      managedRepairRefusal: vi.fn(async () => gate.refusal),
    };
  },
);

import {
  scanMediaImages,
  clearMediaHandoverMemory,
  mediaSweepPageCost,
  mediaHandoverCap,
  MEDIA_HANDOVERS_UNLIMITED,
  MEDIA_HANDOVERS_WITH_LIMIT_MAX,
  MEDIA_SWEEP_MAX_PAGES,
  MEDIA_SWEEP_PAGE_SIZE,
} from "../../app/services/translations/translation-drift-media-sweep.server";
import { MAX_SAME_SIGNATURE_HANDOVERS } from "../../app/services/translations/translation-drift-value-surfaces.server";
import { reconcileExternalAltChanges } from "../../app/services/translations/external-alt-sync.server";
import { markTranslationSaved } from "../../app/utils/translation-save-lock.server";
import { altTextSyncShieldId } from "../../app/services/translations/translation-locks.shared";

const SHOP = "s.myshopify.com";
const mid = (n: number) => `gid://shopify/MediaImage/${n}`;
const pid = (n: number) => `gid://shopify/Product/${n}`;
const baseline = (id: string, digest: string) => ({
  resourceId: id,
  digests: { alt: digest },
});

type Node = { id: string; value?: string; digest?: string };

/** A fake Shopify: `pages` are answered by cursor ("c0" is the first, null = start), ByIds by locale. */
function makeGateway(
  pages: Node[][],
  opts: {
    byIds?: (
      locale: string,
      ids: string[],
    ) =>
      | Array<{ id: string; value: string | null; outdated?: boolean }>
      | "fail";
  } = {},
) {
  const calls: Array<{
    kind: "page" | "byIds";
    after?: string | null;
    ids?: string[];
    locale?: string;
  }> = [];
  const graphql = vi.fn(
    async (query: string, init?: { variables?: Record<string, any> }) => {
      const v = init?.variables ?? {};
      if (query.includes("mediaImageDriftSweep")) {
        const index = v.after ? Number(String(v.after).slice(1)) + 1 : 0;
        calls.push({ kind: "page", after: v.after ?? null });
        const nodes = pages[index] ?? [];
        const hasNext = index + 1 < pages.length;
        return {
          json: async () => ({
            data: {
              translatableResources: {
                edges: nodes.map((n) => ({
                  node: {
                    resourceId: n.id,
                    translatableContent:
                      n.digest === undefined
                        ? []
                        : [
                            {
                              key: "alt",
                              value: n.value ?? "alt",
                              digest: n.digest,
                            },
                          ],
                  },
                })),
                pageInfo: { hasNextPage: hasNext, endCursor: `c${index}` },
              },
            },
          }),
        };
      }
      calls.push({ kind: "byIds", ids: v.resourceIds, locale: v.locale });
      const answer = opts.byIds ? opts.byIds(v.locale, v.resourceIds) : [];
      if (answer === "fail")
        return { json: async () => ({ errors: [{ message: "x" }] }) };
      return {
        json: async () => ({
          data: {
            translatableResourcesByIds: {
              edges: (v.resourceIds as string[]).map((id) => {
                const hit = (answer as any[]).find((a) => a.id === id);
                return {
                  node: {
                    resourceId: id,
                    translations: [
                      {
                        key: "alt",
                        value: hit?.value ?? null,
                        outdated: hit?.outdated ?? false,
                      },
                    ],
                  },
                };
              }),
            },
          },
        }),
      };
    },
  );
  return { gateway: { graphql } as never, calls, graphql };
}

function reconcileSpy() {
  return vi.fn(
    async (_params: any) => ({ moved: 1, started: 1, taskIds: ["t"] }) as any,
  );
}

function sweep(gateway: any, over: Record<string, unknown> = {}) {
  return scanMediaImages({
    gateway,
    shop: SHOP,
    foreignLocales: ["en", "fr"],
    primaryLocale: "de",
    ...over,
  } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  clearMediaHandoverMemory();
  repairs.length = 0;
  gate.refusal = null;
  gate.repairThrows = false;
  gate.standDown = false;
  states.byLocale = {};
  policyRead.failed = false;
  policy.autoTranslateExternalChanges = true;
  policy.autoTranslateDailyLimit = null;
  db.productImage.findMany.mockResolvedValue([]);
  db.mediaLibraryImage.findMany.mockResolvedValue([]);
  db.primaryDigestBaseline.findMany.mockResolvedValue([]);
  db.primaryDigestBaseline.findFirst.mockResolvedValue(null);
  db.primaryDigestBaseline.updateMany.mockResolvedValue({ count: 1 });
  db.autoTranslateFillBudget.findUnique.mockResolvedValue(null);
  db.autoTranslateFillBudget.updateMany.mockResolvedValue({ count: 1 });
});

describe("the cost of a page", () => {
  it("stays under Shopify's 1000-point single-query ceiling", () => {
    expect(MEDIA_SWEEP_PAGE_SIZE).toBe(250);
    // MEASURED 24 points for 250 nodes (CP_MESSBERICHT_2026-11-30.md, B3).
    expect(mediaSweepPageCost()).toBeGreaterThanOrEqual(24);
    expect(mediaSweepPageCost()).toBe(25);
    expect(mediaSweepPageCost()).toBeLessThan(1000);
  });

  it("the page query reads translatableContent ONLY - no locale alias - and the by-ids query one locale", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([
      baseline(mid(1), "old"),
    ]);
    db.productImage.findMany.mockResolvedValue([
      { mediaId: mid(1), productId: pid(1), product: { title: "P" } },
    ]);
    const gw = makeGateway([[{ id: mid(1), digest: "new" }]]);
    await sweep(gw.gateway, { reconcile: reconcileSpy() });
    const queries = (gw.graphql.mock.calls as any[]).map((c) => c[0] as string);
    const page = queries.find((q) => q.includes("mediaImageDriftSweep"))!;
    expect(page).toContain("resourceType: MEDIA_IMAGE");
    expect(page).not.toMatch(/translations\(/);
    expect(page).toContain("translatableContent { key value digest }");
    const byIds = queries.filter((q) =>
      q.includes("mediaImageDriftTranslations"),
    );
    // one query per locale, each asking ONE locale
    expect(byIds).toHaveLength(2);
    for (const q of byIds)
      expect((q.match(/translations\(locale:/g) ?? []).length).toBe(1);
  });
});

describe("what an image file without text looks like (MEASURED 2026-11-30)", () => {
  const EMPTY_SHA =
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

  it("a node with no entry (ExternalVideo behind a MediaImage gid), a foreign id and an empty alt WITHOUT a baseline are never evidence and never a baseline", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([]);
    const reconcile = reconcileSpy();
    const gw = makeGateway([
      [
        { id: mid(1), digest: EMPTY_SHA, value: "" },
        { id: mid(2) },
        { id: "gid://shopify/ExternalVideo/3", digest: "x" },
      ],
    ]);
    await sweep(gw.gateway, { reconcile });
    expect(reconcile).not.toHaveBeenCalled();
    expect(gw.calls.filter((c) => c.kind === "byIds")).toEqual([]);
    expect(db.primaryDigestBaseline.createMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });

  it("an alt CLEARED outside (empty value, digest moved against a stored baseline) is handed over as a removal-only unit with its EMPTY text", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([baseline(mid(1), "old")]);
    db.productImage.findMany.mockResolvedValue([
      { mediaId: mid(1), productId: pid(1), product: { title: "P" } },
    ]);
    const reconcile = reconcileSpy();
    const gw = makeGateway([[{ id: mid(1), digest: EMPTY_SHA, value: "" }]]);
    await sweep(gw.gateway, { reconcile });
    expect(reconcile).toHaveBeenCalledTimes(1);
    const content = (reconcile.mock.calls[0] as any[])[0].content as Map<string, any>;
    expect(content.get(mid(1))).toEqual({ value: "", digest: EMPTY_SHA });
    // never seeded
    expect(db.primaryDigestBaseline.createMany).not.toHaveBeenCalled();
  });
});

describe("rule one", () => {
  it("an EMPTY baseline table and changed alts translate NOTHING: seeded only, no language read", async () => {
    const reconcile = reconcileSpy();
    const gw = makeGateway([
      [
        { id: mid(1), digest: "d1" },
        { id: mid(2), digest: "d2" },
      ],
    ]);
    const result = await sweep(gw.gateway, { reconcile });
    expect(reconcile).not.toHaveBeenCalled();
    expect(gw.calls.filter((c) => c.kind === "byIds")).toEqual([]);
    expect(db.primaryDigestBaseline.createMany).toHaveBeenCalledWith({
      data: [
        {
          shop: SHOP,
          resourceId: mid(1),
          resourceType: "MediaImage",
          digests: { alt: "d1" },
        },
        {
          shop: SHOP,
          resourceId: mid(2),
          resourceType: "MediaImage",
          digests: { alt: "d2" },
        },
      ],
      skipDuplicates: true,
    });
    expect(result.handed).toBe(0);
  });

  it("an unchanged digest does nothing, and an EMPTY alt (no entry) is never evidence", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([
      baseline(mid(1), "d1"),
      baseline(mid(2), "d2"),
    ]);
    const reconcile = reconcileSpy();
    const gw = makeGateway([[{ id: mid(1), digest: "d1" }, { id: mid(2) }]]);
    await sweep(gw.gateway, { reconcile });
    expect(reconcile).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.createMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
    expect(gw.calls.filter((c) => c.kind === "byIds")).toEqual([]);
  });

  it("a failed baseline read fails the sweep and writes nothing", async () => {
    db.primaryDigestBaseline.findMany.mockRejectedValue(new Error("db"));
    const reconcile = reconcileSpy();
    const result = await sweep(
      makeGateway([[{ id: mid(1), digest: "d1" }]]).gateway,
      { reconcile },
    );
    expect(result.failedTypes).toEqual(["MEDIA_IMAGE"]);
    expect(reconcile).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.createMany).not.toHaveBeenCalled();
  });

  it("a FAILED policy read writes and hands over NOTHING", async () => {
    policyRead.failed = true;
    db.primaryDigestBaseline.findMany.mockResolvedValue([
      baseline(mid(1), "old"),
    ]);
    const reconcile = reconcileSpy();
    const gw = makeGateway([[{ id: mid(1), digest: "new" }]]);
    const result = await sweep(gw.gateway, { reconcile });
    expect(result.failedTypes).toEqual(["MEDIA_IMAGE"]);
    expect(gw.graphql).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.createMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });
});

describe("baseline-only (a shop the sweep was not looking at)", () => {
  it("records moved digests conditionally, seeds new ones, hands nothing over and needs no policy", async () => {
    policyRead.failed = true; // must not matter
    db.primaryDigestBaseline.findMany.mockResolvedValue([
      baseline(mid(1), "old"),
    ]);
    const reconcile = reconcileSpy();
    const gw = makeGateway([
      [
        { id: mid(1), digest: "new" },
        { id: mid(2), digest: "d2" },
      ],
    ]);
    const result = await sweep(gw.gateway, { reconcile, baselineOnly: true });
    expect(reconcile).not.toHaveBeenCalled();
    expect(gw.calls.filter((c) => c.kind === "byIds")).toEqual([]);
    const cas = db.primaryDigestBaseline.updateMany.mock.calls[0][0] as any;
    expect(cas.where).toMatchObject({
      shop: SHOP,
      resourceId: mid(1),
      digests: { equals: { alt: "old" } },
    });
    expect(cas.data).toEqual({ digests: { alt: "new" } });
    expect(db.primaryDigestBaseline.createMany).toHaveBeenCalledTimes(1);
    expect(result.failedTypes).toEqual([]);
  });

  it("a baseline-only walk that did not finish CONTINUES in baseline mode the next night", async () => {
    // Night 1: more pages than one night walks -> the cursor is stored with the mode.
    const many = Array.from({ length: MEDIA_SWEEP_MAX_PAGES + 1 }, (_, i) => [
      { id: mid(1000 + i), digest: `d${i}` },
    ]);
    await sweep(makeGateway(many).gateway, {
      reconcile: reconcileSpy(),
      baselineOnly: true,
    });
    const stored = (
      db.primaryDigestBaseline.upsert.mock.calls.at(-1) as any[]
    )[0];
    expect(stored.create.digests).toEqual({
      cursor: `c${MEDIA_SWEEP_MAX_PAGES - 1}`,
      baselineOnly: true,
      failures: 0,
      failedAt: null,
    });

    // Night 2: the caller no longer says baselineOnly, but the walk is not done.
    db.primaryDigestBaseline.findFirst.mockResolvedValue({
      digests: stored.create.digests,
    });
    db.primaryDigestBaseline.findMany.mockResolvedValue([
      baseline(mid(1000 + MEDIA_SWEEP_MAX_PAGES), "stale"),
    ]);
    const reconcile = reconcileSpy();
    const night2 = makeGateway(many);
    await sweep(night2.gateway, { reconcile, baselineOnly: false });
    // The image the later pages reach is compared against a months-old digest:
    // it must be RECORDED, never translated.
    expect(reconcile).not.toHaveBeenCalled();
    expect(night2.calls.filter((c) => c.kind === "byIds")).toEqual([]);
    expect(db.primaryDigestBaseline.deleteMany).toHaveBeenCalled(); // the walk finished: cursor cleared
  });
});

describe("the cursor", () => {
  it("a shop with more pages than one night walks continues from the stored cursor, and clears it at the end", async () => {
    const many = Array.from({ length: MEDIA_SWEEP_MAX_PAGES + 1 }, (_, i) => [
      { id: mid(2000 + i), digest: `d${i}` },
    ]);
    const night1 = makeGateway(many);
    const result = await sweep(night1.gateway, { reconcile: reconcileSpy() });
    expect(night1.calls.filter((c) => c.kind === "page")).toHaveLength(
      MEDIA_SWEEP_MAX_PAGES,
    );
    const stored = (
      db.primaryDigestBaseline.upsert.mock.calls.at(-1) as any[]
    )[0];
    expect(stored.where).toEqual({
      shop_resourceId: { shop: SHOP, resourceId: "sweep-cursor:MEDIA_IMAGE" },
    });
    expect(stored.create.resourceType).toBe("SweepCursor");
    expect(stored.create.digests).toEqual({
      cursor: `c${MEDIA_SWEEP_MAX_PAGES - 1}`,
      baselineOnly: false,
      failures: 0,
      failedAt: null,
    });
    // A continuing cycle is by design, not an incomplete sweep.
    expect(result.truncatedTypes).toEqual([]);

    db.primaryDigestBaseline.findFirst.mockResolvedValue({
      digests: stored.create.digests,
    });
    db.primaryDigestBaseline.deleteMany.mockClear();
    const night2 = makeGateway(many);
    await sweep(night2.gateway, { reconcile: reconcileSpy() });
    expect(night2.calls.filter((c) => c.kind === "page")[0].after).toBe(
      `c${MEDIA_SWEEP_MAX_PAGES - 1}`,
    );
    expect(db.primaryDigestBaseline.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP, resourceId: "sweep-cursor:MEDIA_IMAGE" },
    });
  });

  it("an UNREADABLE cursor row ends the night with NOTHING written and nothing read from Shopify", async () => {
    db.primaryDigestBaseline.findFirst.mockRejectedValue(new Error("db"));
    db.primaryDigestBaseline.findMany.mockResolvedValue([
      baseline(mid(1), "old"),
    ]);
    const gw = makeGateway([[{ id: mid(1), digest: "new" }]]);
    const reconcile = reconcileSpy();
    const result = await sweep(gw.gateway, { reconcile });
    expect(result.failedTypes).toEqual(["MEDIA_IMAGE"]);
    expect(gw.graphql).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.deleteMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.createMany).not.toHaveBeenCalled();
  });

  const failingGateway = () =>
    ({
      graphql: vi.fn(async () => ({
        json: async () => ({ errors: [{ message: "Invalid cursor" }] }),
      })),
    }) as never;
  const upserts = () =>
    (db.primaryDigestBaseline.upsert.mock.calls as any[][]).map(
      (c) => c[0].create.digests,
    );

  it("a failed page: the pages BEFORE it are still evaluated, the row keeps its mode, and the failure is counted PER PAGE", async () => {
    // page 0 reads, page 1 fails (every slice size)
    const gateway = {
      graphql: vi.fn(async (q: string, init?: any) => {
        if (q.includes("mediaImageDriftTranslations")) {
          return {
            json: async () => ({
              data: {
                translatableResourcesByIds: {
                  edges: (init.variables.resourceIds as string[]).map((id) => ({
                    node: { resourceId: id, translations: [] },
                  })),
                },
              },
            }),
          };
        }
        if (!init?.variables?.after) {
          return {
            json: async () => ({
              data: {
                translatableResources: {
                  edges: [
                    {
                      node: {
                        resourceId: mid(1),
                        translatableContent: [
                          { key: "alt", value: "a", digest: "new" },
                        ],
                      },
                    },
                  ],
                  pageInfo: { hasNextPage: true, endCursor: "c0" },
                },
              },
            }),
          };
        }
        return { json: async () => ({ errors: [{ message: "boom" }] }) };
      }),
    } as never;
    db.primaryDigestBaseline.findMany.mockResolvedValue([
      baseline(mid(1), "old"),
    ]);
    db.productImage.findMany.mockResolvedValue([
      { mediaId: mid(1), productId: pid(1), product: { title: "P" } },
    ]);
    const reconcile = reconcileSpy();
    const result = await sweep(gateway, { reconcile });
    expect(reconcile).toHaveBeenCalledTimes(1); // page 0 was handed over
    expect(result.failedTypes).toEqual(["MEDIA_IMAGE"]);
    expect(upserts()).toEqual([
      { cursor: "c0", baselineOnly: false, failures: 1, failedAt: "c0" },
    ]);
  });

  it("the FIRST page is counted too; a smaller slice is tried before a page counts as failed", async () => {
    const sizes: number[] = [];
    const gateway = {
      graphql: vi.fn(async (_q: string, init?: any) => {
        sizes.push(init.variables.first);
        return { json: async () => ({ errors: [{ message: "boom" }] }) };
      }),
    } as never;
    await sweep(gateway, { reconcile: reconcileSpy() });
    expect(sizes).toEqual([250, 50, 10]);
    expect(upserts()).toEqual([
      { cursor: null, baselineOnly: false, failures: 1, failedAt: "" },
    ]);
  });

  it("a page that only fails at 250 nodes is read in a smaller slice and the sweep goes on", async () => {
    const gateway = {
      graphql: vi.fn(async (_q: string, init?: any) => {
        if (init.variables.first === 250)
          return { json: async () => ({ errors: [{ message: "cost" }] }) };
        return {
          json: async () => ({
            data: {
              translatableResources: {
                edges: [],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          }),
        };
      }),
    } as never;
    const result = await sweep(gateway, { reconcile: reconcileSpy() });
    expect(result.failedTypes).toEqual([]);
  });

  it("a page failing three nights in a row: a baseline-only epoch STAYS open (never closed over unrecorded pages)", async () => {
    db.primaryDigestBaseline.findFirst.mockResolvedValue({
      digests: {
        cursor: "c5",
        baselineOnly: true,
        failures: 2,
        failedAt: "c5",
      },
    });
    await sweep(failingGateway(), { reconcile: reconcileSpy() });
    expect(upserts()).toEqual([
      { cursor: "c5", baselineOnly: true, failures: 3, failedAt: "c5" },
    ]);
    expect(db.primaryDigestBaseline.deleteMany).not.toHaveBeenCalled();
  });

  it("a page failing three nights in a row in a NORMAL pass ends the walk: the next cycle starts from the beginning", async () => {
    db.primaryDigestBaseline.findFirst.mockResolvedValue({
      digests: {
        cursor: "c5",
        baselineOnly: false,
        failures: 2,
        failedAt: "c5",
      },
    });
    await sweep(failingGateway(), { reconcile: reconcileSpy() });
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.deleteMany).toHaveBeenCalled();
  });

  it("a different failing page restarts the count at 1", async () => {
    db.primaryDigestBaseline.findFirst.mockResolvedValue({
      digests: {
        cursor: "c5",
        baselineOnly: false,
        failures: 2,
        failedAt: "c9",
      },
    });
    await sweep(failingGateway(), { reconcile: reconcileSpy() });
    expect(upserts()).toEqual([
      { cursor: "c5", baselineOnly: false, failures: 1, failedAt: "c5" },
    ]);
  });

  it("a baseline-only night whose MARKER cannot be stored aborts before any baseline is touched", async () => {
    db.primaryDigestBaseline.upsert.mockRejectedValueOnce(new Error("db"));
    db.primaryDigestBaseline.findMany.mockResolvedValue([
      baseline(mid(1), "old"),
    ]);
    const result = await sweep(
      makeGateway([[{ id: mid(1), digest: "new" }]]).gateway,
      {
        reconcile: reconcileSpy(),
        baselineOnly: true,
      },
    );
    expect(result.failedTypes).toEqual(["MEDIA_IMAGE"]);
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.createMany).not.toHaveBeenCalled();
  });

  it("an epoch forced by the POLICY (switch off) restarts from the beginning, never from a normal-mode cursor", async () => {
    policy.autoTranslateExternalChanges = false;
    db.primaryDigestBaseline.findFirst.mockResolvedValue({
      digests: { cursor: "c3", baselineOnly: false, failures: 0 },
    });
    const gw = makeGateway([[{ id: mid(1), digest: "d" }]]);
    await sweep(gw.gateway, { reconcile: reconcileSpy() });
    expect(gw.calls.filter((c) => c.kind === "page")[0].after).toBeNull();
    expect(upserts()[0]).toEqual({
      cursor: null,
      baselineOnly: true,
      failures: 0,
      failedAt: null,
    });
  });

  it("a new baseline-only epoch is marked FIRST", async () => {
    await sweep(makeGateway([[{ id: mid(1), digest: "d" }]]).gateway, {
      reconcile: reconcileSpy(),
      baselineOnly: true,
    });
    expect(upserts()[0]).toEqual({
      cursor: null,
      baselineOnly: true,
      failures: 0,
      failedAt: null,
    });
  });

  it("a page's answer without a connection is no answer, never an empty shop", async () => {
    const gateway = {
      graphql: vi.fn(async () => ({ json: async () => ({ data: {} }) })),
    } as never;
    const result = await sweep(gateway, { reconcile: reconcileSpy() });
    expect(result.failedTypes).toEqual(["MEDIA_IMAGE"]);
  });
});

describe("the hand-over", () => {
  it("groups the moved images PER PRODUCT, reloads languages only for them and passes Shopify's outdated flag", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([
      baseline(mid(1), "o1"),
      baseline(mid(2), "o2"),
      baseline(mid(3), "o3"),
      baseline(mid(4), "same"),
    ]);
    db.productImage.findMany.mockResolvedValue([
      { mediaId: mid(1), productId: pid(5), product: { title: "Box" } },
      { mediaId: mid(2), productId: pid(5), product: { title: "Box" } },
      { mediaId: mid(3), productId: pid(6), product: { title: "Lid" } },
    ]);
    const reconcile = reconcileSpy();
    const gw = makeGateway(
      [
        [
          { id: mid(1), digest: "n1" },
          { id: mid(2), digest: "n2" },
          { id: mid(3), digest: "n3" },
          { id: mid(4), digest: "same" },
        ],
      ],
      {
        byIds: (locale, ids) =>
          locale === "en"
            ? ids
                .slice(0, 1)
                .map((id) => ({ id, value: "old en", outdated: true }))
            : [],
      },
    );
    const result = await sweep(gw.gateway, { reconcile });
    expect(reconcile).toHaveBeenCalledTimes(2);
    const byProduct = new Map(
      (reconcile.mock.calls as any[]).map((c) => [c[0].productId, c[0]]),
    );
    expect([...byProduct.get(pid(5)).content.keys()].sort()).toEqual([
      mid(1),
      mid(2),
    ]);
    expect([...byProduct.get(pid(6)).content.keys()]).toEqual([mid(3)]);
    expect(byProduct.get(pid(5)).productTitle).toBe("Box");
    expect(byProduct.get(pid(5)).library).toBeUndefined();
    expect(byProduct.get(pid(5)).primaryLocale).toBe("de");
    // the languages were read for the MOVED images only (never mid(4))
    for (const call of gw.calls.filter((c) => c.kind === "byIds")) {
      expect(call.ids).toEqual([mid(1), mid(2), mid(3)]);
    }
    expect(
      gw.calls
        .filter((c) => c.kind === "byIds")
        .map((c) => c.locale)
        .sort(),
    ).toEqual(["en", "fr"]);
    expect(byProduct.get(pid(5)).translations).toEqual([
      {
        mediaId: mid(1),
        locale: "en",
        altText: "old en",
        marketId: "",
        outdated: true,
      },
    ]);
    expect(result.changed).toBe(2);
    expect(result.handed).toBe(2);
  });

  it("a medium cached under several products is handed over under ONE of them, the same every night", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([
      baseline(mid(1), "o"),
    ]);
    db.productImage.findMany.mockResolvedValue([
      { mediaId: mid(1), productId: pid(9), product: { title: "B" } },
      { mediaId: mid(1), productId: pid(3), product: { title: "A" } },
    ]);
    const reconcile = reconcileSpy();
    await sweep(makeGateway([[{ id: mid(1), digest: "n" }]]).gateway, {
      reconcile,
    });
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect((reconcile.mock.calls[0] as any[])[0].productId).toBe(pid(3));
  });

  it("a LIBRARY file (no ProductImage row, a library row that is not 'product') goes through the library repair, one unit each", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([
      baseline(mid(1), "o"),
      baseline(mid(2), "o"),
    ]);
    db.mediaLibraryImage.findMany.mockResolvedValue([
      { id: mid(1), usageKind: "unknown", filename: "logo.png" },
      { id: mid(2), usageKind: "metaobject", filename: "b.png" },
    ]);
    const reconcile = reconcileSpy();
    await sweep(
      makeGateway([
        [
          { id: mid(1), digest: "n" },
          { id: mid(2), digest: "n" },
        ],
      ]).gateway,
      { reconcile },
    );
    expect(reconcile).toHaveBeenCalledTimes(2);
    const first = (reconcile.mock.calls[0] as any[])[0];
    expect(first.library).toBe(true);
    expect(first.productId).toBe(mid(1));
    expect(first.productTitle).toBe("logo.png");
    expect([...first.content.keys()]).toEqual([mid(1)]);
  });

  it("an image no cache can place (library row says 'product', or no row) is NOT translated - HELD, baseline untouched, no language read", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([
      baseline(mid(1), "o1"),
      baseline(mid(2), "o2"),
    ]);
    db.mediaLibraryImage.findMany.mockResolvedValue([
      { id: mid(1), usageKind: "product", filename: "x.png" },
    ]);
    const reconcile = reconcileSpy();
    const gw = makeGateway([
      [
        { id: mid(1), digest: "n1" },
        { id: mid(2), digest: "n2" },
      ],
    ]);
    await sweep(gw.gateway, { reconcile });
    expect(reconcile).not.toHaveBeenCalled();
    expect(gw.calls.filter((c) => c.kind === "byIds")).toEqual([]);
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });

  it("a language that could not be READ holds the unit: no handover, no baseline write", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([
      baseline(mid(1), "o"),
    ]);
    db.productImage.findMany.mockResolvedValue([
      { mediaId: mid(1), productId: pid(1), product: { title: "P" } },
    ]);
    const reconcile = reconcileSpy();
    const gw = makeGateway([[{ id: mid(1), digest: "n" }]], {
      byIds: (locale) => (locale === "fr" ? "fail" : []),
    });
    const result = await sweep(gw.gateway, { reconcile });
    expect(reconcile).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
    expect(result.handed).toBe(0);
  });

  it("the shop's languages empty / no primary language: the sweep does nothing at all", async () => {
    const gw = makeGateway([[{ id: mid(1), digest: "n" }]]);
    await sweep(gw.gateway, { foreignLocales: [] });
    await sweep(gw.gateway, { primaryLocale: "" });
    expect(gw.graphql).not.toHaveBeenCalled();
  });
});

describe("the nightly cap follows the merchant's daily limit", () => {
  function manyProducts(n: number) {
    const ids = Array.from({ length: n }, (_, i) => i + 1);
    db.primaryDigestBaseline.findMany.mockResolvedValue(
      ids.map((i) => baseline(mid(i), "o")),
    );
    db.productImage.findMany.mockResolvedValue(
      ids.map((i) => ({
        mediaId: mid(i),
        productId: pid(i),
        product: { title: `P${i}` },
      })),
    );
    return makeGateway([ids.map((i) => ({ id: mid(i), digest: "n" }))]);
  }

  it("the cap function: fixed with no limit, the REMAINING limit (bounded) with one", () => {
    expect(mediaHandoverCap(null, 0)).toBe(MEDIA_HANDOVERS_UNLIMITED);
    expect(mediaHandoverCap(10, 4)).toBe(6);
    expect(mediaHandoverCap(10, 10)).toBe(0);
    expect(mediaHandoverCap(10, 99)).toBe(0);
    expect(mediaHandoverCap(100000, 0)).toBe(MEDIA_HANDOVERS_WITH_LIMIT_MAX);
  });

  it("no limit: at most MEDIA_HANDOVERS_UNLIMITED units a night, the rest stays provable for the next", async () => {
    const reconcile = reconcileSpy();
    const result = await sweep(manyProducts(60).gateway, { reconcile });
    expect(reconcile).toHaveBeenCalledTimes(MEDIA_HANDOVERS_UNLIMITED);
    expect(result.changed).toBe(60);
    expect(result.handed).toBe(MEDIA_HANDOVERS_UNLIMITED);
  });

  it("a limit of 10 with 4 used: 6 units; languages are read for those only", async () => {
    policy.autoTranslateDailyLimit = 10;
    db.autoTranslateFillBudget.findUnique.mockResolvedValue({ used: 4 });
    const reconcile = reconcileSpy();
    const gw = manyProducts(30);
    await sweep(gw.gateway, { reconcile });
    expect(reconcile).toHaveBeenCalledTimes(6);
    const read = new Set(
      gw.calls.filter((c) => c.kind === "byIds").flatMap((c) => c.ids!),
    );
    expect(read.size).toBe(6);
  });

  function twoPages(perPage: number) {
    const ids = Array.from({ length: perPage * 2 }, (_, i) => i + 1);
    db.primaryDigestBaseline.findMany.mockResolvedValue(
      ids.map((i) => baseline(mid(i), "o")),
    );
    db.productImage.findMany.mockResolvedValue(
      ids.map((i) => ({
        mediaId: mid(i),
        productId: pid(i),
        product: { title: `P${i}` },
      })),
    );
    return makeGateway([
      ids.slice(0, perPage).map((i) => ({ id: mid(i), digest: "n" })),
      ids.slice(perPage).map((i) => ({ id: mid(i), digest: "n" })),
    ]);
  }

  it("moved images the cap left over PIN the cursor to the first page that still holds one", async () => {
    const reconcile = reconcileSpy();
    // 30 + 30 units, cap 40: page 1 keeps 20 leftovers -> tomorrow starts at page 1 (cursor "c0")
    await sweep(twoPages(30).gateway, { reconcile });
    expect(reconcile).toHaveBeenCalledTimes(MEDIA_HANDOVERS_UNLIMITED);
    const digests = (db.primaryDigestBaseline.upsert.mock.calls as any[][]).at(
      -1,
    )![0].create.digests;
    expect(digests).toEqual({
      cursor: "c0",
      baselineOnly: false,
      failures: 0,
      failedAt: null,
    });
    expect(db.primaryDigestBaseline.deleteMany).not.toHaveBeenCalled();
  });

  it("a leftover on the FIRST page pins to the beginning (row cleared); with no leftover the walk's end clears it too", async () => {
    await sweep(manyProducts(60).gateway, { reconcile: reconcileSpy() });
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.deleteMany).toHaveBeenCalled();
    db.primaryDigestBaseline.deleteMany.mockClear();
    await sweep(manyProducts(5).gateway, { reconcile: reconcileSpy() });
    expect(db.primaryDigestBaseline.deleteMany).toHaveBeenCalled();
  });

  it("nothing pins when no handover is possible (limit spent, stand-down) or the unit was given up - no stall, no loop", async () => {
    policy.autoTranslateDailyLimit = 10;
    db.autoTranslateFillBudget.findUnique.mockResolvedValue({ used: 10 });
    await sweep(twoPages(30).gateway, { reconcile: reconcileSpy() });
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    policy.autoTranslateDailyLimit = null;
    db.autoTranslateFillBudget.findUnique.mockResolvedValue(null);
    await sweep(twoPages(30).gateway, {
      reconcile: reconcileSpy(),
      standDown: true,
    });
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });

  it("the pin makes progress: the next night resumes at the pinned page and finishes the rest", async () => {
    const reconcile = reconcileSpy();
    await sweep(twoPages(30).gateway, { reconcile });
    const pinned = (db.primaryDigestBaseline.upsert.mock.calls as any[][]).at(
      -1,
    )![0].create.digests;
    db.primaryDigestBaseline.findFirst.mockResolvedValue({ digests: pinned });
    reconcile.mockClear();
    const night2 = twoPages(30);
    // the 40 handed units advanced their baselines
    db.primaryDigestBaseline.findMany.mockResolvedValue(
      Array.from({ length: 60 }, (_, i) =>
        baseline(mid(i + 1), i < 40 ? "n" : "o"),
      ),
    );
    await sweep(night2.gateway, { reconcile });
    expect(night2.calls.filter((c) => c.kind === "page")[0].after).toBe("c0");
    expect(reconcile).toHaveBeenCalledTimes(20);
    expect(db.primaryDigestBaseline.deleteMany).toHaveBeenCalled();
  });

  it("a unit held for an unreadable language rotates BEHIND the others and cannot hold the cap slot night after night", async () => {
    policy.autoTranslateDailyLimit = 1; // cap 1
    db.autoTranslateFillBudget.findUnique.mockResolvedValue({ used: 0 });
    const setup = (failFr: boolean) => {
      db.primaryDigestBaseline.findMany.mockResolvedValue([
        baseline(mid(1), "o"),
        baseline(mid(2), "o"),
      ]);
      db.productImage.findMany.mockResolvedValue([
        { mediaId: mid(1), productId: pid(1), product: { title: "A" } },
        { mediaId: mid(2), productId: pid(2), product: { title: "B" } },
      ]);
      return makeGateway(
        [
          [
            { id: mid(1), digest: "n" },
            { id: mid(2), digest: "n" },
          ],
        ],
        {
          byIds: (locale) => (failFr && locale === "fr" ? "fail" : []),
        },
      );
    };
    const reconcile = reconcileSpy();
    await sweep(setup(true).gateway, { reconcile }); // night 1: the first unit is chosen and held
    expect(reconcile).not.toHaveBeenCalled();
    await sweep(setup(false).gateway, { reconcile }); // night 2: the OTHER unit goes first
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect((reconcile.mock.calls[0] as any[])[0].productId).toBe(pid(2));
  });

  it("a stand-down seen DURING the hand-over drops the pin (the leftovers cannot be handed over tomorrow either)", async () => {
    const reconcile = vi.fn(
      async () =>
        ({ moved: 1, started: 0, taskIds: [], managedStandDown: true }) as any,
    );
    await sweep(twoPages(30).gateway, { reconcile });
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.deleteMany).toHaveBeenCalled();
  });

  it("a daily-limit refusal INSIDE the repair is no failed night, and stops the rest of the night", async () => {
    const reconcile = vi.fn(
      async () =>
        ({ moved: 1, started: 0, taskIds: [], limitRefused: true }) as any,
    );
    for (let night = 0; night < MAX_SAME_SIGNATURE_HANDOVERS + 2; night++) {
      await sweep(manyProducts(3).gateway, { reconcile });
    }
    // one unit per night (the rest stops), and it is never given up
    expect(reconcile).toHaveBeenCalledTimes(MAX_SAME_SIGNATURE_HANDOVERS + 2);
  });

  it("a SPENT limit hands nothing over and reads no language", async () => {
    policy.autoTranslateDailyLimit = 10;
    db.autoTranslateFillBudget.findUnique.mockResolvedValue({ used: 10 });
    const reconcile = reconcileSpy();
    const gw = manyProducts(5);
    await sweep(gw.gateway, { reconcile });
    expect(reconcile).not.toHaveBeenCalled();
    expect(gw.calls.filter((c) => c.kind === "byIds")).toEqual([]);
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });

  it("a managed stand-down inside a unit stops the rest and settles nothing", async () => {
    const reconcile = vi.fn(
      async () =>
        ({ moved: 1, started: 0, taskIds: [], managedStandDown: true }) as any,
    );
    const result = await sweep(manyProducts(5).gateway, { reconcile });
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(result.managedStandDown).toBe(true);
  });

  it("a stand-down seen by an earlier pass hands nothing over", async () => {
    const reconcile = reconcileSpy();
    await sweep(manyProducts(5).gateway, { reconcile, standDown: true });
    expect(reconcile).not.toHaveBeenCalled();
  });

  it("a unit handed over with the SAME stale entries three nights in a row is given up until it changes", async () => {
    const reconcile = reconcileSpy();
    const night = () => sweep(manyProducts(1).gateway, { reconcile });
    for (let i = 0; i < MAX_SAME_SIGNATURE_HANDOVERS; i++) await night();
    expect(reconcile).toHaveBeenCalledTimes(MAX_SAME_SIGNATURE_HANDOVERS);
    await night();
    expect(reconcile).toHaveBeenCalledTimes(MAX_SAME_SIGNATURE_HANDOVERS);
    // a NEW digest is new evidence
    db.primaryDigestBaseline.findMany.mockResolvedValue([
      baseline(mid(1), "o"),
    ]);
    await sweep(makeGateway([[{ id: mid(1), digest: "n2" }]]).gateway, {
      reconcile,
    });
    expect(reconcile).toHaveBeenCalledTimes(MAX_SAME_SIGNATURE_HANDOVERS + 1);
  });

  it("the kill switch switches the pass off", async () => {
    process.env.TRANSLATION_DRIFT_VALUE_SURFACES_DISABLED = "media_image";
    try {
      const gw = makeGateway([[{ id: mid(1), digest: "n" }]]);
      await sweep(gw.gateway, { reconcile: reconcileSpy() });
      expect(gw.graphql).not.toHaveBeenCalled();
    } finally {
      delete process.env.TRANSLATION_DRIFT_VALUE_SURFACES_DISABLED;
    }
  });
});

// ---------------------------------------------------------------------------
// The shared repair, through the REAL reconcileExternalAltChanges
// ---------------------------------------------------------------------------

describe("collision and claim rollback - the real repair, product and library", () => {
  let n = 0;
  const media = () => mid(5000 + ++n);

  function libParams(id: string, over: Record<string, unknown> = {}) {
    return {
      client: { graphql: vi.fn() } as never,
      shop: SHOP,
      productId: id,
      productTitle: "logo.png",
      content: new Map([[id, { value: "Neu", digest: "D-new" }]]),
      translations: [] as any[],
      foreignLocales: ["en", "fr"],
      unreadLocales: [] as string[],
      primaryLocale: "de",
      library: true,
      ...over,
    } as Parameters<typeof reconcileExternalAltChanges>[0];
  }

  function arm(id: string) {
    db.primaryDigestBaseline.findMany.mockResolvedValue([
      baseline(id, "D-old"),
    ]);
  }

  it("a library file is repaired as ITS OWN unit: MediaImage target, the file as lock, no product shield, fill-only, never deletes", async () => {
    const id = media();
    arm(id);
    const result = await reconcileExternalAltChanges(libParams(id));
    expect(result.started).toBe(1);
    expect(repairs).toHaveLength(1);
    const { target, entries } = repairs[0];
    expect(target.resourceType).toBe("MediaImage");
    expect(target.resourceId).toBe(id);
    expect(target.lockId).toBe(id);
    expect(target.alsoMark).toEqual([]);
    expect(target.neverPurge).toBe(true);
    expect(target.recheckBeforeWrite).toBe(true);
    expect(
      entries.every(
        (e: any) =>
          e.filled && e.resourceId === id && e.resourceType === "MediaImage",
      ),
    ).toBe(true);
    // the library mirror, not the product one
    expect(typeof target.mirror.write).toBe("function");
    expect(repairs[0].scope.onlyOverrides.size).toBe(0);
  });

  it("an existing translation is refreshed on the digest move alone, outdated or not; one changed since detection is left alone (library)", async () => {
    const id = media();
    arm(id);
    states.byLocale = {
      en: { [id]: { value: "current", outdated: false } },
      fr: { [id]: { value: "de la main de quelqu'un", outdated: false } },
    };
    await reconcileExternalAltChanges(
      libParams(id, {
        translations: [
          { mediaId: id, locale: "en", altText: "current", marketId: "", outdated: false },
          { mediaId: id, locale: "fr", altText: "vieux", marketId: "", outdated: true },
        ],
      }),
    );
    // fr was translated by somebody else between the read and the re-ask: not touched.
    expect(repairs[0].entries.map((e: any) => [e.locale, !!e.filled, e.digestProof === true])).toEqual([
      ["en", false, true],
    ]);
  });

  it("a LIVE save of the file (its own GID marked) stands the sweep down WITHOUT touching the baseline", async () => {
    const id = media();
    arm(id);
    markTranslationSaved(id);
    await reconcileExternalAltChanges(libParams(id));
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });

  it("a live save of a PRODUCT's alts stands the product unit down; the baseline is untouched", async () => {
    const id = media();
    arm(id);
    const productId = pid(900 + n);
    markTranslationSaved(altTextSyncShieldId(productId));
    await reconcileExternalAltChanges({
      ...libParams(id),
      library: undefined,
      productId,
      productTitle: "Box",
    } as never);
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });

  it("the webhook's claim wins first: the sweep's claim is LOST, nothing runs twice, no baseline write", async () => {
    const id = media();
    arm(id);
    db.primaryDigestBaseline.updateMany.mockResolvedValueOnce({ count: 0 });
    const result = await reconcileExternalAltChanges(libParams(id));
    expect(repairs).toEqual([]);
    expect(result.started).toBe(0);
    expect(db.primaryDigestBaseline.updateMany).toHaveBeenCalledTimes(1);
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });

  it("rollback 1: the daily limit refuses AFTER the claim - the claim goes back", async () => {
    const id = media();
    arm(id);
    policy.autoTranslateDailyLimit = 5;
    db.autoTranslateFillBudget.updateMany.mockResolvedValueOnce({ count: 0 });
    await reconcileExternalAltChanges(libParams(id));
    const calls = db.primaryDigestBaseline.updateMany.mock.calls as any[][];
    expect(calls).toHaveLength(2);
    expect(calls[1][0].where.digests).toEqual({ equals: { alt: "D-new" } });
    expect(calls[1][0].data).toEqual({ digests: { alt: "D-old" } });
    expect(repairs).toEqual([]);
  });

  it("a daily-limit refusal is REPORTED to the caller (before and after the claim)", async () => {
    const id = media();
    arm(id);
    policy.autoTranslateDailyLimit = 5;
    db.autoTranslateFillBudget.findUnique.mockResolvedValue({ used: 5 });
    expect(
      (await reconcileExternalAltChanges(libParams(id))).limitRefused,
    ).toBe(true);
    db.autoTranslateFillBudget.findUnique.mockResolvedValue(null);
    db.autoTranslateFillBudget.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(
      (await reconcileExternalAltChanges(libParams(id))).limitRefused,
    ).toBe(true);
  });

  it("rollback 2: the repair cannot START - the claim goes back", async () => {
    const id = media();
    arm(id);
    gate.repairThrows = true;
    await reconcileExternalAltChanges(libParams(id));
    const calls = db.primaryDigestBaseline.updateMany.mock.calls as any[][];
    expect(calls).toHaveLength(2);
    expect(calls[1][0].data).toEqual({ digests: { alt: "D-old" } });
  });

  it("rollback 3: the repair's own gate stands down - the claim goes back and the stand-down is reported", async () => {
    const id = media();
    arm(id);
    gate.standDown = true;
    const result = await reconcileExternalAltChanges(libParams(id));
    const calls = db.primaryDigestBaseline.updateMany.mock.calls as any[][];
    expect(calls).toHaveLength(2);
    expect(calls[1][0].data).toEqual({ digests: { alt: "D-old" } });
    expect(result.managedStandDown).toBe(true);
  });

  it("rollback 4: a REFRESH that was not delivered hands the claim back; a fill that was not delivered stays on the retry list", async () => {
    const id = media();
    arm(id);
    await reconcileExternalAltChanges(
      libParams(id, {
        translations: [
          {
            mediaId: id,
            locale: "fr",
            altText: "vieux",
            marketId: "",
            outdated: true,
          },
        ],
      }),
    );
    const undelivered = repairs[0].target.onUndelivered as (
      e: any[],
      reason: string,
    ) => Promise<void>;
    db.primaryDigestBaseline.updateMany.mockClear();
    await undelivered(
      [{ resourceId: id, locale: "fr", filled: undefined }],
      "notDelivered",
    );
    expect(
      (db.primaryDigestBaseline.updateMany.mock.calls as any[][])[0][0].data,
    ).toEqual({ digests: { alt: "D-old" } });
    db.primaryDigestBaseline.updateMany.mockClear();
    await undelivered(
      [{ resourceId: id, locale: "en", filled: true }],
      "notDelivered",
    );
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });

  it("a managed refusal before any claim stands down and writes no baseline (library)", async () => {
    const id = media();
    arm(id);
    gate.refusal = "budgetExceeded";
    const result = await reconcileExternalAltChanges(libParams(id));
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
    expect(result.managedStandDown).toBe(true);
  });

  it("a library call carries exactly ONE medium", async () => {
    const a = media();
    const b = media();
    arm(a);
    await reconcileExternalAltChanges(
      libParams(a, {
        content: new Map([
          [a, { value: "x", digest: "n" }],
          [b, { value: "y", digest: "n" }],
        ]),
      }),
    );
    expect(repairs).toEqual([]);
  });
});

describe("the sweep reaches the repair end to end", () => {
  it("a moved product image: sweep -> real reconcile -> ONE repair for the product with the moved images' entries", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([
      baseline(mid(71), "o1"),
      baseline(mid(72), "o2"),
    ]);
    db.productImage.findMany.mockResolvedValue([
      { mediaId: mid(71), productId: pid(70), product: { title: "Box" } },
      { mediaId: mid(72), productId: pid(70), product: { title: "Box" } },
    ]);
    const gw = makeGateway([
      [
        { id: mid(71), digest: "n1" },
        { id: mid(72), digest: "n2" },
      ],
    ]);
    const result = await sweep(gw.gateway);
    expect(result.handed).toBe(1);
    expect(repairs).toHaveLength(1);
    expect(repairs[0].target.resourceType).toBe("Product");
    expect(repairs[0].target.resourceId).toBe(pid(70));
    expect(
      [...new Set(repairs[0].entries.map((e: any) => e.resourceId))].sort(),
    ).toEqual([mid(71), mid(72)]);
  });
});

describe("constants", () => {
  it("a night walks at most 20 pages of 250 images", () => {
    expect(MEDIA_SWEEP_MAX_PAGES * MEDIA_SWEEP_PAGE_SIZE).toBe(5000);
  });
});
