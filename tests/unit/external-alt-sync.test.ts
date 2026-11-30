/**
 * Alt texts of product images that changed OUTSIDE this app
 * (external-alt-sync.server.ts): the digest baseline, the fill, the refresh of
 * what Shopify flags outdated, the brake, and the rule that our own saves are
 * never proven twice.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { db, policy, repairs, states, gate } = vi.hoisted(() => {
  const db = {
    productImage: { findMany: vi.fn(async (_args?: unknown): Promise<any[]> => []) },
    primaryDigestBaseline: {
      findMany: vi.fn(async (_args?: unknown): Promise<any[]> => []),
      upsert: vi.fn(async (_args?: unknown) => ({})),
      createMany: vi.fn(async (_args?: unknown) => ({ count: 1 })),
      updateMany: vi.fn(async (_args?: unknown): Promise<{ count: number }> => ({ count: 1 })),
    },
    autoTranslateFillBudget: {
      createMany: vi.fn(async (_args?: unknown) => ({ count: 1 })),
      updateMany: vi.fn(async (_args?: unknown): Promise<{ count: number }> => ({ count: 1 })),
      findUnique: vi.fn(async (_args?: unknown): Promise<{ used: number } | null> => null),
    },
    $queryRaw: vi.fn(async (..._a: unknown[]) => [{ refused: 1 }]),
    autoTranslateRetry: {
      findUnique: vi.fn(async (_args?: unknown): Promise<any> => null),
      upsert: vi.fn(async (_args?: unknown) => ({})),
    },
    task: {
      upsert: vi.fn(async (_args?: unknown) => ({})),
      create: vi.fn(async (_args?: unknown) => ({})),
      findFirst: vi.fn(async (_args?: unknown): Promise<any> => null),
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
    repairs: [] as Array<{ target: any; entries: any[] }>,
    // locale -> mediaId -> state; `null` answers = unreadable
    states: { byLocale: {} as Record<string, Record<string, { value: string; outdated: boolean | null }> | null> },
    gate: { refusal: null as string | null, removeUnconfirmed: false },
  };
});

vi.mock("../../app/db.server", () => ({ db, default: db }));
vi.mock("~/utils/logger.server", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../app/utils/logger.server", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const policyRead = vi.hoisted(() => ({ failed: false }));
const DEFAULT_POLICY_SENTINEL = vi.hoisted(() => ({ sentinel: true }));
vi.mock("../../app/services/translations/translation-change-policy.server", () => ({
  DEFAULT_POLICY: DEFAULT_POLICY_SENTINEL,
  loadTranslationChangePolicy: vi.fn(async () => (policyRead.failed ? DEFAULT_POLICY_SENTINEL : policy)),
}));
vi.mock("../../app/services/translations/stale-translation-sync.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../app/services/translations/stale-translation-sync.server")>();
  return {
    ...actual,
    repairStaleTranslations: vi.fn(async (target: any, entries: any[]) => {
      repairs.push({ target, entries });
      if (entries.length > 0 && entries.every((e: any) => e.reason === "primary-empty")) {
        return { removed: gate.removeUnconfirmed ? 0 : entries.length, retranslating: 0 };
      }
      return { removed: 0, retranslating: entries.length, taskId: `task-${repairs.length}` };
    }),
    localeStatesOnShopify: vi.fn(async (_gw: unknown, ids: string[], locale: string) => {
      const answer = states.byLocale[locale];
      if (answer === null) return null;
      const out = new Map<string, { value: string; outdated: boolean | null }>();
      for (const id of ids) out.set(id, answer?.[id] ?? { value: "", outdated: null });
      return out;
    }),
    managedRepairRefusal: vi.fn(async () => gate.refusal),
  };
});

import { reconcileExternalAltChanges } from "../../app/services/translations/external-alt-sync.server";
import { markTranslationSaved } from "../../app/utils/translation-save-lock.server";
import {
  altTextSyncShieldId,
  mediaAltLockId,
} from "../../app/services/translations/translation-locks.shared";

const SHOP = "s.myshopify.com";
// A fresh product per test: the claim keys live in a process-wide map.
let PRODUCT = "gid://shopify/Product/1";
let productCounter = 0;
const M1 = "gid://shopify/MediaImage/11";
const M2 = "gid://shopify/MediaImage/12";

function params(over: Record<string, unknown> = {}) {
  return {
    client: { graphql: vi.fn() } as never,
    shop: SHOP,
    productId: PRODUCT,
    productTitle: "Box",
    content: new Map([[M1, { value: "Neuer Alt", digest: "D-new" }]]),
    translations: [] as any[],
    foreignLocales: ["en", "fr"],
    unreadLocales: [] as string[],
    primaryLocale: "de",
    ...over,
  } as Parameters<typeof reconcileExternalAltChanges>[0];
}

const baseline = (mediaId: string, digest: string) => ({ resourceId: mediaId, digests: { alt: digest } });

beforeEach(() => {
  vi.clearAllMocks();
  PRODUCT = `gid://shopify/Product/${++productCounter}`;
  repairs.length = 0;
  states.byLocale = {};
  gate.refusal = null;
  gate.removeUnconfirmed = false;
  policy.purgeUnreconciledSurfaces = false;
  policyRead.failed = false;
  policy.autoTranslateExternalChanges = true;
  policy.autoTranslateDailyLimit = null;
  db.productImage.findMany.mockResolvedValue([]);
  db.primaryDigestBaseline.findMany.mockResolvedValue([baseline(M1, "D-old")]);
  db.primaryDigestBaseline.updateMany.mockResolvedValue({ count: 1 });
  db.autoTranslateFillBudget.findUnique.mockResolvedValue(null);
  db.autoTranslateFillBudget.updateMany.mockResolvedValue({ count: 1 });
});

describe("rule one - no stored digest, no evidence", () => {
  it("an empty baseline table and a changed text translate NOTHING and only write the baseline", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([]);
    const result = await reconcileExternalAltChanges(params());
    expect(result.started).toBe(0);
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.createMany).toHaveBeenCalledWith({
      data: [{ shop: SHOP, resourceId: M1, resourceType: "MediaImage", digests: { alt: "D-new" } }],
      skipDuplicates: true,
    });
    // create-only: nothing is ever advanced by the first look
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
    expect(db.autoTranslateFillBudget.updateMany).not.toHaveBeenCalled();
  });

  it("an unchanged digest does nothing at all", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([baseline(M1, "D-new")]);
    await reconcileExternalAltChanges(params());
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });

  it("a failed baseline read neither acts nor writes", async () => {
    db.primaryDigestBaseline.findMany.mockRejectedValue(new Error("db down"));
    await reconcileExternalAltChanges(params());
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.createMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });

  it("an EMPTY alt is never evidence (an unread node looks the same)", async () => {
    await reconcileExternalAltChanges(params({ content: new Map([[M1, { value: "", digest: null }]]) }));
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });
});

describe("a text CLEARED outside (MEASURED 2026-11-30: listed with value \"\" and the digest of the empty string)", () => {
  const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
  const cleared = () => params({ content: new Map([[M1, { value: "", digest: EMPTY_SHA }]]) });
  const held = [
    { mediaId: M1, locale: "en", altText: "Old alt", marketId: "", outdated: true },
    { mediaId: M1, locale: "fr", altText: "Ancien alt", marketId: "", outdated: false },
  ];
  const removalRuns = () => repairs.filter((r) => r.entries.every((e: any) => e.reason === "primary-empty"));

  it("auto-translate on: the translations are removed, claimed first, with no AI, no limit unit, no neverPurge", async () => {
    policy.autoTranslateDailyLimit = 100;
    await reconcileExternalAltChanges({ ...cleared(), translations: held });
    expect(removalRuns()).toHaveLength(1);
    const run = removalRuns()[0];
    expect(run.entries.map((e: any) => [e.locale, e.primaryValue, e.resourceId])).toEqual([
      ["en", "", M1],
      ["fr", "", M1],
    ]);
    expect(run.target.neverPurge).toBe(false);
    expect(db.primaryDigestBaseline.updateMany).toHaveBeenCalledTimes(1);
    expect(db.autoTranslateFillBudget.updateMany).not.toHaveBeenCalled();
    expect(db.autoTranslateFillBudget.findUnique).not.toHaveBeenCalled();
  });

  it("auto-translate off + delete-on-change on: removed", async () => {
    policy.autoTranslateExternalChanges = false;
    policy.purgeUnreconciledSurfaces = true;
    await reconcileExternalAltChanges({ ...cleared(), translations: held });
    expect(removalRuns()).toHaveLength(1);
    // the repair's own permission question: the merchant's stored answer
    const { clearedRemovalPolicy } = await import("../../app/services/translations/cleared-text-removal.server");
    expect(clearedRemovalPolicy(policy as never).purgeOnPrimaryChange).toBe(true);
  });

  it("both off: the translations stay and only the baseline moves", async () => {
    policy.autoTranslateExternalChanges = false;
    policy.purgeUnreconciledSurfaces = false;
    await reconcileExternalAltChanges({ ...cleared(), translations: held });
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.updateMany).toHaveBeenCalledTimes(1);
  });

  it("both off with an UNREAD language: the baseline is held (not advanced to empty), so a later switch-on can still clean that language", async () => {
    policy.autoTranslateExternalChanges = false;
    policy.purgeUnreconciledSurfaces = false;
    await reconcileExternalAltChanges({ ...cleared(), translations: held, unreadLocales: ["fr"] });
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });

  it("no stored baseline: nothing is removed and no baseline is written for the empty text", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([]);
    await reconcileExternalAltChanges({ ...cleared(), translations: held });
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.createMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });

  it("a MISSING key or an empty list is no evidence: nothing is removed", async () => {
    await reconcileExternalAltChanges({ ...params({ content: new Map([[M1, { value: "", digest: null }]]) }), translations: held });
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });

  it("a locale whose read failed loses nothing and its baseline is held", async () => {
    await reconcileExternalAltChanges({ ...cleared(), translations: held, unreadLocales: ["fr"] });
    expect(removalRuns()[0].entries.map((e: any) => e.locale)).toEqual(["en"]);
    // held: no claim at all
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });

  it("an UNCONFIRMED removal hands the claim back", async () => {
    gate.removeUnconfirmed = true;
    await reconcileExternalAltChanges({ ...cleared(), translations: held });
    const calls = db.primaryDigestBaseline.updateMany.mock.calls as any[];
    expect(calls).toHaveLength(2);
    expect(calls[0][0].data.digests).toEqual({ alt: EMPTY_SHA });
    expect(calls[1][0]).toMatchObject({ where: { digests: { equals: { alt: EMPTY_SHA } } }, data: { digests: { alt: "D-old" } } });
  });

  it("the empty text never reaches the AI: no run carries a fill or a translate entry", async () => {
    await reconcileExternalAltChanges({ ...cleared(), translations: [] });
    expect(repairs.filter((r) => r.entries.some((e: any) => e.filled || e.reason !== "primary-empty"))).toEqual([]);
  });

  it("a save of ours in flight stands the entrance down", async () => {
    markTranslationSaved(altTextSyncShieldId(PRODUCT));
    await reconcileExternalAltChanges({ ...cleared(), translations: held });
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });
});

describe("a moved digest", () => {
  it("FILLS the languages that hold nothing, claims the row first and spends ONE unit afterwards", async () => {
    policy.autoTranslateDailyLimit = 100;
    const order: string[] = [];
    db.primaryDigestBaseline.updateMany.mockImplementation(async () => {
      order.push("claim");
      return { count: 1 };
    });
    db.autoTranslateFillBudget.updateMany.mockImplementation(async () => {
      order.push("unit");
      return { count: 1 };
    });
    // en already holds a CURRENT translation (a script wrote its own); fr is empty.
    const result = await reconcileExternalAltChanges(
      params({ translations: [{ mediaId: M1, locale: "en", altText: "Alt", marketId: "", outdated: false }] }),
    );
    expect(order).toEqual(["claim", "unit"]);
    expect(result.started).toBe(1);
    expect(repairs).toHaveLength(1);
    expect(repairs[0].entries.map((e) => [e.locale, !!e.filled])).toEqual([["fr", true]]);
    expect(repairs[0].target).toMatchObject({
      resourceId: PRODUCT,
      resourceType: "Product",
      recheckBeforeWrite: true,
      translateAs: { kind: "values", sourceLocale: "de" },
    });
  });

  it("refreshes an EXISTING translation only when Shopify flags it outdated", async () => {
    states.byLocale = { en: { [M1]: { value: "Old alt", outdated: true } } };
    await reconcileExternalAltChanges(
      params({
        foreignLocales: ["en"],
        translations: [{ mediaId: M1, locale: "en", altText: "Old alt", marketId: "", outdated: true }],
      }),
    );
    expect(repairs).toHaveLength(1);
    expect(repairs[0].entries).toHaveLength(1);
    expect(repairs[0].entries[0]).toMatchObject({ locale: "en", key: "alt", resourceId: M1 });
    expect(repairs[0].entries[0].filled).toBeUndefined();
  });

  it("leaves a translation that is NOT outdated alone - and still records the digest", async () => {
    await reconcileExternalAltChanges(
      params({
        translations: [
          { mediaId: M1, locale: "en", altText: "A", marketId: "", outdated: false },
          { mediaId: M1, locale: "fr", altText: "B", marketId: "", outdated: false },
        ],
      }),
    );
    expect(repairs).toEqual([]);
    // CAS from the digest this look READ, never a blind upsert.
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ resourceId: M1, digests: { equals: { alt: "D-old" } } }),
        data: { digests: { alt: "D-new" } },
      }),
    );
    expect(db.autoTranslateFillBudget.updateMany).not.toHaveBeenCalled();
  });

  it("Shopify is asked AGAIN before the claim: a language delivered meanwhile is not filled", async () => {
    states.byLocale = { en: { [M1]: { value: "Delivered", outdated: false } }, fr: {} };
    await reconcileExternalAltChanges(params());
    expect(repairs[0].entries.map((e) => e.locale)).toEqual(["fr"]);
  });

  it("a locale whose READ failed is not filled - it goes on the retry list", async () => {
    await reconcileExternalAltChanges(params({ unreadLocales: ["fr"] }));
    expect(repairs[0].entries.map((e) => e.locale)).toEqual(["en"]);
    const retry = (db.autoTranslateRetry.upsert.mock.calls.at(-1) as any[])[0];
    expect(retry.create).toMatchObject({ resourceId: M1, resourceType: "MediaImage", reason: "failed" });
    expect(retry.create.pairs).toEqual([{ key: "alt", locale: "fr" }]);
  });

  it("an answer that cannot be read HOLDS the baseline and fills nothing", async () => {
    states.byLocale = { en: null, fr: null };
    await reconcileExternalAltChanges(params());
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });

  it("a lost claim drops the work and writes no baseline (the winner owns the move)", async () => {
    db.primaryDigestBaseline.updateMany.mockResolvedValue({ count: 0 });
    await reconcileExternalAltChanges(params());
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    expect(db.autoTranslateFillBudget.updateMany).not.toHaveBeenCalled();
  });

  it("with auto-translate OFF the change is only RECORDED - never replayed later", async () => {
    policy.autoTranslateExternalChanges = false;
    await reconcileExternalAltChanges(params());
    expect(repairs).toEqual([]);
    // CAS from the digest this look READ, never a blind upsert.
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ resourceId: M1, digests: { equals: { alt: "D-old" } } }),
        data: { digests: { alt: "D-new" } },
      }),
    );
  });
});

describe("the brake", () => {
  it("a spent daily limit refuses BEFORE any Shopify call or claim, defers the fills and leaves the row alone", async () => {
    policy.autoTranslateDailyLimit = 5;
    db.autoTranslateFillBudget.findUnique.mockResolvedValue({ used: 5 });
    await reconcileExternalAltChanges(params());
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    const retry = (db.autoTranslateRetry.upsert.mock.calls.at(-1) as any[])[0];
    expect(retry.create).toMatchObject({ resourceId: M1, reason: "limit" });
    expect(retry.create.pairs.map((p: any) => p.locale).sort()).toEqual(["en", "fr"]);
  });

  it("a mass change: the unit refused after the claim TAKES THE CLAIM BACK", async () => {
    policy.autoTranslateDailyLimit = 5;
    db.autoTranslateFillBudget.updateMany.mockResolvedValue({ count: 0 });
    await reconcileExternalAltChanges(params());
    expect(repairs).toEqual([]);
    const calls = db.primaryDigestBaseline.updateMany.mock.calls as any[][];
    expect(calls).toHaveLength(2);
    // claim, then rollback to the ORIGINAL digest
    expect(calls[0][0].data).toEqual({ digests: { alt: "D-new" } });
    expect(calls[1][0].where.digests).toEqual({ equals: { alt: "D-new" } });
    expect(calls[1][0].data).toEqual({ digests: { alt: "D-old" } });
  });

  it("a MANAGED refusal stands down before any claim or unit and writes no baseline", async () => {
    gate.refusal = "budgetExceeded";
    await reconcileExternalAltChanges(params());
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    expect(db.autoTranslateFillBudget.updateMany).not.toHaveBeenCalled();
    const retry = (db.autoTranslateRetry.upsert.mock.calls.at(-1) as any[])[0];
    expect(retry.create.lastError).toBe("managed_ai_refused:budgetExceeded");
  });

  it("one product is ONE unit and ONE run however many of its images moved", async () => {
    policy.autoTranslateDailyLimit = 100;
    db.primaryDigestBaseline.findMany.mockResolvedValue([baseline(M1, "o1"), baseline(M2, "o2")]);
    const result = await reconcileExternalAltChanges(
      params({
        content: new Map([
          [M1, { value: "a", digest: "n1" }],
          [M2, { value: "b", digest: "n2" }],
        ]),
      }),
    );
    expect(result.started).toBe(1);
    expect(db.autoTranslateFillBudget.updateMany).toHaveBeenCalledTimes(1);
    expect(repairs).toHaveLength(1);
    expect([...new Set(repairs[0].entries.map((e) => e.resourceId))].sort()).toEqual([M1, M2]);
    // M1: a PRIVATE run key (never the product-wide one) plus each image's own
    // key, marked with the claim and watched per entry.
    const target = repairs[0].target;
    expect(target.lockId).toMatch(/#altText:run:/);
    expect(target.alsoMark).toEqual(
      expect.arrayContaining([altTextSyncShieldId(PRODUCT), mediaAltLockId(PRODUCT, M1), mediaAltLockId(PRODUCT, M2)]),
    );
    expect(target.entryLockOf(M2)).toBe(mediaAltLockId(PRODUCT, M2));
  });

  it("a repair that cannot START takes the claims back - the move stays provable", async () => {
    const { repairStaleTranslations } = await import("../../app/services/translations/stale-translation-sync.server");
    (repairStaleTranslations as any).mockRejectedValueOnce(new Error("boom"));
    await reconcileExternalAltChanges(params());
    const calls = db.primaryDigestBaseline.updateMany.mock.calls as any[][];
    expect(calls).toHaveLength(2);
    expect(calls[1][0].data).toEqual({ digests: { alt: "D-old" } });
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });
});

describe("our own saves are never proven twice", () => {
  it("stands down while the product's alt shield is up - and touches no baseline", async () => {
    markTranslationSaved(altTextSyncShieldId(PRODUCT));
    await reconcileExternalAltChanges(params());
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.findMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });

  it("stands down for ONE image under its own repair lock, the other is still handled", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([baseline(M1, "o1"), baseline(M2, "o2")]);
    markTranslationSaved(mediaAltLockId(PRODUCT, M1));
    await reconcileExternalAltChanges(
      params({
        content: new Map([
          [M1, { value: "a", digest: "n1" }],
          [M2, { value: "b", digest: "n2" }],
        ]),
      }),
    );
    expect(repairs).toHaveLength(1);
    expect(repairs[0].entries.every((e: any) => e.resourceId === M2)).toBe(true);
  });

  it("an alt the app stamped as its own a moment ago (the cache's recent-edit window) is left alone", async () => {
    db.productImage.findMany.mockResolvedValue([{ mediaId: M1, altTextModifiedAt: new Date() }]);
    await reconcileExternalAltChanges(params());
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });
});

describe("the marks of the save paths are the keys a repair watches", () => {
  it("the image manager's foreign alt save marks the bare MediaImage id (global layer) - the key a run watches per entry", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync("app/actions/content/alt-text.action.ts", "utf8");
    expect(source).toContain("markTranslationSaved(dbImage.mediaId)");
    expect(source).toContain("markTranslationSaved(marketId ? marketLayerLockId(mediaId) : mediaId)");
    // A market write marks the market variant, which a run (global rows only) deliberately does not watch.
  });
});

describe("review round 2", () => {
  it("a FAILED policy read writes NOTHING (DEFAULT_POLICY must not advance baselines)", async () => {
    policyRead.failed = true;
    await reconcileExternalAltChanges(params());
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });

  it("the market purge is an ALLOWLIST: only overrides Shopify reports outdated, never a failed market", async () => {
    await reconcileExternalAltChanges(
      params({
        failedMarketIds: ["gid://shopify/Market/2"],
        translations: [
          { mediaId: M1, locale: "en", altText: "A", marketId: "gid://shopify/Market/1", outdated: true },
          { mediaId: M1, locale: "en", altText: "B", marketId: "gid://shopify/Market/2", outdated: true },
          { mediaId: M1, locale: "en", altText: "C", marketId: "gid://shopify/Market/3", outdated: false },
          { mediaId: M1, locale: "en", altText: "D", marketId: "gid://shopify/Market/4" },
        ],
      }),
    );
    const only = (repairs[0] as any) && (await import("../../app/services/translations/stale-translation-sync.server")).repairStaleTranslations;
    const scope = ((only as any).mock.calls.at(-1) as any[])[3];
    expect([...scope.onlyOverrides]).toEqual([
      ["gid://shopify/MediaImage/11", "gid://shopify/Market/1", "en", "alt"].join("\u0000"),
    ]);
    expect(scope.currentOverrides).toBeUndefined();
  });
});

describe("a claim is handed back when a refresh was not delivered (onUndelivered)", () => {
  async function runTwoImages() {
    db.primaryDigestBaseline.findMany.mockResolvedValue([baseline(M1, "o1"), baseline(M2, "o2")]);
    states.byLocale = { en: { [M1]: { value: "old", outdated: true } } };
    await reconcileExternalAltChanges(
      params({
        foreignLocales: ["en"],
        content: new Map([
          [M1, { value: "a", digest: "n1" }],
          [M2, { value: "b", digest: "n2" }],
        ]),
        translations: [{ mediaId: M1, locale: "en", altText: "old", marketId: "", outdated: true }],
      }),
    );
    expect(repairs).toHaveLength(1);
    db.primaryDigestBaseline.updateMany.mockClear();
    const entry = (mediaId: string) => repairs[0].entries.find((e: any) => e.resourceId === mediaId);
    return { hook: repairs[0].target.onUndelivered as (e: any[], r: string) => Promise<void>, refresh: entry(M1), fill: entry(M2) };
  }
  const rolledBack = () =>
    (db.primaryDigestBaseline.updateMany.mock.calls as any[][]).map((c) => c[0].where.resourceId).sort();

  it("managedRefusal: EVERY image's claim goes back, fills included", async () => {
    const { hook, refresh, fill } = await runTwoImages();
    await hook([refresh, fill], "managedRefusal");
    expect(rolledBack()).toEqual([M1, M2]);
    const call = (db.primaryDigestBaseline.updateMany.mock.calls as any[][])[0][0];
    expect(call.where.digests).toEqual({ equals: { alt: expect.any(String) } });
  });

  it.each(["startFailed", "runFailed", "superseded", "purgeUnconfirmed"])("%s with a refresh: that image's claim goes back", async (reason) => {
    const { hook, refresh, fill } = await runTwoImages();
    await hook([refresh, fill], reason);
    expect(rolledBack()).toEqual([M1]);
  });

  it("notDelivered names ONE image: only that image goes back", async () => {
    const { hook, refresh } = await runTwoImages();
    await hook([refresh], "notDelivered");
    expect(rolledBack()).toEqual([M1]);
  });

  it("only FILL entries undelivered: the retry list owns them, nothing goes back", async () => {
    const { hook, fill } = await runTwoImages();
    await hook([fill], "notDelivered");
    expect(rolledBack()).toEqual([]);
  });

  it("delivered (hook never called): no claim is touched beyond the winning CAS", async () => {
    await runTwoImages();
    expect(rolledBack()).toEqual([]);
  });
});
