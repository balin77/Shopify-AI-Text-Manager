import { describe, it, expect } from "vitest";
import {
  computeDiff,
  groupDiffByRow,
  makeEditKey,
  parseEditKey,
  parseSortParam,
  serializeSortParam,
  isValidBulkDiffEntry,
  buildColumnsForType,
  resolveCellValue,
  formatListMetafieldValue,
  parseListMetafieldInput,
  listValueContainsSeparator,
  filterSetForType,
  filterIdsForType,
  metafieldColumnId,
  optionColumnId,
  richTextPreview,
  BULK_COLUMNS_BY_TYPE,
  BULK_ROW_TYPES,
  BULK_ROW_TYPE_TO_AI_CONTENT_TYPE,
  FEATURED_IMAGE_ALT_COLUMN_ID,
  isFeaturedImageAltColumn,
  columnAllowedForType,
  estimateCalls,
  aiFieldKey,
  isListShapedColumn,
  columnCanHaveCellActions,
  METAFIELD_TYPE_LIST_SINGLE_LINE,
  METAFIELD_TYPE_SINGLE_LINE,
  buildMetafieldColumn,
  IMG_ALT_COLUMN_ID,
  type BulkRow,
  type BulkRowType,
  type ColumnDescriptor,
  type ProductColumnCaps,
} from "~/services/bulk-editor/columns.shared";

/**
 * Locks the diff-only save-all contract (docs/plans/PLAN_BULK_EDITOR.md
 * §1.2/§3.2), migrated from tests/unit/seo-bulk-meta.service.test.ts: only
 * cells whose value actually changed are ever submitted, a deliberate clear
 * (typing nothing) still counts as a real change, and whitespace-only edits
 * don't. New with Phase 1: the four-segment `|` edit key carrying
 * locale/marketId, and the translatable gate for foreign-locale edits.
 */

const rows: BulkRow[] = [
  {
    id: "gid://shopify/Product/1",
    type: "product",
    title: "Blue Shoes",
    seoTitle: "Blue Shoes | Shop",
    seoDescription: "Comfortable running shoes.",
    handle: "blue-shoes",
    status: "ACTIVE",
  },
  {
    id: "gid://shopify/Collection/2",
    type: "collection",
    title: "Summer Sale",
    seoTitle: "",
    seoDescription: "",
    handle: "summer-sale",
  },
];

// All columns of the row's type — what the route passes (visible AND hidden
// columns, so edits in a since-hidden column still save).
const productColumns = BULK_COLUMNS_BY_TYPE.product;
const allColumns = [...new Set(BULK_ROW_TYPES.flatMap((t) => BULK_COLUMNS_BY_TYPE[t]))];

/** Primary-locale edit key (locale "", marketId "") — the Phase-1 shape. */
const key = (id: string, columnId: string) => makeEditKey(id, "", "", columnId);

describe("computeDiff", () => {
  it("returns nothing when there are no edits", () => {
    expect(computeDiff(rows, allColumns, {})).toEqual([]);
  });

  it("ignores an edit that matches the original value exactly", () => {
    const edits = { [key("gid://shopify/Product/1", "field.title")]: "Blue Shoes" };
    expect(computeDiff(rows, allColumns, edits)).toEqual([]);
  });

  it("ignores a whitespace-only change (trims both sides before comparing)", () => {
    const edits = { [key("gid://shopify/Product/1", "field.title")]: "  Blue Shoes  " };
    expect(computeDiff(rows, allColumns, edits)).toEqual([]);
  });

  it("reports a real single-cell change", () => {
    const edits = { [key("gid://shopify/Product/1", "field.seoTitle")]: "New SEO Title" };
    expect(computeDiff(rows, allColumns, edits)).toEqual([
      {
        rowId: "gid://shopify/Product/1",
        rowType: "product",
        locale: "",
        marketId: "",
        columnId: "field.seoTitle",
        value: "New SEO Title",
      },
    ]);
  });

  it("treats a deliberate clear (empty string) as a real, save-worthy change", () => {
    const edits = { [key("gid://shopify/Product/1", "field.seoDescription")]: "" };
    expect(computeDiff(rows, allColumns, edits)).toEqual([
      {
        rowId: "gid://shopify/Product/1",
        rowType: "product",
        locale: "",
        marketId: "",
        columnId: "field.seoDescription",
        value: "",
      },
    ]);
  });

  it("does not flag a cell that was already empty and stays empty", () => {
    const edits = { [key("gid://shopify/Collection/2", "field.seoTitle")]: "   " };
    expect(computeDiff(rows, allColumns, edits)).toEqual([]);
  });

  it("handles multiple dirty cells across multiple rows, in edit-map order", () => {
    const edits = {
      [key("gid://shopify/Product/1", "field.title")]: "Blue Sneakers",
      [key("gid://shopify/Product/1", "field.handle")]: "blue-shoes", // unchanged, filtered out
      [key("gid://shopify/Collection/2", "field.handle")]: "summer-clearance",
    };
    expect(computeDiff(rows, allColumns, edits)).toEqual([
      {
        rowId: "gid://shopify/Product/1",
        rowType: "product",
        locale: "",
        marketId: "",
        columnId: "field.title",
        value: "Blue Sneakers",
      },
      {
        rowId: "gid://shopify/Collection/2",
        rowType: "collection",
        locale: "",
        marketId: "",
        columnId: "field.handle",
        value: "summer-clearance",
      },
    ]);
  });

  it("ignores edits for an id no longer present in the loaded rows (stale page)", () => {
    const edits = { [key("gid://shopify/Product/999", "field.title")]: "Ghost" };
    expect(computeDiff(rows, allColumns, edits)).toEqual([]);
  });

  it("ignores a malformed key without four segments", () => {
    const edits = {
      malformedkey: "value",
      "gid://shopify/Product/1|field.title": "three segments missing", // 2 segments
      "gid://shopify/Product/1||field.title": "still only three", // 3 segments
      "gid://shopify/Product/1|||field.title|extra": "five segments", // 5 segments
    };
    expect(computeDiff(rows, allColumns, edits)).toEqual([]);
  });

  it("parses the four-segment | key exactly — the GID's own colons never break parsing", () => {
    const edits = { "gid://shopify/Product/1|||field.handle": "new-handle" };
    expect(computeDiff(rows, allColumns, edits)).toEqual([
      {
        rowId: "gid://shopify/Product/1",
        rowType: "product",
        locale: "",
        marketId: "",
        columnId: "field.handle",
        value: "new-handle",
      },
    ]);
  });

  it("ignores a column that is not editable for the row's type (per-type allowlist)", () => {
    // productType is a product column — not valid on a collection row.
    const edits = { [key("gid://shopify/Collection/2", "field.productType")]: "Apparel" };
    expect(computeDiff(rows, allColumns, edits)).toEqual([]);
  });

  it("ignores read-only columns even when an edit sneaks into the map", () => {
    const edits = { [key("gid://shopify/Product/1", "image")]: "nope" };
    expect(computeDiff(rows, allColumns, edits)).toEqual([]);
  });

  // ── New: locale/market segments (Phase 4 carries the values; the pipeline
  //    supports them from Phase 1 on) ──────────────────────────────────────

  it("carries locale and marketId segments into the diff entry", () => {
    const withTranslations: BulkRow[] = [
      {
        ...rows[0],
        foreignValues: { "fr||field.seoTitle": "Ancien titre" },
      },
    ];
    const edits = {
      [makeEditKey("gid://shopify/Product/1", "fr", "", "field.seoTitle")]: "Nouveau titre",
    };
    expect(computeDiff(withTranslations, productColumns, edits)).toEqual([
      {
        rowId: "gid://shopify/Product/1",
        rowType: "product",
        locale: "fr",
        marketId: "",
        columnId: "field.seoTitle",
        value: "Nouveau titre",
      },
    ]);
  });

  it("compares a foreign-locale edit against the loaded translation, not the primary value", () => {
    const withTranslations: BulkRow[] = [
      {
        ...rows[0],
        foreignValues: { "fr||field.seoTitle": "Titre existant" },
      },
    ];
    const unchanged = {
      [makeEditKey("gid://shopify/Product/1", "fr", "", "field.seoTitle")]: "  Titre existant  ",
    };
    expect(computeDiff(withTranslations, productColumns, unchanged)).toEqual([]);
    // Typing the PRIMARY value into an untranslated foreign cell IS a diff —
    // the translation doesn't exist yet.
    const primaryEcho = {
      [makeEditKey("gid://shopify/Product/1", "fr", "", "field.title")]: "Blue Shoes",
    };
    expect(computeDiff(withTranslations, productColumns, primaryEcho)).toHaveLength(1);
  });

  it("keeps global and market-specific segments apart", () => {
    const market = "gid://shopify/Market/7";
    const withTranslations: BulkRow[] = [
      {
        ...rows[0],
        foreignValues: { [`fr|${market}|field.seoTitle`]: "Titre marché" },
      },
    ];
    const edits = {
      [makeEditKey("gid://shopify/Product/1", "fr", market, "field.seoTitle")]: "Titre marché", // unchanged
      [makeEditKey("gid://shopify/Product/1", "fr", "", "field.seoTitle")]: "Titre global", // global row empty → diff
    };
    expect(computeDiff(withTranslations, productColumns, edits)).toEqual([
      {
        rowId: "gid://shopify/Product/1",
        rowType: "product",
        locale: "fr",
        marketId: "",
        columnId: "field.seoTitle",
        value: "Titre global",
      },
    ]);
  });

  it("drops a foreign-locale edit on a non-translatable column", () => {
    // status is editable in the primary language but never translatable.
    const edits = {
      [makeEditKey("gid://shopify/Product/1", "fr", "", "field.status")]: "DRAFT",
    };
    expect(computeDiff(rows, productColumns, edits)).toEqual([]);
    // The same edit in the primary locale IS a diff.
    const primary = { [key("gid://shopify/Product/1", "field.status")]: "DRAFT" };
    expect(computeDiff(rows, productColumns, primary)).toHaveLength(1);
  });
});

describe("groupDiffByRow", () => {
  it("groups multiple dirty cells on the same row into one patch", () => {
    const diff = computeDiff(rows, allColumns, {
      [key("gid://shopify/Product/1", "field.title")]: "Blue Sneakers",
      [key("gid://shopify/Product/1", "field.handle")]: "blue-sneakers",
    });
    const groups = groupDiffByRow(diff);
    expect(groups).toEqual([
      {
        rowType: "product",
        rowId: "gid://shopify/Product/1",
        locale: "",
        marketId: "",
        cells: { "field.title": "Blue Sneakers", "field.handle": "blue-sneakers" },
      },
    ]);
  });

  it("keeps different rows in separate groups", () => {
    const diff = computeDiff(rows, allColumns, {
      [key("gid://shopify/Product/1", "field.title")]: "Blue Sneakers",
      [key("gid://shopify/Collection/2", "field.handle")]: "summer-clearance",
    });
    expect(groupDiffByRow(diff)).toHaveLength(2);
  });

  it("keeps primary and foreign-locale edits of the same row in separate groups", () => {
    const diff = computeDiff(rows, productColumns, {
      [key("gid://shopify/Product/1", "field.seoTitle")]: "New primary",
      [makeEditKey("gid://shopify/Product/1", "fr", "", "field.seoTitle")]: "Nouveau",
    });
    const groups = groupDiffByRow(diff);
    expect(groups).toHaveLength(2);
    expect(groups.map((g) => g.locale).sort()).toEqual(["", "fr"]);
  });
});

describe("edit keys", () => {
  it("round-trips through makeEditKey/parseEditKey", () => {
    const k = makeEditKey("gid://shopify/Product/1", "pt-BR", "gid://shopify/Market/3", "field.title");
    expect(parseEditKey(k)).toEqual({
      rowId: "gid://shopify/Product/1",
      locale: "pt-BR",
      marketId: "gid://shopify/Market/3",
      columnId: "field.title",
    });
  });

  it("rejects keys without exactly four segments", () => {
    expect(parseEditKey("a|b|c")).toBeNull();
    expect(parseEditKey("a|b|c|d|e")).toBeNull();
    expect(parseEditKey("no-separators")).toBeNull();
    expect(parseEditKey("|loc|mkt|col")).toBeNull(); // empty rowId
    expect(parseEditKey("row|loc|mkt|")).toBeNull(); // empty columnId
  });
});

describe("isValidBulkDiffEntry", () => {
  const allowed = BULK_ROW_TYPES;
  // Static column universe — what a shop without enabled metafields gets.
  const staticColumns = BULK_COLUMNS_BY_TYPE;
  const base = {
    rowId: "gid://shopify/Product/1",
    rowType: "product",
    locale: "",
    marketId: "",
    columnId: "field.title",
    value: "x",
  };

  it("accepts a well-formed primary-locale entry", () => {
    expect(isValidBulkDiffEntry(base, allowed, staticColumns)).toBe(true);
  });

  it("rejects malformed GIDs, unknown types and disallowed columns", () => {
    expect(isValidBulkDiffEntry({ ...base, rowId: "not-a-gid" }, allowed, staticColumns)).toBe(false);
    expect(isValidBulkDiffEntry({ ...base, rowType: "variant" }, allowed, staticColumns)).toBe(false);
    expect(
      isValidBulkDiffEntry({ ...base, columnId: "field.productType", rowType: "page" }, allowed, staticColumns),
    ).toBe(false);
    expect(isValidBulkDiffEntry({ ...base, columnId: "image" }, allowed, staticColumns)).toBe(false);
  });

  it("rejects row types outside the plan's allowlist (§3.4 gate)", () => {
    const basicTypes = allowed.filter((t) => t !== "article");
    expect(
      isValidBulkDiffEntry({ ...base, rowType: "article", columnId: "field.title" }, basicTypes, staticColumns),
    ).toBe(false);
  });

  // ── Phase 4: foreign-locale/market segments are writable now ─────────────

  it("accepts a foreign-locale entry on a translatable column", () => {
    expect(isValidBulkDiffEntry({ ...base, locale: "fr" }, allowed, staticColumns)).toBe(true);
    expect(
      isValidBulkDiffEntry(
        { ...base, locale: "fr", marketId: "gid://shopify/Market/3" },
        allowed,
        staticColumns,
      ),
    ).toBe(true);
  });

  it("rejects a foreign-locale entry on a non-translatable column", () => {
    expect(
      isValidBulkDiffEntry({ ...base, locale: "fr", columnId: "field.status" }, allowed, staticColumns),
    ).toBe(false);
  });

  it("rejects a market override without a foreign locale — primary content is always global", () => {
    expect(isValidBulkDiffEntry({ ...base, marketId: "gid://shopify/Market/3" }, allowed, staticColumns)).toBe(false);
  });

  it("rejects malformed locale and market segments", () => {
    expect(isValidBulkDiffEntry({ ...base, locale: "not a locale" }, allowed, staticColumns)).toBe(false);
    expect(
      isValidBulkDiffEntry({ ...base, locale: "fr", marketId: "not-a-gid" }, allowed, staticColumns),
    ).toBe(false);
  });

  // ── Phase 2: the mf.-column allowlist is the SERVER-built universe ───────

  const fullCaps: ProductColumnCaps = { metafields: true, options: true, imageAlt: true };
  const enabledColumns: Record<BulkRowType, ColumnDescriptor[]> = {
    product: buildColumnsForType(
      "product",
      [{ namespace: "custom", key: "material", type: "single_line_text_field" }],
      fullCaps,
    ),
    variant: buildColumnsForType("variant", [], fullCaps),
    collection: buildColumnsForType("collection", [], fullCaps),
    article: buildColumnsForType("article", [], fullCaps),
    page: buildColumnsForType("page", [], fullCaps),
    blog: buildColumnsForType("blog", [], fullCaps),
    policy: buildColumnsForType("policy", [], fullCaps),
    metaobject: buildColumnsForType("metaobject", [], fullCaps),
    image: BULK_COLUMNS_BY_TYPE.image,
  };

  it("accepts an ENABLED metafield column and rejects a non-enabled one", () => {
    expect(
      isValidBulkDiffEntry({ ...base, columnId: metafieldColumnId("custom", "material") }, allowed, enabledColumns),
    ).toBe(true);
    // Not in the server-built universe — a client claiming an arbitrary
    // mf. column is rejected, not trusted.
    expect(
      isValidBulkDiffEntry({ ...base, columnId: metafieldColumnId("custom", "secret") }, allowed, enabledColumns),
    ).toBe(false);
    // Same enabled column but the plan/caps offer no metafield columns.
    expect(
      isValidBulkDiffEntry({ ...base, columnId: metafieldColumnId("custom", "material") }, allowed, staticColumns),
    ).toBe(false);
  });

  it("rejects a rich_text metafield column (never editable)", () => {
    const withRichText: Record<BulkRowType, ColumnDescriptor[]> = {
      ...enabledColumns,
      product: buildColumnsForType(
        "product",
        [{ namespace: "custom", key: "story", type: "rich_text_field" }],
        fullCaps,
      ),
    };
    expect(
      isValidBulkDiffEntry({ ...base, columnId: metafieldColumnId("custom", "story") }, allowed, withRichText),
    ).toBe(false);
  });

  it("accepts option columns on product rows only, and never the read-only img.alt", () => {
    expect(isValidBulkDiffEntry({ ...base, columnId: optionColumnId(1, "name") }, allowed, enabledColumns)).toBe(true);
    // img.alt shows the main image's alt for context and links into the Images
    // row type — an edit for it must not survive validation at any entrance.
    expect(isValidBulkDiffEntry({ ...base, columnId: IMG_ALT_COLUMN_ID }, allowed, enabledColumns)).toBe(false);
    expect(
      isValidBulkDiffEntry(
        { ...base, rowId: "gid://shopify/Page/1", rowType: "page", columnId: optionColumnId(1, "name") },
        allowed,
        enabledColumns,
      ),
    ).toBe(false);
  });
});

describe("parseSortParam", () => {
  it("parses a sortable column with direction (column ids contain their own dots)", () => {
    expect(parseSortParam("product", "field.title.asc")).toEqual({
      columnId: "field.title",
      direction: "asc",
    });
    expect(parseSortParam("product", "field.productType.desc")).toEqual({
      columnId: "field.productType",
      direction: "desc",
    });
  });

  it("rejects unsortable columns, unknown columns and bad directions", () => {
    expect(parseSortParam("product", "field.seoTitle.asc")).toBeNull(); // no sortKey
    expect(parseSortParam("page", "field.status.asc")).toBeNull(); // not a page column
    expect(parseSortParam("product", "field.title.sideways")).toBeNull();
    expect(parseSortParam("product", null)).toBeNull();
    expect(parseSortParam("product", "")).toBeNull();
  });

  it("round-trips through serializeSortParam", () => {
    const sort = parseSortParam("product", "field.handle.desc")!;
    expect(parseSortParam("product", serializeSortParam(sort))).toEqual(sort);
  });
});

// ─── Phase 2 (Plan §4/§12): dynamic product columns ────────────────────────

const fullCaps: ProductColumnCaps = { metafields: true, options: true, imageAlt: true };
const phase2Columns = buildColumnsForType(
  "product",
  [
    { namespace: "custom", key: "material", type: "single_line_text_field" },
    { namespace: "custom", key: "care", type: "multi_line_text_field" },
    { namespace: "custom", key: "tags", type: "list.single_line_text_field" },
    { namespace: "custom", key: "story", type: "rich_text_field" },
  ],
  fullCaps,
);
const columnById = new Map(phase2Columns.map((c) => [c.id, c] as const));
const col = (id: string): ColumnDescriptor => {
  const found = columnById.get(id);
  if (!found) throw new Error(`missing column ${id}`);
  return found;
};

const productRow: BulkRow = {
  id: "gid://shopify/Product/10",
  type: "product",
  title: "Linen Shirt",
  seoTitle: "",
  seoDescription: "",
  handle: "linen-shirt",
  status: "ACTIVE",
  metafields: {
    [metafieldColumnId("custom", "material")]: {
      id: "gid://shopify/Metafield/1",
      value: "Linen",
      type: "single_line_text_field",
    },
    [metafieldColumnId("custom", "tags")]: {
      id: "gid://shopify/Metafield/2",
      value: JSON.stringify(["Red", "Blue", "Green"]),
      type: "list.single_line_text_field",
    },
    [metafieldColumnId("custom", "story")]: {
      id: "gid://shopify/Metafield/3",
      value: JSON.stringify({
        type: "root",
        children: [{ type: "paragraph", children: [{ type: "text", value: "Once upon a time" }] }],
      }),
      type: "rich_text_field",
    },
  },
  options: [
    {
      id: "gid://shopify/ProductOption/1",
      position: 1,
      name: "Size",
      values: [
        { id: "gid://shopify/ProductOptionValue/1", name: "S" },
        { id: "gid://shopify/ProductOptionValue/2", name: "M" },
      ],
      hasValueIds: true,
      linked: false,
    },
    {
      id: "gid://shopify/ProductOption/2",
      position: 2,
      name: "Color",
      values: [{ id: "", name: "Red" }],
      hasValueIds: false,
      linked: true,
    },
  ],
  mainImage: { mediaId: "gid://shopify/MediaImage/5", alt: "A linen shirt" },
};

describe("resolveCellValue (Plan §12 column resolution)", () => {
  /**
   * PLAN_CONTENT_CREATION §2.4 / §3.6 — a `vendor`/`tags` cell on a row the
   * attribute sync never touched shows the migration's default, not the
   * merchant's data.
   *
   * Read-only rather than merely ghosted, because `productUpdate` REPLACES the
   * tag list rather than merging it: typing one tag into such a row would wipe
   * the product's real tags, on a row the grid itself admits it does not know.
   * `status` is deliberately NOT in this class — it predates the attribute
   * block and is non-null in the schema.
   */
  it("locks vendor and tags on a row whose attribute block was never fetched", () => {
    const unsynced: BulkRow = { ...productRow, attributesKnown: false, vendor: "", tags: "" };
    expect(resolveCellValue(unsynced, col("field.vendor"))).toEqual({
      value: "",
      editable: false,
      readOnlyReason: "attributesNotSynced",
    });
    expect(resolveCellValue(unsynced, col("field.tags")).editable).toBe(false);
    // Not a blanket lock on the row — status is a different column class.
    expect(resolveCellValue(unsynced, col("field.status")).editable).toBe(true);
  });

  it("leaves them editable once the block IS known", () => {
    const synced: BulkRow = { ...productRow, attributesKnown: true, vendor: "Acme", tags: "sale" };
    expect(resolveCellValue(synced, col("field.vendor"))).toEqual({ value: "Acme", editable: true });
    expect(resolveCellValue(synced, col("field.tags"))).toEqual({ value: "sale", editable: true });
  });

  it("treats an ABSENT flag as known, so no other row type is affected", () => {
    // Only the four types that have an attribute block supply it; a row that
    // does not carry the flag must not be locked out of editing.
    expect(resolveCellValue(productRow, col("field.vendor")).editable).toBe(true);
  });

  it("resolves a metafield column WITHOUT a ProductMetafield row to an empty, editable cell", () => {
    const resolved = resolveCellValue(productRow, col(metafieldColumnId("custom", "care")));
    expect(resolved).toEqual({ value: "", editable: true });
  });

  it("resolves a single-line metafield to its raw value", () => {
    const resolved = resolveCellValue(productRow, col(metafieldColumnId("custom", "material")));
    expect(resolved).toEqual({ value: "Linen", editable: true });
  });

  it("renders a list metafield |-separated", () => {
    const resolved = resolveCellValue(productRow, col(metafieldColumnId("custom", "tags")));
    expect(resolved).toEqual({ value: "Red | Blue | Green", editable: true });
  });

  it("makes a list metafield READ-ONLY when an entry contains '|' (Finding 11)", () => {
    const conflictRow: BulkRow = {
      ...productRow,
      metafields: {
        ...productRow.metafields,
        [metafieldColumnId("custom", "tags")]: {
          id: "gid://shopify/Metafield/2",
          value: JSON.stringify(["Red", "Black|White"]),
          type: "list.single_line_text_field",
        },
      },
    };
    const resolved = resolveCellValue(conflictRow, col(metafieldColumnId("custom", "tags")));
    expect(resolved.editable).toBe(false);
    expect(resolved.readOnlyReason).toBe("listSeparatorInValue");
    // computeDiff drops an edit that sneaks into the read-only cell — saving
    // it would re-split "Black|White" into two entries.
    const edits = {
      [makeEditKey(conflictRow.id, "", "", metafieldColumnId("custom", "tags"))]: "Red | Black | White | X",
    };
    expect(computeDiff([conflictRow], phase2Columns, edits)).toEqual([]);
  });

  it("makes rich_text metafields read-only with a plain-text preview", () => {
    const resolved = resolveCellValue(productRow, col(metafieldColumnId("custom", "story")));
    expect(resolved.editable).toBe(false);
    expect(resolved.readOnlyReason).toBe("richText");
    expect(resolved.value).toBe("Once upon a time");
  });

  it("makes a LINKED option fully read-only — the name too (Plan §14 no. 5)", () => {
    const name = resolveCellValue(productRow, col(optionColumnId(2, "name")));
    expect(name.editable).toBe(false);
    expect(name.readOnlyReason).toBe("linkedOption");
    expect(name.value).toBe("Color");
    const values = resolveCellValue(productRow, col(optionColumnId(2, "values")));
    expect(values.editable).toBe(false);
    expect(values.readOnlyReason).toBe("linkedOption");
  });

  it("resolves an unlinked option to editable name and |-joined values", () => {
    expect(resolveCellValue(productRow, col(optionColumnId(1, "name")))).toEqual({
      value: "Size",
      editable: true,
    });
    expect(resolveCellValue(productRow, col(optionColumnId(1, "values")))).toEqual({
      value: "S | M",
      editable: true,
    });
  });

  it("marks a missing option position read-only", () => {
    const resolved = resolveCellValue(productRow, col(optionColumnId(3, "name")));
    expect(resolved.editable).toBe(false);
    expect(resolved.readOnlyReason).toBe("missingOption");
  });

  it("marks legacy option values (no GIDs) read-only, name stays editable", () => {
    const legacyRow: BulkRow = {
      ...productRow,
      options: [
        {
          id: "gid://shopify/ProductOption/9",
          position: 1,
          name: "Material",
          values: [{ id: "", name: "Wool" }],
          hasValueIds: false,
          linked: false,
        },
      ],
    };
    expect(resolveCellValue(legacyRow, col(optionColumnId(1, "name"))).editable).toBe(true);
    const values = resolveCellValue(legacyRow, col(optionColumnId(1, "values")));
    expect(values.editable).toBe(false);
    expect(values.readOnlyReason).toBe("legacyOptionValues");
  });

  it("resolves img.alt: always read-only, with the reason naming why", () => {
    // Read-only on purpose: it covers only the MAIN image and its translation
    // rides on the MediaImage, which a product row cannot address. The reason
    // is what renders the "show this product's images" jump.
    expect(resolveCellValue(productRow, col(IMG_ALT_COLUMN_ID))).toEqual({
      value: "A linen shirt",
      editable: false,
      readOnlyReason: "altTextInImages",
    });
    const noMedia = resolveCellValue(
      { ...productRow, mainImage: { mediaId: null, alt: "x" } },
      col(IMG_ALT_COLUMN_ID),
    );
    expect(noMedia.editable).toBe(false);
    expect(noMedia.readOnlyReason).toBe("missingMediaId");
    const noImage = resolveCellValue({ ...productRow, mainImage: undefined }, col(IMG_ALT_COLUMN_ID));
    expect(noImage.editable).toBe(false);
    expect(noImage.readOnlyReason).toBe("missingImage");
  });
});

describe("list-metafield parsing (Plan §12 round-trip)", () => {
  it("round-trips JSON array → display → JSON array", () => {
    const stored = JSON.stringify(["Red", "Blue", "Green"]);
    const display = formatListMetafieldValue(stored);
    expect(display).toBe("Red | Blue | Green");
    const parsed = parseListMetafieldInput(display);
    expect(parsed).toEqual({ ok: true, values: ["Red", "Blue", "Green"] });
    if (parsed.ok) expect(JSON.stringify(parsed.values)).toBe(stored);
  });

  it("trims around the separators", () => {
    expect(parseListMetafieldInput("Red|Blue |  Green")).toEqual({
      ok: true,
      values: ["Red", "Blue", "Green"],
    });
  });

  it("rejects empty values ('no value may be empty', §4.1)", () => {
    expect(parseListMetafieldInput("Red | | Green")).toEqual({ ok: false, error: "emptyValue" });
    expect(parseListMetafieldInput("Red |")).toEqual({ ok: false, error: "emptyValue" });
  });

  it("shows non-JSON cache values verbatim instead of crashing", () => {
    expect(formatListMetafieldValue("not-json")).toBe("not-json");
    expect(formatListMetafieldValue("")).toBe("");
  });

  it("detects '|' inside a list entry (Finding 11) — non-JSON never flags", () => {
    expect(listValueContainsSeparator(JSON.stringify(["a", "b|c"]))).toBe(true);
    expect(listValueContainsSeparator(JSON.stringify(["a", "b"]))).toBe(false);
    expect(listValueContainsSeparator("")).toBe(false);
    expect(listValueContainsSeparator("plain|text-not-json")).toBe(false);
  });
});

describe("filter sets per row type (Finding 13)", () => {
  it("maps every row type to its filter vocabulary", () => {
    expect(filterSetForType("product")).toBe("content");
    expect(filterSetForType("collection")).toBe("content");
    expect(filterSetForType("article")).toBe("content");
    expect(filterSetForType("page")).toBe("content");
    expect(filterSetForType("blog")).toBe("content");
    expect(filterSetForType("variant")).toBe("variant");
    expect(filterSetForType("policy")).toBe("translationOnly");
    expect(filterSetForType("metaobject")).toBe("translationOnly");
  });

  it("prunes foreign filter ids on a type switch (the route's handleTypeChange contract)", () => {
    const carried = ["missingSku", "missingTranslation", "missingSeoTitle"];
    const productValid = filterIdsForType("product");
    expect(carried.filter((f) => (productValid as string[]).includes(f))).toEqual([
      "missingTranslation",
      "missingSeoTitle",
    ]);
    const variantValid = filterIdsForType("variant");
    expect(carried.filter((f) => (variantValid as string[]).includes(f))).toEqual(["missingSku"]);
  });
});

describe("richTextPreview", () => {
  it("extracts nested text values", () => {
    const doc = JSON.stringify({
      type: "root",
      children: [
        { type: "paragraph", children: [{ type: "text", value: "Hello" }, { type: "text", value: "world" }] },
      ],
    });
    expect(richTextPreview(doc)).toBe("Hello world");
  });

  it("falls back to the raw string for non-JSON", () => {
    expect(richTextPreview("<p>legacy</p>")).toBe("<p>legacy</p>");
  });
});

describe("computeDiff with dynamic product columns", () => {
  const key10 = (columnId: string) => makeEditKey(productRow.id, "", "", columnId);

  it("typing into an EMPTY metafield cell is a diff (create-on-save, §4.1)", () => {
    const edits = { [key10(metafieldColumnId("custom", "care"))]: "Cold wash" };
    expect(computeDiff([productRow], phase2Columns, edits)).toEqual([
      {
        rowId: productRow.id,
        rowType: "product",
        locale: "",
        marketId: "",
        columnId: metafieldColumnId("custom", "care"),
        value: "Cold wash",
      },
    ]);
  });

  it("compares a list metafield against its DISPLAY form", () => {
    const unchanged = { [key10(metafieldColumnId("custom", "tags"))]: "Red | Blue | Green" };
    expect(computeDiff([productRow], phase2Columns, unchanged)).toEqual([]);
    const changed = { [key10(metafieldColumnId("custom", "tags"))]: "Red | Blue" };
    expect(computeDiff([productRow], phase2Columns, changed)).toHaveLength(1);
  });

  it("drops edits on per-row read-only cells (linked option, rich text)", () => {
    const edits = {
      [key10(optionColumnId(2, "name"))]: "New name",
      [key10(metafieldColumnId("custom", "story"))]: "plain text",
    };
    expect(computeDiff([productRow], phase2Columns, edits)).toEqual([]);
  });

  it("diffs option cells against their resolved baselines, and drops read-only img.alt", () => {
    const edits = {
      [key10(optionColumnId(1, "values"))]: "S | M", // unchanged
      [key10(optionColumnId(1, "name"))]: "Größe",
      // A stale edit for the now read-only column (a CSV import, or a map
      // written before the column changed) must not reach the write path.
      [key10(IMG_ALT_COLUMN_ID)]: "A crisp linen shirt",
    };
    const diff = computeDiff([productRow], phase2Columns, edits);
    expect(diff.map((d) => d.columnId).sort()).toEqual([optionColumnId(1, "name")]);
  });
});

/**
 * The grid's per-cell actions and the bulkEditorTranslate task talk to
 * /api/ai, which validates the content type before dispatching. These lock
 * the vocabulary and the two helpers both paths share.
 */
describe("AI-facing column helpers", () => {
  const NO_CAPS: ProductColumnCaps = { metafields: false, imageAlt: false, options: false };

  it("maps every row type to a content type /api/ai accepts", () => {
    // VALID_CONTENT_TYPES = keys of CONTENT_CONFIGS + templates + metaobjects.
    // "articles" is a PLAN content type and 400s here — the AI layer serves
    // articles out of the blogs config.
    const valid = new Set(["products", "collections", "blogs", "pages", "policies", "templates", "metaobjects"]);
    for (const rowType of BULK_ROW_TYPES) {
      expect(valid.has(BULK_ROW_TYPE_TO_AI_CONTENT_TYPE[rowType])).toBe(true);
    }
    expect(BULK_ROW_TYPE_TO_AI_CONTENT_TYPE.article).toBe("blogs");
  });

  it("aiFieldKey resolves the canonical field name, and the shop's own key for metaobject fields", () => {
    const columns = buildColumnsForType("product", [], NO_CAPS);
    const description = columns.find((c) => c.id === "field.descriptionHtml")!;
    expect(aiFieldKey(description)).toBe("description");
    const seoDescription = columns.find((c) => c.id === "field.seoDescription")!;
    expect(aiFieldKey(seoDescription)).toBe("metaDescription");
    const moField: ColumnDescriptor = {
      id: "mo.author.bio",
      kind: "mofield",
      label: "Bio",
      group: "base",
      editable: true,
      translatable: true,
      inputType: "textarea",
      minWidth: 200,
      moFieldKey: "bio",
    };
    expect(aiFieldKey(moField)).toBe("bio");
  });

  it("recognises the '|'-joined list cells that must never go to the AI as one blob", () => {
    const listMf = buildMetafieldColumn({
      namespace: "custom",
      key: "materials",
      type: METAFIELD_TYPE_LIST_SINGLE_LINE,
    });
    const plainMf = buildMetafieldColumn({
      namespace: "custom",
      key: "care",
      type: METAFIELD_TYPE_SINGLE_LINE,
    });
    expect(isListShapedColumn(listMf)).toBe(true);
    expect(isListShapedColumn(plainMf)).toBe(false);

    const optionColumns = buildColumnsForType("product", [], {
      ...NO_CAPS,
      options: true,
    });
    const values = optionColumns.find((c) => c.kind === "option" && c.optionField === "values")!;
    const name = optionColumns.find((c) => c.kind === "option" && c.optionField === "name")!;
    expect(isListShapedColumn(values)).toBe(true);
    expect(isListShapedColumn(name)).toBe(false);
  });

  it("reserves the action gutter from the descriptor alone, never per row", () => {
    const columns = buildColumnsForType("product", [], NO_CAPS);
    const title = columns.find((c) => c.id === "field.title")!;
    const status = columns.find((c) => c.id === "field.status")!;
    expect(columnCanHaveCellActions(title)).toBe(true);
    // Select/money/number cells have no menu — their tracks stay untouched.
    expect(columnCanHaveCellActions(status)).toBe(false);
    for (const column of columns.filter((c) => !c.editable)) {
      expect(columnCanHaveCellActions(column)).toBe(false);
    }
  });
});

/**
 * The featured-image alt of collections/articles — the one column whose
 * Shopify target and DB mirror have different ids (probe-verified 2026-08:
 * translatableResource on the CollectionImage/ArticleImage GID offers `alt`,
 * while the single editor mirrors under the PARENT with key image_alt_text).
 */
describe("featured-image alt column", () => {
  const columnOf = (type: BulkRowType) =>
    BULK_COLUMNS_BY_TYPE[type].find((c) => c.id === FEATURED_IMAGE_ALT_COLUMN_ID);

  it("exists on collections and articles, and nowhere else", () => {
    expect(columnOf("collection")).toBeDefined();
    expect(columnOf("article")).toBeDefined();
    for (const type of BULK_ROW_TYPES) {
      if (type === "collection" || type === "article") continue;
      expect(columnOf(type)).toBeUndefined();
    }
  });

  it("is editable and translatable, and only allowed on its own row types", () => {
    const column = columnOf("collection")!;
    expect(column.editable).toBe(true);
    expect(column.translatable).toBe(true);
    expect(isFeaturedImageAltColumn(column)).toBe(true);
    expect(columnAllowedForType("collection", column)).toBe(true);
    expect(columnAllowedForType("article", column)).toBe(true);
    expect(columnAllowedForType("product", column)).toBe(false);
    expect(columnAllowedForType("page", column)).toBe(false);
  });

  it("reads the row's alt text, and is read-only without a picture", () => {
    const column = columnOf("collection")!;
    const withImage = {
      id: "gid://shopify/Collection/1",
      type: "collection",
      title: "Vases",
      imageUrl: "https://cdn.shopify.com/s/files/1/x/collections/vase.png?v=1",
      imageAlt: "Three vases",
    } as unknown as BulkRow;
    expect(resolveCellValue(withImage, column)).toEqual({ value: "Three vases", editable: true });

    // No picture ⇒ nothing to describe, and no image resource to translate on.
    const withoutImage = { id: "gid://shopify/Collection/2", type: "collection", title: "Empty" } as unknown as BulkRow;
    expect(resolveCellValue(withoutImage, column)).toEqual({
      value: "",
      editable: false,
      readOnlyReason: "missingImage",
    });
  });

  it("is charged its real Shopify cost, never the row's shared one", () => {
    const column = columnOf("collection")!;
    const columns = BULK_COLUMNS_BY_TYPE.collection;
    const entry = (locale: string) => ({
      rowId: "gid://shopify/Collection/1",
      rowType: "collection" as const,
      columnId: FEATURED_IMAGE_ALT_COLUMN_ID,
      value: "Trois vases",
      locale,
      marketId: "",
    });
    // One foreign cell = image-id lookup + digest + register. Counting it as
    // part of the row's own translationsRegister under-reported the real cost
    // ~3x, and this guard must never let through a save it should refuse.
    const foreign = estimateCalls([entry("fr")], columns);
    expect(foreign).toBeGreaterThanOrEqual(3);
    // A primary change additionally pays for the §6.6 invalidation.
    const primary = estimateCalls([{ ...entry(""), value: "Drei Vasen" }], columns);
    expect(primary).toBeGreaterThanOrEqual(3);
    expect(column.translatable).toBe(true);
  });

  it("survives the diff round-trip as an ordinary translatable cell", () => {
    const column = columnOf("article")!;
    const row = {
      id: "gid://shopify/Article/9",
      type: "article",
      title: "Post",
      imageUrl: "https://cdn.shopify.com/s/files/1/x/articles/pic.webp?v=1",
      imageAlt: "Red organizer",
      foreignValues: { "fr||img.featuredAlt": "" },
    } as unknown as BulkRow;
    const key = makeEditKey(row.id, "fr", "", FEATURED_IMAGE_ALT_COLUMN_ID);
    const diff = computeDiff([row], [column], { [key]: "Organiseur rouge" });
    expect(diff).toEqual([
      {
        rowId: row.id,
        rowType: "article",
        columnId: FEATURED_IMAGE_ALT_COLUMN_ID,
        value: "Organiseur rouge",
        locale: "fr",
        marketId: "",
      },
    ]);
    expect(
      isValidBulkDiffEntry(diff[0], ["article"], BULK_COLUMNS_BY_TYPE as Record<BulkRowType, ColumnDescriptor[]>),
    ).toBe(true);
    // A market override on a translatable column stays valid; the primary
    // layer must remain global.
    expect(
      isValidBulkDiffEntry(
        { ...diff[0], locale: "", marketId: "gid://shopify/Market/1" },
        ["article"],
        BULK_COLUMNS_BY_TYPE as Record<BulkRowType, ColumnDescriptor[]>,
      ),
    ).toBe(false);
  });
});

describe("estimateCalls: the live read of the untouched SEO half", () => {
  const cell = (rowId: string, columnId: string) => ({
    rowId,
    rowType: "collection" as const,
    columnId,
    value: "x",
    locale: "",
    marketId: "",
  });
  it("a one-sided SEO row costs its batched read on top of the write; a two-sided row does not", () => {
    const columns = BULK_COLUMNS_BY_TYPE.collection;
    const one = estimateCalls([cell("gid://shopify/Collection/1", "field.seoTitle")], columns);
    const both = estimateCalls(
      [cell("gid://shopify/Collection/1", "field.seoTitle"), cell("gid://shopify/Collection/1", "field.seoDescription")],
      columns,
    );
    // The one-sided row pays the batched read; the two-sided row has no read and
    // no second removal call (MEASURED 2026-11-30: none ever follows).
    expect(one).toBe(both + 1);
  });
});
