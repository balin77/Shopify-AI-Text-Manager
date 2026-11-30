/**
 * Options, option values and product metafields that changed OUTSIDE this app
 * (external-sub-resource-sync.server.ts): the per-GID digest baseline, the fill,
 * the refresh of what Shopify flags outdated, the single-line-text rule, the
 * brake, and the rules that our own saves are never proven twice and that this
 * entrance never deletes.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { db, policy, repairs, states, gate } = vi.hoisted(() => {
  const db = {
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
    repairs: [] as Array<{ target: any; entries: any[]; scope: any }>,
    // key -> locale -> id -> state; `null` answers = unreadable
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
vi.mock("../../app/services/translations/translation-change-policy.server", () => ({
  DEFAULT_POLICY: { sentinel: true },
  loadTranslationChangePolicy: vi.fn(async () => policy),
}));
vi.mock("../../app/services/translations/stale-translation-sync.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../app/services/translations/stale-translation-sync.server")>();
  return {
    ...actual,
    repairStaleTranslations: vi.fn(async (target: any, entries: any[], _policy: unknown, scope: any) => {
      repairs.push({ target, entries: [...entries], scope });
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

import { reconcileExternalSubResourceChanges } from "../../app/services/translations/external-sub-resource-sync.server";
import { markTranslationSaved } from "../../app/utils/translation-save-lock.server";
import {
  __pendingExternalRechecksForTests,
  __resetExternalRechecksForTests,
} from "../../app/services/translations/external-recheck.server";
import { subResourceExternalRunLockId, subResourceLockId, subResourceSyncShieldId } from "../../app/services/translations/translation-locks.shared";

const SHOP = "s.myshopify.com";
let PRODUCT = "gid://shopify/Product/1";
let productCounter = 0;
// Fresh ids per test: the "recently saved" marks live in a process-wide map.
let OPT = "gid://shopify/ProductOption/11";
let VAL = "gid://shopify/ProductOptionValue/12";
let MF = "gid://shopify/Metafield/13";
let MF2 = "gid://shopify/Metafield/14";

function params(over: Record<string, unknown> = {}) {
  return {
    client: { graphql: vi.fn() } as never,
    shop: SHOP,
    productId: PRODUCT,
    productTitle: "Box",
    content: new Map([[OPT, { value: "Grösse", digest: "D-new" }]]),
    translations: [] as any[],
    metafieldTypes: new Map<string, string>(),
    foreignLocales: ["en", "fr"],
    unreadLocales: [] as string[],
    primaryLocale: "de",
    ...over,
  } as Parameters<typeof reconcileExternalSubResourceChanges>[0];
}

const baseline = (id: string, key: string, digest: string) => ({ resourceId: id, digests: { [key]: digest } });

beforeEach(() => {
  vi.clearAllMocks();
  PRODUCT = `gid://shopify/Product/${++productCounter}`;
  OPT = `gid://shopify/ProductOption/${productCounter}1`;
  VAL = `gid://shopify/ProductOptionValue/${productCounter}2`;
  MF = `gid://shopify/Metafield/${productCounter}3`;
  MF2 = `gid://shopify/Metafield/${productCounter}4`;
  repairs.length = 0;
  states.byLocale = {};
  gate.refusal = null;
  gate.removeUnconfirmed = false;
  policy.purgeUnreconciledSurfaces = false;
  policy.autoTranslateExternalChanges = true;
  policy.autoTranslateDailyLimit = null;
  db.primaryDigestBaseline.findMany.mockResolvedValue([baseline(OPT, "name", "D-old")]);
  db.primaryDigestBaseline.updateMany.mockResolvedValue({ count: 1 });
  db.autoTranslateFillBudget.findUnique.mockResolvedValue(null);
  db.autoTranslateFillBudget.updateMany.mockResolvedValue({ count: 1 });
});

describe("rule one - no stored digest, no evidence", () => {
  it("an empty baseline table and a changed text translate NOTHING and only seed the row", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([]);
    const result = await reconcileExternalSubResourceChanges(params());
    expect(result.started).toBe(0);
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.createMany).toHaveBeenCalledWith({
      data: [{ shop: SHOP, resourceId: OPT, resourceType: "ProductOption", digests: { name: "D-new" } }],
      skipDuplicates: true,
    });
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });

  it("a row that exists WITHOUT this key is no evidence either - the key is added by compare-and-swap", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([{ resourceId: OPT, digests: { other: "x" } }]);
    await reconcileExternalSubResourceChanges(params());
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ resourceId: OPT, digests: { equals: { other: "x" } } }),
        data: { digests: { other: "x", name: "D-new" } },
      }),
    );
  });

  it("an unchanged digest does nothing at all", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([baseline(OPT, "name", "D-new")]);
    await reconcileExternalSubResourceChanges(params());
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.createMany).not.toHaveBeenCalled();
  });

  it("a failed baseline read neither acts nor writes", async () => {
    db.primaryDigestBaseline.findMany.mockRejectedValue(new Error("db down"));
    await reconcileExternalSubResourceChanges(params());
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.createMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });

  it("an EMPTY value is never evidence", async () => {
    await reconcileExternalSubResourceChanges(params({ content: new Map([[OPT, { value: "", digest: null }]]) }));
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });
});

describe("a text CLEARED outside (MEASURED 2026-11-30: listed with value \"\" and the digest of the empty string)", () => {
  const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
  const cleared = () => params({ content: new Map([[OPT, { value: "", digest: EMPTY_SHA }]]) });
  const held = () => [
    { resourceId: OPT, key: "name", locale: "en", value: "Size", marketId: "", outdated: true },
    { resourceId: OPT, key: "name", locale: "fr", value: "Taille", marketId: "", outdated: false },
  ];
  const removalRuns = () => repairs.filter((r) => r.entries.every((e: any) => e.reason === "primary-empty"));

  it("auto-translate on: removed, claimed first, no AI, no limit unit, no neverPurge", async () => {
    policy.autoTranslateDailyLimit = 100;
    await reconcileExternalSubResourceChanges({ ...cleared(), translations: held() });
    expect(removalRuns()).toHaveLength(1);
    expect(removalRuns()[0].entries.map((e: any) => [e.locale, e.primaryValue, e.resourceId, e.resourceType, e.key])).toEqual([
      ["en", "", OPT, "ProductOption", "name"],
      ["fr", "", OPT, "ProductOption", "name"],
    ]);
    expect(removalRuns()[0].target.neverPurge).toBe(false);
    expect(db.primaryDigestBaseline.updateMany).toHaveBeenCalledTimes(1);
    expect(db.autoTranslateFillBudget.updateMany).not.toHaveBeenCalled();
    expect(db.autoTranslateFillBudget.findUnique).not.toHaveBeenCalled();
  });

  it("auto-translate off + delete-on-change on: removed", async () => {
    policy.autoTranslateExternalChanges = false;
    policy.purgeUnreconciledSurfaces = true;
    await reconcileExternalSubResourceChanges({ ...cleared(), translations: held() });
    expect(removalRuns()).toHaveLength(1);
  });

  it("both off: the translations stay and only the baseline moves", async () => {
    policy.autoTranslateExternalChanges = false;
    await reconcileExternalSubResourceChanges({ ...cleared(), translations: held() });
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.updateMany).toHaveBeenCalledTimes(1);
  });

  it("both off with an UNREAD language: the baseline is held (not advanced to empty), so a later switch-on can still clean that language", async () => {
    policy.autoTranslateExternalChanges = false;
    policy.purgeUnreconciledSurfaces = false;
    await reconcileExternalSubResourceChanges({ ...cleared(), translations: held(), unreadLocales: ["fr"] });
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });

  it("no stored baseline: nothing is removed, nothing is seeded from the empty text", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([]);
    await reconcileExternalSubResourceChanges({ ...cleared(), translations: held() });
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.createMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });

  it("a MISSING key (no digest) is no evidence", async () => {
    await reconcileExternalSubResourceChanges({ ...params({ content: new Map([[OPT, { value: "", digest: null }]]) }), translations: held() });
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });

  it("a locale whose read failed loses nothing and the baseline is held", async () => {
    await reconcileExternalSubResourceChanges({ ...cleared(), translations: held(), unreadLocales: ["fr"] });
    expect(removalRuns()[0].entries.map((e: any) => e.locale)).toEqual(["en"]);
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });

  it("an UNCONFIRMED removal hands the claim back", async () => {
    gate.removeUnconfirmed = true;
    await reconcileExternalSubResourceChanges({ ...cleared(), translations: held() });
    const calls = db.primaryDigestBaseline.updateMany.mock.calls as any[];
    expect(calls).toHaveLength(2);
    expect(calls[1][0]).toMatchObject({ where: { digests: { equals: { name: EMPTY_SHA } } }, data: { digests: { name: "D-old" } } });
  });

  it("the empty text never reaches the AI", async () => {
    await reconcileExternalSubResourceChanges({ ...cleared(), translations: [] });
    expect(repairs.filter((r) => r.entries.some((e: any) => e.filled || e.reason !== "primary-empty"))).toEqual([]);
  });

  it("a save of ours in flight stands the entrance down", async () => {
    markTranslationSaved(subResourceLockId(PRODUCT));
    await reconcileExternalSubResourceChanges({ ...cleared(), translations: held() });
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });
});

describe("a moved digest", () => {
  it("FILLS the languages that hold nothing: entries name the sub-resource's own GID, type and key", async () => {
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
    const result = await reconcileExternalSubResourceChanges(
      params({ translations: [{ resourceId: OPT, key: "name", locale: "en", value: "Size", marketId: "", outdated: false }] }),
    );
    expect(order).toEqual(["claim", "unit"]);
    expect(result.started).toBe(1);
    expect(repairs).toHaveLength(1);
    expect(repairs[0].entries).toHaveLength(1);
    expect(repairs[0].entries[0]).toMatchObject({
      locale: "fr",
      key: "name",
      resourceId: OPT,
      resourceType: "ProductOption",
      filled: true,
    });
    expect(repairs[0].target).toMatchObject({
      resourceId: PRODUCT,
      resourceType: "Product",
      lockId: subResourceExternalRunLockId(PRODUCT),
      neverPurge: true,
      recheckBeforeWrite: true,
      translateAs: { kind: "values", sourceLocale: "de" },
    });
    expect(repairs[0].scope.keysByResource.get(OPT)).toEqual(new Set(["name"]));
  });

  it("the run also watches the card's sync shield, so a primary card save supersedes it", async () => {
    await reconcileExternalSubResourceChanges(params());
    expect(repairs[0].target.entryLockOf(OPT)).toBe(subResourceSyncShieldId(PRODUCT));
  });

  it("refreshes an EXISTING translation only when Shopify flags it outdated", async () => {
    states.byLocale = { en: { [OPT]: { value: "Old", outdated: true } } };
    await reconcileExternalSubResourceChanges(
      params({
        foreignLocales: ["en"],
        translations: [{ resourceId: OPT, key: "name", locale: "en", value: "Old", marketId: "", outdated: true }],
      }),
    );
    expect(repairs).toHaveLength(1);
    expect(repairs[0].entries[0]).toMatchObject({ locale: "en", resourceId: OPT });
    expect(repairs[0].entries[0].filled).toBeUndefined();
  });

  it("leaves a translation that is NOT outdated alone and still records the digest by compare-and-swap", async () => {
    await reconcileExternalSubResourceChanges(
      params({
        translations: [
          { resourceId: OPT, key: "name", locale: "en", value: "A", marketId: "", outdated: false },
          { resourceId: OPT, key: "name", locale: "fr", value: "B", marketId: "", outdated: false },
        ],
      }),
    );
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ resourceId: OPT, digests: { equals: { name: "D-old" } } }),
        data: { digests: { name: "D-new" } },
      }),
    );
  });

  it("Shopify is asked AGAIN: a language delivered meanwhile is not filled", async () => {
    states.byLocale = { en: { [OPT]: { value: "Delivered", outdated: false } }, fr: {} };
    await reconcileExternalSubResourceChanges(params());
    expect(repairs[0].entries.map((e) => e.locale)).toEqual(["fr"]);
  });

  it("a locale whose READ failed holds the whole sub-resource: no claim, no entry, baseline untouched", async () => {
    await reconcileExternalSubResourceChanges(params({ unreadLocales: ["fr"] }));
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });

  it("an answer that cannot be read HOLDS the baseline and fills nothing", async () => {
    states.byLocale = { en: null, fr: null };
    await reconcileExternalSubResourceChanges(params());
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });

  it("a lost claim drops the work and writes no baseline", async () => {
    db.primaryDigestBaseline.updateMany.mockResolvedValue({ count: 0 });
    await reconcileExternalSubResourceChanges(params());
    expect(repairs).toEqual([]);
    expect(db.autoTranslateFillBudget.updateMany).not.toHaveBeenCalled();
  });

  it("with auto-translate OFF the change is only RECORDED - never replayed later", async () => {
    policy.autoTranslateExternalChanges = false;
    await reconcileExternalSubResourceChanges(params());
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { digests: { name: "D-new" } } }),
    );
  });

  it("one product is ONE run and ONE unit however many sub-resources moved", async () => {
    policy.autoTranslateDailyLimit = 100;
    db.primaryDigestBaseline.findMany.mockResolvedValue([
      baseline(OPT, "name", "o1"),
      baseline(VAL, "name", "o2"),
      baseline(MF, "value", "o3"),
    ]);
    const result = await reconcileExternalSubResourceChanges(
      params({
        content: new Map([
          [OPT, { value: "a", digest: "n1" }],
          [VAL, { value: "b", digest: "n2" }],
          [MF, { value: "c", digest: "n3" }],
        ]),
        metafieldTypes: new Map([[MF, "single_line_text_field"]]),
      }),
    );
    expect(result.started).toBe(1);
    expect(db.autoTranslateFillBudget.updateMany).toHaveBeenCalledTimes(1);
    expect(repairs).toHaveLength(1);
    const byId = new Map(repairs[0].entries.map((e) => [`${e.resourceId}|${e.locale}`, e]));
    expect(byId.get(`${OPT}|en`)).toMatchObject({ resourceType: "ProductOption", key: "name" });
    expect(byId.get(`${VAL}|fr`)).toMatchObject({ resourceType: "ProductOptionValue", key: "name" });
    expect(byId.get(`${MF}|fr`)).toMatchObject({ resourceType: "Metafield", key: "value" });
  });
});

describe("only single-line metafield text is translated", () => {
  const movedMetafield = (type: string | undefined) => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([baseline(MF, "value", "o")]);
    return params({
      content: new Map([[MF, { value: "line one line two", digest: "n" }]]),
      metafieldTypes: type === undefined ? new Map() : new Map([[MF, type]]),
    });
  };

  it.each([["multi_line_text_field"], ["list.single_line_text_field"], ["json"], [undefined]])(
    "type %s: no entry, but the baseline still advances (nothing is replayed later)",
    async (type) => {
      await reconcileExternalSubResourceChanges(movedMetafield(type as string | undefined));
      expect(repairs).toEqual([]);
      expect(db.primaryDigestBaseline.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: { digests: { value: "n" } } }),
      );
      expect(db.autoTranslateFillBudget.updateMany).not.toHaveBeenCalled();
    },
  );

  it("single_line_text_field is translated", async () => {
    await reconcileExternalSubResourceChanges(movedMetafield("single_line_text_field"));
    expect(repairs).toHaveLength(1);
    expect(repairs[0].entries.every((e) => e.resourceType === "Metafield" && e.key === "value")).toBe(true);
  });

  it("a sibling that is translatable is not held back by a multi-line one", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([baseline(MF, "value", "o"), baseline(MF2, "value", "o2")]);
    await reconcileExternalSubResourceChanges(
      params({
        content: new Map([
          [MF, { value: "x\ny", digest: "n" }],
          [MF2, { value: "plain", digest: "n2" }],
        ]),
        metafieldTypes: new Map([
          [MF, "multi_line_text_field"],
          [MF2, "single_line_text_field"],
        ]),
      }),
    );
    expect([...new Set(repairs[0].entries.map((e) => e.resourceId))]).toEqual([MF2]);
  });
});

describe("our own saves are never proven twice", () => {
  it.each([
    ["the repair lock", (p: string) => subResourceLockId(p)],
    ["the sync shield of an interactive write", (p: string) => subResourceSyncShieldId(p)],
  ])("%s stands the entrance down WITHOUT touching any baseline", async (_name, keyOf) => {
    markTranslationSaved(keyOf(PRODUCT));
    await reconcileExternalSubResourceChanges(params());
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.findMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.createMany).not.toHaveBeenCalled();
  });

  it("a sub-resource GID's own mark skips only that one", async () => {
    markTranslationSaved(OPT);
    db.primaryDigestBaseline.findMany.mockResolvedValue([baseline(OPT, "name", "o"), baseline(VAL, "name", "o2")]);
    await reconcileExternalSubResourceChanges(
      params({
        content: new Map([
          [OPT, { value: "a", digest: "n" }],
          [VAL, { value: "b", digest: "n2" }],
        ]),
      }),
    );
    expect([...new Set(repairs[0].entries.map((e) => e.resourceId))]).toEqual([VAL]);
  });
});

describe("a stand-down plans ONE delayed re-check of the product (cp-testbericht 3.2)", () => {
  it("the product-wide lock and a sub-resource's own mark each plan one re-check, deduplicated", async () => {
    __resetExternalRechecksForTests();
    markTranslationSaved(subResourceSyncShieldId(PRODUCT));
    await reconcileExternalSubResourceChanges(params());
    await reconcileExternalSubResourceChanges(params());
    expect(__pendingExternalRechecksForTests("s.myshopify.com")).toBe(1);
    __resetExternalRechecksForTests();
    markTranslationSaved(OPT);
    await reconcileExternalSubResourceChanges(params());
    expect(__pendingExternalRechecksForTests("s.myshopify.com")).toBe(1);
    __resetExternalRechecksForTests();
  });
});

describe("the brake", () => {
  it("a spent daily limit refuses BEFORE any claim and leaves the row alone (no retry list serves this surface)", async () => {
    policy.autoTranslateDailyLimit = 5;
    db.autoTranslateFillBudget.findUnique.mockResolvedValue({ used: 5 });
    await reconcileExternalSubResourceChanges(params());
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
    expect(db.autoTranslateRetry.upsert).not.toHaveBeenCalled();
  });

  it("the unit refused after the claim TAKES THE CLAIM BACK", async () => {
    policy.autoTranslateDailyLimit = 5;
    db.autoTranslateFillBudget.updateMany.mockResolvedValue({ count: 0 });
    await reconcileExternalSubResourceChanges(params());
    expect(repairs).toEqual([]);
    const calls = db.primaryDigestBaseline.updateMany.mock.calls as any[][];
    expect(calls).toHaveLength(2);
    expect(calls[0][0].data).toEqual({ digests: { name: "D-new" } });
    expect(calls[1][0].where.digests).toEqual({ equals: { name: "D-new" } });
    expect(calls[1][0].data).toEqual({ digests: { name: "D-old" } });
  });

  it("a MANAGED refusal stands down before any claim, writes no baseline and is made visible", async () => {
    gate.refusal = "budgetExceeded";
    await reconcileExternalSubResourceChanges(params());
    expect(repairs).toEqual([]);
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
    expect((db.task.create.mock.calls.at(-1) as any[])[0].data.error).toBe("managed_ai_refused:budgetExceeded");
  });
});

describe("what the run could not deliver", () => {
  it("takes the claim back for a FILL too (no retry list serves this surface), per sub-resource", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([baseline(OPT, "name", "o1"), baseline(VAL, "name", "o2")]);
    await reconcileExternalSubResourceChanges(
      params({
        content: new Map([
          [OPT, { value: "a", digest: "n1" }],
          [VAL, { value: "b", digest: "n2" }],
        ]),
      }),
    );
    db.primaryDigestBaseline.updateMany.mockClear();
    const entries = repairs[0].entries;
    await repairs[0].target.onUndelivered(
      entries.filter((e) => e.resourceId === VAL),
      "notDelivered",
    );
    const calls = db.primaryDigestBaseline.updateMany.mock.calls as any[][];
    expect(calls).toHaveLength(1);
    expect(calls[0][0].where).toMatchObject({ resourceId: VAL, digests: { equals: { name: "n2" } } });
    expect(calls[0][0].data).toEqual({ digests: { name: "o2" } });
  });

  it("a managed refusal inside the run takes EVERY claim back", async () => {
    db.primaryDigestBaseline.findMany.mockResolvedValue([baseline(OPT, "name", "o1"), baseline(VAL, "name", "o2")]);
    await reconcileExternalSubResourceChanges(
      params({
        content: new Map([
          [OPT, { value: "a", digest: "n1" }],
          [VAL, { value: "b", digest: "n2" }],
        ]),
      }),
    );
    db.primaryDigestBaseline.updateMany.mockClear();
    await repairs[0].target.onUndelivered([], "managedRefusal");
    expect(db.primaryDigestBaseline.updateMany).toHaveBeenCalledTimes(2);
  });
});

describe("this entrance never deletes", () => {
  it("asks the repair for neverPurge and purges only a market override Shopify reports outdated", async () => {
    await reconcileExternalSubResourceChanges(
      params({
        translations: [
          { resourceId: OPT, key: "name", locale: "fr", value: "x", marketId: "gid://shopify/Market/1", outdated: true },
          { resourceId: OPT, key: "name", locale: "fr", value: "y", marketId: "gid://shopify/Market/2", outdated: false },
          { resourceId: OPT, key: "name", locale: "fr", value: "z", marketId: "gid://shopify/Market/3", outdated: true },
        ],
        failedMarketIds: ["gid://shopify/Market/3"],
      }),
    );
    expect(repairs[0].target.neverPurge).toBe(true);
    expect([...repairs[0].scope.onlyOverrides]).toHaveLength(1);
    expect([...repairs[0].scope.onlyOverrides][0]).toContain("gid://shopify/Market/1");
  });
});
