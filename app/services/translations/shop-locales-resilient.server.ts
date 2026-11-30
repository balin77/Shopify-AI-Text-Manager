/**
 * Reading the shop's languages for a repair that runs BEHIND a primary write
 * (M4 of docs/reviews/AUTO_TRANSLATION_GAPS.md).
 *
 * Every primary-text repair (product, content, alt texts) needs the shop's
 * foreign locales, and every caller used to treat a failed read as "nothing to
 * do": the primary text was saved, the translations of it stayed stale (or were
 * never made), and not a trace was left. One throttled call was enough.
 *
 * Two rules replace that:
 *  - the read is tried ONCE MORE (`readShopLocalesResilient`) before it counts as
 *    failed. An EMPTY answer counts as failed too (`getCachedShopLocales` rule:
 *    a shop always has its primary locale, so `[]` is a lookup that did not
 *    answer, never "no languages");
 *  - work that still cannot be addressed goes on the RETRY LIST with the
 *    wildcard locale (`ALL_LOCALES`), which `processTranslationRetries`
 *    resolves against the shop's real foreign locales on the next night
 *    (no schema change: the pairs are a JSON list of `{ key, locale }`).
 *    The retry only FILLS a locale that holds nothing - a stale translation of
 *    the OLD text that is already in a locale is not touched by it (the
 *    products/update webhook, the drift sweep and the next save own that case),
 *    which is stated rather than hidden.
 *
 * Nothing here throws: the callers run after a write that already succeeded.
 */

import { logger } from "../../utils/logger.server";
import type { GraphQLFunction, ShopLocale } from "../sync-types";

/** The retry-list locale that means "every foreign locale of the shop". */
export const ALL_LOCALES = "*";

/** One extra attempt, after a short pause. Bounded: this sits behind a save. */
const RETRY_DELAY_MS = 600;

type LocaleReader = (graphqlFn: never) => Promise<ShopLocale[]>;

/**
 * The shop's locales, or `null` when two attempts did not answer. `reader` is a
 * test seam (the default is `fetchShopLocales`).
 */
export async function readShopLocalesResilient(
  graphqlFn: GraphQLFunction,
  options: { delayMs?: number; reader?: LocaleReader } = {},
): Promise<ShopLocale[] | null> {
  const delay = options.delayMs ?? RETRY_DELAY_MS;
  const reader =
    options.reader ?? ((await import("../sync-utils")).fetchShopLocales as unknown as LocaleReader);
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0 && delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    try {
      const locales = await reader(graphqlFn as never);
      if (Array.isArray(locales) && locales.length > 0) return locales;
      lastError = new Error("empty shop locale list");
    } catch (error: unknown) {
      lastError = error;
    }
  }
  logger.warn("[ShopLocales] Could not read the shop languages after a second attempt", {
    context: "ShopLocales",
    error: lastError instanceof Error ? lastError.message : String(lastError),
  });
  return null;
}

/**
 * Put work whose languages could not be read on the retry list, as the
 * wildcard pair for every key. Never throws. Only for a repair that WOULD have
 * translated (auto-translate on) - a purge-only answer has no retry.
 */
export async function deferToRetryAllLocales(entry: {
  shop: string;
  resourceId: string;
  resourceType: string;
  contentKind: "product" | "collection" | "blog" | "page";
  resourceTitle?: string;
  keys: readonly string[];
}): Promise<void> {
  try {
    const keys = [...new Set(entry.keys.filter((key) => key && key !== "handle"))];
    if (keys.length === 0) return;
    const { enqueueTranslationRetry } = await import("./translation-retry.server");
    await enqueueTranslationRetry({
      shop: entry.shop,
      resourceId: entry.resourceId,
      resourceType: entry.resourceType,
      contentKind: entry.contentKind,
      ...(entry.resourceTitle ? { resourceTitle: entry.resourceTitle } : {}),
      pairs: keys.map((key) => ({ key, locale: ALL_LOCALES })),
      reason: "failed",
      error: "could_not_start",
    });
  } catch (error: unknown) {
    logger.warn("[ShopLocales] Could not put the unaddressed work on the retry list", {
      context: "ShopLocales",
      shop: entry.shop,
      resourceId: entry.resourceId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** The media (alt) flavour: one row per MediaImage, key `alt`. */
export async function deferAltsToRetryAllLocales(
  shop: string,
  mediaIds: readonly string[],
  resourceTitle?: string,
): Promise<void> {
  for (const mediaId of new Set(mediaIds.filter(Boolean))) {
    await deferToRetryAllLocales({
      shop,
      resourceId: mediaId,
      resourceType: "MediaImage",
      contentKind: "product",
      ...(resourceTitle ? { resourceTitle } : {}),
      keys: ["alt"],
    });
  }
}

/**
 * The concrete pairs of a stored row: a wildcard pair becomes one pair per
 * foreign locale, everything else is kept as it is. `null` is answered when a
 * wildcard is present and `foreignLocales` is empty. The only caller
 * (`processTranslationRetries`) takes its list from a SUCCESSFUL read, so there
 * an empty list is a single-language shop that owes nothing: the row is
 * settled (deleted), not left alone. A caller whose list may come from a
 * failed read must not pass it here.
 */
export function expandWildcardPairs(
  pairs: ReadonlyArray<{ key: string; locale: string }>,
  foreignLocales: readonly string[],
): Array<{ key: string; locale: string }> | null {
  if (!pairs.some((pair) => pair.locale === ALL_LOCALES)) return [...pairs];
  if (foreignLocales.length === 0) return null;
  const seen = new Set<string>();
  const out: Array<{ key: string; locale: string }> = [];
  for (const pair of pairs) {
    const concrete = pair.locale === ALL_LOCALES ? foreignLocales : [pair.locale];
    for (const locale of concrete) {
      const id = `${locale}\u0000${pair.key}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ key: pair.key, locale });
    }
  }
  return out;
}
