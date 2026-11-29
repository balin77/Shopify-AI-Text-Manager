/**
 * Shopify Content Service
 * Centralized service for managing Shopify content via GraphQL API
 */

import { TRANSLATE_CONTENT, UPDATE_PAGE, UPDATE_ARTICLE, UPDATE_SHOP_POLICY, UPDATE_COLLECTION, UPDATE_BLOG, METAFIELDS_DELETE } from "../../app/graphql/content.mutations";
import { GET_TRANSLATIONS, GET_TRANSLATIONS_WITH_DIGESTS, GET_TRANSLATABLE_CONTENT, GET_MARKETS } from "../../app/graphql/content.queries";
import { loggers } from '../../app/utils/logger.server';
import { markTranslationSaved } from '../../app/utils/translation-save-lock.server';
import { featuredAltLockId, marketLayerLockId } from '../../app/services/translations/translation-locks.shared';
import { FIELD_TO_TRANSLATION_KEY, fieldTranslationKeyMap } from '../../app/services/translations/translation-keys.shared';
import { collectRetranslationTaskIds } from '../../app/services/translations/retranslation-tasks.shared';
import { echoComparisonKey, ECHO_PAIR_SEP } from '../../app/services/translations/translation-echo.shared';
import type { VerifiedWriteResult, TranslationUserError } from '../../app/services/translations/verified-translations.server';
import { isProviderKeyRejection, isManagedRefusal, localeName } from './ai.service';
import { SeoOtherHalfUnreadableError, seoOtherHalfRefusalBody } from '../../app/services/editor/seo-half-refusal.shared';
import { attributeInputFor as buildAttributeInput } from '../../app/services/content-attributes.shared';
import {
  keywordTranslationDirective,
  keywordTranslationDirectiveMulti,
  type LocaleKeywords,
} from '../../app/services/seo/keyword-translation-prompt';
// The ONE threshold for "this came back byte-identical, so it was not
// translated" — shared with translateFieldsToLocalesBatch's own guard rather
// than restated, or the batch and the retry beside it would disagree.
import { TRANSLATION_BATCH } from '../../app/config/constants';
import type { PrismaClient } from "@prisma/client";
import type { MarketInfo } from "../../app/types/content-editor.types";

export interface ShopifyAdminClient {
  graphql: (query: string, options?: { variables?: Record<string, unknown> }) => Promise<Response>;
}

/**
 * UI field name → Shopify translatable-content key — THE canonical map.
 *
 * IMPORTANT — Shopify is inconsistent with body field naming:
 *   Product, Collection, Page, Article → translation key is "body_html"
 *   ShopPolicy                         → translation key is "body"
 *
 * This is a Shopify API inconsistency: the GraphQL *mutation* input for Page
 * and Article also uses "body", but the *translatable content* key (used in
 * translationsRegister and returned by the translatableContent query) is
 * "body_html". ShopPolicy is the only resource type where both mutation and
 * translation key use plain "body" — resolve that one exception via
 * fieldTranslationKeyMap(resourceType).
 *
 * This constant used to exist as three inline copies inside this file (Plan
 * §6.1: "a third copy would be the bug that surfaces later") — every caller,
 * including the bulk editor (app/services/bulk-editor/translations.server.ts),
 * must use this export instead of re-declaring the mapping.
 *
 * See also: docs/reference/SHOPIFY_TRANSLATABLE_CONTENT_TYPES.md
 */
export { FIELD_TO_TRANSLATION_KEY, fieldTranslationKeyMap };

/**
 * One string, comparable to another that may have been through a sanitizer.
 *
 * Only ever used to answer "did the model hand the SOURCE back", never to
 * decide what gets stored — the value written is always the one that came off
 * the wire.
 */
function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}



/**
 * What a `translationsRegister` response PROVES was stored.
 *
 * CLAUDE.md: "A save is only successful if Shopify echoes back the keys —
 * `userErrors` alone is not enough. Historic bug pattern: silent no-op when
 * Shopify accepted the call but stored nothing." `TRANSLATE_CONTENT` already
 * selects `translations { locale key value }`, so nothing new goes on the
 * wire; this is only the reader for it, keyed the way `registerAndVerify`
 * (app/services/bulk-editor/translations.server.ts) keys its confirmation: on
 * (locale, key), never on the value — Shopify may normalise what it stores,
 * and a value that came back different is still a value that came back.
 */
interface TranslationEcho {
  /**
   * Whether the response answered the question at all.
   *
   * An echo ARRAY that came back empty is an answer: "nothing was stored".
   * A response with no `translationsRegister` payload, or with `translations`
   * null/absent — a throttled `data: null`, a truncated body — is NOT an
   * answer: it says we do not know. The three save tiers treat the two
   * differently on purpose (see their comments), because reading "we do not
   * know" as "nothing was stored" turns one bad response into a report that
   * every locale failed.
   */
  known: boolean;
  /**
   * `locale\0key` → the value Shopify said it STORED under that pair, or
   * `null` where the echo named the pair but carried no usable value.
   *
   * Two different questions, deliberately in one map. PRESENCE of the pair is
   * the confirmation — that is the echo rule and nothing about it changed.
   * The VALUE beside it is what the mirror should hold: Shopify normalises
   * what it stores (a `handle` most visibly, since nothing on the
   * translate-all path slug-sanitises one before sending it), and mirroring
   * the SENT value leaves the local row spelling a URL the storefront does
   * not serve — which `resolvePathsToResources` then fails to resolve and a
   * translated-handle redirect would point at a 404.
   *
   * `null` is NOT "Shopify stored an empty value": an echo entry without a
   * usable value is a present key and an absent answer about its content, so
   * the caller falls back to what it sent — exactly what `confirmedValues` in
   * `registerAndVerify` (app/services/bulk-editor/translations.server.ts) does
   * with the same case. Empty when `known` is false.
   */
  stored: Map<string, string | null>;
}

function readTranslationEcho(data: any): TranslationEcho {
  const payload = data?.data?.translationsRegister;
  const echoed = payload?.translations;
  if (!payload || !Array.isArray(echoed)) return { known: false, stored: new Map() };

  const stored = new Map<string, string | null>();
  for (const t of echoed) {
    if (t && typeof t.key === 'string' && typeof t.locale === 'string') {
      stored.set(
        echoKeyOf(t.locale, t.key),
        typeof t.value === 'string' && t.value !== '' ? t.value : null,
      );
    }
  }
  return { known: true, stored };
}

/**
 * The locale is compared CASE-INSENSITIVELY, and that is not tidiness: the
 * target locales arrive from client form data and Shopify is documented as
 * inconsistent about the case of a regional code (the theme-file rule in
 * CLAUDE.md exists for the same reason — `pt-BR` is served as `pt-br`). A
 * translation stored under a spelling that differs only in case is the SAME
 * translation, and reading its echo as a miss would report a whole locale as
 * refused while the storefront serves it. The KEY is compared exactly:
 * translatable-content keys are lower-case ASCII by construction, so there is
 * nothing to normalise and no reason to widen the match.
 */
function echoKeyOf(locale: string, translationKey: string): string {
  return echoComparisonKey(locale, translationKey);
}

/** Did Shopify echo THIS (locale, key) back? `false` for an unknown echo, so
 *  every caller has to decide what to do with `known` itself. */
function echoConfirms(echo: TranslationEcho, locale: string, translationKey: string): boolean {
  return echo.stored.has(echoKeyOf(locale, translationKey));
}

/**
 * The value Shopify said it STORED for this (locale, key) — `null` when the
 * pair was not echoed at all, and equally when it was echoed without a usable
 * value. Both mean the same thing to a caller: there is no better answer than
 * what you sent, so mirror that. The distinction that matters (was it stored?)
 * is `echoConfirms`, and this is never a substitute for it — a caller that
 * asked this first would read a normalised-to-nothing echo as a refusal.
 */
function echoedValue(echo: TranslationEcho, locale: string, translationKey: string): string | null {
  return echo.stored.get(echoKeyOf(locale, translationKey)) ?? null;
}

/** What `saveTranslations` answers with -- see its throw contract. */
export interface SaveTranslationsResult extends VerifiedWriteResult {
  /** key -> the digest the write used. */
  digests: Map<string, string>;
  /** Keys that had no digest: NOT sent to Shopify, so not saved anywhere. */
  noDigest: string[];
  /** Keys that were sent and Shopify did not echo back. */
  unconfirmedKeys: string[];
}

/** What `deleteAllTranslationsForKeys` answers with. */
export interface DeleteTranslationsResult {
  /** True only when EVERY (locale, key) asked for is confirmed removed. */
  success: boolean;
  /** Confirmed `${locale}\0${key}` pairs, keyed by the SENT locale spelling. */
  confirmedPairs: Set<string>;
  /** Pairs not confirmed (restricted to `localPairs` when the caller gave them). */
  unconfirmedPairs: string[];
  userErrors: TranslationUserError[];
}

/** `${locale}\0${key}` -- the pair spelling `removeAndVerify*` confirms by. */
const localeKeyPair = (locale: string, key: string): string => `${locale}${ECHO_PAIR_SEP}${key}`;

/**
 * The echo rule for a collection's / article's FEATURED-IMAGE alt: the mutation
 * answers `userErrors: []` for a call it accepted, and only the echoed
 * `image.altText` says what Shopify STORED. Returns the problem (or null when
 * the echo confirms the value) instead of throwing: the same mutation carries
 * the title, body and SEO fields, which Shopify has already written by the
 * time the echo is read, so throwing would fail a save that mostly succeeded
 * and skip those fields' mirror, purge and repair. The caller leaves the ALT
 * half unmirrored and unrepaired, so the cache never claims an alt Shopify
 * does not hold and no translation repair runs for a primary that did not
 * change. `""` and null are the same "no alt".
 */
function featuredAltEchoProblem(
  resource: { image?: { altText?: string | null } | null } | null | undefined,
  sent: string,
): string | null {
  if (!resource || !('image' in resource)) {
    return 'Shopify did not confirm the image alt text (no echo) - please try again.';
  }
  const stored = (resource.image?.altText ?? '').trim();
  if (stored !== (sent ?? '').trim()) {
    return 'Shopify did not confirm the image alt text (it stored a different value) - please try again.';
  }
  return null;
}

export class ShopifyContentService {
  private admin: ShopifyAdminClient;

  constructor(admin: ShopifyAdminClient) {
    this.admin = admin;
  }

  /**
   * Load translations for a specific resource and locale.
   *
   * @param marketId Market GID for market-specific translations; "" (default) =
   *                 global layer. Mirrors the marketId param on saveTranslations.
   */
  async loadTranslations(resourceId: string, locale: string, marketId: string = "") {
    const response = await this.admin.graphql(GET_TRANSLATIONS, {
      variables: { resourceId, locale, marketId: marketId || null }
    });

    if (!response.ok) {
      throw new Error(`Shopify API error: HTTP ${response.status}`);
    }
    const data = await response.json();
    if (data.errors?.length > 0) {
      throw new Error(`GraphQL error in loadTranslations: ${data.errors[0].message}`);
    }
    return data.data?.translatableResource?.translations || [];
  }

  /**
   * `loadTranslations` plus the digests of the SAME read, for a read-back
   * mirror. A translation row carries no digest of its own: the digest that
   * stale detection compares is the SOURCE's, so it comes from the
   * `translatableContent` selected beside the translations. A row Shopify
   * flags `outdated` was written against an OLDER source, so it gets NO digest
   * (the current one would hide that it is stale). Rows with no value (Shopify
   * answers a row per translatable key, `value: null` where the locale has
   * nothing) are not translations and are dropped.
   */
  async loadTranslationsWithDigests(resourceId: string, locale: string, marketId: string = "") {
    const response = await this.admin.graphql(GET_TRANSLATIONS_WITH_DIGESTS, {
      variables: { resourceId, locale, marketId: marketId || null },
    });
    if (!response.ok) {
      throw new Error(`Shopify API error: HTTP ${response.status}`);
    }
    const data = await response.json();
    if (data.errors?.length > 0) {
      throw new Error(`GraphQL error in loadTranslationsWithDigests: ${data.errors[0].message}`);
    }
    const resource = data.data?.translatableResource;
    const digests: Record<string, string> = {};
    for (const c of resource?.translatableContent ?? []) {
      if (c?.key && c?.digest) digests[c.key] = c.digest;
    }
    const translations: Array<{ key: string; value: string; locale: string; digest: string | null }> = [];
    for (const t of resource?.translations ?? []) {
      if (typeof t?.value !== 'string' || t.value === '') continue;
      translations.push({
        key: t.key,
        value: t.value,
        locale: t.locale,
        digest: t.outdated ? null : digests[t.key] ?? null,
      });
    }
    return { translations, digests };
  }

  /**
   * Load translatable content with digests for a resource
   */
  async loadTranslatableContent(resourceId: string) {
    const response = await this.admin.graphql(GET_TRANSLATABLE_CONTENT, {
      variables: { resourceId }
    });

    if (!response.ok) {
      throw new Error(`Shopify API error: HTTP ${response.status}`);
    }
    const data = await response.json();
    if (data.errors?.length > 0) {
      throw new Error(`GraphQL error in loadTranslatableContent: ${data.errors[0].message}`);
    }
    const content = data.data?.translatableResource?.translatableContent || [];

    // Create digest map and value map for quick lookup
    const digestMap: Record<string, string> = {};
    const valueMap: Record<string, string> = {};
    content.forEach((item: { key: string; digest: string; value?: string }) => {
      digestMap[item.key] = item.digest;
      if (item.value) valueMap[item.key] = item.value;
    });

    // Diagnostic: log all returned keys with digest presence
    loggers.translation('debug', `Resource ${resourceId} - returned ${content.length} translatable fields`, { fields: content.map((c: { key: string; digest?: string; value?: string }) => `${c.key}=${c.digest ? 'HAS_DIGEST' : 'NO_DIGEST'}(val=${c.value ? c.value.substring(0, 30) : 'EMPTY'})`) });

    return { digestMap, valueMap };
  }

  /**
   * Save translations for ONE locale of a resource and return the VERIFIED
   * result (confirmed keys, the values Shopify stored, the digests used, the
   * keys that had no digest and were never sent, the unconfirmed ones).
   *
   * THROW CONTRACT (docs/plans/PLAN_TRANSLATION_WRITE_UNIFICATION.md B+C):
   *   - throws on a transport / top-level GraphQL error (nothing is known);
   *   - does NOT throw on `userErrors` and does NOT throw when Shopify accepts
   *     the call and echoes nothing: both are answers, not faults, and they
   *     arrive as `unconfirmedKeys` (+ `userErrors`). It used to throw on
   *     userErrors and return the raw echo, which every caller ignored -- so an
   *     accepted-but-unechoed write was mirrored locally as a success. Callers
   *     now read the result: they mirror ONLY `confirmedKeys` (with their
   *     digest) and report `unconfirmedKeys` / `noDigest` as failed.
   *   - one locale per call: the result is keyed by KEY, and a key echoed for
   *     one locale would read as confirmed for the other. Mixed locales throw.
   */
  async saveTranslations(
    resourceId: string,
    translations: Array<{ key: string; value: string; locale: string }>,
    /** Market GID for a market-specific override; "" (default) = global (all markets). */
    marketId: string = "",
  ): Promise<SaveTranslationsResult> {
    const locales = new Set(translations.map((t) => t.locale));
    if (locales.size > 1) {
      throw new Error('saveTranslations takes ONE locale per call');
    }

    // Fetch digest map first. The DETAILED read, because the plain one cannot
    // tell an ABSENT resource (a deleted option / metafield GID) from one whose
    // keys are all empty: both read as "no digest", i.e. notTranslatable, and a
    // vanished resource was reported as merely untranslatable instead of failed.
    const { fetchDigestsForResourceDetailed } = await import('../../app/services/translations/verified-translations.server');
    const detailed = await fetchDigestsForResourceDetailed(
      this.admin,
      resourceId,
      translations.map((t) => t.key),
    );
    if (!detailed.found) {
      loggers.translation('warn', `[saveTranslations] Translatable resource ${resourceId} not found — nothing saved`);
      return {
        confirmedKeys: new Set(),
        confirmedValues: new Map(),
        userErrors: [{ message: `Translatable resource not found: ${resourceId}` }],
        digests: new Map(),
        noDigest: [],
        unconfirmedKeys: [...new Set(translations.map((t) => t.key))],
      };
    }
    const digestMap: Record<string, string> = Object.fromEntries(detailed.digests);

    // Add digests to translations, filtering out any without a valid digest.
    // When a market is selected, fold marketId onto each TranslationInput so
    // Shopify stores a market-specific override (omitting it = all markets/global).
    const digests = new Map<string, string>();
    const noDigest: string[] = [];
    const inputs: Array<{ key: string; value: string; locale: string; translatableContentDigest: string; marketId?: string }> = [];
    for (const t of translations) {
      const digest = digestMap[t.key];
      if (!digest) {
        loggers.translation('warn', `[saveTranslations] No digest for key '${t.key}' — skipping Shopify save for this field`);
        if (!noDigest.includes(t.key)) noDigest.push(t.key);
        continue;
      }
      digests.set(t.key, digest);
      inputs.push({ ...t, translatableContentDigest: digest, ...(marketId ? { marketId } : {}) });
    }

    if (inputs.length === 0) {
      loggers.translation('warn', '[saveTranslations] No translations with valid digests to save');
      return { confirmedKeys: new Set(), confirmedValues: new Map(), userErrors: [], digests, noDigest, unconfirmedKeys: [] };
    }

    const { registerAndVerify } = await import('../../app/services/translations/verified-translations.server');
    const verified = await registerAndVerify(this.admin, resourceId, inputs);
    const unconfirmedKeys = [...new Set(inputs.map((i) => i.key))].filter((key) => !verified.confirmedKeys.has(key));
    return { ...verified, digests, noDigest, unconfirmedKeys };
  }

  /**
   * Delete metafields by identifier.
   *
   * Setting a SEO metafield (global.title_tag / global.description_tag) to
   * `value: ""` does NOT clear it on Shopify — it must be deleted by identifier.
   * Deleting a metafield that doesn't exist is a no-op.
   *
   * NEVER throws: this runs inside updatePage/updateBlog/updateArticle AFTER the
   * main update mutation has already landed, and the caller mirrors the save to
   * the DB AFTER this returns. A thrown error here would leave Shopify updated
   * but the DB un-mirrored (and the cleared metafield still present). Instead we
   * log transport errors, GraphQL errors, and userErrors; a lingering metafield
   * self-heals on the next reload/sync. Returns true when the delete was
   * confirmed clean, false otherwise (for future partial-success surfacing).
   */
  private async deleteMetafields(ownerId: string, identifiers: Array<{ namespace: string; key: string }>): Promise<boolean> {
    if (identifiers.length === 0) return true;

    try {
      const response = await this.admin.graphql(METAFIELDS_DELETE, {
        variables: {
          metafields: identifiers.map((i) => ({ ownerId, namespace: i.namespace, key: i.key })),
        },
      });

      const data = await response.json();
      if (data.errors?.length > 0) {
        loggers.translation('warn', '[deleteMetafields] GraphQL error while clearing metafields', {
          ownerId,
          identifiers,
          error: data.errors[0].message,
        });
        return false;
      }
      if (data.data?.metafieldsDelete?.userErrors?.length > 0) {
        loggers.translation('warn', '[deleteMetafields] userErrors while clearing metafields', {
          ownerId,
          identifiers,
          userErrors: data.data.metafieldsDelete.userErrors,
        });
        return false;
      }
      return true;
    } catch (error: unknown) {
      loggers.translation('warn', '[deleteMetafields] request failed while clearing metafields', {
        ownerId,
        identifiers,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /**
   * Split SEO metafields into ones to SET (non-empty) and ones to DELETE (cleared).
   * `undefined` = not sent by the client → skip entirely.
   * `""` = user cleared it → delete the metafield (set-to-empty does not clear it).
   */
  private splitSeoMetafields(seoTitle?: string, seoDescription?: string) {
    const toSet: Array<{ namespace: string; key: string; value: string; type: string }> = [];
    const toDelete: Array<{ namespace: string; key: string }> = [];

    const route = (value: string | undefined, key: string) => {
      if (value === undefined) return;
      if (value === "") {
        toDelete.push({ namespace: "global", key });
      } else {
        toSet.push({ namespace: "global", key, value, type: "single_line_text_field" });
      }
    };

    route(seoTitle, "title_tag");
    route(seoDescription, "description_tag");
    return { toSet, toDelete };
  }

  /**
   * Update a page
   * Note: Shopify Admin API Page type has no `seo` field.
   * SEO data is stored in metafields: global.title_tag and global.description_tag.
   */
  async updatePage(id: string, page: {
    title?: string; handle?: string; body?: string; seoTitle?: string; seoDescription?: string;
    // PLAN §Phase 3 merchandising attributes. Not translatable — one value per
    // page — so they only ever arrive on a primary-locale save.
    isPublished?: boolean; templateSuffix?: string | null;
  }) {
    // Separate SEO fields from the page input – they go as metafields
    const { seoTitle, seoDescription, ...pageInput } = page;
    const { toSet: metafields, toDelete } = this.splitSeoMetafields(seoTitle, seoDescription);

    const response = await this.admin.graphql(UPDATE_PAGE, {
      variables: {
        id,
        page: {
          ...pageInput,
          ...(metafields.length > 0 ? { metafields } : {}),
        },
      }
    });

    const data = await response.json();

    if (data.errors?.length > 0) {
      throw new Error(`GraphQL error in updatePage: ${data.errors[0].message}`);
    }
    if (data.data?.pageUpdate?.userErrors?.length > 0) {
      throw new Error(data.data.pageUpdate.userErrors[0].message);
    }

    // Cleared SEO fields must be deleted — set-to-empty leaves the old value on Shopify.
    await this.deleteMetafields(id, toDelete);

    return data.data?.pageUpdate?.page;
  }

  /**
   * Update a blog (container, not article)
   * Note: Like Pages, Blog SEO data is stored in metafields (global.title_tag, global.description_tag).
   */
  async updateBlog(id: string, blog: {
    title?: string; handle?: string; seoTitle?: string; seoDescription?: string;
    templateSuffix?: string | null;
  }) {
    const { seoTitle, seoDescription, ...blogInput } = blog;
    const { toSet: metafields, toDelete } = this.splitSeoMetafields(seoTitle, seoDescription);

    const response = await this.admin.graphql(UPDATE_BLOG, {
      variables: {
        id,
        blog: {
          ...blogInput,
          ...(metafields.length > 0 ? { metafields } : {}),
        },
      }
    });

    const data = await response.json();

    if (data.errors?.length > 0) {
      throw new Error(`GraphQL error in updateBlog: ${data.errors[0].message}`);
    }
    if (data.data?.blogUpdate?.userErrors?.length > 0) {
      throw new Error(data.data.blogUpdate.userErrors[0].message);
    }

    // Cleared SEO fields must be deleted — set-to-empty leaves the old value on Shopify.
    await this.deleteMetafields(id, toDelete);

    return data.data?.blogUpdate?.blog;
  }

  /**
   * Update an article
   * Note: Like Pages/Blogs, Article SEO data is stored in metafields
   * (global.title_tag, global.description_tag), not a native `seo` field.
   */
  async updateArticle(id: string, article: {
    title?: string; handle?: string; body?: string; summary?: string; seoTitle?: string;
    seoDescription?: string; image?: { altText: string } | null;
    // PLAN §Phase 3. `author` is an AuthorInput on Shopify's side, not a
    // string — the caller passes the plain name and it is wrapped below.
    author?: string; tags?: string[]; isPublished?: boolean; templateSuffix?: string | null;
  }) {
    const { seoTitle, seoDescription, author, ...articleInput } = article;
    const { toSet: metafields, toDelete } = this.splitSeoMetafields(seoTitle, seoDescription);

    const response = await this.admin.graphql(UPDATE_ARTICLE, {
      variables: {
        id,
        article: {
          ...articleInput,
          // `author` is an AuthorInput, not a string. Sending the bare name
          // fails at the schema level — a top-level `errors` array with
          // `data: null`, which never reaches `userErrors` and would make the
          // whole save read as a success while nothing was written.
          ...(author !== undefined ? { author: { name: author } } : {}),
          ...(metafields.length > 0 ? { metafields } : {}),
        },
      }
    });

    const data = await response.json();

    if (data.errors?.length > 0) {
      throw new Error(`GraphQL error in updateArticle: ${data.errors[0].message}`);
    }
    if (data.data?.articleUpdate?.userErrors?.length > 0) {
      throw new Error(data.data.articleUpdate.userErrors[0].message);
    }

    // Cleared SEO fields must be deleted — set-to-empty leaves the old value on Shopify.
    await this.deleteMetafields(id, toDelete);

    return data.data?.articleUpdate?.article;
  }

  /**
   * Build a Shopify SEOInput that preserves the sub-field the caller did NOT send.
   *
   * Shopify's productUpdate/collectionUpdate treats `seo` as a unit: sending
   * `seo: { title }` without a description CLEARS the existing seo.description
   * (and vice versa). When the other half cannot be read this THROWS
   * `SeoOtherHalfUnreadableError` and the caller saves nothing. A normal full save sends both fields, but single-field
   * primary saves — e.g. the Accept & Translate flow that translates only the
   * meta title back into the primary locale — send just one side. For that
   * partial case we fetch the current live SEO and carry the missing half over.
   *
   * `undefined` means "not sent by the client"; `""` means "user cleared it".
   * Returns `null` when neither side was sent (caller should omit `seo` entirely).
   *
   * PUBLIC because a second write path needs exactly this and had its own,
   * wrong answer: the SEO tab's "Fix with AI" (seo-bulk-fix.handler.ts) writes
   * one field per finding and built a one-sided `seo` object for products AND
   * collections. A second copy of this rule is not an option — the reason the
   * helper exists is that the merge has three cases (both sides, one side, a
   * failed lookup) and the failed-lookup one is the subtle one.
   */
  async buildPreservedSeo(
    resourceGid: string,
    seoTitle: string | undefined,
    seoDescription: string | undefined,
  ): Promise<{ title?: string; description?: string } | null> {
    const hasTitle = seoTitle !== undefined;
    const hasDescription = seoDescription !== undefined;
    if (!hasTitle && !hasDescription) return null;

    const seo: { title?: string; description?: string } = {
      title: seoTitle,
      description: seoDescription,
    };

    // Only one side sent → preserve the other from Shopify's current value.
    if (hasTitle !== hasDescription) {
      try {
        const response = await this.admin.graphql(
          `#graphql
            query getSeo($id: ID!) {
              node(id: $id) {
                ... on Collection { seo { title description } }
                ... on Product { seo { title description } }
              }
            }`,
          { variables: { id: resourceGid } }
        );
        const data = await response.json();
        const node = data.data?.node;
        if (!node || !node.seo) throw new Error("no SEO in the answer");
        const currentSeo = node.seo;
        if (!hasTitle) seo.title = currentSeo.title || undefined;
        if (!hasDescription) seo.description = currentSeo.description || undefined;
      } catch (error: unknown) {
        // The other half cannot be read: NOTHING is saved. The old stand-ins (the editor's value of the
        // half, or dropping it) either overwrote Shopify's value with an older one or sent one half alone,
        // which may clear the other. The caller answers a refusal the merchant can retry.
        loggers.translation('warn', '[buildPreservedSeo] Other SEO half unreadable, save refused', {
          resourceGid,
          error: error instanceof Error ? error.message : String(error),
        });
        throw new SeoOtherHalfUnreadableError();
      }
    }

    return seo;
  }

  /**
   * Update a collection
   */
  async updateCollection(id: string, collection: {
    title?: string; handle?: string; descriptionHtml?: string;
    seo?: { title?: string; description?: string }; image?: { altText: string };
    sortOrder?: string; templateSuffix?: string | null;
  }) {
    const response = await this.admin.graphql(UPDATE_COLLECTION, {
      variables: {
        input: {
          id,
          ...collection
        }
      }
    });

    const data = await response.json();

    if (data.errors?.length > 0) {
      throw new Error(`GraphQL error in updateCollection: ${data.errors[0].message}`);
    }
    if (data.data?.collectionUpdate?.userErrors?.length > 0) {
      throw new Error(data.data.collectionUpdate.userErrors[0].message);
    }

    return data.data?.collectionUpdate?.collection;
  }

  /**
   * §6.6 for the FEATURED-IMAGE ALT of a Collection or Article: its primary
   * value just changed, so every foreign alt translation of it now describes a
   * text that no longer exists.
   *
   * It needs its own pass because this alt is the THIRD translation shape
   * (CLAUDE.md): Shopify stores it as key `alt` on the image's OWN
   * CollectionImage/ArticleImage GID, while the mirror row sits on the PARENT
   * under `image_alt_text`. The generic field purge can address neither half.
   *
   * Same echo rule as everywhere else — a local row is deleted ONLY for a
   * locale Shopify CONFIRMS the removal for, because `translationsRemove` can
   * silently no-op and a DB that disagrees with Shopify is worse than a stale
   * row. Best-effort: never throws, because the primary save already happened.
   */
  // Public (was private) for the editor's "accept and translate", which cleans
  // up what its translate step did not write; `globalLocales` narrows the
  // GLOBAL removal while the market purge still covers every `foreignLocales`.
  async invalidateFeaturedImageAltTranslations(params: {
    resourceId: string;
    resourceType: 'Collection' | 'Article';
    shop: string;
    db: PrismaClient;
    foreignLocales: readonly string[];
    globalLocales?: readonly string[];
  }): Promise<void> {
    const { resourceId, resourceType, shop, db, foreignLocales } = params;
    if (foreignLocales.length === 0) return;
    try {
      // Sent for EVERY published foreign locale, not only the ones the local
      // mirror knows about. An alt text translated in Shopify's own editor (or
      // by another app) has no row here, and gating on the mirror would leave
      // exactly those live on the storefront describing an alt text that no
      // longer exists — the same reasoning the field path follows, which has
      // always removed blindly across the foreign locales. The echo then says
      // what was really there, and only that is deleted locally, so asking for
      // a locale that carries nothing costs one no-op and never a wrong delete.
      const imageResourceId = await this.fetchFeaturedImageResourceId(resourceId, resourceType);
      if (!imageResourceId) return;

      const locales = [...foreignLocales];
      const { ShopifyApiGateway } = await import("../../app/services/shopify-api-gateway.service");
      const { removeAndVerifyAcrossLocales, LOCALE_KEY_SEP } = await import(
        "../../app/services/translations/verified-translations.server"
      );
      const gateway = new ShopifyApiGateway(this.admin, shop);

      // The MARKET overrides of this alt go too: nothing re-translates one (the
      // repair writes global rows only), so once the primary alt moves it is as
      // stale as the global row and nothing else would ever notice. Its rows sit
      // on the PARENT under `image_alt_text` while Shopify is addressed on the
      // IMAGE under `alt`, which is why the mirror does the addressing.
      try {
        const { purgeMarketOverrides } = await import(
          "../../app/services/translations/market-layer-purge.server"
        );
        const { featuredImageAltMirror } = await import(
          "../../app/services/translations/stale-translation-sync.server"
        );
        await purgeMarketOverrides({
          gateway,
          mirror: featuredImageAltMirror(shop, resourceId, resourceType),
          refs: [{ resourceId: imageResourceId, resourceType: 'MediaImage' }],
          locales,
          keys: ['alt'],
          context: 'image_alt_text',
        });
      } catch (marketError: unknown) {
        loggers.translation('warn', `[updateContent] Market-override purge failed — those rows stay`, {
          resourceId,
          error: marketError instanceof Error ? marketError.message : String(marketError),
        });
      }

      const globalLocales = params.globalLocales ? [...params.globalLocales] : locales;
      if (globalLocales.length === 0) return;
      const { confirmedPairs } = await removeAndVerifyAcrossLocales(
        gateway,
        imageResourceId,
        ['alt'],
        globalLocales,
        "",
      );
      const confirmed = globalLocales.filter((locale) => confirmedPairs.has(`${locale}${LOCALE_KEY_SEP}alt`));
      if (confirmed.length === 0) return;

      await db.contentTranslation.deleteMany({
        where: {
          shop,
          resourceId,
          resourceType,
          key: 'image_alt_text',
          marketId: "",
          locale: { in: confirmed },
        },
      });
      loggers.translation('info', `[updateContent] Invalidated featured image alt translations`, {
        resourceId,
        resourceType,
        locales: confirmed,
      });
    } catch (err: unknown) {
      loggers.translation('warn', `[updateContent] Featured image alt invalidation failed — rows kept`, {
        resourceId,
        resourceType,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * The image's OWN translatable-resource GID. Shopify keys a
   * CollectionImage/ArticleImage by the IMAGE's id, never by the parent's — the
   * two are not convertible into each other (CLAUDE.md), so it has to be read
   * off the parent.
   */
  private async fetchFeaturedImageResourceId(
    resourceId: string,
    resourceType: 'Collection' | 'Article',
  ): Promise<string | null> {
    const { fetchFeaturedImageGid } = await import(
      "../../app/services/translations/featured-image-id.server"
    );
    return fetchFeaturedImageGid(this.admin as never, resourceId, resourceType);
  }

  /**
   * Translate the featured-image alt text of an Article or Collection.
   *
   * In Shopify, Article/Collection image alt text is a SEPARATE translatable resource
   * (CollectionImage / ArticleImage), not part of the parent's translatable content.
   * Its GID is the IMAGE's own and is NOT derivable from the parent's numeric id
   * (CLAUDE.md) — `fetchFeaturedImageResourceId` reads it off the parent.
   *
   * Persists to the polymorphic `contentTranslation` table under the parent's resourceId
   * with key "image_alt_text" so the editor's loader can read it back.
   *
   * Empty `altText` removes the translation (Shopify + DB).
   * Returns { saved } so callers can compute failedLocales for partial-success UI.
   */
  async saveImageAltTextTranslation(params: {
    resourceId: string;
    resourceType: 'Article' | 'Collection';
    locale: string;
    altText: string;
    shop: string;
    db: PrismaClient;
  }): Promise<{ saved: boolean; reason?: 'no-digest' | 'no-image' | 'shopify-error' | 'error' }> {
    const { resourceId, resourceType, locale, altText, shop, db } = params;
    try {
      // Shopify's *Image translatable resource is keyed by the image's OWN id
      // (e.g. gid://shopify/CollectionImage/1825168326988), NOT by the parent
      // collection/article id — ONE lookup, shared with the §6.6 invalidation
      // of the same translation, so the two can never address different images.
      const imageResourceId = await this.fetchFeaturedImageResourceId(resourceId, resourceType);

      if (!imageResourceId) {
        loggers.translation('warn', `[saveImageAltTextTranslation] ${resourceType} has no image.id — cannot translate alt text`, { resourceId });
        // Its own reason: the image is GONE (or the lookup failed), which is a
        // different problem from "no primary alt" and needs different advice.
        return { saved: false, reason: 'no-image' };
      }

      const verifiedModule = await import('../../app/services/translations/verified-translations.server');

      if (altText.trim() === '') {
        // A resource with no `alt` digest carries nothing to remove on Shopify.
        const { digestMap: imageDigestMap } = await this.loadTranslatableContent(imageResourceId);
        if (imageDigestMap['alt']) {
          // VERIFIED (echo, then the re-read on a gap -- a DB-only row Shopify
          // never held is cleared that way): the parent's local row goes ONLY
          // when the removal is confirmed. A refusal keeps it and says so.
          const removal = await verifiedModule.removeMediaAltAndVerify(this.admin, imageResourceId, locale);
          if (!removal.confirmed) {
            loggers.translation('error', `[saveImageAltTextTranslation] Shopify did not confirm removing the alt translation`, {
              resourceType, locale, errors: removal.userErrors,
            });
            return { saved: false, reason: 'shopify-error' };
          }
        }
        markTranslationSaved(featuredAltLockId(resourceId));
        await db.contentTranslation.deleteMany({
          where: { shop, resourceId, resourceType, key: 'image_alt_text', locale, marketId: "" },
        });
        return { saved: true };
      }

      // Shopify is the source of truth for alt-text translations. If the
      // ArticleImage/CollectionImage translatable resource has no digest, or
      // Shopify rejects or does not echo the translation, fail loudly -- do NOT
      // write locally, otherwise the editor would show a value that does not
      // exist on the storefront and the next sync would be misleading.
      const verified = await verifiedModule.registerMediaAltAndVerify(this.admin, imageResourceId, locale, altText);
      if (verified.noDigest) {
        loggers.translation('warn', `[saveImageAltTextTranslation] No 'alt' digest on ${resourceType} image translatable resource`, { imageResourceId });
        return { saved: false, reason: 'no-digest' };
      }
      if (!verified.confirmed || !verified.digest) {
        loggers.translation('error', `[saveImageAltTextTranslation] Shopify did not confirm storing the alt translation`, {
          resourceType, errors: verified.userErrors,
        });
        return { saved: false, reason: 'shopify-error' };
      }
      const altDigest = verified.digest;
      // What Shopify STORED, where it said so.
      const storedAlt = verified.storedValue ?? altText;

      // Claim the key the featured-alt repair runs under (see
      // translation-locks.shared.ts). The parent's own lock belongs to its
      // CONTENT repair, so marking that instead would not reach a detached alt
      // run — and it would overwrite this value minutes later.
      markTranslationSaved(featuredAltLockId(resourceId));

      await db.contentTranslation.upsert({
        where: { shop_resourceId_key_locale_marketId: { shop, resourceId, key: 'image_alt_text', locale, marketId: "" } },
        update: { value: storedAlt, digest: altDigest, resourceType },
        create: { shop, resourceId, resourceType, key: 'image_alt_text', value: storedAlt, locale, digest: altDigest },
      });
      return { saved: true };
    } catch (err: unknown) {
      loggers.translation('error', `[saveImageAltTextTranslation] Error translating ${resourceType} image alt`, {
        resourceId, locale, error: err instanceof Error ? err.message : String(err),
      });
      return { saved: false, reason: 'error' };
    }
  }

  /**
   * Update a shop policy
   */
  async updateShopPolicy(type: string, body: string) {
    const response = await this.admin.graphql(UPDATE_SHOP_POLICY, {
      variables: {
        shopPolicy: { type, body }
      }
    });

    const data = await response.json();

    if (data.errors?.length > 0) {
      throw new Error(`GraphQL error in updateShopPolicy: ${data.errors[0].message}`);
    }
    if (data.data?.shopPolicyUpdate?.userErrors?.length > 0) {
      throw new Error(data.data.shopPolicyUpdate.userErrors[0].message);
    }

    return data.data?.shopPolicyUpdate?.shopPolicy;
  }

  /**
   * Remove translations for specific keys across foreign locales -- VERIFIED.
   *
   * Returns which (locale, key) pairs Shopify CONFIRMED gone; callers delete
   * the local row ONLY for those (CLAUDE.md: an unconfirmed removal keeps the
   * row). One locale goes through `removeAndVerify` (echo, then the re-read on
   * a gap); several go through ONE `removeAndVerifyAcrossLocales` and then the
   * re-read ONLY for a locale with a gap (`removeVerifiedWithGapReread`). The
   * re-read is what lets a DB-only mirror row (digest null, written on purpose
   * by `updateContent`) be cleared: Shopify echoes nothing for a key it never
   * held.
   *
   * THROWS on a transport / GraphQL error. It does NOT throw on `userErrors`:
   * they come back in the result and the caller keeps the row (a re-read can
   * still confirm the key is gone). It used to throw there and otherwise report
   * success whether or not anything was removed.
   */
  async deleteAllTranslationsForKeys(params: {
    resourceId: string;
    translationKeys: string[];
    foreignLocales: string[];
    /**
     * Market scope for the removal. "" (or undefined) = remove the GLOBAL
     * translation (marketIds omitted). Non-empty = remove only the
     * market-specific override for that market (marketIds: [marketId]); the
     * global translation survives.
     */
    marketId?: string;
    /** `${locale}\0${key}` pairs that have a local row: a gap outside it is not
     *  re-read (nothing to delete locally). Omit to re-read every gap. */
    localPairs?: ReadonlySet<string>;
  }): Promise<DeleteTranslationsResult> {
    const { resourceId, translationKeys, foreignLocales } = params;
    const marketId = params.marketId || "";

    if (translationKeys.length === 0 || foreignLocales.length === 0) {
      return { success: true, confirmedPairs: new Set(), unconfirmedPairs: [], userErrors: [] };
    }

    loggers.translation('info', 'Deleting translations for keys', { translationKeys, foreignLocales, marketId: marketId || '(global)' });

    const { removeVerifiedWithGapReread } = await import('../../app/services/translations/verified-translations.server');
    const removal = await removeVerifiedWithGapReread(
      this.admin,
      resourceId,
      translationKeys,
      foreignLocales,
      marketId,
      { localPairs: params.localPairs },
    );

    if (removal.userErrors.length > 0) {
      loggers.translation('error', 'Error deleting translations', { errors: removal.userErrors });
    }
    if (removal.unconfirmedPairs.length > 0) {
      loggers.translation('warn', 'Shopify did not confirm every removal -- local rows kept', {
        resourceId, unconfirmed: removal.unconfirmedPairs.length,
      });
    } else {
      loggers.translation('info', 'Successfully deleted translations');
    }
    return {
      success: removal.unconfirmedPairs.length === 0,
      confirmedPairs: removal.confirmedPairs,
      unconfirmedPairs: removal.unconfirmedPairs,
      userErrors: removal.userErrors,
    };
  }

  /**
   * Load shop locales
   */
  async loadShopLocales() {
    const response = await this.admin.graphql(
      `#graphql
        query getShopLocales {
          shopLocales {
            locale
            name
            primary
            published
          }
        }`
    );

    if (!response.ok) {
      throw new Error(`Shopify API error: HTTP ${response.status}`);
    }
    const data = await response.json();
    if (data.errors?.length > 0) {
      throw new Error(`GraphQL error in loadShopLocales: ${data.errors[0].message}`);
    }
    const shopLocales = data.data?.shopLocales || [];
    const primaryLocale = shopLocales.find((l: { locale: string; primary: boolean }) => l.primary)?.locale || "en";

    return { shopLocales, primaryLocale };
  }

  /**
   * Load the shop's markets and the locales each one serves.
   *
   * Backs the market-specific translation feature. NEVER throws: if the
   * `read_markets` scope is missing, the API errors, or the shop has no markets,
   * this returns `{ markets: [] }` so the loader can keep rendering and the UI
   * simply hides the market selector (Edge Case 10 in the plan). Only markets
   * that (a) are enabled and (b) actually serve at least one locale are returned —
   * a market with no web-presence locale can never display a market-specific
   * translation on the storefront.
   */
  async loadMarkets(): Promise<{ markets: MarketInfo[] }> {
    try {
      const response = await this.admin.graphql(GET_MARKETS, {
        variables: { first: 100 },
      });

      if (!response.ok) {
        loggers.translation('warn', `[loadMarkets] Shopify API HTTP ${response.status} — hiding market selector`);
        return { markets: [] };
      }

      const data = await response.json();
      if (data.errors?.length > 0) {
        // Most commonly a missing `read_markets` scope, or a field-name drift on
        // a different API version. Degrade gracefully rather than break the loader.
        loggers.translation('warn', `[loadMarkets] GraphQL error — hiding market selector`, { error: data.errors[0]?.message });
        return { markets: [] };
      }

      const edges = data.data?.markets?.edges || [];

      const markets: MarketInfo[] = edges
        .map((edge: any): MarketInfo | null => {
          const node = edge?.node;
          if (!node?.id) return null;
          // Keep only active markets. `enabled` is deprecated in Admin API 2025-10
          // and no longer reliable — prefer `status` (ACTIVE), falling back to the
          // legacy `enabled` if status is absent.
          const isActive = node.status ? node.status === 'ACTIVE' : node.enabled !== false;
          if (!isActive) return null;

          // Locales the market publishes via a DEDICATED web presence. Secondary
          // markets that share the primary web presence return webPresences: []
          // here — that is NOT a disqualifier: Shopify's "Translate & Adapt" lets
          // a market carry market-specific translations for ANY of the shop's
          // published locales. So an empty list means "no per-locale restriction"
          // and is handled downstream (MarketSelector offers such a market for
          // every locale). rootUrls only lists URL-split locales; defaultLocale +
          // alternateLocales are the authoritative per-web-presence language list.
          const localeSet = new Set<string>();
          for (const wpEdge of node.webPresences?.edges || []) {
            const wp = wpEdge?.node;
            if (!wp) continue;
            for (const root of wp.rootUrls || []) {
              if (root?.locale) localeSet.add(root.locale);
            }
            if (wp.defaultLocale?.locale) localeSet.add(wp.defaultLocale.locale);
            for (const alt of wp.alternateLocales || []) {
              if (alt?.locale) localeSet.add(alt.locale);
            }
          }

          return {
            id: node.id,
            name: node.name || node.handle || node.id,
            handle: node.handle || '',
            localeCodes: [...localeSet],
          };
        })
        .filter((m: MarketInfo | null): m is MarketInfo => m !== null);

      loggers.translation('info', `[loadMarkets] ${markets.length} active market(s)`, {
        markets: markets.map((m) => ({ id: m.id, name: m.name, locales: m.localeCodes })),
      });

      return { markets };
    } catch (error) {
      loggers.translation('warn', `[loadMarkets] Unexpected error — hiding market selector`, {
        error: error instanceof Error ? error.message : String(error),
      });
      return { markets: [] };
    }
  }

  /**
   * Update content in Shopify and database
   * Handles both primary locale updates and translations
   * When updating primary locale, deletes all translations for changed fields
   */
  async updateContent(params: {
    resourceId: string;
    resourceType: string;
    locale: string;
    primaryLocale: string;
    updates: Record<string, string>;
    db: PrismaClient;
    shop: string;
    policyType?: string;
    changedFields?: string[]; // Fields that changed in primary locale - their translations will be deleted
    /**
     * Indices of the images whose alt text the MERCHANT changed in the primary
     * locale — index 0 is the featured image. The same list the product path
     * has always taken, and the same reason: a save carrying `imageAltTexts` is
     * not necessarily a merchant edit. The accept-and-translate flow submits a
     * primary save with `imageAltTexts` of its OWN making, moments after
     * writing the foreign alt it just accepted; treating that as "the primary
     * changed" would delete the translation that flow exists to create.
     */
    changedAltTextIndices?: number[];
    /** PLAN §Phase 3 — which MERCHANDISING attributes the merchant actually
     *  touched. A separate list from `changedFields` on purpose: that one is
     *  withheld by the accept-and-translate flow (it is about to write the very
     *  translations it would mark stale), and an attribute edit must not be
     *  dropped just because the save also starts a translation. */
    changedAttributeFields?: string[];
    /**
     * Market scope for this save. "" (or undefined) = global (applies to all
     * markets, legacy behaviour). Non-empty = gid://shopify/Market/<id>, saving a
     * market-specific override that layers over the global translation for the
     * same locale. Only meaningful for foreign locales — the primary locale is
     * always global (Shopify forbids market-specific primary content).
     */
    marketId?: string;
    /**
     * A bulk caller's budget of detached re-translation runs (the SEO "Fix with
     * AI" task - repair-budget.server.ts). Absent for the editor: one save, one
     * run. When the budget is spent a group starts NO run and the save follows
     * the deletion answer the bulk editor uses for a refused group: a
     * Collection's own fields keep their translations
     * (`purgeOnPrimaryChange`, forced off by auto-translate), every other
     * surface the merchant's stored answer (`purgeUnreconciledSurfaces`).
     */
    repairBudget?: { take(kind: string, ownerId: string, variant?: string): boolean };
  }) {
    const { resourceId, resourceType, locale, primaryLocale, updates, db, shop, policyType, changedFields, changedAltTextIndices } = params;
    const marketId = params.marketId || "";

    if (locale !== primaryLocale) {
      // Handle translations
      // Fetch digest map and source values once
      const { digestMap, valueMap } = await this.loadTranslatableContent(resourceId);

      const translationsInput: Array<{ key: string; value: string; locale: string; translatableContentDigest: string }> = [];
      const translationsToDelete: string[] = [];
      const dbOnlyTranslations: Array<{ key: string; value: string; locale: string }> = [];
      /** Shopify translation key -> the FIELD key that carried it, for reporting. */
      const fieldOfTranslationKey: Record<string, string> = {};
      /** FIELD keys the save deliberately did not write (a handle equal to the primary one). */
      const skippedFields: string[] = [];

      // Map UI field names to Shopify translatable content keys — the ONE
      // canonical map (see FIELD_TO_TRANSLATION_KEY at the top of this file
      // for the body/body_html ShopPolicy nuance).
      const keyMapping = fieldTranslationKeyMap(resourceType);

      for (const [field, value] of Object.entries(updates)) {
        const translationKey = keyMapping[field];
        if (!translationKey) continue;
        fieldOfTranslationKey[translationKey] = field;

        // Reject handle translations that are identical to the primary locale handle —
        // duplicate slugs across locales cause Shopify routing conflicts.
        if (field === 'handle' && value && valueMap['handle'] && value.trim() === valueMap['handle'].trim()) {
          loggers.translation('warn', `[updateContent] Skipping handle for locale '${locale}' — same as primary locale handle`);
          // Reported, not swallowed: the field stays dirty on the page and the
          // merchant is told why (localized there, from this field key).
          skippedFields.push(field);
          continue;
        }

        if (value && value.trim()) {
          let digest = digestMap[translationKey];

          // If digest is missing, retry (handles race conditions / late availability)
          if (!digest) {
            loggers.translation('warn', `[updateContent] No digest for '${translationKey}' in initial digestMap. Re-fetching...`);
            const fresh = await this.loadTranslatableContent(resourceId);
            digest = fresh.digestMap[translationKey];
            if (digest) {
              digestMap[translationKey] = digest;
              loggers.translation('debug', `[updateContent] Got digest for '${translationKey}' on retry`);
            }
          }

          if (digest) {
            translationsInput.push({
              key: translationKey,
              value,
              locale,
              translatableContentDigest: digest,
            });
          } else {
            loggers.translation('warn', `[updateContent] No digest for '${translationKey}' after retry. Saving to DB only.`);
            dbOnlyTranslations.push({ key: translationKey, value, locale });
          }
        } else if (value === "") {
          // Empty string means user cleared the translation — mark for deletion
          translationsToDelete.push(translationKey);
        }
      }

      /**
       * The entries Shopify ECHOED back, with the value it echoed — the only
       * ones the DB mirror below is allowed to hold, and the mirror image of
       * `confirmedKeys`/`confirmedValues` in `registerAndVerify`.
       *
       * Populated ONLY from the response: an entry that was sent and not
       * echoed never reaches it, which is the whole point (CLAUDE.md: "A save
       * is only successful if Shopify echoes back the keys — `userErrors`
       * alone is not enough"). It stays empty when nothing was sent, and the
       * loop over it then writes nothing, exactly as before.
       */
      const confirmedTranslations: typeof translationsInput = [];
      /** Translation keys Shopify was asked to store and did not confirm. */
      const unconfirmedKeys: string[] = [];

      // Save non-empty translations to Shopify. When a market is selected, add
      // marketId to each TranslationInput so Shopify stores a market-specific
      // override (omitting it means "all markets" = global). Response does not
      // echo marketId back, so we track it ourselves for the DB mirror below.
      if (translationsInput.length > 0) {
        const response = await this.admin.graphql(TRANSLATE_CONTENT, {
          variables: {
            resourceId,
            translations: marketId
              ? translationsInput.map((t) => ({ ...t, marketId }))
              : translationsInput,
          }
        });

        const data = await response.json();

        // Check for top-level GraphQL errors (e.g. missing required fields)
        if (data.errors?.length > 0) {
          loggers.translation('error', `[updateContent] GraphQL errors from translationsRegister`, { errors: data.errors });
          throw new Error(data.errors[0].message);
        }

        if (data.data?.translationsRegister?.userErrors?.length > 0) {
          throw new Error(data.data.translationsRegister.userErrors[0].message);
        }

        // The echo decides what was stored — `userErrors: []` describes a call
        // Shopify ACCEPTED, which is not the same as one it acted on. This is
        // the single editor's save path, so the silent no-op reached one
        // merchant editing one field and told them it had worked while the
        // storefront kept serving nothing.
        //
        // This path is a BOTTOM tier, like `saveFieldsIndividually` and unlike
        // the two batch tiers of translateAllContent: it is one call for one
        // locale with nothing narrower behind it, and growing a retry ladder
        // inside a request the merchant is waiting on is not the same trade as
        // making one in a detached run. So an ABSENT echo ("we do not know" —
        // a throttled `data: null`, a truncated body) is recorded here as NOT
        // stored, the same direction the individual tier takes. The recovery
        // is better here than anywhere else in this file: the editor keeps the
        // merchant's text on a save it reports as failed, and pressing save
        // again re-sends an idempotent write.
        //
        // The market layer is NOT verifiable from this response: TRANSLATE_CONTENT
        // does not select `market { id }`, and widening it would change the
        // response shape for every other caller of the shared document
        // (TRANSLATE_CONTENT_VERIFIED exists for exactly that reason). So the
        // echo confirms the (locale, key) pair and the app's own `marketId`
        // governs the layer, which is the stance `registerAndVerify` takes
        // when Shopify answers without a market.
        const echo = readTranslationEcho(data);
        for (const t of translationsInput) {
          if (!echoConfirms(echo, t.locale, t.key)) {
            unconfirmedKeys.push(t.key);
            continue;
          }
          // What Shopify STORED, where it said so. A `null` here is a present
          // key with no answer about its content, never "it stored nothing" —
          // mirroring `""` would blank a live translation, so the sent value
          // stands (see `echoedValue`).
          const stored = echoedValue(echo, t.locale, t.key);
          confirmedTranslations.push(stored !== null ? { ...t, value: stored } : t);
        }

        if (unconfirmedKeys.length > 0) {
          loggers.translation('error',
            echo.known
              ? `[updateContent] Shopify accepted the write for '${locale}' but did not echo every key back — those are NOT saved`
              : `[updateContent] Shopify answered the write for '${locale}' without an echo — treating the unconfirmed keys as NOT saved`,
            { resourceId, resourceType, locale, marketId, unconfirmedKeys, echoKnown: echo.known });
        }
      }

      // Delete cleared translations from Shopify. Scope the removal to the
      // selected market: with marketId set, only the market-specific override is
      // removed (the global translation survives and the field falls back to it);
      // without it, the global translation is removed.
      //
      // VERIFIED: the local row goes ONLY for a key Shopify confirmed removed --
      // by its echo, or by the re-read that finds the key carries nothing in
      // this locale/layer any more (the way a DB-only mirror row, digest null,
      // is ever cleared). An unconfirmed key keeps its row and is reported.
      const confirmedDeleteKeys: string[] = [];
      const unconfirmedRemovals: string[] = [];
      let removalError = '';
      if (translationsToDelete.length > 0) {
        const removal = await this.deleteAllTranslationsForKeys({
          resourceId,
          translationKeys: translationsToDelete,
          foreignLocales: [locale],
          marketId,
        });
        for (const key of translationsToDelete) {
          if (removal.confirmedPairs.has(localeKeyPair(locale, key))) confirmedDeleteKeys.push(key);
          else unconfirmedRemovals.push(key);
        }
        removalError = removal.userErrors[0]?.message ?? '';
      }

      // Mark this resource as recently saved so webhook syncs don't overwrite.
      // Moved before DB transaction: Shopify is already updated at this point,
      // so webhook protection must be active even if the DB transaction fails.
      //
      // A MARKET write marks its OWN key: a repair writes GLOBAL rows, so an
      // override can never collide with one, while a mark it could see would
      // abort an in-flight run for nothing and leave its remaining locales in
      // neither list (translation-locks.shared.ts). The syncs that rewrite the
      // market layer ask for both keys by name.
      markTranslationSaved(marketId ? marketLayerLockId(resourceId) : resourceId);

      // Update database using transaction for consistency.
      // If this fails, Shopify already has the correct state — retry once,
      // then return a warning so the next sync/reload reconciles.
      const runDbTransaction = async () => {
        // @ts-expect-error Prisma interactive transaction types
        await db.$transaction(async (tx: PrismaClient) => {
          // Upsert the translations Shopify CONFIRMED it stored (marketId "" =
          // global), carrying the value IT echoed back rather than the one
          // that was sent. A row for an un-echoed write is the divergence the
          // invariant is about: the editor would keep rendering a value the
          // storefront never got, and no sync corrects a local row downwards.
          for (const translation of confirmedTranslations) {
            await tx.contentTranslation.upsert({
              where: {
                shop_resourceId_key_locale_marketId: {
                  shop,
                  resourceId,
                  key: translation.key,
                  locale: translation.locale,
                  marketId,
                },
              },
              update: {
                value: translation.value,
                digest: translation.translatableContentDigest || null,
                resourceType,
              },
              create: {
                shop,
                resourceId,
                resourceType,
                key: translation.key,
                value: translation.value,
                locale: translation.locale,
                digest: translation.translatableContentDigest || null,
                marketId,
              },
            });
          }

          // Upsert DB-only translations (no digest available, never sent to
          // Shopify). A DIFFERENT case from an un-echoed write and never to be
          // collapsed into it: CLAUDE.md requires the row to be written even
          // when Shopify returns no digest, because `translationsRegister`
          // needs one and Prisma does not. Nothing was refused here — nothing
          // was asked. The merchant is told about it by the warning below.
          for (const translation of dbOnlyTranslations) {
            await tx.contentTranslation.upsert({
              where: {
                shop_resourceId_key_locale_marketId: {
                  shop,
                  resourceId,
                  key: translation.key,
                  locale: translation.locale,
                  marketId,
                },
              },
              update: {
                value: translation.value,
                digest: null,
                resourceType,
              },
              create: {
                shop,
                resourceId,
                resourceType,
                key: translation.key,
                value: translation.value,
                locale: translation.locale,
                digest: null,
                marketId,
              },
            });
          }

          // Delete cleared translations from database (single batch call).
          // Scoped to the current market so clearing a market-specific value does
          // not touch the global row (and vice-versa).
          if (confirmedDeleteKeys.length > 0) {
            await tx.contentTranslation.deleteMany({
              where: {
                shop,
                resourceId,
                resourceType,
                locale,
                marketId,
                key: { in: confirmedDeleteKeys },
              },
            });
          }
        });
      };

      try {
        await runDbTransaction();
      } catch (dbError) {
        loggers.translation('error', `[updateContent] DB transaction failed after Shopify update`, {
          resourceId, resourceType, locale,
          error: dbError instanceof Error ? dbError.message : String(dbError),
        });
        // Retry once — transient DB issues (locks, timeouts) are common
        try {
          await runDbTransaction();
          loggers.translation('info', `[updateContent] DB transaction succeeded on retry`, { resourceId });
        } catch (retryError) {
          loggers.translation('error', `[updateContent] DB transaction failed on retry — Shopify/DB inconsistent`, {
            resourceId,
            error: retryError instanceof Error ? retryError.message : String(retryError),
          });
          // Shopify has the data but DB is out of sync — report as failure so caller knows
          return {
            success: false,
            error: 'Translation saved to Shopify but local database update failed. Reload to sync.',
          };
        }
      }

      // Article/Collection image alt-text translations live on a separate translatable
      // resource (ArticleImage / CollectionImage). Best-effort: failures don't fail the save.
      let featuredAltFailed = false;
      // The featured image carries no PRIMARY alt text, so Shopify offers no
      // `alt` key to translate (translatableContent lists only keys that have
      // a primary value) and nothing could be registered. Said by name, so the
      // page can tell the merchant what to do instead of "please try again",
      // which can never succeed.
      let featuredAltNoPrimary = false;
      // The featured image could not be found any more (removed meanwhile, or
      // its lookup failed): reported apart from "no primary alt", whose advice
      // ("save a main-language alt first") would be wrong here.
      let featuredAltNoImage = false;
      if (updates.imageAltText !== undefined && (resourceType === 'Collection' || resourceType === 'Article')) {
        const altResult = await this.saveImageAltTextTranslation({
          resourceId,
          resourceType,
          locale,
          altText: updates.imageAltText,
          shop,
          db,
        });
        // The rest of the save is real, so this is a warning and not a failure,
        // but a register Shopify did not echo (or a clear it did not confirm)
        // is never reported as a clean save.
        if (!altResult.saved) {
          // Reported through the SAME channel a product's failed alt uses
          // (`failedAltTextIndices`, index 0 = the featured image): the page
          // words it in the merchant's language and keeps that alt dirty.
          featuredAltFailed = true;
          if (altResult.reason === 'no-digest') featuredAltNoPrimary = true;
          if (altResult.reason === 'no-image') featuredAltNoImage = true;
          loggers.translation('warn', '[updateContent] Featured image alt translation not saved', { resourceId, locale, reason: altResult.reason });
        }
      }

      // What the merchant hears. This path has exactly two channels and both
      // predate this change: `{ success: false, error }` (the editor shows a
      // critical box and KEEPS the text in the fields, so save can simply be
      // pressed again) and `{ success: true, warning }` (a warning-toned box
      // in place of "Changes saved"). An un-echoed write goes through those,
      // not through a third one of its own.
      //
      // Which of the two depends on whether ANY translation of this save was
      // confirmed. Nothing confirmed ⇒ this save stored nothing, and reporting
      // it as a success is the exact lie the invariant exists to prevent.
      // Something confirmed ⇒ a partial save, which is a warning naming the
      // keys that did not land: the confirmed half is real, and a critical
      // error over it would invite a merchant to re-type text that is already
      // live. A cleared field (`translationsToDelete`) is a removal with its
      // own confirmation path and does not make an unconfirmed write partial.
      const warnings: string[] = [];
      if (dbOnlyTranslations.length > 0) {
        const fieldNames = dbOnlyTranslations.map((t) => t.key).join(", ");
        warnings.push(`Some fields (${fieldNames}) could not be sent to Shopify because no digest was available and were saved locally only. They may be overwritten on the next sync — please re-save after a page refresh.`);
      }

      // FIELD keys of the writes Shopify did not echo, mapped back from the
      // translation keys through the canonical map. The page keeps exactly
      // these dirty with the typed text and words the message in the
      // merchant's language from its own field labels; a key that maps to no
      // field falls back to the English text below.
      const unconfirmedFields = [
        ...new Set(unconfirmedKeys.map((key) => fieldOfTranslationKey[key]).filter((f): f is string => !!f)),
      ];
      const unmappedUnconfirmedKeys = unconfirmedKeys.filter((key) => !fieldOfTranslationKey[key]);

      if (unconfirmedKeys.length > 0) {
        const names = (unmappedUnconfirmedKeys.length > 0 ? unmappedUnconfirmedKeys : unconfirmedKeys).join(", ");
        const message = `Shopify accepted the save but did not confirm storing (${names}). Those fields were NOT saved and were not cached locally — please try again.`;
        if (confirmedTranslations.length === 0) {
          // A digest-less local row on the same save is not evidence that
          // anything reached Shopify — it is the one write that deliberately
          // never went there — so it does not soften this verdict. It is
          // carried into the message rather than dropped, because the merchant
          // is about to re-save and needs to know which half went where.
          return { success: false, error: [message, ...warnings].join(" "), ...(unconfirmedFields.length > 0 ? { unconfirmedFields } : {}) };
        }
        // Fully mapped ⇒ the page words it (localized); the English text is
        // only the fallback for keys no field owns.
        if (unmappedUnconfirmedKeys.length > 0) warnings.unshift(message);
      }

      // A removal Shopify did not confirm: the local row was KEPT, so the field
      // the merchant just cleared will still show its old translation after a
      // reload. Said out loud rather than reported as a clean save.
      if (unconfirmedRemovals.length > 0) {
        const names = unconfirmedRemovals.join(", ");
        const message = `Shopify did not confirm removing the translation of (${names}). It was kept — please try again.${removalError ? ` (${removalError})` : ''}`;
        if (confirmedTranslations.length === 0 && confirmedDeleteKeys.length === 0) {
          return { success: false, error: [message, ...warnings].join(" ") };
        }
        warnings.unshift(message);
      }

      if (warnings.length > 0 || unconfirmedFields.length > 0 || skippedFields.length > 0 || featuredAltFailed) {
        // FIELD keys whose clear Shopify did not confirm: the page keeps them
        // dirty instead of caching them as saved-empty.
        const unconfirmedClearedFields = unconfirmedRemovals
          .map((key) => fieldOfTranslationKey[key])
          .filter((field): field is string => !!field);
        return {
          success: true,
          ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
          ...(unconfirmedClearedFields.length > 0 ? { unconfirmedClearedFields } : {}),
          ...(unconfirmedFields.length > 0 ? { unconfirmedFields } : {}),
          ...(skippedFields.length > 0 ? { skippedFields } : {}),
          ...(featuredAltFailed ? { failedAltTextIndices: [0] } : {}),
          ...(featuredAltNoPrimary ? { altTextNoPrimaryIndices: [0] } : {}),
          ...(featuredAltNoImage ? { altTextNoImageIndices: [0] } : {}),
        };
      }

      return { success: true };
    } else {
      // Update primary locale
      let updatedResource;
      // Set when Shopify's echo did not confirm the featured-image alt (see
      // featuredAltEchoProblem). The rest of the save stands.
      let featuredAltEchoError: string | null = null;

      // ── PLAN §Phase 3 merchandising attributes ──────────────────────────
      // Built ONCE, from the same flat update map as everything else, and
      // filtered to the keys this resource actually has — a `sortOrder` on a
      // page is not a harmless extra, Shopify rejects the whole input.
      // `rejected` is peeled off here so it can never reach a GraphQL input:
      // it names the enum values that failed validation, and those are
      // reported as a warning instead of being sent and coming back as a
      // schema error the caller would read as a success.
      const { rejected: rejectedAttributes, ...attributeInput } = buildAttributeInput(
        resourceType as Parameters<typeof buildAttributeInput>[0],
        updates,
        // Presence is not intent — see the module's own note. A primary save
        // carries every field, so without this a title edit would rewrite the
        // merchandising block from whatever the cache happened to hold.
        params.changedAttributeFields,
      );

      /**
       * The attribute half of the DB mirror, taken from what Shopify ECHOED
       * back rather than from what was sent. Shopify normalises tags and can
       * refuse a template suffix, so mirroring the input would leave the cache
       * claiming something the shop does not hold — and the §2.2 attribute
       * checklist reads exactly that cache.
       *
       * A key is written only when the merchant actually sent it AND Shopify
       * answered for it: a missing echo must not be mirrored as `null`/`[]`,
       * which would read as "the merchant cleared this".
       */
      const attributeMirror = (echo: Record<string, unknown> | null | undefined) => {
        const data: Record<string, unknown> = {};
        if (!echo) return data;
        if (attributeInput.templateSuffix !== undefined && 'templateSuffix' in echo) {
          data.templateSuffix = (echo.templateSuffix as string | null) ?? null;
        }
        if (attributeInput.isPublished !== undefined && typeof echo.isPublished === 'boolean') {
          data.isPublished = echo.isPublished;
        }
        if (attributeInput.sortOrder !== undefined && typeof echo.sortOrder === 'string') {
          data.sortOrder = echo.sortOrder;
        }
        if (attributeInput.author !== undefined) {
          const name = (echo.author as { name?: string } | null | undefined)?.name;
          if (name) data.author = name;
        }
        if (attributeInput.tags !== undefined && Array.isArray(echo.tags)) {
          data.tags = echo.tags as string[];
        }
        return data;
      };

      if (resourceType === 'Page') {
        updatedResource = await this.updatePage(resourceId, {
          title: updates.title,
          handle: updates.handle,
          body: updates.description || updates.body,
          ...(updates.seoTitle !== undefined ? { seoTitle: updates.seoTitle } : {}),
          ...(updates.metaDescription !== undefined ? { seoDescription: updates.metaDescription } : {}),
          ...attributeInput,
        });

        // Update database
        await db.page.update({
          where: {
            shop_id: { shop, id: resourceId },
          },
          data: {
            title: updates.title,
            handle: updates.handle,
            body: updates.description || updates.body,
            ...(updates.seoTitle !== undefined ? { seoTitle: updates.seoTitle } : {}),
            ...(updates.metaDescription !== undefined ? { seoDescription: updates.metaDescription } : {}),
            ...attributeMirror(updatedResource),
            lastSyncedAt: new Date(),
          },
        });
      } else if (resourceType === 'Blog') {
        updatedResource = await this.updateBlog(resourceId, {
          title: updates.title,
          handle: updates.handle,
          ...(updates.seoTitle !== undefined ? { seoTitle: updates.seoTitle } : {}),
          ...(updates.metaDescription !== undefined ? { seoDescription: updates.metaDescription } : {}),
          ...attributeInput,
        });

        // Update blogTitle on all articles belonging to this blog
        if (updates.title) {
          await db.article.updateMany({
            where: { shop, blogId: resourceId },
            data: { blogTitle: updates.title },
          });
        }
      } else if (resourceType === 'Article') {
        updatedResource = await this.updateArticle(resourceId, {
          title: updates.title,
          handle: updates.handle,
          body: updates.body,
          summary: updates.summary,
          ...(updates.seoTitle !== undefined ? { seoTitle: updates.seoTitle } : {}),
          ...(updates.metaDescription !== undefined ? { seoDescription: updates.metaDescription } : {}),
          ...(updates.imageAltText !== undefined ? { image: { altText: updates.imageAltText } } : {}),
          ...attributeInput,
        });
        if (updates.imageAltText !== undefined) {
          featuredAltEchoError = featuredAltEchoProblem(updatedResource, updates.imageAltText);
        }

        // Update database
        await db.article.update({
          where: {
            shop_id: { shop, id: resourceId },
          },
          data: {
            title: updates.title,
            handle: updates.handle,
            body: updates.body,
            summary: updates.summary,
            seoTitle: updates.seoTitle,
            seoDescription: updates.metaDescription,
            ...(updates.imageAltText !== undefined && !featuredAltEchoError ? { imageAltText: updates.imageAltText || null } : {}),
            ...attributeMirror(updatedResource),
            lastSyncedAt: new Date(),
          },
        });
      } else if (resourceType === 'Collection') {
        // Preserve the untouched SEO half on partial saves (see buildPreservedSeo).
        let preservedSeo: Awaited<ReturnType<ShopifyContentService['buildPreservedSeo']>>;
        try {
          preservedSeo = await this.buildPreservedSeo(resourceId, updates.seoTitle, updates.metaDescription);
        } catch (seoError: unknown) {
          // Nothing has been written yet: the refusal leaves the collection as it was.
          if (seoError instanceof SeoOtherHalfUnreadableError) return seoOtherHalfRefusalBody();
          throw seoError;
        }
        updatedResource = await this.updateCollection(resourceId, {
          title: updates.title,
          handle: updates.handle,
          descriptionHtml: updates.description,
          ...(preservedSeo ? { seo: preservedSeo } : {}),
          ...(updates.imageAltText !== undefined ? { image: { altText: updates.imageAltText } } : {}),
          ...attributeInput,
        });
        if (updates.imageAltText !== undefined) {
          featuredAltEchoError = featuredAltEchoProblem(updatedResource, updates.imageAltText);
        }

        // Update database
        await db.collection.update({
          where: {
            shop_id: { shop, id: resourceId },
          },
          data: {
            title: updates.title,
            handle: updates.handle,
            descriptionHtml: updates.description,
            seoTitle: updates.seoTitle,
            seoDescription: updates.metaDescription,
            ...(updates.imageAltText !== undefined && !featuredAltEchoError ? { imageAltText: updates.imageAltText || null } : {}),
            ...attributeMirror(updatedResource),
            lastSyncedAt: new Date(),
          },
        });
      } else if (resourceType === 'ShopPolicy' && policyType) {
        updatedResource = await this.updateShopPolicy(policyType, updates.body);

        // Update database
        await db.shopPolicy.upsert({
          where: {
            shop_id: { shop, id: updatedResource.id },
          },
          create: {
            id: updatedResource.id,
            shop,
            title: updatedResource.title,
            body: updatedResource.body,
            type: updatedResource.type,
            url: updatedResource.url,
            lastSyncedAt: new Date(),
          },
          update: {
            title: updatedResource.title,
            body: updatedResource.body,
            type: updatedResource.type,
            url: updatedResource.url,
            lastSyncedAt: new Date(),
          },
        });
      } else {
        throw new Error(`Unsupported resource type for primary locale update: ${resourceType}`);
      }

      // What a changed PRIMARY value does to its foreign translations — the
      // merchant switch (Settings → Übersetzungen). Read ONCE: the fields, the
      // featured-image alt and the re-translation below all ask it, and three
      // separate lookups are three chances for one save to answer the same
      // question differently. Fails OPEN — see
      // services/translations/translation-change-policy.server.ts.
      const { loadTranslationChangePolicy } = await import(
        "../../app/services/translations/translation-change-policy.server"
      );
      const fieldsChanged = !!changedFields && changedFields.length > 0;
      // Did the MERCHANT change the featured alt in the primary locale? The
      // presence of `updates.imageAltText` is not enough: the
      // accept-and-translate flow submits its own primary save carrying
      // `imageAltTexts`, right after writing the foreign alt it accepted, and
      // purging on that would delete exactly what it just created (and what its
      // translate-to-all-locales step is about to write). `changedAltTextIndices`
      // is the merchant signal — the editor sends it only from a real save, the
      // translate flow never does — and index 0 is the featured image. It is
      // the same discriminator the product path has always used, for the same
      // reason `changedFields` exists beside it.
      const featuredAltChanged =
        updates.imageAltText !== undefined &&
        !featuredAltEchoError &&
        !!changedAltTextIndices?.includes(0) &&
        (resourceType === 'Collection' || resourceType === 'Article');
      const changePolicy =
        fieldsChanged || featuredAltChanged
          ? await loadTranslationChangePolicy(shop, db)
          : null;

      /**
       * The Task rows this ONE save handed a detached re-translation to. A
       * content save can start TWO — the resource's own fields and its featured
       * alt text — so it is a list from the start rather than a field that the
       * second repair would have to overwrite.
       */
      const retranslationTaskIds: string[] = [];

      // Does an automatic re-translation reach THIS resource's own fields?
      // With auto-translate on the answer is now yes for EVERY type this
      // service saves, the webhook-backed Collection included: the repair is
      // `reconcileAfterPrimarySave` below, and it is what makes the resource
      // reconciled BY THIS SAVE and lets the deletion stand down.
      //
      // Collection was excluded until a merchant showed why that could not
      // hold: its webhook's gate proves a change from digests stored ON
      // TRANSLATION ROWS, so a collection nobody has translated yet carries no
      // baseline and the webhook can prove nothing about it — forever. The
      // repair claims the row when it starts, which is what keeps the webhook
      // from running a second one (IN_APP_RETRANSLATED_RESOURCE_TYPES).
      const { IN_APP_RETRANSLATED_RESOURCE_TYPES } = await import(
        "../../app/services/translations/stale-translation-sync.server"
      );
      const repairWanted =
        !!changePolicy?.autoTranslateExternalChanges &&
        IN_APP_RETRANSLATED_RESOURCE_TYPES.has(resourceType) &&
        fieldsChanged;
      // Map UI field names to Shopify translation keys — the ONE canonical map
      // (FIELD_TO_TRANSLATION_KEY, top of this file).
      const changedTranslationKeys = fieldsChanged
        ? [...new Set(
            changedFields!
              .map(field => fieldTranslationKeyMap(resourceType)[field])
              .filter((key): key is string => key !== undefined),
          )]
        : [];

      // Published foreign locales, resolved ONCE for the three passes below and
      // only when one of them can actually run — a save that changed no
      // translatable text must not pay for a shopLocales query.
      //
      // A FAILED lookup yields [] and skips all three rather than throwing. The
      // primary write has already gone through at this point, so an exception
      // here reports a save that succeeded as failed, and the merchant re-saves
      // — repeating the write. A stale translation is visible and repairable;
      // "your text was not saved" about text that was is neither.
      const needsForeignLocales =
        // The budget slot is taken only AFTER the locales are known (a run
        // starts only with foreign locales), so the question here is asked of
        // `repairWanted` and the policy, not of the budget's verdict.
        (!!changePolicy &&
          (repairWanted ||
            changePolicy.purgeOnPrimaryChange ||
            changePolicy.purgeUnreconciledSurfaces) &&
          changedTranslationKeys.length > 0) ||
        // BOTH featured-alt outcomes need the locales — the deletion to scope
        // it, the re-translation to know what to translate into. Asking only
        // about the deletion left a shop with auto-translate ON and the stored
        // purge OFF with neither.
        (featuredAltChanged &&
          (!!changePolicy?.purgeUnreconciledSurfaces ||
            !!changePolicy?.autoTranslateExternalChanges));
      let foreignLocales: string[] = [];
      // The lookup failed twice (M4): the work is deferred or reported below
      // instead of silently dropped.
      let shopLocalesUnreadable = false;
      let localesDeferred = false;
      if (needsForeignLocales) {
        let lastLocaleError: unknown = null;
        for (let attempt = 0; attempt < 2 && !foreignLocales.length && !shopLocalesUnreadable; attempt++) {
          if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 600));
          try {
            const { shopLocales } = await this.loadShopLocales();
            if (!Array.isArray(shopLocales) || shopLocales.length === 0) throw new Error('empty shop locale list');
            foreignLocales = shopLocales
              .filter((l: { locale: string; primary: boolean; published: boolean }) => !l.primary)
              .map((l: { locale: string }) => l.locale);
            // A shop with only its primary locale answered fine: nothing to do.
            if (foreignLocales.length === 0) break;
          } catch (localeError: unknown) {
            lastLocaleError = localeError;
          }
          if (attempt === 1 && lastLocaleError && foreignLocales.length === 0) shopLocalesUnreadable = true;
        }
        if (shopLocalesUnreadable) {
          loggers.translation('warn', '[updateContent] Could not load shop locales after a second try — translations not updated', {
            resourceId,
            error: lastLocaleError instanceof Error ? lastLocaleError.message : String(lastLocaleError),
          });
          if (changePolicy?.autoTranslateExternalChanges) {
            const { deferToRetryAllLocales } = await import(
              '../../app/services/translations/shop-locales-resilient.server'
            );
            const kind =
              resourceType === 'Collection' ? 'collection'
              : resourceType === 'Blog' || resourceType === 'Article' ? 'blog'
              : 'page';
            if (changedTranslationKeys.length > 0) {
              await deferToRetryAllLocales({ shop, resourceId, resourceType, contentKind: kind, keys: changedTranslationKeys });
              localesDeferred = true;
            }
            // The featured image's alt rides on its own retry row.
            if (featuredAltChanged) {
              await deferToRetryAllLocales({
                shop,
                resourceId: `${resourceId}#featuredAlt`,
                resourceType,
                contentKind: kind,
                keys: ['alt'],
              });
              localesDeferred = true;
            }
          }
        }
      }

      // The bulk caller's budget is asked only where a run would really start.
      const contentBudgetRefused =
        repairWanted && changedTranslationKeys.length > 0 && foreignLocales.length > 0 && !!params.repairBudget && !params.repairBudget.take('content', resourceId);
      const selfRetranslated =
        !!changePolicy?.autoTranslateExternalChanges &&
        IN_APP_RETRANSLATED_RESOURCE_TYPES.has(resourceType) &&
        !contentBudgetRefused;
      // With the repair in force the stored deletion answer is superseded by
      // `purgeOnPrimaryChange` (which that switch forces off); without it the
      // resource is unreconciled and the merchant's own answer stands. The
      // `|| resourceType === 'Collection'` this used to carry is gone with the
      // exclusion it belonged to — a collection is `selfRetranslated` now.
      const purgeChangedFields = !!changePolicy && (
        selfRetranslated ||
        // A refused collection group loses nothing (see `repairBudget`).
        (contentBudgetRefused && resourceType === 'Collection')
          ? changePolicy.purgeOnPrimaryChange
          : changePolicy.purgeUnreconciledSurfaces
      );


      // Delete translations for changed fields across ALL foreign locales.
      // With the purge off the old translations stay and Shopify flags them
      // "outdated" in its own editor instead.
      let purgeWarning: string | undefined = shopLocalesUnreadable
        ? (localesDeferred
            ? "Saved, but the shop's languages could not be read, so the translations were not updated. The automatic translation was put on the retry list and runs again tonight; outdated translations may stay live until then."
            : (changedTranslationKeys.length > 0 || featuredAltChanged)
              ? "Saved, but the shop's languages could not be read, so the outdated translations were not removed. They may still be live in Shopify - please save again."
              : undefined)
        : undefined;
      // Keys whose MARKET overrides that purge cleared (reported to the page).
      let marketPurgedKeys: string[] = [];
      if (purgeChangedFields && changedTranslationKeys.length > 0 && foreignLocales.length > 0) {
        // The MARKET overrides of the same keys. Nothing re-translates one — the
        // repair writes global rows only, deliberately — so once the primary
        // text moves the override is as stale as the global row beside it, and
        // nothing else would ever notice. It runs HERE and not in the repair
        // because this branch is the case where no repair happens; where one
        // does, it purges the market layer itself.
        try {
          const { purgeMarketOverrides } = await import(
            "../../app/services/translations/market-layer-purge.server"
          );
          const { contentTranslationMirror } = await import(
            "../../app/services/translations/stale-translation-sync.server"
          );
          const { ShopifyApiGateway } = await import("../../app/services/shopify-api-gateway.service");
          const marketOutcome = { failedKeys: new Set<string>() };
          await purgeMarketOverrides({
            gateway: new ShopifyApiGateway(this.admin, shop),
            mirror: contentTranslationMirror(shop),
            refs: [{ resourceId, resourceType }],
            locales: foreignLocales,
            keys: changedTranslationKeys,
            context: resourceType,
            outcome: marketOutcome,
          });
          marketPurgedKeys = changedTranslationKeys.filter((key) => !marketOutcome.failedKeys.has(key));
        } catch (marketError: unknown) {
          loggers.translation('warn', 'Market-override purge failed — those rows stay', {
            resourceId,
            error: marketError instanceof Error ? marketError.message : String(marketError),
          });
        }

        // Delete from Shopify, VERIFIED: one multi-locale call, then the re-read
        // only for a locale that has a gap AND a local row (a DB-only mirror row
        // -- digest null, written on purpose -- is never echoed, and this is how
        // it is ever cleared). The local delete below covers ONLY the confirmed
        // (locale, key) pairs: an unconfirmed removal keeps its row.
        // The primary write above already SUCCEEDED: a transport / GraphQL
        // error here must not turn it into a failed save. The rows stay (an
        // unconfirmed removal never deletes locally) and the merchant is told.
        try {
          let localPairs: Set<string> | undefined;
          try {
            const localRows: Array<{ locale: string; key: string }> = await db.contentTranslation.findMany({
              where: {
                shop,
                resourceId,
                resourceType,
                marketId: "",
                key: { in: changedTranslationKeys },
                locale: { in: foreignLocales },
              },
              select: { locale: true, key: true },
            });
            localPairs = new Set(localRows.map((row) => localeKeyPair(row.locale, row.key)));
          } catch {
            // Unknown local rows: every gap is re-read instead.
            localPairs = undefined;
          }
          const removal = await this.deleteAllTranslationsForKeys({
            resourceId,
            translationKeys: changedTranslationKeys,
            foreignLocales,
            localPairs,
          });

          // Delete from database (single batch call instead of N×M loop).
          // Scoped to global (marketId "") because that is what the removal above
          // sent; the MARKET layer was handled separately, before it, and needs
          // its own echo per market to be deleted safely.
          const { confirmedPairsWhere } = await import('../../app/services/translations/verified-translations.server');
          const confirmedWhere = confirmedPairsWhere(removal.confirmedPairs, changedTranslationKeys, foreignLocales);
          if (confirmedWhere) {
            await db.contentTranslation.deleteMany({
              where: { shop, resourceId, resourceType, marketId: "", ...confirmedWhere },
            });
          }
          if (removal.unconfirmedPairs.length > 0) {
            loggers.translation('warn', '[updateContent] Primary-change purge: Shopify did not confirm every removal — those rows stay', {
              resourceId, resourceType, unconfirmed: removal.unconfirmedPairs.length,
            });
          }

          loggers.translation('info', `Deleted translations for fields: ${changedFields!.join(', ')}`);
        } catch (purgeError: unknown) {
          purgeWarning = 'Saved, but the old translations of the changed fields could not be removed in Shopify. They were kept.';
          loggers.translation('error', '[updateContent] Primary-change purge failed — saved primary kept, translation rows kept', {
            resourceId, resourceType,
            error: purgeError instanceof Error ? purgeError.message : String(purgeError),
          });
        }
      }

      // §6.6 for the FEATURED-IMAGE ALT — the third translation shape
      // (CLAUDE.md). Its Shopify target is the image's own
      // CollectionImage/ArticleImage GID while its DB row sits on the PARENT
      // under `image_alt_text`, and `imageAltText` is not in
      // FIELD_TO_TRANSLATION_KEY at all — so neither half of the generic purge
      // above can reach it, and a changed primary alt used to leave its
      // translations live for good. The bulk editor has run this pass since
      // Phase 4b; this is the single editor's missing copy of the same rule.
      //
      // UNRECONCILED by nature and therefore NOT covered by `selfRetranslated`:
      // no sync and no re-translation in this app ever looks at a
      // CollectionImage, so auto-translate does not stand its deletion down.
      //
      // With auto-translate on the save REPLACES it instead: nothing else in
      // this app ever revisits a CollectionImage, so the alternative is not
      // "the sync will fix it later" but "never".
      const retranslateFeaturedAlt =
        featuredAltChanged &&
        !!changePolicy?.autoTranslateExternalChanges &&
        foreignLocales.length > 0 &&
        !!primaryLocale &&
        (!params.repairBudget || params.repairBudget.take('featuredAlt', resourceId));
      const purgeFeaturedAlt = retranslateFeaturedAlt
        ? !!changePolicy?.purgeOnPrimaryChange
        : !!changePolicy?.purgeUnreconciledSurfaces;

      // The image id is resolved FIRST when a repair is on the table, because
      // without it there is nothing to register against — and deciding the
      // deletion before knowing that left a failed lookup with neither, where
      // the code this replaces always deleted.
      let featuredImageId: string | null = null;
      if (retranslateFeaturedAlt) {
        try {
          featuredImageId = await this.fetchFeaturedImageResourceId(
            resourceId,
            resourceType as 'Collection' | 'Article',
          );
        } catch (lookupError: unknown) {
          loggers.translation('warn', '[updateContent] Featured image lookup failed — falling back to the deletion', {
            resourceId,
            error: lookupError instanceof Error ? lookupError.message : String(lookupError),
          });
        }
      }
      const repairFeaturedAlt = retranslateFeaturedAlt && !!featuredImageId;

      if (
        featuredAltChanged &&
        foreignLocales.length > 0 &&
        (repairFeaturedAlt ? purgeFeaturedAlt : !!changePolicy?.purgeUnreconciledSurfaces)
      ) {
        await this.invalidateFeaturedImageAltTranslations({
          resourceId,
          resourceType: resourceType as 'Collection' | 'Article',
          shop,
          db,
          foreignLocales,
        });
      }

      if (repairFeaturedAlt) {
        try {
          const imageResourceId = featuredImageId!;
          {
            const { reconcileAfterPrimarySave, featuredImageAltMirror } = await import(
              "../../app/services/translations/stale-translation-sync.server"
            );
            const altOutcome = await reconcileAfterPrimarySave({
              client: this.admin,
              shop,
              // The GROUP is the collection / article the merchant saved; the
              // one entry names the IMAGE, which is where Shopify keeps the
              // translation. The mirror rewrites both halves back to the
              // parent row both editors read.
              resourceId,
              resourceType,
              // The alt repair must not claim the resource its own CONTENT
              // repair runs under: an article save fires both, and the second
              // claim would move the timestamp the first run captured and abort
              // it after one locale, leaving the rest in neither list.
              lockId: featuredAltLockId(resourceId),
              contentKind: resourceType === 'Article' ? 'blog' : 'collection',
              resourceTitle: (updatedResource as { title?: string } | undefined)?.title,
              // What this save wrote (its echo was checked above): the repair's
              // read-back must show it, so a read that lags the write is waited
              // for and, past the bound, put on the retry list (M3) instead of
              // translating the old text or finding nothing.
              changed: [
                {
                  resourceId: imageResourceId,
                  resourceType: 'MediaImage',
                  key: 'alt',
                  expectedValue: updates.imageAltText ?? '',
                },
              ],
              foreignLocales,
              policy: changePolicy!,
              mirror: featuredImageAltMirror(shop, resourceId, resourceType),
              translateAs: {
                kind: 'values',
                context: 'image alt texts',
                sourceLocale: primaryLocale,
              },
            });
            // The run is DETACHED, so its Task id is the only thing the page
            // can wait on. Without it the editor showed empty foreign alt texts
            // for translations that were merely in flight.
            if (altOutcome.taskId) retranslationTaskIds.push(altOutcome.taskId);
          }
        } catch (altError: unknown) {
          loggers.translation('warn', '[updateContent] Featured alt re-translation failed — translation kept', {
            resourceId,
            error: altError instanceof Error ? altError.message : String(altError),
          });
        }
      }

      // A featured alt that changed WITHOUT the repair above (auto-translate
      // off, the group cap, a failed image lookup) still has to be recorded as
      // SEEN in the alt's own baseline row, or the next change event reads this
      // very save as an outside edit and a shop that switches the
      // auto-translation on later has it replayed as fresh evidence.
      // Best-effort; a repaired save writes its baseline inside the repair.
      if (featuredAltChanged && !repairFeaturedAlt) {
        try {
          const imageId = featuredImageId ?? (await this.fetchFeaturedImageResourceId(
            resourceId,
            resourceType as 'Collection' | 'Article',
          ));
          if (imageId) {
            const { advanceFeaturedAltBaseline } = await import(
              "../../app/services/translations/stale-translation-sync.server"
            );
            await advanceFeaturedAltBaseline({
              client: this.admin,
              shop,
              parentId: resourceId,
              parentType: resourceType,
              imageId,
            });
          }
        } catch (baselineError: unknown) {
          loggers.translation('warn', '[updateContent] Featured alt baseline not recorded', {
            resourceId,
            error: baselineError instanceof Error ? baselineError.message : String(baselineError),
          });
        }
      }

      // The repair that replaces the deletion for the webhook-less types.
      // Best-effort by contract: the primary write has already happened, so a
      // failure here costs a stale translation, never the merchant's text.
      if (selfRetranslated && changedTranslationKeys.length > 0 && foreignLocales.length > 0) {
        try {
          const { reconcileAfterPrimarySave } = await import(
            "../../app/services/translations/stale-translation-sync.server"
          );
          const contentOutcome = await reconcileAfterPrimarySave({
            client: this.admin,
            shop,
            resourceId,
            resourceType,
            // The merchant-facing kind the AI prompt and the Tasks tab speak —
            // an article and its blog are both "blog"; a policy has no kind of
            // its own and rides with "page", the same choice the policy sync
            // makes.
            contentKind:
              resourceType === 'Article' || resourceType === 'Blog'
                ? 'blog'
                : resourceType === 'Collection'
                  ? 'collection'
                  : 'page',
            resourceTitle: (updatedResource as { title?: string } | undefined)?.title,
            // The resource's OWN keys — no `resourceId` per entry, so they all
            // fall on the group's. The new values and their digests are read
            // back inside; the write above is what invalidated the last ones.
            changed: changedTranslationKeys.map((key) => ({ key })),
            foreignLocales,
            // The policy read ONCE at the top of this block. A second read
            // inside would fail open to "auto-translate off" and return without
            // doing anything, while the purge above has already stood down.
            policy: changePolicy!,
          });
          if (contentOutcome.taskId) retranslationTaskIds.push(contentOutcome.taskId);
          // The repair purged the market layer itself (auto-translate path).
          if (contentOutcome.marketPurgedKeys?.length) {
            marketPurgedKeys = [...new Set([...marketPurgedKeys, ...contentOutcome.marketPurgedKeys])];
          }
        } catch (retranslateError: unknown) {
          loggers.translation('warn', '[updateContent] Re-translation after primary save failed — translations kept', {
            resourceId,
            resourceType,
            error: retranslateError instanceof Error ? retranslateError.message : String(retranslateError),
          });
        }
      }

      // A rejected attribute is NOT a failed save — everything else went
      // through — but it is not a silent drop either. Saying nothing is how a
      // merchant discovers weeks later that a sort order never took.
      const primaryWarnings: string[] = [];
      if (rejectedAttributes && rejectedAttributes.length > 0) {
        primaryWarnings.push(`Saved, but these details could not be applied because their value was not recognised: ${rejectedAttributes.join(", ")}.`);
      }
      if (purgeWarning) primaryWarnings.push(purgeWarning);
      if (featuredAltEchoError) {
        primaryWarnings.push(`Saved, but the image alt text was not: ${featuredAltEchoError}`);
      }
      // The featured alt is index 0 - the same channel a product's failed alt
      // uses, so the page keeps it dirty and words it in the merchant's language.
      const failedAltTextIndices = featuredAltEchoError ? { failedAltTextIndices: [0] } : {};
      // EDITOR field keys whose market layer was purged: the page hides market
      // values for exactly these.
      const marketPurged = marketPurgedKeys.length > 0
        ? {
            marketPurgedFields: (changedFields ?? []).filter((field) =>
              marketPurgedKeys.includes(fieldTranslationKeyMap(resourceType)[field] ?? ""),
            ),
          }
        : {};
      if (primaryWarnings.length > 0) {
        return {
          success: true,
          item: updatedResource,
          warning: primaryWarnings.join(" "),
          ...failedAltTextIndices,
          ...marketPurged,
          retranslationTaskIds: collectRetranslationTaskIds(retranslationTaskIds),
        };
      }
      return {
        success: true,
        item: updatedResource,
        ...marketPurged,
        retranslationTaskIds: collectRetranslationTaskIds(retranslationTaskIds),
      };
    }
  }

  /**
   * Batch translate all fields for all target locales
   * Uses hybrid approach — TWO batched AI requests, not one per language:
   * - Short fields (title, seoTitle, handle, productType): one request for
   *   every locale (`translateShortFieldsBatch`).
   * - Long fields (description, body, summary, metaDescription): one request
   *   for every locale too (`translateFieldsToLocalesChunked`), which splits
   *   only when the estimated output would exceed the providers' 8192-token
   *   ceiling. See STEP 2 for why the two halves are not merged into one
   *   request, and why a per-locale split is the floor rather than a gap.
   *
   * A field with no `FIELD_TO_TRANSLATION_KEY` entry never reaches either
   * request: it could not be saved as a translation, so translating it only
   * bought tokens and a failure line (see the filter below).
   */
  async translateAllContent(params: {
    resourceId: string;
    resourceType: string;
    shop: string;
    fields: Record<string, string>;
    translationService: {
      translateProduct: (fields: Record<string, string>, locales: string[], contentType?: string, instructions?: string, keywordDirective?: string) => Promise<Record<string, Record<string, string>>>;
      translateShortFieldsBatch?: (fields: Record<string, string>, sourceLocale: string, targetLocales: string[], contentType?: string, instructions?: string, keywordDirective?: string) => Promise<Record<string, Record<string, string>>>;
      /**
       * The LONG half's batch: every field into every locale in as few requests
       * as the output ceiling allows (STEP 2). OPTIONAL, and absent means the
       * per-locale loop — which is what it replaced, kept as the fallback.
       */
      translateFieldsToLocalesChunked?: (fields: Record<string, string>, sourceLocale: string, targetLocales: string[], options?: { preserveHtml?: boolean; contextLabel?: string; customInstructions?: string; keywordDirectiveFor?: (locales: string[]) => string | undefined }) => Promise<Record<string, Record<string, string>>>;
    };
    db: PrismaClient;
    targetLocales?: string[];
    contentType?: string;
    taskId?: string;
    customInstructions?: string;
    sourceLocale?: string;
    /**
     * Phrase each locale's translation so THAT locale's own tracked keyword
     * survives (AISettings.keywordAwareTranslation). Off = the previous
     * literal behaviour, untouched.
     */
    keywordAwareTranslation?: boolean;
  }) {
    const { resourceId, resourceType, shop, fields, translationService, db, targetLocales: customTargetLocales, contentType, customInstructions, sourceLocale: requestedSourceLocale, keywordAwareTranslation = false } = params;

    // Fetch digest map once for all translations
    const { digestMap } = await this.loadTranslatableContent(resourceId);
    loggers.translation('debug', `translateAllContent resourceType: ${resourceType}`);
    loggers.translation('debug', 'translateAllContent fields received', { fields: Object.keys(fields) });
    loggers.translation('debug', 'translateAllContent fields values', { values: Object.entries(fields).map(([k, v]) => `${k}=${v ? v.substring(0, 50) + '...' : 'EMPTY'}`) });
    loggers.translation('debug', `translateAllContent digestMap keys for ${resourceId}`, { keys: Object.keys(digestMap) });
    loggers.translation('debug', 'translateAllContent has summary_html digest', { hasSummaryHtmlDigest: !!digestMap['summary_html'] });

    // Get target locales (use custom list if provided, otherwise all published
    // locales) — and, in the same read, the SOURCE language when the caller did
    // not name one.
    //
    // ONE lookup answers both the target list and the SOURCE language, it runs
    // only when the caller left one of them open, and it is deliberately NOT
    // wrapped in a catch — for the two halves it feeds, the same reason.
    //
    // The source language used to be a hard-coded 'en' with no lookup at all,
    // and both batch prompts NAME it ("Translate these fields from English
    // to: …"): on a German shop the model was told German text was English, and
    // with `en` among the TARGETS that reads as translating English into
    // English — an identity instruction the batch helper's source-echo guard
    // skips on purpose (two identical languages legitimately produce identical
    // text), so the untranslated German could be echo-confirmed and mirrored as
    // the English translation. Falling back to 'en' on a FAILED lookup would
    // reach exactly that state again, from a second direction, and silently.
    // Not knowing which language the text is in is not a state this can
    // proceed from, so it throws — the merchant gets a failed task they can
    // retry instead of a mirror row saying German is English. The target list
    // has never been allowed to come from a failed lookup either: an empty list
    // is a run that translates nothing and reports `completed`, and the throw
    // is what lets a 401 reach the request so it can re-authenticate ("Never
    // gate on a failed lookup", CLAUDE.md).
    let shopLocales: Array<{ locale: string; primary: boolean; published: boolean }> = [];
    if (!customTargetLocales || !requestedSourceLocale) {
      ({ shopLocales } = await this.loadShopLocales());
    }
    const targetLocales: string[] = customTargetLocales ?? shopLocales
      .filter((l: { locale: string; primary: boolean; published: boolean }) => !l.primary)
      .map((l: { locale: string }) => l.locale);
    // 'en' remains the last resort for a lookup that SUCCEEDED and reported no
    // primary locale at all, which is not a shop this app can be installed on.
    const sourceLocale: string = requestedSourceLocale
      || shopLocales.find((l: { primary: boolean }) => l.primary)?.locale
      || 'en';

    // Keyword-aware translation: each target locale's OWN tracked keywords, so
    // the translated text is phrased to carry them instead of being a literal
    // rendering of the primary value. A locale that tracks nothing gets no
    // clause and is translated exactly as before.
    const keywordsByLocale = new Map<string, LocaleKeywords>();
    if (keywordAwareTranslation && resourceId) {
      const { getItemKeywords } = await import('../../app/services/seo/keywords.service');
      await Promise.all(
        targetLocales.map(async (locale) => {
          try {
            const rows = await getItemKeywords(db, shop, resourceId, locale);
            if (rows.length === 0) return;
            const primary = rows.find((r) => r.role === 'primary')?.keyword ?? null;
            if (!primary) return;
            keywordsByLocale.set(locale, {
              locale,
              localeName: localeName(locale),
              primary,
              secondaries: rows.filter((r) => r.role === 'secondary').map((r) => r.keyword),
            });
          } catch (err) {
            // A keyword lookup must never cost the merchant the translation —
            // worst case this locale is translated the old, literal way.
            loggers.translation('warn', `Keyword lookup failed for ${locale}, translating without it`, {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }),
      );
    }

    /** The clause for ONE locale, empty when it tracks nothing. */
    const keywordDirectiveFor = (locale: string): string | undefined => {
      const entry = keywordsByLocale.get(locale);
      if (!entry) return undefined;
      return keywordTranslationDirective(entry) || undefined;
    };

    const allTranslations: Record<string, Record<string, string>> = {};
    const failedLocales: string[] = [];
    const rejectedFields: Record<string, string[]> = {};
    const skippedFields: Record<string, string[]> = {};

    // Initialize translations structure
    for (const locale of targetLocales) {
      allTranslations[locale] = {};
    }

    /**
     * The two lists the merchant is shown, written through ONE recorder each.
     * Both STAGES report here: the prepare/AI stage (no key mapping, no
     * digest, an empty AI value) and the SAVE stage (Shopify refused the
     * write). Deduped, because a field can be reached twice — a batch that
     * throws mid-loop is retried per locale, and a per-locale batch retries
     * its refused entries individually.
     */
    const recordRejected = (locale: string, field: string) => {
      if (!rejectedFields[locale]) rejectedFields[locale] = [];
      if (!rejectedFields[locale].includes(field)) rejectedFields[locale].push(field);
    };
    const recordSkipped = (locale: string, field: string) => {
      if (!skippedFields[locale]) skippedFields[locale] = [];
      if (!skippedFields[locale].includes(field)) skippedFields[locale].push(field);
    };

    // ShopPolicy uses "body", all other resource types use "body_html" — the
    // ONE canonical map (FIELD_TO_TRANSLATION_KEY, top of this file). Read
    // BEFORE the partition below, because it is also the gate into it.
    const keyMapping = fieldTranslationKeyMap(resourceType);

    // A field this map does not know cannot be SAVED as a translation, so it
    // must not be TRANSLATED either — and the check has to happen here, before
    // the AI call, not in `prepareField` afterwards. Every content editor sends
    // its merchandising attributes along (an article ships `author`,
    // `isPublished` and `templateSuffix`; a product adds `vendor`, `tags`,
    // `status` and two bare GIDs in `category`/`collections`), and the old
    // order paid the model to translate all of them and then reported the
    // result to the merchant as `en: author, isPublished, templateSuffix` in a
    // red "failed items" box — about fields that hold ONE value per item and
    // that nobody asked to have translated.
    //
    // Two layers ahead of this one already filter, and neither replaces it. The
    // editors stop paying for the tokens (`isTranslatableFieldDefinition`,
    // which is the same question asked where the config lives, since this map
    // is in a server module the client cannot import), and
    // `collectTranslatableFields` gates the two field-collecting entry points
    // on this very map. This is the one every caller passes through: the
    // single-FIELD entrance sets `changedFields[fieldType]` with no gate at
    // all, and every one of them is directly POST-reachable.
    //
    // `prepareField`'s own no-keyMapping branch STAYS: from here on it can only
    // be reached by a key the MODEL invented, which is a surprise worth
    // reporting, rather than by one the caller always sends.
    const translatableFields: Record<string, string> = {};
    const untranslatableKeys: string[] = [];
    for (const [key, value] of Object.entries(fields)) {
      if (keyMapping[key]) translatableFields[key] = value;
      else if (value) untranslatableKeys.push(key);
    }
    if (untranslatableKeys.length > 0) {
      loggers.translation('debug', 'translateAllContent: dropped fields with no translation key', {
        dropped: untranslatableKeys,
      });
    }

    // Dropping is SILENT only while something else was translated. A caller
    // whose every field fell out asked for a translation and would otherwise be
    // answered `success` with an empty map — the single-field entrances reach
    // this with one field (a metaobject's `<gid>#<key>` has no entry in the
    // map), and a client told "translated" writes those empty strings into its
    // overlay. So there the fields are reported exactly as `prepareField`
    // reported them before this filter existed. Nothing is hidden and nothing
    // is invented: the noise this removes is a run that DID translate the
    // merchant's text and then named the editor's own attribute fields beside
    // it.
    const nothingTranslatable =
      Object.keys(translatableFields).length === 0 && untranslatableKeys.length > 0;
    if (nothingTranslatable) {
      loggers.translation('warn', 'translateAllContent: every field was untranslatable', {
        resourceType,
        fields: untranslatableKeys,
      });
      for (const locale of targetLocales) {
        for (const key of untranslatableKeys) recordRejected(locale, key);
      }
    }

    // Separate short and long fields
    const SHORT_FIELD_KEYS = ['title', 'seoTitle', 'handle', 'productType'];
    const shortFields: Record<string, string> = {};
    const longFields: Record<string, string> = {};

    for (const [key, value] of Object.entries(translatableFields)) {
      if (value) {
        if (SHORT_FIELD_KEYS.includes(key)) {
          shortFields[key] = value;
        } else {
          longFields[key] = value;
        }
      }
    }

    const hasShortFields = Object.keys(shortFields).length > 0;
    const hasLongFields = Object.keys(longFields).length > 0;

    loggers.translation('debug', 'Using hybrid approach', { shortFields: Object.keys(shortFields), longFields: Object.keys(longFields) });

    // Track which translation keys have already had a digest retry to avoid
    // redundant loadTranslatableContent calls for the same missing key.
    const digestRetried = new Set<string>();

    // Helper: validate and prepare a single field for batching (no Shopify API call)
    const prepareField = async (locale: string, field: string, value: string): Promise<{ field: string; translationKey: string; value: string; digest: string } | null> => {
      const translationKey = keyMapping[field];
      if (!translationKey) {
        loggers.translation('warn', `No keyMapping for field '${field}' — translation NOT saved`);
        recordRejected(locale, field);
        return null;
      }

      // Reject handle translations identical to primary locale handle
      if (field === 'handle') {
        const sourceHandle = fields['handle'];
        if (sourceHandle && value.trim() === sourceHandle.trim()) {
          loggers.translation('warn', `Skipping handle for locale '${locale}' — same as primary locale handle`);
          recordSkipped(locale, field);
          return null;
        }
      }

      // Resolve digest, retrying once per key (not per locale)
      let digest = digestMap[translationKey] || null;
      if (!digest && !digestRetried.has(translationKey)) {
        digestRetried.add(translationKey);
        loggers.translation('warn', `No digest for '${translationKey}' in initial digestMap. Re-fetching translatableContent...`);
        const fresh = await this.loadTranslatableContent(resourceId);
        digest = fresh.digestMap[translationKey] || null;
        if (digest) {
          digestMap[translationKey] = digest;
          loggers.translation('debug', `Got digest for '${translationKey}' on retry`);
        } else {
          loggers.translation('warn', `Still no digest for '${translationKey}' after retry.`, { availableKeys: Object.keys(fresh.digestMap).join(', ') });
        }
      }

      if (!digest) {
        loggers.translation('warn', `No digest for '${translationKey}'. Translation NOT saved.`);
        recordRejected(locale, field);
        return null;
      }

      return { field, translationKey, value, digest };
    };

    // Prepared translation type (includes locale for cross-locale batching)
    type PreparedTranslation = {
      locale: string;
      field: string;
      translationKey: string;
      /** What was SENT. Never rewritten — every tier re-sends the entry it was
       *  handed, and a value edited here would change what goes on the wire. */
      value: string;
      digest: string;
      /**
       * What Shopify said it STORED, where the echo carried it. Absent means
       * "no better answer than `value`" — either the echo named the key
       * without a usable value, or the entry has not been confirmed at all.
       *
       * It exists because Shopify normalises: nothing on this path
       * slug-sanitises a `handle` (the AI writes it and `prepareField` only
       * refuses one identical to the primary handle), so the value the
       * storefront serves can differ from the one sent. The DB mirror and the
       * returned translations map both read `confirmedValue ?? value`, which
       * is what keeps `ContentTranslation` — the table
       * `resolvePathsToResources` resolves foreign-locale URLs through, and
       * the one a translated-handle redirect is built from — spelling what
       * Shopify actually holds.
       */
      confirmedValue?: string;
    };

    /**
     * The same entry, carrying the value Shopify echoed for it. Returns a NEW
     * object: the original stays in `allPrepared` with the sent value, because
     * a tier that falls back re-sends from there and must send what was
     * prepared.
     */
    const asStored = (p: PreparedTranslation, echo: TranslationEcho): PreparedTranslation => {
      const stored = echoedValue(echo, p.locale, p.translationKey);
      return stored === null ? p : { ...p, confirmedValue: stored };
    };

    // Helper: chunk an array into groups of `size`
    const chunkArray = <T>(arr: T[], size: number): T[][] => {
      const chunks: T[][] = [];
      for (let i = 0; i < arr.length; i += size) {
        chunks.push(arr.slice(i, i + size));
      }
      return chunks;
    };

    // Helper: collect prepared translations for a locale (NO Shopify call)
    const collectLocaleTranslations = async (locale: string, translatedFields: Record<string, any>): Promise<PreparedTranslation[]> => {
      const prepared: PreparedTranslation[] = [];
      for (const [field, value] of Object.entries(translatedFields)) {
        if (value) {
          let stringValue: string;
          if (typeof value === 'string') {
            stringValue = value;
          } else if (typeof value === 'object' && value !== null) {
            stringValue = ('value' in value && typeof value.value === 'string') ? value.value : JSON.stringify(value);
          } else {
            stringValue = String(value);
          }
          const p = await prepareField(locale, field, stringValue);
          if (p) prepared.push({ ...p, locale });
        } else {
          // AI returned empty/null for this field — report as rejected so the user is informed
          loggers.translation('warn', `AI returned empty value for field '${field}' in locale '${locale}' — not saved`);
          recordRejected(locale, field);
        }
      }
      return prepared;
    };

    // Tier 3 fallback: save translations one-by-one (Shopify only, no DB)
    const saveFieldsIndividually = async (
      locale: string,
      prepared: PreparedTranslation[]
    ): Promise<{ saved: PreparedTranslation[]; failed: PreparedTranslation[] }> => {
      const saved: PreparedTranslation[] = [];
      const failed: PreparedTranslation[] = [];
      for (const p of prepared) {
        try {
          const response = await this.admin.graphql(TRANSLATE_CONTENT, {
            variables: {
              resourceId,
              translations: [{ key: p.translationKey, value: p.value, locale, translatableContentDigest: p.digest }]
            }
          });
          const data = await response.json();
          if (data.errors?.length > 0 || data.data?.translationsRegister?.userErrors?.length > 0) {
            loggers.translation('error', `Shopify rejected ${p.field} for ${locale}`, { errors: data.errors || data.data?.translationsRegister?.userErrors });
            recordRejected(locale, p.field);
            failed.push(p);
            continue;
          }

          // The echo decides — `userErrors: []` is not a save (CLAUDE.md).
          // This is the LAST tier: there is no narrower re-send left, so a
          // response that carries NO echo ("we do not know") counts here as
          // NOT saved, unlike in the two tiers above where it only triggers
          // the next one. A false alarm costs a re-run of a write that is
          // idempotent; the other direction is the invisible divergence the
          // invariant exists for — the same call the video-schema writer
          // makes when a throttled `data: null` arrives with empty
          // `userErrors`. A real network blip does not land here: it throws
          // or carries `data.errors`, both already failures above.
          const echo = readTranslationEcho(data);
          if (!echoConfirms(echo, locale, p.translationKey)) {
            loggers.translation('error',
              echo.known
                ? `Shopify accepted ${p.field} for ${locale} but did not echo it back — NOT saved`
                : `Shopify answered the ${p.field} write for ${locale} without an echo — treating as NOT saved`,
              { resourceId, translationKey: p.translationKey, echoKnown: echo.known });
            recordRejected(locale, p.field);
            failed.push(p);
            continue;
          }
          saved.push(asStored(p, echo));
        } catch (fieldError) {
          loggers.translation('error', `Failed to save ${p.field} for ${locale}`, { error: fieldError instanceof Error ? fieldError.message : String(fieldError) });
          recordRejected(locale, p.field);
          failed.push(p);
        }
      }
      return { saved, failed };
    };

    // Tier 2 fallback: save per-locale batch with smart error handling
    const savePerLocaleBatch = async (
      locale: string,
      prepared: PreparedTranslation[]
    ): Promise<{ saved: PreparedTranslation[]; failed: PreparedTranslation[] }> => {
      if (prepared.length === 0) return { saved: [], failed: [] };

      const translationsInput = prepared.map(p => ({
        key: p.translationKey,
        value: p.value,
        locale,
        translatableContentDigest: p.digest,
      }));

      loggers.translation('debug', `Per-locale batch saving ${prepared.length} fields for ${locale}`, {
        fields: prepared.map(p => `${p.field}->${p.translationKey}`),
      });

      try {
        const response = await this.admin.graphql(TRANSLATE_CONTENT, {
          variables: { resourceId, translations: translationsInput }
        });
        const data = await response.json();

        // Top-level errors (schema/network) — can't identify individual failures
        if (data.errors?.length > 0) {
          loggers.translation('error', `Per-locale batch errors for ${locale}, falling back to individual`, { errors: data.errors });
          return await saveFieldsIndividually(locale, prepared);
        }

        const userErrors = data.data?.translationsRegister?.userErrors || [];
        const echo = readTranslationEcho(data);

        // "We do not know" is not "nothing was stored": a throttled or
        // truncated body carries no echo at all, and reading that as a refusal
        // would report a whole locale as failed off a response that said
        // nothing. Ask again one entry at a time instead — the re-send is
        // idempotent and the individual tier can attribute an answer to ONE
        // field. Same treatment as a top-level GraphQL error above.
        if (!echo.known) {
          loggers.translation('warn', `Per-locale batch for ${locale} answered without an echo, falling back to individual`, {
            fields: prepared.map(p => p.field), errors: userErrors,
          });
          return await saveFieldsIndividually(locale, prepared);
        }

        // Past here the echo IS the answer, and it is the only one: an entry
        // Shopify refused is an entry it did not echo, so the userErrors
        // index-parsing this used to do would only be a second, more fragile
        // opinion about the same question. The errors are still logged.
        const echoed = prepared.filter(p => echoConfirms(echo, locale, p.translationKey));
        const unechoed = prepared.filter(p => !echoConfirms(echo, locale, p.translationKey));

        if (unechoed.length === 0) {
          if (userErrors.length > 0) {
            loggers.translation('warn', `Per-locale batch for ${locale} reported userErrors yet echoed every key back — trusting the echo`, { errors: userErrors });
          }
          loggers.translation('debug', `Per-locale batch Shopify save confirmed for ${locale} (${prepared.length} fields echoed)`);
          return { saved: prepared.map(p => asStored(p, echo)), failed: [] };
        }

        // Only the un-echoed entries are re-sent — an entry Shopify already
        // stored needs no second write. Whatever the individual tier then
        // confirms is SAVED, not failed: it is that tier, and only that tier,
        // that records a rejection for the ones it cannot get through.
        loggers.translation('warn', `Per-locale batch for ${locale}: ${echoed.length} echoed, ${unechoed.length} not — retrying those individually`, {
          unechoedFields: unechoed.map(p => p.field), errors: userErrors,
        });
        const retried = await saveFieldsIndividually(locale, unechoed);
        return { saved: [...echoed.map(p => asStored(p, echo)), ...retried.saved], failed: retried.failed };
      } catch (err) {
        loggers.translation('error', `Per-locale batch error for ${locale}, falling back to individual`, {
          error: err instanceof Error ? err.message : String(err),
        });
        return await saveFieldsIndividually(locale, prepared);
      }
    };

    // Helper: persist saved translations to DB in a single transaction (with 1 retry).
    // "Saved" here means ECHOED — a mirror row for a translation Shopify never
    // stored is the divergence the invariant calls "saving does nothing": the
    // editor would keep showing the merchant a value the storefront does not
    // serve, and no sync would ever correct it downwards.
    const persistToDb = async (saved: PreparedTranslation[]): Promise<void> => {
      if (saved.length === 0) return;

      const runDbTransaction = async () => {
        // @ts-expect-error Prisma interactive transaction types
        await db.$transaction(async (tx: PrismaClient) => {
          for (const p of saved) {
            // `confirmedValue ?? value` — the mirror holds what Shopify said
            // it stored, and falls back to what was sent only where the echo
            // carried no value to hold.
            const value = p.confirmedValue ?? p.value;
            await tx.contentTranslation.upsert({
              where: { shop_resourceId_key_locale_marketId: { shop, resourceId, key: p.translationKey, locale: p.locale, marketId: "" } },
              update: { value, digest: p.digest, resourceType },
              create: { shop, resourceId, resourceType, key: p.translationKey, value, locale: p.locale, digest: p.digest },
            });
          }
        });
      };

      try {
        await runDbTransaction();
      } catch (dbError) {
        loggers.translation('error', `DB transaction failed after Shopify save (${saved.length} items)`, {
          resourceId, error: dbError instanceof Error ? dbError.message : String(dbError),
        });
        try {
          await runDbTransaction();
          loggers.translation('info', `DB transaction succeeded on retry`, { resourceId });
        } catch (retryError) {
          loggers.translation('error', `DB transaction failed on retry — Shopify/DB inconsistent. Next sync will reconcile.`, {
            resourceId, error: retryError instanceof Error ? retryError.message : String(retryError),
          });
        }
      }
    };

    // Collect all prepared translations across all locales (no Shopify calls yet)
    const allPrepared: PreparedTranslation[] = [];

    // === Grouped-field cache lookup for productType (consistent shop-wide categories) ===
    // Done BEFORE the AI batch so we know which locales already have a cached value.
    let groupedCacheHits: Map<string, string> = new Map();
    const sourceProductType = shortFields['productType'];
    const isProductResource = resourceType === 'Product';
    if (sourceProductType && isProductResource) {
      try {
        const { GroupedFieldTranslationService } = await import('./grouped-field-translation.service');
        const groupedService = new GroupedFieldTranslationService(db);
        const lookup = await groupedService.lookup({
          shop,
          fieldKey: 'productType',
          sourceLocale,
          sourceValue: sourceProductType,
          targetLocales,
        });
        groupedCacheHits = new Map(Object.entries(lookup.hits));
        if (groupedCacheHits.size > 0) {
          loggers.translation('info', `Grouped-field cache hits for productType in ${groupedCacheHits.size} locales`, { hits: Array.from(groupedCacheHits.keys()) });
        }
      } catch (cacheErr) {
        loggers.translation('error', 'Grouped-field cache lookup failed', { error: cacheErr instanceof Error ? cacheErr.message : String(cacheErr) });
      }
    }

    // === STEP 1: Batch translate short fields (1 AI request for all locales) ===
    if (hasShortFields && translationService.translateShortFieldsBatch) {
      try {
        loggers.translation('debug', `Batch translating short fields to ${targetLocales.length} locales`, { shortFields: Object.keys(shortFields) });

        const batchResult = await translationService.translateShortFieldsBatch(
          shortFields,
          sourceLocale,
          targetLocales,
          contentType || 'product',
          customInstructions,
          keywordTranslationDirectiveMulti(Array.from(keywordsByLocale.values())) || undefined,
        );

        // Track new productType translations to persist after the loop.
        const newProductTypeEntries: Record<string, string> = {};

        for (const locale of targetLocales) {
          const localeTranslations = batchResult[locale];
          if (!localeTranslations) continue;
          // Override productType with cached value if the shop already has one for this
          // (sourceValue, targetLocale) pair — keeps category labels consistent.
          if (groupedCacheHits.has(locale) && 'productType' in localeTranslations) {
            localeTranslations.productType = groupedCacheHits.get(locale)!;
          } else if (sourceProductType && isProductResource && localeTranslations.productType) {
            // Newly translated productType for an uncached locale → schedule persist.
            newProductTypeEntries[locale] = String(localeTranslations.productType);
          }
          const prepared = await collectLocaleTranslations(locale, localeTranslations);
          allPrepared.push(...prepared);
        }

        // Persist new productType translations for future reuse.
        if (Object.keys(newProductTypeEntries).length > 0 && sourceProductType) {
          try {
            const { GroupedFieldTranslationService } = await import('./grouped-field-translation.service');
            const groupedService = new GroupedFieldTranslationService(db);
            await groupedService.upsertMany({
              shop,
              fieldKey: 'productType',
              sourceLocale,
              sourceValue: sourceProductType,
              entries: newProductTypeEntries,
              source: 'ai',
            });
          } catch (persistErr) {
            loggers.translation('error', 'Failed to persist grouped-field productType translations', { error: persistErr instanceof Error ? persistErr.message : String(persistErr) });
          }
        }

        loggers.translation('debug', 'Batch short fields completed');
      } catch (batchError: unknown) {
        // Invalid API key: the sequential fallback would fail for every locale
        // too — surface it so the caller reports failure instead of success.
        if (isProviderKeyRejection(batchError) || isManagedRefusal(batchError)) throw batchError;
        loggers.translation('error', 'Batch short fields failed', { error: batchError instanceof Error ? batchError.message : String(batchError) });
        loggers.translation('warn', 'Falling back to sequential for short fields...');
        for (const locale of targetLocales) {
          try {
            const localeTranslations = await translationService.translateProduct(shortFields, [locale], contentType, customInstructions, keywordDirectiveFor(locale));
            const translatedFields = localeTranslations[locale];
            if (translatedFields) {
              const prepared = await collectLocaleTranslations(locale, translatedFields);
              allPrepared.push(...prepared);
            }
          } catch (localeError: unknown) {
            // Invalid key: abort — every remaining locale would fail identically.
            if (isProviderKeyRejection(localeError) || isManagedRefusal(localeError)) throw localeError;
            loggers.translation('error', `Fallback failed for ${locale}`, { error: localeError instanceof Error ? localeError.message : String(localeError) });
            if (!failedLocales.includes(locale)) failedLocales.push(locale);
          }
        }
      }
    }

    // === STEP 2: Long fields — ONE batched AI request for every locale ======
    //
    // This used to be a flat `for (const locale of targetLocales)` loop, i.e.
    // one AI request per language while the short fields right above it were
    // already answered for every language in a single call: a four-language
    // shop paid one request for title/seoTitle/handle and then four more for
    // the description. The batching helper is the same one the bulk editor's
    // long columns and the single-field "translate to all locales" path have
    // used for a while (`translateFieldsToLocalesChunked`), and it is a
    // CHUNKING wrapper, not a naive join: it sends one request while the
    // estimated OUTPUT fits `TRANSLATION_BATCH.CHUNK_THRESHOLD_CHARS` and only
    // then splits — by locale first, then by field, and per locale for a single
    // field too large on its own. That threshold is derived from the providers'
    // `max_tokens: 8192`, so a 20 000-character article body genuinely cannot
    // be translated into four languages in one response: the answer would be
    // truncated, and the assertion inside the helper would reject the whole
    // call. Splitting is therefore the floor, not a missed optimisation.
    //
    // Why not fold the short fields in as well and have exactly ONE request:
    // the two prompts are not interchangeable. The short one states the URL-slug
    // rules, carries the SEO length caps and sanitises with
    // `allowNewlines: false`; the long one preserves HTML and imposes no length
    // cap. Merging them would have to drop one set of rules, and it would tie
    // the SEO-critical fields to the fate of a body big enough to fail — one
    // truncated response would then cost the title, the SEO title and the
    // handle too, which today succeed independently.
    //
    // The per-locale loop stays as the FALLBACK, for a translationService that
    // does not offer the batched method (the unit tests' fakes) and for a batch
    // that failed outright.
    if (hasLongFields) {
      let batched: Record<string, Record<string, string>> | null = null;
      if (translationService.translateFieldsToLocalesChunked) {
        try {
          loggers.translation('debug', `Batch translating long fields to ${targetLocales.length} locales`, { longFields: Object.keys(longFields) });
          batched = await translationService.translateFieldsToLocalesChunked(
            longFields,
            sourceLocale,
            targetLocales,
            {
              preserveHtml: true,
              contextLabel: contentType || 'product',
              // The per-locale path below passes both, so the batch has to as
              // well: without them the merchant's translate instructions, the
              // seo_optimized length caps and keyword-aware translation would
              // apply only when the batch FAILED.
              customInstructions,
              // Built per CHUNK, because the helper may split by locale — the
              // clause must name the languages that chunk really translates.
              keywordDirectiveFor: (locales) =>
                keywordTranslationDirectiveMulti(
                  locales
                    .map((locale) => keywordsByLocale.get(locale))
                    .filter((entry): entry is LocaleKeywords => !!entry),
                ) || undefined,
            },
          );
        } catch (batchError: unknown) {
          // Invalid API key: the per-locale fallback would fail identically —
          // surface it instead of degrading to a doomed second pass.
          if (isProviderKeyRejection(batchError) || isManagedRefusal(batchError)) throw batchError;
          loggers.translation('error', 'Batch long fields failed, falling back to per-locale', {
            error: batchError instanceof Error ? batchError.message : String(batchError),
          });
        }
      }

      for (const locale of targetLocales) {
        try {
          // A locale the batch answered in full costs no further request. One it
          // answered only PARTLY is a partial failure of exactly that chunk, so
          // the MISSING FIELDS are asked for on their own — the cells the batch
          // did deliver are kept, because re-asking for them would pay for
          // tokens twice and lose them outright if the retry throws. (One chunk
          // failing must likewise not cost the languages it never carried.)
          const fromBatch = batched?.[locale];
          const answered = (key: string): boolean =>
            typeof fromBatch?.[key] === 'string' && fromBatch[key].trim() !== '';
          const missingKeys = Object.keys(longFields).filter((key) => !answered(key));
          let translatedFields: Record<string, string> | undefined;
          if (missingKeys.length === 0) {
            translatedFields = fromBatch;
          } else {
            const retryFields: Record<string, string> = {};
            for (const key of missingKeys) retryFields[key] = longFields[key];
            if (batched) {
              loggers.translation('warn', `Long-field batch incomplete for ${locale} — retrying those fields alone`, {
                missing: missingKeys,
              });
            }
            loggers.translation('debug', `Translating long fields to ${locale}`, { longFields: missingKeys });
            // The retry has its OWN catch, and that is the whole point of the
            // merge above: a 429 on it must cost only the fields it was asked
            // for, never the ones the batch already delivered for this locale.
            // An auth error is the one thing that still travels out — every
            // remaining locale would fail identically.
            let retried: Record<string, string> | undefined;
            try {
              const localeTranslations = await translationService.translateProduct(retryFields, [locale], contentType, customInstructions, keywordDirectiveFor(locale));
              retried = localeTranslations[locale];
            } catch (retryError: unknown) {
              if (isProviderKeyRejection(retryError) || isManagedRefusal(retryError)) throw retryError;
              loggers.translation('error', `Long-field retry failed for ${locale} — keeping what the batch delivered`, {
                fields: missingKeys,
                error: retryError instanceof Error ? retryError.message : String(retryError),
              });
            }
            // Iterated over the fields that were ASKED for, never over the
            // answer's own keys: `assertNestedComplete` checks only that the
            // requested ones are there, so a model-invented extra key would
            // reach `longFields[key].trim()` as undefined and throw a TypeError
            // — caught per locale, costing every field the batch had translated
            // for it.
            for (const key of missingKeys) {
              const out = String(retried?.[key] ?? '').trim();
              const src = longFields[key].trim();
              // `translateProduct` has no source-echo guard, while the reason a
              // cell is missing here is often that the batch DROPPED it for
              // coming back as the source verbatim. Taking such a value now
              // would persist untranslated text as a translation — worse than
              // an empty cell. Judged exactly as the batch judges it: only a
              // LONG echo, because a short value is legitimately identical
              // across languages.
              //
              // Compared on COLLAPSED WHITESPACE, which is the difference
              // between a guard and a comment claiming there is one:
              // `translateFields` sanitizes with `allowNewlines: false` for
              // every key but `description`, so a `body`/`summary`/
              // `metaDescription` echo comes back as the source with its
              // newlines turned into spaces — byte-different at identical
              // length, which a `===` on the raw strings never catches. That is
              // every multi-line body on this path.
              const echoed =
                !!out &&
                collapseWhitespace(out) === collapseWhitespace(src) &&
                src.length >= TRANSLATION_BATCH.ECHO_FAILURE_MIN_CHARS;
              if (echoed) {
                loggers.translation('warn', `Dropped an echoed (untranslated) retry cell for ${locale}`, { field: key });
                if (retried) delete retried[key];
              }
              // Every field this pass could not deliver is REPORTED — dropped
              // as an echo, or never answered at all. Without it a locale whose
              // OTHER fields saved reads as a clean success with one field
              // silently never translated (`collectLocaleTranslations` only
              // reports the keys it is handed, and a missing one is not among
              // them).
              if (echoed || !out) recordRejected(locale, key);
            }
            translatedFields = { ...(fromBatch ?? {}), ...(retried ?? {}) };
            // Nothing survived either pass — the locale has no translation, and
            // the branch below has to see that rather than an empty object.
            if (Object.keys(translatedFields).length === 0) translatedFields = undefined;
          }

          if (translatedFields) {
            const prepared = await collectLocaleTranslations(locale, translatedFields);
            allPrepared.push(...prepared);
          } else {
            // AI returned no translations for this locale without throwing — treat as failure
            loggers.translation('error', `AI returned no long-field translations for ${locale} (no exception thrown)`);
            if (!failedLocales.includes(locale)) failedLocales.push(locale);
          }
        } catch (localeError: unknown) {
          // Invalid key: abort — every remaining locale would fail identically.
          if (isProviderKeyRejection(localeError) || isManagedRefusal(localeError)) throw localeError;
          loggers.translation('error', `Failed to translate long fields to ${locale}`, { error: localeError instanceof Error ? localeError.message : String(localeError) });
          if (!failedLocales.includes(locale)) failedLocales.push(locale);
        }
      }
    }

    // === STEP 3: Save all translations to Shopify (3-tier: mega-batch → per-locale → individual) ===
    // `allSaved` lives OUTSIDE the block: a locale where nothing was saved is
    // decided below, and "nothing was prepared at all" (every field rejected
    // before a single Shopify call) is one of the ways that happens.
    //
    // All three tiers decide "saved" from the ECHO, never from `userErrors`
    // alone (CLAUDE.md): `translationsRegister` answers with the translations
    // it stored, and an accepted call that stored nothing echoes nothing. Only
    // echoed entries reach `allSaved`, and therefore `allTranslations` and the
    // DB mirror; an un-echoed one goes to `rejectedFields`, and a locale that
    // ends with nothing echoed to `failedLocales` further down.
    const allSaved: PreparedTranslation[] = [];
    if (allPrepared.length > 0) {
      const MAX_TRANSLATIONS_PER_CALL = 200;

      // Tier 1: Mega-batch — all locales × fields in as few calls as possible
      const chunks = chunkArray(allPrepared, MAX_TRANSLATIONS_PER_CALL);
      let megaBatchFailed = false;

      loggers.translation('debug', `Saving ${allPrepared.length} translations via mega-batch (${chunks.length} chunk(s))`);

      for (const chunk of chunks) {
        try {
          const translationsInput = chunk.map(p => ({
            key: p.translationKey,
            value: p.value,
            locale: p.locale,
            translatableContentDigest: p.digest,
          }));

          const response = await this.admin.graphql(TRANSLATE_CONTENT, {
            variables: { resourceId, translations: translationsInput }
          });
          const data = await response.json();

          if (data.errors?.length > 0 || data.data?.translationsRegister?.userErrors?.length > 0) {
            loggers.translation('warn', 'Mega-batch chunk failed, falling back to per-locale batches', {
              errors: data.errors || data.data?.translationsRegister?.userErrors,
            });
            megaBatchFailed = true;
            break;
          }

          // The echo is the proof (CLAUDE.md), and here it is judged per
          // CHUNK: a chunk counts only when EVERY entry of it came back.
          // Anything less — a partial echo, an empty one, or no echo at all —
          // drops the whole chunk into the per-locale re-send, which is
          // idempotent and can attribute an answer to one field instead of to
          // 200 of them. Nothing is RECORDED as refused here on purpose; see
          // the note at the clear below.
          const echo = readTranslationEcho(data);
          const unechoed = chunk.filter(p => !echoConfirms(echo, p.locale, p.translationKey));
          if (!echo.known || unechoed.length > 0) {
            loggers.translation('warn',
              echo.known
                ? 'Mega-batch chunk was accepted but not fully echoed back, falling back to per-locale batches'
                : 'Mega-batch chunk answered without an echo, falling back to per-locale batches',
              { sent: chunk.length, echoed: chunk.length - unechoed.length, echoKnown: echo.known });
            megaBatchFailed = true;
            break;
          }

          allSaved.push(...chunk.map(p => asStored(p, echo)));
        } catch (err) {
          loggers.translation('warn', 'Mega-batch chunk threw, falling back to per-locale batches', {
            error: err instanceof Error ? err.message : String(err),
          });
          megaBatchFailed = true;
          break;
        }
      }

      if (megaBatchFailed) {
        // Tier 2+3: Per-locale batches with smart fallback to individual saves
        allSaved.length = 0; // Clear partial mega-batch results (idempotent re-send is safe)
        // Nothing has been recorded as REFUSED at this point, and that is on
        // purpose: the mega-batch reports one failure for a whole chunk and
        // then re-sends every entry of it per locale, so a failure list
        // collected here would name fields the re-send goes on to save. That
        // now covers the echo too: an entry this chunk did not echo back is
        // exactly such a field — un-echoed here, saved and confirmed by the
        // per-locale call two lines down. Only the per-locale/individual tiers
        // below record, and `allSaved` is cleared for the same reason (an
        // echoed entry of an aborted chunk is re-sent rather than trusted, so
        // one list cannot mix confirmations from two different calls).

        const byLocale = new Map<string, PreparedTranslation[]>();
        for (const p of allPrepared) {
          if (!byLocale.has(p.locale)) byLocale.set(p.locale, []);
          byLocale.get(p.locale)!.push(p);
        }

        for (const [locale, localePrepared] of byLocale) {
          const result = await savePerLocaleBatch(locale, localePrepared);
          allSaved.push(...result.saved);
          // A field SHOPIFY refused is a field the merchant has to hear about.
          // Every exit of `savePerLocaleBatch` already routes its failures
          // through `saveFieldsIndividually`, which records them — this loop
          // re-records from the returned list so the report does not depend on
          // that internal detail. `recordRejected` dedupes.
          for (const p of result.failed) recordRejected(locale, p.field);
        }
      }

      // Populate allTranslations from saved — with the value Shopify STORED
      // where it echoed one. The editor renders what this map carries, so a
      // handle Shopify normalised now appears in the field as Shopify spells
      // it rather than as the AI wrote it. That is the value the storefront
      // serves, and the alternative is a field disagreeing with both the DB
      // row beside it and the live URL.
      for (const p of allSaved) {
        if (!allTranslations[p.locale]) allTranslations[p.locale] = {};
        allTranslations[p.locale][p.field] = p.confirmedValue ?? p.value;
      }

      // Persist all saved translations to DB in one transaction
      await persistToDb(allSaved);

      loggers.translation('debug', `Shopify+DB save complete: ${allSaved.length}/${allPrepared.length} translations saved`);
    }

    // === A locale where NOTHING was saved is a FAILED locale ===
    // Until this existed, `failedLocales` was pushed to from the AI stages
    // alone: the save stage discarded its failures, so a run where the AI
    // succeeded and SHOPIFY refused every write (a stale digest, userErrors —
    // the case the echo invariant exists for) was written
    // `status: "completed"` with `failedLocales: []`, and the merchant was
    // told it had worked.
    //
    // DELIBERATE CONSEQUENCE, approved by the owner: the call sites in
    // translation.action.ts read `failedLocales.length > 0` as
    // `completed_with_errors`, so those runs now report a PARTIAL FAILURE
    // where they used to report a clean success. Nothing about what is written
    // to Shopify or to the DB changes — only what the run reports about itself.
    // `nothingTranslatable` joins the two: a run whose every field fell out of
    // the map saved nothing in every locale, which is what it reported before
    // the filter above existed (the fields reached the AI, were translated, and
    // were refused by `prepareField`). Reporting it as a plain success is the
    // one answer that would be new — and wrong.
    if (hasShortFields || hasLongFields || nothingTranslatable) {
      const savedPerLocale = new Map<string, number>();
      for (const p of allSaved) savedPerLocale.set(p.locale, (savedPerLocale.get(p.locale) ?? 0) + 1);
      const preparedPerLocale = new Map<string, number>();
      for (const p of allPrepared) preparedPerLocale.set(p.locale, (preparedPerLocale.get(p.locale) ?? 0) + 1);

      for (const locale of targetLocales) {
        if ((savedPerLocale.get(locale) ?? 0) > 0) continue;
        // A locale whose only field was DELIBERATELY skipped (a handle equal
        // to the primary one) saved nothing and failed at nothing. The skip is
        // reported on its own and must not read as a failure — the same rule
        // the task summariser follows when it renders `skippedFields` as a
        // warning rather than as a failure line.
        const onlySkipped =
          (preparedPerLocale.get(locale) ?? 0) === 0 &&
          (rejectedFields[locale]?.length ?? 0) === 0 &&
          (skippedFields[locale]?.length ?? 0) > 0;
        if (onlySkipped) continue;
        // Matches the AI stages' own guard — a locale that already failed
        // there must not be counted twice.
        if (!failedLocales.includes(locale)) failedLocales.push(locale);
      }
    }

    // Prevent webhook-triggered syncs from overwriting these fresh translations
    markTranslationSaved(resourceId);

    if (failedLocales.length > 0) {
      loggers.translation('warn', `translateAllContent completed with failures`, { failedLocales, successLocales: targetLocales.filter(l => !failedLocales.includes(l)) });
    }
    loggers.translation('info', 'translateAllContent FINAL', { locales: Object.keys(allTranslations), failedLocales, rejectedFields, skippedFields });
    return { translations: allTranslations, failedLocales, rejectedFields, skippedFields };
  }
}
