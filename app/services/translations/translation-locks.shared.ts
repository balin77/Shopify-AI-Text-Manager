/**
 * The keys a translation repair CLAIMS, and the ones a merchant save marks so
 * that repair can see it.
 *
 * A resource carries several independent repairs — a product's own fields come
 * from the `products/update` webhook, its sub-resources and its alt texts from
 * their own saves — and they must not share one lock: claiming the product for
 * an alt-text run makes the webhook's field reconciliation bail for 30 seconds,
 * and with auto-translate on those field translations are then neither purged
 * nor refreshed, permanently, because the sync has advanced their digest
 * baseline by the time anything looks again.
 *
 * They live HERE, in one client-safe module, because both ends have to agree:
 * the repair passes the key as `RepairTarget.lockId`, and the save path that
 * writes a translation for the same surface marks the SAME key — otherwise the
 * "a merchant save abandons the run" rule is structurally dead and the AI
 * silently overwrites a hand-written value.
 */

/**
 * A product's IMAGE alt texts (MediaImage resources) - the PRODUCT-WIDE key.
 * Marked by the editor's foreign alt save and asked for by the product sync's
 * shield and by `retryAutoTranslation`. No repair run claims or watches it any
 * more (`altRepairLocks`, M1): it is also the prefix of the per-medium and the
 * per-run keys below.
 */
export function altTextLockId(productId: string): string {
  return `${productId}#altText`;
}

/**
 * ONE product medium's alt, for a repair started by a PER-IMAGE save (the
 * image manager, the SKU generator, a template apply, the SEO fix). Those saves
 * come one image at a time — the image manager saves on every blur — and with
 * the product-wide key each save's claim ABORTED the previous image's run
 * mid-locale (its entries landing in neither list). A key per medium lets
 * image 2's save leave image 1's run alone, while a second save of the SAME
 * image still supersedes the run translating its older text.
 */
export function mediaAltLockId(productId: string, mediaId: string): string {
  return `${altTextLockId(productId)}:${mediaId}`;
}

let altRunCounter = 0;

/**
 * The RUN-level key of an alt repair that covers SEVERAL media (a product
 * editor save, a bulk group, a SKU or template apply over many images).
 *
 * It is private to ONE run on purpose (M1): the run used to claim and watch the
 * product-wide `altTextLockId`, so any later alt save of the same product moved
 * the timestamp and aborted every earlier run mid-locale, whatever images each
 * of them covered - and what the aborted run had not reached landed in no list.
 * The run now claims this key (nobody else ever asks for it), marks the
 * per-medium keys of the images it covers (`mediaAltLockId`) and watches those
 * per ENTRY, so a later save of image 2 leaves image 1's run alone while a
 * later save of image 1 still supersedes the run translating its older text.
 */
export function altRunLockId(productId: string): string {
  altRunCounter += 1;
  return `${altTextLockId(productId)}:run:${Date.now().toString(36)}${altRunCounter.toString(36)}`;
}

/**
 * The key the PRODUCT SYNC's shield asks for beside `altTextLockId` — marked by
 * every alt repair, watched by no repair. A per-medium repair must still keep
 * the `products/update` sync from rewriting the alt-translation cache from a
 * read-back that has not caught up, without claiming the product-wide lock a
 * product-editor run is watching.
 */
export function altTextSyncShieldId(productId: string): string {
  return `${productId}#altTextShield`;
}

/**
 * The claim keys of an alt repair over `mediaIds` of one product (M1) - the ONE
 * place that decides them, for the product editor's save, the per-image saves,
 * the bulk groups and the external-change entrance alike:
 *  - `lockId`: the run's own claim. A caller that names one (a per-image save
 *    passes `mediaAltLockId`) keeps it; every other run gets a PRIVATE key that
 *    nobody else claims, so a sibling's save can no longer abort it;
 *  - `alsoMark`: the product sync's shield and the per-medium keys of the images
 *    covered, marked wherever the claim is - which is how a later save of the
 *    SAME image supersedes this run;
 *  - `entryLockOf`: the per-medium key a run watches for each of its entries.
 */
export function altRepairLocks(productId: string, mediaIds: readonly string[], lockId?: string) {
  return {
    lockId: lockId ?? altRunLockId(productId),
    alsoMark: [altTextSyncShieldId(productId), ...mediaIds.map((mediaId) => mediaAltLockId(productId, mediaId))],
    entryLockOf: (mediaId: string) => mediaAltLockId(productId, mediaId),
  };
}

/** A product's options, option values and metafields. */
export function subResourceLockId(productId: string): string {
  return `${productId}#subResources`;
}

/**
 * The run key of the EXTERNAL sub-resource entrance (options, option values,
 * metafields changed outside the app). Deliberately NOT `subResourceLockId`:
 * that one also shields the product's FIELD translation cache
 * (`productTranslationCacheShielded`), and an option edited in the admin must
 * not freeze the title's cache for 30 s. This key is asked only by the
 * sub-resource rewrite's shield; the run still watches each sub-resource GID
 * it writes, which the options & metafields card marks on every save.
 */
export function subResourceExternalRunLockId(productId: string): string {
  return `${productId}#subResourcesExternal`;
}

/**
 * The key the PRODUCT SYNC's shield asks for beside `subResourceLockId` —
 * marked by every INTERACTIVE sub-resource write or clear (the card's save,
 * its translate buttons, translate-to-all, "clear all", a primary save's
 * purge), watched by NO repair. Same shape as `altTextSyncShieldId`, for the
 * same reason seen from the merchant's side: those writes mark each
 * sub-resource GID (which the repairs watch, so a hand-written value wins) but
 * nothing the sync asks for, so a `products/update` sync landing seconds later
 * rewrote the option/metafield translation cache from a Shopify read taken
 * before the write — a just-translated option vanished from the card, a
 * just-cleared one came back. Marking `subResourceLockId` instead would ABORT
 * a running detached re-translation of the whole group over one translate
 * button, which is why this is a key of its own.
 */
export function subResourceSyncShieldId(productId: string): string {
  return `${productId}#subResourcesShield`;
}

/** A collection's / article's featured-image alt. */
export function featuredAltLockId(parentId: string): string {
  return `${parentId}#featuredAlt`;
}

/**
 * The same surface written on a MARKET layer — a key only the SYNCS ask for.
 *
 * The mark answers two different questions and they disagree about layers. A
 * REPAIR writes global rows only, so a market override can never collide with
 * it, and a mark it can see would abort a run it does not conflict with,
 * leaving that run's remaining entries in neither list — neither refreshed nor
 * removed. The SYNCS have the opposite need: their translation-cache rewrite
 * deletes every layer it fetched and re-inserts from a read Shopify may not be
 * consistent on yet, so a market translation saved a second ago has to shield
 * itself just as a global one does.
 *
 * So a market write marks THIS key instead, and every sync shield asks for it
 * beside the plain one. Answering the conflict by marking nothing (the first
 * cut) silently gave the market layer back the bug the whole module exists to
 * prevent.
 */
export function marketLayerLockId(lockId: string): string {
  return `${lockId}#market`;
}
