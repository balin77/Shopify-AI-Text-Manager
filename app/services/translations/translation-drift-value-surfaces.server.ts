/**
 * The drift sweep's VALUE surfaces: metaobject fields, menu link titles, theme
 * texts, storefront filters and shop metadata (Paket 7.3 - 7.5 of the
 * auto-translation gaps report).
 *
 * `translation-drift-scan.server.ts` plays the missing webhook for the four
 * content types whose keys are a fixed vocabulary (`title`, `body_html`, ...).
 * These five surfaces are different in the one way that matters here: their
 * keys are NOT a vocabulary (a metaobject's own field keys, a theme's setting
 * keys, a link's `title`), and their local mirrors (`MetaobjectTranslation`,
 * `ThemeTranslation`) carry NO row digest. So the evidence cannot be the one a
 * content surface has. It is built from the one thing every surface has:
 *
 *   the resource's PRIMARY baseline (`PrimaryDigestBaseline`, key -> digest of
 *   what `translatableContent` reported the last time anything looked), under
 *   EVERY key the resource reports.
 *
 * A key whose baseline digest moved is a proven move; Shopify's own `outdated`
 * flag then says which existing translation is really old (REFRESH), and the
 * second entrance FILLS the locales that hold nothing - under the content
 * surfaces' own brake (daily limit first, Shopify existence check, a
 * compare-and-swap claim on the baseline row that every abort path takes back,
 * the managed stand-down that settles nothing). All of that lives in
 * `reconcileStaleTranslations`, which this module calls with
 * `valueBaseline: true`; nothing about a decision is made here. This module only
 * answers "which of these resources moved since we last looked", exactly like
 * its sibling, and is shaped as ONE PASS PER SURFACE so another surface (the
 * MEDIA_IMAGE sweep) is a new entry in `VALUE_SURFACES` or its own function
 * beside it, never an edit of the others.
 *
 * Rules that are easy to lose:
 *
 * - RULE ONE. No baseline digest means no evidence: the first sweep after a
 *   deploy (and the first look at a resource) only WRITES baselines and
 *   translates nothing. A sweep for a shop nobody was sweeping is baseline-only
 *   too (see the caller).
 * - What the AI cannot be trusted with is IGNORED, never repaired and never
 *   purged: a theme IMAGE or VIDEO choice (a per-language replacement the
 *   merchant picked - CLAUDE.md "A primary change of an image key never purges
 *   its foreign replacements"), a URL or path (a translated link is a broken
 *   link), Shopify's own `shopify.*` system strings (the platform ships its own
 *   translations; an AI fill would replace them). A metaobject field whose TYPE
 *   the single-line prompt would corrupt is DECLINED instead (`declinedKeys`),
 *   the same bucket the in-app save puts it in.
 * - ONE PAGED QUERY PER (surface, type), the page size DIVIDED by the locale
 *   count, because every locale alias adds to the query's cost
 *   (`valueSweepPageSize`, asserted < 1000 points for any locale count).
 * - The handover cap is per (surface, type) and the order rotates
 *   (`valueHandedMemory`), the same two rules the content types follow, so one
 *   type that always fills its cap cannot starve the others, and a resource the
 *   reconciliation decided on but left standing cannot starve its neighbours.
 * - A failed read of anything is reported (`failedTypes`), never read as
 *   "nothing changed".
 *
 * MEASURED 2026-11-30 (CP_MESSBERICHT_2026-11-30.md, B4): all nine types answer
 * with the asked shape and EVERY entry carries a `digest` (METAOBJECT `label`,
 * LINK `title`, the five theme types, FILTER `label`, SHOP). Cost per page
 * (`first: 10`): requested 14 with one locale alias and 26 with four, and the
 * actual cost follows the number of NODES, not of `translatableContent` entries
 * (LOCALE_CONTENT with 4711 entries: actual 4 / 6). The estimate below
 * (`2 + nodes * (2 + locales)`) is therefore a pessimistic bound and is kept
 * on purpose: it was measured only at 10 nodes, never at the 100-node page.
 * SHOP lists only `meta_title` (SINGLE_LINE) and `meta_description`
 * (MULTI_LINE) - NO shop-name key, so the shop-name rule below never fires on
 * API 2026-07 (kept as a guard for a later version). Theme resources: only the
 * MAIN theme's are listed (`?theme_id=<main>`), so a translation of an
 * UNPUBLISHED theme is never seen by this sweep. NOT measured: what a theme
 * update does to a resource's digests.
 */

import { createHash } from "node:crypto";
import type { ShopifyApiGateway } from "../shopify-api-gateway.service";
import { logger } from "../../utils/logger.server";
import {
  classifyStaleTranslation,
  EVERY_TRANSLATION_KEY,
  findStaleTranslations,
  nextPrimaryDigestBaseline,
  valueSurfacePreviousDigests,
  type PrimaryContentEntry,
  type StaleTranslation,
  type SyncedTranslation,
} from "./stale-translations.shared";
import type { TranslationMirror } from "./stale-translation-sync.server";
import { isThemeMediaValue } from "../../utils/theme-image-reference.shared";
import { extractThemeIdFromResourceId } from "../../utils/theme-id";
import { isBatchTranslatableValueType } from "../metaobject-fields.shared";

/** The resource type of the flat menu-link sweep (see CLAUDE.md on menus). */
const LINK_TYPE = "LINK";

const SWEEP_MAX_NODES = 100;
const SWEEP_MIN_NODES = 10;
const MAX_PAGES_PER_TYPE = 20;
const MAX_CANDIDATES = 1000;

/**
 * Resources handed to the reconciliation per (surface, type) and sweep. Each is
 * a potential detached AI run on the merchant's key; the remainder is the next
 * sweep's work, not a loss.
 */
export const VALUE_HANDOVERS = {
  metaobject: 8,
  menu: 5,
  theme: 3,
  flat: 2,
} as const;

/**
 * Keys ONE handover may carry. A theme update can move hundreds of default
 * texts at once (LOCALE_CONTENT), and with the merchant's daily limit unset by
 * default every moved key times every language would be translated in one
 * unattended night. Past this many proven keys the REST is deferred: removed
 * from what the reconciliation sees, so its baseline is neither advanced nor
 * claimed (held) and the next night proves it again and carries on. The
 * handover cap per type and the rotation stay as they are. Keys x languages is
 * the real size of a run, which stays bounded by this times the locale count.
 */
export const MAX_KEYS_PER_HANDOVER = 60;

/**
 * Sweeps in a row that may hand the SAME resource over with the SAME stale
 * entries. Seen from the sweep, a handover that fails (or is rolled back
 * because the run failed) looks exactly like the one before it: the same
 * entries are still stale the next night. After this many such nights the
 * resource is not handed over any more until its entries change, so a key the
 * provider keeps refusing cannot cost an AI request every night for ever. The
 * memory is process-local: a restart forgets it (the cost is a few more
 * attempts), and nothing tells the merchant (see KNOWN_ISSUES).
 */
export const MAX_SAME_SIGNATURE_HANDOVERS = 3;

/** Kill switch per surface without a redeploy: comma list of surface ids. */
function disabledSurfaces(): Set<string> {
  return new Set(
    (process.env.TRANSLATION_DRIFT_VALUE_SURFACES_DISABLED || "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
}

/** Is one pass of the drift sweep switched off by the kill switch (the MEDIA_IMAGE pass asks as `media_image`)? */
export function isValueSurfaceDisabled(id: string): boolean {
  return disabledSurfaces().has(id);
}

/**
 * Nodes per page, divided by the locale count (see the header). The estimated
 * cost of the query is `2 + nodes * (2 + locales)` points - the connection, the
 * node, its `translatableContent` list and one alias per locale - which stays
 * under Shopify's 1000-point single-query ceiling for every locale count.
 */
export function valueSweepPageSize(localeCount: number): number {
  return Math.min(
    SWEEP_MAX_NODES,
    Math.max(SWEEP_MIN_NODES, Math.floor(SWEEP_MAX_NODES / Math.max(1, localeCount))),
  );
}

/** The static cost estimate of one sweep page, for the test that pins the ceiling. */
export function valueSweepPageCost(localeCount: number): number {
  return 2 + valueSweepPageSize(localeCount) * (2 + localeCount);
}

export interface ScanNode {
  resourceId: string;
  translatableContent: Array<{ key: string; value: string | null; digest: string | null }> | null;
  [alias: string]: unknown;
}

/** What the repair is told about one resource the sweep may hand over. */
export interface ValueNodeTarget {
  /** The label of the baseline row and of the repair's resource type. */
  resourceType: string;
  /** The Task row's badge. */
  taskResourceType: string;
  /** The generic prompt's description of what the values are. */
  context: string;
  resourceTitle?: string;
  /** Omitted = the ContentTranslation mirror keyed by the resource id. */
  mirror?: TranslationMirror;
  /** Keys the AI must not be asked to translate (see `declinedKeys`). */
  declinedKeys?: ReadonlySet<string>;
  /** Keys the sweep must not look at AT ALL: no baseline, no repair, no purge. */
  ignoreKey?: (key: string, value: string) => boolean;
}

export interface SurfaceResolver {
  /**
   * The targets for one page of nodes, keyed by resource id. A resource the
   * surface cannot place (not in the cache, a capability that is switched off)
   * is absent - it is skipped, and counted as unmatched.
   */
  resolve(shopifyType: string, nodes: readonly ScanNode[]): Promise<Map<string, ValueNodeTarget>>;
}

export interface ValueSurface {
  id: string;
  types: ReadonlyArray<{ shopify: string; handovers: number }>;
  prepare(env: { shop: string; primaryLocale: string }): Promise<SurfaceResolver>;
}

export interface ValueScanResult {
  changed: number;
  handed: number;
  failedTypes: string[];
  truncatedTypes: string[];
  queriedTypes: string[];
  /** A managed stand-down was seen: shop-wide, so the caller's other passes may stop translating. */
  managedStandDown: boolean;
}

/** A value that is a link or a path, never text: a translated URL is a broken URL. */
export function looksLikeLinkValue(value: string): boolean {
  const v = value.trim();
  return /^(?:https?:)?\/\//i.test(v) || /^\/(?!\/)\S*$/.test(v) || /^(?:mailto|tel|sms|shopify):/i.test(v);
}

/** Shopify's own system strings in a theme's locale content. */
const SYSTEM_STRING_PREFIX = "shopify.";

// ---------------------------------------------------------------------------
// The surfaces
// ---------------------------------------------------------------------------

function jsonFieldTypes(value: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!Array.isArray(value)) return out;
  for (const field of value as Array<{ key?: unknown; type?: unknown }>) {
    if (!field || typeof field.key !== "string") continue;
    const type =
      typeof field.type === "string"
        ? field.type
        : typeof (field.type as { name?: unknown } | undefined)?.name === "string"
          ? ((field.type as { name: string }).name as string)
          : "";
    out.set(field.key, type);
  }
  return out;
}

/**
 * Metaobject entries. The mirror keys a field by its BARE field key (the
 * compound `<GID>#<key>` is only the editor's form key). A definition whose
 * Translations capability is KNOWN to be off is skipped (null = unknown, which
 * is never read as "does not translate"); a field whose type the single-line
 * prompt would corrupt is declined; an entry unknown to the cache is skipped
 * because the mirror row needs the bare TYPE.
 */
export const METAOBJECT_SURFACE: ValueSurface = {
  id: "metaobject",
  types: [{ shopify: "METAOBJECT", handovers: VALUE_HANDOVERS.metaobject }],
  async prepare({ shop, primaryLocale }) {
    void primaryLocale;
    const { db } = await import("../../db.server");
    const { metaobjectTranslationMirror } = await import("./stale-translation-sync.server");
    const definitions = await db.metaobjectDefinition.findMany({
      where: { shop },
      select: { type: true, fieldDefinitions: true, translatableCapability: true },
    });
    const byType = new Map(
      definitions.map((def: { type: string; fieldDefinitions: unknown; translatableCapability: boolean | null }) => [
        def.type,
        { types: jsonFieldTypes(def.fieldDefinitions), capability: def.translatableCapability },
      ]),
    );
    return {
      async resolve(_shopifyType, nodes) {
        const entries = await db.metaobject.findMany({
          where: { shop, id: { in: nodes.map((node) => node.resourceId) } },
          select: { id: true, type: true, displayName: true, fields: true },
        });
        const out = new Map<string, ValueNodeTarget>();
        for (const entry of entries as Array<{ id: string; type: string; displayName: string; fields: unknown }>) {
          const definition = byType.get(entry.type);
          if (definition?.capability === false) continue;
          const own = jsonFieldTypes(entry.fields);
          const node = nodes.find((candidate) => candidate.resourceId === entry.id);
          const declined = new Set<string>();
          for (const item of node?.translatableContent ?? []) {
            // The definition names the type; the entry's own field is the
            // fallback; unknown stays unknown and is declined, because guessing
            // "text" is the direction that corrupts a list or a JSON value.
            const type = definition?.types.get(item.key) ?? own.get(item.key) ?? "";
            if (!isBatchTranslatableValueType(type)) declined.add(item.key);
          }
          out.set(entry.id, {
            resourceType: "Metaobject",
            taskResourceType: "metaobject",
            context: "metaobject field values",
            resourceTitle: entry.displayName || entry.type,
            mirror: metaobjectTranslationMirror(shop, new Map([[entry.id, entry.type]])),
            declinedKeys: declined,
            ignoreKey: (_key, value) => looksLikeLinkValue(value),
          });
        }
        return out;
      },
    };
  },
};

/**
 * Menu link titles, the flat LINK sweep (a link's GID carries the MenuItem's
 * number - measured, CLAUDE.md). The mirror is the generic ContentTranslation
 * table under resourceType `Link`, key `title`: exactly what the menu editor
 * and the menu save repair read and write.
 */
export const MENU_SURFACE: ValueSurface = {
  id: "menu",
  types: [{ shopify: LINK_TYPE, handovers: VALUE_HANDOVERS.menu }],
  async prepare() {
    return {
      async resolve(_shopifyType, nodes) {
        const out = new Map<string, ValueNodeTarget>();
        for (const node of nodes) {
          const title = node.translatableContent?.find((item) => item.key === "title")?.value ?? "";
          out.set(node.resourceId, {
            resourceType: "Link",
            taskResourceType: "menu",
            context: "navigation menu item titles",
            ...(title ? { resourceTitle: title } : {}),
            // A link's only translatable key is `title`; anything else is not
            // ours to touch.
            ignoreKey: (key) => key !== "title",
          });
        }
        return out;
      },
    };
  },
};

/**
 * `ThemeTranslation`, addressed by the key's OWN group. A theme resource's keys
 * span several groups (`getGroupIdForKey`), and `themeTranslationMirror` binds
 * one group per mirror - so this one takes the group of each key from the
 * cached `ThemeContent` rows of the resource, which is what the editors read
 * the translations back by. A key the cache does not know cannot be mirrored
 * where the editor would find it, so `write` refuses it (reported by the
 * repair as not mirrored) and the sweep ignores such keys beforehand.
 */
export function themeResourceMirror(
  shop: string,
  domain: string,
  groupByKey: ReadonlyMap<string, string>,
): TranslationMirror {
  const scope = (refs: readonly { resourceId: string }[], keys: readonly string[], locales: readonly string[], marketId: string | { not: string }) => ({
    shop,
    domain,
    marketId,
    resourceId: { in: refs.map((ref) => ref.resourceId) },
    key: { in: [...keys] },
    locale: { in: [...locales] },
  });
  return {
    async existing(refs, foreignLocales, keys) {
      if (refs.length === 0) return [];
      const { db } = await import("../../db.server");
      return db.themeTranslation.findMany({
        where: scope(refs, keys, foreignLocales, ""),
        select: { resourceId: true, key: true, locale: true },
      });
    },
    async remove(ref, locale, keys) {
      const { db } = await import("../../db.server");
      await db.themeTranslation.deleteMany({
        where: { shop, domain, marketId: "", resourceId: ref.resourceId, locale, key: { in: [...keys] } },
      });
    },
    async marketRows(refs, foreignLocales, keys) {
      if (refs.length === 0) return [];
      const { db } = await import("../../db.server");
      return db.themeTranslation.findMany({
        where: scope(refs, keys, foreignLocales, { not: "" }),
        select: { resourceId: true, key: true, locale: true, marketId: true },
      });
    },
    async removeMarket(ref, locale, keys, marketId) {
      const { db } = await import("../../db.server");
      await db.themeTranslation.deleteMany({
        where: { shop, domain, marketId, resourceId: ref.resourceId, locale, key: { in: [...keys] } },
      });
    },
    async write(ref, locale, key, value) {
      const groupId = groupByKey.get(key);
      if (!groupId) throw new Error(`No theme group is cached for key ${key}`);
      const { db } = await import("../../db.server");
      const themeId = extractThemeIdFromResourceId(ref.resourceId) ?? "";
      await db.themeTranslation.upsert({
        where: {
          shop_resourceId_groupId_key_locale_themeId_marketId: {
            shop,
            resourceId: ref.resourceId,
            groupId,
            key,
            locale,
            themeId,
            marketId: "",
          },
        },
        create: { shop, resourceId: ref.resourceId, domain, groupId, key, value, locale, outdated: false, themeId, marketId: "" },
        // `outdated` goes back to false: a value just re-translated against the
        // current source is not older than it by definition.
        update: { value, outdated: false },
      });
    },
  };
}

interface ThemeContentRow {
  resourceId: string;
  groupId: string;
  groupName: string;
  themeId: string;
  translatableContent: unknown;
}

async function loadThemeContentRows(shop: string, domain: string, ids: readonly string[]): Promise<Map<string, ThemeContentRow[]>> {
  const { db } = await import("../../db.server");
  const rows = (await db.themeContent.findMany({
    where: { shop, domain, resourceId: { in: [...ids] } },
    select: { resourceId: true, groupId: true, groupName: true, themeId: true, translatableContent: true },
  })) as ThemeContentRow[];
  const out = new Map<string, ThemeContentRow[]>();
  for (const row of rows) out.set(row.resourceId, [...(out.get(row.resourceId) ?? []), row]);
  return out;
}

/**
 * The published theme's texts. `translatableResources` only ever answers for
 * the MAIN theme (CLAUDE.md, theme selection), which is the theme the storefront
 * serves - so no theme id is asked for; a resource is still checked against the
 * cached rows' theme id. App-embed resources are not swept: their content is
 * technical selectors and config.
 */
export const THEME_SURFACE: ValueSurface = {
  id: "theme",
  types: [
    "ONLINE_STORE_THEME_JSON_TEMPLATE",
    "ONLINE_STORE_THEME_SECTION_GROUP",
    "ONLINE_STORE_THEME_SETTINGS_CATEGORY",
    "ONLINE_STORE_THEME_SETTINGS_DATA_SECTIONS",
    "ONLINE_STORE_THEME_LOCALE_CONTENT",
  ].map((shopify) => ({ shopify, handovers: VALUE_HANDOVERS.theme })),
  async prepare({ shop }) {
    return {
      async resolve(_shopifyType, nodes) {
        const byResource = await loadThemeContentRows(shop, "theme", nodes.map((node) => node.resourceId));
        const out = new Map<string, ValueNodeTarget>();
        for (const node of nodes) {
          const wantedTheme = extractThemeIdFromResourceId(node.resourceId);
          const rows = (byResource.get(node.resourceId) ?? []).filter(
            (row) => !wantedTheme || row.themeId === wantedTheme || row.themeId === "",
          );
          if (rows.length === 0) continue;
          // MEASURED on one shop 2026-11-30 (CP_MESSBERICHT_2026-11-30.md, B4:
          // 4889 theme keys, none in more than one resource; keys carry a hash
          // suffix): a key belongs to exactly ONE theme group
          // (the group `getGroupIdForKey` derives from the key pattern, which is
          // how the sync fills ThemeContent). If two cached rows of one resource
          // listed the same key, the later one would win here and the mirror
          // would write under that group only.
          const groupByKey = new Map<string, string>();
          for (const row of rows) {
            if (!Array.isArray(row.translatableContent)) continue;
            for (const item of row.translatableContent as Array<{ key?: unknown }>) {
              if (typeof item?.key === "string") groupByKey.set(item.key, row.groupId);
            }
          }
          out.set(node.resourceId, {
            resourceType: "OnlineStoreTheme",
            taskResourceType: "templates",
            context: "storefront theme texts",
            resourceTitle: rows[0].groupName || rows[0].groupId,
            mirror: themeResourceMirror(shop, "theme", groupByKey),
            ignoreKey: (key, value) =>
              !groupByKey.has(key) ||
              key.startsWith(SYSTEM_STRING_PREFIX) ||
              isThemeMediaValue(value) ||
              looksLikeLinkValue(value),
          });
        }
        return out;
      },
    };
  },
};

/**
 * The flat ThemeContent rubric `online_store_extras`: storefront filters and
 * shop metadata. The app never edits their original (only the Shopify admin
 * does), so this is the ONLY thing that can notice a change - and a filter
 * label or a shop meta description is as translatable as a page's. The shop
 * NAME is a brand: it is ignored (never translated, never purged) until the owner
 * says otherwise. One group per resource, so the standard mirror fits.
 */
function flatSurface(id: "filter" | "shop", shopify: "FILTER" | "SHOP"): ValueSurface {
  return {
    id,
    types: [{ shopify, handovers: VALUE_HANDOVERS.flat }],
    async prepare({ shop }) {
      const { themeTranslationMirror } = await import("./stale-translation-sync.server");
      return {
        async resolve(_shopifyType, nodes) {
          const byResource = await loadThemeContentRows(shop, "online_store_extras", nodes.map((node) => node.resourceId));
          const out = new Map<string, ValueNodeTarget>();
          for (const node of nodes) {
            const row = byResource.get(node.resourceId)?.[0];
            if (!row) continue;
            out.set(node.resourceId, {
              resourceType: id === "shop" ? "Shop" : "Filter",
              taskResourceType: "templates",
              context: id === "shop" ? "shop metadata for the storefront" : "storefront filter labels",
              resourceTitle: row.groupName || row.groupId,
              mirror: themeTranslationMirror(shop, row.groupId, "online_store_extras"),
              // The shop NAME is a brand: IGNORED (no baseline, no repair, no
              // purge), not declined - a hand-written translation of it must
              // never be deleted by an automatic sweep either.
              ignoreKey: (key, value) => (id === "shop" && key === "name") || looksLikeLinkValue(value),
            });
          }
          return out;
        },
      };
    },
  };
}

export const FILTER_SURFACE = flatSurface("filter", "FILTER");
export const SHOP_SURFACE = flatSurface("shop", "SHOP");

/** Every value surface, in sweep order. A new one is a new entry. */
export const VALUE_SURFACES: readonly ValueSurface[] = [
  METAOBJECT_SURFACE,
  MENU_SURFACE,
  THEME_SURFACE,
  FILTER_SURFACE,
  SHOP_SURFACE,
];

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

interface Candidate {
  node: ScanNode;
  target: ValueNodeTarget;
  primaryContent: Record<string, PrimaryContentEntry>;
  translations: SyncedTranslation[];
  previousPrimary: Record<string, string>;
  baselineLoaded: boolean;
  staleEntries: StaleTranslation[];
  signature: string;
}

/** Per shop and (surface, type): the signature of every resource handed over earlier. Order hint only. */
interface HandedEntry {
  signature: string;
  at: number;
  /** Consecutive sweeps that handed this resource over with the SAME stale entries. */
  streak: number;
  /** Keys the last handover left out because of the key cap, tried first next time. */
  deferred: string[];
}
const valueHandedMemory = new Map<string, Map<string, HandedEntry>>();
let valueHandoverClock = 0;

/** Test seam. */
export function clearValueHandoverMemory(): void {
  valueHandedMemory.clear();
}

function signatureOf(entries: ReadonlyArray<{ key: string; locale: string; digest?: string | null }>): string {
  return createHash("sha1")
    .update(
      entries
        .map((entry) => `${entry.locale}/${entry.key}/${entry.digest ?? ""}`)
        .sort()
        .join("|"),
    )
    .digest("hex");
}

export async function scanValueSurfaces(params: {
  gateway: ShopifyApiGateway;
  shop: string;
  foreignLocales: readonly string[];
  /** The language the values are written in; without it nothing can be translated. */
  primaryLocale: string;
  baselineOnly?: boolean;
  /** A managed stand-down the caller's earlier passes already saw. */
  standDown?: boolean;
  /** Test seams. */
  reconcile?: typeof import("./stale-translation-sync.server").reconcileStaleTranslations;
  surfaces?: readonly ValueSurface[];
}): Promise<ValueScanResult> {
  const { gateway, shop, foreignLocales, primaryLocale } = params;
  const result: ValueScanResult = {
    changed: 0,
    handed: 0,
    failedTypes: [],
    truncatedTypes: [],
    queriedTypes: [],
    managedStandDown: false,
  };
  if (foreignLocales.length === 0) return result;

  const { db } = await import("../../db.server");
  const sync = await import("./stale-translation-sync.server");
  const reconcile = params.reconcile ?? sync.reconcileStaleTranslations;
  let standDown = params.standDown ?? false;
  const off = disabledSurfaces();

  for (const surface of params.surfaces ?? VALUE_SURFACES) {
    if (off.has(surface.id)) continue;
    let resolver: SurfaceResolver;
    try {
      resolver = await surface.prepare({ shop, primaryLocale });
    } catch (error: unknown) {
      for (const type of surface.types) result.failedTypes.push(type.shopify);
      logger.warn("[DriftScan] Could not prepare a value surface - its resources stay unchecked", {
        context: "DriftScan",
        shop,
        surface: surface.id,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    for (const type of surface.types) {
      try {
        result.queriedTypes.push(type.shopify);
        await scanType(surface, resolver, type);
      } catch (error: unknown) {
        result.failedTypes.push(type.shopify);
        logger.warn("[DriftScan] Sweep failed for a value type - its resources stay unchecked", {
          context: "DriftScan",
          shop,
          surface: surface.id,
          type: type.shopify,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  result.managedStandDown = standDown;
  return result;

  async function scanType(
    surface: ValueSurface,
    resolver: SurfaceResolver,
    type: { shopify: string; handovers: number },
  ): Promise<void> {
    let cursor: string | null = null;
    const candidates: Candidate[] = [];
    const pendingBaselines: Array<{ resourceId: string; resourceType: string; digests: Record<string, string>; exists: boolean }> = [];
    let seen = 0;
    let unmatched = 0;
    for (let page = 0; page < MAX_PAGES_PER_TYPE; page++) {
      const { nodes, next } = await fetchPage(type.shopify, cursor);
      const targets = nodes.length > 0 ? await resolver.resolve(type.shopify, nodes) : new Map<string, ValueNodeTarget>();
      // The primary baselines of exactly this page, in ONE query. A failed read
      // throws and fails the type: sweeping on would write baselines over ones
      // it could not read, erasing the evidence of every move it did not compare.
      const baselines = await loadBaselines(nodes.map((node) => node.resourceId));

      for (const node of nodes) {
        seen++;
        const target = targets.get(node.resourceId);
        if (!target) {
          unmatched++;
          continue;
        }
        const primaryContent: Record<string, PrimaryContentEntry> = {};
        const ignored = new Set<string>();
        for (const entry of node.translatableContent ?? []) {
          const value = entry.value ?? "";
          if (target.ignoreKey?.(entry.key, value)) {
            ignored.add(entry.key);
            continue;
          }
          primaryContent[entry.key] = { value, digest: entry.digest };
        }
        // An EMPTY `translatableContent` LIST is still no evidence (a node that
        // came back unread): skipped, and no baseline is written from it. A
        // field cleared on Shopify is NOT an empty list but an entry with
        // `value: ""` (MEASURED 2026-11-30) and is handled per entry below.
        if (Object.keys(primaryContent).length === 0) continue;

        const translations = collectTranslations(node).filter((row) => !ignored.has(row.key));
        const baselineLoaded = baselines.has(node.resourceId);
        const previousPrimary = baselines.get(node.resourceId) ?? {};

        if (params.baselineOnly) {
          queueBaseline(node.resourceId, target, previousPrimary, primaryContent, baselineLoaded);
          continue;
        }

        // The FULL gate, exactly as the reconciliation will run it (same pure
        // function, same options) - a hand copy is how the content sweep once
        // handed over pages the gate then refused, nightly, forever.
        const staleEntries = findStaleTranslations(
          translations,
          primaryContent,
          valueSurfacePreviousDigests(previousPrimary, [...translations.map((row) => row.locale), ...foreignLocales]),
          {
            managedKeys: EVERY_TRANSLATION_KEY,
            fillLocales: foreignLocales,
            anyKey: true,
            previousPrimaryDigests: previousPrimary,
          },
        ).map((entry) => (target.declinedKeys?.has(entry.key) ? { ...entry, retranslatable: false } : entry));

        if (staleEntries.length === 0) {
          // Nothing to repair: record what we saw so the NEXT move is provable.
          queueBaseline(node.resourceId, target, previousPrimary, primaryContent, baselineLoaded);
          continue;
        }
        // A stale node's baseline is NOT written here: the reconciliation writes
        // it after it decided, and a node not handed over tonight must not have
        // its baseline advanced past a move nobody compared.
        if (candidates.length < MAX_CANDIDATES) {
          candidates.push({
            node,
            target,
            primaryContent,
            translations,
            previousPrimary,
            baselineLoaded,
            staleEntries,
            signature: signatureOf(staleEntries),
          });
        }
      }
      await flushBaselines();
      if (!next) break;
      cursor = next;
      if (page === MAX_PAGES_PER_TYPE - 1) result.truncatedTypes.push(type.shopify);
    }

    if (seen > 0 && unmatched === seen) {
      // A permanent silent no-op is the one outcome a sweep may never have.
      logger.warn("[DriftScan] No swept resource of a value type matched the cache - check the id spelling or the sync", {
        context: "DriftScan",
        shop,
        surface: surface.id,
        type: type.shopify,
        seen,
      });
    }
    await handOver();

    function queueBaseline(
      resourceId: string,
      target: ValueNodeTarget,
      previous: Record<string, string>,
      content: Record<string, PrimaryContentEntry>,
      exists: boolean,
    ): void {
      const next = nextPrimaryDigestBaseline(previous, content, new Set(), EVERY_TRANSLATION_KEY);
      if (next) pendingBaselines.push({ resourceId, resourceType: target.resourceType, digests: next, exists });
    }

    async function flushBaselines(): Promise<void> {
      if (pendingBaselines.length === 0) return;
      const batch = pendingBaselines.splice(0);
      try {
        const fresh = batch.filter((entry) => !entry.exists);
        if (fresh.length > 0) {
          await db.primaryDigestBaseline.createMany({
            data: fresh.map((entry) => ({
              shop,
              resourceId: entry.resourceId,
              resourceType: entry.resourceType,
              digests: entry.digests,
            })),
            skipDuplicates: true,
          });
        }
        for (const entry of batch.filter((candidate) => candidate.exists)) {
          await db.primaryDigestBaseline.updateMany({
            where: { shop, resourceId: entry.resourceId },
            data: { digests: entry.digests },
          });
        }
      } catch (error: unknown) {
        logger.warn("[DriftScan] Could not write primary digest baselines of a value surface", {
          context: "DriftScan",
          shop,
          surface: surface.id,
          type: type.shopify,
          count: batch.length,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    /**
     * At most `type.handovers` candidates, new or changed ones first, the
     * repeats after them in rotation (see the header and `scanTranslationDrift`):
     * nothing is filtered, only ordered, and the memory is a process-local hint.
     */
    /**
     * At most MAX_KEYS_PER_HANDOVER proven keys go to the reconciliation; the
     * deferred ones are taken out of its content AND its translation rows, so
     * the baseline it writes (an overlay over what the row holds) leaves them
     * at their old digest and they are proven again tomorrow. Deterministic
     * (sorted), so the same keys are not skipped for ever.
     */
    function limitKeys(candidate: Candidate, previouslyDeferred: readonly string[] = []): {
      primaryContent: Record<string, PrimaryContentEntry>;
      translations: SyncedTranslation[];
      deferredKeys: string[];
    } {
      const proven = [...new Set(candidate.staleEntries.map((entry) => entry.key))].sort();
      if (proven.length <= MAX_KEYS_PER_HANDOVER) {
        return { primaryContent: candidate.primaryContent, translations: candidate.translations, deferredKeys: [] };
      }
      // The keys the last handover left out go FIRST, then the sorted rest:
      // with a plain sort, 60 keys that keep failing would block key 61 on for ever.
      const earlier = new Set(previouslyDeferred);
      const ranked = [...proven.filter((key) => earlier.has(key)), ...proven.filter((key) => !earlier.has(key))];
      const deferred = new Set(ranked.slice(MAX_KEYS_PER_HANDOVER));
      logger.info("[DriftScan] Key cap reached - the rest is next night's work", {
        context: "DriftScan",
        shop,
        surface: surface.id,
        resourceId: candidate.node.resourceId,
        proven: proven.length,
        deferred: deferred.size,
      });
      return {
        primaryContent: Object.fromEntries(Object.entries(candidate.primaryContent).filter(([key]) => !deferred.has(key))),
        translations: candidate.translations.filter((row) => !deferred.has(row.key)),
        deferredKeys: [...deferred],
      };
    }

    async function handOver(): Promise<void> {
      const memoryKey = `${shop}\u0000${surface.id}\u0000${type.shopify}`;
      const before = valueHandedMemory.get(memoryKey) ?? new Map<string, HandedEntry>();
      const isRepeat = (c: Candidate) => before.get(c.node.resourceId)?.signature === c.signature;
      const givenUp = (c: Candidate) => isRepeat(c) && before.get(c.node.resourceId)!.streak >= MAX_SAME_SIGNATURE_HANDOVERS;
      for (const c of candidates) {
        if (givenUp(c)) {
          logger.warn("[DriftScan] A value resource keeps coming back with the same stale entries - not handed over again until they change", {
            context: "DriftScan",
            shop,
            surface: surface.id,
            resourceId: c.node.resourceId,
            nights: before.get(c.node.resourceId)!.streak,
          });
        }
      }
      const ordered = [
        ...candidates.filter((c) => !isRepeat(c)),
        ...candidates
          .filter((c) => isRepeat(c) && !givenUp(c))
          .sort((a, b) => before.get(a.node.resourceId)!.at - before.get(b.node.resourceId)!.at),
      ];
      const clock = ++valueHandoverClock;
      const handedNow = new Set<string>();
      const deferredNow = new Map<string, string[]>();
      const stoodDownNow = new Set<string>();
      let handedHere = 0;
      for (const candidate of ordered) {
        if (handedHere >= type.handovers) break;
        // After a managed stand-down only a resource with NOTHING to translate
        // is handed over; the others are left exactly as they are, baseline
        // included, and do not spend a slot.
        if (
          standDown &&
          candidate.staleEntries.some((entry) => classifyStaleTranslation(entry, true, { anyKey: true }) === "retranslate")
        ) {
          continue;
        }
        result.changed++;
        result.handed++;
        handedHere++;
        handedNow.add(candidate.node.resourceId);
        const { node, target } = candidate;
        const { primaryContent, translations, deferredKeys } = limitKeys(
          candidate,
          before.get(node.resourceId)?.deferred ?? [],
        );
        deferredNow.set(node.resourceId, deferredKeys);
        const outcome = await reconcile({
          client: gateway,
          shop,
          resourceId: node.resourceId,
          resourceType: target.resourceType,
          contentKind: "page",
          taskResourceType: target.taskResourceType,
          ...(target.resourceTitle ? { resourceTitle: target.resourceTitle } : {}),
          translations,
          primaryContent,
          previousDigests: {},
          valueBaseline: true,
          // Only a baseline this sweep actually LOADED is handed over: `{}`
          // would tell the reconciliation "no row" and it would write a fresh
          // map over a real one. Left undefined, it reads the row itself.
          ...(candidate.baselineLoaded ? { previousPrimaryDigests: candidate.previousPrimary } : {}),
          foreignLocales,
          ...(target.mirror ? { mirror: target.mirror } : {}),
          translateAs: { kind: "values", context: target.context, sourceLocale: primaryLocale },
          ...(target.declinedKeys?.size ? { declinedKeys: target.declinedKeys } : {}),
        });
        if (outcome?.managedStandDown) {
          // Nothing was touched; the proof stays where it is for the night the
          // budget is back. No row digest is advanced for a handed-over entry.
          standDown = true;
          // A refusal is not a failed night: it does not count.
          stoodDownNow.add(node.resourceId);
        }
      }
      const remembered = new Map<string, HandedEntry>();
      for (const candidate of candidates) {
        const id = candidate.node.resourceId;
        if (handedNow.has(id)) {
          const prior = isRepeat(candidate) ? before.get(id)!.streak : 0;
          remembered.set(id, {
            signature: candidate.signature,
            at: clock,
            streak: stoodDownNow.has(id) ? prior : prior + 1,
            deferred: deferredNow.get(id) ?? [],
          });
        } else if (isRepeat(candidate)) remembered.set(id, before.get(id)!);
      }
      if (remembered.size === 0) valueHandedMemory.delete(memoryKey);
      else valueHandedMemory.set(memoryKey, remembered);
    }
  }

  async function loadBaselines(ids: readonly string[]): Promise<Map<string, Record<string, string>>> {
    const out = new Map<string, Record<string, string>>();
    if (ids.length === 0) return out;
    const rows = await db.primaryDigestBaseline.findMany({
      where: { shop, resourceId: { in: [...ids] } },
      select: { resourceId: true, digests: true },
    });
    for (const row of rows as Array<{ resourceId: string; digests: unknown }>) {
      out.set(row.resourceId, sync.primaryDigestMap(row.digests));
    }
    return out;
  }

  /** Every foreign locale's GLOBAL translations of one node, as the reconciliation reads them. */
  function collectTranslations(node: ScanNode): SyncedTranslation[] {
    const out: SyncedTranslation[] = [];
    foreignLocales.forEach((locale, index) => {
      const rows = node[`l${index}`] as Array<{ key: string; value: string | null; outdated?: boolean }> | null | undefined;
      for (const row of rows ?? []) {
        // Shopify answers a row per translatable KEY with `value: null` where
        // that locale has nothing: counting those as translated makes the fill
        // a no-op.
        if (row.value === null || row.value === undefined) continue;
        out.push({
          key: row.key,
          value: row.value,
          locale,
          marketId: "",
          ...(row.outdated === undefined ? {} : { outdated: row.outdated }),
        });
      }
    });
    return out;
  }

  async function fetchPage(
    resourceType: string,
    after: string | null,
  ): Promise<{ nodes: ScanNode[]; next: string | null }> {
    const variableDefs = foreignLocales.map((_, i) => `$loc${i}: String!`).join(", ");
    const localeSelections = foreignLocales
      .map((_, i) => `l${i}: translations(locale: $loc${i}) { key value outdated }`)
      .join("\n            ");
    const variables: Record<string, unknown> = { first: valueSweepPageSize(foreignLocales.length), after };
    foreignLocales.forEach((locale, i) => {
      variables[`loc${i}`] = locale;
    });
    const response = await gateway.graphql(
      `#graphql
        query valueSurfaceDriftSweep($first: Int!, $after: String${variableDefs ? `, ${variableDefs}` : ""}) {
          translatableResources(first: $first, after: $after, resourceType: ${resourceType}) {
            edges {
              node {
                resourceId
                translatableContent { key value digest }
                ${localeSelections}
              }
            }
            pageInfo { hasNextPage endCursor }
          }
        }`,
      { variables },
    );
    const payload = (await response.json()) as {
      data?: {
        translatableResources?: {
          edges?: Array<{ node: ScanNode }> | null;
          pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } | null;
        } | null;
      };
      errors?: Array<{ message?: string }>;
    };
    if (payload.errors?.length) throw new Error(payload.errors[0]?.message || "GraphQL error");
    const connection = payload.data?.translatableResources;
    // No connection at all is no answer, never "no resources": a type this API
    // version does not know would otherwise read as a clean empty sweep.
    if (!connection) throw new Error(`translatableResources(${resourceType}) answered without a connection`);
    return {
      nodes: (connection.edges ?? []).map((edge) => edge.node),
      next: connection.pageInfo?.hasNextPage ? (connection.pageInfo.endCursor ?? null) : null,
    };
  }
}
