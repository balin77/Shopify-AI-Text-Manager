/**
 * Unit tests — the sync-side stale-translation reconciliation.
 *
 * These cover the two paths where a bug costs the merchant translation content
 * that cannot be recovered:
 *   - the removal must be scoped per LOCALE (translationsRemove takes keys ×
 *     locales as a cross product, so sending the union deletes translations
 *     nobody flagged), and a local row may only go once Shopify confirms it;
 *   - a translation Shopify CONFIRMED must never end up in the purge fallback
 *     because the local mirror write failed afterwards.
 *
 * Shopify, the database and the AI provider are mocked (image-operations.test.ts
 * convention); the module's own logic is real.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { db, shopify, ai, policy } = vi.hoisted(() => {
  const db = {
    contentTranslation: {
      deleteMany: vi.fn(async () => ({ count: 1 })),
      upsert: vi.fn(async () => ({})),
      // Only the kept-handle acknowledgement uses it: a digest advance with the
      // value untouched.
      updateMany: vi.fn(async (_args?: unknown) => ({ count: 1 })),
      // Takes the query: the market-override purge asks this same table for
      // `marketId: { not: "" }`, so a fake that ignores `where` would answer the
      // detection's rows to both and issue removals nobody asked for.
      findMany: vi.fn(
        async (
          _args?: unknown,
        ): Promise<Array<{ resourceId?: string; key: string; locale: string; marketId?: string }>> => [],
      ),
    },
    productImageAltTranslation: {
      findMany: vi.fn(async (): Promise<Array<{ imageId: string; locale: string }>> => []),
      deleteMany: vi.fn(async () => ({ count: 0 })),
      upsert: vi.fn(async () => ({})),
    },
    // The alt mirror resolves the cache row FRESH on every operation — a
    // product sync deletes and recreates these rows, so a captured id is
    // dangling by the time a detached run writes (see the mirror's head
    // comment). The fake answers the CURRENT state of the table.
    productImage: {
      findMany: vi.fn(
        async (_args?: unknown): Promise<Array<{ id: string; mediaId: string | null }>> => [],
      ),
      // The alt retry resolves the owning product of a MediaImage row.
      findFirst: vi.fn(async (_args?: unknown): Promise<any> => null),
    },
    mediaLibraryImage: { findFirst: vi.fn(async (_args?: unknown): Promise<any> => null) },
    // The gate's second baseline, one row per resource. Default: no row — the
    // state of every resource right after the deploy.
    primaryDigestBaseline: {
      findUnique: vi.fn(async (_args?: unknown): Promise<{ digests: unknown } | null> => null),
      // The drift sweep's one baseline query per type.
      findMany: vi.fn(async (_args?: unknown): Promise<any[]> => []),
      upsert: vi.fn(async (_args?: unknown) => ({})),
      // The compare-and-swap claim. Default: won.
      updateMany: vi.fn(async (_args?: unknown): Promise<{ count: number }> => ({ count: 1 })),
      // The full product sync's CREATE-ONLY seed.
      createMany: vi.fn(async (_args?: unknown) => ({ count: 1 })),
    },
    // The brake: `used` is what the conditional increment compares against.
    autoTranslateFillBudget: {
      createMany: vi.fn(async (_args?: unknown) => ({ count: 1 })),
      updateMany: vi.fn(async (_args?: unknown): Promise<{ count: number }> => ({ count: 1 })),
      // Only the cheap "already spent?" pre-check reads it; `used` is what it
      // compares. Default: no row — nothing spent.
      findUnique: vi.fn(async (_args?: unknown): Promise<{ used: number } | null> => null),
    },
    // The refusal count: ONE conditional-append statement returning the number
    // of distinct refused resources, so the array never travels.
    $queryRaw: vi.fn(async (..._args: unknown[]): Promise<Array<{ refused: number }>> => [{ refused: 1 }]),
    // The retry list (translation-retry.server.ts).
    autoTranslateRetry: {
      findUnique: vi.fn(async (_args?: unknown): Promise<any> => null),
      upsert: vi.fn(async (_args?: unknown) => ({})),
      update: vi.fn(async (_args?: unknown) => ({})),
      delete: vi.fn(async (_args?: unknown) => ({})),
    },
    aISettings: { findUnique: vi.fn(async () => ({ preferredProvider: "claude" })) },
    // The retry settle is one interactive transaction; the fake runs it on itself.
    $transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>): Promise<unknown> => cb(db)),
    aIInstructions: { findUnique: vi.fn(async () => null) },
    task: {
      // Echoes the id the caller minted: the repair hands that id back before
      // the detached run exists, so the row has to carry it.
      create: vi.fn(async (args?: { data?: { id?: string } }) => ({ id: args?.data?.id ?? "task-1" })),
      update: vi.fn(async () => ({})),
      upsert: vi.fn(async (_args?: unknown) => ({})),
      // The per-day de-duplication of managed-AI stand-down rows.
      findFirst: vi.fn(async (_args?: unknown): Promise<{ id: string } | null> => null),
      findUnique: vi.fn(async (_args?: unknown): Promise<{ createdAt: Date } | null> => ({
        createdAt: new Date(),
      })),
      delete: vi.fn(async (_args?: unknown) => ({})),
    },
  };
  const shopify = {
    /** locale → keys Shopify confirms it removed. Default: everything asked for. */
    removeConfirms: null as null | Record<string, string[]>,
    removeCalls: [] as Array<{ keys: string[]; locale: string }>,
    /** Which Shopify RESOURCE each remove/register call addressed — a group can
     *  span several, and both mutations take exactly one. */
    removeTargets: [] as string[],
    registerTargets: [] as string[],
    /** Non-global layers a removal addressed — the market-override purge. */
    removeMarkets: [] as string[],
    /** The gap re-reads: what the folded removal did not echo back. */
    rereadCalls: [] as Array<{ keys: string[]; locale: string }>,
    rereadConfirms: null as null | Record<string, string[]>,
    registerConfirms: null as null | string[],
    registerCalls: [] as Array<{ key: string; locale: string; value: string }>,
    /** The foreign-URL redirects a handle re-translation asked for. */
    redirectCalls: [] as Array<{ from: string; to: string }>,
  };
  const ai = {
    translate: vi.fn(async () => ({})) as any,
    translateValues: vi.fn(async () => []) as any,
  };
  const policy = {
    purgeOnPrimaryChange: true,
    purgeUnreconciledSurfaces: true,
    autoTranslateExternalChanges: false,
    autoTranslateHandles: false,
    autoTranslateDailyLimit: null as number | null,
    plan: "max",
  };
  return { db, shopify, ai, policy };
});

vi.mock("../../app/db.server", () => ({ db, default: db }));

// The managed-AI gate's static decision. `null` = the real resolver (which, for
// the fake settings above, answers BYO `noKey` — no stand-down).
const gate = vi.hoisted(() => ({ refusal: null as null | string, pass: 0 }));
vi.mock("../../app/services/ai/ai-credentials.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../app/services/ai/ai-credentials.server")>();
  return {
    ...actual,
    resolveAiCredentials: vi.fn((args: Parameters<typeof actual.resolveAiCredentials>[0]) =>
      gate.refusal && gate.pass-- <= 0
        ? ({ ok: false, reason: gate.refusal } as never)
        : actual.resolveAiCredentials(args),
    ),
  };
});

vi.mock("../../app/services/translations/verified-translations.server", async (importOriginal) => ({
  // The REAL local mirror helper: it only touches the db it is handed.
  mirrorProductMediaAlt: (
    (await importOriginal()) as typeof import("../../app/services/translations/verified-translations.server")
  ).mirrorProductMediaAlt,
  LOCALE_KEY_SEP: "\u0000",
  // The gap path: keys the folded multi-locale call did not echo go through
  // `removeAndVerify`, which RE-READS before giving up.
  removeAndVerify: vi.fn(async (_gw: unknown, _id: string, keys: string[], locale: string) => {
    shopify.rereadCalls.push({ keys, locale });
    const confirmed = shopify.rereadConfirms ? (shopify.rereadConfirms[locale] ?? []) : [];
    return { confirmedKeys: new Set(confirmed), userErrors: [] };
  }),
  // The purge folds locales that ask for exactly the same keys into ONE call,
  // so the fake records one entry PER LOCALE to keep the assertions about
  // "each locale's own keys" meaningful.
  removeAndVerifyAcrossLocales: vi.fn(
    async (_gw: unknown, resourceId: string, keys: string[], locales: string[], marketId?: string) => {
      shopify.removeTargets.push(resourceId);
      if (marketId) shopify.removeMarkets.push(marketId);
      const confirmedPairs = new Set<string>();
      for (const locale of locales) {
        shopify.removeCalls.push({ keys, locale });
        const confirmed = shopify.removeConfirms ? (shopify.removeConfirms[locale] ?? []) : keys;
        for (const key of confirmed) {
          if (keys.includes(key)) confirmedPairs.add(`${locale}\u0000${key}`);
        }
      }
      return { confirmedPairs, userErrors: [] };
    },
  ),
  registerAndVerify: vi.fn(
    async (_gw: unknown, resourceId: string, inputs: Array<{ key: string; locale: string; value: string }>) => {
      registerGateways.push(_gw);
      for (const input of inputs) {
        shopify.registerCalls.push(input);
        shopify.registerTargets.push(resourceId);
      }
      const confirmed = shopify.registerConfirms ?? inputs.map((i) => i.key);
      return {
        confirmedKeys: new Set(confirmed),
        // What Shopify STORED — the value a redirect's target is built from.
        confirmedValues: new Map(
          inputs.filter((i) => confirmed.includes(i.key)).map((i) => [i.key, i.value]),
        ),
        userErrors: [],
      };
    },
  ),
}));

// The shop's redirect table as the slug guard sees it: `null` = the lookup fails.
const redirectTable = vi.hoisted(() => ({ rows: [] as Array<{ path: string; target: string }> | null }));
vi.mock("../../app/services/seo/redirects.service", () => ({
  listRedirects: vi.fn(async () => {
    if (redirectTable.rows === null) throw new Error("Throttled");
    return { redirects: redirectTable.rows, hasNextPage: false, endCursor: null };
  }),
}));

vi.mock("../../app/services/seo/handle-redirect.server", () => ({
  applyTranslatedHandleRedirect: vi.fn(async (_admin: unknown, _shop: string, request: any) => {
    shopify.redirectCalls.push({
      from: request.previousTranslatedHandle,
      to: request.nextTranslatedHandle,
    });
    return { created: true, noteCode: "created" as const };
  }),
  handleTakenByOtherResource: vi.fn(async () => false),
}));

// The PRODUCTION resolver factory, so the wiring that attaches it
// (`withHandleResolver`) is exercised by a test that passes no resolver of its
// own. `factory.resolver` is what the built resolver answers; null = no
// redirect possible.
const factory = vi.hoisted(() => ({
  built: 0,
  resolver: null as null | ((...args: unknown[]) => Promise<unknown>),
}));
vi.mock("../../app/services/translations/handle-retranslation.server", () => ({
  makeHandleRedirectResolver: vi.fn(() => {
    factory.built++;
    return async (...args: unknown[]) => (factory.resolver ? factory.resolver(...args) : null);
  }),
}));

// The detached run's client. With expiring offline tokens it must NOT keep the
// request's client (dead by the time a long or queued run writes); with them
// off it must keep it, byte for byte (offline-admin.server.ts).
const refreshing = vi.hoisted(() => ({ client: { graphql: async () => ({}) }, built: 0 }));
vi.mock("../../app/utils/offline-admin.server", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../app/utils/offline-admin.server")>();
  const { expiringOfflineTokensEnabled } = await import("../../app/utils/offline-token-flags.server");
  const createRefreshingAdmin = vi.fn(() => {
    refreshing.built++;
    return refreshing.client;
  });
  return {
    ...real,
    createRefreshingAdmin,
    // The real `backgroundAdmin` calls its module-local createRefreshingAdmin,
    // which the spread above cannot replace — same decision, mocked builder.
    backgroundAdmin: <T,>(_shop: string, captured: T): T => {
      if (!expiringOfflineTokensEnabled()) return captured;
      if (real.isSelfRefreshingAdminClient(captured)) return captured;
      return createRefreshingAdmin() as unknown as T;
    },
  };
});
const registerGateways = vi.hoisted(() => [] as unknown[]);

const policyRead = vi.hoisted(() => ({ failed: false, sentinel: { sentinel: true } }));
vi.mock("../../app/services/translations/translation-change-policy.server", () => ({
  DEFAULT_POLICY: policyRead.sentinel,
  loadTranslationChangePolicy: vi.fn(async () => (policyRead.failed ? policyRead.sentinel : policy)),
  isPurgeOnPrimaryChangeEnabled: vi.fn(async () => policy.purgeOnPrimaryChange),
}));

vi.mock("../../src/services/translation.service", () => ({
  TranslationService: class {
    translateProduct(...args: unknown[]) {
      return ai.translate(...args);
    }
    translateValues(...args: unknown[]) {
      return ai.translateValues(...args);
    }
  },
}));

import {
  setReadBackRetryDelaysForTests,
  productImageAltMirror,
  featuredImageAltMirror,
  reconcileStaleTranslations,
  reconcileAfterPrimarySave,
  recordOwnSubResourceBaselines,
  repairStaleTranslations,
  localeStatesOnShopify,
  recordOwnMediaAltBaselines,
  reconcileFeaturedAlt,
  advanceFeaturedAltBaseline,
  retryAutoTranslation,
  awaitDetachedRetranslations,
  IN_APP_RETRANSLATED_RESOURCE_TYPES,
} from "../../app/services/translations/stale-translation-sync.server";
import {
  __pendingExternalRechecksForTests,
  __resetExternalRechecksForTests,
} from "../../app/services/translations/external-recheck.server";
import { markSelfRefreshingAdminClient } from "../../app/utils/offline-admin.server";
import { digestBaselineKey } from "../../app/services/translations/stale-translations.shared";
import { ManagedAiRefusedError } from "../../src/services/ai.service";
import {
  markTranslationSaved,
  isTranslationRecentlySaved,
} from "../../app/utils/translation-save-lock.server";
import { altRepairLocks, featuredAltLockId } from "../../app/services/translations/translation-locks.shared";

const SHOP = "test.myshopify.com";
const OLD = "digest-old";
const NEW = "digest-new";

// A fresh resource id per test: a successful reconciliation marks its resource
// as "just written" (translation-save-lock), which deliberately makes the next
// reconciliation of the SAME resource bail — sharing one id across tests would
// have every case after the first silently do nothing.
let nextProductId = 0;
const freshProduct = () => `gid://shopify/Product/${++nextProductId}`;

/** A reconcile call where `title` (de) and `body_html` (fr) are the stale set. */
function baseParams(over: Record<string, unknown> = {}) {
  return {
    client: { graphql: vi.fn() } as never,
    shop: SHOP,
    resourceId: freshProduct(),
    resourceType: "Product",
    contentKind: "product" as const,
    resourceTitle: "Box",
    translations: [
      { key: "title", value: "Titre", locale: "de", marketId: "", outdated: true },
      { key: "body_html", value: "Corps", locale: "fr", marketId: "", outdated: true },
    ],
    primaryContent: {
      title: { value: "Box", digest: NEW },
      body_html: { value: "<p>Box</p>", digest: NEW },
    },
    previousDigests: {
      [digestBaselineKey("de", "title")]: OLD,
      [digestBaselineKey("fr", "body_html")]: OLD,
    },
    ...over,
  };
}

beforeEach(() => {
  policyRead.failed = false;
  shopify.removeCalls = [];
  shopify.registerCalls = [];
  shopify.removeTargets = [];
  shopify.removeMarkets = [];
  shopify.registerTargets = [];
  shopify.rereadCalls = [];
  shopify.rereadConfirms = null;
  shopify.removeConfirms = null;
  shopify.registerConfirms = null;
  policy.purgeOnPrimaryChange = true;
  policy.purgeUnreconciledSurfaces = true;
  policy.autoTranslateExternalChanges = false;
  policy.autoTranslateHandles = false;
  policy.autoTranslateDailyLimit = null;
  db.autoTranslateRetry.findUnique.mockReset();
  db.autoTranslateRetry.findUnique.mockResolvedValue(null);
  db.autoTranslateRetry.upsert.mockClear();
  db.autoTranslateRetry.update.mockClear();
  db.autoTranslateRetry.delete.mockClear();
  shopify.redirectCalls = [];
  redirectTable.rows = [];
  db.contentTranslation.deleteMany.mockClear();
  db.contentTranslation.upsert.mockClear();
  db.contentTranslation.updateMany.mockClear();
  db.productImage.findMany.mockClear();
  db.productImage.findMany.mockResolvedValue([]);
  db.productImageAltTranslation.upsert.mockClear();
  db.productImageAltTranslation.upsert.mockImplementation(async () => ({}));
  db.productImageAltTranslation.findMany.mockClear();
  db.productImageAltTranslation.findMany.mockResolvedValue([]);
  db.productImageAltTranslation.deleteMany.mockClear();
  db.task.create.mockClear();
  db.task.create.mockImplementation(async (args?: { data?: { id?: string } }) => ({
    id: args?.data?.id ?? "task-1",
  }));
  db.task.update.mockClear();
  db.task.upsert.mockClear();
  db.task.findFirst.mockReset();
  db.task.findFirst.mockResolvedValue(null);
  db.task.delete.mockClear();
  gate.refusal = null;
  gate.pass = 0;
  db.primaryDigestBaseline.findUnique.mockReset();
  db.primaryDigestBaseline.findUnique.mockResolvedValue(null);
  db.primaryDigestBaseline.upsert.mockClear();
  db.primaryDigestBaseline.updateMany.mockReset();
  db.primaryDigestBaseline.updateMany.mockResolvedValue({ count: 1 });
  db.autoTranslateFillBudget.createMany.mockClear();
  db.autoTranslateFillBudget.updateMany.mockReset();
  db.autoTranslateFillBudget.updateMany.mockResolvedValue({ count: 1 });
  db.autoTranslateFillBudget.findUnique.mockReset();
  db.autoTranslateFillBudget.findUnique.mockResolvedValue(null);
  db.$queryRaw.mockReset();
  db.$queryRaw.mockResolvedValue([{ refused: 1 }]);
  db.contentTranslation.upsert.mockImplementation(async () => ({}));
  ai.translate = vi.fn(async () => ({}));
  ai.translateValues = vi.fn(async (values: string[]) => values.map((v) => `xx-${v}`));
});

describe("purge path", () => {
  it("folds locales that ask for the SAME keys into one call", async () => {
    // `translationsRemove` takes keys x locales as a cross product, so locales
    // whose stale key set is identical — the common case by far — go in one
    // call. Twelve metafields on an eight-locale shop would otherwise be 96
    // sequential removals inside the merchant's save request.
    shopify.removeConfirms = null;
    const id = freshProduct();
    await reconcileStaleTranslations(
      baseParams({
        resourceId: id,
        translations: [
          { key: "title", value: "T", locale: "de", marketId: "", outdated: true },
          { key: "title", value: "T", locale: "fr", marketId: "", outdated: true },
        ],
        previousDigests: {
          [digestBaselineKey("de", "title")]: OLD,
          [digestBaselineKey("fr", "title")]: OLD,
        },
      }),
    );

    // One Shopify call, both locales on it.
    expect(shopify.removeTargets).toEqual([id]);
    expect(shopify.removeCalls.map((c) => c.locale).sort()).toEqual(["de", "fr"]);
  });

  it("removes each locale's OWN keys, never the union across locales", async () => {
    // title is stale in de, body_html in fr. Sending {title, body_html} × {de, fr}
    // would delete fr's current title and de's current body_html on Shopify.
    const result = await reconcileStaleTranslations(baseParams());

    expect(result.removed).toBe(2);
    expect(shopify.removeCalls).toHaveLength(2);
    expect(shopify.removeCalls.find((c) => c.locale === "de")?.keys).toEqual(["title"]);
    expect(shopify.removeCalls.find((c) => c.locale === "fr")?.keys).toEqual(["body_html"]);
  });

  it("deletes the local row only for keys Shopify confirmed", async () => {
    shopify.removeConfirms = { de: ["title"], fr: [] }; // fr silently no-ops
    await reconcileStaleTranslations(baseParams());

    const deletes = db.contentTranslation.deleteMany.mock.calls.map((c: any[]) => c[0].where);
    expect(deletes).toHaveLength(1);
    expect(deletes[0]).toMatchObject({ locale: "de", key: { in: ["title"] }, marketId: "" });
  });

  it("RE-READS a key the removal did not echo, instead of keeping the row forever", async () => {
    // `translationsRemove` echoes what it DELETED, so a key that carried
    // nothing on Shopify — a mirror row written when the register found no
    // digest — comes back empty. Without the re-read its local row survives
    // forever and the editor keeps serving a foreign value for a cleared field.
    shopify.removeConfirms = { de: [], fr: [] };
    shopify.rereadConfirms = { de: ["title"], fr: [] };

    const result = await reconcileStaleTranslations(baseParams());

    expect(shopify.rereadCalls.find((c) => c.locale === "de")?.keys).toEqual(["title"]);
    // Confirmed by the READ, so the local row goes; fr confirmed nothing and
    // keeps its row.
    expect(result.removed).toBe(1);
    const deletes = db.contentTranslation.deleteMany.mock.calls.map((c: any[]) => c[0].where);
    expect(deletes).toHaveLength(1);
    expect(deletes[0]).toMatchObject({ locale: "de", key: { in: ["title"] } });
  });

  it("does nothing at all when the merchant switched the purge off", async () => {
    policy.purgeOnPrimaryChange = false;
    const result = await reconcileStaleTranslations(baseParams());

    expect(result).toEqual({ removed: 0, retranslating: 0 });
    expect(shopify.removeCalls).toEqual([]);
    expect(db.contentTranslation.deleteMany).not.toHaveBeenCalled();
  });

  it("touches nothing when this sync saw no digest change", async () => {
    const result = await reconcileStaleTranslations(
      baseParams({
        previousDigests: {
          [digestBaselineKey("de", "title")]: NEW,
          [digestBaselineKey("fr", "body_html")]: NEW,
        },
      }),
    );
    expect(result).toEqual({ removed: 0, retranslating: 0 });
    expect(shopify.removeCalls).toEqual([]);
  });
});

describe("auto-translation path (Max)", () => {
  beforeEach(() => {
    // The real policy forces the purge switch off whenever auto-translation is
    // in force, so that is the pair these tests run under.
    policy.autoTranslateExternalChanges = true;
    policy.purgeOnPrimaryChange = false;
  });

  it("registers the re-translation instead of purging", async () => {
    ai.translate = vi.fn(async (fields: Record<string, string>, locales: string[]) => ({
      [locales[0]]: Object.fromEntries(Object.keys(fields).map((k) => [k, `translated-${k}`])),
    }));

    const result = await reconcileStaleTranslations(baseParams());
    expect(result.retranslating).toBe(2);
    await awaitDetachedRetranslations();

    expect(shopify.registerCalls).toHaveLength(2);
    expect(shopify.removeCalls).toEqual([]);
    expect(db.contentTranslation.upsert).toHaveBeenCalledTimes(2);
  });

  it("FILLS a locale that had no translation of the changed key at all", async () => {
    // The sync side of the same promise: `it` holds nothing, so no digest
    // baseline of its own can ever prove anything about it — the evidence comes
    // from the locale that IS translated, and the new text goes to both.
    ai.translate = vi.fn(async (fields: Record<string, string>, locales: string[]) => ({
      [locales[0]]: Object.fromEntries(Object.keys(fields).map((k) => [k, `translated-${k}`])),
    }));

    const result = await reconcileStaleTranslations(
      baseParams({
        translations: [{ key: "title", value: "Titre", locale: "de", marketId: "", outdated: true }],
        previousDigests: { [digestBaselineKey("de", "title")]: OLD },
        foreignLocales: ["de", "it"],
      }),
    );
    await awaitDetachedRetranslations();

    expect(result.retranslating).toBe(2);
    expect(shopify.registerCalls.map((c) => c.locale).sort()).toEqual(["de", "it"]);
    expect(shopify.removeCalls).toEqual([]);
  });

  it("does NOT fill a locale the sync could not READ — unread is not empty", async () => {
    // A throttled read of `fr` left it absent from `translations`; filling it
    // would overwrite whatever it holds. Its kept rows prove the move next time.
    policy.autoTranslateExternalChanges = true;
    ai.translate = vi.fn(async (fields: Record<string, string>, locales: string[]) =>
      Object.fromEntries(
        locales.map((locale) => [locale, Object.fromEntries(Object.keys(fields).map((k) => [k, `${locale}-${k}`]))]),
      ),
    );

    await reconcileStaleTranslations(
      baseParams({
        translations: [{ key: "title", value: "Titel", locale: "de", marketId: "", outdated: true }],
        primaryContent: { title: { value: "Box", digest: NEW } },
        previousDigests: { [digestBaselineKey("de", "title")]: OLD },
        foreignLocales: ["de", "fr", "it"],
        unreadLocales: ["fr"],
      }),
    );
    await awaitDetachedRetranslations();

    expect(shopify.registerCalls.map((c) => `${c.locale}:${c.key}`).sort()).toEqual(["de:title", "it:title"]);
    // Deferred, not lost: fr never held a translation, so no row digest could
    // prove this move later — the retry list re-reads Shopify and fills it.
    const retry = (db.autoTranslateRetry.upsert.mock.calls[0] as any[])[0];
    expect(retry.create).toMatchObject({ reason: "failed", resourceType: "Product" });
    expect((retry.create.pairs as Array<{ key: string; locale: string }>).map((p) => `${p.locale}:${p.key}`)).toEqual([
      "fr:title",
    ]);
  });

  it("fills nothing when this sync proved no key moved", async () => {
    // The fill widens a proven key to more locales; it is never itself the
    // evidence. Without the gate one price edit — `products/update` fires for
    // those too — would translate a whole catalogue unattended.
    const result = await reconcileStaleTranslations(
      baseParams({
        primaryContent: { title: { value: "Box", digest: OLD }, body_html: { value: "<p>Box</p>", digest: OLD } },
        foreignLocales: ["de", "fr", "it"],
      }),
    );
    await awaitDetachedRetranslations();

    expect(result).toEqual({ removed: 0, retranslating: 0 });
    expect(shopify.registerCalls).toEqual([]);
  });

  it("falls back to the purge when the AI fails — the stale text must not survive", async () => {
    ai.translate = vi.fn(async () => {
      throw new Error("provider down");
    });

    await reconcileStaleTranslations(baseParams());
    await awaitDetachedRetranslations();

    expect(shopify.registerCalls).toEqual([]);
    expect(shopify.removeCalls.map((c) => c.locale).sort()).toEqual(["de", "fr"]);
  });

  it("does NOT purge a FILLED entry when the AI fails — there is nothing to remove", async () => {
    // A fill exists to create a translation. Sending its removal echoes nothing
    // back, costs a gap re-read per locale, and reports removals the merchant
    // never had. The locale that really held a stale translation still goes.
    ai.translate = vi.fn(async () => {
      throw new Error("provider down");
    });

    await reconcileStaleTranslations(
      baseParams({
        translations: [{ key: "title", value: "Titre", locale: "de", marketId: "", outdated: true }],
        previousDigests: { [digestBaselineKey("de", "title")]: OLD },
        foreignLocales: ["de", "it"],
      }),
    );
    await awaitDetachedRetranslations();

    expect(shopify.removeCalls).toEqual([{ keys: ["title"], locale: "de" }]);
  });

  it("falls back to the purge for a key Shopify did not echo back", async () => {
    ai.translate = vi.fn(async (fields: Record<string, string>, locales: string[]) => ({
      [locales[0]]: Object.fromEntries(Object.keys(fields).map((k) => [k, `translated-${k}`])),
    }));
    shopify.registerConfirms = []; // nothing echoed → nothing verified

    await reconcileStaleTranslations(baseParams());
    await awaitDetachedRetranslations();

    expect(shopify.removeCalls.map((c) => c.locale).sort()).toEqual(["de", "fr"]);
  });

  it("NEVER purges a translation Shopify confirmed just because the local mirror failed", async () => {
    ai.translate = vi.fn(async (fields: Record<string, string>, locales: string[]) => ({
      [locales[0]]: Object.fromEntries(Object.keys(fields).map((k) => [k, `translated-${k}`])),
    }));
    db.contentTranslation.upsert.mockImplementation(async () => {
      throw new Error("connection pool exhausted");
    });

    await reconcileStaleTranslations(baseParams());
    await awaitDetachedRetranslations();

    // Written and verified on Shopify — a local write failure is a mirror
    // problem, not a reason to delete storefront content.
    expect(shopify.registerCalls).toHaveLength(2);
    expect(shopify.removeCalls).toEqual([]);
  });

  it("…but REPORTS it: a run that could not mirror is not a clean success", async () => {
    // Every editor in this app renders from the mirror, so a translation that
    // is live on Shopify with no local row is invisible to the merchant — the
    // exact symptom "the field stays empty after the background run". Keeping
    // the entry out of `failed` is right; reporting the run as `completed` on
    // top of it is what made the defect unobservable.
    ai.translate = vi.fn(async (fields: Record<string, string>, locales: string[]) => ({
      [locales[0]]: Object.fromEntries(Object.keys(fields).map((k) => [k, `translated-${k}`])),
    }));
    db.contentTranslation.upsert.mockImplementation(async () => {
      throw new Error("connection pool exhausted");
    });

    await reconcileStaleTranslations(baseParams());
    await awaitDetachedRetranslations();

    const final = db.task.update.mock.calls.at(-1) as unknown as [any];
    expect(final[0].data.status).toBe("completed_with_errors");
    expect(JSON.parse(final[0].data.result)).toMatchObject({ retranslated: 2, notMirrored: 2 });
    // A machine CODE, not an English sentence with a raw Prisma message in it:
    // this run has no merchant locale, and `taskErrorText` renders the code.
    expect(final[0].data.error).toBe("translations_not_mirrored:2");
  });

  it("hands back the Task id BEFORE the detached run creates the row", async () => {
    // The row is created inside the run, which outlives the request that
    // started it — so a caller that wants to tell the merchant "this is still
    // working" can only do it with an id minted up front.
    ai.translate = vi.fn(async (fields: Record<string, string>, locales: string[]) => ({
      [locales[0]]: Object.fromEntries(Object.keys(fields).map((k) => [k, `t-${k}`])),
    }));
    const result = await reconcileStaleTranslations(baseParams());
    expect(result.taskId).toBeTruthy();

    await awaitDetachedRetranslations();
    const created = (db.task.create.mock.calls.at(-1) as unknown as [any])[0];
    expect(created.data.id).toBe(result.taskId);
  });

  it("still removes what it cannot re-translate, even with the purge switch off", async () => {
    // A CLEARED source has nothing to translate. Leaving its translation up
    // would be the opposite of what "always give it the new text" asked for —
    // and the purge switch is off by construction here, so this correction
    // cannot depend on it.
    const result = await reconcileStaleTranslations(
      baseParams({
        translations: [{ key: "title", value: "Titre", locale: "de", marketId: "", outdated: true }],
        primaryContent: { body_html: { value: "<p>Box</p>", digest: NEW } },
        previousDigests: { [digestBaselineKey("de", "title")]: OLD },
      }),
    );

    expect(result.retranslating).toBe(0);
    expect(result.removed).toBe(1);
    expect(shopify.removeCalls).toEqual([{ keys: ["title"], locale: "de" }]);
  });

  it("does not abort itself when the inline purge marks the resource", async () => {
    // The purge runs first and marks the resource as just-written. A run that
    // reads that mark as "the merchant saved" abandons every locale, registers
    // nothing, purges nothing — and the entries are lost for good, because the
    // sync has already advanced their digest baseline.
    ai.translate = vi.fn(async (fields: Record<string, string>, locales: string[]) => ({
      [locales[0]]: Object.fromEntries(Object.keys(fields).map((k) => [k, `translated-${k}`])),
    }));
    const product = freshProduct();

    await reconcileStaleTranslations(
      baseParams({
        resourceId: product,
        // A handle can never be auto-translated, so this run has BOTH an inline
        // purge and a re-translation — the collision the bug needed.
        translations: [
          { key: "handle", value: "titre", locale: "de", marketId: "", outdated: true },
          { key: "title", value: "Titre", locale: "fr", marketId: "", outdated: true },
        ],
        primaryContent: {
          handle: { value: "box", digest: NEW },
          title: { value: "Box", digest: NEW },
        },
        previousDigests: {
          [digestBaselineKey("de", "handle")]: OLD,
          [digestBaselineKey("fr", "title")]: OLD,
        },
      }),
    );
    await awaitDetachedRetranslations();

    expect(shopify.removeCalls).toEqual([{ keys: ["handle"], locale: "de" }]);
    expect(shopify.registerCalls.map((c) => c.key)).toEqual(["title"]);
  });

  it("abandons the run when a REAL save lands while the AI is working", async () => {
    const product = freshProduct();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    ai.translate = vi.fn(async () => {
      await gate;
      return {};
    });

    await reconcileStaleTranslations(baseParams({ resourceId: product }));
    // The merchant saves a translation of this very resource mid-run.
    markTranslationSaved(product);
    release();
    await awaitDetachedRetranslations();

    // Neither overwritten nor deleted — their value is newer than anything
    // this run decided.
    expect(shopify.registerCalls).toEqual([]);
    expect(shopify.removeCalls).toEqual([]);
  });

  describe("stood down by our own mark: ONE delayed re-check (cp-testbericht 3.2)", () => {
    afterEach(() => __resetExternalRechecksForTests());

    it("a product / collection / article event inside the window plans a re-check and leaves the baseline alone", async () => {
      for (const [type, id] of [
        ["Product", "gid://shopify/Product/7001"],
        ["Collection", "gid://shopify/Collection/7002"],
        ["Article", "gid://shopify/Article/7003"],
      ] as const) {
        __resetExternalRechecksForTests();
        markTranslationSaved(id);
        const result = await reconcileStaleTranslations(baseParams({ resourceId: id, resourceType: type }));
        expect(result).toEqual({ removed: 0, retranslating: 0 });
        expect(__pendingExternalRechecksForTests(SHOP)).toBe(1);
        // a second stand-down of the same object only postpones it
        await reconcileStaleTranslations(baseParams({ resourceId: id, resourceType: type }));
        expect(__pendingExternalRechecksForTests(SHOP)).toBe(1);
      }
      expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    });

    it("a page, blog or policy has no sync path to re-run (the nightly sweep is its net): nothing is planned", async () => {
      for (const [type, id] of [
        ["Page", "gid://shopify/Page/7011"],
        ["Blog", "gid://shopify/Blog/7012"],
        ["ShopPolicy", "gid://shopify/ShopPolicy/7013"],
      ] as const) {
        markTranslationSaved(id);
        await reconcileStaleTranslations(baseParams({ resourceId: id, resourceType: type }));
      }
      expect(__pendingExternalRechecksForTests(SHOP)).toBe(0);
    });

    it("a featured alt stands down on ITS lock (the collection's featuredAltLockId) and plans the collection's re-check", async () => {
      const parent = "gid://shopify/Collection/7021";
      markTranslationSaved(featuredAltLockId(parent));
      await reconcileFeaturedAlt({
        client: { graphql: vi.fn() } as never,
        shop: SHOP,
        parentId: parent,
        parentType: "Collection",
        imageId: "gid://shopify/CollectionImage/77",
        rows: [],
        primaryContent: { alt: { value: "Ein Bild", digest: NEW } },
        foreignLocales: ["fr"],
        sourceLocale: "en",
      });
      expect(__pendingExternalRechecksForTests(SHOP)).toBe(1);
    });
  });

  it("waits for a running re-translation and actually WRITES the second event's work", async () => {
    // The gate is created UP FRONT: the detached run reaches the AI call only
    // after several awaits, so a `release` assigned inside the mock would still
    // be undefined when the test wants to open it.
    //
    // The mock returns REAL translations on purpose. With an empty result run 1
    // registers nothing and never marks the resource — which is the one shape
    // in which a queued run cannot abort itself, so the test would pass while
    // the defect was live.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    ai.translate = vi.fn(async (fields: Record<string, string>, locales: string[]) => {
      await gate;
      return {
        [locales[0]]: Object.fromEntries(Object.keys(fields).map((k) => [k, `translated-${k}`])),
      };
    });

    // Two admin edits a minute apart: the second event's entries were detected
    // against a baseline this sync has already overwritten, so dropping them
    // loses them permanently. They are queued behind the running one instead.
    const sameProduct = freshProduct();
    const first = await reconcileStaleTranslations(baseParams({ resourceId: sameProduct }));
    const second = await reconcileStaleTranslations(baseParams({ resourceId: sameProduct }));

    expect(first.retranslating).toBe(2);
    expect(second.retranslating).toBe(2);

    release();
    await awaitDetachedRetranslations();
    // BOTH runs registered their two entries — the second was queued, not
    // discarded, and it did not abandon itself over the first run's mark.
    expect(shopify.registerCalls).toHaveLength(4);
    expect(shopify.removeCalls).toEqual([]);
  });

  it("stops before the WRITE when the merchant saves mid-locale", async () => {
    // With one locale the outer check never runs again, so a translation save
    // that lands while that locale's AI request is in flight — a rename plus
    // its foreign title in one save — would be overwritten by the answer.
    const product = freshProduct();
    ai.translate = vi.fn(async (fields: Record<string, string>, locales: string[]) => {
      markTranslationSaved(product); // the merchant, mid-request
      return {
        [locales[0]]: Object.fromEntries(Object.keys(fields).map((k) => [k, `translated-${k}`])),
      };
    });

    await reconcileStaleTranslations(
      baseParams({
        resourceId: product,
        translations: [{ key: "title", value: "Titre", locale: "de", marketId: "", outdated: true }],
        previousDigests: { [digestBaselineKey("de", "title")]: OLD },
      }),
    );
    await awaitDetachedRetranslations();

    expect(shopify.registerCalls).toEqual([]);
  });

  it("keeps the stale rows when the run cannot even START", async () => {
    // The realistic trigger is a DATABASE error. Answering it with the purge
    // would delete the translations on Shopify while the local mirror delete
    // fails for the same reason — storefront content lost because our own
    // database blinked. A stale text is visible and repairable; a deleted one
    // is neither.
    db.task.create.mockRejectedValueOnce(new Error("connection pool exhausted"));

    await reconcileStaleTranslations(baseParams());
    await awaitDetachedRetranslations();

    expect(shopify.registerCalls).toEqual([]);
    expect(shopify.removeCalls).toEqual([]);
    expect(db.contentTranslation.deleteMany).not.toHaveBeenCalled();
  });
});

describe("the detached run's Shopify client", () => {
  const ENV = "SHOPIFY_EXPIRING_OFFLINE_TOKENS";
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env[ENV];
    policy.autoTranslateExternalChanges = true;
    policy.purgeOnPrimaryChange = false;
    registerGateways.length = 0;
    refreshing.built = 0;
    ai.translate = vi.fn(async (fields: Record<string, string>, locales: string[]) => ({
      [locales[0]]: Object.fromEntries(Object.keys(fields).map((k) => [k, `translated-${k}`])),
    }));
  });
  afterEach(() => {
    if (saved === undefined) delete process.env[ENV];
    else process.env[ENV] = saved;
  });

  it("flag ON: writes through a refreshing client, never the request's", async () => {
    process.env[ENV] = "true";
    const captured = { graphql: vi.fn() };
    await reconcileStaleTranslations(baseParams({ client: captured as never }));
    await awaitDetachedRetranslations();

    expect(registerGateways.length).toBeGreaterThan(0);
    expect(refreshing.built).toBe(1);
    for (const gw of registerGateways) {
      expect((gw as { admin: unknown }).admin).toBe(refreshing.client);
    }
  });

  it("flag ON: keeps a raw self-refreshing client a webhook/sweep handed in", async () => {
    process.env[ENV] = "true";
    const captured = markSelfRefreshingAdminClient({ graphql: vi.fn() });
    await reconcileStaleTranslations(baseParams({ client: captured as never }));
    await awaitDetachedRetranslations();

    expect(registerGateways.length).toBeGreaterThan(0);
    expect(refreshing.built).toBe(0);
    for (const gw of registerGateways) {
      expect((gw as { admin: unknown }).admin).toBe(captured);
    }
  });

  it("flag OFF: keeps the request's client exactly as before", async () => {
    delete process.env[ENV];
    const captured = { graphql: vi.fn() };
    await reconcileStaleTranslations(baseParams({ client: captured as never }));
    await awaitDetachedRetranslations();

    expect(registerGateways.length).toBeGreaterThan(0);
    expect(refreshing.built).toBe(0);
    for (const gw of registerGateways) {
      expect((gw as { admin: unknown }).admin).toBe(captured);
    }
  });
});

/**
 * The in-app entry point. A page / article / blog / policy has no Shopify
 * webhook, so the save that changed the primary text is the ONLY event that
 * will ever notice — before this existed their translations were deleted and
 * nothing refreshed them, and a Max shop got the new text on a product and a
 * blank field on a page for the very same edit.
 */
describe("in-app primary save (reconcileAfterPrimarySave)", () => {
  const PAGE = "gid://shopify/Page/42";

  /** locale → the keys Shopify reports a GLOBAL translation for, on PAGE. */
  let shopifyHas: Record<string, string[]> = {};
  /** The primary values Shopify reports back after the write, per resource. */
  let primaryContent: Record<string, Record<string, { value: string; digest: string | null }>> = {};

  const saveClient = () => ({
    graphql: vi.fn(async (query: string, opts: { variables?: Record<string, unknown> }) => ({
      ok: true,
      json: async () => {
        const ids = (opts?.variables?.resourceIds as string[]) ?? [];
        if (query.includes("stalePrimaryContent")) {
          return {
            data: {
              translatableResourcesByIds: {
                edges: ids.map((resourceId) => ({
                  node: {
                    resourceId,
                    translatableContent: Object.entries(primaryContent[resourceId] ?? {}).map(
                      ([key, entry]) => ({ key, value: entry.value, digest: entry.digest }),
                    ),
                  },
                })),
              },
            },
          };
        }
        const locale = String(opts?.variables?.locale ?? "");
        const translated = shopifyHas[locale] ?? [];
        return {
          data: {
            translatableResourcesByIds: {
              edges: ids.map((resourceId) => ({
                node: {
                  resourceId,
                  // Shopify answers with a row per translatable KEY and `value:
                  // null` where that locale has nothing — the shape every sync
                  // in this repo filters on. The fake mirrors it, or the test
                  // would pass on a query that treats untranslated locales as
                  // translated. The key list is the union of what the primary
                  // content holds and what any locale is translated for: a
                  // CLEARED field has no primary entry left and is exactly the
                  // case where the existence lookup matters.
                  translations: [
                    ...new Set([
                      ...Object.keys(primaryContent[resourceId] ?? {}),
                      ...Object.values(shopifyHas).flat(),
                    ]),
                  ].map((key) => ({
                    key,
                    locale,
                    value: translated.includes(key) ? `existing-${key}` : null,
                  })),
                },
              })),
            },
          },
        };
      },
    })),
  });

  function saveParams(over: Record<string, unknown> = {}) {
    return {
      client: saveClient() as never,
      shop: SHOP,
      resourceId: PAGE,
      resourceType: "Page",
      contentKind: "page" as const,
      resourceTitle: "About us",
      changed: [{ key: "title" }, { key: "body_html" }],
      foreignLocales: ["de", "fr"],
      policy: policy as never,
      ...over,
    };
  }

  beforeEach(() => {
    // The expected-value tests below would otherwise sleep through every retry.
    setReadBackRetryDelaysForTests([0, 0, 0]);
    policy.autoTranslateExternalChanges = true;
    policy.purgeOnPrimaryChange = false;
    // Reset explicitly: several tests below flip it, and leaving it to test
    // ORDER is how a deletion assertion comes to pass for the wrong reason.
    policy.purgeUnreconciledSurfaces = true;
    db.contentTranslation.findMany.mockClear();
    db.contentTranslation.findMany.mockReset();
    db.contentTranslation.findMany.mockImplementation(async (args: any) =>
      // Global rows for the detection; no market overrides unless a test says so.
      args?.where?.marketId === ""
        ? [
            { resourceId: PAGE, key: "title", locale: "de" },
            { resourceId: PAGE, key: "body_html", locale: "de" },
          ]
        : [],
    );
    shopifyHas = { de: ["title", "body_html"] };
    primaryContent = {
      [PAGE]: {
        title: { value: "About us", digest: NEW },
        body_html: { value: "<p>New text</p>", digest: NEW },
      },
    };
    ai.translate = vi.fn(async (fields: Record<string, string>, locales: string[]) => ({
      [locales[0]]: Object.fromEntries(Object.keys(fields).map((k) => [k, `translated-${k}`])),
    }));
  });

  it("names EVERY content type the save repairs — the two with a webhook included", () => {
    // Product and Collection were off this list on the argument that their
    // update webhook already runs the repair. It cannot: the sync-side gate
    // proves a change from digests stored ON TRANSLATION ROWS, so a resource
    // nobody has ever translated has no baseline and its webhook proves
    // nothing, forever — which is exactly the state a merchant is in when they
    // switch the feature on. The duplicate that exclusion prevented is now
    // prevented by the CLAIM: the repair marks the resource before it starts
    // and the sync-side entry point bails wholesale on that mark.
    expect([...IN_APP_RETRANSLATED_RESOURCE_TYPES].sort()).toEqual([
      "Article",
      "Blog",
      "Collection",
      "Page",
      "Product",
      "ShopPolicy",
    ]);
  });

  it("translates every changed key into every published locale, not only the ones that had a translation", async () => {
    // THE FILL. Shopify holds a German translation and no French one; the
    // merchant asked for "translate automatically", so both get the new text.
    // Repairing only what already existed answered a question about the PAST
    // and read, on any half-translated shop, as the switch being off.
    const result = await reconcileAfterPrimarySave(saveParams());
    await awaitDetachedRetranslations();

    expect(result.retranslating).toBe(4);
    expect(result.removed).toBe(0);
    expect(shopify.removeCalls).toEqual([]);
    expect(shopify.registerCalls.map((c) => `${c.locale}:${c.key}`).sort()).toEqual([
      "de:body_html",
      "de:title",
      "fr:body_html",
      "fr:title",
    ]);
  });

  it("ADVANCES the primary baseline to the text it just read back", async () => {
    // The webhook of this same save bails on our claim, so nothing else writes
    // it: left at the pre-save digest, any change event after the claim
    // expires proves the same move again and queues a SECOND run.
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { title: OLD, body_html: OLD } });

    await reconcileAfterPrimarySave(saveParams());
    await awaitDetachedRetranslations();

    const call = (db.primaryDigestBaseline.upsert.mock.calls[0] as unknown as [any])[0];
    expect(call.where.shop_resourceId).toEqual({ shop: SHOP, resourceId: PAGE });
    expect(call.update.digests).toEqual({ title: NEW, body_html: NEW });
  });

  it("leaves the primary baseline alone when it could not be READ", async () => {
    db.primaryDigestBaseline.findUnique.mockRejectedValue(new Error("db down"));

    await reconcileAfterPrimarySave(saveParams());
    await awaitDetachedRetranslations();

    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });

  it("asks NOBODY which locales are translated when every entry will be translated", async () => {
    // Existence only ever decided whether a REMOVAL is worth sending. With the
    // fill, a save whose keys all carry a value has no removal to send at all —
    // so the per-locale Shopify sweep and the mirror lookup are skipped rather
    // than paid for on every save.
    const params = saveParams();
    await reconcileAfterPrimarySave(params);
    await awaitDetachedRetranslations();

    const graphql = (params.client as unknown as { graphql: { mock: { calls: unknown[][] } } }).graphql;
    const queries = graphql.mock.calls.map((call: unknown[]) => String(call[0]));
    expect(queries.some((q: string) => q.includes("stalePrimaryContent"))).toBe(true);
    expect(queries.some((q: string) => q.includes("staleTranslationTargets"))).toBe(false);
    expect(db.contentTranslation.findMany.mock.calls.some((c: any) => c[0]?.where?.marketId === "")).toBe(
      false,
    );
  });

  it("leaves a (resource, locale, key) the SAVE itself wrote in neither list", async () => {
    // A bulk save that changes a page's primary title AND types its German
    // one has said something about German and nothing about French. Acting on
    // German would overwrite what the merchant just typed; aborting the whole
    // run would leave French stale on a surface with no webhook to notice.
    shopifyHas = { de: ["title", "body_html"], fr: ["title", "body_html"] };
    const result = await reconcileAfterPrimarySave(
      saveParams({
        foreignLocales: ["de", "fr"],
        alreadyWritten: [{ locale: "de", key: "title" }],
      }),
    );
    await awaitDetachedRetranslations();

    // 4 candidates minus the one the merchant wrote.
    expect(result.retranslating).toBe(3);
    expect(shopify.registerCalls).toHaveLength(3);
    expect(shopify.registerCalls.some((c) => c.locale === "de" && c.key === "title")).toBe(false);
    expect(shopify.registerCalls.some((c) => c.locale === "fr" && c.key === "title")).toBe(true);
    // And it is not removed either — neither list.
    expect(shopify.removeCalls).toEqual([]);
  });

  it("needs NO digest baseline — the save IS the change event", async () => {
    // The sync-side gate exists to prove the primary text moved. Here the
    // caller performed the write, so running that gate would only ADD a way to
    // miss: a mirror row with no digest would pass no gate and its translation
    // would be neither refreshed nor removed — live, describing text that no
    // longer exists. `previousDigests` is not even a parameter here, and the
    // rows the mirror returns carry no digest of their own.
    await reconcileAfterPrimarySave(saveParams());
    await awaitDetachedRetranslations();

    expect(shopify.registerCalls).toHaveLength(4);
  });

  it("scopes the EVIDENCE lookup to this resource when a removal is on the table", async () => {
    // The mirror is still asked — but only for the candidates that would be
    // REMOVED, and only for their own resource. The market-override purge
    // queries the same table for `marketId: { not: "" }`, so picking the last
    // call would assert against that instead.
    primaryContent = { [PAGE]: { title: { value: "About us", digest: NEW } } };
    await reconcileAfterPrimarySave(saveParams());
    await awaitDetachedRetranslations();

    const calls = db.contentTranslation.findMany.mock.calls as unknown as [{ where: any }][];
    const where = calls.map((call) => call[0].where).find((w) => w.marketId === "");
    expect(where).toBeDefined();
    expect(where.OR).toEqual([{ resourceId: PAGE, resourceType: "Page" }]);
  });

  it("removes the MARKET overrides of the same keys — nothing else ever refreshes them", async () => {
    // A market override is a deliberately different wording, so the repair
    // never re-translates it. That is exactly why it has to GO when the text it
    // describes moves: nothing else would ever notice, and it would keep
    // describing text that no longer exists on that market's storefront.
    const MARKET = "gid://shopify/Market/5";
    db.contentTranslation.findMany.mockImplementation(async (args: any) => {
      // The detection's own lookup is the GLOBAL one; the override purge asks
      // the same table for everything that is NOT global.
      if (args?.where?.marketId === "") {
        return [
          { resourceId: PAGE, key: "title", locale: "de" },
          { resourceId: PAGE, key: "body_html", locale: "de" },
        ];
      }
      return [{ resourceId: PAGE, key: "title", locale: "de", marketId: MARKET }];
    });

    const result = await reconcileAfterPrimarySave(saveParams());
    await awaitDetachedRetranslations();

    // The global rows were REFRESHED (and the untranslated locale filled), not
    // deleted…
    expect(result.retranslating).toBe(4);
    expect(shopify.registerCalls).toHaveLength(4);
    // …and the market override was removed on ITS OWN layer.
    expect(shopify.removeMarkets).toEqual([MARKET]);
    expect(shopify.removeCalls).toEqual([{ keys: ["title"], locale: "de" }]);
    expect(
      db.contentTranslation.deleteMany.mock.calls.some(
        (call: any) => call[0]?.where?.marketId === MARKET,
      ),
    ).toBe(true);
  });

  describe("reports the keys whose MARKET layer its purge confirmed cleared (marketPurgedKeys)", () => {
    const MARKET = "gid://shopify/Market/5";
    const withOverride = () =>
      db.contentTranslation.findMany.mockImplementation(async (args: any) => {
        if (args?.where?.marketId === "") {
          return [
            { resourceId: PAGE, key: "title", locale: "de" },
            { resourceId: PAGE, key: "body_html", locale: "de" },
          ];
        }
        return [{ resourceId: PAGE, key: "title", locale: "de", marketId: MARKET }];
      });

    it("names every purged key when the removal was confirmed", async () => {
      withOverride();
      const result = await reconcileAfterPrimarySave(saveParams());
      await awaitDetachedRetranslations();
      expect([...(result.marketPurgedKeys ?? [])].sort()).toEqual(["body_html", "title"]);
    });

    it("leaves out a key whose market removal Shopify did not confirm", async () => {
      withOverride();
      shopify.removeConfirms = { de: [] };
      const result = await reconcileAfterPrimarySave(saveParams());
      await awaitDetachedRetranslations();
      shopify.removeConfirms = null;
      // `title` holds the unconfirmed override; `body_html` has none at all.
      expect(result.marketPurgedKeys).toEqual(["body_html"]);
    });

    it("names nothing when auto-translate is off (the repair does not run)", async () => {
      withOverride();
      policy.autoTranslateExternalChanges = false;
      const result = await reconcileAfterPrimarySave(saveParams());
      expect(result.marketPurgedKeys).toBeUndefined();
      expect(shopify.removeMarkets).toEqual([]);
    });
  });

  it("a market HANDLE override is never purged when no global handle row is (handle opt-in off)", async () => {
    const MARKET = "gid://shopify/Market/5";
    policy.autoTranslateHandles = false;
    shopifyHas = {};
    primaryContent = { [PAGE]: { handle: { value: "neu", digest: NEW } } };
    db.contentTranslation.findMany.mockImplementation(async (args: any) =>
      args?.where?.marketId === "" ? [] : [{ resourceId: PAGE, key: "handle", locale: "de", marketId: MARKET }],
    );
    shopify.removeMarkets.length = 0;
    const result = await reconcileAfterPrimarySave(saveParams({ changed: [{ key: "handle" }] }));
    await awaitDetachedRetranslations();
    expect(shopify.removeMarkets).toEqual([]);
    expect(result.marketPurgedPairs).toBeUndefined();
    expect(result.marketPurgedKeys).toBeUndefined();
  });

  it("a CLEARED field no locale ever translated still loses its market override, and is reported", async () => {
    // Nothing global is stale, so the repair never starts - but the caller has
    // stood its own purge down, and the override would otherwise survive.
    const MARKET = "gid://shopify/Market/5";
    shopifyHas = {};
    primaryContent = { [PAGE]: {} };
    db.contentTranslation.findMany.mockImplementation(async (args: any) =>
      args?.where?.marketId === "" ? [] : [{ resourceId: PAGE, key: "title", locale: "de", marketId: MARKET }],
    );
    shopify.removeMarkets.length = 0;
    const result = await reconcileAfterPrimarySave(saveParams({ changed: [{ key: "title" }] }));
    await awaitDetachedRetranslations();

    expect(result.retranslating).toBe(0);
    expect(shopify.removeMarkets).toEqual([MARKET]);
    expect(result.marketPurgedPairs).toEqual([{ resourceId: PAGE, key: "title" }]);
  });

  it("leaves the market overrides alone when the merchant switched BOTH answers off", async () => {
    // Reached through the PURGE path, not the auto-translate one: with
    // auto-translate off `reconcileAfterPrimarySave` returns before anything
    // market-related, so asserting there would prove nothing at all.
    policy.autoTranslateExternalChanges = false;
    policy.purgeOnPrimaryChange = false;
    policy.purgeUnreconciledSurfaces = false;
    const MARKET = "gid://shopify/Market/5";

    const RESOURCE = freshProduct();
    db.contentTranslation.findMany.mockImplementation(async (args: any) => {
      if (args?.where?.marketId === "") return [{ resourceId: RESOURCE, key: "title", locale: "de" }];
      return [{ resourceId: RESOURCE, key: "title", locale: "de", marketId: MARKET }];
    });
    await reconcileStaleTranslations(
      baseParams({
        resourceId: RESOURCE,
        translations: [{ key: "title", value: "Titre", locale: "de", marketId: "", outdated: true }],
        previousDigests: { [digestBaselineKey("de", "title")]: OLD },
      }),
    );
    await awaitDetachedRetranslations();

    // "don't delete" means don't delete — on both layers.
    expect(shopify.removeCalls).toEqual([]);
    expect(shopify.removeMarkets).toEqual([]);
  });

  it("keeps the market override of a key we DECLINED to translate and kept globally", async () => {
    // `declined` is what WE refused to try, so the merchant's stored "don't
    // delete" still stands — and it has to stand on BOTH layers. Driving the
    // market purge off the caller's full key list deleted exactly those
    // overrides while their global row was deliberately kept: the richtext
    // theme bug, one layer down.
    policy.autoTranslateExternalChanges = true;
    policy.purgeUnreconciledSurfaces = false;
    const MARKET = "gid://shopify/Market/5";
    shopifyHas = { de: ["title", "body_html"] };
    db.contentTranslation.findMany.mockImplementation(async (args: any) => {
      if (args?.where?.marketId === "") {
        return [
          { resourceId: PAGE, key: "title", locale: "de" },
          { resourceId: PAGE, key: "body_html", locale: "de" },
        ];
      }
      // The real query filters `key: { in: keys }` — a fake that ignores it
      // would answer rows the purge never asked for and this test would pass
      // against the very bug it exists for.
      const asked: string[] = args?.where?.key?.in ?? ["title", "body_html"];
      return [
        { resourceId: PAGE, key: "title", locale: "de", marketId: MARKET },
        { resourceId: PAGE, key: "body_html", locale: "de", marketId: MARKET },
      ].filter((row) => asked.includes(row.key));
    });

    await reconcileAfterPrimarySave(
      saveParams({
        changed: [{ key: "title" }, { key: "body_html", retranslatable: false }],
      }),
    );
    await awaitDetachedRetranslations();

    // The re-translated key's override goes; the declined key's stays.
    expect(shopify.removeMarkets).toEqual([MARKET]);
    expect(shopify.removeCalls).toEqual([{ keys: ["title"], locale: "de" }]);
  });

  it("removes a translation whose primary value was CLEARED", async () => {
    // Nothing to translate, so the AI path cannot deliver it and the storefront
    // must not keep a translation of text that no longer exists.
    shopifyHas = { de: ["body_html"] };
    // `translatableContent` omits a key with no value at all — that is how a
    // cleared field announces itself, and it is NOT the same as a failed read.
    primaryContent = { [PAGE]: { title: { value: "About us", digest: NEW } } };
    db.contentTranslation.findMany.mockResolvedValue([
      { resourceId: PAGE, key: "body_html", locale: "de" },
    ]);
    const result = await reconcileAfterPrimarySave(saveParams());
    await awaitDetachedRetranslations();

    // The cleared key goes where a translation really exists — German — and
    // nowhere else: French holds none, and a removal there would be an
    // unechoed no-op logged as an unconfirmed removal.
    expect(result.removed).toBe(1);
    expect(shopify.removeCalls).toEqual([{ keys: ["body_html"], locale: "de" }]);
    // The key that still HAS a value is translated into both locales.
    expect(shopify.registerCalls.map((c) => `${c.locale}:${c.key}`).sort()).toEqual([
      "de:title",
      "fr:title",
    ]);
  });

  it("removes a translation whose primary value is LISTED empty (MEASURED 2026-11-30) and never sends the empty text to the AI", async () => {
    shopifyHas = { de: ["body_html"] };
    primaryContent = {
      [PAGE]: {
        title: { value: "About us", digest: NEW },
        body_html: { value: "", digest: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" },
      },
    };
    db.contentTranslation.findMany.mockResolvedValue([{ resourceId: PAGE, key: "body_html", locale: "de" }]);
    const result = await reconcileAfterPrimarySave(saveParams());
    await awaitDetachedRetranslations();

    expect(result.removed).toBe(1);
    expect(shopify.removeCalls).toEqual([{ keys: ["body_html"], locale: "de" }]);
    // Only the key that HAS a text is translated.
    expect(shopify.registerCalls.every((c) => c.key === "title")).toBe(true);
  });

  it("does nothing when auto-translate is off — the caller's own purge is the repair", async () => {
    // Both paths must be mutually exclusive at BOTH ends: a second
    // translationsRemove for rows that are already gone echoes nothing back and
    // logs as an unconfirmed removal.
    // The switch is re-checked on the policy the CALLER hands in — never on a
    // second read of its own, which would fail open to "off" and return without
    // doing anything while the caller has already stood its purge down.
    const result = await reconcileAfterPrimarySave(
      saveParams({ policy: { ...policy, autoTranslateExternalChanges: false } as never }),
    );

    expect(result).toEqual({ removed: 0, retranslating: 0 });
    expect(shopify.removeCalls).toEqual([]);
    expect(db.contentTranslation.findMany).not.toHaveBeenCalled();
  });

  it("TRANSLATES a resource that had no translation at all — that is what the switch promises", async () => {
    // The case the merchant reported: a page whose translations were empty
    // stayed empty after every primary edit, because the repair only ever
    // refreshed rows that existed. Nothing exists here, and all four entries
    // are written.
    shopifyHas = {};
    db.contentTranslation.findMany.mockResolvedValue([]);
    const result = await reconcileAfterPrimarySave(saveParams());
    await awaitDetachedRetranslations();

    expect(result.retranslating).toBe(4);
    expect(shopify.removeCalls).toEqual([]);
    expect(shopify.registerCalls).toHaveLength(4);
  });

  it("still does nothing when the save changed no key, or the shop has no foreign locale", async () => {
    expect(await reconcileAfterPrimarySave(saveParams({ changed: [] }))).toEqual({
      removed: 0,
      retranslating: 0,
    });
    expect(await reconcileAfterPrimarySave(saveParams({ foreignLocales: [] }))).toEqual({
      removed: 0,
      retranslating: 0,
    });
    expect(shopify.registerCalls).toEqual([]);
  });

  it("does not REMOVE in a locale Shopify reports with no value — that is not a translation", async () => {
    // `translations(locale:)` answers with a row per translatable key and a null
    // value where the locale has nothing. Taking those as translations would
    // send a removal into every locale the merchant never translated: an
    // unechoed no-op, logged as an unconfirmed removal.
    db.contentTranslation.findMany.mockResolvedValue([]);
    // Both keys CLEARED, so every candidate needs evidence. Only German has a
    // value; the French rows come back with `value: null`.
    primaryContent = { [PAGE]: {} };
    shopifyHas = { de: ["title", "body_html"] };

    await reconcileAfterPrimarySave(saveParams());
    await awaitDetachedRetranslations();

    expect(shopify.removeCalls).toEqual([{ keys: ["title", "body_html"], locale: "de" }]);
    expect(shopify.registerCalls).toEqual([]);
  });

  it("removes a translation Shopify holds that the local mirror never saw", async () => {
    // Written in the Shopify admin, by another app or by an importer. The code
    // this path replaces reached it because it removed BLINDLY across every
    // foreign locale; asking only the mirror would trade "deleted" for "left
    // live on the storefront" — on a type with no webhook to catch it later.
    db.contentTranslation.findMany.mockResolvedValue([]);
    primaryContent = { [PAGE]: {} };
    shopifyHas = { fr: ["title"] };

    const result = await reconcileAfterPrimarySave(saveParams({ changed: [{ key: "title" }] }));
    await awaitDetachedRetranslations();

    expect(result.removed).toBe(1);
    expect(shopify.removeCalls).toEqual([{ keys: ["title"], locale: "fr" }]);
  });

  it("falls back to the mirror for a locale whose Shopify read failed", async () => {
    // Degrading to the mirror-only reach is acceptable; losing the whole repair
    // over one failed lookup is not. The DETECTION fails here, the primary
    // read-back still works — a GraphQL-level error, which is how a real
    // refusal arrives, and unlike a thrown transport error it is not retried by
    // the gateway, so the test does not pay backoff to prove one branch.
    primaryContent = { [PAGE]: {} };
    db.contentTranslation.findMany.mockImplementation(async (args: any) =>
      args?.where?.marketId === "" ? [{ resourceId: PAGE, key: "title", locale: "de" }] : [],
    );
    const real = saveClient();
    const client = {
      graphql: vi.fn(async (query: string, opts: { variables?: Record<string, unknown> }) =>
        query.includes("stalePrimaryContent")
          ? real.graphql(query, opts)
          : { ok: true, json: async () => ({ errors: [{ message: "Access denied" }] }) },
      ),
    };
    await reconcileAfterPrimarySave(saveParams({ client: client as never }));
    await awaitDetachedRetranslations();

    expect(shopify.removeCalls).toEqual([{ keys: ["title"], locale: "de" }]);
  });

  it("WAITS for a read-back that has not caught up with the write — an alt that was empty before", async () => {
    // An empty value has no `translatableContent` entry, so a lagging
    // read-back of a FIRST alt text reads as "cleared": the new alt was
    // classified as a removal of nothing and never translated.
    setReadBackRetryDelaysForTests([0, 0, 0]);
    const client = saveClient();
    const inner = client.graphql;
    let reads = 0;
    client.graphql = vi.fn(async (query: string, opts: { variables?: Record<string, unknown> }) => {
      if (query.includes("stalePrimaryContent")) {
        reads++;
        // First look: Shopify has not indexed the new title yet.
        if (reads === 1) {
          return { ok: true, json: async () => ({ data: { translatableResourcesByIds: { edges: [{ node: { resourceId: PAGE, translatableContent: [] } }] } } }) };
        }
      }
      return inner(query, opts);
    }) as never;

    const result = await reconcileAfterPrimarySave(
      saveParams({ client: client as never, changed: [{ key: "title", expectedValue: "About us" }] }),
    );
    await awaitDetachedRetranslations();

    expect(reads).toBe(2);
    expect(result.retranslating).toBe(2);
    expect(shopify.registerCalls.map((c) => `${c.locale}:${c.key}`).sort()).toEqual(["de:title", "fr:title"]);
  });

  it("does NOT re-read a resource whose read FAILED — only one that answered and disagrees", async () => {
    // A failed read is absent from the map; re-asking it put every gateway
    // retry inline in the save, for an outcome that stays "skipped".
    setReadBackRetryDelaysForTests([0, 0, 0]);
    const client = saveClient();
    const inner = client.graphql;
    let reads = 0;
    client.graphql = vi.fn(async (query: string, opts: { variables?: Record<string, unknown> }) => {
      if (query.includes("stalePrimaryContent")) {
        reads++;
        return { ok: true, json: async () => ({ data: { translatableResourcesByIds: { edges: [] } } }) };
      }
      return inner(query, opts);
    }) as never;

    await reconcileAfterPrimarySave(
      saveParams({ client: client as never, changed: [{ key: "title", expectedValue: "About us" }] }),
    );
    expect(reads).toBe(1);
  });

  it("does not count surrounding whitespace as a lagging read-back", async () => {
    setReadBackRetryDelaysForTests([0, 0, 0]);
    const result = await reconcileAfterPrimarySave(
      saveParams({ changed: [{ key: "title", expectedValue: "  About us " }] }),
    );
    await awaitDetachedRetranslations();
    expect(result.retranslating).toBe(2);
  });

  it("never TRANSLATES a key whose read-back does not match what the caller wrote", async () => {
    // A theme write lands in a FILE and is re-indexed afterwards, so the
    // read-back can still answer with the PREVIOUS text — and with a digest
    // that registers cleanly, which would produce an echo-confirmed translation
    // of text the merchant has just replaced, with the deletion already stood
    // down.
    const result = await reconcileAfterPrimarySave(
      saveParams({
        changed: [
          { key: "title", expectedValue: "Something else entirely" },
          { key: "body_html" },
        ],
      }),
    );
    await awaitDetachedRetranslations();

    expect(result.retranslating).toBe(2);
    expect(shopify.registerCalls.map((c) => c.key)).toEqual(["body_html", "body_html"]);
  });

  it("...and DECLINES it, so the merchant's stored deletion answer decides", async () => {
    // Skipping it outright would leave a foreign value live on a surface
    // nothing else ever revisits; deleting it regardless would ignore a
    // merchant who switched the deletion off. It is a decline, so their answer
    // stands — here: on.
    policy.purgeUnreconciledSurfaces = true;
    await reconcileAfterPrimarySave(
      saveParams({ changed: [{ key: "title", expectedValue: "Something else" }] }),
    );
    await awaitDetachedRetranslations();
    expect(shopify.removeCalls.map((c) => c.keys)).toEqual([["title"]]);

    shopify.removeCalls = [];
    policy.purgeUnreconciledSurfaces = false;
    // A second resource, because the first one is now claimed by the run above
    // — and it needs its own primary content: with no value at all the entry
    // would be a PURGE (nothing to translate) rather than the DECLINE this
    // asserts about.
    primaryContent[`${PAGE}-b`] = { title: { value: "About us", digest: NEW } };
    await reconcileAfterPrimarySave(
      saveParams({
        resourceId: `${PAGE}-b`,
        changed: [{ key: "title", expectedValue: "Something else" }],
      }),
    );
    await awaitDetachedRetranslations();
    expect(shopify.removeCalls).toEqual([]);
  });

  it("keeps everything when the primary read-back itself fails", async () => {
    // A failed lookup and "every field was cleared" look identical in the data,
    // and only one of them may lose its translations. Answering our own blink
    // with a deletion is the mistake `startFailed` exists to prevent.
    const client = {
      graphql: vi.fn(async (query: string, opts: { variables?: Record<string, unknown> }) =>
        query.includes("stalePrimaryContent")
          ? { ok: true, json: async () => ({ errors: [{ message: "Throttled" }] }) }
          : saveClient().graphql(query, opts),
      ),
    };
    const result = await reconcileAfterPrimarySave(saveParams({ client: client as never }));
    await awaitDetachedRetranslations();

    expect(result).toEqual({ removed: 0, retranslating: 0 });
    expect(shopify.removeCalls).toEqual([]);
    expect(shopify.registerCalls).toEqual([]);
  });

  it("claims the resource so a reload cannot queue a second identical run", async () => {
    // Every entry here is re-translatable, so there is no inline purge to mark
    // the resource. Without the mark, an item reload while the AI is working
    // re-detects the same entries against a digest mirror that has not advanced
    // yet, and the sync-side path queues a duplicate run behind this one.
    await reconcileAfterPrimarySave(saveParams());

    expect(isTranslationRecentlySaved(PAGE)).toBe(true);

    // ...which is exactly what makes the sync entry point stand down.
    const result = await reconcileStaleTranslations(
      baseParams({
        resourceId: PAGE,
        resourceType: "Page",
        contentKind: "page" as const,
      }),
    );
    expect(result).toEqual({ removed: 0, retranslating: 0 });

    await awaitDetachedRetranslations();
  });

  it("never throws, and a failed EVIDENCE lookup degrades instead of losing the repair", async () => {
    // The mirror is only asked about candidates that would be REMOVED. Letting
    // its failure escape would discard the entries that will be TRANSLATED and
    // never needed it — and the caller has already stood its own purge down, so
    // those keys would be neither refreshed nor removed.
    primaryContent = { [PAGE]: { title: { value: "About us", digest: NEW } } };
    shopifyHas = { de: ["body_html"] };
    db.contentTranslation.findMany.mockRejectedValue(new Error("connection lost"));

    const result = await reconcileAfterPrimarySave(saveParams());
    await awaitDetachedRetranslations();

    expect(result.retranslating).toBe(2);
    expect(shopify.registerCalls.map((c) => `${c.locale}:${c.key}`).sort()).toEqual([
      "de:title",
      "fr:title",
    ]);
    // Shopify's half of the evidence still stands on its own.
    expect(shopify.removeCalls).toEqual([{ keys: ["body_html"], locale: "de" }]);
  });

  describe("work a repair could not address is never silently dropped (M2)", () => {
    it("a resource whose text cannot be read back goes on the RETRY LIST for every language (content surface)", async () => {
      // Shopify answers no node for the page: the read-back is unreadable.
      primaryContent = {};
      const client = {
        graphql: vi.fn(async () => ({ ok: true, json: async () => ({ data: { translatableResourcesByIds: { edges: [] } } }) })),
      };
      const result = await reconcileAfterPrimarySave(saveParams({ client: client as never }));
      await awaitDetachedRetranslations();
      expect(result.retranslating).toBe(0);
      const retry = (db.autoTranslateRetry.upsert.mock.calls.at(-1) as any[])[0];
      expect(retry.create).toMatchObject({ resourceId: PAGE, resourceType: "Page", reason: "failed", lastError: "unreadable" });
      expect((retry.create.pairs as Array<{ key: string; locale: string }>).map((p) => `${p.locale}:${p.key}`).sort()).toEqual([
        "de:body_html",
        "de:title",
        "fr:body_html",
        "fr:title",
      ]);
    });

    it("a surface no retry row can rebuild is REPORTED on a Task row instead (visible, in the merchant's language)", async () => {
      primaryContent = {};
      const client = {
        graphql: vi.fn(async () => ({ ok: true, json: async () => ({ data: { translatableResourcesByIds: { edges: [] } } }) })),
      };
      await reconcileAfterPrimarySave(
        saveParams({
          client: client as never,
          resourceId: "gid://shopify/Product/9",
          resourceType: "Product",
          contentKind: "product" as const,
          lockId: "gid://shopify/Product/9#subResources",
          changed: [{ resourceId: "gid://shopify/ProductOption/5", resourceType: "ProductOption", key: "name" }],
          translateAs: { kind: "values", context: "options", sourceLocale: "de" },
        }),
      );
      expect(db.autoTranslateRetry.upsert).not.toHaveBeenCalled();
      const created = (db.task.create.mock.calls.at(-1) as any[])[0].data;
      expect(created).toMatchObject({
        status: "completed_with_errors",
        fieldType: "autoTranslateRepairIncomplete",
        resourceId: "gid://shopify/Product/9",
        error: "translation_repair_incomplete:1",
      });
    });

    it("a repair that THROWS before it starts is deferred the same way - nothing deleted", async () => {
      // The first walk over the language list throws (inside the repair's try);
      // the deferral's own walk then works.
      let walks = 0;
      const foreignLocales = {
        length: 2,
        [Symbol.iterator]() {
          walks++;
          if (walks === 1) throw new Error("boom");
          return ["de", "fr"][Symbol.iterator]();
        },
      };
      const result = await reconcileAfterPrimarySave(saveParams({ foreignLocales: foreignLocales as never }));
      expect(result.retranslating).toBe(0);
      expect(shopify.removeCalls).toEqual([]);
      expect(db.contentTranslation.deleteMany).not.toHaveBeenCalled();
      const retry = (db.autoTranslateRetry.upsert.mock.calls.at(-1) as any[])[0];
      expect(retry.create).toMatchObject({ resourceId: PAGE, reason: "failed", lastError: "could_not_start" });
      expect((retry.create.pairs as unknown[]).length).toBe(4);
    });
  });
});


/**
 * A group that spans several Shopify resources — the product's OPTIONS, OPTION
 * VALUES and METAFIELDS. One merchant action, so one Task row, one batched
 * detection and one AI request per locale; but `translationsRegister` and
 * `translationsRemove` each address exactly ONE resource, so the writes fan out
 * per resource.
 */
describe("a group spanning several resources (sub-resources)", () => {
  const PRODUCT = "gid://shopify/Product/9";
  const OPTION = "gid://shopify/ProductOption/1";
  const VALUE = "gid://shopify/ProductOptionValue/2";
  const METAFIELD = "gid://shopify/Metafield/3";

  let translated: Record<string, string[]>;
  let primary: Record<string, Record<string, { value: string; digest: string | null }>>;

  const client = () => ({
    graphql: vi.fn(async (query: string, opts: { variables?: Record<string, unknown> }) => ({
      ok: true,
      json: async () => {
        const ids = (opts?.variables?.resourceIds as string[]) ?? [];
        if (query.includes("stalePrimaryContent")) {
          return {
            data: {
              translatableResourcesByIds: {
                edges: ids.map((resourceId) => ({
                  node: {
                    resourceId,
                    translatableContent: Object.entries(primary[resourceId] ?? {}).map(
                      ([key, entry]) => ({ key, value: entry.value, digest: entry.digest }),
                    ),
                  },
                })),
              },
            },
          };
        }
        const locale = String(opts?.variables?.locale ?? "");
        return {
          data: {
            translatableResourcesByIds: {
              edges: ids.map((resourceId) => ({
                node: {
                  resourceId,
                  translations: Object.keys(primary[resourceId] ?? {}).map((key) => ({
                    key,
                    locale,
                    value: (translated[locale] ?? []).includes(resourceId) ? "alt" : null,
                  })),
                },
              })),
            },
          },
        };
      },
    })),
  });

  const groupParams = (over: Record<string, unknown> = {}) => ({
    client: client() as never,
    shop: SHOP,
    resourceId: PRODUCT,
    resourceType: "Product",
    contentKind: "product" as const,
    resourceTitle: "Kumiko Box",
    changed: [
      { resourceId: OPTION, resourceType: "ProductOption", key: "name" },
      { resourceId: VALUE, resourceType: "ProductOptionValue", key: "name" },
      { resourceId: METAFIELD, resourceType: "Metafield", key: "value" },
    ],
    foreignLocales: ["fr"],
    policy: policy as never,
    translateAs: { kind: "values" as const, context: "product options", sourceLocale: "de" },
    ...over,
  });

  beforeEach(() => {
    policy.autoTranslateExternalChanges = true;
    policy.purgeOnPrimaryChange = false;
    policy.purgeUnreconciledSurfaces = true;
    translated = { fr: [OPTION, VALUE, METAFIELD] };
    primary = {
      [OPTION]: { name: { value: "Farbe", digest: NEW } },
      [VALUE]: { name: { value: "Rot", digest: NEW } },
      [METAFIELD]: { value: { value: "Massivholz", digest: NEW } },
    };
    db.contentTranslation.findMany.mockClear();
    db.contentTranslation.findMany.mockResolvedValue([]);
  });

  it("narrows the purge per resource through reconcileAfterPrimarySave: an option name and a metafield value each remove and report ONLY their own key", async () => {
    const MARKET = "gid://shopify/Market/5";
    db.contentTranslation.findMany.mockImplementation(async (args: any) =>
      args?.where?.marketId === ""
        ? []
        : [
            { resourceId: OPTION, key: "name", locale: "fr", marketId: MARKET },
            { resourceId: OPTION, key: "value", locale: "fr", marketId: MARKET },
            { resourceId: METAFIELD, key: "name", locale: "fr", marketId: MARKET },
            { resourceId: METAFIELD, key: "value", locale: "fr", marketId: MARKET },
          ],
    );
    shopify.removeTargets.length = 0;
    shopify.removeCalls.length = 0;
    const result = await reconcileAfterPrimarySave(
      groupParams({
        changed: [
          { resourceId: OPTION, resourceType: "ProductOption", key: "name" },
          { resourceId: METAFIELD, resourceType: "Metafield", key: "value" },
        ],
      }),
    );
    await awaitDetachedRetranslations();

    const byTarget = shopify.removeTargets.map((id, i) => [id, shopify.removeCalls[i].keys]);
    expect(byTarget).toEqual([[OPTION, ["name"]], [METAFIELD, ["value"]]]);
    expect(result.marketPurgedPairs).toEqual([
      { resourceId: OPTION, key: "name" },
      { resourceId: METAFIELD, key: "value" },
    ]);
  });

  it("with valueBaseline the save records each sub-resource's OWN baseline row (an own save is never proven again by its webhook)", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue(null);
    db.primaryDigestBaseline.upsert.mockClear();
    await reconcileAfterPrimarySave(groupParams({ valueBaseline: true }));
    await awaitDetachedRetranslations();
    const rows = (db.primaryDigestBaseline.upsert.mock.calls as any[][]).map((call) => call[0]);
    const byId = Object.fromEntries(rows.map((row) => [row.where.shop_resourceId.resourceId, row.create]));
    expect(byId[OPTION]).toMatchObject({ resourceType: "ProductOption", digests: { name: NEW } });
    expect(byId[VALUE]).toMatchObject({ resourceType: "ProductOptionValue", digests: { name: NEW } });
    expect(byId[METAFIELD]).toMatchObject({ resourceType: "Metafield", digests: { value: NEW } });
  });

  it("recordOwnSubResourceBaselines records what a save that skipped the repair wrote - sub-resource GIDs only", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue(null);
    db.primaryDigestBaseline.upsert.mockClear();
    await recordOwnSubResourceBaselines(client() as never, SHOP, [
      { id: OPTION, expected: "Farbe" },
      { id: METAFIELD, expected: "Massivholz" },
      { id: VALUE, expected: "something else" },
      { id: "gid://shopify/Product/1", expected: "x" },
    ]);
    const ids = (db.primaryDigestBaseline.upsert.mock.calls as any[][]).map((call) => call[0].where.shop_resourceId.resourceId).sort();
    expect(ids).toEqual([METAFIELD, OPTION].sort());
  });

  it("recordOwnSubResourceBaselines records an EMPTY text only where exactly the empty text was written, and only over an existing baseline", async () => {
    primary = { [OPTION]: { name: { value: "", digest: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" } } };
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { name: OLD } });
    db.primaryDigestBaseline.upsert.mockClear();
    await recordOwnSubResourceBaselines(client() as never, SHOP, [{ id: OPTION, expected: "" }]);
    const rows = (db.primaryDigestBaseline.upsert.mock.calls as any[][]).map((c) => c[0]);
    expect(rows).toHaveLength(1);
    expect(rows[0].update.digests).toEqual({ name: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" });
    // Not written while the save wrote something else (a lagging read-back).
    db.primaryDigestBaseline.upsert.mockClear();
    await recordOwnSubResourceBaselines(client() as never, SHOP, [{ id: OPTION, expected: "Farbe" }]);
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    // No stored baseline: never seeded from an empty text.
    db.primaryDigestBaseline.findUnique.mockResolvedValue(null);
    await recordOwnSubResourceBaselines(client() as never, SHOP, [{ id: OPTION, expected: "" }]);
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });

  it("without valueBaseline no sub-resource baseline is written (unchanged behaviour)", async () => {
    db.primaryDigestBaseline.upsert.mockClear();
    await reconcileAfterPrimarySave(groupParams());
    await awaitDetachedRetranslations();
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });

  it("a DECLINED value (multi-line) with no global row keeps its market override unless the merchant's purge switch is on", async () => {
    const M1 = "gid://shopify/Metafield/41";
    const MARKET = "gid://shopify/Market/5";
    translated = {};
    primary = { [M1]: { value: { value: "Zeile 1\nZeile 2", digest: NEW } } };
    db.contentTranslation.findMany.mockImplementation(async (args: any) =>
      args?.where?.marketId === "" ? [] : [{ resourceId: M1, key: "value", locale: "fr", marketId: MARKET }],
    );
    const run = () =>
      reconcileAfterPrimarySave(groupParams({ changed: [{ resourceId: M1, resourceType: "Metafield", key: "value" }] }));

    policy.purgeUnreconciledSurfaces = false;
    shopify.removeMarkets.length = 0;
    const off = await run();
    await awaitDetachedRetranslations();
    expect(shopify.removeMarkets).toEqual([]);
    expect(off.marketPurgedPairs).toBeUndefined();

    policy.purgeUnreconciledSurfaces = true;
    const on = await run();
    await awaitDetachedRetranslations();
    expect(shopify.removeMarkets).toEqual([MARKET]);
    expect(on.marketPurgedPairs).toEqual([{ resourceId: M1, key: "value" }]);
  });

  it("reports the market purge PER RESOURCE: a declined sibling of the same key is neither purged nor reported", async () => {
    const M1 = "gid://shopify/Metafield/31";
    const M2 = "gid://shopify/Metafield/32";
    const MARKET = "gid://shopify/Market/5";
    // The merchant's stored answer is "don't delete": what we DECLINE stays.
    policy.purgeUnreconciledSurfaces = false;
    translated = { fr: [M1, M2] };
    primary = {
      [M1]: { value: { value: "Massivholz", digest: NEW } },
      [M2]: { value: { value: "Zeile 1\nZeile 2", digest: NEW } },
    };
    db.contentTranslation.findMany.mockImplementation(async (args: any) =>
      args?.where?.marketId === ""
        ? []
        : [
            { resourceId: M1, key: "value", locale: "fr", marketId: MARKET },
            { resourceId: M2, key: "value", locale: "fr", marketId: MARKET },
          ],
    );
    shopify.removeTargets.length = 0;
    const result = await reconcileAfterPrimarySave(
      groupParams({
        changed: [
          { resourceId: M1, resourceType: "Metafield", key: "value" },
          { resourceId: M2, resourceType: "Metafield", key: "value", retranslatable: false },
        ],
      }),
    );
    await awaitDetachedRetranslations();

    expect(result.marketPurgedPairs).toEqual([{ resourceId: M1, key: "value" }]);
    expect(shopify.removeTargets).toEqual([M1]);
  });

  it("registers on each entry's OWN resource, not on the group's", async () => {
    await reconcileAfterPrimarySave(groupParams());
    await awaitDetachedRetranslations();

    expect(shopify.registerTargets.sort()).toEqual([METAFIELD, OPTION, VALUE].sort());
    expect(shopify.registerTargets).not.toContain(PRODUCT);
  });

  it("asks the AI ONCE per locale for the whole group", async () => {
    await reconcileAfterPrimarySave(groupParams());
    await awaitDetachedRetranslations();

    expect(ai.translateValues).toHaveBeenCalledTimes(1);
    expect(ai.translateValues.mock.calls[0][0]).toEqual(["Farbe", "Rot", "Massivholz"]);
    // The generic prompt, not the content-field one — an option name has no
    // field to hang SEO limits or per-field instructions on.
    expect(ai.translate).not.toHaveBeenCalled();
  });

  it("maps the answer back by INDEX, so two identical values stay apart", async () => {
    primary[VALUE] = { name: { value: "Farbe", digest: NEW } }; // same text as the option
    ai.translateValues = vi.fn(async () => ["Couleur", "Teinte", "Bois massif"]);

    await reconcileAfterPrimarySave(groupParams());
    await awaitDetachedRetranslations();

    const byResource = Object.fromEntries(
      shopify.registerCalls.map((c, i) => [shopify.registerTargets[i], c.value]),
    );
    expect(byResource[OPTION]).toBe("Couleur");
    expect(byResource[VALUE]).toBe("Teinte");
  });

  it("purges per resource when the AI cannot deliver", async () => {
    ai.translateValues = vi.fn(async () => []);

    await reconcileAfterPrimarySave(groupParams());
    await awaitDetachedRetranslations();

    expect(shopify.removeTargets.sort()).toEqual([METAFIELD, OPTION, VALUE].sort());
  });

  it("recheckBeforeWrite on SUB-RESOURCES asks per KEY (name / value): a value delivered while the AI worked is not overwritten", async () => {
    translated = {};
    ai.translateValues = vi.fn(async (values: string[]) => {
      // The merchant / a script writes its own French meanwhile.
      translated = { fr: [OPTION, METAFIELD] };
      return values.map((v) => `${v}!`);
    });
    const entry = (resourceId: string, resourceType: string, key: string) => ({
      key,
      locale: "fr",
      resourceId,
      resourceType,
      reason: "outdated" as const,
      primaryValue: "x",
      digest: NEW,
      filled: true,
    });
    await repairStaleTranslations(
      {
        client: client() as never,
        shop: SHOP,
        resourceId: PRODUCT,
        resourceType: "Product",
        contentKind: "product" as const,
        resourceTitle: "Box",
        lockId: `${PRODUCT}#subResourcesExternal`,
        translateAs: { kind: "values" as const, context: "options", sourceLocale: "de" },
        recheckBeforeWrite: true,
      } as never,
      [entry(OPTION, "ProductOption", "name"), entry(METAFIELD, "Metafield", "value")],
      policy as never,
      { keys: ["name", "value"], locales: ["fr"] },
    );
    await awaitDetachedRetranslations();
    expect(shopify.registerCalls).toEqual([]);
    expect(shopify.removeCalls).toEqual([]);
  });

  describe("ALT texts ride the retry list (H2)", () => {
    const MEDIA = "gid://shopify/MediaImage/501";
    const IMAGE = "gid://shopify/CollectionImage/77";
    const PARENT = "gid://shopify/Collection/9";

    beforeEach(() => {
      policy.purgeUnreconciledSurfaces = true;
      primary[MEDIA] = { alt: { value: "Alt neu", digest: NEW } };
      translated = { fr: [MEDIA], de: [MEDIA] };
      db.autoTranslateRetry.upsert.mockClear();
      db.autoTranslateRetry.delete.mockClear();
      db.autoTranslateRetry.update.mockClear();
      db.productImage.findFirst.mockResolvedValue(null);
      db.mediaLibraryImage.findFirst.mockResolvedValue(null);
    });

    const altRun = (over: Record<string, unknown> = {}) =>
      groupParams({
        resourceId: PRODUCT,
        foreignLocales: ["fr", "de"],
        lockId: `${PRODUCT}#altText:${MEDIA}`,
        mirror: productImageAltMirror(SHOP, PRODUCT),
        changed: [{ resourceId: MEDIA, resourceType: "MediaImage", key: "alt" }],
        translateAs: { kind: "values" as const, context: "product image alt texts", sourceLocale: "en" },
        ...over,
      });

    describe("external alt entrance building blocks", () => {
      const MEDIA2 = "gid://shopify/MediaImage/502";
      beforeEach(() => {
        // The enclosing describe stores a row with two pairs for its retry tests.
        db.autoTranslateRetry.findUnique.mockResolvedValue(null);
      });
      const altEntry = (mediaId: string, locale: string, over: Record<string, unknown> = {}) => ({
        key: "alt",
        locale,
        resourceId: mediaId,
        resourceType: "MediaImage",
        reason: "outdated" as const,
        primaryValue: "Alt neu",
        digest: NEW,
        ...over,
      });
      const target = (over: Record<string, unknown> = {}) => ({
        client: groupParams().client,
        shop: SHOP,
        resourceId: PRODUCT,
        resourceType: "Product",
        contentKind: "product" as const,
        resourceTitle: "Kumiko Box",
        mirror: productImageAltMirror(SHOP, PRODUCT),
        translateAs: { kind: "values" as const, context: "product image alt texts", sourceLocale: "en" },
        ...over,
      });

      it("M1: a later save of ANOTHER image leaves this run alone; a later save of ITS image supersedes it", async () => {
        const product = `${PRODUCT}-m1`;
        primary[MEDIA2] = { alt: { value: "Alt zwei", digest: NEW } };
        translated = {};
        const locks = altRepairLocks(product, [MEDIA, MEDIA2]);
        // The AI request of the first locale takes "a while": a later save of
        // MEDIA (the same image) lands meanwhile.
        ai.translateValues = vi.fn(async (values: string[]) => {
          markTranslationSaved(locks.entryLockOf(MEDIA));
          return values.map((v) => `${v}!`);
        });
        await repairStaleTranslations(
          target({ resourceId: product, ...locks, mirror: productImageAltMirror(SHOP, product) }) as never,
          [altEntry(MEDIA, "fr", { filled: true }), altEntry(MEDIA2, "fr", { filled: true })],
          policy as never,
          { keys: ["alt"], locales: ["fr"] },
        );
        await awaitDetachedRetranslations();
        // MEDIA's entry is owed nothing (its newer text has its own run);
        // MEDIA2's entry - another image - still registers.
        expect(shopify.registerTargets).toEqual([MEDIA2]);
        expect(shopify.removeCalls).toEqual([]);
      });

      it("an entry dropped because ITS image was claimed is reported as `superseded` (per entry, not only run-wide)", async () => {
        const product = `${PRODUCT}-m1c`;
        primary[MEDIA2] = { alt: { value: "Alt zwei", digest: NEW } };
        translated = {};
        const locks = altRepairLocks(product, [MEDIA, MEDIA2]);
        ai.translateValues = vi.fn(async (values: string[]) => {
          markTranslationSaved(locks.entryLockOf(MEDIA));
          return values.map((v) => `${v}!`);
        });
        const calls: Array<{ ids: string[]; reason: string }> = [];
        await repairStaleTranslations(
          target({
            resourceId: product,
            ...locks,
            mirror: productImageAltMirror(SHOP, product),
            onUndelivered: async (entries: any[], reason: string) => {
              calls.push({ ids: entries.map((e) => e.resourceId), reason });
            },
          }) as never,
          [altEntry(MEDIA, "fr"), altEntry(MEDIA2, "fr")],
          policy as never,
          { keys: ["alt"], locales: ["fr"] },
        );
        await awaitDetachedRetranslations();
        expect(shopify.registerTargets).toEqual([MEDIA2]);
        expect(calls).toEqual([{ ids: [MEDIA], reason: "superseded" }]);
      });

      it("an entry the re-check found delivered by somebody else is NOT reported as undelivered", async () => {
        translated = { fr: [MEDIA] };
        const calls: string[] = [];
        await repairStaleTranslations(
          target({
            ...altRepairLocks(PRODUCT, [MEDIA]),
            recheckBeforeWrite: true,
            onUndelivered: async (_e: any[], reason: string) => {
              calls.push(reason);
            },
          }) as never,
          [altEntry(MEDIA, "fr", { filled: true })],
          policy as never,
          { keys: ["alt"], locales: ["fr"] },
        );
        await awaitDetachedRetranslations();
        expect(shopify.registerCalls).toEqual([]);
        expect(calls).toEqual([]);
      });

      it("M1: a hand-written foreign alt of ONE image (its bare id) no longer aborts the others", async () => {
        const product = `${PRODUCT}-m1b`;
        primary[MEDIA2] = { alt: { value: "Alt zwei", digest: NEW } };
        translated = {};
        const locks = altRepairLocks(product, [MEDIA, MEDIA2]);
        ai.translateValues = vi.fn(async (values: string[]) => {
          markTranslationSaved(MEDIA2); // the editor marks the bare MediaImage id
          return values.map((v) => `${v}!`);
        });
        await repairStaleTranslations(
          target({ resourceId: product, ...locks, mirror: productImageAltMirror(SHOP, product) }) as never,
          [altEntry(MEDIA, "fr", { filled: true }), altEntry(MEDIA2, "fr", { filled: true })],
          policy as never,
          { keys: ["alt"], locales: ["fr"] },
        );
        await awaitDetachedRetranslations();
        expect(shopify.registerTargets).toEqual([MEDIA]);
      });

      it("recheckBeforeWrite: a language delivered while the AI worked is NOT registered again", async () => {
        translated = { fr: [MEDIA] }; // a script wrote the French alt meanwhile; de is still empty
        const result = await repairStaleTranslations(
          target({ ...altRepairLocks(PRODUCT, [MEDIA]), recheckBeforeWrite: true }) as never,
          [altEntry(MEDIA, "fr", { filled: true }), altEntry(MEDIA, "de", { filled: true })],
          policy as never,
          { keys: ["alt"], locales: ["fr", "de"] },
        );
        await awaitDetachedRetranslations();
        expect(result.retranslating).toBe(2);
        expect(shopify.registerCalls.map((c) => c.locale)).toEqual(["de"]);
        // Not a failure: nothing is purged and nothing is owed.
        expect(shopify.removeCalls).toEqual([]);
        expect(db.autoTranslateRetry.upsert).not.toHaveBeenCalled();
      });

      it("recheckBeforeWrite: a re-read that cannot answer registers NOTHING for that locale", async () => {
        translated = {};
        const base = (target() as any).client.graphql;
        const client = {
          graphql: vi.fn(async (q: string, o?: any) =>
            q.includes("localeStatesPresent") ? { json: async () => ({ errors: [{ message: "Throttled" }] }) } : base(q, o),
          ),
        };
        await repairStaleTranslations(
          target({ client, ...altRepairLocks(PRODUCT, [MEDIA]), recheckBeforeWrite: true }) as never,
          [altEntry(MEDIA, "fr", { filled: true })],
          policy as never,
          { keys: ["alt"], locales: ["fr"] },
        );
        await awaitDetachedRetranslations();
        expect(shopify.registerCalls).toEqual([]);
        // The fill goes back on the retry list; nothing is deleted.
        expect(shopify.removeCalls).toEqual([]);
        const row = (db.autoTranslateRetry.upsert.mock.calls.at(-1) as any[])[0];
        expect(row.create.pairs).toEqual([{ key: "alt", locale: "fr" }]);
      });

      it("recheckBeforeWrite: a refresh is skipped once Shopify says the translation is current", async () => {
        translated = { fr: [MEDIA] };
        const base = (target() as any).client.graphql;
        const client = {
          graphql: vi.fn(async (q: string, o?: any) => {
            if (!q.includes("localeStatesPresent")) return base(q, o);
            return {
              json: async () => ({
                data: {
                  translatableResourcesByIds: {
                    edges: [
                      { node: { resourceId: MEDIA, translations: [{ key: "alt", value: "Courant", outdated: false }] } },
                    ],
                  },
                },
              }),
            };
          }),
        };
        await repairStaleTranslations(
          target({ client, ...altRepairLocks(PRODUCT, [MEDIA]), recheckBeforeWrite: true }) as never,
          [altEntry(MEDIA, "fr")],
          policy as never,
          { keys: ["alt"], locales: ["fr"] },
        );
        await awaitDetachedRetranslations();
        expect(shopify.registerCalls).toEqual([]);
      });

      describe("a refresh proven by the DIGEST alone (image alts: Shopify never sets outdated)", () => {
        /** The re-read right before the write: what Shopify holds NOW for `fr`. */
        const rereadClient = (state: { value: string; sourceDigest?: string }) => {
          const base = (target() as any).client.graphql;
          return {
            graphql: vi.fn(async (q: string, o?: any) => {
              if (!q.includes("localeStatesPresent")) return base(q, o);
              return {
                json: async () => ({
                  data: {
                    translatableResourcesByIds: {
                      edges: [
                        {
                          node: {
                            resourceId: MEDIA,
                            translatableContent: state.sourceDigest ? [{ key: "alt", digest: state.sourceDigest }] : [],
                            translations: [{ key: "alt", value: state.value, outdated: false }],
                          },
                        },
                      ],
                    },
                  },
                }),
              };
            }),
          };
        };
        const proven = () => altEntry(MEDIA, "fr", { digestProof: true, existingValue: "Ancien alt" });
        const runProof = async (client: unknown, onUndelivered?: (e: any[], r: string) => void) => {
          await repairStaleTranslations(
            // NOT recheckBeforeWrite: the entry's own proof asks for the re-read.
            target({
              client,
              ...altRepairLocks(PRODUCT, [MEDIA]),
              ...(onUndelivered ? { onUndelivered: async (e: any[], r: string) => onUndelivered(e, r) } : {}),
            }) as never,
            [proven()],
            policy as never,
            { keys: ["alt"], locales: ["fr"] },
          );
          await awaitDetachedRetranslations();
        };

        it("the existing translation is still the one the move was proven against and the source is still the proven text: it is refreshed although outdated is false", async () => {
          translated = { fr: [MEDIA] };
          await runProof(rereadClient({ value: "Ancien alt", sourceDigest: NEW }));
          expect(shopify.registerCalls.map((c) => c.locale)).toEqual(["fr"]);
        });

        it("somebody translated meanwhile (the VALUE changed): not written, no failure, nothing owed, nothing deleted", async () => {
          translated = { fr: [MEDIA] };
          const calls: string[] = [];
          await runProof(rereadClient({ value: "Von Hand uebersetzt", sourceDigest: NEW }), (_e, r) => calls.push(r));
          expect(shopify.registerCalls).toEqual([]);
          expect(shopify.removeCalls).toEqual([]);
          expect(calls).toEqual([]);
          expect(db.autoTranslateRetry.upsert).not.toHaveBeenCalled();
        });

        it("the SOURCE moved again meanwhile: not written; the claim is handed back (superseded) and the product is re-checked later", async () => {
          translated = { fr: [MEDIA] };
          __resetExternalRechecksForTests();
          const calls: string[] = [];
          await runProof(rereadClient({ value: "Ancien alt", sourceDigest: "D-newer" }), (_e, r) => calls.push(r));
          expect(shopify.registerCalls).toEqual([]);
          expect(shopify.removeCalls).toEqual([]);
          expect(calls).toEqual(["superseded"]);
          expect(__pendingExternalRechecksForTests(SHOP)).toBe(1);
          __resetExternalRechecksForTests();
        });

        /** Per-locale re-read: `null` = errors for that locale. */
        const perLocale = (answers: Record<string, { value: string; sourceDigest?: string } | null>) => {
          const base = (target() as any).client.graphql;
          return {
            graphql: vi.fn(async (q: string, o?: any) => {
              if (!q.includes("localeStatesPresent")) return base(q, o);
              const a = answers[o.variables.locale];
              if (a === null || a === undefined) return { json: async () => ({ errors: [{ message: "Throttled" }] }) };
              return {
                json: async () => ({
                  data: {
                    translatableResourcesByIds: {
                      edges: [
                        {
                          node: {
                            resourceId: MEDIA,
                            translatableContent: a.sourceDigest ? [{ key: "alt", digest: a.sourceDigest }] : [],
                            translations: [{ key: "alt", value: a.value, outdated: false }],
                          },
                        },
                      ],
                    },
                  },
                }),
              };
            }),
          };
        };
        const mixed = (client: unknown) =>
          repairStaleTranslations(
            target({ client, ...altRepairLocks(PRODUCT, [MEDIA]) }) as never,
            [altEntry(MEDIA, "fr", { digestProof: true, existingValue: "Ancien alt" }), altEntry(MEDIA, "de", { filled: true })],
            policy as never,
            { keys: ["alt"], locales: ["fr", "de"] },
          );

        it("review: a source that moved again plus a fill that FAILED for the same image: the fill is not put on the retry list", async () => {
          translated = { fr: [MEDIA] };
          db.autoTranslateRetry.upsert.mockClear();
          shopify.registerConfirms = []; // the fill is registered but NOT echoed: it really fails
          await mixed(perLocale({ fr: { value: "Ancien alt", sourceDigest: "D-newer" }, de: { value: "", sourceDigest: NEW } }));
          await awaitDetachedRetranslations();
          expect(shopify.registerCalls.map((c) => c.locale)).toEqual(["de"]);
          expect(db.autoTranslateRetry.upsert).not.toHaveBeenCalled();
        });

        it("review: that failed fill is NOT cleared from an older retry row either", async () => {
          translated = { fr: [MEDIA] };
          db.autoTranslateRetry.delete.mockClear();
          db.autoTranslateRetry.update.mockClear();
          db.autoTranslateRetry.findUnique.mockResolvedValue({ id: "row-1", pairs: [{ key: "alt", locale: "de" }], status: "pending" });
          shopify.registerConfirms = [];
          await mixed(perLocale({ fr: { value: "Ancien alt", sourceDigest: "D-newer" }, de: { value: "", sourceDigest: NEW } }));
          await awaitDetachedRetranslations();
          db.autoTranslateRetry.findUnique.mockResolvedValue(null);
          expect(shopify.registerCalls.map((c) => c.locale)).toEqual(["de"]);
          expect(db.autoTranslateRetry.delete).not.toHaveBeenCalled();
          expect(db.autoTranslateRetry.update).not.toHaveBeenCalled();
        });

        it("review: a fill that WAS delivered still clears its pair from an older retry row, although the refresh of the image was lost", async () => {
          translated = { fr: [MEDIA] };
          db.autoTranslateRetry.delete.mockClear();
          db.autoTranslateRetry.findUnique.mockResolvedValue({ id: "row-1", pairs: [{ key: "alt", locale: "de" }], status: "pending" });
          await mixed(perLocale({ fr: { value: "Ancien alt", sourceDigest: "D-newer" }, de: { value: "", sourceDigest: NEW } }));
          await awaitDetachedRetranslations();
          db.autoTranslateRetry.findUnique.mockResolvedValue(null);
          expect(shopify.registerCalls.map((c) => c.locale)).toEqual(["de"]);
          expect(db.autoTranslateRetry.delete).toHaveBeenCalled();
        });

        it("review: the repair's own managed gate refuses with an open refresh: the image's fills are not deferred", async () => {
          translated = { fr: [MEDIA] };
          db.autoTranslateRetry.upsert.mockClear();
          gate.refusal = "consentMissing";
          gate.pass = 0;
          await mixed(perLocale({ fr: { value: "Ancien alt", sourceDigest: NEW }, de: { value: "" } }));
          await awaitDetachedRetranslations();
          gate.refusal = null;
          expect(db.autoTranslateRetry.upsert).not.toHaveBeenCalled();
          expect(shopify.registerCalls).toEqual([]);
        });

        it("a re-read that cannot answer writes NOTHING (undelivered, never deleted)", async () => {
          translated = { fr: [MEDIA] };
          const base = (target() as any).client.graphql;
          const client = {
            graphql: vi.fn(async (q: string, o?: any) =>
              q.includes("localeStatesPresent") ? { json: async () => ({ errors: [{ message: "Throttled" }] }) } : base(q, o),
            ),
          };
          await runProof(client);
          expect(shopify.registerCalls).toEqual([]);
          expect(shopify.removeCalls).toEqual([]);
        });
      });

      it("an own save records the new alt digest in the baseline - and only where the read-back shows what was written", async () => {
        translated = {};
        db.primaryDigestBaseline.upsert.mockClear();
        await reconcileAfterPrimarySave(altRun({ changed: [{ resourceId: MEDIA, resourceType: "MediaImage", key: "alt", expectedValue: "Alt neu" }] }));
        await awaitDetachedRetranslations();
        expect(db.primaryDigestBaseline.upsert).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { shop_resourceId: { shop: SHOP, resourceId: MEDIA } },
            create: { shop: SHOP, resourceId: MEDIA, resourceType: "MediaImage", digests: { alt: NEW } },
            update: { digests: { alt: NEW } },
          }),
        );

        setReadBackRetryDelaysForTests([0, 0, 0]);
        db.primaryDigestBaseline.upsert.mockClear();
        await reconcileAfterPrimarySave(altRun({ changed: [{ resourceId: MEDIA, resourceType: "MediaImage", key: "alt", expectedValue: "NOT YET" }] }));
        await awaitDetachedRetranslations();
        expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
      });

      it("M3: an entry a LAGGING read-back declined goes on the retry list instead of vanishing", async () => {
        setReadBackRetryDelaysForTests([0, 0, 0]);
        translated = {};
        db.autoTranslateRetry.upsert.mockClear();
        await reconcileAfterPrimarySave(altRun({ changed: [{ resourceId: MEDIA, resourceType: "MediaImage", key: "alt", expectedValue: "NOT YET" }] }));
        await awaitDetachedRetranslations();
        expect(shopify.registerCalls).toEqual([]);
        const row = (db.autoTranslateRetry.upsert.mock.calls.at(-1) as any[])[0];
        expect(row.create).toMatchObject({ resourceId: MEDIA, resourceType: "MediaImage", reason: "failed", lastError: "unreadable" });
        expect(row.create.pairs.map((p: any) => p.locale).sort()).toEqual(["de", "fr"]);
      });

      describe("this entrance NEVER deletes (neverPurge)", () => {
        const refresh = () => [altEntry(MEDIA, "fr")]; // an existing, outdated translation
        const run = (extra: Record<string, unknown>) =>
          repairStaleTranslations(
            target({ ...altRepairLocks(PRODUCT, [MEDIA]), recheckBeforeWrite: true, ...extra }) as never,
            refresh(),
            // auto-translate on AND the deletion answer on: every purge gate open
            { ...policy, autoTranslateExternalChanges: true, purgeOnPrimaryChange: true, purgeUnreconciledSurfaces: true } as never,
            { keys: ["alt"], locales: ["fr"] },
          );

        it("a re-check that cannot answer deletes NOTHING", async () => {
          translated = { fr: [MEDIA] };
          const base = (target() as any).client.graphql;
          const client = {
            graphql: vi.fn(async (q: string, o?: any) =>
              q.includes("localeStatesPresent") ? { json: async () => ({ errors: [{ message: "Throttled" }] }) } : base(q, o),
            ),
          };
          await run({ client, neverPurge: true });
          await awaitDetachedRetranslations();
          expect(shopify.registerCalls).toEqual([]);
          expect(shopify.removeCalls).toEqual([]);
          expect(db.contentTranslation.deleteMany).not.toHaveBeenCalled();
        });

        it("a failing AI deletes NOTHING - the same failure DOES purge without the flag (the flag is what protects)", async () => {
          translated = { fr: [MEDIA] };
          ai.translateValues = vi.fn(async () => {
            throw new Error("provider down");
          });
          await run({ neverPurge: true });
          await awaitDetachedRetranslations();
          expect(shopify.removeCalls).toEqual([]);

          await run({});
          await awaitDetachedRetranslations();
          expect(shopify.removeCalls.length).toBeGreaterThan(0);
        });
      });

      it("a run whose entries were ALL superseded by a later save ends as completed, not failed", async () => {
        const product = `${PRODUCT}-sup`;
        translated = {};
        const locks = altRepairLocks(product, [MEDIA]);
        ai.translateValues = vi.fn(async (values: string[]) => {
          markTranslationSaved(locks.entryLockOf(MEDIA));
          return values.map((v) => `${v}!`);
        });
        db.task.update.mockClear();
        await repairStaleTranslations(
          target({ resourceId: product, ...locks, mirror: productImageAltMirror(SHOP, product) }) as never,
          [altEntry(MEDIA, "fr", { filled: true })],
          policy as never,
          { keys: ["alt"], locales: ["fr"] },
        );
        await awaitDetachedRetranslations();
        expect(shopify.registerCalls).toEqual([]);
        const finals = (db.task.update.mock.calls as any[][]).map((c) => c[0].data.status).filter(Boolean);
        expect(finals.at(-1)).toBe("completed");
        expect(db.autoTranslateRetry.upsert).not.toHaveBeenCalled();
      });

      it("recordOwnMediaAltBaselines writes the digest of the text that is there now", async () => {
        db.primaryDigestBaseline.upsert.mockClear();
        await recordOwnMediaAltBaselines(groupParams().client, SHOP, [{ mediaId: MEDIA, expected: "Alt neu" }]);
        expect(db.primaryDigestBaseline.upsert).toHaveBeenCalledTimes(1);
        db.primaryDigestBaseline.upsert.mockClear();
        await recordOwnMediaAltBaselines(groupParams().client, SHOP, [{ mediaId: MEDIA, expected: "something else" }]);
        expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
      });

      it("recordOwnMediaAltBaselines records an EMPTY alt only where exactly the empty text was written (MEASURED 2026-11-30)", async () => {
        primary = { [MEDIA]: { alt: { value: "", digest: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" } } };
        db.primaryDigestBaseline.upsert.mockClear();
        await recordOwnMediaAltBaselines(groupParams().client, SHOP, [{ mediaId: MEDIA, expected: "" }]);
        expect(db.primaryDigestBaseline.upsert).toHaveBeenCalledTimes(1);
        db.primaryDigestBaseline.upsert.mockClear();
        await recordOwnMediaAltBaselines(groupParams().client, SHOP, [{ mediaId: MEDIA }]);
        await recordOwnMediaAltBaselines(groupParams().client, SHOP, [{ mediaId: MEDIA, expected: "Alt neu" }]);
        expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
      });

      it("L3: a medium shared by two products - a locale held only on the OTHER product's cache row counts as existing", async () => {
        db.productImage.findMany.mockResolvedValue([
          { id: "row-a", mediaId: MEDIA },
          { id: "row-b", mediaId: MEDIA },
        ]);
        db.productImageAltTranslation.findMany.mockResolvedValue([{ imageId: "row-b", locale: "fr" }]);
        const mirror = productImageAltMirror(SHOP, "gid://shopify/Product/A");
        const rows = await mirror.existing([{ resourceId: MEDIA, resourceType: "MediaImage" }], ["fr", "de"], ["alt"]);
        expect(rows).toEqual([{ resourceId: MEDIA, locale: "fr", key: "alt" }]);
        const lookup = (db.productImage.findMany.mock.calls.at(-1) as unknown as [any])[0];
        expect(lookup.where.productId).toBeUndefined();
        expect(lookup.where.product).toEqual({ shop: SHOP });
        const imageIds = (db.productImageAltTranslation.findMany.mock.calls.at(-1) as unknown as [any])[0].where.imageId.in;
        expect(imageIds.sort()).toEqual(["row-a", "row-b"]);
      });
    });

    it("a locale the run could not deliver goes on the retry list as ONE row on the MediaImage — confirmed registrations are never removed", async () => {
      db.autoTranslateRetry.findUnique.mockResolvedValue(null);
      ai.translateValues = vi.fn(async (_v: string[], _src: string, locale: string) => {
        if (locale === "fr") throw new Error("provider down");
        return ["Alt de"];
      });

      await reconcileAfterPrimarySave(altRun());
      await awaitDetachedRetranslations();

      // de was registered and stays; only fr hit the fallback removal.
      expect(shopify.registerCalls.map((c) => c.locale)).toEqual(["de"]);
      expect(shopify.removeCalls.map((c) => c.locale)).toEqual(["fr"]);
      expect(shopify.removeTargets).toEqual([MEDIA]);
      const row = (db.autoTranslateRetry.upsert.mock.calls.at(-1) as any[])[0];
      expect(row.where.shop_resourceId).toEqual({ shop: SHOP, resourceId: MEDIA });
      expect(row.create).toMatchObject({ resourceType: "MediaImage", contentKind: "product", reason: "failed" });
      expect(row.create.pairs).toEqual([{ key: "alt", locale: "fr" }]);
      expect(row.create.resourceTitle).toBe("Kumiko Box");
    });

    it("a MANAGED refusal defers the pairs (attempt untouched) and deletes nothing", async () => {
      ai.translateValues = vi.fn(async () => {
        throw new ManagedAiRefusedError("budgetExceeded");
      });

      db.autoTranslateRetry.findUnique.mockResolvedValue(null);
      await reconcileAfterPrimarySave(altRun());
      await awaitDetachedRetranslations();

      expect(shopify.removeCalls).toEqual([]);
      const row = (db.autoTranslateRetry.upsert.mock.calls.at(-1) as any[])[0];
      expect(row.create.resourceType).toBe("MediaImage");
      expect(row.create.lastError).toBe("managed_ai_refused:budgetExceeded");
      expect(row.create.attempts).toBe(0);
    });

    it("startFailed (a database error at setup) deletes nothing", async () => {
      db.aISettings.findUnique.mockImplementation(async () => {
        throw new Error("settings unavailable");
      });
      try {
        await reconcileAfterPrimarySave(altRun());
        await awaitDetachedRetranslations();
      } finally {
        db.aISettings.findUnique.mockImplementation(async () => ({ preferredProvider: "claude" }));
      }
      expect(shopify.removeCalls).toEqual([]);
    });

    function retryClient(opts: { present: string[]; image?: string | null }) {
      return {
        graphql: vi.fn(async (query: string, o?: { variables?: Record<string, unknown> }) => {
          if (query.includes("getShopLocales")) {
            return {
              json: async () => ({
                data: { shopLocales: [{ locale: "en", primary: true, published: true, name: "en" }] },
              }),
            };
          }
          if (query.includes("getFeaturedImageId")) {
            return { json: async () => ({ data: { collection: { image: opts.image ? { id: opts.image } : null } } }) };
          }
          const resource: Record<string, unknown> = {
            translatableContent: [{ key: "alt", value: "Alt neu", digest: NEW }],
          };
          for (const [name, locale] of Object.entries(o?.variables ?? {})) {
            if (!name.startsWith("loc")) continue;
            resource[`l${name.slice(3)}`] = opts.present.includes(String(locale))
              ? [{ key: "alt", value: "vorhanden" }]
              : [{ key: "alt", value: null }];
          }
          return { json: async () => ({ data: { translatableResource: resource } }) };
        }),
      } as never;
    }
    const retryRow = (over: Record<string, unknown>) => ({
      shop: SHOP,
      retryId: "retry-alt",
      reason: "failed" as const,
      pairs: ["fr", "de"].map((locale) => ({ key: "alt", locale })),
      ...over,
    });
    beforeEach(() => {
      db.autoTranslateRetry.findUnique.mockResolvedValue({
        attempts: 1,
        pairs: ["fr", "de"].map((locale) => ({ key: "alt", locale })),
      });
      ai.translateValues = vi.fn(async (values: string[]) => values.map((v) => `${v}!`));
    });

    it("retry of a PRODUCT medium fills only the empty language, through the product mirror", async () => {
      db.productImage.findMany.mockResolvedValue([{ productId: "gid://shopify/Product/9001", product: { title: "Box" } }] as never);
      const outcome = await retryAutoTranslation({
        ...(retryRow({}) as any),
        client: retryClient({ present: ["de"] }),
        resourceId: MEDIA,
        resourceType: "MediaImage",
        contentKind: "product",
      });
      await awaitDetachedRetranslations();

      expect(outcome).toBe("started");
      expect(shopify.registerTargets).toEqual([MEDIA]);
      expect(shopify.registerCalls.map((c) => c.locale)).toEqual(["fr"]);
      expect(ai.translateValues.mock.calls[0][0]).toEqual(["Alt neu"]);
      expect(ai.translateValues.mock.calls[0][1]).toBe("en");
      // The PRODUCT mirror: the cache row is resolved from (product, media).
      expect(db.productImage.findMany).toHaveBeenCalled();
      expect(db.contentTranslation.upsert).not.toHaveBeenCalled();
    });

    it("retry of a PRODUCT medium advances the image's alt baseline and books the unit on the PRODUCT, once for its siblings", async () => {
      policy.autoTranslateDailyLimit = 10;
      const product = "gid://shopify/Product/9777";
      db.productImage.findMany.mockResolvedValue([{ productId: product, product: { title: "Box" } }] as never);
      db.primaryDigestBaseline.upsert.mockClear();
      db.primaryDigestBaseline.createMany.mockClear();
      db.autoTranslateFillBudget.updateMany.mockClear();
      const run = (media: string) =>
        retryAutoTranslation({
          ...(retryRow({ reason: "limit" }) as any),
          client: retryClient({ present: ["de"] }),
          resourceId: media,
          resourceType: "MediaImage",
          contentKind: "product",
        });
      await run("gid://shopify/MediaImage/9001");
      await awaitDetachedRetranslations();
      await run("gid://shopify/MediaImage/9002");
      await awaitDetachedRetranslations();
      // No row yet: a create-only SEED (rule one), never a blind upsert.
      const seeded = (db.primaryDigestBaseline.createMany.mock.calls as any[][]).flatMap((c) => c[0].data);
      expect(seeded).toEqual(
        expect.arrayContaining([
          { shop: SHOP, resourceId: "gid://shopify/MediaImage/9001", resourceType: "MediaImage", digests: { alt: NEW } },
        ]),
      );
      expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
      // ONE unit for the product, not one per image.
      expect(db.autoTranslateFillBudget.updateMany).toHaveBeenCalledTimes(1);
    });

    it("retry moves an EXISTING older alt baseline by compare-and-swap, never overwrites blindly", async () => {
      const product = "gid://shopify/Product/9888";
      db.productImage.findMany.mockResolvedValue([{ productId: product, product: { title: "Box" } }] as never);
      const media = "gid://shopify/MediaImage/9101";
      db.primaryDigestBaseline.findMany.mockResolvedValueOnce([{ resourceId: media, digests: { alt: "older" } }]);
      db.primaryDigestBaseline.updateMany.mockClear();
      db.primaryDigestBaseline.upsert.mockClear();
      await retryAutoTranslation({
        ...(retryRow({}) as any),
        client: retryClient({ present: ["de"] }),
        resourceId: media,
        resourceType: "MediaImage",
        contentKind: "product",
      });
      await awaitDetachedRetranslations();
      const call = (db.primaryDigestBaseline.updateMany.mock.calls as any[][])[0][0];
      expect(call.where).toMatchObject({ shop: SHOP, resourceId: media, digests: { equals: { alt: "older" } } });
      expect(call.data).toEqual({ digests: { alt: NEW } });
      expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    });

    it("retry of a LIBRARY file writes the library mirror", async () => {
      db.mediaLibraryImage.findFirst.mockResolvedValue({ id: MEDIA, usageKind: "unused" });
      db.contentTranslation.upsert.mockClear();
      await retryAutoTranslation({
        ...(retryRow({}) as any),
        client: retryClient({ present: ["de"] }),
        resourceId: MEDIA,
        resourceType: "MediaImage",
        contentKind: "product",
      });
      await awaitDetachedRetranslations();

      expect(shopify.registerTargets).toEqual([MEDIA]);
      const upsert = (db.contentTranslation.upsert.mock.calls.at(-1) as any[])[0];
      expect(upsert.create).toMatchObject({ resourceId: MEDIA, resourceType: "MediaImage", key: "alt", locale: "fr" });
    });

    it("retry of a FEATURED alt addresses the image GID and mirrors onto the parent under image_alt_text", async () => {
      db.contentTranslation.upsert.mockClear();
      await retryAutoTranslation({
        ...(retryRow({}) as any),
        client: retryClient({ present: ["de"], image: IMAGE }),
        resourceId: `${PARENT}#featuredAlt`,
        resourceType: "Collection",
        contentKind: "collection",
      });
      await awaitDetachedRetranslations();

      expect(shopify.registerTargets).toEqual([IMAGE]);
      const upsert = (db.contentTranslation.upsert.mock.calls.at(-1) as any[])[0];
      expect(upsert.create).toMatchObject({ resourceId: PARENT, resourceType: "Collection", key: "image_alt_text", locale: "fr" });
    });

    it("a medium in NO cache that Shopify still knows is unclear: a failed attempt, never 'settled' and never the library mirror", async () => {
      // e.g. an initial sync deleted the ProductImage rows a moment ago
      const client = retryClient({ present: [] });
      const base = (client as any).graphql;
      (client as any).graphql = vi.fn(async (q: string, o?: any) =>
        q.includes("retryAltMediaExists") ? { json: async () => ({ data: { node: { id: MEDIA } } }) } : base(q, o),
      );
      await expect(
        retryAutoTranslation({
          ...(retryRow({}) as any),
          client,
          resourceId: MEDIA,
          resourceType: "MediaImage",
          contentKind: "product",
        }),
      ).rejects.toThrow();
      expect(db.autoTranslateRetry.delete).not.toHaveBeenCalled();
      expect(ai.translateValues).not.toHaveBeenCalled();
    });

    it("a library row of usageKind 'product' is NOT proof of a library file (no stray ContentTranslation row)", async () => {
      db.mediaLibraryImage.findFirst.mockResolvedValue({ id: MEDIA, usageKind: "product" });
      const client = retryClient({ present: [] });
      const base = (client as any).graphql;
      (client as any).graphql = vi.fn(async (q: string, o?: any) =>
        q.includes("retryAltMediaExists") ? { json: async () => ({ data: { node: { id: MEDIA } } }) } : base(q, o),
      );
      db.contentTranslation.upsert.mockClear();
      await expect(
        retryAutoTranslation({
          ...(retryRow({}) as any),
          client,
          resourceId: MEDIA,
          resourceType: "MediaImage",
          contentKind: "product",
        }),
      ).rejects.toThrow();
      expect(db.contentTranslation.upsert).not.toHaveBeenCalled();
    });

    it("node null TOGETHER with errors is no proof of absence: it throws", async () => {
      const client = retryClient({ present: [] });
      const base = (client as any).graphql;
      (client as any).graphql = vi.fn(async (q: string, o?: any) =>
        q.includes("retryAltMediaExists")
          ? { json: async () => ({ data: { node: null }, errors: [{ message: "Throttled" }] }) }
          : base(q, o),
      );
      await expect(
        retryAutoTranslation({
          ...(retryRow({}) as any),
          client,
          resourceId: MEDIA,
          resourceType: "MediaImage",
          contentKind: "product",
        }),
      ).rejects.toThrow();
      expect(db.autoTranslateRetry.delete).not.toHaveBeenCalled();
    });

    it("a medium Shopify no longer knows settles the row", async () => {
      const client = retryClient({ present: [] });
      const base = (client as any).graphql;
      (client as any).graphql = vi.fn(async (q: string, o?: any) =>
        q.includes("retryAltMediaExists") ? { json: async () => ({ data: { node: null } }) } : base(q, o),
      );
      const outcome = await retryAutoTranslation({
        ...(retryRow({}) as any),
        client,
        resourceId: MEDIA,
        resourceType: "MediaImage",
        contentKind: "product",
      });
      expect(outcome).toBe("settled");
      expect(ai.translateValues).not.toHaveBeenCalled();
      expect(db.autoTranslateRetry.delete).toHaveBeenCalledWith({ where: { id: "retry-alt" } });
    });
  });

  it("REMOVES an entry the generic prompt cannot carry, never re-translates it", async () => {
    // A multi-line text loses every newline to the prompt's sanitiser and a
    // list field is raw JSON. Either would be echo-confirmed and mirrored —
    // corruption recorded as a success, where the previous behaviour was a
    // plain deletion.
    await reconcileAfterPrimarySave(
      groupParams({
        changed: [
          { resourceId: OPTION, resourceType: "ProductOption", key: "name" },
          {
            resourceId: METAFIELD,
            resourceType: "Metafield",
            key: "value",
            retranslatable: false,
          },
        ],
      }),
    );
    await awaitDetachedRetranslations();

    expect(shopify.registerTargets).toEqual([OPTION]);
    expect(shopify.removeTargets).toEqual([METAFIELD]);
    // ...and it never reached the AI at all.
    expect(ai.translateValues.mock.calls[0][0]).toEqual(["Farbe"]);
  });

  it("REMOVES a value the single-line prompt would flatten", async () => {
    // A theme setting carries no type metadata, only a key, so the VALUE is
    // what gets asked. `translateBatchValues` sanitises with allowNewlines:
    // false and has no rule that preserves markup, so a multi-line value comes
    // back flattened and a value with tags comes back with them rewritten —
    // echo-confirmed and mirrored, i.e. corruption recorded as a success.
    primary = {
      [OPTION]: { name: { value: "Zeile eins\nZeile zwei", digest: NEW } },
      [VALUE]: { name: { value: "<p>Absatz</p>", digest: NEW } },
      [METAFIELD]: { value: { value: "Massivholz", digest: NEW } },
    };

    await reconcileAfterPrimarySave(groupParams());
    await awaitDetachedRetranslations();

    expect(shopify.registerTargets).toEqual([METAFIELD]);
    expect(shopify.removeTargets.sort()).toEqual([OPTION, VALUE].sort());
    expect(ai.translateValues.mock.calls[0][0]).toEqual(["Massivholz"]);
  });

  it("KEEPS a declined value when the merchant switched the deletion off", async () => {
    // We chose not to hand it to the AI; that is not the automation failing, so
    // the merchant's stored "don't delete" still means don't delete. Folding
    // the two would delete every richtext theme translation on such a shop.
    policy.purgeUnreconciledSurfaces = false;
    primary = {
      [OPTION]: { name: { value: "Zeile eins\nZeile zwei", digest: NEW } },
      [METAFIELD]: { value: { value: "Massivholz", digest: NEW } },
    };

    await reconcileAfterPrimarySave(
      groupParams({
        changed: [
          { resourceId: OPTION, resourceType: "ProductOption", key: "name" },
          { resourceId: METAFIELD, resourceType: "Metafield", key: "value" },
        ],
      }),
    );
    await awaitDetachedRetranslations();

    expect(shopify.registerTargets).toEqual([METAFIELD]);
    expect(shopify.removeTargets).toEqual([]);
  });

  it("claims a PRIVATE lock so the product's own reconciliation is not blocked", async () => {
    // The Task row names the product; the lock must not, or the
    // products/update webhook's field reconciliation bails for 30 seconds and
    // those translations are neither purged nor refreshed — permanently, since
    // the sync has advanced their digest baseline by then.
    // A fresh id: the save-lock map is module-level, and an earlier test in
    // this block claims PRODUCT under its own (default) lock.
    const fresh = freshProduct();
    await reconcileAfterPrimarySave(
      groupParams({ resourceId: fresh, lockId: `${fresh}#subResources` }),
    );
    await awaitDetachedRetranslations();

    expect(isTranslationRecentlySaved(`${fresh}#subResources`)).toBe(true);
    expect(isTranslationRecentlySaved(fresh)).toBe(false);
  });

  it("a SIBLING repair's own claim does not abort a private-lock run", async () => {
    // An article save runs the content repair and the featured-alt repair on
    // one id. With the group id in the watch list, the sibling's inline claim
    // aborted this run mid-locale and its remaining entries landed in neither
    // list — neither refreshed nor purged, on a surface nothing else revisits.
    const fresh = freshProduct();
    const run = reconcileAfterPrimarySave(
      groupParams({ resourceId: fresh, lockId: `${fresh}#subResources` }),
    );
    markTranslationSaved(fresh); // the sibling, mid-flight
    await run;
    await awaitDetachedRetranslations();

    expect(shopify.registerTargets.sort()).toEqual([METAFIELD, OPTION, VALUE].sort());
  });

  it("stands down for the resource the merchant wrote, and only that one", async () => {
    // Renaming two items and typing one of them's foreign title says nothing
    // about the other. An all-or-nothing abort left the other's entries in
    // neither list — nothing refreshed them, nothing removed them, on a surface
    // with no webhook to notice later.
    ai.translateValues = vi.fn(async (values: string[]) => {
      markTranslationSaved(OPTION); // the merchant, mid-request, on ONE resource
      return values.map((v) => `xx-${v}`);
    });

    await reconcileAfterPrimarySave(groupParams());
    await awaitDetachedRetranslations();

    expect(shopify.registerTargets).not.toContain(OPTION);
    expect(shopify.registerTargets.sort()).toEqual([METAFIELD, VALUE].sort());
    // …and the one the merchant wrote is left alone, not purged.
    expect(shopify.removeTargets).toEqual([]);
  });

  it("chunks the values instead of building one oversized prompt", async () => {
    const many = Array.from({ length: 95 }, (_, i) => `gid://shopify/Metafield/m${i}`);
    primary = Object.fromEntries(
      many.map((id, i) => [id, { value: { value: `text-${i}`, digest: NEW } }]),
    );
    translated = { fr: many };

    await reconcileAfterPrimarySave(
      groupParams({
        changed: many.map((id) => ({ resourceId: id, resourceType: "Metafield", key: "value" })),
      }),
    );
    await awaitDetachedRetranslations();

    // 95 values at 40 per request.
    expect(ai.translateValues).toHaveBeenCalledTimes(3);
    const sizes = ai.translateValues.mock.calls.map((c: unknown[]) => (c[0] as string[]).length);
    expect(sizes).toEqual([40, 40, 15]);
  });
});


/**
 * The pluggable mirrors. The Shopify half of a translation never varies — one
 * API, keyed by GID + key + locale — so only the LOCAL half is per surface,
 * and two of them do not even address the same row Shopify does.
 */
describe("per-surface mirrors", () => {
  it("a product medium's alt is stored by the CACHE row id, not the MediaImage GID", async () => {
    const media = "gid://shopify/MediaImage/55";
    const product = "gid://shopify/Product/900";
    const mirror = productImageAltMirror(SHOP, product);

    db.productImage.findMany.mockResolvedValue([{ id: "cache-row-7", mediaId: media }]);
    db.productImageAltTranslation.findMany.mockResolvedValue([
      { imageId: "cache-row-7", locale: "fr" },
    ]);
    // …and it is reported back under the MEDIA id, which is what the detection,
    // the removal and the register all address.
    expect(await mirror.existing([{ resourceId: media, resourceType: "MediaImage" }], ["fr"], ["alt"]))
      .toEqual([{ resourceId: media, locale: "fr", key: "alt" }]);

    await mirror.write({ resourceId: media, resourceType: "MediaImage" }, "fr", "alt", "Chaise", "d");
    const upsertArgs = (db.productImageAltTranslation.upsert.mock.calls[0] as unknown as [any])[0];
    expect(upsertArgs.where).toEqual({
      imageId_locale_marketId: { imageId: "cache-row-7", locale: "fr", marketId: "" },
    });
    // Resolved NOW by the MediaImage GID across the whole SHOP — never by a
    // cuid somebody captured earlier, and never narrowed to this product: the
    // translation lives on the one MediaImage every product's row shows.
    const lookup = (db.productImage.findMany.mock.calls.at(-1) as unknown as [any])[0];
    expect(lookup.where).toMatchObject({ mediaId: media });
    expect(lookup.where.productId).toBeUndefined();
    // …and the TENANCY check rides on it. A `toMatchObject` that only names the
    // pair passes with the shop filter deleted, which is how a multi-tenant
    // lookup comes to read another shop's rows with every test still green.
    expect(lookup.where.product).toEqual({ shop: SHOP });
  });

  it("writes under the cache row the product sync RECREATED mid-run, not the one collected", async () => {
    // The regression this mirror exists for. `syncProduct` does not update a
    // product's ProductImage rows — it deleteMany + createMany, minting a new
    // cuid per image — and the bulk editor's own alt write fires the
    // `products/update` webhook that triggers exactly that, seconds into a
    // detached AI run that takes far longer. A cuid captured when the repair
    // group was collected is a DANGLING FK by the time the run mirrors its
    // confirmed write, so the upsert's create fails, the merchant's field stays
    // empty for good, and Shopify keeps serving a translation nothing can show.
    const media = "gid://shopify/MediaImage/55";
    const product = "gid://shopify/Product/901";
    const mirror = productImageAltMirror(SHOP, product);

    db.productImage.findMany.mockResolvedValue([{ id: "cache-row-before", mediaId: media }]);
    await mirror.write({ resourceId: media, resourceType: "MediaImage" }, "de", "alt", "Stuhl", "d");

    // …the sync lands between two locales of the SAME run.
    db.productImage.findMany.mockResolvedValue([{ id: "cache-row-after", mediaId: media }]);
    await mirror.write({ resourceId: media, resourceType: "MediaImage" }, "fr", "alt", "Chaise", "d");

    const ids = db.productImageAltTranslation.upsert.mock.calls.map(
      (call: unknown[]) => (call[0] as any).where.imageId_locale_marketId.imageId,
    );
    expect(ids).toEqual(["cache-row-before", "cache-row-after"]);
  });

  it("a medium SHARED by two products is written and removed on BOTH cache rows", async () => {
    const media = "gid://shopify/MediaImage/56";
    const mirror = productImageAltMirror(SHOP, "gid://shopify/Product/A");
    db.productImage.findMany.mockResolvedValue([
      { id: "row-of-A", mediaId: media },
      { id: "row-of-B", mediaId: media },
    ]);

    await mirror.write({ resourceId: media, resourceType: "MediaImage" }, "fr", "alt", "Chaise", "d");
    const ids = db.productImageAltTranslation.upsert.mock.calls.map(
      (call: unknown[]) => (call[0] as any).where.imageId_locale_marketId.imageId,
    );
    expect(ids).toEqual(["row-of-A", "row-of-B"]);

    await mirror.remove({ resourceId: media, resourceType: "MediaImage" }, "fr", ["alt"]);
    const del = (db.productImageAltTranslation.deleteMany.mock.calls.at(-1) as unknown as [any])[0];
    expect(del.where).toEqual({ imageId: { in: ["row-of-A", "row-of-B"] }, locale: "fr", marketId: "" });
  });

  it("REPORTS an image with no cached row instead of skipping it silently", async () => {
    // Silence is the failure mode, not the write: Shopify has already confirmed
    // the translation by the time a mirror write runs, so "no row here" means
    // the storefront serves a value no editor in this app can render. The
    // caller's mirror-failure bookkeeping has to see it.
    const mirror = productImageAltMirror(SHOP, "gid://shopify/Product/902");
    db.productImage.findMany.mockResolvedValue([]);

    await expect(
      mirror.write({ resourceId: "gid://shopify/MediaImage/1", resourceType: "MediaImage" }, "fr", "alt", "x", "d"),
    ).rejects.toThrow(/could not be mirrored/);
    expect(db.productImageAltTranslation.upsert).not.toHaveBeenCalled();
  });

  it("removes nothing for an image whose cache row is gone — the cascade already did", async () => {
    const mirror = productImageAltMirror(SHOP, "gid://shopify/Product/903");
    db.productImage.findMany.mockResolvedValue([]);

    await mirror.remove({ resourceId: "gid://shopify/MediaImage/1", resourceType: "MediaImage" }, "fr", ["alt"]);
    expect(db.productImageAltTranslation.deleteMany).not.toHaveBeenCalled();
  });

  it("a featured alt rewrites BOTH halves back to the parent row both editors read", async () => {
    // Shopify: key `alt` on the CollectionImage GID. Mirror: `image_alt_text`
    // on the COLLECTION. The third translation shape (CLAUDE.md).
    const parent = "gid://shopify/Collection/3";
    const image = "gid://shopify/CollectionImage/9";
    const mirror = featuredImageAltMirror(SHOP, parent, "Collection");

    await mirror.write({ resourceId: image, resourceType: "MediaImage" }, "fr", "alt", "Vase", "dg");
    const call = (db.contentTranslation.upsert.mock.calls.at(-1) as unknown as [any])[0];
    expect(call.where.shop_resourceId_key_locale_marketId).toMatchObject({
      resourceId: parent,
      key: "image_alt_text",
      locale: "fr",
    });
    expect(call.create).toMatchObject({ resourceType: "Collection", value: "Vase", digest: "dg" });
  });
});

/**
 * The handle opt-in (`AISettings.autoTranslateHandles`).
 *
 * The pure half — "may a handle move at all" — is in stale-translations.test.ts.
 * What is tested here is the part that costs a URL if it is wrong: the value is
 * written as a SLUG, the old foreign address gets its redirect, and a handle
 * with no redirect available is left exactly where it is — neither translated
 * nor deleted.
 */
describe("handle re-translation", () => {
  /** The resource id the market-override fake answers for. */
  let baseId = "";

  /** A resource whose stale set is one `handle` in German. */
  function handleParams(over: Record<string, unknown> = {}) {
    return baseParams({
      translations: [{ key: "handle", value: "kiste-alt", locale: "de", marketId: "", outdated: true }],
      primaryContent: { handle: { value: "kumiko-box", digest: NEW } },
      previousDigests: { [digestBaselineKey("de", "handle")]: OLD },
      ...over,
    });
  }

  /** A resolver that answers: the German handle may move, and here is its old
   *  address plus everything the redirect decision needs. */
  const resolver = async () => ({
    resource: "product" as const,
    previousTranslatedHandle: "kiste-alt",
    primaryHandle: "kumiko-box",
    otherLocaleHandles: [],
    previousHandleTakenElsewhere: false,
    previouslyLive: true,
    blogHandle: null,
    blogHandleTranslatedInLocale: false,
  });

  it("writes the AI's answer as a SLUG and redirects the old foreign URL", async () => {
    policy.autoTranslateExternalChanges = true;
    policy.autoTranslateHandles = true;
    policy.purgeOnPrimaryChange = false;
    // The generic prompt answers with prose — capitals, an umlaut, punctuation.
    ai.translate = vi.fn(async () => ({ de: { handle: "Kumiko Schatulle!" } }));

    await reconcileStaleTranslations(handleParams({ handleRedirect: resolver }));
    await awaitDetachedRetranslations();

    expect(shopify.registerCalls).toEqual([
      { key: "handle", locale: "de", value: "kumiko-schatulle", translatableContentDigest: NEW },
    ]);
    expect(shopify.redirectCalls).toEqual([{ from: "kiste-alt", to: "kumiko-schatulle" }]);
    // Nothing was deleted: the whole point is that the old URL survives as a
    // redirect rather than as a hole.
    expect(shopify.removeCalls).toEqual([]);
  });

  it("leaves the handle ALONE when no redirect can be established — no write, no purge", async () => {
    policy.autoTranslateExternalChanges = true;
    policy.autoTranslateHandles = true;
    // The merchant's stored deletion answer is ON, which is what would
    // otherwise sweep a declined entry into the removal.
    policy.purgeUnreconciledSurfaces = true;
    ai.translate = vi.fn(async () => ({ de: { handle: "Kumiko Schatulle" } }));

    const result = await reconcileStaleTranslations(
      handleParams({ handleRedirect: async () => null }),
    );
    await awaitDetachedRetranslations();

    expect(shopify.registerCalls).toEqual([]);
    expect(shopify.redirectCalls).toEqual([]);
    // A stale handle is still a WORKING URL, so deleting it would move the
    // foreign address with no redirect — the outcome the option exists to avoid.
    expect(shopify.removeCalls).toEqual([]);
    expect(result.removed).toBe(0);
    expect(db.contentTranslation.deleteMany).not.toHaveBeenCalled();
  });

  it("FILLS a locale's handle and writes NO redirect — none is owed", async () => {
    // The merchant's decision: the opt-in means every language gets a
    // translated handle. The locale had none, so its address was the primary
    // slug behind its prefix, which the primary redirect already covers.
    policy.autoTranslateExternalChanges = true;
    policy.autoTranslateHandles = true;
    ai.translate = vi.fn(async () => ({ de: { handle: "Kumiko Schatulle" } }));

    await reconcileStaleTranslations(
      handleParams({
        handleRedirect: async () => ({ ...(await resolver()), previousTranslatedHandle: "", skipRedirect: true }),
      }),
    );
    await awaitDetachedRetranslations();

    expect(shopify.registerCalls).toEqual([
      { key: "handle", locale: "de", value: "kumiko-schatulle", translatableContentDigest: NEW },
    ]);
    expect(shopify.redirectCalls).toEqual([]);
    const final = db.task.update.mock.calls.at(-1) as unknown as [any];
    // Not reported as a missing redirect: there was nothing to redirect.
    expect(final[0].data.status).toBe("completed");
  });

  it("FILLS the handle of an UNTRANSLATED locale on a change event too, not only on an in-app save", async () => {
    // The owner's decision (2026-09): with the opt-in, a primary handle changed
    // in the Shopify admin gives every language a translated handle — the
    // webhook path passes `translateHandles` into its detection now.
    policy.autoTranslateExternalChanges = true;
    policy.autoTranslateHandles = true;
    ai.translate = vi.fn(async (_fields: Record<string, string>, locales: string[]) =>
      Object.fromEntries(locales.map((locale) => [locale, { handle: `Kumiko ${locale}` }])),
    );

    await reconcileStaleTranslations(
      handleParams({
        foreignLocales: ["de", "fr"],
        handleRedirect: async (_ref: unknown, locale: string) =>
          locale === "fr" ? { ...(await resolver()), previousTranslatedHandle: "", skipRedirect: true } : resolver(),
      }),
    );
    await awaitDetachedRetranslations();

    expect(shopify.registerCalls.map((c) => `${c.locale}:${c.value}`).sort()).toEqual([
      "de:kumiko-de",
      "fr:kumiko-fr",
    ]);
    // Only the REFRESHED German address owes a redirect.
    expect(shopify.redirectCalls).toEqual([{ from: "kiste-alt", to: "kumiko-de" }]);
  });

  it("without the opt-in a change event fills NO handle", async () => {
    policy.autoTranslateExternalChanges = true;
    policy.autoTranslateHandles = false;
    policy.purgeOnPrimaryChange = false;
    ai.translate = vi.fn(async () => ({}));

    await reconcileStaleTranslations(handleParams({ foreignLocales: ["de", "fr"], handleRedirect: resolver }));
    await awaitDetachedRetranslations();

    expect(shopify.registerCalls).toEqual([]);
  });

  it("DISCARDS a slug whose path is already redirected — the redirect would shadow the page", async () => {
    // Likeliest case: the AI translates the title back to the OLD primary
    // slug, whose path this very save just redirected to the new primary.
    policy.autoTranslateExternalChanges = true;
    policy.autoTranslateHandles = true;
    redirectTable.rows = [{ path: "/products/kumiko-schatulle", target: "/products/kumiko-box" }];
    ai.translate = vi.fn(async () => ({ de: { handle: "Kumiko Schatulle" } }));

    await reconcileStaleTranslations(handleParams({ handleRedirect: resolver }));
    await awaitDetachedRetranslations();

    expect(shopify.registerCalls).toEqual([]);
    expect(shopify.redirectCalls).toEqual([]);
    expect(shopify.removeCalls).toEqual([]);
  });

  it("leaves the handle for the next event when the redirect table cannot be read", async () => {
    policy.autoTranslateExternalChanges = true;
    policy.autoTranslateHandles = true;
    redirectTable.rows = null;
    ai.translate = vi.fn(async () => ({ de: { handle: "Kumiko Schatulle" } }));

    await reconcileStaleTranslations(handleParams({ handleRedirect: resolver }));
    await awaitDetachedRetranslations();

    expect(shopify.registerCalls).toEqual([]);
    // Transient: not recorded as a decision about this slug.
    expect(db.contentTranslation.updateMany).not.toHaveBeenCalled();
  });

  it("RECORDS a refused redirect, so the next look does not prove the same move again", async () => {
    // Keeping writes nothing, so without this the mirror digest stays old,
    // Shopify's row stays `outdated`, and the drift sweep hands the same page
    // over every night forever — one of its per-type slots each time.
    policy.autoTranslateExternalChanges = true;
    policy.autoTranslateHandles = true;

    await reconcileStaleTranslations(handleParams({ handleRedirect: async () => null }));
    await awaitDetachedRetranslations();

    expect(db.contentTranslation.updateMany).toHaveBeenCalledTimes(1);
    const call = (db.contentTranslation.updateMany.mock.calls[0] as unknown as [any])[0];
    expect(call.where).toMatchObject({ key: "handle", locale: "de", marketId: "" });
    // The digest moves; the VALUE is not in the write at all.
    expect(call.data).toEqual({ digest: NEW });
  });

  it("a DELIBERATELY discarded answer is recorded and does not fail the task", async () => {
    policy.autoTranslateExternalChanges = true;
    policy.autoTranslateHandles = true;
    ai.translate = vi.fn(async () => ({ de: { handle: "組子箱" } }));

    await reconcileStaleTranslations(handleParams({ handleRedirect: resolver }));
    await awaitDetachedRetranslations();

    expect(db.contentTranslation.updateMany).toHaveBeenCalledTimes(1);
    const final = db.task.update.mock.calls.at(-1) as unknown as [any];
    // Leaving the working URL alone is the designed outcome, not a failure.
    expect(final[0].data.status).toBe("completed");
    expect(final[0].data.error).toBeUndefined();
  });

  it("a TRANSIENT keep is not recorded — the next change event tries again", async () => {
    policy.autoTranslateExternalChanges = true;
    policy.autoTranslateHandles = true;
    ai.translate = vi.fn(async () => {
      throw new Error("provider down");
    });

    await reconcileStaleTranslations(handleParams({ handleRedirect: resolver }));
    await awaitDetachedRetranslations();

    expect(db.contentTranslation.updateMany).not.toHaveBeenCalled();
    const final = db.task.update.mock.calls.at(-1) as unknown as [any];
    expect(final[0].data.status).toBe("failed");
  });

  it("ATTACHES the production resolver when the caller passes none", async () => {
    // Every other test here injects its own `handleRedirect`, so without this
    // one `withHandleResolver` could become a no-op and nothing would notice —
    // every handle on every sync path would then be declined for good.
    policy.autoTranslateExternalChanges = true;
    policy.autoTranslateHandles = true;
    factory.built = 0;
    factory.resolver = resolver;
    ai.translate = vi.fn(async () => ({ de: { handle: "Kumiko Schatulle" } }));

    await reconcileStaleTranslations(handleParams());
    await awaitDetachedRetranslations();
    factory.resolver = null;

    expect(factory.built).toBe(1);
    expect(shopify.registerCalls).toEqual([
      { key: "handle", locale: "de", value: "kumiko-schatulle", translatableContentDigest: NEW },
    ]);
    expect(shopify.redirectCalls).toEqual([{ from: "kiste-alt", to: "kumiko-schatulle" }]);
  });

  it("REPORTS a redirect that could not be written after the handle was", async () => {
    // Unattended, and the mirror has advanced to the new slug — nothing will
    // ever rebuild that redirect, so the Task row is the only place the
    // merchant can learn the old foreign URL is dead.
    policy.autoTranslateExternalChanges = true;
    policy.autoTranslateHandles = true;
    ai.translate = vi.fn(async () => ({ de: { handle: "Kumiko Schatulle" } }));
    const redirect = await import("../../app/services/seo/handle-redirect.server");
    vi.mocked(redirect.applyTranslatedHandleRedirect).mockImplementationOnce(async () => {
      throw new Error("redirect API down");
    });

    await reconcileStaleTranslations(handleParams({ handleRedirect: resolver }));
    await awaitDetachedRetranslations();

    expect(shopify.registerCalls).toHaveLength(1);
    const final = db.task.update.mock.calls.at(-1) as unknown as [any];
    expect(final[0].data.status).toBe("completed_with_errors");
    expect(final[0].data.error).toBe("handle_redirects_missing:1");
    expect(JSON.parse(final[0].data.result)).toMatchObject({ redirectsMissing: 1 });
  });

  it("purges the handle when the opt-in is off — unchanged behaviour", async () => {
    policy.autoTranslateExternalChanges = true;
    policy.autoTranslateHandles = false;
    ai.translate = vi.fn(async () => ({ de: { handle: "egal" } }));

    await reconcileStaleTranslations(handleParams({ handleRedirect: resolver }));
    await awaitDetachedRetranslations();

    expect(shopify.registerCalls).toEqual([]);
    expect(shopify.removeCalls).toEqual([{ keys: ["handle"], locale: "de" }]);
  });

  it("discards an answer that cannot be normalised into a slug, and keeps the old one", async () => {
    policy.autoTranslateExternalChanges = true;
    policy.autoTranslateHandles = true;
    // A non-Latin answer collapses to "" under the ASCII sanitiser.
    ai.translate = vi.fn(async () => ({ de: { handle: "組子箱" } }));

    await reconcileStaleTranslations(handleParams({ handleRedirect: resolver }));
    await awaitDetachedRetranslations();

    expect(shopify.registerCalls).toEqual([]);
    expect(shopify.redirectCalls).toEqual([]);
    // Undelivered, but NOT swept into the fallback purge with the other
    // failures: that list deletes, and a deleted handle is a moved URL.
    expect(shopify.removeCalls).toEqual([]);
  });

  it("discards an answer identical to the PRIMARY handle — duplicate slugs break routing", async () => {
    policy.autoTranslateExternalChanges = true;
    policy.autoTranslateHandles = true;
    // The same rule the single editor (skip) and the bulk editor (fail the
    // cell) carry. Unattended, the AI answering with the primary slug is the
    // likeliest way one would get written.
    ai.translate = vi.fn(async () => ({ de: { handle: "Kumiko Box" } }));

    await reconcileStaleTranslations(handleParams({ handleRedirect: resolver }));
    await awaitDetachedRetranslations();

    expect(shopify.registerCalls).toEqual([]);
    expect(shopify.removeCalls).toEqual([]);
  });

  it("keeps the MARKET override of a handle it refreshed — an override is a URL too", async () => {
    policy.autoTranslateExternalChanges = true;
    policy.autoTranslateHandles = true;
    // The shop holds a market-scoped handle for the same (locale, key).
    db.contentTranslation.findMany.mockImplementation(async (args: any) =>
      args?.where?.marketId?.not === ""
        ? [{ resourceId: baseId, key: "handle", locale: "de", marketId: "gid://shopify/Market/1" }]
        : [],
    );
    ai.translate = vi.fn(async () => ({ de: { handle: "Kumiko Schatulle" } }));

    const id = freshProduct();
    baseId = id;
    await reconcileStaleTranslations(handleParams({ resourceId: id, handleRedirect: resolver }));
    await awaitDetachedRetranslations();

    // Nothing in this app can ever re-translate a market override (the redirect
    // decision refuses a market-scoped path), so removing it would move that
    // market's address with no redirect.
    expect(shopify.removeMarkets).toEqual([]);
  });

  it("does not purge the handle when the AI request itself fails", async () => {
    policy.autoTranslateExternalChanges = true;
    policy.autoTranslateHandles = true;
    ai.translate = vi.fn(async () => {
      throw new Error("provider down");
    });

    await reconcileStaleTranslations(handleParams({ handleRedirect: resolver }));
    await awaitDetachedRetranslations();

    // The locale's fallback sweep purges what it could not deliver — except a
    // handle, whose stale translation is a working URL.
    expect(shopify.removeCalls).toEqual([]);
    expect(shopify.registerCalls).toEqual([]);
  });

  it("still re-translates the other fields when a handle is left alone", async () => {
    policy.autoTranslateExternalChanges = true;
    policy.autoTranslateHandles = true;
    ai.translate = vi.fn(async () => ({ de: { title: "Kumiko Schatulle", handle: "egal" } }));

    await reconcileStaleTranslations(
      handleParams({
        translations: [
          { key: "handle", value: "kiste-alt", locale: "de", marketId: "", outdated: true },
          { key: "title", value: "Kiste", locale: "de", marketId: "", outdated: true },
        ],
        primaryContent: {
          handle: { value: "kumiko-box", digest: NEW },
          title: { value: "Kumiko Box", digest: NEW },
        },
        previousDigests: {
          [digestBaselineKey("de", "handle")]: OLD,
          [digestBaselineKey("de", "title")]: OLD,
        },
        handleRedirect: async () => null,
      }),
    );
    await awaitDetachedRetranslations();

    expect(shopify.registerCalls.map((c) => c.key)).toEqual(["title"]);
    expect(shopify.removeCalls).toEqual([]);
  });
});

describe("the PRIMARY digest baseline — a resource nobody has translated yet", () => {
  // The merchant report: auto-translate on, a title edited in the Shopify admin
  // on a product with NO translation. The first entrance cannot see it (no
  // translation row, no digest on one); only the per-resource baseline can.
  beforeEach(() => {
    policy.autoTranslateExternalChanges = true;
    policy.purgeOnPrimaryChange = false;
    // The brake tests below need a limit; the merchant's default is NONE, which
    // has its own test ("NO LIMIT set").
    policy.autoTranslateDailyLimit = 100;
    ai.translate = vi.fn(async (fields: Record<string, string>, locales: string[]) =>
      Object.fromEntries(
        locales.map((locale) => [
          locale,
          Object.fromEntries(Object.keys(fields).map((k) => [k, `${locale}-${k}`])),
        ]),
      ),
    );
  });

  /**
   * The presence check the second entrance asks SHOPIFY before filling: locale
   * → keys that really hold a value there. `null` = the query fails.
   */
  function shopifyHolding(present: Record<string, string[]> | null) {
    return {
      graphql: vi.fn(async (_query: string, opts?: { variables?: Record<string, unknown> }) => {
        if (present === null) throw new Error("Throttled");
        const vars = opts?.variables ?? {};
        const resource: Record<string, unknown> = {};
        for (const [name, locale] of Object.entries(vars)) {
          if (!name.startsWith("loc")) continue;
          resource[`l${name.slice(3)}`] = (present[String(locale)] ?? []).map((key) => ({ key, value: "v" }));
        }
        return { json: async () => ({ data: { translatableResource: resource } }) };
      }),
    } as never;
  }

  /** An untranslated product whose text is now NEW. */
  function untranslated(over: Record<string, unknown> = {}) {
    return baseParams({
      client: shopifyHolding({}),
      translations: [],
      previousDigests: {},
      foreignLocales: ["de", "fr"],
      ...over,
    });
  }

  it("RULE ONE: an EMPTY baseline table + a changed text ⇒ ZERO translations, only a baseline", async () => {
    // The first sync after the deploy. This is the expensive direction the whole
    // design is arranged around: without it, the first webhook per product would
    // translate the catalogue into every language on the merchant's key.
    const params = untranslated();
    const result = await reconcileStaleTranslations(params);
    await awaitDetachedRetranslations();

    expect(result).toEqual({ removed: 0, retranslating: 0 });
    expect(ai.translate).not.toHaveBeenCalled();
    expect(shopify.registerCalls).toEqual([]);
    expect(db.task.create).not.toHaveBeenCalled();
    // …and what it saw is recorded, so the NEXT edit is provable.
    expect(db.primaryDigestBaseline.upsert).toHaveBeenCalledTimes(1);
    expect((db.primaryDigestBaseline.upsert.mock.calls[0] as any[])[0]).toMatchObject({
      where: { shop_resourceId: { shop: SHOP, resourceId: params.resourceId } },
      create: { resourceType: "Product", digests: { title: NEW, body_html: NEW } },
    });
  });

  it("translates EVERY published locale once the digest moved against a stored baseline", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { title: OLD, body_html: OLD } });

    const result = await reconcileStaleTranslations(untranslated());
    await awaitDetachedRetranslations();

    expect(result.retranslating).toBe(4);
    expect(shopify.registerCalls.map((c) => `${c.locale}:${c.key}`).sort()).toEqual([
      "de:body_html",
      "de:title",
      "fr:body_html",
      "fr:title",
    ]);
    expect(shopify.removeCalls).toEqual([]);
  });

  it("leaves a locale whose translation Shopify reports `outdated: false` untouched", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { title: OLD } });

    await reconcileStaleTranslations(
      baseParams({
        client: shopifyHolding({ de: ["title"] }),
        translations: [{ key: "title", value: "Titel", locale: "de", marketId: "", outdated: false }],
        previousDigests: { [digestBaselineKey("de", "title")]: OLD },
        primaryContent: { title: { value: "Box", digest: NEW } },
        foreignLocales: ["de", "fr"],
      }),
    );
    await awaitDetachedRetranslations();

    expect(shopify.registerCalls.map((c) => `${c.locale}:${c.key}`)).toEqual(["fr:title"]);
    expect(shopify.removeCalls).toEqual([]);
  });

  it("a HANDLE-only move proven by the baseline fills the handle — with the opt-in", async () => {
    policy.autoTranslateHandles = true;
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { handle: OLD } });

    const result = await reconcileStaleTranslations(
      untranslated({
        primaryContent: { handle: { value: "kumiko-box", digest: NEW } },
        foreignLocales: ["de"],
        handleRedirect: async () => ({
          resource: "product" as const,
          previousTranslatedHandle: "",
          primaryHandle: "kumiko-box",
          otherLocaleHandles: [],
          previousHandleTakenElsewhere: false,
          previouslyLive: true,
          blogHandle: null,
          blogHandleTranslatedInLocale: false,
          skipRedirect: true,
        }),
      }),
    );
    await awaitDetachedRetranslations();

    expect(result.retranslating).toBe(1);
    expect(shopify.registerCalls.map((c) => `${c.locale}:${c.key}:${c.value}`)).toEqual(["de:handle:de-handle"]);
    expect(shopify.redirectCalls).toEqual([]);
  });

  it("a BLOG's handle-only move costs nothing — the resolver would refuse it at the very end", async () => {
    policy.autoTranslateHandles = true;
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { handle: OLD } });

    const result = await reconcileStaleTranslations(
      untranslated({
        resourceType: "Blog",
        contentKind: "blog",
        primaryContent: { handle: { value: "news", digest: NEW } },
        foreignLocales: ["de"],
      }),
    );
    await awaitDetachedRetranslations();

    expect(result).toEqual({ removed: 0, retranslating: 0 });
    expect(ai.translate).not.toHaveBeenCalled();
    // No claim, no budget unit spent on it.
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });

  it("a HANDLE-only move fills nothing without the opt-in", async () => {
    policy.autoTranslateHandles = false;
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { handle: OLD } });

    const result = await reconcileStaleTranslations(
      untranslated({ primaryContent: { handle: { value: "kumiko-box", digest: NEW } }, foreignLocales: ["de"] }),
    );
    await awaitDetachedRetranslations();

    expect(result).toEqual({ removed: 0, retranslating: 0 });
    expect(ai.translate).not.toHaveBeenCalled();
  });

  it("does nothing — and writes nothing — when the digest did not move", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { title: NEW, body_html: NEW } });

    const result = await reconcileStaleTranslations(untranslated());
    await awaitDetachedRetranslations();

    expect(result).toEqual({ removed: 0, retranslating: 0 });
    expect(ai.translate).not.toHaveBeenCalled();
    // A sync with no text change must not cost a database write.
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });

  it("reads the baseline BEFORE it writes the next one", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { title: OLD, body_html: OLD } });

    await reconcileStaleTranslations(untranslated());
    await awaitDetachedRetranslations();

    // The write here is the CLAIM — a compare-and-swap against exactly what
    // was read, so it cannot land before that read by construction.
    const readAt = db.primaryDigestBaseline.findUnique.mock.invocationCallOrder[0];
    const writeAt = db.primaryDigestBaseline.updateMany.mock.invocationCallOrder[0];
    expect(readAt).toBeLessThan(writeAt);
    expect((db.primaryDigestBaseline.updateMany.mock.calls[0] as any[])[0]).toMatchObject({
      where: { digests: { equals: { title: OLD, body_html: OLD } } },
      data: { digests: { title: NEW, body_html: NEW } },
    });
    // Already stored by the claim ⇒ no second write.
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });

  it("still advances the baseline with auto-translate OFF — a change seen then is not replayed later", async () => {
    policy.autoTranslateExternalChanges = false;
    policy.purgeOnPrimaryChange = true;
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { title: OLD, body_html: OLD } });

    const result = await reconcileStaleTranslations(untranslated());
    await awaitDetachedRetranslations();

    expect(result).toEqual({ removed: 0, retranslating: 0 });
    expect(shopify.registerCalls).toEqual([]);
    expect(db.primaryDigestBaseline.upsert).toHaveBeenCalledTimes(1);
  });

  it("writes NO baseline when the read failed — it would erase evidence it never compared", async () => {
    db.primaryDigestBaseline.findUnique.mockRejectedValue(new Error("db down"));

    const result = await reconcileStaleTranslations(untranslated());
    await awaitDetachedRetranslations();

    expect(result).toEqual({ removed: 0, retranslating: 0 });
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });

  it("THE BRAKE: past the daily cap the fill is refused, REPORTED, and its baseline HELD", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { title: OLD, body_html: OLD } });
    db.autoTranslateFillBudget.updateMany.mockResolvedValue({ count: 0 }); // cap reached
    // Two OTHER resources were refused earlier today; this one is the third.
    db.$queryRaw.mockResolvedValue([{ refused: 3 }]);

    const result = await reconcileStaleTranslations(untranslated());
    await awaitDetachedRetranslations();

    expect(result).toEqual({ removed: 0, retranslating: 0 });
    expect(ai.translate).not.toHaveBeenCalled();
    // Held, not swallowed: the claim had advanced the row, so the final write
    // puts both keys back to OLD — the next change event can still prove it.
    const putBack = (db.primaryDigestBaseline.updateMany.mock.calls[1] as any[])[0];
    expect(putBack.where.digests).toEqual({ equals: { title: NEW, body_html: NEW } });
    expect(putBack.data.digests).toEqual({ title: OLD, body_html: OLD });
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    // Visible: one Task row per shop and day, carrying a renderable code that
    // counts RESOURCES.
    expect(db.task.upsert).toHaveBeenCalledTimes(1);
    const task = (db.task.upsert.mock.calls[0] as any[])[0];
    expect(task.create.error).toMatch(/^auto_translate_daily_limit:3:100$/);
    expect(task.update.error).toBe(task.create.error);
    // …and the refused work is on the RETRY LIST, not merely waiting for the
    // product's next change event.
    const retry = (db.autoTranslateRetry.upsert.mock.calls[0] as any[])[0];
    expect(retry.create).toMatchObject({ reason: "limit", resourceType: "Product", attempts: 0, status: "pending" });
    expect(
      (retry.create.pairs as Array<{ key: string; locale: string }>).map((p) => `${p.locale}:${p.key}`).sort(),
    ).toEqual(["de:body_html", "de:title", "fr:body_html", "fr:title"]);
  });

  it("NO LIMIT set (the default): the budget is never asked and nothing is refused", async () => {
    policy.autoTranslateDailyLimit = null;
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { title: OLD, body_html: OLD } });
    db.autoTranslateFillBudget.findUnique.mockResolvedValue({ used: 10_000 });

    const result = await reconcileStaleTranslations(untranslated());
    await awaitDetachedRetranslations();

    expect(result.retranslating).toBe(4);
    expect(db.autoTranslateFillBudget.findUnique).not.toHaveBeenCalled();
    expect(db.autoTranslateFillBudget.updateMany).not.toHaveBeenCalled();
    expect(db.task.upsert).not.toHaveBeenCalled();
    expect(db.autoTranslateRetry.upsert).not.toHaveBeenCalled();
  });

  it("a FAILED run puts what it could not deliver on the retry list", async () => {
    policy.autoTranslateDailyLimit = null;
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { title: OLD, body_html: OLD } });
    ai.translate = vi.fn(async () => {
      throw new Error("provider down");
    });

    await reconcileStaleTranslations(untranslated());
    await awaitDetachedRetranslations();

    expect(shopify.registerCalls).toEqual([]);
    const retry = (db.autoTranslateRetry.upsert.mock.calls[0] as any[])[0];
    expect(retry.create).toMatchObject({ reason: "failed", attempts: 0, status: "pending" });
    expect((retry.create.pairs as unknown[]).length).toBe(4);
  });

  it("a run that delivered everything leaves NOTHING on the retry list", async () => {
    policy.autoTranslateDailyLimit = null;
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { title: OLD, body_html: OLD } });

    await reconcileStaleTranslations(untranslated());
    await awaitDetachedRetranslations();

    expect(shopify.registerCalls).toHaveLength(4);
    expect(db.autoTranslateRetry.upsert).not.toHaveBeenCalled();
  });

  it("counts a resource refused TWICE today once — resources, not events", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { title: OLD, body_html: OLD } });
    db.autoTranslateFillBudget.updateMany.mockResolvedValue({ count: 0 });
    const params = untranslated();
    // The statement appends only an ABSENT id and returns the distinct count;
    // a repeat refusal therefore reports the same number it did before.
    db.$queryRaw.mockResolvedValue([{ refused: 2 }]);

    await reconcileStaleTranslations(params);

    const [sql, ...values] = db.$queryRaw.mock.calls[0] as unknown as [TemplateStringsArray, ...unknown[]];
    expect(sql.join("?")).toMatch(/= ANY\(/);
    expect(values).toContain(params.resourceId);
    const task = (db.task.upsert.mock.calls[0] as any[])[0];
    expect(task.create.error).toMatch(/^auto_translate_daily_limit:2:\d+$/);
  });

  it("a SPENT budget is refused before anything costs a Shopify call", async () => {
    // During the mass edit the brake exists for, every further webhook used to
    // pay the existence query, the claim and its revert first.
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { title: OLD, body_html: OLD } });
    db.autoTranslateFillBudget.findUnique.mockResolvedValue({ used: 10_000 });
    const client = shopifyHolding({});
    const graphql = (client as unknown as { graphql: ReturnType<typeof vi.fn> }).graphql;

    const result = await reconcileStaleTranslations(untranslated({ client }));
    await awaitDetachedRetranslations();

    expect(result).toEqual({ removed: 0, retranslating: 0 });
    expect(graphql).not.toHaveBeenCalled();
    // No claim, and the row is left exactly as it is — never written with held
    // keys over what another webhook may have claimed.
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    expect(db.task.upsert).toHaveBeenCalledTimes(1);
  });

  it("a budget that could not be RESERVED is not reported as the daily limit", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { title: OLD, body_html: OLD } });
    db.autoTranslateFillBudget.updateMany.mockRejectedValue(new Error("db down"));

    const result = await reconcileStaleTranslations(untranslated({ client: shopifyHolding({}) }));
    await awaitDetachedRetranslations();

    // Fails closed…
    expect(result.retranslating).toBe(0);
    expect(ai.translate).not.toHaveBeenCalled();
    // …but "100 reached" would be a false statement about the shop.
    expect(db.task.upsert).not.toHaveBeenCalled();
  });

  it("the brake leaves the FIRST entrance's work alone — that work existed before it", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { title: OLD, body_html: OLD } });
    db.autoTranslateFillBudget.updateMany.mockResolvedValue({ count: 0 });

    const result = await reconcileStaleTranslations(
      baseParams({
        // Shopify confirms the fill target is empty, so the run really reaches
        // the claim and the (refusing) budget — with a bare mock the existence
        // check threw, the fill was held there, and this test passed without
        // the brake ever running.
        client: shopifyHolding({ de: ["title"] }),
        // title is translated in de and proven by ITS row; body_html is not
        // translated anywhere and rests on the primary baseline alone.
        translations: [{ key: "title", value: "Titre", locale: "de", marketId: "", outdated: true }],
        previousDigests: { [digestBaselineKey("de", "title")]: OLD },
        foreignLocales: ["de"],
      }),
    );
    await awaitDetachedRetranslations();

    expect(result.retranslating).toBe(1);
    expect(shopify.registerCalls.map((c) => `${c.locale}:${c.key}`)).toEqual(["de:title"]);
    // body_html's baseline is held back; title's advances.
    // Put back by a compare-and-swap on what OUR claim wrote — never an
    // unconditional upsert that could overwrite another event's newer claim.
    const putBack = (db.primaryDigestBaseline.updateMany.mock.calls[1] as any[])[0];
    expect(putBack.where.digests).toEqual({ equals: { title: NEW, body_html: NEW } });
    expect(putBack.data.digests).toEqual({ title: NEW, body_html: OLD });
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    // …and it WAS the brake that refused, not the existence check.
    expect(db.autoTranslateFillBudget.updateMany).toHaveBeenCalled();
  });

  it("asks SHOPIFY before filling: a locale the sync failed to read is not taken as empty", async () => {
    // The sync's read of `fr` failed, so the rows handed in say nothing about
    // it — but Shopify holds a (hand-written) French title. Filling it would
    // overwrite that translation.
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { title: OLD } });

    const result = await reconcileStaleTranslations(
      untranslated({
        client: shopifyHolding({ fr: ["title"] }),
        primaryContent: { title: { value: "Box", digest: NEW } },
      }),
    );
    await awaitDetachedRetranslations();

    expect(result.retranslating).toBe(1);
    expect(shopify.registerCalls.map((c) => `${c.locale}:${c.key}`)).toEqual(["de:title"]);
  });

  it("fills NOTHING and HOLDS the baseline when Shopify cannot answer that question", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { title: OLD, body_html: OLD } });

    const result = await reconcileStaleTranslations(untranslated({ client: shopifyHolding(null) }));
    await awaitDetachedRetranslations();

    expect(result).toEqual({ removed: 0, retranslating: 0 });
    expect(ai.translate).not.toHaveBeenCalled();
    expect(db.autoTranslateFillBudget.updateMany).not.toHaveBeenCalled();
    // Held: no evidence either way ⇒ the move stays provable.
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });

  it("the CLAIM: a second webhook for the same move loses the swap and starts nothing", async () => {
    // One admin save fires several `products/update`; both read OLD. Only the
    // compare-and-swap winner may translate, or every locale is done twice.
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { title: OLD, body_html: OLD } });
    db.primaryDigestBaseline.updateMany.mockResolvedValue({ count: 0 });

    const result = await reconcileStaleTranslations(untranslated());
    await awaitDetachedRetranslations();

    expect(result).toEqual({ removed: 0, retranslating: 0 });
    expect(ai.translate).not.toHaveBeenCalled();
    expect(db.autoTranslateFillBudget.updateMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });

  it("does not advance the baseline while a save of OURS is in flight for the resource", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { title: OLD, body_html: OLD } });
    const params = untranslated();
    markTranslationSaved(params.resourceId as string);

    await reconcileStaleTranslations(params);

    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });

  it("a price edit (no text digest moved) costs no policy read, no budget and no write", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { title: NEW, body_html: NEW } });

    await reconcileStaleTranslations(untranslated());

    expect(db.autoTranslateFillBudget.updateMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });
});

describe("seedPrimaryDigestBaselines", () => {
  it("only ever CREATES — a full sync never advances an existing baseline", async () => {
    // The full sync does not reconcile, so advancing a row here would swallow
    // every admin edit since the last change event: the move could no longer
    // be proven by anything. `skipDuplicates` is the whole rule.
    const { seedPrimaryDigestBaselines } = await import(
      "../../app/services/translations/stale-translation-sync.server"
    );
    db.primaryDigestBaseline.createMany.mockClear();

    await seedPrimaryDigestBaselines(SHOP, "Product", [
      {
        resourceId: "gid://shopify/Product/1",
        content: [
          { key: "title", digest: NEW },
          // Not a key this app manages: never part of a baseline.
          { key: "vendor", digest: "x" },
        ],
      },
      // Nothing managed with a digest: no row at all.
      { resourceId: "gid://shopify/Product/2", content: [{ key: "title", digest: null }] },
    ]);

    const call = (db.primaryDigestBaseline.createMany.mock.calls[0] as unknown as [any])[0];
    expect(call.skipDuplicates).toBe(true);
    expect(call.data).toEqual([
      { shop: SHOP, resourceId: "gid://shopify/Product/1", resourceType: "Product", digests: { title: NEW } },
    ]);
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });
});

describe("retryAutoTranslation — one row of the retry list", () => {
  beforeEach(() => {
    policy.autoTranslateExternalChanges = true;
    policy.purgeOnPrimaryChange = false;
    ai.translate = vi.fn(async (fields: Record<string, string>, locales: string[]) =>
      Object.fromEntries(
        locales.map((locale) => [
          locale,
          Object.fromEntries(Object.keys(fields).map((k) => [k, `${locale}-${k}`])),
        ]),
      ),
    );
    // The row the run settles when it ends.
    db.autoTranslateRetry.findUnique.mockResolvedValue({
      attempts: 1,
      pairs: ["de", "fr", "it"].map((locale) => ({ key: "title", locale })),
    });
  });

  /** Shopify NOW: locale -> key -> value. */
  function shopifyNow(state: Record<string, Record<string, string>>) {
    return {
      graphql: vi.fn(async (_query: string, opts?: { variables?: Record<string, unknown> }) => {
        const vars = opts?.variables ?? {};
        const resource: Record<string, unknown> = {
          translatableContent: [{ key: "title", value: "Box", digest: NEW }],
        };
        for (const [name, locale] of Object.entries(vars)) {
          if (!name.startsWith("loc")) continue;
          resource[`l${name.slice(3)}`] = Object.entries(state[String(locale)] ?? {}).map(([key, value]) => ({
            key,
            value,
          }));
        }
        return { json: async () => ({ data: { translatableResource: resource } }) };
      }),
    } as never;
  }

  const retryParams = (
    client: never,
    pairs = ["de", "fr", "it"].map((locale) => ({ key: "title", locale })),
    reason: "limit" | "failed" = "failed",
  ) => ({
    client,
    shop: SHOP,
    retryId: "retry-1",
    resourceId: freshProduct(),
    resourceType: "Product",
    contentKind: "product" as const,
    pairs,
    reason,
  });

  it("FILLS only what is empty — a value anybody wrote meanwhile wins, outdated or not", async () => {
    const client = shopifyNow({ fr: { title: "Boîte" }, it: { title: "Scatola vecchia" } });

    const outcome = await retryAutoTranslation(retryParams(client));
    await awaitDetachedRetranslations();

    expect(outcome).toBe("started");
    expect(shopify.registerCalls.map((c) => `${c.locale}:${c.key}`)).toEqual(["de:title"]);
    // Everything handed and nothing new on the row ⇒ the row goes.
    expect(db.autoTranslateRetry.delete).toHaveBeenCalledWith({ where: { id: "retry-1" } });
  });

  it("settles without a run when nothing is owed any more", async () => {
    db.autoTranslateRetry.findUnique.mockResolvedValue({ attempts: 1, pairs: [{ key: "title", locale: "de" }] });
    const client = shopifyNow({ de: { title: "Kiste" } });
    const outcome = await retryAutoTranslation(retryParams(client, [{ key: "title", locale: "de" }]));
    expect(outcome).toBe("settled");
    expect(ai.translate).not.toHaveBeenCalled();
    expect(db.autoTranslateRetry.delete).toHaveBeenCalled();
  });

  it("a LIMIT row still obeys the daily limit — postponed without counting the attempt", async () => {
    policy.autoTranslateDailyLimit = 5;
    db.autoTranslateFillBudget.updateMany.mockResolvedValue({ count: 0 });

    const outcome = await retryAutoTranslation(retryParams(shopifyNow({}), undefined, "limit"));
    await awaitDetachedRetranslations();

    expect(outcome).toBe("postponed");
    expect(ai.translate).not.toHaveBeenCalled();
    const update = (db.autoTranslateRetry.update.mock.calls[0] as any[])[0];
    expect(update.data).toMatchObject({ attempts: 0, status: "pending", reason: "limit" });
  });

  it("a FAILED row does not spend the limit again — its unit was spent when it first ran", async () => {
    policy.autoTranslateDailyLimit = 5;
    db.autoTranslateFillBudget.updateMany.mockResolvedValue({ count: 0 });

    const outcome = await retryAutoTranslation(retryParams(shopifyNow({}), undefined, "failed"));
    await awaitDetachedRetranslations();

    expect(outcome).toBe("started");
    expect(db.autoTranslateFillBudget.updateMany).not.toHaveBeenCalled();
  });

  it("does nothing while the auto-translation is switched off — postponed, reason untouched", async () => {
    policy.autoTranslateExternalChanges = false;
    const outcome = await retryAutoTranslation(retryParams(shopifyNow({})));
    expect(outcome).toBe("postponed");
    expect(ai.translate).not.toHaveBeenCalled();
    const update = (db.autoTranslateRetry.update.mock.calls[0] as any[])[0];
    expect(update.data.reason).toBeUndefined();
  });

  it("stands down while the merchant has just saved translations of the resource", async () => {
    const params = retryParams(shopifyNow({}));
    markTranslationSaved(params.resourceId);
    expect(await retryAutoTranslation(params)).toBe("postponed");
    expect(ai.translate).not.toHaveBeenCalled();
  });

  it("stands down while a run for the SAME resource is in flight — no double translation", async () => {
    // A webhook (or the sweep) is filling this resource right now; a retry that
    // read Shopify before that run lands would translate every locale again.
    policy.autoTranslateDailyLimit = null;
    let release!: () => void;
    ai.translate = vi.fn(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ de: { title: "x" } });
        }),
    );
    const resourceId = freshProduct();
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { title: OLD } });
    await reconcileStaleTranslations(
      baseParams({
        resourceId,
        client: { graphql: vi.fn(async () => ({ json: async () => ({ data: { translatableResource: { l0: [] } } }) })) },
        translations: [],
        previousDigests: {},
        primaryContent: { title: { value: "Box", digest: NEW } },
        foreignLocales: ["de"],
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    const outcome = await retryAutoTranslation({ ...retryParams(shopifyNow({})), resourceId });
    expect(outcome).toBe("postponed");

    release?.();
    await awaitDetachedRetranslations();
  });

  it("ADVANCES the held primary baseline, so the next change event does not prove the move again", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { title: OLD, body_html: OLD } });

    await retryAutoTranslation(retryParams(shopifyNow({})));
    await awaitDetachedRetranslations();

    const write = (db.primaryDigestBaseline.upsert.mock.calls[0] as any[])[0];
    // Only the RETRIED key moves; the other keeps its digest.
    expect(write.update.digests).toEqual({ title: NEW, body_html: OLD });
  });

  it("never purges MARKET overrides — that belongs to the moment the text changed", async () => {
    db.contentTranslation.findMany.mockImplementation(async (args: any) =>
      args?.where?.marketId === "" ? [] : [{ resourceId: "x", key: "title", locale: "de", marketId: "gid://shopify/Market/5" }],
    );

    await retryAutoTranslation(retryParams(shopifyNow({})));
    await awaitDetachedRetranslations();

    expect(shopify.removeMarkets).toEqual([]);
    db.contentTranslation.findMany.mockImplementation(async () => []);
  });

  it("a retry run that FAILS again settles its row with what is still owed — never a second row", async () => {
    ai.translate = vi.fn(async () => {
      throw new Error("provider down");
    });

    await retryAutoTranslation(retryParams(shopifyNow({})));
    await awaitDetachedRetranslations();

    expect(db.autoTranslateRetry.upsert).not.toHaveBeenCalled();
    const update = (db.autoTranslateRetry.update.mock.calls[0] as any[])[0];
    expect(update.where).toEqual({ id: "retry-1" });
    expect((update.data.pairs as unknown[]).length).toBe(3);
    expect(update.data.lastError).toMatch(/^(not_delivered|could_not_start|run_failed)$/);
  });
});

describe("a MANAGED-AI stand-down never costs the retry list, the daily limit or the baseline", () => {
  // The gate's refusal used to come back as `retranslating: 0` — which the retry
  // read as "nothing owed" and DELETED its row, after spending a unit of the
  // daily limit and advancing the primary baseline. And the sync-side brake
  // spent both before the repair's gate ever ran, with nothing put on the list.
  beforeEach(() => {
    policy.autoTranslateExternalChanges = true;
    policy.purgeOnPrimaryChange = false;
    ai.translate = vi.fn(async (fields: Record<string, string>, locales: string[]) =>
      Object.fromEntries(
        locales.map((locale) => [
          locale,
          Object.fromEntries(Object.keys(fields).map((k) => [k, `${locale}-${k}`])),
        ]),
      ),
    );
  });

  function shopifyNow() {
    return {
      graphql: vi.fn(async (_query: string, opts?: { variables?: Record<string, unknown> }) => {
        const resource: Record<string, unknown> = {
          translatableContent: [
            { key: "title", value: "Box", digest: NEW },
            { key: "body_html", value: "<p>Box</p>", digest: NEW },
          ],
        };
        for (const name of Object.keys(opts?.variables ?? {})) {
          if (name.startsWith("loc")) resource[`l${name.slice(3)}`] = [];
        }
        return { json: async () => ({ data: { translatableResource: resource } }) };
      }),
    } as never;
  }

  const retryParams = (reason: "limit" | "failed" = "limit") => ({
    client: shopifyNow(),
    shop: SHOP,
    retryId: "retry-m",
    resourceId: freshProduct(),
    resourceType: "Product",
    contentKind: "product" as const,
    pairs: ["de", "fr"].map((locale) => ({ key: "title", locale })),
    reason,
  });

  it("retry: the row is KEPT, the limit NOT spent and the baseline NOT advanced", async () => {
    gate.refusal = "consentMissing";
    policy.autoTranslateDailyLimit = 5;
    db.autoTranslateRetry.findUnique.mockResolvedValue({ attempts: 1, pairs: retryParams().pairs });
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { title: OLD } });

    const outcome = await retryAutoTranslation(retryParams("limit"));
    await awaitDetachedRetranslations();

    expect(outcome).toBe("postponed");
    expect(ai.translate).not.toHaveBeenCalled();
    expect(db.autoTranslateRetry.delete).not.toHaveBeenCalled();
    expect(db.autoTranslateFillBudget.updateMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    const update = (db.autoTranslateRetry.update.mock.calls[0] as any[])[0];
    // The attempt the processor counted is given back; the reason says why.
    expect(update.data).toMatchObject({
      attempts: 0,
      status: "pending",
      lastError: "managed_ai_refused:consentMissing",
    });
  });

  it("retry: a refusal INSIDE the run postpones the row — never counted, never exhausted", async () => {
    // Attempt two of two: counted as a failure this would be `exhausted`.
    db.autoTranslateRetry.findUnique.mockResolvedValue({ attempts: 2, pairs: retryParams().pairs });
    ai.translate = vi.fn(async () => {
      throw new ManagedAiRefusedError("budgetExceeded");
    });

    // An OLDER refusal row exists today: a retry run's row folds into it
    // (the nightly sweep is what can produce hundreds; nobody watches them).
    db.task.findFirst.mockResolvedValue({ id: "earlier-stand-down" });

    const outcome = await retryAutoTranslation(retryParams("failed"));
    await awaitDetachedRetranslations();

    expect(outcome).toBe("started");
    expect(db.task.delete).toHaveBeenCalledTimes(1);
    // Only a strictly older row may absorb this one — never "any other row".
    const foldQuery = (db.task.findFirst.mock.calls.at(-1) as any[])[0];
    expect(foldQuery.where.OR).toBeDefined();
    expect(shopify.registerCalls).toEqual([]);
    expect(shopify.removeCalls).toEqual([]);
    expect(db.autoTranslateRetry.delete).not.toHaveBeenCalled();
    const update = (db.autoTranslateRetry.update.mock.calls[0] as any[])[0];
    expect(update.where).toEqual({ id: "retry-m" });
    expect(update.data).toMatchObject({
      attempts: 1,
      status: "pending",
      lastError: "managed_ai_refused:budgetExceeded",
    });
    expect(update.data.status).not.toBe("exhausted");
  });

  it("sync: a first fill is DEFERRED — no unit, no claim, no baseline write, and it is on the list", async () => {
    gate.refusal = "managedUnavailable";
    policy.autoTranslateDailyLimit = 100;
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { title: OLD, body_html: OLD } });
    const client = shopifyNow();
    const graphql = (client as unknown as { graphql: ReturnType<typeof vi.fn> }).graphql;

    const result = await reconcileStaleTranslations(
      baseParams({ client, translations: [], previousDigests: {}, foreignLocales: ["de", "fr"] }),
    );
    await awaitDetachedRetranslations();

    expect(result).toMatchObject({ retranslating: 0, startFailed: true, managedStandDown: "managedUnavailable" });
    expect(ai.translate).not.toHaveBeenCalled();
    expect(graphql).not.toHaveBeenCalled();
    expect(db.autoTranslateFillBudget.updateMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    expect(shopify.removeCalls).toEqual([]);

    const enqueued = (db.autoTranslateRetry.upsert.mock.calls[0] as any[])[0];
    expect((enqueued.create.pairs as Array<{ key: string; locale: string }>).map((p) => `${p.locale}:${p.key}`).sort()).toEqual([
      "de:body_html",
      "de:title",
      "fr:body_html",
      "fr:title",
    ]);
    // Never spent its unit, so the retry spends it; the count is not reset.
    expect(enqueued.update.reason).toBe("limit");
    expect(enqueued.update.attempts).toBeUndefined();
    expect(enqueued.update.lastError).toBe("managed_ai_refused:managedUnavailable");
  });

  it("sync: a refusal INSIDE a normal run defers its pairs without resetting the attempt count", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { title: OLD, body_html: OLD } });
    // An earlier refusal row exists today — but a run an in-app save or a
    // change event started may be WATCHED by a page, so its row is kept.
    db.task.findFirst.mockResolvedValue({ id: "earlier-stand-down" });
    ai.translate = vi.fn(async () => {
      throw new ManagedAiRefusedError("tasterExhausted");
    });

    const result = await reconcileStaleTranslations(
      baseParams({ client: shopifyNow(), translations: [], previousDigests: {}, foreignLocales: ["de"] }),
    );
    await awaitDetachedRetranslations();

    expect(result.retranslating).toBe(2);
    expect(shopify.registerCalls).toEqual([]);
    expect(shopify.removeCalls).toEqual([]);
    const enqueued = (db.autoTranslateRetry.upsert.mock.calls.at(-1) as any[])[0];
    expect(enqueued.update.reason).toBe("failed");
    expect(enqueued.update.attempts).toBeUndefined();
    expect(enqueued.update.lastError).toBe("managed_ai_refused:tasterExhausted");
    expect(db.task.delete).not.toHaveBeenCalled();
  });
});

describe("the primary baseline is evidence for the drift sweep — REAL reconciliation, then a sweep", () => {
  const PAGE = "gid://shopify/Page/77";
  const PAGE2 = "gid://shopify/Page/78";

  /** A sweep over one PAGE node whose body moved (title unchanged), nothing translated. */
  async function sweepOnce(id = PAGE) {
    const { scanTranslationDrift } = await import("../../app/services/translations/translation-drift-scan.server");
    const reconcile = vi.fn(async () => ({ removed: 0, retranslating: 1 }));
    const gateway = {
      graphql: async (query: string) =>
        ({
          json: async () => ({
            data: {
              translatableResources: {
                edges: /resourceType: PAGE/.test(query)
                  ? [
                      {
                        node: {
                          resourceId: id,
                          translatableContent: [
                            { key: "title", value: "T", digest: NEW },
                            { key: "body_html", value: "B", digest: NEW },
                          ],
                          l0: [{ key: "title", value: null }, { key: "body_html", value: null }],
                        },
                      },
                    ]
                  : [],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          }),
        }) as unknown as Response,
    } as never;
    const result = await scanTranslationDrift({ gateway, shop: SHOP, foreignLocales: ["de"], reconcile: reconcile as never, translateHandles: false });
    return { result, reconcile };
  }

  it("K1: an app save of the TITLE does not record an admin edit of the BODY as seen", async () => {
    policy.autoTranslateExternalChanges = true;
    policy.purgeOnPrimaryChange = false;
    db.contentTranslation.findMany.mockReset();
    db.contentTranslation.findMany.mockResolvedValue([]);
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { title: OLD, body_html: OLD } });
    const client = {
      graphql: vi.fn(async (query: string, opts: { variables?: Record<string, unknown> }) => ({
        ok: true,
        json: async () =>
          query.includes("stalePrimaryContent")
            ? {
                data: {
                  translatableResourcesByIds: {
                    edges: ((opts?.variables?.resourceIds as string[]) ?? []).map((resourceId) => ({
                      node: {
                        resourceId,
                        // the body was ALSO edited in the Shopify admin: its digest moved too
                        translatableContent: [
                          { key: "title", value: "T", digest: NEW },
                          { key: "body_html", value: "B", digest: NEW },
                        ],
                      },
                    })),
                  },
                },
              }
            : { data: { translatableResourcesByIds: { edges: [] } } },
      })),
    } as never;

    await reconcileAfterPrimarySave({
      client,
      shop: SHOP,
      resourceId: PAGE,
      resourceType: "Page",
      contentKind: "page",
      resourceTitle: "About",
      changed: [{ key: "title" }],
      foreignLocales: ["de"],
      policy: policy as never,
    });
    await awaitDetachedRetranslations();

    const stored = (db.primaryDigestBaseline.upsert.mock.calls[0] as any[])[0].update.digests;
    expect(stored).toEqual({ title: NEW, body_html: OLD });

    // …so the nightly sweep still proves the body move.
    db.primaryDigestBaseline.findMany.mockResolvedValue([{ resourceId: PAGE, digests: stored }]);
    const { result, reconcile } = await sweepOnce();
    expect(result.handed).toBe(1);
    expect(reconcile).toHaveBeenCalledTimes(1);
  });

  it("K2: a managed stand-down inside the repair leaves the baseline exactly where it was", async () => {
    policy.autoTranslateExternalChanges = true;
    policy.purgeOnPrimaryChange = false;
    gate.refusal = "consentMissing";
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { title: OLD, body_html: OLD } });

    const result = await reconcileStaleTranslations(
      baseParams({
        // another resource than K1's: that save marked PAGE as recently saved
        resourceId: PAGE2,
        resourceType: "Page",
        contentKind: "page",
        client: { graphql: vi.fn(async () => ({ json: async () => ({ data: {} }) })) } as never,
        // Every published locale already holds both keys: no FILL entry exists,
        // so the sync-side brake never asks the gate and the REPAIR's own gate
        // is the one that stands down.
        translations: [
          { key: "title", value: "Titel", locale: "de", marketId: "", outdated: true },
          { key: "body_html", value: "Text", locale: "de", marketId: "", outdated: true },
        ],
        previousDigests: {
          [digestBaselineKey("de", "title")]: OLD,
          [digestBaselineKey("de", "body_html")]: OLD,
        },
        primaryContent: {
          title: { value: "T", digest: NEW },
          body_html: { value: "B", digest: NEW },
        },
        foreignLocales: ["de"],
      }),
    );
    await awaitDetachedRetranslations();

    expect(result.managedStandDown).toBeTruthy();
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();

    // …so the sweep, once the budget is back, still proves the move.
    gate.refusal = null;
    db.primaryDigestBaseline.findMany.mockResolvedValue([{ resourceId: PAGE2, digests: { title: OLD, body_html: OLD } }]);
    const { result: swept } = await sweepOnce(PAGE2);
    expect(swept.handed).toBe(1);
  });

  it("K2b: a claim that was WON and then stood down is taken back — conditionally", async () => {
    policy.autoTranslateExternalChanges = true;
    policy.purgeOnPrimaryChange = false;
    policy.autoTranslateDailyLimit = null;
    // the brake's own gate check passes, the repair's gate refuses
    gate.refusal = "consentMissing";
    gate.pass = 1;
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { title: OLD, body_html: OLD } });

    const result = await reconcileStaleTranslations(
      baseParams({ ...({} as object), resourceId: "gid://shopify/Page/79", resourceType: "Page", contentKind: "page", client: { graphql: vi.fn(async () => ({ json: async () => ({ data: { translatableResource: { l0: [] } } }) })) } as never, translations: [], previousDigests: {}, foreignLocales: ["de"] }),
    );
    await awaitDetachedRetranslations();

    expect(result.managedStandDown).toBeTruthy();
    const calls = db.primaryDigestBaseline.updateMany.mock.calls as any[];
    // 1: the claim (equals the original), 2: the rollback (equals what the claim wrote)
    expect(calls).toHaveLength(2);
    expect(calls[0][0].where.digests.equals).toEqual({ title: OLD, body_html: OLD });
    expect(calls[1][0].where.digests.equals).toEqual({ title: NEW, body_html: NEW });
    expect(calls[1][0].data.digests).toEqual({ title: OLD, body_html: OLD });
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });
});



describe("featured-image alt of a collection / article reconciled from outside (7.2)", () => {
  const PARENT = "gid://shopify/Collection/9001";
  const IMAGE = "gid://shopify/CollectionImage/77";
  const BASELINE_ID = `${PARENT}#featuredAlt`;

  beforeEach(() => {
    policy.autoTranslateExternalChanges = true;
    policy.purgeOnPrimaryChange = false;
    policy.autoTranslateDailyLimit = null;
    db.contentTranslation.findMany.mockResolvedValue([]);
    db.autoTranslateRetry.upsert.mockClear();
  });

  /** The IMAGE resource as Shopify answers the presence check. */
  function imageHolding(present: Record<string, string[]> | null) {
    return {
      graphql: vi.fn(async (_query: string, opts?: { variables?: Record<string, unknown> }) => {
        if (present === null) throw new Error("Throttled");
        const vars = opts?.variables ?? {};
        const resource: Record<string, unknown> = {};
        for (const [name, locale] of Object.entries(vars)) {
          if (!name.startsWith("loc")) continue;
          resource[`l${name.slice(3)}`] = (present[String(locale)] ?? []).map((key) => ({ key, value: "v" }));
        }
        return { json: async () => ({ data: { translatableResource: resource } }) };
      }),
    } as never;
  }

  const run = (over: Record<string, unknown> = {}, parent = `gid://shopify/Collection/${++nextProductId}9`) =>
    reconcileFeaturedAlt({
      client: imageHolding({}),
      shop: SHOP,
      parentId: parent,
      parentType: "Collection",
      imageId: IMAGE,
      parentTitle: "Sommer",
      rows: [],
      primaryContent: { alt: { value: "Ein Bild", digest: NEW } },
      foreignLocales: ["de", "fr"],
      sourceLocale: "en",
      ...over,
    });

  it("RULE ONE: no stored baseline ⇒ nothing translated, only the alt's OWN baseline row is written", async () => {
    const parent = `gid://shopify/Collection/${++nextProductId}1`;
    const result = await run({}, parent);
    await awaitDetachedRetranslations();

    expect(result).toEqual({ removed: 0, retranslating: 0 });
    expect(shopify.registerCalls).toEqual([]);
    expect(db.task.create).not.toHaveBeenCalled();
    // Its own row — never a key in the parent's map (the content pass CAS-claims that one).
    const call = (db.primaryDigestBaseline.upsert.mock.calls[0] as any[])[0];
    expect(call.where.shop_resourceId).toEqual({ shop: SHOP, resourceId: `${parent}#featuredAlt` });
    expect(call.create).toMatchObject({ resourceType: "CollectionImage", digests: { alt: NEW } });
  });

  it("an alt changed in the Shopify admin FILLS every language that holds nothing, addressed on the IMAGE", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
    const parent = `gid://shopify/Collection/${++nextProductId}2`;

    const result = await run({}, parent);
    await awaitDetachedRetranslations();

    expect(result.retranslating).toBe(2);
    expect(shopify.registerTargets).toEqual([IMAGE, IMAGE]);
    expect(shopify.registerCalls.map((c) => `${c.locale}:${c.key}`).sort()).toEqual(["de:alt", "fr:alt"]);
    // Mirrored on the PARENT under the key both editors read.
    const rows = db.contentTranslation.upsert.mock.calls.map((c: any[]) => c[0].where.shop_resourceId_key_locale_marketId);
    expect(rows.map((r: any) => `${r.resourceId}:${r.key}:${r.locale}`).sort()).toEqual([
      `${parent}:image_alt_text:de`,
      `${parent}:image_alt_text:fr`,
    ]);
    expect(shopify.removeCalls).toEqual([]);
  });

  it("REFRESHES an existing translation on the DIGEST move alone - Shopify never flags an image alt outdated (owner 2026-11-30)", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });

    const held: Record<string, string> = { de: "Altes Bild", fr: "Image à la main" };
    const base = imageHolding({ de: ["alt"], fr: ["alt"] }) as any;
    const client = {
      graphql: vi.fn(async (q: string, o?: any) =>
        q.includes("localeStatePresentOne")
          ? {
              json: async () => ({
                data: {
                  translatableResource: {
                    resourceId: IMAGE,
                    translatableContent: [{ key: "alt", digest: NEW }],
                    translations: [{ key: "alt", value: held[o.variables.locale], outdated: false }],
                  },
                },
              }),
            }
          : base.graphql(q, o),
      ),
    } as never;
    await run({
      client,
      rows: [
        { key: "alt", value: "Altes Bild", locale: "de", marketId: "", outdated: true },
        { key: "alt", value: "Image à la main", locale: "fr", marketId: "", outdated: false },
      ],
    });
    await awaitDetachedRetranslations();

    expect(shopify.registerCalls.map((c) => `${c.locale}:${c.key}`).sort()).toEqual(["de:alt", "fr:alt"]);
    expect(shopify.removeCalls).toEqual([]);
  });

  it("RULE ONE still holds for a refresh: an existing translation and a moved text but NO stored baseline ⇒ nothing is written", async () => {
    const parent = `gid://shopify/Collection/${++nextProductId}8`;
    await run(
      {
        client: imageHolding({ fr: ["alt"] }),
        rows: [{ key: "alt", value: "Image", locale: "fr", marketId: "", outdated: false }],
      },
      parent,
    );
    await awaitDetachedRetranslations();
    expect(shopify.registerCalls).toEqual([]);
  });

  it("a translation written by somebody else between the detection and the write is NOT overwritten (the re-read is the protection)", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
    const base = imageHolding({ fr: ["alt"] }) as any;
    const client = {
      graphql: vi.fn(async (q: string, o?: any) => {
        if (!q.includes("localeStatePresentOne")) return base.graphql(q, o);
        return {
          json: async () => ({
            data: {
              translatableResource: {
                resourceId: IMAGE,
                translatableContent: [{ key: "alt", digest: NEW }],
                translations: [{ key: "alt", value: "Vom Skript", outdated: false }],
              },
            },
          }),
        };
      }),
    } as never;
    await run({
      client,
      foreignLocales: ["fr"],
      rows: [{ key: "alt", value: "Image à la main", locale: "fr", marketId: "", outdated: false }],
    });
    await awaitDetachedRetranslations();
    expect(shopify.registerCalls).toEqual([]);
    expect(shopify.removeCalls).toEqual([]);
  });

  describe("review K1 / M1 / M2 - a digest-proven refresh is never a removal, never a retry row", () => {
    const rereadOne = (value: string) => {
      const base = imageHolding({ fr: ["alt"] }) as any;
      return {
        graphql: vi.fn(async (q: string, o?: any) =>
          q.includes("localeStatePresentOne")
            ? { json: async () => ({ data: { translatableResource: { resourceId: IMAGE, translatableContent: [{ key: "alt", digest: NEW }], translations: [{ key: "alt", value, outdated: false }] } } }) }
            : base.graphql(q, o),
        ),
      } as never;
    };
    const changed = { rows: [{ key: "alt", value: "Image ancienne", locale: "fr", marketId: "", outdated: false }], foreignLocales: ["fr"] };

    it("K1: auto-translate OFF, deletion ON, changed alt: nothing is removed (only what Shopify flags is a purge)", async () => {
      policy.autoTranslateExternalChanges = false;
      policy.purgeOnPrimaryChange = true;
      policy.purgeUnreconciledSurfaces = true;
      db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
      await run({ client: rereadOne("Image ancienne"), ...changed });
      await awaitDetachedRetranslations();
      expect(shopify.removeCalls).toEqual([]);
      expect(shopify.registerCalls).toEqual([]);
    });

    it("K1: auto-translate ON, deletion ON, an alt the value prompt would flatten (a line break): declined, never removed", async () => {
      policy.purgeOnPrimaryChange = true;
      policy.purgeUnreconciledSurfaces = true;
      db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
      await run({
        client: rereadOne("Image ancienne"),
        primaryContent: { alt: { value: "Zeile eins\nZeile zwei", digest: NEW } },
        ...changed,
      });
      await awaitDetachedRetranslations();
      expect(shopify.removeCalls).toEqual([]);
    });

    it("M1: a digest-proven refresh the AI could not deliver is NOT on the retry list (the claim goes back instead)", async () => {
      db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
      ai.translateValues = vi.fn(async () => {
        throw new Error("provider down");
      });
      db.autoTranslateRetry.upsert.mockClear();
      await run({ client: rereadOne("Image ancienne"), ...changed });
      await awaitDetachedRetranslations();
      expect(db.autoTranslateRetry.upsert).not.toHaveBeenCalled();
      expect(shopify.removeCalls).toEqual([]);
    });

    it("review: featured alt, refresh + fill, managed AI refuses: nothing is claimed and no fill is deferred", async () => {
      gate.refusal = "consentMissing";
      gate.pass = 0;
      db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
      db.autoTranslateRetry.upsert.mockClear();
      db.primaryDigestBaseline.updateMany.mockClear();
      await run({ client: rereadOne("Image ancienne"), ...changed, foreignLocales: ["fr", "de"] });
      await awaitDetachedRetranslations();
      gate.refusal = null;
      expect(db.autoTranslateRetry.upsert).not.toHaveBeenCalled();
      expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
      expect(shopify.registerCalls).toEqual([]);
    });

    it("B1: only a CollectionImage / ArticleImage is read one by one; options, values and metafields stay in ONE bundled query per locale", async () => {
      const seen: string[] = [];
      const gateway = {
        graphql: vi.fn(async (q: string, o?: any) => {
          seen.push(q.includes("localeStatePresentOne") ? `one:${o.variables.resourceId}` : `bundled:${o.variables.resourceIds.join(",")}`);
          if (q.includes("localeStatePresentOne")) {
            return { json: async () => ({ data: { translatableResource: { resourceId: o.variables.resourceId, translatableContent: [], translations: [] } } }) };
          }
          return {
            json: async () => ({
              data: { translatableResourcesByIds: { edges: o.variables.resourceIds.map((id: string) => ({ node: { resourceId: id, translatableContent: [], translations: [] } })) } },
            }),
          };
        }),
      } as never;
      const ids = [
        "gid://shopify/MediaImage/1",
        "gid://shopify/ProductOption/2",
        "gid://shopify/ProductOptionValue/3",
        "gid://shopify/Metafield/4",
        "gid://shopify/CollectionImage/5",
        "gid://shopify/ArticleImage/6",
      ];
      const states = await localeStatesOnShopify(gateway, ids, "fr", "alt");
      expect(states && [...states.keys()].sort()).toEqual([...ids].sort());
      expect(seen).toEqual([
        "bundled:gid://shopify/MediaImage/1,gid://shopify/ProductOption/2,gid://shopify/ProductOptionValue/3,gid://shopify/Metafield/4",
        "one:gid://shopify/CollectionImage/5",
        "one:gid://shopify/ArticleImage/6",
      ]);
    });

    it("B2: an undelivered REFRESH (de) and a fill (fr) of the same image: no retry row for that image", async () => {
      db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
      ai.translateValues = vi.fn(async () => {
        throw new Error("provider down");
      });
      db.autoTranslateRetry.upsert.mockClear();
      await run({
        client: rereadOne("Image ancienne"),
        foreignLocales: ["fr", "de"],
        rows: [{ key: "alt", value: "Image ancienne", locale: "fr", marketId: "", outdated: false }],
      });
      await awaitDetachedRetranslations();
      expect(db.autoTranslateRetry.upsert).not.toHaveBeenCalled();
    });

    it("B3: a digest-proven refresh walks past every market override Shopify does not flag outdated (null included)", async () => {
      db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
      const MARKET = "gid://shopify/Market/1";
      await run({
        client: rereadOne("Image ancienne"),
        foreignLocales: ["fr"],
        rows: [
          { key: "alt", value: "Image ancienne", locale: "fr", marketId: "", outdated: false },
          { key: "alt", value: "Version marche", locale: "fr", marketId: MARKET },
        ],
      });
      await awaitDetachedRetranslations();
      expect(shopify.removeCalls.filter((c: any) => c.marketId === MARKET)).toEqual([]);
    });

    it("M2: the featured image's state is read through translatableResource(id), not the unmeasured bundled door", async () => {
      db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
      const client = rereadOne("Image ancienne") as any;
      await run({ client, ...changed });
      await awaitDetachedRetranslations();
      const queries = (client.graphql.mock.calls as any[][]).map((c) => c[0] as string);
      expect(queries.some((q) => q.includes("localeStatePresentOne"))).toBe(true);
      expect(queries.some((q) => q.includes("translatableResourcesByIds"))).toBe(false);
      expect(shopify.registerCalls.map((c) => c.locale)).toEqual(["fr"]);
    });
  });

  describe("an alt CLEARED outside (MEASURED 2026-11-30: listed with value \"\" and the digest of the empty string)", () => {
    const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const clearedRun = (over: Record<string, unknown> = {}, parent?: string) =>
      run({
        client: imageHolding({ de: ["alt"], fr: ["alt"] }),
        primaryContent: { alt: { value: "", digest: EMPTY_SHA } },
        rows: [
          { key: "alt", value: "Altes Bild", locale: "de", marketId: "", outdated: false },
          { key: "alt", value: "Vieille image", locale: "fr", marketId: "", outdated: false },
        ],
        ...over,
      }, parent);

    it("auto-translate on: removed on the IMAGE, never sent to the AI", async () => {
      db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
      await clearedRun();
      await awaitDetachedRetranslations();
      expect(shopify.removeCalls.map((c) => `${c.locale}:${c.keys.join(",")}`).sort()).toEqual(["de:alt", "fr:alt"]);
      expect(shopify.registerCalls).toEqual([]);
      expect(ai.translateValues).not.toHaveBeenCalled();
    });

    it("auto-translate off + delete-on-change for unreconciled surfaces on: removed", async () => {
      policy.autoTranslateExternalChanges = false;
      (policy as any).purgeUnreconciledSurfaces = true;
      db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
      await clearedRun();
      await awaitDetachedRetranslations();
      expect(shopify.removeCalls.length).toBeGreaterThan(0);
      expect(shopify.registerCalls).toEqual([]);
      (policy as any).purgeUnreconciledSurfaces = false;
    });

    it("both off: the translations stay, the baseline moves to the digest of the empty text, and switching on later deletes nothing", async () => {
      policy.autoTranslateExternalChanges = false;
      policy.purgeOnPrimaryChange = false;
      (policy as any).purgeUnreconciledSurfaces = false;
      db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
      const parent = `gid://shopify/Collection/${++nextProductId}7`;
      await clearedRun({}, parent);
      await awaitDetachedRetranslations();
      expect(shopify.removeCalls).toEqual([]);
      const written = (db.primaryDigestBaseline.upsert.mock.calls as any[]).map((c) => c[0].update?.digests ?? c[0].create?.digests);
      expect(written.some((d: any) => d?.alt === EMPTY_SHA)).toBe(true);
      // The merchant switches auto-translate on; the next event finds the baseline already at the empty digest.
      policy.autoTranslateExternalChanges = true;
      db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: EMPTY_SHA } });
      await clearedRun({}, parent);
      await awaitDetachedRetranslations();
      expect(shopify.removeCalls).toEqual([]);
    });

    it("an UNCONFIRMED removal hands the claim back (the baseline does not advance past live translations)", async () => {
      db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
      shopify.removeConfirms = {};
      shopify.rereadConfirms = {};
      await clearedRun();
      await awaitDetachedRetranslations();
      const rollbacks = (db.primaryDigestBaseline.updateMany.mock.calls as any[]).filter(
        (c) => c[0]?.data?.digests?.alt === OLD,
      );
      expect(rollbacks.length).toBeGreaterThan(0);
    });

    it("a language nobody could read loses nothing and HOLDS the baseline at D; the next event without an unread language removes the rest", async () => {
      db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
      const parent = `gid://shopify/Collection/${++nextProductId}8`;
      await clearedRun({ unreadLocales: ["fr"] }, parent);
      await awaitDetachedRetranslations();
      expect(shopify.removeCalls.map((c) => c.locale)).toEqual(["de"]);
      const writes = [...(db.primaryDigestBaseline.upsert.mock.calls as any[]), ...(db.primaryDigestBaseline.updateMany.mock.calls as any[])];
      const advanced = writes.some((c) => (c[0].update?.digests ?? c[0].create?.digests ?? c[0].data?.digests)?.alt === EMPTY_SHA);
      expect(advanced).toBe(false);
      // Next event, every language read: the rest goes.
      shopify.removeCalls = [];
      // (a fresh parent: the first run's 30 s mark would stand the same one down)
      await clearedRun({}, `gid://shopify/Collection/${++nextProductId}9`);
      await awaitDetachedRetranslations();
      expect(shopify.removeCalls.map((c) => c.locale).sort()).toEqual(["de", "fr"]);
    });

    it("a language nobody could read also holds the baseline when both switches are off", async () => {
      policy.autoTranslateExternalChanges = false;
      policy.purgeOnPrimaryChange = false;
      (policy as any).purgeUnreconciledSurfaces = false;
      db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
      await clearedRun({ unreadLocales: ["fr"] });
      await awaitDetachedRetranslations();
      const writes = [...(db.primaryDigestBaseline.upsert.mock.calls as any[]), ...(db.primaryDigestBaseline.updateMany.mock.calls as any[])];
      expect(writes.some((c) => (c[0].update?.digests ?? c[0].create?.digests ?? c[0].data?.digests)?.alt === EMPTY_SHA)).toBe(false);
    });

    it("a failed policy read (DEFAULT_POLICY) removes nothing, claims nothing and records nothing", async () => {
      policyRead.failed = true;
      db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
      await clearedRun();
      await awaitDetachedRetranslations();
      expect(shopify.removeCalls).toEqual([]);
      expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
      expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    });

    it("market overrides: only those READ with a text in a readable market and a readable language go - never an unread language, never a failed market", async () => {
      db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
      // What the mirror still holds (the sync deliberately keeps rows of failed reads).
      const mirrorRows: any[] = [
        { key: "image_alt_text", locale: "de", marketId: "gid://shopify/Market/1" },
        { key: "image_alt_text", locale: "fr", marketId: "gid://shopify/Market/1" },
        { key: "image_alt_text", locale: "de", marketId: "gid://shopify/Market/2" },
      ];
      db.contentTranslation.findMany.mockImplementation(async (args: any): Promise<any[]> =>
        args?.where?.marketId?.not === ""
          ? mirrorRows.filter((row) => (args.where.locale?.in ?? []).includes(row.locale))
          : [],
      );
      await clearedRun({
        unreadLocales: ["fr"],
        failedMarketIds: ["gid://shopify/Market/2"],
        rows: [
          { key: "alt", value: "Altes Bild", locale: "de", marketId: "", outdated: false },
          { key: "alt", value: "Altes Bild M1", locale: "de", marketId: "gid://shopify/Market/1", outdated: false },
        ],
      });
      await awaitDetachedRetranslations();
      const marketCalls = shopify.removeCalls
        .map((c, i) => ({ ...c, market: shopify.removeMarkets[i - (shopify.removeCalls.length - shopify.removeMarkets.length)] }))
        .filter((c) => c.market);
      expect(shopify.removeMarkets).toEqual(["gid://shopify/Market/1"]);
      expect(marketCalls.map((c) => c.locale)).toEqual(["de"]);
      // no removal at all addressed the unread language
      expect(shopify.removeCalls.some((c) => c.locale === "fr")).toBe(false);
      db.contentTranslation.findMany.mockResolvedValue([]);
    });

    describe("a PROVEN digest move takes the market overrides of the treated languages (owner 2026-11-30)", () => {
      const mirrorRows: any[] = [
        { key: "image_alt_text", locale: "de", marketId: "gid://shopify/Market/1" },
        { key: "image_alt_text", locale: "fr", marketId: "gid://shopify/Market/1" },
        { key: "image_alt_text", locale: "de", marketId: "gid://shopify/Market/2" },
      ];
      const arm = () => {
        db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
        db.contentTranslation.findMany.mockImplementation(async (args: any): Promise<any[]> =>
          args?.where?.marketId?.not === ""
            ? mirrorRows.filter((row) => (args.where.locale?.in ?? []).includes(row.locale))
            : [],
        );
      };
      const rows = [
        { key: "alt", value: "Altes Bild M1", locale: "de", marketId: "gid://shopify/Market/1", outdated: false },
        { key: "alt", value: "Altes Bild M2", locale: "de", marketId: "gid://shopify/Market/2", outdated: false },
        { key: "alt", value: "Image M1", locale: "fr", marketId: "gid://shopify/Market/1", outdated: false },
      ];

      it("removes the override (outdated:false does not shield it) - not in an unread language, not in a failed market", async () => {
        arm();
        await run({ rows, unreadLocales: ["fr"], failedMarketIds: ["gid://shopify/Market/2"] });
        await awaitDetachedRetranslations();
        expect(shopify.removeMarkets).toEqual(["gid://shopify/Market/1"]);
        expect(shopify.removeCalls.some((c) => c.locale === "fr")).toBe(false);
        db.contentTranslation.findMany.mockResolvedValue([]);
      });

      it("auto-translate OFF: nothing is purged on a changed, non-empty text", async () => {
        arm();
        policy.autoTranslateExternalChanges = false;
        policy.purgeOnPrimaryChange = true;
        await run({ rows });
        await awaitDetachedRetranslations();
        expect(shopify.removeMarkets).toEqual([]);
        db.contentTranslation.findMany.mockResolvedValue([]);
      });

      /** A client whose image answers the pre-purge check: `state` = what Shopify holds for the locale now. */
      const refreshClient = (state: { value: string; sourceDigest?: string } | "throws") => {
        const base = imageHolding({ de: ["alt"], fr: ["alt"] }) as any;
        return {
          graphql: vi.fn(async (q: string, o?: any) => {
            if (!q.includes("localeStatePresentOne")) return base.graphql(q, o);
            if (state === "throws") return { json: async () => ({ data: { translatableResource: { resourceId: IMAGE } } }) };
            return {
              json: async () => ({
                data: {
                  translatableResource: {
                    resourceId: IMAGE,
                    translatableContent: [{ key: "alt", digest: state.sourceDigest ?? NEW }],
                    translations: [{ key: "alt", value: state.value, outdated: false }],
                  },
                },
              }),
            };
          }),
        } as never;
      };
      const globalDe = { key: "alt", value: "Altes Bild", locale: "de", marketId: "", outdated: false };
      const deOverride = { key: "alt", value: "Altes Bild M1", locale: "de", marketId: "gid://shopify/Market/1", outdated: false };

      it("a digest-proven REFRESH purges the override when Shopify still holds the translation the move was proven against", async () => {
        arm();
        await run({ client: refreshClient({ value: "Altes Bild" }), foreignLocales: ["de"], rows: [globalDe, deOverride] });
        await awaitDetachedRetranslations();
        expect(shopify.removeMarkets).toEqual(["gid://shopify/Market/1"]);
        db.contentTranslation.findMany.mockResolvedValue([]);
      });

      it("a refresh no longer owed (value changed meanwhile) or whose source moved again leaves the override alone", async () => {
        for (const state of [{ value: "Vom Skript" }, { value: "Altes Bild", sourceDigest: "moved-again" }]) {
          arm();
          shopify.removeMarkets = [];
          await run(
            { client: refreshClient(state), foreignLocales: ["de"], rows: [globalDe, deOverride] },
            `gid://shopify/Collection/${++nextProductId}7`,
          );
          await awaitDetachedRetranslations();
          expect(shopify.removeMarkets).toEqual([]);
        }
        db.contentTranslation.findMany.mockResolvedValue([]);
      });

      it("an unanswered pre-purge check holds the language: no override is purged", async () => {
        arm();
        await run({ client: refreshClient("throws"), foreignLocales: ["de"], rows: [globalDe, deOverride] });
        await awaitDetachedRetranslations();
        expect(shopify.removeMarkets).toEqual([]);
        db.contentTranslation.findMany.mockResolvedValue([]);
      });

      it("no candidate override: the pre-purge check costs no extra Shopify read", async () => {
        arm();
        const client = refreshClient({ value: "Altes Bild" }) as any;
        await run({ client, foreignLocales: ["de"], rows: [globalDe] }, `gid://shopify/Collection/${++nextProductId}6`);
        await awaitDetachedRetranslations();
        const stateReads = client.graphql.mock.calls.filter((c: any[]) => String(c[0]).includes("localeStatePresentOne"));
        // The run's own re-check before the write is the only read of that kind.
        expect(stateReads.length).toBeLessThanOrEqual(1);
        db.contentTranslation.findMany.mockResolvedValue([]);
      });

      it("a rejected Shopify read keeps the overrides and the reconciliation does not fail", async () => {
        arm();
        const base = refreshClient({ value: "Altes Bild" }) as any;
        base.graphql.mockRejectedValue(new Error("boom"));
        await expect(
          run({ client: base, foreignLocales: ["de"], rows: [globalDe, deOverride] }, `gid://shopify/Collection/${++nextProductId}5`),
        ).resolves.toBeDefined();
        await awaitDetachedRetranslations();
        expect(shopify.removeMarkets).toEqual([]);
        db.contentTranslation.findMany.mockResolvedValue([]);
      }, 40000);

      it("a managed stand-down purges nothing", async () => {
        arm();
        gate.refusal = "consentMissing";
        await run({ client: refreshClient({ value: "Altes Bild" }), foreignLocales: ["de"], rows: [globalDe, deOverride] });
        await awaitDetachedRetranslations();
        expect(shopify.removeMarkets).toEqual([]);
        gate.refusal = null;
        db.contentTranslation.findMany.mockResolvedValue([]);
      });

      it("a CLEARED alt still follows the old cleared rule: every read override of a readable market goes", async () => {
        arm();
        await clearedRun({
          rows: [
            { key: "alt", value: "Altes Bild", locale: "de", marketId: "", outdated: false },
            deOverride,
          ],
        });
        await awaitDetachedRetranslations();
        expect(shopify.removeMarkets).toEqual(["gid://shopify/Market/1"]);
        db.contentTranslation.findMany.mockResolvedValue([]);
      });

      it("an override read WITHOUT a text is never purged", async () => {
        arm();
        await run({ rows: rows.map((row) => ({ ...row, value: " " })) });
        await awaitDetachedRetranslations();
        expect(shopify.removeMarkets).toEqual([]);
        db.contentTranslation.findMany.mockResolvedValue([]);
      });
    });

    it("no stored baseline: nothing is removed (rule one)", async () => {
      db.primaryDigestBaseline.findUnique.mockResolvedValue(null);
      await clearedRun();
      await awaitDetachedRetranslations();
      expect(shopify.removeCalls).toEqual([]);
    });

    it("a MISSING key is no evidence: nothing is removed", async () => {
      db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
      await clearedRun({ primaryContent: {} });
      await awaitDetachedRetranslations();
      expect(shopify.removeCalls).toEqual([]);
    });
  });

  it("an unchanged alt costs nothing and writes nothing", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: NEW } });

    const result = await run();
    await awaitDetachedRetranslations();

    expect(result).toEqual({ removed: 0, retranslating: 0 });
    expect(ai.translateValues).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });

  it("an unanswered presence check fills NOTHING and keeps the move provable", async () => {
    // A locale whose image read failed is not an empty one: the check that
    // would tell the two apart failing is "no evidence", never "empty".
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });

    const result = await run({ client: imageHolding(null), unreadLocales: ["fr"] });
    await awaitDetachedRetranslations();

    expect(result.retranslating).toBe(0);
    expect(shopify.registerCalls).toEqual([]);
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });

  it("an own save (the alt's lock is claimed) is not proven a second time", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
    const parent = `gid://shopify/Collection/${++nextProductId}3`;
    markTranslationSaved(`${parent}#featuredAlt`);

    const result = await run({}, parent);
    await awaitDetachedRetranslations();

    expect(result).toEqual({ removed: 0, retranslating: 0 });
    expect(shopify.registerCalls).toEqual([]);
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
  });

  it("the in-app featured-alt save records the text it read back in the alt's baseline row", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
    const parent = `gid://shopify/Collection/${++nextProductId}4`;
    const client = {
      graphql: vi.fn(async (query: string) => {
        if (query.includes("stalePrimaryContent")) {
          return {
            json: async () => ({
              data: {
                translatableResourcesByIds: {
                  edges: [{ node: { resourceId: IMAGE, translatableContent: [{ key: "alt", value: "Neu", digest: NEW }] } }],
                },
              },
            }),
          };
        }
        return { json: async () => ({ data: { translatableResource: {} } }) };
      }),
    } as never;

    await reconcileAfterPrimarySave({
      client,
      shop: SHOP,
      resourceId: parent,
      resourceType: "Collection",
      contentKind: "collection",
      lockId: `${parent}#featuredAlt`,
      changed: [{ resourceId: IMAGE, resourceType: "MediaImage", key: "alt" }],
      foreignLocales: ["de"],
      policy: policy as never,
      mirror: featuredImageAltMirror(SHOP, parent, "Collection"),
      translateAs: { kind: "values", context: "image alt texts", sourceLocale: "en" },
    });
    await awaitDetachedRetranslations();

    const calls = (db.primaryDigestBaseline.upsert.mock.calls as any[]).map((c) => c[0]);
    const own = calls.find((c) => c.where.shop_resourceId.resourceId === `${parent}#featuredAlt`);
    expect(own.update.digests).toEqual({ alt: NEW });
  });

  it("a featured alt change WITHOUT the repair is still recorded as seen", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
    const client = {
      graphql: vi.fn(async () => ({
        json: async () => ({
          data: {
            translatableResourcesByIds: {
              edges: [{ node: { resourceId: IMAGE, translatableContent: [{ key: "alt", value: "Neu", digest: NEW }] } }],
            },
          },
        }),
      })),
    } as never;

    await advanceFeaturedAltBaseline({ client, shop: SHOP, parentId: PARENT, parentType: "Collection", imageId: IMAGE });

    const call = (db.primaryDigestBaseline.upsert.mock.calls[0] as any[])[0];
    expect(call.where.shop_resourceId.resourceId).toBe(BASELINE_ID);
    expect(call.update.digests).toEqual({ alt: NEW });
  });

  it("an own clearing of the featured alt records the digest of the EMPTY text (MEASURED 2026-11-30), so its webhook does not prove it again", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
    const client = {
      graphql: vi.fn(async () => ({
        json: async () => ({
          data: {
            translatableResourcesByIds: {
              edges: [{ node: { resourceId: IMAGE, translatableContent: [{ key: "alt", value: "", digest: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" }] } }],
            },
          },
        }),
      })),
    } as never;
    await advanceFeaturedAltBaseline({ client, shop: SHOP, parentId: PARENT, parentType: "Collection", imageId: IMAGE, writtenAlt: "" });
    const call = (db.primaryDigestBaseline.upsert.mock.calls[0] as any[])[0];
    expect(call.update.digests).toEqual({ alt: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" });
  });

  it("a LAGGING read-back (the save wrote X, the read shows \"\") does not advance the featured baseline to the empty digest", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
    const client = {
      graphql: vi.fn(async () => ({
        json: async () => ({
          data: {
            translatableResourcesByIds: {
              edges: [{ node: { resourceId: IMAGE, translatableContent: [{ key: "alt", value: "", digest: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" }] } }],
            },
          },
        }),
      })),
    } as never;
    await advanceFeaturedAltBaseline({ client, shop: SHOP, parentId: PARENT, parentType: "Collection", imageId: IMAGE, writtenAlt: "Neuer Alt" });
    await advanceFeaturedAltBaseline({ client, shop: SHOP, parentId: PARENT, parentType: "Collection", imageId: IMAGE });
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });

  it("THE BRAKE: past the daily cap the fill is refused, held, and put on the alt's own retry row", async () => {
    policy.autoTranslateDailyLimit = 1;
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
    db.autoTranslateFillBudget.findUnique.mockResolvedValue({ used: 1 });
    const parent = `gid://shopify/Collection/${++nextProductId}5`;

    const result = await run({}, parent);
    await awaitDetachedRetranslations();

    expect(result.retranslating).toBe(0);
    expect(shopify.registerCalls).toEqual([]);
    const retry = (db.autoTranslateRetry.upsert.mock.calls[0] as any[])[0];
    expect(retry.where.shop_resourceId).toEqual({ shop: SHOP, resourceId: `${parent}#featuredAlt` });
    expect(retry.create).toMatchObject({ reason: "limit", resourceType: "Collection" });
    expect((retry.create.pairs as Array<{ key: string; locale: string }>).map((p) => `${p.locale}:${p.key}`).sort()).toEqual([
      "de:alt",
      "fr:alt",
    ]);
  });

  it("a second overlapping webhook LOSES the claim on the alt's row and translates nothing (first entrance included)", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
    db.primaryDigestBaseline.updateMany.mockResolvedValue({ count: 0 });
    const parent = `gid://shopify/Collection/${++nextProductId}6`;

    const result = await run(
      {
        client: imageHolding({ de: ["alt"], fr: ["alt"] }),
        rows: [{ key: "alt", value: "Altes Bild", locale: "de", marketId: "", outdated: true }],
      },
      parent,
    );
    await awaitDetachedRetranslations();

    expect(result.retranslating).toBe(0);
    expect(shopify.registerCalls).toEqual([]);
    expect((db.primaryDigestBaseline.updateMany.mock.calls[0] as any[])[0].where).toMatchObject({
      resourceId: `${parent}#featuredAlt`,
    });
  });

  it("the daily-limit report counts the alt under its own id", async () => {
    policy.autoTranslateDailyLimit = 1;
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
    db.autoTranslateFillBudget.findUnique.mockResolvedValue({ used: 1 });
    const parent = `gid://shopify/Collection/${++nextProductId}7`;
    await run({}, parent);
    await awaitDetachedRetranslations();
    expect(JSON.stringify(db.$queryRaw.mock.calls)).toContain(`${parent}#featuredAlt`);
  });

  it("a managed refusal known up front stands the WHOLE alt run down — no claim, no baseline write", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
    gate.refusal = "budgetExceeded";
    const parent = `gid://shopify/Collection/${++nextProductId}8`;

    const result = await run(
      {
        client: imageHolding({ de: ["alt"] }),
        rows: [{ key: "alt", value: "Altes Bild", locale: "de", marketId: "", outdated: true }],
      },
      parent,
    );
    await awaitDetachedRetranslations();

    expect(result.managedStandDown).toBe("budgetExceeded");
    expect(shopify.registerCalls).toEqual([]);
    expect(shopify.removeCalls).toEqual([]);
    // The refresh stays provable: the row was never claimed nor advanced.
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });

  it("a refusal that only the repair's own gate raises takes the WON claim back (compare-and-swap)", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
    gate.refusal = "budgetExceeded";
    gate.pass = 1; // the pre-check passes, the repair's gate refuses
    const parent = `gid://shopify/Collection/${++nextProductId}9`;

    const result = await run(
      {
        client: imageHolding({ de: ["alt"] }),
        rows: [{ key: "alt", value: "Altes Bild", locale: "de", marketId: "", outdated: true }],
      },
      parent,
    );
    await awaitDetachedRetranslations();

    expect(result.managedStandDown).toBe("budgetExceeded");
    expect(shopify.removeCalls).toEqual([]);
    const calls = db.primaryDigestBaseline.updateMany.mock.calls as any[];
    expect(calls[0][0].data.digests).toEqual({ alt: NEW });
    expect(calls[1][0].where.digests).toEqual({ equals: { alt: NEW } });
    expect(calls[1][0].data.digests).toEqual({ alt: OLD });
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });

  it("the daily limit refusing the fill never advances the alt's row past it (no claim after a refusal)", async () => {
    policy.autoTranslateDailyLimit = 1;
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
    db.autoTranslateFillBudget.findUnique.mockResolvedValue({ used: 1 });
    await run({}, `gid://shopify/Collection/${++nextProductId}10`);
    await awaitDetachedRetranslations();
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });

  it("a refusal that only the repair's own gate raises takes the claim back even with the daily limit spent", async () => {
    policy.autoTranslateDailyLimit = 1;
    db.autoTranslateFillBudget.findUnique.mockResolvedValue({ used: 1 });
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
    gate.refusal = "budgetExceeded";
    gate.pass = 1;

    const result = await run(
      {
        client: imageHolding({ de: ["alt"] }),
        rows: [{ key: "alt", value: "Altes Bild", locale: "de", marketId: "", outdated: true }],
      },
      `gid://shopify/Collection/${++nextProductId}12`,
    );
    await awaitDetachedRetranslations();

    expect(result.managedStandDown).toBe("budgetExceeded");
    const calls = db.primaryDigestBaseline.updateMany.mock.calls as any[];
    expect(calls[1][0].where.digests).toEqual({ equals: { alt: NEW } });
    expect(calls[1][0].data.digests).toEqual({ alt: OLD });
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });

  it("a managed refusal INSIDE the detached run hands the alt's claim back (refreshes are not the retry list's)", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
    ai.translateValues = vi.fn(async () => {
      throw new ManagedAiRefusedError("budgetExceeded");
    });

    await run(
      {
        client: imageHolding({ de: ["alt"] }),
        rows: [{ key: "alt", value: "Altes Bild", locale: "de", marketId: "", outdated: true }],
      },
      `gid://shopify/Collection/${++nextProductId}13`,
    );
    await awaitDetachedRetranslations();

    expect(shopify.removeCalls).toEqual([]);
    const calls = db.primaryDigestBaseline.updateMany.mock.calls as any[];
    expect(calls).toHaveLength(2);
    expect(calls[0][0].data.digests).toEqual({ alt: NEW });
    expect(calls[1][0].where.digests).toEqual({ equals: { alt: NEW } });
    expect(calls[1][0].data.digests).toEqual({ alt: OLD });
  });

  it("a run that cannot START hands the alt's claim back", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
    db.task.create.mockRejectedValueOnce(new Error("connection pool exhausted"));

    await run(
      {
        client: imageHolding({ de: ["alt"] }),
        rows: [{ key: "alt", value: "Altes Bild", locale: "de", marketId: "", outdated: true }],
      },
      `gid://shopify/Collection/${++nextProductId}14`,
    );
    await awaitDetachedRetranslations();

    const calls = db.primaryDigestBaseline.updateMany.mock.calls as any[];
    expect(calls).toHaveLength(2);
    expect(calls[1][0].data.digests).toEqual({ alt: OLD });
  });

  it("a merchant save that overtakes the run hands the claim back (nothing registered)", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
    const parent = `gid://shopify/Collection/${++nextProductId}16`;
    ai.translateValues = vi.fn(async (values: string[]) => {
      markTranslationSaved(`${parent}#featuredAlt`);
      return values.map((v) => `xx-${v}`);
    });

    await run(
      {
        client: imageHolding({ de: ["alt"] }),
        rows: [{ key: "alt", value: "Altes Bild", locale: "de", marketId: "", outdated: true }],
      },
      parent,
    );
    await awaitDetachedRetranslations();

    expect(shopify.registerCalls).toEqual([]);
    const calls = db.primaryDigestBaseline.updateMany.mock.calls as any[];
    expect(calls).toHaveLength(2);
    expect(calls[1][0].data.digests).toEqual({ alt: OLD });
  });

  it("an unconfirmed fallback removal hands the claim back", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
    shopify.removeConfirms = { de: [] };
    ai.translateValues = vi.fn(async () => {
      throw new Error("provider down");
    });

    await run(
      {
        client: imageHolding({ de: ["alt"] }),
        rows: [{ key: "alt", value: "Altes Bild", locale: "de", marketId: "", outdated: true }],
      },
      `gid://shopify/Collection/${++nextProductId}17`,
    );
    await awaitDetachedRetranslations();

    const calls = db.primaryDigestBaseline.updateMany.mock.calls as any[];
    expect(calls.at(-1)![0].data.digests).toEqual({ alt: OLD });
  });

  it("a managed refusal in the run hands the claim back even when only FILLS were owed", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
    ai.translateValues = vi.fn(async () => {
      throw new ManagedAiRefusedError("budgetExceeded");
    });

    await run({}, `gid://shopify/Collection/${++nextProductId}18`);
    await awaitDetachedRetranslations();

    const calls = db.primaryDigestBaseline.updateMany.mock.calls as any[];
    expect(calls).toHaveLength(2);
    expect(calls[1][0].data.digests).toEqual({ alt: OLD });
  });

  it("a run that delivered stays claimed — nothing is handed back", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
    await run(
      {
        client: imageHolding({ de: ["alt"] }),
        rows: [{ key: "alt", value: "Altes Bild", locale: "de", marketId: "", outdated: true }],
      },
      `gid://shopify/Collection/${++nextProductId}15`,
    );
    await awaitDetachedRetranslations();
    expect(db.primaryDigestBaseline.updateMany).toHaveBeenCalledTimes(1);
  });

  it("without a primary locale nothing is translated and nothing is written", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { alt: OLD } });
    const result = await run({ sourceLocale: undefined });
    expect(result).toEqual({ removed: 0, retranslating: 0 });
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });
});

describe("a VALUE surface on its own baseline (valueBaseline) — metaobject, menu, theme, filter, shop", () => {
  // These surfaces have no field vocabulary and their mirrors carry no row
  // digest, so the per-resource primary baseline under EVERY key is the only
  // evidence the drift sweep has (translation-drift-value-surfaces.server.ts).
  // Rule one, the brake, the claim and every way out of it must hold exactly as
  // for the content surfaces.
  beforeEach(() => {
    policy.autoTranslateExternalChanges = true;
    policy.purgeOnPrimaryChange = false;
    policy.autoTranslateDailyLimit = 100;
  });

  let nextEntry = 0;
  const KEY = "label";

  function shopifyEmpty(): never {
    return {
      graphql: vi.fn(async (_query: string, opts?: { variables?: Record<string, unknown> }) => {
        const resource: Record<string, unknown> = {};
        for (const name of Object.keys(opts?.variables ?? {})) {
          if (name.startsWith("loc")) resource[`l${name.slice(3)}`] = [];
        }
        return { json: async () => ({ data: { translatableResource: resource } }) };
      }),
    } as never;
  }

  function testMirror() {
    return {
      existing: vi.fn(async () => []),
      remove: vi.fn(async () => {}),
      marketRows: vi.fn(async () => []),
      removeMarket: vi.fn(async () => {}),
      write: vi.fn(async () => {}),
    };
  }

  function valueParams(over: Record<string, unknown> = {}) {
    return {
      client: shopifyEmpty(),
      shop: SHOP,
      resourceId: `gid://shopify/Metaobject/${++nextEntry}`,
      resourceType: "Metaobject",
      contentKind: "page" as const,
      taskResourceType: "metaobject",
      resourceTitle: "Sizes",
      translations: [],
      previousDigests: {},
      primaryContent: { [KEY]: { value: "Hello", digest: NEW } },
      foreignLocales: ["de", "fr"],
      valueBaseline: true,
      mirror: testMirror(),
      translateAs: { kind: "values" as const, context: "metaobject field values", sourceLocale: "en" },
      ...over,
    };
  }

  it("RULE ONE: no baseline row ⇒ nothing translated, only a baseline under the NON-managed key", async () => {
    const params = valueParams();

    const result = await reconcileStaleTranslations(params);
    await awaitDetachedRetranslations();

    expect(result).toEqual({ removed: 0, retranslating: 0 });
    expect(ai.translateValues).not.toHaveBeenCalled();
    expect(shopify.registerCalls).toEqual([]);
    // `label` is no content-field key: the content surfaces' managed set would
    // have dropped it from the baseline.
    expect((db.primaryDigestBaseline.upsert.mock.calls[0] as any[])[0]).toMatchObject({
      where: { shop_resourceId: { shop: SHOP, resourceId: params.resourceId } },
      create: { resourceType: "Metaobject", digests: { [KEY]: NEW } },
    });
  });

  it("a key with NO baseline digest yields no evidence, even beside one that has", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { other: OLD } });

    const result = await reconcileStaleTranslations(valueParams());
    await awaitDetachedRetranslations();

    expect(result).toEqual({ removed: 0, retranslating: 0 });
    expect(ai.translateValues).not.toHaveBeenCalled();
    // The new key is recorded for the NEXT move; the other one is kept.
    expect((db.primaryDigestBaseline.upsert.mock.calls[0] as any[])[0].update.digests).toEqual({
      other: OLD,
      [KEY]: NEW,
    });
  });

  it("an unchanged baseline costs nothing and writes nothing", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { [KEY]: NEW } });

    const result = await reconcileStaleTranslations(
      valueParams({ translations: [{ key: KEY, value: "Hallo", locale: "de", marketId: "", outdated: true }] }),
    );

    expect(result).toEqual({ removed: 0, retranslating: 0 });
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
    expect(db.autoTranslateFillBudget.updateMany).not.toHaveBeenCalled();
  });

  it("REFRESHES a translation Shopify flags outdated once the baseline moved, and fills the empty locale", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { [KEY]: OLD } });
    const params = valueParams({
      translations: [{ key: KEY, value: "Hallo alt", locale: "de", marketId: "", outdated: true }],
    });

    const result = await reconcileStaleTranslations(params);
    await awaitDetachedRetranslations();

    expect(result.retranslating).toBe(2);
    expect(shopify.registerCalls.map((c) => `${c.locale}:${c.key}`).sort()).toEqual([`de:${KEY}`, `fr:${KEY}`]);
    // The AI got the generic value prompt, in the primary language.
    expect(ai.translateValues).toHaveBeenCalled();
    // The mirror of the SURFACE is what was written - not the ContentTranslation default.
    expect(params.mirror.write).toHaveBeenCalledTimes(2);
    expect(db.contentTranslation.upsert).not.toHaveBeenCalled();
    // A value surface has no retry list for refreshes, so EVERY proven move is
    // claimed (CAS), which is what lets an undelivered refresh hand it back.
    const claim = (db.primaryDigestBaseline.updateMany.mock.calls[0] as any[])[0];
    expect(claim.where.digests).toEqual({ equals: { [KEY]: OLD } });
    expect(claim.data.digests).toEqual({ [KEY]: NEW });
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });

  describe("an undelivered REFRESH hands the claim back (onUndelivered, no retry list)", () => {
    const refreshParams = () =>
      valueParams({
        translations: [{ key: KEY, value: "Hallo alt", locale: "de", marketId: "", outdated: true }],
        foreignLocales: ["de"],
      });

    it("the run failed: the digest goes back by CAS, so the next sweep proves the move again", async () => {
      db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { [KEY]: OLD } });
      ai.translateValues = vi.fn(async () => {
        throw new Error("provider down");
      });

      await reconcileStaleTranslations(refreshParams());
      await awaitDetachedRetranslations();

      const calls = db.primaryDigestBaseline.updateMany.mock.calls as any[];
      expect(calls[0][0].data.digests).toEqual({ [KEY]: NEW });
      const back = calls.at(-1)![0];
      expect(calls.length).toBeGreaterThanOrEqual(2);
      expect(back.where.digests).toEqual({ equals: { [KEY]: NEW } });
      expect(back.data.digests).toEqual({ [KEY]: OLD });
    });

    it("a delivered refresh keeps the claim", async () => {
      db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { [KEY]: OLD } });

      await reconcileStaleTranslations(refreshParams());
      await awaitDetachedRetranslations();

      expect(db.primaryDigestBaseline.updateMany).toHaveBeenCalledTimes(1);
    });

    it("A1: a key held by the brake (existence unanswerable) does not blind the hand-back of the OTHER key's refresh", async () => {
      // A is a refresh (flagged outdated), B a baseline fill whose existence
      // check cannot be answered, so B is held: the claim wrote {A,B: NEW}, the
      // follow-up write puts B back to OLD. The row now holds {A: NEW, B: OLD};
      // the hand-back must compare against THAT, or it never matches and the
      // undelivered refresh of A stays unprovable.
      db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { a: OLD, b: OLD } });
      ai.translateValues = vi.fn(async () => {
        throw new Error("provider down");
      });
      const client = {
        graphql: vi.fn(async () => ({ json: async () => ({ data: { translatableResource: null } }) })),
      } as never;

      await reconcileStaleTranslations(
        valueParams({
          client,
          foreignLocales: ["de"],
          primaryContent: { a: { value: "A neu", digest: NEW }, b: { value: "B neu", digest: NEW } },
          translations: [{ key: "a", value: "A alt", locale: "de", marketId: "", outdated: true }],
        }),
      );
      await awaitDetachedRetranslations();

      const calls = db.primaryDigestBaseline.updateMany.mock.calls as any[];
      const held = calls.find((call) => call[0].data.digests.b === OLD && call[0].data.digests.a === NEW);
      expect(held).toBeTruthy();
      const back = calls.at(-1)![0];
      expect(back.where.digests).toEqual({ equals: { a: NEW, b: OLD } });
      expect(back.data.digests).toEqual({ a: OLD, b: OLD });
    });

    it("a failed FILL alone hands the claim back too - no retry list serves these surfaces", async () => {
      db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { [KEY]: OLD } });
      ai.translateValues = vi.fn(async () => {
        throw new Error("provider down");
      });

      await reconcileStaleTranslations(valueParams({ foreignLocales: ["de"] }));
      await awaitDetachedRetranslations();

      const calls = db.primaryDigestBaseline.updateMany.mock.calls as any[];
      expect(calls).toHaveLength(2);
      expect(calls[1][0].where.digests).toEqual({ equals: { [KEY]: NEW } });
      expect(calls[1][0].data.digests).toEqual({ [KEY]: OLD });
    });
  });

  it("a translation Shopify does NOT flag outdated stays — only the empty locale is filled", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { [KEY]: OLD } });
    const params = valueParams({
      client: (() => {
        const client = shopifyEmpty() as unknown as { graphql: ReturnType<typeof vi.fn> };
        client.graphql.mockImplementation(async (_q: string, opts?: { variables?: Record<string, unknown> }) => {
          const resource: Record<string, unknown> = {};
          for (const [name, locale] of Object.entries(opts?.variables ?? {})) {
            if (!name.startsWith("loc")) continue;
            resource[`l${name.slice(3)}`] = locale === "de" ? [{ key: KEY, value: "Hallo" }] : [];
          }
          return { json: async () => ({ data: { translatableResource: resource } }) };
        });
        return client as never;
      })(),
      translations: [{ key: KEY, value: "Hallo", locale: "de", marketId: "", outdated: false }],
    });

    await reconcileStaleTranslations(params);
    await awaitDetachedRetranslations();

    expect(shopify.registerCalls.map((c) => `${c.locale}:${c.key}`)).toEqual([`fr:${KEY}`]);
    expect(shopify.removeCalls).toEqual([]);
  });

  it("FILLS a never-translated resource from the baseline alone — claim first, then the unit", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { [KEY]: OLD } });

    const result = await reconcileStaleTranslations(valueParams());
    await awaitDetachedRetranslations();

    expect(result.retranslating).toBe(2);
    const calls = db.primaryDigestBaseline.updateMany.mock.calls as any[];
    expect(calls[0][0].where.digests.equals).toEqual({ [KEY]: OLD });
    expect(calls[0][0].data.digests).toEqual({ [KEY]: NEW });
    expect(db.autoTranslateFillBudget.updateMany).toHaveBeenCalled();
    // The claim already stored the new digest: no second write.
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });

  it("CLAIM ROLLBACK: a refused daily-limit unit puts the digest back by compare-and-swap", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { [KEY]: OLD } });
    db.autoTranslateFillBudget.updateMany.mockResolvedValue({ count: 0 });

    const result = await reconcileStaleTranslations(valueParams());
    await awaitDetachedRetranslations();

    expect(result).toEqual({ removed: 0, retranslating: 0 });
    expect(ai.translateValues).not.toHaveBeenCalled();
    const putBack = (db.primaryDigestBaseline.updateMany.mock.calls[1] as any[])[0];
    expect(putBack.where.digests).toEqual({ equals: { [KEY]: NEW } });
    expect(putBack.data.digests).toEqual({ [KEY]: OLD });
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });

  it("CLAIM ROLLBACK: a budget that could not be reserved (database error) puts the digest back", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { [KEY]: OLD } });
    db.autoTranslateFillBudget.updateMany.mockRejectedValue(new Error("db down"));

    await reconcileStaleTranslations(valueParams());
    await awaitDetachedRetranslations();

    const putBack = (db.primaryDigestBaseline.updateMany.mock.calls[1] as any[])[0];
    expect(putBack.data.digests).toEqual({ [KEY]: OLD });
    expect(ai.translateValues).not.toHaveBeenCalled();
  });

  it("CLAIM ROLLBACK: a managed stand-down AFTER the claim takes it back, and deletes nothing", async () => {
    policy.autoTranslateDailyLimit = null;
    gate.refusal = "consentMissing";
    gate.pass = 1;
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { [KEY]: OLD } });

    const result = await reconcileStaleTranslations(valueParams());
    await awaitDetachedRetranslations();

    expect(result.managedStandDown).toBeTruthy();
    const calls = db.primaryDigestBaseline.updateMany.mock.calls as any[];
    expect(calls).toHaveLength(2);
    expect(calls[1][0].where.digests.equals).toEqual({ [KEY]: NEW });
    expect(calls[1][0].data.digests).toEqual({ [KEY]: OLD });
    expect(shopify.removeCalls).toEqual([]);
  });

  it("CLAIM ROLLBACK: an exception AFTER the claim takes it back too", async () => {
    policy.autoTranslateDailyLimit = null;
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { [KEY]: OLD } });
    // The handle opt-in is read once by the reconciliation and once at the
    // start of the repair - after the claim. The second read throws.
    let reads = 0;
    Object.defineProperty(policy, "autoTranslateHandles", {
      configurable: true,
      enumerable: true,
      get() {
        if (++reads >= 2) throw new Error("boom");
        return false;
      },
      set() {},
    });
    try {
      const result = await reconcileStaleTranslations(valueParams());
      await awaitDetachedRetranslations();
      expect(result).toEqual({ removed: 0, retranslating: 0 });
    } finally {
      Object.defineProperty(policy, "autoTranslateHandles", {
        configurable: true,
        enumerable: true,
        writable: true,
        value: false,
      });
    }

    const calls = db.primaryDigestBaseline.updateMany.mock.calls as any[];
    expect(calls).toHaveLength(2);
    expect(calls[1][0].where.digests.equals).toEqual({ [KEY]: NEW });
    expect(calls[1][0].data.digests).toEqual({ [KEY]: OLD });
    expect(ai.translateValues).not.toHaveBeenCalled();
  });

  it("a LOST claim (another event won) starts nothing and writes no baseline", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { [KEY]: OLD } });
    db.primaryDigestBaseline.updateMany.mockResolvedValue({ count: 0 });

    const result = await reconcileStaleTranslations(valueParams());
    await awaitDetachedRetranslations();

    expect(result).toEqual({ removed: 0, retranslating: 0 });
    expect(ai.translateValues).not.toHaveBeenCalled();
    expect(db.autoTranslateFillBudget.updateMany).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });

  it("DECLINES a key the caller refuses (brand name, a type the prompt would corrupt) — never translated", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { [KEY]: OLD, name: OLD } });

    await reconcileStaleTranslations(
      valueParams({
        primaryContent: { [KEY]: { value: "Hello", digest: NEW }, name: { value: "Acme", digest: NEW } },
        declinedKeys: new Set(["name"]),
      }),
    );
    await awaitDetachedRetranslations();

    expect(shopify.registerCalls.map((c) => c.key)).not.toContain("name");
    expect(shopify.registerCalls.map((c) => c.key)).toContain(KEY);
  });

  it("an in-flight save of OURS for the resource keeps the baseline where it was", async () => {
    db.primaryDigestBaseline.findUnique.mockResolvedValue({ digests: { [KEY]: OLD } });
    const params = valueParams();
    markTranslationSaved(params.resourceId);

    await reconcileStaleTranslations(params);

    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.updateMany).not.toHaveBeenCalled();
    expect(ai.translateValues).not.toHaveBeenCalled();
  });

  it("a surface WITHOUT valueBaseline keeps no baseline at all (the change event is the save itself)", async () => {
    const params = valueParams({ valueBaseline: undefined });

    await reconcileStaleTranslations(params);

    expect(db.primaryDigestBaseline.findUnique).not.toHaveBeenCalled();
    expect(db.primaryDigestBaseline.upsert).not.toHaveBeenCalled();
  });

  describe("an own save records the baseline (reconcileAfterPrimarySave)", () => {
    it("advances every written resource's baseline under its own key, only for the keys it wrote", async () => {
      // The read-back is the module's own `currentPrimaryContent`; drive it
      // through the existing in-app save fixtures instead of re-faking it.
      const { reconcileAfterPrimarySave: save } = await import(
        "../../app/services/translations/stale-translation-sync.server"
      );
      const id = `gid://shopify/Metaobject/${++nextEntry}`;
      const client = {
        graphql: vi.fn(async (query: string) => {
          if (/translatableResourcesByIds|nodes|resourceIds/.test(query)) {
            return {
              json: async () => ({
                data: {
                  translatableResourcesByIds: {
                    edges: [
                      {
                        node: {
                          resourceId: id,
                          translatableContent: [
                            { key: "label", value: "Hello", digest: NEW },
                            { key: "untouched", value: "Other", digest: "digest-other" },
                          ],
                        },
                      },
                    ],
                    pageInfo: { hasNextPage: false },
                  },
                },
              }),
            };
          }
          return { json: async () => ({ data: {} }) };
        }),
      } as never;

      await save({
        client,
        shop: SHOP,
        resourceId: id,
        resourceType: "Metaobject",
        contentKind: "page",
        changed: [{ resourceId: id, resourceType: "Metaobject", key: "label" }],
        foreignLocales: ["de"],
        policy: policy as never,
        mirror: testMirror(),
        valueBaseline: true,
        translateAs: { kind: "values", context: "metaobject field values", sourceLocale: "en" },
      });
      await awaitDetachedRetranslations();

      const written = (db.primaryDigestBaseline.upsert.mock.calls as any[]).find(
        (call) => call[0].where.shop_resourceId.resourceId === id,
      );
      // The key it wrote is recorded; the field it did not touch is NOT (an
      // admin edit of that field must stay provable).
      expect(written?.[0].create.digests).toEqual({ label: NEW });
      expect(written?.[0].create.resourceType).toBe("Metaobject");
    });
  });
});
