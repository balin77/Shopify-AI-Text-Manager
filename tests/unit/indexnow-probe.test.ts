// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const KEY = "0123456789abcdef";
const config = vi.hoisted(() => ({ keyHost: "shop.example" }));

vi.mock("node:dns", () => ({
  promises: {
    lookup: async (host: string) => [{ address: host === "inner.example" ? "10.0.0.5" : "93.184.216.34" }],
  },
}));
vi.mock("~/shopify.server", () => ({ authenticate: { admin: async () => ({ admin: {}, session: { shop: "s.myshopify.com" } }) } }));
vi.mock("~/db.server", () => ({ db: { aISettings: { findUnique: async () => ({ subscriptionPlan: "max" }) } } }));
vi.mock("~/utils/shop-domain.server", () => ({ fetchPrimaryDomain: async () => "shop.example" }));
vi.mock("~/services/seo/index-now.service", async (original) => ({
  ...(await original<typeof import("~/services/seo/index-now.service")>()),
  getIndexNowConfig: async () => ({
    enabled: true,
    host: "shop.example",
    key: KEY,
    keyLocation: `https://${config.keyHost}/${KEY}.txt`,
    keyRedirectId: "gid://shopify/UrlRedirect/1",
  }),
}));

import { action } from "~/routes/api.indexnow-probe";

const run = async (storefront: (url: string) => Response) => {
  const fetchMock = vi.fn(async (input: string) =>
    input.startsWith("https://api.indexnow.org") ? new Response("", { status: 202 }) : storefront(input),
  );
  vi.stubGlobal("fetch", fetchMock);
  const result = (await action({ request: new Request("https://app.test/api/indexnow-probe", { method: "POST" }) } as never)) as unknown as {
    data: { report: import("~/routes/api.indexnow-probe").IndexNowProbeReport };
  };
  return { report: result.data.report, fetchMock };
};

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllGlobals());

describe("IndexNow probe", () => {
  it("reports a matching key without the body", async () => {
    const { report } = await run(() => new Response(`${KEY}\n`, { headers: { "content-type": "text/plain" } }));
    expect(report.keyFile).toMatchObject({ reachable: true, bodyMatchesKey: true, contentType: "text/plain", contentLength: "17" });
    expect(report.keyFile).not.toHaveProperty("body");
  });

  it("reports a mismatch and never carries the served text", async () => {
    const { report } = await run(() => new Response("something else entirely"));
    expect(report.keyFile.bodyMatchesKey).toBe(false);
    expect(JSON.stringify(report)).not.toContain("something else entirely");
  });

  it("treats an over-long body as no match", async () => {
    const { report } = await run(() => new Response(KEY + " ".repeat(10_000)));
    expect(report.keyFile.bodyMatchesKey).toBe(false);
    expect(report.keyFile.contentLength).toBe("more than 4096");
  });

  it("words a refused first address without calling it a redirect", async () => {
    config.keyHost = "inner.example";
    try {
      const { report } = await run(() => new Response(KEY));
      expect(report.keyFile.error).toBe("The address is not a public https address (or could not be resolved): inner.example");
      expect(report.keyFile.hops).toHaveLength(0);
    } finally {
      config.keyHost = "shop.example";
    }
  });

  it("ends a redirect to a non-public host with a report line", async () => {
    const { report, fetchMock } = await run(
      () => new Response(null, { status: 301, headers: { location: "https://inner.example/key" } }),
    );
    expect(report.keyFile.reachable).toBe(false);
    expect(report.keyFile.error).toBe("Redirect target is not a public https address (or could not be resolved): inner.example");
    expect(report.keyFile.hops).toHaveLength(1);
    expect(fetchMock.mock.calls.map((c) => c[0])).not.toContain("https://inner.example/key");
  });
});
