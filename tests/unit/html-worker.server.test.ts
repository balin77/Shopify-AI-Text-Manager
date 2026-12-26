// @vitest-environment node
/** The worker pool, with REAL worker threads. */

import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  analyzeStorefrontPageInWorker,
  configureHtmlWorkersForTests,
  matchSourceInWorker,
  normalizeRichtextValuesInWorker,
  sanitizeHtmlValuesInWorker,
  htmlWorkerDetails,
  htmlWorkerStats,
  HtmlAnalysisError,
  parseSitemapXmlInWorker,
  terminateHtmlWorkers,
} from "~/services/seo/html-worker.server";
import { sanitizeHTML } from "~/utils/sanitizer";
import { normalizeShopifyRichtext } from "~/utils/richtext-normalize.js";

/** A page that takes far longer to analyse than any limit used here. */
const SLOW_PAGE = Array.from({ length: 4000 }, (_, i) => `<p><b a=${i}></p>`).join("");

const reasonOf = (p: Promise<unknown>) =>
  p.then(
    () => "resolved",
    (err) => (err instanceof HtmlAnalysisError ? err.reason : String(err)),
  );

beforeEach(async () => {
  await configureHtmlWorkersForTests();
});
afterAll(async () => {
  await configureHtmlWorkersForTests();
});

describe("html worker pool", () => {
  it("analyses a normal page and a sitemap", async () => {
    const page = await analyzeStorefrontPageInWorker(
      '<html><head><title>T</title></head><body><h1>H</h1><a href="/a">A</a></body></html>',
    );
    expect(page).toMatchObject({ title: "T", h1Count: 1, links: [{ href: "/a", anchor: "A" }] });
    const sitemap = await parseSitemapXmlInWorker("<urlset><url><loc> https://x/a </loc></url><url><loc/></url></urlset>");
    expect(sitemap).toMatchObject({ isIndex: false, hasUrlset: true, urlCount: 2, pageUrls: ["https://x/a"] });
  });

  it("stops a page that does not finish, keeps the main thread free and serves the next job", async () => {
    await analyzeStorefrontPageInWorker("<p>boot</p>");
    let ticks = 0;
    const timer = setInterval(() => (ticks += 1), 20);
    const started = Date.now();
    const reason = await reasonOf(analyzeStorefrontPageInWorker(SLOW_PAGE, { timeoutMs: 400 }));
    clearInterval(timer);
    expect(reason).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(5000);
    expect(ticks).toBeGreaterThanOrEqual(5);
    await expect(analyzeStorefrontPageInWorker("<title>ok</title>")).resolves.toMatchObject({ title: "ok" });
  });

  // A `--max-old-space-size` on the process overrides a worker's limit (the hog
  // would then take the test process down), so the case needs a run without it.
  const heapFlag = /max[-_]old[-_]space[-_]size/.test(`${process.env.NODE_OPTIONS ?? ""} ${process.execArgv.join(" ")}`);
  it.skipIf(heapFlag)("answers a memory limit with a rejection and recovers", async () => {
    await configureHtmlWorkersForTests({
      workerPath: path.resolve(process.cwd(), "tests/fixtures/html-worker-oom.js"),
      maxOldGenerationSizeMb: 32,
    });
    expect(await reasonOf(analyzeStorefrontPageInWorker("hog"))).toBe("memory");
    await expect(analyzeStorefrontPageInWorker("ok")).resolves.toMatchObject({ title: "ok" });
  });

  it("rejects the job of a worker that dies, and goes on", async () => {
    await configureHtmlWorkersForTests({
      workerPath: path.resolve(process.cwd(), "tests/fixtures/html-worker-exits.js"),
    });
    const results = await Promise.all(
      [1, 2, 3].map(() => reasonOf(analyzeStorefrontPageInWorker("<p>x</p>"))),
    );
    expect(results).toEqual(["failed", "failed", "failed"]);
    expect(htmlWorkerStats().queued).toBe(0);
  });

  it("settles more parallel jobs than it has workers", async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => analyzeStorefrontPageInWorker(`<title>${i}</title>`)),
    );
    expect(results.map((r) => r.title)).toEqual(["0", "1", "2", "3", "4", "5"]);
    expect(htmlWorkerStats().live).toBeLessThanOrEqual(3);
  });

  it("answers a throwing op with 'failed' and reuses the worker", async () => {
    await analyzeStorefrontPageInWorker("<p/>");
    const spawned = htmlWorkerStats().spawned;
    expect(await reasonOf(analyzeStorefrontPageInWorker(undefined as unknown as string))).toBe("failed");
    await analyzeStorefrontPageInWorker("<p/>");
    expect(htmlWorkerStats().spawned).toBe(spawned);
  });

  it("says 'unavailable' when the worker cannot be started, after one new attempt per series", async () => {
    await configureHtmlWorkersForTests({ workerPath: path.resolve(process.cwd(), "app/utils/missing.worker.js") });
    expect(await reasonOf(analyzeStorefrontPageInWorker("<p>x</p>"))).toBe("unavailable");
    expect(htmlWorkerStats()).toEqual({ live: 0, spawned: 2, queued: 0 });
    // The series goes on (no worker was ever ready): one attempt per call.
    expect(await reasonOf(analyzeStorefrontPageInWorker("<p>x</p>"))).toBe("unavailable");
    expect(htmlWorkerStats().spawned).toBe(3);
  });

  it("lets an answer that already arrived win over a late timer", async () => {
    await analyzeStorefrontPageInWorker("<p>boot</p>");
    const pending = analyzeStorefrontPageInWorker("<title>ok</title>", { timeoutMs: 100 });
    const until = Date.now() + 400;
    while (Date.now() < until) {
      // the main thread is busy past the limit
    }
    await expect(pending).resolves.toMatchObject({ title: "ok" });
  });

  it("starts its workers with a memory limit", async () => {
    await analyzeStorefrontPageInWorker("<p/>");
    expect(htmlWorkerDetails().resourceLimits).toEqual([expect.objectContaining({ maxOldGenerationSizeMb: 256 })]);
  });

  it("runs one job per owner and keeps a slot for interactive ones", { timeout: 60_000 }, async () => {
    // All three workers ready first, or a booting one decides the order.
    while (htmlWorkerDetails().ready < 3) {
      // Interactive: background jobs alone never fill the whole pool.
      await Promise.all([1, 2, 3].map(() => analyzeStorefrontPageInWorker("<p/>", { interactive: true })));
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const done: string[] = [];
    const job = (name: string, html: string, opts: object) =>
      analyzeStorefrontPageInWorker(html, { timeoutMs: 3000, ...opts }).then(
        () => done.push(name),
        () => done.push(`${name}:stopped`),
      );
    const jobs = [
      job("a1", SLOW_PAGE, { owner: "a" }),
      job("b1", SLOW_PAGE, { owner: "b" }),
      job("c1", "<p/>", { owner: "c" }), // background: must not take the third slot
      job("a2", "<p/>", { owner: "a", interactive: true }), // its owner is busy
      job("d1", "<p/>", { owner: "d", interactive: true }),
    ];
    await Promise.all(jobs);
    expect(done[0]).toBe("d1");
    expect(done.indexOf("c1")).toBeGreaterThan(done.indexOf("a1:stopped"));
    expect(done.indexOf("a2")).toBeGreaterThan(done.indexOf("a1:stopped"));
    expect(done).toHaveLength(5);
  });

  it("takes an owner's interactive job before its waiting background ones", async () => {
    await analyzeStorefrontPageInWorker("<p/>");
    const done: string[] = [];
    const job = (name: string, interactive: boolean) =>
      analyzeStorefrontPageInWorker("<p/>", { owner: "a", interactive }).then(() => done.push(name));
    await Promise.all([job("b1", false), job("b2", false), job("b3", false), job("i1", true)]);
    expect(done).toEqual(["b1", "i1", "b2", "b3"]);
  });

  it("reports the time an op took and matches sources in the worker", async () => {
    let ms = -1;
    const matches = await matchSourceInWorker(
      "<p>a red vase here</p>",
      [
        { resourceType: "Product", resourceId: "self", handle: "a", title: "vase", anchors: [{ text: "here", kind: "title" }] },
        { resourceType: "Product", resourceId: "v", handle: "vase", title: "vase", anchors: [{ text: "vase", kind: "title" }] },
      ],
      { resourceType: "Product", resourceId: "self" },
      { onTiming: (t) => (ms = t) },
    );
    expect(matches.map((m) => m.toResourceId)).toEqual(["v"]);
    expect(ms).toBeGreaterThanOrEqual(0);
  });

  const VALUES = [
    "",
    "<p>ok <a href=\"https://e.example\" target=\"_blank\">l</a></p><script>x()</script>",
    "<img src=\"{{ 'a.png' | asset_url }}\" alt=\"a\">",
    "text<div>line</div><p></p>",
    "plain",
  ];

  it("cleans and rewrites values like the direct calls, without a worker for empty ones", async () => {
    expect(await sanitizeHtmlValuesInWorker(["", ""])).toEqual(["", ""]);
    expect(await normalizeRichtextValuesInWorker([])).toEqual([]);
    expect(htmlWorkerStats().spawned).toBe(0);
    expect(await sanitizeHtmlValuesInWorker(VALUES)).toEqual(VALUES.map((v) => sanitizeHTML(v)));
    expect(await normalizeRichtextValuesInWorker(VALUES)).toEqual(VALUES.map((v) => normalizeShopifyRichtext(v)));
  });

  it("rejects a value that cannot be cleaned within the limit and serves the next job", { timeout: 30_000 }, async () => {
    await sanitizeHtmlValuesInWorker(["<p>boot</p>"]);
    expect(await reasonOf(sanitizeHtmlValuesInWorker([SLOW_PAGE], { timeoutMs: 800 }))).toBe("timeout");
    await expect(sanitizeHtmlValuesInWorker(["<p>next</p>"])).resolves.toEqual(["<p>next</p>"]);
  });

  it("cuts strings into well-formed ones", async () => {
    const half = "x".repeat(1999) + "\u{1F600}";
    const page = await analyzeStorefrontPageInWorker(
      `<title>${half}</title><script type="application/ld+json">{"@type":"A\\ud800"}</script>`,
    );
    const wellFormed = (s: string) => Buffer.from(s, "utf8").toString("utf8") === s;
    expect(wellFormed(page.title!)).toBe(true);
    expect(wellFormed(page.jsonLdTypes[0])).toBe(true);
  });

  it("rejects what is waiting when the pool is shut down", async () => {
    const pending = reasonOf(analyzeStorefrontPageInWorker(SLOW_PAGE));
    await terminateHtmlWorkers();
    expect(await pending).toBe("failed");
  });
});
