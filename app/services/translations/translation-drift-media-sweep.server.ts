/**
 * The drift sweep's MEDIA_IMAGE pass ("Stufe 2" of the auto-translation gaps
 * report, Paket 5): the alt texts of EVERY image of the shop - product images
 * and media-library files - noticed when they changed outside this app and the
 * `products/update` webhook (Paket 3) did not see it.
 *
 * Why a pass of its own and not an entry in `SCANNED_TYPES`: that sweep reads
 * a locale alias per language inside every node and caps handovers per TYPE,
 * which is right for a few hundred pages and wrong for thousands of images that
 * carry ONE key. Here the page query reads `translatableContent` ONLY (no
 * language aliases), the languages of the few images that moved are read in a
 * second, small step, and the handover is grouped per PRODUCT.
 *
 * What it shares with Paket 3 - on purpose, nothing is a copy:
 *  - the BASELINE: one `PrimaryDigestBaseline` row per MediaImage GID,
 *    `{ alt: digest }` (media-alt-baseline.server.ts). A move proven by the
 *    webhook is not proven again here (the webhook's claim advanced the row)
 *    and the other way round.
 *  - the REPAIR: a product's images go through `reconcileExternalAltChanges`
 *    (external-alt-sync.server.ts) - rule one, fill-only plus a refresh of what
 *    Shopify flags outdated, the brake in its order, the claim and every path
 *    that takes it back, `neverPurge`, the market-override allowlist, the
 *    per-image locks - and a library file through the same function with
 *    `library: true` (resource type MediaImage, the `ContentTranslation`
 *    mirror, the file's own GID as lock, the Paket 4 target shape). No second
 *    implementation of any decision lives in this file.
 *
 * What is decided HERE, and only here:
 *  - RULE ONE. An image with no stored digest is only SEEDED (create-only);
 *    nothing is translated. A shop this sweep was not looking at (the caller's
 *    `baselineOnly`: switch off, plan below Max, never swept, last sweep more
 *    than three due windows old) gets a BASELINE-ONLY pass, and because the
 *    pass can span several nights (below) that mode CONTINUES until one pass
 *    has covered every image, or the images the later nights reach would be
 *    compared against months-old digests and replayed as fresh evidence.
 *  - A failed POLICY read writes and hands over nothing. A failed LANGUAGE
 *    read of the second step holds every image of that chunk (no handover, no
 *    baseline write): the pass can afford to wait a night, and an image it
 *    could not read in one language is not an image that is empty there.
 *  - An image no cache can place (no `ProductImage` row, and no library row
 *    that says anything but `product`) is neither product nor library file:
 *    its translations could not be mirrored where any editor looks, so
 *    NOTHING is translated and the baseline is HELD (untouched): the caches may
 *    only lag, and the move is proven again the next night. Such images take no
 *    unit, no cap slot and no language read - they are only looked at.
 *  - The NIGHTLY CAP is the merchant's own daily limit where one is set
 *    (`autoTranslateDailyLimit`, the REMAINING part of today's budget, up to
 *    `MEDIA_HANDOVERS_WITH_LIMIT_MAX`), otherwise `MEDIA_HANDOVERS_UNLIMITED`.
 *    Units are PRODUCTS (all moved images of a product are one detached run and
 *    one unit of the limit) and library files; 2600 changed images over ~400
 *    products are ~10 nights without a limit, not ~100 as a per-image cap
 *    would be. Leftovers are not lost: their baseline is untouched, so they
 *    come out of the next night's comparison again. Candidates new or changed
 *    since an earlier night go first, repeats rotate (least recently handed
 *    first), and a unit handed over with the SAME stale entries
 *    `MAX_SAME_SIGNATURE_HANDOVERS` nights in a row is not handed over again
 *    until they change (a provider that keeps refusing one image must not cost
 *    an AI request every night; process-local memory, a restart forgets it).
 *
 * COST of one page: `translatableResources(first: 250)` reading
 * `translatableContent { key value digest }` (measured without `value`, which
 * is a plain string of the same entry). MEASURED 2026-11-30
 * (CP_MESSBERICHT_2026-11-30.md, B3): requested 24 and actual 24 points per
 * 250-node page (the last, shorter page actual 12), and
 * `translatableResourcesByIds` with 250 ids and ONE locale 24 too - Shopify
 * charges per NODE (about a tenth of a point each), not per list entry. The
 * first estimate here, 2 + 250 * 3 = 752 per page, was roughly 30 times too
 * high. It limited nothing (the page size is the connection's own maximum of
 * 250 and the smaller slices are a failure ladder, not a budget), so only the
 * pin changed: `mediaSweepPageCost` is now a conservative bound over the
 * measurement (`ceil(nodes / 10)`), still far below the 1000-point ceiling.
 * The measured shop (3856 nodes = 16 pages) walks in ONE night under
 * `MEDIA_SWEEP_MAX_PAGES` (20 pages = 5000 images); the budget is not pushed.
 *
 * CURSOR. A night walks at most `MEDIA_SWEEP_MAX_PAGES` pages (5000 images).
 * Where the shop has more, the end cursor is kept in a `PrimaryDigestBaseline`
 * row of its own (`resourceType "SweepCursor"`; no schema change, GDPR deletes
 * it with the shop's rows) and the next night continues there. What has been
 * compared is recorded in the baselines, never by the cursor itself, with two
 * consequences. (1) Moved images the nightly cap left over sit on pages the
 * walk has passed, so the cursor is PINNED to the start of the first page that
 * still holds one (only cap leftovers pin; a unit given up, held, refused or
 * unplaceable never does, and every night hands over at least `cap` units, so
 * the pin cannot loop). (2) The MODE is part of the row: a baseline-only epoch
 * is marked before its first baseline is touched and lives until a pass reaches
 * the end, so a failed page read, a refused cursor or an unreadable row can
 * never turn the next night into a normal pass against months-old digests - a
 * failed read ends the night and leaves the row alone, a cursor that fails
 * `MAX_CURSOR_FAILURES` nights in a row restarts the walk IN THE SAME MODE, and
 * an unreadable row means a record-only night. Reaching the end (with no pin)
 * clears the row, so the next night starts a new cycle.
 *
 * The MARKET layer is deliberately not read (like the content sweep): the
 * override purge is an allowlist of overrides this look READ (owner decision
 * 2026-11-30: those of the languages a proven move treats), and with no market
 * rows in hand the allowlist is empty - nothing is purged, never blindly. The
 * webhook path (which reads every layer) covers overrides.
 *
 * MEASURED 2026-11-30 (CP_MESSBERICHT_2026-11-30.md, B3): `MEDIA_IMAGE` pages
 * the shop's WHOLE image library - 3854 of 3854 image files, the 535 without a
 * product included (4 of them with an alt) - and the walk is complete
 * (`hasNextPage: false` on the 16th page). Two of the 3856 ids are NOT images
 * (one `MediaImage` gid resolves to an `ExternalVideo` with an empty
 * `translatableContent`, one answers `node: null`): such a node carries no
 * `alt` entry and is skipped as no evidence, with no baseline written. NOT
 * measured: whether it includes images the Files API reports in states other
 * than READY. A permanent silent no-op is the one outcome a sweep may never
 * have: a pass that sees images and places none of them in either cache says
 * so in the log.
 */

import { createHash } from "node:crypto";
import type { ShopifyApiGateway } from "../shopify-api-gateway.service";
import { logger } from "../../utils/logger.server";
import {
  claimBaselineDigests,
  isMediaImageGid,
  loadMediaAltBaselines,
  MEDIA_ALT_KEY,
  seedMediaAltBaselines,
} from "./media-alt-baseline.server";
import { isLibraryUsageKind } from "./library-alt-repair.server";
import {
  MAX_SAME_SIGNATURE_HANDOVERS,
  isValueSurfaceDisabled,
  type ValueScanResult,
} from "./translation-drift-value-surfaces.server";

const MEDIA_TYPE = "MEDIA_IMAGE";

export const MEDIA_SWEEP_PAGE_SIZE = 250;
export const MEDIA_SWEEP_MAX_PAGES = 20;
/** Units (products + library files) handed over per night with no merchant limit. */
export const MEDIA_HANDOVERS_UNLIMITED = 40;
/** Ceiling per night where the merchant's own daily limit decides (the remaining part of it). */
export const MEDIA_HANDOVERS_WITH_LIMIT_MAX = 100;
/** Images the second step reads languages for in one query. */
const BY_IDS_CHUNK = 250;

const CURSOR_ROW_ID = "sweep-cursor:MEDIA_IMAGE";
const CURSOR_ROW_TYPE = "SweepCursor";

/** The static cost estimate of one MEDIA_IMAGE page, for the test that pins the ceiling. */
export function mediaSweepPageCost(
  pageSize: number = MEDIA_SWEEP_PAGE_SIZE,
): number {
  // MEASURED 24 points for 250 nodes (see the header); ceil(250 / 10) = 25 is the bound.
  return Math.ceil(pageSize / 10);
}

/** The nightly cap: the merchant's remaining daily limit where set, else the fixed one. */
export function mediaHandoverCap(limit: number | null, used: number): number {
  if (limit === null) return MEDIA_HANDOVERS_UNLIMITED;
  return Math.max(0, Math.min(MEDIA_HANDOVERS_WITH_LIMIT_MAX, limit - used));
}

interface MediaNode {
  resourceId: string;
  translatableContent: Array<{
    key: string;
    value: string | null;
    digest: string | null;
  }> | null;
}

interface MovedImage {
  mediaId: string;
  value: string;
  digest: string;
  /** The digest the baseline held (what a conditional advance expects). */
  previous: string;
  /** Index of the page of tonight's walk this image was read on (see the cursor pin). */
  pageIndex?: number;
}

interface Unit {
  /** Product GID, or the library file's own GID. */
  key: string;
  library: boolean;
  title: string;
  media: MovedImage[];
  signature: string;
}

interface HandedEntry {
  signature: string;
  at: number;
  streak: number;
  /** Nights the unit was chosen but held for an unreadable language: it rotates behind the others. */
  held?: number;
}
/** Per shop: the signature of every unit handed over earlier. Order hint and give-up memory only. */
const handedMemory = new Map<string, Map<string, HandedEntry>>();
let handoverClock = 0;

/** Test seam. */
export function clearMediaHandoverMemory(): void {
  handedMemory.clear();
}

function signatureOf(media: readonly MovedImage[]): string {
  return createHash("sha1")
    .update(
      media
        .map((m) => `${m.mediaId}/${m.digest}`)
        .sort()
        .join("|"),
    )
    .digest("hex");
}

function utcDay(): string {
  return new Date().toISOString().slice(0, 10);
}

interface CursorState {
  /** Where the next night continues; `null` = from the beginning. */
  cursor: string | null;
  /** The pass in progress records baselines only (see the header). */
  baselineOnly: boolean;
  /** Nights in a row the page `failedAt` failed to read. */
  failures: number;
  /** The start cursor of the page that failed ("" = the first page); `null` = none. */
  failedAt?: string | null;
}

/** Failed nights at one page before the sweep gives that page up (see `persistCursor`). */
const MAX_CURSOR_FAILURES = 3;
/** The page sizes tried for one page before it counts as failed: a smaller slice may succeed where 250 nodes do not. */
const PAGE_SIZE_LADDER = [MEDIA_SWEEP_PAGE_SIZE, 50, 10];

export async function scanMediaImages(params: {
  gateway: ShopifyApiGateway;
  shop: string;
  foreignLocales: readonly string[];
  /** The language the alts are written in; without it nothing can be translated. */
  primaryLocale: string;
  baselineOnly?: boolean;
  /** A managed stand-down the caller's earlier passes already saw. */
  standDown?: boolean;
  /** Test seam. */
  reconcile?: typeof import("./external-alt-sync.server").reconcileExternalAltChanges;
}): Promise<ValueScanResult> {
  const { gateway, shop, foreignLocales, primaryLocale } = params;
  const result: ValueScanResult = {
    changed: 0,
    handed: 0,
    failedTypes: [],
    truncatedTypes: [],
    queriedTypes: [],
    managedStandDown: params.standDown ?? false,
  };
  if (foreignLocales.length === 0 || !primaryLocale) return result;
  if (isValueSurfaceDisabled("media_image")) return result;

  try {
    await run();
  } catch (error: unknown) {
    if (!result.failedTypes.includes(MEDIA_TYPE))
      result.failedTypes.push(MEDIA_TYPE);
    logger.warn(
      "[DriftScan] MEDIA_IMAGE sweep failed - the images stay unchecked tonight",
      {
        context: "DriftScan",
        shop,
        error: error instanceof Error ? error.message : String(error),
      },
    );
  }
  return result;

  async function run(): Promise<void> {
    const { db } = await import("../../db.server");
    const reconcile =
      params.reconcile ??
      (await import("./external-alt-sync.server")).reconcileExternalAltChanges;

    // The policy, once, and only where a handover is possible. A FAILED read
    // (`DEFAULT_POLICY`) writes nothing at all: advancing a baseline on it would
    // swallow moves the next night could still prove.
    let policy: Awaited<
      ReturnType<
        typeof import("./translation-change-policy.server").loadTranslationChangePolicy
      >
    > | null = null;
    if (!params.baselineOnly) {
      const { loadTranslationChangePolicy, DEFAULT_POLICY } =
        await import("./translation-change-policy.server");
      const loaded = await loadTranslationChangePolicy(shop);
      if (loaded === DEFAULT_POLICY) {
        result.failedTypes.push(MEDIA_TYPE);
        logger.warn(
          "[DriftScan] MEDIA_IMAGE sweep skipped - the policy could not be read",
          { context: "DriftScan", shop },
        );
        return;
      }
      policy = loaded;
    }

    const stored = await readCursor();
    // An UNREADABLE row is a row whose mode is unknown, and writing anything
    // over it could replace a normal-mode row with an epoch (or the reverse):
    // the night ends, reported, with NOTHING written.
    if (stored === "error") {
      result.failedTypes.push(MEDIA_TYPE);
      logger.warn(
        "[DriftScan] MEDIA_IMAGE sweep skipped - its cursor row could not be read",
        { context: "DriftScan", shop },
      );
      return;
    }
    const storedRow = stored;
    // The mode of a pass in progress wins over the caller's: a baseline-only
    // pass that did not reach the end must finish before moves are proven.
    let baselineOnly =
      params.baselineOnly === true || !!storedRow?.baselineOnly;
    if (policy && !policy.autoTranslateExternalChanges) baselineOnly = true;
    // A NEW baseline-only epoch (the caller says so, or the policy forces it)
    // restarts the walk from the beginning: a normal-mode cursor must not carry
    // on in it.
    const startCursor: string | null =
      baselineOnly && !storedRow?.baselineOnly
        ? null
        : (storedRow?.cursor ?? null);
    let cursor: string | null = startCursor;
    // The epoch is marked BEFORE the first baseline is touched: a night that
    // dies half way must not leave the next one comparing against old digests.
    if (baselineOnly && !storedRow?.baselineOnly) {
      if (
        !(await writeCursor({ cursor: null, baselineOnly: true, failures: 0 }))
      ) {
        throw new Error(
          "the baseline-only marker of the MEDIA_IMAGE sweep could not be stored",
        );
      }
    }
    const pageStarts: Array<string | null> = [];

    result.queriedTypes.push(MEDIA_TYPE);
    const moved: MovedImage[] = [];
    let seen = 0;
    let reachedEnd = false;
    let pages = 0;
    let failedPage: { start: string | null; error: unknown } | null = null;

    for (; pages < MEDIA_SWEEP_MAX_PAGES; pages++) {
      let page: { nodes: MediaNode[]; next: string | null };
      pageStarts[pages] = cursor;
      try {
        page = await fetchPageResilient(cursor);
      } catch (error: unknown) {
        // The pages BEFORE this one are still evaluated and their cursor state
        // persisted (below); only this page is counted as failed, per page.
        failedPage = { start: cursor, error };
        break;
      }
      const candidates = page.nodes
        .map((node) => {
          const alt = node.translatableContent?.find(
            (item) => item.key === MEDIA_ALT_KEY,
          );
          return {
            id: node.resourceId,
            value: alt?.value ?? "",
            digest: alt?.digest ?? "",
          };
        })
        // MEASURED 2026-11-30 (CP_MESSBERICHT_2026-11-30.md, "leerer Wert"):
        // an image WITHOUT an alt does list the entry, `{ key: "alt", value:
        // "", digest: sha256("") }` - an empty value is distinguishable from an
        // unread node (no entry at all: an ExternalVideo behind a MediaImage
        // gid, a null node: both have no digest and are filtered here). An
        // empty text is never translated and never SEEDED as a baseline; where
        // a baseline exists and differs it is a CLEARED alt (owner decision
        // 2026-11-30), handed over like any moved image and removed there.
        // An EMPTY text is kept as a candidate only when its digest can be
        // compared with a stored baseline below (a cleared alt: removal-only
        // hand-over, see cleared-text-removal.server.ts); it is never seeded.
        .filter((c) => isMediaImageGid(c.id) && !!c.digest);
      seen += candidates.length;

      if (candidates.length > 0) {
        // The page's baselines in ONE query. A failed read throws and fails the
        // sweep: going on would write baselines over ones it could not compare.
        const baselines = await loadMediaAltBaselines(
          shop,
          candidates.map((c) => c.id),
          db,
        );
        if (baselines === null)
          throw new Error("the media alt baselines could not be read");
        const unseen = candidates.filter((c) => !baselines.has(c.id) && !!c.value.trim());
        if (unseen.length > 0)
          await seedMediaAltBaselines(
            shop,
            unseen.map((c) => ({ mediaId: c.id, digest: c.digest })),
            db,
          );
        for (const c of candidates) {
          const previous = baselines.get(c.id);
          if (previous === undefined || previous === c.digest) continue;
          if (baselineOnly) {
            await advance({
              mediaId: c.id,
              value: c.value,
              digest: c.digest,
              previous,
            });
          } else if (
            moved.length <
            MEDIA_SWEEP_MAX_PAGES * MEDIA_SWEEP_PAGE_SIZE
          ) {
            moved.push({
              mediaId: c.id,
              value: c.value,
              digest: c.digest,
              previous,
              pageIndex: pages,
            });
          }
        }
      }
      if (!page.next) {
        reachedEnd = true;
        pages++;
        break;
      }
      cursor = page.next;
    }

    // Where the cursor goes is decided AFTER the hand-over (see `persistCursor`):
    // it must not move past a page whose moved images are still waiting.
    let pinPage: number | null = null;
    if (!baselineOnly && moved.length > 0) await handOver();
    await persistCursor();
    if (failedPage) {
      result.failedTypes.push(MEDIA_TYPE);
      logger.warn(
        "[DriftScan] MEDIA_IMAGE page could not be read - the pages before it were evaluated",
        {
          context: "DriftScan",
          shop,
          page: pages,
          error:
            failedPage.error instanceof Error
              ? failedPage.error.message
              : String(failedPage.error),
        },
      );
    }
    logger.info("[DriftScan] MEDIA_IMAGE swept", {
      context: "DriftScan",
      shop,
      seen,
      moved: moved.length,
      baselineOnly,
      pages,
      pinned: pinPage !== null,
      continues: !reachedEnd || pinPage !== null,
    });
    return;

    /**
     * The cursor for tomorrow. Normally the end of tonight's walk (or "from the
     * beginning" when the walk reached the end). But moved images left over by
     * the nightly cap sit on pages the walk has already passed: moving on would
     * leave them until a whole cycle later, so the cursor stays at the START of
     * the first page that still holds one (`pinPage`). No endless loop: only
     * units the cap left out count - a unit given up, held for an unreadable
     * language, refused by a managed stand-down or unplaceable is never pinned -
     * and every night hands over at least `cap` units, whose baselines advance.
     */
    async function persistCursor(): Promise<void> {
      const pinAt =
        pinPage !== null ? (pageStarts[pinPage] ?? null) : undefined;
      if (failedPage) {
        // Per PAGE (the first one included): the counter belongs to the page
        // that failed and survives a pin or a restart in front of it.
        const key = failedPage.start ?? "";
        const failures =
          (storedRow?.failedAt === key ? storedRow.failures : 0) + 1;
        if (failures < MAX_CURSOR_FAILURES) {
          await writeCursor({
            cursor: pinAt !== undefined ? pinAt : failedPage.start,
            baselineOnly: pinAt !== undefined ? false : baselineOnly,
            failures,
            failedAt: key,
          });
          return;
        }
        // Given up. A smaller slice of the page was tried already, and its
        // successor's cursor cannot be known without reading it, so the page
        // cannot be skipped. In a baseline-only epoch the epoch stays OPEN (a
        // record-only sweep is safe; closing it would let the pages behind this
        // one be compared with months-old digests). In a normal pass the walk is
        // ended and the next cycle starts from the beginning: the images behind
        // this page are not provable until it reads again (KNOWN_ISSUES).
        logger.warn(
          "[DriftScan] MEDIA_IMAGE page failed repeatedly - given up for this cycle",
          { context: "DriftScan", shop, baselineOnly },
        );
        if (baselineOnly) {
          await writeCursor({
            cursor: failedPage.start,
            baselineOnly: true,
            failures: MAX_CURSOR_FAILURES,
            failedAt: key,
          });
        } else if (pinAt !== undefined) {
          await writeCursor({
            cursor: pinAt,
            baselineOnly: false,
            failures: 0,
          });
        } else await writeCursor(null);
        return;
      }
      if (pinAt !== undefined) {
        await writeCursor({ cursor: pinAt, baselineOnly: false, failures: 0 });
        return;
      }
      if (reachedEnd) await writeCursor(null);
      else await writeCursor({ cursor, baselineOnly, failures: 0 });
    }

    async function handOver(): Promise<void> {
      // --- Who owns the images that moved ------------------------------------
      const ids = moved.map((m) => m.mediaId);
      const productRows = (await db.productImage.findMany({
        where: { mediaId: { in: ids }, product: { shop } },
        select: {
          mediaId: true,
          productId: true,
          product: { select: { title: true } },
        },
      })) as Array<{
        mediaId: string | null;
        productId: string;
        product?: { title?: string | null } | null;
      }>;
      const productOf = new Map<string, { productId: string; title: string }>();
      for (const row of productRows) {
        if (!row.mediaId) continue;
        const known = productOf.get(row.mediaId);
        // One MediaImage may be cached under several products: it is ONE Shopify
        // resource, and the repair's mirror writes every product's row of it, so
        // any one product is a correct owner - the smallest id, so that the same
        // one is chosen every night.
        if (!known || row.productId < known.productId) {
          productOf.set(row.mediaId, {
            productId: row.productId,
            title: row.product?.title ?? "",
          });
        }
      }
      const rest = ids.filter((id) => !productOf.has(id));
      const libraryRows =
        rest.length > 0
          ? ((await db.mediaLibraryImage.findMany({
              where: { shop, id: { in: rest } },
              select: { id: true, usageKind: true, filename: true },
            })) as Array<{
              id: string;
              usageKind?: string | null;
              filename?: string | null;
            }>)
          : [];
      const libraryOf = new Map(
        libraryRows
          .filter((row) => isLibraryUsageKind(row.usageKind))
          .map((row) => [row.id, row.filename || row.id]),
      );

      const unitsByKey = new Map<string, Unit>();
      const unplaced: MovedImage[] = [];
      for (const image of moved) {
        const product = productOf.get(image.mediaId);
        const key = product
          ? product.productId
          : libraryOf.has(image.mediaId)
            ? image.mediaId
            : null;
        if (key === null) {
          unplaced.push(image);
          continue;
        }
        const unit = unitsByKey.get(key) ?? {
          key,
          library: !product,
          title: product
            ? product.title || key
            : (libraryOf.get(image.mediaId) as string),
          media: [],
          signature: "",
        };
        unit.media.push(image);
        unitsByKey.set(key, unit);
      }
      for (const unit of unitsByKey.values())
        unit.signature = signatureOf(unit.media);
      if (unplaced.length > 0) {
        // Neither product media nor a library file in any cache: nothing to
        // mirror the translations into where an editor would look. Only the
        // baseline moves (conditionally), see the header.
        // HELD, not advanced: the caches may simply lag, and the move is proven
        // again tomorrow. They are only read - no unit, no cap slot, no language read.
        logger.info(
          "[DriftScan] MEDIA_IMAGE images no cache can place - held, baseline untouched",
          {
            context: "DriftScan",
            shop,
            count: unplaced.length,
          },
        );
      }
      if (
        seen > 0 &&
        unitsByKey.size === 0 &&
        unplaced.length === moved.length
      ) {
        logger.warn(
          "[DriftScan] No moved MEDIA_IMAGE matched a cache - check the id spelling or the media sync",
          {
            context: "DriftScan",
            shop,
            moved: moved.length,
          },
        );
      }
      result.changed += unitsByKey.size;
      if (unitsByKey.size === 0) return;

      // --- The cap and the order --------------------------------------------
      const policyNow = policy!;
      let used = 0;
      if (policyNow.autoTranslateDailyLimit !== null) {
        try {
          const row = await db.autoTranslateFillBudget.findUnique({
            where: { shop_day: { shop, day: utcDay() } },
            select: { used: true },
          });
          used = row?.used ?? 0;
        } catch {
          // Unreadable: the reservation inside the repair is the authority.
          used = 0;
        }
      }
      const cap = mediaHandoverCap(policyNow.autoTranslateDailyLimit, used);
      const before = handedMemory.get(shop) ?? new Map<string, HandedEntry>();
      const isRepeat = (u: Unit) =>
        before.get(u.key)?.signature === u.signature;
      const givenUp = (u: Unit) =>
        isRepeat(u) &&
        before.get(u.key)!.streak >= MAX_SAME_SIGNATURE_HANDOVERS;
      const all = [...unitsByKey.values()];
      for (const unit of all) {
        if (givenUp(unit)) {
          logger.warn(
            "[DriftScan] An image unit keeps coming back with the same stale alt - not handed over again until it changes",
            {
              context: "DriftScan",
              shop,
              unit: unit.key,
              nights: before.get(unit.key)!.streak,
            },
          );
        }
      }
      const ordered = [
        ...all.filter((u) => !isRepeat(u)),
        ...all
          .filter((u) => isRepeat(u) && !givenUp(u))
          .sort(
            (a, b) =>
              (before.get(a.key)!.held ?? 0) - (before.get(b.key)!.held ?? 0) ||
              before.get(a.key)!.at - before.get(b.key)!.at,
          ),
      ];
      // The units the cap leaves out stay on pages the walk has passed: the
      // cursor is pinned to the first of those pages (see `persistCursor`).
      if (cap > 0 && !result.managedStandDown) {
        const leftoverPages = ordered
          .slice(cap)
          .flatMap((u) => u.media.map((m) => m.pageIndex))
          .filter((index): index is number => typeof index === "number");
        if (leftoverPages.length > 0) pinPage = Math.min(...leftoverPages);
      }
      if (cap === 0) {
        logger.info(
          "[DriftScan] MEDIA_IMAGE handover skipped - the merchant's daily limit is spent",
          { context: "DriftScan", shop },
        );
        return;
      }
      const chosen = result.managedStandDown ? [] : ordered.slice(0, cap);
      if (chosen.length === 0) return;

      // --- The languages of the images that moved, and only those ------------
      const chosenMedia = chosen.flatMap((u) => u.media.map((m) => m.mediaId));
      const read = await readTranslations(chosenMedia);

      const clock = ++handoverClock;
      const handedNow = new Set<string>();
      const stoodDown = new Set<string>();
      const heldNow = new Set<string>();
      const limitRefused = new Set<string>();
      let limitSpentNow = false;
      for (const unit of chosen) {
        if (result.managedStandDown || limitSpentNow) break;
        // A language of this unit that could not be read holds the whole unit.
        if (unit.media.some((m) => read.unreadMedia.has(m.mediaId))) {
          logger.info(
            "[DriftScan] A MEDIA_IMAGE unit is held - its translations could not be read tonight",
            {
              context: "DriftScan",
              shop,
              unit: unit.key,
            },
          );
          heldNow.add(unit.key);
          continue;
        }
        result.handed++;
        handedNow.add(unit.key);
        const outcome = await reconcile({
          client: gateway as never,
          shop,
          productId: unit.key,
          productTitle: unit.title,
          content: new Map(
            unit.media.map((m) => [
              m.mediaId,
              { value: m.value, digest: m.digest },
            ]),
          ),
          translations: read.rows.filter((row) =>
            unit.media.some((m) => m.mediaId === row.mediaId),
          ),
          foreignLocales,
          unreadLocales: [],
          primaryLocale,
          ...(unit.library ? { library: true } : {}),
        });
        if (outcome?.managedStandDown) {
          // Shop-wide and settles nothing: the rest is left exactly as it is.
          result.managedStandDown = true;
          stoodDown.add(unit.key);
        }
        if (outcome?.limitRefused) {
          // The merchant's daily limit refused it: not a failed night either,
          // and every further unit would be refused the same way.
          limitSpentNow = true;
          limitRefused.add(unit.key);
        }
      }
      // A stand-down seen now means the leftovers cannot be handed over
      // tomorrow either: no pin (it would stall the walk).
      if (result.managedStandDown) pinPage = null;

      const remembered = new Map<string, HandedEntry>();
      for (const unit of all) {
        if (handedNow.has(unit.key)) {
          const prior = isRepeat(unit) ? before.get(unit.key)!.streak : 0;
          // A refusal is not a failed night: it does not count.
          remembered.set(unit.key, {
            signature: unit.signature,
            at: clock,
            streak:
              stoodDown.has(unit.key) || limitRefused.has(unit.key)
                ? prior
                : prior + 1,
          });
        } else if (heldNow.has(unit.key)) {
          // Held for an unreadable language: nothing was handed over, so it is
          // no failed night, but it goes BEHIND the others from now on and
          // cannot hold a slot of the cap night after night.
          const prior = isRepeat(unit) ? before.get(unit.key)! : null;
          remembered.set(unit.key, {
            signature: unit.signature,
            at: clock,
            streak: prior?.streak ?? 0,
            held: (prior?.held ?? 0) + 1,
          });
        } else if (isRepeat(unit))
          remembered.set(unit.key, before.get(unit.key)!);
      }
      if (remembered.size === 0) handedMemory.delete(shop);
      else handedMemory.set(shop, remembered);
      logger.info("[DriftScan] MEDIA_IMAGE units handed over", {
        context: "DriftScan",
        shop,
        units: all.length,
        handed: handedNow.size,
        cap,
      });
    }
  }

  /** Record a seen digest over the one the baseline held (compare-and-swap; a newer one survives). */
  async function advance(image: MovedImage): Promise<void> {
    const { db } = await import("../../db.server");
    await claimBaselineDigests(
      shop,
      image.mediaId,
      { [MEDIA_ALT_KEY]: image.previous },
      { [MEDIA_ALT_KEY]: image.digest },
      db,
    );
  }

  /** `null` = no row, `"error"` = the row could not be read (its mode is then unknown). */
  async function readCursor(): Promise<CursorState | null | "error"> {
    try {
      const { db } = await import("../../db.server");
      const row = (await db.primaryDigestBaseline.findFirst({
        where: { shop, resourceId: CURSOR_ROW_ID },
        select: { digests: true },
      })) as { digests?: unknown } | null;
      if (!row) return null;
      const digests = row.digests as
        | {
            cursor?: unknown;
            baselineOnly?: unknown;
            failures?: unknown;
            failedAt?: unknown;
          }
        | null
        | undefined;
      return {
        cursor:
          typeof digests?.cursor === "string" && digests.cursor
            ? digests.cursor
            : null,
        baselineOnly: digests?.baselineOnly === true,
        failures: typeof digests?.failures === "number" ? digests.failures : 0,
        failedAt:
          typeof digests?.failedAt === "string" ? digests.failedAt : null,
      };
    } catch {
      return "error";
    }
  }

  /**
   * Store the state (`null`, or a state with no cursor and no baseline-only
   * mode, deletes the row). Answers whether it was stored: a lost WRITE of a
   * baseline-only marker aborts the night (see the call site).
   */
  async function writeCursor(state: CursorState | null): Promise<boolean> {
    try {
      const { db } = await import("../../db.server");
      if (!state || (!state.cursor && !state.baselineOnly && !state.failures)) {
        await db.primaryDigestBaseline.deleteMany({
          where: { shop, resourceId: CURSOR_ROW_ID },
        });
        return true;
      }
      const digests = {
        cursor: state.cursor,
        baselineOnly: state.baselineOnly,
        failures: state.failures,
        failedAt: state.failedAt ?? null,
      };
      await db.primaryDigestBaseline.upsert({
        where: { shop_resourceId: { shop, resourceId: CURSOR_ROW_ID } },
        create: {
          shop,
          resourceId: CURSOR_ROW_ID,
          resourceType: CURSOR_ROW_TYPE,
          digests,
        },
        update: { digests },
      });
      return true;
    } catch (error: unknown) {
      logger.warn("[DriftScan] Could not store the MEDIA_IMAGE cursor", {
        context: "DriftScan",
        shop,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /** One page, with smaller slices as the fallback: the first size that answers wins. */
  async function fetchPageResilient(
    after: string | null,
  ): Promise<{ nodes: MediaNode[]; next: string | null }> {
    let last: unknown;
    for (const size of PAGE_SIZE_LADDER) {
      try {
        return await fetchPage(after, size);
      } catch (error: unknown) {
        last = error;
      }
    }
    throw last;
  }

  async function fetchPage(
    after: string | null,
    first: number = MEDIA_SWEEP_PAGE_SIZE,
  ): Promise<{ nodes: MediaNode[]; next: string | null }> {
    const response = await gateway.graphql(
      `#graphql
        query mediaImageDriftSweep($first: Int!, $after: String) {
          translatableResources(first: $first, after: $after, resourceType: MEDIA_IMAGE) {
            edges {
              node {
                resourceId
                translatableContent { key value digest }
              }
            }
            pageInfo { hasNextPage endCursor }
          }
        }`,
      { variables: { first, after } },
    );
    const payload = (await response.json()) as {
      data?: {
        translatableResources?: {
          edges?: Array<{ node: MediaNode }> | null;
          pageInfo?: {
            hasNextPage?: boolean;
            endCursor?: string | null;
          } | null;
        } | null;
      };
      errors?: Array<{ message?: string }>;
    };
    if (payload.errors?.length)
      throw new Error(payload.errors[0]?.message || "GraphQL error");
    const connection = payload.data?.translatableResources;
    if (!connection)
      throw new Error(
        "translatableResources(MEDIA_IMAGE) answered without a connection",
      );
    return {
      nodes: (connection.edges ?? []).map((edge) => edge.node),
      next: connection.pageInfo?.hasNextPage
        ? (connection.pageInfo.endCursor ?? null)
        : null,
    };
  }

  /**
   * The GLOBAL translations of exactly the images that moved, one query per
   * (locale, chunk of 250). A (locale, chunk) that fails marks every image of
   * the chunk unread - the unit is held, never filled over an unread language.
   */
  async function readTranslations(mediaIds: readonly string[]): Promise<{
    rows: Array<{
      mediaId: string;
      locale: string;
      altText: string;
      marketId: string;
      outdated?: boolean;
    }>;
    unreadMedia: Set<string>;
  }> {
    const rows: Array<{
      mediaId: string;
      locale: string;
      altText: string;
      marketId: string;
      outdated?: boolean;
    }> = [];
    const unreadMedia = new Set<string>();
    for (let i = 0; i < mediaIds.length; i += BY_IDS_CHUNK) {
      const chunk = mediaIds.slice(i, i + BY_IDS_CHUNK);
      for (const locale of foreignLocales) {
        try {
          const response = await gateway.graphql(
            `#graphql
              query mediaImageDriftTranslations($resourceIds: [ID!]!, $locale: String!) {
                translatableResourcesByIds(first: 250, resourceIds: $resourceIds) {
                  edges {
                    node {
                      resourceId
                      translations(locale: $locale) { key value outdated }
                    }
                  }
                }
              }`,
            { variables: { resourceIds: chunk, locale } },
          );
          const payload = (await response.json()) as {
            data?: {
              translatableResourcesByIds?: {
                edges?: Array<{
                  node: {
                    resourceId: string;
                    translations?: Array<{
                      key: string;
                      value: string | null;
                      outdated?: boolean | null;
                    }> | null;
                  };
                }> | null;
              } | null;
            };
            errors?: unknown[];
          };
          const edges = payload.data?.translatableResourcesByIds?.edges;
          if (payload.errors?.length || !edges) {
            for (const id of chunk) unreadMedia.add(id);
            continue;
          }
          for (const edge of edges) {
            const row = edge.node.translations?.find(
              (t) => t.key === MEDIA_ALT_KEY,
            );
            // `value: null` is a key with no translation in that locale, not a translation.
            if (!row?.value) continue;
            rows.push({
              mediaId: edge.node.resourceId,
              locale,
              altText: row.value,
              marketId: "",
              ...(typeof row.outdated === "boolean"
                ? { outdated: row.outdated }
                : {}),
            });
          }
        } catch {
          for (const id of chunk) unreadMedia.add(id);
        }
      }
    }
    return { rows, unreadMedia };
  }
}
