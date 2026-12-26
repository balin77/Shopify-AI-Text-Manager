/** Bounds on work that depends on what a shop or its storefront holds. */

import { describe, expect, it, vi } from "vitest";
import { suggestRedirectTarget, suggestRedirectTargets } from "~/services/seo/redirects.service";
import { auditRobotsTxt, MAX_AUDITED_ROBOTS_RULES, probeAiDiscoveryDelivery, auditLiveRobots } from "~/services/seo/aeo.service";
import { limitMarkupNames, MAX_OTHER_MARKUP_NAMES } from "~/services/seo/markup-activation.shared";
import { fetchSitemapInfo } from "~/services/seo/sitemap.service";

/** The plain search the bounded one must agree with. */
function plainSuggestion(handles: string[], hit: string): string | null {
  const prefix = ["/products/", "/collections/", "/pages/", "/blogs/"].find((p) => hit.startsWith(p));
  if (!prefix) return null;
  const guessed = hit.slice(prefix.length).replace(/\/+$/, "").toLowerCase();
  if (!guessed) return null;
  const distance = (a: string, b: string) => {
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const curr = [i];
      for (let j = 1; j <= b.length; j++) {
        curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      }
      prev = curr;
    }
    return prev[b.length];
  };
  let best: { full: string; score: number } | null = null;
  for (const full of handles) {
    if (!full.startsWith(prefix)) continue;
    const candidate = full.slice(prefix.length).toLowerCase();
    if (!candidate) continue;
    const score = 1 - distance(guessed, candidate) / Math.max(guessed.length, candidate.length);
    if (!best || score > best.score) best = { full, score };
  }
  return best && best.score >= 0.6 ? best.full : null;
}

// The made-up storefront hosts below resolve to a public address.
vi.mock("node:dns", () => ({ promises: { lookup: async () => [{ address: "93.184.216.34" }] } }));

describe("redirect suggestions", () => {
  it("agree with the plain search on random handles", async () => {
    let seed = 5;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const word = () => Array.from({ length: 1 + next(16) }, () => "abc-"[next(4)]).join("");
    let found = 0;
    for (let i = 0; i < 1500; i++) {
      const handles = Array.from({ length: 8 }, () => `/products/${word()}`);
      const hits = [`/products/${word()}`, `/products/${word()}${word()}`];
      const expected = hits.map((h) => plainSuggestion(handles, h));
      expect(hits.map((h) => suggestRedirectTarget(handles, h))).toEqual(expected);
      expect(await suggestRedirectTargets(handles, hits)).toEqual(expected);
      found += expected.filter(Boolean).length;
    }
    expect(found).toBeGreaterThan(100);
  });

  it("stop at the work budget and give the remaining hits none", async () => {
    const handles = ["/products/red-shoe"];
    const hits = ["/products/red-shoes", "/products/red-shoex", "/products/red-shoey"];
    const perHit = "red-shoes".length * "red-shoe".length;
    expect(await suggestRedirectTargets(handles, hits, 2 * perHit)).toEqual([handles[0], handles[0], null]);
  });

  it("give the event loop a turn while working", async () => {
    const handles = Array.from({ length: 400 }, (_, i) => `/products/${"a".repeat(200)}${i}`);
    let turns = 0;
    let running = true;
    const tick = () => {
      turns += 1;
      if (running) setImmediate(tick);
    };
    setImmediate(tick);
    await suggestRedirectTargets(handles, [`/products/${"a".repeat(200)}x`]);
    running = false;
    expect(turns).toBeGreaterThan(2);
  });
});

describe("the robots.txt and discovery files", () => {
  it("lists a bounded number of rules and still sees a site-wide block", () => {
    const rules = Array.from({ length: 3000 }, (_, i) => `Disallow: /r${i}`).join("\n");
    const [status] = auditRobotsTxt(`User-agent: *\n${rules}\nDisallow: /\n`);
    expect(status.rules).toHaveLength(MAX_AUDITED_ROBOTS_RULES);
    expect(status.blocked).toBe(true);
  });

  it("is not affected by a large group for another bot in front", () => {
    const other = Array.from({ length: 3000 }, (_, i) => `Disallow: /o${i}`).join("\n");
    const all = "User-agent: *\nDisallow: /a\nDisallow: /b\nAllow: /a\n";
    const wildcard = (text: string) => auditRobotsTxt(text).find((s) => s.matchedBy === "wildcard");
    expect(wildcard(`User-agent: otherbot\n${other}\n\n${all}`)).toEqual(wildcard(all));
    expect(wildcard(all)?.rules).toHaveLength(1);
  });

  it("shows an excerpt only from the host asked for or the shop's own", async () => {
    const answer = (url: string) =>
      vi.stubGlobal("fetch", async () => Object.defineProperty(new Response("served text"), "url", { value: url }));
    try {
      answer("https://elsewhere.example/llms.txt");
      expect((await probeAiDiscoveryDelivery("https://s.example/llms.txt", "x")).excerpt).toBe("");
      answer("https://s.myshopify.com/llms.txt");
      expect((await probeAiDiscoveryDelivery("https://s.example/llms.txt", "x", ["s.myshopify.com"])).excerpt).toBe("served text");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("treats a file over 512 KB as not read", async () => {
    const big = "User-agent: *\n" + "# filler\n".repeat(70_000);
    vi.stubGlobal("fetch", async () => new Response(big));
    try {
      expect(await auditLiveRobots("s.myshopify.com")).toEqual({ available: false, crawlerGroups: [] });
      expect(await probeAiDiscoveryDelivery("https://s.example/llms.txt", big)).toEqual({
        available: false,
        servedByUs: false,
        excerpt: "",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("markup name lists", () => {
  it("keeps the known names and the most frequent others", () => {
    const rows = [...Array.from({ length: 250 }, (_, i) => `x${i}`), "Product"];
    const result = limitMarkupNames(rows, (r) => r, new Set(["Product"]));
    expect(result.more).toBe(250 - MAX_OTHER_MARKUP_NAMES);
    expect(result.rows).toHaveLength(MAX_OTHER_MARKUP_NAMES + 1);
    expect(result.rows.at(-1)).toBe("Product");
  });
});

describe("sub-sitemaps", () => {
  it("are read a few at a time, in order", async () => {
    const index = `<sitemapindex>${Array.from({ length: 12 }, (_, i) => `<sitemap><loc>https://s.example/m${i}.xml</loc></sitemap>`).join("")}</sitemapindex>`;
    let open = 0;
    let peak = 0;
    const fetchImpl = (async (url: string) => {
      const root = url.endsWith("/sitemap.xml");
      if (!root) peak = Math.max(peak, ++open);
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (!root) open -= 1;
      const body = root ? index : `<urlset><url><loc>${url.replace(".xml", "")}</loc></url></urlset>`;
      return { ok: true, status: 200, url, text: async () => body };
    }) as unknown as typeof fetch;
    const result = await fetchSitemapInfo(fetchImpl, "s.example");
    expect(peak).toBe(8);
    expect(result.urls).toEqual(Array.from({ length: 12 }, (_, i) => `https://s.example/m${i}`));
  });
});
