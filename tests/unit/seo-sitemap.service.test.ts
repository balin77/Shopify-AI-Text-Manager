import { describe, it, expect } from "vitest";
import {
  findThinContentPages,
  findEmptyCollections,
  computeExclusionSuggestions,
  upsertExclusionSuggestions,
  fetchSitemapInfo,
  crossmatchBrokenSitemapLinks,
  isLikelyKeepVisiblePage,
  searchExclusionCandidates,
  ensureManualExclusion,
  applyExclusion,
  revertExclusion,
  THIN_CONTENT_MIN_WORDS,
  EMPTY_COLLECTION_MAX_WORDCOUNT,
  SEO_HIDDEN_NAMESPACE,
  SEO_HIDDEN_KEY,
  SEO_HIDDEN_METAFIELD_TYPE,
  PRODUCT_STATUSES,
  STATUSES_ALREADY_OUT_OF_SITEMAP,
  type ThinPageRow,
  type CollectionRow,
} from "~/services/seo/sitemap.service";

/**
 * Phase 4 (PLAN_SEO_SUITE_COMPLETION.md §6, §9): exclusion-suggestion rules
 * (pure), sitemap XML parsing (index + sub-sitemaps, injectable fetch),
 * broken-links crossmatch (pure), and the echo-verified apply/revert flow
 * against a mocked Shopify admin client (same mock-gateway style as
 * bulk-editor.apply.test.ts).
 */

// ── Exclusion-suggestion rules ──────────────────────────────────────────────

describe("findThinContentPages", () => {
  function page(overrides: Partial<ThinPageRow> = {}): ThinPageRow {
    return { id: "gid-page-1", title: "Page", handle: "page", body: "", ...overrides };
  }

  it("flags a page with fewer words than the threshold", () => {
    const body = "<p>" + Array(10).fill("word").join(" ") + "</p>";
    const result = findThinContentPages([page({ body })]);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ resourceType: "page", resourceId: "gid-page-1", reason: "thinContent" });
  });

  it("does not flag a page at/above the threshold", () => {
    const body = "<p>" + Array(THIN_CONTENT_MIN_WORDS).fill("word").join(" ") + "</p>";
    expect(findThinContentPages([page({ body })])).toEqual([]);
  });

  it("flags a page one word below the threshold (boundary)", () => {
    const body = "<p>" + Array(THIN_CONTENT_MIN_WORDS - 1).fill("word").join(" ") + "</p>";
    expect(findThinContentPages([page({ body })])).toHaveLength(1);
  });

  it("treats null/empty body as zero words (flagged)", () => {
    expect(findThinContentPages([page({ body: null })])).toHaveLength(1);
    expect(findThinContentPages([page({ body: "" })])).toHaveLength(1);
  });

  it("strips HTML tags before counting words (tags don't inflate the count)", () => {
    // 5 real words, heavily tagged — must NOT count as >= THIN_CONTENT_MIN_WORDS.
    const body = "<div><p>one</p><p>two</p><p>three</p><p>four</p><p>five</p></div>";
    expect(findThinContentPages([page({ body })])).toHaveLength(1);
  });
});

// `findArchivedProducts` and its tests were removed on 2026-07-30: ARCHIVED
// products were measured to be absent from sitemap.xml already, so the rule
// suggested an exclusion that could not change anything. What replaces the
// coverage is the STATUSES_ALREADY_OUT_OF_SITEMAP assertion below plus the
// retired-reason filtering in `analyze()`.

describe("STATUSES_ALREADY_OUT_OF_SITEMAP", () => {
  it("holds exactly the statuses measured to be absent from sitemap.xml", () => {
    expect([...STATUSES_ALREADY_OUT_OF_SITEMAP].sort()).toEqual(["ARCHIVED", "DRAFT", "UNLISTED"]);
  });

  it("does not contain ACTIVE — the one status that IS in the sitemap", () => {
    expect(STATUSES_ALREADY_OUT_OF_SITEMAP).not.toContain("ACTIVE");
  });
});

describe("findEmptyCollections", () => {
  function collection(overrides: Partial<CollectionRow> = {}): CollectionRow {
    return { id: "gid-c1", title: "Collection", handle: "collection", ...overrides };
  }

  it("flags a collection whose crawled page has a near-zero word count", () => {
    const map = new Map([["gid-c1", 5]]);
    const result = findEmptyCollections([collection()], map);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ resourceType: "collection", reason: "emptyCollection" });
  });

  it("does not flag a collection above the threshold", () => {
    const map = new Map([["gid-c1", EMPTY_COLLECTION_MAX_WORDCOUNT + 1]]);
    expect(findEmptyCollections([collection()], map)).toEqual([]);
  });

  it("flags a collection exactly at the threshold (inclusive boundary)", () => {
    const map = new Map([["gid-c1", EMPTY_COLLECTION_MAX_WORDCOUNT]]);
    expect(findEmptyCollections([collection()], map)).toHaveLength(1);
  });

  it("does not flag a collection with no crawl data at all", () => {
    expect(findEmptyCollections([collection()], new Map())).toEqual([]);
  });
});

// ── computeExclusionSuggestions / upsertExclusionSuggestions (DB-stub) ──────

function makeSuggestionDb(opts: {
  pages?: ThinPageRow[];
  /** Still accepted so the "never suggests an archived product" test can
   *  hand the stub products and prove they are ignored. */
  archivedProducts?: { id: string; title: string; handle: string; status: string }[];
  collections?: CollectionRow[];
  latestSnapshotId?: string | null;
  collectionCrawlPages?: {
    resourceId: string;
    wordCount: number;
    statusCode?: number;
    indexabilityKnown?: boolean;
  }[];
  existingExclusions?: { resourceType: string; resourceId: string }[];
}) {
  const created: any[] = [];
  const db = {
    page: { findMany: async () => opts.pages ?? [] },
    product: { findMany: async () => opts.archivedProducts ?? [] },
    collection: { findMany: async () => opts.collections ?? [] },
    seoCrawlSnapshot: { findFirst: async () => (opts.latestSnapshotId ? { id: opts.latestSnapshotId } : null) },
    seoCrawlPage: {
      // Applies the status / read-state filter the query asks for.
      findMany: async ({ where }: any) =>
        (opts.collectionCrawlPages ?? [])
          .filter((p) => {
            const status = p.statusCode ?? 200;
            const read = p.indexabilityKnown ?? true;
            return (
              (where.statusCode === undefined || (status >= where.statusCode.gte && status < where.statusCode.lt)) &&
              (where.indexabilityKnown === undefined || read === where.indexabilityKnown)
            );
          })
          .map((p) => ({ resourceId: p.resourceId, wordCount: p.wordCount })),
    },
    seoSitemapExclusion: {
      findMany: async () => opts.existingExclusions ?? [],
      create: async ({ data }: any) => {
        created.push(data);
        return data;
      },
    },
  } as any;
  return { db, created };
}

describe("isLikelyKeepVisiblePage", () => {
  it("flags legally required pages by handle in de/en/es", () => {
    expect(isLikelyKeepVisiblePage("page", "impressum", "Impressum")).toBe(true);
    expect(isLikelyKeepVisiblePage("page", "datenschutzerklaerung", "Datenschutz")).toBe(true);
    expect(isLikelyKeepVisiblePage("page", "privacy-policy", "Privacy Policy")).toBe(true);
    expect(isLikelyKeepVisiblePage("page", "aviso-legal", "Aviso legal")).toBe(true);
  });

  // The first version covered only the legal group, which left exactly these
  // sitting in the suggestions with no warning at all.
  it("flags trust pages too — they are short by nature but worth keeping indexed", () => {
    expect(isLikelyKeepVisiblePage("page", "ueber-uns", "Über Uns")).toBe(true);
    expect(isLikelyKeepVisiblePage("page", "about-us", "About us")).toBe(true);
    expect(isLikelyKeepVisiblePage("page", "unser-team", "Unser Team")).toBe(true);
    expect(isLikelyKeepVisiblePage("page", "faq", "FAQ")).toBe(true);
    expect(isLikelyKeepVisiblePage("page", "sobre-nosotros", "Sobre nosotros")).toBe(true);
  });

  it("matches the umlaut-less handle and the umlaut title alike", () => {
    expect(isLikelyKeepVisiblePage("page", "uber-uns", "")).toBe(true);
    expect(isLikelyKeepVisiblePage("page", "p-9911", "Über uns")).toBe(true);
  });

  it("matches on the title when the handle is opaque", () => {
    expect(isLikelyKeepVisiblePage("page", "p-4711", "Widerrufsbelehrung")).toBe(true);
  });

  it("does not flag ordinary pages", () => {
    expect(isLikelyKeepVisiblePage("page", "sommer-lookbook", "Sommer Lookbook")).toBe(false);
    expect(isLikelyKeepVisiblePage("page", "gewinnspiel", "Gewinnspiel")).toBe(false);
  });

  // Why the list carries "über uns"/"über-uns" instead of a bare "über".
  it("does not let a bare umlaut prefix swallow unrelated pages", () => {
    expect(isLikelyKeepVisiblePage("page", "uebergroessen", "Übergrößen")).toBe(false);
  });

  it("only applies to pages — a short product or collection carries no such expectation", () => {
    expect(isLikelyKeepVisiblePage("product", "shipping-box", "Shipping Box")).toBe(false);
    expect(isLikelyKeepVisiblePage("collection", "returns", "Returns")).toBe(false);
  });
});

describe("computeExclusionSuggestions", () => {
  it("yields no emptyCollection candidates without a crawl snapshot", async () => {
    const { db } = makeSuggestionDb({
      collections: [{ id: "gid-c1", title: "C", handle: "c" }],
      latestSnapshotId: null,
    });
    const result = await computeExclusionSuggestions("shop.myshopify.com", { db });
    expect(result.filter((r) => r.reason === "emptyCollection")).toEqual([]);
  });

  it("combines both remaining rule sets", async () => {
    const { db } = makeSuggestionDb({
      pages: [{ id: "gid-p1", title: "Thin", handle: "thin", body: "short" }],
      collections: [{ id: "gid-c1", title: "Empty", handle: "empty" }],
      latestSnapshotId: "snap-1",
      collectionCrawlPages: [{ resourceId: "gid-c1", wordCount: 3 }],
    });
    const result = await computeExclusionSuggestions("shop.myshopify.com", { db });
    expect(result.map((r) => r.reason).sort()).toEqual(["emptyCollection", "thinContent"]);
  });

  it("never calls a collection page that did not answer, or was never read, empty", async () => {
    const { db } = makeSuggestionDb({
      collections: [
        { id: "gid-failed", title: "F", handle: "f" },
        { id: "gid-unread", title: "U", handle: "u" },
      ],
      latestSnapshotId: "snap-1",
      collectionCrawlPages: [
        { resourceId: "gid-failed", wordCount: 0, statusCode: 500, indexabilityKnown: false },
        { resourceId: "gid-unread", wordCount: 0, statusCode: 200, indexabilityKnown: false },
      ],
    });
    const result = await computeExclusionSuggestions("shop.myshopify.com", { db });
    expect(result).toEqual([]);
  });

  it("never suggests an archived product any more — Shopify already excludes those", async () => {
    const { db } = makeSuggestionDb({
      archivedProducts: [{ id: "gid-prod1", title: "Old", handle: "old", status: "ARCHIVED" }],
    });
    const result = await computeExclusionSuggestions("shop.myshopify.com", { db });
    expect(result).toEqual([]);
  });
});

describe("upsertExclusionSuggestions", () => {
  it("creates rows for new candidates", async () => {
    const { db, created } = makeSuggestionDb({ existingExclusions: [] });
    const summary = await upsertExclusionSuggestions(db, "shop.myshopify.com", [
      { resourceType: "page", resourceId: "gid-p1", reason: "thinContent", title: "T", handle: "t" },
    ]);
    expect(summary).toEqual({ created: 1, skipped: 0 });
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ resourceType: "page", resourceId: "gid-p1", status: "suggested" });
  });

  it("is idempotent — a candidate that already has ANY row (suggested/applied/reverted) is skipped, never re-created", async () => {
    const { db, created } = makeSuggestionDb({
      existingExclusions: [{ resourceType: "page", resourceId: "gid-prod1" }],
    });
    const summary = await upsertExclusionSuggestions(db, "shop.myshopify.com", [
      { resourceType: "page", resourceId: "gid-prod1", reason: "thinContent", title: "P", handle: "p" },
    ]);
    expect(summary).toEqual({ created: 0, skipped: 1 });
    expect(created).toEqual([]);
  });

  it("does not double-create when the same candidate appears twice in one sweep", async () => {
    const { db, created } = makeSuggestionDb({ existingExclusions: [] });
    const candidate = { resourceType: "page" as const, resourceId: "gid-p1", reason: "thinContent" as const, title: "T", handle: "t" };
    const summary = await upsertExclusionSuggestions(db, "shop.myshopify.com", [candidate, candidate]);
    expect(summary).toEqual({ created: 1, skipped: 1 });
    expect(created).toHaveLength(1);
  });

  it("no-ops on an empty candidate list", async () => {
    const { db, created } = makeSuggestionDb({});
    const summary = await upsertExclusionSuggestions(db, "shop.myshopify.com", []);
    expect(summary).toEqual({ created: 0, skipped: 0 });
    expect(created).toEqual([]);
  });
});

// ── Manual exclusion (picker search + row creation) ────────────────────────

function makeManualDb(opts: {
  products?: { id: string; title: string; handle: string; featuredImageUrl?: string | null }[];
  articles?: { id: string; title: string; handle: string; imageUrl?: string | null }[];
  pages?: { id: string; title: string; handle: string }[];
  exclusions?: { resourceType: string; resourceId: string; status: string }[];
}) {
  const created: any[] = [];
  const db: any = {
    product: {
      findMany: async () => opts.products ?? [],
      count: async () => (opts.products ?? []).length,
      findFirst: async ({ where }: any) => (opts.products ?? []).find((p) => p.id === where.id) ?? null,
    },
    article: {
      findMany: async () => opts.articles ?? [],
      count: async () => (opts.articles ?? []).length,
      findFirst: async ({ where }: any) => (opts.articles ?? []).find((a) => a.id === where.id) ?? null,
    },
    collection: { findMany: async () => [], count: async () => 0, findFirst: async () => null },
    page: {
      findMany: async () => opts.pages ?? [],
      count: async () => (opts.pages ?? []).length,
      findFirst: async ({ where }: any) => (opts.pages ?? []).find((p) => p.id === where.id) ?? null,
    },
    seoSitemapExclusion: {
      findMany: async () => opts.exclusions ?? [],
      findFirst: async ({ where }: any) =>
        (opts.exclusions ?? []).find(
          (e) => e.resourceType === where.resourceType && e.resourceId === where.resourceId,
        ) ?? null,
      create: async ({ data }: any) => {
        created.push(data);
        return { id: "new-row", status: data.status };
      },
    },
  };
  return { db, created };
}

describe("searchExclusionCandidates", () => {
  it("marks hits that already have an exclusion row", async () => {
    const { db } = makeManualDb({
      products: [
        { id: "gid-1", title: "A", handle: "a" },
        { id: "gid-2", title: "B", handle: "b" },
      ],
      exclusions: [{ resourceType: "product", resourceId: "gid-2", status: "applied" }],
    });
    const { hits } = await searchExclusionCandidates(db, "shop.myshopify.com", "product", "");
    expect(hits.map((h) => h.existingStatus)).toEqual([null, "applied"]);
  });

  it("carries the policy-page caution flag so the client never imports the service", async () => {
    const { db } = makeManualDb({
      products: [{ id: "gid-1", title: "Widget", handle: "widget" }],
    });
    const { hits } = await searchExclusionCandidates(db, "shop.myshopify.com", "product", "");
    expect(hits[0].caution).toBe(false);
  });

  it("supports articles", async () => {
    const { db } = makeManualDb({ articles: [{ id: "gid-a1", title: "Post", handle: "post" }] });
    const { hits } = await searchExclusionCandidates(db, "shop.myshopify.com", "article", "post");
    expect(hits).toHaveLength(1);
    expect(hits[0].resourceType).toBe("article");
  });

  // The image column differs per model — Product.featuredImageUrl vs
  // Collection/Article.imageUrl vs none on Page. Normalizing it in the service
  // is the kind of mapping that breaks silently (thumbnails just go blank).
  it("normalizes Product.featuredImageUrl into imageUrl", async () => {
    const { db } = makeManualDb({
      products: [{ id: "gid-1", title: "A", handle: "a", featuredImageUrl: "https://cdn/x.jpg" }],
    });
    const { hits } = await searchExclusionCandidates(db, "shop.myshopify.com", "product", "");
    expect(hits[0].imageUrl).toBe("https://cdn/x.jpg");
  });

  it("normalizes Article.imageUrl into imageUrl", async () => {
    const { db } = makeManualDb({
      articles: [{ id: "gid-a1", title: "Post", handle: "post", imageUrl: "https://cdn/a.jpg" }],
    });
    const { hits } = await searchExclusionCandidates(db, "shop.myshopify.com", "article", "");
    expect(hits[0].imageUrl).toBe("https://cdn/a.jpg");
  });

  it("yields imageUrl null for pages, which carry no image at all", async () => {
    const { db } = makeManualDb({ pages: [{ id: "gid-pg1", title: "About", handle: "about" }] });
    const { hits } = await searchExclusionCandidates(db, "shop.myshopify.com", "page", "");
    expect(hits[0].imageUrl).toBeNull();
  });
});

/** Product-only DB stub that actually honours where.status / skip / take, so
 *  the paging + filter logic is exercised rather than stubbed away. */
function makePagingDb(products: { id: string; title: string; handle: string; status: string }[]) {
  const match = (where: any) =>
    products.filter((p) => (where?.status ? p.status === where.status : true));
  return {
    product: {
      count: async ({ where }: any) => match(where).length,
      findMany: async ({ where, skip = 0, take }: any) => match(where).slice(skip, skip + (take ?? 999)),
      findFirst: async () => null,
    },
    collection: { findMany: async () => [], count: async () => 0, findFirst: async () => null },
    page: { findMany: async () => [], count: async () => 0, findFirst: async () => null },
    article: { findMany: async () => [], count: async () => 0, findFirst: async () => null },
    seoSitemapExclusion: { findMany: async () => [], findFirst: async () => null, create: async () => ({}) },
  } as any;
}

describe("searchExclusionCandidates — paging", () => {
  const many = Array.from({ length: 45 }, (_, i) => ({
    id: `gid-${i}`,
    title: `P${i}`,
    handle: `p${i}`,
    status: "ACTIVE",
  }));

  it("returns one page and the full total, not the page length", async () => {
    const res = await searchExclusionCandidates(makePagingDb(many), "s", "product", "", 1);
    expect(res.hits).toHaveLength(20);
    expect(res.total).toBe(45);
    expect(res.page).toBe(1);
  });

  it("offsets to the requested page", async () => {
    const res = await searchExclusionCandidates(makePagingDb(many), "s", "product", "", 2);
    expect(res.hits[0].resourceId).toBe("gid-20");
  });

  it("returns the short last page", async () => {
    const res = await searchExclusionCandidates(makePagingDb(many), "s", "product", "", 3);
    expect(res.hits).toHaveLength(5);
  });

  it("clamps an out-of-range page to the last one instead of returning nothing", async () => {
    const res = await searchExclusionCandidates(makePagingDb(many), "s", "product", "", 99);
    expect(res.page).toBe(3);
    expect(res.hits).toHaveLength(5);
  });

  it("clamps a zero/negative page up to 1", async () => {
    const res = await searchExclusionCandidates(makePagingDb(many), "s", "product", "", 0);
    expect(res.page).toBe(1);
  });

  it("reports page 1 with an empty list when nothing matches", async () => {
    const res = await searchExclusionCandidates(makePagingDb([]), "s", "product", "", 1);
    expect(res).toMatchObject({ hits: [], total: 0, page: 1 });
  });
});

describe("searchExclusionCandidates — status filter", () => {
  const mixed = [
    { id: "a", title: "A", handle: "a", status: "ACTIVE" },
    { id: "d", title: "D", handle: "d", status: "DRAFT" },
    { id: "r", title: "R", handle: "r", status: "ARCHIVED" },
  ];

  it("narrows to one status and counts only those", async () => {
    const res = await searchExclusionCandidates(makePagingDb(mixed), "s", "product", "", 1, "DRAFT");
    expect(res.total).toBe(1);
    expect(res.hits[0].resourceId).toBe("d");
  });

  it("'all' does not filter", async () => {
    const res = await searchExclusionCandidates(makePagingDb(mixed), "s", "product", "", 1, "all");
    expect(res.total).toBe(3);
  });

  it("ignores a bogus status rather than returning nothing", async () => {
    const res = await searchExclusionCandidates(makePagingDb(mixed), "s", "product", "", 1, "NOPE");
    expect(res.total).toBe(3);
  });

  it("carries the product status through to the hit", async () => {
    const res = await searchExclusionCandidates(makePagingDb(mixed), "s", "product", "", 1, "ACTIVE");
    expect(res.hits[0].status).toBe("ACTIVE");
  });

  it("is ignored for types that have no status column", async () => {
    const { db } = makeManualDb({ pages: [{ id: "gid-pg1", title: "About", handle: "about" }] });
    const res = await searchExclusionCandidates(db, "s", "page", "", 1, "DRAFT");
    expect(res.hits).toHaveLength(1);
    expect(res.hits[0].status).toBeNull();
  });

  it("offers UNLISTED as a filter — it is a real cached status, not just enum trivia", async () => {
    const withUnlisted = [...mixed, { id: "u", title: "U", handle: "u", status: "UNLISTED" }];
    const res = await searchExclusionCandidates(makePagingDb(withUnlisted), "s", "product", "", 1, "UNLISTED");
    expect(res.total).toBe(1);
    expect(res.hits[0].resourceId).toBe("u");
  });
});

/** `alreadyOutOfSitemap` tells the picker to say "excluding this changes
 *  nothing" for statuses MEASURED to be absent from Shopify's sitemap.xml.
 *  Getting this wrong in either direction is a merchant-facing lie, so the
 *  per-status expectations are pinned individually — including ARCHIVED, whose
 *  absence was never measured and must therefore NOT be claimed. */
describe("searchExclusionCandidates — alreadyOutOfSitemap", () => {
  const allStatuses = [
    { id: "a", title: "A", handle: "a", status: "ACTIVE" },
    { id: "d", title: "D", handle: "d", status: "DRAFT" },
    { id: "u", title: "U", handle: "u", status: "UNLISTED" },
    { id: "r", title: "R", handle: "r", status: "ARCHIVED" },
  ];

  const flagFor = async (status: string) => {
    const res = await searchExclusionCandidates(makePagingDb(allStatuses), "s", "product", "", 1, status);
    return res.hits[0].alreadyOutOfSitemap;
  };

  it("flags UNLISTED (measured: absent from the products sitemap)", async () => {
    expect(await flagFor("UNLISTED")).toBe(true);
  });

  it("flags DRAFT (measured: absent from the products sitemap)", async () => {
    expect(await flagFor("DRAFT")).toBe(true);
  });

  it("does NOT flag ACTIVE — those are exactly the URLs the sitemap contains", async () => {
    expect(await flagFor("ACTIVE")).toBe(false);
  });

  // Was the inverse until 2026-07-30, when ARCHIVED stopped being a guess:
  // archiving one live ACTIVE product dropped it out of the products sitemap
  // (42 -> 41 entries, URL 200 -> 404). Figures in sitemap.service.ts's header.
  it("flags ARCHIVED (measured: leaves the sitemap when a product is archived)", async () => {
    expect(await flagFor("ARCHIVED")).toBe(true);
  });

  it("is false for types with no status at all, never undefined", async () => {
    const { db } = makeManualDb({ pages: [{ id: "gid-pg1", title: "About", handle: "about" }] });
    const res = await searchExclusionCandidates(db, "s", "page", "", 1);
    expect(res.hits[0].alreadyOutOfSitemap).toBe(false);
  });

  it("keeps STATUSES_ALREADY_OUT_OF_SITEMAP a subset of the pickable statuses", async () => {
    for (const s of STATUSES_ALREADY_OUT_OF_SITEMAP) {
      expect(PRODUCT_STATUSES as readonly string[]).toContain(s);
    }
  });

  // The route can't import the service's PRODUCT_STATUSES (that would pull
  // cheerio into the client bundle), so it keeps a hand-written mirror. A
  // mirror with no guard is a mirror that drifts: the filter would silently
  // stop offering a status the service still supports. The route is read as
  // TEXT rather than imported because importing a Remix route drags in Polaris
  // and the whole loader graph for what is a one-array assertion.
  it("keeps the route's PRODUCT_STATUS_OPTIONS mirror in sync with PRODUCT_STATUSES", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync("app/routes/app.seo.sitemap.tsx", "utf8");
    const match = src.match(/const PRODUCT_STATUS_OPTIONS = \[([^\]]*)\]/);
    expect(match, "PRODUCT_STATUS_OPTIONS not found — did it get renamed?").toBeTruthy();
    const mirrored = match![1]
      .split(",")
      .map((s) => s.trim().replace(/^["']|["']$/g, ""))
      .filter(Boolean);
    expect(mirrored).toEqual([...PRODUCT_STATUSES]);
  });
});

describe("ensureManualExclusion", () => {
  it("creates a row with reason 'manual' for a cached resource", async () => {
    const { db, created } = makeManualDb({ products: [{ id: "gid-1", title: "A", handle: "a" }] });
    const row = await ensureManualExclusion(db, "shop.myshopify.com", "product", "gid-1");
    expect(row).toMatchObject({ id: "new-row" });
    expect(created[0]).toMatchObject({ resourceType: "product", resourceId: "gid-1", reason: "manual" });
  });

  it("reuses an existing row instead of violating the unique key — including a reverted one", async () => {
    const { db, created } = makeManualDb({
      products: [{ id: "gid-1", title: "A", handle: "a" }],
      exclusions: [{ resourceType: "product", resourceId: "gid-1", status: "reverted" }],
    });
    const row = await ensureManualExclusion(db, "shop.myshopify.com", "product", "gid-1");
    expect(row).toMatchObject({ status: "reverted" });
    expect(created).toEqual([]);
  });

  it("returns null for an id that isn't in this shop's cache — a forged POST never reaches Shopify", async () => {
    const { db, created } = makeManualDb({ products: [{ id: "gid-1", title: "A", handle: "a" }] });
    const row = await ensureManualExclusion(db, "shop.myshopify.com", "product", "gid-someone-elses");
    expect(row).toBeNull();
    expect(created).toEqual([]);
  });
});

// ── Sitemap XML parsing (injectable fetch, no msw needed) ──────────────────

function fakeFetch(
  responses: Record<string, { status: number; body: string; finalUrl?: string }>,
): typeof fetch {
  return (async (url: string) => {
    const r = responses[url];
    if (!r) return { ok: false, status: 404, url, text: async () => "" } as unknown as Response;
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      // `Response.url` is the post-redirect URL — how the password gate is detected.
      url: r.finalUrl ?? url,
      text: async () => r.body,
    } as unknown as Response;
  }) as typeof fetch;
}

const URLSET_XML = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://shop.example.com/products/a</loc></url>
  <url><loc>https://shop.example.com/products/b</loc></url>
</urlset>`;

describe("fetchSitemapInfo", () => {
  it("parses a plain urlset sitemap (no index)", async () => {
    const fetchImpl = fakeFetch({ "https://shop.example.com/sitemap.xml": { status: 200, body: URLSET_XML } });
    const result = await fetchSitemapInfo(fetchImpl, "shop.example.com");
    expect(result.ok).toBe(true);
    expect(result.entryCount).toBe(2);
    expect(result.urls).toEqual(["https://shop.example.com/products/a", "https://shop.example.com/products/b"]);
  });

  it("follows a sitemap index into its sub-sitemaps and sums entries", async () => {
    const indexXml = `<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <sitemap><loc>https://shop.example.com/sitemap_products_1.xml</loc></sitemap>
  <sitemap><loc>https://shop.example.com/sitemap_collections_1.xml</loc></sitemap>
</sitemapindex>`;
    const productsXml = `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://shop.example.com/products/a</loc></url>
  <url><loc>https://shop.example.com/products/b</loc></url>
  <url><loc>https://shop.example.com/products/c</loc></url>
</urlset>`;
    const collectionsXml = `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://shop.example.com/collections/x</loc></url>
</urlset>`;
    const fetchImpl = fakeFetch({
      "https://shop.example.com/sitemap.xml": { status: 200, body: indexXml },
      "https://shop.example.com/sitemap_products_1.xml": { status: 200, body: productsXml },
      "https://shop.example.com/sitemap_collections_1.xml": { status: 200, body: collectionsXml },
    });
    const result = await fetchSitemapInfo(fetchImpl, "shop.example.com");
    expect(result.ok).toBe(true);
    expect(result.entryCount).toBe(4);
    expect(result.urls).toHaveLength(4);
  });

  it("counts entries even when one sub-sitemap fetch fails (best-effort)", async () => {
    const indexXml = `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <sitemap><loc>https://shop.example.com/sitemap_a.xml</loc></sitemap>
  <sitemap><loc>https://shop.example.com/sitemap_b.xml</loc></sitemap>
</sitemapindex>`;
    const okXml = `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://shop.example.com/products/a</loc></url></urlset>`;
    const fetchImpl = fakeFetch({
      "https://shop.example.com/sitemap.xml": { status: 200, body: indexXml },
      "https://shop.example.com/sitemap_a.xml": { status: 200, body: okXml },
      // sitemap_b.xml deliberately missing from the response map -> 404
    });
    const result = await fetchSitemapInfo(fetchImpl, "shop.example.com");
    expect(result.ok).toBe(true);
    expect(result.entryCount).toBe(1);
  });

  it("returns ok:false when the root sitemap.xml fetch fails", async () => {
    const fetchImpl = fakeFetch({});
    const result = await fetchSitemapInfo(fetchImpl, "shop.example.com");
    expect(result.ok).toBe(false);
    expect(result.entryCount).toBe(0);
    expect(result.urls).toEqual([]);
  });

  it("reports no failureReason on success", async () => {
    const fetchImpl = fakeFetch({ "https://shop.example.com/sitemap.xml": { status: 200, body: URLSET_XML } });
    const result = await fetchSitemapInfo(fetchImpl, "shop.example.com");
    expect(result.failureReason).toBeUndefined();
  });

  it("classifies a password-gate redirect — even though it answers 200", async () => {
    const fetchImpl = fakeFetch({
      "https://shop.example.com/sitemap.xml": {
        status: 200,
        body: "<html><body>Opening soon</body></html>",
        finalUrl: "https://shop.example.com/password",
      },
    });
    const result = await fetchSitemapInfo(fetchImpl, "shop.example.com");
    expect(result.ok).toBe(false);
    expect(result.failureReason).toBe("password");
  });

  it("classifies a non-2xx and keeps the status for the UI", async () => {
    const fetchImpl = fakeFetch({ "https://shop.example.com/sitemap.xml": { status: 503, body: "" } });
    const result = await fetchSitemapInfo(fetchImpl, "shop.example.com");
    expect(result.failureReason).toBe("http");
    expect(result.httpStatus).toBe(503);
  });

  it("classifies a connection failure as network", async () => {
    const fetchImpl = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const result = await fetchSitemapInfo(fetchImpl, "shop.example.com");
    expect(result.failureReason).toBe("network");
  });

  it("treats a sitemap cut off at the size cap as unreadable, never as a partial count", async () => {
    const huge = `<urlset>${" ".repeat(8 * 1024 * 1024)}<url><loc>https://shop.example.com/a</loc></url></urlset>`;
    const root = fakeFetch({ "https://shop.example.com/sitemap.xml": { status: 200, body: huge } });
    expect(await fetchSitemapInfo(root, "shop.example.com")).toMatchObject({
      ok: false,
      failureReason: "notSitemap",
      entryCount: 0,
    });

    const sub = fakeFetch({
      "https://shop.example.com/sitemap.xml": {
        status: 200,
        body: "<sitemapindex><sitemap><loc>https://shop.example.com/big.xml</loc></sitemap><sitemap><loc>https://shop.example.com/ok.xml</loc></sitemap></sitemapindex>",
      },
      "https://shop.example.com/big.xml": { status: 200, body: huge },
      "https://shop.example.com/ok.xml": { status: 200, body: URLSET_XML },
    });
    expect(await fetchSitemapInfo(sub, "shop.example.com")).toMatchObject({ ok: true, entryCount: 2 });
  });

  it("classifies a 200 HTML page as notSitemap instead of reporting 0 entries", async () => {
    const fetchImpl = fakeFetch({
      "https://shop.example.com/sitemap.xml": { status: 200, body: "<html><body><h1>404</h1></body></html>" },
    });
    const result = await fetchSitemapInfo(fetchImpl, "shop.example.com");
    expect(result.ok).toBe(false);
    expect(result.failureReason).toBe("notSitemap");
  });

  it("sends a User-Agent — a UA-less request is a plausible bot-protection trigger", async () => {
    const seen: RequestInit[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      seen.push(init);
      return { ok: true, status: 200, url: _url, text: async () => URLSET_XML } as unknown as Response;
    }) as unknown as typeof fetch;
    await fetchSitemapInfo(fetchImpl, "shop.example.com");
    expect((seen[0].headers as Record<string, string>)["User-Agent"]).toContain("ContentPilotSEO");
  });

  it("treats an empty response body as a fetch failure (ok:false)", async () => {
    const fetchImpl = fakeFetch({ "https://shop.example.com/sitemap.xml": { status: 200, body: "" } });
    const result = await fetchSitemapInfo(fetchImpl, "shop.example.com");
    expect(result.ok).toBe(false);
    expect(result.entryCount).toBe(0);
  });

  it("fetches sub-sitemaps concurrently, not sequentially (§ fix 10)", async () => {
    const indexXml = `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <sitemap><loc>https://shop.example.com/sitemap_a.xml</loc></sitemap>
  <sitemap><loc>https://shop.example.com/sitemap_b.xml</loc></sitemap>
  <sitemap><loc>https://shop.example.com/sitemap_c.xml</loc></sitemap>
</sitemapindex>`;
    const leafXml = (n: string) =>
      `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://shop.example.com/${n}</loc></url></urlset>`;
    const DELAY_MS = 60;
    const fetchImpl = (async (url: string) => {
      if (url === "https://shop.example.com/sitemap.xml") {
        return { ok: true, status: 200, text: async () => indexXml } as unknown as Response;
      }
      await new Promise((r) => setTimeout(r, DELAY_MS));
      const leaf = url.match(/sitemap_(\w)\.xml$/)?.[1] ?? "x";
      return { ok: true, status: 200, text: async () => leafXml(leaf) } as unknown as Response;
    }) as typeof fetch;

    const started = Date.now();
    const result = await fetchSitemapInfo(fetchImpl, "shop.example.com");
    const elapsed = Date.now() - started;

    expect(result.ok).toBe(true);
    expect(result.entryCount).toBe(3);
    // Sequential would take ~3 * DELAY_MS (180ms+); concurrent should land
    // close to a single DELAY_MS. Generous margin to avoid CI flakiness.
    expect(elapsed).toBeLessThan(DELAY_MS * 2.5);
  });

  it("does not throw and reports zero entries for well-formed XML with neither <url> nor <sitemap>", async () => {
    const fetchImpl = fakeFetch({
      "https://shop.example.com/sitemap.xml": { status: 200, body: `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>` },
    });
    const result = await fetchSitemapInfo(fetchImpl, "shop.example.com");
    expect(result.ok).toBe(true);
    expect(result.entryCount).toBe(0);
    expect(result.urls).toEqual([]);
  });
});

// ── Broken-links-in-sitemap crossmatch ──────────────────────────────────────

describe("crossmatchBrokenSitemapLinks", () => {
  it("returns sitemap URLs that are broken (>=400) in the crawl cache", () => {
    const result = crossmatchBrokenSitemapLinks(
      ["https://shop.example.com/products/a", "https://shop.example.com/products/b"],
      [
        { url: "https://shop.example.com/products/a", statusCode: 404 },
        { url: "https://shop.example.com/products/b", statusCode: 200 },
      ],
    );
    expect(result).toEqual([{ url: "https://shop.example.com/products/a", statusCode: 404 }]);
  });

  it("ignores sitemap URLs absent from the crawl cache", () => {
    const result = crossmatchBrokenSitemapLinks(["https://shop.example.com/products/uncrawled"], []);
    expect(result).toEqual([]);
  });

  it("does not flag a 3xx/2xx crawled URL", () => {
    const result = crossmatchBrokenSitemapLinks(
      ["https://shop.example.com/products/a"],
      [{ url: "https://shop.example.com/products/a", statusCode: 301 }],
    );
    expect(result).toEqual([]);
  });
});

// ── Apply / Revert — echo-verified metafield writes ─────────────────────────

function makeExclusionDb(row: { id: string; shop: string; resourceId: string; status: string }) {
  let current: any = { ...row };
  const updates: any[] = [];
  const db = {
    seoSitemapExclusion: {
      findFirst: async ({ where }: any) =>
        where.id === current.id && where.shop === current.shop ? { ...current } : null,
      update: async ({ data }: any) => {
        current = { ...current, ...data };
        updates.push(data);
        return current;
      },
    },
  } as any;
  return { db, updates, getCurrent: () => current };
}

function mockAdmin(respond: (query: string, variables: any) => unknown) {
  const calls: { query: string; variables: any }[] = [];
  return {
    admin: {
      graphql: async (query: string, opts?: { variables?: any }) => {
        calls.push({ query, variables: opts?.variables });
        return { json: async () => respond(query, opts?.variables) } as unknown as Response;
      },
    } as any,
    calls,
  };
}

describe("applyExclusion", () => {
  it("flips status to 'applied' only when Shopify echoes the metafield back", async () => {
    const { db, getCurrent } = makeExclusionDb({ id: "exc-1", shop: "shop.myshopify.com", resourceId: "gid://shopify/Product/1", status: "suggested" });
    const { admin, calls } = mockAdmin((query, variables) => {
      expect(query).toContain("metafieldsSet(");
      const input = variables.metafields[0];
      expect(input).toMatchObject({
        ownerId: "gid://shopify/Product/1",
        namespace: SEO_HIDDEN_NAMESPACE,
        key: SEO_HIDDEN_KEY,
        type: SEO_HIDDEN_METAFIELD_TYPE,
        value: "1",
      });
      return {
        data: {
          metafieldsSet: {
            metafields: [{ id: "gid://shopify/Metafield/1", namespace: SEO_HIDDEN_NAMESPACE, key: SEO_HIDDEN_KEY, value: "1", type: SEO_HIDDEN_METAFIELD_TYPE }],
            userErrors: [],
          },
        },
      };
    });

    const result = await applyExclusion(admin, db, "shop.myshopify.com", "exc-1");
    expect(result.ok).toBe(true);
    expect(getCurrent().status).toBe("applied");
    expect(getCurrent().appliedAt).toBeInstanceOf(Date);
    expect(calls).toHaveLength(1);
  });

  it("does NOT flip status when Shopify returns userErrors (status stays 'suggested')", async () => {
    const { db, getCurrent } = makeExclusionDb({ id: "exc-1", shop: "shop.myshopify.com", resourceId: "gid://shopify/Product/1", status: "suggested" });
    const { admin } = mockAdmin(() => ({
      data: { metafieldsSet: { metafields: [], userErrors: [{ field: ["metafields", "0"], message: "Access denied" }] } },
    }));

    const result = await applyExclusion(admin, db, "shop.myshopify.com", "exc-1");
    expect(result.ok).toBe(false);
    expect(result.error).toBe("Access denied");
    expect(getCurrent().status).toBe("suggested");
  });

  it("does NOT flip status when userErrors is empty but no echo is present (degrades safely)", async () => {
    const { db, getCurrent } = makeExclusionDb({ id: "exc-1", shop: "shop.myshopify.com", resourceId: "gid://shopify/Product/1", status: "suggested" });
    const { admin } = mockAdmin(() => ({
      data: { metafieldsSet: { metafields: [], userErrors: [] } },
    }));

    const result = await applyExclusion(admin, db, "shop.myshopify.com", "exc-1");
    expect(result.ok).toBe(false);
    expect(result.error).toBe("not_confirmed");
    expect(getCurrent().status).toBe("suggested");
  });

  it("is idempotent — calling apply on an already-applied row is a no-op success without a Shopify call", async () => {
    const { db, getCurrent } = makeExclusionDb({ id: "exc-1", shop: "shop.myshopify.com", resourceId: "gid://shopify/Product/1", status: "applied" });
    const { admin, calls } = mockAdmin(() => {
      throw new Error("should not be called");
    });

    const result = await applyExclusion(admin, db, "shop.myshopify.com", "exc-1");
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(0);
    expect(getCurrent().status).toBe("applied");
  });

  it("returns not_found for an unknown/foreign-shop exclusion id", async () => {
    const { db } = makeExclusionDb({ id: "exc-1", shop: "shop.myshopify.com", resourceId: "gid://shopify/Product/1", status: "suggested" });
    const { admin } = mockAdmin(() => ({ data: {} }));
    const result = await applyExclusion(admin, db, "other-shop.myshopify.com", "exc-1");
    expect(result).toEqual({ ok: false, error: "not_found" });
  });
});

describe("revertExclusion", () => {
  it("flips status to 'reverted' only when Shopify echoes deletedMetafields back", async () => {
    const { db, getCurrent } = makeExclusionDb({ id: "exc-1", shop: "shop.myshopify.com", resourceId: "gid://shopify/Product/1", status: "applied" });
    const { admin } = mockAdmin((query, variables) => {
      expect(query).toContain("metafieldsDelete(");
      expect(variables.metafields[0]).toEqual({
        ownerId: "gid://shopify/Product/1",
        namespace: SEO_HIDDEN_NAMESPACE,
        key: SEO_HIDDEN_KEY,
      });
      return {
        data: {
          metafieldsDelete: {
            deletedMetafields: [{ ownerId: "gid://shopify/Product/1", namespace: SEO_HIDDEN_NAMESPACE, key: SEO_HIDDEN_KEY }],
            userErrors: [],
          },
        },
      };
    });

    const result = await revertExclusion(admin, db, "shop.myshopify.com", "exc-1");
    expect(result.ok).toBe(true);
    expect(getCurrent().status).toBe("reverted");
    expect(getCurrent().appliedAt).toBeNull();
  });

  it("does NOT flip status when deletedMetafields is empty (no echo)", async () => {
    const { db, getCurrent } = makeExclusionDb({ id: "exc-1", shop: "shop.myshopify.com", resourceId: "gid://shopify/Product/1", status: "applied" });
    const { admin } = mockAdmin(() => ({
      data: { metafieldsDelete: { deletedMetafields: [], userErrors: [] } },
    }));

    const result = await revertExclusion(admin, db, "shop.myshopify.com", "exc-1");
    expect(result.ok).toBe(false);
    expect(result.error).toBe("not_confirmed");
    expect(getCurrent().status).toBe("applied");
  });

  it("does NOT flip status when Shopify returns userErrors", async () => {
    const { db, getCurrent } = makeExclusionDb({ id: "exc-1", shop: "shop.myshopify.com", resourceId: "gid://shopify/Product/1", status: "applied" });
    const { admin } = mockAdmin(() => ({
      data: { metafieldsDelete: { deletedMetafields: [], userErrors: [{ message: "boom" }] } },
    }));

    const result = await revertExclusion(admin, db, "shop.myshopify.com", "exc-1");
    expect(result.ok).toBe(false);
    expect(getCurrent().status).toBe("applied");
  });

  it("refuses to revert a row that isn't currently applied", async () => {
    const { db } = makeExclusionDb({ id: "exc-1", shop: "shop.myshopify.com", resourceId: "gid://shopify/Product/1", status: "suggested" });
    const { admin, calls } = mockAdmin(() => ({ data: {} }));
    const result = await revertExclusion(admin, db, "shop.myshopify.com", "exc-1");
    expect(result).toEqual({ ok: false, error: "not_applied" });
    expect(calls).toHaveLength(0);
  });
});
