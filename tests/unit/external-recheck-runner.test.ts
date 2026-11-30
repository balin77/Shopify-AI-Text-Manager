/**
 * The real runner of the delayed re-check: the EXISTING sync path of each kind,
 * with change-event semantics (`reconcileTranslations: true`, like the update
 * webhooks and the reconcile sweeps), through the self-refreshing admin client
 * built when it runs.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const sync = vi.hoisted(() => ({
  syncProduct: vi.fn(async (..._a: unknown[]) => {}),
  syncCollection: vi.fn(async (..._a: unknown[]) => {}),
  syncArticle: vi.fn(async (..._a: unknown[]) => {}),
}));
vi.mock("../../app/utils/logger.server", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../app/utils/admin-client.server", () => ({
  createAdminClientFromShop: vi.fn(async () => ({ graphql: vi.fn() })),
}));
vi.mock("../../app/services/product-sync.service", () => ({
  ProductSyncService: class {
    syncProduct = sync.syncProduct;
  },
}));
vi.mock("../../app/services/content-sync.service", () => ({
  ContentSyncService: class {
    syncCollection = sync.syncCollection;
    syncArticle = sync.syncArticle;
  },
}));

import {
  __resetExternalRechecksForTests,
  RECHECK_DEFAULT_DELAY_MS,
  scheduleExternalRecheck,
} from "../../app/services/translations/external-recheck.server";

const SHOP = "s.myshopify.com";

beforeEach(() => {
  vi.useFakeTimers();
  __resetExternalRechecksForTests();
});
afterEach(() => {
  __resetExternalRechecksForTests();
  vi.useRealTimers();
});

describe("the real runner", () => {
  for (const [kind, id, call] of [
    ["product", "gid://shopify/Product/1", sync.syncProduct],
    ["collection", "gid://shopify/Collection/2", sync.syncCollection],
    ["article", "gid://shopify/Article/3", sync.syncArticle],
  ] as const) {
    it(`${kind}: reaches its own sync with reconcileTranslations: true and forceSync off`, async () => {
      scheduleExternalRecheck({ shop: SHOP, kind, id });
      await vi.advanceTimersByTimeAsync(RECHECK_DEFAULT_DELAY_MS + 1_000);
      await vi.waitFor(() => expect(call).toHaveBeenCalled(), { timeout: 5_000, interval: 20 });
      expect(call).toHaveBeenCalledWith(id, false, { reconcileTranslations: true });
    });
  }
});
