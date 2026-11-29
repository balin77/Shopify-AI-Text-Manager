/**
 * Alt-timing probe (M-a/M-b): write, polling, restore (also on failure) and the
 * webhook evaluation.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("~/utils/logger.server", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { checkAltWebhooks, resetAltTimingStateForTests, runAltTimingProbe, runAltTimingProbeRoute } from "../../app/services/localized-media/alt-timing-probe.server";
import { computeWebhookVerdict } from "../../app/services/localized-media/alt-timing-probe.shared";

const PRODUCT = "gid://shopify/Product/1";
const IMG = "gid://shopify/MediaImage/10";

function reply(data: unknown) {
  return { json: async () => ({ data }) } as unknown as Response;
}

function makeAdmin(opts: { writeThrowsAfterApply?: boolean; lagReads?: number; failRead?: boolean; restoreFails?: boolean; startAlt?: string; metafield?: string | null } = {}) {
  const start = opts.startAlt ?? "Red shoe";
  let alt = start;
  let digest = "d1";
  let visibleAlt = start;
  let readsSinceWrite = 0;
  let wrote = false;
  const writes: string[] = [];
  const graphql = vi.fn(async (query: string, o?: { variables?: Record<string, unknown> }) => {
    const v = o?.variables ?? {};
    if (query.includes("altTimingCandidates")) {
      return reply({ products: { nodes: [{ id: PRODUCT, metafield: opts.metafield ? { value: opts.metafield } : null, media: { nodes: [{ id: IMG, mediaContentType: "IMAGE", alt, status: "READY" }] } }] } });
    }
    const apply = (next: string) => { alt = next; writes.push(next); wrote = true; readsSinceWrite = 0; };
    if (query.includes("altTimingFileUpdate")) {
      const next = (v.files as Array<{ alt: string }>)[0].alt;
      if (next === start && opts.restoreFails) return reply({ fileUpdate: { files: [], userErrors: [{ message: "nope" }] } });
      apply(next);
      if (opts.writeThrowsAfterApply && next !== start) throw new Error("socket hang up");
      return reply({ fileUpdate: { files: [{ id: IMG, alt }], userErrors: [] } });
    }
    if (query.includes("altTimingMediaUpdate")) {
      const next = (v.media as Array<{ alt: string }>)[0].alt;
      if (next === start && opts.restoreFails) return reply({ productUpdateMedia: { media: [], mediaUserErrors: [{ message: "nope" }] } });
      apply(next);
      return reply({ productUpdateMedia: { media: [{ id: IMG, alt }], mediaUserErrors: [] } });
    }
    if (query.includes("altTimingRead")) {
      if (opts.failRead && wrote) throw new Error("boom");
      if (wrote) {
        readsSinceWrite++;
        if (readsSinceWrite > (opts.lagReads ?? 0)) { visibleAlt = alt; digest = "d-" + alt; }
      }
      return reply({ node: { id: IMG, alt }, translatableResource: { translatableContent: [{ key: "alt", value: visibleAlt, digest, locale: "en" }] } });
    }
    throw new Error("unexpected query");
  });
  return { graphql, writes, getAlt: () => alt };
}

import { beforeEach, afterEach } from "vitest";
beforeEach(() => resetAltTimingStateForTests());
afterEach(() => { delete process.env.APP_ENV; });

const fast = { sleep: async () => {}, offsetsS: [0, 1, 2, 4], db: { productImage: { updateMany: vi.fn(async () => ({})) } } };

describe("alt timing probe", () => {
  it("measures when value and digest follow the write and restores", async () => {
    const a = makeAdmin({ lagReads: 2 });
    const r = await runAltTimingProbe(a.graphql, "fileUpdate", fast);
    expect(r.writeConfirmed).toBe(true);
    expect(r.firstValueNewS).toBe(2);
    expect(r.firstDigestNewS).toBe(2);
    expect(r.restoreConfirmed).toBe(true);
    expect(a.getAlt()).toBe("Red shoe");
    expect(a.writes).toEqual(["Red shoe [timing-probe]", "Red shoe"]);
    expect(r.verdict[0]).toContain("from 2 s");
  });

  it("works through productUpdateMedia", async () => {
    const a = makeAdmin();
    const r = await runAltTimingProbe(a.graphql, "productUpdateMedia", fast);
    expect(r.firstValueNewS).toBe(0);
    expect(a.getAlt()).toBe("Red shoe");
  });

  it("restores when polling throws", async () => {
    const a = makeAdmin({ failRead: true });
    const r = await runAltTimingProbe(a.graphql, "fileUpdate", fast);
    expect(r.samples.every((s) => s.error === "boom")).toBe(true);
    expect(a.getAlt()).toBe("Red shoe");
    expect(r.restoreConfirmed).toBe(true);
  });

  it("shouts when the restore cannot be confirmed", async () => {
    const a = makeAdmin({ restoreFails: true });
    const r = await runAltTimingProbe(a.graphql, "fileUpdate", fast);
    expect(r.restoreFailed).toBe(true);
    expect(r.verdict[0]).toContain("RESTORE FAILED");
  });

  it("never picks a replacement image or an image without alt", async () => {
    const entry = { o: "a.jpg", m: IMG, l: "de", k: "", u: "https://cdn.shopify.com/x.jpg", f: "gid://shopify/MediaImage/99", a: "m", s: "x", t: "" };
    const a = makeAdmin({ metafield: JSON.stringify({ e: [entry] }) });
    const r = await runAltTimingProbe(a.graphql, "fileUpdate", fast);
    expect(a.writes).toEqual([]);
    expect(r.verdict[0]).toContain("INCONCLUSIVE");
    const b = makeAdmin({ startAlt: " " });
    await runAltTimingProbe(b.graphql, "fileUpdate", fast);
    expect(b.writes).toEqual([]);
  });
});

describe("alt timing probe hardening", () => {
  it("restores when the write throws after Shopify applied it", async () => {
    const a = makeAdmin({ writeThrowsAfterApply: true });
    const r = await runAltTimingProbe(a.graphql, "fileUpdate", fast);
    expect(r.error).toContain("socket hang up");
    expect(a.getAlt()).toBe("Red shoe");
    expect(r.restoreConfirmed).toBe(true);
  });

  it("skips an alt with surrounding whitespace", async () => {
    const a = makeAdmin({ startAlt: " Red shoe " });
    await runAltTimingProbe(a.graphql, "fileUpdate", fast);
    expect(a.writes).toEqual([]);
  });

  it("recovers a leftover marker from an interrupted run", async () => {
    const a = makeAdmin({ startAlt: "Red shoe [timing-probe]" });
    const r = await runAltTimingProbe(a.graphql, "fileUpdate", fast);
    expect(a.writes).toEqual(["Red shoe"]);
    expect(r.recovered[0]).toContain("restored to");
  });

  it("refuses a second run within 120 s", async () => {
    let t = 1_000_000;
    const a = makeAdmin();
    const o = { ...fast, now: () => t };
    await runAltTimingProbe(a.graphql, "fileUpdate", o);
    t += 30_000;
    const r2 = await runAltTimingProbe(a.graphql, "fileUpdate", o);
    expect(r2.error).toBe("too soon after the last run");
    t += 100_000;
    expect((await runAltTimingProbe(a.graphql, "fileUpdate", o)).error).toBeNull();
  });

  it("does not restore over a foreign edit made during the run", async () => {
    const a = makeAdmin({ lagReads: 0 });
    let reads = 0;
    const inner = a.graphql;
    const g = vi.fn(async (q: string, o?: { variables?: Record<string, unknown> }) => {
      const res = await inner(q, o);
      if (q.includes("altTimingRead") && ++reads === 6) {
        // after all 4 polls (baseline + 4) the next read is the pre-restore read
        return reply({ node: { id: IMG, alt: "Someone else" }, translatableResource: { translatableContent: [{ key: "alt", value: "x", digest: "d", locale: "en" }] } });
      }
      return res;
    });
    const r = await runAltTimingProbe(g, "fileUpdate", fast);
    expect(r.foreignChange).toBe(true);
    expect(a.writes).toEqual(["Red shoe [timing-probe]"]);
    expect(r.restoreFailed).toBe(false);
    expect(r.verdict[0]).toContain("FOREIGN CHANGE");
  });

  it("skips an alt too long to carry the marker", async () => {
    const a = makeAdmin({ startAlt: "x".repeat(510) });
    await runAltTimingProbe(a.graphql, "fileUpdate", fast);
    expect(a.writes).toEqual([]);
  });

  it("library cache is put back", async () => {
    const prior = new Date("2026-01-01T00:00:00Z");
    const update = vi.fn(async () => ({}));
    const lib = vi.fn(async () => ({}));
    const db = {
      productImage: { updateMany: vi.fn(async () => ({})), findMany: vi.fn(async () => [{ id: "pi1", altTextModifiedAt: prior }]), update },
      mediaLibraryImage: { updateMany: lib },
    };
    await runAltTimingProbe(makeAdmin().graphql, "fileUpdate", { ...fast, db });
    expect(update).not.toHaveBeenCalled();
    expect(lib).toHaveBeenCalledWith({ where: { id: IMG, altText: "Red shoe [timing-probe]" }, data: { altText: "Red shoe" } });
  });

  it("answers 403 outside the dev build and 400 without confirm", async () => {
    const admin = { graphql: makeAdmin().graphql };
    const fd = new FormData(); fd.set("phase", "fileUpdate"); fd.set("confirm", "true");
    const r = (await runAltTimingProbeRoute({ admin, formData: fd, shop: "s" })) as unknown as { init?: { status?: number } };
    expect(r.init?.status).toBe(403);
    process.env.APP_ENV = "development";
    const fd2 = new FormData(); fd2.set("phase", "fileUpdate");
    const r2 = (await runAltTimingProbeRoute({ admin, formData: fd2, shop: "s" })) as unknown as { init?: { status?: number } };
    expect(r2.init?.status).toBe(400);
  });
});

describe("webhook check", () => {
  const from = new Date("2026-11-29T10:00:00Z");
  const restore = new Date("2026-11-29T10:00:31Z");
  const mk = (rows: Array<{ s: number; topic?: string }>) => ({
    productImage: { updateMany: vi.fn() },
    webhookLog: {
      findMany: vi.fn(async (args: Record<string, unknown>) => {
        const a = args as { where: { createdAt: { gte: Date; lt?: Date; lte?: Date } } };
        return rows.filter((r) => {
          const t = from.getTime() + r.s * 1000;
          return t >= a.where.createdAt.gte.getTime() && (a.where.createdAt.lt ? t < a.where.createdAt.lt.getTime() : t <= a.where.createdAt.lte!.getTime());
        }).map((r) => ({ topic: r.topic ?? "products/update", createdAt: new Date(from.getTime() + r.s * 1000), processed: true, error: null }));
      }),
    },
  });

  it("answers YES for a row before the restore", async () => {
    const rep = await checkAltWebhooks({ shop: "s", productId: PRODUCT, from, restoreSentAt: restore, now: late }, mk([{ s: 3 }]));
    expect(rep.verdict[0]).toContain("YES");
    expect(rep.rows[0].secondsAfterWrite).toBe(3);
  });

  it("is unclear when only rows after the restore exist", async () => {
    const rep = await checkAltWebhooks({ shop: "s", productId: PRODUCT, from, restoreSentAt: restore, now: late }, mk([{ s: 40 }]));
    expect(rep.verdict[0]).toContain("UNCLEAR");
  });

  const late = () => from.getTime() + 120_000;

  it("accepts the stored topic spelling PRODUCTS_UPDATE and names the writer", async () => {
    const rep = await checkAltWebhooks({ shop: "s", productId: PRODUCT, from, restoreSentAt: restore, phase: "fileUpdate", now: late }, mk([{ s: 3, topic: "PRODUCTS_UPDATE" }]));
    expect(rep.verdict[0]).toContain("YES");
    expect(rep.verdict[0]).toContain("fileUpdate");
  });

  it("is contaminated by a row before the window or a too-recent previous run", async () => {
    const a = await checkAltWebhooks({ shop: "s", productId: PRODUCT, from, restoreSentAt: restore, now: late }, mk([{ s: -30 }, { s: 3 }]));
    expect(a.contaminated).toBe(true);
    expect(a.verdict[0]).toContain("contaminated");
    const b = await checkAltWebhooks({ shop: "s", productId: PRODUCT, from, restoreSentAt: restore, previousRestoreSentAt: new Date(from.getTime() - 20_000), now: late }, mk([{ s: 3 }]));
    expect(b.contaminated).toBe(true);
  });

  it("is contaminated when the run recovered a leftover", async () => {
    const rep = await checkAltWebhooks({ shop: "s", productId: PRODUCT, from, restoreSentAt: restore, recoveredInRun: true, now: late }, mk([{ s: 3 }]));
    expect(rep.contaminated).toBe(true);
  });

  it("marks NO as provisional while the window is open", async () => {
    const rep = await checkAltWebhooks({ shop: "s", productId: PRODUCT, from, restoreSentAt: restore, now: () => from.getTime() + 20_000 }, mk([]));
    expect(rep.pending).toBe(true);
    expect(rep.verdict[0]).toContain("WAIT");
  });

  it("answers NO when nothing arrived", async () => {
    const rep = await checkAltWebhooks({ shop: "s", productId: PRODUCT, from, restoreSentAt: restore, now: late }, mk([]));
    expect(rep.verdict[0]).toContain("NO products/update");
    expect(computeWebhookVerdict([])[0]).toContain("NO");
  });
});
