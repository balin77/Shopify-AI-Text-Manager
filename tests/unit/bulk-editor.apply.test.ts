import { describe, it, expect, vi, beforeEach } from "vitest";
import { applyBulkDiff, METAFIELDS_SET_CHUNK } from "~/services/bulk-editor/apply.server";
import {
  buildColumnsForType,
  metafieldColumnId,
  optionColumnId,
  IMG_ALT_COLUMN_ID,
  IMAGE_ROW_ALT_COLUMN_ID,
  BULK_COLUMNS_BY_TYPE,
  type BulkDiffEntry,
  type BulkRowType,
  type ColumnDescriptor,
  type MetafieldColumnSpec,
  type ProductColumnCaps,
} from "~/services/bulk-editor/columns.shared";

/**
 * Mock-gateway tests for the Phase-2 persistence pipeline (Plan §4.4/§12):
 * fixed target-group order, metafieldsSet chunking at 25, clearing via
 * metafieldsDelete, and cell-granular partial failures (BulkFailure.columnId).
 *
 * The gateway is the REAL ShopifyApiGateway running over a fake admin client
 * — the queue/rate-limit plumbing runs, only the transport is mocked.
 */

const PRODUCT_ID = "gid://shopify/Product/1";
const SHOP = "test-shop.myshopify.com";

const fullCaps: ProductColumnCaps = { metafields: true, options: true, imageAlt: true };

function columnsFor(specs: MetafieldColumnSpec[]): Record<BulkRowType, ColumnDescriptor[]> {
  return {
    product: buildColumnsForType("product", specs, fullCaps),
    variant: BULK_COLUMNS_BY_TYPE.variant,
    collection: BULK_COLUMNS_BY_TYPE.collection,
    article: BULK_COLUMNS_BY_TYPE.article,
    page: BULK_COLUMNS_BY_TYPE.page,
    blog: BULK_COLUMNS_BY_TYPE.blog,
    policy: BULK_COLUMNS_BY_TYPE.policy,
    metaobject: BULK_COLUMNS_BY_TYPE.metaobject,
    image: BULK_COLUMNS_BY_TYPE.image,
  };
}

interface RecordedCall {
  query: string;
  variables: Record<string, unknown> | undefined;
}

/** Fake admin client: records every GraphQL call and answers by mutation name
 * with a success-shaped payload (overridable per test). */
function mockAdmin(overrides?: {
  respond?: (query: string, variables: Record<string, unknown> | undefined) => unknown | undefined;
}) {
  const calls: RecordedCall[] = [];
  const admin = {
    graphql: async (query: string, opts?: { variables?: Record<string, unknown> }) => {
      const variables = opts?.variables;
      calls.push({ query, variables });
      const overridden = overrides?.respond?.(query, variables);
      const data = overridden !== undefined ? overridden : defaultResponse(query, variables);
      return { json: async () => data } as unknown as Response;
    },
  };
  return { admin, calls };
}

function defaultResponse(query: string, variables: Record<string, unknown> | undefined): unknown {
  if (query.includes("productUpdate(")) {
    return { data: { productUpdate: { userErrors: [] } } };
  }
  if (query.includes("metafieldsSet(")) {
    // Echo every input back with a synthetic GID — the pipeline mirrors ONLY
    // echoed values into the DB.
    const inputs = (variables?.metafields ?? []) as {
      namespace: string;
      key: string;
      value: string;
      type: string;
    }[];
    return {
      data: {
        metafieldsSet: {
          metafields: inputs.map((m, i) => ({
            id: `gid://shopify/Metafield/${i + 1}`,
            namespace: m.namespace,
            key: m.key,
            value: m.value,
            type: m.type,
          })),
          userErrors: [],
        },
      },
    };
  }
  if (query.includes("metafieldsDelete(")) {
    const identifiers = (variables?.metafields ?? []) as {
      ownerId: string;
      namespace: string;
      key: string;
    }[];
    return { data: { metafieldsDelete: { deletedMetafields: identifiers, userErrors: [] } } };
  }
  if (query.includes("productOptionUpdate(")) {
    // Echo the option back (like Shopify) so the persist path's echo check
    // passes: the target option with its sent name and the changed value names.
    const opt = (variables?.option ?? {}) as { id: string; name?: string };
    const valueUpdates = (variables?.optionValuesToUpdate ?? []) as { id: string; name: string }[];
    return {
      data: {
        productOptionUpdate: {
          product: { options: [{ id: opt.id, name: opt.name ?? "Size", values: valueUpdates.map((v) => v.name) }] },
          userErrors: [],
        },
      },
    };
  }
  if (query.includes("productUpdateMedia(")) {
    // Echo the sent alt back (like Shopify) so the persist path's echo check passes.
    const media = (variables?.media ?? []) as { id: string; alt?: string }[];
    return {
      data: {
        productUpdateMedia: {
          media: media.map((m) => ({ alt: m.alt ?? null, mediaErrors: [] })),
          mediaUserErrors: [],
        },
      },
    };
  }
  if (query.includes("translationsRemove(")) {
    // Phase 4b invalidation — echo back every (key, locale) asked for.
    const keys = (variables?.translationKeys ?? []) as string[];
    const locales = (variables?.locales ?? []) as string[];
    const translations = locales.flatMap((locale) => keys.map((key) => ({ key, locale })));
    return { data: { translationsRemove: { translations, userErrors: [] } } };
  }
  throw new Error(`Unexpected query in test: ${query.slice(0, 120)}`);
}

function mockDb() {
  return {
    product: {
      findUnique: vi.fn(async () => ({ seoTitle: "old", seoDescription: "old" })),
      update: vi.fn(async () => ({})),
    },
    productMetafield: {
      // Shop-scoped mirror: looked up by id WITH its product's shop, then
      // created or updated (an upsert cannot filter by relation).
      findUnique: vi.fn(async (_args?: unknown): Promise<unknown> => null),
      create: vi.fn(async (_args?: unknown) => ({})),
      update: vi.fn(async (_args?: unknown) => ({})),
      deleteMany: vi.fn(async () => ({ count: 1 })),
      // A deleted metafield takes its translations with it — the apply path
      // looks the gid up to clear them.
      findFirst: vi.fn(async () => ({ id: "gid://shopify/Metafield/1" })),
      // A confirmed delete keeps ONE row as a cleared slot (value "") — the
      // rows of that namespace/key are read first.
      findMany: vi.fn(async (_args?: unknown) => [{ id: "gid://shopify/Metafield/1", value: "Wool" }]),
      updateMany: vi.fn(async (_args?: unknown) => ({ count: 1 })),
    },
    productOption: {
      findFirst: vi.fn(async (_args?: unknown) => ({
        id: "gid://shopify/ProductOption/1",
        productId: PRODUCT_ID,
        name: "Size",
        position: 1,
        values: JSON.stringify([
          { id: "gid://shopify/ProductOptionValue/1", name: "S" },
          { id: "gid://shopify/ProductOptionValue/2", name: "M" },
        ]),
        linkedMetafieldKey: null,
      })),
      update: vi.fn(async (_args: unknown) => ({})),
    },
    productImage: {
      findFirst: vi.fn(async (_args?: unknown) => ({
        id: "img-row-1",
        productId: PRODUCT_ID,
        mediaId: "gid://shopify/MediaImage/5",
        altText: "old alt",
      })),
      update: vi.fn(async (_args: unknown) => ({})),
    },
    collection: { findUnique: vi.fn(), update: vi.fn() },
    page: { update: vi.fn() },
    article: { update: vi.fn() },
    // Phase 4b: stale-foreign-translation invalidation reads existing foreign
    // rows and deletes the confirmed ones. Default: no foreign translations
    // exist ⇒ invalidation short-circuits before any Shopify call.
    contentTranslation: {
      findMany: vi.fn(async () => [] as { key: string; locale: string }[]),
      deleteMany: vi.fn(async (_args?: unknown) => ({ count: 1 })),
    },
    metaobjectTranslation: {
      findMany: vi.fn(async () => [] as { key: string; locale: string }[]),
      deleteMany: vi.fn(async (_args?: unknown) => ({ count: 1 })),
    },
    // The translation-change policy (Settings → Übersetzungen). Default: the
    // historic behaviour, so every existing test keeps purging.
    aISettings: {
      findUnique: vi.fn(async () => ({
        translationPurgeOnPrimaryChange: true,
        autoTranslateExternalChanges: false,
        subscriptionPlan: "max",
      })),
    },
  };
}

/** The MediaImage gid the productImage mock resolves to — the row id an
 * IMAGE row uses. */
const MEDIA_ID = "gid://shopify/MediaImage/5";

function entry(columnId: string, value: string): BulkDiffEntry {
  return { rowId: PRODUCT_ID, rowType: "product", locale: "", marketId: "", columnId, value };
}

const MATERIAL_SPEC: MetafieldColumnSpec = {
  namespace: "custom",
  key: "material",
  type: "single_line_text_field",
};
const LIST_SPEC: MetafieldColumnSpec = {
  namespace: "custom",
  key: "tags",
  type: "list.single_line_text_field",
};

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("applyBulkDiff — target-group order (Plan §4.4)", () => {
  it("persists base → metafields → options, in that order, in one row pass", async () => {
    const { admin, calls } = mockAdmin();
    const db = mockDb();
    const columnsByType = columnsFor([MATERIAL_SPEC]);

    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType },
      [
        // Deliberately shuffled — the ORDER of diff entries must not matter.
        entry(optionColumnId(1, "name"), "Größe"),
        entry(metafieldColumnId("custom", "material"), "Linen"),
        entry("field.title", "New title"),
      ],
    );

    expect(result.failures).toEqual([]);
    expect(result.saved).toBe(1);

    const order = calls.map((c) => {
      if (c.query.includes("productUpdate(")) return "productUpdate";
      if (c.query.includes("metafieldsSet(")) return "metafieldsSet";
      if (c.query.includes("productOptionUpdate(")) return "productOptionUpdate";
      if (c.query.includes("productUpdateMedia(")) return "productUpdateMedia";
      return "other";
    });
    expect(order).toEqual(["productUpdate", "metafieldsSet", "productOptionUpdate"]);
  });

  it("rejects an img.alt cell — the column is read-only, alt texts are edited on image rows", async () => {
    const { admin, calls } = mockAdmin();
    const db = mockDb();

    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]) },
      [entry(IMG_ALT_COLUMN_ID, "new alt")],
    );

    // Per CELL, and nothing written: a read-only column must never reach
    // Shopify or the DB, whichever entrance built the diff.
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].columnId).toBe(IMG_ALT_COLUMN_ID);
    expect(calls.some((c) => c.query.includes("productUpdateMedia("))).toBe(false);
    expect(db.productImage.update).not.toHaveBeenCalled();
  });

  it("mirrors the alt-text with altTextModifiedAt so the webhook-triggered resync preserves it (§4.3/§10.3)", async () => {
    const { admin } = mockAdmin();
    const db = mockDb();
    const before = Date.now();

    // The IMAGE row type is the live alt-text path (one row per picture); it
    // shares writeMediaAltText with what the product column used to do.
    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]) },
      [
        {
          rowId: MEDIA_ID,
          rowType: "image",
          locale: "",
          marketId: "",
          columnId: IMAGE_ROW_ALT_COLUMN_ID,
          value: "fresh alt",
        },
      ],
    );

    expect(result.failures).toEqual([]);
    expect(db.productImage.update).toHaveBeenCalledTimes(1);
    const args = db.productImage.update.mock.calls[0][0] as unknown as {
      data: { altText: string; altTextModifiedAt: Date };
    };
    expect(args.data.altText).toBe("fresh alt");
    expect(args.data.altTextModifiedAt).toBeInstanceOf(Date);
    expect(args.data.altTextModifiedAt.getTime()).toBeGreaterThanOrEqual(before);
  });
});

describe("applyBulkDiff — metafields (Plan §4.1/§4.4/§14)", () => {
  it("sends ALL dirty metafields of one product in one call, chunked at 25", async () => {
    const specs: MetafieldColumnSpec[] = [];
    const diff: BulkDiffEntry[] = [];
    for (let i = 0; i < METAFIELDS_SET_CHUNK + 1; i++) {
      specs.push({ namespace: "custom", key: `field${i}`, type: "single_line_text_field" });
      diff.push(entry(metafieldColumnId("custom", `field${i}`), `value ${i}`));
    }
    const { admin, calls } = mockAdmin();
    const db = mockDb();

    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor(specs) },
      diff,
    );

    expect(result.failures).toEqual([]);
    const setCalls = calls.filter((c) => c.query.includes("metafieldsSet("));
    expect(setCalls).toHaveLength(2);
    expect((setCalls[0].variables?.metafields as unknown[]).length).toBe(METAFIELDS_SET_CHUNK);
    expect((setCalls[1].variables?.metafields as unknown[]).length).toBe(1);
    // Upsert-form inputs: ownerId+namespace+key+type+value — type is
    // mandatory so an empty cell can CREATE the metafield (§14 no. 4).
    const first = (setCalls[0].variables?.metafields as Record<string, unknown>[])[0];
    expect(first).toMatchObject({
      ownerId: PRODUCT_ID,
      namespace: "custom",
      type: "single_line_text_field",
    });
    // Echoed values are mirrored into the DB.
    expect(db.productMetafield.create).toHaveBeenCalledTimes(METAFIELDS_SET_CHUNK + 1);
  });

  it("chunks metafieldsDelete at 25 like metafieldsSet (Finding 9)", async () => {
    const specs: MetafieldColumnSpec[] = [];
    const diff: BulkDiffEntry[] = [];
    for (let i = 0; i < METAFIELDS_SET_CHUNK + 1; i++) {
      specs.push({ namespace: "custom", key: `field${i}`, type: "single_line_text_field" });
      diff.push(entry(metafieldColumnId("custom", `field${i}`), "")); // "" = clear
    }
    const { admin, calls } = mockAdmin();
    const db = mockDb();

    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor(specs) },
      diff,
    );

    expect(result.failures).toEqual([]);
    const deleteCalls = calls.filter((c) => c.query.includes("metafieldsDelete("));
    expect(deleteCalls).toHaveLength(2);
    expect((deleteCalls[0].variables?.metafields as unknown[]).length).toBe(METAFIELDS_SET_CHUNK);
    expect((deleteCalls[1].variables?.metafields as unknown[]).length).toBe(1);
    // Every confirmed removal keeps its row as a cleared slot.
    expect(db.productMetafield.updateMany).toHaveBeenCalledTimes(METAFIELDS_SET_CHUNK + 1);
  });

  it("clears a metafield cell via metafieldsDelete, NEVER metafieldsSet with '' (§14 no. 4)", async () => {
    const { admin, calls } = mockAdmin();
    const db = mockDb();

    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([MATERIAL_SPEC]) },
      [entry(metafieldColumnId("custom", "material"), "")],
    );

    expect(result.failures).toEqual([]);
    expect(calls.some((c) => c.query.includes("metafieldsSet("))).toBe(false);
    const deleteCalls = calls.filter((c) => c.query.includes("metafieldsDelete("));
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0].variables?.metafields).toEqual([
      { ownerId: PRODUCT_ID, namespace: "custom", key: "material" },
    ]);
    // Only after Shopify confirmed the delete (echo check) is the local row
    // turned into a cleared slot (kept, value ""), and its translations go.
    expect(db.productMetafield.findMany).toHaveBeenCalledWith({
      where: { productId: PRODUCT_ID, product: { shop: SHOP }, namespace: "custom", key: "material" },
      select: { id: true, value: true },
    });
    expect(db.productMetafield.updateMany).toHaveBeenCalledWith({
      where: { id: "gid://shopify/Metafield/1", product: { shop: SHOP } },
      data: { value: "" },
    });
    expect(db.productMetafield.deleteMany).not.toHaveBeenCalled();
    expect(db.contentTranslation.deleteMany).toHaveBeenCalledWith({
      where: { shop: SHOP, resourceId: { in: ["gid://shopify/Metafield/1"] }, resourceType: "Metafield" },
    });
  });

  it("a confirmed set drops a CLEARED SLOT of the same namespace/key (never the echoed row)", async () => {
    const { admin } = mockAdmin();
    const db = mockDb();

    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([MATERIAL_SPEC]) },
      [entry(metafieldColumnId("custom", "material"), "Linen")],
    );

    expect(result.failures).toEqual([]);
    expect(db.productMetafield.deleteMany).toHaveBeenCalledWith({
      where: {
        productId: PRODUCT_ID,
        product: { shop: SHOP },
        namespace: "custom",
        key: "material",
        value: "",
        id: { not: "gid://shopify/Metafield/1" },
      },
    });
  });

  it("does NOT delete the local row when Shopify does not echo the removal (CLAUDE.md invariant)", async () => {
    const { admin } = mockAdmin({
      respond: (query) =>
        query.includes("metafieldsDelete(")
          ? { data: { metafieldsDelete: { deletedMetafields: [], userErrors: [] } } }
          : undefined,
    });
    const db = mockDb();

    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([MATERIAL_SPEC]) },
      [entry(metafieldColumnId("custom", "material"), "")],
    );

    expect(db.productMetafield.deleteMany).not.toHaveBeenCalled();
    expect(db.productMetafield.updateMany).not.toHaveBeenCalled();
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].columnId).toBe(metafieldColumnId("custom", "material"));
  });

  it("parses list metafields back to a JSON array and rejects empty values without calling Shopify", async () => {
    const { admin, calls } = mockAdmin();
    const db = mockDb();
    const columnsByType = columnsFor([LIST_SPEC]);

    const ok = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType },
      [entry(metafieldColumnId("custom", "tags"), "Red | Blue | Green")],
    );
    expect(ok.failures).toEqual([]);
    const setCall = calls.find((c) => c.query.includes("metafieldsSet("));
    const input = (setCall?.variables?.metafields as { value: string }[])[0];
    expect(input.value).toBe(JSON.stringify(["Red", "Blue", "Green"]));

    calls.length = 0;
    const bad = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType },
      [entry(metafieldColumnId("custom", "tags"), "Red | | Green")],
    );
    expect(bad.saved).toBe(0);
    expect(bad.failures).toHaveLength(1);
    expect(bad.failures[0].columnId).toBe(metafieldColumnId("custom", "tags"));
    expect(calls.some((c) => c.query.includes("metafieldsSet("))).toBe(false);
  });
});

describe("applyBulkDiff — cell-granular partial failures (Plan §4.4/§12)", () => {
  it("lands a metafieldsSet userError on the RIGHT cell while the base fields still save", async () => {
    const specs: MetafieldColumnSpec[] = [
      MATERIAL_SPEC,
      { namespace: "custom", key: "care", type: "single_line_text_field" },
    ];
    const { admin } = mockAdmin({
      respond: (query) =>
        query.includes("metafieldsSet(")
          ? {
              data: {
                metafieldsSet: {
                  metafields: null,
                  // Shopify's field path is an ARRAY of segments (§14 no. 1).
                  userErrors: [{ field: ["metafields", "1", "value"], message: "Value is invalid" }],
                },
              },
            }
          : undefined,
    });
    const db = mockDb();

    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor(specs) },
      [
        entry("field.title", "Still fine"),
        entry(metafieldColumnId("custom", "material"), "Linen"),
        entry(metafieldColumnId("custom", "care"), "bad value"),
      ],
    );

    // Base productUpdate succeeded and was mirrored.
    expect(db.product.update).toHaveBeenCalled();
    // The row is not "saved" (it has failures), but only the metafield cells
    // carry them — the named index gets the real message, the sibling gets
    // the atomicity explanation (metafieldsSet is atomic per call).
    expect(result.saved).toBe(0);
    const byColumn = new Map(result.failures.map((f) => [f.columnId, f.message]));
    expect(byColumn.get(metafieldColumnId("custom", "care"))).toBe("Value is invalid");
    expect(byColumn.has(metafieldColumnId("custom", "material"))).toBe(true);
    expect(byColumn.has("field.title")).toBe(false);
    // No DB mirror for the failed (atomic) chunk.
    expect(db.productMetafield.create).not.toHaveBeenCalled();
    expect(db.productMetafield.update).not.toHaveBeenCalled();
  });

  it("fails an option values-count mismatch as a cell error without calling Shopify (§4.2)", async () => {
    const { admin, calls } = mockAdmin();
    const db = mockDb();

    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]) },
      // Option 1 has two values (S, M) — three provided.
      [entry(optionColumnId(1, "values"), "S | M | L")],
    );

    expect(result.saved).toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].columnId).toBe(optionColumnId(1, "values"));
    expect(result.failures[0].message).toContain("2 value(s)");
    expect(calls.some((c) => c.query.includes("productOptionUpdate("))).toBe(false);
  });

  it("rejects edits on a metaobject-linked option entirely — name included (§14 no. 5)", async () => {
    const { admin, calls } = mockAdmin();
    const db = mockDb();
    db.productOption.findFirst.mockResolvedValue({
      id: "gid://shopify/ProductOption/2",
      productId: PRODUCT_ID,
      name: "Color",
      position: 1,
      values: JSON.stringify([{ id: "gid://shopify/ProductOptionValue/9", name: "Red" }]),
      linkedMetafieldKey: "color",
    } as never);

    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]) },
      [entry(optionColumnId(1, "name"), "Colour"), entry(optionColumnId(1, "values"), "Crimson")],
    );

    expect(result.saved).toBe(0);
    expect(result.failures.map((f) => f.columnId).sort()).toEqual([
      optionColumnId(1, "name"),
      optionColumnId(1, "values"),
    ]);
    expect(calls.some((c) => c.query.includes("productOptionUpdate("))).toBe(false);
  });

  it("maps renamed option values positionally onto their GIDs and mirrors the DB row", async () => {
    const { admin, calls } = mockAdmin();
    const db = mockDb();

    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]) },
      [entry(optionColumnId(1, "values"), "Small | M")],
    );

    expect(result.failures).toEqual([]);
    const call = calls.find((c) => c.query.includes("productOptionUpdate("));
    // Only the CHANGED value is sent (S → Small; M unchanged).
    expect(call?.variables?.optionValuesToUpdate).toEqual([
      { id: "gid://shopify/ProductOptionValue/1", name: "Small" },
    ]);
    expect(db.productOption.update).toHaveBeenCalledTimes(1);
    const mirrored = db.productOption.update.mock.calls[0][0] as unknown as { data: { values: string } };
    expect(JSON.parse(mirrored.data.values)).toEqual([
      { id: "gid://shopify/ProductOptionValue/1", name: "Small" },
      { id: "gid://shopify/ProductOptionValue/2", name: "M" },
    ]);
  });

  it("fails the option update and skips the DB mirror when Shopify does not echo it back (silent no-op guard)", async () => {
    // userErrors:[] but the product echoes no matching option → the accepted
    // call stored nothing. Must surface as a cell error, never mirror to DB.
    const { admin } = mockAdmin({
      respond: (query) =>
        query.includes("productOptionUpdate(")
          ? { data: { productOptionUpdate: { product: { options: [] }, userErrors: [] } } }
          : undefined,
    });
    const db = mockDb();

    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]) },
      [entry(optionColumnId(1, "values"), "Small | M")],
    );

    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].columnId).toBe(optionColumnId(1, "values"));
    expect(db.productOption.update).not.toHaveBeenCalled();
  });

  it("fails img.alt as a cell error when the cached image has no mediaId (§4.3)", async () => {
    const { admin, calls } = mockAdmin();
    const db = mockDb();
    db.productImage.findFirst.mockResolvedValue({
      id: "img-row-1",
      productId: PRODUCT_ID,
      mediaId: null,
      altText: "x",
    } as never);

    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]) },
      [entry(IMG_ALT_COLUMN_ID, "new alt")],
    );

    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].columnId).toBe(IMG_ALT_COLUMN_ID);
    expect(calls.some((c) => c.query.includes("productUpdateMedia("))).toBe(false);
  });

  it("fails img.alt and skips the DB mirror when Shopify echoes back the unchanged alt (silent no-op guard)", async () => {
    // Accepted call, no mediaErrors, but the echoed alt is still the OLD value
    // → Shopify stored nothing. Must not mirror "new alt" into the DB.
    const { admin } = mockAdmin({
      respond: (query) =>
        query.includes("productUpdateMedia(")
          ? { data: { productUpdateMedia: { media: [{ alt: "old alt", mediaErrors: [] }], mediaUserErrors: [] } } }
          : undefined,
    });
    const db = mockDb();

    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]) },
      [entry(IMG_ALT_COLUMN_ID, "new alt")],
    );

    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].columnId).toBe(IMG_ALT_COLUMN_ID);
    expect(db.productImage.update).not.toHaveBeenCalled();
  });

  // The untouched SEO half is read LIVE from Shopify (one batched `nodes` query per run), never taken
  // from the local cache, and never sent as "".
  const liveSeo = (nodes: unknown) => (query: string) =>
    query.includes("bulkEditorLiveSeo") ? { data: { nodes } } : undefined;

  it("product: the live read FAILS -> the SEO cell is refused (worded code), no seo input is sent, the row's other cell still saves", async () => {
    const { admin, calls } = mockAdmin({
      respond: (q) => { if (q.includes("bulkEditorLiveSeo")) throw new Error("throttled"); return undefined; },
    });
    const db = mockDb();

    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]) },
      [entry("field.seoTitle", "New SEO title"), entry("field.title", "Still saves")],
    );

    const seoFailure = result.failures.find((f) => f.columnId === "field.seoTitle");
    expect(seoFailure?.message).toBe("seoOtherHalfUnreadable");
    const updateCalls = calls.filter((c) => c.query.includes("productUpdate("));
    expect(updateCalls).toHaveLength(1);
    const input = updateCalls[0].variables?.input as Record<string, unknown>;
    expect(input.seo).toBeUndefined();
    expect(input.title).toBe("Still saves");
    expect(result.failures.some((f) => f.columnId === "field.title")).toBe(false);
  });

  it("product: the other half is the LIVE value (not the cache's), read once per run in ONE query", async () => {
    const { admin, calls } = mockAdmin({
      respond: liveSeo([{ id: "gid://shopify/Product/1", seo: { title: "T-live", description: "D-live" } }]),
    });
    const db = mockDb(); // the cache says "old"/"old": it must not be used

    await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]) },
      [entry("field.seoTitle", "New SEO title")],
    );

    expect(calls.filter((c) => c.query.includes("bulkEditorLiveSeo"))).toHaveLength(1);
    const input = calls.find((c) => c.query.includes("productUpdate("))!.variables?.input as { seo: Record<string, unknown> };
    expect(input.seo).toEqual({ title: "New SEO title", description: "D-live" });
  });

  it("product: a half that is EMPTY in Shopify is omitted, never sent as an empty string", async () => {
    const { admin, calls } = mockAdmin({
      respond: liveSeo([{ id: "gid://shopify/Product/1", seo: { title: null, description: null } }]),
    });
    await applyBulkDiff(
      { db: mockDb() as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]) },
      [entry("field.seoTitle", "New SEO title")],
    );
    const input = calls.find((c) => c.query.includes("productUpdate("))!.variables?.input as { seo: Record<string, unknown> };
    expect(JSON.stringify(input.seo)).toBe('{"title":"New SEO title"}');
  });

  it('product: an EMPTY STRING half from Shopify is omitted too, not only null', async () => {
    const { admin, calls } = mockAdmin({
      respond: liveSeo([{ id: "gid://shopify/Product/1", seo: { title: "", description: "" } }]),
    });
    await applyBulkDiff(
      { db: mockDb() as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]) },
      [entry("field.seoTitle", "New SEO title")],
    );
    const input = calls.find((c) => c.query.includes("productUpdate("))!.variables?.input as { seo: Record<string, unknown> };
    expect(JSON.stringify(input.seo)).toBe('{"title":"New SEO title"}');
  });

  it("collection: the live read fails -> a CELL failure, NOT A SINGLE collectionUpdate, nothing half-written", async () => {
    const { admin, calls } = mockAdmin({
      respond: (q) => { if (q.includes("bulkEditorLiveSeo")) throw new Error("throttled"); return undefined; },
    });
    const db = mockDb();

    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]) },
      [
        {
          rowId: "gid://shopify/Collection/3",
          rowType: "collection",
          locale: "",
          marketId: "",
          columnId: "field.seoDescription",
          value: "Only one half",
        },
      ],
    );

    expect(result.saved).toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatchObject({ columnId: "field.seoDescription", message: "seoOtherHalfUnreadable" });
    expect(calls.filter((c) => c.query.includes("collectionUpdate"))).toHaveLength(0);
  });

  it("collection: the other half is the live value", async () => {
    const { admin, calls } = mockAdmin({
      respond: (q) =>
        q.includes("bulkEditorLiveSeo")
          ? { data: { nodes: [{ id: "gid://shopify/Collection/3", seo: { title: "T-live", description: null } }] } }
          : q.includes("collectionUpdate")
            ? { data: { collectionUpdate: { collection: { id: "gid://shopify/Collection/3", handle: "h" }, userErrors: [] } } }
            : undefined,
    });
    await applyBulkDiff(
      { db: mockDb() as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]) },
      [{ rowId: "gid://shopify/Collection/3", rowType: "collection", locale: "", marketId: "", columnId: "field.seoDescription", value: "D-new" }],
    );
    const input = calls.find((c) => c.query.includes("collectionUpdate"))!.variables?.input as { seo: Record<string, unknown> };
    expect(input.seo).toEqual({ title: "T-live", description: "D-new" });
  });

  it("keeps single-mutation rows on row-level failures (no columnId)", async () => {
    const { admin } = mockAdmin();
    const db = mockDb();
    db.page.update.mockResolvedValue({} as never);

    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]) },
      [
        {
          rowId: "gid://shopify/Page/7",
          rowType: "page",
          locale: "",
          marketId: "",
          columnId: "field.title",
          value: "   ",
        },
      ],
    );

    expect(result.saved).toBe(0);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].columnId).toBeUndefined();
    expect(result.failures[0].message).toBe("Title cannot be empty.");
  });
});

describe("applyBulkDiff — stale-foreign-translation invalidation (Phase 4b)", () => {
  it("removes the changed primary field's foreign translations (Shopify + DB) on save", async () => {
    const { admin, calls } = mockAdmin();
    const db = mockDb();
    // One existing German title translation → must be invalidated.
    db.contentTranslation.findMany.mockResolvedValue([{ key: "title", locale: "de" }] as never);

    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]), foreignLocales: ["de"] },
      [entry("field.title", "New title")],
    );

    expect(result.failures).toEqual([]);
    // Shopify removal issued for the title key in de.
    const remove = calls.find((c) => c.query.includes("translationsRemove("));
    expect(remove).toBeDefined();
    expect(remove?.variables?.translationKeys).toEqual(["title"]);
    expect(remove?.variables?.locales).toEqual(["de"]);
    // Local row deleted only after the echo confirmed it.
    expect(db.contentTranslation.deleteMany).toHaveBeenCalledTimes(1);
    const del = db.contentTranslation.deleteMany.mock.calls[0][0] as unknown as { where: Record<string, unknown> };
    expect(del.where).toMatchObject({ resourceId: PRODUCT_ID, locale: "de", marketId: "" });
  });

  it("does NOT delete the local row when Shopify does not confirm the removal", async () => {
    const { admin } = mockAdmin({
      respond: (query) =>
        query.includes("translationsRemove(")
          ? { data: { translationsRemove: { translations: [], userErrors: [] } } } // no echo
          : undefined,
    });
    const db = mockDb();
    db.contentTranslation.findMany.mockResolvedValue([{ key: "title", locale: "de" }] as never);

    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]), foreignLocales: ["de"] },
      [entry("field.title", "New title")],
    );

    expect(result.failures).toEqual([]); // primary save still succeeded
    expect(db.contentTranslation.deleteMany).not.toHaveBeenCalled();
  });

  it("M6: removes in EVERY foreign locale even when the local mirror holds no row", async () => {
    const { admin, calls } = mockAdmin();
    const db = mockDb(); // contentTranslation.findMany -> [] : an admin-written translation has no mirror row

    const result = await applyBulkDiff(
      {
        db: db as never,
        shop: SHOP,
        admin: admin as never,
        columnsByType: columnsFor([]),
        foreignLocales: ["de", "fr", "it"],
      },
      [entry("field.title", "New title")],
    );

    expect(result.failures).toEqual([]);
    const removes = calls.filter((c) => c.query.includes("translationsRemove("));
    expect(removes).toHaveLength(1); // ONE call carries every locale
    expect(removes[0].variables?.locales).toEqual(["de", "fr", "it"]);
    expect(removes[0].variables?.translationKeys).toEqual(["title"]);
  });

  it("M6: a locale that held nothing echoes nothing and is not a failure", async () => {
    const { admin } = mockAdmin({
      respond: (query) =>
        query.includes("translationsRemove(")
          ? { data: { translationsRemove: { translations: [{ key: "title", locale: "de" }], userErrors: [] } } }
          : undefined,
    });
    const db = mockDb();

    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]), foreignLocales: ["de", "fr"] },
      [entry("field.title", "New title")],
    );

    expect(result.failures).toEqual([]);
    const del = db.contentTranslation.deleteMany.mock.calls.map(
      (c) => (c[0] as unknown as { where: { locale: string } }).where.locale,
    );
    expect(del).toEqual(["de"]); // only the echoed locale loses its local row
  });

  it("M6: a userError that NAMES a key sends exactly ONE second call with the other keys", async () => {
    const { admin, calls } = mockAdmin({
      respond: (query, variables) => {
        if (!query.includes("translationsRemove(")) return undefined;
        const keys = (variables?.translationKeys ?? []) as string[];
        if (keys.length > 1) {
          return {
            data: { translationsRemove: { translations: [], userErrors: [{ field: ["translationKeys", "0"], message: "bad key" }] } },
          };
        }
        return undefined; // the second call: the default echo
      },
    });
    const db = mockDb();

    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]), foreignLocales: ["de"] },
      [entry("field.title", "New title"), entry("field.descriptionHtml", "<p>x</p>")],
    );

    expect(result.failures).toEqual([]);
    const removes = calls.filter((c) => c.query.includes("translationsRemove("));
    expect(removes.map((c) => c.variables?.translationKeys)).toEqual([["title", "body_html"], ["body_html"]]);
    const deleted = db.contentTranslation.deleteMany.mock.calls.flatMap(
      (c) => (c[0] as unknown as { where: { key: { in: string[] } } }).where.key.in,
    );
    expect(deleted).toEqual(["body_html"]); // the named key stays: nothing confirmed it
  });

  it("M6: a userError that names no key (a locale, say) is only logged, nothing is re-sent", async () => {
    const { admin, calls } = mockAdmin({
      respond: (query) =>
        query.includes("translationsRemove(")
          ? { data: { translationsRemove: { translations: [], userErrors: [{ field: ["locales"], message: "bad locale" }] } } }
          : undefined,
    });
    const db = mockDb();
    await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]), foreignLocales: ["de"] },
      [entry("field.title", "New title"), entry("field.descriptionHtml", "<p>x</p>")],
    );
    expect(calls.filter((c) => c.query.includes("translationsRemove("))).toHaveLength(1);
  });

  it("M9: a failing cache mirror after a confirmed Shopify write still runs the invalidation", async () => {
    const { admin, calls } = mockAdmin();
    const db = mockDb();
    db.product.update.mockRejectedValue(new Error("P2025 row recreated by sync"));

    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]), foreignLocales: ["de"] },
      [entry("field.title", "New title")],
    );

    // The mirror failure is still reported as the cell's failure...
    expect(result.failures.length).toBeGreaterThan(0);
    // ...but the stale foreign translations of the confirmed write are removed.
    expect(calls.some((c) => c.query.includes("translationsRemove("))).toBe(true);
  });

  it("M9: a failing image-alt cache mirror still invalidates the alt translations", async () => {
    const { admin, calls } = mockAdmin();
    const db = mockDb();
    db.productImage.update.mockRejectedValue(new Error("P2025"));

    await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]), foreignLocales: ["de"] },
      [
        {
          rowId: MEDIA_ID,
          rowType: "image",
          locale: "",
          marketId: "",
          columnId: IMAGE_ROW_ALT_COLUMN_ID,
          value: "New alt",
        },
      ],
    );

    const removes = calls.filter((c) => c.query.includes("translationsRemove("));
    expect(removes.length).toBeGreaterThan(0);
    expect(removes[0].variables?.translationKeys).toEqual(["alt"]);
  });

  it("makes no invalidation query when no foreign locales are configured", async () => {
    const { admin, calls } = mockAdmin();
    const db = mockDb();

    await applyBulkDiff(
      // foreignLocales omitted → invalidation is a no-op.
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]) },
      [entry("field.title", "New title")],
    );

    expect(db.contentTranslation.findMany).not.toHaveBeenCalled();
    expect(calls.some((c) => c.query.includes("translationsRemove("))).toBe(false);
  });
});

/**
 * Product-status gate (PRODUCT_STATUSES in apply.server.ts).
 *
 * UNLISTED is a settable ProductStatus from API 2025-10 on (it appears in the
 * `ProductInput` that `productUpdate` takes), so the gate must let it through
 * — while still rejecting anything that is not a real status, per CELL rather
 * than failing the whole row.
 *
 * Scope note: these tests pin the SERVER gate only. BulkCell.tsx's option list
 * has to match it, but that is a JSX literal in a component the repo has no
 * test setup for, so nothing here fails if the two drift — the pairing is held
 * by the comments on both sides, not by a test. Do not read the cases below as
 * that guarantee.
 */
describe("applyBulkDiff — product status gate", () => {
  const sentStatus = (calls: RecordedCall[]): unknown => {
    const call = calls.find((c) => c.query.includes("productUpdate("));
    return (call?.variables?.input as { status?: unknown } | undefined)?.status;
  };

  for (const status of ["ACTIVE", "DRAFT", "UNLISTED", "ARCHIVED"]) {
    it(`passes ${status} through to productUpdate`, async () => {
      const { admin, calls } = mockAdmin();
      const db = mockDb();

      const result = await applyBulkDiff(
        { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]) },
        [entry("field.status", status)],
      );

      expect(result.failures).toEqual([]);
      expect(result.saved).toBe(1);
      expect(sentStatus(calls)).toBe(status);
    });
  }

  it("normalizes case and surrounding whitespace before gating", async () => {
    const { admin, calls } = mockAdmin();
    const db = mockDb();

    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]) },
      [entry("field.status", "  unlisted  ")],
    );

    expect(result.failures).toEqual([]);
    expect(sentStatus(calls)).toBe("UNLISTED");
  });

  it("rejects an unknown status as a per-cell failure and never sends it", async () => {
    const { admin, calls } = mockAdmin();
    const db = mockDb();

    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]) },
      [entry("field.status", "HIDDEN")],
    );

    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].columnId).toBe("field.status");
    expect(result.failures[0].message).toContain("UNLISTED");
    expect(calls.some((c) => c.query.includes("productUpdate("))).toBe(false);
  });

  it("drops only the bad status cell and still saves the other fields in the row", async () => {
    const { admin, calls } = mockAdmin();
    const db = mockDb();

    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]) },
      [entry("field.status", "NOPE"), entry("field.title", "New title")],
    );

    expect(result.failures.map((f) => f.columnId)).toEqual(["field.status"]);
    const input = calls.find((c) => c.query.includes("productUpdate("))?.variables?.input as {
      title?: string;
      status?: unknown;
    };
    expect(input.title).toBe("New title");
    expect(input.status).toBeUndefined();
  });
});

/**
 * Schema-level GraphQL errors must fail the cell, not pass silently.
 *
 * `ShopifyApiGateway.graphql` logs non-throttle GraphQL errors and still
 * resolves `{ ok: true }`, and a bad enum/variable never populates
 * `userErrors` — it comes back as a top-level `errors` array with `data: null`.
 * Before `persistProductBase` checked that, such a response looked like a
 * success: the local cache was written with a value Shopify never stored and
 * the foreign-translation invalidation deleted translations for a primary
 * change that never landed (the CLAUDE.md false-success pattern). This is
 * reachable via `status` — the one base field whose value can be invalid at the
 * schema level, e.g. UNLISTED against a pre-2025-10 SHOPIFY_API_VERSION.
 */
describe("applyBulkDiff — top-level GraphQL errors on productUpdate", () => {
  const schemaError = {
    respond: (query: string) =>
      query.includes("productUpdate(")
        ? {
            errors: [
              { message: "Variable $input of type ProductInput! was provided invalid value for status" },
            ],
            data: null,
          }
        : undefined,
  };

  it("reports a cell failure instead of a silent success", async () => {
    const { admin } = mockAdmin(schemaError);
    const db = mockDb();

    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]) },
      [entry("field.status", "UNLISTED")],
    );

    expect(result.failures.length).toBeGreaterThan(0);
    expect(result.failures[0].message).toContain("invalid value");
    expect(result.saved).toBe(0);
  });

  it("does NOT write the local cache when Shopify stored nothing", async () => {
    const { admin } = mockAdmin(schemaError);
    const db = mockDb();

    await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]) },
      [entry("field.status", "UNLISTED"), entry("field.title", "New title")],
    );

    expect(db.product.update).not.toHaveBeenCalled();
  });

  it("does NOT invalidate foreign translations for a primary change that never landed", async () => {
    const { admin, calls } = mockAdmin(schemaError);
    const db = mockDb();
    db.contentTranslation.findMany.mockResolvedValue([{ key: "title", locale: "de" }] as never);

    await applyBulkDiff(
      {
        db: db as never,
        shop: SHOP,
        admin: admin as never,
        columnsByType: columnsFor([]),
        foreignLocales: ["de"],
      },
      [entry("field.title", "New title")],
    );

    expect(db.contentTranslation.deleteMany).not.toHaveBeenCalled();
    expect(calls.some((c) => c.query.includes("translationsRemove("))).toBe(false);
  });

  it("with auto-translate on, a ROW's own field is left to the re-translation…", async () => {
    // Product rows are reconciled by the products/update webhook, so deleting
    // the translation would only throw away what the re-translation refreshes.
    const { admin, calls } = mockAdmin();
    const db = mockDb();
    db.aISettings.findUnique.mockResolvedValue({
      translationPurgeOnPrimaryChange: true,
      autoTranslateExternalChanges: true,
      subscriptionPlan: "max",
    } as never);
    db.contentTranslation.findMany.mockResolvedValue([{ key: "title", locale: "de" }] as never);

    await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]), foreignLocales: ["de"] },
      [entry("field.title", "New title")],
    );

    expect(calls.some((c) => c.query.includes("translationsRemove("))).toBe(false);
    expect(db.contentTranslation.deleteMany).not.toHaveBeenCalled();
  });

  it("…while a METAFIELD with no known primary locale is still purged", async () => {
    // Sub-resources ride on their own Shopify resource, which the sync's
    // reconciliation never looks at. The bulk editor repairs them itself now
    // (retranslate.server.ts, covered in bulk-editor.retranslate.test.ts) —
    // but the generic value prompt has to be told the SOURCE language, and
    // this context passes no `primaryLocale`. Without one there is nothing to
    // translate from, so the deletion has to stand: suppressing it as well
    // would leave a translation of text that no longer exists live for good.
    const { admin, calls } = mockAdmin();
    const db = mockDb();
    db.aISettings.findUnique.mockResolvedValue({
      translationPurgeOnPrimaryChange: true,
      autoTranslateExternalChanges: true,
      subscriptionPlan: "max",
    } as never);
    db.contentTranslation.findMany.mockResolvedValue([{ key: "value", locale: "de" }] as never);

    await applyBulkDiff(
      {
        db: db as never,
        shop: SHOP,
        admin: admin as never,
        columnsByType: columnsFor([MATERIAL_SPEC]),
        foreignLocales: ["de"],
      },
      [entry("mf.custom.material", "Eiche")],
    );

    const remove = calls.find((c) => c.query.includes("translationsRemove("));
    expect(remove?.variables?.translationKeys).toEqual(["value"]);
    expect(db.contentTranslation.deleteMany).toHaveBeenCalled();
  });

  it("still fails the cell when the payload is missing entirely", async () => {
    const { admin } = mockAdmin({
      respond: (query: string) => (query.includes("productUpdate(") ? { data: {} } : undefined),
    });
    const db = mockDb();

    const result = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor([]) },
      [entry("field.title", "New title")],
    );

    expect(result.failures.length).toBeGreaterThan(0);
    expect(db.product.update).not.toHaveBeenCalled();
  });
});

describe("applyBulkDiff — cache writes keyed by client-diff ids are shop-scoped", () => {
  const spec: MetafieldColumnSpec[] = [{ namespace: "custom", key: "material", type: "single_line_text_field" }];

  it("updates an existing metafield row of THIS shop, never one of another shop", async () => {
    const { admin } = mockAdmin();
    const db = mockDb();
    db.productMetafield.findUnique.mockResolvedValueOnce({ id: "x", product: { shop: SHOP } });
    const ok = await applyBulkDiff(
      { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor(spec) },
      [entry(metafieldColumnId("custom", "material"), "Linen")],
    );
    expect(ok.failures).toEqual([]);
    expect(db.productMetafield.update).toHaveBeenCalledTimes(1);
    expect(db.productMetafield.create).not.toHaveBeenCalled();

    const db2 = mockDb();
    db2.productMetafield.findUnique.mockResolvedValueOnce({ id: "x", product: { shop: "other.myshopify.com" } });
    const refused = await applyBulkDiff(
      { db: db2 as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor(spec) },
      [entry(metafieldColumnId("custom", "material"), "Linen")],
    );
    expect(refused.failures.map((f) => f.columnId)).toEqual([metafieldColumnId("custom", "material")]);
    expect(db2.productMetafield.update).not.toHaveBeenCalled();
    expect(db2.productMetafield.create).not.toHaveBeenCalled();
  });

  it("scopes the metafield delete mirror and the option lookup by shop", async () => {
    const where = (fn: { mock: { calls: unknown[][] } }) =>
      fn.mock.calls.map((c) => (c[0] as { where: Record<string, unknown> }).where);
    const run = async (diff: BulkDiffEntry[], specs: MetafieldColumnSpec[] = []) => {
      const { admin } = mockAdmin();
      const db = mockDb();
      await applyBulkDiff(
        { db: db as never, shop: SHOP, admin: admin as never, columnsByType: columnsFor(specs) },
        diff,
      );
      return db;
    };

    const mf = await run([entry(metafieldColumnId("custom", "material"), "")], spec);
    expect(where(mf.productMetafield.findMany)).toEqual([expect.objectContaining({ product: { shop: SHOP } })]);
    expect(where(mf.productMetafield.updateMany)).toEqual([expect.objectContaining({ product: { shop: SHOP } })]);

    const opt = await run([entry(optionColumnId(1, "values"), "Small | M")]);
    expect(where(opt.productOption.findFirst)).toEqual([expect.objectContaining({ product: { shop: SHOP } })]);
  });
});
