/**
 * The tick that stands in for the webhook Shopify does not send.
 *
 * Two conditions must BOTH hold before a shop is swept — the plan grants the
 * auto-translation, and the merchant left its switch on — and both are filtered
 * in the due query, so the test asserts the query rather than counting sweeps
 * afterwards. Same shape as the audit and crawl sweeps.
 *
 * The rule this one carries alone: the backoff stamp is skipped for exactly one
 * failure, the locale lookup, because there the sweep never ran and an empty
 * locale list is indistinguishable from a single-language shop — stamping would
 * report a clean no-op for a whole day.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const findMany = vi.fn<(args: any) => Promise<any>>();
const update = vi.fn<(args: any) => Promise<any>>();
const scan = vi.fn<(args: any) => Promise<any>>();
const shopLocales = vi.fn<(admin: any, shop: string) => Promise<any>>();

vi.mock("~/db.server", () => ({
  db: {
    aISettings: {
      findMany: (args: any) => findMany(args),
      update: (args: any) => update(args),
    },
  },
}));
vi.mock("~/utils/admin-client.server", () => ({
  createAdminClientFromShop: async () => ({ graphql: async () => ({ json: async () => ({}) }) }),
}));
vi.mock("~/services/translations/translation-drift-scan.server", () => ({
  scanTranslationDrift: (args: any) => scan(args),
}));
vi.mock("~/utils/shop-locales-cache.server", () => ({
  getCachedShopLocales: (admin: any, shop: string) => shopLocales(admin, shop),
}));

import { ShopConnectionBlockedError } from "~/utils/shop-connection-state.server";

async function loadService() {
  const mod = await import("~/services/translations/translation-drift-auto-run.service");
  return mod.TranslationDriftAutoRunService.getInstance();
}

const DUE_SHOP = { shop: "a.myshopify.com", lastTranslationScanAt: null };

beforeEach(() => {
  findMany.mockReset();
  update.mockReset();
  scan.mockReset();
  shopLocales.mockReset();
  update.mockResolvedValue({});
  scan.mockResolvedValue({ changed: 0, handed: 0, failedTypes: [], truncatedTypes: [] });
  shopLocales.mockResolvedValue([
    { locale: "en", primary: true, published: true },
    { locale: "de", primary: false, published: true },
    { locale: "it", primary: false, published: false },
  ]);
});

describe("TranslationDriftAutoRunService.tick", () => {
  it("selects only entitled shops with the switch ON, due after the window", async () => {
    findMany.mockResolvedValue([]);
    const service = await loadService();

    await service.tick(new Date("2026-08-24T12:00:00Z"));

    const where = findMany.mock.calls[0][0].where;
    // Entitlement AND consent, both in the query: the column survives a
    // downgrade by design, so neither may be assumed from the other.
    expect(where.autoTranslateExternalChanges).toBe(true);
    expect(where.subscriptionPlan.in).toContain("max");
    expect(where.subscriptionPlan.in).not.toContain("free");
    expect(where.OR[0]).toEqual({ lastTranslationScanAt: null });
    expect(where.OR[1].lastTranslationScanAt.lt).toBeInstanceOf(Date);
    // Nulls first, or a shop never swept is starved forever by Postgres'
    // NULLS LAST default.
    expect(findMany.mock.calls[0][0].orderBy).toEqual({
      lastTranslationScanAt: { sort: "asc", nulls: "first" },
    });
  });

  it("sweeps a due shop with ALL its foreign locales — unpublished ones included — and stamps it", async () => {
    findMany.mockResolvedValue([DUE_SHOP]);
    scan.mockResolvedValue({ changed: 2, handed: 2, failedTypes: [], truncatedTypes: [] });
    const service = await loadService();
    const now = new Date("2026-08-24T12:00:00Z");

    const stats = await service.tick(now);

    expect(stats).toMatchObject({ candidates: 1, handed: 2, errored: 0, incomplete: 0 });
    // The primary locale never holds a translation row; an UNPUBLISHED one is a
    // language being prepared and is swept like any other.
    expect(scan.mock.calls[0][0].foreignLocales).toEqual(["de", "it"]);
    // The value surfaces (metaobjects, menus, theme, filters, shop metadata)
    // translate FROM the primary language, and are only swept when it is named.
    expect(scan.mock.calls[0][0].primaryLocale).toBe("en");
    expect(update).toHaveBeenCalledWith({
      where: { shop: DUE_SHOP.shop },
      data: { lastTranslationScanAt: now },
    });
  });

  it("only RE-RECORDS baselines for a shop nobody has been sweeping", async () => {
    // Switch off for months, pages edited in the admin meanwhile: comparing
    // against the old baseline would replay every one of those edits as fresh
    // evidence and translate them. Never swept, or swept long ago, both count.
    scan.mockResolvedValue({ changed: 0, handed: 0, failedTypes: [], truncatedTypes: [] });
    const service = await loadService();
    const now = new Date("2026-08-24T12:00:00Z");

    findMany.mockResolvedValue([DUE_SHOP]);
    await service.tick(now);
    expect(scan.mock.calls.at(-1)![0].baselineOnly).toBe(true);

    findMany.mockResolvedValue([
      { shop: DUE_SHOP.shop, lastTranslationScanAt: new Date("2026-06-01T00:00:00Z") },
    ]);
    await service.tick(now);
    expect(scan.mock.calls.at(-1)![0].baselineOnly).toBe(true);

    // Yesterday's sweep: the baselines are current, moves are real.
    findMany.mockResolvedValue([
      { shop: DUE_SHOP.shop, lastTranslationScanAt: new Date("2026-08-23T11:00:00Z") },
    ]);
    await service.tick(now);
    expect(scan.mock.calls.at(-1)![0].baselineOnly).toBe(false);
  });

  it("stamps a shop whose sweep THREW — an unstamped shop is swept every tick", async () => {
    findMany.mockResolvedValue([DUE_SHOP]);
    scan.mockRejectedValue(new Error("boom"));
    const service = await loadService();

    const stats = await service.tick(new Date("2026-08-24T12:00:00Z"));

    expect(stats.errored).toBe(1);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("does NOT stamp when the locale lookup failed — that sweep never ran", async () => {
    findMany.mockResolvedValue([DUE_SHOP]);
    shopLocales.mockRejectedValue(new Error("401"));
    const service = await loadService();

    const stats = await service.tick(new Date("2026-08-24T12:00:00Z"));

    expect(stats.errored).toBe(1);
    expect(scan).not.toHaveBeenCalled();
    // Stamping here would report a clean no-op for a whole day, because an
    // empty locale list looks exactly like a single-language shop.
    expect(update).not.toHaveBeenCalled();
  });

  it("an EMPTY locale list (a lookup that failed quietly) is a failed lookup: no sweep, not stamped", async () => {
    findMany.mockResolvedValue([DUE_SHOP]);
    shopLocales.mockResolvedValue([]);
    const service = await loadService();

    const stats = await service.tick(new Date("2026-08-24T12:00:00Z"));

    expect(stats.errored).toBe(1);
    expect(scan).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("a locale lookup that fails because the shop got BLOCKED is a quiet skip: stamped, not errored", async () => {
    findMany.mockResolvedValue([DUE_SHOP]);
    shopLocales.mockRejectedValue(
      new ShopConnectionBlockedError("a.myshopify.com", { state: "needs_reauth", since: null, reason: "admin_api_401" }),
    );
    const service = await loadService();

    const stats = await service.tick(new Date("2026-08-24T12:00:00Z"));

    expect(stats.errored).toBe(0);
    expect(scan).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(1); // stamped: looked at again in a day
  });

  it("counts a sweep that could not establish silence as INCOMPLETE", async () => {
    findMany.mockResolvedValue([{ shop: DUE_SHOP.shop, lastTranslationScanAt: new Date("2026-08-23T11:00:00Z") }]);
    scan.mockResolvedValue({
      changed: 0,
      handed: 0,
      failedTypes: ["ARTICLE"],
      truncatedTypes: [],
    });
    const service = await loadService();

    const stats = await service.tick(new Date("2026-08-24T12:00:00Z"));

    // "0 handed" must never be readable as "0 changed" when a type's query
    // failed — the shop is still stamped, so nothing else would say it.
    expect(stats.incomplete).toBe(1);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("stamps a normal shop BEFORE its sweep, but a baseline-only shop only after it", async () => {
    const order: string[] = [];
    update.mockImplementation(async () => {
      order.push("stamp");
      return {};
    });
    scan.mockImplementation(async () => {
      order.push("scan");
      return { changed: 0, handed: 0, failedTypes: [], truncatedTypes: [] };
    });
    const service = await loadService();
    const now = new Date("2026-08-24T12:00:00Z");

    findMany.mockResolvedValue([{ shop: DUE_SHOP.shop, lastTranslationScanAt: new Date("2026-08-23T11:00:00Z") }]);
    await service.tick(now);
    // Pre-stamp for the normal sweep, plus the idempotent final one.
    expect(order.slice(0, 2)).toEqual(["stamp", "scan"]);

    order.length = 0;
    findMany.mockResolvedValue([DUE_SHOP]);
    await service.tick(now);
    // A crash during a baseline-only pass must leave the old stamp.
    expect(order).toEqual(["scan", "stamp"]);
  });

  it("does not run two ticks at once", async () => {
    findMany.mockResolvedValue([DUE_SHOP]);
    let release!: () => void;
    scan.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ changed: 0, handed: 0, failedTypes: [], truncatedTypes: [] });
        }),
    );
    const service = await loadService();
    const first = service.tick(new Date("2026-08-24T12:00:00Z"));
    await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(1));
    const second = await service.tick(new Date("2026-08-24T12:00:00Z"));
    expect(second.candidates).toBe(0);
    expect(scan).toHaveBeenCalledTimes(1);
    release();
    await first;
  });

  it("keeps a baseline-only shop baseline-only when a type failed: unstamped, backed off for a day", async () => {
    const shop = "b.myshopify.com";
    findMany.mockResolvedValue([{ shop, lastTranslationScanAt: null }]);
    scan.mockResolvedValue({ changed: 0, handed: 0, failedTypes: ["PAGE"], truncatedTypes: [] });
    const service = await loadService();
    const now = new Date("2026-08-24T12:00:00Z");

    await service.tick(now);
    expect(update).not.toHaveBeenCalled();

    // Out of the due query until its next window, so it neither runs hourly nor
    // starves the other shops of the per-tick cap.
    findMany.mockResolvedValue([]);
    await service.tick(new Date(now.getTime() + 60 * 60 * 1000));
    expect(findMany.mock.calls.at(-1)![0].where.shop).toEqual({ notIn: [shop] });
    await service.tick(new Date(now.getTime() + 25 * 60 * 60 * 1000));
    expect(findMany.mock.calls.at(-1)![0].where.shop).toBeUndefined();
  });

  it("stamps a baseline-only shop after 3 failed nights in a row and warns (a broken type must not hold it back for good)", async () => {
    const shop = "c.myshopify.com";
    findMany.mockResolvedValue([{ shop, lastTranslationScanAt: null }]);
    scan.mockResolvedValue({ changed: 0, handed: 0, failedTypes: ["PAGE"], truncatedTypes: [] });
    const service = await loadService();
    const day = 24 * 60 * 60 * 1000;
    const start = new Date("2026-09-01T12:00:00Z").getTime();

    await service.tick(new Date(start));
    await service.tick(new Date(start + 2 * day));
    expect(update).not.toHaveBeenCalled();
    await service.tick(new Date(start + 4 * day));
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0].where).toEqual({ shop });
  });
});
