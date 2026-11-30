/**
 * The delayed re-check of an object an outside-change entrance stood down for
 * (cp-testbericht 3.2): one pending re-check per object, postponed by a later
 * stand-down, bounded per shop, at most three attempts, the existing sync path
 * with change-event semantics, and no re-check held across a restart.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../app/utils/logger.server", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  __pendingExternalRechecksForTests,
  __resetExternalRechecksForTests,
  __setRecheckRunnerForTests,
  MAX_ATTEMPTS,
  MAX_PENDING_PER_SHOP,
  MAX_TOTAL_DEFER_MS,
  RECHECK_DEFAULT_DELAY_MS,
  recheckKindOfResourceType,
  scheduleExternalRecheck,
} from "../../app/services/translations/external-recheck.server";

const SHOP = "s.myshopify.com";
const PRODUCT = "gid://shopify/Product/1";

beforeEach(() => {
  vi.useFakeTimers();
  __resetExternalRechecksForTests();
});
afterEach(() => {
  __resetExternalRechecksForTests();
  vi.useRealTimers();
});

describe("scheduleExternalRecheck", () => {
  it("plans exactly ONE re-check; a second request for the same object postpones it instead of adding one", async () => {
    const runner = vi.fn(async () => {});
    __setRecheckRunnerForTests(runner);
    expect(scheduleExternalRecheck({ shop: SHOP, kind: "product", id: PRODUCT })).toBe("scheduled");
    await vi.advanceTimersByTimeAsync(RECHECK_DEFAULT_DELAY_MS - 10_000);
    expect(scheduleExternalRecheck({ shop: SHOP, kind: "product", id: PRODUCT })).toBe("postponed");
    expect(__pendingExternalRechecksForTests(SHOP)).toBe(1);
    // The postponement moved the first due time: nothing ran yet ...
    await vi.advanceTimersByTimeAsync(RECHECK_DEFAULT_DELAY_MS - 5_000);
    expect(runner).not.toHaveBeenCalled();
    // ... and it runs once, after the moved time.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(runner).toHaveBeenCalledWith({ shop: SHOP, kind: "product", id: PRODUCT });
    expect(__pendingExternalRechecksForTests(SHOP)).toBe(0);
  });

  it("a postponement never slides past the bound from the first request", async () => {
    const runner = vi.fn(async () => {});
    __setRecheckRunnerForTests(runner);
    scheduleExternalRecheck({ shop: SHOP, kind: "product", id: PRODUCT });
    // A busy object keeps standing down every 30 s for much longer than the bound.
    for (let elapsed = 0; elapsed < MAX_TOTAL_DEFER_MS + 120_000 && runner.mock.calls.length === 0; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      scheduleExternalRecheck({ shop: SHOP, kind: "product", id: PRODUCT });
    }
    expect(runner).toHaveBeenCalled();
  });

  it("a later request never pulls a pending re-check FORWARD", async () => {
    const runner = vi.fn(async () => {});
    __setRecheckRunnerForTests(runner);
    scheduleExternalRecheck({ shop: SHOP, kind: "product", id: PRODUCT, delayMs: 5 * 60_000 });
    scheduleExternalRecheck({ shop: SHOP, kind: "product", id: PRODUCT });
    await vi.advanceTimersByTimeAsync(RECHECK_DEFAULT_DELAY_MS + 1_000);
    expect(runner).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it("is bounded per shop: the request past the cap is dropped, another shop is not affected", () => {
    __setRecheckRunnerForTests(async () => {});
    for (let i = 0; i < MAX_PENDING_PER_SHOP; i++) {
      expect(scheduleExternalRecheck({ shop: SHOP, kind: "product", id: `gid://shopify/Product/${i}` })).toBe("scheduled");
    }
    expect(scheduleExternalRecheck({ shop: SHOP, kind: "product", id: "gid://shopify/Product/over" })).toBe("capped");
    expect(scheduleExternalRecheck({ shop: "other.myshopify.com", kind: "product", id: PRODUCT })).toBe("scheduled");
    // An object that is already pending is only postponed, never refused by the cap.
    expect(scheduleExternalRecheck({ shop: SHOP, kind: "product", id: "gid://shopify/Product/0" })).toBe("postponed");
  });

  it("a re-check that meets a lock again plans ONE more - at most three attempts, never a loop", async () => {
    const runner = vi.fn(async () => {
      // The sync path stands down again and asks for another re-check.
      scheduleExternalRecheck({ shop: SHOP, kind: "product", id: PRODUCT });
    });
    __setRecheckRunnerForTests(runner);
    scheduleExternalRecheck({ shop: SHOP, kind: "product", id: PRODUCT });
    for (let i = 0; i < 6; i++) await vi.advanceTimersByTimeAsync(RECHECK_DEFAULT_DELAY_MS + 1_000);
    expect(runner).toHaveBeenCalledTimes(MAX_ATTEMPTS);
    expect(__pendingExternalRechecksForTests(SHOP)).toBe(0);
  });

  it("a re-check that finds nothing to stand down for ends the chain after one run", async () => {
    const runner = vi.fn(async () => {});
    __setRecheckRunnerForTests(runner);
    scheduleExternalRecheck({ shop: SHOP, kind: "collection", id: "gid://shopify/Collection/5" });
    for (let i = 0; i < 4; i++) await vi.advanceTimersByTimeAsync(RECHECK_DEFAULT_DELAY_MS + 1_000);
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it("a runner that throws is swallowed and ends the chain", async () => {
    const runner = vi.fn(async () => {
      throw new Error("shop blocked");
    });
    __setRecheckRunnerForTests(runner);
    scheduleExternalRecheck({ shop: SHOP, kind: "article", id: "gid://shopify/Article/5" });
    await vi.advanceTimersByTimeAsync(RECHECK_DEFAULT_DELAY_MS + 1_000);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(__pendingExternalRechecksForTests(SHOP)).toBe(0);
  });

  it("the timer never keeps the process alive (unref)", () => {
    const spy = vi.spyOn(globalThis, "setTimeout");
    scheduleExternalRecheck({ shop: SHOP, kind: "product", id: PRODUCT });
    const timer = spy.mock.results.at(-1)?.value as { hasRef?: () => boolean } | undefined;
    // Fake timers expose `unref` as a function; Node's real timer reports hasRef() false after it.
    if (timer && typeof timer.hasRef === "function") expect(timer.hasRef()).toBe(false);
    spy.mockRestore();
  });
});

describe("recheckKindOfResourceType", () => {
  it("only objects with a sync path to re-run", () => {
    expect(recheckKindOfResourceType("Product")).toBe("product");
    expect(recheckKindOfResourceType("Collection")).toBe("collection");
    expect(recheckKindOfResourceType("Article")).toBe("article");
    for (const type of ["Page", "Blog", "ShopPolicy", "MediaImage", "Metaobject", undefined]) {
      expect(recheckKindOfResourceType(type)).toBeNull();
    }
  });
});
