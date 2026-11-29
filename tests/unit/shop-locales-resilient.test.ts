/**
 * M4: a failed read of the shop languages behind a primary write is read a
 * second time, and work that still cannot be addressed goes on the retry list
 * with the wildcard locale - never silently dropped.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("~/utils/logger.server", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const enqueueTranslationRetry = vi.fn(async () => undefined);
vi.mock("~/services/translations/translation-retry.server", () => ({ enqueueTranslationRetry }));

const {
  readShopLocalesResilient,
  deferToRetryAllLocales,
  deferAltsToRetryAllLocales,
  expandWildcardPairs,
  ALL_LOCALES,
} = await import("~/services/translations/shop-locales-resilient.server");

const LOCALES = [{ locale: "de", name: "German", primary: true, published: true }];

beforeEach(() => vi.clearAllMocks());

describe("readShopLocalesResilient", () => {
  it("answers on the first read without a pause", async () => {
    const reader = vi.fn(async () => LOCALES);
    expect(await readShopLocalesResilient(vi.fn() as never, { reader: reader as never, delayMs: 0 })).toEqual(LOCALES);
    expect(reader).toHaveBeenCalledTimes(1);
  });
  it("tries once more after a throw", async () => {
    const reader = vi.fn().mockRejectedValueOnce(new Error("429")).mockResolvedValueOnce(LOCALES);
    expect(await readShopLocalesResilient(vi.fn() as never, { reader: reader as never, delayMs: 0 })).toEqual(LOCALES);
    expect(reader).toHaveBeenCalledTimes(2);
  });
  it("an EMPTY list is a failed lookup, not 'no languages'", async () => {
    const reader = vi.fn(async () => []);
    expect(await readShopLocalesResilient(vi.fn() as never, { reader: reader as never, delayMs: 0 })).toBeNull();
    expect(reader).toHaveBeenCalledTimes(2);
  });
  it("two failures answer null (and never throw)", async () => {
    const reader = vi.fn(async () => {
      throw new Error("down");
    });
    expect(await readShopLocalesResilient(vi.fn() as never, { reader: reader as never, delayMs: 0 })).toBeNull();
  });
});

describe("the retry list entry", () => {
  it("one wildcard pair per key; a handle is never retried", async () => {
    await deferToRetryAllLocales({
      shop: "s",
      resourceId: "gid://shopify/Product/1",
      resourceType: "Product",
      contentKind: "product",
      keys: ["title", "handle", "body_html", "title"],
    });
    expect(enqueueTranslationRetry).toHaveBeenCalledWith(
      expect.objectContaining({
        pairs: [{ key: "title", locale: ALL_LOCALES }, { key: "body_html", locale: ALL_LOCALES }],
        reason: "failed",
        error: "could_not_start",
      }),
    );
  });
  it("a handle-only change queues nothing", async () => {
    await deferToRetryAllLocales({ shop: "s", resourceId: "x", resourceType: "Product", contentKind: "product", keys: ["handle"] });
    expect(enqueueTranslationRetry).not.toHaveBeenCalled();
  });
  it("alts: one row per MediaImage, key alt", async () => {
    await deferAltsToRetryAllLocales("s", ["gid://shopify/MediaImage/1", "gid://shopify/MediaImage/1", "gid://shopify/MediaImage/2"]);
    expect(enqueueTranslationRetry).toHaveBeenCalledTimes(2);
    expect(enqueueTranslationRetry).toHaveBeenCalledWith(
      expect.objectContaining({ resourceType: "MediaImage", pairs: [{ key: "alt", locale: "*" }] }),
    );
  });
});

describe("expandWildcardPairs", () => {
  it("expands only the wildcard and keeps concrete pairs, without duplicates", () => {
    expect(
      expandWildcardPairs([{ key: "alt", locale: "*" }, { key: "alt", locale: "fr" }], ["en", "fr"]),
    ).toEqual([{ key: "alt", locale: "en" }, { key: "alt", locale: "fr" }]);
  });
  it("no wildcard: unchanged, even with no locale list", () => {
    expect(expandWildcardPairs([{ key: "alt", locale: "fr" }], [])).toEqual([{ key: "alt", locale: "fr" }]);
  });
  it("a wildcard without a locale list is null (the caller leaves the row alone)", () => {
    expect(expandWildcardPairs([{ key: "alt", locale: "*" }], [])).toBeNull();
  });
});
