/**
 * Alt-timing probe (M-a/M-b): write, polling, restore (also on failure) and the
 * webhook evaluation.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("~/utils/logger.server", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { checkAltWebhooks, runAltTimingProbe } from "../../app/services/localized-media/alt-timing-probe.server";
import { computeWebhookVerdict } from "../../app/services/localized-media/alt-timing-probe.shared";

const PRODUCT = "gid://shopify/Product/1";
const IMG = "gid://shopify/MediaImage/10";

function reply(data: unknown) {
  return { json: async () => ({ data }) } as unknown as Response;
}

function makeAdmin(opts: { lagReads?: number; failRead?: boolean; restoreFails?: boolean; startAlt?: string; metafield?: string | null } = {}) {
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

describe("webhook check", () => {
  const from = new Date("2026-11-29T10:00:00Z");
  const restore = new Date("2026-11-29T10:00:31Z");
  const mk = (rows: Array<{ s: number; topic?: string }>) => ({
    productImage: { updateMany: vi.fn() },
    webhookLog: {
      findMany: vi.fn(async () =>
        rows.map((r) => ({ topic: r.topic ?? "products/update", createdAt: new Date(from.getTime() + r.s * 1000), processed: true, error: null })),
      ),
    },
  });

  it("answers YES for a row before the restore", async () => {
    const rep = await checkAltWebhooks({ shop: "s", productId: PRODUCT, from, restoreSentAt: restore }, mk([{ s: 3 }]));
    expect(rep.verdict[0]).toContain("YES");
    expect(rep.rows[0].secondsAfterWrite).toBe(3);
  });

  it("is unclear when only rows after the restore exist", async () => {
    const rep = await checkAltWebhooks({ shop: "s", productId: PRODUCT, from, restoreSentAt: restore }, mk([{ s: 40 }]));
    expect(rep.verdict[0]).toContain("UNCLEAR");
  });

  it("answers NO when nothing arrived", async () => {
    const rep = await checkAltWebhooks({ shop: "s", productId: PRODUCT, from, restoreSentAt: restore }, mk([]));
    expect(rep.verdict[0]).toContain("NO products/update");
    expect(computeWebhookVerdict([])[0]).toContain("NO");
  });
});
