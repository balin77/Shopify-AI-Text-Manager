/**
 * Background Sync Service
 *
 * Synchronizes Pages, Policies, and Themes from Shopify to local PostgreSQL database.
 * This service is used by the sync scheduler for content types without webhook support.
 */

import { ShopifyApiGateway } from './shopify-api-gateway.service';
import { logger } from '~/utils/logger.server';
import type { ShopifyGraphQLClient, ShopLocale, ShopifyTranslation, ResolvedTranslation, ProgressCallback, PrimaryContentMap } from './sync-types';
import type { MarketInfo } from '~/types/content-editor.types';
import { fetchShopLocales, fetchAllTranslations, fetchShopMarkets, fetchedMarketLayers, marketLayersForLocale, translationWriteScope } from './sync-utils';
import { extractThemeIdFromResourceId } from '~/utils/theme-id';
import { translationForeignLocales, holdProvenMoveDigests } from '~/services/translations/stale-translations.shared';
import { db } from '../db.server';
import { getSyncScope, canAccessContentType, type Plan } from '../utils/planUtils';
import { ContentSyncService } from './content-sync.service';
import { stripLiquid } from '../utils/liquid-strip';
import {
  PAGE_ATTRIBUTE_SELECTION,
  pageAttributeColumns,
  type ShopifyPageAttributes,
} from './attribute-sync.shared';

/** A single translatable content item from Shopify */
interface TranslatableContentItem {
  key: string;
  value: string | null;
  digest: string | null;
  locale: string;
}

/** Page data from Shopify GraphQL */
interface ShopifyPageData extends ShopifyPageAttributes {
  id: string;
  title: string;
  handle: string;
  body: string | null;
  updatedAt: string;
  seoTitle?: { value: string } | null;
  seoDescription?: { value: string } | null;
}

/** Policy data from Shopify GraphQL */
interface ShopifyPolicyData {
  id: string;
  type: string;
  title: string;
  body: string | null;
  url: string | null;
}

/** Theme translatable content item with group metadata */
interface ThemeContentItem extends TranslatableContentItem {
  _groupId: string;
  _groupName: string;
  _groupIcon: string;
  /** APP_EMBED only: true when the embed belongs to our own app (see isOwnAppEmbedType). */
  _appEmbedOwned?: boolean;
}

/** Theme translatable resource from Shopify */
interface ThemeResource {
  resourceId: string;
  translatableContent: TranslatableContentItem[];
}

// ============================================================================
// Theme key-to-group mapping (shared between initial sync and per-group reload)
// ============================================================================

export interface KeyPatternConfig {
  pattern: RegExp;
  name: string;
  groupId: string;
  icon: string;
  extractSubgroup?: boolean;
}

// Ordering matters: more specific patterns MUST precede the generic prefix they
// share (e.g. shopify.checkout.* before shopify.*, templates.404.* before
// templates.*). The matcher takes the first hit and stops.
export const THEME_KEY_PATTERNS: KeyPatternConfig[] = [
  // ── JSON template sections (section.*) ──
  { pattern: /^section\.article\./, name: 'Article', groupId: 'article', icon: '📝' },
  { pattern: /^section\.blog\./, name: 'Blog', groupId: 'blog_theme', icon: '📝' },
  { pattern: /^section\.collection\./, name: 'Collection', groupId: 'collection', icon: '📂' },
  { pattern: /^section\.index\./, name: 'Index Page', groupId: 'index', icon: '🏠' },
  { pattern: /^section\.password\./, name: 'Password Page', groupId: 'password', icon: '🔒' },
  { pattern: /^section\.product\./, name: 'Product', groupId: 'product', icon: '🛍️' },
  { pattern: /^section\.page\.([^.]+)\./, name: 'Pages', groupId: 'pages', icon: '📄', extractSubgroup: true },

  // ── JSON template top-level keys (templates.*) ──
  { pattern: /^templates\.404\./, name: '404', groupId: 'tpl_404', icon: '🚫' },
  { pattern: /^templates\.list-collections\./, name: 'List Collections', groupId: 'tpl_list_coll', icon: '📂' },

  { pattern: /^collections\.json\./, name: 'Collections Template', groupId: 'collections_template', icon: '📋' },
  { pattern: /^group\.json\./, name: 'Theme Groups', groupId: 'groups', icon: '🎨' },
  { pattern: /^bar\./, name: 'Announcement Bars', groupId: 'bars', icon: '📢' },

  // ── shopify.* namespace (LOCALE_CONTENT: checkout + system strings, ~2590 keys) ──
  { pattern: /^shopify\.checkout\./, name: 'Checkout & System', groupId: 'shopify_checkout', icon: '🛒' },
  { pattern: /^shopify\.customer_accounts\./, name: 'Customer Accounts (Shopify)', groupId: 'shopify_customer_accounts', icon: '👥' },
  { pattern: /^shopify\.email_marketing\./, name: 'Email Marketing', groupId: 'shopify_email_marketing', icon: '✉️' },
  { pattern: /^shopify\.subscriptions\./, name: 'Subscriptions', groupId: 'shopify_subscriptions', icon: '🔁' },
  { pattern: /^shopify\.sentence\./, name: 'Sentence connectors', groupId: 'shopify_sentence', icon: '✏️' },
  { pattern: /^shopify\./, name: 'Shopify (other)', groupId: 'shopify_other', icon: '🏬' },

  // ── LOCALE_CONTENT top-level prefixes (Theme-Standardinhalte) ──
  { pattern: /^accessibility\./, name: 'Accessibility', groupId: 'accessibility', icon: '♿' },
  { pattern: /^accounts\./, name: 'Accounts', groupId: 'accounts', icon: '👤' },
  { pattern: /^announcement_bar\./, name: 'Announcement Bar', groupId: 'announcement_bar', icon: '📢' },
  { pattern: /^blogs\./, name: 'Blogs', groupId: 'blogs_theme', icon: '📝' },
  { pattern: /^customer_accounts\./, name: 'Customer Accounts', groupId: 'customer_accounts', icon: '👥' },
  { pattern: /^customer\./, name: 'Customer', groupId: 'customer', icon: '👤' },
  { pattern: /^general\./, name: 'General', groupId: 'general', icon: '🔧' },
  { pattern: /^gift_cards?\./, name: 'Gift Cards', groupId: 'gift_cards', icon: '🎁' },
  { pattern: /^localization\./, name: 'Localization', groupId: 'localization', icon: '🌍' },
  { pattern: /^newsletter\./, name: 'Newsletter', groupId: 'newsletter', icon: '📰' },
  { pattern: /^onboarding\./, name: 'Onboarding', groupId: 'onboarding', icon: '🚀' },
  { pattern: /^products\./, name: 'Products', groupId: 'products_theme', icon: '🛍️' },
  { pattern: /^recipient\./, name: 'Recipient', groupId: 'recipient', icon: '👥' },
  { pattern: /^sections\./, name: 'Sections', groupId: 'sections_theme', icon: '🧩' },
  { pattern: /^templates\./, name: 'Templates', groupId: 'templates_theme', icon: '📋' },

  { pattern: /^Settings Categories:/, name: 'Settings', groupId: 'settings', icon: '⚙️' },
];

/** Determine which groupId a translatable key belongs to (same logic as initial sync) */
export function getGroupIdForKey(key: string): string {
  for (const patternConfig of THEME_KEY_PATTERNS) {
    const match = key.match(patternConfig.pattern);
    if (match) {
      if (patternConfig.extractSubgroup && match[1]) {
        return `page_${match[1]}`;
      }
      return patternConfig.groupId;
    }
  }
  // Unmatched: group by prefix (mirrors initial sync logic)
  if (key.startsWith('section.')) {
    const parts = key.split('.');
    if (parts.length >= 2 && parts[1]) {
      return `misc_section_${parts[1]}`;
    }
  } else if (key.includes('.')) {
    return `misc_${key.split('.')[0]}`;
  } else {
    return `misc_${key.split(/[:\s]/)[0] || 'other'}`;
  }
  return 'misc_other';
}

/**
 * App-embed translatable keys look like `block.<blockId>.<setting>`. All keys
 * within one ONLINE_STORE_THEME_APP_EMBED resource share the same <blockId>,
 * which matches an entry under `current.blocks` in settings_data.json. Returns
 * the first blockId found, or null when the keys don't follow this shape.
 */
export function extractAppEmbedBlockId(content: { key: string }[]): string | null {
  for (const item of content) {
    const m = item.key.match(/^block\.([^.]+)\./);
    if (m) return m[1];
  }
  return null;
}

/**
 * Group key for one app-embed block. Keyed by the blockId (unique per block and
 * shared by all of that block's `block.<blockId>.<setting>` keys) — NOT by the
 * resourceId. Shopify returns one translatable resource per block, but the
 * resourceIds of two blocks belonging to the SAME app differ only after the
 * "?"; truncating at "?" (the old behaviour) collapsed every block of an app
 * into a single entry (e.g. the variant-gallery block was swallowed by the
 * locale-switcher entry). Falls back to the resourceId tail only for content
 * that does not follow the `block.*` shape.
 */
export function appEmbedGroupId(resourceId: string, blockId: string | null): string {
  if (blockId) return `app_embed_${blockId}`;
  const shortId = resourceId.split('/').pop()?.split('?')[0] || resourceId;
  return `app_embed_${shortId}`;
}

/** "contentpilot-ai" / "language_and_currency" → "Contentpilot Ai" / "Language And Currency". */
function titleizeHandle(handle: string): string {
  return handle
    .replace(/[-_]+/g, ' ')
    .split(' ')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/**
 * Turn an app-block `type` (`shopify://apps/<app>/blocks/<block>/<uuid>`) into a
 * human label like "Contentpilot Ai – Language And Currency". Names are derived
 * from handles (the storefront-pretty title lives in the app's extension schema,
 * not in the Admin API), so they're recognizable but not pixel-perfect. Returns
 * null when the type isn't an app block.
 */
export function prettifyAppEmbedType(type: unknown): string | null {
  if (typeof type !== 'string') return null;
  const m = type.match(/^shopify:\/\/apps\/([^/]+)\/blocks\/([^/]+)\//);
  if (!m) return null;
  const app = titleizeHandle(m[1]);
  const block = titleizeHandle(m[2]);
  return block ? `${app} – ${block}` : app;
}

// Whether an app-embed block `type` belongs to OUR app — lives in an
// import-free module so pure readers can share it; re-exported here.
export { isOwnAppEmbedType } from "./app-embed-type.shared";
import { isOwnAppEmbedType } from "./app-embed-type.shared";

export interface SyncStats {
  pages: number;
  policies: number;
  themes: number;
  metaobjects: number;
  articles: number;
  menus: number;
  system: number;
  delivery: number;
  onlineStoreExtras: number;
  sellingPlans: number;
  cookieBanner: number;
  total: number;
  duration: number;
}

// Per-shop in-flight full-theme-sync promises. A full theme sync runs an
// aggressive cross-group cleanup, so two concurrent runs for the same shop must
// not interleave — concurrent callers coalesce onto the in-flight run. Keyed by
// shop; entries are always removed on settle (see syncAllThemes).
const inFlightThemeSyncs = new Map<string, Promise<number>>();

/**
 * An abort is not a sync failure. The initial-sync orchestrator asserts the
 * abort signal from INSIDE the progress callback, so a `throw` can surface in
 * any try block that reports progress — where a plain `catch` would log it as
 * "resource type failed", skip orphan cleanup, and (on a single-type domain)
 * let the empty-result health check raise a bogus data-loss error at the
 * merchant. Every catch that wraps an onProgress call re-throws through this.
 */
/**
 * The full theme sync records a failed translation read per LAYER: a market
 * (whole — the historic rule) or the GLOBAL layer of one locale. A failed read
 * is not a removal, so rows of a failed layer are never stale-deleted.
 */
function failedLayerTag(locale: string, marketId: string): string {
  return marketId ? `m:${marketId}` : `g:${locale}`;
}

function isFailedLayer(failed: ReadonlySet<string>, locale: string, marketId: string): boolean {
  return failed.has(failedLayerTag(locale, marketId));
}

function isAbortError(error: unknown): boolean {
  return !!error && (error as { name?: string }).name === "AbortError";
}

export class BackgroundSyncService {
  private gateway: ShopifyApiGateway;

  /** Markets memo — loaded once per service instance (one instance ≈ one sync run). */
  private marketsPromise: Promise<MarketInfo[]> | null = null;

  constructor(
    private admin: ShopifyGraphQLClient,
    private shop: string
  ) {
    // Initialize API gateway for rate-limited requests
    // The gateway handles:
    // - Rate limiting (10 requests/second)
    // - Automatic retry with exponential backoff
    // - Request queuing
    // - Throttle error detection (THROTTLED, 429)
    this.gateway = new ShopifyApiGateway(admin, shop);
  }

  /** Shop markets for the market-aware read-back; [] when scope/markets missing. */
  private getMarkets(): Promise<MarketInfo[]> {
    if (!this.marketsPromise) {
      this.marketsPromise = fetchShopMarkets(this.gateway.graphql.bind(this.gateway));
    }
    return this.marketsPromise;
  }

  // ============================================
  // PAGES SYNC
  // ============================================

  /**
   * Sync all pages with their translations (respects plan limit if provided)
   */
  async syncAllPages(maxCount?: number, onProgress?: ProgressCallback): Promise<number> {
    logger.debug(`[BackgroundSync] Syncing all pages for shop: ${this.shop}`);
    if (maxCount !== undefined) {
      logger.debug(`[BackgroundSync] Plan limit: ${maxCount} pages`);
    }

    // If limit is 0, skip pages entirely
    if (maxCount === 0) {
      logger.debug(`[BackgroundSync] Pages disabled for this plan, skipping`);
      return 0;
    }

    try {
      const { db } = await import("../db.server");

      // 1. Fetch all pages from Shopify
      const pagesResponse = await this.gateway.graphql(
        `#graphql
          query getPages {
            pages(first: 250) {
              edges {
                node {
                  id
                  title
                  handle
                  body
                  updatedAt${PAGE_ATTRIBUTE_SELECTION}
                  seoTitle: metafield(namespace: "global", key: "title_tag") { value }
                  seoDescription: metafield(namespace: "global", key: "description_tag") { value }
                }
              }
            }
          }`
      );

      const pagesData = await pagesResponse.json();

      // Health check: detect API errors or malformed responses
      if (pagesData.errors || !pagesData.data?.pages) {
        logger.error('[BackgroundSync] 🔴 Shopify API returned errors for pages query, aborting to prevent data loss', {
          errors: pagesData.errors,
          hasData: !!pagesData.data,
        });
        throw new Error('Shopify API error during pages sync - aborting to prevent data loss');
      }

      let pages: ShopifyPageData[] = pagesData.data.pages.edges?.map((e: { node: ShopifyPageData }) => e.node) || [];

      logger.debug(`[BackgroundSync] Found ${pages.length} pages from Shopify`);

      // Health check: refuse to wipe local data when Shopify returns empty
      if (pages.length === 0) {
        const localPageCount = await db.page.count({ where: { shop: this.shop } });
        if (localPageCount > 0) {
          logger.error(`[BackgroundSync] 🔴 ABORTING page sync: Shopify returned 0 pages but ${localPageCount} exist locally. Possible API outage.`);
          throw new Error(`Shopify returned 0 pages but ${localPageCount} exist locally - aborting to prevent data loss`);
        }
        logger.debug(`[BackgroundSync] No pages in Shopify and none locally - nothing to do`);
        return 0;
      }

      // Apply plan limit if specified
      if (maxCount !== undefined && maxCount > 0 && pages.length > maxCount) {
        logger.debug(`[BackgroundSync] Limiting to ${maxCount} pages (found ${pages.length})`);
        pages = pages.slice(0, maxCount);
      }

      // 2. Cleanup: Delete pages that no longer exist in Shopify (using transaction)
      const shopifyPageIds = pages.map((p) => p.id);

      {
        // Use transaction to ensure both deletes succeed or fail together
        const { deletedPagesCount, deletedTranslationsCount } = await db.$transaction(async (tx) => {
          // Find stale page IDs for THIS shop before deleting
          const stalePages = await tx.page.findMany({
            where: {
              shop: this.shop,
              id: { notIn: shopifyPageIds }
            },
            select: { id: true }
          });
          const stalePageIds = stalePages.map(p => p.id);

          const deletedPages = await tx.page.deleteMany({
            where: {
              shop: this.shop,
              id: { notIn: shopifyPageIds }
            }
          });

          let translationsCount = 0;
          if (stalePageIds.length > 0) {
            const deletedTranslations = await tx.contentTranslation.deleteMany({
              where: {
                shop: this.shop,
                resourceType: "Page",
                resourceId: { in: stalePageIds }
              }
            });
            translationsCount = deletedTranslations.count;
            // FK-less like the translations: the primary digest baseline of a
            // resource Shopify no longer has is removed with it.
            await tx.primaryDigestBaseline.deleteMany({
              where: { shop: this.shop, resourceId: { in: stalePageIds } }
            });
            await tx.autoTranslateRetry.deleteMany({
              where: { shop: this.shop, resourceId: { in: stalePageIds } }
            });
          }

          return {
            deletedPagesCount: deletedPages.count,
            deletedTranslationsCount: translationsCount
          };
        });

        if (deletedPagesCount > 0) {
          logger.debug(`[BackgroundSync] 🗑️ Deleted ${deletedPagesCount} pages that no longer exist in Shopify`);
        }
        if (deletedTranslationsCount > 0) {
          logger.debug(`[BackgroundSync] 🗑️ Deleted ${deletedTranslationsCount} orphaned page translations`);
        }
      }

      // 3. Fetch shop locales + markets (market-aware read-back)
      const locales = await fetchShopLocales(this.gateway.graphql.bind(this.gateway));
      const nonPrimaryLocales = locales.filter((l) => !l.primary);
      const markets = await this.getMarkets();

      // 4. Sync each page
      let pageIndex = 0;
      for (const page of pages) {
        pageIndex++;
        if (onProgress) {
          onProgress(pageIndex, pages.length, `Syncing page ${pageIndex}/${pages.length}`);
        }
        await this.syncSinglePageInternal(page, nonPrimaryLocales, markets);
      }

      logger.debug(`[BackgroundSync] ✓ Successfully synced ${pages.length} pages`);
      return pages.length;
    } catch (error: unknown) {
      logger.error('[BackgroundSync] Error syncing pages:', error);
      throw error;
    }
  }

  /**
   * Sync a single page by ID (public method for manual reload)
   */
  async syncSinglePage(pageId: string): Promise<Record<string, unknown>> {
    const gid = pageId.startsWith("gid://")
      ? pageId
      : `gid://shopify/OnlineStorePage/${pageId}`;

    logger.debug(`[BackgroundSync] Manual sync for page: ${gid}`);

    const { db } = await import("../db.server");

    // Fetch page data from Shopify
    const pageResponse = await this.gateway.graphql(
      `#graphql
        query getPage($id: ID!) {
          page(id: $id) {
            id
            title
            handle
            body
            updatedAt${PAGE_ATTRIBUTE_SELECTION}
            seoTitle: metafield(namespace: "global", key: "title_tag") { value }
            seoDescription: metafield(namespace: "global", key: "description_tag") { value }
          }
        }`,
      { variables: { id: gid } }
    );

    const pageDataResponse = await pageResponse.json();
    const pageData: ShopifyPageData | undefined = pageDataResponse.data?.page;

    if (!pageData) {
      throw new Error(`Page ${gid} not found in Shopify`);
    }

    // Fetch locales + markets
    const locales = await fetchShopLocales(this.gateway.graphql.bind(this.gateway));
    const nonPrimaryLocales = locales.filter((l) => !l.primary);
    const markets = await this.getMarkets();

    // Sync the page. `reconcileTranslations` — this is the explicit per-page
    // reload, i.e. "tell me what changed in Shopify", so stale foreign
    // translations of a primary text that changed there are repaired too
    // (services/translations/stale-translation-sync.server.ts). syncAllPages
    // deliberately does NOT pass it.
    await this.syncSinglePageInternal(pageData, nonPrimaryLocales, markets, {
      reconcileTranslations: true,
    });

    // Return fresh data from database
    const page = await db.page.findUnique({
      where: {
        shop_id: {
          shop: this.shop,
          id: gid,
        },
      },
    });

    const translations = await db.contentTranslation.findMany({
      where: {
        shop: this.shop,
        resourceId: gid,
        resourceType: "Page",
      },
    });

    return {
      ...page,
      translations,
    };
  }

  /**
   * Sync a single page with translations (internal method)
   * Uses a transaction to ensure data consistency
   */
  private async syncSinglePageInternal(
    pageData: ShopifyPageData,
    nonPrimaryLocales: ShopLocale[],
    markets: MarketInfo[] = [],
    options: { reconcileTranslations?: boolean } = {},
  ): Promise<void> {
    const { db } = await import("../db.server");

    // Fetch translations for all non-primary locales (outside transaction - API calls)
    const failedMarketIds = new Set<string>();
    // Global twin of failedMarketIds: a locale whose read failed keeps its
    // rows and stays out of the fill (sync-utils translationWriteScope).
    const failedGlobalLocales = new Set<string>();
    const primaryContent: PrimaryContentMap = {};
    const allTranslations = await fetchAllTranslations(this.gateway.graphql.bind(this.gateway),
      pageData.id,
      nonPrimaryLocales,
      "Page",
      markets,
      failedMarketIds,
      primaryContent,
      failedGlobalLocales
    );

    // Stale-translation baseline, read BEFORE the transaction below overwrites
    // the digests it is compared against (see ProductSyncService.syncProduct).
    const previousDigests = options.reconcileTranslations
      ? await (await import("./translations/stale-translation-sync.server")).loadPreviousTranslationDigests(
          this.shop,
          pageData.id,
          "Page",
        )
      : {};

    // Prepare current keys for cleanup (marketId is part of the row identity)
    const currentKeys = allTranslations.map((t) => ({ key: t.key, locale: t.locale, marketId: t.marketId || "" }));
    // Cleanup is SCOPED to the layers this run SUCCESSFULLY fetched: when
    // loadMarkets degraded to [] (missing scope / API error) or a market's
    // fetch errored, that market's rows must survive. Upserts of fresh rows
    // from a partially failed market stay harmless (no delete involved).
    const scope = translationWriteScope(markets.filter((m) => !failedMarketIds.has(m.id)), failedGlobalLocales);

    // PLAN_CONTENT_CREATION Phase 0. `{}` when the response did not carry the
    // attribute block — the stored values (and attributesSyncedAt) then stay
    // untouched instead of being overwritten with the migration defaults.
    const attributes = pageAttributeColumns(pageData);

    // Use transaction to ensure all-or-nothing data consistency
    await db.$transaction(async (tx) => {
      // Upsert page
      await tx.page.upsert({
        where: {
          shop_id: {
            shop: this.shop,
            id: pageData.id,
          },
        },
        create: {
          id: pageData.id,
          shop: this.shop,
          title: pageData.title,
          body: pageData.body || "",
          handle: pageData.handle,
          seoTitle: pageData.seoTitle?.value ?? null,
          seoDescription: pageData.seoDescription?.value ?? null,
          ...attributes,
          shopifyUpdatedAt: new Date(pageData.updatedAt),
          lastSyncedAt: new Date(),
        },
        update: {
          title: pageData.title,
          body: pageData.body || "",
          handle: pageData.handle,
          seoTitle: pageData.seoTitle?.value ?? null,
          seoDescription: pageData.seoDescription?.value ?? null,
          ...attributes,
          shopifyUpdatedAt: new Date(pageData.updatedAt),
          lastSyncedAt: new Date(),
        },
      });

      // This sync does not reconcile, so it must not consume the digest evidence
      // the nightly drift sweep compares against (holdProvenMoveDigests). Read
      // inside the transaction, right before the upserts.
      const toStore = options.reconcileTranslations
        ? allTranslations
        : holdProvenMoveDigests(
            allTranslations,
            await (await import("./translations/stale-translation-sync.server")).loadDigestsToHold(
              this.shop,
              pageData.id,
              "Page",
              tx,
            ),
            primaryContent,
          );

      // Upsert translations instead of delete+create to prevent accumulation
      for (const t of toStore) {
        await tx.contentTranslation.upsert({
          where: {
            shop_resourceId_key_locale_marketId: {
              shop: this.shop,
              resourceId: pageData.id,
              key: t.key,
              locale: t.locale,
              marketId: t.marketId || "",
            },
          },
          create: {
            shop: this.shop,
            resourceId: pageData.id,
            resourceType: "Page",
            key: t.key,
            value: t.value,
            locale: t.locale,
            digest: t.digest || null,
            marketId: t.marketId || "",
          },
          update: {
            value: t.value,
            digest: t.digest || null,
            updatedAt: new Date(),
          },
        });
      }

      // Delete translations that no longer exist — only within fetched layers
      if (currentKeys.length > 0) {
        await tx.contentTranslation.deleteMany({
          where: {
            shop: this.shop,
            resourceId: pageData.id,
            resourceType: "Page",
            AND: [
              scope.where,
              { NOT: { OR: currentKeys.map(({ key, locale, marketId }) => ({ key, locale, marketId })) } },
            ],
          },
        });
      } else {
        // No translations from Shopify - delete all (within fetched layers)
        await tx.contentTranslation.deleteMany({
          where: {
            shop: this.shop,
            resourceId: pageData.id,
            resourceType: "Page",
            ...scope.where,
          },
        });
      }
    });

    // Stale-translation reconciliation (explicit per-page reload only) —
    // best-effort, never fails the sync.
    if (options.reconcileTranslations) {
      const { reconcileStaleTranslations } = await import("./translations/stale-translation-sync.server");
      await reconcileStaleTranslations({
        client: this.gateway,
        shop: this.shop,
        resourceId: pageData.id,
        resourceType: "Page",
        contentKind: "page",
        resourceTitle: pageData.title,
        translations: allTranslations,
        primaryContent,
        previousDigests,
        // The FILL: a key this sync proved moved is translated into every
        // published language, not only into the ones that already carried a
        // translation (stale-translations.shared.ts).
        // A locale whose read FAILED is not an empty one — see unreadLocales.
        foreignLocales: translationForeignLocales(nonPrimaryLocales),
        unreadLocales: [...failedGlobalLocales],
      });
    }
  }

  // ============================================
  // POLICIES SYNC
  // ============================================

  /**
   * Sync all shop policies with their translations
   */
  async syncAllPolicies(onProgress?: ProgressCallback): Promise<number> {
    logger.debug(`[BackgroundSync] Syncing all policies for shop: ${this.shop}`);

    try {
      const { db } = await import("../db.server");

      // 1. Fetch all policies from Shopify
      const policiesResponse = await this.gateway.graphql(
        `#graphql
          query getShopPolicies {
            shop {
              shopPolicies {
                id
                type
                title
                body
                url
              }
            }
          }`
      );

      const policiesData = await policiesResponse.json();

      // Health check: detect API errors or malformed responses
      if (policiesData.errors || !policiesData.data?.shop?.shopPolicies) {
        logger.error('[BackgroundSync] 🔴 Shopify API returned errors for policies query, aborting to prevent data loss', {
          errors: policiesData.errors,
          hasData: !!policiesData.data,
        });
        throw new Error('Shopify API error during policies sync - aborting to prevent data loss');
      }

      const policies: ShopifyPolicyData[] = policiesData.data.shop.shopPolicies;

      logger.debug(`[BackgroundSync] Found ${policies.length} policies from Shopify`);

      // Health check: refuse to wipe local data when Shopify returns empty
      if (policies.length === 0) {
        const localPolicyCount = await db.shopPolicy.count({ where: { shop: this.shop } });
        if (localPolicyCount > 0) {
          logger.error(`[BackgroundSync] 🔴 ABORTING policy sync: Shopify returned 0 policies but ${localPolicyCount} exist locally. Possible API outage.`);
          throw new Error(`Shopify returned 0 policies but ${localPolicyCount} exist locally - aborting to prevent data loss`);
        }
        logger.debug(`[BackgroundSync] No policies in Shopify and none locally - nothing to do`);
        return 0;
      }

      // 2. Cleanup: Delete policies that no longer exist in Shopify (using transaction)
      const shopifyPolicyIds = policies.map((p) => p.id);

      {
        // Use transaction to ensure both deletes succeed or fail together
        const { deletedPoliciesCount, deletedTranslationsCount } = await db.$transaction(async (tx) => {
          // Find stale policy IDs for THIS shop before deleting
          const stalePolicies = await tx.shopPolicy.findMany({
            where: {
              shop: this.shop,
              id: { notIn: shopifyPolicyIds }
            },
            select: { id: true }
          });
          const stalePolicyIds = stalePolicies.map(p => p.id);

          const deletedPolicies = await tx.shopPolicy.deleteMany({
            where: {
              shop: this.shop,
              id: { notIn: shopifyPolicyIds }
            }
          });

          let translationsCount = 0;
          if (stalePolicyIds.length > 0) {
            const deletedTranslations = await tx.contentTranslation.deleteMany({
              where: {
                shop: this.shop,
                resourceType: "ShopPolicy",
                resourceId: { in: stalePolicyIds }
              }
            });
            translationsCount = deletedTranslations.count;
            // FK-less like the translations: the primary digest baseline of a
            // resource Shopify no longer has is removed with it.
            await tx.primaryDigestBaseline.deleteMany({
              where: { shop: this.shop, resourceId: { in: stalePolicyIds } }
            });
            await tx.autoTranslateRetry.deleteMany({
              where: { shop: this.shop, resourceId: { in: stalePolicyIds } }
            });
          }

          return {
            deletedPoliciesCount: deletedPolicies.count,
            deletedTranslationsCount: translationsCount
          };
        });

        if (deletedPoliciesCount > 0) {
          logger.debug(`[BackgroundSync] 🗑️ Deleted ${deletedPoliciesCount} policies that no longer exist in Shopify`);
        }
        if (deletedTranslationsCount > 0) {
          logger.debug(`[BackgroundSync] 🗑️ Deleted ${deletedTranslationsCount} orphaned policy translations`);
        }
      }

      // 3. Fetch shop locales + markets (market-aware read-back)
      const locales = await fetchShopLocales(this.gateway.graphql.bind(this.gateway));
      const nonPrimaryLocales = locales.filter((l) => !l.primary);
      const markets = await this.getMarkets();

      // 4. Sync each policy
      let policyIndex = 0;
      for (const policy of policies) {
        policyIndex++;
        if (onProgress) {
          onProgress(policyIndex, policies.length, `Syncing policy ${policyIndex}/${policies.length}`);
        }
        await this.syncSinglePolicyInternal(policy, nonPrimaryLocales, markets);
      }

      logger.debug(`[BackgroundSync] ✓ Successfully synced ${policies.length} policies`);
      return policies.length;
    } catch (error: unknown) {
      logger.error('[BackgroundSync] Error syncing policies:', error);
      throw error;
    }
  }

  /**
   * Sync a single policy by ID or type (public method for manual reload)
   */
  async syncSinglePolicy(policyIdOrType: string): Promise<Record<string, unknown>> {
    // Policy can be identified by GID or by type (e.g., "PRIVACY_POLICY")
    const isType = !policyIdOrType.startsWith("gid://");

    logger.debug(`[BackgroundSync] Manual sync for policy: ${policyIdOrType}`);

    const { db } = await import("../db.server");

    // Fetch all policies to find the one we need
    const policiesResponse = await this.gateway.graphql(
      `#graphql
        query getShopPolicies {
          shop {
            shopPolicies {
              id
              type
              title
              body
              url
            }
          }
        }`
    );

    const policiesData = await policiesResponse.json();
    const policies: ShopifyPolicyData[] = policiesData.data?.shop?.shopPolicies || [];

    // Find the policy
    const policyData = isType
      ? policies.find((p) => p.type === policyIdOrType)
      : policies.find((p) => p.id === policyIdOrType);

    if (!policyData) {
      throw new Error(`Policy ${policyIdOrType} not found in Shopify`);
    }

    // Fetch locales + markets
    const locales = await fetchShopLocales(this.gateway.graphql.bind(this.gateway));
    const nonPrimaryLocales = locales.filter((l) => !l.primary);
    const markets = await this.getMarkets();

    // Sync the policy
    await this.syncSinglePolicyInternal(policyData, nonPrimaryLocales, markets, {
      reconcileTranslations: true,
    });

    // Return fresh data from database
    const policy = await db.shopPolicy.findUnique({
      where: {
        shop_id: {
          shop: this.shop,
          id: policyData.id,
        },
      },
    });

    const translations = await db.contentTranslation.findMany({
      where: {
        shop: this.shop,
        resourceId: policyData.id,
        resourceType: "ShopPolicy",
      },
    });

    return {
      ...policy,
      translations,
    };
  }

  /**
   * Sync a single policy with translations (internal method)
   * Uses a transaction to ensure data consistency
   */
  private async syncSinglePolicyInternal(
    policyData: ShopifyPolicyData,
    nonPrimaryLocales: ShopLocale[],
    markets: MarketInfo[] = [],
    options: { reconcileTranslations?: boolean } = {},
  ): Promise<void> {
    const { db } = await import("../db.server");

    // Fetch translations for all non-primary locales (outside transaction - API calls)
    const failedMarketIds = new Set<string>();
    // Global twin of failedMarketIds: a locale whose read failed keeps its
    // rows and stays out of the fill (sync-utils translationWriteScope).
    const failedGlobalLocales = new Set<string>();
    const primaryContent: PrimaryContentMap = {};
    const allTranslations = await fetchAllTranslations(this.gateway.graphql.bind(this.gateway),
      policyData.id,
      nonPrimaryLocales,
      "ShopPolicy",
      markets,
      failedMarketIds,
      primaryContent,
      failedGlobalLocales
    );

    // Policies have no webhook either — the explicit reload is the only event
    // that can notice a primary text changed in the Shopify admin. Baseline
    // read before the transaction rewrites the digests (see syncSinglePage).
    const previousDigests = options.reconcileTranslations
      ? await (await import("./translations/stale-translation-sync.server")).loadPreviousTranslationDigests(
          this.shop,
          policyData.id,
          "ShopPolicy",
        )
      : {};

    // Prepare current keys for cleanup (marketId is part of the row identity);
    // cleanup is scoped to the successfully fetched layers — see syncSinglePageInternal.
    const currentKeys = allTranslations.map((t) => ({ key: t.key, locale: t.locale, marketId: t.marketId || "" }));
    const scope = translationWriteScope(markets.filter((m) => !failedMarketIds.has(m.id)), failedGlobalLocales);

    // Use transaction to ensure all-or-nothing data consistency
    await db.$transaction(async (tx) => {
      // Upsert policy
      await tx.shopPolicy.upsert({
        where: {
          shop_id: {
            shop: this.shop,
            id: policyData.id,
          },
        },
        create: {
          id: policyData.id,
          shop: this.shop,
          title: policyData.title,
          body: policyData.body || "",
          type: policyData.type,
          url: policyData.url || null,
          lastSyncedAt: new Date(),
        },
        update: {
          title: policyData.title,
          body: policyData.body || "",
          type: policyData.type,
          url: policyData.url || null,
          lastSyncedAt: new Date(),
        },
      });

      // This sync does not reconcile, so it must not consume the digest evidence
      // the nightly drift sweep compares against (holdProvenMoveDigests). Read
      // inside the transaction, right before the upserts.
      const toStore = options.reconcileTranslations
        ? allTranslations
        : holdProvenMoveDigests(
            allTranslations,
            await (await import("./translations/stale-translation-sync.server")).loadDigestsToHold(
              this.shop,
              policyData.id,
              "ShopPolicy",
              tx,
            ),
            primaryContent,
          );

      // Upsert translations instead of delete+create to prevent accumulation
      for (const t of toStore) {
        await tx.contentTranslation.upsert({
          where: {
            shop_resourceId_key_locale_marketId: {
              shop: this.shop,
              resourceId: policyData.id,
              key: t.key,
              locale: t.locale,
              marketId: t.marketId || "",
            },
          },
          create: {
            shop: this.shop,
            resourceId: policyData.id,
            resourceType: "ShopPolicy",
            key: t.key,
            value: t.value,
            locale: t.locale,
            digest: t.digest || null,
            marketId: t.marketId || "",
          },
          update: {
            value: t.value,
            digest: t.digest || null,
            updatedAt: new Date(),
          },
        });
      }

      // Delete translations that no longer exist — only within fetched layers
      if (currentKeys.length > 0) {
        await tx.contentTranslation.deleteMany({
          where: {
            shop: this.shop,
            resourceId: policyData.id,
            resourceType: "ShopPolicy",
            AND: [
              scope.where,
              { NOT: { OR: currentKeys.map(({ key, locale, marketId }) => ({ key, locale, marketId })) } },
            ],
          },
        });
      } else {
        // No translations from Shopify - delete all (within fetched layers)
        await tx.contentTranslation.deleteMany({
          where: {
            shop: this.shop,
            resourceId: policyData.id,
            resourceType: "ShopPolicy",
            ...scope.where,
          },
        });
      }
    });

    // Stale-translation reconciliation (explicit per-policy reload only) —
    // best-effort, never fails the sync.
    if (options.reconcileTranslations) {
      const { reconcileStaleTranslations } = await import("./translations/stale-translation-sync.server");
      await reconcileStaleTranslations({
        client: this.gateway,
        shop: this.shop,
        resourceId: policyData.id,
        resourceType: "ShopPolicy",
        // A policy has no kind of its own in either vocabulary; "page" is the
        // closest for the AI prompt and gives the Tasks tab a usable label.
        contentKind: "page",
        resourceTitle: policyData.title,
        translations: allTranslations,
        primaryContent,
        previousDigests,
        // The FILL: a key this sync proved moved is translated into every
        // published language, not only into the ones that already carried a
        // translation (stale-translations.shared.ts).
        // A locale whose read FAILED is not an empty one — see unreadLocales.
        foreignLocales: translationForeignLocales(nonPrimaryLocales),
        unreadLocales: [...failedGlobalLocales],
      });
    }
  }

  // ============================================
  // SINGLE THEME GROUP SYNC
  // ============================================

  /**
   * Build a blockId → display-name map for theme app embeds by reading the main
   * theme's config/settings_data.json (requires read_themes). App embeds live
   * under `current.blocks`, keyed by the same blockId that prefixes their
   * translatable keys. Best-effort: returns an empty map on any error so the
   * sync falls back to generic names.
   */
  private async fetchAppEmbedNameMap(): Promise<Map<string, { name?: string; owned: boolean }>> {
    const map = new Map<string, { name?: string; owned: boolean }>();
    try {
      // Mirror the proven GET_THEME_FILES shape (content.queries.ts): `files`
      // is a connection and REQUIRES `first`/`last`, and we filter to the MAIN
      // theme by `role` rather than the `roles:` arg for maximum compatibility.
      const resp = await this.gateway.graphql(
        `#graphql
          query themeSettingsData {
            themes(first: 20) {
              nodes {
                role
                files(filenames: ["config/settings_data.json"], first: 1) {
                  nodes {
                    body { ... on OnlineStoreThemeFileBodyText { content } }
                  }
                }
              }
            }
          }`
      );
      const data = await resp.json();
      if (data.errors) {
        logger.warn(`[BackgroundSync] settings_data.json query error`, { error: data.errors[0]?.message });
        return map;
      }
      const nodes: Array<{ role?: string; files?: { nodes?: Array<{ body?: { content?: string } }> } }> =
        data.data?.themes?.nodes ?? [];
      const mainTheme = nodes.find((n) => String(n.role).toUpperCase() === "MAIN") ?? nodes[0];
      const content = mainTheme?.files?.nodes?.[0]?.body?.content;
      if (!content) {
        logger.warn(`[BackgroundSync] settings_data.json not found on main theme (themes: ${nodes.length})`);
        return map;
      }
      // Shopify auto-generates settings_data.json with a leading /* ... */
      // banner comment, which is not valid JSON. Strip it before parsing
      // (mirrors the leading-comment handling in templates-update.action.ts).
      // Without this, JSON.parse throws and every app-embed falls back to a
      // generic "App-Einbettung N" name.
      const jsonContent = content.replace(/^\s*\/\*[\s\S]*?\*\/\s*/, "");
      const parsed = JSON.parse(jsonContent);
      const blocks = parsed?.current?.blocks;
      if (blocks && typeof blocks === 'object') {
        for (const [blockId, block] of Object.entries(blocks)) {
          const type = (block as { type?: unknown })?.type;
          const name = prettifyAppEmbedType(type);
          const owned = isOwnAppEmbedType(type);
          if (name || owned) map.set(blockId, { name: name ?? undefined, owned });
        }
      }
      logger.debug(`[BackgroundSync] app-embed name map built: ${map.size} block(s) named (current.blocks: ${blocks ? Object.keys(blocks).length : 0})`);
    } catch (err) {
      logger.warn(`[BackgroundSync] Could not derive app-embed names from settings_data.json`, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return map;
  }

  /**
   * Sync a single theme group by groupId (public method for manual reload)
   */
  async syncSingleThemeGroup(groupId: string): Promise<Record<string, unknown>> {
    logger.debug(`[BackgroundSync] Syncing single theme group: ${groupId}`);

    const { db } = await import("../db.server");

    // A group can span multiple Shopify resources (e.g. two product template
    // files both contribute keys to the "product" group).  Fetch ALL rows so
    // every resource is synced — using findFirst would arbitrarily pick one
    // and leave the others stale / their translations deleted.
    //
    // No domain filter: the whole ThemeContent family (theme / system /
    // delivery / online_store_extras / selling_plans / customer_privacy) shares
    // this table and the group_<groupId> id shape. groupId+resourceId is
    // globally unique (the @@unique omits domain), so a lookup by groupId
    // resolves the owning domain unambiguously — derived below. Scoping to
    // domain:"theme" here made per-group reloads of the other rubrics throw
    // ("Theme group not found" / the route's "Unknown resource type").
    const existingRows = await db.themeContent.findMany({
      where: {
        shop: this.shop,
        groupId: groupId,
      },
    });

    if (existingRows.length === 0) {
      // Per-group reload is a Refresh of a KNOWN group only. Discovery of a
      // brand-new theme group (e.g. a freshly added static section) is the job
      // of the list-level "sync from Shopify" action, which runs the full
      // syncAllThemes() discovery. Keep this path a single-resource refresh so
      // the two reload buttons stay cleanly separated.
      throw new Error(`Theme group not found: ${groupId}`);
    }

    // Derive the domain from the stored rows so this single-group refresh works
    // for every rubric, not just theme.
    const domain = existingRows[0].domain;

    // Cookie-banner content is only readable through Shopify's `unstable`
    // endpoint, which the generic translatableResource query below cannot use.
    // Re-run the dedicated whole-domain sync (idempotent) and return this
    // group's freshly-synced rows.
    if (domain === "customer_privacy") {
      await this.syncCookieBanner();
      const themeContent = await db.themeContent.findMany({ where: { shop: this.shop, groupId } });
      const translations = await db.themeTranslation.findMany({ where: { shop: this.shop, groupId } });
      return { themeContent, translations };
    }

    // The `theme` domain groups fields by key pattern and a group can span
    // multiple resources; the flat domains (system / delivery /
    // online_store_extras / selling_plans) put every field of a single resource
    // into one group.
    const isThemeDomain = domain === "theme";

    const uniqueResourceIds = [...new Set(existingRows.map((r) => r.resourceId))];
    logger.debug(`[BackgroundSync] Group "${groupId}" spans ${uniqueResourceIds.length} resource(s)`);

    // Get shop locales + markets (market-aware read-back)
    const locales = await fetchShopLocales(this.gateway.graphql.bind(this.gateway));
    const nonPrimaryLocales = locales.filter((l) => !l.primary);
    const markets = await this.getMarkets();
    // Markets whose translation fetch errors below are excluded from the
    // update/stale-delete scope so their rows survive a transient API blip.
    const failedMarketIds = new Set<string>();
    // The GLOBAL twin, per resource: a resource whose content read failed is
    // untouched as a whole, and a (resource, locale) whose global read failed
    // keeps that locale's rows. A failed read is not evidence that anything
    // was removed — a Shopify error fixed an hour later must not have emptied
    // the language in the app (sync-utils translationWriteScope, same rule).
    const failedResources = new Set<string>();
    const failedGlobalLocaleKeys = new Set<string>();
    const globalLocaleKey = (resourceId: string, locale: string) => `${resourceId}\u0000${locale}`;

    // Collect translations from ALL resources
    const allTranslations: ShopifyTranslation[] = [];

    for (const resourceId of uniqueResourceIds) {
      // Fetch fresh translatable content from Shopify
      const translatableResponse = await this.gateway.graphql(
        `#graphql
          query getThemeTranslatableResource($resourceId: ID!) {
            translatableResource(resourceId: $resourceId) {
              resourceId
              translatableContent {
                key
                value
                digest
                locale
              }
            }
          }`,
        { variables: { resourceId } }
      );

      const translatableData = await translatableResponse.json();

      if (translatableData.errors) {
        logger.error('[BackgroundSync] GraphQL error for resource', { resourceId, errors: translatableData.errors });
        failedResources.add(resourceId);
        continue; // Skip this resource but keep syncing others
      }

      const resource = translatableData.data?.translatableResource;
      if (!resource) {
        logger.warn(`[BackgroundSync] Resource not found in Shopify: ${resourceId}, skipping`);
        // Its rows stay: "not found" on one read is as ambiguous as an error,
        // and the full theme sync is what removes a theme that is really gone.
        failedResources.add(resourceId);
        continue;
      }

      // Filter content that belongs to this group using the same pattern-based
      // grouping logic as the initial sync.
      const allContent: TranslatableContentItem[] = resource.translatableContent || [];
      // App-embed groups are keyed per block (groupId = app_embed_<blockId>),
      // not by key pattern. Shopify returns one resource per block, so every
      // field of this resource belongs to the group.
      // Flat-domain groups own every field of their single resource; only the
      // theme domain sub-selects by key pattern (app-embed groups are keyed per
      // block, so every field of that resource belongs to the group).
      const groupContent = !isThemeDomain
        ? allContent
        : groupId.startsWith('app_embed_')
          ? allContent
          : allContent.filter((item) => getGroupIdForKey(item.key) === groupId);

      logger.debug(`[BackgroundSync] Resource ${resourceId}: ${groupContent.length} fields for group ${groupId}`);

      // Update this resource's ThemeContent row
      await db.themeContent.updateMany({
        // updateMany (not update): the unique key now includes themeId, but the
        // per-resource reload targets one theme-specific resourceId, so scoping
        // by (shop, resourceId, groupId) updates exactly that row.
        where: {
          shop: this.shop,
          resourceId: resourceId,
          groupId: groupId,
        },
        data: {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Prisma JSON column accepts any JSON-serializable value
          translatableContent: groupContent as any,
          lastSyncedAt: new Date(),
        },
      });

      // Fetch translations for all non-primary locales for this resource
      // (global layer + one pass per market that serves the locale)
      for (const locale of nonPrimaryLocales) {
        for (const marketId of marketLayersForLocale(markets, locale.locale)) {
          try {
            const translationsResponse = await this.gateway.graphql(
              `#graphql
                query getThemeTranslations($resourceId: ID!, $locale: String!, $marketId: ID) {
                  translatableResource(resourceId: $resourceId) {
                    translations(locale: $locale, marketId: $marketId) {
                      key
                      value
                      locale
                      outdated
                    }
                  }
                }`,
              { variables: { resourceId, locale: locale.locale, marketId: marketId || null } }
            );

            const translationsData = await translationsResponse.json();

            if (!translationsData.errors && translationsData.data?.translatableResource) {
              const translations: ShopifyTranslation[] = translationsData.data.translatableResource.translations || [];
              // Filter translations that belong to this group
              const groupTranslations = translations.filter((t) =>
                groupContent.some((c) => c.key === t.key)
              );
              allTranslations.push(...groupTranslations.map((t) => ({ ...t, _resourceId: resourceId, _marketId: marketId })));
            } else {
              logger.error(`[BackgroundSync] GraphQL error fetching translations for locale ${locale.locale}${marketId ? ` (market ${marketId})` : ''}`, { error: translationsData.errors?.[0]?.message ?? 'no translatableResource' });
              if (marketId) failedMarketIds.add(marketId);
              else failedGlobalLocaleKeys.add(globalLocaleKey(resourceId, locale.locale));
            }
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            logger.error(`[BackgroundSync] Error fetching translations for locale ${locale.locale}${marketId ? ` (market ${marketId})` : ''}`, { error: message });
            if (marketId) failedMarketIds.add(marketId);
            else failedGlobalLocaleKeys.add(globalLocaleKey(resourceId, locale.locale));
          }
        }
      }
    }

    logger.debug(`[BackgroundSync] Fetched ${allTranslations.length} translations across ${uniqueResourceIds.length} resource(s) for group ${groupId}`);

    // Differential sync: only write rows that are new or actually changed, and
    // delete rows that disappeared. Re-creating every row on each sync produced
    // tens of thousands of dead tuples per run -> table bloat + WAL explosion.
    //
    // De-duplicate by the ThemeTranslation unique tuple (resourceId, key,
    // locale) and drop null values — mirrors syncFlatDomain's `seen`/`value !=
    // null` guards. Shopify's translations(locale:) can return the same key
    // twice for a resource (e.g. SELLING_PLAN_GROUP); without this, two `create`
    // calls for the same tuple hit "Unique constraint failed on the fields:
    // (shop, resourceId, groupId, key, locale)". ThemeTranslation.value is
    // non-null, so a null-valued Shopify translation must be skipped, not written.
    // Only layers whose fetch fully succeeded take part in the write/delete
    // reconciliation below; failed markets keep their existing rows untouched
    // (and their partial fresh rows are dropped — a bare `create` would
    // otherwise collide with the surviving row on the unique tuple).
    const fetchedLayers = fetchedMarketLayers(markets.filter((m) => !failedMarketIds.has(m.id)));
    // Rows nobody could read this run — a resource whose content read failed,
    // or the GLOBAL layer of a (resource, locale) whose read failed: neither
    // rewritten nor stale-deleted. Market rows of that locale are judged on
    // their own read, like before.
    const untouchable = (r: { resourceId: string; locale: string; marketId: string }) =>
      failedResources.has(r.resourceId) ||
      (r.marketId === '' && failedGlobalLocaleKeys.has(globalLocaleKey(r.resourceId, r.locale)));

    const desiredSeen = new Set<string>();
    const desired = allTranslations
      .filter((t) => t.value != null && fetchedLayers.includes(((t as any)._marketId as string) || ''))
      .map((t) => ({
        resourceId: (t as any)._resourceId || uniqueResourceIds[0],
        key: t.key,
        value: t.value,
        locale: t.locale,
        outdated: t.outdated || false,
        marketId: ((t as any)._marketId as string) || '',
      }))
      .filter((d) => !untouchable(d))
      .filter((d) => {
        const k = `${d.resourceId} ${d.key} ${d.locale} ${d.marketId}`;
        if (desiredSeen.has(k)) return false;
        desiredSeen.add(k);
        return true;
      });

    // Read existing rows by (shop, groupId) WITHOUT a domain filter. The
    // ThemeTranslation @@unique is (shop, resourceId, groupId, key, locale) —
    // domain is NOT part of it. A row for this group can therefore already exist
    // under a DIFFERENT domain (e.g. the AI translate path historically saved
    // flat-domain translations under the default "theme"). Filtering by the
    // derived domain would miss that row, we'd try to create it, and hit the
    // unique constraint. Matching on the real unique tuple lets us UPDATE (and
    // heal the domain) instead of colliding.
    const existing = await db.themeTranslation.findMany({
      // marketId-scoped: only rows of layers this run actually fetched are
      // update/stale-delete candidates — market rows survive when loadMarkets
      // degraded to [] (missing scope / API error).
      where: { shop: this.shop, groupId: groupId, marketId: { in: fetchedLayers } },
      select: { id: true, resourceId: true, key: true, locale: true, value: true, outdated: true, domain: true, marketId: true },
    });

    const rowKey = (r: { resourceId: string; key: string; locale: string; marketId: string }) =>
      `${r.resourceId}\u0000${r.key}\u0000${r.locale}\u0000${r.marketId}`;
    const existingByKey = new Map(existing.map((r) => [rowKey(r), r]));
    const desiredKeys = new Set(desired.map(rowKey));

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ops: any[] = [];

    for (const d of desired) {
      const prev = existingByKey.get(rowKey(d));
      if (!prev) {
        ops.push(
          db.themeTranslation.create({
            data: {
              shop: this.shop,
              resourceId: d.resourceId,
              themeId: extractThemeIdFromResourceId(d.resourceId) ?? '',
              groupId: groupId,
              domain,
              key: d.key,
              value: d.value,
              locale: d.locale,
              outdated: d.outdated,
              marketId: d.marketId,
            },
          })
        );
      } else if (prev.value !== d.value || prev.outdated !== d.outdated || prev.domain !== domain) {
        ops.push(
          db.themeTranslation.update({
            where: { id: prev.id },
            // Heal the domain too: a row saved under the wrong domain is moved to
            // the group's real domain so the domain-scoped loader finds it.
            data: { value: d.value, outdated: d.outdated, domain, updatedAt: new Date() },
          })
        );
      }
      // else: identical -> no write, no dead tuple
    }

    const staleIds = existing.filter((r) => !desiredKeys.has(rowKey(r)) && !untouchable(r)).map((r) => r.id);
    if (staleIds.length > 0) {
      ops.push(db.themeTranslation.deleteMany({ where: { id: { in: staleIds } } }));
    }

    if (ops.length > 0) {
      await db.$transaction(ops);
    }

    // Return fresh data (merged from all resources)
    const updatedThemeContent = await db.themeContent.findMany({
      where: {
        shop: this.shop,
        groupId: groupId,
        domain,
      },
    });

    const updatedTranslations = await db.themeTranslation.findMany({
      where: {
        shop: this.shop,
        groupId: groupId,
      },
    });

    logger.debug(`[BackgroundSync] Successfully synced theme group ${groupId} (${updatedThemeContent.length} resource(s), ${updatedTranslations.length} translations)`);

    return {
      themeContent: updatedThemeContent,
      translations: updatedTranslations,
    };
  }

  // ============================================
  // THEMES SYNC
  // ============================================

  /**
   * Sync all theme content with translations (public entry point).
   *
   * Coalescing wrapper: a full theme sync runs the aggressive cross-group
   * cleanup (deleteMany over the whole `domain:'theme'` set). Two of these
   * running at once for the same shop — e.g. the ~40s scheduler tick and a
   * manual reload that fell through to discovery (syncSingleThemeGroup) — could
   * interleave their findMany/deleteMany and churn rows (delete-then-recreate).
   * To prevent that, concurrent calls for the same shop share the in-flight run
   * instead of starting a second one. The in-flight promise is keyed per shop
   * and always cleared on settle so a failed run never wedges the next one.
   *
   * Note: a coalesced caller's onProgress is not invoked (it rides the existing
   * run); only the run that actually started reports progress. This is fine —
   * progress reporting only matters for the foreground initial sync, which does
   * not overlap a background reload.
   */
  async syncAllThemes(onProgress?: ProgressCallback): Promise<number> {
    const inFlight = inFlightThemeSyncs.get(this.shop);
    if (inFlight) {
      logger.debug(`[BackgroundSync] Theme sync already running for ${this.shop} — coalescing onto in-flight run`);
      return inFlight;
    }

    const run = this.runFullThemeSync(onProgress);
    inFlightThemeSyncs.set(this.shop, run);
    try {
      return await run;
    } finally {
      inFlightThemeSyncs.delete(this.shop);
    }
  }

  /**
   * Theme-scoped sync (PLAN_THEME_SELECTION_B_LITE): populate ThemeContent/
   * ThemeTranslation for a SPECIFIC theme — including UNPUBLISHED themes that
   * `translatableResources` never enumerates. Resource ids are constructed/
   * derived per theme (see enumerateThemeResourcesFor) and their content fetched
   * via translatableResourcesByIds; rows are stamped with themeId = themeGid and
   * cleanup is scoped to that theme, so MAIN's rows are never touched.
   * Coalesces concurrent runs per (shop, theme).
   */
  async syncTheme(themeGid: string, onProgress?: ProgressCallback): Promise<number> {
    const key = `${this.shop}::${themeGid}`;
    const inFlight = inFlightThemeSyncs.get(key);
    if (inFlight) {
      logger.debug(`[BackgroundSync] Theme-scoped sync already running for ${key} — coalescing`);
      return inFlight;
    }
    const run = this.runFullThemeSync(onProgress, themeGid);
    inFlightThemeSyncs.set(key, run);
    try {
      return await run;
    } finally {
      inFlightThemeSyncs.delete(key);
    }
  }

  /**
   * Build the translatable-resource set for a SPECIFIC theme (incl. unpublished),
   * which `translatableResources(resourceType:…)` cannot enumerate (it only ever
   * returns the published theme). Three strategies by resourceId shape
   * (PLAN_THEME_SELECTION_B_LITE §2.1); content+digest then fetched via
   * translatableResourcesByIds. Returns [] on hard failure (caller skips type).
   */
  private async enumerateThemeResourcesFor(resourceType: string, targetThemeGid: string): Promise<ThemeResource[]> {
    const num = targetThemeGid.split('/').pop() || targetThemeGid;
    let ids: string[] = [];
    try {
      if (resourceType === 'ONLINE_STORE_THEME_LOCALE_CONTENT') {
        // Strategy A — deterministic: the theme-num IS the object id.
        ids = [`gid://shopify/OnlineStoreThemeLocaleContent/${num}`];
      } else if (resourceType === 'ONLINE_STORE_THEME_SETTINGS_DATA_SECTIONS') {
        ids = [`gid://shopify/OnlineStoreThemeSettingsDataSections/${num}`];
      } else if (resourceType === 'ONLINE_STORE_THEME_JSON_TEMPLATE') {
        // Strategy B — derive template names from the theme's files.
        const names = await this.listThemeFileBasenames(targetThemeGid, 'templates/*.json', /^templates\//);
        ids = names.map((n) => `gid://shopify/OnlineStoreThemeJsonTemplate/${n}?theme_id=${num}`);
      } else if (resourceType === 'ONLINE_STORE_THEME_SECTION_GROUP') {
        const names = await this.listThemeFileBasenames(targetThemeGid, 'sections/*.json', /^sections\//);
        ids = names.map((n) => `gid://shopify/OnlineStoreThemeSectionGroup/${n}?theme_id=${num}`);
      } else if (resourceType === 'ONLINE_STORE_THEME_SETTINGS_CATEGORY' || resourceType === 'ONLINE_STORE_THEME_APP_EMBED') {
        // Strategy C — rewrite the published theme's enumerated ids onto the
        // target theme's theme_id. Robust for categories/embeds that exist in
        // BOTH themes: a rewritten id that the target theme lacks simply returns
        // empty content from translatableResourcesByIds and is skipped (no junk
        // rows). The only gap is target-UNIQUE settings categories / app embeds
        // (present on the target but not MAIN). Reconstructing THOSE ids is
        // intentionally NOT attempted: a SETTINGS_CATEGORY id embeds the RESOLVED
        // category label (e.g. "Brand+information", not the `t:` schema key) plus
        // first_setting_id, so building one requires parsing config/settings_schema.json
        // AND resolving its t:-labels against the theme's schema-locale file; an
        // APP_EMBED id embeds a non-reconstructable app_embed_<hash>. Both are
        // fragile for marginal value (tiny content volume; categories/apps are
        // largely shared across a shop's themes). See PLAN_THEME_SELECTION_B_LITE §7.
        // Only ids that actually carry a theme_id= param are rewritten: an id
        // without it would otherwise be passed through unchanged and fetch MAIN's
        // content, which we'd then mislabel as the target theme.
        const mainIds = await this.enumerateMainResourceIds(resourceType);
        ids = mainIds
          .filter((rid) => /[?&]theme_id=\d+/.test(rid))
          .map((rid) => rid.replace(/([?&]theme_id=)\d+/, `$1${num}`));
      } else {
        return [];
      }
    } catch (e) {
      logger.warn(`[BackgroundSync] enumerateThemeResourcesFor(${resourceType}) failed`, { error: e instanceof Error ? e.message : String(e) });
      return [];
    }
    if (ids.length === 0) return [];
    return this.fetchTranslatableByIds(ids);
  }

  /** Read a theme's file basenames matching a glob (templates/*.json → "article"). */
  private async listThemeFileBasenames(themeGid: string, glob: string, stripPrefix: RegExp): Promise<string[]> {
    const resp = await this.gateway.graphql(
      `#graphql
        query themeFileList($themeId: ID!, $filenames: [String!]!) {
          theme(id: $themeId) { files(filenames: $filenames, first: 250) { nodes { filename } } }
        }`,
      { variables: { themeId: themeGid, filenames: [glob] } }
    );
    const data = await resp.json();
    if (data.errors) {
      logger.warn(`[BackgroundSync] theme file list failed for ${glob}`, { error: data.errors[0]?.message });
      return [];
    }
    const nodes: Array<{ filename: string }> = data.data?.theme?.files?.nodes ?? [];
    return nodes
      .map((n) => n.filename.replace(stripPrefix, '').replace(/\.json$/, ''))
      .filter((n) => n.length > 0);
  }

  /** Enumerate the PUBLISHED theme's resourceIds for a type (rewrite strategy). */
  private async enumerateMainResourceIds(resourceType: string): Promise<string[]> {
    const out: string[] = [];
    let hasNext = true;
    let cursor: string | null = null;
    while (hasNext) {
      const resp = await this.gateway.graphql(
        `#graphql
          query mainResourceIds($first: Int!, $resourceType: TranslatableResourceType!, $after: String) {
            translatableResources(first: $first, resourceType: $resourceType, after: $after) {
              pageInfo { hasNextPage endCursor }
              edges { node { resourceId } }
            }
          }`,
        { variables: { first: 250, resourceType, after: cursor } }
      );
      const data = await resp.json();
      if (data.errors) break;
      const conn = data.data?.translatableResources;
      for (const e of conn?.edges ?? []) out.push(e.node.resourceId);
      hasNext = conn?.pageInfo?.hasNextPage || false;
      cursor = conn?.pageInfo?.endCursor || null;
    }
    return out;
  }

  /** Fetch translatableContent+digest for constructed resourceIds (batched). */
  private async fetchTranslatableByIds(ids: string[]): Promise<ThemeResource[]> {
    const BATCH = 50;
    const out: ThemeResource[] = [];
    for (let i = 0; i < ids.length; i += BATCH) {
      const slice = ids.slice(i, i + BATCH);
      const resp = await this.gateway.graphql(
        `#graphql
          query translatableByIds($ids: [ID!]!, $first: Int!) {
            translatableResourcesByIds(resourceIds: $ids, first: $first) {
              edges { node { resourceId translatableContent { key value digest locale } } }
            }
          }`,
        { variables: { ids: slice, first: slice.length } }
      );
      const data = await resp.json();
      if (data.errors) {
        logger.warn('[BackgroundSync] translatableResourcesByIds failed', { error: data.errors[0]?.message });
        continue;
      }
      for (const e of data.data?.translatableResourcesByIds?.edges ?? []) {
        const node = e.node;
        if (node?.translatableContent && node.translatableContent.length > 0) {
          out.push({ resourceId: node.resourceId, translatableContent: node.translatableContent } as ThemeResource);
        }
      }
      // Gentle on the translation rate-limit (same 250ms cadence as the sync).
      await new Promise((r) => setTimeout(r, 250));
    }
    return out;
  }

  /**
   * The actual full theme sync. Do not call directly — go through
   * syncAllThemes() (full/MAIN) or syncTheme() (scoped) so the coalescing guard
   * applies. `targetThemeId` set → theme-scoped mode (see syncTheme).
   * This is complex as it groups theme resources by patterns
   */
  private async runFullThemeSync(onProgress?: ProgressCallback, targetThemeId?: string): Promise<number> {
    logger.debug(`[BackgroundSync] Syncing all themes for shop: ${this.shop}`);

    try {
      const { db } = await import("../db.server");

      // Define the working resource types (based on ContentService).
      // ONLINE_STORE_THEME is intentionally dropped — it is a ~99% duplicate of
      // ONLINE_STORE_THEME_LOCALE_CONTENT. APP_EMBED and SETTINGS_DATA_SECTIONS
      // are now included (previously excluded) for full Theme rubric coverage.
      const WORKING_RESOURCE_TYPES = [
        { type: 'ONLINE_STORE_THEME_JSON_TEMPLATE', label: 'JSON Templates' },
        { type: 'ONLINE_STORE_THEME_LOCALE_CONTENT', label: 'Locale Content' },
        { type: 'ONLINE_STORE_THEME_SECTION_GROUP', label: 'Section Groups' },
        { type: 'ONLINE_STORE_THEME_SETTINGS_CATEGORY', label: 'Settings Categories' },
        { type: 'ONLINE_STORE_THEME_APP_EMBED', label: 'App Embeds' },
        { type: 'ONLINE_STORE_THEME_SETTINGS_DATA_SECTIONS', label: 'Shared Sections' },
      ];

      // Use module-level THEME_KEY_PATTERNS for grouping
      const KEY_PATTERNS = THEME_KEY_PATTERNS;

      // Get shop locales + markets (market-aware read-back)
      const locales = await fetchShopLocales(this.gateway.graphql.bind(this.gateway));
      const nonPrimaryLocales = locales.filter((l) => !l.primary);
      const markets = await this.getMarkets();
      const fetchedLayers = fetchedMarketLayers(markets);

      let totalGroups = 0;

      // Track all synced theme content combinations for cleanup
      const syncedCombinations = new Set<string>();
      // Track which theme(s) this run actually enumerated. The combination
      // cleanup below only ever considers rows belonging to these themes, so a
      // FULL sync (which enumerates ONLY the published theme) never deletes rows
      // that a theme-scoped syncTheme() wrote for another theme — and a scoped
      // sync never touches any theme but its target. Critical: without this, the
      // periodic full sync wipes every non-MAIN row (their combos are absent
      // from the MAIN-only syncedCombinations).
      const syncedThemeIds = new Set<string>();

      // Track fetched translations to avoid duplicate API calls.
      // Entries carry the layer they were fetched for ("" = global).
      type MarketTaggedTranslation = ShopifyTranslation & { marketId: string };
      const translationCache = new Map<string, MarketTaggedTranslation[]>();
      // Per-resource record of LAYERS whose translation fetch errored (a whole
      // market, or one locale's global layer — `failedLayerTag`); they are
      // excluded from the stale-delete below so a transient API blip never
      // wipes their rows. Keyed like translationCache.
      const translationFetchFailures = new Map<string, Set<string>>();

      // App-embed naming: blockId→name map from settings_data.json (lazily
      // fetched on the first APP_EMBED resource), plus a counter for embeds we
      // can't resolve a name for.
      let appEmbedNames: Map<string, { name?: string; owned: boolean }> | null = null;
      let appEmbedFallbackCount = 0;

      // Fetch resources for each working resource type
      let resourceTypeIndex = 0;
      const totalResourceTypes = WORKING_RESOURCE_TYPES.length;

      for (const resourceTypeConfig of WORKING_RESOURCE_TYPES) {
        resourceTypeIndex++;

        // Report progress at the start of each resource type
        if (onProgress) {
          const progress = Math.round((resourceTypeIndex - 1) / totalResourceTypes * 100);
          onProgress(progress, 100, `Syncing ${resourceTypeConfig.label}...`);
        }

        try {
          let resources: ThemeResource[];
          if (targetThemeId) {
            // Theme-scoped sync: construct/derive THIS theme's resource set
            // (translatableResources only ever returns the published theme).
            resources = await this.enumerateThemeResourcesFor(resourceTypeConfig.type, targetThemeId);
          } else {
          // Implement pagination to handle large datasets
          let hasNextPage = true;
          let cursor: string | null = null;
          const allResourcesForType: ThemeResource[] = [];
          let pageNumber = 0;

          while (hasNextPage) {
            pageNumber++;

            // Report pagination progress
            if (onProgress) {
              const progress = Math.round((resourceTypeIndex - 1) / totalResourceTypes * 100);
              onProgress(progress, 100, `Loading ${resourceTypeConfig.label}... (page ${pageNumber})`);
            }

            const translatableResponse = await this.gateway.graphql(
              `#graphql
                query getThemeTranslatableResources($first: Int!, $resourceType: TranslatableResourceType!, $after: String) {
                  translatableResources(first: $first, resourceType: $resourceType, after: $after) {
                    pageInfo {
                      hasNextPage
                      endCursor
                    }
                    edges {
                      cursor
                      node {
                        resourceId
                        translatableContent {
                          key
                          value
                          digest
                          locale
                        }
                      }
                    }
                  }
                }`,
              { variables: { first: 250, resourceType: resourceTypeConfig.type, after: cursor } }
            );

            const translatableData = await translatableResponse.json();

            if (translatableData.errors) {
              logger.error(`[BackgroundSync] Error loading ${resourceTypeConfig.type}`, { error: translatableData.errors[0].message });
              break;
            }

            const pageInfo = translatableData.data?.translatableResources?.pageInfo;
            const edges = translatableData.data?.translatableResources?.edges || [];

            allResourcesForType.push(...edges.map((edge: { node: ThemeResource }) => edge.node));

            hasNextPage = pageInfo?.hasNextPage || false;
            cursor = pageInfo?.endCursor || null;

            if (hasNextPage) {
              logger.debug(`[BackgroundSync-Themes] 📄 Fetching next page for ${resourceTypeConfig.type} (cursor: ${cursor})`);
            }
          }

          resources = allResourcesForType;
          }

          // Skip if no resources found
          if (resources.length === 0) {
            logger.debug(`[BackgroundSync-Themes] ⚠️  No resources found for ${resourceTypeConfig.type}, skipping...`);
            continue;
          }

          logger.debug(`[BackgroundSync-Themes] ✅ Found ${resources.length} resources for ${resourceTypeConfig.type}`);

          // Process each resource
          let resourceIndex = 0;
          for (const resource of resources) {
            resourceIndex++;

            // Report detailed progress
            if (onProgress) {
              const baseProgress = Math.round((resourceTypeIndex - 1) / totalResourceTypes * 100);
              const resourceProgress = Math.round((resourceIndex / resources.length) * (100 / totalResourceTypes));
              onProgress(baseProgress + resourceProgress, 100, `${resourceTypeConfig.label}: ${resourceIndex}/${resources.length}`);
            }
            // Skip resources with no translatable content
            if (!resource.translatableContent || resource.translatableContent.length === 0) {
              logger.debug(`[BackgroundSync-Themes] ⚠️  Resource ${resource.resourceId} has no translatable content, skipping...`);
              continue;
            }
            // Group translatable content into nav groups.
            const contentByGroup: Record<string, ThemeContentItem[]> = {};

            if (resourceTypeConfig.type === 'ONLINE_STORE_THEME_APP_EMBED') {
              // App embeds: ONE group per BLOCK (one per installed embed),
              // named from the theme's settings_data.json. Keyed by the blockId,
              // NOT the resourceId — two blocks of the same app share a
              // resourceId tail, so keying by resource collapsed them into one
              // entry (see appEmbedGroupId). Mirrors how Translate & Adapt lists
              // one entry per block.
              if (appEmbedNames === null) {
                appEmbedNames = await this.fetchAppEmbedNameMap();
              }
              const blockId = extractAppEmbedBlockId(resource.translatableContent || []);
              const groupKey = appEmbedGroupId(resource.resourceId, blockId);
              const embedInfo = blockId ? appEmbedNames.get(blockId) : undefined;
              const appEmbedGroupName = embedInfo?.name || `App-Einbettung ${++appEmbedFallbackCount}`;
              // Lock only OUR embeds (technical selectors); other apps stay editable.
              const appEmbedOwned = embedInfo?.owned ?? false;
              contentByGroup[groupKey] = (resource.translatableContent || []).map((item) => ({
                ...item,
                _groupId: groupKey,
                _groupName: appEmbedGroupName,
                _groupIcon: '🔌',
                _appEmbedOwned: appEmbedOwned,
              }));
            } else {
            const unmatchedContent: TranslatableContentItem[] = [];

            for (const item of resource.translatableContent || []) {
              let matched = false;

              for (const patternConfig of KEY_PATTERNS) {
                const match = item.key.match(patternConfig.pattern);
                if (match) {
                  let groupId = patternConfig.groupId;

                  // Handle sub-grouping for pages
                  if (patternConfig.extractSubgroup && match[1]) {
                    groupId = `page_${match[1]}`;
                  }

                  if (!contentByGroup[groupId]) {
                    contentByGroup[groupId] = [];
                  }
                  contentByGroup[groupId].push({
                    ...item,
                    _groupId: groupId,
                    _groupName: patternConfig.extractSubgroup && match[1] ?
                      `Page: ${match[1].charAt(0).toUpperCase() + match[1].slice(1)}` :
                      patternConfig.name,
                    _groupIcon: patternConfig.icon
                  });
                  matched = true;
                  break;
                }
              }

              if (!matched) {
                unmatchedContent.push(item);
              }
            }

            // Group unmatched content by prefix
            if (unmatchedContent.length > 0) {
              const unmatchedByPrefix: Record<string, TranslatableContentItem[]> = {};

              for (const item of unmatchedContent) {
                let prefix = 'other';
                const key = item.key;

                if (key.startsWith('section.')) {
                  const parts = key.split('.');
                  if (parts.length >= 2 && parts[1]) {
                    prefix = `section_${parts[1]}`;
                  }
                } else if (key.includes('.')) {
                  prefix = key.split('.')[0];
                } else {
                  prefix = key.split(/[:\s]/)[0] || 'other';
                }

                if (!unmatchedByPrefix[prefix]) {
                  unmatchedByPrefix[prefix] = [];
                }
                unmatchedByPrefix[prefix].push(item);
              }

              // Add unmatched groups to contentByGroup
              for (const [prefix, items] of Object.entries(unmatchedByPrefix)) {
                let groupName = prefix
                  .replace(/^section_/, '')
                  .replace(/_/g, ' ')
                  .split(' ')
                  .map(word => word.charAt(0).toUpperCase() + word.slice(1))
                  .join(' ');

                const groupId = `misc_${prefix}`;

                // Choose icon
                let icon = '📦';
                if (prefix.includes('cart')) icon = '🛒';
                else if (prefix.includes('search')) icon = '🔍';
                else if (prefix.includes('footer')) icon = '🦶';
                else if (prefix.includes('header')) icon = '🎯';

                contentByGroup[groupId] = items.map(item => ({
                  ...item,
                  _groupId: groupId,
                  _groupName: groupName,
                  _groupIcon: icon
                }));
              }
            }
            }

            // Batch-fetch ALL existing theme translations for this resource (avoids N+1 per group).
            // Include id/value/outdated so the write step below can skip rows that did not
            // change, instead of blindly re-upserting every row on every 60s sync cycle.
            const allExistingTranslations = await db.themeTranslation.findMany({
              where: {
                shop: this.shop,
                resourceId: resource.resourceId,
                // marketId-scoped: only rows of layers this run fetched are
                // update/stale-delete candidates — market rows survive when
                // loadMarkets degraded to [] (missing scope / API error).
                marketId: { in: fetchedLayers },
              },
              select: { id: true, key: true, locale: true, groupId: true, value: true, outdated: true, marketId: true }
            });

            const existingRowsByGroup = new Map<string, Map<string, { id: string; value: string; outdated: boolean }>>();
            for (const t of allExistingTranslations) {
              if (!existingRowsByGroup.has(t.groupId)) {
                existingRowsByGroup.set(t.groupId, new Map());
              }
              existingRowsByGroup.get(t.groupId)!.set(`${t.key}::${t.locale}::${t.marketId}`, { id: t.id, value: t.value, outdated: t.outdated });
            }

            // Fetch translations for each group
            for (const [groupId, items] of Object.entries(contentByGroup)) {
              const firstItem = items[0];
              const groupName = firstItem._groupName;
              const groupIcon = firstItem._groupIcon;

              // Deduplicate translations for this group
              const allTranslations: MarketTaggedTranslation[] = [];
              const seenKeys = new Set<string>(); // Track seen key-locale-market combinations

              // Check cache first to avoid duplicate API calls
              const cacheKey = `${resource.resourceId}::${nonPrimaryLocales.map((l) => l.locale).join(',')}`;
              let resourceTranslations = translationCache.get(cacheKey);

              if (!resourceTranslations) {
                logger.debug(`[BackgroundSync-Themes] 🔍 Fetching translations for resource ${resource.resourceId} (${items.length} fields, ${nonPrimaryLocales.length} locales)`);

                // Process locales sequentially with delay to avoid rate limiting
                resourceTranslations = [];

                let localeIndex = 0;
                for (const locale of nonPrimaryLocales) {
                  localeIndex++;
                  // Global layer first, then one pass per market serving the locale
                  for (const marketId of marketLayersForLocale(markets, locale.locale)) {
                    try {
                      logger.debug(`[BackgroundSync-Themes]   🌐 Fetching locale ${locale.locale}${marketId ? ` (market ${marketId})` : ''}...`);

                      // Report locale fetching progress
                      if (onProgress) {
                        const baseProgress = Math.round((resourceTypeIndex - 1) / totalResourceTypes * 100);
                        const resourceProgress = Math.round((resourceIndex / resources.length) * (100 / totalResourceTypes));
                        onProgress(
                          baseProgress + resourceProgress,
                          100,
                          `Fetching translations: ${locale.name || locale.locale} (${localeIndex}/${nonPrimaryLocales.length})`
                        );
                      }

                      // Gateway handles rate limiting and retry automatically
                      const translationsResponse = await this.gateway.graphql(
                        `#graphql
                          query getThemeTranslations($resourceId: ID!, $locale: String!, $marketId: ID) {
                            translatableResource(resourceId: $resourceId) {
                              translations(locale: $locale, marketId: $marketId) {
                                key
                                value
                                locale
                                outdated
                              }
                            }
                          }`,
                        { variables: { resourceId: resource.resourceId, locale: locale.locale, marketId: marketId || null } }
                      );

                      const translationsData = await translationsResponse.json();

                      // Check for GraphQL errors
                      if (translationsData.errors || !translationsData.data?.translatableResource) {
                        logger.error(`[BackgroundSync-Themes]   ❌ GraphQL error for locale ${locale.locale}${marketId ? ` (market ${marketId})` : ''}:`, translationsData.errors?.[0]?.message ?? 'no translatableResource');
                        if (!translationFetchFailures.has(cacheKey)) translationFetchFailures.set(cacheKey, new Set());
                        translationFetchFailures.get(cacheKey)!.add(failedLayerTag(locale.locale, marketId));
                        continue;
                      }

                      const translations: ShopifyTranslation[] = translationsData.data.translatableResource.translations || [];

                      if (translations.length > 0) {
                        logger.debug(`[BackgroundSync-Themes]   ✅ Locale ${locale.locale}${marketId ? ` (market ${marketId})` : ''}: ${translations.length} translations fetched`);
                        resourceTranslations.push(...translations.map((t) => ({ ...t, marketId })));
                      } else {
                        logger.debug(`[BackgroundSync-Themes]   ⚠️  Locale ${locale.locale}${marketId ? ` (market ${marketId})` : ''}: NO translations found (might be empty in Shopify)`);
                      }

                    } catch (error: unknown) {
                      const message = error instanceof Error ? error.message : String(error);
                      logger.error(`[BackgroundSync-Themes]   ❌ Exception fetching locale ${locale.locale}${marketId ? ` (market ${marketId})` : ''}:`, message);
                      if (!translationFetchFailures.has(cacheKey)) translationFetchFailures.set(cacheKey, new Set());
                      translationFetchFailures.get(cacheKey)!.add(failedLayerTag(locale.locale, marketId));
                    }
                  }
                }

                // Cache the fetched translations
                translationCache.set(cacheKey, resourceTranslations);
                logger.debug(`[BackgroundSync-Themes] 💾 Cached ${resourceTranslations.length} translations for resource ${resource.resourceId}`);
              } else {
                logger.debug(`[BackgroundSync-Themes] ⚡ Using cached translations for resource ${resource.resourceId} (${resourceTranslations.length} translations)`);
              }

              // Filter translations relevant to this group
              for (const t of resourceTranslations) {
                if (items.some(item => item.key === t.key)) {
                  const uniqueKey = `${t.key}::${t.locale}::${t.marketId}`;
                  if (!seenKeys.has(uniqueKey)) {
                    seenKeys.add(uniqueKey);
                    allTranslations.push(t);
                  }
                }
              }

              logger.debug(`[BackgroundSync-Themes] 💾 Saving ${allTranslations.length} translations for group "${groupName}" to database`);
              if (allTranslations.length === 0 && nonPrimaryLocales.length > 0) {
                logger.debug(`[BackgroundSync-Themes] ⚠️  NO TRANSLATIONS found! Either they don't exist in Shopify or the API call failed`);
              }

              // Report saving progress
              if (onProgress) {
                const baseProgress = Math.round((resourceTypeIndex - 1) / totalResourceTypes * 100);
                const resourceProgress = Math.round((resourceIndex / resources.length) * (100 / totalResourceTypes));
                onProgress(baseProgress + resourceProgress, 100, `Saving translations: ${groupName}`);
              }

              // Track this combination for cleanup
              const combinationKey = `${resource.resourceId}::${groupId}`;
              syncedCombinations.add(combinationKey);

              // Upsert theme content. themeId scopes the row to the theme this
              // resource belongs to. Theme-scoped sync forces the target theme
              // (deterministic resourceIds carry no ?theme_id=); otherwise it is
              // extracted from the GID ('' = theme-agnostic).
              const themeId = targetThemeId ?? (extractThemeIdFromResourceId(resource.resourceId) ?? '');
              syncedThemeIds.add(themeId);
              // Promote any pre-existing legacy row (themeId="") for this resource to
              // its real Theme-GID FIRST, so the upsert below UPDATEs it instead of
              // creating a duplicate. This makes a theme-aware sync that runs before
              // scripts/backfill-theme-id.js self-healing (no duplicate rows, and the
              // backfill then finds nothing left to do). At most one legacy row
              // exists per (shop,resourceId,groupId) and per (…,key,locale), so the
              // updateMany cannot collide on the first promotion; wrapped non-fatal
              // for the pathological interrupted-migration case.
              if (themeId) {
                try {
                  await db.themeContent.updateMany({
                    where: { shop: this.shop, resourceId: resource.resourceId, groupId, themeId: '' },
                    data: { themeId },
                  });
                  await db.themeTranslation.updateMany({
                    where: { shop: this.shop, resourceId: resource.resourceId, groupId, themeId: '' },
                    data: { themeId },
                  });
                } catch (promoteErr) {
                  logger.warn('[BackgroundSync] Legacy themeId promotion skipped (non-fatal)', {
                    resourceId: resource.resourceId,
                    error: promoteErr instanceof Error ? promoteErr.message : String(promoteErr),
                  });
                }
              }
              await db.themeContent.upsert({
                where: {
                  shop_resourceId_groupId_themeId: {
                    shop: this.shop,
                    resourceId: resource.resourceId,
                    groupId,
                    themeId,
                  },
                },
                create: {
                  shop: this.shop,
                  resourceId: resource.resourceId,
                  themeId,
                  resourceType: resourceTypeConfig.type,
                  resourceTypeLabel: resourceTypeConfig.label,
                  domain: 'theme',
                  groupId,
                  groupName,
                  groupIcon,
                  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Prisma JSON column
                  translatableContent: items as any,
                  appEmbedOwned: firstItem._appEmbedOwned ?? false,
                  lastSyncedAt: new Date(),
                },
                update: {
                  resourceType: resourceTypeConfig.type,
                  resourceTypeLabel: resourceTypeConfig.label,
                  domain: 'theme',
                  groupName,
                  groupIcon,
                  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Prisma JSON column
                  translatableContent: items as any,
                  appEmbedOwned: firstItem._appEmbedOwned ?? false,
                  lastSyncedAt: new Date(),
                },
              });

              // Use pre-fetched existing rows for this group (batch-loaded above)
              const existingRows =
                existingRowsByGroup.get(groupId) ||
                new Map<string, { id: string; value: string; outdated: boolean }>();

              // Partition into genuine creates/updates and skip rows that did not change.
              // An unconditional upsert here rewrote *every* row on *every* 60s sync
              // cycle -> MVCC dead tuples + WAL growth that scales with the total row
              // count instead of the number of actual changes (this is what filled the
              // Postgres volume). Mirrors the incremental logic in syncSingleThemeGroup.
              const toCreate: {
                shop: string; resourceId: string; themeId: string; domain: string; groupId: string;
                key: string; value: string; locale: string; outdated: boolean; marketId: string;
              }[] = [];
              const toUpdate: { id: string; value: string; outdated: boolean }[] = [];

              for (const t of allTranslations) {
                const outdated = t.outdated || false;
                const prev = existingRows.get(`${t.key}::${t.locale}::${t.marketId}`);
                if (!prev) {
                  toCreate.push({
                    shop: this.shop,
                    resourceId: resource.resourceId,
                    themeId,
                    domain: 'theme',
                    groupId,
                    key: t.key,
                    value: t.value,
                    locale: t.locale,
                    outdated,
                    marketId: t.marketId,
                  });
                } else if (prev.value !== t.value || prev.outdated !== outdated) {
                  toUpdate.push({ id: prev.id, value: t.value, outdated });
                }
                // else: identical -> no write, no dead tuple, no WAL
              }

              // Chunk writes so a large shop generates WAL incrementally instead of
              // one giant atomic transaction (long locks + single huge WAL burst).
              const CHUNK = 500;

              for (let i = 0; i < toCreate.length; i += CHUNK) {
                await db.themeTranslation.createMany({
                  data: toCreate.slice(i, i + CHUNK),
                  skipDuplicates: true,
                });
              }

              for (let i = 0; i < toUpdate.length; i += CHUNK) {
                const batch = toUpdate.slice(i, i + CHUNK);
                await db.$transaction(
                  batch.map(u =>
                    db.themeTranslation.update({
                      where: { id: u.id },
                      data: { value: u.value, outdated: u.outdated },
                    })
                  )
                );
              }

              // Delete translations that no longer exist in Shopify.
              // existingRows is already scoped to the fetched market layers,
              // so rows of un-fetched layers can never end up here.
              const currentKeys = new Set(
                allTranslations.map((t) => `${t.key}::${t.locale}::${t.marketId}`)
              );

              const keysToDelete = Array.from(existingRows.keys()).filter(
                key => !currentKeys.has(key)
              );

              if (keysToDelete.length > 0) {
                // Layers whose fetch errored for this resource keep their rows.
                const resourceFailedMarkets = translationFetchFailures.get(cacheKey) ?? new Set<string>();
                const parsedKeysToDelete = keysToDelete
                  .map(kl => {
                    const [key, locale, marketId] = kl.split('::');
                    return { key, locale, marketId: marketId ?? '' };
                  })
                  .filter(({ locale, marketId }) => !isFailedLayer(resourceFailedMarkets, locale, marketId));
                for (let i = 0; i < parsedKeysToDelete.length; i += CHUNK) {
                  const batch = parsedKeysToDelete.slice(i, i + CHUNK);
                  await db.themeTranslation.deleteMany({
                    where: {
                      shop: this.shop,
                      resourceId: resource.resourceId,
                      groupId,
                      OR: batch.map(({ key, locale, marketId }) => ({ key, locale, marketId })),
                    },
                  });
                }
              }

              totalGroups++;
            }
          }
        } catch (error) {
          if (isAbortError(error)) throw error;
          logger.error(`[BackgroundSync] Error syncing theme type ${resourceTypeConfig.type}`, { error });
        }
      }

      // Health check: refuse to wipe local data when Shopify returns 0 theme resources.
      // Same pattern as syncAllPages / syncAllPolicies.
      if (syncedCombinations.size === 0) {
        // Theme-scoped: a target theme may legitimately have no translatable
        // resources — do NOT run the MAIN-scoped data-loss abort (which counts
        // ALL theme rows incl. MAIN) and do NOT clean up. Just no-op.
        if (targetThemeId) {
          logger.debug(`[BackgroundSync] Theme-scoped sync: no resources for theme ${targetThemeId} — nothing to do`);
          return 0;
        }
        const localThemeCount = await db.themeContent.count({ where: { shop: this.shop, domain: 'theme' } });
        if (localThemeCount > 0) {
          logger.error(`[BackgroundSync] 🔴 ABORTING theme sync: Shopify returned 0 theme resources but ${localThemeCount} exist locally. Possible API outage.`);
          throw new Error(`Shopify returned 0 theme resources but ${localThemeCount} exist locally - aborting to prevent data loss`);
        }
        logger.debug(`[BackgroundSync] No theme resources from Shopify and none locally - nothing to do`);
        return 0;
      }

      // AGGRESSIVE CLEANUP: Delete theme content that no longer exists in Shopify
      if (onProgress) {
        onProgress(95, 100, `Cleaning up obsolete themes...`);
      }
      if (syncedCombinations.size > 0) {
        // Get all existing theme content for this shop (scoped to the theme
        // domain so the System / Online-Store-Extras / Selling-Plans rubrics,
        // which share this table, are never swept by a theme-only sync).
        const existingThemeContent = await db.themeContent.findMany({
          // Only rows of the theme(s) enumerated THIS run are cleanup candidates.
          // Full sync enumerates only MAIN → never sweeps a scoped theme's rows;
          // scoped sync only its target → never sweeps MAIN's.
          where: { shop: this.shop, domain: 'theme', themeId: { in: [...syncedThemeIds] } },
          select: { resourceId: true, groupId: true }
        });

        // Find combinations that should be deleted
        const toDelete = existingThemeContent.filter(item => {
          const combinationKey = `${item.resourceId}::${item.groupId}`;
          return !syncedCombinations.has(combinationKey);
        });

        if (toDelete.length > 0) {
          logger.debug(`[BackgroundSync] 🗑️ Deleting ${toDelete.length} obsolete theme content groups`);

          const deleteConditions = toDelete.map(item => ({
            resourceId: item.resourceId,
            groupId: item.groupId,
          }));

          await db.$transaction([
            db.themeTranslation.deleteMany({
              where: {
                shop: this.shop,
                domain: 'theme',
                themeId: { in: [...syncedThemeIds] },
                OR: deleteConditions,
              },
            }),
            db.themeContent.deleteMany({
              where: {
                shop: this.shop,
                domain: 'theme',
                themeId: { in: [...syncedThemeIds] },
                OR: deleteConditions,
              },
            }),
          ]);

          logger.debug(`[BackgroundSync] 🗑️ Deleted ${toDelete.length} obsolete theme groups and their translations`);
        }
      }

      // §9.1 Verwaiste-Theme-Cleanup: drop rows for themes that no longer exist
      // (deleted/deinstalled). translatableResources already stops returning a
      // deleted theme's resources, so the combination cleanup above catches most;
      // this is the explicit belt-and-suspenders pass keyed on themeId. Guarded on
      // a non-empty theme list so an API blip never wipes data. themeId "" (legacy/
      // theme-agnostic) is always kept.
      // Skipped in theme-scoped mode: it operates across ALL themes, which is a
      // full-sync concern (and would add a GET_THEMES round-trip to every switch).
      if (!targetThemeId) try {
        const THEME_CAP = 250;
        const themesResp = await this.gateway.graphql(
          `#graphql
            query themeIdsForCleanup { themes(first: ${THEME_CAP}) { nodes { id } } }`
        );
        const themesJson = await themesResp.json();
        const currentThemeIds: string[] = (themesJson.data?.themes?.nodes ?? [])
          .map((n: { id?: string }) => n.id)
          .filter((id: string | undefined): id is string => !!id);
        if (currentThemeIds.length >= THEME_CAP) {
          // Enumeration was capped — we may not have the full theme list, so a
          // notIn delete could wipe valid rows. Skip cleanup this run.
          logger.warn(`[BackgroundSync] Skipping orphan-theme cleanup — theme count hit the ${THEME_CAP} cap (list may be truncated)`);
        } else if (currentThemeIds.length > 0) {
          const keep = [...currentThemeIds, ''];
          const orphanTrans = await db.themeTranslation.deleteMany({
            where: { shop: this.shop, domain: 'theme', themeId: { notIn: keep } },
          });
          const orphanContent = await db.themeContent.deleteMany({
            where: { shop: this.shop, domain: 'theme', themeId: { notIn: keep } },
          });
          if (orphanContent.count > 0 || orphanTrans.count > 0) {
            logger.info(`[BackgroundSync] 🗑️ Removed orphan-theme rows: ${orphanContent.count} ThemeContent, ${orphanTrans.count} ThemeTranslation`);
          }
        } else {
          logger.warn('[BackgroundSync] Skipping orphan-theme cleanup — GET_THEMES returned no themes (possible API blip)');
        }
      } catch (cleanupErr) {
        logger.warn('[BackgroundSync] Orphan-theme cleanup failed (non-fatal)', { error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr) });
      }

      // Log final database statistics
      const finalStats = await db.themeContent.count({
        where: { shop: this.shop }
      });
      const finalTranslationStats = await db.themeTranslation.count({
        where: { shop: this.shop }
      });

      logger.debug(`[BackgroundSync] ✓ Successfully synced ${totalGroups} theme groups`);
      logger.debug(`[BackgroundSync] Database stats: ${finalStats} ThemeContent, ${finalTranslationStats} ThemeTranslations`);

      return totalGroups;
    } catch (error: unknown) {
      logger.error('[BackgroundSync] Error syncing themes:', error);
      throw error;
    }
  }

  // ============================================
  // FLAT-DOMAIN SYNC (System / Online-Store-Extras / Selling-Plans)
  // ============================================

  /**
   * Sync one or more translatable resource types into the shared ThemeContent /
   * ThemeTranslation tables under a non-"theme" domain.
   *
   * Unlike syncAllThemes (which splits one resource type's keys into many groups
   * by key prefix), these domains use ONE GROUP PER RESOURCE: every Shopify
   * resource (e.g. each EMAIL_TEMPLATE) becomes its own nav group. This is the
   * only model that renders correctly because resources of the same type share
   * key names (title/body_html) — collapsing them into a single shared group
   * would dedupe-by-key and lose every resource but the first.
   *
   * Orphan cleanup and the empty-result health check are scoped to `domain`, so
   * these never interfere with each other or with the theme domain.
   */
  private async syncFlatDomain(
    domain: string,
    resourceTypes: { type: string; label: string; icon: string; groupPrefix: string; skipIfEmpty?: boolean }[],
    onProgress?: ProgressCallback
  ): Promise<number> {
    logger.debug(`[BackgroundSync] Syncing domain "${domain}" for shop: ${this.shop}`);
    const { db } = await import("../db.server");

    const locales = await fetchShopLocales(this.gateway.graphql.bind(this.gateway));
    const nonPrimaryLocales = locales.filter((l) => !l.primary);
    const markets = await this.getMarkets();
    const fetchedLayers = fetchedMarketLayers(markets);

    // Preference order for deriving a human group name from a resource's primary
    // content; falls back to the resource-type label (covers SHOP, whose keys are
    // meta_title/meta_description rather than a name).
    const NAME_KEYS = ["title", "name", "label", "subject"];
    // Strip Liquid ({{ }} / {% %}) and the empty brackets/parens it leaves
    // behind. EMAIL_TEMPLATE names are the full email subject line ("Bestellung
    // {{name}} bestätigt", "[{{ shop.name }}] …"), so without this the raw Liquid
    // noise shows in the nav list. Always-on fallback; the AI short title
    // (aiShortTitle) supersedes it when available. Harmless for the other flat
    // domains (their names rarely contain Liquid). stripLiquid is shared with the
    // AI title-excerpt builder (utils/liquid-strip) so both stay in lockstep.
    const deriveName = (content: TranslatableContentItem[], fallback: string): string => {
      for (const nk of NAME_KEYS) {
        const hit = content.find((c) => c.key === nk && c.value && c.value.trim());
        if (hit?.value) {
          const cleaned = stripLiquid(hit.value) || hit.value.trim();
          return cleaned.length > 80 ? `${cleaned.slice(0, 77)}…` : cleaned;
        }
      }
      return fallback;
    };

    const syncedCombinations = new Set<string>();
    let totalGroups = 0;
    let typeIndex = 0;
    // When any resource type fails (GraphQL error or thrown exception) we have an
    // INCOMPLETE view of Shopify for this domain. Running orphan cleanup in that
    // state would delete the failed type's rows (they're absent from
    // syncedCombinations) — silent data loss on a transient API blip. So we skip
    // cleanup for this run and let the next successful cycle reconcile.
    let anySourceFailed = false;

    // Progress is reported per RESOURCE, not just once per resource type. Each
    // resource fans out over every non-primary locale x market layer, so a shop
    // with many storefront filters spends minutes inside a single type — with
    // one tick per type the nav banner sat at 0% for that whole stretch, which
    // reads as a hung sync rather than a slow one.
    const typeSpan = 100 / resourceTypes.length;
    const reportType = (message: string) => {
      if (onProgress) onProgress(Math.round((typeIndex - 1) * typeSpan), 100, message);
    };
    const reportResource = (done: number, total: number, message: string) => {
      if (!onProgress) return;
      const within = total > 0 ? (done / total) * typeSpan : 0;
      onProgress(Math.round((typeIndex - 1) * typeSpan + within), 100, message);
    };

    for (const rt of resourceTypes) {
      typeIndex++;
      reportType(`Syncing ${rt.label}...`);

      try {
        // Paginate translatableResources for this type
        const resources: ThemeResource[] = [];
        let hasNextPage = true;
        let cursor: string | null = null;
        while (hasNextPage) {
          const resp = await this.gateway.graphql(
            `#graphql
              query getDomainTranslatableResources($first: Int!, $resourceType: TranslatableResourceType!, $after: String) {
                translatableResources(first: $first, resourceType: $resourceType, after: $after) {
                  pageInfo { hasNextPage endCursor }
                  edges { node { resourceId translatableContent { key value digest locale } } }
                }
              }`,
            { variables: { first: 250, resourceType: rt.type, after: cursor } }
          );
          const data = await resp.json();
          if (data.errors) {
            logger.error(`[BackgroundSync] Error loading ${rt.type} (domain=${domain})`, { error: data.errors[0]?.message });
            anySourceFailed = true;
            break;
          }
          const pageInfo = data.data?.translatableResources?.pageInfo;
          const edges = data.data?.translatableResources?.edges || [];
          resources.push(...edges.map((e: { node: ThemeResource }) => e.node));
          hasNextPage = pageInfo?.hasNextPage || false;
          cursor = pageInfo?.endCursor || null;
          reportType(`Loading ${rt.label}... (${resources.length})`);
        }

        if (resources.length === 0) {
          logger.debug(`[BackgroundSync] No resources for ${rt.type} (domain=${domain})${rt.skipIfEmpty ? " — skipIfEmpty" : ""}`);
          continue;
        }

        let resourceIndex = 0;
        for (const resource of resources) {
          reportResource(resourceIndex, resources.length, `${rt.label}: ${resourceIndex + 1}/${resources.length}`);
          resourceIndex++;
          const content = (resource.translatableContent || []).filter((c) => c.key);
          if (content.length === 0) continue;

          const shortId = resource.resourceId.split("/").pop() || resource.resourceId;
          const groupId = `${rt.groupPrefix}_${shortId}`;
          const groupName = deriveName(content, rt.label);
          syncedCombinations.add(`${resource.resourceId}::${groupId}`);

          await db.themeContent.upsert({
            where: { shop_resourceId_groupId_themeId: { shop: this.shop, resourceId: resource.resourceId, groupId, themeId: '' } },
            create: {
              shop: this.shop,
              resourceId: resource.resourceId,
              themeId: '',
              resourceType: rt.type,
              resourceTypeLabel: rt.label,
              domain,
              groupId,
              groupName,
              groupIcon: rt.icon,
              // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Prisma JSON column
              translatableContent: content as any,
              lastSyncedAt: new Date(),
            },
            update: {
              resourceType: rt.type,
              resourceTypeLabel: rt.label,
              domain,
              groupName,
              groupIcon: rt.icon,
              // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Prisma JSON column
              translatableContent: content as any,
              lastSyncedAt: new Date(),
            },
          });

          // Fetch + persist foreign-locale translations for this resource.
          const existingRows = await db.themeTranslation.findMany({
            // domain-scoped: each rubric's sync only ever considers its own rows
            // (defense-in-depth; the unique key omits domain). marketId-scoped:
            // rows of layers this run did not fetch are never stale-deleted.
            where: { shop: this.shop, resourceId: resource.resourceId, groupId, domain, marketId: { in: fetchedLayers } },
            select: { id: true, key: true, locale: true, value: true, outdated: true, marketId: true },
          });
          const existingByKeyLocale = new Map(existingRows.map((r) => [`${r.key}::${r.locale}::${r.marketId}`, r]));

          const fetched: (ShopifyTranslation & { marketId: string })[] = [];
          // Markets whose fetch errors for THIS resource are excluded from the
          // stale-delete below so a transient blip never wipes their rows.
          const resourceFailedMarkets = new Set<string>();
          // …and so does a locale whose GLOBAL read failed: a failed read is
          // not a removal (sync-utils translationWriteScope, same rule).
          const resourceFailedGlobalLocales = new Set<string>();
          for (const locale of nonPrimaryLocales) {
            for (const marketId of marketLayersForLocale(markets, locale.locale)) {
              try {
                const tResp = await this.gateway.graphql(
                  `#graphql
                    query getDomainTranslations($resourceId: ID!, $locale: String!, $marketId: ID) {
                      translatableResource(resourceId: $resourceId) {
                        translations(locale: $locale, marketId: $marketId) { key value locale outdated }
                      }
                    }`,
                  { variables: { resourceId: resource.resourceId, locale: locale.locale, marketId: marketId || null } }
                );
                const tData = await tResp.json();
                if (tData.errors || !tData.data?.translatableResource) {
                  if (marketId) resourceFailedMarkets.add(marketId);
                  else resourceFailedGlobalLocales.add(locale.locale);
                  continue;
                }
                const translations: ShopifyTranslation[] = tData.data.translatableResource.translations || [];
                fetched.push(...translations.map((t) => ({ ...t, marketId })));
              } catch (err) {
                logger.error(`[BackgroundSync] Exception fetching ${domain} translations for ${locale.locale}${marketId ? ` (market ${marketId})` : ''}`, { err });
                if (marketId) resourceFailedMarkets.add(marketId);
                else resourceFailedGlobalLocales.add(locale.locale);
              }
            }
          }

          const seen = new Set<string>();
          const relevant = fetched.filter((t) => {
            // ThemeTranslation.value is non-null; Shopify can return null values
            // for an unset translation — skip those rather than crash the insert.
            if (t.value == null) return false;
            const uk = `${t.key}::${t.locale}::${t.marketId}`;
            if (seen.has(uk)) return false;
            seen.add(uk);
            return content.some((c) => c.key === t.key);
          });

          const toCreate: { shop: string; resourceId: string; themeId: string; domain: string; groupId: string; key: string; value: string; locale: string; outdated: boolean; marketId: string }[] = [];
          const toUpdate: { id: string; value: string; outdated: boolean }[] = [];
          for (const t of relevant) {
            const outdated = t.outdated || false;
            const prev = existingByKeyLocale.get(`${t.key}::${t.locale}::${t.marketId}`);
            if (!prev) {
              toCreate.push({ shop: this.shop, resourceId: resource.resourceId, themeId: '', domain, groupId, key: t.key, value: t.value, locale: t.locale, outdated, marketId: t.marketId });
            } else if (prev.value !== t.value || prev.outdated !== outdated) {
              toUpdate.push({ id: prev.id, value: t.value, outdated });
            }
          }

          const CHUNK = 500;
          for (let i = 0; i < toCreate.length; i += CHUNK) {
            await db.themeTranslation.createMany({ data: toCreate.slice(i, i + CHUNK), skipDuplicates: true });
          }
          for (let i = 0; i < toUpdate.length; i += CHUNK) {
            await db.$transaction(
              toUpdate.slice(i, i + CHUNK).map((u) =>
                db.themeTranslation.update({ where: { id: u.id }, data: { value: u.value, outdated: u.outdated } })
              )
            );
          }

          // Delete locale rows no longer present in Shopify (existingRows is
          // already scoped to the fetched market layers; markets whose fetch
          // errored for this resource additionally keep their rows).
          const currentKeys = new Set(relevant.map((t) => `${t.key}::${t.locale}::${t.marketId}`));
          const keysToDelete = existingRows
            .filter((r) =>
              !currentKeys.has(`${r.key}::${r.locale}::${r.marketId}`) &&
              !resourceFailedMarkets.has(r.marketId) &&
              !(r.marketId === '' && resourceFailedGlobalLocales.has(r.locale)))
            .map((r) => ({ key: r.key, locale: r.locale, marketId: r.marketId }));
          for (let i = 0; i < keysToDelete.length; i += CHUNK) {
            await db.themeTranslation.deleteMany({
              where: { shop: this.shop, resourceId: resource.resourceId, groupId, domain, OR: keysToDelete.slice(i, i + CHUNK) },
            });
          }

          totalGroups++;
        }
      } catch (error) {
        if (isAbortError(error)) throw error;
        anySourceFailed = true;
        logger.error(`[BackgroundSync] Error syncing ${rt.type} (domain=${domain})`, { error });
      }
    }

    // Health check: do not wipe local rows on an empty Shopify response (outage).
    if (syncedCombinations.size === 0) {
      const localCount = await db.themeContent.count({ where: { shop: this.shop, domain } });
      if (localCount > 0) {
        logger.error(`[BackgroundSync] 🔴 ABORTING ${domain} sync: Shopify returned 0 resources but ${localCount} exist locally.`);
        throw new Error(`Shopify returned 0 ${domain} resources but ${localCount} exist locally - aborting to prevent data loss`);
      }
      return 0;
    }

    // Orphan cleanup, scoped to this domain only. Skipped on partial failure so
    // a transient error never deletes the failed type's still-valid rows.
    if (anySourceFailed) {
      logger.warn(`[BackgroundSync] Skipping ${domain} orphan cleanup — a resource type failed this run (incomplete view).`);
      logger.debug(`[BackgroundSync] ✓ Synced ${totalGroups} groups for domain "${domain}" (cleanup deferred)`);
      return totalGroups;
    }
    const existing = await db.themeContent.findMany({ where: { shop: this.shop, domain }, select: { resourceId: true, groupId: true } });
    const toDelete = existing.filter((i) => !syncedCombinations.has(`${i.resourceId}::${i.groupId}`));
    if (toDelete.length > 0) {
      const conditions = toDelete.map((i) => ({ resourceId: i.resourceId, groupId: i.groupId }));
      await db.$transaction([
        db.themeTranslation.deleteMany({ where: { shop: this.shop, domain, OR: conditions } }),
        db.themeContent.deleteMany({ where: { shop: this.shop, domain, OR: conditions } }),
      ]);
      logger.debug(`[BackgroundSync] 🗑️ Deleted ${toDelete.length} obsolete ${domain} groups`);
    }

    logger.debug(`[BackgroundSync] ✓ Synced ${totalGroups} groups for domain "${domain}"`);
    return totalGroups;
  }

  /** System rubric (Pro+): notifications, payment, packing slips. */
  async syncSystemContent(onProgress?: ProgressCallback): Promise<number> {
    return this.syncFlatDomain("system", [
      { type: "EMAIL_TEMPLATE", label: "Benachrichtigung", icon: "✉️", groupPrefix: "email" },
      { type: "PAYMENT_GATEWAY", label: "Zahlungsanbieter", icon: "💳", groupPrefix: "payment", skipIfEmpty: true },
      { type: "PACKING_SLIP_TEMPLATE", label: "Lieferschein", icon: "📦", groupPrefix: "packing", skipIfEmpty: true },
    ], onProgress);
  }

  /** Delivery rubric (Basic+): checkout-facing shipping/delivery method names. */
  async syncDeliveryContent(onProgress?: ProgressCallback): Promise<number> {
    return this.syncFlatDomain("delivery", [
      { type: "DELIVERY_METHOD_DEFINITION", label: "Versandmethode", icon: "🚚", groupPrefix: "delivery" },
    ], onProgress);
  }

  /** Online-Store extras: storefront filters + shop SEO metadata. */
  async syncOnlineStoreExtras(onProgress?: ProgressCallback): Promise<number> {
    return this.syncFlatDomain("online_store_extras", [
      { type: "FILTER", label: "Filter", icon: "🔍", groupPrefix: "filter" },
      { type: "SHOP", label: "Shop-Metadaten", icon: "🏪", groupPrefix: "shop_metadata" },
    ], onProgress);
  }

  /** Selling plans (subscriptions) — conditional, empty on shops without them. */
  async syncSellingPlans(onProgress?: ProgressCallback): Promise<number> {
    return this.syncFlatDomain("selling_plans", [
      { type: "SELLING_PLAN_GROUP", label: "Abo-Gruppe", icon: "📚", groupPrefix: "splan_group", skipIfEmpty: true },
      { type: "SELLING_PLAN", label: "Abo-Plan", icon: "🔁", groupPrefix: "splan", skipIfEmpty: true },
    ], onProgress);
  }

  /**
   * Cookie-Banner rubric — distinct from syncFlatDomain because COOKIE_BANNER
   * lives only in Shopify's `unstable` TranslatableResourceType enum (the rest of
   * the ThemeContent domains use the pinned stable enum). The reads therefore go
   * through a raw fetch against /admin/api/unstable/graphql.json. Persistence is
   * under domain="customer_privacy" (Shopify's own term — chosen to keep the
   * substring "cookie_banner" out of every URL so Brave Shields / EasyPrivacy
   * filters do not silently drop the API calls). The editor renders via the
   * standard ThemeContentDomainPage.
   *
   * Degrades silently to a no-op return 0 when the resource is unreachable on
   * this shop (e.g. region without Customer-Privacy cookie banner enabled, or
   * Shopify schema drift) — matches the original page's "Coming Soon" behaviour
   * without the bespoke UI: the loader simply finds no themeContent rows.
   */
  async syncCookieBanner(onProgress?: ProgressCallback): Promise<number> {
    logger.debug(`[BackgroundSync] Syncing customer_privacy (cookie banner) for shop: ${this.shop}`);
    const { db } = await import("../db.server");

    // One-shot cleanup of legacy rows from the pre-rename sync (domain was
    // "cookie_banner" until we renamed it to dodge ad-blocker filter lists).
    // Idempotent: the deletes are domain-scoped and no other code touches that
    // domain anymore, so once the table has no "cookie_banner" rows this is a
    // no-op forever. Cheaper than a one-shot migration script.
    await db.$transaction([
      db.themeTranslation.deleteMany({ where: { shop: this.shop, domain: "cookie_banner" } }),
      db.themeContent.deleteMany({ where: { shop: this.shop, domain: "cookie_banner" } }),
    ]);
    const {
      getCookieBannerAvailability,
      getCookieBannerResources,
      readCookieBannerTranslations,
    } = await import("../utils/cookie-banner-availability.server");

    // The unstable endpoint needs the raw token, and only the OFFLINE one: a
    // background sync must not borrow a merchant's online (user) token, and
    // with expiring offline tokens a token read from storage without the
    // refresh step can already be dead. offline-admin.server.ts refreshes it.
    const { getOfflineAccessToken } = await import("../utils/offline-admin.server");
    let accessToken: string;
    try {
      accessToken = await getOfflineAccessToken(this.shop);
    } catch (error) {
      logger.debug(`[BackgroundSync] No offline session token for ${this.shop} — skipping cookie_banner sync`, {
        error: error instanceof Error ? error.message : String(error),
      });
      return 0;
    }
    const cbSession = { shop: this.shop, accessToken };

    if (onProgress) onProgress(5, 100, "Probing cookie-banner availability…");
    const availability = await getCookieBannerAvailability(cbSession);
    if (availability !== "available") {
      logger.debug(`[BackgroundSync] cookie_banner unavailable for ${this.shop} — sync no-op`);
      // Mirror the orphan-cleanup safety: if rows exist locally but Shopify now
      // says unavailable, we leave them in place. The next successful probe
      // reconciles. (A "Shopify deleted the cookie banner" event is not a thing
      // we should infer from a probe error.)
      return 0;
    }

    if (onProgress) onProgress(15, 100, "Fetching cookie-banner content…");
    const resources = await getCookieBannerResources(cbSession);
    if (resources === null) {
      logger.debug(`[BackgroundSync] cookie_banner content fetch failed for ${this.shop} — sync no-op`);
      return 0;
    }

    const locales = await fetchShopLocales(this.gateway.graphql.bind(this.gateway));
    const nonPrimaryLocales = locales.filter((l) => !l.primary);

    const NAME_KEYS = ["title", "name", "label"];
    const deriveName = (content: TranslatableContentItem[], fallback: string): string => {
      for (const nk of NAME_KEYS) {
        const hit = content.find((c) => c.key === nk && c.value && c.value.trim());
        if (hit?.value) return hit.value.length > 80 ? `${hit.value.slice(0, 77)}…` : hit.value;
      }
      return fallback;
    };

    const syncedCombinations = new Set<string>();
    let totalGroups = 0;
    let resIdx = 0;

    for (const resource of resources) {
      resIdx++;
      if (onProgress) {
        onProgress(20 + Math.round((resIdx / Math.max(resources.length, 1)) * 70), 100,
          `Syncing cookie-banner ${resIdx}/${resources.length}`);
      }

      // CookieBannerResource's translatableContent uses {key,value,digest,locale}
      // where value/digest are nullable. ThemeContent's JSON column treats
      // these as opaque, so the cast preserves the shape without losing nulls.
      const content = (resource.translatableContent || []).filter((c) => c.key);
      if (content.length === 0) continue;

      const shortId = resource.resourceId.split("/").pop() || resource.resourceId;
      const groupId = `customer_privacy_${shortId}`;
      const groupName = deriveName(
        content as unknown as TranslatableContentItem[],
        "Cookie banner"
      );
      syncedCombinations.add(`${resource.resourceId}::${groupId}`);

      await db.themeContent.upsert({
        where: { shop_resourceId_groupId_themeId: { shop: this.shop, resourceId: resource.resourceId, groupId, themeId: '' } },
        create: {
          shop: this.shop,
          resourceId: resource.resourceId,
          themeId: '',
          resourceType: "COOKIE_BANNER",
          resourceTypeLabel: "Cookie banner",
          domain: "customer_privacy",
          groupId,
          groupName,
          groupIcon: "🍪",
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Prisma JSON column
          translatableContent: content as any,
          lastSyncedAt: new Date(),
        },
        update: {
          resourceType: "COOKIE_BANNER",
          resourceTypeLabel: "Cookie banner",
          domain: "customer_privacy",
          groupName,
          groupIcon: "🍪",
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Prisma JSON column
          translatableContent: content as any,
          lastSyncedAt: new Date(),
        },
      });

      // Fetch + persist foreign-locale translations (raw unstable fetch — the
      // gateway can't reach the unstable endpoint).
      const existingRows = await db.themeTranslation.findMany({
        where: { shop: this.shop, resourceId: resource.resourceId, groupId, domain: "customer_privacy" },
        select: { id: true, key: true, locale: true, value: true, outdated: true },
      });
      const existingByKeyLocale = new Map(existingRows.map((r) => [`${r.key}::${r.locale}`, r]));

      const fetched: ShopifyTranslation[] = [];
      // Locales whose read FAILED keep their rows: a failed read is not a
      // removal (sync-utils translationWriteScope, same rule).
      const failedLocales = new Set<string>();
      for (const locale of nonPrimaryLocales) {
        const translations = await readCookieBannerTranslations(cbSession, resource.resourceId, locale.locale);
        if (translations === null) {
          failedLocales.add(locale.locale);
          continue;
        }
        for (const t of translations) {
          if (t.value == null) continue;
          fetched.push({ key: t.key, value: t.value, locale: t.locale, outdated: t.outdated });
        }
      }

      const seen = new Set<string>();
      const relevant = fetched.filter((t) => {
        const uk = `${t.key}::${t.locale}`;
        if (seen.has(uk)) return false;
        seen.add(uk);
        return content.some((c) => c.key === t.key);
      });

      const toCreate: { shop: string; resourceId: string; themeId: string; domain: string; groupId: string; key: string; value: string; locale: string; outdated: boolean }[] = [];
      const toUpdate: { id: string; value: string; outdated: boolean }[] = [];
      for (const t of relevant) {
        const outdated = t.outdated || false;
        const prev = existingByKeyLocale.get(`${t.key}::${t.locale}`);
        if (!prev) {
          toCreate.push({ shop: this.shop, resourceId: resource.resourceId, themeId: '', domain: "customer_privacy", groupId, key: t.key, value: t.value, locale: t.locale, outdated });
        } else if (prev.value !== t.value || prev.outdated !== outdated) {
          toUpdate.push({ id: prev.id, value: t.value, outdated });
        }
      }

      const CHUNK = 500;
      for (let i = 0; i < toCreate.length; i += CHUNK) {
        await db.themeTranslation.createMany({ data: toCreate.slice(i, i + CHUNK), skipDuplicates: true });
      }
      for (let i = 0; i < toUpdate.length; i += CHUNK) {
        await db.$transaction(
          toUpdate.slice(i, i + CHUNK).map((u) =>
            db.themeTranslation.update({ where: { id: u.id }, data: { value: u.value, outdated: u.outdated } })
          )
        );
      }

      const currentKeys = new Set(relevant.map((t) => `${t.key}::${t.locale}`));
      const keysToDelete = existingRows
        .filter((r) => !currentKeys.has(`${r.key}::${r.locale}`) && !failedLocales.has(r.locale))
        .map((r) => ({ key: r.key, locale: r.locale }));
      for (let i = 0; i < keysToDelete.length; i += CHUNK) {
        await db.themeTranslation.deleteMany({
          where: { shop: this.shop, resourceId: resource.resourceId, groupId, domain: "customer_privacy", OR: keysToDelete.slice(i, i + CHUNK) },
        });
      }

      totalGroups++;
    }

    // Orphan cleanup, scoped to this domain only. Skipping the cleanup when
    // Shopify returned 0 resources is essential — that path is taken when the
    // unstable endpoint is reachable but the shop has no cookie banner today.
    // We must NOT use it to wipe rows on a shop that had a banner before; the
    // upstream availability guard means we only reach here on a confirmed
    // "available" probe, so an empty resources[] is authoritative.
    const existing = await db.themeContent.findMany({
      where: { shop: this.shop, domain: "customer_privacy" },
      select: { resourceId: true, groupId: true },
    });
    const toDelete = existing.filter((i) => !syncedCombinations.has(`${i.resourceId}::${i.groupId}`));
    if (toDelete.length > 0) {
      const conditions = toDelete.map((i) => ({ resourceId: i.resourceId, groupId: i.groupId }));
      await db.$transaction([
        db.themeTranslation.deleteMany({ where: { shop: this.shop, domain: "customer_privacy", OR: conditions } }),
        db.themeContent.deleteMany({ where: { shop: this.shop, domain: "customer_privacy", OR: conditions } }),
      ]);
      logger.debug(`[BackgroundSync] 🗑️ Deleted ${toDelete.length} obsolete customer_privacy groups`);
    }

    logger.debug(`[BackgroundSync] ✓ Synced ${totalGroups} customer_privacy (cookie-banner) groups`);
    return totalGroups;
  }

  // ============================================
  // HELPER METHODS
  // ============================================

  // ============================================
  // WRAPPER METHOD
  // ============================================

  /**
   * Recurring incremental sync for webhook-less content types.
   *
   * Plan-aware via the central getSyncScope (same source of truth as the
   * initial sync) so it only fetches what the plan entitles and stays correct
   * if the plan config changes. Covers the webhook-less types: pages, policies,
   * themes, metaobjects, and — added because Shopify offers no article/menu
   * webhooks and they would otherwise go permanently stale after the initial
   * sync — articles and menus. Products/collections are intentionally NOT here
   * (kept fresh by their Shopify webhooks). Disabled phases are skipped (not
   * fetched); pruning no-longer-entitled data stays planCacheCleanup's job.
   *
   * @returns Statistics about the sync operation
   */
  async syncAll(): Promise<SyncStats> {
    const startTime = Date.now();

    logger.debug(`[BackgroundSync] Starting full sync for shop: ${this.shop}`);

    try {
      // Resolve the plan scope (BackgroundSyncService otherwise reads no plan).
      const settings = await db.aISettings.findUnique({
        where: { shop: this.shop },
        select: { subscriptionPlan: true },
      });
      const plan = (settings?.subscriptionPlan || 'free') as Plan;
      const scope = getSyncScope(plan);

      const contentSync = new ContentSyncService(this.gateway, this.shop);

      // Run all entitled syncs in parallel; disabled phases resolve to 0.
      // Gating for the new domains (until they get their own SyncPhase entries
      // in Phase 4): system + selling_plans mirror the themes (Pro+) entitlement;
      // online_store_extras is small + high-value and runs on every tier.
      const [pages, policies, themes, metaobjects, articles, menus, system, delivery, onlineStoreExtras, sellingPlans, cookieBanner] = await Promise.all([
        scope.pages.enabled
          ? this.syncAllPages(scope.pages.max).catch(err => {
              logger.error('[BackgroundSync] Pages sync failed:', err);
              return 0;
            })
          : Promise.resolve(0),
        scope.policies.enabled
          ? this.syncAllPolicies().catch(err => {
              logger.error('[BackgroundSync] Policies sync failed:', err);
              return 0;
            })
          : Promise.resolve(0),
        scope.themes.enabled
          ? this.syncAllThemes().catch(err => {
              logger.error('[BackgroundSync] Themes sync failed:', err);
              return 0;
            })
          : Promise.resolve(0),
        scope.metaobjects.enabled
          ? this.syncAllMetaobjects().catch(err => {
              logger.error('[BackgroundSync] Metaobjects sync failed:', err);
              return 0;
            })
          : Promise.resolve(0),
        scope.articles.enabled
          ? contentSync.syncAllArticles(scope.articles.max)
              .then(r => r.synced)
              .catch(err => {
                logger.error('[BackgroundSync] Articles sync failed:', err);
                return 0;
              })
          : Promise.resolve(0),
        scope.menus.enabled
          ? contentSync.syncAllMenus().catch(err => {
              logger.error('[BackgroundSync] Menus sync failed:', err);
              return 0;
            })
          : Promise.resolve(0),
        // System (notifications/payment/packing) entitled Pro+ — gate directly
        // off the entitlement source so it can't drift from canAccessContentType.
        canAccessContentType(plan, 'system')
          ? this.syncSystemContent().catch(err => {
              logger.error('[BackgroundSync] System sync failed:', err);
              return 0;
            })
          : Promise.resolve(0),
        // Delivery (checkout shipping names) entitled Basic+ — gate directly off
        // the entitlement source so it can't drift from canAccessContentType.
        canAccessContentType(plan, 'delivery')
          ? this.syncDeliveryContent().catch(err => {
              logger.error('[BackgroundSync] Delivery sync failed:', err);
              return 0;
            })
          : Promise.resolve(0),
        // Online-Store extras (Filter + Shop-Metadaten) entitled on every tier.
        this.syncOnlineStoreExtras().catch(err => {
          logger.error('[BackgroundSync] Online-Store-Extras sync failed:', err);
          return 0;
        }),
        // Selling plans (subscriptions) entitled Pro+ — gate directly off the
        // entitlement source so it can't drift from canAccessContentType.
        canAccessContentType(plan, 'sellingPlans')
          ? this.syncSellingPlans().catch(err => {
              logger.error('[BackgroundSync] Selling-Plans sync failed:', err);
              return 0;
            })
          : Promise.resolve(0),
        // Cookie banner shares the onlineStoreExtras entitlement (every tier) —
        // gracefully no-ops when the unstable endpoint is unreachable, so it's
        // safe to run unconditionally.
        this.syncCookieBanner().catch(err => {
          logger.error('[BackgroundSync] Cookie-Banner sync failed:', err);
          return 0;
        }),
      ]);

      const duration = Date.now() - startTime;
      const stats: SyncStats = {
        pages,
        policies,
        themes,
        metaobjects,
        articles,
        menus,
        system,
        delivery,
        onlineStoreExtras,
        sellingPlans,
        cookieBanner,
        total: pages + policies + themes + metaobjects + articles + menus + system + delivery + onlineStoreExtras + sellingPlans + cookieBanner,
        duration,
      };

      logger.debug(`[BackgroundSync] ✓ Full sync complete in ${duration}ms (plan=${plan})`);
      logger.debug(`[BackgroundSync]   Pages: ${pages}, Policies: ${policies}, Themes: ${themes}, Metaobjects: ${metaobjects}, Articles: ${articles}, Menus: ${menus}, System: ${system}, Delivery: ${delivery}, Extras: ${onlineStoreExtras}, SellingPlans: ${sellingPlans}, CookieBanner: ${cookieBanner}`);

      return stats;
    } catch (error: unknown) {
      logger.error('[BackgroundSync] Full sync failed:', error);
      throw error;
    }
  }

  /**
   * Sync all metaobjects
   */
  private async syncAllMetaobjects(): Promise<number> {
    try {
      const { MetaobjectSyncService } = await import('./metaobject-sync.service');
      const metaobjectSync = new MetaobjectSyncService(this.gateway, this.shop);

      const result = await metaobjectSync.syncAll();
      return result.metaobjects;
    } catch (error: unknown) {
      logger.error('[BackgroundSync] Metaobjects sync error:', error);
      return 0;
    }
  }
}
