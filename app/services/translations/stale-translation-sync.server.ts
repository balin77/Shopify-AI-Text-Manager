/**
 * Sync-side reconciliation of stale foreign translations.
 *
 * The editors in this app already purge a field's foreign translations when
 * the merchant changes its primary value here. Nothing did when the primary
 * text changed ANYWHERE ELSE — the Shopify admin, another app, a CSV import —
 * so the storefront kept serving a translation of a text that no longer
 * exists, invisibly, until someone re-opened that item. This module closes
 * that gap: every sync that represents a CHANGE EVENT for one resource
 * (webhook, webhook retry/reconcile, an explicit single-item reload) hands its
 * freshly fetched translations here, and stale ones are removed on Shopify AND
 * locally right away.
 *
 * Three rules keep it safe:
 *
 *  - **It costs no extra API call to DETECT.** The staleness signals
 *    (`translations.outdated`, and a key missing from `translatableContent`)
 *    both ride on the query the sync already makes. Shopify is only called
 *    when something actually IS stale.
 *  - **Removal is echo-verified.** `translationsRemove` can silently no-op
 *    (CLAUDE.md), so a local row is deleted ONLY for a (locale, key) pair
 *    Shopify confirms. An unconfirmed removal keeps the row — a DB that
 *    disagrees with Shopify is worse than a stale row.
 *  - **It never runs on a FULL sync.** Callers opt in per resource. A shop's
 *    first full sync would otherwise mass-delete every translation Shopify has
 *    ever flagged outdated — including hand-written ones the merchant has not
 *    looked at yet. Change events are what the merchant asked to react to.
 *
 * Max plan (`autoTranslateExternalChanges`): instead of leaving the field
 * untranslated, the NEW primary value is re-translated into that locale and
 * registered. Anything that cannot be re-translated (cleared field, missing
 * digest, `handle`, AI error, no API key) falls back to the purge, so the
 * storefront never keeps the stale text because automation failed. That AI run
 * is DETACHED and Task-tracked — two callers await this sync inside an HTTP
 * request, and one AI request per locale does not fit in one. The purge stays
 * inline (one GraphQL call), so the storefront is corrected immediately.
 *
 * The column's name (`autoTranslateExternalChanges`) is historic rather than
 * exact: switching it on switches the PURGE off (the policy module resolves the
 * pair), so the translations survive an in-app save with their old digest and
 * the very same detection re-translates that change too — an edit made here is
 * treated exactly like one made in the Shopify admin. Deleting the rows a
 * re-translation is about to refresh is the combination that means nothing,
 * which is why it cannot be configured.
 */

import { backgroundAdmin } from "~/utils/offline-admin.server";
import { randomUUID } from "node:crypto";
import { featuredAltLockId, mediaAltLockId, altTextLockId, altTextSyncShieldId, marketLayerLockId } from "./translation-locks.shared";
import { logger } from "../../utils/logger.server";
import {
  markTranslationSaved,
  isTranslationRecentlySaved,
  translationSavedAt,
} from "../../utils/translation-save-lock.server";
// One shape for "walk past this override", shared with every save path.
import { marketOverrideKey } from "./market-layer-purge.server";
import { TRANSLATION_BATCH } from "../../config/constants";
import { sanitizeSlug } from "../../utils/slug.utils";
import { ShopifyApiGateway } from "../shopify-api-gateway.service";
// §6a rule 1: a managed refusal must ABORT this repair, never look like a
// translation the AI could not deliver — that fallback is a deletion.
import { isManagedRefusal } from "../../../src/services/ai.service";
import type { ShopifyGraphQLClient } from "../sync-types";
import type { AiRefusalCode } from "../ai/managed-ai.shared";
import type {
  HandleRedirectResolver,
  TranslatedHandleContext,
} from "./handle-retranslation.server";
import {
  registerAndVerify,
  removeAndVerify,
  removeAndVerifyAcrossLocales,
  LOCALE_KEY_SEP,
  mirrorProductMediaAlt,
} from "./verified-translations.server";
import {
  loadTranslationChangePolicy,
  type TranslationChangePolicy,
} from "./translation-change-policy.server";
import {
  enqueueTranslationRetry,
  removeDeliveredRetryPairs,
  settleTranslationRetry,
  RETRYABLE_RESOURCE_TYPES,
  managedRefusalRetryError,
  type RetryErrorCode,
  type RetryPair,
} from "./translation-retry.server";
import {
  claimBaselineDigests,
  rollbackBaselineClaim as rollbackBaselineDigests,
  advanceMediaAltBaselines,
  loadMediaAltBaselines,
  seedMediaAltBaselines,
  isMediaImageGid,
  MEDIA_ALT_KEY,
} from "./media-alt-baseline.server";
import { recheckKindOfResourceType, scheduleExternalRecheck } from "./external-recheck.server";
import { SUB_RESOURCE_KEY, subResourceTypeOfGid } from "./sub-resource-baseline.server";
import {
  classifyStaleTranslation,
  digestBaselineKey,
  EVERY_TRANSLATION_KEY,
  findStaleTranslations,
  MANAGED_TRANSLATION_KEYS as MANAGED_KEYS_FOR_BASELINE,
  nextPrimaryDigestBaseline,
  primaryDigestBaselineTarget,
  partitionStaleTranslations,
  digestProofRefreshOwed,
  primaryBaselineMovedKeys,
  type PrimaryContentEntry,
  type StaleTranslation,
  type SyncedTranslation,
  valueSurfacePreviousDigests,
} from "./stale-translations.shared";
import { stripTrailingSlashes } from "../../utils/text-bounds.js";

export type { PrimaryContentEntry, SyncedTranslation } from "./stale-translations.shared";

/**
 * WHO is being repaired — the part both entry points share. `ReconcileParams`
 * adds the EVIDENCE the sync-side detection needs on top of it; the in-app save
 * carries none of that, because it is the change event itself.
 */
export type UndeliveredReason =
  | "managedRefusal"
  | "startFailed"
  | "runFailed"
  | "notDelivered"
  | "superseded"
  | "purgeUnconfirmed";

/**
 * The ONE hand-back of a primary-baseline claim: a compare-and-swap that
 * restores `previous` only while the row still holds exactly what the claim
 * wrote (`claimed`), so a newer baseline (another event, an own save) is never
 * overwritten. Best-effort, never throws; returns whether it restored.
 */
async function rollbackBaselineClaim(params: {
  shop: string;
  baselineId: string;
  previous: Readonly<Record<string, string>>;
  claimed: Readonly<Record<string, string>>;
  db?: typeof import("../../db.server").db | null;
}): Promise<boolean> {
  // ONE implementation of the compare-and-swap: the leaf module's (shared with
  // the alt baselines); this is only the object-shaped spelling of it.
  return rollbackBaselineDigests(params.shop, params.baselineId, params.claimed, params.previous, params.db);
}

export interface RepairTarget {
  /** Anything with `.graphql` — `admin` or an existing gateway. */
  client: ShopifyGraphQLClient;
  shop: string;
  resourceId: string;
  /** `ContentTranslation.resourceType` — "Product" | "Collection" | "Article" | "Page" | "Blog" | "ShopPolicy". */
  resourceType: string;
  /**
   * The merchant-facing kind, used for BOTH the AI prompt and the Task row's
   * badge. These four strings are the ones `AIService.translateFields`
   * recognises AND the ones the Tasks tab has a label for — an article is a
   * "blog" to both. Passing the Shopify resource type here (the capitalised
   * one) silently degrades the prompt to "product fields".
   */
  contentKind: "product" | "collection" | "blog" | "page";
  /**
   * What goes into `Task.resourceType`, when that is NOT the same question as
   * the AI prompt's kind: a metaobject, a menu or a theme group must not
   * travel as "page", or the Tasks row is BADGED as a page. Defaults to
   * `contentKind`, which is right wherever the two agree.
   *
   * It decides the badge and nothing else. The row's in-app editor link is
   * derived from the GID (`task-deep-link.shared.ts`), never from this string
   * — which is what retired the old admin-path map this used to steer around,
   * and why a metaobject or a menu now links to its own editor rather than to
   * nothing.
   */
  taskResourceType?: string;
  /**
   * The key this run CLAIMS and watches under, when that must not be the
   * resource id itself. Defaults to `resourceId`.
   *
   * Claiming is how a repair tells the sync "I am handling this resource"
   * (`isTranslationRecentlySaved`) and how two runs for the same thing queue
   * instead of racing. But a product carries SEVERAL independent repairs — its
   * own fields via the `products/update` webhook, its sub-resources and its alt
   * texts from their own saves — and if the alt repair claims the product, the
   * webhook's field reconciliation bails for 30 seconds and those field
   * translations are neither purged nor refreshed, permanently, because the
   * sync has already advanced their digest baseline. A private key keeps the
   * Task row on the product (where the merchant can recognise it) while leaving
   * the product's own lock alone.
   *
   * The WATCH list still covers the resource and every entry, so a merchant
   * save on any of them still aborts the run.
   */
  lockId?: string;
  /**
   * Keys marked wherever `lockId` is marked (the claim, the inline purge, the
   * end of a run that registered something) and NEVER watched: the alt repairs
   * use them for the keys other code asks for - the product sync's shield and
   * the per-medium locks of OTHER saves of the same media.
   */
  alsoMark?: readonly string[];
  /**
   * A PER-ENTRY private lock: a claim on `entryLockOf(entry.resourceId)` by a
   * later save supersedes THAT entry only, not the whole run. The alt repairs
   * use it so a second save of image 2 leaves image 1's run alone, while a
   * second save of image 1 still supersedes the run translating its older text
   * (M1: with ONE product-wide lock every later save aborted every earlier run,
   * and what it had not reached landed in no list).
   */
  entryLockOf?: (entryResourceId: string) => string | undefined;
  /**
   * Immediately before each locale's register, ask Shopify AGAIN whether the
   * targets are still empty (a FILL) or still outdated (a refresh), in ONE
   * bundled query per locale, and skip what somebody else has delivered in the
   * meantime. For the entrance that sees changes it did not author: a script
   * writes the primary text and then its own translations, the webhook arrives
   * in between, and the AI request takes seconds - without this the same
   * languages are translated and registered twice on the merchant's key. A
   * re-read that cannot answer registers NOTHING for that locale (a write over
   * an unknown state is the one direction this must not err in).
   */
  recheckBeforeWrite?: boolean;
  /**
   * This entrance NEVER deletes: no inline purge and no fallback purge for what
   * the AI could not deliver, and a re-check that cannot answer is no removal
   * either ("a failed READ is not a removal"). For the entrance that did not
   * author the change (external alt texts): it sees a digest move, not the
   * merchant's intent, so a throttled read or a failed AI call must leave the
   * stale translation exactly where it is. What it could not deliver goes on
   * the retry list (which only FILLS empty locales - a refresh that failed
   * stays undone until the next change; stated in KNOWN_ISSUES).
   */
  neverPurge?: boolean;
  /**
   * Set when this repair IS a retry from the retry list
   * (translation-retry.server.ts): the run then SETTLES that row with what it
   * could not deliver, instead of putting it on the list a second time.
   */
  retryId?: string;
  /**
   * With `retryId`: EVERY pair the retry was handed, including the ones it
   * found already filled and did not translate. The settle subtracts these
   * from the row — the entries the run happens to carry are only the subset
   * that still needed work, and settling with those alone read the rest as
   * new work.
   */
  retryHanded?: readonly RetryPair[];
  /** Shown on the Task row when a re-translation runs. */
  resourceTitle?: string;
  /**
   * How the AI is asked for the new text.
   *
   * Omitted = the CONTENT-FIELD path: each key maps to a named field
   * (`title`, `body_html`, …) and one request per locale translates them
   * together, with the merchant's translate instructions and the SEO length
   * limits applied per field name. That only works where the keys ARE those
   * fields.
   *
   * A metafield value, an option name, a metaobject field or a theme string
   * has no field semantics at all — its key is `value`, `name` or a theme
   * key nobody can write a length limit for. Those pass `{ kind: "values" }`
   * and go through `translateBatchValues`, the same generic prompt the bulk
   * editor already uses for exactly these columns, with `context` naming what
   * the values ARE so the model has something to go on.
   */
  translateAs?: {
    kind: "values";
    context: string;
    /**
     * The language the values are written in — the shop's primary locale. Named
     * rather than "auto": the caller has just written this text, so the source
     * is known, and telling the model beats asking it to guess per value.
     */
    sourceLocale: string;
  };
  /**
   * Where the confirmed translations are mirrored locally. Omitted = the
   * `ContentTranslation` table keyed by this resourceId/resourceType, which is
   * correct for everything Shopify addresses as its own translatable resource
   * AND that this app mirrors there — including the SUB-RESOURCES, whose rows
   * sit on their own GID with resourceType "Metafield" / "ProductOption" /
   * "ProductOptionValue".
   *
   * Metaobject fields and theme content keep their translations in tables of
   * their own (`MetaobjectTranslation`, `ThemeTranslation`), so they pass a
   * mirror. The SHOPIFY side is identical everywhere — one translations API,
   * keyed by GID + key + locale — which is why only the mirror is pluggable.
   */
  mirror?: TranslationMirror;
  /**
   * May a `handle` entry move, and where does its old foreign URL go?
   *
   * A handle is a URL, so the merchant's opt-in
   * (`AISettings.autoTranslateHandles`) is only half the answer: the other half
   * is whether a redirect can be put on the address the slug is moving away
   * from, which needs the caches and Shopify, not a key and a value. This
   * resolver answers it per (resource, locale), and a `handle` it declines —
   * or that reaches a repair with NO resolver at all — is left alone entirely:
   * not translated, and NOT purged either, because deleting the translation
   * moves the foreign URL just as surely as rewriting it would.
   *
   * Both entry points build the standard one
   * (handle-retranslation.server.ts) when the policy allows handles, so no
   * caller has to remember it; the field exists so a test can answer without a
   * shop.
   */
  handleRedirect?: HandleRedirectResolver;
  /**
   * UNDELIVERED HOOK — called by the detached run (after it started) with what
   * it could NOT deliver and why, so a caller that advanced a PRIMARY BASELINE
   * claim for this move can hand it back. Never throws (a throwing hook is
   * swallowed and logged); not awaited for the run's bookkeeping beyond itself.
   *
   * `reason`: "managedRefusal" (nothing was tried; the hook MUST roll back, even
   * for fills: a stand-down settles nothing), "startFailed" (the run could not
   * start), "runFailed" (the run threw, outcome unknown) — `entries` is then
   * EVERYTHING the run was handed — "notDelivered" (some entries failed;
   * `entries` is only those), "superseded" (a merchant save overtook the run:
   * `entries` is everything NOT registered, which includes entries dropped
   * mid-run one by one) and "purgeUnconfirmed" (the fallback removal of failed
   * entries was not fully confirmed; `entries` is the failed set). FILL entries (`entry.filled`) are covered by the
   * retry list, which fills EMPTY locales, so a hook only needs to act when
   * `entries` holds a non-filled one: a REFRESH of an existing translation is
   * not the retry list's job, and with the claim left advanced it is never
   * provable again. Use `rollbackBaselineClaim` as the hand-back.
   */
  onUndelivered?: (entries: readonly StaleTranslation[], reason: UndeliveredReason) => Promise<void>;
}

/**
 * The local half of a translation write, per surface. Three operations,
 * because that is all the repair does to the mirror: ask what is already
 * there, drop what Shopify confirmed removed, and write back what Shopify
 * confirmed stored.
 *
 * `existing` / `remove` / `write` are GLOBAL-layer only (`marketId ""` where the table has
 * the column): a market override is a deliberate separate value and survives a
 * primary change, the same rule both editors follow.
 */
export interface TranslationMirror {
  /** The (resource, locale, key) triples this store already holds, for the
   *  union in the in-app detection. */
  existing(
    refs: readonly TranslationRef[],
    foreignLocales: readonly string[],
    keys: readonly string[],
  ): Promise<Array<{ resourceId: string; locale: string; key: string }>>;
  /** Drop the rows for keys Shopify CONFIRMED it removed. */
  remove(ref: TranslationRef, locale: string, keys: readonly string[]): Promise<void>;
  /**
   * The MARKET-layer rows this store holds for those keys and locales, each
   * with the market it belongs to.
   *
   * A market override is a deliberately different wording for one market, so
   * nothing in this app ever re-translates it — but when the primary text it
   * describes moves, it is exactly as stale as the global row beside it, and
   * for a long time nothing removed it either. `purgeMarketOverrides`
   * (market-layer-purge.server.ts) is what does, and this is where it looks.
   *
   * Reported in SHOPIFY terms — the resource the removal addresses and the key
   * it sends — exactly like `existing`, because two of these stores keep their
   * rows under a different id and key than Shopify does.
   */
  marketRows(
    refs: readonly TranslationRef[],
    foreignLocales: readonly string[],
    keys: readonly string[],
  ): Promise<Array<{ resourceId: string; locale: string; key: string; marketId: string }>>;
  /** Drop ONE market layer's rows for keys Shopify CONFIRMED it removed. */
  removeMarket(
    ref: TranslationRef,
    locale: string,
    keys: readonly string[],
    marketId: string,
  ): Promise<void>;
  /** Write back one translation Shopify CONFIRMED it stored. */
  write(
    ref: TranslationRef,
    locale: string,
    key: string,
    value: string,
    digest: string,
  ): Promise<void>;
}

/** One Shopify translatable resource, as the mirror addresses it. */
export interface TranslationRef {
  resourceId: string;
  resourceType: string;
}

/**
 * The default mirror: `ContentTranslation`, keyed by the resource's own GID.
 * Correct for products, collections, pages, articles, blogs, policies, the
 * sub-resources and MediaImage alts alike — they all live in that one table,
 * distinguished by `resourceType`.
 */
export function contentTranslationMirror(shop: string): TranslationMirror {
  return {
    async existing(refs, foreignLocales, keys) {
      if (refs.length === 0) return [];
      const { db } = await import("../../db.server");
      return db.contentTranslation.findMany({
        where: {
          shop,
          marketId: "",
          key: { in: [...keys] },
          locale: { in: [...foreignLocales] },
          OR: refs.map((ref) => ({ resourceId: ref.resourceId, resourceType: ref.resourceType })),
        },
        select: { resourceId: true, key: true, locale: true },
      });
    },
    async remove(ref, locale, keys) {
      const { db } = await import("../../db.server");
      await db.contentTranslation.deleteMany({
        where: {
          shop,
          resourceId: ref.resourceId,
          resourceType: ref.resourceType,
          locale,
          marketId: "",
          key: { in: [...keys] },
        },
      });
    },
    async marketRows(refs, foreignLocales, keys) {
      if (refs.length === 0) return [];
      const { db } = await import("../../db.server");
      const byId = new Map(refs.map((ref) => [ref.resourceId, ref.resourceType] as const));
      const rows = await db.contentTranslation.findMany({
        where: {
          shop,
          marketId: { not: "" },
          OR: refs.map((ref) => ({ resourceId: ref.resourceId, resourceType: ref.resourceType })),
          key: { in: [...keys] },
          locale: { in: [...foreignLocales] },
        },
        select: { resourceId: true, key: true, locale: true, marketId: true },
      });
      return rows.filter((row: { resourceId: string }) => byId.has(row.resourceId));
    },
    async removeMarket(ref, locale, keys, marketId) {
      const { db } = await import("../../db.server");
      await db.contentTranslation.deleteMany({
        where: {
          shop,
          resourceId: ref.resourceId,
          resourceType: ref.resourceType,
          locale,
          marketId,
          key: { in: [...keys] },
        },
      });
    },
    async write(ref, locale, key, value, digest) {
      const { db } = await import("../../db.server");
      await db.contentTranslation.upsert({
        where: {
          shop_resourceId_key_locale_marketId: {
            shop,
            resourceId: ref.resourceId,
            key,
            locale,
            marketId: "",
          },
        },
        create: {
          shop,
          resourceId: ref.resourceId,
          resourceType: ref.resourceType,
          key,
          value,
          locale,
          digest,
          marketId: "",
        },
        update: { value, digest },
      });
    },
  };
}

/**
 * `MetaobjectTranslation` — a table of its own, keyed by the ENTRY's GID plus
 * the field key. A metaobject is one Shopify translatable resource carrying
 * every field of its definition, so a single entry's fields never fan out the
 * way a product's sub-resources do; one SAVE can still touch several entries,
 * which is why the refs are read rather than closed over.
 *
 * The row also carries `type` (the BARE metaobject type, CLAUDE.md) and
 * `outdated`, which the write resets: a value this app has just re-translated
 * against the current source is by definition not outdated any more.
 */
export function metaobjectTranslationMirror(
  shop: string,
  /** Entry GID → its BARE metaobject type (CLAUDE.md), for the rows this
   *  creates. One save can touch several entries of the same type. */
  typeById: ReadonlyMap<string, string>,
): TranslationMirror {
  return {
    async existing(refs, foreignLocales, keys) {
      if (refs.length === 0) return [];
      const { db } = await import("../../db.server");
      const rows = await db.metaobjectTranslation.findMany({
        where: {
          shop,
          metaobjectId: { in: refs.map((ref) => ref.resourceId) },
          marketId: "",
          key: { in: [...keys] },
          locale: { in: [...foreignLocales] },
        },
        select: { metaobjectId: true, key: true, locale: true },
      });
      return rows.map((row: { metaobjectId: string; key: string; locale: string }) => ({
        resourceId: row.metaobjectId,
        key: row.key,
        locale: row.locale,
      }));
    },
    async remove(ref, locale, keys) {
      const { db } = await import("../../db.server");
      await db.metaobjectTranslation.deleteMany({
        where: {
          shop,
          metaobjectId: ref.resourceId,
          locale,
          marketId: "",
          key: { in: [...keys] },
        },
      });
    },
    async marketRows(refs, foreignLocales, keys) {
      if (refs.length === 0) return [];
      const { db } = await import("../../db.server");
      const rows = await db.metaobjectTranslation.findMany({
        where: {
          shop,
          metaobjectId: { in: refs.map((ref) => ref.resourceId) },
          marketId: { not: "" },
          key: { in: [...keys] },
          locale: { in: [...foreignLocales] },
        },
        select: { metaobjectId: true, key: true, locale: true, marketId: true },
      });
      return rows.map(
        (row: { metaobjectId: string; key: string; locale: string; marketId: string }) => ({
          resourceId: row.metaobjectId,
          key: row.key,
          locale: row.locale,
          marketId: row.marketId,
        }),
      );
    },
    async removeMarket(ref, locale, keys, marketId) {
      const { db } = await import("../../db.server");
      await db.metaobjectTranslation.deleteMany({
        where: {
          shop,
          metaobjectId: ref.resourceId,
          locale,
          marketId,
          key: { in: [...keys] },
        },
      });
    },
    async write(ref, locale, key, value) {
      const { db } = await import("../../db.server");
      await db.metaobjectTranslation.upsert({
        where: {
          shop_metaobjectId_key_locale_marketId: {
            shop,
            metaobjectId: ref.resourceId,
            key,
            locale,
            marketId: "",
          },
        },
        create: {
          shop,
          metaobjectId: ref.resourceId,
          type: typeById.get(ref.resourceId) ?? "",
          key,
          value,
          locale,
          outdated: false,
          marketId: "",
        },
        update: { value, outdated: false },
      });
    },
  };
}

/**
 * `ProductImageAltTranslation` — the store for a PRODUCT medium's alt text.
 *
 * Three things make it its own mirror. The row is keyed by the ProductImage
 * CACHE row, not by the MediaImage GID Shopify is addressed with, so every
 * operation here translates between the two; the table has no `key` column at
 * all, because a MediaImage has exactly one translatable key (`alt`) — the key
 * argument is therefore accepted and ignored rather than written; and it has no
 * `digest` column either, which costs nothing because the digest is only needed
 * to REGISTER on Shopify and this path reads a fresh one for every write
 * (CLAUDE.md — the mirror's digest is a sync-side detection baseline, and this
 * surface has no sync-side detection).
 *
 * THE CACHE ROW ID IS RESOLVED FRESH, ON EVERY OPERATION, and that is the whole
 * point of the (shop, productId) pair this takes instead of a captured map.
 * `syncProduct` and `syncAllProducts` do not UPDATE a product's `ProductImage`
 * rows — they `deleteMany` and recreate them, minting a new cuid per image and
 * re-attaching the alt translations by `mediaId`. The bulk editor's own alt
 * write goes through `productUpdateMedia`, which fires `products/update`, so
 * that sync lands seconds later — while the repair this mirror belongs to is a
 * DETACHED AI run that takes far longer. A cuid captured when the group was
 * collected is therefore dangling by the time the run writes, and the upsert
 * under it does not fail loudly: `create` violates the FK, the repair's
 * per-entry catch records "registered on Shopify but not mirrored locally", and
 * the loader — which reads by the CURRENT cache row — shows the merchant an
 * empty field for a translation Shopify is serving. Permanently, because
 * nothing revisits it.
 *
 * `(productId, mediaId)` is the stable address, and the table's own
 * `@@unique([productId, mediaId])` is exactly that pair. An image the lookup
 * cannot resolve is REPORTED, never written under a guessed id and never
 * silently skipped: `write` throws so the caller's mirror-failure bookkeeping
 * sees it (a translation on Shopify with no local row is the merchant-visible
 * defect above, and it may not be invisible in the Tasks tab as well).
 */
export function productImageAltMirror(shop: string, productId: string): TranslationMirror {
  /**
   * MediaImage GID → image id → the media it shows, for EVERY product's cache
   * row of those media in the shop, read now. Never memoised: a product sync
   * can land between two locales of one run, and a memo would carry the
   * pre-sync ids across exactly that boundary.
   *
   * Shop-wide on purpose (L3): the translation lives on the ONE MediaImage, a
   * file shared by several products has one cache row per product, and the
   * rows of one medium can disagree (one product's row lost to a sync race).
   * Reading only `productId`'s row reported a locale held on another product's
   * row as absent - the evidence for a removal and for the market purge.
   */
  const resolve = async (mediaIds: readonly string[]): Promise<Map<string, string>> => {
    const wanted = [...new Set(mediaIds.filter(Boolean))];
    if (wanted.length === 0) return new Map();
    const { db } = await import("../../db.server");
    // `product: { shop }` is the tenancy check every read in this file carries.
    const rows = await db.productImage.findMany({
      where: { mediaId: { in: wanted }, product: { shop } },
      select: { id: true, mediaId: true },
    });
    const mediaByImageId = new Map<string, string>();
    for (const row of rows as Array<{ id: string; mediaId: string | null }>) {
      if (row.mediaId) mediaByImageId.set(row.id, row.mediaId);
    }
    return mediaByImageId;
  };

  return {
    async existing(refs, foreignLocales) {
      const mediaByImageId = await resolve(refs.map((ref) => ref.resourceId));
      if (mediaByImageId.size === 0) return [];
      const { db } = await import("../../db.server");
      const rows = await db.productImageAltTranslation.findMany({
        where: {
          imageId: { in: [...mediaByImageId.keys()] },
          marketId: "",
          locale: { in: [...foreignLocales] },
        },
        select: { imageId: true, locale: true },
      });
      const seen = new Set<string>();
      const out: Array<{ resourceId: string; locale: string; key: string }> = [];
      for (const row of rows as Array<{ imageId: string; locale: string }>) {
        const resourceId = mediaByImageId.get(row.imageId) ?? "";
        if (!resourceId || seen.has(`${resourceId}\u0000${row.locale}`)) continue;
        seen.add(`${resourceId}\u0000${row.locale}`);
        out.push({ resourceId, locale: row.locale, key: "alt" });
      }
      return out;
    },
    // remove / removeMarket / write go through `mirrorProductMediaAlt`: the
    // translation lives on the ONE MediaImage, so every product's cache row of
    // a shared medium is written or cleared, not only this product's.
    async remove(ref, locale) {
      // No cache row ⇒ no rows to drop: `ProductImageAltTranslation` cascades
      // on `ProductImage`, so an image that is gone took its translations with
      // it. A true no-op ("imageGone"), unlike the write below.
      const { db } = await import("../../db.server");
      await mirrorProductMediaAlt(db, { shop, productId, mediaId: ref.resourceId, locale, marketId: "", value: "" });
    },
    async marketRows(refs, foreignLocales) {
      const mediaByImageId = await resolve(refs.map((ref) => ref.resourceId));
      if (mediaByImageId.size === 0) return [];
      const { db } = await import("../../db.server");
      const rows = await db.productImageAltTranslation.findMany({
        where: {
          imageId: { in: [...mediaByImageId.keys()] },
          marketId: { not: "" },
          locale: { in: [...foreignLocales] },
        },
        select: { imageId: true, locale: true, marketId: true },
      });
      const seen = new Set<string>();
      return rows
        .map((row: { imageId: string; locale: string; marketId: string }) => ({
          resourceId: mediaByImageId.get(row.imageId) ?? "",
          locale: row.locale,
          key: "alt",
          marketId: row.marketId,
        }))
        .filter((row: { resourceId: string; locale: string; marketId: string }) => {
          if (!row.resourceId) return false;
          // One row per (medium, locale, market): a shared medium has one cache
          // row per product.
          const id = `${row.resourceId}\u0000${row.locale}\u0000${row.marketId}`;
          if (seen.has(id)) return false;
          seen.add(id);
          return true;
        });
    },
    async removeMarket(ref, locale, _keys, marketId) {
      if (!marketId) return;
      const { db } = await import("../../db.server");
      await mirrorProductMediaAlt(db, { shop, productId, mediaId: ref.resourceId, locale, marketId, value: "" });
    },
    async write(ref, locale, _key, value) {
      const { db } = await import("../../db.server");
      const mirrored = await mirrorProductMediaAlt(db, {
        shop,
        productId,
        mediaId: ref.resourceId,
        locale,
        marketId: "",
        value,
      });
      // LOUD, never a silent return. Shopify has already confirmed this
      // translation by the time a mirror write runs, so "no row here" means the
      // storefront serves a value this app cannot show — the one outcome the
      // merchant reports as "the field stays empty".
      if (mirrored === "imageGone") {
        throw new Error(
          `No cached ProductImage row for ${ref.resourceId} on ${productId} — the alt translation is live on Shopify but could not be mirrored. Resync the product.`,
        );
      }
    },
  };
}

/**
 * A collection's / article's FEATURED-image alt — the third translation shape
 * (CLAUDE.md), and the only mirror where BOTH halves of the address differ from
 * Shopify's: Shopify stores key `alt` on the image's own
 * CollectionImage/ArticleImage GID, while the row sits on the PARENT under
 * `image_alt_text`. Both editors read that row, so the rewrite happens here
 * rather than in a second row nobody else looks at.
 */
export function featuredImageAltMirror(
  shop: string,
  parentId: string,
  parentType: string,
): TranslationMirror {
  const DB_KEY = "image_alt_text";
  return {
    async existing(refs, foreignLocales) {
      if (refs.length === 0) return [];
      const { db } = await import("../../db.server");
      const rows = await db.contentTranslation.findMany({
        where: {
          shop,
          resourceId: parentId,
          resourceType: parentType,
          key: DB_KEY,
          marketId: "",
          locale: { in: [...foreignLocales] },
        },
        select: { locale: true },
      });
      // Reported under the IMAGE's id and Shopify's key, because that is what
      // the detection, the removal and the register all address.
      return rows.map((row: { locale: string }) => ({
        resourceId: refs[0].resourceId,
        locale: row.locale,
        key: "alt",
      }));
    },
    async remove(_ref, locale) {
      const { db } = await import("../../db.server");
      await db.contentTranslation.deleteMany({
        where: { shop, resourceId: parentId, resourceType: parentType, key: DB_KEY, locale, marketId: "" },
      });
    },
    async marketRows(refs, foreignLocales) {
      if (refs.length === 0) return [];
      const { db } = await import("../../db.server");
      const rows = await db.contentTranslation.findMany({
        where: {
          shop,
          resourceId: parentId,
          resourceType: parentType,
          key: DB_KEY,
          marketId: { not: "" },
          locale: { in: [...foreignLocales] },
        },
        select: { locale: true, marketId: true },
      });
      // The IMAGE's id and Shopify's key, for the same reason `existing` does.
      return rows.map((row: { locale: string; marketId: string }) => ({
        resourceId: refs[0].resourceId,
        locale: row.locale,
        key: "alt",
        marketId: row.marketId,
      }));
    },
    async removeMarket(_ref, locale, _keys, marketId) {
      const { db } = await import("../../db.server");
      await db.contentTranslation.deleteMany({
        where: { shop, resourceId: parentId, resourceType: parentType, key: DB_KEY, locale, marketId },
      });
    },
    async write(_ref, locale, _key, value, digest) {
      const { db } = await import("../../db.server");
      await db.contentTranslation.upsert({
        where: {
          shop_resourceId_key_locale_marketId: {
            shop,
            resourceId: parentId,
            key: DB_KEY,
            locale,
            marketId: "",
          },
        },
        create: {
          shop,
          resourceId: parentId,
          resourceType: parentType,
          key: DB_KEY,
          value,
          locale,
          digest,
          marketId: "",
        },
        update: { value, digest },
      });
    },
  };
}

/**
 * `ThemeTranslation` — the only mirror whose unique key folds BOTH the theme and
 * the market (CLAUDE.md), so it needs the group and the domain the caller is
 * saving as well as the resource.
 *
 * `themeId` is DERIVED from the resource id with the same helper the save path
 * uses, never passed in: the two must agree on which theme a row belongs to,
 * and a group can legitimately span resources of different themes.
 */
export function themeTranslationMirror(
  shop: string,
  groupId: string,
  domain: string,
): TranslationMirror {
  return {
    async existing(refs, foreignLocales, keys) {
      if (refs.length === 0) return [];
      const { db } = await import("../../db.server");
      const rows = await db.themeTranslation.findMany({
        where: {
          shop,
          groupId,
          domain,
          marketId: "",
          resourceId: { in: refs.map((ref) => ref.resourceId) },
          key: { in: [...keys] },
          locale: { in: [...foreignLocales] },
        },
        select: { resourceId: true, key: true, locale: true },
      });
      return rows;
    },
    async remove(ref, locale, keys) {
      const { db } = await import("../../db.server");
      await db.themeTranslation.deleteMany({
        where: {
          shop,
          groupId,
          domain,
          marketId: "",
          resourceId: ref.resourceId,
          locale,
          key: { in: [...keys] },
        },
      });
    },
    async marketRows(refs, foreignLocales, keys) {
      if (refs.length === 0) return [];
      const { db } = await import("../../db.server");
      return db.themeTranslation.findMany({
        where: {
          shop,
          groupId,
          domain,
          marketId: { not: "" },
          resourceId: { in: refs.map((ref) => ref.resourceId) },
          key: { in: [...keys] },
          locale: { in: [...foreignLocales] },
        },
        select: { resourceId: true, key: true, locale: true, marketId: true },
      });
    },
    async removeMarket(ref, locale, keys, marketId) {
      const { db } = await import("../../db.server");
      await db.themeTranslation.deleteMany({
        where: {
          shop,
          groupId,
          domain,
          marketId,
          resourceId: ref.resourceId,
          locale,
          key: { in: [...keys] },
        },
      });
    },
    async write(ref, locale, key, value) {
      const { db } = await import("../../db.server");
      const { extractThemeIdFromResourceId } = await import("../../utils/theme-id");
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
        create: {
          shop,
          resourceId: ref.resourceId,
          domain,
          groupId,
          key,
          value,
          locale,
          outdated: false,
          themeId,
          marketId: "",
        },
        // `outdated` goes back to false: a value just re-translated against the
        // current source is not older than it by definition.
        update: { value, outdated: false },
      });
    },
  };
}

/**
 * The rate-limited client for a repair. A caller that already holds a gateway
 * hands it over as `client`, and wrapping it a second time would give this run
 * its own queue and its own retry budget on top of the caller's — two schedulers
 * pacing the same shop, inside the merchant's save request.
 */
function gatewayFor(client: ShopifyGraphQLClient, shop: string): ShopifyApiGateway {
  return client instanceof ShopifyApiGateway ? client : new ShopifyApiGateway(client, shop);
}

/** The mirror a target asks for, or the ContentTranslation default. */
function mirrorOf(target: RepairTarget): TranslationMirror {
  return target.mirror ?? contentTranslationMirror(target.shop);
}

/** Which resource an entry belongs to — its own, or the group's. */
function refOf(target: RepairTarget, entry: StaleTranslation): TranslationRef {
  return {
    resourceId: entry.resourceId ?? target.resourceId,
    resourceType: entry.resourceType ?? target.resourceType,
  };
}

/** The keys a featured-image alt's baseline row records: Shopify's key `alt`. */
const FEATURED_ALT_KEYS: ReadonlySet<string> = new Set(["alt"]);

/**
 * The `PrimaryDigestBaseline` row id of a collection's / article's featured
 * alt — the parent's id plus the same suffix as its lock and retry row. A row
 * of its own (never a key in the parent's map): the parent's row is CAS-claimed
 * by the content reconciliation of the SAME webhook, and two passes sharing it
 * would drop each other's fills ("lost: the winner owns the move").
 */
function featuredAltBaselineId(parentId: string): string {
  return featuredAltLockId(parentId);
}

/** `resourceType` of that row — never the parent's, so the drift sweep's
 *  per-type baseline query (`resourceType: Article`) does not load it. */
function featuredAltBaselineType(parentType: string): string {
  return parentType === "Article" ? "ArticleImage" : "CollectionImage";
}

export interface ReconcileParams extends RepairTarget {
  /** Every translation row this sync fetched (all market layers). */
  translations: readonly SyncedTranslation[];
  /** `translatableContent` of the resource: key → { value, digest }. */
  primaryContent: Readonly<Record<string, PrimaryContentEntry>>;
  /**
   * `digestBaselineKey(locale, key)` → the source digest that row was written
   * against, from `loadPreviousTranslationDigests`. MUST be captured BEFORE the
   * sync overwrites the cache, and is what proves the primary text moved in
   * THIS sync rather than at some unknown point in the past. Absent ⇒ nothing
   * is considered stale.
   */
  previousDigests: Readonly<Record<string, string | null | undefined>>;
  /**
   * The shop's PUBLISHED foreign locales, for the fill: a key this sync proved
   * moved is translated into every one of them, not only into the ones that
   * already carried a translation (see `findStaleTranslations`' `fillLocales`).
   * Only used when the merchant's auto-translation is really in force.
   *
   * Optional because it is the caller's knowledge, not this function's, and a
   * caller that cannot supply it keeps the older "refresh what is there"
   * behaviour rather than guessing a locale list out of the rows it happens to
   * hold — those are exactly the locales the fill is supposed to look past.
   */
  foreignLocales?: readonly string[];
  /**
   * Locales whose GLOBAL read FAILED in the sync that called — they are absent
   * from `translations` because nobody could see them, not because they hold
   * nothing. The first entrance's fill would otherwise translate over whatever
   * they hold (a hand-written value included), so its fill entries for these
   * locales are dropped; their kept rows still carry the old digest, so the
   * next successful sync proves the move for them. The second entrance keeps
   * them: it asks SHOPIFY whether a locale is empty before it fills one.
   */
  unreadLocales?: readonly string[];
  /**
   * The PRIMARY digest baseline of this resource (`PrimaryDigestBaseline`), for
   * the gate's second entrance. Omitted ⇒ read here, BEFORE anything is
   * written; the drift sweep passes the map it already loaded for the whole
   * type in one query. `{}` means "no row" (no evidence), and is what makes the
   * first look harmless. Either way this function writes the NEXT baseline
   * after it has decided — never before, or it would compare against its own
   * write.
   */
  previousPrimaryDigests?: Readonly<Record<string, string>>;
  /**
   * Set for a collection's / article's FEATURED-IMAGE alt (see
   * `reconcileFeaturedAlt`): the entries address the IMAGE's own GID (key `alt`)
   * while `resourceId` stays the parent (lock, Task, retry list). Its primary
   * baseline is its OWN row (`featuredAltBaselineId`), never the parent's: the
   * content reconciliation CAS-claims the parent's row, and sharing it would
   * make the two passes of one webhook drop each other's fills.
   */
  featuredAlt?: { imageId: string };
  /** Featured alt: markets whose image read failed - their rows prove nothing, their overrides are never purged. */
  failedMarketIds?: readonly string[];

  /**
   * A VALUE surface (`translateAs`: a metaobject field, a menu link title, a
   * theme or filter or shop-metadata string) that keeps a primary baseline of
   * its own under EVERY key it reports, because it has no content-field
   * vocabulary and its translation mirrors carry no row digest (the drift
   * sweep's value surfaces, `translation-drift-value-surfaces.server.ts`).
   * The baseline then stands in for the per-row digest: `previousDigests` is
   * derived from it for every (locale, key), so a key whose baseline digest
   * moved AND which Shopify flags `outdated` is refreshed, and the second
   * entrance fills the locales that hold nothing. Rule one holds. A claim this
   * run won is handed back through `onUndelivered` when a REFRESH goes
   * undelivered (no retry list serves these surfaces).
   */
  valueBaseline?: boolean;
  /**
   * Keys of this resource the automation must never translate (a type the
   * single-line prompt would corrupt, a brand name): their entries are DECLINED
   * — never translated, removed only if the merchant's stored answer says so.
   */
  declinedKeys?: ReadonlySet<string>;
}

export interface ReconcileResult {
  /** (locale, key) pairs removed on Shopify AND locally, inline. */
  removed: number;
  /**
   * (locale, key) pairs handed to the DETACHED re-translation run (Max). They
   * are not finished when this resolves — the run is Task-tracked and the
   * merchant follows it in the Tasks tab, exactly like every other AI
   * operation in this app.
   */
  retranslating: number;
  /**
   * The `Task` row that detached run will report under — minted HERE, before
   * the run is spawned, so a caller that answers an HTTP request can hand the
   * id back with the save.
   *
   * The row itself does not exist yet when this resolves (and will not until
   * the run reaches the head of its in-flight queue), so a reader must treat
   * "no such task" as NOT-YET rather than as finished. That is the price of the
   * id being knowable at all: the alternative is a caller that has just written
   * a row it cannot tell the merchant anything about.
   */
  taskId?: string;
  /**
   * The repair stood down and touched NOTHING — it did not remove, did not
   * re-translate, and left every stale row where it was.
   *
   * Only managed AI produces this today (PLAN_MANAGED_AI_KEY §6a rule 1): a
   * refused call must never be recorded as "the AI could not deliver", because
   * that answer is a deletion. It is deliberately distinct from
   * `removed: 0, retranslating: 0`, which means the repair RAN and found
   * nothing to do.
   */
  startFailed?: boolean;
  /**
   * Set together with `startFailed` when the stand-down was a MANAGED-AI
   * refusal (the up-front gate). A caller that owns work of its own — the
   * retry list above all — must read this as "not now", never as "nothing was
   * owed": `retranslating: 0` alone would settle (delete) a retry row whose
   * pairs were never even attempted.
   */
  managedStandDown?: AiRefusalCode;
  /**
   * The translation KEYS whose MARKET overrides this repair's purge confirmed
   * removed (`purgeMarketOverrides`'s `outcome.failedKeys`). Absent when the
   * purge was off, did not run, or threw; a key it could not clear for sure is
   * not in it. The in-app save paths map them back to editor fields and answer
   * `marketPurgedFields`, so the page hides the stale override at once.
   *
   * A key is listed when it was purged for EVERY resource of the run that was
   * asked about it; callers that address several resources read
   * `marketPurgedPairs` instead.
   */
  marketPurgedKeys?: string[];
  /** The same, per (resource, key): exactly the pairs the purge asked about and
   *  confirmed cleared. A resource that was declined for a key is not in it. */
  marketPurgedPairs?: Array<{ resourceId: string; key: string }>;
}

const NOTHING: ReconcileResult = { removed: 0, retranslating: 0 };

/**
 * Resources whose DETACHED re-translation run is still going, so a second
 * change event for the same resource does not start a duplicate run against
 * the same entries. Shopify emits several `products/update` webhooks for one
 * admin save, and without this each one would spawn its own AI run, its own
 * Task row, and race the others' writes. In-process only — that is enough,
 * because the runs it guards are themselves in-process.
 */
const retranslationsInFlight = new Map<string, Promise<void>>();
/** Separator for the in-flight key — written as an escape, never as a literal
 * control byte (a NUL in the source makes git treat the file as binary). */
const IN_FLIGHT_SEP = "\u0000";

/**
 * Test seam: resolve once every detached re-translation currently running has
 * finished. Production code never calls this — the runs are deliberately not
 * awaited (see the header) — but a test that cannot observe them can only
 * assert the inline half, which is how the "a confirmed write must never be
 * purged because the DB blinked" bug stayed invisible.
 */
export async function awaitDetachedRetranslations(): Promise<void> {
  await Promise.allSettled([...retranslationsInFlight.values()]);
}

/**
 * The source digest each of this resource's GLOBAL translation rows was last
 * written against, keyed by `digestBaselineKey(locale, key)`. Must be read
 * BEFORE the sync overwrites them; comparing them to the freshly fetched
 * digests is what tells "the primary text moved in this sync" apart from
 * "Shopify still flags this translation outdated from some edit years ago".
 *
 * PER ROW, not per key: a digest describes the source a PARTICULAR translation
 * was written against, and two locales legitimately hold different ones
 * (translate DE, the merchant edits the source, translate FR). One baseline per
 * key made which row got repaired depend on the order Postgres returned them
 * in.
 *
 * Best-effort: on error we return {} , which makes the reconciliation a no-op
 * rather than acting on an unknown baseline.
 */
export async function loadPreviousTranslationDigests(
  shop: string,
  resourceId: string,
  resourceType: string,
  client?: { contentTranslation: { findMany: (args: any) => Promise<any[]> } },
): Promise<Record<string, string | null>> {
  try {
    const db = client ?? (await import("../../db.server")).db;
    const rows = await db.contentTranslation.findMany({
      where: { shop, resourceId, resourceType, marketId: "" },
      select: { key: true, locale: true, digest: true },
    });
    const out: Record<string, string | null> = {};
    for (const row of rows as Array<{ locale: string; key: string; digest: string | null }>) {
      out[digestBaselineKey(row.locale, row.key)] = row.digest;
    }
    return out;
  } catch (error: unknown) {
    logger.warn("[StaleTranslations] Could not read previous digests — skipping reconciliation", {
      context: "StaleTranslations",
      shop,
      resourceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return {};
  }
}

/**
 * The mirror digests a NON-reconciling sync must hold on to (see
 * `holdProvenMoveDigests`). `{}` = hold nothing = the historic behaviour: the
 * proof only matters to a shop whose auto-translation is in force (the sweep
 * selects no other), and holding it for a shop that has the switch off would
 * replay old edits the day it is switched on. The policy read is cached for a
 * short while per shop, because the background sync calls this once per
 * resource every minute.
 */
const HOLD_POLICY_TTL_MS = 30_000;
const holdPolicyCache = new Map<string, { at: number; hold: boolean }>();

/**
 * Is the digest hold in force for this shop? A policy lookup that FAILED
 * (`DEFAULT_POLICY`) answers "no" for this call only and is never cached, so
 * one database blink cannot switch the proof off for the next 30 seconds.
 */
async function digestHoldEnabled(shop: string): Promise<boolean> {
  const cached = holdPolicyCache.get(shop);
  if (cached && Date.now() - cached.at < HOLD_POLICY_TTL_MS) return cached.hold;
  const { loadTranslationChangePolicy, DEFAULT_POLICY } = await import("./translation-change-policy.server");
  const policy = await loadTranslationChangePolicy(shop);
  // A FAILED lookup holds (and is not cached): letting one database blink
  // advance the digests would consume the proof for good, while holding for a
  // shop that really has the switch off costs nothing — its next successful
  // minute advances them again.
  if (policy === DEFAULT_POLICY) return true;
  holdPolicyCache.set(shop, { at: Date.now(), hold: policy.autoTranslateExternalChanges });
  return policy.autoTranslateExternalChanges;
}

/**
 * `client`: pass the TRANSACTION the rewrite runs in, so the read sits right
 * next to the upserts. That narrows the window rather than closing it: under
 * READ COMMITTED nothing is locked, so a repair that writes a row between the
 * read and the upsert still has its new digest replaced by the held one. The
 * cost is one more look (the repair's row is `outdated: false`, so the next
 * minute's sync advances it), never a wrong write.
 */
export async function loadDigestsToHold(
  shop: string,
  resourceId: string,
  resourceType: string,
  client?: { contentTranslation: { findMany: (args: any) => Promise<any[]> } },
): Promise<Record<string, string | null>> {
  try {
    if (!(await digestHoldEnabled(shop))) return {};
    return await loadPreviousTranslationDigests(shop, resourceId, resourceType, client);
  } catch {
    return {};
  }
}

/** Test seam: forget the cached policy answers. */
export function clearDigestHoldPolicyCache(): void {
  holdPolicyCache.clear();
}

/**
 * The PRIMARY digest baseline of one resource — key → the digest
 * `translatableContent` reported the last time a change-event sync or the drift
 * sweep looked (`PrimaryDigestBaseline`). The gate's second entrance compares
 * against it, and unlike `loadPreviousTranslationDigests` it exists for a
 * resource with no translation at all.
 *
 * `{}` = no row = no evidence (rule one). `null` = the read FAILED, which is
 * different: the caller then neither acts on the second entrance nor writes a
 * new baseline, because overwriting an unknown baseline would erase the evidence
 * of a move it never compared against.
 */
export async function loadPrimaryDigestBaseline(
  shop: string,
  resourceId: string,
  dbClient?: typeof import("../../db.server").db,
): Promise<Record<string, string> | null> {
  try {
    const db = dbClient ?? (await import("../../db.server")).db;
    const row = await db.primaryDigestBaseline.findUnique({
      where: { shop_resourceId: { shop, resourceId } },
      select: { digests: true },
    });
    return primaryDigestMap(row?.digests);
  } catch (error: unknown) {
    logger.warn("[StaleTranslations] Could not read the primary digest baseline", {
      context: "StaleTranslations",
      shop,
      resourceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Overlay the text a SAVE just read back onto the resource's primary baseline
 * (see the call in `reconcileAfterPrimarySave`). Best-effort, and it never
 * creates evidence from nothing in the dangerous direction: it records what is
 * there now, which can only make a later look prove LESS.
 */
async function advancePrimaryBaselineAfterSave(
  shop: string,
  resourceId: string,
  resourceType: string,
  content: Readonly<Record<string, PrimaryContentEntry>>,
  managedKeys?: ReadonlySet<string>,
  /** Own save that wrote an EMPTY text: record the digest of the empty text (see `primaryDigestBaselineTarget`). */
  advanceCleared = false,
): Promise<void> {
  const previous = await loadPrimaryDigestBaseline(shop, resourceId);
  // A failed read: writing over a row we could not see would discard held
  // keys — leave it, the next look costs at most one repeated proof.
  if (previous === null) return;
  const next = nextPrimaryDigestBaseline(previous, content, undefined, managedKeys, advanceCleared);
  if (!next) return;
  try {
    const { db } = await import("../../db.server");
    await db.primaryDigestBaseline.upsert({
      where: { shop_resourceId: { shop, resourceId } },
      create: { shop, resourceId, resourceType, digests: next },
      update: { digests: next },
    });
  } catch (error: unknown) {
    logger.warn("[StaleTranslations] Could not advance the primary baseline after a save", {
      context: "StaleTranslations",
      shop,
      resourceId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** The stored JSON as a key → digest map; anything that is not a string entry
 *  is dropped (it can only be a digest we did not write). */
export function primaryDigestMap(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [key, digest] of Object.entries(value as Record<string, unknown>)) {
    if (typeof digest === "string" && digest) out[key] = digest;
  }
  return out;
}

/**
 * Write the NEXT primary baseline — only when it differs from `previous`
 * (`nextPrimaryDigestBaseline` answers `null` otherwise), so a sync where no
 * text moved costs no write. Best-effort: a failed write leaves the old
 * baseline, which at worst proves the same move once more on the next look —
 * the direction that costs a translation, never one that loses a change.
 */
async function persistPrimaryDigestBaseline(
  shop: string,
  resourceId: string,
  resourceType: string,
  baseline: BaselineState,
  primaryContent: Readonly<Record<string, PrimaryContentEntry>>,
): Promise<boolean> {
  if (baseline.original === null) return false;
  // The target is built from the ORIGINAL (so a held key reverts to the digest
  // it had before a claim advanced it) and compared with what the row holds
  // NOW — only a difference costs a write.
  const target = primaryDigestBaselineTarget(baseline.original, primaryContent, baseline.held, baseline.managedKeys, baseline.managedKeys === FEATURED_ALT_KEYS && !baseline.noClearAdvance);
  if (!target || sameDigestMap(target, baseline.stored ?? {})) return false;
  try {
    const db = baseline.db ?? (await import("../../db.server")).db;
    if (baseline.rollback || baseline.claimed) {
      // Taking back OUR claim (or putting held keys back after it): only if
      // the row still holds exactly what that claim wrote. Anyone who advanced
      // it since (another event, a save) has a newer truth that an
      // unconditional write would overwrite.
      const { count } = await db.primaryDigestBaseline.updateMany({
        where: { shop, resourceId, digests: { equals: baseline.stored ?? {} } },
        data: { digests: target },
      });
      // Remember what the row holds NOW, so a later hand-back of the claim
      // (`onUndelivered`) compares against the row's real state and not the
      // state the claim wrote: a held key put back by this write would
      // otherwise make the rollback miss and an undelivered refresh stay
      // unprovable.
      if (count === 1) baseline.stored = target;
      return count === 1;
    }
    await db.primaryDigestBaseline.upsert({
      where: { shop_resourceId: { shop, resourceId } },
      create: { shop, resourceId, resourceType, digests: target },
      // `resourceType` is set on create only: the writers do not all spell it
      // the same way, and a baseline row is found by its resource id.
      update: { digests: target },
    });
    baseline.stored = target;
    return true;
  } catch (error: unknown) {
    logger.warn("[StaleTranslations] Could not write the primary digest baseline", {
      context: "StaleTranslations",
      shop,
      resourceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

function sameDigestMap(a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

/**
 * The compare-and-swap that makes a second-entrance move ONE run's work: the
 * row is advanced to the digests this reconciliation saw ONLY if it still holds
 * exactly what this reconciliation read. `false` = someone else got there
 * first (or the write failed) — the caller then drops its fill, because the
 * winner's run is translating the same keys. A row must exist for the entrance
 * to have fired at all (rule one), so `count: 0` is never "no row yet".
 */
async function claimPrimaryBaseline(
  shop: string,
  resourceId: string,
  primaryContent: Readonly<Record<string, PrimaryContentEntry>>,
  baseline: BaselineState,
): Promise<boolean> {
  if (baseline.original === null) return false;
  const claimed = primaryDigestBaselineTarget(baseline.original, primaryContent, undefined, baseline.managedKeys, baseline.managedKeys === FEATURED_ALT_KEYS && !baseline.noClearAdvance);
  if (!claimed) return false;
  // A cleared featured alt with an unread language moves nothing (the baseline is
  // held): there is nothing to claim with a compare-and-swap, and a same-value
  // swap could not tell two webhooks apart anyway (removal is idempotent).
  if (baseline.noClearAdvance && sameDigestMap(claimed, baseline.original)) return true;
  const result = await claimBaselineDigests(shop, baseline.id, baseline.original, claimed, baseline.db);
  if (result === "won") {
    baseline.stored = claimed;
    baseline.claimed = true;
    return true;
  }
  // Lost: the winner owns this move and its baseline write. An error claimed
  // nothing and proved nothing lost: keep the evidence either way.
  baseline.skipWrite = true;
  return false;
}

/**
 * Which of these locales hold a VALUE for any key on Shopify right now, as
 * `${locale}${IN_FLIGHT_SEP}${key}` — one query, one alias per locale. `null`
 * when the answer is not conclusive (a thrown call, `errors`, a missing
 * resource): the caller must then act on nothing, never on "empty".
 */
async function translatedOnShopify(
  gateway: ShopifyApiGateway,
  resourceId: string,
  locales: readonly string[],
): Promise<Set<string> | null> {
  if (locales.length === 0) return new Set();
  try {
    const variableDefs = locales.map((_, i) => `$loc${i}: String!`).join(", ");
    const selections = locales.map((_, i) => `l${i}: translations(locale: $loc${i}) { key value }`).join("\n");
    const variables: Record<string, unknown> = { id: resourceId };
    locales.forEach((locale, i) => {
      variables[`loc${i}`] = locale;
    });
    const response = await gateway.graphql(
      `#graphql
        query fillTargetsPresent($id: ID!, ${variableDefs}) {
          translatableResource(resourceId: $id) {
            ${selections}
          }
        }`,
      { variables },
    );
    const payload = (await response.json()) as {
      data?: { translatableResource?: Record<string, Array<{ key: string; value: string | null }> | null> | null };
      errors?: Array<{ message?: string }>;
    };
    if (payload.errors?.length) throw new Error(payload.errors[0]?.message || "GraphQL error");
    const resource = payload.data?.translatableResource;
    if (!resource) return null;
    const present = new Set<string>();
    for (let i = 0; i < locales.length; i++) {
      const rows = resource[`l${i}`];
      // A null list is not "nothing translated" — it is no answer.
      if (!Array.isArray(rows)) return null;
      for (const row of rows) {
        if (row.value && row.value.trim()) present.add(`${locales[i]}${IN_FLIGHT_SEP}${row.key}`);
      }
    }
    return present;
  } catch (error: unknown) {
    logger.warn("[StaleTranslations] Could not confirm the fill targets are empty — not filling", {
      context: "StaleTranslations",
      resourceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * What ONE locale holds for the given resources' `key` right now — one bundled
 * query (`translatableResourcesByIds`, 250 per page), with Shopify's own
 * `outdated` verdict. `null` = the answer is not conclusive (a thrown call,
 * `errors`, a missing node, a null list): the caller must act on nothing, never
 * on "empty". A resource Shopify returns no node for is absent from the map and
 * the caller reads that as inconclusive as well.
 *
 * Two doors: every id goes through the bundled query, EXCEPT a featured image
 * (`CollectionImage` / `ArticleImage` GID), which is read one by one through
 * `translatableResource(id)` because the bundled door is not measured for it
 * (one query per image and locale; a collection has one featured image).
 * Both also read the key's current SOURCE digest (`sourceDigest`).
 */
export async function localeStatesOnShopify(
  gateway: ShopifyApiGateway,
  resourceIds: readonly string[],
  locale: string,
  key: string = MEDIA_ALT_KEY,
): Promise<Map<string, { value: string; outdated: boolean | null; sourceDigest: string | null }> | null> {
  const out = new Map<string, { value: string; outdated: boolean | null; sourceDigest: string | null }>();
  type Node = {
    resourceId?: string;
    translatableContent?: Array<{ key: string; digest?: string | null }> | null;
    translations?: Array<{ key: string; value: string | null; outdated?: boolean | null }> | null;
  };
  /** false = the node carries no translations list (no answer, never "nothing translated"). */
  const take = (node: Node | null | undefined): boolean => {
    if (!node?.resourceId) return true;
    if (!Array.isArray(node.translations)) return false;
    const row = node.translations.find((t) => t.key === key);
    out.set(node.resourceId, {
      value: row?.value && row.value.trim() ? row.value : "",
      outdated: typeof row?.outdated === "boolean" ? row.outdated : null,
      // The CURRENT source digest of this key (null = not listed: unknown, never "moved").
      sourceDigest: node.translatableContent?.find((c) => c.key === key)?.digest ?? null,
    });
    return true;
  };
  try {
    // `translatableResourcesByIds` stays the door for everything but a featured
    // image (MediaImage MEASURED; options, option values and metafields keep their
    // one bundled query per locale). Only a CollectionImage / ArticleImage is read
    // the way `translatedOnShopify` reads it, through `translatableResource(id)`:
    // the bundled door is NOT measured for those.
    const ids = [...new Set(resourceIds)];
    const isFeaturedImage = (id: string) => id.includes("/CollectionImage/") || id.includes("/ArticleImage/");
    const bundled = ids.filter((id) => !isFeaturedImage(id));
    const single = ids.filter(isFeaturedImage);
    for (const chunkIds of chunk(bundled, 250)) {
      const response = await gateway.graphql(
        `#graphql
          query localeStatesPresent($resourceIds: [ID!]!, $locale: String!, $first: Int!) {
            translatableResourcesByIds(resourceIds: $resourceIds, first: $first) {
              edges {
                node {
                  resourceId
                  translatableContent {
                    key
                    digest
                  }
                  translations(locale: $locale) {
                    key
                    value
                    outdated
                  }
                }
              }
            }
          }`,
        { variables: { resourceIds: chunkIds, locale, first: chunkIds.length } },
      );
      const payload = (await response.json()) as {
        data?: { translatableResourcesByIds?: { edges?: Array<{ node?: Node | null }> | null } | null };
        errors?: Array<{ message?: string }>;
      };
      if (payload.errors?.length) throw new Error(payload.errors[0]?.message || "GraphQL error");
      for (const edge of payload.data?.translatableResourcesByIds?.edges ?? []) {
        if (!take(edge?.node)) return null;
      }
    }
    for (const id of single) {
      const response = await gateway.graphql(
        `#graphql
          query localeStatePresentOne($resourceId: ID!, $locale: String!) {
            translatableResource(resourceId: $resourceId) {
              resourceId
              translatableContent {
                key
                digest
              }
              translations(locale: $locale) {
                key
                value
                outdated
              }
            }
          }`,
        { variables: { resourceId: id, locale } },
      );
      const payload = (await response.json()) as {
        data?: { translatableResource?: Node | null };
        errors?: Array<{ message?: string }>;
      };
      if (payload.errors?.length) throw new Error(payload.errors[0]?.message || "GraphQL error");
      const node = payload.data?.translatableResource;
      if (!node || !take({ ...node, resourceId: node.resourceId ?? id })) return null;
    }
    // A resource that came back with no node at all is unknown, not empty.
    for (const id of resourceIds) if (!out.has(id)) return null;
    return out;
  } catch (error: unknown) {
    logger.warn("[StaleTranslations] Could not read the locale's translation state", {
      context: "StaleTranslations",
      locale,
      resources: resourceIds.length,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * SEED baselines from a full sync — CREATE-ONLY, never an update.
 *
 * A full sync does not reconcile, so it must never ADVANCE a baseline: that
 * would compare nothing and swallow a move the next change event could still
 * have proven (the same reason `syncAll*` does not opt into the reconciliation).
 * What it may do is give a resource its FIRST baseline, which is pure gain: a
 * product whose first change event would otherwise only establish one — the
 * merchant's first admin edit after the deploy doing nothing — is provable from
 * that first edit on. `skipDuplicates` is the create-only rule, enforced by the
 * unique key rather than by a read.
 *
 * `translatableContent` only lists keys that HAVE a primary value, so a digest
 * here is a filled field. Best-effort: a failed seed is a later first baseline.
 */
export async function seedPrimaryDigestBaselines(
  shop: string,
  resourceType: string,
  resources: ReadonlyArray<{ resourceId: string; content: ReadonlyArray<{ key: string; digest?: string | null }> }>,
): Promise<number> {
  const data = resources.flatMap((resource) => {
    const digests: Record<string, string> = {};
    for (const entry of resource.content) {
      if (MANAGED_KEYS_FOR_BASELINE.has(entry.key) && entry.digest) digests[entry.key] = entry.digest;
    }
    return Object.keys(digests).length > 0
      ? [{ shop, resourceId: resource.resourceId, resourceType, digests }]
      : [];
  });
  if (data.length === 0) return 0;
  try {
    const { db } = await import("../../db.server");
    const { count } = await db.primaryDigestBaseline.createMany({ data, skipDuplicates: true });
    return count;
  } catch (error: unknown) {
    logger.warn("[StaleTranslations] Could not seed primary digest baselines", {
      context: "StaleTranslations",
      shop,
      resourceType,
      error: error instanceof Error ? error.message : String(error),
    });
    return 0;
  }
}

/**
 * Resources per shop and UTC day whose auto-translation may rest on the PRIMARY
 * baseline alone — the brake on the gate's second entrance (see the call site).
 *
 * Sized so no realistic day of editing reaches it (a merchant rewriting a
 * hundred items in the Shopify admin in one day is already an import), while an
 * import rewriting a 5000-product catalogue is stopped at 2% of it. Resources,
 * not entries: one resource is one detached run with one AI request per locale,
 * which is the unit the merchant's key pays for.
 */
/**
 * The cap is the MERCHANT's (`AISettings.autoTranslateDailyLimit`, read through
 * `policy.autoTranslateDailyLimit`) and optional: with none set, first
 * translations are not braked at all. It was a fixed 100 until the owner
 * decided the number is not ours to impose. Refused work goes on the retry
 * list (translation-retry.server.ts) rather than waiting for the resource's
 * next change event.
 */

function utcDay(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Take one unit of today's budget. ATOMIC — a conditional increment, so a
 * burst of webhooks from one import cannot all read "99 used" and pass.
 * FAILS CLOSED: a database error answers "no", because refusing costs a
 * deferred translation and granting blindly is the expensive direction.
 */
export async function reserveFirstFillBudget(
  shop: string,
  resourceId: string,
  dbClient: typeof import("../../db.server").db | null,
  cap: number,
): Promise<"granted" | "spent" | "error"> {
  try {
    const db = dbClient ?? (await import("../../db.server")).db;
    const day = utcDay();
    // INSERT … ON CONFLICT DO NOTHING: the first webhooks of a day arrive
    // together, and an upsert racing its own create would throw a unique
    // violation — which this function answers with a refusal.
    await db.autoTranslateFillBudget.createMany({ data: [{ shop, day }], skipDuplicates: true });
    const { count } = await db.autoTranslateFillBudget.updateMany({
      where: { shop, day, used: { lt: cap } },
      data: { used: { increment: 1 } },
    });
    return count === 1 ? "granted" : "spent";
  } catch (error: unknown) {
    // Fails CLOSED — but it is not the daily limit, and must not be reported
    // as one: telling the merchant "100 reached" over a DB blink is a false
    // statement about their shop. The keys are held either way.
    logger.warn("[StaleTranslations] Could not reserve the daily first-translation budget — refusing", {
      context: "StaleTranslations",
      shop,
      resourceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return "error";
  }
}

/**
 * Is today's budget already SPENT? A cheap read asked before anything costs a
 * Shopify call: during exactly the mass edit the brake exists for, every
 * further webhook would otherwise still pay the existence query, the claim and
 * its revert before learning it is refused — burning the shop's API bucket on
 * work that cannot happen. `false` on any doubt (no row, a failed read): the
 * reservation afterwards is the authority and fails closed on its own.
 */
export async function firstFillBudgetSpent(
  shop: string,
  dbClient: typeof import("../../db.server").db | null,
  cap: number,
): Promise<boolean> {
  try {
    const db = dbClient ?? (await import("../../db.server")).db;
    const row = await db.autoTranslateFillBudget.findUnique({
      where: { shop_day: { shop, day: utcDay() } },
      select: { used: true },
    });
    return (row?.used ?? 0) >= cap;
  } catch {
    return false;
  }
}

/**
 * Make a refusal VISIBLE. One Task row per shop and day (a deterministic id, so
 * a burst of refusals updates it instead of flooding the Tasks tab), whose error
 * is a CODE (`auto_translate_daily_limit:<refused>:<cap>`) that `taskErrorText`
 * renders in the merchant's language — the refusal happens in a webhook with no
 * locale. A brake a merchant cannot see is work swallowed; this one says how
 * much, why, and that it is deferred.
 */
export async function reportFirstFillRefused(
  shop: string,
  resourceId: string,
  dbClient: typeof import("../../db.server").db | null,
  cap: number,
): Promise<void> {
  logger.warn("[StaleTranslations] Daily first-translation budget spent — this resource is deferred", {
    context: "StaleTranslations",
    shop,
    resourceId,
    cap,
  });
  try {
    const db = dbClient ?? (await import("../../db.server")).db;
    const { getTaskExpirationDate } = await import("../../config/constants");
    const day = utcDay();
    // RESOURCES, not events: a held product is refused again on every later
    // webhook that day (a price edit is enough) and a held page on every
    // sweep, so counting calls would overstate what is waiting. `push` is an
    // atomic array append; a duplicate from a race is removed by the Set.
    //
    // ONE statement, and the array never travels: reading it back to check
    // membership made a 5000-product import cost O(N²) bytes on one hot row.
    // The append is conditional on the id being absent, and only the COUNT is
    // returned. COALESCE because the column is nullable on a table created by
    // the first cut of this migration.
    const rows = await db.$queryRaw<Array<{ refused: number }>>`
      UPDATE "AutoTranslateFillBudget"
      SET "refusedIds" = CASE
        WHEN ${resourceId} = ANY(COALESCE("refusedIds", ARRAY[]::TEXT[])) THEN "refusedIds"
        ELSE array_append(COALESCE("refusedIds", ARRAY[]::TEXT[]), ${resourceId})
      END
      WHERE "shop" = ${shop} AND "day" = ${day}
      RETURNING cardinality("refusedIds")::int AS "refused"`;
    const refused = Math.max(1, Number(rows[0]?.refused ?? 1));
    const error = `auto_translate_daily_limit:${refused}:${cap}`;
    const now = new Date();
    await db.task.upsert({
      where: { id: firstFillLimitTaskId(shop, day) },
      create: {
        id: firstFillLimitTaskId(shop, day),
        shop,
        type: "translation",
        status: "completed_with_errors",
        fieldType: "autoTranslateExternalChange",
        progress: 100,
        total: refused,
        processed: 0,
        error,
        completedAt: now,
        expiresAt: getTaskExpirationDate(),
      },
      update: { error, total: refused, completedAt: now },
    });
  } catch (error: unknown) {
    logger.warn("[StaleTranslations] Could not record the first-translation refusal", {
      context: "StaleTranslations",
      shop,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** The one Task row per shop and day that reports refused first translations. */
export function firstFillLimitTaskId(shop: string, day: string = utcDay()): string {
  return `autofill-limit-${day}-${shop}`;
}

/**
 * Detect and repair stale foreign translations for ONE resource.
 *
 * BEST-EFFORT by contract: the sync it hangs off has already written the
 * cache, so every failure here is logged and swallowed. A stale row left
 * behind is the pre-existing behaviour; a thrown error would turn a working
 * webhook into a retry loop.
 */
export async function reconcileStaleTranslations(params: ReconcileParams): Promise<ReconcileResult> {
  const { shop, resourceId, primaryContent } = params;
  // The PRIMARY baseline is read FIRST — before this function decides anything
  // and before it writes the next one — the same order that
  // `loadPreviousTranslationDigests` exists for. Only a content surface keeps
  // one: a value surface (`translateAs`) names keys the baseline never records.
  //
  // The client is resolved ONCE, before the detached run is spawned, and used
  // for the read, the claim and the write: a dynamic import racing that run's
  // own imports is not a place to find out which client answered.
  const keepsBaseline = !params.translateAs || !!params.featuredAlt || !!params.valueBaseline;
  const baselineId = params.featuredAlt ? featuredAltBaselineId(resourceId) : resourceId;
  const baselineDb = keepsBaseline
    ? await import("../../db.server").then((module) => module.db).catch(() => null)
    : null;
  const primaryBaseline: Record<string, string> | null = !keepsBaseline
    ? null
    : (params.previousPrimaryDigests ??
      (await loadPrimaryDigestBaseline(shop, baselineId, baselineDb ?? undefined)));
  const baseline: BaselineState = {
    original: primaryBaseline,
    stored: primaryBaseline,
    held: new Set<string>(),
    skipWrite: false,
    db: baselineDb,
    id: baselineId,
    ...(params.featuredAlt ? { managedKeys: FEATURED_ALT_KEYS } : params.valueBaseline ? { managedKeys: EVERY_TRANSLATION_KEY } : {}),
  };

  let outcome: ReconcileResult;
  try {
    outcome = await reconcileDetected(params, baseline);
  } catch (error: unknown) {
    logger.warn("[StaleTranslations] Reconciliation failed — stale rows kept", {
      context: "StaleTranslations",
      shop,
      resourceId,
      error: error instanceof Error ? error.message : String(error),
    });
    // The baseline is NOT advanced on this path: whatever failed (the policy
    // read, the repair itself) may have been the only chance to act on this
    // move, and keeping the old digest keeps the evidence for the next look.
    // A claim this run already WON has advanced the row, so it is taken back
    // by compare-and-swap (the retry list only fills EMPTY locales, so a
    // refresh lost here would never be proven again).
    if (baseline.claimed) await settleLostClaim(params, baseline, primaryContent);
    return NOTHING;
  }

  // A managed stand-down settles NOTHING: the repair touched nothing, so no
  // key may count as seen — every key reverts to the baseline it had before
  // any claim of this run (the held keys' rule), or the move is no longer
  // provable the night the budget is back.
  if (outcome.managedStandDown) {
    for (const key of Object.keys(primaryContent)) baseline.held.add(key);
    baseline.rollback = true;
  }

  // AFTER the decision, on every path that reached one — including "nothing
  // stale" and "the switch is off": the baseline records what we SAW, and a
  // change seen while the switch was off must not be replayed as fresh
  // evidence the day it is switched on (a price edit would then translate a
  // text edited months ago). Skipped where the decision said so (the
  // merchant's own save is in flight; another run claimed this move), and a
  // failed read (`null`) writes nothing, for the same reason as the catch.
  // `skipWrite` can coexist with a claim WE won (a featured alt claims its
  // refreshes after a brake refused the fills): the claim advanced the row, so
  // the write must still run — through the compare-and-swap, which puts held
  // keys back and can never overwrite another event's newer claim.
  if (baseline.original !== null && (!baseline.skipWrite || baseline.claimed)) {
    await persistPrimaryDigestBaseline(
      params.shop,
      baseline.id,
      params.featuredAlt ? featuredAltBaselineType(params.resourceType) : params.resourceType,
      baseline,
      primaryContent,
    );
  }
  return outcome;
}

/** Call a target's `onUndelivered` hook; a throw never escapes. */
async function notifyUndelivered(
  target: RepairTarget,
  entries: readonly StaleTranslation[],
  reason: UndeliveredReason,
): Promise<void> {
  if (!target.onUndelivered || entries.length === 0) return;
  try {
    await target.onUndelivered(entries, reason);
  } catch (error: unknown) {
    logger.warn("[StaleTranslations] onUndelivered hook failed", {
      context: "StaleTranslations",
      shop: target.shop,
      resourceId: target.resourceId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * THE ONE RULE for every path that puts FILLS on the retry list: a resource with a
 * digest-proven REFRESH still open (`digestProof`) must not have its fills
 * enqueued. Its proof lives only in a baseline that is HELD or handed back, and
 * `retryAutoTranslation` advances the alt baseline - which would use the refresh's
 * proof up. The held / handed-back baseline proves both again at the next event
 * (or sweep), and the freshly filled languages then hold the new text.
 */
function openRefreshIds(entries: readonly StaleTranslation[], defaultId: string): Set<string> {
  return new Set(entries.filter((entry) => entry.digestProof).map((entry) => entry.resourceId ?? defaultId));
}
function withoutOpenRefresh(
  entries: readonly StaleTranslation[],
  open: ReadonlySet<string>,
  defaultId: string,
): StaleTranslation[] {
  return entries.filter((entry) => !entry.digestProof && !open.has(entry.resourceId ?? defaultId));
}

/** Plan the delayed re-check of the object a repair target belongs to (a product, a collection or an article; nothing else has a sync path to re-run). */
function scheduleRecheckForTarget(target: RepairTarget): void {
  const kind = recheckKindOfResourceType(target.resourceType);
  if (kind) scheduleExternalRecheck({ shop: target.shop, kind, id: target.resourceId });
}

/** Take a claim this run won back (every key held, conditional on what the
 *  claim wrote). Best-effort, never throws. */
async function settleLostClaim(
  params: ReconcileParams,
  baseline: BaselineState,
  primaryContent: Readonly<Record<string, PrimaryContentEntry>>,
): Promise<void> {
  try {
    for (const key of Object.keys(primaryContent)) baseline.held.add(key);
    baseline.rollback = true;
    await persistPrimaryDigestBaseline(
      params.shop,
      baseline.id,
      params.featuredAlt ? featuredAltBaselineType(params.resourceType) : params.resourceType,
      baseline,
      primaryContent,
    );
  } catch {
    // The claim stays advanced; the next event costs at most one repeated proof.
  }
}

/**
 * What one reconciliation knows about its resource's PRIMARY baseline:
 * `original` as read before anything happened, `stored` as the row holds it
 * NOW (it moves when `claimPrimaryBaseline` wins), the keys the brake HELD,
 * and whether the final write must stand down.
 */
interface BaselineState {
  original: Record<string, string> | null;
  stored: Record<string, string> | null;
  held: Set<string>;
  skipWrite: boolean;
  /** The run stood down on a managed refusal: whatever a claim advanced is
   *  taken back, conditionally (see `persistPrimaryDigestBaseline`). */
  rollback?: boolean;
  /** This run WON a compare-and-swap claim on the row (`stored` is what it wrote). */
  claimed?: boolean;
  db: typeof import("../../db.server").db | null;
  /** The `PrimaryDigestBaseline` row id: the resource itself, or the featured
   *  alt's own row. */
  id: string;
  /** The keys the row records; absent = the content-field vocabulary. */
  managedKeys?: ReadonlySet<string>;
  /** A cleared featured alt with a language nobody could read: the baseline must NOT advance to the empty digest (that language is not cleaned yet). */
  noClearAdvance?: boolean;
}

async function reconcileDetected(params: ReconcileParams, baseline: BaselineState): Promise<ReconcileResult> {
  const { shop, resourceId, resourceType, translations, primaryContent } = params;
  const surface = params.featuredAlt;
  const managedKeys = baseline.managedKeys;
  const primaryBaseline = baseline.original;
  const held = baseline.held;
  // A featured alt has no translation-row digest to compare: the mirror rows
  // sit on the parent under `image_alt_text`, and the background syncs rewrite
  // them. Its proof of "the source moved since OUR last look" is the baseline
  // row alone, applied to every locale (Shopify's own `outdated` flag then says
  // which translations are really old); rule one holds — no baseline digest,
  // no evidence.
  const previousDigests: Readonly<Record<string, string | null | undefined>> = params.valueBaseline
    ? valueSurfacePreviousDigests(primaryBaseline, [
        ...translations.map((row) => row.locale),
        ...(params.foreignLocales ?? []),
      ])
    : surface
    ? Object.fromEntries(
        [...new Set([...translations.map((row) => row.locale), ...(params.foreignLocales ?? [])])].map((locale) => [
          digestBaselineKey(locale, "alt"),
          primaryBaseline?.alt ?? null,
        ]),
      )
    : params.previousDigests;
  // The IMAGE is what Shopify addresses; the entries (and everything keyed by
  // them) name it, while the retry row, lock and Task stay on the parent.
  const entryRef = surface ? { resourceId: surface.imageId, resourceType: "MediaImage" } : null;
  const addressed = (list: StaleTranslation[]): StaleTranslation[] =>
    entryRef ? list.map((entry) => ({ ...entry, resourceId: entryRef.resourceId, resourceType: entryRef.resourceType })) : list;
  const retryId = surface ? featuredAltBaselineId(resourceId) : resourceId;
  // A featured alt and a value surface have no retry list for REFRESHES: every
  // proven move is CLAIMED, so an undelivered refresh can hand it back.
  const claimsEveryMove = !!surface || !!params.valueBaseline;
  // Keys the caller refuses to hand to the AI: marked, so the classifier files
  // them under `declined` (never translated, removed only on the merchant's
  // stored answer).
  const declineKeys = (list: StaleTranslation[]): StaleTranslation[] =>
    params.declinedKeys?.size
      ? list.map((entry) => (params.declinedKeys!.has(entry.key) ? { ...entry, retranslatable: false } : entry))
      : list;
  {
    // Same guard the sync's own translation rewrite uses: right after this app
    // wrote translations for the resource, Shopify's read-back is not reliably
    // consistent yet, and acting on it could delete what the merchant just
    // saved. A genuinely stale row is caught by the next change event.
    if (isTranslationRecentlySaved(surface ? featuredAltLockId(resourceId) : resourceId)) {
      // …and the primary baseline stays where it was. A save of ours for this
      // resource is in flight; advancing the baseline here would swallow an
      // admin edit made in the same window for good, while leaving it costs at
      // most one look that finds the locales already filled by that save.
      baseline.skipWrite = true;
      // Stood down: an outside edit made inside this window is not proven and
      // no further event comes, so the object is looked at once more after it
      // (external-recheck.server.ts). Only objects a sync path can re-run; the
      // webhook-less types and the value surfaces have the nightly sweep.
      if (!params.valueBaseline && (!params.translateAs || surface)) {
        const kind = recheckKindOfResourceType(resourceType);
        if (kind) scheduleExternalRecheck({ shop, kind, id: resourceId });
      }
      return NOTHING;
    }

    const featuredCleared = !!surface && !!primaryContent.alt && !primaryContent.alt.value.trim();
    const featuredUnread = new Set(params.unreadLocales ?? []);
    const featuredFailedMarkets = new Set(params.failedMarketIds ?? []);
    if (featuredCleared && params.unreadLocales?.length) baseline.noClearAdvance = true;

    // Detection runs FIRST and without the fill, because it is pure and the
    // policy read is a database round trip: a resource where nothing moved —
    // which is nearly every webhook, a price edit included (a price moves no
    // text digest) — must not pay for one. The fill can only ADD locales to
    // keys one of the two entrances proved, so if neither found anything there
    // is nothing to do with it either.
    let stale = declineKeys(addressed(
      findStaleTranslations(translations, primaryContent, previousDigests, managedKeys ? { managedKeys } : {}),
    ));
    // `handle` counts here too: with the merchant's handle opt-in a changed
    // primary handle made in the Shopify admin FILLS the languages that have no
    // translated handle yet, exactly like the same change made in this app
    // (owner's decision, 2026-09). A handle-only move therefore pays the policy
    // read — it is a rare event (a URL change), and without the opt-in the
    // second pass below simply yields nothing for it.
    // A BLOG's handle is never re-translated (its articles' URLs cannot be
    // redirected with it — the resolver refuses it), so its move must not pay
    // the policy read, the existence query, the claim and a budget unit only to
    // be refused at the very end.
    const movedByBaseline = primaryBaseline
      ? primaryBaselineMovedKeys(primaryContent, primaryBaseline, managedKeys).filter(
          (key) => key !== "handle" || resourceType !== "Blog",
        )
      : [];
    if (stale.length === 0 && movedByBaseline.length === 0) return NOTHING;

    let policy = await loadTranslationChangePolicy(shop);
    // A featured alt CLEARED outside (MEASURED 2026-11-30: listed with
    // `value: ""` and the digest of the empty string; owner decision 2026-11-30)
    // is removed exactly as the same clearing saved in the app: with
    // auto-translate on, or with it off where the merchant's stored deletion
    // answer is on - never otherwise. With auto-translate off the two stored
    // answers (`purgeOnPrimaryChange`, `purgeUnreconciledSurfaces`) are the same
    // column, so the line below only makes that explicit. Only the cleared case:
    // a changed, non-empty text keeps the policy as it was.
    if (featuredCleared) {
      // A failed policy read must not decide a removal: nothing is claimed,
      // removed or recorded (the move stays provable).
      const { DEFAULT_POLICY } = await import("./translation-change-policy.server");
      if (policy === DEFAULT_POLICY) {
        baseline.skipWrite = true;
        return NOTHING;
      }
      // A language nobody could read loses nothing now (and keeps the baseline, see above).
      if (params.unreadLocales?.length) {
        const unreadSet = new Set(params.unreadLocales);
        stale = stale.filter((entry) => !unreadSet.has(entry.locale));
      }
    }
    if (surface && primaryContent.alt && !primaryContent.alt.value.trim() && !policy.autoTranslateExternalChanges) {
      policy = { ...policy, purgeOnPrimaryChange: policy.purgeUnreconciledSurfaces };
    }
    if (!policy.purgeOnPrimaryChange && !policy.autoTranslateExternalChanges) return NOTHING;
    const handlesMayFill = policy.autoTranslateHandles && resourceType !== "Blog";

    // Now that the switch is known: translate the proven keys into the locales
    // that hold nothing yet as well. Same input, same gate — the second call is
    // pure and in-memory, and re-running it is what keeps the cheap exit above.
    // The PRIMARY baseline rides along here and only here: all its entrance can
    // produce is a fill, and a fill only exists under auto-translate.
    if (policy.autoTranslateExternalChanges && params.foreignLocales?.length) {
      stale = declineKeys(addressed(findStaleTranslations(translations, primaryContent, previousDigests, {
        ...(managedKeys ? { managedKeys } : {}),
        fillLocales: params.foreignLocales,
        anyKey: !!params.translateAs,
        // An image alt is never flagged `outdated` by Shopify (MEASURED 2026-11-30):
        // the digest move is the proof (owner decision), guarded by the value
        // re-check right before the write. Only here, under auto-translate: with
        // it off the pass above stays as it was (only what Shopify flags).
        ...(surface ? { digestProof: true } : {}),
        // The SAME option the repair partitions with: without it a handle
        // fill is never emitted, and a changed primary handle made in the
        // Shopify admin left every untranslated language on the primary slug.
        // The rails are the resolver's, shared with the in-app save (Shopify is
        // asked before an absent mirror row is read as a fill; a slug whose
        // path already carries a redirect is discarded; a blog is refused).
        translateHandles: handlesMayFill,
        ...(primaryBaseline ? { previousPrimaryDigests: primaryBaseline } : {}),
      })));
      if (params.unreadLocales?.length) {
        const unread = new Set(params.unreadLocales);
        const unreadFills = stale.filter((entry) => entry.filled && !entry.baselineFill && unread.has(entry.locale));
        if (unreadFills.length > 0) {
          stale = stale.filter((entry) => !unreadFills.includes(entry));
          // Deferred, not dropped: a locale that never held a translation has
          // no row digest to prove this move with later, and the baseline is
          // about to advance past it — so without this it would stay empty
          // until the text changes again. The retry RE-READS Shopify and only
          // fills a locale that really holds nothing, which is exactly the
          // question this read could not answer. Handles never go on the list
          // (a kept handle is deliberate; the retry does not translate them).
          const owed = unreadFills.filter((entry) => entry.key !== "handle");
          if (owed.length > 0) {
            await enqueueTranslationRetry(
              {
                shop,
                resourceId: retryId,
                resourceType,
                contentKind: params.contentKind,
                ...(params.resourceTitle ? { resourceTitle: params.resourceTitle } : {}),
                pairs: owed.map((entry) => ({ key: entry.key, locale: entry.locale })),
                reason: "failed",
              },
              baseline.db,
            );
          }
        }
      }
    }

    // THE BRAKE. The second entrance can reach resources that never had a
    // translation, so ONE external mass edit (an import rewriting every title)
    // could translate a whole catalogue into every language on the merchant's
    // key — before it, that was bounded by what was already translated. A
    // resource whose repair rests on that entrance spends one unit of a per-shop
    // daily budget; past it, those entries are dropped, their keys' baseline is
    // HELD (so the move is still provable next time) and the refusal is written
    // to a Task row the merchant can read. Everything the first entrance found
    // is untouched by it: that work existed before this entrance did.
    //
    // Two checks run BEFORE the budget, so it is never spent on nothing:
    //
    //  - SHOPIFY is asked whether those locales really hold nothing. The rows
    //    the caller handed in are not proof of absence: a sync whose read of
    //    one locale failed (a throttle, a GraphQL error) logs it and carries on
    //    with that locale simply MISSING, and filling it would overwrite a
    //    translation that exists — a hand-written one included. A read that
    //    fails here drops the entries and HOLDS their keys (no evidence either
    //    way ⇒ no action, and the move stays provable).
    //  - The move is CLAIMED on the baseline row with a compare-and-swap. One
    //    admin save fires several `products/update` webhooks within a second;
    //    each reads the old baseline, and without the claim each would prove
    //    the same move, spend a budget unit and queue a duplicate run that
    //    translates every locale twice. The loser drops its fill and leaves the
    //    baseline to the winner.
    // No limit set ⇒ no brake at all: the number is the merchant's to choose.
    const dailyLimit = policy.autoTranslateDailyLimit;
    /** Refused fills go on the retry list — deferred, never swallowed. */
    const deferToRetryList = (refused: readonly StaleTranslation[]) =>
      enqueueTranslationRetry(
        {
          shop,
          resourceId: retryId,
          resourceType,
          contentKind: params.contentKind,
          ...(params.resourceTitle ? { resourceTitle: params.resourceTitle } : {}),
          // Never handles: the retry does not translate them (a kept handle is
          // deliberate), so the row would only be settled as a no-op — the
          // held baseline brings the move back at the next change event.
          pairs: refused.filter((entry) => entry.key !== "handle").map((entry) => ({ key: entry.key, locale: entry.locale })),
          reason: "limit",
        },
        baseline.db,
      );
    if (
      dailyLimit !== null &&
      stale.some((entry) => entry.baselineFill) &&
      (await firstFillBudgetSpent(shop, baseline.db, dailyLimit))
    ) {
      // Spent before we even asked: refuse, report, and pay no Shopify call.
      // The row is left exactly as it is rather than written with HELD keys:
      // this event never claimed anything, and a write here (holding the fill
      // keys, advancing the rest) could land over another webhook's won claim
      // and revert it — that one then being proven again. Untouched, the move
      // stays provable all the same.
      baseline.skipWrite = true;
      if (surface && stale.some((entry) => entry.digestProof)) {
        // A refresh is open next to the refused fills: the untouched baseline
        // proves BOTH again later; a retry row would advance it past the refresh.
        stale = [];
        await reportFirstFillRefused(shop, retryId, baseline.db, dailyLimit);
        return NOTHING;
      }
      await deferToRetryList(stale.filter((entry) => entry.baselineFill));
      stale = stale.filter((entry) => !entry.baselineFill);
      await reportFirstFillRefused(shop, retryId, baseline.db, dailyLimit);
    }
    // MANAGED AI is asked before the brake spends anything. Everything below
    // is irreversible for this move — a unit of the daily limit, the claim that
    // advances the primary baseline — while the repair's own managed gate only
    // runs after it, and its stand-down deletes nothing but also translates
    // nothing: the unit was gone, the baseline had moved past the change, and a
    // locale that never held a translation lost its only evidence for good.
    // So a refusal is handled exactly like "the limit is already spent": the
    // baseline row is left UNTOUCHED (no claim was made, and writing held keys
    // could revert another webhook's won claim), the fills go on the retry list
    // as "limit" work (they never spent their unit, so the retry does) with
    // their attempt count left alone, and the stand-down is reported once per
    // day. The first entrance's work still reaches the repair, whose own gate
    // stands it down the same way.
    // A cleared featured alt is a removal only: no AI, so no managed gate.
    if (!featuredCleared && (stale.some((entry) => entry.baselineFill) || (claimsEveryMove && stale.length > 0))) {
      const refusal = await managedRepairRefusal(shop, resourceId);
      if (refusal) {
        baseline.skipWrite = true;
        await deferManagedRefusal(
          params,
          // An open digest-proven refresh keeps the (untouched) baseline as its
          // proof: no fill of this surface goes on the retry list then.
          surface && stale.some((entry) => entry.digestProof) ? [] : stale.filter((entry) => entry.baselineFill),
          refusal,
          "limit",
          baseline.db,
        );
        stale = stale.filter((entry) => !entry.baselineFill);
        await recordManagedStandDown(params, refusal);
        // A featured alt has ONE baseline key for fills and refreshes alike:
        // no claim may follow (it would advance `alt` past the refresh that
        // this stand-down leaves undone), so the whole run stands down here.
        if (stale.length === 0 || claimsEveryMove) {
          return { removed: 0, retranslating: 0, startFailed: true, managedStandDown: refusal };
        }
      }
    }
    // A cleared featured alt: a language nobody could read loses nothing (the
    // recomputed fill above may have re-added its entry).
    if (featuredCleared && params.unreadLocales?.length) {
      const unreadNow = new Set(params.unreadLocales);
      stale = stale.filter((entry) => !unreadNow.has(entry.locale));
    }
    const refreshesKey = (key: string) => stale.some((entry) => !entry.baselineFill && entry.key === key);
    if (stale.some((entry) => entry.baselineFill)) {
      const fills = stale.filter((entry) => entry.baselineFill);
      const present = await translatedOnShopify(
        gatewayFor(params.client, shop),
        surface ? surface.imageId : resourceId,
        [...new Set(fills.map((entry) => entry.locale))],
      );
      if (present === null) {
        // Held only where no refresh of the same key goes ahead: the hold
        // reverts the key's baseline, and a refresh that DID run would be
        // proven again.
        for (const entry of fills) if (!refreshesKey(entry.key)) held.add(entry.key);
        stale = stale.filter((entry) => !entry.baselineFill);
      } else {
        stale = stale.filter(
          (entry) => !entry.baselineFill || !present.has(`${entry.locale}${IN_FLIGHT_SEP}${entry.key}`),
        );
      }
    }
    // A featured alt claims on EVERY proven move, first entrance included: its
    // row is the only evidence it has, and two overlapping webhooks of one
    // admin save would otherwise both refresh/fill the same locales. The loser
    // drops everything (the winner's run is translating the same keys).
    // Never after a brake already refused something (`skipWrite`): the row is
    // deliberately left untouched then, and a claim would advance it.
    // A featured alt is the exception: its one key's refreshes (and the fills
    // of the retry list's own) are claimed even after the limit refused some
    // fill, so two overlapping webhooks cannot both refresh. A claim is a CAS
    // and cannot revert another event's; the refused fills are on the retry list.
    if (claimsEveryMove ? stale.length > 0 : !baseline.skipWrite && stale.some((entry) => entry.baselineFill)) {
      const won = await claimPrimaryBaseline(shop, resourceId, primaryContent, baseline);
      if (!won) {
        stale = claimsEveryMove ? [] : stale.filter((entry) => !entry.baselineFill);
      } else if (stale.some((entry) => entry.baselineFill)) {
        const granted =
          dailyLimit === null ? "granted" : await reserveFirstFillBudget(shop, retryId, baseline.db, dailyLimit);
        if (granted !== "granted" && surface && stale.some((entry) => entry.digestProof)) {
          // The claim advanced the row past an OPEN refresh: take it back whole
          // and enqueue nothing - the restored baseline proves refresh and fills
          // again at the next event (a retry row would use the proof up).
          if (granted === "spent" && dailyLimit !== null) {
            await reportFirstFillRefused(shop, retryId, baseline.db, dailyLimit);
          }
          await settleLostClaim(params, baseline, primaryContent);
          return NOTHING;
        }
        if (granted !== "granted") {
          // The claim already advanced the row; the final write puts the held
          // keys back to their ORIGINAL digests.
          for (const entry of stale) if (entry.baselineFill && !refreshesKey(entry.key)) held.add(entry.key);
          if (granted === "spent") await deferToRetryList(stale.filter((entry) => entry.baselineFill));
          stale = stale.filter((entry) => !entry.baselineFill);
          if (granted === "spent" && dailyLimit !== null) {
            await reportFirstFillRefused(shop, retryId, baseline.db, dailyLimit);
          }
        }
      }
    }
    if (stale.length === 0) return NOTHING;

    logger.info("[StaleTranslations] Primary text changed outside the editor — reconciling", {
      context: "StaleTranslations",
      shop,
      resourceId,
      resourceType,
      stale: stale.length,
      purge: policy.purgeOnPrimaryChange,
      autoTranslate: policy.autoTranslateExternalChanges,
    });

    // The DETACHED run reports what it could not deliver (`onUndelivered`), so
    // a claim we won can be handed back for a surface that has no retry for
    // refreshes. Settled against what the claim wrote.
    const repairParams: ReconcileParams =
      claimsEveryMove && baseline.claimed && baseline.original !== null
        ? {
            ...params,
            // A featured alt's refreshes live on its baseline row alone: hand
            // the claim back when anything non-fill went undelivered.
            onUndelivered: async (entries, reason) => {
              // A managed stand-down settles nothing, fills included. A VALUE
              // surface is not on the retry list either, so for it a failed
              // FILL hands the claim back too: the next night then proves the
              // move again and fills only the languages that are still empty
              // (the delivered ones hold a value by then).
              if (!params.valueBaseline && reason !== "managedRefusal" && entries.every((entry) => entry.filled)) return;
              await rollbackBaselineClaim({
                shop,
                baselineId: baseline.id,
                previous: baseline.original ?? {},
                claimed: baseline.stored ?? {},
                db: baseline.db,
              });
            },
          }
        : params;

    // The overrides of a language go only where this run really treats it. A
    // fill passed the presence check above; a digest-proven REFRESH is asked of
    // Shopify HERE (the same value + source-digest check the run repeats before
    // each write): a translation that changed meanwhile, or a source that moved
    // again, is no refresh owed - and an unanswered check holds the language.
    const provenLocales = new Set<string>();
    if (surface && policy.autoTranslateExternalChanges && !featuredCleared) {
      for (const entry of stale) if (entry.filled) provenLocales.add(entry.locale);
      const proofEntries = stale.filter((entry) => entry.digestProof && !entry.filled);
      const gateway = gatewayFor(params.client, shop);
      // Only a language that really holds a candidate override costs a Shopify read.
      const candidateLocales = new Set(
        translations
          .filter(
            (row) =>
              (row.marketId ?? "") !== "" &&
              !!row.value?.trim() &&
              !featuredFailedMarkets.has(row.marketId ?? "") &&
              !featuredUnread.has(row.locale),
          )
          .map((row) => row.locale),
      );
      for (const locale of new Set(proofEntries.map((entry) => entry.locale))) {
        if (!candidateLocales.has(locale)) continue;
        const states = await localeStatesOnShopify(gateway, [surface.imageId], locale, "alt");
        const state = states?.get(surface.imageId);
        if (!state) continue;
        if (proofEntries.filter((e) => e.locale === locale).some((e) => digestProofRefreshOwed(e, state))) {
          provenLocales.add(locale);
        }
      }
    }
    return await repairStaleTranslations(await withHandleResolver(repairParams, policy), stale, policy, {
      keys: [...new Set(stale.map((entry) => entry.key))],
      // Every locale this shop could hold an override in: the rows the sync
      // fetched (all layers, so a market-only locale is in there) plus the
      // published ones the caller named, which is what the fill translates into.
      locales: [
        ...new Set([
          ...translations.map((row) => row.locale),
          ...(params.foreignLocales ?? []),
        ]),
      ].filter((locale) => !(surface && featuredUnread.has(locale))),
      // A featured alt: ONLY overrides this sync READ with a text, in a market
      // whose read succeeded and a language that was read (a mirror row of a
      // failed read proves nothing). A cleared alt takes every such override; a
      // refresh keeps the ones Shopify says are current (`outdated: false`).
      // A PROVEN digest move (owner decision 2026-11-30) also takes the
      // overrides of the languages this run treats (`provenLocales`): Shopify
      // never flags an alt `outdated`, so waiting for the flag left the override
      // of the old text live for good. Only with auto-translate on.
      ...(surface
        ? {
            onlyOverrides: new Set(
              translations
                .filter(
                  (row) =>
                    (row.marketId ?? "") !== "" &&
                    !!row.value?.trim() &&
                    !featuredFailedMarkets.has(row.marketId ?? "") &&
                    !featuredUnread.has(row.locale) &&
                    (featuredCleared || row.outdated === true || provenLocales.has(row.locale)),
                )
                .map((row) => marketOverrideKey(surface.imageId, row.marketId ?? "", row.locale, row.key)),
            ),
          }
        : {}),
      // A market override Shopify reports as NOT outdated was re-translated
      // against the new source after the change: it is current, and the purge
      // must walk past it. This is the only path that HAS that evidence — the
      // sync fetches every market layer with its own `outdated` flag.
      // A CLEARED featured alt has no current override: nothing was re-translated
      // against an empty source, so nothing is walked past.
      // `outdated: false` is no evidence on an ALT (never set there, MEASURED), so
      // in a language with a proven move it does not shield the override.
      currentOverrides: new Set(
        translations
          .filter(
            (row) =>
              !featuredCleared &&
              (row.marketId ?? "") !== "" &&
              row.outdated === false &&
              !(surface && provenLocales.has(row.locale)),
          )
          .map((row) => marketOverrideKey(surface ? surface.imageId : resourceId, row.marketId ?? "", row.locale, row.key)),
      ),
    });
  }
}

/**
 * Resource types whose primary text this app can edit but NO automatic event
 * re-translates: pages, articles, blogs and policies have no Shopify webhook,
 * so the only moment anything knows they changed is the save that changed them
 * (CLAUDE.md). Until `reconcileAfterPrimarySave` existed they were therefore
 * "unreconciled" in the strict sense — their translations were DELETED and
 * nothing ever refreshed them, so on a Max shop the same edit produced the new
 * text on a product and a blank field on a page.
 *
 * PRODUCT and COLLECTION are on this list too, and they were deliberately off
 * it until a merchant showed why they cannot be. The argument for excluding
 * them was that their update webhook runs the sync-side reconciliation anyway,
 * so a run started from the save would queue a duplicate behind a repair that
 * has already happened. True — but only for a resource that HAS translations.
 * The sync-side gate proves the primary text moved by comparing digests stored
 * ON TRANSLATION ROWS, so a product nobody has ever translated carries no
 * baseline, nothing can be proven about it, and the webhook's repair is not
 * "already happening": it can never happen. That is exactly the state a
 * merchant is in when they switch the feature on, which made "translate
 * automatically" do nothing at all on the content they most wanted it for.
 *
 * The duplicate the exclusion protected against is prevented by the CLAIM
 * instead: `reconcileAfterPrimarySave` marks the resource before it starts and
 * `reconcileStaleTranslations` bails wholesale on that mark, so the webhook
 * arriving seconds later stands down. The bulk editor claims the row where it
 * WRITES it rather than where it repairs it, because its flush is the last
 * thing a save does and the first row's webhook arrives long before that. A webhook that arrives after
 * the window finds the digests the repair has just written and proves nothing,
 * which is the same answer by a different route.
 */
export const IN_APP_RETRANSLATED_RESOURCE_TYPES: ReadonlySet<string> = new Set([
  "Page",
  "Article",
  "Blog",
  "ShopPolicy",
  "Product",
  "Collection",
]);

/** Separator of a `${locale}\u0000${key}` pair — the same shape
 * `digestBaselineKey` produces, so the two can be mixed in one set. */
const PAIR_SEP = "\u0000";

/**
 * The (resource, locale, key) triples Shopify actually holds a GLOBAL
 * translation for, restricted to the keys the caller changed.
 *
 * One query PER LOCALE — but over EVERY resource of the group at once
 * (`translatableResourcesByIds`, the same batched door the product sync uses),
 * because a product save moves its options, option values and metafields too
 * and one query per sub-resource per locale would be dozens of calls for a
 * single save. `translations(locale:)` still takes exactly one locale, so the
 * locales are what remains to iterate.
 *
 * `marketId` is deliberately omitted, which returns the GLOBAL layer only
 * (CLAUDE.md) — a market override is a separate deliberate value and survives.
 *
 * A locale whose query fails contributes NOTHING rather than throwing: the
 * caller unions this with the local mirror, so a failed read degrades to the
 * mirror-only reach instead of losing the whole repair. It goes through the
 * GATEWAY, not the raw admin client: this runs inside the merchant's save
 * request, and an unthrottled burst there would answer a rate limit with
 * exactly that silent degradation.
 *
 * Sequential and DEADLINED, which are one decision. `ShopifyApiGateway` drains
 * its queue with a single serial consumer whose retry sleeps block every other
 * queued call, so firing the locales concurrently changes nothing about the
 * wall clock — it only takes away the one place a budget can be checked. This
 * whole sweep sits behind a primary write that has ALREADY succeeded, so past
 * the budget the remaining locales are simply left to the mirror: a repair
 * narrowed to what this app itself wrote is the documented fallback, and a save
 * that hangs for a minute is not.
 */
const DETECTION_BUDGET_MS = 5_000;

/** `translatableResourcesByIds` caps its page at 250. The queries ask for
 *  `ids.length`, never this constant: `first` is what the Admin API prices the
 *  query at, so a single-resource save asking for 250 pays ~125× its cost and
 *  meets the throttle that much sooner — where this path degrades silently to
 *  mirror-only detection. */
const RESOURCE_BATCH = 250;

/**
 * How many bare values go into ONE `translateBatchValues` prompt. They are
 * numbered into a single request, so an unbounded group — a product with sixty
 * metafields, an option with fifty values — would build one oversized prompt
 * and get back a truncated list.
 *
 * Read from the shared constant rather than stated here: the BATCHED value path
 * has to honour the same cap, and two copies of it is how one of them came to
 * ask for 760 numbered strings in a single request.
 */
const VALUE_BATCH = TRANSLATION_BATCH.VALUE_BATCH_MAX_ITEMS;

/** `${resourceId}\u0000${locale}\u0000${key}` — one triple of the detection set. */
function tripleKey(resourceId: string, locale: string, key: string): string {
  return `${resourceId}${PAIR_SEP}${locale}${PAIR_SEP}${key}`;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function foreignTranslationTriples(
  gateway: ShopifyApiGateway,
  resourceIds: readonly string[],
  foreignLocales: readonly string[],
  wantedKeys: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<Set<string>> {
  const triples = new Set<string>();
  const deadline = Date.now() + DETECTION_BUDGET_MS;
  for (const locale of foreignLocales) {
    if (Date.now() > deadline) {
      logger.warn("[StaleTranslations] Detection budget spent — remaining locales left to the mirror", {
        context: "StaleTranslations",
        resources: resourceIds.length,
        reached: triples.size,
        skippedFrom: locale,
      });
      break;
    }
    for (const ids of chunk(resourceIds, RESOURCE_BATCH)) {
      try {
        const response = await gateway.graphql(
          `#graphql
            query staleTranslationTargets($resourceIds: [ID!]!, $locale: String!, $first: Int!) {
              translatableResourcesByIds(resourceIds: $resourceIds, first: $first) {
                edges {
                  node {
                    resourceId
                    translations(locale: $locale) {
                      key
                      locale
                      value
                    }
                  }
                }
              }
            }`,
          { variables: { resourceIds: ids, locale, first: ids.length } },
        );
        const data = (await response.json()) as {
          data?: {
            translatableResourcesByIds?: {
              edges?: Array<{
                node?: {
                  resourceId?: string;
                  translations?: Array<{ key: string; locale: string; value: string | null }> | null;
                } | null;
              }> | null;
            } | null;
          };
          errors?: Array<{ message: string }>;
        };
        if (data.errors?.length) throw new Error(data.errors[0].message);
        for (const edge of data.data?.translatableResourcesByIds?.edges ?? []) {
          const resourceId = edge?.node?.resourceId;
          if (!resourceId) continue;
          const wanted = wantedKeys.get(resourceId);
          if (!wanted) continue;
          for (const row of edge?.node?.translations ?? []) {
            if (!wanted.has(row.key)) continue;
            // A row with NO value is not a translation. Shopify answers this
            // query with one row per translatable key and `value: null` where
            // the locale has nothing — the same reason every sync in this repo
            // filters `t.value != null` before mirroring. Without it every
            // changed key in every published locale would look translated, and
            // the run would not repair anything: it would CREATE translations
            // into locales the merchant deliberately never translated,
            // unattended and on their own API key.
            if (!row.value || !row.value.trim()) continue;
            // Shopify answers with the requested locale, but trust the row's
            // own — it is what the removal and the register are addressed by.
            triples.add(tripleKey(resourceId, row.locale, row.key));
          }
        }
      } catch (error: unknown) {
        logger.warn("[StaleTranslations] Could not read translations for a locale — mirror only", {
          context: "StaleTranslations",
          locale,
          resources: ids.length,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  return triples;
}

/** Pauses before re-reading a primary value that does not yet show what the
 *  caller wrote (see `reconcileAfterPrimarySave`) — about four seconds in all. */
let READ_BACK_RETRY_DELAYS_MS: readonly number[] = [800, 1500, 2000];

/** Test seam: the pauses above, so a test of the lag case does not sleep. */
export function setReadBackRetryDelaysForTests(delays: readonly number[]): void {
  READ_BACK_RETRY_DELAYS_MS = delays;
}

/** Does the read-back show what the caller wrote? Surrounding whitespace is
 *  not a difference: a write path may trim (the menu save does), and reading a
 *  trimmed echo as "not caught up yet" would decline a translation that is
 *  exactly right. */
function sameWrittenValue(readBack: string, written: string): boolean {
  return readBack.trim() === written.trim();
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The CURRENT primary value and digest of every (resource, key) the caller
 * changed, read back from Shopify after the write.
 *
 * The digest is the load-bearing half: `translationsRegister` refuses without
 * one, and it must be the digest of the text that is there NOW — the caller's
 * own write invalidated whatever was cached. `translatableContent` omits a key
 * with no value at all - older assumption; MEASURED 2026-11-30: a cleared
 * field is usually LISTED with `value: ""` and the digest of the empty string.
 * Both shapes read as cleared below (value-based: `?.value ?? ""`).
 *
 * A resource this could not read is ABSENT from the result, and the caller
 * skips it entirely rather than treating it as "everything cleared". The
 * distinction is the `translatableContent` trap in reverse: a failed read and a
 * resource whose fields were all emptied look identical in the DATA, and only
 * one of them may lose its translations. Answering our own failed lookup with a
 * deletion is the same mistake `startFailed` exists to prevent — the next
 * change event repairs what is genuinely stale, and a translation that survived
 * one blink is visible and recoverable while a deleted one is not.
 *
 * A resource that IS in the result but has no entry for a key, or lists it with
 * an empty value, is the real cleared field.
 */
async function currentPrimaryContent(
  gateway: ShopifyApiGateway,
  resourceIds: readonly string[],
): Promise<Map<string, Record<string, PrimaryContentEntry>>> {
  const out = new Map<string, Record<string, PrimaryContentEntry>>();
  for (const ids of chunk(resourceIds, RESOURCE_BATCH)) {
    try {
      const response = await gateway.graphql(
        `#graphql
          query stalePrimaryContent($resourceIds: [ID!]!, $first: Int!) {
            translatableResourcesByIds(resourceIds: $resourceIds, first: $first) {
              edges {
                node {
                  resourceId
                  translatableContent {
                    key
                    value
                    digest
                  }
                }
              }
            }
          }`,
        { variables: { resourceIds: ids, first: ids.length } },
      );
      const data = (await response.json()) as {
        data?: {
          translatableResourcesByIds?: {
            edges?: Array<{
              node?: {
                resourceId?: string;
                translatableContent?: Array<{
                  key: string;
                  value: string | null;
                  digest: string | null;
                }> | null;
              } | null;
            }> | null;
          } | null;
        };
        errors?: Array<{ message: string }>;
      };
      if (data.errors?.length) throw new Error(data.errors[0].message);
      for (const edge of data.data?.translatableResourcesByIds?.edges ?? []) {
        const resourceId = edge?.node?.resourceId;
        if (!resourceId) continue;
        const map: Record<string, PrimaryContentEntry> = {};
        for (const item of edge?.node?.translatableContent ?? []) {
          map[item.key] = { value: item.value ?? "", digest: item.digest };
        }
        out.set(resourceId, map);
      }
    } catch (error: unknown) {
      logger.warn("[StaleTranslations] Could not read primary content — those resources are left alone", {
        context: "StaleTranslations",
        resources: ids.length,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return out;
}

/**
 * Record the alt digest of media this app has just WRITTEN, for the paths that
 * do not run `reconcileAfterPrimarySave` (a bulk budget that is spent, a purge
 * only answer): the `products/update` webhook of that very write must not prove
 * our own change a second time. Reads the digest of the text that is there now
 * and records it only where it shows what was written. Never throws.
 */
export async function recordOwnMediaAltBaselines(
  client: ShopifyGraphQLClient,
  shop: string,
  items: ReadonlyArray<{ mediaId: string; expected?: string }>,
): Promise<void> {
  try {
    const ids = [...new Set(items.map((item) => item.mediaId).filter(isMediaImageGid))];
    if (ids.length === 0) return;
    const content = await currentPrimaryContent(gatewayFor(client, shop), ids);
    const rows: Array<{ mediaId: string; digest: string }> = [];
    for (const item of items) {
      const entry = content.get(item.mediaId)?.[MEDIA_ALT_KEY];
      if (!entry?.digest) continue;
      // An EMPTY read-back counts only where exactly the empty text was written
      // (MEASURED 2026-11-30: a cleared alt is listed as "" with a digest): the
      // webhook of our own clearing must not prove it again.
      if (!entry.value.trim() && !(item.expected !== undefined && !item.expected.trim())) continue;
      if (item.expected !== undefined && !sameWrittenValue(entry.value, item.expected)) continue;
      rows.push({ mediaId: item.mediaId, digest: entry.digest });
    }
    await advanceMediaAltBaselines(shop, rows);
  } catch (error: unknown) {
    logger.warn("[StaleTranslations] Could not record the alt baseline of a written image", {
      context: "StaleTranslations",
      shop,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Record the digest of sub-resources (options, option values, metafields) this
 * app has just WRITTEN, for the paths that do not run `reconcileAfterPrimarySave`
 * (the bulk editor's group cap): the `products/update` webhook of that very
 * write must not prove our own change a second time and start the translation
 * the cap refused (external-sub-resource-sync.server.ts). Reads the text that is
 * there now. Never throws.
 */
export async function recordOwnSubResourceBaselines(
  client: ShopifyGraphQLClient,
  shop: string,
  items: ReadonlyArray<{ id: string; expected: string }>,
): Promise<void> {
  try {
    const wanted = [...new Set(items.map((item) => item.id).filter((id) => subResourceTypeOfGid(id) !== null))];
    if (wanted.length === 0) return;
    const content = await currentPrimaryContent(gatewayFor(client, shop), wanted);
    for (const id of wanted) {
      const type = subResourceTypeOfGid(id)!;
      const entry = content.get(id)?.[SUB_RESOURCE_KEY[type]];
      if (!entry?.digest) continue;
      // Only a read-back that shows what this save wrote counts (a lagging read
      // would record the OLD digest as seen). An empty text counts only where
      // exactly the empty text was written.
      const want = items.find((item) => item.id === id)?.expected;
      if (want === undefined || !sameWrittenValue(entry.value, want)) continue;
      if (!entry.value.trim() && want.trim()) continue;
      await advancePrimaryBaselineAfterSave(shop, id, type, { [SUB_RESOURCE_KEY[type]]: entry }, EVERY_TRANSLATION_KEY, true);
    }
  } catch (error: unknown) {
    logger.warn("[StaleTranslations] Could not record the baseline of a written option or metafield", {
      context: "StaleTranslations",
      shop,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * The IMAGE GID of a featured-alt repair (the in-app save path's shape: lock =
 * `featuredAltLockId(parent)`, value surface, one `alt` entry on a
 * `MediaImage`), or null for every other group.
 */
function featuredAltImageOf(
  target: Pick<RepairTarget, "resourceId" | "resourceType" | "translateAs" | "lockId">,
  changed: ReadonlyArray<{ resourceId?: string; resourceType?: string; key: string }>,
): string | null {
  if (!target.translateAs) return null;
  if (target.resourceType !== "Collection" && target.resourceType !== "Article") return null;
  if (target.lockId !== featuredAltLockId(target.resourceId)) return null;
  const entry = changed.find((item) => item.key === "alt" && !!item.resourceId && item.resourceId !== target.resourceId);
  return entry?.resourceId ?? null;
}

/**
 * Record the featured alt's CURRENT primary text as seen (best-effort), for a
 * save that changed it and did NOT go through the repair (auto-translate off,
 * the bulk editor's group cap, a failed image lookup): without it the next
 * change event would read this very save as an outside edit, and a shop that
 * switches the auto-translation on later would have it replayed as fresh
 * evidence. Reads the alt back from Shopify; a failed read writes nothing.
 */
export async function advanceFeaturedAltBaseline(params: {
  client: ShopifyGraphQLClient;
  shop: string;
  parentId: string;
  parentType: string;
  imageId: string;
  /**
   * The alt this save WROTE. An empty read-back advances the baseline to the
   * digest of the empty text ONLY where exactly "" was written (a lagging read
   * showing "" after a save of X must not); without it never to empty.
   */
  writtenAlt?: string;
}): Promise<void> {
  try {
    const gateway = gatewayFor(params.client, params.shop);
    const content = (await currentPrimaryContent(gateway, [params.imageId])).get(params.imageId);
    if (!content?.alt) return;
    const advanceCleared = params.writtenAlt !== undefined && !params.writtenAlt.trim() && !content.alt.value.trim();
    await advancePrimaryBaselineAfterSave(
      params.shop,
      featuredAltBaselineId(params.parentId),
      featuredAltBaselineType(params.parentType),
      { alt: content.alt },
      FEATURED_ALT_KEYS,
      advanceCleared,
    );
  } catch (error: unknown) {
    logger.warn("[StaleTranslations] Could not record the featured alt baseline", {
      context: "StaleTranslations",
      shop: params.shop,
      resourceId: params.parentId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * The sync-side reconciliation of a collection's / article's FEATURED-IMAGE
 * alt — the third translation shape, which the parent's own reconciliation
 * never sees (Shopify keeps key `alt` on the image's own GID).
 *
 * It is `reconcileStaleTranslations` with a surface: the detection, the brake,
 * the daily limit, the claim, the managed gate, the retry list and the repair
 * are the ones every other surface uses. What is specific lives here and in the
 * `featuredAlt` branches of that function:
 *  - the PROOF is a `PrimaryDigestBaseline` row of the alt's own
 *    (`featuredAltBaselineId`, `{ alt: digest }`), written on every look —
 *    rule one: no stored digest, no evidence, so the first look only records;
 *  - an existing translation is REFRESHED when the digest moved (Shopify never
 *    flags an image alt `outdated`, MEASURED 2026-11-30; `digestProof`, guarded
 *    by the value re-check right before the write), and locales that hold
 *    nothing are FILLED (second entrance, under the brake);
 *  - the lock is `featuredAltLockId`, shared with every save that writes this
 *    alt, and the mirror rewrites the parent's `image_alt_text` row.
 *
 * `rows` are the image's own translation rows (key `alt`, every layer) and
 * `primaryContent` its `translatableContent`; a locale whose image read failed
 * goes in `unreadLocales`, so it is never filled blind. The caller must not
 * call this when the image read as a whole failed (no rows at all is not "no
 * translations"). Never throws.
 */
export async function reconcileFeaturedAlt(params: {
  client: ShopifyGraphQLClient;
  shop: string;
  parentId: string;
  parentType: "Collection" | "Article";
  imageId: string;
  parentTitle?: string;
  rows: readonly SyncedTranslation[];
  primaryContent: Readonly<Record<string, PrimaryContentEntry>>;
  foreignLocales: readonly string[];
  unreadLocales?: readonly string[];
  /** Markets whose image read failed (their override rows prove nothing). */
  failedMarketIds?: readonly string[];
  /** Locale the alt is written in; without it nothing is translated. */
  sourceLocale?: string;
}): Promise<ReconcileResult> {
  try {
    if (!params.sourceLocale) return NOTHING;
    return await reconcileStaleTranslations({
      client: params.client,
      shop: params.shop,
      resourceId: params.parentId,
      resourceType: params.parentType,
      contentKind: params.parentType === "Article" ? "blog" : "collection",
      ...(params.parentTitle ? { resourceTitle: params.parentTitle } : {}),
      lockId: featuredAltLockId(params.parentId),
      mirror: featuredImageAltMirror(params.shop, params.parentId, params.parentType),
      translateAs: { kind: "values", context: "image alt texts", sourceLocale: params.sourceLocale },
      featuredAlt: { imageId: params.imageId },
      translations: params.rows.filter((row) => row.key === "alt"),
      primaryContent: params.primaryContent,
      previousDigests: {},
      foreignLocales: params.foreignLocales,
      ...(params.unreadLocales?.length ? { unreadLocales: params.unreadLocales } : {}),
      ...(params.failedMarketIds?.length ? { failedMarketIds: params.failedMarketIds } : {}),
    });
  } catch (error: unknown) {
    logger.warn("[StaleTranslations] Featured alt reconciliation failed — translations kept", {
      context: "StaleTranslations",
      shop: params.shop,
      resourceId: params.parentId,
      error: error instanceof Error ? error.message : String(error),
    });
    return NOTHING;
  }
}

/**
 * The in-app counterpart of `reconcileStaleTranslations`: the merchant just
 * rewrote a resource's PRIMARY text in this app, and this is the only event
 * that will ever notice for the types above.
 *
 * It does NO detection, and that is the point. The sync-side entry point must
 * prove the primary text moved — it did not author the change and Shopify's
 * `outdated` flag alone says nothing about WHEN. Here the caller performed the
 * write, and `changedKeys` is the list it computed against the baseline the
 * editor loaded from. Running the digest gate over that would only ADD a way to
 * miss: a row whose local mirror carries no digest (a DB-only write, an older
 * cache) would pass no gate, and the translation would then be neither
 * re-translated nor removed — live on the storefront, describing text that no
 * longer exists.
 *
 * AUTO-TRANSLATE ONLY, re-checked here on the policy the caller HANDS IN (never
 * a second read of its own — see `policy`). Without that switch the caller's own
 * purge loop is the repair; running this one as well would send a second
 * `translationsRemove` for rows that are already gone, which echoes nothing back
 * and logs as an unconfirmed removal. The two paths are mutually exclusive at
 * BOTH ends on purpose.
 *
 * BEST-EFFORT: the primary write has already happened, so every failure is
 * logged and swallowed. The merchant's text is saved either way.
 */
export async function reconcileAfterPrimarySave(params: RepairTarget & {
  /**
   * What this save rewrote, as (resource, key) pairs. `resourceId` /
   * `resourceType` default to the group's own, which is every content-type
   * entry; a product's OPTIONS, OPTION VALUES and METAFIELDS name their own,
   * because each is its own Shopify translatable resource — one merchant
   * action, one group, one Task row.
   *
   * The caller does NOT supply the new values or their digests: this reads them
   * back from Shopify itself, batched over the whole group. The digest has to
   * be the one of the text that is there NOW, and the caller's own write is
   * what invalidated the last one it saw.
   */
  changed: ReadonlyArray<{
    resourceId?: string;
    resourceType?: string;
    key: string;
    /** `false` = remove this one rather than re-translate it; see
     *  `StaleTranslation.retranslatable`. */
    retranslatable?: boolean;
    /**
     * What the caller just wrote, for a surface whose write does not land in
     * Shopify's translatable content SYNCHRONOUSLY.
     *
     * Theme content is written as a FILE (`themeFilesUpsert`) and re-indexed
     * afterwards, so a read-back can still answer with the previous text — and
     * with a digest that registers cleanly, which would produce an
     * echo-confirmed translation of text the merchant has just replaced, with
     * the deletion already stood down. When this is set and the read-back does
     * not match it, the entry is DECLINED: never translated, and removed only
     * if the merchant's stored deletion answer says so. Skipping it outright
     * would leave a foreign value live on a surface nothing else revisits.
     */
    expectedValue?: string;
  }>;
  /** Published foreign locales — the primary locale never holds a translation row. */
  foreignLocales: readonly string[];
  /**
   * (resource, locale, key) triples this SAVE wrote a FOREIGN value for itself
   * — left alone entirely: not re-translated, not removed.
   *
   * The merchant typed that value, in this very save, for this very key. It is
   * the same rule as `isTranslationRecentlySaved`, at the granularity the
   * situation actually has: a bulk save that changes a product's primary title
   * AND its German one has said something about German and nothing about
   * French, so aborting the whole run would leave French stale while acting on
   * German would overwrite what they just typed. `resourceId` defaults to the
   * group's own.
   */
  alreadyWritten?: ReadonlyArray<{ resourceId?: string; locale: string; key: string }>;
  /**
   * The policy the CALLER already read to decide it was skipping its own purge.
   * Passing it is not an optimisation: a second read fails OPEN to
   * "auto-translate off", which returns NOTHING — and the caller has by then
   * already stood its deletion down, so a transient DB error would leave the
   * resource with neither the purge nor the repair, on a type nothing else
   * notices. One read, one decision.
   */
  policy: TranslationChangePolicy;
  /**
   * A value surface the drift sweep also watches (`ReconcileParams.valueBaseline`):
   * this save IS the change event, so it records the text it just read back as
   * the resource's primary baseline — for the keys it wrote, per resource — and
   * an own save is never proven again as an outside edit.
   */
  valueBaseline?: boolean;
}): Promise<ReconcileResult> {
  const { shop, resourceId, resourceType, changed, foreignLocales, policy } = params;

  try {
    if (changed.length === 0 || foreignLocales.length === 0) return NOTHING;
    if (!policy.autoTranslateExternalChanges) return NOTHING;

    // The group's resources, and which keys were changed on each.
    const refs = new Map<string, TranslationRef>();
    const wantedKeys = new Map<string, Set<string>>();
    /** `${resourceId}\u0000${key}` of the entries the caller marked
     *  remove-only, so the flag survives into the stale set below. */
    const removeOnly = new Set<string>();
    /** `${resourceId}\u0000${key}` → what the caller says it wrote. */
    const expected = new Map<string, string>();
    for (const item of changed) {
      const ref = refOf(params, item as StaleTranslation);
      refs.set(ref.resourceId, ref);
      const keys = wantedKeys.get(ref.resourceId) ?? new Set<string>();
      keys.add(item.key);
      wantedKeys.set(ref.resourceId, keys);
      const id = `${ref.resourceId}${PAIR_SEP}${item.key}`;
      if (item.retranslatable === false) removeOnly.add(id);
      if (item.expectedValue !== undefined) expected.set(id, item.expectedValue);
    }
    const resourceIds = [...refs.keys()];

    const gateway = gatewayFor(params.client, shop);

    // The CURRENT primary text of everything this save changed. It is read
    // FIRST because it decides everything below: the digest a register needs is
    // the one of the text that is there NOW, and the caller's own write is what
    // invalidated the last digest it saw.
    const primaryByResource = await currentPrimaryContent(gateway, resourceIds);
    // The read-back can lag the write the caller just made — Shopify indexes
    // translatable content asynchronously for some surfaces, and an alt text
    // that was EMPTY before is the sharp case: an empty value has no
    // `translatableContent` value (MEASURED: listed as ""), so a lagging read-back says "cleared"
    // and the new alt was classified as a removal of nothing — no translation,
    // no trace. Where the caller named what it wrote, a mismatch is re-read a
    // few times, briefly, before it is treated as the decline below. Bounded,
    // because this sits behind a primary write that has already succeeded.
    if (expected.size > 0) {
      for (const delay of READ_BACK_RETRY_DELAYS_MS) {
        // Only a resource that WAS read and disagrees. One whose read failed
        // outright is absent from the map — re-asking it would put every
        // gateway retry (seconds each under throttling) inline in the save,
        // for an outcome that stays "skipped" either way.
        const lagging = resourceIds.filter((id) => primaryByResource.has(id) &&
          [...(wantedKeys.get(id) ?? [])].some((key) => {
            const want = expected.get(`${id}${PAIR_SEP}${key}`);
            return want !== undefined && !sameWrittenValue(primaryByResource.get(id)?.[key]?.value ?? "", want);
          }),
        );
        if (lagging.length === 0) break;
        await sleep(delay);
        const again = await currentPrimaryContent(gateway, lagging);
        for (const [id, content] of again) primaryByResource.set(id, content);
      }
    }

    const untouchable = new Set(
      (params.alreadyWritten ?? []).map((item) =>
        tripleKey(item.resourceId ?? resourceId, item.locale, item.key),
      ),
    );

    // Every (resource, key, locale) this save could owe a translation for — the
    // FULL cross product of what changed and the shop's published foreign
    // locales, NOT the pairs that already carry a translation.
    //
    // That is the difference between "refresh" and "translate". Asking which
    // pairs are translated already answers a question about the PAST, and a
    // shop with the auto-translation on read it as the feature being off: the
    // merchant rewrote a page, the two languages that happened to have a
    // translation got the new text, and the six that had none stayed empty
    // forever — while the same switch on a product filled nothing either.
    //
    // Existence still decides ONE thing, below: whether a REMOVAL is worth
    // sending. There is nothing to remove where nothing exists, and the
    // unechoed no-op would be logged as an unconfirmed removal for every locale
    // the merchant never translated.
    const stale: StaleTranslation[] = [];
    /** Candidates whose read-back did not show the caller's write (M3). */
    const lagged: StaleTranslation[] = [];
    /** `${resourceId}${PAIR_SEP}${key}` the repair would DECLINE. */
    const declinedPairs = new Set<string>();
    /** Candidates that would be REMOVED or DECLINED rather than translated —
     *  only worth keeping if a translation is really there. */
    const needEvidence: StaleTranslation[] = [];
    let unreadableResources = 0;
    /** What the resources whose text could not be read back owe (M2). */
    const unaddressed: StaleTranslation[] = [];
    let declinedByReadBack = 0;
    for (const [itemResourceId, ref] of refs) {
      const resourcePrimary = primaryByResource.get(itemResourceId);
      // Could not read this resource's current text at all — skip it. An absent
      // read is not evidence that the field was cleared, and answering our own
      // failed lookup by deleting the merchant's translation is the one
      // direction this module never errs in.
      if (!resourcePrimary) {
        unreadableResources++;
        // Not lost: the caller has already stood its own purge down, so what
        // this resource owes goes on the retry list (or is reported) after the
        // loop - see `deferUnaddressedWork` (M2).
        for (const key of wantedKeys.get(itemResourceId) ?? []) {
          if (removeOnly.has(`${itemResourceId}${PAIR_SEP}${key}`)) continue;
          for (const locale of foreignLocales) {
            if (untouchable.has(tripleKey(itemResourceId, locale, key))) continue;
            unaddressed.push({
              key,
              locale,
              resourceId: ref.resourceId,
              resourceType: ref.resourceType,
              reason: "outdated",
              primaryValue: "",
              digest: null,
            });
          }
        }
        continue;
      }
      for (const key of wantedKeys.get(itemResourceId) ?? []) {
        const entry = resourcePrimary[key];
        const primaryValue = entry?.value ?? "";
        // The read-back does not agree with what the caller says it wrote, so
        // Shopify has not caught up with the write yet. Translating this would
        // register an echo-confirmed translation of the OLD text — so it is a
        // DECLINE: we refuse to try, and the merchant's stored answer decides
        // whether the stale translation goes. Skipping it outright would leave
        // a foreign value live on a surface nothing else ever revisits.
        const expectedValue = expected.get(`${itemResourceId}${PAIR_SEP}${key}`);
        const staleReadBack = expectedValue !== undefined && !sameWrittenValue(primaryValue, expectedValue);
        // Counted per (resource, KEY), never per locale: this number is read
        // when diagnosing a theme write that Shopify had not re-indexed yet,
        // and multiplying it by the locale count says nothing about how many
        // writes were behind.
        if (staleReadBack) declinedByReadBack++;
        for (const locale of foreignLocales) {
          // The caller wrote this exact translation in this exact save. Neither
          // list: re-translating it would overwrite what the merchant just
          // typed, and removing it would delete it.
          if (untouchable.has(tripleKey(itemResourceId, locale, key))) continue;
          const candidate: StaleTranslation = {
            key,
            locale,
            resourceId: ref.resourceId,
            resourceType: ref.resourceType,
            // The two reasons this module already knows, decided from the value
            // we just wrote: text there ⇒ the translation is out of date,
            // nothing there ⇒ the merchant cleared the field.
            // `partitionStaleTranslations` routes the second one to the removal
            // by itself (no source, no translation), so this is a label rather
            // than a second decision.
            reason: primaryValue.trim() ? "outdated" : "primary-empty",
            primaryValue,
            digest: entry?.digest ?? null,
            retranslatable: !staleReadBack && !removeOnly.has(`${itemResourceId}${PAIR_SEP}${key}`),
          };
          // The verdict comes from the SAME classifier the repair partitions
          // with, so "will this be translated" cannot drift from what actually
          // happens to it.
          const verdict = classifyStaleTranslation(candidate, true, {
            anyKey: !!params.translateAs,
            // The SAME options the partition uses, or the two answers drift:
            // without this a handle reads as a removal here, pays the
            // per-locale evidence sweep this branch exists to avoid, and is
            // then re-translated by the partition anyway.
            translateHandles: policy.autoTranslateHandles,
          });
          // What WE refuse to try keeps the merchant's stored answer on the
          // MARKET layer as well - also where no global row exists to be kept.
          if (verdict === "declined") declinedPairs.add(`${itemResourceId}${PAIR_SEP}${key}`);
          if (staleReadBack) lagged.push(candidate);
          if (verdict === "retranslate") {
            stale.push(candidate);
          } else {
            needEvidence.push(candidate);
          }
        }
      }
    }

    // Only now, and only for the candidates that would be REMOVED: does a
    // translation exist to remove? The answer is the UNION of what Shopify
    // reports and what the local mirror holds, and both halves are
    // load-bearing.
    //
    // Shopify is the one that knows: a translation written in the Shopify admin
    // or by another app has no mirror row here, and the code this path replaces
    // reached it anyway because it removed BLINDLY across every foreign locale.
    // Asking only the mirror would have traded "deleted" for "left live on the
    // storefront" for exactly those rows — the direction this project never
    // errs in, and on types with no webhook to catch it later.
    //
    // The mirror is the fallback: a locale whose read failed answers nothing,
    // and dropping it would silently do less than before. A pair we once wrote
    // is evidence enough to repair it.
    //
    // It is asked for the narrowed set, and on the common save — a text edit
    // with a value in it — for nothing at all: every candidate is translated,
    // so the whole per-locale sweep is skipped rather than paid for.
    if (needEvidence.length > 0) {
      const evidenceKeys = new Map<string, Set<string>>();
      const evidenceLocales = new Set<string>();
      for (const candidate of needEvidence) {
        const id = candidate.resourceId ?? resourceId;
        const keys = evidenceKeys.get(id) ?? new Set<string>();
        keys.add(candidate.key);
        evidenceKeys.set(id, keys);
        evidenceLocales.add(candidate.locale);
      }
      const evidenceRefs = [...evidenceKeys.keys()].map((id) => refs.get(id)!).filter(Boolean);
      const locales = [...evidenceLocales];
      const existing = await foreignTranslationTriples(
        gateway,
        [...evidenceKeys.keys()],
        locales,
        evidenceKeys,
      );
      // Its Shopify half degrades per locale by design; this half has to as
      // well. `stale` already holds every entry that will be TRANSLATED and
      // never needed the mirror at all, so letting a DB blink escape to the
      // function's catch would discard them — and the caller has by then stood
      // its own purge down, so those keys would be neither refreshed nor
      // removed, on a type with no webhook to notice later.
      const evidenceKeyList = [
        ...new Set([...evidenceKeys.values()].flatMap((keys) => [...keys])),
      ];
      try {
        for (const row of await mirrorOf(params).existing(evidenceRefs, locales, evidenceKeyList)) {
          if (evidenceKeys.get(row.resourceId)?.has(row.key)) {
            existing.add(tripleKey(row.resourceId, row.locale, row.key));
          }
        }
      } catch (error: unknown) {
        logger.warn("[StaleTranslations] Mirror evidence lookup failed — Shopify's answer stands alone", {
          context: "StaleTranslations",
          shop,
          resourceId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      for (const candidate of needEvidence) {
        if (existing.has(tripleKey(candidate.resourceId ?? resourceId, candidate.locale, candidate.key))) {
          stale.push(candidate);
        }
      }
    }

    // This save IS the change event, so it advances the resource's PRIMARY
    // baseline itself — from the text it just read back. Without it the row
    // kept the digest from before the save (the webhook of that same save
    // bails on our claim and writes nothing), so any change event after the
    // 30-second claim — a price edit, a delayed webhook, the nightly sweep —
    // proved the SAME move again, found locales this run had not registered
    // yet, won the claim and queued a second run: those locales translated and
    // registered twice. A content surface only; the value surfaces' keys are
    // not the resource's managed fields.
    const featuredImageId = featuredAltImageOf(params, changed);
    if (featuredImageId) {
      // A featured alt keeps its OWN baseline row (`featuredAltBaselineId`).
      // The save wrote exactly this one key; the text it just read back is
      // what the next change event compares against, so an own save is never
      // proven again as an outside edit (the webhook of this very save bails
      // on the claim below and writes nothing).
      const written = primaryByResource.get(featuredImageId);
      if (written?.alt) {
        const wantAlt = expected.get(`${featuredImageId}${PAIR_SEP}alt`);
        const clearedOk = wantAlt !== undefined && !wantAlt.trim() && !written.alt.value.trim();
        await advancePrimaryBaselineAfterSave(
          shop,
          featuredAltBaselineId(resourceId),
          featuredAltBaselineType(resourceType),
          { alt: written.alt },
          FEATURED_ALT_KEYS,
          clearedOk,
        );
      }
    } else if (params.translateAs && params.valueBaseline) {
      // Per resource (a menu save names several links, a theme save several
      // theme resources) and only the keys THIS save wrote. A resource the
      // read-back could not answer for is left alone: no read, no baseline.
      for (const [id, keys] of wantedKeys) {
        const content = primaryByResource.get(id);
        if (!content) continue;
        const written = Object.fromEntries(Object.entries(content).filter(([key]) => keys.has(key)));
        if (Object.keys(written).length > 0) {
          // An empty read-back moves a sub-resource baseline to the empty digest
          // only where EXACTLY "" was written for every empty key.
          const clearedOk =
            subResourceTypeOfGid(id) !== null &&
            Object.entries(written).every(([key, entry]) => {
              if (entry.value.trim()) return true;
              const want = expected.get(`${id}${PAIR_SEP}${key}`);
              return want !== undefined && !want.trim();
            });
          await advancePrimaryBaselineAfterSave(shop, id, refs.get(id)?.resourceType ?? resourceType, written, EVERY_TRANSLATION_KEY, clearedOk);
        }
      }
    } else if (!params.translateAs) {
      // Only the keys THIS save wrote: overlaying every key would also record
      // an admin edit to a field the save did not touch (body edited in the
      // admin, then an app save of the title only) as "seen", and the sweep
      // could never prove that move again.
      const ownContent = primaryByResource.get(resourceId);
      if (ownContent) {
        const savedKeys = new Set(
          params.changed.filter((entry) => (entry.resourceId ?? resourceId) === resourceId).map((entry) => entry.key),
        );
        const written = Object.fromEntries(Object.entries(ownContent).filter(([key]) => savedKeys.has(key)));
        if (Object.keys(written).length > 0) {
          await advancePrimaryBaselineAfterSave(shop, resourceId, resourceType, written);
        }
      }
    }

    // A MediaImage alt this save wrote: its digest goes into the alt baseline
    // (media-alt-baseline.server.ts), or the `products/update` webhook of this
    // very write would prove our own change a second time and translate it
    // again. Only a read-back that shows what was written counts.
    {
      const altRows: Array<{ mediaId: string; digest: string }> = [];
      for (const item of changed) {
        const id = item.resourceId ?? resourceId;
        if (item.key !== MEDIA_ALT_KEY || !isMediaImageGid(id)) continue;
        const entry = primaryByResource.get(id)?.[MEDIA_ALT_KEY];
        if (!entry?.digest) continue;
        const want = expected.get(`${id}${PAIR_SEP}${MEDIA_ALT_KEY}`);
        // An EMPTY read-back counts only where exactly the empty text was written.
        if (!entry.value.trim() && !(want !== undefined && !want.trim())) continue;
        if (want !== undefined && !sameWrittenValue(entry.value, want)) continue;
        altRows.push({ mediaId: id, digest: entry.digest });
      }
      if (altRows.length > 0) await advanceMediaAltBaselines(shop, altRows);
    }

    // A read-back that lagged the write declines its entries (never translate
    // the OLD text). Where the surface is one the retry list can rebuild, what
    // was declined goes on the list instead of vanishing: an alt that was empty
    // before has no translation to purge, so nothing else would ever translate
    // it. The retry re-reads Shopify and only FILLS an empty locale.
    if (lagged.length > 0) await deferLaggedReadBack(params, lagged);
    if (unaddressed.length > 0) await deferUnaddressedWork(params, unaddressed, "unreadable");

    if (unreadableResources > 0 || declinedByReadBack > 0) {
      logger.warn("[StaleTranslations] Some entries could not be read back as written", {
        context: "StaleTranslations",
        shop,
        resourceId,
        // Skipped entirely — a resource we could not read at all.
        unreadableResources,
        // Read, but not yet showing what the caller wrote: declined, so the
        // merchant's stored deletion answer decides.
        staleReadBack: declinedByReadBack,
      });
    }
    if (stale.length === 0) {
      // Nothing GLOBAL is stale (a field cleared that no locale ever translated,
      // say), but the caller has already stood its own purge down for this
      // repair, and a MARKET override can sit on a (locale, key) with no global
      // row at all. The market layer goes exactly when the change happened, so
      // it is purged here for the changed keys, per resource, before the exit.
      // What we DECLINE (remove-only entries, a read-back that lags the write)
      // keeps the merchant's stored answer on this layer too.
      try {
        const { purgeMarketOverrides, purgePairKey } = await import("./market-layer-purge.server");
        const keysByResource = new Map<string, Set<string>>();
        for (const [id, keys] of wantedKeys) {
          const primary = primaryByResource.get(id);
          if (!primary) continue;
          const eligible = new Set<string>();
          for (const key of keys) {
            // A market `handle` is a URL nothing can re-translate or redirect;
            // no global handle row is purged on this path, so it stays.
            if (!params.translateAs && key === "handle") continue;
            // Declined keys keep the merchant's stored answer on both layers.
            if (declinedPairs.has(`${id}${PAIR_SEP}${key}`) && !policy.purgeUnreconciledSurfaces) continue;
            const want = expected.get(`${id}${PAIR_SEP}${key}`);
            if (want !== undefined && !sameWrittenValue(primary[key]?.value ?? "", want)) continue;
            eligible.add(key);
          }
          if (eligible.size > 0) keysByResource.set(id, eligible);
        }
        if (keysByResource.size === 0) return NOTHING;
        const outcome = { failedKeys: new Set<string>(), failedPairs: new Set<string>() };
        await purgeMarketOverrides({
          gateway,
          mirror: mirrorOf(params),
          refs: [...keysByResource.keys()].map((id) => refs.get(id)!),
          locales: [...foreignLocales],
          keys: [...new Set([...keysByResource.values()].flatMap((keys) => [...keys]))],
          keysByResource,
          context: resourceType,
          outcome,
        });
        const pairs: Array<{ resourceId: string; key: string }> = [];
        for (const [id, keys] of keysByResource) {
          for (const key of keys) {
            if (!outcome.failedPairs.has(purgePairKey(id, key))) pairs.push({ resourceId: id, key });
          }
        }
        if (pairs.length === 0) return NOTHING;
        return {
          removed: 0,
          retranslating: 0,
          marketPurgedPairs: pairs,
          marketPurgedKeys: [...new Set(pairs.map((pair) => pair.key))].filter((key) => !outcome.failedKeys.has(key)),
        };
      } catch (error: unknown) {
        logger.warn("[StaleTranslations] Market-override purge (nothing global stale) could not run", {
          context: "StaleTranslations",
          shop,
          resourceId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return NOTHING;
    }

    logger.info("[StaleTranslations] Primary text changed in the editor — re-translating", {
      context: "StaleTranslations",
      shop,
      resourceId,
      resourceType,
      stale: stale.length,
    });

    // Claim the resource BEFORE the repair starts. The sync-side entry point
    // bails on `isTranslationRecentlySaved`, and without this mark nothing sets
    // it on a save whose entries are ALL re-translatable (there is no inline
    // purge to do it): the merchant presses reload while the AI is working, the
    // digest mirror has not advanced yet, so the sync re-detects the very same
    // entries and `retranslationsInFlight` QUEUES a second identical run —
    // every locale translated and registered twice, the second overwriting the
    // first. It lands before the detached run reads its own baseline, which is
    // the ordering the inline purge already relies on, so the run cannot mistake
    // this for a merchant write and abandon itself.
    markTranslationSaved(params.lockId ?? resourceId);
    for (const id of params.alsoMark ?? []) markTranslationSaved(id);

    return await repairStaleTranslations(await withHandleResolver(params, policy), stale, policy, {
      // The caller's OWN change, not what the detection found: an override can
      // sit on a (locale, key) that has no global translation at all.
      keys: [...new Set(changed.map((item) => item.key))],
      locales: [...foreignLocales],
      // Each resource's OWN keys: a union over the group would purge an
      // override of a key this resource did not change.
      // Minus what this resource DECLINED under a "don't delete" answer: with
      // no global row beside it the repair's own declined list never sees it.
      keysByResource: new Map(
        [...wantedKeys].map(([id, keys]) => [
          id,
          new Set(
            [...keys].filter(
              (key) => policy.purgeUnreconciledSurfaces || !declinedPairs.has(`${id}${PAIR_SEP}${key}`),
            ),
          ),
        ] as const),
      ),
    });
  } catch (error: unknown) {
    logger.warn("[StaleTranslations] Post-save re-translation failed — translations kept", {
      context: "StaleTranslations",
      shop,
      resourceId,
      error: error instanceof Error ? error.message : String(error),
    });
    // The caller has by now stood its own purge down and the primary text is
    // already written: without this the stale translations stayed live and the
    // work was in no list at all (M2). Everything this save changed, in every
    // foreign locale, goes on the retry list where the surface can be rebuilt
    // from a row, and is reported on a Task row where it cannot.
    try {
      const owed: StaleTranslation[] = [];
      for (const item of params.changed) {
        if (item.retranslatable === false) continue;
        const ref = refOf(params, item as StaleTranslation);
        for (const locale of foreignLocales) {
          owed.push({
            key: item.key,
            locale,
            resourceId: ref.resourceId,
            resourceType: ref.resourceType,
            reason: "outdated",
            primaryValue: "",
            digest: null,
          });
        }
      }
      await deferUnaddressedWork(params, owed, "could_not_start");
    } catch {
      // Already logged inside; the save must never fail over this.
    }
    return NOTHING;
  }
}

/**
 * Repair entries ALREADY established as stale: purge them, re-translate them,
 * or both. Both entry points share it, because everything delicate lives here
 * — the in-flight queue, the "did the merchant write while we worked"
 * timestamp, the "a confirmed write is never taken back" rule and the fallback
 * purge for what the AI could not deliver. A second copy of that would drift
 * within one release.
 *
 * What each caller does to ESTABLISH staleness is its own business, and the two
 * differ on purpose: the sync above has to PROVE the primary text moved (digest
 * baseline plus Shopify's `outdated` flag, neither of which it authored), while
 * the in-app save below IS the change event and knows exactly which keys it
 * just rewrote.
 *
 * NOTHING escapes it either — both callers wrap it, and the sync's contract
 * is that a stale row left behind must never fail the save or the webhook.
 */
/**
 * The standard handle-redirect resolver, attached by BOTH entry points rather
 * than by every caller.
 *
 * There are two dozen call sites into this module and a handle that reaches one
 * of them without a resolver is simply left alone — so forgetting it costs a
 * refreshed slug, never a broken URL. Building it here instead means no caller
 * has to know about it at all, and the one that wants to answer differently (a
 * test) still can, because an explicit resolver is kept.
 *
 * A failure to even build it resolves to "no resolver", i.e. no handle moves.
 */
async function withHandleResolver<T extends RepairTarget>(
  target: T,
  policy: TranslationChangePolicy,
): Promise<T> {
  // No opt-in, a value surface (whose keys are field names, not URLs), or a
  // caller that already answered: nothing to attach.
  if (!policy.autoTranslateHandles || target.translateAs || target.handleRedirect) return target;
  try {
    const { db } = await import("../../db.server");
    const { makeHandleRedirectResolver } = await import("./handle-retranslation.server");
    return {
      ...target,
      handleRedirect: makeHandleRedirectResolver({
        db,
        shop: target.shop,
        client: target.client,
      }),
    };
  } catch (error: unknown) {
    logger.warn("[StaleTranslations] No handle-redirect resolver — handles left alone", {
      context: "StaleTranslations",
      shop: target.shop,
      resourceId: target.resourceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return target;
  }
}

/**
 * The old foreign URL's redirect, created AFTER the register Shopify confirmed.
 *
 * The order is not a preference. Register first and a failed redirect leaves
 * the old address dead while the page is reachable at its new one; redirect
 * first and a failed register leaves a 301 sitting on the page's OWN live URL,
 * because Shopify serves a redirect in preference to a page — the resource
 * unreachable at its own address. The first is the recoverable half, and it is
 * the residual every redirect call site in this app already carries: a redirect
 * never fails the write it accompanies. It is REPORTED, though: this runs
 * unattended, the mirror has already advanced to the new slug (so no later run
 * will ever rebuild this redirect), and a log line is invisible to the
 * merchant — the answer is `false`, which the run counts into its Task row.
 *
 * `nextHandle` is what Shopify STORED, not what was submitted.
 */
async function createHandleRedirect(
  gateway: ShopifyApiGateway,
  target: RepairTarget,
  context: TranslatedHandleContext | undefined,
  nextHandle: string,
): Promise<boolean> {
  // Reserved before the AI ran; an entry without a context never reached the
  // write. Belt and braces, because the alternative is a moved URL with no row.
  if (!context) return false;
  // A fill, or a URL that was never live: no old address a link could point
  // at, so there is nothing to cover (see `skipRedirect`).
  if (context.skipRedirect) return true;
  try {
    const { applyTranslatedHandleRedirect } = await import("../seo/handle-redirect.server");
    const result = await applyTranslatedHandleRedirect(gateway as never, target.shop, {
      resource: context.resource,
      // GLOBAL layer only, like everything this repair writes: a market
      // override is not a shop-wide path and the decision refuses one anyway.
      marketId: "",
      previousTranslatedHandle: context.previousTranslatedHandle,
      nextTranslatedHandle: nextHandle,
      primaryHandle: context.primaryHandle,
      otherLocaleHandles: context.otherLocaleHandles,
      previousHandleTakenElsewhere: context.previousHandleTakenElsewhere,
      wanted: true,
      previouslyLive: context.previouslyLive,
      blogHandle: context.blogHandle,
      blogHandleTranslatedInLocale: context.blogHandleTranslatedInLocale,
    });
    if (result.created) return true;
    // "unchanged" is the AI answering with the slug that was already there —
    // routine, and the reason nothing had to be written. Anything else means
    // the old URL is NOT covered.
    if (result.skippedReason === "unchanged") return true;
    logger.warn("[StaleTranslations] Handle re-translated but the old URL was not redirected", {
      context: "StaleTranslations",
      shop: target.shop,
      resourceId: target.resourceId,
      reason: result.skippedReason,
      noteCode: result.noteCode,
    });
    return false;
  } catch (error: unknown) {
    logger.warn("[StaleTranslations] Handle redirect failed", {
      context: "StaleTranslations",
      shop: target.shop,
      resourceId: target.resourceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** Does a URL redirect already sit on this storefront path? `null` when the
 *  lookup did not answer. The query is a search, so the answer is re-filtered
 *  by exact path. */
async function pathHasRedirect(gateway: ShopifyApiGateway, path: string): Promise<boolean | null> {
  try {
    const { listRedirects } = await import("../seo/redirects.service");
    const { redirects } = await listRedirects(gateway as never, { first: 10, query: `path:${path}` });
    const norm = (value: string) => stripTrailingSlashes(value.trim()).toLowerCase();
    return redirects.some((redirect) => norm(redirect.path ?? "") === norm(path));
  } catch {
    return null;
  }
}

/**
 * Record that a `handle` this repair deliberately LEFT ALONE was looked at
 * against the CURRENT primary slug — by advancing its mirror digest, and
 * nothing else (the value stays exactly as it is, on Shopify and here).
 *
 * Without this a kept handle is a loop. The digest gate proves staleness by
 * comparing that mirror digest against the primary one; keeping writes
 * nothing, so the digest stays old, Shopify's row stays `outdated`, and the
 * same resource is proven stale again at the next look — every night, on the
 * drift sweep, taking one of its per-type handover slots each time and (for an
 * answer we discard) one AI request on the merchant's key. Removal ended that
 * loop before the opt-in existed; the opt-in removed the removal.
 *
 * Only for DETERMINISTIC keeps — a redirect that cannot be written, an answer
 * the slug rules throw away. A transient one (a provider error, an unechoed
 * write) stays unacknowledged, so the next change event tries again. The next
 * real move of the primary handle is still provable: it changes the digest
 * again. GLOBAL layer only, like every write this repair makes.
 */
async function acknowledgeKeptHandles(
  target: RepairTarget,
  entries: readonly StaleTranslation[],
): Promise<void> {
  if (target.translateAs) return;
  const handles = entries.filter((entry) => entry.key === "handle" && entry.digest);
  if (handles.length === 0) return;
  try {
    const { db } = await import("../../db.server");
    for (const entry of handles) {
      await db.contentTranslation.updateMany({
        where: {
          shop: target.shop,
          resourceId: refOf(target, entry).resourceId,
          locale: entry.locale,
          key: "handle",
          marketId: "",
          NOT: { digest: entry.digest },
        },
        data: { digest: entry.digest },
      });
    }
  } catch (error: unknown) {
    // Bookkeeping after a decision that already stands: the cost of failing
    // here is one more look at the next sweep, never a wrong write.
    logger.warn("[StaleTranslations] Could not record kept handles", {
      context: "StaleTranslations",
      shop: target.shop,
      resourceId: target.resourceId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Decide, BEFORE any AI request, which `handle` entries may actually move.
 *
 * Split from the partition because the two questions are different in kind.
 * `classifyStaleTranslation` is pure and answers "did the merchant switch
 * handle re-translation on"; this one asks the caches and Shopify whether the
 * address this particular slug would move away from can be redirected at all —
 * the five refusals in `decideTranslatedHandleRedirect`, every one of which is
 * a URL that would otherwise break.
 *
 * It runs FIRST, not after the translation, for two reasons: a refused handle
 * must not cost an AI request, and — the load-bearing one — the alternative is
 * to translate it and then decide, which leaves only two bad options (write the
 * slug without a redirect, or throw away a value we already paid for).
 *
 * A repair with NO resolver declines every handle. That is the structural half
 * of the rule: a new entry point cannot produce a broken foreign URL by
 * forgetting to wire this up, it can only fail to refresh a slug.
 */
async function reserveHandleRedirects(
  target: RepairTarget,
  retranslate: readonly StaleTranslation[],
  declined: readonly StaleTranslation[],
): Promise<{
  retranslate: StaleTranslation[];
  declined: StaleTranslation[];
  /** Handles left untouched: neither translated nor purged — see the caller. */
  keptHandles: StaleTranslation[];
  /** `tripleKey(resourceId, locale, "handle")` → the old state its redirect
   *  needs, captured before the write. */
  handleContexts: Map<string, TranslatedHandleContext>;
}> {
  const keptHandles: StaleTranslation[] = [];
  const handleContexts = new Map<string, TranslatedHandleContext>();
  // A value surface has no content `handle` key at all — its keys are field
  // names — so nothing here applies and nothing is looked up.
  if (target.translateAs || !retranslate.some((entry) => entry.key === "handle")) {
    return { retranslate: [...retranslate], declined: [...declined], keptHandles, handleContexts };
  }

  const kept: StaleTranslation[] = [];
  for (const entry of retranslate) {
    if (entry.key !== "handle") {
      kept.push(entry);
      continue;
    }
    const ref = refOf(target, entry);
    const context = target.handleRedirect
      ? await target.handleRedirect(ref, entry.locale)
      : null;
    if (!context) {
      keptHandles.push(entry);
      continue;
    }
    handleContexts.set(tripleKey(ref.resourceId, entry.locale, entry.key), context);
    kept.push(entry);
  }

  if (keptHandles.length > 0) {
    logger.info("[StaleTranslations] Handle translations left untouched — no redirect possible", {
      context: "StaleTranslations",
      shop: target.shop,
      resourceId: target.resourceId,
      entries: keptHandles.length,
    });
  }
  return { retranslate: kept, declined: [...declined], keptHandles, handleContexts };
}

/**
 * Would a repair of this shop's translations be REFUSED by managed AI right now?
 * The reason if so, `null` if not (BYO, allowed, or the lookup failed).
 *
 * This is the repair's up-front gate (`repairStaleTranslations`), factored out
 * so the callers that SPEND something before the repair — a unit of the daily
 * first-translation limit, a claim on the primary baseline, a retry attempt —
 * can ask the same question first, and stand down with everything intact.
 *
 * The static credential decision cannot see MONEY: a spent period budget, a
 * spent taster or an exhausted global pool are decided per call by the
 * preflight, i.e. only once the detached run makes its first request. So the
 * same two questions are asked here (one DB read each, and only for a managed
 * shop). A spent TASTER is stamped here too, and a shop with a key of its own
 * is handed back to it (§10) — the detached run resolves its credentials afresh
 * and then spends the merchant's key, so the repair proceeds.
 *
 * `noKey` is BYO's own refusal and is NOT a managed stand-down: a shop with no
 * key never had a re-translation coming, and the purge is the behaviour it has
 * always had. A failing LOOKUP is not evidence of a refusal either — refusing
 * on it would leave stale translations live on every shop the moment the
 * database blinks — so it answers `null`.
 */
export async function managedRepairRefusal(
  shop: string,
  resourceId?: string,
): Promise<AiRefusalCode | null> {
  try {
    const { db } = await import("../../db.server");
    const { resolveAiCredentials } = await import("../ai/ai-credentials.server");
    const settings = await db.aISettings.findUnique({ where: { shop } });
    const decision = resolveAiCredentials({ shop, settings });
    if (!decision.ok && decision.reason !== "noKey") {
      logger.warn("[StaleTranslations] Managed AI refused — repair stood down, NOTHING deleted", {
        context: "StaleTranslations",
        shop,
        resourceId,
        reason: decision.reason,
      });
      return decision.reason;
    }
    if (decision.ok && decision.source === "managed") {
      const plan = (settings?.subscriptionPlan ?? "free") as never;
      const { managedBudgetStatus, managedPoolFor } = await import("../ai/managed-budget.server");
      const { globalPoolStatus } = await import("../ai/managed-global-pool.server");
      const { fallBackToOwnKeyIfTasterSpent } = await import("../ai/ai-credentials.server");
      const budget = await managedBudgetStatus(shop, settings, plan);
      const ownKey = budget.allowed ? null : await fallBackToOwnKeyIfTasterSpent(shop, budget);
      const pool = budget.allowed
        ? await globalPoolStatus(managedPoolFor(shop, settings, plan))
        : null;
      if ((!budget.allowed && !ownKey) || (pool && !pool.allowed)) {
        const reason: AiRefusalCode = !budget.allowed
          ? budget.unavailable
            ? "managedUnavailable"
            : budget.kind === "taster"
              ? "tasterExhausted"
              : "budgetExceeded"
          : "managedUnavailable";
        logger.warn("[StaleTranslations] Managed AI budget or pool spent — repair stood down, NOTHING deleted", {
          context: "StaleTranslations",
          shop,
          resourceId,
          reason: !budget.allowed ? "budget" : "globalPool",
        });
        return reason;
      }
    }
    return null;
  } catch (error: unknown) {
    logger.warn("[StaleTranslations] Could not check the managed-AI gate — proceeding", {
      context: "StaleTranslations",
      shop,
      resourceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * The entries a LAGGING read-back declined (`reconcileAfterPrimarySave`) go on
 * the retry list, where the surface can be rebuilt from its row. Never throws.
 */
async function deferLaggedReadBack(
  target: Pick<
    RepairTarget,
    "shop" | "resourceId" | "resourceType" | "contentKind" | "resourceTitle" | "translateAs" | "mirror" | "lockId"
  >,
  entries: readonly StaleTranslation[],
): Promise<void> {
  try {
    for (const scope of retryScopesOf(target, entries.filter((entry) => entry.key !== "handle"))) {
      const pairs = scope.entries.map((entry) => ({ key: entry.key, locale: entry.locale }));
      if (pairs.length === 0) continue;
      const title = scope.resourceTitle ?? (await readableAltTitle(target.shop, scope));
      await enqueueTranslationRetry({
        shop: target.shop,
        resourceId: scope.resourceId,
        resourceType: scope.resourceType,
        contentKind: scope.contentKind,
        ...(title ? { resourceTitle: title } : {}),
        pairs,
        reason: "failed",
        error: "unreadable",
      });
    }
  } catch (error: unknown) {
    logger.warn("[StaleTranslations] Could not defer the entries a lagging read-back declined", {
      context: "StaleTranslations",
      shop: target.shop,
      resourceId: target.resourceId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Work a repair could not even ADDRESS (the primary text could not be read back
 * after the write, or the repair threw before it started) while its caller had
 * already stood its own purge down (M2). Silently dropping it left the stale
 * translations live with no list that would ever look at them.
 *
 *  - Where the surface can be rebuilt from a retry row (content fields on a
 *    content type, the alt-text surfaces) the pairs go on the retry list: it
 *    RE-READS Shopify and fills the languages that hold nothing.
 *  - Everywhere else (sub-resources, metaobject fields, theme and menu values)
 *    no row can reproduce the work, so it is REPORTED on a Task row the merchant
 *    sees in the Tasks tab (`translation_repair_incomplete:<n>`). Those surfaces
 *    keep their primary baseline un-advanced on this path, so the next change
 *    event or the drift sweep proves the move again.
 *
 * Stated residual (KNOWN_ISSUES): the retry only fills EMPTY languages, so a
 * stale translation of the OLD text that already sits in a language is
 * corrected only by that next event, the sweep or the next save. Never throws.
 */
async function deferUnaddressedWork(
  target: Pick<
    RepairTarget,
    | "shop"
    | "resourceId"
    | "resourceType"
    | "contentKind"
    | "taskResourceType"
    | "resourceTitle"
    | "translateAs"
    | "mirror"
    | "lockId"
  >,
  entries: readonly StaleTranslation[],
  error: RetryErrorCode,
): Promise<void> {
  try {
    const owed = entries.filter((entry) => entry.key !== "handle");
    if (owed.length === 0) return;
    const scopes = retryScopesOf(target, owed);
    if (scopes.length === 0) {
      await recordRepairIncomplete(target, owed);
      return;
    }
    for (const scope of scopes) {
      const pairs = scope.entries.map((entry) => ({ key: entry.key, locale: entry.locale }));
      if (pairs.length === 0) continue;
      const title = scope.resourceTitle ?? (await readableAltTitle(target.shop, scope));
      await enqueueTranslationRetry({
        shop: target.shop,
        resourceId: scope.resourceId,
        resourceType: scope.resourceType,
        contentKind: scope.contentKind,
        ...(title ? { resourceTitle: title } : {}),
        pairs,
        reason: "failed",
        error,
      });
    }
  } catch (caught: unknown) {
    logger.warn("[StaleTranslations] Could not defer the work a repair could not address", {
      context: "StaleTranslations",
      shop: target.shop,
      resourceId: target.resourceId,
      error: caught instanceof Error ? caught.message : String(caught),
    });
  }
}

/**
 * One terminal Task row (per shop, resource and UTC day) saying that a repair
 * could not be carried out and how many (resource, key, language) pairs it owed
 * - the visible half of `deferUnaddressedWork` for surfaces no retry row can
 * rebuild. The code is rendered in the merchant's language (`taskErrorText`).
 * Never throws.
 */
async function recordRepairIncomplete(
  target: Pick<RepairTarget, "shop" | "resourceId" | "contentKind" | "taskResourceType" | "resourceTitle">,
  entries: readonly StaleTranslation[],
  now: Date = new Date(),
): Promise<void> {
  try {
    const { db } = await import("../../db.server");
    const owed = new Set(entries.map((entry) => `${entry.resourceId ?? target.resourceId}${IN_FLIGHT_SEP}${entry.key}`)).size;
    const error = `translation_repair_incomplete:${owed}`;
    const startOfUtcDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const existing = await db.task.findFirst({
      where: {
        shop: target.shop,
        type: "translation",
        fieldType: "autoTranslateRepairIncomplete",
        resourceId: target.resourceId,
        createdAt: { gte: startOfUtcDay },
      },
      select: { id: true },
    });
    if (existing) return;
    const { getTaskExpirationDate } = await import("../../config/constants");
    await db.task.create({
      data: {
        shop: target.shop,
        type: "translation",
        status: "completed_with_errors",
        resourceType: target.taskResourceType ?? target.contentKind,
        resourceId: target.resourceId,
        resourceTitle: target.resourceTitle || target.resourceId,
        fieldType: "autoTranslateRepairIncomplete",
        progress: 100,
        total: 0,
        error,
        completedAt: now,
        expiresAt: getTaskExpirationDate(),
      },
    });
  } catch (error: unknown) {
    logger.warn("[StaleTranslations] Could not record the incomplete repair", {
      context: "StaleTranslations",
      shop: target.shop,
      resourceId: target.resourceId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Put what a MANAGED refusal kept from being translated on the retry list —
 * without resetting the attempt count (nothing was tried) and with the refusal
 * code as `lastError`. Only what the retry can reproduce (`retryableTarget`),
 * never handles. `reason` "limit" is for fills that never spent their unit of
 * the daily limit (the retry then spends it); everything else is "failed".
 * Never throws.
 */
export async function deferManagedRefusal(
  target: Pick<
    RepairTarget,
    "shop" | "resourceId" | "resourceType" | "contentKind" | "resourceTitle" | "translateAs" | "mirror" | "lockId"
  >,
  entries: readonly StaleTranslation[],
  refusal: string,
  reason: "limit" | "failed" = "failed",
  dbClient?: typeof import("../../db.server").db | null,
): Promise<void> {
  for (const scope of retryScopesOf(target, entries.filter((entry) => entry.key !== "handle"))) {
    const pairs = scope.entries.map((entry) => ({ key: entry.key, locale: entry.locale }));
    if (pairs.length === 0) continue;
    await enqueueTranslationRetry(
      {
        shop: target.shop,
        resourceId: scope.resourceId,
        resourceType: scope.resourceType,
        contentKind: scope.contentKind,
        ...(scope.resourceTitle ? { resourceTitle: scope.resourceTitle } : {}),
        pairs,
        reason,
        error: managedRefusalRetryError(refusal),
        preserveAttempts: true,
      },
      dbClient,
    );
  }
}

/**
 * Make a pre-check STAND-DOWN visible (PLAN_MANAGED_AI_KEY §6a rule 3).
 *
 * The repair's up-front managed gate returns before any Task row exists, so
 * without this auto-translate simply stopped: nothing translated, nothing
 * deleted, and nothing on the Tasks tab to say why. One terminal row per
 * (shop, reason) per UTC DAY — a webhook-heavy shop can hit this gate hundreds
 * of times an hour, and a Tasks tab full of identical rows hides the one the
 * merchant needs as surely as none. The status is `completed_with_errors`, not
 * `failed`: nothing went wrong in the automation, and the error is the same
 * machine code the in-run refusal writes, so `taskErrorText` renders it.
 *
 * Never throws: it runs on a path that has just decided to change nothing,
 * and a bookkeeping failure must not turn that into an exception.
 */
export async function recordManagedStandDown(
  target: Pick<
    RepairTarget,
    "shop" | "resourceId" | "contentKind" | "taskResourceType" | "resourceTitle"
  >,
  reason: string,
  now: Date = new Date(),
): Promise<void> {
  try {
    const { db } = await import("../../db.server");
    const error = `managed_ai_refused:${reason}`;
    const startOfUtcDay = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    );
    const existing = await db.task.findFirst({
      where: {
        shop: target.shop,
        type: "translation",
        fieldType: "autoTranslateExternalChange",
        error,
        createdAt: { gte: startOfUtcDay },
      },
      select: { id: true },
    });
    if (existing) return;
    const { getTaskExpirationDate } = await import("../../config/constants");
    await db.task.create({
      data: {
        shop: target.shop,
        type: "translation",
        status: "completed_with_errors",
        resourceType: target.taskResourceType ?? target.contentKind,
        resourceId: target.resourceId,
        resourceTitle: target.resourceTitle || target.resourceId,
        fieldType: "autoTranslateExternalChange",
        progress: 100,
        total: 0,
        error,
        completedAt: now,
        expiresAt: getTaskExpirationDate(),
      },
    });
  } catch (error: unknown) {
    logger.warn("[StaleTranslations] Could not record the managed-AI stand-down", {
      context: "StaleTranslations",
      shop: target.shop,
      resourceId: target.resourceId,
      reason,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function repairStaleTranslations(
  target: RepairTarget,
  stale: readonly StaleTranslation[],
  policy: TranslationChangePolicy,
  /**
   * The FULL change, for the market-override purge — every key the primary
   * write touched and every published foreign locale, not the subset the
   * detection found a GLOBAL translation for.
   *
   * The two differ in exactly the case that matters: a merchant can hold a
   * market override for a locale they never translated globally. That pair is
   * absent from `stale` by construction, so a purge driven by `stale` would
   * walk straight past the override it exists to remove.
   */
  scope: {
    keys: readonly string[];
    locales: readonly string[];
    /** Overrides the purge must walk past (`marketOverrideKey`) — see
     *  `purgeMarketOverrides`. */
    currentOverrides?: ReadonlySet<string>;
    /** Purge ONLY these overrides (see `purgeMarketOverrides`). */
    onlyOverrides?: ReadonlySet<string>;
    /** What each RESOURCE of a multi-resource group changed: the purge asks
     *  exactly these pairs, never the union of every resource's keys. */
    keysByResource?: ReadonlyMap<string, ReadonlySet<string>>;
  },
): Promise<ReconcileResult> {
  const { client, shop, resourceId, resourceType } = target;
  const lockId = target.lockId ?? resourceId;
  /** The claim: the run's own lock plus the keys other code asks for. */
  const claim = () => {
    markTranslationSaved(lockId);
    for (const id of target.alsoMark ?? []) markTranslationSaved(id);
  };
  const gateway = gatewayFor(client, shop);
  const mirror = mirrorOf(target);
  const partitioned = partitionStaleTranslations(
    stale,
    policy.autoTranslateExternalChanges,
    // The content-field allowlist exists to keep `handle` out. A surface that
    // translates bare values has no `handle` and no field vocabulary at all —
    // applying the list there would re-translate nothing while reporting that
    // it had.
    {
      anyKey: !!target.translateAs,
      // The merchant's opt-in, already ANDed with the parent switch and the
      // plan. It only says a handle MAY move; whether THIS URL may is asked
      // below, where the old address can be looked at.
      translateHandles: policy.autoTranslateHandles,
    },
  );
  const purge = partitioned.purge;
  // A handle the app cannot put a redirect on is left ALONE — not translated,
  // and deliberately not purged either. That is the one place this module
  // departs from "what the automation cannot deliver is removed": for every
  // other key a stale translation describes text that no longer exists, while a
  // stale HANDLE is still a working URL. Deleting it would move the foreign
  // address to the primary slug with no redirect, i.e. produce exactly the
  // silently broken link the opt-in exists to avoid — and it is the merchant's
  // own slug, which the automation was never asked to remove.
  const { retranslate, declined, keptHandles, handleContexts } =
    await reserveHandleRedirects(target, partitioned.retranslate, partitioned.declined);
  // A refused redirect is a property of the resource, not of this moment —
  // recorded, or the same refusal is re-proven at every later look.
  await acknowledgeKeptHandles(target, keptHandles);

  // May a stale translation be REMOVED here? Not the same question as the
  // merchant's purge switch, which auto-translate forces off (the two are
  // alternatives — translation-change-policy.server.ts). A shop that asked
  // for "always give it the new text" is asking for the opposite of stale,
  // so whatever the AI cannot deliver — a CLEARED source with nothing to
  // translate, a `handle`, a provider error — is removed rather than left
  // describing text that no longer exists. Only with BOTH switches off does
  // nothing get touched, and that case never reaches this line.
  const mayPurge = policy.purgeOnPrimaryChange || policy.autoTranslateExternalChanges;

  // ── Managed AI: stand the WHOLE repair down before anything is deleted ─────
  //
  // §6a rule 1 says no managed refusal may produce a deletion, and the abort
  // inside the detached run is not enough to keep that promise. Two deletions
  // happen BEFORE the run is ever spawned — the market-override purge just
  // below and the inline global purge after it — and both are conditioned on
  // the INTENT to re-translate, never on the run having succeeded. A refusal
  // discovered later therefore left the market wording of every changed key
  // deleted with nothing that would ever write it back: the repair produces
  // global rows only, by design.
  //
  // So the question is asked here, once, before the first destructive call.
  // Note this is deliberately not the per-request preflight: that one bounds
  // SPEND and belongs next to the call, while this one decides whether this
  // repair may touch the merchant's data at all.
  //
  // Only where a re-translation is actually COMING. A refusal can cancel a
  // deletion only because the deletion was going to be replaced by new text;
  // with auto-translate off (or nothing left to re-translate) the purge is the
  // merchant's own stored answer and involves no AI call at all — standing it
  // down over an AI budget left the stale translation live for good, since
  // the sync has already moved the digest baseline past it.
  if (mayPurge && policy.autoTranslateExternalChanges && retranslate.length > 0) {
    const refusal = await managedRepairRefusal(shop, resourceId);
    if (refusal) {
      await recordManagedStandDown(target, refusal);
      // A RETRY's own row is the caller's business (`retryAutoTranslation`
      // postpones it on `managedStandDown`). Anyone else: what this run would
      // have FILLED goes on the retry list, attempts untouched — the baseline
      // that proved it may already have advanced, and without the row a locale
      // that never held a translation would stay empty until the text moves
      // again. Nothing is deleted either way.
      if (!target.retryId) {
        await deferManagedRefusal(
          target,
          withoutOpenRefresh(
            retranslate.filter((entry) => entry.filled),
            openRefreshIds(retranslate, resourceId),
            resourceId,
          ),
          refusal,
        );
      }
      return { removed: 0, retranslating: 0, startFailed: true, managedStandDown: refusal };
    }
  }

  // The INLINE purge runs FIRST: one GraphQL call, so the storefront is
  // corrected immediately — and its `markTranslationSaved` then lands BEFORE
  // the detached run captures its baseline below. The other order made the
  // run read our own mark as "the merchant saved" and abandon itself.
  // What WE declined to translate keeps the merchant's stored answer: we chose
  // not to try, so "don't delete" still means don't delete. `mayPurge` is about
  // what the automation could not deliver, which is a different promise.
  const toPurge =
    declined.length > 0 && policy.purgeUnreconciledSurfaces ? [...purge, ...declined] : purge;

  // The MARKET layer of everything this change touches, BEFORE the global
  // decisions below — and over the re-translated entries as well as the purged
  // ones. Nothing in this app re-translates an override (the repair writes
  // global rows only, deliberately), so when the primary text moves it is
  // exactly as stale as the global row beside it and nothing else would ever
  // notice: it kept describing text that no longer exists, on the storefront,
  // for good. `declined` is NOT in the set — there we refused to try, so the
  // merchant's stored "don't delete" still stands, on both layers.
  //
  // Best-effort and mirror-driven: on a shop with no overrides it is one DB
  // query and no Shopify call at all (market-layer-purge.server.ts).
  // A key we DECLINED to translate and are not purging keeps the merchant's
  // stored answer — on BOTH layers. Driving the market purge off the caller's
  // full key list deleted the override of exactly those keys while their global
  // row was deliberately kept, which is the richtext-theme bug CLAUDE.md already
  // records, one layer down. So the scope is the change MINUS what stood down.
  const keptDeclinedKeys = new Set(
    [...declined.filter((entry) => !toPurge.includes(entry)), ...keptHandles].map(
      (entry) => entry.key,
    ),
  );
  for (const entry of [...retranslate, ...toPurge]) keptDeclinedKeys.delete(entry.key);
  // A `handle` whose GLOBAL row this repair did NOT delete keeps its MARKET
  // override as well. The rule beside it — "the market layer goes when
  // something happens to the global layer" — is about a wording that no longer
  // describes its source; an override handle is a URL, and nothing can ever
  // re-translate it (the redirect decision refuses a market-scoped path
  // outright, because one shop-wide row cannot express a per-market address).
  // Deleting it would move that market's URL with no redirect, which is the
  // breakage this whole option exists to avoid. A handle that IS purged still
  // takes its override with it — unchanged behaviour. On a VALUE surface
  // `handle` is an ordinary field key, not an address, so none of this applies.
  const purgesHandle = toPurge.some((entry) => entry.key === "handle");
  const marketKeys = scope.keys.filter((key) => {
    if (keptDeclinedKeys.has(key)) return false;
    if (!target.translateAs && key === "handle" && !purgesHandle) return false;
    return true;
  });

  let marketPurgedKeys: string[] | undefined;
  let marketPurgedPairs: Array<{ resourceId: string; key: string }> | undefined;
  if (mayPurge && marketKeys.length > 0 && (retranslate.length > 0 || toPurge.length > 0)) {
    try {
      const { purgeMarketOverrides, purgePairKey } = await import("./market-layer-purge.server");
      const refsById = new Map<string, TranslationRef>();
      const actualPairs = new Set<string>();
      for (const entry of [...retranslate, ...toPurge]) {
        const ref = refOf(target, entry);
        refsById.set(ref.resourceId, ref);
        actualPairs.add(purgePairKey(ref.resourceId, entry.key));
      }
      // A key this RESOURCE declined (and did not purge) keeps its override,
      // even when a sibling resource of the group translates the same key.
      const declinedPairs = new Set(
        [...declined.filter((entry) => !toPurge.includes(entry)), ...keptHandles].map((entry) =>
          purgePairKey(refOf(target, entry).resourceId, entry.key),
        ),
      );
      const marketKeySet = new Set(marketKeys);
      const keysByResource = new Map<string, Set<string>>();
      for (const id of refsById.keys()) {
        const own = scope.keysByResource ? (scope.keysByResource.get(id) ?? new Set<string>()) : marketKeySet;
        const keys = new Set<string>();
        for (const key of own) {
          if (!marketKeySet.has(key)) continue;
          const pair = purgePairKey(id, key);
          if (declinedPairs.has(pair) && !actualPairs.has(pair)) continue;
          keys.add(key);
        }
        if (keys.size > 0) keysByResource.set(id, keys);
      }
      const marketOutcome = { failedKeys: new Set<string>(), failedPairs: new Set<string>() };
      await purgeMarketOverrides({
        gateway,
        mirror,
        refs: [...refsById.values()].filter((ref) => keysByResource.has(ref.resourceId)),
        locales: scope.locales,
        keys: [...new Set([...keysByResource.values()].flatMap((keys) => [...keys]))],
        keysByResource,
        ...(scope.currentOverrides ? { currentOverrides: scope.currentOverrides } : {}),
        ...(scope.onlyOverrides ? { onlyOverrides: scope.onlyOverrides } : {}),
        context: resourceType,
        outcome: marketOutcome,
      });
      marketPurgedPairs = [];
      for (const [id, keys] of keysByResource) {
        for (const key of keys) {
          if (!marketOutcome.failedPairs.has(purgePairKey(id, key))) marketPurgedPairs.push({ resourceId: id, key });
        }
      }
      const askedKeys = new Set(marketPurgedPairs.map((pair) => pair.key));
      for (const keys of keysByResource.values()) for (const key of keys) askedKeys.add(key);
      marketPurgedKeys = [...askedKeys].filter((key) => !marketOutcome.failedKeys.has(key));
    } catch (error: unknown) {
      logger.warn("[StaleTranslations] Market-override purge could not run", {
        context: "StaleTranslations",
        shop,
        resourceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  let removed = 0;
  if (mayPurge && !target.neverPurge && toPurge.length > 0) {
    removed = await purgeStaleEntries(gateway, target, mirror, toPurge);
    // A removal Shopify did not confirm hands a won baseline claim back (only
    // surfaces that claim set the hook): otherwise a cleared featured alt would
    // advance past translations that are still live.
    const owedRemovals = toPurge.filter((entry) => !entry.filled);
    // Only the featured alt (its own claimed baseline row): the value surfaces
    // keep their behaviour.
    if (removed < owedRemovals.length && target.lockId === featuredAltLockId(target.resourceId)) {
      await notifyUndelivered(target, owedRemovals, "purgeUnconfirmed");
    }
    // Protect what we just changed from a racing webhook sync that re-fetches
    // Shopify before it is consistent again — under the SAME key as every other
    // claim in this module. Marking the bare `resourceId` here made a
    // private-lock repair claim the product after all as soon as one of its
    // entries was a cleared value, which is exactly what `lockId` exists to
    // stop.
    claim();
  }

  // The AI re-translation is DETACHED. Two of the callers (the single-item
  // reload routes) await this sync inside an HTTP request, and one AI request
  // per locale does not fit in a request the browser abandons after 30
  // seconds. It is Task-tracked, so nothing is lost by not waiting.
  const inFlightKey = `${shop}${IN_FLIGHT_SEP}${resourceId}`;
  const startRetranslation = retranslate.length > 0;
  // Minted before the run is spawned rather than read off the row it creates:
  // the run is detached by design, so by the time `db.task.create` returns the
  // HTTP request that started it is long gone. A caller that wants to tell the
  // merchant "this is still working" needs the id NOW.
  const taskId = startRetranslation ? randomUUID() : undefined;
  if (startRetranslation) {
    const runWork = async () => {
      // "Has someone written since I started?" — a TIMESTAMP, not the
      // boolean, and captured HERE rather than at spawn. The boolean cannot
      // tell a merchant save from this module's own mark (the purge above
      // marks the resource, and so does a finishing run), and a snapshot
      // taken at spawn is already minutes stale for a run that was QUEUED
      // behind another — the run it waited for marks the resource on its way
      // out, and the queued one then abandons itself before touching a
      // single locale. Its entries end up in neither list, so nothing
      // re-translates and nothing removes them, permanently, because the
      // sync has already advanced their digest baseline.
      // Watched per RESOURCE, not only per group: a sub-resource translation is
      // saved on the OPTION's or the METAFIELD's own GID, so a run watching
      // only the product would never see the merchant's hand-written value land
      // — the one rule that is supposed to protect it would not fire, and the
      // AI would overwrite it minutes later.
      // What a merchant write on would make this run stand down: our own lock,
      // plus every resource whose translations this run is about to replace.
      //
      // The group's `resourceId` is included ONLY when it is the lock too. With
      // a private lock that id belongs to a DIFFERENT repair — an article save
      // runs the content repair and the featured-alt repair on one id — and its
      // inline claim would abort this run mid-locale, leaving the rest of the
      // entries in neither list: neither refreshed nor purged, on a surface
      // nothing else revisits. A sibling of ours is not the merchant.
      const entryLock = (entryResourceId: string) => target.entryLockOf?.(entryResourceId);
      const watched = [
        ...new Set([
          lockId,
          ...retranslate.map((entry) => entry.resourceId ?? resourceId),
          ...retranslate.flatMap((entry) => entryLock(entry.resourceId ?? resourceId) ?? []),
        ]),
      ];
      const savedAtStart = new Map(watched.map((id) => [id, translationSavedAt(id)]));
      const changedSince = (id: string) => {
        const now = translationSavedAt(id);
        return now !== null && now !== savedAtStart.get(id);
      };
      // PER RESOURCE, not per run. A merchant who renames two menu items and
      // types one of them's English title has said nothing about the other —
      // and an all-or-nothing abort left that other item's entries in neither
      // list, so nothing refreshed them and nothing removed them, on a surface
      // with no webhook to notice later. A claim on the run's own LOCK still
      // stops everything: that is the group-level "someone else is writing
      // here".
      const supersededByMerchant = (entryResourceId?: string) =>
        changedSince(lockId) ||
        (!!entryResourceId &&
          (changedSince(entryResourceId) ||
            // A later save of THIS medium (its private lock) - never another's.
            (!!entryLock(entryResourceId) && changedSince(entryLock(entryResourceId)!))));
      // This run outlives the request (and may have QUEUED behind another for
      // a long time). With expiring offline tokens the request's client is dead
      // by then, so `backgroundAdmin` decides what the run holds: a client
      // that refreshes its token per call — or, for a raw self-refreshing
      // client a webhook/sweep handed in (createAdminClientFromShop), that
      // client unchanged, keeping its raw error contract and this gateway's
      // queue. Flag off: the request's gateway, exactly as before.
      const capturedAdmin = gateway.getAdmin();
      const runAdmin = backgroundAdmin(shop, capturedAdmin);
      const runGateway = runAdmin === capturedAdmin ? gateway : new ShopifyApiGateway(runAdmin, shop);
      try {
        const outcome = await retranslateStaleEntries(
          runGateway,
          target,
          retranslate,
          supersededByMerchant,
          taskId!,
          handleContexts,
        );
        // Asked ONCE, right after the run, BEFORE this run marks its own
        // registrations below: the mark is a claim like a merchant's, and a run
        // that delivered part of its entries read its own mark as "the merchant
        // wrote since" and dropped the rest from the retry list.
        const superseded = supersededByMerchant();
        // Per ENTRY as well: an entry whose own medium was claimed by a later
        // save is owed nothing by this run (the newer text has its own run),
        // while the others of this run still are.
        const failedLive = outcome.failed.filter(
          (entry) => !supersededByMerchant(entry.resourceId ?? resourceId),
        );
        // Entries the AI path could not deliver still have to lose their
        // stale translation — a failed automation must never leave the old
        // text on the storefront. UNLESS the merchant edited this resource's
        // translations while the AI was working: the run took minutes, their
        // hand-written value is newer than everything decided here, and
        // deleting it would be the one unrecoverable outcome. The next change
        // event repairs whatever is genuinely still stale.
        // A refresh proven by the DIGEST alone (`digestProof`: image alts) is never
        // purged here either: nothing but the source digest says the translation
        // is stale (Shopify never flags it), so a failed AI call or a re-read that
        // could not answer must leave it standing - the claim is handed back and
        // the next event proves the move again.
        const purgeable = failedLive.filter((entry) => !entry.digestProof);
        if (
          mayPurge &&
          !target.neverPurge &&
          !outcome.startFailed &&
          purgeable.length > 0 &&
          !superseded
        ) {
          const removed = await purgeStaleEntries(runGateway, target, mirror, purgeable);
          const expected = new Set(
            purgeable
              .filter((entry) => !entry.filled)
              .map((entry) => `${entry.resourceId ?? resourceId}${IN_FLIGHT_SEP}${entry.locale}${IN_FLIGHT_SEP}${entry.key}`),
          ).size;
          if (removed < expected) await notifyUndelivered(target, purgeable, "purgeUnconfirmed");
        }
        if (outcome.registered.length > 0) claim();
        // A MANAGED refusal is not "could not deliver": nothing was tried.
        // A retry row is postponed (its attempt given back, never
        // `exhausted` over a budget), a normal run's pairs are deferred
        // without resetting the attempt count.
        if (outcome.managedRefusal) {
          if (target.retryId) {
            const pairs = retranslate
              .filter((entry) => entry.key !== "handle")
              .map((entry) => ({ key: entry.key, locale: entry.locale }));
            await settleTranslationRetry(target.retryId, {
              handed: target.retryHanded ?? pairs,
              remaining: target.retryHanded ?? pairs,
              postponed: true,
              error: managedRefusalRetryError(outcome.managedRefusal),
            });
          } else if (!superseded) {
            await deferManagedRefusal(
              target,
              withoutOpenRefresh(retranslate, openRefreshIds(retranslate, resourceId), resourceId),
              outcome.managedRefusal,
            );
          }
          await notifyUndelivered(target, retranslate, "managedRefusal");
          return;
        }
        if (outcome.startFailed) await notifyUndelivered(target, retranslate, "startFailed");
        else if (superseded) {
          // The merchant's save overtook the run: everything NOT registered is
          // undelivered, including entries dropped one by one mid-run.
          await notifyUndelivered(
            target,
            retranslate.filter(
              (entry) => !outcome.registered.includes(entry) && !(outcome.alreadyDelivered ?? []).includes(entry),
            ),
            "superseded",
          );
        } else {
          if (outcome.failed.length > 0) await notifyUndelivered(target, outcome.failed, "notDelivered");
          // Entries dropped ONE BY ONE because a later save claimed their own
          // resource are in none of the run's lists (not registered, not
          // failed, not "already delivered"): they are undelivered too, or a
          // claim over them would never be handed back. They are NOT put on
          // the retry list - the newer save owns them.
          const accounted = new Set<StaleTranslation>([
            ...outcome.registered,
            ...outcome.failed,
            ...(outcome.kept ?? []),
            ...(outcome.alreadyDelivered ?? []),
          ]);
          await notifyUndelivered(
            target,
            retranslate.filter((entry) => !accounted.has(entry)),
            "superseded",
          );
        }
        // A digest-proven refresh whose SOURCE moved again before the write: the
        // newer move may have lost its own claim to ours, so the claim goes back
        // and the object is looked at again once the window is over.
        if (outcome.sourceMoved?.length) {
          await notifyUndelivered(target, outcome.sourceMoved, "superseded");
          scheduleRecheckForTarget(target);
        }
        // What this run could not deliver goes on the RETRY LIST (or settles
        // the retry this run was). Not when the merchant wrote in between:
        // their value is newer than anything decided here.
        await recordUndelivered(
          target,
          retranslate,
          superseded ? [] : outcome.startFailed ? retranslate : failedLive,
          outcome.startFailed ? "could_not_start" : failedLive.length > 0 ? "not_delivered" : undefined,
          new Set((outcome.sourceMoved ?? []).map((entry) => entry.resourceId ?? resourceId)),
        );
      } catch (error: unknown) {
        logger.warn("[StaleTranslations] Detached re-translation run failed", {
          context: "StaleTranslations",
          shop,
          resourceId,
          error: error instanceof Error ? error.message : String(error),
        });
        await recordUndelivered(target, retranslate, retranslate, "run_failed");
        await notifyUndelivered(target, retranslate, "runFailed");
      }
    };

    // A run already going for this resource is WAITED FOR, never a reason to
    // drop this one: these entries were detected against a baseline this sync
    // has already overwritten, so discarding them loses them for good. Two
    // admin edits a minute apart are exactly that case. The several webhooks
    // of ONE save never reach here — by then the digests match and
    // `retranslate` is empty.
    const previous = retranslationsInFlight.get(inFlightKey);
    const run: Promise<void> = (previous ? previous.then(runWork, runWork) : runWork()).finally(
      () => {
        if (retranslationsInFlight.get(inFlightKey) === run) {
          retranslationsInFlight.delete(inFlightKey);
        }
      },
    );
    retranslationsInFlight.set(inFlightKey, run);
    void run;
  }

  if (removed > 0 || startRetranslation) {
    logger.info("[StaleTranslations] Reconciled", {
      context: "StaleTranslations",
      shop,
      resourceId,
      removed,
      retranslating: startRetranslation ? retranslate.length : 0,
    });
  }

  return {
    removed,
    retranslating: startRetranslation ? retranslate.length : 0,
    ...(taskId ? { taskId } : {}),
    ...(marketPurgedKeys && marketPurgedKeys.length > 0 ? { marketPurgedKeys } : {}),
    ...(marketPurgedPairs && marketPurgedPairs.length > 0 ? { marketPurgedPairs } : {}),
  };
}

// ─── Retry list ───────────────────────────────────────────────────────────

/**
 * Is this repair one the retry list can reproduce on its own? The resource's
 * OWN translatable fields on a content type — no private mirror, no value
 * prompt, no entries on other resources. The ALT-TEXT surfaces are the other
 * reproducible shape (`altRetryKind`); everything else keeps its previous
 * behaviour on failure (see translation-retry.server.ts).
 */
function retryableTarget(
  target: Pick<RepairTarget, "resourceId" | "resourceType" | "translateAs" | "mirror">,
  entries: readonly StaleTranslation[],
): boolean {
  return (
    RETRYABLE_RESOURCE_TYPES.has(target.resourceType) &&
    !target.translateAs &&
    !target.mirror &&
    entries.every((entry) => !entry.resourceId || entry.resourceId === target.resourceId)
  );
}

/** The suffix of a featured-alt retry row's id (same spelling as the lock). */
const FEATURED_ALT_SUFFIX = "#featuredAlt";

/**
 * Which ALT-TEXT surface a repair is, when it is one the retry list rebuilds:
 *  - "featured": a collection's/article's featured-image alt (its lock is
 *    `featuredAltLockId(parent)` — the one fingerprint the bulk editor and the
 *    others share);
 *  - "media": a product medium (target = the product, entries on MediaImage
 *    GIDs under key `alt`) or a library file (target = the MediaImage itself).
 * Anything else is null.
 */
function altRetryKind(
  target: Pick<RepairTarget, "resourceId" | "resourceType" | "translateAs" | "mirror" | "lockId">,
  entries: readonly StaleTranslation[],
): "featured" | "media" | null {
  if (!target.translateAs || !target.mirror || entries.length === 0) return null;
  if (!entries.every((entry) => entry.key === "alt")) return null;
  if (
    (target.resourceType === "Collection" || target.resourceType === "Article") &&
    target.lockId === featuredAltLockId(target.resourceId)
  ) {
    return "featured";
  }
  if (target.resourceType === "MediaImage") return "media";
  if (target.resourceType === "Product" && entries.every((entry) => entry.resourceType === "MediaImage" && !!entry.resourceId)) {
    return "media";
  }
  return null;
}

interface RetryScope {
  /** The retry row's id (one row per Shopify resource). */
  resourceId: string;
  resourceType: string;
  contentKind: RepairTarget["contentKind"];
  resourceTitle?: string;
  entries: StaleTranslation[];
}

/** The retry rows a repair's entries belong on — [] where it cannot be retried. */
function retryScopesOf(
  target: Pick<
    RepairTarget,
    "resourceId" | "resourceType" | "contentKind" | "resourceTitle" | "translateAs" | "mirror" | "lockId"
  >,
  entries: readonly StaleTranslation[],
): RetryScope[] {
  const alt = altRetryKind(target, entries);
  // An alt row is marked in the settings card by the card itself, in the
  // merchant's language (it recognises the row by its id), never in the title.
  const withTitle = (scope: RetryScope): RetryScope =>
    target.resourceTitle ? { ...scope, resourceTitle: target.resourceTitle } : scope;
  if (alt === "featured") {
    return [
      withTitle({
        resourceId: `${target.resourceId}${FEATURED_ALT_SUFFIX}`,
        resourceType: target.resourceType,
        contentKind: target.contentKind,
        entries: [...entries],
      }),
    ];
  }
  if (alt === "media") {
    const byMedia = new Map<string, StaleTranslation[]>();
    for (const entry of entries) {
      const id = entry.resourceId ?? target.resourceId;
      byMedia.set(id, [...(byMedia.get(id) ?? []), entry]);
    }
    return [...byMedia].map(([resourceId, list]) =>
      withTitle({ resourceId, resourceType: "MediaImage", contentKind: "product", entries: list }),
    );
  }
  if (retryableTarget(target, entries)) {
    return [
      withTitle({
        resourceId: target.resourceId,
        resourceType: target.resourceType,
        contentKind: target.contentKind,
        entries: [...entries],
      }),
    ];
  }
  return [];
}

/** A readable name for an alt row without a title (a library file: its filename). Never throws. */
async function readableAltTitle(shop: string, scope: RetryScope): Promise<string | undefined> {
  if (scope.resourceType !== "MediaImage") return undefined;
  try {
    const { db } = await import("../../db.server");
    const row = await db.mediaLibraryImage.findFirst({ where: { id: scope.resourceId, shop }, select: { filename: true } });
    return row?.filename || undefined;
  } catch {
    return undefined;
  }
}

/**
 * After a run: put what it could not deliver on the retry list, or — if the run
 * WAS a retry — settle that row with it. Handles are never retried: a handle the
 * run could not deliver is deliberately left standing (see `keptHandles`).
 * Never throws.
 */
async function recordUndelivered(
  target: RepairTarget,
  /** Everything the run set out to translate. */
  handedAll: readonly StaleTranslation[],
  undeliveredAll: readonly StaleTranslation[],
  error?: RetryErrorCode,
  /** Resources whose refresh was skipped because the SOURCE moved again (their claim is handed back). */
  movedAgain: ReadonlySet<string> = new Set(),
): Promise<void> {
  // A digest-proven REFRESH never goes on the retry list: the list only FILLS
  // empty languages and `retryAutoTranslation` advances the baseline, so the
  // stale text would stay for good. Its owner is the claim hand-back
  // (`onUndelivered`), which makes the next event prove the move again.
  //
  // The fills of a resource whose REFRESH went undelivered stay off the list as
  // well: the retry would advance that resource's baseline and use up the proof
  // of the refresh. The handed-back claim proves both again at the next event.
  const refreshLost = new Set([...openRefreshIds(undeliveredAll, target.resourceId), ...movedAgain]);
  // `handed` only loses the digest-proven entries themselves: the fills it names
  // that WERE delivered still have to clear an older row (`removeDeliveredRetryPairs`).
  const handed = handedAll.filter((entry) => !entry.digestProof);
  const undelivered = withoutOpenRefresh(undeliveredAll, refreshLost, target.resourceId);
  try {
    const toPairs = (entries: readonly StaleTranslation[]): RetryPair[] =>
      entries.filter((entry) => entry.key !== "handle").map((entry) => ({ key: entry.key, locale: entry.locale }));
    const handedPairs = toPairs(handed);
    const pairs = toPairs(undelivered);
    if (target.retryId) {
      await settleTranslationRetry(target.retryId, {
        handed: target.retryHanded ?? handedPairs,
        remaining: pairs,
        ...(error ? { error } : {}),
      });
      return;
    }
    const undeliveredByScope = new Map(
      retryScopesOf(target, undelivered).map((scope) => [scope.resourceId, scope] as const),
    );
    const notDeliveredByScope = new Map(
      retryScopesOf(
        target,
        undeliveredAll.filter((entry) => !entry.digestProof),
      ).map((scope) => [scope.resourceId, scope] as const),
    );
    for (const scope of retryScopesOf(target, handed)) {
      // What this run DID deliver is owed nothing any more — including on a row
      // an earlier failure left behind (an exhausted one included).
      const here = toPairs(undeliveredByScope.get(scope.resourceId)?.entries ?? []);
      // What was NOT delivered is judged against EVERY undelivered entry of this
      // resource, the held-back fills included (`here` is only what may be
      // enqueued): a fill that failed beside a lost refresh stays on an older row.
      const failedHere = toPairs(notDeliveredByScope.get(scope.resourceId)?.entries ?? []);
      const undeliveredIds = new Set(failedHere.map((pair) => `${pair.locale}\u0000${pair.key}`));
      await removeDeliveredRetryPairs(
        target.shop,
        scope.resourceId,
        toPairs(scope.entries).filter((pair) => !undeliveredIds.has(`${pair.locale}\u0000${pair.key}`)),
      );
      if (here.length === 0) continue;
      const title = scope.resourceTitle ?? (await readableAltTitle(target.shop, scope));
      await enqueueTranslationRetry({
        shop: target.shop,
        resourceId: scope.resourceId,
        resourceType: scope.resourceType,
        contentKind: scope.contentKind,
        ...(title ? { resourceTitle: title } : {}),
        pairs: here,
        reason: "failed",
        ...(error ? { error } : {}),
      });
    }
  } catch (err: unknown) {
    logger.warn("[StaleTranslations] Could not record undelivered translations", {
      context: "StaleTranslations",
      shop: target.shop,
      resourceId: target.resourceId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Products whose daily unit a retry row already booked today (in-process; resets on a new UTC day). */
const retryUnits = { day: "", keys: new Set<string>() };
function retryUnitBookedToday(shop: string, owner: string): boolean {
  if (retryUnits.day !== utcDay()) return false;
  return retryUnits.keys.has(`${shop}${IN_FLIGHT_SEP}${owner}`);
}
function retryUnitBooked(shop: string, owner: string): void {
  if (retryUnits.day !== utcDay()) {
    retryUnits.day = utcDay();
    retryUnits.keys.clear();
  }
  retryUnits.keys.add(`${shop}${IN_FLIGHT_SEP}${owner}`);
}

/**
 * One retry from the retry list. Re-reads the resource from SHOPIFY — the row
 * says what was owed, not what is true now — and FILLS each stored (key,
 * locale) that holds NOTHING. A locale that holds a value is owed nothing:
 * whoever wrote it (the merchant, a later run, another app) wins, outdated or
 * not — a retry days after the change is no place to overwrite a value nobody
 * here decided about. (A failed REFRESH is not lost by this: the run's fallback
 * purge removed the stale value, so its locale is empty and is filled here.)
 *
 * It stands down WITHOUT spending an attempt ("postponed") when:
 *  - the auto-translation is switched off;
 *  - a run for this resource is IN FLIGHT — a webhook or the sweep may be
 *    filling the very same locales right now, and a retry reading Shopify
 *    before that run lands would translate them a second time;
 *  - the merchant saved translations of it moments ago;
 *  - the merchant's daily limit is spent (only for rows the LIMIT put here: a
 *    FAILED first fill already spent its unit when it first ran, and a failed
 *    refresh was never a first translation);
 *  - MANAGED AI would refuse the run (`managedRepairRefusal`, asked before the
 *    limit and the baseline advance, so neither is spent on work that cannot
 *    happen — and asked again by the repair, whose stand-down is read the same
 *    way). The refusal code goes into `lastError`.
 *
 * Before it starts it ADVANCES the resource's primary baseline for the keys it
 * retries: a limit refusal HELD that baseline so the move stayed provable, and
 * left held, the next webhook or sweep would prove the move again and fill the
 * same locales beside this retry. From here on the retry list owns that work.
 * And the market-override purge is NOT run — that belongs to the moment the
 * primary text changed, and anything a market holds now was very likely written
 * against the new text.
 *
 * Returns "started" (a run is going and will settle the row), "postponed", or
 * "settled" (nothing was owed any more; the row is gone). Throws when Shopify
 * cannot be read — the caller counts that as a failed attempt.
 */
export async function retryAutoTranslation(params: {
  client: ShopifyGraphQLClient;
  shop: string;
  retryId: string;
  resourceId: string;
  resourceType: string;
  contentKind: RepairTarget["contentKind"];
  resourceTitle?: string;
  pairs: readonly RetryPair[];
  /** Why the row is on the list — only "limit" rows spend the daily budget. */
  reason?: "limit" | "failed";
}): Promise<"started" | "postponed" | "settled"> {
  const { shop, resourceId, retryId } = params;
  const postpone = async (postponedBy?: "limit", managedRefusal?: string) => {
    await settleTranslationRetry(retryId, {
      handed: params.pairs,
      remaining: params.pairs,
      postponed: true,
      ...(postponedBy ? { postponedBy } : {}),
      ...(managedRefusal ? { error: managedRefusalRetryError(managedRefusal) } : {}),
    });
    return "postponed" as const;
  };
  // An ALT-TEXT row (a product/library medium, a featured image) is rebuilt
  // from its id: which resource the run is KEYED and LOCKED under is the
  // owner's (the product, the parent), never the row's own id.
  const altRow = params.resourceId.endsWith(FEATURED_ALT_SUFFIX) || params.resourceType === "MediaImage";
  const alt = altRow ? await resolveAltRetryTarget(params) : null;
  if (altRow && !alt) {
    // The medium / image / parent is gone: nothing is owed to something that
    // no longer exists.
    await settleTranslationRetry(retryId, { handed: params.pairs, remaining: [] });
    return "settled";
  }
  const owners = alt?.ownerIds ?? [resourceId];
  for (const owner of owners) {
    if (retranslationsInFlight.has(`${shop}${IN_FLIGHT_SEP}${owner}`)) return postpone();
    // The lock keys the repairs of this alt may hold under that owner.
    // The bare MediaImage GID too (the image manager marks it, and its market
    // variant), beside the per-product keys.
    const keys =
      alt?.mediaId && owner !== alt.mediaId
        ? [
            mediaAltLockId(owner, alt.mediaId),
            marketLayerLockId(mediaAltLockId(owner, alt.mediaId)),
            altTextLockId(owner),
            alt.mediaId,
            marketLayerLockId(alt.mediaId),
          ]
        : [owner === alt?.ownerIds?.[0] && alt.target.lockId ? alt.target.lockId : owner];
    if (keys.some((key) => isTranslationRecentlySaved(key))) return postpone();
  }

  const policy = await loadTranslationChangePolicy(shop);
  if (!policy.autoTranslateExternalChanges) return postpone();
  if (alt) {
    // The source language of the value prompt: the shop's primary locale. An
    // unreadable list is a failed attempt (thrown), never a guess.
    const { fetchShopLocales } = await import("../sync-utils");
    const gw = gatewayFor(params.client, shop);
    const primary = (await fetchShopLocales(gw.graphql.bind(gw))).find((l) => l.primary)?.locale;
    if (!primary) throw new Error("primary locale not readable");
    alt.target.translateAs = { kind: "values", context: "image alt texts", sourceLocale: primary };
  }

  const locales = [...new Set(params.pairs.map((pair) => pair.locale))];
  const gateway = gatewayFor(params.client, shop);
  const variableDefs = locales.map((_, i) => `$loc${i}: String!`).join(", ");
  const selections = locales.map((_, i) => `l${i}: translations(locale: $loc${i}) { key value }`).join("\n");
  const variables: Record<string, unknown> = { id: alt?.readId ?? resourceId };
  locales.forEach((locale, i) => {
    variables[`loc${i}`] = locale;
  });
  const response = await gateway.graphql(
    `#graphql
      query retryAutoTranslation($id: ID!, ${variableDefs}) {
        translatableResource(resourceId: $id) {
          translatableContent { key value digest }
          ${selections}
        }
      }`,
    { variables },
  );
  const payload = (await response.json()) as {
    data?: {
      translatableResource?:
        | (Record<string, unknown> & {
            translatableContent?: Array<{ key: string; value: string | null; digest: string | null }> | null;
          })
        | null;
    };
    errors?: Array<{ message?: string }>;
  };
  if (payload.errors?.length) throw new Error(payload.errors[0]?.message || "GraphQL error");
  const resource = payload.data?.translatableResource;
  if (!resource) throw new Error("resource not readable");

  const content: Record<string, PrimaryContentEntry> = {};
  for (const entry of resource.translatableContent ?? []) {
    content[entry.key] = { value: entry.value ?? "", digest: entry.digest };
  }
  const present = new Set<string>();
  for (let i = 0; i < locales.length; i++) {
    const rows = resource[`l${i}`];
    // A null list is no answer, not "nothing translated" — treat it as unreadable.
    if (!Array.isArray(rows)) throw new Error("translations not readable");
    for (const row of rows as Array<{ key: string; value: string | null }>) {
      if (row.value && row.value.trim()) present.add(`${locales[i]}${IN_FLIGHT_SEP}${row.key}`);
    }
  }

  const entries: StaleTranslation[] = [];
  for (const pair of params.pairs) {
    const primary = content[pair.key];
    if (!primary?.value.trim() || !primary.digest) continue;
    if (present.has(`${pair.locale}${IN_FLIGHT_SEP}${pair.key}`)) continue;
    const entry: StaleTranslation = {
      key: pair.key,
      locale: pair.locale,
      reason: "outdated",
      primaryValue: primary.value,
      digest: primary.digest,
      filled: true,
      baselineFill: true,
    };
    if (alt) {
      // The value surface addresses the MediaImage / image GID the text lives on.
      entry.resourceId = alt.readId;
      entry.resourceType = "MediaImage";
    }
    if (classifyStaleTranslation(entry, true, { anyKey: !!alt }) !== "retranslate") continue;
    entries.push(entry);
  }
  if (entries.length === 0) {
    await settleTranslationRetry(retryId, { handed: params.pairs, remaining: [] });
    return "settled";
  }

  // Managed AI is asked BEFORE anything is spent — the unit of the daily limit
  // and the baseline advance below are both irreversible, and the repair's own
  // gate (which would stand down the same way) only runs after them. A refusal
  // is "not now", never "nothing owed": the row keeps every pair and gets its
  // attempt back, so a spent budget can neither delete it nor exhaust it.
  const refusal = await managedRepairRefusal(shop, resourceId);
  if (refusal) {
    await recordManagedStandDown(
      {
        shop,
        resourceId,
        contentKind: params.contentKind,
        ...(params.resourceTitle ? { resourceTitle: params.resourceTitle } : {}),
      },
      refusal,
    );
    return postpone(undefined, refusal);
  }

  // The daily limit applies to a limit-deferred first translation exactly as
  // on first sight — a retry is not a way around the merchant's cap.
  const dailyLimit = policy.autoTranslateDailyLimit;
  if (dailyLimit !== null && params.reason === "limit") {
    // An alt row's unit belongs to the PRODUCT (the first treatment books one
    // per product, however many images moved): the first row of a product that
    // reaches here today books it, its siblings ride along.
    const unitOwner = alt ? alt.target.resourceId : resourceId;
    if (!alt || !retryUnitBookedToday(shop, unitOwner)) {
      const granted = await reserveFirstFillBudget(shop, unitOwner, null, dailyLimit);
      if (granted !== "granted") return postpone(granted === "spent" ? "limit" : undefined);
      if (alt) retryUnitBooked(shop, unitOwner);
    }
  }

  // The retry list owns this move from here: advance the held baseline for the
  // keys it retries, or the next change event proves the move again beside it.
  const retriedKeys = new Set(entries.map((entry) => entry.key));
  // A product medium's alt has its own baseline row (media-alt-baseline.server.ts):
  // the digest this retry read is the one it now owns - left behind, the next
  // `products/update` proves the same move beside it.
  if (alt?.mediaId && isMediaImageGid(alt.mediaId)) {
    const digest = content[MEDIA_ALT_KEY]?.digest;
    if (digest) {
      // Compare-and-swap, never a blind write: a newer digest somebody else
      // recorded meanwhile (an in-app save) must not be overwritten by this
      // read. No row yet is a create-only seed (rule one).
      const stored = await loadMediaAltBaselines(shop, [alt.mediaId]);
      const previous = stored?.get(alt.mediaId);
      if (stored && previous === undefined) {
        await seedMediaAltBaselines(shop, [{ mediaId: alt.mediaId, digest }]);
      } else if (previous && previous !== digest) {
        await claimBaselineDigests(shop, alt.mediaId, { [MEDIA_ALT_KEY]: previous }, { [MEDIA_ALT_KEY]: digest });
      }
    }
  }
  const previousBaseline = alt ? null : await loadPrimaryDigestBaseline(shop, resourceId);
  if (previousBaseline !== null) {
    await persistPrimaryDigestBaseline(
      shop,
      resourceId,
      params.resourceType,
      { original: previousBaseline, stored: previousBaseline, held: new Set(), skipWrite: false, db: null, id: resourceId },
      Object.fromEntries(Object.entries(content).filter(([key]) => retriedKeys.has(key))),
    );
  }
  // A featured alt keeps its OWN baseline row (the other alt rows have none):
  // a limit refusal held it so the move stayed provable, and from here the
  // retry list owns that move.
  if (alt && resourceId.endsWith(FEATURED_ALT_SUFFIX) && content.alt && retriedKeys.has("alt")) {
    await advancePrimaryBaselineAfterSave(
      shop,
      featuredAltBaselineId(alt.target.resourceId),
      featuredAltBaselineType(alt.target.resourceType),
      { alt: content.alt },
      FEATURED_ALT_KEYS,
    );
  }

  if (alt) {
    // The alt repairs mark the product sync's shield; so does their retry.
    if (alt.syncShieldId) markTranslationSaved(alt.syncShieldId);
  }
  const result = await repairStaleTranslations(
    alt
      ? {
          ...alt.target,
          client: params.client,
          shop,
          retryId,
          retryHanded: params.pairs,
        }
      : await withHandleResolver(
      {
        client: params.client,
        shop,
        resourceId,
        resourceType: params.resourceType,
        contentKind: params.contentKind,
        retryId,
        retryHanded: params.pairs,
        ...(params.resourceTitle ? { resourceTitle: params.resourceTitle } : {}),
      },
      policy,
    ),
    entries,
    policy,
    // NO market keys: see the note above — the override purge belongs to the
    // moment the text changed, not to a retry days later.
    { keys: [], locales },
  );
  // The gate can still refuse between the ask above and the repair's own (a
  // budget spent by a parallel run): the row stays, the attempt comes back.
  if (result.managedStandDown) return postpone(undefined, result.managedStandDown);
  if (result.retranslating === 0) {
    await settleTranslationRetry(retryId, { handed: params.pairs, remaining: [] });
    return "settled";
  }
  return "started";
}

interface AltRetryResolved {
  /** The repair target (without client / shop / retry fields and the prompt). */
  target: Omit<RepairTarget, "client" | "shop"> & { translateAs?: RepairTarget["translateAs"] };
  /** The Shopify resource the alt text lives on (MediaImage / CollectionImage / ArticleImage). */
  readId: string;
  syncShieldId?: string;
  /** Every product (or the file itself) whose repairs of this alt may run — in-flight and lock keys. */
  ownerIds?: string[];
  mediaId?: string;
}

/**
 * Rebuild the repair target of an ALT-TEXT retry row from its id — the same
 * target the original callers build (product-alt-repair.server.ts for a product
 * medium, the bulk editor's library group, the featured-alt group), minus the
 * parts a retry never has (market keys, `expectedValue`: the primary alt is
 * read fresh from Shopify right after).
 *
 *  - A MediaImage with a ProductImage row in the shop => the product mirror,
 *    resolved fresh from (product, media), under `mediaAltLockId`.
 *  - A MediaImage with no such row but a library cache row => the library
 *    mirror (`ContentTranslation("MediaImage")`), the medium its own lock.
 *  - `<parent>#featuredAlt` => the featured mirror, `featuredAltLockId`, the
 *    image GID read off the parent (never derivable from it).
 * Returns null when the thing is gone (the row is then owed nothing). Throws
 * when Shopify or the database cannot answer — the caller counts a failed
 * attempt.
 */
async function resolveAltRetryTarget(params: {
  client: ShopifyGraphQLClient;
  shop: string;
  resourceId: string;
  resourceType: string;
  contentKind: RepairTarget["contentKind"];
  resourceTitle?: string;
}): Promise<AltRetryResolved | null> {
  const { shop } = params;
  const { db } = await import("../../db.server");
  if (params.resourceId.endsWith(FEATURED_ALT_SUFFIX)) {
    const parentId = params.resourceId.slice(0, -FEATURED_ALT_SUFFIX.length);
    if (params.resourceType !== "Collection" && params.resourceType !== "Article") return null;
    const { fetchFeaturedImageGid } = await import("./featured-image-id.server");
    const imageId = await fetchFeaturedImageGid(params.client as never, parentId, params.resourceType);
    if (!imageId) return null;
    return {
      readId: imageId,
      ownerIds: [parentId],
      target: {
        resourceId: parentId,
        resourceType: params.resourceType,
        contentKind: params.contentKind,
        lockId: featuredAltLockId(parentId),
        mirror: featuredImageAltMirror(shop, parentId, params.resourceType),
        ...(params.resourceTitle ? { resourceTitle: params.resourceTitle } : {}),
      },
    };
  }
  const mediaId = params.resourceId;
  // EVERY product that owns this medium: a repair of the same medium may run
  // under any of them (its own lock and in-flight key), and the retry must
  // see all of them. Deterministic order; the first is the retry's owner.
  const images = await db.productImage.findMany({
    where: { mediaId, product: { shop } },
    orderBy: { productId: "asc" },
    select: { productId: true, product: { select: { title: true } } },
  });
  if (images.length > 0) {
    const first = images[0];
    return {
      readId: mediaId,
      syncShieldId: altTextSyncShieldId(first.productId),
      ownerIds: images.map((row: { productId: string }) => row.productId),
      mediaId,
      target: {
        resourceId: first.productId,
        resourceType: "Product",
        contentKind: "product",
        resourceTitle: params.resourceTitle || first.product?.title || first.productId,
        lockId: mediaAltLockId(first.productId, mediaId),
        mirror: productImageAltMirror(shop, first.productId),
      },
    };
  }
  // A library file needs a cache row to stand on (no ProductImage row AND a
  // library cache row whose usageKind is anything but `product`, L2: the media
  // sync only ever assigns product / metaobject / unknown, so `unknown` IS the
  // usual library file). A gap in the product cache (an initial sync deletes
  // and recreates the rows) is covered by `product`-kind rows staying on the
  // product path, and a medium in neither cache falls to the Shopify lookup
  // below - it is never sent into the library mirror unproven.
  const { isLibraryOnlyMedia } = await import("./library-alt-repair.server");
  if (await isLibraryOnlyMedia(db, shop, mediaId)) {
    return {
      readId: mediaId,
      ownerIds: [mediaId],
      mediaId,
      target: {
        resourceId: mediaId,
        resourceType: "MediaImage",
        contentKind: "product",
        ...(params.resourceTitle ? { resourceTitle: params.resourceTitle } : {}),
        mirror: contentTranslationMirror(shop),
      },
    };
  }
  // In neither cache, or in a way that proves nothing: "gone" needs Shopify's
  // word. A MediaImage Shopify no longer knows is owed nothing; anything else
  // is unclear NOW and counts as a failed attempt (it ends `exhausted` with a
  // code the card shows, never as a silent "settled").
  const response = await params.client.graphql(
    `#graphql
      query retryAltMediaExists($id: ID!) {
        node(id: $id) {
          id
        }
      }`,
    { variables: { id: mediaId } },
  );
  const payload = (await response.json()) as { data?: { node?: { id?: string } | null }; errors?: unknown[] };
  if (payload.errors?.length || !payload.data) throw new Error("medium existence not readable");
  if (payload.data.node === null) return null;
  throw new Error("medium not resolvable in the product or library cache");
}

// ─── Purge ────────────────────────────────────────────────────────────────

/**
 * Echo-verified removal on Shopify, then the local mirror for CONFIRMED pairs
 * only. Global layer (`marketId ""`) exclusively — a market override is a
 * deliberate separate value and survives, exactly as in both editors.
 *
 * ONE call PER LOCALE with exactly that locale's stale keys. `translationsRemove`
 * takes keys × locales as a cross product, and this set is genuinely per
 * (locale, key): a locale that was re-translated after the primary change is
 * not stale, and a key can be stale in one locale while another holds a
 * current translation of it. Sending the union would delete a translation
 * nobody flagged — on Shopify, where the local row we kept could no longer
 * mirror it.
 */
async function purgeStaleEntries(
  gateway: ShopifyApiGateway,
  target: RepairTarget,
  mirror: TranslationMirror,
  entries: readonly StaleTranslation[],
): Promise<number> {
  // Per (RESOURCE, locale) first, because `translationsRemove` addresses exactly
  // one resource and this set is genuinely per (locale, key): a locale that was
  // re-translated after the primary change is not stale, and a key can be stale
  // in one locale while another holds a current translation. Sending the union
  // would delete a translation nobody flagged.
  const byResourceLocale = new Map<string, { ref: TranslationRef; locale: string; keys: string[] }>();
  for (const entry of entries) {
    // A FILL has no translation to remove — it exists to create one. It reaches
    // here through the fallback purge after a failed AI run, and sending the
    // removal anyway echoes nothing back, costs a gap re-read per locale, and
    // reports removals for translations the merchant never had.
    if (entry.filled) continue;
    const ref = refOf(target, entry);
    const id = `${ref.resourceId}${PAIR_SEP}${entry.locale}`;
    const group = byResourceLocale.get(id) ?? { ref, locale: entry.locale, keys: [] };
    if (!group.keys.includes(entry.key)) group.keys.push(entry.key);
    byResourceLocale.set(id, group);
  }
  if (byResourceLocale.size === 0) return 0;

  // ...then FOLDED by identical key set, which is the common case by far: the
  // same fields went stale in every locale. `translationsRemove` takes keys ×
  // locales as a cross product, so folding only locales that ask for exactly
  // the same keys keeps the per-(locale, key) precision above while turning
  // twelve metafields on an eight-locale shop back into twelve calls instead of
  // ninety-six — sequential ones, inside the merchant's save request.
  const folded = new Map<string, { ref: TranslationRef; locales: string[]; keys: string[] }>();
  for (const { ref, locale, keys } of byResourceLocale.values()) {
    const signature = `${ref.resourceId}${PAIR_SEP}${[...keys].sort().join(PAIR_SEP)}`;
    const group = folded.get(signature) ?? { ref, locales: [], keys };
    group.locales.push(locale);
    folded.set(signature, group);
  }

  let removed = 0;
  for (const { ref, locales, keys } of folded.values()) {
    const { confirmedPairs } = await removeAndVerifyAcrossLocales(
      gateway,
      ref.resourceId,
      keys,
      locales,
      "",
    );
    for (const locale of locales) {
      let confirmed = keys.filter((key) => confirmedPairs.has(`${locale}${LOCALE_KEY_SEP}${key}`));

      // A GAP is not a failure, and the multi-locale call cannot tell the
      // difference on its own. `translationsRemove` echoes what it DELETED, so
      // a key that carried nothing on Shopify in the first place — a mirror row
      // written when the register found no digest, the case CLAUDE.md creates
      // by design — comes back empty and its local row would survive forever,
      // with the editor still serving a foreign value for a cleared field and
      // every later save repeating the same no-op.
      //
      // `removeAndVerify` is the path that RE-READS on a gap, so the unechoed
      // keys go through it — one extra call per locale that actually had one,
      // which is the rare case; the common case stays the single folded call
      // above. The §6.6 sweep skips this re-read because it runs per row AND
      // per sub-resource across a whole bulk save; here the group is one
      // merchant action, so the cost argument does not apply.
      const unconfirmed = keys.filter((key) => !confirmed.includes(key));
      if (unconfirmed.length > 0) {
        const { confirmedKeys } = await removeAndVerify(
          gateway,
          ref.resourceId,
          unconfirmed,
          locale,
          "",
        );
        confirmed = [...confirmed, ...unconfirmed.filter((key) => confirmedKeys.has(key))];
      }

      if (confirmed.length === 0) continue;
      // Shopify has already CONFIRMED the removal by this line, so a failing
      // local delete may not take the run with it: this purge is inline, ahead
      // of the detached re-translation, and a throw here would abort the whole
      // repair after the caller stood its own deletion down — the stale rows
      // then survive with nothing left to refresh them. A local row the delete
      // did not reach is corrected by the next sync; that is the cheap half.
      try {
        await mirror.remove(ref, locale, confirmed);
      } catch (mirrorError: unknown) {
        logger.warn("[StaleTranslations] Removed on Shopify but not in the local cache", {
          context: "StaleTranslations",
          resourceId: ref.resourceId,
          locale,
          keys: confirmed,
          error: mirrorError instanceof Error ? mirrorError.message : String(mirrorError),
        });
      }
      // Counted from Shopify's confirmations, not from the DB result: a row
      // the cache never held (or already dropped) is still a translation that
      // is gone from the storefront, and that is what this number reports.
      removed += confirmed.length;
    }
  }
  return removed;
}

// ─── Re-translate (Max) ───────────────────────────────────────────────────

interface RetranslateOutcome {
  registered: StaleTranslation[];
  /** Entries the AI could not deliver — they must still be purged. */
  failed: StaleTranslation[];
  /** Undelivered `handle` entries, which are deliberately NOT purged. Reported
   *  for the log; see the list's note inside the run. */
  kept?: StaleTranslation[];
  /** Entries the pre-register re-check found delivered by somebody else: owed
   *  nothing, and NOT undelivered (never reported to `onUndelivered`). */
  alreadyDelivered?: StaleTranslation[];
  /** Digest-proven refreshes (also in `alreadyDelivered`) skipped because the
   *  SOURCE moved again before the write: the claim is handed back and a
   *  re-check is planned, because the newer move may have lost its own claim. */
  sourceMoved?: StaleTranslation[];
  /**
   * The run could not START (a DB error on the settings read or the Task row).
   * NOT the same as "the AI failed": the entries are untouched and the fallback
   * purge must be skipped — see the wrapper.
   */
  startFailed?: boolean;
  /**
   * Set with `startFailed` when what stopped the run was a MANAGED-AI refusal
   * (the reason). The run's entries were never attempted, so they are deferred
   * rather than counted as a failure: a retry row is postponed with its attempt
   * given back, and a normal run's pairs go on the list without resetting the
   * attempt count.
   */
  managedRefusal?: string;
}

/**
 * Re-translate the NEW primary values into every affected locale and register
 * them, Task-tracked so the run shows up in the Tasks tab like every other AI
 * operation. One AI request per locale (the same granularity the editor's
 * "translate all fields" uses).
 *
 * NOTHING may escape this function. Its SETUP — the dynamic imports, the AI
 * settings read, creating the Task row — sits outside the inner try, and a
 * throw there used to travel up as an unhandled run failure.
 *
 * It comes back as `startFailed`, deliberately NOT as `failed`. The realistic
 * trigger is a DATABASE error (`task.create`), and answering it with the purge
 * would remove the translations on Shopify while the local mirror delete fails
 * for the very same reason — storefront content gone because our own database
 * blinked, which is the exact rule the mirror-write below is built on, in
 * reverse. A stale text left standing is visible and repairable on the next
 * change event; a deleted one is neither.
 */
async function retranslateStaleEntries(
  gateway: ShopifyApiGateway,
  params: RepairTarget,
  entries: readonly StaleTranslation[],
  /** "Did a save land after this run started?" — for the RUN when called bare,
   *  for one resource when given its id. See the caller. */
  supersededByMerchant: (entryResourceId?: string) => boolean,
  /** The id the caller already handed to the merchant — see ReconcileResult. */
  taskId: string,
  /** Redirect contexts reserved for the `handle` entries — see
   *  `reserveHandleRedirects`. An entry without one never got this far. */
  handleContexts: ReadonlyMap<string, TranslatedHandleContext>,
): Promise<RetranslateOutcome> {
  try {
    return await runRetranslation(
      gateway,
      params,
      entries,
      supersededByMerchant,
      taskId,
      handleContexts,
    );
  } catch (error: unknown) {
    logger.warn("[StaleTranslations] Re-translation could not start — stale rows kept", {
      context: "StaleTranslations",
      shop: params.shop,
      resourceId: params.resourceId,
      entries: entries.length,
      error: error instanceof Error ? error.message : String(error),
    });
    if (isManagedRefusal(error)) {
      const managedRefusal = String((error as { reason?: string }).reason ?? "unknown");
      return { registered: [], failed: [], kept: [], startFailed: true, managedRefusal };
    }
    return { registered: [], failed: [], kept: [], startFailed: true };
  }
}

async function runRetranslation(
  gateway: ShopifyApiGateway,
  params: RepairTarget,
  entries: readonly StaleTranslation[],
  supersededByMerchant: (entryResourceId?: string) => boolean,
  taskId: string,
  handleContexts: ReadonlyMap<string, TranslatedHandleContext>,
): Promise<RetranslateOutcome> {
  const { shop, resourceId, resourceType, contentKind, resourceTitle } = params;
  const { db } = await import("../../db.server");
  const mirror = mirrorOf(params);

  const byLocale = new Map<string, StaleTranslation[]>();
  for (const entry of entries) {
    const list = byLocale.get(entry.locale) ?? [];
    list.push(entry);
    byLocale.set(entry.locale, list);
  }

  const registered: StaleTranslation[] = [];
  const failed: StaleTranslation[] = [];
  /** Entries the pre-register re-check found delivered by somebody else. */
  const alreadyDelivered: StaleTranslation[] = [];
  const sourceMoved: StaleTranslation[] = [];
  /** Entries left alone because the merchant (or a later save) wrote them since. */
  let supersededEntries = 0;
  /**
   * Translations Shopify CONFIRMED but the local mirror refused.
   *
   * It is deliberately NOT a failure of the entry — the storefront serves the
   * new value, and pushing it into `failed` would purge it because our own
   * database blinked. But it is not nothing either: every surface in this app
   * RENDERS from the mirror, so such a translation is live and invisible, and
   * the merchant's report is "the field stays empty after the background run".
   * The run therefore ends `completed_with_errors` and says so in its result,
   * rather than reporting a clean success over a half-written repair.
   */
  const notMirrored: Array<{ resourceId: string; locale: string; key: string; error: string }> = [];
  /**
   * Handle entries this run could not deliver — a provider error, an answer the
   * slug sanitiser could not use, a write Shopify did not echo back.
   *
   * They go into a list of their OWN rather than into `failed`, because the
   * caller PURGES that one. For every other key a stale translation describes
   * text that no longer exists, so removing it is the safe fallback; a stale
   * HANDLE is a working URL, and deleting it moves the foreign address to the
   * primary slug with no redirect — the broken link the merchant switched this
   * on to avoid. Left alone, the next change event tries again.
   */
  const keptHandles: StaleTranslation[] = [];
  /** A content-surface `handle`. A value surface's keys are field names, and a
   *  metaobject field called "handle" is not a URL. */
  const isHandleEntry = (entry: StaleTranslation) => !params.translateAs && entry.key === "handle";
  const undelivered = (entry: StaleTranslation) => {
    if (isHandleEntry(entry)) keptHandles.push(entry);
    else failed.push(entry);
  };
  /** Kept handles whose answer the slug rules threw away — a DECISION about
   *  this primary slug, recorded at the end of the run (`acknowledgeKeptHandles`)
   *  so it is not paid for again at every later look. */
  const discardedHandles: StaleTranslation[] = [];
  /** Handles written whose OLD foreign URL got no redirect — reported on the
   *  Task row, because nothing will ever rebuild it (see createHandleRedirect). */
  let redirectsMissing = 0;

  // Only the content-field path needs the key→field map; the generic value path
  // has no field semantics to look up (see RepairTarget.translateAs).
  const asValues = params.translateAs;
  const { fieldTranslationKeyMap } = await import("../../../src/services/shopify-content.service");
  const keyToField = asValues ? {} : invertFieldMap(fieldTranslationKeyMap(resourceType));

  const { getTaskExpirationDate } = await import("../../config/constants");
  const { TranslationService } = await import("../../../src/services/translation.service");
  const { getInstructionWithDefault } = await import("../../utils/ai-instructions.utils");
  const { buildTranslateInstructions } = await import("../../utils/character-limits");
  // The hybrid batching rule — how many languages of this payload fit one AI
  // response. Dynamic like the import above, to keep this module's static graph
  // as it is.
  const { planLocaleChunks } = await import("../ai/translation-budget.shared");
  const { aiCredentialsFor } = await import("../ai/ai-credentials.server");

  const aiSettings = await db.aISettings.findUnique({ where: { shop } });
  // PLAN_MANAGED_AI_KEY §5 — whose key this call spends is the resolver's
  // answer, not a config literal built here. Ten copies of those six
  // decrypt lines are what made "the operator key has one reader"
  // impossible to state.
  const aiCredentials = aiCredentialsFor(aiSettings, shop);
  const provider = aiCredentials.provider;
  const aiConfig = aiCredentials.config;

  const task = await db.task.create({
    data: {
      // The caller minted it before spawning this run and has already told the
      // merchant about it — so the row has to carry that id, not a fresh one.
      id: taskId,
      shop,
      type: "translation",
      status: "running",
      // The Tasks tab maps this to the row's BADGE, so it speaks the
      // merchant-facing kind, not the Shopify resource type. (The row's link
      // comes from `resourceId` below — see `task-deep-link.shared.ts`.)
      resourceType: params.taskResourceType ?? contentKind,
      resourceId,
      resourceTitle: resourceTitle || resourceId,
      fieldType: "autoTranslateExternalChange",
      targetLocale: [...byLocale.keys()].join(", "),
      provider,
      progress: 10,
      total: entries.length,
      expiresAt: getTaskExpirationDate(),
    },
  });

  try {
    const aiInstructions = await db.aIInstructions.findUnique({ where: { shop } });
    const translationMode: "exact" | "seo_optimized" =
      aiSettings?.translationMode === "seo_optimized" ? "seo_optimized" : "exact";
    const translationService = new TranslationService(provider, aiConfig, shop, task.id);
    // ONE string for the value path, read by the cross-locale prefetch AND by the
    // per-locale fallback below. Built once because they must not disagree: with
    // it on only one of them, the same repair produced instructed or uninstructed
    // translations depending on which branch happened to answer. No field keys —
    // a bare value has no named field for an SEO cap to attach to.
    const valueInstructions = buildTranslateInstructions(
      getInstructionWithDefault(aiInstructions, "translateInstructions"),
      translationMode,
      [],
      { limits: (aiSettings?.seoLimits ?? null) as Record<string, number> | null },
    );

    // ── ONE AI pass for every language, before the write loop ──────────────
    //
    // The loop below is per LOCALE because the writes are: `translationsRegister`
    // takes one locale, the merchant-superseded checks are per locale and per
    // entry, and a failure has to be attributable to the language it happened
    // in. None of that is a reason to ASK per locale, and it used to: a product
    // whose text changed in the Shopify admin paid one AI request per published
    // language, unattended, on the merchant's own key — the single most
    // expensive per-locale loop left in the app, precisely because nobody is
    // watching it.
    //
    // The prefetch is a SNAPSHOT and the loop keeps every check it had. Its
    // candidate set is computed here at t0; an entry the merchant writes while
    // the AI works drops out of the loop's own filter later and its prefetched
    // value is simply never used. The sets only ever shrink, so a hoisted
    // candidate can never smuggle an entry past a check.
    //
    // A locale the prefetch could not answer is NOT lost either: the loop falls
    // back to the per-locale call it always made. So a throttled batch degrades
    // to the old behaviour rather than to a purge.
    const prefetched = new Map<string, Map<string, string>>();
    /** Stable identity of an entry within its locale — its own resource + key. */
    const entryId = (entry: StaleTranslation): string =>
      `${entry.resourceId ?? resourceId}\u0000${entry.key}`;
    try {
      const candidates = new Map<string, StaleTranslation[]>();
      for (const [locale, localeEntries] of byLocale) {
        const list = localeEntries
          .filter((entry) => !supersededByMerchant(entry.resourceId ?? resourceId))
          // The keyToField filter is REPEATED in the loop rather than moved
          // here, because that one also records a `failed` entry — doing it
          // twice would report the same entry to the merchant twice.
          .filter((entry) => asValues || !!keyToField[entry.key]);
        if (list.length > 0) candidates.set(locale, list);
      }

      if (candidates.size > 1) {
        if (asValues) {
          // Every locale of this run translates the SAME primary values (the
          // entries differ only in which locale they are missing from), so the
          // batch is asked once over the union and read back per locale. Mapped
          // by entry identity, never by position: the per-locale candidate lists
          // can have different lengths.
          const union = new Map<string, StaleTranslation>();
          for (const list of candidates.values()) {
            for (const entry of list) if (!union.has(entryId(entry))) union.set(entryId(entry), entry);
          }
          const ids = [...union.keys()];
          const perLocale = await translationService.translateValuesToLocales(
            ids.map((id) => union.get(id)!.primaryValue),
            asValues.sourceLocale,
            [...candidates.keys()],
            asValues.context,
            { instructions: valueInstructions },
          );
          for (const [locale, translated] of Object.entries(perLocale)) {
            const byEntry = new Map<string, string>();
            ids.forEach((id, index) => {
              const value = translated[index];
              if (value && value.trim()) byEntry.set(id, value);
            });
            if (byEntry.size > 0) prefetched.set(locale, byEntry);
          }
        } else {
          // The FIELD path. Its prompt is keyed by field name, so the locales
          // that need the same field set are asked together; a locale whose set
          // differs gets its own call rather than a merged payload that would
          // write a field into a language that did not ask for it.
          const bySignature = new Map<string, { locales: string[]; fields: Record<string, string> }>();
          for (const [locale, list] of candidates) {
            const fields: Record<string, string> = {};
            for (const entry of list) fields[keyToField[entry.key]] = entry.primaryValue;
            const signature = Object.keys(fields).sort().join("\u0000");
            const group = bySignature.get(signature) ?? { locales: [], fields };
            group.locales.push(locale);
            bySignature.set(signature, group);
          }
          for (const group of bySignature.values()) {
            if (group.locales.length < 2) continue;
            const instructions = buildTranslateInstructions(
              getInstructionWithDefault(aiInstructions, "translateInstructions"),
              translationMode,
              Object.keys(group.fields),
              { limits: (aiSettings?.seoLimits ?? null) as Record<string, number> | null },
            );
            // A locale that tracks its OWN keywords keeps its own request, and
            // is simply left out of the batch. `translateProduct` takes ONE
            // keyword clause for the whole call and that clause is phrased for a
            // single language ("phrase the translation so this keyword
            // appears"), so sending it with several languages would either
            // apply one language's keywords to all of them or drop them. The
            // loop below still asks per locale for those — and they are the
            // minority, because most locales track nothing.
            const plain: string[] = [];
            await Promise.all(
              group.locales.map(async (locale) => {
                const clause = await keywordDirectiveFor(
                  shop,
                  resourceId,
                  locale,
                  aiSettings?.keywordAwareTranslation ?? true,
                );
                if (!clause) plain.push(locale);
              }),
            );
            if (plain.length < 2) continue;

            // `translateProduct` is the SAME call the loop below makes, with the
            // full locale list instead of `[locale]`: its prompt already builds
            // a nested JSON skeleton for every requested language and says "from
            // the source language", so nothing about the wording changes and no
            // source locale has to be invented here (the field path never had
            // one). What it does NOT have is chunking, so the locales are cut
            // with the shared planner — one request for a short field set, one
            // per language for a long one, groups of two or three in between.
            const groupChars = Object.values(group.fields).reduce((a, v) => a + v.length, 0);
            for (const localeChunk of planLocaleChunks(plain, groupChars)) {
              const batched = await translationService.translateProduct(
                group.fields,
                localeChunk,
                contentKind,
                instructions,
              );
              for (const locale of localeChunk) {
                const fields = batched[locale];
                if (!fields) continue;
                const byEntry = new Map<string, string>();
                for (const entry of candidates.get(locale) ?? []) {
                  const value = fields[keyToField[entry.key]];
                  if (value && value.trim()) byEntry.set(entryId(entry), value);
                }
                if (byEntry.size > 0) prefetched.set(locale, byEntry);
              }
            }
          }
        }
      }
    } catch (prefetchError: unknown) {
      // A refusal is the same answer on the per-locale path below; asking it
      // again there only costs a second refused preflight.
      if (isManagedRefusal(prefetchError)) throw prefetchError;
      // Never fatal: the loop below still has its per-locale path, which is
      // exactly what this replaced. An auth error surfaces there instead, on the
      // first locale, the way it always did.
      logger.warn("[StaleTranslations] Cross-locale batch failed — falling back to per-locale", {
        context: "StaleTranslations",
        shop,
        resourceId,
        error: prefetchError instanceof Error ? prefetchError.message : String(prefetchError),
      });
    }

    let processed = 0;
    for (const [locale, localeEntries] of byLocale) {
      // The merchant edited this resource's translations while we were
      // working: their value is newer than anything this run decided. Abandon
      // the remaining locales — the untouched entries stay out of BOTH lists,
      // so nothing re-translates them and nothing purges them.
      if (supersededByMerchant()) {
        logger.info("[StaleTranslations] Re-translation abandoned — merchant saved in the meantime", {
          context: "StaleTranslations",
          shop,
          resourceId,
        });
        break;
      }
      // The generic path keys the AI's answer by ENTRY INDEX, not by a field
      // name: two option values can legitimately hold the same text, and a
      // name-keyed map would silently collapse them into one write.
      // An entry whose OWN resource the merchant has written since this run
      // started is left alone entirely — not translated, and not pushed into
      // `failed`, because that list is purged and their value is newer than
      // anything decided here.
      const untouched = localeEntries.filter(
        (entry) => !supersededByMerchant(entry.resourceId ?? resourceId),
      );
      supersededEntries += localeEntries.length - untouched.length;
      const translatable = asValues
        ? untouched
        : untouched.filter((entry) => {
            if (keyToField[entry.key]) return true;
            undelivered(entry);
            return false;
          });
      if (translatable.length === 0) continue;

      try {
        let translatedFor: (entry: StaleTranslation, index: number) => string | undefined;
        // The cross-locale batch above already answered this locale — read it
        // back per ENTRY and make no request at all. A locale it could not
        // answer (its chunk failed, it carries its own keywords, it was the
        // only candidate) falls through to the per-locale paths below, which is
        // exactly what this replaced.
        const ready = prefetched.get(locale);
        if (ready && translatable.every((entry) => ready.has(entryId(entry)))) {
          translatedFor = (entry) => ready.get(entryId(entry));
        } else if (asValues) {
          // CHUNKED: `translateBatchValues` numbers every value into ONE
          // prompt, and a product can carry sixty metafields. A single
          // oversized request is the failure this avoids — and because the
          // answer is mapped back by index, the chunks have to be concatenated
          // in order, never merged by value.
          const values: string[] = [];
          for (const group of chunk(translatable, VALUE_BATCH)) {
            let part: string[] = [];
            try {
              part = await translationService.translateValues(
                group.map((entry) => entry.primaryValue),
                asValues.sourceLocale,
                locale,
                asValues.context,
                valueInstructions,
              );
            } catch (chunkError: unknown) {
              // A managed REFUSAL is not a chunk that failed — it is the whole
              // run standing down, and it has to leave this function as a
              // throw so `retranslateStaleEntries` reports `startFailed` and
              // the caller skips the purge entirely (§6a rule 1). Falling
              // through to "this chunk's entries route to the removal" would
              // DELETE the merchant's translations because our prepaid budget
              // ran out, unrecoverably.
              if (isManagedRefusal(chunkError)) throw chunkError;
              // Caught PER CHUNK. `translateBatchValues` throws on a length
              // mismatch, and letting that reach the locale's own catch would
              // discard every chunk already translated and purge all of them —
              // ninety-five translations lost over one malformed reply instead
              // of forty. This chunk's entries stay empty, which routes exactly
              // them to the removal.
              logger.warn("[StaleTranslations] A value chunk failed — its entries fall to removal", {
                context: "StaleTranslations",
                shop,
                resourceId,
                locale,
                entries: group.length,
                error: chunkError instanceof Error ? chunkError.message : String(chunkError),
              });
            }
            // A short answer would silently shift every later chunk's mapping,
            // so it is padded to the length it was asked for; the missing ones
            // read as untranslated and fall through to the removal.
            for (let i = 0; i < group.length; i++) values.push(part[i] ?? "");
          }
          translatedFor = (_entry, index) => values[index];
        } else {
          const fields: Record<string, string> = {};
          for (const entry of translatable) fields[keyToField[entry.key]] = entry.primaryValue;
          const instructions = buildTranslateInstructions(
            getInstructionWithDefault(aiInstructions, "translateInstructions"),
            translationMode,
            Object.keys(fields),
            { limits: (aiSettings?.seoLimits ?? null) as Record<string, number> | null },
          );
          const result = await translationService.translateProduct(
            fields,
            [locale],
            contentKind,
            instructions,
            await keywordDirectiveFor(shop, resourceId, locale, aiSettings?.keywordAwareTranslation ?? true),
          );
          const translated = result[locale] || {};
          translatedFor = (entry) => translated[keyToField[entry.key]];
        }

        const writes: Array<{
          entry: StaleTranslation;
          input: { key: string; value: string; locale: string; translatableContentDigest: string };
        }> = [];
        for (const [index, entry] of translatable.entries()) {
          let value = translatedFor(entry, index);
          if (isHandleEntry(entry)) {
            // The generic translate prompt writes PROSE — "Kumiko Schatulle",
            // possibly with an article, a capital and an umlaut. A handle is a
            // slug, so every value goes through the same sanitiser the bulk
            // translate page uses, and one that cannot be normalised at all
            // (a non-Latin answer collapses to "" under an ASCII sanitiser) is
            // DISCARDED rather than written.
            value = sanitizeSlug(value ?? "");
            // The duplicate-slug guard both other write paths carry (the single
            // editor skips such a value, the bulk editor fails the cell): a
            // handle translation identical to the primary handle causes routing
            // conflicts across locales. The AI answering with the primary slug
            // is the likeliest way one gets written unattended — and the entry
            // then falls to the kept list, so the working old handle stays.
            const handleContext = handleContexts.get(
              tripleKey(refOf(params, entry).resourceId, locale, entry.key),
            );
            const primaryHandle = handleContext?.primaryHandle ?? "";
            if (primaryHandle && value === sanitizeSlug(primaryHandle)) value = "";
            // A redirect already sitting ON the new slug's path would shadow
            // the page under every locale prefix (Shopify serves a redirect in
            // preference to a live page). The likeliest one is this very save's
            // own primary redirect — the AI translating the title back to the
            // OLD primary slug — so it must not be deleted either: the slug is
            // DISCARDED, and the old handle (or the primary one) stays.
            if (value && handleContext) {
              const { storefrontPathFor } = await import("../seo/handle-redirect.shared");
              const path = storefrontPathFor(handleContext.resource, value, handleContext.blogHandle);
              const shadowed = path ? await pathHasRedirect(gateway, path) : false;
              if (shadowed === null) {
                // Could not tell: not a decision about this slug, so it is
                // not recorded as one — the next change event tries again.
                undelivered(entry);
                continue;
              }
              if (shadowed) value = "";
            }
            if (!value && entry.digest) discardedHandles.push(entry);
          }
          if (!value || !value.trim() || !entry.digest) {
            undelivered(entry);
            continue;
          }
          writes.push({
            entry,
            input: {
              key: entry.key,
              value,
              locale,
              translatableContentDigest: entry.digest,
            },
          });
        }
        if (writes.length === 0) continue;

        // `translationsRegister` addresses ONE resource, so a group spanning
        // several (a product's options, option values and metafields) writes
        // once per resource — still one AI request for the whole locale.
        const byResource = new Map<string, { ref: TranslationRef; writes: typeof writes }>();
        for (const write of writes) {
          const ref = refOf(params, write.entry);
          const group = byResource.get(ref.resourceId) ?? { ref, writes: [] };
          group.writes.push(write);
          byResource.set(ref.resourceId, group);
        }

        // The re-check of an entrance that did not author the change: ONE
        // bundled read per locale, immediately before the registers. A script
        // that writes the primary alt and then its own translations is
        // exactly the case - the AI request above took seconds, and what it
        // wrote meanwhile must not be translated and registered again.
        // PER KEY: a sub-resource translates `name` or `value`, an alt `alt`;
        // asking the default key for them read "empty" and let a translation
        // delivered meanwhile be overwritten.
        const recheckByKey = new Map<string, Map<string, { value: string; outdated: boolean | null; sourceDigest?: string | null }> | null>();
        // An entry proven by the digest alone (image alts) is re-checked on every
        // target: its value check replaces the `outdated` flag Shopify never sets.
        const anyDigestProof = writes.some((w) => w.entry.digestProof);
        if (params.recheckBeforeWrite || anyDigestProof) {
          const idsByKey = new Map<string, Set<string>>();
          for (const group of byResource.values()) {
            for (const write of group.writes) {
              const ids = idsByKey.get(write.entry.key) ?? new Set<string>();
              ids.add(group.ref.resourceId);
              idsByKey.set(write.entry.key, ids);
            }
          }
          for (const [key, ids] of idsByKey) {
            recheckByKey.set(key, await localeStatesOnShopify(gateway, [...ids], locale, key));
          }
        }

        for (const { ref, writes: resourceWrites } of byResource.values()) {
          if (params.recheckBeforeWrite || anyDigestProof) {
            const keep: typeof resourceWrites = [];
            for (const write of resourceWrites) {
              if (!params.recheckBeforeWrite && !write.entry.digestProof) {
                keep.push(write);
                continue;
              }
              const state = recheckByKey.get(write.entry.key)?.get(ref.resourceId);
              if (!state) {
                // Unknown: register nothing over a state we could not see. A
                // fill goes back on the retry list, a refresh to the fallback.
                undelivered(write.entry);
              } else if (
                write.entry.digestProof
                  ? !digestProofRefreshOwed(write.entry, state)
                  : write.entry.filled
                  ? !!state.value
                  : !!state.value && state.outdated === false
              ) {
                // Somebody delivered it meanwhile: owed nothing.
                alreadyDelivered.push(write.entry);
                if (
                  write.entry.digestProof &&
                  state.sourceDigest &&
                  write.entry.digest &&
                  state.sourceDigest !== write.entry.digest
                ) {
                  sourceMoved.push(write.entry);
                }
              } else {
                keep.push(write);
              }
            }
            if (keep.length === 0) continue;
            resourceWrites.splice(0, resourceWrites.length, ...keep);
          }
          // Re-checked HERE, not only at the top of the locale: a translation
          // save can land while the AI request for this very locale is in
          // flight — a menu rename plus its English title in one save is
          // exactly that — and with one locale the outer check never runs
          // again. Stopping before the write is the whole point of the rule.
          if (supersededByMerchant(ref.resourceId)) {
            logger.info("[StaleTranslations] Merchant saved mid-locale — not registering this resource", {
              context: "StaleTranslations",
              shop,
              resourceId: ref.resourceId,
              locale,
            });
            supersededEntries += resourceWrites.length;
            continue;
          }
          const { confirmedKeys, confirmedValues } = await registerAndVerify(
            gateway,
            ref.resourceId,
            resourceWrites.map((w) => w.input),
          );
          for (const { entry, input } of resourceWrites) {
            if (!confirmedKeys.has(input.key)) {
              // Shopify did not echo it back — treat it exactly like a failed
              // translation so the stale row is purged instead of being left
              // behind on the strength of an unverified write.
              undelivered(entry);
              continue;
            }
            // Shopify has CONFIRMED this write, so the entry is registered no
            // matter what the local mirror does. A DB error here must not push
            // it into `failed` — that list is purged, and purging a translation
            // Shopify just verified because our own database blinked is the one
            // outcome that loses merchant content. The next sync re-reads it
            // from Shopify anyway.
            registered.push(entry);
            // What Shopify STORED. For a `handle` that is load-bearing beyond
            // this write: the mirror row is where the NEXT repair reads the
            // "previous translated handle" its redirect is built from, so a
            // value Shopify normalised differently would later produce a
            // redirect FROM a path that was never live.
            const stored = confirmedValues.get(input.key) ?? input.value;
            if (isHandleEntry(entry)) {
              // The old foreign URL owes a redirect, and it is created from the
              // slug Shopify STORED, never the one submitted — the generic
              // write path silently skips a handle translation equal to the
              // primary handle, so a submitted value can describe an edit that
              // never happened (CLAUDE.md).
              const covered = await createHandleRedirect(
                gateway,
                params,
                handleContexts.get(tripleKey(ref.resourceId, locale, input.key)),
                stored,
              );
              if (!covered) redirectsMissing++;
            }
            try {
              await mirror.write(
                ref,
                locale,
                input.key,
                isHandleEntry(entry) ? stored : input.value,
                input.translatableContentDigest,
              );
            } catch (mirrorError: unknown) {
              const message =
                mirrorError instanceof Error ? mirrorError.message : String(mirrorError);
              notMirrored.push({
                resourceId: ref.resourceId,
                locale,
                key: input.key,
                error: message,
              });
              logger.warn("[StaleTranslations] Registered on Shopify but not mirrored locally", {
                context: "StaleTranslations",
                shop,
                resourceId: ref.resourceId,
                locale,
                key: input.key,
                error: message,
              });
            }
          }
        }
      } catch (error: unknown) {
        // Same rule as the chunk catch above, and this is the one that would
        // have done the damage: "falling back to removal" is exactly what a
        // budget refusal must never mean.
        if (isManagedRefusal(error)) throw error;
        logger.warn("[StaleTranslations] Auto-translation failed — falling back to removal", {
          context: "StaleTranslations",
          shop,
          resourceId,
          locale,
          error: error instanceof Error ? error.message : String(error),
        });
        for (const entry of localeEntries) {
          if (registered.includes(entry) || failed.includes(entry) || keptHandles.includes(entry)) {
            continue;
          }
          // Through `undelivered`, so a `handle` lands in the kept list rather
          // than in the one the caller purges: a provider error must not delete
          // a working foreign URL.
          undelivered(entry);
        }
      }

      processed += localeEntries.length;
      await db.task
        .update({
          where: { id: task.id },
          data: {
            processed,
            progress: Math.min(99, 10 + Math.round((processed / entries.length) * 89)),
          },
        })
        .catch(() => undefined);
    }

    // A run that could not register a single translation (no API key, provider
    // down, nothing echoed back) is a FAILED run — reporting it as completed
    // would hide the reason the merchant's fields came back untranslated. The
    // entries themselves are already queued for the purge either way.
    //
    // Standing down because the MERCHANT wrote is not that: the run did exactly
    // what it should, and a red task blaming it for their own save is a defect
    // report about nothing.
    const stoodDown =
      registered.length === 0 &&
      failed.length === 0 &&
      keptHandles.length === 0 &&
      (supersededByMerchant() || alreadyDelivered.length > 0 || supersededEntries > 0);
    // A run whose only undelivered entries are handles the slug rules threw
    // away ON PURPOSE did what it should: leaving the working old URL alone is
    // the designed outcome, and a red task for it is a defect report about
    // nothing. A handle kept for a TRANSIENT reason still counts as a failure.
    const onlyDeliberateDiscards =
      registered.length === 0 &&
      failed.length === 0 &&
      keptHandles.length > 0 &&
      keptHandles.every((entry) => discardedHandles.includes(entry));
    await acknowledgeKeptHandles(params, discardedHandles);
    const succeeded = registered.length > 0 || stoodDown || onlyDeliberateDiscards;
    // A run that registered on Shopify but could not write some of those rows
    // locally is NOT a clean success: every editor in this app reads the
    // mirror, so those translations are live and invisible.
    const status = succeeded
      ? notMirrored.length > 0 || redirectsMissing > 0
        ? "completed_with_errors"
        : "completed"
      : "failed";
    await db.task.update({
      where: { id: task.id },
      data: {
        status,
        progress: 100,
        processed: entries.length,
        completedAt: new Date(),
        ...(registered.length === 0 && !stoodDown && !onlyDeliberateDiscards
          ? // A CODE, like its sibling below: this runs detached from the
            // request that started it and has no merchant locale, so an
            // English sentence stored here reaches a German merchant in
            // English. `taskErrorText` renders it.
            { error: "translations_none_usable" }
          : redirectsMissing > 0
            ? // Before the mirror code: a dead link on the storefront outranks
              // a field this app shows empty until the next reload.
              { error: `handle_redirects_missing:${redirectsMissing}` }
          : notMirrored.length > 0
            ? // A machine CODE, not a sentence: this runs detached from the
              // request that started it and has no merchant locale, and the
              // raw exception behind it (a Prisma message, a GID) is for the
              // log, never for the Tasks tab. `taskErrorText` renders it.
              { error: `translations_not_mirrored:${notMirrored.length}` }
            : {}),
        result: JSON.stringify({
          retranslated: registered.length,
          purged: failed.length,
          // Reported rather than folded into `purged`: these are the opposite
          // of a purge — a handle translation deliberately left standing.
          ...(keptHandles.length > 0 ? { handlesKept: keptHandles.length } : {}),
          ...(alreadyDelivered.length > 0 ? { alreadyDelivered: alreadyDelivered.length } : {}),
          ...(notMirrored.length > 0 ? { notMirrored: notMirrored.length } : {}),
          ...(redirectsMissing > 0 ? { redirectsMissing } : {}),
        }),
      },
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if (isManagedRefusal(error)) {
      // The run stood down rather than failing. The Task row says so with its
      // own status — a red task blaming the automation for a budget the
      // merchant can top up is a defect report about nothing — and the throw
      // is re-raised so the wrapper answers `startFailed` and NOTHING is
      // purged (§6a rule 1, §3a rule 5).
      const refusedCode = `managed_ai_refused:${(error as { reason?: string }).reason ?? "unknown"}`;
      await db.task
        .update({
          where: { id: task.id },
          data: {
            status: "completed_with_errors",
            completedAt: new Date(),
            error: refusedCode,
          },
        })
        .catch(() => undefined);
      // Folded only for a RETRY run: the nightly sweep is what can produce
      // hundreds of these, and no client watches its Task ids. A run an
      // in-app save started hands its id to the page's watcher, and a
      // deleted row reads there as "not started yet" — a five-minute stall
      // before the grid reloads — so that row is kept.
      if (params.retryId) await foldManagedRefusalTask(db, shop, task.id, refusedCode);
      logger.warn("[StaleTranslations] Auto-translation stood down — stale rows KEPT", {
        context: "StaleTranslations",
        shop,
        resourceId,
        reason: (error as { reason?: string }).reason,
      });
      throw error;
    }
    await db.task
      .update({
        where: { id: task.id },
        data: { status: "failed", completedAt: new Date(), error: message.substring(0, 1000) },
      })
      .catch(() => undefined);
    logger.warn("[StaleTranslations] Auto-translation run failed", {
      context: "StaleTranslations",
      shop,
      resourceId,
      error: message,
    });
    for (const entry of entries) {
      if (registered.includes(entry) || failed.includes(entry) || keptHandles.includes(entry)) {
        continue;
      }
      // Through `undelivered`, not straight into `failed`: this sweep is what
      // decides the fate of everything the run did not reach, and a `handle`
      // swept into the purge is the broken foreign URL the whole option exists
      // to avoid.
      undelivered(entry);
    }
  }

  return { registered, failed, kept: keptHandles, alreadyDelivered, sourceMoved };
}

/**
 * ONE refusal row per (shop, reason) per UTC day, the same rule as the
 * pre-check stand-down (`recordManagedStandDown`): every resource a refused
 * budget meets would otherwise leave its own identical row, and a Tasks tab
 * full of them hides the one the merchant needs. The first row of the day stays
 * (it is terminal, so a watcher holding its id gets its answer); a later one is
 * removed — a watcher holding THAT id treats the missing row like a run that
 * never started and gives up on its silence bound. Best-effort, never throws.
 */
async function foldManagedRefusalTask(
  db: typeof import("../../db.server").db,
  shop: string,
  taskId: string,
  code: string,
): Promise<void> {
  try {
    const now = new Date();
    const startOfUtcDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const own = await db.task.findUnique({ where: { id: taskId }, select: { createdAt: true } });
    if (!own) return;
    // Only a STRICTLY OLDER row (ties broken by id) lets this one go. "Any
    // other row" let two runs refused in the same moment each find the other
    // and each delete itself — the day then kept no refusal row at all.
    const earlier = await db.task.findFirst({
      where: {
        shop,
        type: "translation",
        fieldType: "autoTranslateExternalChange",
        error: code,
        createdAt: { gte: startOfUtcDay },
        OR: [
          { createdAt: { lt: own.createdAt } },
          { createdAt: own.createdAt, id: { lt: taskId } },
        ],
      },
      select: { id: true },
    });
    if (earlier) await db.task.delete({ where: { id: taskId } });
  } catch {
    // A duplicate row is noise, not harm.
  }
}

/**
 * The keyword-aware clause for ONE target locale, or undefined when the shop
 * switched that off or tracks no keyword for it. Without this the auto
 * re-translation would be the ONE translate path in the app that ignores
 * `AISettings.keywordAwareTranslation` — and the glossary (applied inside
 * translateFields) would be honoured while the keywords silently were not.
 */
async function keywordDirectiveFor(
  shop: string,
  resourceId: string,
  locale: string,
  keywordAwareTranslation: boolean,
): Promise<string | undefined> {
  if (!keywordAwareTranslation) return undefined;
  try {
    const { db } = await import("../../db.server");
    const { getItemKeywords } = await import("../seo/keywords.service");
    const { keywordTranslationDirective } = await import("../seo/keyword-translation-prompt");
    const { localeName } = await import("../../../src/services/ai.service");
    const rows = await getItemKeywords(db, shop, resourceId, locale);
    const primary = rows.find((r) => r.role === "primary")?.keyword ?? null;
    if (!primary) return undefined;
    return (
      keywordTranslationDirective({
        locale,
        localeName: localeName(locale),
        primary,
        secondaries: rows.filter((r) => r.role === "secondary").map((r) => r.keyword),
      }) || undefined
    );
  } catch {
    // A keyword lookup must never cost the merchant the translation — worst
    // case this locale is translated the literal way (same rule as
    // shopify-content.service.ts).
    return undefined;
  }
}

/**
 * translation key → UI field name, first field wins. `body_html` maps back to
 * `description` (and ShopPolicy's `body` likewise) because the AI prompt
 * labels fields by that name and `sanitizePromptInput` allows newlines for it.
 */
function invertFieldMap(map: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [field, key] of Object.entries(map)) {
    if (out[key] === undefined) out[key] = field;
  }
  return out;
}
