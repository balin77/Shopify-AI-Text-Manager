/**
 * The foreign locales a bulk save invalidates stale translations in.
 *
 * `getCachedShopLocales` answers `[]` for a FAILED lookup (never for a real
 * shop: even a single-language shop lists its primary locale), and a plain `[]`
 * made `applyBulkDiff` skip the whole §6.6 invalidation silently - the primary
 * text changed and every translation of it stayed live. The save itself is not
 * refused (a blip must not block the merchant), so on an empty answer the
 * locales the LOCAL mirror holds a translation for stand in, which is what the
 * mirror-driven sweep reached before it asked every locale. Translations that
 * exist only on Shopify stay stale in that case (stated in KNOWN_ISSUES); the
 * primary locale stays unknown, so the surfaces that need a source language
 * fall back to the stored deletion answer.
 */

import type { PrismaClient } from "@prisma/client";
import { logger } from "../../utils/logger.server";
import { translationForeignLocales } from "../translations/stale-translations.shared";

export async function foreignLocalesForBulkSave(
  db: PrismaClient,
  shop: string,
  shopLocales: ReadonlyArray<{ locale: string; primary: boolean; published: boolean }>,
): Promise<string[]> {
  if (shopLocales.length > 0) return translationForeignLocales(shopLocales as never);
  logger.warn("[BULK] Shop locales could not be read - falling back to the locales the local mirror holds", {
    context: "Bulk",
    shop,
  });
  // Every mirror that holds translations. They only ever hold FOREIGN locales
  // (the primary locale is never a translation row; no primary locale is stored
  // anywhere else to filter by), so no further filtering is needed.
  const locales = new Set<string>();
  const reads: Array<Promise<Array<{ locale: string }>>> = [
    db.contentTranslation.findMany({ where: { shop }, distinct: ["locale"], select: { locale: true } }),
    db.productImageAltTranslation.findMany({
      where: { image: { product: { shop } } },
      distinct: ["locale"],
      select: { locale: true },
    }),
    db.metaobjectTranslation.findMany({ where: { shop }, distinct: ["locale"], select: { locale: true } }),
  ];
  for (const read of await Promise.allSettled(reads)) {
    if (read.status !== "fulfilled") continue;
    for (const row of read.value) if (row.locale) locales.add(row.locale);
  }
  return [...locales];
}
