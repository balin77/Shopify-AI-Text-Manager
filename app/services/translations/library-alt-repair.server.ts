/**
 * What a changed PRIMARY alt text of a media-LIBRARY image does to its foreign
 * translations.
 *
 * A library image is a file with NO `ProductImage` row (e.g. a file picked into
 * a variant gallery). Its alt is written through `fileUpdate` by the image
 * manager's per-image save (`saveImageAltTextPrimary`, also the SEO performance
 * page's generator), the SKU generator and the alt-text template apply (the
 * bulk editor's library rows go through its own collected repair). Until these
 * paths repaired anything, the translations went on describing text that no
 * longer exists, on the storefront and in every editor.
 *
 * Two answers, decided by the merchant's policy exactly as for every other
 * alt surface (`repairLibraryAltsAfterWrite`):
 *  - AUTO-TRANSLATE ON: the file is RE-TRANSLATED into every foreign locale
 *    through the very repair the bulk editor's `libraryImageAlt` group uses
 *    (`reconcileAfterPrimarySave`, `libraryAltRepairShape`), under the file's
 *    own GID as its lock; what that run cannot deliver lands on the retry list
 *    (Paket 1). Past a per-call cap of detached runs the rest follows the
 *    stored deletion answer, as the bulk editor's overflow does.
 *  - otherwise the merchant's stored "delete on primary change" answer for
 *    UNRECONCILED surfaces (`isPurgeOnPrimaryChangeEnabled(..., { reconciled:
 *    false })`) decides; switched off, the translations are kept.
 *
 * Shared rules:
 *  - Only a CHANGED alt counts (trimmed, against the cache as it stood BEFORE the
 *    write -- `snapshotLibraryAlts` must run first). An image the cache does not
 *    know has no "before", so nothing is repaired for it.
 *  - On Shopify the removal is ECHO-VERIFIED through the shared helpers
 *    (`removeAndVerifyAcrossLocales`, then the single-locale re-read for a local
 *    row the echo skipped); this module sends no mutation of its own. The MARKET
 *    layer goes through `purgeMarketOverrides` (inside the repair for the
 *    re-translation).
 *  - A local `ContentTranslation("MediaImage")` row is deleted only for a
 *    confirmed removal.
 *  - It never throws: every caller runs after a write that already succeeded.
 */

import type { PrismaClient } from "@prisma/client";
import { logger } from "../../utils/logger.server";
import type { ShopifyApiGateway } from "../shopify-api-gateway.service";

export interface LibraryAltSnapshotEntry {
  altText: string | null;
  /** The file's name, for the Task row / retry row title. */
  filename?: string | null;
}

/**
 * Is a media-library cache row's usage kind one of a LIBRARY file?
 *
 * Everything but `product`. The media sync (`usage.server.ts`) only ever
 * assigns `product`, `metaobject` and `unknown` -- `collection`, `article`,
 * `page`, `theme` and `unused` are never given, because they cannot be proven
 * from the local caches. An explicit-kind rule therefore made the library path
 * unreachable for nearly every file that is not a product medium (they are all
 * `unknown`): neither the product repair (no `ProductImage` row) nor this one
 * ran, and the alt translations of such a file went stale for good (L2 of
 * docs/reviews/AUTO_TRANSLATION_GAPS.md). The one remaining ambiguity is a
 * product medium whose `ProductImage` row is missing (a sync gap) and whose
 * cache row says `unknown`: treating it as a library file only mirrors its
 * translations into `ContentTranslation("MediaImage")` instead of the product
 * mirror, a stray row the readers' fallback shows and the product sync's alt
 * rewrite retires -- while the opposite error leaves the translations stale for
 * good. A row that says `product` stays on the product path (it WAS product
 * media; the gap is the product sync's to close).
 */
export function isLibraryUsageKind(kind: string | null | undefined): boolean {
  return kind !== "product";
}

/**
 * Is this MediaImage a media-LIBRARY file: no `ProductImage` row anywhere in
 * the shop AND a library cache row whose usageKind is not `product`
 * (`isLibraryUsageKind`; `unknown` and stale values ARE library). Unknown to
 * both caches is NOT library -- the caller keeps the product behaviour, and a
 * retry asks Shopify whether the medium exists at all.
 * The ONE answer for "which store owns this image's alt" (the snapshot asks it
 * too); throws on a DB error.
 */
export async function isLibraryOnlyMedia(
  db: Pick<PrismaClient, "productImage" | "mediaLibraryImage">,
  shop: string,
  mediaId: string,
): Promise<boolean> {
  const productRow = await db.productImage.findFirst({
    where: { mediaId, product: { shop } },
    select: { id: true },
  });
  if (productRow) return false;
  const lib = await db.mediaLibraryImage.findFirst({
    where: { shop, id: mediaId },
    select: { usageKind: true },
  });
  return !!lib && isLibraryUsageKind((lib as { usageKind?: string | null }).usageKind);
}

/**
 * The alts of the LIBRARY images among `mediaIds` as the cache holds them,
 * read BEFORE the write (every alt path updates the cache itself). An image
 * with a `ProductImage` row anywhere in the shop is a product medium and is
 * left to `product-alt-repair`. A failed read is an empty map: nothing is
 * deleted.
 */
export async function snapshotLibraryAlts(
  db: PrismaClient,
  shop: string,
  mediaIds: readonly string[],
): Promise<Map<string, LibraryAltSnapshotEntry>> {
  const out = new Map<string, LibraryAltSnapshotEntry>();
  const wanted = [...new Set(mediaIds.filter(Boolean))];
  if (wanted.length === 0) return out;
  try {
    const [library, productBacked] = await Promise.all([
      db.mediaLibraryImage.findMany({
        where: { shop, id: { in: wanted } },
        select: { id: true, altText: true, usageKind: true, filename: true },
      }),
      db.productImage.findMany({
        where: { mediaId: { in: wanted }, product: { shop } },
        select: { mediaId: true },
      }),
    ]);
    const product = new Set(
      (productBacked as Array<{ mediaId: string | null }>).map((r) => r.mediaId).filter((id): id is string => !!id),
    );
    // The SAME rule as `isLibraryOnlyMedia`: a ProductImage row anywhere in the
    // shop means product media (left to product-alt-repair), a cache row that
    // says `product` is left alone, everything else is a library file.
    for (const row of library as Array<{ id: string; altText: string | null; usageKind?: string | null; filename?: string | null }>) {
      if (!isLibraryUsageKind(row.usageKind)) continue;
      if (!product.has(row.id)) out.set(row.id, { altText: row.altText, ...(row.filename ? { filename: row.filename } : {}) });
    }
  } catch (error: unknown) {
    logger.warn("[LibraryAltRepair] Could not read the library alts before the write - nothing is deleted", {
      context: "LibraryAltRepair",
      shop,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return out;
}

/**
 * Delete the foreign alt translations of the library images whose primary alt
 * CHANGED. Returns the media ids whose translations were really removed (the
 * client re-reads those), never throws.
 */
export async function purgeLibraryAltTranslationsAfterWrite(params: {
  gateway: ShopifyApiGateway;
  db: PrismaClient;
  shop: string;
  snapshot: ReadonlyMap<string, LibraryAltSnapshotEntry>;
  /** What was WRITTEN (Shopify's echo where the mutation returns one). */
  written: ReadonlyArray<{ mediaId: string; alt: string }>;
}): Promise<string[]> {
  const { gateway, db, shop, snapshot } = params;
  const purgedMedia: string[] = [];
  try {
    const changed = new Map<string, string>();
    for (const { mediaId, alt } of params.written) {
      const before = snapshot.get(mediaId);
      if (!before || (before.altText ?? "").trim() === alt.trim()) continue;
      changed.set(mediaId, alt);
    }
    if (changed.size === 0) return [];

    const { isPurgeOnPrimaryChangeEnabled } = await import("./translation-change-policy.server");
    if (!(await isPurgeOnPrimaryChangeEnabled(shop, db, { reconciled: false }))) {
      logger.info("[LibraryAltRepair] Primary alt changed, translations kept (deletion switched off)", {
        context: "LibraryAltRepair",
        shop,
        count: changed.size,
      });
      return [];
    }

    const [{ readShopLocalesResilient }, { translationForeignLocales }] = await Promise.all([
      import("./shop-locales-resilient.server"),
      import("./stale-translations.shared"),
    ]);
    // Read twice before giving up (M4). A purge has no retry list to wait on,
    // so a read that still fails is REPORTED (warn) and the translations stay.
    const locales = await readShopLocalesResilient(gateway.graphql.bind(gateway));
    if (!locales) {
      logger.warn("[LibraryAltRepair] Shop languages unreadable - the stale alt translations of the changed library images were NOT removed", {
        context: "LibraryAltRepair",
        shop,
        mediaIds: [...changed.keys()],
      });
      return [];
    }
    const foreignLocales = translationForeignLocales(locales);
    // An empty list here is a single-language shop (the read itself answered).
    if (foreignLocales.length === 0) return [];

    const [
      { purgeMarketOverrides },
      { contentTranslationMirror },
      { removeAndVerify, removeAndVerifyAcrossLocales, LOCALE_KEY_SEP },
    ] = await Promise.all([
      import("./market-layer-purge.server"),
      import("./stale-translation-sync.server"),
      import("./verified-translations.server"),
    ]);

    for (const mediaId of changed.keys()) {
      try {
        // The MARKET overrides: nothing re-translates one.
        const marketRemoved = await purgeMarketOverrides({
          gateway,
          mirror: contentTranslationMirror(shop),
          refs: [{ resourceId: mediaId, resourceType: "MediaImage" }],
          locales: foreignLocales,
          keys: ["alt"],
          context: "libraryAlt",
        });

        // The GLOBAL layer: echo first, then the re-read for a local row the
        // echo skipped (a row Shopify never held is "gone" there).
        const confirmed = new Set<string>();
        const across = await removeAndVerifyAcrossLocales(gateway, mediaId, ["alt"], [...foreignLocales], "");
        for (const locale of foreignLocales) {
          if (across.confirmedPairs.has(`${locale}${LOCALE_KEY_SEP}alt`)) confirmed.add(locale);
        }
        const localRows = await db.contentTranslation.findMany({
          where: {
            shop,
            resourceType: "MediaImage",
            resourceId: mediaId,
            key: "alt",
            marketId: "",
            locale: { in: [...foreignLocales] },
          },
          select: { locale: true },
        });
        const localLocales = [...new Set((localRows as Array<{ locale: string }>).map((r) => r.locale))];
        for (const locale of localLocales) {
          if (confirmed.has(locale)) continue;
          try {
            const single = await removeAndVerify(gateway, mediaId, ["alt"], locale, "");
            if (single.confirmedKeys.has("alt")) confirmed.add(locale);
          } catch {
            // Unconfirmed: the local row stays; the next look corrects it.
          }
        }
        if (confirmed.size > 0) {
          await db.contentTranslation.deleteMany({
            where: {
              shop,
              resourceType: "MediaImage",
              resourceId: mediaId,
              key: "alt",
              marketId: "",
              locale: { in: [...confirmed] },
            },
          });
        }
        // The client re-reads where either layer lost rows.
        if (confirmed.size > 0 || (marketRemoved ?? 0) > 0) purgedMedia.push(mediaId);
      } catch (error: unknown) {
        logger.warn("[LibraryAltRepair] Removing the alt translations of a library image failed - they stay", {
          context: "LibraryAltRepair",
          shop,
          mediaId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  } catch (error: unknown) {
    logger.warn("[LibraryAltRepair] Library alt translation purge skipped", {
      context: "LibraryAltRepair",
      shop,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return purgedMedia;
}

/** What every library alt repair is made of -- shared by the bulk editor's `libraryImageAlt` group. */
export function libraryAltRepairShape(
  mirror: unknown,
  primaryLocale: string,
): {
  resourceType: "MediaImage";
  contentKind: "product";
  mirror: unknown;
  translateAs: { kind: "values"; context: string; sourceLocale: string };
} {
  return {
    resourceType: "MediaImage",
    contentKind: "product",
    mirror,
    translateAs: { kind: "values", context: "image alt texts", sourceLocale: primaryLocale },
  };
}

/** Detached auto-translation runs one call may start; the rest follows the stored deletion answer. */
export const MAX_LIBRARY_REPAIR_RUNS = 25;

/**
 * The repair for a changed primary alt of a library file: re-translation with
 * auto-translate on (the bulk editor's repair, one run per file under the
 * file's own GID as lock), otherwise the stored deletion answer. Returns the
 * media whose translations were REMOVED (the client re-reads those) and the
 * task ids of the detached runs; never throws.
 */
export async function repairLibraryAltsAfterWrite(params: {
  gateway: ShopifyApiGateway;
  db: PrismaClient;
  shop: string;
  snapshot: ReadonlyMap<string, LibraryAltSnapshotEntry>;
  /** What was WRITTEN (Shopify's echo where the mutation returns one). */
  written: ReadonlyArray<{ mediaId: string; alt: string }>;
  repairBudget?: { take(kind: string, ownerId: string, variant?: string): boolean };
}): Promise<{ purged: string[]; taskIds: string[] }> {
  const { gateway, db, shop, snapshot } = params;
  const none = { purged: [] as string[], taskIds: [] as string[] };
  try {
    const changed = new Map<string, string>();
    for (const { mediaId, alt } of params.written) {
      const before = snapshot.get(mediaId);
      if (!before || (before.altText ?? "").trim() === alt.trim()) continue;
      changed.set(mediaId, alt);
    }
    if (changed.size === 0) return none;

    const { loadTranslationChangePolicy } = await import("./translation-change-policy.server");
    const policy = await loadTranslationChangePolicy(shop, db);
    const purgeOnly = async (mediaIds: readonly string[]) => {
      if (mediaIds.length === 0) return [] as string[];
      return purgeLibraryAltTranslationsAfterWrite({
        gateway,
        db,
        shop,
        snapshot: new Map([...snapshot].filter(([id]) => mediaIds.includes(id))),
        written: params.written.filter((w) => mediaIds.includes(w.mediaId)),
      });
    };
    if (!policy.autoTranslateExternalChanges) {
      return { purged: await purgeOnly([...changed.keys()]), taskIds: [] };
    }

    const [{ readShopLocalesResilient, deferAltsToRetryAllLocales }, { translationForeignLocales }] = await Promise.all([
      import("./shop-locales-resilient.server"),
      import("./stale-translations.shared"),
    ]);
    const locales = await readShopLocalesResilient(gateway.graphql.bind(gateway));
    if (!locales) {
      // Auto-translate is on and the languages cannot be addressed: the work
      // goes on the retry list for EVERY foreign locale (resolved at retry
      // time) instead of being silently dropped (M4).
      await deferAltsToRetryAllLocales(shop, [...changed.keys()]);
      logger.warn("[LibraryAltRepair] Shop languages unreadable - the library alt re-translation was put on the retry list", {
        context: "LibraryAltRepair",
        shop,
        mediaIds: [...changed.keys()],
      });
      return none;
    }
    const foreignLocales = translationForeignLocales(locales);
    if (foreignLocales.length === 0) return none;
    const primaryLocale = locales.find((l) => l.primary)?.locale ?? "";
    if (!primaryLocale) {
      // Nothing to translate FROM: the stored deletion answer decides.
      return { purged: await purgeOnly([...changed.keys()]), taskIds: [] };
    }

    const { reconcileAfterPrimarySave, contentTranslationMirror } = await import("./stale-translation-sync.server");
    const mirror = contentTranslationMirror(shop);
    const overBudget: string[] = [];
    const taskIds: string[] = [];
    let runs = 0;
    for (const [mediaId, alt] of changed) {
      const allowed =
        runs < MAX_LIBRARY_REPAIR_RUNS &&
        (!params.repairBudget || params.repairBudget.take("libraryAlt", mediaId));
      if (!allowed) {
        overBudget.push(mediaId);
        continue;
      }
      runs++;
      try {
        const shape = libraryAltRepairShape(mirror, primaryLocale);
        const title = snapshot.get(mediaId)?.filename || mediaId;
        const outcome = await reconcileAfterPrimarySave({
          client: gateway,
          shop,
          resourceId: mediaId,
          resourceType: shape.resourceType,
          contentKind: shape.contentKind,
          resourceTitle: title,
          // An alt that was EMPTY before has no translatable entry until Shopify
          // has indexed the new one: the read-back is checked against this.
          changed: [{ resourceId: mediaId, resourceType: "MediaImage", key: "alt", expectedValue: alt }],
          foreignLocales,
          policy,
          mirror: shape.mirror as never,
          translateAs: shape.translateAs,
        });
        if (outcome.taskId) taskIds.push(outcome.taskId);
        // The alt digest reaches the shared baseline (media-alt-baseline.server.ts)
        // inside `reconcileAfterPrimarySave` itself - for every MediaImage alt it
        // read back showing what was written - so the sweep and a webhook never
        // prove this very change again. No second writer.
      } catch (error: unknown) {
        logger.warn("[LibraryAltRepair] Library alt re-translation could not start - translations kept", {
          context: "LibraryAltRepair",
          shop,
          mediaId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { purged: await purgeOnly(overBudget), taskIds };
  } catch (error: unknown) {
    logger.warn("[LibraryAltRepair] Library alt repair skipped", {
      context: "LibraryAltRepair",
      shop,
      error: error instanceof Error ? error.message : String(error),
    });
    return none;
  }
}
