// @vitest-environment node
/** How a crawl treats a page it cannot analyse (injected analyser, no network). */

import { describe, expect, it } from "vitest";
import {
  buildHeadDriftCandidates,
  isAllowedByRobots,
  MAX_ANALYSIS_FAILURES,
  parseCrawlError,
  createRobotsMatcher,
  normalizeCrawlUrl,
  normalizeHeadTitle,
  decodeHtmlEntities,
  runCrawl,
  type RunCrawlDeps,
} from "~/services/seo/crawl.service";
import { summariseTaskResult } from "~/services/tasks/task-details.shared";
import { diffCrawls } from "~/services/seo/crawl-diff";
import { parseRobots } from "~/services/seo/aeo.service";
import { HtmlAnalysisError } from "~/services/seo/html-worker.server";
import { analyzeStorefrontPage } from "~/utils/html-analysis.js";


/** Path → links of that page. */
function site(pages: Record<string, string[]>): typeof fetch {
  return (async (url: string) => {
    const path = new URL(url).pathname;
    const links = pages[path];
    const found = links !== undefined;
    const body = found
      ? `<title>Page ${path}</title><body>${links.map((l) => `<a href="${l}">${l}</a>`).join("")}</body>`
      : "";
    return new Response(body, { status: found ? 200 : 404, headers: { "content-type": "text/html" } });
  }) as typeof fetch;
}

function crawl(pages: Record<string, string[]>, extra: Partial<RunCrawlDeps> = {}) {
  const rows: any[] = [];
  const empty = { findMany: async () => [] };
  const createMany = { createMany: async () => ({ count: 0 }) };
  const db = {
    product: {
      findMany: async ({ where }: any) =>
        (where.handle ? where.handle.in : ["x"]).map((h: string) => ({
          id: `gid-${h}`,
          handle: h,
          title: "Stored",
          seoTitle: null,
        })),
    },
    collection: empty,
    page: empty,
    article: empty,
    contentTranslation: empty,
    seoCrawlPage: {
      createMany: async ({ data }: any) => {
        rows.push(...data);
        return { count: data.length };
      },
    },
    seoCrawlBrokenLink: createMany,
    seoCrawlExternalLink: createMany,
  } as any;
  const summary = runCrawl("snap", {
    db,
    shop: "shop.myshopify.com",
    primaryDomain: "shop.example.com",
    myshopifyDomain: "shop.myshopify.com",
    shopName: "Shop",
    appUrl: "https://app.example.com",
    fetchImpl: site(pages),
    spacingMs: 0,
    checkExternalLinks: false,
    analyzePageImpl: async (html) => analyzeStorefrontPage(html),
    ...extra,
  });
  return { summary, rows };
}

const row = (rows: any[], path: string) => rows.find((r) => new URL(r.url).pathname === path);

describe("a page that cannot be analysed", () => {
  it("keeps its row as not judged, is counted and is left out of head drift", async () => {
    const { summary, rows } = crawl(
      { "/": ["/products/x", "/ok"], "/products/x": [], "/ok": [] },
      {
        analyzePageImpl: async (html) => {
          if (html.includes("Page /products/x")) throw new HtmlAnalysisError("timeout", "too slow");
          return analyzeStorefrontPage(html);
        },
      },
    );
    const result = await summary;
    expect(result.status).toBe("capped");
    expect(result.pagesNotAnalyzed).toBe(1);
    expect(result.headDriftCount).toBe(0);
    expect(row(rows, "/products/x")).toMatchObject({
      statusCode: 200,
      title: null,
      indexabilityKnown: false,
      socialKnown: false,
    });
    expect(row(rows, "/ok")).toMatchObject({ indexabilityKnown: true });
  });

  it("aborts the run as our own failure when there is no worker", async () => {
    const { summary } = crawl(
      { "/": ["/a"], "/a": [] },
      {
        analyzePageImpl: async () => {
          throw new HtmlAnalysisError("unavailable", "no worker");
        },
      },
    );
    await expect(summary).resolves.toMatchObject({ status: "failed", error: "analysis_unavailable" });
  });

  it("stops analysing after too many failures, and counts the rest", async () => {
    const links = Array.from({ length: 30 }, (_, i) => `/p${i}`);
    let calls = 0;
    const { summary } = crawl(
      { "/": links, ...Object.fromEntries(links.map((l) => [l, []])) },
      {
        analyzePageImpl: async (html) => {
          calls += 1;
          if (calls > 1) throw new HtmlAnalysisError("memory", "too large");
          return analyzeStorefrontPage(html);
        },
      },
    );
    const result = await summary;
    expect(result.status).toBe("capped");
    expect(result.pagesNotAnalyzed).toBe(30);
    // The root, the failures, and at most one more that was already under way.
    expect(calls).toBeGreaterThanOrEqual(1 + MAX_ANALYSIS_FAILURES);
    expect(calls).toBeLessThanOrEqual(2 + MAX_ANALYSIS_FAILURES);
  });

  it("does not report a phase as complete while another page's links are still unread", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const early: number[] = [];
    let released = false;
    const { summary } = crawl(
      { "/": ["/a", "/b"], "/a": ["/c", "/d", "/e"], "/b": [], "/c": [], "/d": [], "/e": [] },
      {
        heartbeatEvery: 1,
        analyzePageImpl: async (html) => {
          if (html.includes("Page /a<")) await gate;
          return analyzeStorefrontPage(html);
        },
        onProgress: (completed, _total, percent) => {
          if (released) return;
          early.push(percent);
          // The other worker's page has been counted while /a is still pending.
          if (completed >= 2) {
            released = true;
            release();
          }
        },
      },
    );
    await summary;
    expect(early.length).toBeGreaterThan(0);
    expect(Math.max(...early)).toBeLessThan(90);
  });

  it("still counts repeated links to a known page", async () => {
    const { summary, rows } = crawl({ "/": ["/a", "/c", "/c"], "/a": ["/c"], "/c": [] });
    await summary;
    expect(row(rows, "/c").inboundCount).toBe(2);
    expect(row(rows, "/").outboundCount).toBe(3);
  });
});

describe("readers of crawl rows", () => {
  const driftRow = (over: object) => ({
    resourceType: "product",
    resourceId: "gid-1",
    locale: "",
    statusCode: 200,
    title: null,
    indexabilityKnown: false,
    ...over,
  });

  it("head drift skips unread pages only in a snapshot that records what it read", () => {
    const unread = driftRow({});
    expect(buildHeadDriftCandidates([unread])).toHaveLength(1);
    expect(buildHeadDriftCandidates([unread, driftRow({ resourceId: "gid-2", indexabilityKnown: true })])).toEqual([
      { resourceType: "product", resourceId: "gid-2", crawledTitle: null },
    ]);
    expect(buildHeadDriftCandidates([unread], { knowsParseState: true })).toEqual([]);
  });

  it("the crawl diff does not call an unread page a changed title", () => {
    const page = (url: string, title: string | null, indexabilityKnown: boolean) => ({
      url,
      statusCode: 200,
      title,
      metaRobots: "",
      xRobotsTag: "",
      indexabilityKnown,
    });
    const previous = [page("/a", "A", true), page("/b", "B", true)];
    const current = [page("/a", null, false), page("/b", "B2", true)];
    expect(diffCrawls(previous, current).titleChanged).toEqual([{ url: "/b", from: "B", to: "B2" }]);
  });
});

describe("createRobotsMatcher", () => {
  const UA = "ContentPilotSEO/1.0";

  it("answers like isAllowedByRobots for random files", () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const path = () => "/" + Array.from({ length: rnd(5) }, () => "ab/"[rnd(3)]).join("");
    for (let file = 0; file < 500; file++) {
      const lines = Array.from({ length: rnd(12) }, () => {
        const kind = rnd(8);
        if (kind === 0) return `User-agent: ${["*", "contentpilotseo", "other"][rnd(3)]}`;
        if (kind === 1) return "";
        return `${kind % 2 ? "Allow" : "Disallow"}: ${rnd(6) === 0 ? "" : path()}`;
      });
      const groups = parseRobots(["User-agent: *", ...lines].join("\n"));
      const allows = createRobotsMatcher(groups, UA);
      for (let i = 0; i < 20; i++) {
        const p = path();
        expect(allows(p), `${lines.join(" | ")} ${p}`).toBe(isAllowedByRobots(groups, p, UA));
      }
    }
  });

  it("costs a path its own length, within bounded rules", () => {
    const prefix = "/" + "a".repeat(180);
    const rules = Array.from({ length: 3000 }, (_, i) => `Disallow: ${prefix}${String(i).padStart(4, "0")}`);
    const allows = createRobotsMatcher(parseRobots(["User-agent: *", ...rules].join("\n")), UA);
    expect(allows(`${prefix}0000`)).toBe(false);
    expect(allows(`${prefix}2999`)).toBe(true); // past the bound
    const started = Date.now();
    for (let i = 0; i < 100_000; i++) allows(`${prefix}x${i}`);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("work on crawled strings is linear", () => {
  it("normalises long runs of slashes and blanks quickly", () => {
    const started = Date.now();
    normalizeCrawlUrl(`/a${"/".repeat(200_000)}b/`, "https://s.example", "s.example");
    normalizeHeadTitle(`a${" ".repeat(200_000)}b`, "Shop");
    expect(Date.now() - started).toBeLessThan(1000);
    expect(normalizeCrawlUrl(`/${"x".repeat(9000)}`, "https://s.example", "s.example")).toBeNull();
    expect(normalizeCrawlUrl("/a///", "https://s.example", "s.example")).toBe("https://s.example/a");
  });

  it("strips the shop name from titles as before", () => {
    const old = (title: string, shop: string) => {
      let t = decodeHtmlEntities(title).trim();
      const name = shop.trim();
      if (name) t = t.replace(new RegExp(`[\\s]*[-–—|][\\s]*${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i"), "");
      return t.replace(/\s+/g, " ").trim().toLowerCase();
    };
    const parts = ["Vase", "-", "–", "|", " ", "  ", "\u00a0", "My  Shop", "my shop", "-x", "&amp;", "\n", "—"];
    let seed = 3;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let i = 0; i < 4000; i++) {
      const title = Array.from({ length: rnd(8) }, () => parts[rnd(parts.length)]).join("");
      for (const shop of ["My  Shop", "my shop", "-x", "|", " ", ""]) {
        expect(normalizeHeadTitle(title, shop), JSON.stringify([title, shop])).toBe(old(title, shop));
      }
    }
  });

  it("sweeps a page of 10 000 links without holding the thread", async () => {
    const links = Array.from({ length: 10_000 }, (_, i) => `/p/${i}`);
    const rules = `User-agent: *\n${Array.from({ length: 2000 }, (_, i) => `Disallow: /q${i}`).join("\n")}`;
    const pages = site({ "/": links });
    let last = Date.now();
    let worst = 0;
    const timer = setInterval(() => {
      worst = Math.max(worst, Date.now() - last);
      last = Date.now();
    }, 10);
    const { summary } = crawl(
      {},
      {
        maxPages: 1,
        fetchImpl: (async (url: string) =>
          url.endsWith("/robots.txt") ? new Response(rules) : pages(url)) as typeof fetch,
      },
    );
    await summary;
    clearInterval(timer);
    expect(worst).toBeLessThan(1500);
  });
});

describe("the byte budget and incomplete runs", () => {
  it("stops adding URLs once their total length is spent", { timeout: 30_000 }, async () => {
    const links = Array.from({ length: 100 }, (_, i) => `/p${i}-${"x".repeat(100)}`);
    const { summary } = crawl({ "/": links }, { maxPages: 1, maxUrlCharsPerRun: 4000 });
    const result = await summary;
    expect(result.status).toBe("capped");
    expect(result.totalDiscovered).toBeLessThan(40);
    expect(result.totalDiscovered).toBeGreaterThan(20);
  });

  it("stops adding URLs at the URL count bound", { timeout: 30_000 }, async () => {
    const links = Array.from({ length: 100 }, (_, i) => `/p${i}`);
    const { summary } = crawl({ "/": links }, { maxPages: 1, maxDiscoveredUrls: 10 });
    expect(await summary).toMatchObject({ status: "capped", totalDiscovered: 10 });
  });

  it("records external links only within the URL budget", { timeout: 30_000 }, async () => {
    const links = Array.from({ length: 50 }, (_, i) => `https://93.184.216.34/${i}-${"y".repeat(100)}`);
    const { summary } = crawl({ "/": links }, { maxUrlCharsPerRun: 1000, checkExternalLinks: true });
    const result = await summary;
    expect(result.externalTruncated).toBe(true);
    expect(result.externalUnchecked + result.externalChecked).toBeLessThan(10);
  });

  it("reports unread pages as incomplete and states no orphans", async () => {
    const pages = { "/": ["/collections/c"], "/collections/c": ["/products/x"], "/products/x": [] };
    const { summary } = crawl(pages, {
      analyzePageImpl: async (html) => {
        if (html.includes("Page /collections/c")) throw new HtmlAnalysisError("timeout", "too slow");
        return analyzeStorefrontPage(html);
      },
    });
    const result = await summary;
    expect(result).toMatchObject({ status: "capped", error: "pages_not_analyzed:1", orphanCount: 0 });
    expect(parseCrawlError(result.error!)).toMatchObject({ code: "pages_not_analyzed", notAnalyzed: 1, pageLimitHit: false });
    expect(parseCrawlError("pages_not_analyzed:2:page_limit").pageLimitHit).toBe(true);
    expect(parseCrawlError("bot_blocked:rate_limit")).toEqual({ code: "bot_blocked", blockedBy: "rate_limit" });
    expect(summariseTaskResult("seoCrawl", JSON.stringify(result))!.lines.map((l) => l.labelKey)).not.toContain(
      "orphanPages",
    );
  });

  it("counts slow pages towards the limit", async () => {
    const links = Array.from({ length: 30 }, (_, i) => `/p${i}`);
    const { summary } = crawl(
      { "/": links, ...Object.fromEntries(links.map((l) => [l, []])) },
      {
        analyzePageImpl: async (html, opts) => {
          opts?.onTiming?.(3000);
          return analyzeStorefrontPage(html);
        },
      },
    );
    const result = await summary;
    expect(result.pagesNotAnalyzed).toBeGreaterThanOrEqual(30 - MAX_ANALYSIS_FAILURES);
    expect(result.pagesNotAnalyzed).toBeLessThanOrEqual(31 - MAX_ANALYSIS_FAILURES);
  });
});

describe("the bounds on what a storefront can send", () => {
  const html = (body: BodyInit) => new Response(body, { status: 200, headers: { "content-type": "text/html" } });
  /** A body that arrives in `count` chunks, as from a network. */
  const chunked = (count: number, size: number) => {
    let sent = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ === count) return controller.close();
        controller.enqueue(new Uint8Array(size).fill(120));
      },
    });
  };

  it("reads at most 2 MB of a page and passes the page time limit to the analysis", async () => {
    let length = 0;
    let timeoutMs: number | undefined;
    const { summary } = crawl(
      { "/": [] },
      {
        maxPages: 1,
        fetchImpl: (async (url: string) =>
          new URL(url).pathname === "/" ? html(chunked(48, 64 * 1024)) : new Response("", { status: 404 })) as typeof fetch,
        analyzePageImpl: async (body, opts) => {
          length = body.length;
          timeoutMs = opts?.timeoutMs;
          return analyzeStorefrontPage("<title>t</title>");
        },
      },
    );
    await summary;
    expect(length).toBeGreaterThan(1024 * 1024);
    expect(length).toBeLessThanOrEqual(2 * 1024 * 1024 + 64 * 1024);
    expect(timeoutMs).toBe(5000);
  });

  it("reads at most 512 KB of robots.txt", async () => {
    const filler = `# ${"c".repeat(100)}\n`.repeat(6000);
    const robots = `User-agent: *\nDisallow: /early\n${filler}Disallow: /late\n`;
    const pages = site({ "/": ["/early", "/late"], "/early": [], "/late": [] });
    const { summary, rows } = crawl(
      {},
      {
        fetchImpl: (async (url: string) =>
          new URL(url).pathname === "/robots.txt" ? new Response(robots) : pages(url)) as typeof fetch,
      },
    );
    await summary;
    expect(row(rows, "/early")).toBeUndefined();
    expect(row(rows, "/late")).toBeDefined();
  });

  it("reads rules up to the rule-text bound", () => {
    const filler = Array.from({ length: 700 }, (_, i) => `Disallow: /${i}-${"z".repeat(100)}`).join("\n");
    const allows = createRobotsMatcher(parseRobots(`User-agent: *\nDisallow: /early\n${filler}\nDisallow: /late\n`), "bot");
    expect(allows("/early")).toBe(false);
    expect(allows("/late")).toBe(true);
  });
});
