/**
 * Options, option values and product metafields that changed OUTSIDE this app -
 * the Shopify admin, a script, another app, an import (Paket 7.1 of the
 * auto-translation gaps report).
 *
 * The in-app save of the options & metafields card is the one moment that used
 * to know: it purges or re-translates. An option renamed or a metafield
 * rewritten anywhere else left every translation of the old text live and the
 * untranslated languages empty for good, because the background sync read their
 * translations WITHOUT the source digest and rewrote only the cache. The
 * `products/update` sync already reads each sub-resource's translations, so the
 * source (`translatableContent`) and Shopify's `outdated` flag ride on that read
 * at no extra call (product-sync.service.ts) and the digest is compared with a
 * stored baseline - exactly like a product image's alt (external-alt-sync.server.ts,
 * which this module follows step for step; read its header for the shared rules).
 *
 * What differs from the alt surface, and why:
 *
 *  - **The baseline row is per sub-resource GID** (sub-resource-baseline.server.ts),
 *    keyed `name` (option, option value) or `value` (metafield), and the in-app
 *    save writes the same row (`valueBaseline` on `reconcileAfterPrimarySave`,
 *    the options & metafields card and the bulk editor's sub-resource groups), so
 *    an own save is never proven a second time by the webhook of that very write.
 *  - **Only single-line metafield TEXT is translated** (`isBatchTranslatableValueType`,
 *    the type the in-app repair already refuses everything else for): a
 *    multi-line value would come back with its newlines stripped and a list
 *    field is raw JSON the prompt would rewrite. Such a metafield still gets its
 *    baseline (a later change of the rule must not replay old edits) but no
 *    entry; an UNKNOWN type counts as unsafe. Option and option-value names are
 *    always single-line.
 *  - **No retry list serves this surface** (a retry rebuilds only content
 *    fields and alt texts), so nothing is parked there: a fill or refresh that
 *    could not run - the brake, a language that could not be read, a failed
 *    AI call, a superseding save - leaves its baseline row where it was (or takes
 *    the claim back), so the move is proven again at the product's next change
 *    event. The re-check against Shopify keeps that second look from translating
 *    what has been delivered meanwhile. The cost, stated in KNOWN_ISSUES: with no
 *    further event on the product the work waits.
 *  - **The AI run NEVER deletes** (`neverPurge`), the same decision as for alt
 *    texts and for the same reason: it sees a digest move, not the merchant's
 *    intent. A removed option value or a deleted metafield takes its Shopify
 *    resource and translations with it. Only an override of a MARKET that
 *    Shopify itself flags `outdated` is purged by that run. A text CLEARED
 *    outside is a separate removal-only run (see below).
 *
 * Rules that are easy to lose (all inherited from the alt entrance):
 *  - Rule one: no stored digest, no evidence - the first look only seeds.
 *  - Only a CHANGE EVENT acts (`reconcileTranslations: true` at the caller).
 *  - A moved digest FILLS every foreign language that holds nothing and
 *    REFRESHES an existing translation only where Shopify flags it `outdated`.
 *  - The brake: today's limit first, then managed AI, then Shopify (are the
 *    languages still empty?), then a compare-and-swap CLAIM on each baseline
 *    row (one admin save fires several webhooks), then ONE unit of the daily
 *    limit for the product. A refusal leaves the baseline untouched.
 *  - A save of ours in flight (the repair lock, the sync shield, a sub-resource
 *    GID's own mark) stands the entrance down WITHOUT touching a baseline.
 *
 * MEASURED 2026-11-30 (CP_MESSBERICHT_2026-11-30.md, B2/B5): a write of ONLY a
 * metafield (`metafieldsSet`, 2/2) fires `products/update` (3.3 and 3.7 s
 * later), and an option edit is a product edit, so this entrance sees both.
 * Option, option value and a single-line text metafield carry a `digest` in
 * `translatableContent` (6/6 samples, test product and real product), and the
 * digest is the SHA-256 of the UTF-8 value. `translationsRegister` /
 * `translationsRemove` fire no `products/update` of their own (weak evidence:
 * one time window). A cleared text: MEASURED only for an image alt and
 * `product_type` (listed as `value: ""` with the digest of the empty string);
 * for options, option values and metafields it is NOT measured (assumed to
 * behave the same) and the path is practically rare (`metafieldsSet` refuses
 * "", an option name can hardly be emptied). Owner decision 2026-11-30: with a
 * stored baseline, an empty value and a different digest, the translations are
 * REMOVED under the same permission as the same clearing saved in the app
 * (auto-translate on, or the unreconciled deletion answer; never otherwise) -
 * a removal-only run with no AI, no limit unit, claim first, handed back when
 * the removal is unconfirmed (cleared-text-removal.server.ts). An override in a
 * language with no global translation stays (KNOWN_ISSUES). An empty text never
 * reaches the AI. NOTE: this run marks `subResourceExternalRunLockId`, which
 * supersedes a running AI run of the same product (its claim is handed back
 * and proven again at the next event).
 *
 * Never throws: the sync that calls it has already written its cache.
 */

import { logger } from "../../utils/logger.server";
import { ShopifyApiGateway } from "../shopify-api-gateway.service";
import type { ShopifyGraphQLClient } from "../sync-types";
import { isTranslationRecentlySaved, markTranslationSaved } from "../../utils/translation-save-lock.server";
import { claimBaselineDigests, rollbackBaselineClaim } from "./media-alt-baseline.server";
import {
  loadSubResourceBaselines,
  seedSubResourceBaselines,
  SUB_RESOURCE_KEY,
  subResourceTypeOfGid,
  type SubResourceType,
} from "./sub-resource-baseline.server";
import {
  marketLayerLockId,
  subResourceExternalRunLockId,
  subResourceLockId,
  subResourceSyncShieldId,
} from "./translation-locks.shared";
import { classifyStaleTranslation, type StaleTranslation } from "./stale-translations.shared";
import { clearedEntry, clearedRemovalPolicy, isClearedSource, mayRemoveClearedText } from "./cleared-text-removal.server";
import { marketOverrideKey } from "./market-layer-purge.server";
import { scheduleExternalRecheck } from "./external-recheck.server";
import { isBatchTranslatableValueType } from "../metaobject-fields.shared";

export interface ExternalSubResourceParams {
  client: ShopifyGraphQLClient;
  shop: string;
  productId: string;
  productTitle: string;
  /** sub-resource GID -> its source as this sync read it. Only nodes Shopify returned. */
  content: ReadonlyMap<string, { value: string; digest: string | null }>;
  /** Every sub-resource translation row the sync fetched (all layers). */
  translations: ReadonlyArray<{
    resourceId: string;
    resourceType?: string;
    key: string;
    locale: string;
    value: string;
    marketId: string;
    outdated?: boolean;
  }>;
  /** Metafield GID -> its Shopify type (an unknown one counts as unsafe). */
  metafieldTypes: ReadonlyMap<string, string>;
  /** Every non-primary shop locale, published or not. */
  foreignLocales: readonly string[];
  /** Markets whose read failed: their override rows prove nothing. */
  failedMarketIds?: readonly string[];
  /** Locales whose GLOBAL read failed: nobody saw them, so they are not "empty". */
  unreadLocales: readonly string[];
  primaryLocale: string;
}

export interface ExternalSubResourceResult {
  /** Sub-resources whose digest moved and was proven. */
  moved: number;
  /** Detached runs started (one per product). */
  started: number;
  taskIds: string[];
}

const NONE: ExternalSubResourceResult = { moved: 0, started: 0, taskIds: [] };

export async function reconcileExternalSubResourceChanges(
  params: ExternalSubResourceParams,
): Promise<ExternalSubResourceResult> {
  try {
    return await run(params);
  } catch (error: unknown) {
    logger.warn("[ExternalSubResource] Reconciliation failed - nothing changed", {
      context: "ExternalSubResource",
      shop: params.shop,
      productId: params.productId,
      error: error instanceof Error ? error.message : String(error),
    });
    return NONE;
  }
}

interface Candidate {
  id: string;
  type: SubResourceType;
  key: "name" | "value";
  value: string;
  digest: string;
  /** May the AI be asked for this one (single-line text only)? */
  translatable: boolean;
}

async function run(params: ExternalSubResourceParams): Promise<ExternalSubResourceResult> {
  const { shop, productId, foreignLocales } = params;
  if (params.content.size === 0) return NONE;

  // A save of OURS (the card, the bulk editor, a running repair of this
  // product's sub-resources) is in flight for the whole product: stand down
  // without touching any baseline - that save writes its own digests.
  if (
    isTranslationRecentlySaved(subResourceLockId(productId)) ||
    isTranslationRecentlySaved(marketLayerLockId(subResourceLockId(productId))) ||
    isTranslationRecentlySaved(subResourceSyncShieldId(productId)) ||
    isTranslationRecentlySaved(subResourceExternalRunLockId(productId))
  ) {
    // Stood down WITHOUT touching a baseline: a real outside edit inside this
    // window would never be proven (and nothing else sweeps sub-resources), so
    // the product is looked at once more after the window.
    scheduleExternalRecheck({ shop, kind: "product", id: productId });
    return NONE;
  }

  const standDown = (id: string) => isTranslationRecentlySaved(id) || isTranslationRecentlySaved(marketLayerLockId(id));

  const candidates: Candidate[] = [];
  // MEASURED 2026-11-30: a text cleared outside is listed with `value: ""` and
  // the digest of the empty string - provable against a stored baseline (see
  // cleared-text-removal.server.ts). Never a candidate for the AI, never seeded.
  const emptied: Candidate[] = [];
  for (const [id, source] of params.content) {
    const type = subResourceTypeOfGid(id);
    if (!type) continue;
    if (standDown(id)) {
      scheduleExternalRecheck({ shop, kind: "product", id: productId });
      continue;
    }
    if (isClearedSource(source)) {
      emptied.push({ id, type, key: SUB_RESOURCE_KEY[type], value: "", digest: source.digest as string, translatable: false });
      continue;
    }
    // MEASURED 2026-11-30: an empty value IS listed (`value: ""`, digest of the
    // empty string). It is still never translated and never a baseline here:
    // this entrance only fills / refreshes and never deletes (see the header).
    if (!source.digest || !source.value.trim()) continue;
    candidates.push({
      id,
      type,
      key: SUB_RESOURCE_KEY[type],
      value: source.value,
      digest: source.digest,
      // An UNKNOWN metafield type counts as unsafe: guessing "single line" is the
      // direction that corrupts. Options and values are plain names.
      translatable: type === "Metafield" ? isBatchTranslatableValueType(params.metafieldTypes.get(id) ?? "") : true,
    });
  }
  if (candidates.length === 0 && emptied.length === 0) return NONE;

  const { db } = await import("../../db.server");
  const baselines = await loadSubResourceBaselines(shop, [...candidates, ...emptied].map((c) => c.id), db);
  // A failed read: neither act nor write - overwriting an unknown baseline
  // would erase the evidence of a move this look never compared against.
  if (baselines === null) return NONE;

  const storedDigest = (c: Candidate) => baselines.get(c.id)?.[c.key];
  // No digest under THIS key is no evidence - also when the row exists under
  // another key. Its first digest is written below (create-only / CAS).
  const toSeed = candidates.filter((c) => storedDigest(c) === undefined);
  const moved = candidates.filter((c) => storedDigest(c) !== undefined && storedDigest(c) !== c.digest);

  /** The row a CAS moves from: exactly what this look READ. */
  const mapFor = (c: Candidate, digest: string): { previous: Record<string, string>; next: Record<string, string> } => {
    const previous = baselines.get(c.id) ?? {};
    return { previous, next: { ...previous, [c.key]: digest } };
  };

  const seedFirst = async (list: readonly Candidate[]) => {
    const absent = list.filter((c) => !baselines.has(c.id));
    if (absent.length > 0) {
      await seedSubResourceBaselines(shop, absent.map((c) => ({ resourceId: c.id, digest: c.digest, key: c.key })), db);
    }
    // A row that exists WITHOUT this key: add it by compare-and-swap, never a
    // blind upsert (a newer digest recorded meanwhile must survive).
    for (const c of list.filter((x) => baselines.has(x.id))) {
      const { previous, next } = mapFor(c, c.digest);
      await claimBaselineDigests(shop, c.id, previous, next, db);
    }
  };
  if (toSeed.length > 0) await seedFirst(toSeed);
  const clearedMoved = emptied.filter((c) => storedDigest(c) !== undefined && storedDigest(c) !== c.digest);
  if (moved.length === 0 && clearedMoved.length === 0) return NONE;

  const { loadTranslationChangePolicy, DEFAULT_POLICY } = await import("./translation-change-policy.server");
  const policy = await loadTranslationChangePolicy(shop);
  // A failed policy read answers DEFAULT_POLICY ("switch off"): advancing the
  // baselines on it would swallow moves the next look could still prove.
  if (policy === DEFAULT_POLICY) return { ...NONE, moved: moved.length + clearedMoved.length };

  /** Record what was SEEN for these (the move is handed over or owed nothing). */
  const advance = async (list: readonly Candidate[]) => {
    for (const c of list) {
      const previous = storedDigest(c);
      if (previous === undefined) await seedFirst([c]);
      else if (previous !== c.digest) {
        const { previous: from, next } = mapFor(c, c.digest);
        await claimBaselineDigests(shop, c.id, from, next, db);
      }
    }
  };

  /** A text cleared outside: remove its translations where the policy allows it, advance the baseline. */
  async function removeClearedTexts(): Promise<void> {
    if (!mayRemoveClearedText(policy) || foreignLocales.length === 0) {
      // Nothing may be removed: the translations stay, the baseline records the move -
      // unless a language was not read: that one is not cleaned yet, so a later
      // switch-on must still be able to prove the clearing (same rule on every surface).
      if (!params.unreadLocales.some((locale) => foreignLocales.includes(locale))) await advance(clearedMoved);
      return;
    }
    const unread = new Set(params.unreadLocales);
    // (resource, locale) pairs that HOLD a translation, in any layer: removal is sent only there.
    const holding = new Map<string, Set<string>>();
    for (const row of params.translations) {
      if (!row.value?.trim()) continue;
      const set = holding.get(row.resourceId) ?? new Set<string>();
      set.add(row.locale);
      holding.set(row.resourceId, set);
    }
    const heldHere = new Set<string>();
    const removals: StaleTranslation[] = [];
    for (const c of clearedMoved) {
      for (const locale of foreignLocales) {
        // A locale nobody could read loses nothing, and its resource keeps its baseline (proven again later).
        if (unread.has(locale)) {
          heldHere.add(c.id);
          continue;
        }
        if (holding.get(c.id)?.has(locale)) {
          removals.push(clearedEntry({ resourceId: c.id, resourceType: c.type, key: c.key, locale, digest: c.digest }));
        }
      }
    }
    const claimedHere = new Map<string, { previous: Record<string, string>; next: Record<string, string> }>();
    for (const c of clearedMoved.filter((x) => !heldHere.has(x.id))) {
      const { previous, next } = mapFor(c, c.digest);
      const result = await claimBaselineDigests(shop, c.id, previous, next, db);
      if (result === "won") claimedHere.set(c.id, { previous, next });
      else for (let i = removals.length - 1; i >= 0; i--) if (removals[i].resourceId === c.id) removals.splice(i, 1);
    }
    // A held resource (a locale unread) is still cleaned in the locales that WERE read; it keeps its baseline.
    const mine = removals.filter((e) => claimedHere.has(e.resourceId as string) || heldHere.has(e.resourceId as string));
    if (mine.length === 0) return;
    const giveBack = async (ids: Iterable<string>) => {
      for (const id of ids) {
        const claim = claimedHere.get(id);
        if (claim) await rollbackBaselineClaim(shop, id, claim.next, claim.previous, db);
      }
    };
    const failedMarkets = new Set(params.failedMarketIds ?? []);
    const treated = new Set(mine.map((e) => e.resourceId as string));
    const overrideRows = params.translations.filter(
      (row) => (row.marketId ?? "") !== "" && !!row.value?.trim() && !failedMarkets.has(row.marketId) && treated.has(row.resourceId),
    );
    const onlyOverrides = new Set(overrideRows.map((row) => marketOverrideKey(row.resourceId, row.marketId, row.locale, row.key)));
    try {
      const { repairStaleTranslations } = await import("./stale-translation-sync.server");
      const keysByResource = new Map<string, Set<string>>();
      for (const entry of mine) {
        const id = entry.resourceId as string;
        keysByResource.set(id, new Set([...(keysByResource.get(id) ?? []), entry.key]));
      }
      const target = { ...repairTarget(), neverPurge: false };
      markTranslationSaved(target.lockId);
      const outcome = await repairStaleTranslations(target as never, mine, clearedRemovalPolicy(policy), {
        keys: [...new Set(mine.map((e) => e.key))],
        locales: [...new Set([...mine.map((e) => e.locale), ...overrideRows.map((row) => row.locale)])],
        keysByResource,
        // ALLOWLIST: only overrides this sync READ with a text, never in a market
        // whose read failed. An override in a locale that holds no global
        // translation is not reached (KNOWN_ISSUES).
        onlyOverrides,
      });
      // Only CONFIRMED removals count (echo or re-read): anything short of that hands the claim back.
      if (outcome.removed < mine.length) await giveBack(new Set(mine.map((e) => e.resourceId as string)));
    } catch (error: unknown) {
      logger.warn("[ExternalSubResource] The removal of a cleared text's translations failed - claims handed back", {
        context: "ExternalSubResource",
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
    await removeClearedTexts();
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
  const globalRows = new Map<string, Map<string, { outdated: boolean | null }>>();
  for (const row of params.translations) {
    if ((row.marketId ?? "") !== "" || !row.value?.trim()) continue;
    const perLocale = globalRows.get(row.resourceId) ?? new Map<string, { outdated: boolean | null }>();
    perLocale.set(row.locale, { outdated: typeof row.outdated === "boolean" ? row.outdated : null });
    globalRows.set(row.resourceId, perLocale);
  }

  /** What this look must NOT advance (work not handed over, nothing to prove it with later). */
  const held = new Set<string>();
  const entries: StaleTranslation[] = [];
  for (const c of moved) {
    // A multi-line or structured metafield is never handed to the AI; its
    // baseline simply advances (nothing is owed, nothing is deleted).
    if (!c.translatable) continue;
    for (const locale of foreignLocales) {
      // A locale nobody could READ is not an empty one: filling it would write
      // over whatever it holds. No retry list serves this surface, so the move is
      // kept provable instead (the re-check at the next look fills only what is
      // still empty / outdated).
      if (unread.has(locale)) {
        held.add(c.id);
        continue;
      }
      const row = globalRows.get(c.id)?.get(locale);
      // A translation that is NOT flagged outdated describes the new text and is
      // never touched.
      if (row && row.outdated !== true) continue;
      const entry: StaleTranslation = {
        key: c.key,
        locale,
        resourceId: c.id,
        resourceType: c.type,
        reason: "outdated",
        primaryValue: c.value,
        digest: c.digest,
        ...(row ? {} : { filled: true, baselineFill: true }),
      };
      // Only what WILL be translated: this entrance never deletes.
      if (classifyStaleTranslation(entry, true, { anyKey: true }) === "retranslate") entries.push(entry);
    }
  }

  // A sub-resource with a language nobody could read is left alone for EVERY
  // language: a claim on its row would advance the baseline past the unread one
  // for good, and nothing else can prove that move later.
  for (let i = entries.length - 1; i >= 0; i--) if (held.has(entries[i].resourceId as string)) entries.splice(i, 1);

  const claimed = new Map<string, { previous: Record<string, string>; next: Record<string, string> }>();
  const finishAdvance = async () => {
    // Everything that was seen and either handed over or owed nothing. A claimed
    // row was advanced by its compare-and-swap; a held one keeps its digest.
    await advance(moved.filter((c) => !held.has(c.id) && !claimed.has(c.id)));
  };
  const rollbackAll = async () => {
    for (const [id, claim] of claimed) await rollbackBaselineClaim(shop, id, claim.next, claim.previous, db);
    claimed.clear();
  };

  if (entries.length === 0) {
    await finishAdvance();
    return { ...NONE, moved: moved.length };
  }

  const idsOfEntries = () => [...new Set(entries.map((entry) => entry.resourceId as string))];
  const dropResource = (id: string) => {
    for (let i = entries.length - 1; i >= 0; i--) if (entries[i].resourceId === id) entries.splice(i, 1);
  };

  const {
    firstFillBudgetSpent,
    reserveFirstFillBudget,
    managedRepairRefusal,
    recordManagedStandDown,
    localeStatesOnShopify,
    repairStaleTranslations,
  } = await import("./stale-translation-sync.server");

  const gateway =
    params.client instanceof ShopifyApiGateway ? params.client : new ShopifyApiGateway(params.client, params.shop);

  function repairTarget() {
    return {
    client: params.client,
    shop,
    resourceId: productId,
    resourceType: "Product",
    contentKind: "product" as const,
    resourceTitle: params.productTitle || productId,
    // A PRIVATE run key, asked only by the sub-resource cache rewrite's shield
    // (translation-locks.shared.ts): `subResourceLockId` would also freeze the
    // product's field cache for 30 s. The run watches each sub-resource GID it
    // writes, and the options & metafields card marks those on every save.
    lockId: subResourceExternalRunLockId(productId),
    // A PRIMARY save of the card (it purges or repairs and marks the sync shield,
    // not the GIDs) must supersede this run too: the shield is watched by no
    // other repair, so asking for it here aborts nothing else.
    entryLockOf: () => subResourceSyncShieldId(productId),
    // The default mirror: ContentTranslation rows on each sub-resource's own GID.
    translateAs: { kind: "values" as const, context: "product options and metafield values", sourceLocale: params.primaryLocale },
    recheckBeforeWrite: true,
    // This entrance sees a digest move, not the merchant's intent: it never
    // deletes - not for an AI failure, not for a re-check that cannot answer.
    neverPurge: true,
  };
  }

  // THE BRAKE, in the content surfaces' order. No claim, no unit and no
  // baseline write happens before every check that can refuse has run.
  const dailyLimit = policy.autoTranslateDailyLimit;
  if (dailyLimit !== null && (await firstFillBudgetSpent(shop, db, dailyLimit))) {
    // Spent before we even asked: pay no Shopify call, leave the rows exactly as
    // they are (the move stays provable at the next event). Not REPORTED: the
    // refusal text promises the retry list, which does not serve this surface.
    logger.info("[ExternalSubResource] Daily limit spent - the move stays provable at the next event", {
      context: "ExternalSubResource",
      shop,
      productId,
    });
    return { ...NONE, moved: moved.length };
  }

  const refusal = await managedRepairRefusal(shop, productId);
  if (refusal) {
    // Visible, and settles nothing: no baseline write at all.
    await recordManagedStandDown(repairTarget(), refusal);
    return { ...NONE, moved: moved.length };
  }

  // SHOPIFY is asked whether the targets are still untranslated / still
  // outdated. The rows the sync handed in are not proof: a delivered translation
  // may have landed since, and a read that failed leaves a locale looking empty.
  for (const locale of [...new Set(entries.map((entry) => entry.locale))]) {
    for (const key of ["name", "value"] as const) {
      const ofLocale = entries.filter((entry) => entry.locale === locale && entry.key === key);
      if (ofLocale.length === 0) continue;
      const ids = [...new Set(ofLocale.map((entry) => entry.resourceId as string))];
      const states = await localeStatesOnShopify(gateway, ids, locale, key);
      if (states === null) {
        // No evidence either way: act on NOTHING for these (every language of
        // them) and keep their keys, so the move stays provable.
        for (const id of ids) {
          held.add(id);
          dropResource(id);
        }
        continue;
      }
      for (const entry of ofLocale) {
        if (!entries.includes(entry)) continue;
        const state = states.get(entry.resourceId as string);
        // A fill is owed while the locale is still empty; a refresh while the
        // translation is still there and Shopify has not said it is current.
        const stillOwed = entry.filled ? !state?.value : !!state?.value && state.outdated !== false;
        if (!stillOwed) entries.splice(entries.indexOf(entry), 1);
      }
    }
  }
  if (entries.length === 0) {
    await finishAdvance();
    return { ...NONE, moved: moved.length };
  }

  // CLAIM each sub-resource's baseline row. One admin save fires several
  // webhooks; the loser drops its work and leaves the baseline to the winner.
  for (const id of idsOfEntries()) {
    const candidate = moved.find((c) => c.id === id)!;
    const { previous, next } = mapFor(candidate, candidate.digest);
    const result = await claimBaselineDigests(shop, id, previous, next, db);
    if (result === "won") {
      claimed.set(id, { previous, next });
    } else {
      // Lost: the winner's run owns this move AND its baseline write. An error
      // claimed nothing and proved nothing lost: keep the evidence. Either way
      // this look writes nothing for it.
      held.add(id);
      dropResource(id);
    }
  }
  if (entries.length === 0) {
    await finishAdvance();
    return { ...NONE, moved: moved.length };
  }

  // Only now one unit of the merchant's daily limit - for the PRODUCT, the unit
  // that is one detached run's worth of AI on their key.
  if (dailyLimit !== null) {
    const granted = await reserveFirstFillBudget(shop, productId, db, dailyLimit);
    if (granted !== "granted") {
      await rollbackAll();
      return { ...NONE, moved: moved.length };
    }
  }

  // ALLOWLIST: an override is purged only where Shopify itself reports it
  // `outdated: true` (positive proof), and never in a market whose read failed.
  const failedMarkets = new Set(params.failedMarketIds ?? []);
  const treated = new Set(entries.map((entry) => entry.resourceId as string));
  const onlyOverrides = new Set(
    params.translations
      .filter(
        (row) =>
          (row.marketId ?? "") !== "" && row.outdated === true && !failedMarkets.has(row.marketId) && treated.has(row.resourceId),
      )
      .map((row) => marketOverrideKey(row.resourceId, row.marketId, row.locale, row.key)),
  );
  const keysByResource = new Map<string, Set<string>>();
  for (const entry of entries) {
    const id = entry.resourceId as string;
    keysByResource.set(id, new Set([...(keysByResource.get(id) ?? []), entry.key]));
  }

  const result: ExternalSubResourceResult = { moved: moved.length, started: 0, taskIds: [] };
  const target = {
    ...repairTarget(),
    // The detached run hands back what it could not deliver. No retry list
    // serves this surface, so ANY undelivered entry (a fill included) takes that
    // sub-resource's claim back: the move is proven again at the next event and
    // the re-check then fills only what is still empty. A managed refusal
    // settles nothing, so every claim goes back.
    onUndelivered: async (undelivered: readonly StaleTranslation[], reason: string) => {
      const perResource = new Set(undelivered.map((entry) => entry.resourceId as string));
      for (const [id, claim] of claimed) {
        if (reason !== "managedRefusal" && !perResource.has(id)) continue;
        await rollbackBaselineClaim(shop, id, claim.next, claim.previous, db);
      }
    },
  };
  // The claim, BEFORE the repair starts (the repair marks it again; this is the
  // ordering the alt entrance relies on).
  markTranslationSaved(target.lockId);
  try {
    const outcome = await repairStaleTranslations(target, entries, policy, {
      keys: [...new Set(entries.map((entry) => entry.key))],
      // Only the languages this run really treated.
      locales: [...new Set(entries.map((entry) => entry.locale))],
      keysByResource,
      onlyOverrides,
    });
    if (outcome.managedStandDown) {
      // The gate refused between our ask and the repair's: nothing was
      // touched, the move stays provable - every claim is taken back.
      await rollbackAll();
      return { ...NONE, moved: moved.length };
    }
    if (outcome.retranslating > 0) {
      result.started++;
      if (outcome.taskId) result.taskIds.push(outcome.taskId);
    }
  } catch (error: unknown) {
    logger.warn("[ExternalSubResource] The repair of a product's options and metafields could not start", {
      context: "ExternalSubResource",
      shop,
      productId,
      error: error instanceof Error ? error.message : String(error),
    });
    // Nothing was handed over, so the claims are taken back.
    await rollbackAll();
    return { ...NONE, moved: moved.length };
  }
  await finishAdvance();
  return result;
}
