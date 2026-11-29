/**
 * Bulk editor — diff persistence (docs/plans/PLAN_BULK_EDITOR.md §3/§4).
 *
 * Applies a diff-only payload to Shopify + the DB content cache. Since
 * Phase 2 a product row is no longer "one row = one mutation": its dirty
 * cells split into TARGET GROUPS, persisted in a fixed order (§4.4) so
 * partial failures stay traceable:
 *
 *   1. productUpdate           — base fields (incl. the partial-SEO guard)
 *   2. metafieldsSet           — ALL dirty metafields of the product in one
 *                                call, chunked at 25 (§14: upsert semantics,
 *                                type always sent); clearing a cell goes
 *                                through metafieldsDelete instead (§14 no. 4
 *                                — metafieldsSet with "" is rejected)
 *   3. productOptionUpdate     — one call per dirty option (API-shaped)
 *   4. productUpdateMedia      — main-image alt-text (§14 no. 3)
 *
 * Failures are per CELL (BulkFailure.columnId): one failed target group never
 * aborts the row's other groups, and a failed row never aborts the batch.
 * Collection/page/article rows stay single-mutation → their failures stay
 * row-level (no columnId).
 *
 * Server-only: ShopifyApiGateway drags logger.server into the bundle. The
 * pure pieces (computeDiff, groupDiffByRow, descriptors, cell resolution)
 * live in columns.shared.ts, which is client-safe.
 */

import type { PrismaClient } from "@prisma/client";
import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import { ShopifyApiGateway } from "../shopify-api-gateway.service";
import { ShopifyContentService } from "../../../src/services/shopify-content.service";
import {
  METAFIELDS_SET,
  METAFIELDS_DELETE,
  PRODUCT_OPTION_UPDATE,
  METAOBJECT_UPDATE,
} from "../../graphql/content.mutations";
import { debugLog } from "../../utils/debug";
import { markTranslationSaved } from "../../utils/translation-save-lock.server";
import {
  featuredAltLockId,
  marketLayerLockId,
  subResourceLockId,
} from "../translations/translation-locks.shared";
import {
  collectBulkRepair,
  recordBulkForeignWrite,
  recordBulkMarketWrite,
  flushBulkRepairs,
  newBulkRepairPlan,
  type BulkRepairPlan,
} from "./retranslate.server";
import { isBatchTranslatableValueType } from "../metaobject-fields.shared";
import type { TranslationChangePolicy } from "../translations/translation-change-policy.server";
// TYPE only — the module is imported dynamically where it is used.
import type { TranslationMirror } from "../translations/stale-translation-sync.server";
import {
  translationKeyForColumn,
  CONTENT_RESOURCE_TYPE_BY_ROW_TYPE,
  isSubResourceColumn,
  subResourceTargetsForColumn,
  loadProductSubResourceCaches,
  EMPTY_SUB_RESOURCE_CACHE,
  type ProductSubResourceCache,
  type SubResourceTarget,
} from "./translations.server";
import {
  loadDigestsForRows,
  loadTranslatableState,
  type GraphqlClient,
  fetchDigestsForResource,
  registerAndVerify,
  removeAndVerify,
  removeAndVerifyAcrossLocales,
  LOCALE_KEY_SEP,
  mirrorLibraryImageAlt,
  mirrorProductMediaAlt,
  type TranslationInput,
} from "../translations/verified-translations.server";
import { logger } from "../../utils/logger.server";
import { DIGEST_BATCH_CHUNK } from "../translations/translation-digest.shared";
import { redirectResourceFor, wasEverLive, type RedirectableResource } from "../seo/handle-redirect.shared";
// The single editor parses tags with exactly this function — one rule, so the
// two surfaces cannot disagree about what a tag list is.
import {
  writeInventoryItemFields,
  type InventoryItemFields,
  type CommerceWarning,
} from "../commerce-write.server";
import { INVENTORY_POLICIES } from "../../config/shopify-enums.shared";
import {
  PRODUCT_COLLECTIONS_SELECTION,
  productCollectionRows,
  type ShopifyProductCollections,
} from "../attribute-sync.shared";
import { parseGridCollectionIds } from "../collection-picker.shared";
import {
  parseTagList,
  parseCategoryId,
  diffCollectionMembership,
  collectionAutomation,
  attributeInputFor,
  attributesForResource,
  type AttributeInput,
  type AttributeResource,
} from "../content-attributes.shared";
import {
  groupDiffByRow,
  parseListMetafieldInput,
  parseMoney,
  METAFIELD_TYPE_LIST_SINGLE_LINE,
  METAFIELDS_SET_CHUNK,
  LIST_DISPLAY_SEPARATOR,
  IMAGE_ROW_ALT_COLUMN_ID,
  IMG_ALT_COLUMN_ID,
  isFeaturedImageAltColumn,
  VAR_SKU_COLUMN_ID,
  VAR_PRICE_COLUMN_ID,
  VAR_COMPARE_AT_COLUMN_ID,
  VAR_BARCODE_COLUMN_ID,
  VAR_COST_COLUMN_ID,
  VAR_TAXABLE_COLUMN_ID,
  VAR_INVENTORY_POLICY_COLUMN_ID,
  VAR_INVENTORY_TRACKED_COLUMN_ID,
  VAR_WEIGHT_COLUMN_ID,
  VAR_WEIGHT_UNIT_COLUMN_ID,
  VAR_REQUIRES_SHIPPING_COLUMN_ID,
  VAR_COUNTRY_OF_ORIGIN_COLUMN_ID,
  VAR_HS_CODE_COLUMN_ID,
  INVENTORY_ITEM_COLUMN_IDS,
  PRODUCT_VARIANT_COLUMN_IDS,
  canonicalSelectValue,
  type BulkRowType,
  type BulkDiffEntry,
  type BulkDiffRowGroup,
  type BulkApplyResult,
  type BulkFailure,
  type ColumnDescriptor,
  EXPECTED_ABSENT,
  EXPECTED_ORDER_KEY,
  expectedOrderOf,
} from "./columns.shared";
import { moneyToDecimalString } from "../product-variant-sync.server";
import { writeMetaobjectFields, type MetaobjectFieldWrite } from "../metaobject-write.server";
import { dropSupersededMetafieldSlots, keepClearedMetafieldSlot } from "../product-metafield-slots.server";

interface ApplyContext {
  db: PrismaClient;
  shop: string;
  admin: AdminApiContext;
  /** Server-built column universe (buildServerColumnsByType) — resolves each
   * diff cell to its descriptor (metafield type/namespace/key, option
   * position, …). Both save entrances validated the diff against the SAME
   * object, so an unknown column here is a hard bug, not bad input. */
  columnsByType: Record<BulkRowType, ColumnDescriptor[]>;
  /** Published, non-primary shop locales — the target set for the Phase-4b
   * primary-save stale-translation invalidation. Passed in by the caller
   * (which already has the shop locales) so applyBulkDiff makes no extra
   * fetch; omitted/empty ⇒ invalidation safely no-ops (e.g. in unit tests). */
  foreignLocales?: string[];
  /** PLAN §Phase 3.3 — override the shop's "redirect on handle change" setting.
   *  Omitted ⇒ read from `AISettings` once per run. Tests pass `false` to keep
   *  the write paths free of redirect traffic. */
  autoHandleRedirect?: boolean;
  /** The shop's PRIMARY locale. Only the auto-translation repair needs it: it
   *  is the source language of every value prompt (option names, metafield
   *  values, alt texts, metaobject fields). Omitted ⇒ those surfaces fall back
   *  to the merchant's stored deletion answer rather than translating FROM an
   *  unknown language — the same rule the metaobject editor's repair follows. */
  primaryLocale?: string;
  /** How many auto-translation repair groups this call may open (see
   *  `BulkRepairPlan.maxGroups`). Omitted ⇒ MAX_REPAIR_GROUPS, the per-save
   *  cap. The batched CSV import passes the remainder of ONE budget for the
   *  whole file, so its batches together open no more runs than one save. */
  repairGroupBudget?: number;
  /**
   * FILL-ONLY mode, for a diff of GLOBAL FOREIGN translations that were made
   * for cells found MISSING some time ago (the "add missing translations"
   * run): nothing is written over a value that is there now, and nothing is
   * written for a text that is not the one that was translated.
   *
   * The old guarantee was the scan that ran right before the write. With a
   * write that happens in blocks, minutes after the scan, that is no longer
   * enough: the cache lags the Shopify admin (the source may have changed),
   * and the DB mirror does not see a translation entered in Shopify's editor.
   * So this is a PRECONDITION on the one verified write path (not a second
   * writer): the digest prefetch also reads the LIVE translations of every
   * locale, a cell whose language already holds a value is skipped
   * (`skippedFilled`), a cell whose `expected` digest (BulkDiffEntry) differs
   * from the digest read now is skipped (`skippedChanged`), and a resource the
   * read could not answer writes NOTHING (a per-cell failure: unknown is not
   * empty). Primary, market and clearing entries are refused outright. Without
   * the flag nothing here differs from before.
   */
  fillOnly?: boolean;
}

/** Settable `ProductStatus` values for `productUpdate`'s `ProductInput`.
 *
 *  UNLISTED is included deliberately: the 2025-10 ProductStatus enum lists it
 *  and the docs name `ProductInput` among the inputs that accept it, so it is a
 *  writable status, not just a readable one. The docs' only restriction —
 *  "can't be changed from unlisted in older versions" — is scoped to
 *  pre-2025-10 versions, where UNLISTED is translated to active and is not part
 *  of the enum. Sources:
 *  https://shopify.dev/docs/api/admin-graphql/2025-10/enums/ProductStatus and
 *  https://shopify.dev/docs/apps/build/product-merchandising/unlisted-products,
 *  which states plainly: "You can query and SET the unlisted status through the
 *  new `unlisted` enum in `ProductStatus`."
 *
 *  The app defaults to 2025-10 but `SHOPIFY_API_VERSION` can pin an older one
 *  (shopify.server.ts), where UNLISTED is not part of the enum. This set is
 *  intentionally NOT version-aware: Shopify then rejects the value as a
 *  SCHEMA-level error, which `persistProductBase` turns into a per-cell
 *  `BulkFailure` via its top-level `data.errors` check. That check is what
 *  makes the non-version-aware set safe — before it existed, such a rejection
 *  resolved as a silent success. Do not remove one without the other.
 *
 *  Keep in sync with the option list in BulkCell.tsx; offering a status the
 *  gate rejects (or gating one the UI never offers) is the failure mode this
 *  pairing exists to avoid. */
const PRODUCT_STATUSES = new Set(["ACTIVE", "DRAFT", "UNLISTED", "ARCHIVED"]);

// Moved to columns.shared.ts (estimateCalls needs it client-side); re-exported
// here so existing imports keep working.
export { METAFIELDS_SET_CHUNK } from "./columns.shared";

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

/** The SEO halves Shopify holds right now; a half that is empty there is undefined (omitted, never ""). */
type LiveSeoHalves = { title?: string; description?: string };

/** The machine code of a refused one-sided SEO cell; the page words it (taskErrorText). */
const SEO_OTHER_HALF_UNREADABLE = "seoOtherHalfUnreadable";

/**
 * The live SEO of the given products/collections, `nodes(ids:)` in chunks (one call per chunk).
 * A chunk that fails or a node that does not come back leaves its rows ABSENT, which refuses them.
 */
async function loadLiveSeoHalves(gateway: ShopifyApiGateway, ids: string[]): Promise<Map<string, LiveSeoHalves>> {
  const out = new Map<string, LiveSeoHalves>();
  const unique = Array.from(new Set(ids));
  for (let i = 0; i < unique.length; i += DIGEST_BATCH_CHUNK) {
    const chunk = unique.slice(i, i + DIGEST_BATCH_CHUNK);
    try {
      const response = await gateway.graphql(
        `#graphql
          query bulkEditorLiveSeo($ids: [ID!]!) {
            nodes(ids: $ids) {
              ... on Product { id seo { title description } }
              ... on Collection { id seo { title description } }
            }
          }`,
        { variables: { ids: chunk } },
      );
      const data = (await response.json()) as { data?: { nodes?: Array<{ id?: string; seo?: { title?: string | null; description?: string | null } | null } | null> } };
      for (const node of data.data?.nodes ?? []) {
        if (!node?.id || !node.seo) continue;
        out.set(node.id, { title: node.seo.title || undefined, description: node.seo.description || undefined });
      }
    } catch (err: unknown) {
      logger.warn("[bulk-editor] live SEO read failed; the one-sided SEO cells of this chunk are refused", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return out;
}

interface PersistDeps {
  db: PrismaClient;
  shop: string;
  gateway: ShopifyApiGateway;
  contentService: ShopifyContentService;
  columnsByType: Record<BulkRowType, ColumnDescriptor[]>;
  /** Prefetched digests for the run's foreign groups (Plan §6.1):
   * resourceId → key → digest, loaded in ONE batched pass by applyBulkDiff. */
  digests: Map<string, Map<string, string>>;
  /** §6.3 re-fetch bookkeeping: each resource gets at most ONE digest
   * re-fetch per run — after that a still-missing digest is a cell error. */
  digestRefetched: Set<string>;
  /** parentId → its featured image's GID (null = the object has none). The
   * GID is cached nowhere and cannot be derived from the parent, so it is
   * resolved once per row instead of once per (row, locale, market) group. */
  featuredImageIds: Map<string, string | null>;
  /** The OTHER SEO half of every product/collection row that saves exactly one half, read live in
   *  ONE batched pass by applyBulkDiff. A row that is absent could not be read. */
  liveSeo: Map<string, LiveSeoHalves>;
  /** The shop's collections as membership screening needs them — the `known`
   *  map `diffCollectionMembership` takes, plus titles for a refusal message.
   *  The same for every row of one save, so it is read ONCE per run (a
   *  200-row membership edit would otherwise issue 200 identical full-table
   *  reads and rebuild the map 200 times). Lazily filled; see
   *  `collectionScreenForRun`. */
  collectionScreen?: Promise<CollectionScreen>;
  /** Published, non-primary shop locales — the target set for the primary-save
   * stale-foreign-translation invalidation (Plan §6.6 / Phase 4b). Loaded once
   * per run; empty when the lookup failed (invalidation then safely no-ops). */
  foreignLocales: string[];
  /** productId → cached metafield/option GIDs, for the foreign groups that
   * write SUB-RESOURCE translations (metafield "value", option/value "name").
   * Loaded in ONE pass by applyBulkDiff, together with their digests. */
  subResourceCaches: Map<string, ProductSubResourceCache>;
  /** Merchant switch (Settings → Übersetzungen): may a changed/cleared PRIMARY
   * value delete its foreign translations at all? Resolved once per run and
   * checked by every §6.6 invalidation entry point; `false` makes them no-op
   * exactly like an empty `foreignLocales`. Fails OPEN — see
   * services/translations/translation-change-policy.server.ts.
   *
   * TWO answers, because the auto-translation only supersedes the deletion
   * where it can actually refresh the row: `purgeStaleTranslations` covers a
   * ROW's own translatable fields on the types the sync reconciles, and
   * `purgeStaleSubResourceTranslations` covers everything it never sees —
   * metafields, options, option values, image alt-texts and metaobject fields.
   * Suppressing the second would leave a translation of text that no longer
   * exists live forever. */
  purgeStaleTranslations: boolean;
  purgeStaleSubResourceTranslations: boolean;
  /** PLAN §Phase 3.3 — the shop's "redirect when a handle changes" preference,
   *  read ONCE per run. The setting is shop-level, so it has to hold on this
   *  write path too; the single editor's per-save override has no equivalent
   *  here (a grid has no per-row checkbox). */
  autoHandleRedirect: boolean;
  /** The full policy behind the two booleans above. The §6.6 sites read
   *  `autoTranslateExternalChanges` off it to decide between REPAIRING a
   *  surface and deleting it, and the repair itself needs the whole record. */
  policy: TranslationChangePolicy;
  /** What this save will hand to `reconcileAfterPrimarySave` once every write
   *  is through (retranslate.server.ts). Empty unless auto-translate is on. */
  repairPlan: BulkRepairPlan;
  /** The shop's primary locale, for the value prompts — see ApplyContext. */
  primaryLocale?: string;
  /** `ApplyContext.fillOnly` (see there). */
  fillOnly: boolean;
  /** fillOnly: resourceId -> locale -> keys that carry a non-empty GLOBAL
   *  translation RIGHT NOW (read with the digest prefetch). A resource or
   *  locale that is absent was not answered: unknown, never "empty". */
  live: Map<string, Map<string, Set<string>>>;
  /** fillOnly: cells deliberately not written, per CELL (see BulkApplyResult). */
  skips: { changed: number; filled: number };
}

/** A fill-only cell that was deliberately NOT written (not a failure). */
interface FillSkip {
  skipped: "filled" | "changed";
}

const FILL_UNKNOWN_MESSAGE =
  "Shopify could not be read to confirm this translation is still missing — nothing was written.";

/**
 * The fill-only precondition for ONE (resource, locale, key): `unknown` when
 * the live read did not answer, `filled` when Shopify already holds a value,
 * `changed` when the digest read now is not the one the translation was made
 * for, otherwise `ok`. Order matters: emptiness is checked before the digest,
 * so an already-translated field is never reported as a changed source.
 */
function fillOnlyVerdict(
  deps: PersistDeps,
  resourceId: string,
  locale: string,
  key: string,
  digest: string | undefined,
  /** The cell's whole plan-time `expected` map (undefined = the cell carried none). */
  expectedMap: Record<string, string> | undefined,
): "ok" | "unknown" | "filled" | "changed" {
  const live = deps.live.get(resourceId)?.get(locale);
  if (!live) return "unknown";
  if (live.has(key)) return "filled";
  if (expectedMap !== undefined) {
    // The plan recorded every target it read: a target it did not know (a
    // featured image or metafield replaced since) is a different resource.
    const expected = expectedMap[resourceId];
    if (expected === undefined) return "changed";
    if (expected === EXPECTED_ABSENT) {
      // The key was not listed at plan time: any digest now is a new text.
      if (digest !== undefined) return "changed";
    } else if (digest !== undefined && digest !== expected) {
      return "changed";
    }
  }
  return "ok";
}

function failureOf(group: BulkDiffRowGroup, message: string, columnId?: string): BulkFailure {
  return {
    rowId: group.rowId,
    rowType: group.rowType,
    ...(columnId ? { columnId } : {}),
    // Locale/market of the failed cell (Phase 4) — lets the UI mark the cell
    // in the right language view. Primary groups carry "" / "".
    ...(group.locale !== "" ? { locale: group.locale } : {}),
    ...(group.marketId !== "" ? { marketId: group.marketId } : {}),
    message,
  };
}

// ─── Product row: cell classification ──────────────────────────────────────

interface OptionCells {
  name?: { columnId: string; value: string };
  values?: { columnId: string; value: string };
}

interface ProductCellGroups {
  /** field name → value (field.* columns). */
  base: Record<string, string>;
  baseColumnIds: string[];
  metafields: { columnId: string; column: ColumnDescriptor; value: string }[];
  options: Map<number, OptionCells>;
  imageAlt?: { columnId: string; value: string };
  /** §Phase 4 — the price/compare-at/SKU cells of a SINGLE-variant product,
   *  written on the variant itself (PRODUCT_VARIANT_COLUMN_IDS). */
  variant: Record<string, string>;
  /** Cells whose column could not be classified — validation rejected these
   * already, so hitting this is a programming error surfaced per cell. */
  failures: BulkFailure[];
}

function classifyProductCells(group: BulkDiffRowGroup, columns: ColumnDescriptor[]): ProductCellGroups {
  const out: ProductCellGroups = {
    base: {},
    baseColumnIds: [],
    metafields: [],
    options: new Map(),
    variant: {},
    failures: [],
  };
  for (const [columnId, value] of Object.entries(group.cells)) {
    const column = columns.find((c) => c.id === columnId);
    if (!column || !column.editable) {
      out.failures.push(failureOf(group, `Column "${columnId}" is not editable on ${group.rowType}.`, columnId));
      continue;
    }
    switch (column.kind) {
      case "field":
        out.base[columnId.slice("field.".length)] = value;
        out.baseColumnIds.push(columnId);
        break;
      case "metafield":
        out.metafields.push({ columnId, column, value });
        break;
      case "option": {
        const position = column.optionPosition ?? 0;
        const cells = out.options.get(position) ?? {};
        if (column.optionField === "name") cells.name = { columnId, value };
        else cells.values = { columnId, value };
        out.options.set(position, cells);
        break;
      }
      case "variant":
        // A product row offers exactly three of these, for its ONE variant.
        if (PRODUCT_VARIANT_COLUMN_IDS.has(columnId)) {
          out.variant[columnId] = value;
        } else {
          out.failures.push(
            failureOf(group, `Column "${columnId}" is not editable on ${group.rowType}.`, columnId),
          );
        }
        break;
      case "image": {
        if (column.id === IMG_ALT_COLUMN_ID) {
          out.imageAlt = { columnId, value };
        } else {
          // A non-alt image column is never editable.
          out.failures.push(failureOf(group, `Column "${columnId}" is not editable on ${group.rowType}.`, columnId));
        }
        break;
      }
      default:
        out.failures.push(failureOf(group, `Column "${columnId}" is not editable on ${group.rowType}.`, columnId));
    }
  }
  return out;
}

// ─── Primary-save stale-foreign-translation invalidation (Phase 4b) ────────

/**
 * PLAN_BULK_EDITOR §6.6 / Phase 4b: after a PRIMARY translatable field changes,
 * its existing FOREIGN translations are stale — remove them on Shopify AND
 * locally, exactly as the single editor does (updateContent), but through the
 * ECHO-VERIFIED remove path so a silent translationsRemove no-op can never
 * orphan the storefront from the DB (the single editor skips that echo — a
 * documented CLAUDE.md violation this bulk path deliberately does NOT copy).
 *
 * GLOBAL rows only (marketId ""): a market-specific override is a deliberate,
 * separate value, so it survives a primary change — matching the single
 * editor. Metaobjects use MetaobjectTranslation; every other type uses
 * ContentTranslation.
 *
 * BEST-EFFORT: the primary save already succeeded. A failure here logs and
 * leaves the stale rows (the pre-4b behaviour, identical to a direct edit in
 * the Shopify admin) rather than failing the cell.
 */
/**
 * A resource whose PRIMARY text this save just rewrote: its digests are stale.
 *
 * `applyBulkDiff` prefetches every digest in one batched pass BEFORE the first
 * write, because that is the only way a 250-row save is affordable. But a save
 * that changes a row's primary text AND writes a translation of it holds a
 * digest that describes the text as it was — and `translationsRegister` refuses
 * one that no longer matches: "Translatable content hash is invalid", the whole
 * foreign cell lost while the primary half saved fine.
 *
 * Dropping the entry (and its one-re-fetch marker) makes the foreign path treat
 * the digest as MISSING, which it already knows how to repair: one re-fetch of
 * that resource, then the write. The unit order below puts primary groups first
 * so the re-fetch reads the text the merchant actually just saved.
 */
function markDigestsStale(deps: PersistDeps, resourceId: string): void {
  deps.digests.delete(resourceId);
  deps.digestRefetched.delete(resourceId);
}

/**
 * The MARKET overrides of a changed primary value.
 *
 * Nothing re-translates an override — every repair in this app writes global
 * rows only — so when the text it describes moves it is exactly as stale as the
 * global row beside it, and until this existed nothing removed it either. It
 * runs on the paths that did NOT hand the change to the repair; where they did,
 * the repair purges the market layer itself.
 *
 * Keys and locales are the CHANGE, not what the global lookup found: an
 * override can sit on a (locale, key) that has no global translation at all, so
 * a purge driven by that lookup would walk straight past it.
 *
 * Best-effort, like every §6.6 site — the primary write has already succeeded.
 */
async function purgeBulkMarketOverrides(
  deps: PersistDeps,
  mirror: TranslationMirror,
  refs: Array<{ resourceId: string; resourceType: string }>,
  keys: readonly string[],
  context: string,
): Promise<void> {
  try {
    const { purgeMarketOverrides } = await import("../translations/market-layer-purge.server");
    await purgeMarketOverrides({
      gateway: deps.gateway,
      mirror,
      refs,
      locales: deps.foreignLocales,
      keys,
      // What THIS save wrote on a market layer stays: which of the two row
      // groups persisted first is the client's ordering, not a decision about
      // the merchant's value.
      currentOverrides: deps.repairPlan.marketWrites,
      context,
    });
  } catch (err: unknown) {
    logger.warn("[BULK] Market-override purge could not run — those rows stay", {
      context: "Bulk",
      surface: context,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Which repair a §6.6 candidate belongs to, and record it. Returns FALSE when
 * the caller must fall back to its own purge: the group cap was reached, or the
 * row type has no repair at all.
 */
function collectRepairForKeys(
  deps: PersistDeps,
  rowType: BulkRowType,
  resourceId: string,
  keys: string[],
  opts: InvalidateOptions,
): boolean {
  // A value-shaped surface (an option name, a metafield value, an alt text, a
  // metaobject field) is translated by the GENERIC value prompt, which has to
  // be told the source language. Without a known primary locale there is
  // nothing to translate FROM, so it must fall through to the deletion here —
  // decided at COLLECTION time and not at the flush, because by then the purge
  // has already stood down and the stale text would simply survive with
  // nothing left to refresh it. The same rule the metaobject editor follows.
  if (!deps.primaryLocale && (opts.resourceTypeOverride || rowType === "metaobject")) return false;
  const retranslatable = opts.retranslatable ?? (() => true);
  const entries = keys.map((key) => ({
    resourceId,
    resourceType: opts.resourceTypeOverride ?? CONTENT_RESOURCE_TYPE_BY_ROW_TYPE[rowType],
    key,
    retranslatable: retranslatable(key),
  }));
  if (opts.resourceTypeOverride) {
    // A metafield, option or option value: its translations live on its OWN
    // gid, but the RUN belongs to the product — one Task row for everything
    // this save moved under it, exactly like the single editor's.
    return collectBulkRepair(deps.repairPlan, {
      surface: "subResource",
      ownerId: opts.ownerId ?? resourceId,
      rowType,
      entries,
    });
  }
  if (rowType === "metaobject") {
    return collectBulkRepair(deps.repairPlan, {
      surface: "metaobject",
      ownerId: resourceId,
      rowType,
      entries,
    });
  }
  // `variant` carries no translatable column at all, and `image` never reaches
  // here — invalidateStaleImageAltTranslations owns that surface.
  if (rowType === "variant" || rowType === "image") return false;
  const collected = collectBulkRepair(deps.repairPlan, {
    surface: "content",
    ownerId: resourceId,
    rowType,
    entries,
  });
  // CLAIM THE ROW NOW, not at the flush.
  //
  // A product's or collection's own fields are repaired by this save, and the
  // only thing stopping its `products/update` webhook from starting a SECOND
  // AI run for the same resource is that claim. The repair makes one when it
  // starts — but the flush is the last thing `applyBulkDiff` does, and the
  // webhook of row 1 fires the moment row 1 is written: on a save of 25 rows it
  // arrives, finds nothing claimed, and reconciles tens of seconds before the
  // flush. `retranslationsInFlight` then QUEUES our run behind it rather than
  // dropping it, so every locale is translated and registered twice on the
  // merchant's own key. Marking here is what the removed two-pool design was
  // approximating: the claim has to land with the WRITE, not with the repair.
  if (collected && (rowType === "product" || rowType === "collection")) {
    markTranslationSaved(resourceId);
  }
  return collected;
}

interface InvalidateOptions {
  /** ContentTranslation.resourceType to match — set for SUB-RESOURCES
   * (Metafield / ProductOption / ProductOptionValue), whose rows are keyed by
   * their own gid, not by the product's. */
  resourceTypeOverride?: string;
  /** The ROW this resource belongs to, when `resourceId` is not it: a
   * metafield's or an option's owning product. It is what the repair groups
   * and locks by, so the product's sub-resources share ONE run instead of one
   * per cell. */
  ownerId?: string;
  /** May the automation re-translate this key's value, or must it be removed?
   * A multi-line, list or rich-text value comes back from the generic value
   * prompt corrupted (CLAUDE.md), so its type decides. Default: yes. */
  retranslatable?: (key: string) => boolean;
  /** An image alt: what this save WROTE, handed to the repair as the value its
   *  read-back must show (M3 - a lagging read is waited for, not translated). */
  expectedAlt?: string;
  /** A sub-resource: what this save WROTE, so the own-save baseline is recorded only if the read-back shows it. */
  expectedValue?: string;
}

/**
 * `removeAndVerifyAcrossLocales` for the §6.6 sweeps, with its `userErrors`
 * evaluated. ONE call carries every changed key; a key Shopify refuses (for
 * example one that no longer exists on the resource, as with a cleared value)
 * could otherwise make the whole call remove nothing - NOT measured. A
 * userError is always logged. When it NAMES keys (a `field` path entry equal to
 * a key, or an index into `translationKeys`), exactly ONE second call carries
 * the keys that were neither named nor echoed; an error that names no key (a
 * locale, say) is only logged, because re-sending the same keys cannot change
 * the answer. `estimateCalls` charges the second call for every resource with
 * more than one key. Never throws more than the helper it wraps.
 */
async function removeAcrossLocalesResilient(
  gateway: PersistDeps["gateway"],
  resourceId: string,
  keys: string[],
  locales: string[],
): Promise<Set<string>> {
  const first = await removeAndVerifyAcrossLocales(gateway, resourceId, keys, locales, "");
  const confirmed = new Set(first.confirmedPairs);
  if (first.userErrors.length === 0) return confirmed;
  logger.warn("[BULK] translationsRemove answered userErrors", {
    context: "Bulk",
    resourceId,
    keys,
    errors: first.userErrors.map((e) => e.message).slice(0, 5),
  });
  if (keys.length < 2) return confirmed;
  const named = new Set<string>();
  for (const err of first.userErrors) {
    const path = Array.isArray(err.field) ? err.field : typeof err.field === "string" ? [err.field] : [];
    path.forEach((part, at) => {
      if (keys.includes(part)) named.add(part);
      else if (at > 0 && path[0] === "translationKeys" && /^\d+$/.test(part) && keys[Number(part)]) {
        named.add(keys[Number(part)]);
      }
    });
  }
  if (named.size === 0) return confirmed;
  const rest = keys.filter(
    (key) => !named.has(key) && !locales.some((locale) => confirmed.has(`${locale}${LOCALE_KEY_SEP}${key}`)),
  );
  if (rest.length === 0) return confirmed;
  try {
    const second = await removeAndVerifyAcrossLocales(gateway, resourceId, rest, locales, "");
    for (const pair of second.confirmedPairs) confirmed.add(pair);
    if (second.userErrors.length > 0) {
      logger.warn("[BULK] translationsRemove refused again", {
        context: "Bulk",
        resourceId,
        keys: rest,
        errors: second.userErrors.map((e) => e.message).slice(0, 3),
      });
    }
  } catch {
    // The keys stay; the next sync corrects the local rows.
  }
  return confirmed;
}

async function invalidateStaleForeignTranslations(
  deps: PersistDeps,
  rowType: BulkRowType,
  resourceId: string,
  translationKeys: string[],
  opts: InvalidateOptions = {},
): Promise<void> {
  const { db, shop, gateway, foreignLocales } = deps;
  const { resourceTypeOverride } = opts;
  let keys = [...new Set(translationKeys.filter(Boolean))];
  // FIRST, and before every gate: the prefetched digest describes the text as
  // it was a moment ago, and a foreign cell of this same save would register
  // against it and be refused.
  if (keys.length > 0) markDigestsStale(deps, resourceId);
  // An ALLOWLIST, never a denylist: a row type that is not named here — a new
  // one, or `variant`, whose ContentTranslation resourceType the reconciliation
  // never sees — must fall on the side that keeps deleting, not the one that
  // silently keeps stale content. Only a row's OWN fields on the two
  // webhook-backed types are re-translated automatically; sub-resources
  // (`resourceTypeOverride`), image alts and metaobject fields never are.
  const reconciledSurface =
    !resourceTypeOverride && (rowType === "product" || rowType === "collection");
  const mayPurge = reconciledSurface
    ? deps.purgeStaleTranslations
    : deps.purgeStaleSubResourceTranslations;
  if (keys.length === 0 || foreignLocales.length === 0) return;

  // With auto-translate on, this save is the REPAIR rather than the deletion —
  // the same answer the single editor gives for the same edit. Collected here
  // and handed over once at the end of the run (retranslate.server.ts), so a
  // product whose title and three metafields moved starts two runs, not four.
  // A refusal (the group cap) falls through to the purge below, which is
  // exactly what this surface did before.
  if (deps.policy.autoTranslateExternalChanges) {
    if (collectRepairForKeys(deps, rowType, resourceId, keys, opts)) return;
    // Refused for an option, option value or metafield (the group cap, or no
    // primary locale): the text this save wrote still has to reach the
    // sub-resource baseline, or the `products/update` webhook of this very save
    // proves our own change and starts the translation the cap refused.
    if (resourceTypeOverride) {
      try {
        const { recordOwnSubResourceBaselines } = await import("../translations/stale-translation-sync.server");
        if (opts.expectedValue !== undefined) {
          await recordOwnSubResourceBaselines(gateway, shop, [{ id: resourceId, expected: opts.expectedValue }]);
        }
      } catch {
        // best-effort
      }
    }
    // Refused (the group cap). Everything else falls back to the deletion,
    // but a `handle` the merchant opted into re-translating does NOT: it is
    // the one key whose stale translation is still a WORKING URL, and the
    // repair itself leaves every handle it cannot deliver alone rather than
    // purging it. Deleting it here would move the foreign address to the
    // primary slug with no redirect — the breakage the opt-in exists to avoid,
    // reached only because this save happened to be large.
    if (deps.policy.autoTranslateHandles && !resourceTypeOverride && rowType !== "metaobject") {
      keys = keys.filter((key) => key !== "handle");
      if (keys.length === 0) return;
    }
  }
  // Image rows keep their translations in ProductImageAltTranslation — one key
  // ("alt") on one resource, so the generic key/locale bookkeeping below would
  // be pure overhead. It dispatches BEFORE the purge gate: that function owns
  // both answers for its surface, and behind the gate its whole auto-translate
  // branch was unreachable on a shop with the deletion switched off — the one
  // surface where the switch would have done nothing at all.
  if (rowType === "image" && !resourceTypeOverride) {
    await invalidateStaleImageAltTranslations(deps, resourceId, opts.expectedAlt);
    return;
  }
  if (!mayPurge) return;

  const isMetaobject = rowType === "metaobject" && !resourceTypeOverride;
  const contentResourceType = resourceTypeOverride ?? CONTENT_RESOURCE_TYPE_BY_ROW_TYPE[rowType];

  // The market layer FIRST: it is driven by the changed keys and every
  // published locale, so it must not sit behind the global lookup's early exit.
  {
    const { contentTranslationMirror, metaobjectTranslationMirror } = await import(
      "../translations/stale-translation-sync.server"
    );
    await purgeBulkMarketOverrides(
      deps,
      isMetaobject ? metaobjectTranslationMirror(shop, new Map()) : contentTranslationMirror(shop),
      [{ resourceId, resourceType: contentResourceType }],
      keys,
      isMetaobject ? "metaobject" : contentResourceType,
    );
  }

  try {
    // EVERY foreign locale (published AND unpublished: `foreignLocales` is
    // `translationForeignLocales`), never only the ones the local mirror holds
    // a row for (M6 of docs/reviews/AUTO_TRANSLATION_GAPS.md): a translation
    // written in the Shopify admin, by another app or an importer has no mirror
    // row, and used to survive this save. ONE `translationsRemove` carries all
    // keys x all locales, so the call count equals what the mirror-driven
    // lookup cost (one per resource) -- it is just no longer skipped when the
    // mirror is empty. The echo says what Shopify REALLY deleted; a locale that
    // held nothing echoes nothing and is not an error (this sweep reports no
    // per-locale failure; an unconfirmed pair only leaves a stale LOCAL row the
    // next sync corrects). `estimateCalls` charges the call.
    const presentLocales = [...foreignLocales];
    const presentKeys = [...keys];
    const confirmedPairs = await removeAcrossLocalesResilient(gateway, resourceId, presentKeys, presentLocales);
    if (confirmedPairs.size === 0) return;
    const existing = presentLocales.flatMap((locale) => presentKeys.map((key) => ({ locale, key })));

    // Delete ONLY the rows Shopify confirmed removed, grouped per locale to
    // keep the DB round-trips down.
    const confirmedKeysByLocale = new Map<string, string[]>();
    for (const row of existing) {
      if (!confirmedPairs.has(`${row.locale}${LOCALE_KEY_SEP}${row.key}`)) continue;
      const list = confirmedKeysByLocale.get(row.locale) ?? [];
      list.push(row.key);
      confirmedKeysByLocale.set(row.locale, list);
    }
    for (const [locale, localeKeys] of confirmedKeysByLocale) {
      if (isMetaobject) {
        await db.metaobjectTranslation.deleteMany({
          where: { shop, metaobjectId: resourceId, key: { in: localeKeys }, locale, marketId: "" },
        });
      } else {
        await db.contentTranslation.deleteMany({
          where: {
            shop,
            resourceType: contentResourceType,
            resourceId,
            key: { in: localeKeys },
            locale,
            marketId: "",
          },
        });
      }
    }
  } catch (err: unknown) {
    logger.warn("[BULK] Stale foreign-translation invalidation failed — stale rows kept", {
      context: "Bulk",
      resourceId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * The image counterpart of invalidateStaleForeignTranslations: a changed
 * PRIMARY alt makes every foreign alt stale. Same rules — echo-verified removal
 * on Shopify first, local rows deleted ONLY for confirmed locales, best-effort
 * (the primary write already succeeded, so a failure here logs and keeps the
 * stale rows rather than failing the cell).
 */
async function invalidateStaleImageAltTranslations(
  deps: PersistDeps,
  mediaId: string,
  expectedAlt?: string,
): Promise<void> {
  const { db, gateway, foreignLocales } = deps;
  markDigestsStale(deps, mediaId);
  const autoTranslate = deps.policy.autoTranslateExternalChanges;
  if ((!autoTranslate && !deps.purgeStaleSubResourceTranslations) || foreignLocales.length === 0) {
    return;
  }
  try {
    // Two stores, one rule: product media mirror into
    // ProductImageAltTranslation, every other image into
    // ContentTranslation("MediaImage") — the same split the write path applies.
    const cacheRow = await imageCacheRowFor(deps, mediaId);
    const cacheId = cacheRow?.id ?? null;

    // With auto-translate on the alt is REWRITTEN rather than deleted. The two
    // stores split the group as well: product media hang their run off the
    // owning PRODUCT (one Task row however many of its images moved, under the
    // private alt-text lock), while a library image has no owning product and
    // is its own group.
    // No primary locale ⇒ no source language for the value prompt ⇒ the
    // deletion stands (see collectRepairForKeys).
    if (autoTranslate && deps.primaryLocale) {
      const entries = [
        {
          resourceId: mediaId,
          resourceType: "MediaImage",
          key: "alt",
          ...(expectedAlt !== undefined ? { expectedValue: expectedAlt } : {}),
        },
      ];
      const collected = cacheRow
        ? collectBulkRepair(deps.repairPlan, {
            surface: "productImageAlt",
            ownerId: cacheRow.productId,
            rowType: "product",
            entries,
          })
        : collectBulkRepair(deps.repairPlan, {
            surface: "libraryImageAlt",
            ownerId: mediaId,
            rowType: "image",
            entries,
          });
      if (collected) return;
    }
    // Auto-translate is on but no repair run was taken (the group cap, or no
    // primary locale): the alt this save wrote still has to reach the baseline,
    // or the `products/update` webhook of this very save proves our own change
    // and starts the translation the cap refused.
    if (autoTranslate) {
      try {
        const { recordOwnMediaAltBaselines } = await import("../translations/stale-translation-sync.server");
        await recordOwnMediaAltBaselines(gateway, deps.shop, [
          { mediaId, ...(expectedAlt !== undefined ? { expected: expectedAlt } : {}) },
        ]);
      } catch {
        // best-effort
      }
    }
    if (!deps.purgeStaleSubResourceTranslations) return;

    // The market layer, before the global lookup's early exit — two stores, the
    // same split the write path makes.
    {
      const { contentTranslationMirror, productImageAltMirror } = await import(
        "../translations/stale-translation-sync.server"
      );
      await purgeBulkMarketOverrides(
        deps,
        cacheRow
          ? productImageAltMirror(deps.shop, cacheRow.productId)
          : contentTranslationMirror(deps.shop),
        [{ resourceId: mediaId, resourceType: "MediaImage" }],
        ["alt"],
        "MediaImage",
      );
    }

    // EVERY foreign locale, not only those the mirror holds a row for (M6 of
    // docs/reviews/AUTO_TRANSLATION_GAPS.md): one call carries them all and the
    // echo says which really held a translation. Every product's row of a
    // shared medium is cleaned below through `mirrorProductMediaAlt`.
    const locales = [...foreignLocales];
    const confirmedPairs = await removeAcrossLocalesResilient(gateway, mediaId, ["alt"], locales);
    const confirmedLocales = locales.filter((locale) =>
      confirmedPairs.has(`${locale}${LOCALE_KEY_SEP}alt`),
    );
    if (confirmedLocales.length === 0) return;
    if (cacheId) {
      // Every product's row of a shared medium (`mirrorProductMediaAlt`),
      // every confirmed locale in one lookup + one deleteMany.
      await mirrorProductMediaAlt(db, { shop: deps.shop, mediaId, locale: confirmedLocales, marketId: "", value: "" });
    } else {
      await db.contentTranslation.deleteMany({
        where: {
          shop: deps.shop,
          resourceType: "MediaImage",
          resourceId: mediaId,
          marketId: "",
          locale: { in: confirmedLocales },
        },
      });
    }
  } catch (err: unknown) {
    logger.warn("[BULK] Stale image-alt invalidation failed — stale rows kept", {
      context: "Bulk",
      resourceId: mediaId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Shopify translation keys of the row's WRITTEN base/field columns that are
 * translatable — the invalidation target for a primary save. */
function translatableKeysForColumnIds(
  deps: PersistDeps,
  rowType: BulkRowType,
  columnIds: string[],
): string[] {
  const columns = deps.columnsByType[rowType];
  return columnIds
    .map((cid) => columns.find((c) => c.id === cid))
    .map((col) => (col ? translationKeyForColumn(col, rowType) : null))
    .filter((k): k is string => !!k);
}

// ─── Product row: stage 1 — base fields via productUpdate ──────────────────

/** See `PersistDeps.collectionScreen`. */
interface CollectionScreen {
  known: Map<string, boolean | null>;
  titles: Map<string, string>;
}

/**
 * The shop's collections, read ONCE per save and turned into the screening map
 * once. On the run's own `PersistDeps`, like every other per-run cache here, so
 * it lives exactly as long as the save and a later save sees fresh rule flags.
 * A failed read is dropped rather than memoised, so the next row asks again.
 */
function collectionScreenForRun(deps: PersistDeps): Promise<CollectionScreen> {
  if (deps.collectionScreen) return deps.collectionScreen;
  const request = deps.db.collection
    .findMany({
      where: { shop: deps.shop },
      select: { id: true, title: true, isSmart: true, attributesSyncedAt: true },
    })
    .then((rows) => ({
      known: new Map(rows.map((c) => [c.id, collectionAutomation(c)] as const)),
      titles: new Map(rows.map((c) => [c.id, c.title] as const)),
    }));
  deps.collectionScreen = request;
  request.catch(() => {
    if (deps.collectionScreen === request) deps.collectionScreen = undefined;
  });
  return request;
}

async function persistProductBaseFields(
  group: BulkDiffRowGroup,
  cells: ProductCellGroups,
  deps: PersistDeps,
): Promise<BulkFailure[]> {
  const { db, shop, gateway } = deps;
  const id = group.rowId;
  const failures: BulkFailure[] = [];
  const fields: Partial<Record<string, string>> = { ...cells.base };

  // Per-cell validation: an invalid cell fails ALONE and is dropped from the
  // mutation — the row's remaining base cells still save.
  if (fields.title !== undefined && fields.title.trim() === "") {
    failures.push(failureOf(group, "Title cannot be empty.", "field.title"));
    delete fields.title;
  }
  if (fields.status !== undefined) {
    const s = fields.status.trim().toUpperCase();
    if (!PRODUCT_STATUSES.has(s)) {
      failures.push(
        failureOf(
          group,
          `Invalid status "${fields.status}" — expected ACTIVE, DRAFT, UNLISTED or ARCHIVED.`,
          "field.status",
        ),
      );
      delete fields.status;
    } else {
      fields.status = s;
    }
  }

  // ── The two picker cells (COL_CATEGORY / COL_COLLECTIONS) ────────────────
  //
  // A category is a TaxonomyCategory GID or "" (none). Anything else fails at
  // the GraphQL SCHEMA level, where `userErrors` never sees it and the save
  // reads as a success while nothing was written — so it is refused HERE, per
  // cell, with `parseCategoryId`, the editor's own check.
  if (fields.category !== undefined) {
    const parsed = parseCategoryId(fields.category);
    if (!parsed.valid) {
      failures.push(
        failureOf(group, `"${fields.category}" is not a product category — pick one from the list.`, "field.category"),
      );
      delete fields.category;
    }
  }

  // Memberships are a JOIN/LEAVE DIFF against the CACHE, exactly as the
  // editor's save does it (update.actions.ts) — never a list write: a product
  // can belong to collections this shop never cached, and a list would drop
  // them. The BEFORE side never comes from the client, so a cell cannot remove
  // a membership the grid never showed.
  //
  // Two refusals ride on it. The cell's value must be GIDs and nothing else
  // (`parseGridCollectionIds` — a pasted "Sale, Winter" read leniently would be
  // saved as "leave everything"). And a RULE-BASED or never-measured
  // collection is refused in both directions by `diffCollectionMembership`:
  // Shopify rejects a manual join on one, and because `productUpdate` is
  // atomic that refusal would take this row's title and SEO edits with it. The
  // picker locks those rows; this is the server-side twin for the entrances
  // that do not go through it. What is refused is reported on the cell, and
  // whatever is left of the diff is still written.
  let membershipDiff: { toJoin: string[]; toLeave: string[] } | null = null;
  if (fields.collections !== undefined) {
    const parsed = parseGridCollectionIds(fields.collections);
    if (!parsed.ok) {
      failures.push(
        failureOf(
          group,
          `Only collections picked from the list can be saved here — "${parsed.bad[0]}" is not one. Nothing was changed.`,
          "field.collections",
        ),
      );
      delete fields.collections;
    } else {
      try {
        const cached = await db.productCollection.findMany({
          where: { shop, productId: id },
          select: { collectionId: true, collectionTitle: true, automated: true },
        });
        const screen = await collectionScreenForRun(deps);
        const diff = diffCollectionMembership(cached, parsed.ids, screen.known);
        // (4) Two refusals, two sentences, and each title under its OWN
        // reason. One sentence for both told a merchant their manual
        // collection was rule-based and sent them looking for a rule that does
        // not exist — MembershipDiff keeps the two apart for exactly that.
        const titleOf = (ref: string) =>
          cached.find((c) => c.collectionId === ref)?.collectionTitle || screen.titles.get(ref) || ref;
        const quoted = (refs: string[]) => refs.map((ref) => `"${titleOf(ref)}"`).join(", ");
        const reasons: string[] = [];
        if (diff.refusedAutomated.length > 0) {
          reasons.push(`Not changed: ${quoted(diff.refusedAutomated)} — a rule-based collection decides its own members.`);
        }
        if (diff.refusedUnknown.length > 0) {
          reasons.push(
            `Not changed: ${quoted(diff.refusedUnknown)} — not loaded from Shopify yet; resync the collections first.`,
          );
        }
        if (reasons.length > 0) failures.push(failureOf(group, reasons.join(" "), "field.collections"));
        if (diff.toJoin.length > 0 || diff.toLeave.length > 0) {
          membershipDiff = { toJoin: diff.toJoin, toLeave: diff.toLeave };
        } else {
          // Nothing left to send — refused, or the cache already says so.
          // Keeping the field would run `productUpdate` with only an id and
          // report a save of nothing.
          delete fields.collections;
        }
      } catch (err: unknown) {
        failures.push(
          failureOf(group, err instanceof Error ? err.message : String(err), "field.collections"),
        );
        delete fields.collections;
      }
    }
  }

  // Partial SEO clobber guard: productUpdate treats `seo` as a unit —
  // sending only `title` wipes the existing description (and vice versa).
  // When only one half is dirty, the untouched half is the LIVE value from Shopify
  // (`loadLiveSeoHalves`, one batched read per run; the local cache may be older and
  // must never be written over Shopify). When it could not be read the SEO cells are
  // REFUSED per cell (`seoOtherHalfUnreadable`, worded on the page) and the rest of the
  // row still saves. A half that is empty in Shopify is omitted, never sent as "".
  const partialSeo = (fields.seoTitle !== undefined) !== (fields.seoDescription !== undefined);
  let untouchedSeo: LiveSeoHalves | null = null;
  if (partialSeo) {
    untouchedSeo = deps.liveSeo.get(id) ?? null;
    if (!untouchedSeo) {
      const dirtyHalf = fields.seoTitle !== undefined ? "field.seoTitle" : "field.seoDescription";
      failures.push(failureOf(group, SEO_OTHER_HALF_UNREADABLE, dirtyHalf));
      delete fields.seoTitle;
      delete fields.seoDescription;
    }
  }

  const remainingColumnIds = cells.baseColumnIds.filter(
    (columnId) => fields[columnId.slice("field.".length)] !== undefined,
  );
  if (remainingColumnIds.length === 0) return failures;

  // §Phase 3.3 — read the old handle before productUpdate replaces it.
  const capturedHandle = await captureHandleForRedirect(group, fields.handle, deps);

  try {
    // Minimal partial productUpdate — only the fields that changed are sent,
    // so everything else is left untouched by Shopify (omitted GraphQL input
    // fields = "no change").
    const input: Record<string, unknown> = { id };
    if (fields.title !== undefined) input.title = fields.title;
    if (fields.handle !== undefined) input.handle = fields.handle;
    if (fields.descriptionHtml !== undefined) input.descriptionHtml = fields.descriptionHtml;
    if (fields.productType !== undefined) input.productType = fields.productType;
    if (fields.status !== undefined) input.status = fields.status;
    // §Phase 3.6. `tags` goes through the SAME parser as the single editor —
    // trimmed, empties dropped, case-insensitively de-duplicated — because
    // Shopify stores them that way and a grid cell full of stray commas would
    // otherwise report a change on every subsequent save.
    if (fields.vendor !== undefined) input.vendor = fields.vendor;
    if (fields.tags !== undefined) input.tags = parseTagList(fields.tags);
    // "" is the theme's DEFAULT template, which Shopify expresses as null —
    // the same rule `attributeInputFor` applies for the other four row types.
    // Collapsing the two is how a field stops being clearable.
    if (fields.templateSuffix !== undefined) {
      input.templateSuffix = fields.templateSuffix.trim() || null;
    }
    // null is meaningful: it takes the product OUT of the taxonomy.
    if (fields.category !== undefined) input.category = parseCategoryId(fields.category).id;
    if (membershipDiff?.toJoin.length) input.collectionsToJoin = membershipDiff.toJoin;
    if (membershipDiff?.toLeave.length) input.collectionsToLeave = membershipDiff.toLeave;
    const wroteCategory = fields.category !== undefined;
    const wroteMembership = membershipDiff !== null;
    if (fields.seoTitle !== undefined || fields.seoDescription !== undefined) {
      input.seo = {
        title: fields.seoTitle !== undefined ? fields.seoTitle : untouchedSeo?.title,
        description: fields.seoDescription !== undefined ? fields.seoDescription : untouchedSeo?.description,
      };
    }
    // `product { id handle tags }` is the echo the mirror and the redirect
    // read. Shopify normalises both of these — tags are trimmed and
    // case-collapsed, and a handle is slugified ("Summer Sale" is stored as
    // "summer-sale") — so the value this app SENT is not the value the shop
    // holds. Mirroring or redirecting to the sent one records a handle that
    // does not exist, and (per §Phase 3.3) a redirect onto a live page's own
    // path makes that page unreachable.
    //
    // The prose stays out here on purpose: a `#` comment inside the document
    // travels to Shopify (see the GraphQL-comment gotcha in CLAUDE.md).
    const response = await gateway.graphql(
      `#graphql
        mutation seoBulkMetaProductUpdate($input: ProductInput!) {
          productUpdate(input: $input) {
            product {
              id
              handle
              tags
              templateSuffix
              ${wroteCategory ? "category { id fullName name }" : ""}
              ${wroteMembership ? PRODUCT_COLLECTIONS_SELECTION : ""}
            }
            userErrors { field message }
          }
        }`,
      { variables: { input } },
    );
    const data = (await response.json()) as {
      data?: {
        productUpdate?: {
          product?: {
            id: string;
            handle?: string;
            tags?: string[];
            templateSuffix?: string | null;
            category?: { id?: string; fullName?: string | null; name?: string | null } | null;
            collections?: ShopifyProductCollections | null;
          } | null;
          userErrors?: { field?: string[] | string; message: string }[];
        };
      };
      errors?: { message?: string }[];
    };
    // A SCHEMA-level GraphQL error (unknown enum value, wrong variable type)
    // comes back as HTTP 200 with a top-level `errors` array and `data: null`
    // — it never reaches `userErrors`. ShopifyApiGateway deliberately
    // logs-and-continues on non-throttle GraphQL errors and still resolves
    // `{ ok: true }`, so without this check the mutation reads as a success:
    // the DB cache below would be written with a value Shopify never stored,
    // and `invalidateStaleForeignTranslations` would delete foreign
    // translations for a primary change that never landed. That is exactly the
    // false-success pattern CLAUDE.md exists to prevent. Reachable in practice
    // via `status`: it is the only base field whose value can be invalid at the
    // schema level (e.g. UNLISTED against a pre-2025-10 `SHOPIFY_API_VERSION`).
    const gqlErrors = data.errors ?? [];
    if (gqlErrors.length > 0) throw new Error(gqlErrors[0]?.message || "GraphQL error");
    if (!data.data?.productUpdate) throw new Error("productUpdate returned no payload");
    const userErrors = data.data.productUpdate.userErrors ?? [];
    if (userErrors.length > 0) throw new Error(userErrors[0].message);

    const echoedProduct = data.data.productUpdate.product ?? null;

    const dbData: Record<string, unknown> = { lastSyncedAt: new Date() };
    // The two picker cells have no 1:1 Prisma column — `category` is split
    // into `categoryId`/`categoryName` below and `collections` is a RELATION —
    // so copying their strings across would fail the whole row.
    for (const key of Object.keys(fields)) {
      if (key === "category" || key === "collections") continue;
      dbData[key] = fields[key];
    }
    // The taxonomy, from the ECHO: `fullName` is the whole path, which is what
    // the picker labels the category with. Cleared ⇒ Shopify reports
    // `category: null`, which mirrors as null.
    //
    // (5) The echo rule decides whether there IS anything to mirror. A payload
    // that did not carry the `category` key at all (`product: null`, a
    // throttled partial answer) confirms nothing — mirroring it as "no
    // category" would wipe the cache over a write nobody confirmed, and the
    // grid would show "Not set" for a product that still has one. The cell is
    // reported instead, so the merchant's pick stays on screen to save again.
    const categoryConfirmed = !!echoedProduct && "category" in echoedProduct;
    if (wroteCategory && categoryConfirmed) {
      dbData.categoryId = echoedProduct?.category?.id ?? null;
      dbData.categoryName = echoedProduct?.category?.fullName ?? echoedProduct?.category?.name ?? null;
    } else if (wroteCategory) {
      failures.push(
        failureOf(group, "Shopify did not confirm the category — nothing was changed locally. Save again.", "field.category"),
      );
    }
    // Membership, rebuilt from the ECHO the way the editor's save and all three
    // sync sites do it. `productCollectionRows` answers null for an echo that
    // did not carry the block, which SKIPS the rebuild rather than wiping the
    // memberships — "member of nothing" must never come from a missing field.
    const membership = wroteMembership
      ? productCollectionRows(shop, id, echoedProduct?.collections)
      : null;
    if (membership) dbData.hasMoreCollections = membership.hasMore;
    // The same rule for the memberships: no echoed block, no rebuild — and a
    // cell that says so rather than one that looks saved.
    if (wroteMembership && !membership) {
      failures.push(
        failureOf(
          group,
          "Shopify did not confirm the collections — nothing was changed locally. Save again.",
          "field.collections",
        ),
      );
    }
    // The handle Shopify STORED, not the cell that was typed: Shopify
    // slugifies it, so mirroring the raw cell would leave the cache claiming a
    // handle the shop does not serve — and the grid reads that cache back.
    if (fields.handle !== undefined && echoedProduct?.handle) dbData.handle = echoedProduct.handle;
    // §Phase 3.6 — `tags` is a Prisma scalar LIST, not a string: the 1:1 copy
    // above would hand Prisma the comma-joined cell and fail the whole row.
    // Taken from Shopify's ECHO where there is one, because Shopify normalises
    // tags (trim, case-collapse) and the cache is what the grid reads back.
    if (fields.tags !== undefined) {
      const echoedTags = echoedProduct?.tags;
      dbData.tags = Array.isArray(echoedTags) ? echoedTags : parseTagList(fields.tags);
    }
    // Prisma's column is nullable and "" is not the same value as "no custom
    // template" — the 1:1 copy above would store the empty string and the grid
    // would read it back as a suffix the theme does not have. Taken from the
    // ECHO, like the handle and the tags beside it.
    if (fields.templateSuffix !== undefined) {
      dbData.templateSuffix =
        echoedProduct && "templateSuffix" in echoedProduct
          ? echoedProduct.templateSuffix ?? null
          : fields.templateSuffix.trim() || null;
    }
    // ONE transaction when the memberships are rebuilt, exactly as the editor
    // does it: a connection blip between the delete and the createMany would
    // otherwise leave the product cached as a member of NOTHING while the save
    // reports success — and the picker would then render that as a confident
    // "in no collections".
    // The cache mirror can fail after Shopify CONFIRMED the write (a product
    // sync recreating the row at that moment). The invalidation / repair and
    // the redirect hang on the confirmed write, so they run regardless and the
    // mirror's error is re-thrown afterwards (M9 of
    // docs/reviews/AUTO_TRANSLATION_GAPS.md).
    let mirrorError: unknown = null;
    try {
      if (membership) {
        await db.$transaction(async (tx) => {
          await tx.product.update({ where: { shop_id: { shop, id } }, data: dbData });
          await tx.productCollection.deleteMany({ where: { shop, productId: id } });
          if (membership.rows.length > 0) {
            await tx.productCollection.createMany({ data: membership.rows, skipDuplicates: true });
          }
        });
      } else {
        await db.product.update({ where: { shop_id: { shop, id } }, data: dbData });
      }
    } catch (err: unknown) {
      mirrorError = err;
    }

    // Phase 4b: the changed primary fields' foreign translations are now stale.
    await invalidateStaleForeignTranslations(deps, "product", id, translatableKeysForColumnIds(deps, "product", remainingColumnIds));

    // §Phase 3.3 — only now, with the write confirmed: a redirect to a handle
    // Shopify never stored would point the old URL at a 404.
    await finishBulkHandleRedirect(capturedHandle, echoedProduct?.handle ?? fields.handle, group, deps);
    if (mirrorError) throw mirrorError;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    // productUpdate is one atomic mutation over every base cell — attribute
    // the failure to each of them so the UI keeps their edits.
    //
    // A cell that ALREADY carries a failure (the memberships' refusal note) is
    // extended, never joined by a second entry: the grid keys failures by cell,
    // so the later one would replace the earlier and the merchant would lose
    // either why a collection was kept or why the save failed.
    for (const columnId of remainingColumnIds) {
      const existing = failures.find((f) => f.columnId === columnId && f.rowId === group.rowId);
      if (existing) existing.message = `${existing.message} ${message}`;
      else failures.push(failureOf(group, message, columnId));
    }
  }
  return failures;
}

// ─── Product row: stage 2 — metafields via metafieldsSet/metafieldsDelete ──

async function persistProductMetafields(
  group: BulkDiffRowGroup,
  cells: ProductCellGroups,
  deps: PersistDeps,
): Promise<BulkFailure[]> {
  const { db, shop, gateway } = deps;
  const productId = group.rowId;
  const failures: BulkFailure[] = [];

  interface SetEntry {
    columnId: string;
    input: { ownerId: string; namespace: string; key: string; type: string; value: string };
  }
  interface DeleteEntry {
    columnId: string;
    identifier: { ownerId: string; namespace: string; key: string };
  }
  const sets: SetEntry[] = [];
  const deletes: DeleteEntry[] = [];

  for (const { columnId, column, value } of cells.metafields) {
    const namespace = column.metafieldNamespace ?? "";
    const key = column.metafieldKey ?? "";
    const type = column.metafieldType ?? "";
    if (!namespace || !key || !type) {
      failures.push(failureOf(group, `Metafield column "${columnId}" is missing its definition.`, columnId));
      continue;
    }
    if (value === "") {
      // Clearing = metafieldsDelete with the {ownerId, namespace, key}
      // identifier (Plan §14 no. 4) — metafieldsSet with "" is rejected by
      // Shopify ("Value can't be blank"), the same trap as
      // title_tag/description_tag in CLAUDE.md.
      deletes.push({ columnId, identifier: { ownerId: productId, namespace, key } });
      continue;
    }
    let outgoing = value;
    if (type === METAFIELD_TYPE_LIST_SINGLE_LINE) {
      const parsed = parseListMetafieldInput(value);
      if (!parsed.ok) {
        failures.push(
          failureOf(group, "List values must not be empty — separate values with | and remove empty entries.", columnId),
        );
        continue;
      }
      outgoing = JSON.stringify(parsed.values);
    }
    // {ownerId, namespace, key, type, value} — NOT the single editor's
    // {id, value} form: an empty grid cell is the normal case, so the save
    // must be able to CREATE the metafield, and §14 makes `type` mandatory
    // for creation without a definition. Upsert semantics per Shopify.
    sets.push({ columnId, input: { ownerId: productId, namespace, key, type, value: outgoing } });
  }

  // All dirty metafields of ONE product in ONE call, chunked at Shopify's
  // 25-input limit (§4.4/§14).
  for (const setChunk of chunk(sets, METAFIELDS_SET_CHUNK)) {
    try {
      const response = await gateway.graphql(METAFIELDS_SET, {
        variables: { metafields: setChunk.map((s) => s.input) },
      });
      const data = (await response.json()) as {
        data?: {
          metafieldsSet?: {
            metafields?: { id: string; namespace: string; key: string; value: string; type: string }[] | null;
            userErrors?: { field?: string[] | string; message: string }[];
          };
        };
      };
      const userErrors = data.data?.metafieldsSet?.userErrors ?? [];
      if (userErrors.length > 0) {
        // metafieldsSet is atomic per call — one bad input fails the whole
        // chunk. Cells named in a userError field path ("metafields.N.…")
        // get the specific message; the rest get the atomicity explanation.
        const messageByIndex = new Map<number, string>();
        for (const err of userErrors) {
          const path = Array.isArray(err.field) ? err.field : typeof err.field === "string" ? [err.field] : [];
          const index = path.map((p) => parseInt(p, 10)).find((n) => Number.isInteger(n) && n >= 0);
          if (index !== undefined && index < setChunk.length) messageByIndex.set(index, err.message);
        }
        setChunk.forEach((entry, index) => {
          failures.push(
            failureOf(
              group,
              messageByIndex.get(index) ??
                (messageByIndex.size > 0
                  ? "Not saved — another metafield in the same call failed (Shopify applies the call atomically)."
                  : userErrors[0].message),
              entry.columnId,
            ),
          );
        });
        continue;
      }
      // Echo check: only values Shopify confirmed go into the DB mirror —
      // userErrors: [] alone is NOT success (CLAUDE.md invariant).
      const echoed = data.data?.metafieldsSet?.metafields ?? [];
      for (const entry of setChunk) {
        const echo = echoed?.find(
          (m) => m.namespace === entry.input.namespace && m.key === entry.input.key,
        );
        if (!echo) {
          failures.push(failureOf(group, "Shopify did not confirm the metafield write.", entry.columnId));
          continue;
        }
        // Shop-scoped mirror: an upsert cannot carry a relation filter in its
        // `where`, so the existing row is looked up WITH the shop first. A row
        // under that id that belongs to another shop's product is never
        // touched — the cell fails instead of writing across tenants.
        const existingMetafield = await db.productMetafield.findUnique({
          where: { id: echo.id },
          select: { id: true, product: { select: { shop: true } } },
        });
        if (existingMetafield && existingMetafield.product?.shop !== shop) {
          failures.push(failureOf(group, "Shopify confirmed the metafield, but its cache row belongs to another shop.", entry.columnId));
          continue;
        }
        // The cache mirror may fail after Shopify CONFIRMED the write; the
        // invalidation below hangs on the confirmed write (M9 of
        // docs/reviews/AUTO_TRANSLATION_GAPS.md), the failure is still reported.
        try {
          if (existingMetafield) {
            await db.productMetafield.update({
              where: { id: echo.id },
              data: { value: echo.value, type: echo.type },
            });
          } else {
            await db.productMetafield.create({
              data: {
                id: echo.id,
                productId,
                namespace: echo.namespace,
                key: echo.key,
                value: echo.value,
                type: echo.type,
              },
            });
          }
          // A CLEARED SLOT of this namespace/key (product-metafields.shared.ts)
          // has a real row again and goes, or the editor's card shows the
          // field twice.
          await dropSupersededMetafieldSlots(db, {
            shop,
            productId,
            namespace: echo.namespace,
            key: echo.key,
            keepId: echo.id,
          });
        } catch (mirrorErr: unknown) {
          failures.push(
            failureOf(group, mirrorErr instanceof Error ? mirrorErr.message : String(mirrorErr), entry.columnId),
          );
        }
        // The metafield's own foreign translations are now stale (§6.6) — they
        // live on the METAFIELD gid, so they need their own invalidation.
        await invalidateStaleForeignTranslations(deps, "product", echo.id, ["value"], {
          resourceTypeOverride: "Metafield",
          expectedValue: echo.value,
          // The RUN belongs to the product, not to this metafield.
          ownerId: group.rowId,
          // Only a single-line text survives the generic value prompt — a
          // multi-line value comes back flattened and a list comes back as
          // rewritten JSON, both echo-confirmed, i.e. corruption recorded as
          // a success (CLAUDE.md). Anything else is REMOVED, not translated.
          retranslatable: () => isBatchTranslatableValueType(echo.type),
        });
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      for (const entry of setChunk) failures.push(failureOf(group, message, entry.columnId));
    }
  }

  // Same 25-input chunking as metafieldsSet (Finding 9) — metafieldsDelete
  // shares Shopify's per-call input limit.
  for (const deleteChunk of chunk(deletes, METAFIELDS_SET_CHUNK)) {
    try {
      const response = await gateway.graphql(METAFIELDS_DELETE, {
        variables: { metafields: deleteChunk.map((d) => d.identifier) },
      });
      const data = (await response.json()) as {
        data?: {
          metafieldsDelete?: {
            deletedMetafields?: { ownerId: string; namespace: string; key: string }[] | null;
            userErrors?: { field?: string[] | string; message: string }[];
          };
        };
      };
      const userErrors = data.data?.metafieldsDelete?.userErrors ?? [];
      if (userErrors.length > 0) {
        for (const entry of deleteChunk) failures.push(failureOf(group, userErrors[0].message, entry.columnId));
      } else {
        // Delete-echo check (CLAUDE.md): only remove the local row when
        // Shopify confirmed the removal — otherwise state diverges.
        const echoed = data.data?.metafieldsDelete?.deletedMetafields ?? [];
        for (const entry of deleteChunk) {
          const confirmed = echoed?.some(
            (d) => d.namespace === entry.identifier.namespace && d.key === entry.identifier.key,
          );
          if (!confirmed) {
            failures.push(failureOf(group, "Shopify did not confirm the metafield removal.", entry.columnId));
            continue;
          }
          // The metafield is gone — so are its translations. Delete the local
          // rows by gid; Shopify removed them with the metafield itself, so
          // there is nothing to confirm remotely. The cache row itself is KEPT
          // as a cleared slot (value ""), the same rule as the product
          // editor's card: there it is what keeps the field on screen so a
          // new value can be typed. This grid never reads a slot (its loader
          // filters `value: ""`), so nothing changes here.
          const formerIds = await keepClearedMetafieldSlot(db, {
            shop,
            productId,
            namespace: entry.identifier.namespace,
            key: entry.identifier.key,
          });
          if (formerIds.length > 0) {
            await db.contentTranslation.deleteMany({
              where: { shop, resourceId: { in: formerIds }, resourceType: "Metafield" },
            });
          }
        }
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      for (const entry of deleteChunk) failures.push(failureOf(group, message, entry.columnId));
    }
  }

  return failures;
}

// ─── Product row: stage 3 — options via productOptionUpdate ────────────────

async function persistProductOptions(
  group: BulkDiffRowGroup,
  cells: ProductCellGroups,
  deps: PersistDeps,
): Promise<BulkFailure[]> {
  const { db, shop, gateway } = deps;
  const productId = group.rowId;
  const failures: BulkFailure[] = [];

  // One productOptionUpdate call PER dirty option — the mutation is
  // option-shaped (§4.4 no. 3).
  for (const [position, optionCells] of cells.options) {
    const columnIds = [optionCells.name?.columnId, optionCells.values?.columnId].filter(
      (c): c is string => !!c,
    );
    const failAll = (message: string) => {
      for (const columnId of columnIds) failures.push(failureOf(group, message, columnId));
    };

    const option = await db.productOption.findFirst({ where: { productId, position, product: { shop } } });
    if (!option) {
      failAll(`This product has no option at position ${position}.`);
      continue;
    }
    // Linked options are FULLY read-only — name included (Plan §14 no. 5).
    if (option.linkedMetafieldKey) {
      failAll("This option is linked to metaobjects and cannot be edited here — use the single-item editor.");
      continue;
    }

    const optionInput: { id: string; name?: string } = { id: option.id };
    const validColumnIds: string[] = [];

    if (optionCells.name) {
      const name = optionCells.name.value.trim();
      if (name === "") {
        failures.push(failureOf(group, "Option name cannot be empty.", optionCells.name.columnId));
      } else {
        optionInput.name = name;
        validColumnIds.push(optionCells.name.columnId);
      }
    }

    let valueUpdates: { id: string; name: string }[] | undefined;
    if (optionCells.values) {
      const valuesColumnId = optionCells.values.columnId;
      // Existing values: both storage formats ([{id,name}] and legacy
      // ["string"]) parse — same as sub-resources.action.ts. Only entries
      // WITH GIDs can be mapped positionally onto productOptionUpdate.
      let existing: { id: string; name: string }[] = [];
      try {
        const parsed: unknown = JSON.parse(option.values || "[]");
        if (Array.isArray(parsed)) {
          existing = parsed.map((v: unknown) =>
            typeof v === "string"
              ? { id: "", name: v }
              : { id: String((v as { id?: unknown }).id ?? ""), name: String((v as { name?: unknown }).name ?? "") },
          );
        }
      } catch {
        existing = [];
      }
      if (existing.length === 0 || existing.some((v) => v.id === "")) {
        failures.push(
          failureOf(group, "Option values have no Shopify ids in the cache — resync this product first.", valuesColumnId),
        );
      } else {
        const newNames = optionCells.values.value.split("|").map((v) => v.trim());
        if (newNames.some((v) => v === "")) {
          failures.push(failureOf(group, "Option values must not be empty — separate values with |.", valuesColumnId));
        } else if (newNames.length !== existing.length) {
          // Adding/removing values is deliberately impossible in the grid —
          // it cascades into variants and belongs to the guided single-item
          // editor (Plan §4.2). The counts must match.
          failures.push(
            failureOf(
              group,
              `This option has ${existing.length} value(s), but ${newNames.length} were provided. Values can only be renamed here, not added or removed.`,
              valuesColumnId,
            ),
          );
        } else {
          valueUpdates = existing
            .map((v, i) => ({ id: v.id, name: newNames[i] }))
            .filter((v, i) => v.name !== existing[i].name);
          validColumnIds.push(valuesColumnId);
        }
      }
    }

    if (validColumnIds.length === 0) continue;
    if (optionInput.name === undefined && (!valueUpdates || valueUpdates.length === 0)) continue;

    try {
      const response = await gateway.graphql(PRODUCT_OPTION_UPDATE, {
        variables: {
          productId,
          option: optionInput,
          ...(valueUpdates && valueUpdates.length > 0 ? { optionValuesToUpdate: valueUpdates } : {}),
        },
      });
      const data = (await response.json()) as {
        data?: {
          productOptionUpdate?: {
            product?: { options?: { id: string; name?: string; values?: string[] }[] } | null;
            userErrors?: { field?: string[] | string; message: string }[];
          };
        };
      };
      const userErrors = data.data?.productOptionUpdate?.userErrors ?? [];
      if (userErrors.length > 0) {
        for (const columnId of validColumnIds) failures.push(failureOf(group, userErrors[0].message, columnId));
        continue;
      }

      // Echo check (not just userErrors:[]): confirm Shopify echoed the target
      // option back with the values we sent — a silent no-op would otherwise be
      // mirrored to the DB as success (same guard as the metafield/variant
      // paths). The echoed `values` carries all value names; a landed rename
      // must show the new name (valueUpdates only holds actually-changed names).
      const echoedOption = data.data?.productOptionUpdate?.product?.options?.find((o) => o.id === option.id);
      const nameEchoed = optionInput.name === undefined || echoedOption?.name === optionInput.name;
      const valuesEchoed =
        !valueUpdates || valueUpdates.every((v) => (echoedOption?.values ?? []).includes(v.name));
      if (!echoedOption || !nameEchoed || !valuesEchoed) {
        for (const columnId of validColumnIds) {
          failures.push(failureOf(group, "Shopify did not confirm the option update.", columnId));
        }
        continue;
      }

      // Mirror into the local DB (same as sub-resources.action.ts) — the
      // loader reads name/values from ProductOption; without this the
      // post-save revalidation snaps back to the stale row.
      const dbData: { name?: string; values?: string } = {};
      if (optionInput.name !== undefined) dbData.name = optionInput.name;
      if (valueUpdates && valueUpdates.length > 0) {
        let parsed: unknown[] = [];
        try {
          const raw: unknown = JSON.parse(option.values || "[]");
          parsed = Array.isArray(raw) ? raw : [];
        } catch {
          parsed = [];
        }
        const nameById = new Map(valueUpdates.map((v) => [v.id, v.name]));
        dbData.values = JSON.stringify(
          parsed.map((v) => {
            if (typeof v === "string") return v; // legacy — unreachable here (guarded above), kept defensive
            const entry = v as { id?: string };
            return entry.id && nameById.has(entry.id) ? { ...entry, name: nameById.get(entry.id) } : v;
          }),
        );
      }
      // A failing cache mirror (a product sync recreating the rows) must not
      // skip the invalidation below: it hangs on the CONFIRMED Shopify write
      // (M9 of docs/reviews/AUTO_TRANSLATION_GAPS.md). Re-thrown afterwards.
      let optionMirrorError: unknown = null;
      if (Object.keys(dbData).length > 0) {
        try {
          await db.productOption.update({ where: { id: option.id }, data: dbData });
        } catch (mirrorErr: unknown) {
          optionMirrorError = mirrorErr;
        }
      }

      // §6.6: a renamed option (or option value) makes ITS OWN foreign
      // translations stale — they live on the ProductOption /
      // ProductOptionValue gid, so each one is invalidated separately.
      if (optionInput.name !== undefined) {
        await invalidateStaleForeignTranslations(deps, "product", option.id, ["name"], {
          resourceTypeOverride: "ProductOption",
          expectedValue: optionInput.name,
          ownerId: group.rowId,
        });
      }
      for (const update of valueUpdates ?? []) {
        await invalidateStaleForeignTranslations(deps, "product", update.id, ["name"], {
          resourceTypeOverride: "ProductOptionValue",
          expectedValue: update.name,
          ownerId: group.rowId,
        });
      }
      if (optionMirrorError) throw optionMirrorError;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      for (const columnId of validColumnIds) failures.push(failureOf(group, message, columnId));
    }
  }

  return failures;
}

// ─── Product row: stage 4 — main-image alt-text via productUpdateMedia ─────

/**
 * ONE productUpdateMedia call for ONE medium, with echo verification.
 * Returns an error message, or null on success.
 *
 * DELIBERATELY productUpdateMedia (Plan §14 no. 3): the mutation is deprecated
 * in favour of fileUpdate, but fileUpdate requires the write_files scope →
 * re-consent of every installed merchant (§11 no-go). This is also the existing
 * alt-text write path of the app (app/actions/product/update.actions.ts).
 * Revisit only when a scope event happens anyway.
 *
 * Shared by the product row's `img.alt` column and the IMAGE row type, so both
 * write through the same mutation and the same echo rule.
 */
async function writeMediaAltText(
  deps: PersistDeps,
  productId: string,
  mediaId: string,
  value: string,
): Promise<string | null> {
  try {
    const response = await deps.gateway.graphql(
      `#graphql
        mutation bulkEditorUpdateMedia($media: [UpdateMediaInput!]!, $productId: ID!) {
          productUpdateMedia(media: $media, productId: $productId) {
            media {
              alt
              mediaErrors { code details message }
            }
            mediaUserErrors { field message }
          }
        }`,
      {
        variables: {
          productId,
          // Empty string clears the alt-text on Shopify (null means "don't
          // change") — same contract as the single editor's write path.
          media: [{ id: mediaId, alt: value }],
        },
      },
    );
    const data = (await response.json()) as {
      data?: {
        productUpdateMedia?: {
          media?: { alt?: string | null; mediaErrors?: { message: string }[] }[] | null;
          mediaUserErrors?: { field?: string[] | string; message: string }[];
        };
      };
    };
    const payload = data.data?.productUpdateMedia;
    const mediaUserErrors = payload?.mediaUserErrors ?? [];
    if (mediaUserErrors.length > 0) return mediaUserErrors[0].message;
    const mediaErrors = payload?.media?.[0]?.mediaErrors ?? [];
    if (mediaErrors.length > 0) return mediaErrors[0].message;
    // Echo check (not just "media non-empty"): productUpdateMedia can accept
    // the call with empty mediaErrors yet leave the alt untouched — the silent
    // no-op class this module guards against everywhere else. Shopify returns
    // null for a cleared alt, which our empty-string input normalizes to.
    const echoedAlt = payload?.media?.[0]?.alt ?? "";
    if (!payload?.media || payload.media.length === 0 || echoedAlt !== value) {
      return "Shopify did not confirm the alt-text write.";
    }
    return null;
  } catch (err: unknown) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * ONE fileUpdate call for ONE MediaImage, with echo verification. Returns an
 * error message, or null on success.
 *
 * This is the path for images OUTSIDE the product catalogue (files library,
 * theme, metaobject references): productUpdateMedia is product-scoped and
 * cannot address them. It needs the `write_files` scope, which the app declares
 * since the image row type shipped — before that, the scope was deliberately
 * avoided (it forces every installed merchant to re-consent) and those alts
 * were read-only.
 *
 * Product media deliberately keep productUpdateMedia: it is the app's
 * established, tested path and the single editor uses the same one.
 */
async function writeFileAltText(
  deps: PersistDeps,
  mediaId: string,
  value: string,
): Promise<string | null> {
  try {
    const response = await deps.gateway.graphql(
      `#graphql
        mutation bulkEditorFileUpdate($files: [FileUpdateInput!]!) {
          fileUpdate(files: $files) {
            files {
              ... on MediaImage { id alt }
            }
            userErrors { field message code }
          }
        }`,
      // Empty string clears the alt (null would mean "don't change") — the same
      // contract writeMediaAltText uses.
      { variables: { files: [{ id: mediaId, alt: value }] } },
    );
    const data = (await response.json()) as {
      data?: {
        fileUpdate?: {
          files?: { id?: string; alt?: string | null }[] | null;
          userErrors?: { field?: string[] | string; message: string; code?: string }[];
        };
      };
      errors?: { message: string }[];
    };
    if (data.errors && data.errors.length > 0) return data.errors[0].message;
    const userErrors = data.data?.fileUpdate?.userErrors ?? [];
    if (userErrors.length > 0) return userErrors[0].message;
    // Echo check — same rule as every other write in this module: a call
    // Shopify accepted without storing anything is the silent no-op class.
    const echoed = data.data?.fileUpdate?.files?.find((f) => f.id === mediaId);
    if (!echoed || (echoed.alt ?? "") !== value) {
      return "Shopify did not confirm the alt-text write.";
    }
    return null;
  } catch (err: unknown) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * Runs the §6.6 alt invalidation / repair after a CONFIRMED Shopify alt write
 * and never lets its failure (or the cache mirror's) hide it. The invalidation
 * itself is best-effort and logs; this wrapper only guarantees the call is not
 * skipped by an earlier cache failure and cannot throw into the cell result.
 */
async function invalidateAfterConfirmedWrite(deps: PersistDeps, mediaId: string, expectedAlt?: string): Promise<void> {
  try {
    await invalidateStaleForeignTranslations(deps, "image", mediaId, ["alt"], {
      ...(expectedAlt !== undefined ? { expectedAlt } : {}),
    });
  } catch (err: unknown) {
    logger.warn("[BULK] Alt invalidation threw after a confirmed write — stale rows kept", {
      context: "Bulk",
      resourceId: mediaId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function persistProductImageAlt(
  group: BulkDiffRowGroup,
  cells: ProductCellGroups,
  deps: PersistDeps,
): Promise<BulkFailure[]> {
  const { db, shop, gateway } = deps;
  const productId = group.rowId;
  const imageAlt = cells.imageAlt;
  if (!imageAlt) return [];
  const failures: BulkFailure[] = [];
  const fail = (message: string) => failures.push(failureOf(group, message, imageAlt.columnId));

  // Main image = lowest position — the same image the loader resolved.
  const image = await db.productImage.findFirst({
    where: { productId, product: { shop } },
    orderBy: { position: "asc" },
  });
  if (!image) {
    fail("This product has no image.");
    return failures;
  }
  if (!image.mediaId) {
    fail("The image has no Shopify media id in the cache — resync this product first.");
    return failures;
  }

  const error = await writeMediaAltText(deps, productId, image.mediaId, imageAlt.value);
  if (error) {
    fail(error);
    return failures;
  }

  try {
    // DB mirror WITH altTextModifiedAt (Plan §4.3/§10.3): the product sync
    // preserves alt-texts younger than PRESERVE_WINDOW_MS (5 min,
    // product-sync.service.ts) — without the stamp, the products/update
    // webhook triggered by OUR OWN write would overwrite the fresh value.
    await db.productImage.update({
      where: { id: image.id },
      data: { altText: imageAlt.value, altTextModifiedAt: new Date() },
    });
    // The grid thumbnail + product list read Product.featuredImageAlt — the
    // main image (position 0) is the featured image, keep it in step.
    await db.product.update({
      where: { shop_id: { shop, id: productId } },
      data: { featuredImageAlt: imageAlt.value },
    });
  } catch (err: unknown) {
    fail(err instanceof Error ? err.message : String(err));
  }
  // §6.6: the alt's foreign translations are stale now — the same invalidation
  // the image ROW path and the single editor perform, so the medium behaves
  // identically no matter which grid edited it. It hangs on the CONFIRMED
  // Shopify write above, never on the cache mirror: a concurrent product sync
  // recreates the ProductImage rows, the mirror update can then fail, and the
  // repair must still run (the translations of the OLD alt are live).
  await invalidateAfterConfirmedWrite(deps, image.mediaId, imageAlt.value);
  return failures;
}

// ─── Product row: fixed-order target groups (§4.4) ─────────────────────────

async function persistProductRow(group: BulkDiffRowGroup, deps: PersistDeps): Promise<BulkFailure[]> {
  const cells = classifyProductCells(group, deps.columnsByType.product);
  const failures: BulkFailure[] = [...cells.failures];
  // Fixed order: 1. productUpdate, 2. metafieldsSet/-Delete,
  // 3. productOptionUpdate, 4. productUpdateMedia. A failed stage never
  // aborts the later ones — failures are per cell.
  failures.push(...(await persistProductBaseFields(group, cells, deps)));
  failures.push(...(await persistProductMetafields(group, cells, deps)));
  failures.push(...(await persistProductOptions(group, cells, deps)));
  failures.push(...(await persistProductImageAlt(group, cells, deps)));
  failures.push(...(await persistProductSingleVariant(group, cells, deps)));
  return failures;
}

/**
 * The price, compare-at price and SKU of a single-variant product.
 *
 * The product row's three variant cells (PRODUCT_VARIANT_COLUMN_IDS) go through
 * the SAME `productVariantsBulkUpdate` path a variant row does — including the
 * money parser that refuses an ambiguous "1.299", the "price is not nullable"
 * rule and the echo mirror — because the only thing that differs is which id
 * the grid put the cells under.
 *
 * The single-variant condition is re-checked HERE and not taken from the row:
 * the grid renders these cells read-only for a multi-variant product, but this
 * path is also reached by direct POST and by CSV import, and writing one of
 * several variants' prices is the one outcome that would be silently wrong.
 * `take: 2` answers it without counting, exactly as the loader does.
 */
async function persistProductSingleVariant(
  group: BulkDiffRowGroup,
  cells: ProductCellGroups,
  deps: PersistDeps,
): Promise<BulkFailure[]> {
  const columnIds = Object.keys(cells.variant);
  if (columnIds.length === 0) return [];
  const failEveryCell = (message: string): BulkFailure[] =>
    columnIds.map((columnId) => failureOf(group, message, columnId));

  let variants: { shopifyGid: string }[];
  try {
    variants = await deps.db.productVariant.findMany({
      where: { productId: group.rowId, product: { shop: deps.shop } },
      orderBy: { position: "asc" },
      take: 2,
      select: { shopifyGid: true },
    });
  } catch (err: unknown) {
    return failEveryCell(err instanceof Error ? err.message : String(err));
  }

  if (variants.length === 0) {
    // Shopify gives every product at least one variant, so none cached means
    // the cache lacks them — a resync, not a product without a price.
    return failEveryCell("This product's variants are not in the local cache — resync the products first.");
  }
  if (variants.length > 1) {
    return failEveryCell(
      "This product has several variants, which can differ in price — edit them under the Product variants row type.",
    );
  }

  const target: VariantWriteTarget = {
    group,
    variantId: variants[0].shopifyGid,
    cells: cells.variant,
  };
  return persistVariantProductGroup(group.rowId, [target], deps);
}

/**
 * Image ROWS, primary locale: the row IS a product medium, so its only editable
 * cell is the alt-text and the write is ONE productUpdateMedia.
 *
 * The owning product is resolved SERVER-side from the cache (never taken from
 * the client) — which doubles as the tenancy check: a MediaImage GID that does
 * not belong to this shop simply does not resolve.
 */
async function persistImageRow(group: BulkDiffRowGroup, deps: PersistDeps): Promise<BulkFailure[]> {
  const { db, shop } = deps;
  const columns = deps.columnsByType.image;
  const failures: BulkFailure[] = [];

  const cells = Object.entries(group.cells).filter(([columnId]) => {
    const column = columns.find((c) => c.id === columnId);
    if (column?.editable) return true;
    failures.push(failureOf(group, `Column "${columnId}" is not editable.`, columnId));
    return false;
  });
  if (cells.length === 0) return failures;

  const image = await db.productImage.findFirst({
    where: { mediaId: group.rowId, product: { shop } },
    select: { id: true, productId: true, position: true },
  });
  if (!image) {
    // No ProductImage row ⇒ an image outside the product catalogue. It is
    // written through fileUpdate (write_files) instead of the product-scoped
    // productUpdateMedia, and mirrors into the media-library cache.
    const known = await db.mediaLibraryImage.findUnique({
      where: { shop_id: { shop, id: group.rowId } },
      select: { id: true },
    });
    if (!known) {
      for (const [columnId] of cells) {
        failures.push(
          failureOf(group, "This image is not in the local cache — run the image-library sync first.", columnId),
        );
      }
      return failures;
    }
    for (const [columnId, value] of cells) {
      if (columnId !== IMAGE_ROW_ALT_COLUMN_ID) {
        failures.push(failureOf(group, `Column "${columnId}" cannot be written on an image row.`, columnId));
        continue;
      }
      const error = await writeFileAltText(deps, group.rowId, value);
      if (error) {
        failures.push(failureOf(group, error, columnId));
        continue;
      }
      try {
        await db.mediaLibraryImage.update({
          where: { shop_id: { shop, id: group.rowId } },
          data: { altText: value },
        });
      } catch (err: unknown) {
        failures.push(
          failureOf(
            group,
            `The alt text was saved on Shopify, but the local cache could not be updated (${err instanceof Error ? err.message : String(err)}). Run the image-library sync.`,
            columnId,
          ),
        );
      }
      // §6.6: the alt's foreign translations are stale now — independent of
      // the cache mirror above (the Shopify write is confirmed).
      await invalidateAfterConfirmedWrite(deps, group.rowId, value);
    }
    return failures;
  }

  for (const [columnId, value] of cells) {
    if (columnId !== IMAGE_ROW_ALT_COLUMN_ID) {
      failures.push(failureOf(group, `Column "${columnId}" cannot be written on an image row.`, columnId));
      continue;
    }
    const error = await writeMediaAltText(deps, image.productId, group.rowId, value);
    if (error) {
      failures.push(failureOf(group, error, columnId));
      continue;
    }
    // Shopify already holds the new value — a failing mirror must be reported
    // as a cell failure, not thrown: a concurrent product sync recreates
    // ProductImage rows (delete+create), so the update can hit P2025 right
    // after a successful write.
    try {
      // DB mirror WITH altTextModifiedAt (Plan §4.3/§10.3): the product sync
      // preserves alt-texts younger than PRESERVE_WINDOW_MS — without the stamp
      // the products/update webhook triggered by OUR OWN write overwrites it.
      await db.productImage.update({
        where: { id: image.id },
        data: { altText: value, altTextModifiedAt: new Date() },
      });
      // Position 0 is the featured image; the product list and the grid
      // thumbnail read Product.featuredImageAlt — keep it in step.
      if ((image.position ?? 0) === 0) {
        await db.product
          .update({ where: { shop_id: { shop, id: image.productId } }, data: { featuredImageAlt: value } })
          .catch(() => undefined);
      }
    } catch (err: unknown) {
      failures.push(
        failureOf(
          group,
          `The alt text was saved on Shopify, but the local cache could not be updated (${err instanceof Error ? err.message : String(err)}). Resync the product.`,
          columnId,
        ),
      );
    }
    // §6.6: the alt's foreign translations are now stale — hung on the
    // confirmed Shopify write, not on the mirror above (M9 of
    // docs/reviews/AUTO_TRANSLATION_GAPS.md).
    await invalidateAfterConfirmedWrite(deps, group.rowId, value);
  }
  return failures;
}

// ─── Merchandising attributes on a non-product row (PLAN §Phase 3) ────────

/**
 * Grid field names that are ATTRIBUTES rather than content.
 *
 * Mirrors what the single editor marks with `translationKey: ""` +
 * `supportsTranslation: false` — the column descriptors carry the same fact as
 * `translatable: false`, but a `status` is `translatable: false` too and is NOT
 * one of these (it is a product field written straight into `ProductInput`).
 * So the set is written down rather than derived from the descriptor, and
 * `attributesForResource` is what keeps it honest per resource.
 */
const ATTRIBUTE_FIELD_NAMES = new Set(["templateSuffix", "isPublished", "sortOrder", "author", "tags"]);

/** The grid row type → the resource `attributeInputFor` knows. Products are
 *  deliberately absent: they have no entry in ATTRIBUTES_BY_RESOURCE and their
 *  attributes ride `ProductInput` directly (persistProductBaseFields). */
function attributeResourceForRowType(type: BulkRowType): AttributeResource | null {
  switch (type) {
    case "collection":
      return "Collection";
    case "page":
      return "Page";
    case "article":
      return "Article";
    case "blog":
      return "Blog";
    default:
      return null;
  }
}

/** Why an attribute cell was refused. The enum cases fail at the GraphQL
 *  SCHEMA level if forwarded — where `userErrors` never sees them and the save
 *  reads as a success — so they are refused HERE, per cell, and the rest of the
 *  row still saves. */
function rejectedAttributeMessage(name: string): string {
  if (name === "author") {
    return "An article always has an author — Shopify requires one, so this cannot be cleared here.";
  }
  return `"${name}" is not one of the values Shopify accepts for this field.`;
}

interface PreparedAttributes {
  /** The attribute half of the mutation input, already typed for Shopify. */
  input: AttributeInput;
  /** Per-cell refusals — never fatal to the row. */
  failures: BulkFailure[];
}

/**
 * Turns the attribute cells of a row group into a Shopify input.
 *
 * `attributeInputFor` is the ONE place the string→enum/boolean/list conversion
 * lives (the single editor calls the same function with the same arguments),
 * and every cell in a bulk diff is by definition a CHANGED field, so the
 * `changedFields` gate that protects the editor from writing an untouched
 * attribute is satisfied by construction here.
 */
function prepareRowAttributes(
  group: BulkDiffRowGroup,
  resource: AttributeResource,
  fields: Partial<Record<string, string>>,
): PreparedAttributes {
  const changed = Object.keys(fields).filter((name) => ATTRIBUTE_FIELD_NAMES.has(name));
  if (changed.length === 0) return { input: {}, failures: [] };

  const failures: BulkFailure[] = [];
  const declared = new Set<string>(attributesForResource(resource));
  const writable = changed.filter((name) => {
    if (declared.has(name)) return true;
    // A column the grid offers that this resource does not have. Sending it
    // makes Shopify reject the WHOLE input (a `sortOrder` on a page does), and
    // dropping it silently reports a save that wrote nothing.
    failures.push(
      failureOf(group, `"${name}" is not a field of this resource type.`, `field.${name}`),
      );
    return false;
  });

  const { rejected, ...input } = attributeInputFor(
    resource,
    fields as Record<string, string>,
    writable,
  );
  for (const name of rejected ?? []) {
    failures.push(failureOf(group, rejectedAttributeMessage(name), `field.${name}`));
  }
  return { input, failures };
}

/**
 * The DB mirror of an attribute write, taken from what Shopify ECHOED.
 *
 * Never from what was sent: Shopify normalises (tags are trimmed and
 * case-collapsed, an author is wrapped in an AuthorInput and comes back as a
 * name, a cleared `templateSuffix` comes back null) and the grid reads this
 * cache back on its next page. The same rule the handle and the product tags
 * already follow one function up.
 *
 * A key absent from the echo is left out of the mirror rather than guessed:
 * the cached value then stays whatever the last sync established, which is the
 * honest reading of "Shopify did not tell us".
 */
function attributeMirrorFromEcho(
  input: AttributeInput,
  echo: EchoedResourceAttributes | null,
): Record<string, unknown> {
  const mirror: Record<string, unknown> = {};
  if (input.templateSuffix !== undefined && echo && "templateSuffix" in echo) {
    mirror.templateSuffix = echo.templateSuffix ?? null;
  }
  if (input.isPublished !== undefined && typeof echo?.isPublished === "boolean") {
    mirror.isPublished = echo.isPublished;
  }
  if (input.sortOrder !== undefined && typeof echo?.sortOrder === "string") {
    mirror.sortOrder = echo.sortOrder;
  }
  if (input.author !== undefined && typeof echo?.author?.name === "string") {
    mirror.author = echo.author.name;
  }
  if (input.tags !== undefined && Array.isArray(echo?.tags)) {
    mirror.tags = echo.tags;
  }
  return mirror;
}

/** What the four update mutations echo back beside the handle. Every one of
 *  these is already in their selection sets (content.mutations.ts). */
interface EchoedResourceAttributes {
  handle?: string;
  templateSuffix?: string | null;
  isPublished?: boolean | null;
  sortOrder?: string | null;
  author?: { name?: string | null } | null;
  tags?: string[] | null;
}

// ─── Non-product rows: single-mutation persist (unchanged from Phase 1) ────

/** Resolves a row group's cells (columnId → value) into flat field names
 * (title, seoTitle, …), rejecting non-editable/unknown columns. */
function fieldsOfGroup(group: BulkDiffRowGroup, columns: ColumnDescriptor[]): Partial<Record<string, string>> {
  const fields: Partial<Record<string, string>> = {};
  for (const columnId of Object.keys(group.cells)) {
    const column = columns.find((c) => c.id === columnId);
    // Per-type column guard — the route validator checks this too, but this
    // path is also reached from the /api/ai task runner, so reject here as
    // well before either Shopify or the DB can complain inconsistently.
    // The featured-image alt is the one editable non-`field` column on these
    // row types; it maps to the Prisma column `imageAltText`, which the mirror
    // loop below then picks up like any other field.
    if (column && column.editable && isFeaturedImageAltColumn(column)) {
      fields.imageAltText = group.cells[columnId];
      continue;
    }
    if (!column || !column.editable || column.kind !== "field") {
      throw new Error(`Column "${columnId}" is not editable on ${group.rowType}.`);
    }
    fields[columnId.slice("field.".length)] = group.cells[columnId];
  }
  return fields;
}

async function persistSingleMutationRow(
  group: BulkDiffRowGroup,
  deps: PersistDeps,
): Promise<BulkFailure[]> {
  const { rowType: type, rowId: id } = group;
  const { db, shop, contentService } = deps;

  const fields = fieldsOfGroup(group, deps.columnsByType[type]);

  // §Phase 3 — the merchandising half. Split off BEFORE the content branches
  // so the generic 1:1 DB mirror below never sees an attribute: `tags` is a
  // Prisma scalar LIST and `isPublished` a Boolean, and copying the grid's
  // strings into either fails the whole row.
  const attributeResource = attributeResourceForRowType(type);
  const { input: attributes, failures: attributeFailures } = attributeResource
    ? prepareRowAttributes(group, attributeResource, fields)
    : { input: {} as AttributeInput, failures: [] as BulkFailure[] };
  for (const name of Object.keys(fields)) {
    if (ATTRIBUTE_FIELD_NAMES.has(name)) delete fields[name];
  }
  // A collection row saving ONE SEO half whose other half could not be read live: refuse those SEO
  // cells (per cell, worded on the page) and let the rest of the row save.
  if (type === "collection" && (fields.seoTitle !== undefined) !== (fields.seoDescription !== undefined) && !deps.liveSeo.get(id)) {
    attributeFailures.push(
      failureOf(group, SEO_OTHER_HALF_UNREADABLE, fields.seoTitle !== undefined ? "field.seoTitle" : "field.seoDescription"),
    );
    delete fields.seoTitle;
    delete fields.seoDescription;
  }
  const hasAttributes = Object.keys(attributes).length > 0;

  /**
   * §Phase 3.4 — pages and articles have NO Shopify webhook, so this save is
   * the only moment anything can tell IndexNow that a URL went live or went
   * away. The single editor has done this since the column existed; the grid
   * could not, because it had no `isPublished` cell to do it for. It has one
   * now, and a bulk publish that nothing announces is the same gap on a
   * hundred pages at once.
   *
   * The BEFORE side comes from the cache and is read before the mutation
   * replaces it. `attributesSyncedAt` unset makes it UNKNOWN rather than
   * `true`: the column defaults to published, so reading it as "was visible"
   * would make the first save of every draft look like a publish.
   *
   * Products and collections are covered by their own webhooks and are
   * deliberately not repeated. A BLOG container is left out too — its handle
   * is the only thing that can move it, it has no cache row to read the old
   * one from, and that gap predates this column.
   */
  const indexNowResource = type === "page" || type === "article" ? type : null;
  const beforeIndexNow =
    indexNowResource && (attributes.isPublished !== undefined || fields.handle !== undefined)
      ? await loadRedirectStateForRow(deps, group).catch(() => null)
      : null;
  // Everything the merchant touched was refused (a bad enum, a cleared author)
  // — there is nothing left to send, and calling the mutation with only an id
  // would report a successful save of nothing.
  if (Object.keys(fields).length === 0 && !hasAttributes) return attributeFailures;

  // Shopify rejects an empty title outright for every one of these resource
  // types — reject it here too so it counts as a per-row failure instead of
  // an opaque userError.
  if (fields.title !== undefined && fields.title.trim() === "") {
    throw new Error("Title cannot be empty.");
  }

  // Build the DB patch mirror. Every editable field maps 1:1 to its Prisma
  // column with the same name — no renames — so a single loop is enough.
  const dbData: Record<string, unknown> = { lastSyncedAt: new Date() };
  for (const key of Object.keys(fields)) {
    dbData[key] = fields[key];
  }
  /** Applied AFTER the write, because only then is Shopify's own value known.
   *  Same reason as the product path: a slugified handle differs from the cell
   *  that produced it, and the grid reads this cache back. */
  const withEchoedValues = () => ({
    ...dbData,
    // The handle Shopify STORED, not the cell that produced it.
    ...(fields.handle !== undefined && echoedResource?.handle
      ? { handle: echoedResource.handle }
      : {}),
    ...attributeMirrorFromEcho(attributes, echoedResource),
  });

  // §Phase 3.3 — read the old handle before the mutation below replaces it.
  const capturedHandle = await captureHandleForRedirect(group, fields.handle, deps);
  // What Shopify ECHOED back. Every one of these mutations returns the
  // resource with its handle, and Shopify slugifies a handle it is given —
  // so the stored value is the only safe basis for both the cache mirror and
  // the redirect target.
  let echoedResource: EchoedResourceAttributes | null = null;
  // The cache mirror of the confirmed write, run AFTER the switch: a mirror
  // that fails (a product sync recreating the row at that moment) must not
  // skip the §6.6 invalidation / repair, which hangs on the CONFIRMED Shopify
  // write alone (M9 of docs/reviews/AUTO_TRANSLATION_GAPS.md). Its error is
  // re-thrown at the end, so the cell failure is reported exactly as before.
  let mirrorWrite: (() => Promise<unknown>) | null = null;

  switch (type) {
    case "collection": {
      // Same partial-SEO clobber guard as products: the untouched half is the LIVE Shopify value; an
      // unreadable one REFUSES the SEO cells (the throw is caught by the row loop as a row failure,
      // BEFORE any Shopify mutation, so nothing is half-written; the cells are normally refused earlier,
      // per cell, above). An empty live half is omitted.
      let seo: { title?: string; description?: string } | undefined;
      if (fields.seoTitle !== undefined || fields.seoDescription !== undefined) {
        const partialSeo = (fields.seoTitle !== undefined) !== (fields.seoDescription !== undefined);
        let untouched: LiveSeoHalves | null = null;
        if (partialSeo) {
          untouched = deps.liveSeo.get(id) ?? null;
          if (!untouched) throw new Error(SEO_OTHER_HALF_UNREADABLE);
        }
        seo = {
          title: fields.seoTitle !== undefined ? fields.seoTitle : untouched?.title,
          description: fields.seoDescription !== undefined ? fields.seoDescription : untouched?.description,
        };
      }
      echoedResource = await contentService.updateCollection(id, {
        ...(fields.title !== undefined ? { title: fields.title } : {}),
        ...(fields.handle !== undefined ? { handle: fields.handle } : {}),
        ...(fields.descriptionHtml !== undefined ? { descriptionHtml: fields.descriptionHtml } : {}),
        ...(seo ? { seo } : {}),
        // Featured-image alt: collectionUpdate carries it inline, the same
        // call the single editor makes (shopify-content.service updateContent).
        ...(fields.imageAltText !== undefined ? { image: { altText: fields.imageAltText } } : {}),
        ...attributes,
      });
      mirrorWrite = () => db.collection.update({ where: { shop_id: { shop, id } }, data: withEchoedValues() });
      break;
    }
    case "page": {
      echoedResource = await contentService.updatePage(id, {
        ...(fields.title !== undefined ? { title: fields.title } : {}),
        ...(fields.handle !== undefined ? { handle: fields.handle } : {}),
        ...(fields.body !== undefined ? { body: fields.body } : {}),
        ...(fields.seoTitle !== undefined ? { seoTitle: fields.seoTitle } : {}),
        ...(fields.seoDescription !== undefined ? { seoDescription: fields.seoDescription } : {}),
        ...attributes,
      });
      mirrorWrite = () => db.page.update({ where: { shop_id: { shop, id } }, data: withEchoedValues() });
      break;
    }
    case "article": {
      // Article SEO title/description are stored as global.title_tag /
      // description_tag metafields, written inline by updateArticle() (see
      // ShopifyContentService.updateArticle) — same as Page/Blog.
      echoedResource = await contentService.updateArticle(id, {
        ...(fields.title !== undefined ? { title: fields.title } : {}),
        ...(fields.handle !== undefined ? { handle: fields.handle } : {}),
        ...(fields.body !== undefined ? { body: fields.body } : {}),
        ...(fields.summary !== undefined ? { summary: fields.summary } : {}),
        ...(fields.seoTitle !== undefined ? { seoTitle: fields.seoTitle } : {}),
        ...(fields.seoDescription !== undefined ? { seoDescription: fields.seoDescription } : {}),
        // See the collection branch — same inline alt write.
        ...(fields.imageAltText !== undefined ? { image: { altText: fields.imageAltText } } : {}),
        ...attributes,
      });
      mirrorWrite = () => db.article.update({ where: { shop_id: { shop, id } }, data: withEchoedValues() });
      break;
    }
    case "blog": {
      // Blog CONTAINER (Phase 5, Plan §7). SEO title/description are the
      // global.title_tag / description_tag METAFIELDS (CLAUDE.md gotcha):
      // updateBlog sends non-empty values inside blogUpdate's metafields
      // input and CLEARS emptied ones via metafieldsDelete — setting "" would
      // silently not clear ("Value can't be blank", §14 no. 4). Same gateway
      // path as the single editor (app.blog.tsx → updateContent → updateBlog).
      // NO DB mirror: blog containers have no cache model — the grid's
      // post-save revalidation live-fetches the fresh state from Shopify.
      echoedResource = await contentService.updateBlog(id, {
        ...(fields.title !== undefined ? { title: fields.title } : {}),
        ...(fields.handle !== undefined ? { handle: fields.handle } : {}),
        ...(fields.seoTitle !== undefined ? { seoTitle: fields.seoTitle } : {}),
        ...(fields.seoDescription !== undefined ? { seoDescription: fields.seoDescription } : {}),
        ...attributes,
      });
      break;
    }
    case "policy": {
      // ShopPolicy (Phase 5): shopPolicyUpdate is keyed by policy TYPE, not
      // id (§14 — and it has no title input; the title column is read-only).
      // The type is resolved SERVER-side from the cache row, which doubles as
      // the tenancy check — a policy id of another shop simply doesn't
      // resolve.
      if (fields.body === undefined) {
        throw new Error("Only the policy text (body) can be edited here.");
      }
      const policy = await db.shopPolicy.findUnique({
        where: { shop_id: { shop, id } },
        select: { type: true },
      });
      if (!policy) {
        throw new Error("This policy is not in the local cache — resync content first.");
      }
      await contentService.updateShopPolicy(policy.type, fields.body);
      const policyBody = fields.body;
      mirrorWrite = () =>
        db.shopPolicy.update({
          where: { shop_id: { shop, id } },
          data: { body: policyBody, lastSyncedAt: new Date() },
        });
      break;
    }
    default: {
      // Exhaustiveness backstop — a new BulkRowType without a persist branch
      // must fail the row loudly, never silently skip the Shopify push while
      // the caller reports success (the false-success pattern from CLAUDE.md).
      throw new Error(`Unsupported row type "${type}".`);
    }
  }

  // Reached only on a successful Shopify write (every branch throws on failure).
  let mirrorError: unknown = null;
  if (mirrorWrite) {
    try {
      await (mirrorWrite as () => Promise<unknown>)();
    } catch (err: unknown) {
      mirrorError = err;
    }
  }
  // Phase 4b: invalidate the changed primary fields' now-stale foreign
  // translations. Columns are keyed `field.<name>` in the universe.
  await invalidateStaleForeignTranslations(
    deps,
    type,
    id,
    translatableKeysForColumnIds(deps, type, Object.keys(fields).map((name) => `field.${name}`)),
  );
  // The featured-image alt is NOT a `field.` column, and its translation lives
  // on a different resource than its DB row — the generic pass above cannot
  // reach either half (§6.6 still applies: a changed primary makes the
  // existing translations stale).
  if (fields.imageAltText !== undefined && (type === "collection" || type === "article")) {
    await invalidateStaleFeaturedImageAltTranslations(deps, type, id, fields.imageAltText);
  }

  // §Phase 3.3 — the write is confirmed (every branch above throws otherwise),
  // so the old URL can now be pointed at the new one.
  await finishBulkHandleRedirect(capturedHandle, echoedResource?.handle ?? fields.handle, group, deps);

  // Announce a visibility or URL change to IndexNow. Never throws — the save
  // has already happened, and `enqueuePublishChange` catches its own.
  if (indexNowResource && beforeIndexNow) {
    const nextPublished =
      attributes.isPublished !== undefined
        ? attributes.isPublished
        : beforeIndexNow.state.attributesKnown
          ? beforeIndexNow.state.isPublished
          : undefined;
    const { enqueuePublishChange } = await import("~/services/seo/index-now-content.server");
    await enqueuePublishChange(db, shop, {
      resource: indexNowResource,
      previousPublished: beforeIndexNow.state.attributesKnown
        ? beforeIndexNow.state.isPublished
        : undefined,
      nextPublished,
      previousHandle: beforeIndexNow.handle,
      nextHandle: echoedResource?.handle ?? fields.handle ?? beforeIndexNow.handle,
      // A THUNK: resolving an article's blog costs a DB read plus a GraphQL
      // call, and `enqueuePublishChange` returns early for every shop with
      // IndexNow switched off — the same reason the single editor passes one.
      loadBlogHandle:
        indexNowResource === "article"
          ? () => loadArticleBlogHandleForRedirect(deps, group.rowId)
          : undefined,
    });
  }

  // The Shopify write succeeded and its follow-ups ran; a failed cache mirror
  // is still reported as the row's failure (the caller words it).
  if (mirrorError) throw mirrorError;
  // The row itself succeeded; these are the individual cells that were refused
  // before the mutation ran.
  return attributeFailures;
}

/**
 * §6.6 for the featured-image alt. Same echo rule as everywhere else: the local
 * row only goes when Shopify confirms the removal, so a silent no-op can never
 * orphan the storefront from the DB.
 */
async function invalidateStaleFeaturedImageAltTranslations(
  deps: PersistDeps,
  rowType: BulkRowType,
  parentId: string,
  expectedAlt?: string,
): Promise<void> {
  const { db, shop, gateway, foreignLocales } = deps;
  // The featured alt's digest lives on the IMAGE resource, which this save has
  // just rewritten — drop it before any gate, or a foreign alt cell in the same
  // save registers against the old hash and is refused.
  const staleImageId = deps.featuredImageIds.get(parentId);
  if (staleImageId) markDigestsStale(deps, staleImageId);
  const autoTranslate = deps.policy.autoTranslateExternalChanges;
  if ((!autoTranslate && !deps.purgeStaleSubResourceTranslations) || foreignLocales.length === 0) {
    return;
  }
  const resourceType = CONTENT_RESOURCE_TYPE_BY_ROW_TYPE[rowType];

  // With auto-translate on the alt is rewritten instead of deleted. Its run is
  // its OWN surface: the parent's lock belongs to that resource's CONTENT
  // repair, which an article save runs on the same id. A lookup that fails, or
  // an object with no image, falls through to the deletion below rather than
  // leaving a translation of an alt text that no longer exists.
  if (autoTranslate && deps.primaryLocale) {
    try {
      const imageResourceId = await fetchFeaturedImageId(deps, rowType, parentId);
      if (
        imageResourceId &&
        collectBulkRepair(deps.repairPlan, {
          surface: "featuredAlt",
          ownerId: parentId,
          rowType,
          entries: [
            {
              resourceId: imageResourceId,
              resourceType: "MediaImage",
              key: "alt",
              ...(typeof expectedAlt === "string" ? { expectedValue: expectedAlt } : {}),
            },
          ],
        })
      ) {
        return;
      }
    } catch {
      // fall through to the removal
    }
  }
  if (!deps.purgeStaleSubResourceTranslations) return;

  // The market layer of the featured alt. Its rows live on the PARENT under
  // `image_alt_text` while Shopify is addressed on the IMAGE under `alt` — the
  // mirror rewrites both halves, which is exactly why it is used here too.
  try {
    const imageResourceId = await fetchFeaturedImageId(deps, rowType, parentId);
    if (imageResourceId) {
      const { featuredImageAltMirror } = await import(
        "../translations/stale-translation-sync.server"
      );
      await purgeBulkMarketOverrides(
        deps,
        featuredImageAltMirror(shop, parentId, resourceType),
        [{ resourceId: imageResourceId, resourceType: "MediaImage" }],
        ["alt"],
        "image_alt_text",
      );
    }
  } catch {
    // The lookup failed; the global removal below still tries.
  }

  try {
    // EVERY foreign locale, not only those the mirror holds a row for (M6 of
    // docs/reviews/AUTO_TRANSLATION_GAPS.md); the echo says what existed.
    const imageResourceId = await fetchFeaturedImageId(deps, rowType, parentId);
    if (!imageResourceId) return;
    const locales = [...foreignLocales];
    const confirmedPairs = await removeAcrossLocalesResilient(gateway, imageResourceId, ["alt"], locales);
    const confirmed = locales.filter((locale) => confirmedPairs.has(`${locale}${LOCALE_KEY_SEP}alt`));
    if (confirmed.length === 0) return;
    await db.contentTranslation.deleteMany({
      where: {
        shop,
        resourceId: parentId,
        resourceType,
        key: "image_alt_text",
        marketId: "",
        locale: { in: confirmed },
      },
    });
  } catch (err: unknown) {
    // Never fail the primary save over the cleanup — the same posture the
    // generic invalidation takes.
    logger.warn("[bulk-editor] featured image alt invalidation failed", {
      context: "BulkEditor",
      parentId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// ─── Metaobject rows: metaobjectUpdate with echo verification (Phase 5) ────

/**
 * Persists one primary metaobject row group with ONE metaobjectUpdate
 * (Plan §7). The row's dirty mofield cells become the mutation's `fields`
 * input; the cache row resolves the definition type SERVER-side (tenancy
 * check — a foreign shop's metaobject doesn't resolve) and guards against
 * cross-type columns. Echo semantics (CLAUDE.md): only when Shopify returns
 * the metaobject with our values in `fields` is the cache mirrored —
 * `userErrors: []` alone is not success.
 */
async function persistMetaobjectRow(group: BulkDiffRowGroup, deps: PersistDeps): Promise<BulkFailure[]> {
  const { db, shop, gateway } = deps;
  const id = group.rowId;
  const columns = deps.columnsByType.metaobject;
  const failures: BulkFailure[] = [];

  // The row's type is needed BEFORE the write for the cross-type guard below,
  // so it is read here as well as inside the shared writer. Two cheap reads of
  // one indexed row beat handing the writer a column model it has no business
  // knowing about.
  const cached = await db.metaobject.findUnique({
    where: { shop_id: { shop, id } },
    select: { type: true },
  });
  if (!cached) {
    return [failureOf(group, "This metaobject is not in the local cache — resync content first.")];
  }

  const writes: MetaobjectFieldWrite[] = [];
  /** field key -> its definition type, for the repair's "may this value go
   *  through the generic value prompt at all" question below. */
  const fieldTypeByKey = new Map<string, string>();
  for (const [columnId, value] of Object.entries(group.cells)) {
    const column = columns.find((c) => c.id === columnId);
    if (!column || !column.editable || column.kind !== "mofield" || !column.moFieldKey) {
      failures.push(failureOf(group, `Column "${columnId}" is not editable on ${group.rowType}.`, columnId));
      continue;
    }
    // Cross-type guard: the validation universe is the UNION of every
    // definition's columns (Plan §7) — a column of another type must fail
    // loudly here, never write a stray field into this metaobject.
    if (column.moType !== cached.type) {
      failures.push(
        failureOf(group, `This metaobject is of type "${cached.type}" — the column belongs to "${column.moType}".`, columnId),
      );
      continue;
    }
    let outgoing = value;
    if (column.moFieldType === METAFIELD_TYPE_LIST_SINGLE_LINE && value !== "") {
      const parsed = parseListMetafieldInput(value);
      if (!parsed.ok) {
        failures.push(
          failureOf(group, "List values must not be empty — separate values with | and remove empty entries.", columnId),
        );
        continue;
      }
      outgoing = JSON.stringify(parsed.values);
    }
    // "" clears the field value (MetaobjectFieldInput.value is a plain
    // String) — if a definition-level validation rejects the empty value,
    // Shopify answers with a userError and the cell fails visibly below.
    writes.push({ ref: columnId, key: column.moFieldKey, value: outgoing });
    fieldTypeByKey.set(column.moFieldKey, column.moFieldType ?? "");
  }
  if (writes.length === 0) return failures;

  // ONE echo-verified metaobjectUpdate — the same call the single editor makes
  // (metaobject-write.server.ts). Failures come back per `ref`, which is the
  // column id, so a cell that Shopify refused stays red on its own.
  const result = await writeMetaobjectFields({ gateway, db, shop, id, writes });
  for (const failure of result.failures) {
    failures.push(failureOf(group, failure.message, failure.ref));
  }
  if (result.confirmedKeys.length > 0) {
    // Phase 4b: the confirmed primary field changes make their foreign
    // MetaobjectTranslation rows stale — invalidate by field key.
    await invalidateStaleForeignTranslations(deps, "metaobject", id, result.confirmedKeys, {
      // A rich-text or list field cannot go through the generic value prompt
      // without coming back corrupted, and an UNKNOWN type counts as unsafe —
      // guessing "single line" is the direction that destroys data (CLAUDE.md).
      retranslatable: (key) => isBatchTranslatableValueType(fieldTypeByKey.get(key) ?? ""),
    });
  }
  return failures;
}

// ─── Foreign-locale rows: translationsRegister/-Remove with verification ───

/** ProductImage cache-row id for a MediaImage GID, shop-scoped (which doubles
 * as the tenancy check). Null when the image is not cached. */
async function imageCacheIdFor(deps: PersistDeps, mediaId: string): Promise<string | null> {
  return (await imageCacheRowFor(deps, mediaId))?.id ?? null;
}

/** The same lookup with the OWNING product, which the alt-text repair groups
 *  and locks by. Null when the image is not product media — then it is a
 *  library image, mirrored in ContentTranslation("MediaImage") instead. */
async function imageCacheRowFor(
  deps: PersistDeps,
  mediaId: string,
): Promise<{ id: string; productId: string } | null> {
  const row = await deps.db.productImage.findFirst({
    where: { mediaId, product: { shop: deps.shop } },
    select: { id: true, productId: true },
  });
  return row ?? null;
}

/** Primary-locale handle of a row — for the duplicate-slug guard below. */
async function loadPrimaryHandle(
  db: PrismaClient,
  shop: string,
  group: BulkDiffRowGroup,
): Promise<string | null> {
  const where = { shop_id: { shop, id: group.rowId } };
  const select = { handle: true } as const;
  switch (group.rowType) {
    case "product":
      return (await db.product.findUnique({ where, select }))?.handle ?? null;
    case "collection":
      return (await db.collection.findUnique({ where, select }))?.handle ?? null;
    case "article":
      return (await db.article.findUnique({ where, select }))?.handle ?? null;
    case "page":
      return (await db.page.findUnique({ where, select }))?.handle ?? null;
    default:
      return null;
  }
}

// ── PLAN §Phase 3.3 / §A1 — redirect on a handle change, in bulk ────────────
// The single editor is not the only place handles change: `field.handle` is an
// editable column here too, and a 250-row save can rewrite as many URLs in one
// go. The shop-level setting is a shop-level promise, so it has to hold on this
// path as well — through the SAME decision module, never a second rule.
//
// Since the locale prefix was measured (see the header of
// handle-redirect.shared.ts), the FOREIGN half is covered too: a translated
// handle is a real storefront URL and editing it breaks that URL exactly the
// same way. `captureTranslatedHandleForRedirect` below is that path, and it is
// deliberately narrower — the rules live in `decideTranslatedHandleRedirect`.
//
// Note what this does NOT change: bulk-TRANSLATE only ever fills EMPTY
// translations, and a locale that had no translated handle was being served
// under the primary one, which stays live. Nothing breaks there, so nothing is
// redirected — the decision reports `notTranslatedBefore` and stops.

interface CapturedHandle {
  resource: RedirectableResource;
  previousHandle: string;
  /** Was the OLD URL ever reachable? `false` ⇒ no redirect (a draft's address
   *  is one nobody holds); `null` ⇒ unknown, which proceeds. */
  previouslyLive: boolean | null;
}

/** The old handle, read BEFORE the write — afterwards it is gone. Returns null
 *  whenever no redirect could come of it, so the common case costs nothing. */
async function captureHandleForRedirect(
  group: BulkDiffRowGroup,
  nextHandle: string | undefined,
  deps: PersistDeps,
): Promise<CapturedHandle | null> {
  if (!deps.autoHandleRedirect || nextHandle === undefined || group.locale !== "") return null;
  const resource = redirectResourceFor(bulkRowTypeToResourceType(group.rowType), group.rowId);
  if (!resource) return null;
  // Blog containers have no cache model — their handle is only on Shopify.
  const before =
    group.rowType === "blog"
      ? { handle: await loadBlogHandleForRedirect(deps, group.rowId), state: {} }
      : await loadRedirectStateForRow(deps, group).catch(() => ({ handle: null, state: {} }));
  if (!before.handle) return null;
  return { resource, previousHandle: before.handle, previouslyLive: wasEverLive(resource, before.state) };
}

/** The row's pre-write handle plus what says whether its URL was reachable —
 *  one query, since both come off the same cache row. */
async function loadRedirectStateForRow(
  deps: PersistDeps,
  group: BulkDiffRowGroup,
): Promise<{ handle: string | null; state: { status?: string | null; isPublished?: boolean | null; attributesKnown?: boolean } }> {
  const where = { shop_id: { shop: deps.shop, id: group.rowId } };
  switch (group.rowType) {
    case "product": {
      const row = await deps.db.product.findUnique({ where, select: { handle: true, status: true } });
      return { handle: row?.handle ?? null, state: { status: row?.status ?? null } };
    }
    case "page": {
      const row = await deps.db.page.findUnique({
        where,
        select: { handle: true, isPublished: true, attributesSyncedAt: true },
      });
      return {
        handle: row?.handle ?? null,
        state: { isPublished: row?.isPublished ?? null, attributesKnown: !!row?.attributesSyncedAt },
      };
    }
    case "article": {
      const row = await deps.db.article.findUnique({
        where,
        select: { handle: true, isPublished: true, attributesSyncedAt: true },
      });
      return {
        handle: row?.handle ?? null,
        state: { isPublished: row?.isPublished ?? null, attributesKnown: !!row?.attributesSyncedAt },
      };
    }
    case "collection": {
      const row = await deps.db.collection.findUnique({ where, select: { handle: true } });
      // Visibility lives in publications — no scope, genuinely unknown.
      return { handle: row?.handle ?? null, state: {} };
    }
    default:
      return { handle: null, state: {} };
  }
}

/** Applies a captured handle change. Never throws and never fails a cell: the
 *  row is already written, and reporting a cell error here would tell the
 *  merchant their edit did not land when it did. */
async function finishBulkHandleRedirect(
  captured: CapturedHandle | null,
  nextHandle: string | undefined,
  group: BulkDiffRowGroup,
  deps: PersistDeps,
): Promise<void> {
  if (!captured || !nextHandle) return;
  try {
    const { applyHandleRedirect } = await import("../seo/handle-redirect.server");
    await applyHandleRedirect(deps.gateway as never, deps.shop, {
      resource: captured.resource,
      previousHandle: captured.previousHandle,
      nextHandle,
      wanted: true,
      previouslyLive: captured.previouslyLive,
      blogHandle:
        captured.resource === "article" ? await loadArticleBlogHandleForRedirect(deps, group.rowId) : undefined,
    });
  } catch {
    // Best effort by design — see the block comment above.
  }
}

interface CapturedTranslatedHandle {
  resource: RedirectableResource;
  previousHandle: string;
  primaryHandle: string | null;
  otherLocaleHandles: string[];
  previouslyLive: boolean | null;
  blogHandle: string | null;
  blogHandleTranslatedInLocale: boolean;
  previousHandleTakenElsewhere: boolean;
}

/**
 * Everything the foreign-locale decision needs, read BEFORE the write.
 *
 * Returns null for every case that could not produce a redirect anyway, so the
 * overwhelmingly common one — a translation row group with no handle cell —
 * costs nothing, and the next commonest — a handle being translated for the
 * FIRST time, which is every row bulk-translate writes — costs exactly one
 * indexed read before bailing. Only a real rename pays the rest: the cache
 * read, the collision lookup, and for articles the blog handle (a GraphQL
 * round-trip) plus one more translation read. This runs per ROW.
 */
async function captureTranslatedHandleForRedirect(
  group: BulkDiffRowGroup,
  hasHandleCell: boolean,
  deps: PersistDeps,
): Promise<CapturedTranslatedHandle | null> {
  // marketId: a market override is served to one market while a redirect row is
  // shop-wide. The decision refuses it too; skipping the reads here means the
  // common market-scoped save does not pay for a refusal.
  if (!deps.autoHandleRedirect || !hasHandleCell || group.locale === "" || group.marketId !== "") return null;
  const resource = redirectResourceFor(bulkRowTypeToResourceType(group.rowType), group.rowId);
  if (!resource) return null;

  try {
    // One query for BOTH halves of rule 2: this locale's own previous value and
    // every other locale's, which the unprefixed row would also answer for.
    const handleRows = await deps.db.contentTranslation.findMany({
      where: { shop: deps.shop, resourceId: group.rowId, key: "handle", marketId: "" },
      select: { locale: true, value: true },
    });
    const previousHandle = handleRows.find((r) => r.locale === group.locale)?.value?.trim() ?? "";
    // Nothing was translated before ⇒ the locale was served under the primary
    // handle, which stays live. Bail before the remaining reads.
    if (!previousHandle) return null;

    const before =
      group.rowType === "blog"
        ? { handle: await loadBlogHandleForRedirect(deps, group.rowId), state: {} }
        : await loadRedirectStateForRow(deps, group).catch(() => ({ handle: null, state: {} }));

    let blogHandle: string | null = null;
    let blogHandleTranslatedInLocale = false;
    if (resource === "article") {
      const article = await deps.db.article.findUnique({
        where: { shop_id: { shop: deps.shop, id: group.rowId } },
        select: { blogId: true },
      });
      if (article?.blogId) {
        blogHandle = await loadBlogHandleForRedirect(deps, article.blogId);
        const translatedBlogHandle = await deps.db.contentTranslation.findFirst({
          where: {
            shop: deps.shop,
            resourceId: article.blogId,
            key: "handle",
            locale: group.locale,
            marketId: "",
          },
          select: { value: true },
        });
        blogHandleTranslatedInLocale = !!translatedBlogHandle?.value?.trim();
      }
    }

    // Only reachable on a real rename, which is what makes an unindexed lookup
    // affordable here — see handleTakenByOtherResource.
    const { handleTakenByOtherResource } = await import("../seo/handle-redirect.server");
    const previousHandleTakenElsewhere = await handleTakenByOtherResource(
      deps.db as never,
      deps.shop,
      resource,
      previousHandle,
      group.rowId,
    );

    return {
      resource,
      previousHandle,
      previousHandleTakenElsewhere,
      primaryHandle: before.handle,
      otherLocaleHandles: handleRows.filter((r) => r.locale !== group.locale).map((r) => r.value),
      previouslyLive: wasEverLive(resource, before.state),
      blogHandle,
      blogHandleTranslatedInLocale,
    };
  } catch {
    // A redirect is a courtesy on a write that has to happen either way.
    return null;
  }
}

/** Applies a captured translated-handle change. `nextHandle` is `""` for a
 *  CLEARED translation, which the decision reads as "back to the primary
 *  handle". Never throws and never fails a cell — the translation is already
 *  written, and a redirect failure must not read as a failed save. */
async function finishTranslatedHandleRedirect(
  captured: CapturedTranslatedHandle | null,
  nextHandle: string | undefined,
  group: BulkDiffRowGroup,
  deps: PersistDeps,
): Promise<void> {
  if (!captured || nextHandle === undefined) return;
  try {
    const { applyTranslatedHandleRedirect } = await import("../seo/handle-redirect.server");
    await applyTranslatedHandleRedirect(deps.gateway as never, deps.shop, {
      resource: captured.resource,
      marketId: group.marketId,
      previousTranslatedHandle: captured.previousHandle,
      nextTranslatedHandle: nextHandle,
      primaryHandle: captured.primaryHandle,
      otherLocaleHandles: captured.otherLocaleHandles,
      previousHandleTakenElsewhere: captured.previousHandleTakenElsewhere,
      wanted: true,
      previouslyLive: captured.previouslyLive,
      blogHandle: captured.blogHandle,
      blogHandleTranslatedInLocale: captured.blogHandleTranslatedInLocale,
    });
  } catch {
    // Best effort by design — see the block comment above.
  }
}

/**
 * The shop's "redirect on handle change" preference, read ONCE per run.
 *
 * Every failure mode resolves to the column's own default (on): the setting
 * protects URLs, so the safe answer when the row cannot be read is to protect
 * them. An unwanted redirect is one row a merchant can delete; a missed one is
 * traffic nobody notices losing. The try/catch is not decoration — this runs
 * under test doubles that carry only the models a given test needs.
 */
async function loadAutoHandleRedirect(db: PrismaClient, shop: string): Promise<boolean> {
  try {
    const row = await db.aISettings.findUnique({
      where: { shop },
      select: { seoAutoHandleRedirect: true },
    });
    return row?.seoAutoHandleRedirect !== false;
  } catch {
    return true;
  }
}

/** The bulk row types that map onto the unified handler's resource names. */
function bulkRowTypeToResourceType(rowType: BulkRowType): string {
  switch (rowType) {
    case "product":    return "Product";
    case "collection": return "Collection";
    case "page":       return "Page";
    case "article":    return "Article";
    case "blog":       return "Blog";
    default:           return "";
  }
}

async function loadBlogHandleForRedirect(deps: PersistDeps, blogId: string): Promise<string | null> {
  try {
    const response = await deps.gateway.graphql(
      `#graphql
        query bulkBlogHandleForRedirect($id: ID!) { blog(id: $id) { handle } }`,
      { variables: { id: blogId } },
    );
    const data = (await response.json()) as { data?: { blog?: { handle?: string } } };
    return data?.data?.blog?.handle ?? null;
  } catch {
    return null;
  }
}

async function loadArticleBlogHandleForRedirect(deps: PersistDeps, articleId: string): Promise<string | null> {
  try {
    const article = await deps.db.article.findUnique({
      where: { shop_id: { shop: deps.shop, id: articleId } },
      select: { blogId: true },
    });
    if (!article?.blogId) return null;
    return await loadBlogHandleForRedirect(deps, article.blogId);
  } catch {
    return null;
  }
}

/**
 * Persists one foreign-locale row group (Plan §6): non-empty cells become ONE
 * verified translationsRegister, cleared cells ONE verified
 * translationsRemove. Only keys Shopify CONFIRMS are mirrored into
 * ContentTranslation (register → upsert, remove → delete); everything else is
 * a cell failure that keeps the merchant's edit (and, for clears, the local
 * DB row) intact. After every confirmed write, markTranslationSaved()
 * shields the resource from the webhook rebound for 60 s (§10.3).
 */
async function persistTranslationRow(group: BulkDiffRowGroup, deps: PersistDeps): Promise<BulkFailure[]> {
  const { db, shop, gateway } = deps;
  const resourceId = group.rowId;
  const { locale, marketId } = group;
  const resourceType = CONTENT_RESOURCE_TYPE_BY_ROW_TYPE[group.rowType];
  const columns = deps.columnsByType[group.rowType];
  const failures: BulkFailure[] = [];

  interface TranslationCell {
    columnId: string;
    key: string;
    value: string;
  }
  const writes: TranslationCell[] = [];
  const clears: TranslationCell[] = [];
  /** Cells whose translation does NOT live on this row's translatableResource
   * (metafields, product options) — written below against their own GIDs. */
  const subResourceCells: { columnId: string; column: ColumnDescriptor; value: string }[] = [];
  /** The featured-image alt: Shopify target is the image's OWN GID, the DB
   * mirror stays on this row — a third shape, handled separately below. */
  const featuredAltCells: { columnId: string; value: string }[] = [];
  for (const [columnId, value] of Object.entries(group.cells)) {
    const column = columns.find((c) => c.id === columnId);
    if (column && isFeaturedImageAltColumn(column)) {
      if (!column.translatable) {
        failures.push(failureOf(group, `Column "${columnId}" is not translatable.`, columnId));
        continue;
      }
      featuredAltCells.push({ columnId, value });
      continue;
    }
    if (column && isSubResourceColumn(column)) {
      // The `translatable` gate still applies here — diverting BEFORE checking
      // it would let a read-only rich_text metafield through on this path
      // (both entrances validate too, this is the defensive second half).
      if (!column.translatable) {
        failures.push(failureOf(group, `Column "${columnId}" is not translatable.`, columnId));
        continue;
      }
      subResourceCells.push({ columnId, column, value });
      continue;
    }
    const key = column ? translationKeyForColumn(column, group.rowType) : null;
    if (!column || !key) {
      // Validation rejected non-translatable columns already — reaching this
      // is a programming error, surfaced per cell (never silently dropped).
      failures.push(failureOf(group, `Column "${columnId}" is not translatable.`, columnId));
      continue;
    }
    if (value === "") clears.push({ columnId, key, value });
    else writes.push({ columnId, key, value });
  }

  if (subResourceCells.length > 0) {
    failures.push(...(await persistSubResourceTranslations(group, subResourceCells, deps)));
  }
  for (const cell of featuredAltCells) {
    const outcome = await writeFeaturedImageAltTranslation(group, cell, deps);
    if (outcome !== null && typeof outcome === "object") {
      // Fill-only, deliberately not written: no claim, no failure.
      deps.skips[outcome.skipped]++;
      continue;
    }
    const error = outcome;
    if (error) failures.push(failureOf(group, error, cell.columnId));
    else {
      // The featured alt is its OWN surface and is claimed under its OWN key
      // (translation-locks.shared.ts) — never under the row's.
      //
      // The row's own repairs cannot reach an `image_alt_text` row: the
      // `collections/update` webhook's reconciliation and
      // reconcileAfterPrimarySave both work from the keys of the row's own
      // `translatableResource`, and this key is not one of them (it lives on
      // the IMAGE resource as `alt`). This column exists on collection and
      // ARTICLE rows, and an article has no update webhook at all. So claiming
      // the row protected nothing here and made a collection's field
      // reconciliation bail for 30 seconds instead: with auto-translate on the
      // purge is off, so the row's own field translations were then neither
      // refreshed nor removed — permanently, since the sync has advanced their
      // digest baseline by the time anything looks again.
      //
      // A MARKET write marks the market key instead of nothing: the repair must
      // not see it (it would abort a global run it cannot collide with), while
      // the content sync's cache rewrite deletes every fetched layer and does
      // have to see it.
      markTranslationSaved(
        group.marketId === ""
          ? featuredAltLockId(group.rowId)
          : marketLayerLockId(featuredAltLockId(group.rowId)),
      );
      // The repair addresses the IMAGE resource, so that is the id this write
      // has to be recorded under. The write above resolved (and cached) it.
      // GLOBAL layer only, for the reason the row path spells out: a market
      // override is not a value the repair could ever overwrite, and recording
      // one hides the GLOBAL alt translation from the repair AND the purge.
      const writtenImageId = deps.featuredImageIds.get(group.rowId);
      if (writtenImageId) {
        if (group.marketId === "") {
          recordBulkForeignWrite(deps.repairPlan, writtenImageId, group.locale, "alt");
        } else {
          recordBulkMarketWrite(deps.repairPlan, writtenImageId, group.marketId, group.locale, "alt");
        }
      }
    }
  }

  // Duplicate-slug guard (same rule as updateContent in the single editor):
  // a handle "translation" identical to the primary handle causes Shopify
  // routing conflicts across locales. The single editor silently skips it; in
  // a 250-row grid a silent skip is invisible, so it is an explicit cell
  // failure here.
  const handleIndex = writes.findIndex((w) => w.key === "handle");
  if (handleIndex >= 0) {
    const primaryHandle = await loadPrimaryHandle(db, shop, group).catch(() => null);
    if (primaryHandle && writes[handleIndex].value.trim() === primaryHandle.trim()) {
      failures.push(
        failureOf(
          group,
          "The translated handle is identical to the primary handle — duplicate slugs across locales cause routing conflicts.",
          writes[handleIndex].columnId,
        ),
      );
      writes.splice(handleIndex, 1);
    }
  }

  // §3.3 foreign half — captured BEFORE the write, because afterwards the old
  // translated handle is gone. `writes` is re-scanned rather than reusing
  // `handleIndex`: the duplicate-slug guard above may just have removed it.
  const capturedTranslatedHandle = await captureTranslatedHandleForRedirect(
    group,
    writes.some((w) => w.key === "handle") || clears.some((c) => c.key === "handle"),
    deps,
  );
  /** The handle translation Shopify CONFIRMED — `""` for a confirmed clear,
   *  `undefined` while nothing is confirmed. */
  let confirmedHandle: string | undefined;

  // ── Digest rule (§6.3, ONE strict rule): no digest ⇒ one re-fetch of the
  // resource ⇒ still none ⇒ cell error. No Shopify write, NO DB write.
  let digestsForResource = deps.digests.get(resourceId);
  const missingDigest = writes.some((w) => !digestsForResource?.get(w.key));
  if (missingDigest && !deps.digestRefetched.has(resourceId)) {
    deps.digestRefetched.add(resourceId);
    try {
      const fresh = await fetchDigestsForResource(gateway, resourceId);
      const merged = new Map(digestsForResource ?? []);
      for (const [key, digest] of fresh) merged.set(key, digest);
      deps.digests.set(resourceId, merged);
      digestsForResource = merged;
    } catch {
      // Re-fetch failed — the writes without a digest fail per cell below.
    }
  }

  const ready: (TranslationCell & { digest: string })[] = [];
  for (const write of writes) {
    const digest = digestsForResource?.get(write.key);
    if (deps.fillOnly) {
      // Precondition of a fill-only write (ApplyContext.fillOnly): still empty
      // at Shopify, and still the text the translation was made for.
      const verdict = fillOnlyVerdict(
        deps,
        resourceId,
        locale,
        write.key,
        digest,
        group.expected?.[write.columnId],
      );
      if (verdict === "unknown") {
        failures.push(failureOf(group, FILL_UNKNOWN_MESSAGE, write.columnId));
        continue;
      }
      if (verdict === "filled" || verdict === "changed") {
        deps.skips[verdict]++;
        continue;
      }
    }
    if (!digest) {
      // Expected for meta_title/meta_description without a primary SEO
      // override (Plan §14 no. 6) — still a cell error, never a silent skip
      // or a DB-only row.
      failures.push(
        failureOf(
          group,
          `Shopify provides no translatable digest for "${write.key}" on this resource — the translation cannot be registered. (For SEO fields this means the primary SEO value has not been set.)`,
          write.columnId,
        ),
      );
      continue;
    }
    ready.push({ ...write, digest });
  }

  if (ready.length > 0) {
    const inputs: TranslationInput[] = ready.map((w) => ({
      key: w.key,
      value: w.value,
      locale,
      translatableContentDigest: w.digest,
      ...(marketId ? { marketId } : {}),
    }));
    try {
      const { confirmedKeys, confirmedValues, userErrors } = await registerAndVerify(gateway, resourceId, inputs);
      for (const write of ready) {
        if (!confirmedKeys.has(write.key)) {
          failures.push(
            failureOf(
              group,
              userErrors[0]?.message ??
                "Shopify reported no error but did not store this translation — nothing was saved.",
              write.columnId,
            ),
          );
          continue;
        }
        // Webhook shield BEFORE the DB mirror — Shopify already holds the new
        // value, so the rebound protection must be active even if the mirror
        // fails (same ordering as updateContent).
        markTranslationSaved(resourceId);
        // …and WHAT was written. This row's repair is ours, and this is what
        // keeps it off the very value the merchant just typed — see
        // `alreadyWritten` in stale-translation-sync.server.ts.
        //
        // GLOBAL layer only, and for the opposite reason to the mark above:
        // the repair writes global rows, so a MARKET override is not the value
        // it would overwrite. Recording one silenced the repair for a GLOBAL
        // translation nobody had touched — neither refreshed nor removed, since
        // the purge stood down when the candidate was collected. That is the
        // worst outcome this module has, reached through a second channel.
        if (group.marketId === "") {
          recordBulkForeignWrite(deps.repairPlan, resourceId, locale, write.key);
        } else {
          // A MARKET write of this save. Nothing re-translates that layer, so
          // this is not about the repair — it is about the market PURGE, which
          // another row group of the same save may run a moment later.
          recordBulkMarketWrite(deps.repairPlan, resourceId, group.marketId, locale, write.key);
        }
        // What Shopify ECHOED, not what was sent. The same rule the theme path
        // already follows for autofix-normalised richtext: mirroring the raw
        // value diverges the DB from the storefront, and for `handle` it would
        // point the redirect at an address nobody serves.
        const storedValue = confirmedValues.get(write.key) ?? write.value;
        if (write.key === "handle") confirmedHandle = storedValue;
        if (group.rowType === "image") {
          // PRODUCT media mirror into ProductImageAltTranslation (keyed by the
          // ProductImage CACHE row) — the store the single editor and the SEO
          // bulk fix write, so all three read each other's rows. Every OTHER
          // image of the shop has no such row and uses the generic
          // ContentTranslation table under resourceType "MediaImage".
          // A medium shared by several products is cached once per product:
          // the value goes onto EVERY such row (`mirrorProductMediaAlt`).
          const cacheId = await imageCacheIdFor(deps, resourceId);
          if (cacheId) {
            const mirrored = await mirrorProductMediaAlt(db, {
              shop,
              mediaId: resourceId,
              locale,
              marketId,
              value: storedValue,
            });
            if (mirrored === "imageGone") {
              throw new Error(
                `The alt translation of ${resourceId} is live on Shopify but its product image row is gone — resync the product.`,
              );
            }
          } else {
            await mirrorLibraryImageAlt(db, {
              shop,
              mediaId: resourceId,
              key: write.key,
              locale,
              marketId,
              value: storedValue,
              digest: write.digest,
            });
          }
        } else if (group.rowType === "metaobject") {
          // Metaobject translations mirror into their OWN table (Phase 5,
          // unique shop_metaobjectId_key_locale_marketId) — the shape every
          // existing writer and the sync use. `type` comes from the cache
          // row; "" if the metaobject is (pathologically) uncached, the sync
          // repairs it.
          const cached = await db.metaobject.findUnique({
            where: { shop_id: { shop, id: resourceId } },
            select: { type: true },
          });
          await db.metaobjectTranslation.upsert({
            where: {
              shop_metaobjectId_key_locale_marketId: {
                shop,
                metaobjectId: resourceId,
                key: write.key,
                locale,
                marketId,
              },
            },
            update: { value: storedValue, outdated: false },
            create: {
              shop,
              metaobjectId: resourceId,
              type: cached?.type ?? "",
              key: write.key,
              value: storedValue,
              locale,
              marketId,
              outdated: false,
            },
          });
        } else {
          await db.contentTranslation.upsert({
            where: {
              shop_resourceId_key_locale_marketId: {
                shop,
                resourceId,
                key: write.key,
                locale,
                marketId,
              },
            },
            update: { value: storedValue, digest: write.digest, resourceType },
            create: {
              shop,
              resourceId,
              resourceType,
              key: write.key,
              value: storedValue,
              locale,
              marketId,
              digest: write.digest,
            },
          });
        }
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      for (const write of ready) failures.push(failureOf(group, message, write.columnId));
    }
  }

  if (clears.length > 0) {
    try {
      const { confirmedKeys, userErrors } = await removeAndVerify(
        gateway,
        resourceId,
        clears.map((c) => c.key),
        locale,
        marketId,
      );
      for (const clear of clears) {
        if (!confirmedKeys.has(clear.key)) {
          // NOT confirmed ⇒ the local row is NOT deleted (CLAUDE.md
          // invariant) — otherwise the field looks gone locally while it
          // survives on the storefront.
          failures.push(
            failureOf(
              group,
              userErrors[0]?.message ??
                "Shopify did not confirm the translation removal — the local value was kept.",
              clear.columnId,
            ),
          );
          continue;
        }
        markTranslationSaved(resourceId);
        // A CLEARED value is just as deliberate: the merchant emptied this
        // translation in this save, so the repair must not write it back.
        // Global layer only, exactly as above.
        if (group.marketId === "") {
          recordBulkForeignWrite(deps.repairPlan, resourceId, locale, clear.key);
        }
        // A cleared handle: the locale is served under the PRIMARY handle
        // again, so the dead translated URL gets a redirect there.
        if (clear.key === "handle") confirmedHandle = "";
        if (group.rowType === "image") {
          // Cleared alt translation — the row goes only because Shopify already
          // confirmed the removal above (CLAUDE.md).
          // Every product's row of a shared medium goes, not only one.
          const cacheId = await imageCacheIdFor(deps, resourceId);
          if (cacheId) {
            await mirrorProductMediaAlt(db, { shop, mediaId: resourceId, locale, marketId, value: "" });
          } else {
            await mirrorLibraryImageAlt(db, { shop, mediaId: resourceId, key: clear.key, locale, marketId, value: "" });
          }
        } else if (group.rowType === "metaobject") {
          await db.metaobjectTranslation.deleteMany({
            where: { shop, metaobjectId: resourceId, key: clear.key, locale, marketId },
          });
        } else {
          await db.contentTranslation.deleteMany({
            where: { shop, resourceId, key: clear.key, locale, marketId },
          });
        }
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      for (const clear of clears) failures.push(failureOf(group, message, clear.columnId));
    }
  }

  // AFTER both loops: only a translation Shopify confirmed changed a URL, and
  // an unconfirmed write leaves the old translated handle in place.
  await finishTranslatedHandleRedirect(capturedTranslatedHandle, confirmedHandle, group, deps);

  return failures;
}

/**
 * Featured-image alt translation of a collection / article.
 *
 * The only translation in this editor whose Shopify target and DB mirror have
 * DIFFERENT ids: Shopify stores it as key `alt` on the image's own
 * `CollectionImage`/`ArticleImage` GID, while the row lives in
 * `ContentTranslation` on the PARENT with key `image_alt_text` — the exact
 * shape `saveImageAltTextTranslation` in the single editor writes, so the two
 * editors read each other's rows.
 *
 * The image GID is not cached anywhere, so it is resolved from the parent per
 * row. Constructing it from the parent's numeric id is impossible: the probe
 * confirmed `gid://shopify/MediaImage/<same number>` resolves to nothing, and
 * the file's MediaImage carries a SEPARATE (empty) alt.
 *
 * Same echo rules as every other path here: no digest ⇒ cell error and NO DB
 * write; a removal that Shopify does not confirm keeps the local row.
 *
 * Returns an error message, or null on success.
 */
async function writeFeaturedImageAltTranslation(
  group: BulkDiffRowGroup,
  cell: { columnId: string; value: string },
  deps: PersistDeps,
): Promise<string | null | FillSkip> {
  const { value } = cell;
  const { db, shop, gateway } = deps;
  const { locale, marketId } = group;
  const resourceType = CONTENT_RESOURCE_TYPE_BY_ROW_TYPE[group.rowType];
  const dbKey = "image_alt_text";

  let imageResourceId: string;
  try {
    const resolved = await fetchFeaturedImageId(deps, group.rowType, group.rowId);
    if (!resolved) {
      return "This collection/article has no featured image on Shopify — there is nothing to translate.";
    }
    imageResourceId = resolved;
  } catch (err: unknown) {
    return err instanceof Error ? err.message : String(err);
  }

  if (value === "") {
    try {
      const { confirmedKeys, userErrors } = await removeAndVerify(gateway, imageResourceId, ["alt"], locale, marketId);
      if (!confirmedKeys.has("alt")) {
        return (
          userErrors[0]?.message ??
          "Shopify did not confirm the translation removal — the local value was kept."
        );
      }
      await db.contentTranslation.deleteMany({
        where: { shop, resourceId: group.rowId, resourceType, key: dbKey, locale, marketId },
      });
      return null;
    } catch (err: unknown) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  if (deps.fillOnly) {
    // The image is not part of the run's prefetch (its GID is only known once
    // the parent is asked), so its live translations and digest are read here,
    // for this one language: one more call per featured-alt cell, which
    // estimateCalls counts.
    if (!deps.live.get(imageResourceId)?.has(locale)) {
      const state = await loadTranslatableState(gateway, [imageResourceId], ["alt"], { liveLocales: [locale] });
      const digestsOfImage = state.digests.get(imageResourceId);
      if (digestsOfImage) deps.digests.set(imageResourceId, digestsOfImage);
      const filledOfImage = state.filled.get(imageResourceId);
      if (filledOfImage) {
        const merged = deps.live.get(imageResourceId) ?? new Map<string, Set<string>>();
        for (const [loc, keys] of filledOfImage) merged.set(loc, keys);
        deps.live.set(imageResourceId, merged);
      }
    }
    const verdict = fillOnlyVerdict(
      deps,
      imageResourceId,
      locale,
      "alt",
      deps.digests.get(imageResourceId)?.get("alt"),
      group.expected?.[cell.columnId],
    );
    if (verdict === "unknown") return FILL_UNKNOWN_MESSAGE;
    if (verdict === "filled" || verdict === "changed") return { skipped: verdict };
  }

  let digest = deps.digests.get(imageResourceId)?.get("alt");
  if (!digest && !deps.digestRefetched.has(imageResourceId)) {
    deps.digestRefetched.add(imageResourceId);
    try {
      const fresh = await fetchDigestsForResource(gateway, imageResourceId);
      deps.digests.set(imageResourceId, fresh);
      digest = fresh.get("alt");
    } catch {
      // fall through to the cell error below
    }
  }
  if (!digest) {
    // The image exists but exposes no `alt` digest — almost always because the
    // PRIMARY alt text is empty: translatableContent only lists keys that have
    // a value (CLAUDE.md). Say so, instead of "not translatable".
    return "Shopify offers no translatable alt text for this image — set the alt text in the primary language first.";
  }

  try {
    const { confirmedKeys, userErrors } = await registerAndVerify(gateway, imageResourceId, [
      {
        key: "alt",
        value,
        locale,
        translatableContentDigest: digest,
        ...(marketId ? { marketId } : {}),
      },
    ]);
    if (!confirmedKeys.has("alt")) {
      return (
        userErrors[0]?.message ??
        "Shopify reported no error but did not store this translation — nothing was saved."
      );
    }
    await db.contentTranslation.upsert({
      where: {
        shop_resourceId_key_locale_marketId: { shop, resourceId: group.rowId, key: dbKey, locale, marketId },
      },
      update: { value, digest, resourceType },
      create: { shop, resourceId: group.rowId, resourceType, key: dbKey, value, locale, marketId, digest },
    });
    return null;
  } catch (err: unknown) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** `collection(id){image{id}}` / `article(id){image{id}}` — the parent is the
 * only route to the image's GID (it is cached nowhere, and cannot be derived
 * from the parent id). Exported for the translate run's plan-time read, which
 * addresses the same image the write will. */
export async function resolveFeaturedImageId(
  gateway: GraphqlClient,
  rowType: BulkRowType,
  parentId: string,
): Promise<string | null> {
  const field = rowType === "article" ? "article" : "collection";
  const response = await gateway.graphql(
    `#graphql
      query bulkFeaturedImageId($id: ID!) {
        ${field}(id: $id) { image { id } }
      }`,
    { variables: { id: parentId } },
  );
  const payload = (await response.json()) as {
    data?: Record<string, { image?: { id?: string | null } | null } | null>;
    errors?: Array<{ message: string }>;
  };
  if (payload.errors?.length) throw new Error(payload.errors[0].message);
  return payload.data?.[field]?.image?.id ?? null;
}

async function fetchFeaturedImageId(
  deps: PersistDeps,
  rowType: BulkRowType,
  parentId: string,
): Promise<string | null> {
  // A foreign group is per (row, locale, market), so translating ONE
  // collection's alt into five languages would otherwise issue five identical
  // lookups — plus a sixth from the §6.6 invalidation.
  const cached = deps.featuredImageIds.get(parentId);
  if (cached !== undefined) return cached;
  const imageId = await resolveFeaturedImageId(deps.gateway, rowType, parentId);
  deps.featuredImageIds.set(parentId, imageId);
  return imageId;
}

/**
 * Foreign-locale writes for SUB-RESOURCE cells (Plan §4.1/§4.2 columns whose
 * translation lives on their own Shopify resource):
 *
 *   metafield cell     → the Metafield gid,       key "value"
 *   option name cell   → the ProductOption gid,   key "name"
 *   option values cell → ONE ProductOptionValue gid per entry, key "name"
 *
 * Same three invariants as the row path: digest rule (§6.3), echo-verified
 * register/remove, DB mirror only for CONFIRMED keys. The resourceType strings
 * mirror the single-item editor's (sub-resources.action.ts), so both editors
 * read and write the same ContentTranslation rows.
 *
 * A values cell fans out to several resources but stays ONE cell for the
 * merchant: any failing entry fails the whole cell (with the entry named), so
 * the grid never shows a green cell over a half-written list.
 */
async function persistSubResourceTranslations(
  group: BulkDiffRowGroup,
  cells: { columnId: string; column: ColumnDescriptor; value: string }[],
  deps: PersistDeps,
): Promise<BulkFailure[]> {
  const { db, shop, gateway } = deps;
  const { locale, marketId } = group;
  const failures: BulkFailure[] = [];
  const cache = deps.subResourceCaches.get(group.rowId) ?? EMPTY_SUB_RESOURCE_CACHE;

  for (const cell of cells) {
    const targets = subResourceTargetsForColumn(cell.column, cache);
    if (!targets || targets.length === 0) {
      failures.push(
        failureOf(
          group,
          cell.column.kind === "metafield"
            ? "This metafield is not in the local cache — resync this product first."
            : "This option cannot be translated here (linked to metaobjects, missing, or cached without Shopify ids) — use the single-item editor.",
          cell.columnId,
        ),
      );
      continue;
    }

    // Pair each target with the value it should carry. A values cell is the
    // only 1:n case and must line up positionally with the option's values.
    let pairs: { target: SubResourceTarget; value: string }[];
    if (cell.column.kind === "option" && cell.column.optionField === "values") {
      if (cell.value === "") {
        pairs = targets.map((target) => ({ target, value: "" }));
      } else {
        const names = cell.value.split(LIST_DISPLAY_SEPARATOR.trim()).map((v) => v.trim());
        if (names.length !== targets.length) {
          failures.push(
            failureOf(
              group,
              `This option has ${targets.length} value(s) — the translation must list exactly ${targets.length}, separated by "|".`,
              cell.columnId,
            ),
          );
          continue;
        }
        if (names.some((n) => n === "")) {
          failures.push(
            failureOf(group, "Option values must not be empty — separate values with |.", cell.columnId),
          );
          continue;
        }
        pairs = targets.map((target, index) => ({ target, value: names[index] }));
      }
    } else if (cell.column.kind === "metafield" && cell.column.metafieldType === METAFIELD_TYPE_LIST_SINGLE_LINE) {
      // A list metafield stores a JSON ARRAY — the translation must use the
      // same shape as the primary value (persistProductMetafields converts the
      // same way), otherwise the storefront reads a single string.
      if (cell.value === "") {
        pairs = [{ target: targets[0], value: "" }];
      } else {
        const parsed = parseListMetafieldInput(cell.value);
        if (!parsed.ok) {
          failures.push(
            failureOf(group, "List values must not be empty — separate values with |.", cell.columnId),
          );
          continue;
        }
        pairs = [{ target: targets[0], value: JSON.stringify(parsed.values) }];
      }
    } else {
      pairs = [{ target: targets[0], value: cell.value }];
    }

    // Fill-only: the cell must address the SAME targets in the SAME order the
    // plan translated (option values pair by position: a value added, removed
    // or reordered since would put a text on the wrong entry).
    if (deps.fillOnly) {
      const plannedOrder = group.expected?.[cell.columnId]?.[EXPECTED_ORDER_KEY];
      if (plannedOrder !== undefined && plannedOrder !== expectedOrderOf(pairs.map((p) => p.target.resourceId))) {
        // A different target list reads as "changed" only when Shopify was
        // ASKED about it: a target the live read did not answer for is
        // UNKNOWN (the same rule fillOnlyVerdict applies), never a changed
        // source -- the merchant is told to retry rather than that the text
        // moved.
        if (pairs.some((p) => !deps.live.get(p.target.resourceId)?.get(locale))) {
          failures.push(failureOf(group, FILL_UNKNOWN_MESSAGE, cell.columnId));
          continue;
        }
        deps.skips.changed++;
        continue;
      }
    }

    let cellFailed: string | null = null;
    const claimed: string[] = [];
    // Fill-only: targets left alone on purpose (see FillSkip). An option-VALUES
    // cell is one cell over N resources — an entry that already has its
    // translation stays, the rest is written, and the CELL only counts as
    // skipped when nothing in it was written.
    const cellSkips = { changed: 0, filled: 0 };
    for (const pair of pairs) {
      const outcome = await writeSubResourceTranslation(
        pair.target,
        pair.value,
        deps,
        group.expected?.[cell.columnId],
      );
      if (outcome !== null && typeof outcome === "object") {
        cellSkips[outcome.skipped]++;
        continue;
      }
      const error = outcome;
      if (error && !cellFailed) cellFailed = error;
      if (!error) {
        claimed.push(pair.target.resourceId);
        // Global layer only — see the row path's note: a market override is not
        // a value the repair would ever overwrite, and recording one hides a
        // global translation from BOTH the repair and the purge.
        if (group.marketId === "") {
          recordBulkForeignWrite(deps.repairPlan, pair.target.resourceId, group.locale, pair.target.key);
        } else {
          recordBulkMarketWrite(
            deps.repairPlan,
            pair.target.resourceId,
            group.marketId,
            group.locale,
            pair.target.key,
          );
        }
      }
    }
    if (cellFailed) failures.push(failureOf(group, cellFailed, cell.columnId));
    else if (claimed.length === 0 && cellSkips.changed + cellSkips.filled > 0) {
      // Nothing of this cell was written: one skipped CELL, "changed" winning
      // because it is the one the merchant may want to look at.
      deps.skips[cellSkips.changed > 0 ? "changed" : "filled"]++;
    }
    // The SUB-RESOURCES themselves, and the private lock their repair runs
    // under (translation-locks.shared.ts) — never the row. That repair watches
    // the resources it is about to write plus its own lock, not the product,
    // so a claim on the row alone is invisible to it and the AI would
    // overwrite this value. And the row's own repair never sees a
    // sub-resource, so claiming the row protected nothing while making the
    // `products/update` webhook's field reconciliation bail for 30 seconds:
    // with auto-translate on the purge is off, so the row's field translations
    // were then neither refreshed nor removed — permanently, since the sync
    // has advanced their digest baseline by then. The product sync's own
    // shield asks for this private key BY NAME, so it is unaffected.
    //
    // GLOBAL layer only: that repair writes global rows, so a MARKET override
    // can never collide with it, and aborting it over one would leave its
    // remaining entries in neither list.
    if (claimed.length === 0) continue;
    if (group.marketId === "") {
      markTranslationSaved(subResourceLockId(group.rowId));
      for (const resourceId of claimed) markTranslationSaved(resourceId);
    } else {
      // A market write shields the product sync's cache rewrite — which
      // deletes every fetched layer — without being visible to the repair.
      markTranslationSaved(marketLayerLockId(subResourceLockId(group.rowId)));
    }
  }

  return failures;

  /** ONE resource, ONE key. Returns an error message, or null on success — or,
   *  in fill-only mode, a FillSkip when the target was deliberately left alone. */
  async function writeSubResourceTranslation(
    target: SubResourceTarget,
    value: string,
    persistDeps: PersistDeps,
    expectedMap?: Record<string, string>,
  ): Promise<string | null | FillSkip> {
    // Clearing: Shopify rejects blank option/metafield translations, so a
    // cleared cell REMOVES the translation — and the local row only goes when
    // Shopify confirms the removal (CLAUDE.md).
    if (value === "") {
      try {
        const { confirmedKeys, userErrors } = await removeAndVerify(
          gateway,
          target.resourceId,
          [target.key],
          locale,
          marketId,
        );
        if (!confirmedKeys.has(target.key)) {
          return (
            userErrors[0]?.message ??
            "Shopify did not confirm the translation removal — the local value was kept."
          );
        }
        await db.contentTranslation.deleteMany({
          where: { shop, resourceId: target.resourceId, key: target.key, locale, marketId },
        });
        return null;
      } catch (err: unknown) {
        return err instanceof Error ? err.message : String(err);
      }
    }

    if (persistDeps.fillOnly) {
      const verdict = fillOnlyVerdict(
        persistDeps,
        target.resourceId,
        locale,
        target.key,
        persistDeps.digests.get(target.resourceId)?.get(target.key),
        expectedMap,
      );
      if (verdict === "unknown") return FILL_UNKNOWN_MESSAGE;
      if (verdict === "filled" || verdict === "changed") return { skipped: verdict };
    }

    // §6.3 digest rule: prefetched, ONE re-fetch, then cell error — no Shopify
    // write and no DB-only row.
    let digest = persistDeps.digests.get(target.resourceId)?.get(target.key);
    if (!digest && !persistDeps.digestRefetched.has(target.resourceId)) {
      persistDeps.digestRefetched.add(target.resourceId);
      try {
        const fresh = await fetchDigestsForResource(gateway, target.resourceId);
        persistDeps.digests.set(target.resourceId, fresh);
        digest = fresh.get(target.key);
      } catch {
        // fall through to the cell error below
      }
    }
    if (!digest) {
      return target.resourceType === "Metafield"
        ? "Shopify provides no translatable digest for this metafield — its definition is not marked as translatable."
        : "Shopify provides no translatable digest for this option value — nothing was saved.";
    }

    try {
      const { confirmedKeys, userErrors } = await registerAndVerify(gateway, target.resourceId, [
        {
          key: target.key,
          value,
          locale,
          translatableContentDigest: digest,
          ...(marketId ? { marketId } : {}),
        },
      ]);
      if (!confirmedKeys.has(target.key)) {
        return (
          userErrors[0]?.message ??
          "Shopify reported no error but did not store this translation — nothing was saved."
        );
      }
      await db.contentTranslation.upsert({
        where: {
          shop_resourceId_key_locale_marketId: {
            shop,
            resourceId: target.resourceId,
            key: target.key,
            locale,
            marketId,
          },
        },
        update: { value, digest, resourceType: target.resourceType },
        create: {
          shop,
          resourceId: target.resourceId,
          resourceType: target.resourceType,
          key: target.key,
          value,
          locale,
          marketId,
          digest,
        },
      });
      return null;
    } catch (err: unknown) {
      return err instanceof Error ? err.message : String(err);
    }
  }
}

// ─── Variant rows: ONE productVariantsBulkUpdate per PRODUCT (Plan §5.4) ───

/** Deliberately NO variant chunking per call (Plan §14 no. 2): Shopify
 * documents no per-call variant limit; the real bounds are the per-product
 * variant limit and dynamic query cost, and the gateway's THROTTLED retry
 * covers the latter. `inventoryQuantity` is NEVER part of the input (§11). */
const PRODUCT_VARIANTS_BULK_UPDATE = `#graphql
  mutation bulkEditorVariantUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      productVariants {
        id
        sku
        price
        compareAtPrice
        barcode
        taxable
        inventoryPolicy
      }
      userErrors {
        field
        message
      }
    }
  }`;

interface VariantBulkInput {
  id: string;
  price?: string;
  compareAtPrice?: string | null;
  barcode?: string | null;
  inventoryItem?: { sku: string };
  /** §Phase 4 — the two commerce fields that are the VARIANT's own. Everything
   *  else in that block lives on its InventoryItem and needs a second
   *  mutation (see persistVariantInventoryItems). */
  taxable?: boolean;
  inventoryPolicy?: string;
}

/**
 * One variant to write, and the grid row a failure belongs to.
 *
 * The two came apart when a PRODUCT row learned to carry its single variant's
 * price: the mutation addresses the VARIANT, while a failure has to be marked
 * on the cell the merchant typed in — which is a product row's cell. For an
 * ordinary variant row the two ids are the same, and were until now the same
 * field, which is why the mirror below used to key on `group.rowId`.
 */
interface VariantWriteTarget {
  /** The row group the failures belong to — a variant row, or the product row
   *  whose one variant this is. */
  group: BulkDiffRowGroup;
  /** The ProductVariant GID the mutation addresses. */
  variantId: string;
  /** The variant-shaped cells of that group (a product row's other cells go
   *  through the product's own stages). */
  cells: Record<string, string>;
}

interface PreparedVariantInput {
  target: VariantWriteTarget;
  input: VariantBulkInput;
  /** columnIds actually carried by `input` — failure attribution set. */
  columnIds: string[];
}

/** Maps the tail of a userErrors field path to the grid column
 * ("price" → var.price, "inventoryItem"/"sku" → var.sku). */
function variantColumnForErrorField(tail: string): string | null {
  switch (tail) {
    case "price":
      return VAR_PRICE_COLUMN_ID;
    case "compareAtPrice":
      return VAR_COMPARE_AT_COLUMN_ID;
    case "barcode":
      return VAR_BARCODE_COLUMN_ID;
    case "sku":
    case "inventoryItem":
      return VAR_SKU_COLUMN_ID;
    case "taxable":
      return VAR_TAXABLE_COLUMN_ID;
    case "inventoryPolicy":
      return VAR_INVENTORY_POLICY_COLUMN_ID;
    default:
      return null;
  }
}

/** Server-side money cell-error text. The negative/ambiguous branches mirror
 * the client's pre-save messages (t.bulkEditor.moneyErrors) — the client
 * catches these while typing, this is the defensive second layer for diffs
 * that arrive via direct POST/CSV. */
function moneyErrorMessage(error: "negative" | "invalid" | "ambiguous", value: string): string {
  switch (error) {
    case "negative":
      return "The amount cannot be negative.";
    case "ambiguous":
      // Finding 3: "1.299" is ambiguous (German thousands vs. English
      // decimal) — never guess; tell the merchant how to disambiguate.
      return `"${value}" is ambiguous — write 1299 or 1.299,00 instead.`;
    default:
      return `"${value}" is not a valid amount.`;
  }
}

/**
 * Builds the ProductVariantsBulkInput for one variant row group, reporting
 * invalid money cells as failures (they are dropped from the input, the rest
 * of the variant still saves — same per-cell semantics as the product base
 * fields). Money rules (Plan §5.5/§14): price is NOT nullable — clearing it
 * is a cell error; compareAtPrice cleared ⇒ explicit null.
 */
function buildVariantInput(target: VariantWriteTarget): { prepared: PreparedVariantInput | null; failures: BulkFailure[] } {
  const { group } = target;
  const failures: BulkFailure[] = [];
  const input: VariantBulkInput = { id: target.variantId };
  const columnIds: string[] = [];

  for (const [columnId, value] of Object.entries(target.cells)) {
    // Cost, weight, customs and `tracked` are fields of the variant's
    // InventoryItem, not of the variant — a different mutation, run after this
    // one (persistVariantInventoryItems).
    if (INVENTORY_ITEM_COLUMN_IDS.has(columnId)) continue;
    switch (columnId) {
      case VAR_PRICE_COLUMN_ID: {
        const parsed = parseMoney(value);
        if (!parsed.ok) {
          failures.push(failureOf(group, moneyErrorMessage(parsed.error, value), columnId));
          break;
        }
        if (parsed.value === null) {
          // §14: price is not nullable at Shopify — clearing is not a valid
          // operation and must surface as a cell error, never a silent skip.
          failures.push(failureOf(group, "The price cannot be empty — Shopify requires a price on every variant.", columnId));
          break;
        }
        input.price = parsed.value;
        columnIds.push(columnId);
        break;
      }
      case VAR_COMPARE_AT_COLUMN_ID: {
        const parsed = parseMoney(value);
        if (!parsed.ok) {
          failures.push(failureOf(group, moneyErrorMessage(parsed.error, value), columnId));
          break;
        }
        // Cleared cell ⇒ explicit null (clears the compare-at price, §14).
        input.compareAtPrice = parsed.value;
        columnIds.push(columnId);
        break;
      }
      case VAR_SKU_COLUMN_ID:
        // SKU lives on the InventoryItem, not the variant — same path as
        // api.update-variant-match-key.tsx. "" clears the SKU (valid).
        input.inventoryItem = { sku: value };
        columnIds.push(columnId);
        break;
      case VAR_BARCODE_COLUMN_ID:
        input.barcode = value === "" ? null : value;
        columnIds.push(columnId);
        break;
      case VAR_TAXABLE_COLUMN_ID:
        // A two-value enum in the grid. Anything but an explicit "false" is
        // taxable — the same reading `attributeInputFor` gives `isPublished`,
        // and the safe direction: a product that owes tax must not stop
        // charging it because a cell arrived malformed.
        input.taxable = value !== "false";
        columnIds.push(columnId);
        break;
      case VAR_INVENTORY_POLICY_COLUMN_ID: {
        const policy = value.trim().toUpperCase();
        // A GraphQL ENUM: a bad value fails at the SCHEMA level, where
        // `userErrors` never sees it and the whole call reads as a success
        // while nothing was written.
        if (!INVENTORY_POLICY_VALUES.has(policy)) {
          failures.push(
            failureOf(group, `"${value}" is not a stock policy — expected DENY or CONTINUE.`, columnId),
          );
          break;
        }
        input.inventoryPolicy = policy;
        columnIds.push(columnId);
        break;
      }
      default:
        // Validation rejected unknown columns already — reaching this is a
        // programming error, surfaced per cell.
        failures.push(failureOf(group, `Column "${columnId}" is not editable on ${group.rowType}.`, columnId));
    }
  }

  if (columnIds.length === 0) return { prepared: null, failures };
  return { prepared: { target, input, columnIds }, failures };
}

/** Shopify's `ProductVariantInventoryPolicy`, as the server-side gate. The
 *  grid offers exactly these (the column's `selectOptions`); this is the
 *  second layer, for a diff that arrives by direct POST or CSV import. */
const INVENTORY_POLICY_VALUES = new Set<string>(INVENTORY_POLICIES);

/** Which InventoryItem field a grid column writes. */
const INVENTORY_ITEM_FIELD_BY_COLUMN: Record<string, keyof InventoryItemFields> = {
  [VAR_COST_COLUMN_ID]: "cost",
  [VAR_INVENTORY_TRACKED_COLUMN_ID]: "tracked",
  [VAR_REQUIRES_SHIPPING_COLUMN_ID]: "requiresShipping",
  [VAR_COUNTRY_OF_ORIGIN_COLUMN_ID]: "countryCodeOfOrigin",
  [VAR_HS_CODE_COLUMN_ID]: "harmonizedSystemCode",
};

/** The reverse, for attributing a refusal back to its cell. The weight pair
 *  answers with the VALUE column: `writeInventoryItemFields` refuses the two
 *  as one (`field: "weight"`), and a merchant reading "not a valid weight"
 *  looks at the number first. */
const COLUMN_BY_INVENTORY_ITEM_FIELD: Partial<Record<keyof InventoryItemFields, string>> = {
  cost: VAR_COST_COLUMN_ID,
  tracked: VAR_INVENTORY_TRACKED_COLUMN_ID,
  requiresShipping: VAR_REQUIRES_SHIPPING_COLUMN_ID,
  countryCodeOfOrigin: VAR_COUNTRY_OF_ORIGIN_COLUMN_ID,
  harmonizedSystemCode: VAR_HS_CODE_COLUMN_ID,
  weight: VAR_WEIGHT_COLUMN_ID,
  sku: VAR_SKU_COLUMN_ID,
};

/** The cached row a weight write may have to complete itself from. */
interface VariantCommerceRow {
  /** ProductVariant.id — the NUMERIC Shopify id, which is what the mirror in
   *  commerce-write.server.ts is keyed by (the grid's row id is the GID). */
  id: string;
  inventoryItemId: string | null;
  weight: { toString(): string } | null;
  weightUnit: string | null;
}

/**
 * The InventoryItem half of a variant save: cost, tax-free weight, customs and
 * whether Shopify keeps a count at all.
 *
 * ── One mutation per VARIANT, deliberately ─────────────────────────────────
 * `productVariantsBulkUpdate` covers the whole product in one call, but
 * `inventoryItemUpdate` is addressed by a single InventoryItem GID and Shopify
 * offers no bulk form of it. So this is one call per variant that has such a
 * cell — counted by `estimateCalls`, which is what keeps a save that fans out
 * from slipping past MAX_TASK_CALLS.
 *
 * ── The write itself is NOT here ───────────────────────────────────────────
 * It is `writeInventoryItemFields` in commerce-write.server.ts, the same
 * function the single editor's stock panel calls — including its echo check
 * (`tracked` is verified against what Shopify stored, because it decides
 * whether stock exists at all) and its mirror, which is taken from the ECHO
 * because Shopify normalises a cost of "4.5" to "4.50" and may rebase a
 * weight. A second copy of that here is exactly what this file is not allowed
 * to grow.
 *
 * ── The weight is ONE value in two cells ───────────────────────────────────
 * Shopify REPLACES the measurement rather than merging into it, so "change
 * only the unit" is not an operation that exists. A save carrying one half
 * takes the other from the CACHED row — which is the value the merchant was
 * looking at in the neighbouring cell — and refuses when the cache has no unit
 * to take, because a number with no unit is not a weight.
 */
async function persistVariantInventoryItems(
  targets: VariantWriteTarget[],
  deps: PersistDeps,
): Promise<BulkFailure[]> {
  const failures: BulkFailure[] = [];
  const relevant = targets.filter((t) =>
    Object.keys(t.cells).some((columnId) => INVENTORY_ITEM_COLUMN_IDS.has(columnId)),
  );
  if (relevant.length === 0) return failures;

  // ONE lookup for the whole product's rows: the InventoryItem address, plus
  // the weight pair a half-written measurement has to be completed from.
  const rows = new Map<string, VariantCommerceRow>();
  try {
    const found = await deps.db.productVariant.findMany({
      where: { shopifyGid: { in: relevant.map((t) => t.variantId) }, product: { shop: deps.shop } },
      select: { id: true, shopifyGid: true, inventoryItemId: true, weight: true, weightUnit: true },
    });
    for (const row of found) rows.set(row.shopifyGid, row);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    for (const target of relevant) {
      for (const columnId of Object.keys(target.cells)) {
        if (INVENTORY_ITEM_COLUMN_IDS.has(columnId)) {
          failures.push(failureOf(target.group, message, columnId));
        }
      }
    }
    return failures;
  }

  for (const target of relevant) {
    const group = target.group;
    const cells = Object.entries(target.cells).filter(([columnId]) =>
      INVENTORY_ITEM_COLUMN_IDS.has(columnId),
    );
    const columnIds = cells.map(([columnId]) => columnId);
    const row = rows.get(target.variantId);
    const failEveryCell = (message: string) => {
      for (const columnId of columnIds) failures.push(failureOf(group, message, columnId));
    };

    if (!row?.inventoryItemId) {
      // The grid renders these cells read-only without one, so this is the
      // direct-POST / CSV entrance. Naming the resync is the way out.
      failEveryCell(
        "This variant has no Shopify inventory item — cost, weight and customs data are written on it. Resync the product first.",
      );
      continue;
    }

    const fields: InventoryItemFields = {};
    let weightFailed = false;
    for (const [columnId, value] of cells) {
      if (columnId === VAR_WEIGHT_COLUMN_ID || columnId === VAR_WEIGHT_UNIT_COLUMN_ID) continue;
      const field = INVENTORY_ITEM_FIELD_BY_COLUMN[columnId];
      if (field === "cost" || field === "countryCodeOfOrigin" || field === "harmonizedSystemCode") {
        fields[field] = value;
      } else if (field === "tracked" || field === "requiresShipping") {
        // Two-value enums in the grid. Anything but an explicit "false" is
        // true — the same reading every other boolean cell gets.
        fields[field] = value !== "false";
      }
    }

    const weightCell = target.cells[VAR_WEIGHT_COLUMN_ID];
    const unitCell = target.cells[VAR_WEIGHT_UNIT_COLUMN_ID];
    if (weightCell !== undefined || unitCell !== undefined) {
      const value = weightCell !== undefined ? weightCell : row.weight?.toString() ?? "";
      const unit = unitCell !== undefined ? unitCell : row.weightUnit ?? "";
      if (value.trim() === "" || unit.trim() === "") {
        // Both or neither, and the message says which half is missing rather
        // than reporting an invalid weight the merchant can see is fine.
        failures.push(
          failureOf(
            group,
            "A weight needs a value AND a unit — Shopify stores the two as one measurement, so fill both cells.",
            weightCell !== undefined ? VAR_WEIGHT_COLUMN_ID : VAR_WEIGHT_UNIT_COLUMN_ID,
          ),
        );
        weightFailed = true;
      } else {
        fields.weight = { value, unit };
      }
    }

    if (Object.keys(fields).length === 0) continue;

    const result = await writeInventoryItemFields(deps.gateway, deps.db, deps.shop, {
      variantId: row.id,
      inventoryItemId: row.inventoryItemId,
      fields,
    });
    if (result.ok) continue;

    // `inventoryItemUpdate` applies as a UNIT, and a value this app refuses
    // before sending aborts the same unit — so nothing was written for ANY of
    // this variant's item cells and every one of them has to say so. Reporting
    // only the cell that was named let the grid prune the others as saved: a
    // cost of "12.00" beside a country of "Germany" was silently lost, which is
    // the false-success pattern one cell at a time.
    //
    // The named cell still gets Shopify's own words (or this app's specific
    // refusal); the rest get the atomicity explanation, exactly as the variant
    // bulk update already reports for a refused sibling.
    const message = result.message ?? inventoryItemWarningMessage(result.warning, result.field);
    const named = result.field ? COLUMN_BY_INVENTORY_ITEM_FIELD[result.field] : undefined;
    for (const columnId of columnIds) {
      if (weightFailed && (columnId === VAR_WEIGHT_COLUMN_ID || columnId === VAR_WEIGHT_UNIT_COLUMN_ID)) {
        continue;
      }
      failures.push(
        failureOf(
          group,
          columnId === named || !named
            ? message
            : `Not saved — another inventory field of this variant was refused (${message})`,
          columnId,
        ),
      );
    }
  }

  return failures;
}

/** A warning code the bulk grid has to say out loud. The single editor renders
 *  these from `t.content.commerceWarnings`; a per-cell failure carries its own
 *  sentence, like every other message in this file. */
function inventoryItemWarningMessage(warning: CommerceWarning, field?: keyof InventoryItemFields): string {
  switch (warning) {
    case "itemFieldsInvalid":
      if (field === "harmonizedSystemCode") {
        return "A customs tariff (HS) code is 6 to 13 digits, e.g. 442090 or 4420900000 — dots and spaces are removed automatically.";
      }
      if (field === "weight") {
        return "The weight is not a number Shopify accepts — use digits with one decimal separator, e.g. 0.25 or 1,5.";
      }
      if (field === "cost") {
        return "The cost is not an amount Shopify accepts — use digits with one decimal separator, e.g. 4.50.";
      }
      if (field === "countryCodeOfOrigin") {
        return "The country of origin needs a two-letter ISO code, e.g. DE or CH.";
      }
      return "Shopify would refuse this value — check the amount, the weight unit or the two-letter country code.";
    case "itemFieldsNotConfirmed":
      return "Shopify did not confirm the change, so nothing was saved locally either.";
    default:
      return "The inventory details could not be saved.";
  }
}

/**
 * Persists the variant row groups of ONE product with ONE
 * productVariantsBulkUpdate (Plan §5.4). userErrors carry a field PATH ARRAY
 * (["variants","2","price"], §14 no. 1) — the index resolves the variant, the
 * tail the column, so the failure lands on exactly that cell. Echo semantics:
 * only values Shopify returns in `productVariants` are mirrored into the DB
 * (userErrors: [] alone is not success — CLAUDE.md invariant).
 */
async function persistVariantProductGroup(
  productId: string,
  targets: VariantWriteTarget[],
  deps: PersistDeps,
): Promise<BulkFailure[]> {
  const { db, gateway } = deps;
  const failures: BulkFailure[] = [];
  const sent: PreparedVariantInput[] = [];

  for (const target of targets) {
    const { prepared, failures: buildFailures } = buildVariantInput(target);
    failures.push(...buildFailures);
    if (prepared) sent.push(prepared);
  }
  if (sent.length === 0) return failures;

  const failEverySentCell = (message: string) => {
    for (const { target, columnIds } of sent) {
      for (const columnId of columnIds) failures.push(failureOf(target.group, message, columnId));
    }
  };

  try {
    const response = await gateway.graphql(PRODUCT_VARIANTS_BULK_UPDATE, {
      variables: { productId, variants: sent.map((s) => s.input) },
    });
    const data = (await response.json()) as {
      data?: {
        productVariantsBulkUpdate?: {
          productVariants?:
            | {
                id: string;
                sku?: string | null;
                price?: string | null;
                compareAtPrice?: string | null;
                barcode?: string | null;
                taxable?: boolean | null;
                inventoryPolicy?: string | null;
              }[]
            | null;
          userErrors?: { field?: string[] | string | null; message: string }[];
        };
      };
      errors?: { message: string }[];
    };
    // collectErrors pattern (api.update-variant-match-key.tsx): merge
    // top-level GraphQL errors with the mutation's userErrors.
    if (data.errors && data.errors.length > 0) {
      failEverySentCell(data.errors[0].message);
      return failures;
    }
    const payload = data.data?.productVariantsBulkUpdate;
    const userErrors = payload?.userErrors ?? [];

    if (userErrors.length > 0) {
      // §14 no. 1: `field` is an ARRAY of path segments
      // (["variants","2","price"]); tolerate the dot-joined string form too.
      // Resolve variants[i] → row group and the field tail → columnId.
      const messageByCell = new Map<string, string>(); // `${rowId}|${columnId}` → message
      for (const err of userErrors) {
        const path = Array.isArray(err.field)
          ? err.field
          : typeof err.field === "string"
            ? err.field.split(".")
            : [];
        const index = path.map((p) => parseInt(p, 10)).find((n) => Number.isInteger(n) && n >= 0);
        const tail = path.length > 0 ? path[path.length - 1] : "";
        const columnId = variantColumnForErrorField(tail);
        if (index !== undefined && index < sent.length && columnId) {
          messageByCell.set(`${sent[index].target.variantId}|${columnId}`, err.message);
        }
      }
      // The mutation applies atomically (no partial updates requested): cells
      // named in an error get the specific message, every other sent cell the
      // atomicity explanation. Nothing is mirrored.
      for (const { target, columnIds } of sent) {
        for (const columnId of columnIds) {
          const specific = messageByCell.get(`${target.variantId}|${columnId}`);
          failures.push(
            failureOf(
              target.group,
              specific ??
                (messageByCell.size > 0
                  ? "Not saved — another variant of the same product failed (Shopify applies the call atomically)."
                  : userErrors[0].message),
              columnId,
            ),
          );
        }
      }
      return failures;
    }

    // Echo check + DB mirror: only the values Shopify RETURNED go into the
    // cache (Plan §5.4 "nur zurückgemeldete Werte spiegeln").
    const echoed = payload?.productVariants ?? [];
    for (const { target, input, columnIds } of sent) {
      const echo = echoed?.find((v) => v.id === target.variantId);
      if (!echo) {
        for (const columnId of columnIds) {
          failures.push(failureOf(target.group, "Shopify did not confirm the variant update.", columnId));
        }
        continue;
      }
      const mirror: Record<string, unknown> = {};
      if (input.price !== undefined) mirror.price = moneyToDecimalString(echo.price ?? null);
      if (input.compareAtPrice !== undefined) {
        mirror.compareAtPrice = echo.compareAtPrice == null ? null : moneyToDecimalString(echo.compareAtPrice);
      }
      if (input.inventoryItem !== undefined) mirror.sku = echo.sku ?? null;
      if (input.barcode !== undefined) mirror.barcode = echo.barcode ?? null;
      if (input.taxable !== undefined) mirror.taxable = echo.taxable ?? null;
      if (input.inventoryPolicy !== undefined) mirror.inventoryPolicy = echo.inventoryPolicy ?? null;
      await db.productVariant.updateMany({ where: { shopifyGid: target.variantId }, data: mirror });
    }
  } catch (err: unknown) {
    failEverySentCell(err instanceof Error ? err.message : String(err));
  }
  return failures;
}

// ─── Entry point ───────────────────────────────────────────────────────────

async function persistRow(group: BulkDiffRowGroup, deps: PersistDeps): Promise<BulkFailure[]> {
  // Foreign-locale groups (Phase 4) go through the verified translation path;
  // a market override without a locale has no meaning (primary content is
  // always global) and is rejected loudly.
  if (group.locale !== "") {
    return persistTranslationRow(group, deps);
  }
  if (group.marketId !== "") {
    return [
      failureOf(group, "A market-specific value requires a foreign language — primary content is always global."),
    ];
  }

  if (group.rowType === "product") {
    return persistProductRow(group, deps);
  }
  if (group.rowType === "metaobject") {
    return persistMetaobjectRow(group, deps);
  }
  if (group.rowType === "image") {
    return persistImageRow(group, deps);
  }

  try {
    return await persistSingleMutationRow(group, deps);
  } catch (err: unknown) {
    // Single-mutation rows fail as a whole — row-level failure (no columnId),
    // the UI falls back to marking the row's dirty cells.
    return [failureOf(group, err instanceof Error ? err.message : String(err))];
  }
}

/**
 * Applies a diff-only payload to Shopify + the DB content cache, one row
 * group at a time. Failures are per cell for product rows (§4.4) and per row
 * for the single-mutation types; neither ever aborts the rest of the batch.
 * `onProgress` lets callers (the detached Task runner) heartbeat progress
 * after every row.
 */
export async function applyBulkDiff(
  ctx: ApplyContext,
  diff: BulkDiffEntry[],
  onProgress?: (processed: number, total: number) => void | Promise<void>,
): Promise<BulkApplyResult> {
  const { db, shop, admin, columnsByType } = ctx;
  const gateway = new ShopifyApiGateway(admin, shop);
  const contentService = new ShopifyContentService(gateway as any); // eslint-disable-line @typescript-eslint/no-explicit-any

  const allGroups = groupDiffByRow(diff);

  // ── Select columns: the VALUE, before anything dispatches on it ───────────
  //
  // Every select cell carries a closed vocabulary, and every one of those
  // values is a GraphQL enum or a boolean somewhere downstream — where a wrong
  // one either fails at the SCHEMA level (a top-level `errors` array with
  // `data: null` that never reaches `userErrors`, i.e. a save that reads as a
  // success while nothing was written) or, worse, parses: the boolean readers
  // take anything that is not the exact string "false" as true, so a pasted
  // "Ja" column switches tax on for every tax-exempt variant it covers.
  //
  // ONE pass, here, because there are three entrances (the route action, the
  // seoBulkMeta task, the bulkEditorTranslate task) and four dispatchers below
  // — and because a rectangular paste and a CSV import bypass the dropdown
  // that would otherwise be the only guard. The offending cell is DROPPED from
  // its group and reported; the rest of the row still saves, like every other
  // per-cell refusal in this file.
  const selectFailures: BulkFailure[] = [];
  for (const group of allGroups) {
    const columns = columnsByType[group.rowType] ?? [];
    for (const columnId of Object.keys(group.cells)) {
      const column = columns.find((c) => c.id === columnId);
      if (!column) continue;
      const value = group.cells[columnId];
      const canonical = canonicalSelectValue(column, value);
      if (canonical === null) {
        // The message NAMES the vocabulary: a merchant fixing a CSV needs to
        // know what to write, and for most of these columns there is no
        // dropdown in front of them to look at.
        const accepted = column.selectOptions ?? [];
        const expected =
          accepted.length > 1
            ? `${accepted.slice(0, -1).join(", ")} or ${accepted[accepted.length - 1]}`
            : accepted.join("");
        selectFailures.push(
          failureOf(group, `"${value}" is not a value this column accepts — expected ${expected}.`, columnId),
        );
        delete group.cells[columnId];
      } else if (canonical !== value) {
        // A spreadsheet's spelling, normalized once so every reader below sees
        // the enum and not the merchant's typing.
        group.cells[columnId] = canonical;
      }
    }
  }
  // ── Fill-only: the shape of the diff, before anything dispatches ──────────
  //
  // A fill-only write is a GLOBAL FOREIGN fill. A primary entry, a market
  // override or a clear is not what it is for, and quietly performing one
  // would be the very overwrite the mode exists to prevent — so each is
  // refused per cell, loudly.
  const fillOnly = ctx.fillOnly === true;
  if (fillOnly) {
    for (const group of allGroups) {
      const wholeGroupRefused = group.locale === "" || group.marketId !== "";
      for (const columnId of Object.keys(group.cells)) {
        if (!wholeGroupRefused && group.cells[columnId] !== "") continue;
        selectFailures.push(
          failureOf(
            group,
            wholeGroupRefused
              ? "A fill-only write is a global translation into another language."
              : "A fill-only write never clears a translation.",
            columnId,
          ),
        );
        delete group.cells[columnId];
      }
    }
  }
  // A row whose ONLY cell was refused has nothing left to write, and
  // dispatching it anyway would run every stage as a no-op and then count the
  // row as saved — "1 row saved" about a row where nothing was.
  const groups = allGroups.filter((g) => Object.keys(g.cells).length > 0);

  // Published foreign locales for the Phase-4b invalidation come from the
  // caller (which already loaded them) — no extra fetch here.
  const foreignLocales = ctx.foreignLocales ?? [];
  // One lookup per run for the §6.6 invalidation switch (Settings →
  // Übersetzungen). Skipped entirely when there is nothing to invalidate
  // against, so a test context without locales makes no DB call.
  const { loadTranslationChangePolicy } = await import(
    "../translations/translation-change-policy.server"
  );
  const changePolicy: TranslationChangePolicy =
    foreignLocales.length > 0
      ? await loadTranslationChangePolicy(shop, db)
      : {
          purgeOnPrimaryChange: false,
          purgeUnreconciledSurfaces: false,
          autoTranslateExternalChanges: false,
          autoTranslateHandles: false,
          autoTranslateDailyLimit: null,
          plan: "free",
        };
  const purgeStaleTranslations = changePolicy.purgeOnPrimaryChange;
  const purgeStaleSubResourceTranslations = changePolicy.purgeUnreconciledSurfaces;
  const repairPlan = newBulkRepairPlan(ctx.repairGroupBudget);

  // Digest prefetch for every foreign group in ONE batched pass (Plan §6.1:
  // only digests are bündelbar — the register itself is per resource).
  // Clears need no digest; only keys that will be REGISTERED are collected.
  const foreignResourceIds: string[] = [];
  const foreignKeys = new Set<string>();
  for (const group of groups) {
    if (group.locale === "") continue;
    const columns = columnsByType[group.rowType];
    let hasWrite = false;
    for (const [columnId, value] of Object.entries(group.cells)) {
      if (value === "") continue;
      const column = columns.find((c) => c.id === columnId);
      // The featured-image alt's key is a DB key — its digest lives on the
      // IMAGE resource, not on this row. Collecting it here would batch a
      // translatableResource(collection) query for a key that can never exist
      // there; the write path fetches the image's digest itself.
      if (column && isFeaturedImageAltColumn(column)) continue;
      const key = column ? translationKeyForColumn(column, group.rowType) : null;
      if (key) {
        foreignKeys.add(key);
        hasWrite = true;
      }
    }
    if (hasWrite) foreignResourceIds.push(group.rowId);
  }
  // Sub-resource cells (metafields, product options) translate on resources of
  // their OWN — their cached GIDs and digests are loaded in the same pass, so a
  // 250-row save still costs one batched digest query instead of one per cell.
  const subResourceProductIds = new Set<string>();
  const subResourceMetafieldKeys = new Map<string, { namespace: string; key: string }>();
  let needOptionCache = false;
  for (const group of groups) {
    if (group.locale === "" || group.rowType !== "product") continue;
    for (const columnId of Object.keys(group.cells)) {
      const column = columnsByType[group.rowType].find((c) => c.id === columnId);
      if (!column || !isSubResourceColumn(column)) continue;
      subResourceProductIds.add(group.rowId);
      if (column.kind === "metafield" && column.metafieldNamespace && column.metafieldKey) {
        subResourceMetafieldKeys.set(column.id, {
          namespace: column.metafieldNamespace,
          key: column.metafieldKey,
        });
      }
      if (column.kind === "option") needOptionCache = true;
    }
  }
  const subResourceCaches =
    subResourceProductIds.size > 0
      ? await loadProductSubResourceCaches(
          db,
          shop,
          [...subResourceProductIds],
          [...subResourceMetafieldKeys.values()],
          needOptionCache,
        )
      : new Map<string, ProductSubResourceCache>();
  for (const group of groups) {
    if (group.locale === "" || !subResourceCaches.has(group.rowId)) continue;
    const cache = subResourceCaches.get(group.rowId)!;
    for (const [columnId, value] of Object.entries(group.cells)) {
      // Clears need no digest — only registers do.
      if (value === "") continue;
      const column = columnsByType[group.rowType].find((c) => c.id === columnId);
      if (!column || !isSubResourceColumn(column)) continue;
      for (const target of subResourceTargetsForColumn(column, cache) ?? []) {
        foreignResourceIds.push(target.resourceId);
        foreignKeys.add(target.key);
      }
    }
  }

  // Fill-only: the SAME aliased pass also reads the live translations of every
  // locale a group writes (one `translations(locale:)` alias per locale, the
  // page divided by the locale count inside loadTranslatableState).
  let digests: Map<string, Map<string, string>>;
  let liveFilled = new Map<string, Map<string, Set<string>>>();
  if (foreignResourceIds.length === 0) {
    digests = new Map();
  } else if (fillOnly) {
    const liveLocales = [...new Set(groups.filter((g) => g.locale !== "").map((g) => g.locale))];
    const state = await loadTranslatableState(gateway, foreignResourceIds, [...foreignKeys], { liveLocales });
    digests = state.digests;
    liveFilled = state.filled;
  } else {
    digests = await loadDigestsForRows(gateway, foreignResourceIds, [...foreignKeys]);
  }

  // One-sided SEO saves (primary product/collection rows): read the untouched half LIVE, batched.
  const seoReadIds: string[] = [];
  for (const group of groups) {
    if (group.locale !== "" || (group.rowType !== "product" && group.rowType !== "collection")) continue;
    if (("field.seoTitle" in group.cells) !== ("field.seoDescription" in group.cells)) seoReadIds.push(group.rowId);
  }
  const liveSeo = seoReadIds.length > 0 ? await loadLiveSeoHalves(gateway, seoReadIds) : new Map<string, LiveSeoHalves>();

  // §Phase 3.3 — ONE read per run, not per row. A failed lookup falls back to
  // the column's own default (on): the setting protects URLs, so the safe
  // failure is to protect them, and an unwanted redirect is removable while a
  // missed one costs traffic no one notices.
  const autoHandleRedirect = ctx.autoHandleRedirect ?? (await loadAutoHandleRedirect(db, shop));

  const deps: PersistDeps = {
    db,
    shop,
    gateway,
    contentService,
    columnsByType,
    digests,
    digestRefetched: new Set(),
    featuredImageIds: new Map(),
    liveSeo,
    foreignLocales,
    subResourceCaches,
    purgeStaleTranslations,
    purgeStaleSubResourceTranslations,
    autoHandleRedirect,
    policy: changePolicy,
    repairPlan,
    primaryLocale: ctx.primaryLocale,
    fillOnly,
    live: liveFilled,
    skips: { changed: 0, filled: 0 },
  };
  const failures: BulkFailure[] = [...selectFailures];
  let saved = 0;

  // Persist units (Plan §5.4 groupDiffByMutationTarget): primary variant row
  // groups of the SAME product collapse into ONE productVariantsBulkUpdate;
  // everything else stays one unit per row group. The row→product mapping is
  // resolved SERVER-side from the cache (never trusted from the client), and
  // it doubles as the tenancy check — a variant that doesn't belong to this
  // shop simply doesn't resolve.
  type PersistUnit =
    | { kind: "single"; groups: [BulkDiffRowGroup] }
    | { kind: "variantProduct"; productId: string; groups: BulkDiffRowGroup[]; targets: VariantWriteTarget[] }
    | { kind: "unresolvedVariant"; groups: [BulkDiffRowGroup] };

  const units: PersistUnit[] = [];
  const variantPrimaryGroups = groups.filter((g) => g.rowType === "variant" && g.locale === "");
  for (const group of groups) {
    if (group.rowType === "variant" && group.locale === "") continue; // collected below
    units.push({ kind: "single", groups: [group] });
  }
  if (variantPrimaryGroups.length > 0) {
    const owned = await db.productVariant.findMany({
      where: { shopifyGid: { in: variantPrimaryGroups.map((g) => g.rowId) }, product: { shop } },
      select: { shopifyGid: true, productId: true },
    });
    const productIdByGid = new Map(owned.map((v) => [v.shopifyGid, v.productId] as const));
    const byProduct = new Map<string, VariantWriteTarget[]>();
    for (const group of variantPrimaryGroups) {
      const productId = productIdByGid.get(group.rowId);
      if (!productId) {
        units.push({ kind: "unresolvedVariant", groups: [group] });
        continue;
      }
      const list = byProduct.get(productId) ?? [];
      // A variant ROW addresses itself: its row id IS the variant GID.
      list.push({ group, variantId: group.rowId, cells: group.cells });
      byProduct.set(productId, list);
    }
    for (const [productId, targets] of byProduct) {
      units.push({
        kind: "variantProduct",
        productId,
        groups: targets.map((t) => t.group),
        targets,
      });
    }
  }

  // PRIMARY groups first. A save that changes a row's text AND writes a
  // translation of it is one merchant action, and the translation belongs to
  // the NEW text: writing it first would register a value against text that is
  // about to change, and the §6.6 pass would then treat what the merchant just
  // typed as stale. Doing the primary half first also means the digest re-fetch
  // that `markDigestsStale` triggers reads the text they actually saved.
  //
  // A stable sort, so the client's order is preserved within each half — the
  // fixed target-group order inside a row (§4.4) is unaffected either way.
  units.sort((a, b) => (a.groups[0].locale === "" ? 0 : 1) - (b.groups[0].locale === "" ? 0 : 1));

  let processedGroups = 0;
  for (const unit of units) {
    let unitFailures: BulkFailure[];
    try {
      if (unit.kind === "variantProduct") {
        // Two mutations, in this order: the variants' own fields for the whole
        // product in ONE call, then the InventoryItem fields one variant at a
        // time. The order matters only in that both write the same variant's
        // SKU path — running them concurrently would race on it.
        unitFailures = [
          ...(await persistVariantProductGroup(unit.productId, unit.targets, deps)),
          ...(await persistVariantInventoryItems(unit.targets, deps)),
        ];
      } else if (unit.kind === "unresolvedVariant") {
        unitFailures = [
          failureOf(
            unit.groups[0],
            "This variant is not in the local cache — reload/resync the product first.",
          ),
        ];
      } else {
        unitFailures = await persistRow(unit.groups[0], deps);
      }
    } catch (err: unknown) {
      // Defensive: the persist functions report expected failures themselves —
      // this only catches the unexpected (DB down, …) so the batch continues.
      const message = err instanceof Error ? err.message : String(err);
      unitFailures = unit.groups.map((g) => failureOf(g, message));
    }
    // saved counts ROW GROUPS without any attributed failure — unchanged
    // semantics for single-row units, per-variant granularity for units.
    for (const group of unit.groups) {
      if (!unitFailures.some((f) => f.rowId === group.rowId)) saved++;
    }
    failures.push(...unitFailures);
    processedGroups += unit.groups.length;
    if (onProgress) await onProgress(processedGroups, groups.length);
  }

  // Auto-translation LAST, when every primary write of the save is through:
  // the repair reads the new text back from Shopify, and a group flushed
  // mid-run would translate half a row.
  // Never throws — every row above is already saved.
  let flushed: { started: number; translations: number; skipped: number; taskIds: string[] } = {
    started: 0,
    translations: 0,
    skipped: 0,
    taskIds: [],
  };
  try {
    flushed = await flushBulkRepairs({
      db,
      shop,
      gateway,
      foreignLocales,
      primaryLocale: ctx.primaryLocale,
      policy: changePolicy,
      plan: repairPlan,
    });
  } catch (err: unknown) {
    logger.warn("[BULK] Auto-translation flush failed — stale rows kept", {
      context: "Bulk",
      error: err instanceof Error ? err.message : String(err),
    });
  }
  // Assembled OUTSIDE the try: a flush that threw before its first group still
  // has to report the rows the cap refused, which were decided long before it
  // ran. Absent means "nothing to say", never "nothing happened".
  const capped = repairPlan.overflowRows.size;
  const retranslation: BulkApplyResult["retranslation"] =
    flushed.started > 0 || flushed.skipped > 0 || capped > 0
      ? {
          started: flushed.started,
          translations: flushed.translations,
          skipped: flushed.skipped,
          capped,
          ...(flushed.taskIds.length > 0 ? { taskIds: flushed.taskIds } : {}),
        }
      : undefined;

  // §10.5: summaries only — never cell values.
  debugLog.bulkSave("diff applied", {
    rows: groups.length,
    cells: diff.length,
    saved,
    failedCells: failures.length,
    failedRows: new Set(failures.map((f) => f.rowId)).size,
  });

  return {
    saved,
    failures,
    ...(fillOnly ? { skippedChanged: deps.skips.changed, skippedFilled: deps.skips.filled } : {}),
    ...(retranslation ? { retranslation } : {}),
  };
}
