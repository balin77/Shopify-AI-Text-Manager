/**
 * An alt text of a PRODUCT IMAGE that changed outside this app - the Shopify
 * admin, a script, another app, an import.
 *
 * Alt texts sit outside every webhook and sweep this app has, so for a long
 * time the app's own save was the only moment anything knew: an alt rewritten by
 * a script left every translation of the old text live on the storefront, and
 * the languages nobody had translated empty for good. The `products/update`
 * webhook DOES fire for a product's media (the app's own alt writes already
 * rely on it), and the sync that answers it already reads each image's alt
 * translations - so `translatableContent` and `outdated` ride on that read at no
 * extra call (product-sync.service.ts), and the digest of the alt SOURCE can be
 * compared with a stored baseline the same way a title's is
 * (media-alt-baseline.server.ts, stale-translation-sync.server.ts "THE SECOND
 * ENTRANCE").
 *
 * The rules are the content surfaces' rules, applied to one row per MediaImage:
 *
 *  - **Rule one: no stored digest, no evidence.** An image with no baseline row
 *    only gets one (create-only); nothing is translated. The first look after a
 *    deploy is therefore harmless, however many images changed before it.
 *  - **Only a CHANGE EVENT acts** (`reconcileTranslations: true` at the caller).
 *    A full sync only seeds.
 *  - **Moved digest**: every foreign language that holds NOTHING is filled
 *    (Shopify is asked again before any money is spent, and again right before
 *    each register - a script that writes its own translations after the alt
 *    must not be translated twice). An EXISTING translation is REFRESHED on the
 *    digest move alone (owner decision 2026-11-30 after cp-testbericht 3.1:
 *    Shopify never flags an image alt `outdated`): its value is held at
 *    detection and re-read right before the write, and a translation changed
 *    meanwhile or a source that moved again is not written (`digestProof`).
 *    A stand-down because of a lock or window plans ONE delayed re-check of the
 *    product (external-recheck.server.ts). The AI run NEVER deletes (`neverPurge` on its repair
 *    target): not for an AI failure and not for a re-check that could not
 *    answer - what it could not deliver goes on the retry list, and a refresh
 *    that failed stays undone (the retry only fills empty languages). The only
 *    deletion near the AI run is the MARKET override purge, limited to overrides
 *    Shopify reports outdated, in the languages this run treated. A text
 *    CLEARED outside is a separate, removal-only run (see below).
 *  - **One run per product**, not per image: one AI request per language batch
 *    and one Task row, with a private run key and each image's own key watched
 *    per entry (`altRepairLocks`), so a save of another image never aborts it.
 *  - **The brake** is the second entrance's, in the same order: today's limit is
 *    read first, managed AI is asked, Shopify is asked whether the languages are
 *    empty, the baseline row is CLAIMED with a compare-and-swap (one admin save
 *    fires several webhooks; the loser drops its work), and only then does the
 *    product spend ONE unit of the merchant's daily limit. A refusal leaves the
 *    baseline where it was (the move stays provable) and puts the fills on the
 *    retry list.
 *  - **Own saves are never proven twice.** Every in-app alt write records its
 *    new digest in the baseline (`reconcileAfterPrimarySave`,
 *    `repairChangedProductAlts`); on top of that this entrance stands down for
 *    an image whose repair lock, the product's alt shield or its recent-edit
 *    stamp says a save of ours is in flight - WITHOUT touching its baseline, so
 *    the move is still provable at the next event.
 *
 * MEASURED 2026-11-30 (CP_MESSBERICHT_2026-11-30.md, B2): `fileUpdate` (3/3)
 * AND `productUpdateMedia` (3/3) fire `products/update` for the product that
 * shows the file, 2.7-4.0 s after the write, so this entrance sees an alt
 * edited with either write. The nightly sweep over MEDIA_IMAGE
 * (translation-drift-media-sweep.server.ts, which hands over to this very
 * function) still covers what no webhook reaches (a library file with no
 * product, a missed delivery). Probe: Settings -> Probes -> Translation
 * (`kind=altTiming`), re-measurable in one click.
 *
 * MEASURED 2026-11-30 (B3 / "leerer Wert"): `translatableContent` of an image
 * WITHOUT an alt is NOT empty - it lists `{ key: "alt", value: "", digest:
 * sha256("") }`, so a text cleared outside is DISTINGUISHABLE from an unread
 * node (no entry at all). Owner decision 2026-11-30: with a stored baseline, an
 * empty value and a different digest, the translations are REMOVED under the
 * same permission as the same clearing saved in the app (auto-translate on, or
 * the unreconciled deletion answer; never otherwise) - a removal-only run, no
 * AI, no limit unit, claim first and handed back when the removal is not
 * confirmed (cleared-text-removal.server.ts). Market overrides go only where
 * this sync read them with a text in a market whose read succeeded; an override
 * in a language with no global translation stays (KNOWN_ISSUES). An empty text
 * is never handed to the AI.
 *
 * Never throws: the sync that calls it has already written its cache.
 */

import { logger } from "../../utils/logger.server";
import { ShopifyApiGateway } from "../shopify-api-gateway.service";
import type { ShopifyGraphQLClient } from "../sync-types";
import { isTranslationRecentlySaved, markTranslationSaved } from "../../utils/translation-save-lock.server";
import {
  claimBaselineDigests,
  isMediaImageGid,
  loadMediaAltBaselines,
  MEDIA_ALT_KEY,
  rollbackBaselineClaim,
  seedMediaAltBaselines,
} from "./media-alt-baseline.server";
import {
  altRepairLocks,
  altTextLockId,
  altTextSyncShieldId,
  marketLayerLockId,
  mediaAltLockId,
} from "./translation-locks.shared";
import { classifyStaleTranslation, digestProofRefreshOwed, type StaleTranslation } from "./stale-translations.shared";
import type { TranslationMirror } from "./stale-translation-sync.server";
import { libraryAltRepairShape } from "./library-alt-repair.server";
import { clearedEntry, clearedRemovalPolicy, isClearedSource, mayRemoveClearedText } from "./cleared-text-removal.server";
import { enqueueTranslationRetry } from "./translation-retry.server";
import { marketOverrideKey } from "./market-layer-purge.server";
import { RECHECK_DEFAULT_DELAY_MS, scheduleExternalRecheck } from "./external-recheck.server";

/** The product sync keeps an alt the app wrote itself for this long
 *  (`PRESERVE_WINDOW_MS` there); the same window is "our own save". */
const OWN_ALT_WINDOW_MS = 5 * 60 * 1000;

export interface ExternalAltParams {
  client: ShopifyGraphQLClient;
  shop: string;
  productId: string;
  productTitle: string;
  /** mediaId -> the alt SOURCE as this sync read it. Only media Shopify returned a node for. */
  content: ReadonlyMap<string, { value: string; digest: string | null }>;
  /** Every alt translation row the sync fetched (all layers). */
  translations: ReadonlyArray<{
    mediaId: string;
    locale: string;
    altText: string;
    marketId: string;
    outdated?: boolean;
  }>;
  /** Every non-primary shop locale, published or not (a language being prepared is translated too). */
  foreignLocales: readonly string[];
  /** Markets whose alt read failed: their override rows prove nothing. */
  failedMarketIds?: readonly string[];
  /** Locales whose GLOBAL read failed: nobody saw them, so they are not "empty". */
  unreadLocales: readonly string[];
  primaryLocale: string;
  /**
   * The medium is a media-LIBRARY file (no `ProductImage` row; the nightly
   * MEDIA_IMAGE sweep decided it with `isLibraryOnlyMedia`), not a product
   * image. Exactly ONE medium per call, and `productId` / `productTitle` are
   * then the medium's own GID / file name: the unit of the daily limit, the
   * Task row's title and the claim keys. The repair target is the library
   * repair's (`libraryAltRepairShape`: resource type MediaImage, the
   * `ContentTranslation` mirror, the file's own GID as its lock), and a product
   * lock or shield never applies - there is no product. Everything else - rule
   * one, the brake, the claim, `neverPurge`, `onUndelivered` - is the same code.
   */
  library?: boolean;
}

export interface ExternalAltResult {
  /** Media whose digest moved and was proven. */
  moved: number;
  /** Detached runs started (one per medium). */
  started: number;
  taskIds: string[];
  /** The managed AI refused (budget, consent, kill switch): shop-wide, the caller's other units would be refused too. */
  managedStandDown?: boolean;
  /** The merchant's daily limit refused the unit (nothing was started, the fills are on the retry list). */
  limitRefused?: boolean;
}

const NONE: ExternalAltResult = { moved: 0, started: 0, taskIds: [] };

export async function reconcileExternalAltChanges(params: ExternalAltParams): Promise<ExternalAltResult> {
  try {
    return await run(params);
  } catch (error: unknown) {
    logger.warn("[ExternalAlt] Reconciliation failed - nothing changed", {
      context: "ExternalAlt",
      shop: params.shop,
      productId: params.productId,
      error: error instanceof Error ? error.message : String(error),
    });
    return NONE;
  }
}

async function run(params: ExternalAltParams): Promise<ExternalAltResult> {
  const { shop, productId, foreignLocales } = params;
  const lib = params.library === true;
  if (params.content.size === 0) return NONE;
  if (lib && params.content.size !== 1) return NONE;

  // A save of OURS is in flight for the whole product: stand down without
  // touching any baseline (that save writes its own digests). A library file
  // has no product: its own GID is the only key (`standDown` below).
  if (
    !lib &&
    (isTranslationRecentlySaved(altTextLockId(productId)) || isTranslationRecentlySaved(altTextSyncShieldId(productId)))
  ) {
    // Stood down WITHOUT touching a baseline: a real outside edit inside this
    // window would never be proven (no further event comes), so the product is
    // looked at once more after the window (external-recheck.server.ts).
    scheduleExternalRecheck({ shop, kind: "product", id: productId });
    return NONE;
  }

  const { db } = await import("../../db.server");

  // Media the app wrote itself a moment ago (the cache stamps `altTextModifiedAt`
  // and the sync preserves such a row for five minutes) and media with a repair
  // lock on them: not ours to prove, and their baseline is not ours to write.
  let recentlyOwn = new Set<string>();
  /** Per medium: when the 5-minute own-write window ends (for the re-check delay). */
  const ownUntil = new Map<string, number>();
  if (!lib) try {
    const rows = (await db.productImage.findMany({
      where: { productId, mediaId: { in: [...params.content.keys()] } },
      select: { mediaId: true, altTextModifiedAt: true },
    })) as Array<{ mediaId: string | null; altTextModifiedAt: Date | null }>;
    const cutoff = Date.now() - OWN_ALT_WINDOW_MS;
    const own = rows.filter((row) => row.mediaId && row.altTextModifiedAt && row.altTextModifiedAt.getTime() > cutoff);
    recentlyOwn = new Set(own.map((row) => row.mediaId as string));
    for (const row of own) {
      ownUntil.set(row.mediaId as string, Math.max(ownUntil.get(row.mediaId as string) ?? 0, (row.altTextModifiedAt as Date).getTime() + OWN_ALT_WINDOW_MS));
    }
  } catch {
    // Cannot tell which alts are ours: act on NOTHING rather than guess.
    return NONE;
  }
  const standDown = (mediaId: string) =>
    recentlyOwn.has(mediaId) ||
    (!lib && isTranslationRecentlySaved(mediaAltLockId(productId, mediaId))) ||
    isTranslationRecentlySaved(mediaId) ||
    isTranslationRecentlySaved(marketLayerLockId(mediaId));

  const candidates: Array<{ mediaId: string; value: string; digest: string }> = [];
  // MEASURED 2026-11-30: a text cleared outside is listed with `value: ""` and
  // the digest of the empty string - provable against a stored baseline (see
  // cleared-text-removal.server.ts). Never a candidate for the AI, never seeded.
  const emptied: Array<{ mediaId: string; digest: string }> = [];
  let recheckDelay: number | null = null;
  for (const [mediaId, source] of params.content) {
    if (!isMediaImageGid(mediaId)) continue;
    if (standDown(mediaId)) {
      // The window ends after the longest of its marks: the lock windows (the
      // default delay covers them) or the five-minute own-write stamp.
      const until = ownUntil.get(mediaId);
      const wait = until ? Math.max(RECHECK_DEFAULT_DELAY_MS, until - Date.now() + 15_000) : RECHECK_DEFAULT_DELAY_MS;
      recheckDelay = Math.max(recheckDelay ?? 0, wait);
      continue;
    }
    if (isClearedSource(source)) {
      emptied.push({ mediaId, digest: source.digest as string });
      continue;
    }
    if (!source.digest || !source.value.trim()) continue;
    candidates.push({ mediaId, value: source.value, digest: source.digest });
  }
  // A medium stood down: its move (if any) was NOT proven and no further event
  // will come - look at the product again once the window is over. Not for a
  // library file (no product; the nightly MEDIA_IMAGE sweep is its net).
  if (recheckDelay !== null && !lib) {
    scheduleExternalRecheck({ shop, kind: "product", id: productId, delayMs: recheckDelay });
  }
  if (candidates.length === 0 && emptied.length === 0) return NONE;

  const baselines = await loadMediaAltBaselines(shop, [...candidates, ...emptied].map((c) => c.mediaId), db);
  // A failed read: neither act nor write - overwriting an unknown baseline
  // would erase the evidence of a move this look never compared against.
  if (baselines === null) return NONE;
  const known: ReadonlyMap<string, string> = baselines;

  const toSeed = candidates.filter((c) => !baselines.has(c.mediaId));
  const moved = candidates.filter((c) => baselines.has(c.mediaId) && baselines.get(c.mediaId) !== c.digest);
  if (toSeed.length > 0) {
    await seedMediaAltBaselines(shop, toSeed.map((c) => ({ mediaId: c.mediaId, digest: c.digest })), db);
  }
  const clearedMoved = emptied.filter((c) => baselines.has(c.mediaId) && baselines.get(c.mediaId) !== c.digest);
  if (moved.length === 0 && clearedMoved.length === 0) return NONE;

  const { loadTranslationChangePolicy, DEFAULT_POLICY } = await import("./translation-change-policy.server");
  const policy = await loadTranslationChangePolicy(shop);
  // A failed policy read answers DEFAULT_POLICY ("switch off"): advancing the
  // baselines on it would swallow moves the next look could still prove.
  if (policy === DEFAULT_POLICY) return { ...NONE, moved: moved.length + clearedMoved.length };

  /** Record what was SEEN for these media (the move is handed over or owed nothing). */
  const advance = async (list: ReadonlyArray<{ mediaId: string; digest: string }>) => {
    // Compare-and-swap from the digest this look READ, never a blind upsert: a
    // newer digest recorded meanwhile (an in-app save) must survive. A row that
    // vanished is a create-only seed.
    for (const item of list) {
      const previous = baselines.get(item.mediaId);
      if (previous === undefined) await seedMediaAltBaselines(shop, [item], db);
      else if (previous !== item.digest) {
        await claimBaselineDigests(shop, item.mediaId, { [MEDIA_ALT_KEY]: previous }, { [MEDIA_ALT_KEY]: item.digest }, db);
      }
    }
  };

  /** The repair target of this entrance (one definition for the AI run and the removal-only run). */
  const buildTarget = (mirror: TranslationMirror, mediaIds: readonly string[], neverPurge: boolean) => {
    const libShape = lib ? libraryAltRepairShape(mirror as never, params.primaryLocale) : null;
    return {
      client: params.client,
      shop,
      resourceId: productId,
      resourceType: libShape ? libShape.resourceType : "Product",
      contentKind: "product" as const,
      resourceTitle: params.productTitle || productId,
      // A PRIVATE run key plus each image's own key (M1): a later save of ANOTHER
      // image of this product never aborts the run, a later save of one of ITS
      // images supersedes just that image's entries. A library file is its own
      // unit: its GID is the lock, as in the library repair.
      ...(lib
        ? { lockId: productId, alsoMark: [] as string[], entryLockOf: undefined }
        : altRepairLocks(productId, mediaIds)),
      mirror: mirror as never,
      translateAs: libShape
        ? libShape.translateAs
        : { kind: "values" as const, context: "product image alt texts", sourceLocale: params.primaryLocale },
      recheckBeforeWrite: true,
      // The AI run never deletes (a digest move is not the merchant's intent: not
      // for an AI failure, not for a re-check that cannot answer). Only the
      // removal-only run for a PROVEN cleared text may.
      neverPurge,
    };
  };

  /** A text cleared outside: remove its translations where the policy allows it, advance the baseline. */
  async function removeClearedAlts(): Promise<void> {
    const record = async (list: ReadonlyArray<{ mediaId: string; digest: string }>) => {
      for (const item of list) {
        const previous = known.get(item.mediaId);
        if (previous !== undefined && previous !== item.digest) {
          await claimBaselineDigests(shop, item.mediaId, { [MEDIA_ALT_KEY]: previous }, { [MEDIA_ALT_KEY]: item.digest }, db);
        }
      }
    };
    if (!mayRemoveClearedText(policy) || foreignLocales.length === 0) {
      // Nothing may be removed: the translations stay, the baseline records the move -
      // unless a language was not read: that one is not cleaned yet, so a later
      // switch-on must still be able to prove the clearing (same rule on every surface).
      if (!params.unreadLocales.some((locale) => foreignLocales.includes(locale))) await record(clearedMoved);
      return;
    }
    const unread = new Set(params.unreadLocales);
    // (media, locale) pairs that HOLD a translation, in any layer: removal is sent only there.
    const holding = new Map<string, Set<string>>();
    for (const row of params.translations) {
      if (!row.altText?.trim()) continue;
      const set = holding.get(row.mediaId) ?? new Set<string>();
      set.add(row.locale);
      holding.set(row.mediaId, set);
    }
    const held = new Set<string>();
    const entries: StaleTranslation[] = [];
    for (const media of clearedMoved) {
      for (const locale of foreignLocales) {
        // A locale nobody could read loses nothing, and its media keeps its baseline (proven again later).
        if (unread.has(locale)) {
          held.add(media.mediaId);
          continue;
        }
        if (holding.get(media.mediaId)?.has(locale)) {
          entries.push(
            clearedEntry({ resourceId: media.mediaId, resourceType: "MediaImage", key: MEDIA_ALT_KEY, locale, digest: media.digest }),
          );
        }
      }
    }
    const toClaim = clearedMoved.filter((m) => !held.has(m.mediaId));
    const claimedHere = new Map<string, { previous: string; next: string }>();
    for (const media of toClaim) {
      const previous = known.get(media.mediaId)!;
      const result = await claimBaselineDigests(shop, media.mediaId, { [MEDIA_ALT_KEY]: previous }, { [MEDIA_ALT_KEY]: media.digest }, db);
      if (result === "won") claimedHere.set(media.mediaId, { previous, next: media.digest });
      else for (let i = entries.length - 1; i >= 0; i--) if (entries[i].resourceId === media.mediaId) entries.splice(i, 1);
    }
    // A held media (a locale unread) is still cleaned in the locales that WERE read; it just keeps its baseline.
    const mine = entries.filter((e) => claimedHere.has(e.resourceId as string) || held.has(e.resourceId as string));
    if (mine.length === 0) return;
    const giveBack = async (mediaIds: Iterable<string>) => {
      for (const mediaId of mediaIds) {
        const claim = claimedHere.get(mediaId);
        if (claim) {
          await rollbackBaselineClaim(shop, mediaId, { [MEDIA_ALT_KEY]: claim.next }, { [MEDIA_ALT_KEY]: claim.previous }, db);
        }
      }
    };
    const failedMarkets = new Set(params.failedMarketIds ?? []);
    const treatedMedia = new Set(mine.map((e) => e.resourceId as string));
    const overrideRows = params.translations.filter(
      (row) =>
        (row.marketId ?? "") !== "" && !!row.altText?.trim() && !failedMarkets.has(row.marketId) && treatedMedia.has(row.mediaId),
    );
    const onlyOverrides = new Set(overrideRows.map((row) => marketOverrideKey(row.mediaId, row.marketId, row.locale, MEDIA_ALT_KEY)));
    const overrideLocales = new Set(overrideRows.map((row) => row.locale));
    try {
      const { gateway: _g, mirror } = await targetParts(params);
      const { repairStaleTranslations } = await import("./stale-translation-sync.server");
      const target = buildTarget(mirror, [...new Set(mine.map((e) => e.resourceId as string))], false);
      markTranslationSaved(target.lockId);
      for (const id of target.alsoMark) markTranslationSaved(id);
      const outcome = await repairStaleTranslations(target as never, mine, clearedRemovalPolicy(policy), {
        keys: [MEDIA_ALT_KEY],
        locales: [...new Set([...mine.map((e) => e.locale), ...overrideLocales])],
        // ALLOWLIST: only overrides this sync READ with a text, never in a market
        // whose read failed (such a row proves nothing). An override in a locale
        // that holds no global translation is not reached (KNOWN_ISSUES).
        onlyOverrides,
      });
      // Only CONFIRMED removals count (echo or re-read): anything short of that hands the claim back.
      if (outcome.removed < mine.length) await giveBack(new Set(mine.map((e) => e.resourceId as string)));
    } catch (error: unknown) {
      logger.warn("[ExternalAlt] The removal of a cleared alt's translations failed - claims handed back", {
        context: "ExternalAlt",
        shop,
        productId,
        error: error instanceof Error ? error.message : String(error),
      });
      await giveBack(claimedHere.keys());
    }
  }

  // A text CLEARED outside: removal only (no AI, no limit, no managed gate),
  // under the policy's permission (see cleared-text-removal.server.ts).
  if (clearedMoved.length > 0) {
    await removeClearedAlts();
    if (moved.length === 0) return { ...NONE, moved: clearedMoved.length };
  }

  // The switch is OFF: a change seen now must not be replayed as fresh evidence
  // the day it is switched on, so the baseline records it and nothing happens.
  if (!policy.autoTranslateExternalChanges || foreignLocales.length === 0) {
    await advance(moved);
    return { ...NONE, moved: moved.length };
  }
  // No source language, nothing to translate FROM: keep the evidence.
  if (!params.primaryLocale) return { ...NONE, moved: moved.length };

  const unread = new Set(params.unreadLocales);
  const globalRows = new Map<string, Map<string, { outdated: boolean | null; value: string }>>();
  for (const row of params.translations) {
    if ((row.marketId ?? "") !== "" || !row.altText?.trim()) continue;
    const perLocale = globalRows.get(row.mediaId) ?? new Map<string, { outdated: boolean | null; value: string }>();
    perLocale.set(row.locale, { outdated: typeof row.outdated === "boolean" ? row.outdated : null, value: row.altText });
    globalRows.set(row.mediaId, perLocale);
  }

  /** The media whose baseline this look must NOT advance (work not handed over). */
  const held = new Set<string>();
  const entries: StaleTranslation[] = [];
  const owedUnread: Array<{ mediaId: string; locale: string }> = [];
  for (const media of moved) {
    for (const locale of foreignLocales) {
      // A locale nobody could READ is not an empty one: filling it would write
      // over whatever it holds. The retry list re-reads and fills only a locale
      // that really holds nothing.
      if (unread.has(locale)) {
        owedUnread.push({ mediaId: media.mediaId, locale });
        continue;
      }
      const row = globalRows.get(media.mediaId)?.get(locale);
      // THE PROOF IS THE DIGEST (owner decision 2026-11-30, after cp-testbericht
      // 3.1): Shopify NEVER flags a translation of an image alt as `outdated`
      // (MEASURED for MediaImage via fileUpdate and productUpdateMedia), so
      // waiting for the flag meant an already translated alt was never refreshed.
      // An existing translation is therefore refreshed on the digest move alone
      // (the baseline exists, the digest differs, the text is not empty). What
      // replaces the flag's protection: the translation's VALUE is held in the
      // entry and re-read right before the write - somebody who translated
      // meanwhile (a script writing its own translation after the alt) wins - and
      // so is the source digest (a text that moved again is the next event's).
      // `outdated: true`, where Shopify does set it, stays a reason as well.
      const entry: StaleTranslation = {
        key: MEDIA_ALT_KEY,
        locale,
        resourceId: media.mediaId,
        resourceType: "MediaImage",
        reason: "outdated",
        primaryValue: media.value,
        digest: media.digest,
        ...(row ? { digestProof: true, existingValue: row.value } : { filled: true, baselineFill: true }),
      };
      // Only what WILL be translated: this entrance never deletes.
      if (classifyStaleTranslation(entry, true, { anyKey: true }) === "retranslate") entries.push(entry);
    }
  }

  const { gateway, mirror } = await targetParts(params);

  if (owedUnread.length > 0) {
    for (const media of new Set(owedUnread.map((o) => o.mediaId))) {
      await enqueueTranslationRetry(
        {
          shop,
          resourceId: media,
          resourceType: "MediaImage",
          contentKind: "product",
          resourceTitle: params.productTitle,
          pairs: owedUnread.filter((o) => o.mediaId === media).map((o) => ({ key: MEDIA_ALT_KEY, locale: o.locale })),
          reason: "failed",
        },
        db,
      );
    }
  }

  const repairTarget = (mediaIds: readonly string[]) => buildTarget(mirror, mediaIds, true);

  const movedMedia = (mediaId: string) => moved.find((m) => m.mediaId === mediaId)!;
  const finishAdvance = async () => {
    // Everything that was seen and either handed over, owed nothing, or put on
    // the retry list. A claimed row was advanced by its compare-and-swap.
    await advance(moved.filter((m) => !held.has(m.mediaId) && !claimed.has(m.mediaId)));
  };
  const claimed = new Map<string, { previous: string; next: string }>();

  if (entries.length === 0) {
    await finishAdvance();
    return { ...NONE, moved: moved.length };
  }

  const fills = entries.filter((entry) => entry.filled);
  const mediaOfEntries = () => [...new Set(entries.map((entry) => entry.resourceId as string))];
  const dropMedia = (mediaId: string) => {
    for (let i = entries.length - 1; i >= 0; i--) if (entries[i].resourceId === mediaId) entries.splice(i, 1);
  };

  const {
    firstFillBudgetSpent,
    reportFirstFillRefused,
    reserveFirstFillBudget,
    managedRepairRefusal,
    recordManagedStandDown,
    deferManagedRefusal,
    localeStatesOnShopify,
    repairStaleTranslations,
  } = await import("./stale-translation-sync.server");

  // A medium with an open digest-proven refresh keeps its proof in the HELD or
  // handed-back baseline: its fills never go on the retry list (the retry would
  // advance the baseline past the refresh). The next event or sweep proves both.
  const openRefresh = () =>
    new Set(entries.filter((e) => e.digestProof).map((e) => e.resourceId as string));
  const deferFills = async (reason: "limit" | "failed") => {
    const open = openRefresh();
    for (const media of new Set(fills.map((f) => f.resourceId as string))) {
      if (open.has(media)) continue;
      await enqueueTranslationRetry(
        {
          shop,
          resourceId: media,
          resourceType: "MediaImage",
          contentKind: "product",
          resourceTitle: params.productTitle,
          pairs: fills.filter((f) => f.resourceId === media).map((f) => ({ key: MEDIA_ALT_KEY, locale: f.locale })),
          reason,
        },
        db,
      );
    }
  };

  // THE BRAKE, in the second entrance's order. No claim, no unit and no
  // baseline write happens before every check that can refuse has run.
  const dailyLimit = policy.autoTranslateDailyLimit;
  if (dailyLimit !== null && (await firstFillBudgetSpent(shop, db, dailyLimit))) {
    // Spent before we even asked: pay no Shopify call, leave the rows exactly
    // as they are (the move stays provable at the next event).
    await deferFills("limit");
    await reportFirstFillRefused(shop, productId, db, dailyLimit);
    return { ...NONE, moved: moved.length, limitRefused: true };
  }

  const standTarget = { ...repairTarget(moved.map((m) => m.mediaId)) };
  const refusal = await managedRepairRefusal(shop, productId);
  if (refusal) {
    const open = openRefresh();
    await deferManagedRefusal(standTarget, fills.filter((f) => !open.has(f.resourceId as string)), refusal, "limit", db);
    await recordManagedStandDown(standTarget, refusal);
    // A stand-down settles nothing: no baseline write at all.
    return { ...NONE, moved: moved.length, managedStandDown: true };
  }

  // SHOPIFY is asked whether the targets are still untranslated / still
  // outdated. The rows the sync handed in are not proof: a delivered translation
  // may have landed since, and a read that failed leaves a locale looking empty.
  const localesOfEntries = [...new Set(entries.map((entry) => entry.locale))];
  for (const locale of localesOfEntries) {
    const ofLocale = entries.filter((entry) => entry.locale === locale);
    const ids = [...new Set(ofLocale.map((entry) => entry.resourceId as string))];
    const states = await localeStatesOnShopify(gateway, ids, locale);
    if (states === null) {
      // No evidence either way: act on NOTHING for these images (every
      // language of them) and keep their keys, so the move stays provable.
      for (const id of ids) {
        held.add(id);
        dropMedia(id);
      }
      continue;
    }
    for (const entry of ofLocale) {
      if (!entries.includes(entry)) continue;
      const state = states.get(entry.resourceId as string);
      // A fill is owed while the locale is still empty; a refresh while the
      // translation is still the very one the move was proven against and the
      // source is still the proven text (see `digestProofRefreshOwed`).
      const stillOwed = entry.filled ? !state?.value : !!state && digestProofRefreshOwed(entry, state);
      // The source moved AGAIN since this look read it: nothing is claimed, and
      // the newer move (its own event may have lost to the stand-down) is looked
      // at once more after the window.
      if (
        !entry.filled &&
        !lib &&
        state?.sourceDigest &&
        entry.digest &&
        state.sourceDigest !== entry.digest
      ) {
        scheduleExternalRecheck({ shop, kind: "product", id: productId });
      }
      if (!stillOwed) entries.splice(entries.indexOf(entry), 1);
    }
  }
  for (let i = fills.length - 1; i >= 0; i--) if (!entries.includes(fills[i])) fills.splice(i, 1);
  if (entries.length === 0) {
    await finishAdvance();
    return { ...NONE, moved: moved.length };
  }

  // CLAIM each image's baseline row. One admin save fires several webhooks; the
  // loser drops its work and leaves the baseline to the winner.
  for (const mediaId of mediaOfEntries()) {
    const media = movedMedia(mediaId);
    const previous = baselines.get(mediaId)!;
    const result = await claimBaselineDigests(
      shop,
      mediaId,
      { [MEDIA_ALT_KEY]: previous },
      { [MEDIA_ALT_KEY]: media.digest },
      db,
    );
    if (result === "won") {
      claimed.set(mediaId, { previous, next: media.digest });
    } else {
      // Lost: the winner's run owns this move AND its baseline write - ours
      // could land over a newer digest. An error claimed nothing and proved
      // nothing lost: keep the evidence. Either way this look writes nothing.
      held.add(mediaId);
      dropMedia(mediaId);
    }
  }
  if (entries.length === 0) {
    await finishAdvance();
    return { ...NONE, moved: moved.length };
  }

  // Only now one unit of the merchant's daily limit - for the PRODUCT, the
  // unit that is one detached run's worth of AI on their key.
  if (dailyLimit !== null) {
    const granted = await reserveFirstFillBudget(shop, productId, db, dailyLimit);
    if (granted !== "granted") {
      for (const [mediaId, claim] of claimed) {
        await rollbackBaselineClaim(
          shop,
          mediaId,
          { [MEDIA_ALT_KEY]: claim.next },
          { [MEDIA_ALT_KEY]: claim.previous },
          db,
        );
      }
      claimed.clear();
      if (granted === "spent") {
        await deferFills("limit");
        await reportFirstFillRefused(shop, productId, db, dailyLimit);
      }
      return { ...NONE, moved: moved.length, ...(granted === "spent" ? { limitRefused: true } : {}) };
    }
  }

  // ONE detached run for the product's images: one AI request per language
  // batch for all of them, one Task row. Per-image locks keep it from being
  // aborted by a save of another image (see `repairTarget`).
  if (!lib) markTranslationSaved(altTextSyncShieldId(productId));
  // ALLOWLIST. An override is purged where (a) Shopify itself reports it
  // `outdated: true`, or (b) - owner decision 2026-11-30 - this run treats its
  // (image, language) after a digest-PROVEN move: Shopify never flags an alt
  // `outdated` (MEASURED), so waiting for (a) left the override of the old text
  // live for good, while a title's override goes exactly when its global row is
  // refreshed or filled. Never from a market whose read failed (a row of that
  // layer is a stale mirror row, not evidence), never a row read without a text,
  // never in a language that was not read (no entry exists for one). The repair
  // purges before the AI runs and not at all on a managed stand-down (it stands
  // the whole run down first), exactly like the title surfaces.
  const failedMarkets = new Set(params.failedMarketIds ?? []);
  const onlyOverrides = provenAltOverrides(params.translations, entries, failedMarkets);
  const result: ExternalAltResult = { moved: moved.length, started: 0, taskIds: [] };
  const target = {
    ...repairTarget(mediaOfEntries()),
    // The detached run hands back what it could not deliver. The retry list only
    // FILLS empty languages, so a REFRESH that did not land is not its job and,
    // with the baseline already advanced by our claim, would never be provable
    // again: that image's claim is taken back (per image, conditionally). A
    // managed refusal settles nothing, so every claim goes back, fills included.
    onUndelivered: async (undelivered: readonly StaleTranslation[], reason: string) => {
      const perImage = new Map<string, StaleTranslation[]>();
      for (const entry of undelivered) {
        const id = entry.resourceId as string;
        perImage.set(id, [...(perImage.get(id) ?? []), entry]);
      }
      for (const [mediaId, claim] of claimed) {
        const mine = perImage.get(mediaId);
        const mustRollBack = reason === "managedRefusal" || !!mine?.some((entry) => !entry.filled);
        if (!mustRollBack) continue;
        await rollbackBaselineClaim(
          shop,
          mediaId,
          { [MEDIA_ALT_KEY]: claim.next },
          { [MEDIA_ALT_KEY]: claim.previous },
          db,
        );
      }
    },
  };
  // The claim, BEFORE the repair starts: a later save of one of these images
  // supersedes its entries, and the shield keeps the sync's cache rewrite off.
  markTranslationSaved(target.lockId);
  for (const id of target.alsoMark) markTranslationSaved(id);
  try {
    const outcome = await repairStaleTranslations(target, entries, policy, {
      keys: [MEDIA_ALT_KEY],
      // Only the languages this run really treated: an override in a language
      // it did not touch describes nothing this look proved stale.
      locales: [...new Set(entries.map((entry) => entry.locale))],
      onlyOverrides,
    });
    if (outcome.managedStandDown) {
      // The gate refused between our ask and the repair's: nothing was
      // touched, the move stays provable - every claim is taken back.
      for (const [mediaId, claim] of claimed) {
        await rollbackBaselineClaim(
          shop,
          mediaId,
          { [MEDIA_ALT_KEY]: claim.next },
          { [MEDIA_ALT_KEY]: claim.previous },
          db,
        );
      }
      return { ...NONE, moved: moved.length, managedStandDown: true };
    }
    if (outcome.retranslating > 0) {
      result.started++;
      if (outcome.taskId) result.taskIds.push(outcome.taskId);
    }
  } catch (error: unknown) {
    logger.warn("[ExternalAlt] The repair of a product's images could not start", {
      context: "ExternalAlt",
      shop,
      productId,
      error: error instanceof Error ? error.message : String(error),
    });
    // Nothing was handed over, so the claims are taken back: the move stays
    // provable at the next event instead of being swallowed.
    for (const [mediaId, claim] of claimed) {
      await rollbackBaselineClaim(
        shop,
        mediaId,
        { [MEDIA_ALT_KEY]: claim.next },
        { [MEDIA_ALT_KEY]: claim.previous },
        db,
      );
    }
    return { ...NONE, moved: moved.length };
  }
  await finishAdvance();
  return result;
}

async function targetParts(params: ExternalAltParams) {
  const { productImageAltMirror, contentTranslationMirror } = await import("./stale-translation-sync.server");
  const gateway =
    params.client instanceof ShopifyApiGateway ? params.client : new ShopifyApiGateway(params.client, params.shop);
  return {
    gateway,
    mirror: params.library
      ? contentTranslationMirror(params.shop)
      : productImageAltMirror(params.shop, params.productId),
  };
}

/**
 * The override rows of the (image, language) pairs a digest-proven run treats,
 * as the purge's allowlist (`marketOverrideKey`). Rows Shopify flags
 * `outdated: true` are included as before. Exported for tests.
 */
export function provenAltOverrides(
  translations: ExternalAltParams["translations"],
  entries: readonly StaleTranslation[],
  failedMarkets: ReadonlySet<string>,
): Set<string> {
  const treated = new Set(entries.map((entry) => `${entry.resourceId as string}\u0000${entry.locale}`));
  return new Set(
    translations
      .filter(
        (row) =>
          (row.marketId ?? "") !== "" &&
          !failedMarkets.has(row.marketId) &&
          !!row.altText?.trim() &&
          (row.outdated === true || treated.has(`${row.mediaId}\u0000${row.locale}`)),
      )
      .map((row) => marketOverrideKey(row.mediaId, row.marketId, row.locale, MEDIA_ALT_KEY)),
  );
}
