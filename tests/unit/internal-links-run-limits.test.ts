// @vitest-environment node
/** When an internal-link run stops matching: failed sources, or its worker-time budget. */

import { beforeEach, describe, expect, it, vi } from "vitest";

const match = vi.hoisted(() => vi.fn());
vi.mock("~/services/seo/html-worker.server", async (original) => ({
  ...(await original<typeof import("~/services/seo/html-worker.server")>()),
  matchSourceInWorker: match,
}));

import {
  MAX_RUN_WORKER_MS,
  MAX_SOURCE_STRIKES,
  runInternalLinkSuggestions,
} from "~/services/seo/internal-links.service";

function dbWithSources(count: number) {
  const none = { findMany: async () => [] };
  return {
    product: {
      findMany: async ({ select }: any) =>
        select.descriptionHtml ? [] : [{ id: "p1", handle: "vase", title: "Vase" }],
    },
    collection: none,
    article: { findMany: async () => Array.from({ length: count }, (_, i) => ({ id: `a${i}`, body: "<p>x</p>" })) },
    page: none,
    seoKeywordAssignment: none,
    seoKeyword: none,
    seoInternalLinkSuggestion: { findMany: async () => [], count: async () => 0 },
  } as any;
}

const taking = (ms: number) => async (_h: string, _t: unknown, _e: unknown, opts: any) => {
  opts.onTiming(ms);
  return [];
};

beforeEach(() => {
  match.mockReset();
});

describe("internal-link run limits", () => {
  it("does not skip sources for being slow", async () => {
    match.mockImplementation(taking(8000));
    const summary = await runInternalLinkSuggestions("s.myshopify.com", { db: dbWithSources(50) });
    expect(summary).toMatchObject({ sourcesScanned: 50, sourcesSkipped: 0 });
    expect(match).toHaveBeenCalledTimes(50);
  });

  it("skips and counts the rest once the worker-time budget is spent", async () => {
    expect(MAX_RUN_WORKER_MS).toBe(30 * 60 * 1000);
    match.mockImplementation(taking(11 * 60 * 1000));
    const summary = await runInternalLinkSuggestions("s.myshopify.com", { db: dbWithSources(10) });
    expect(match).toHaveBeenCalledTimes(3);
    expect(summary).toMatchObject({ sourcesScanned: 10, sourcesSkipped: 7 });
  });

  it("stops after too many failed sources", async () => {
    match.mockRejectedValue(new Error("boom"));
    const summary = await runInternalLinkSuggestions("s.myshopify.com", { db: dbWithSources(30) });
    expect(match).toHaveBeenCalledTimes(MAX_SOURCE_STRIKES);
    expect(summary).toMatchObject({ sourcesSkipped: 30 });
  });
});
