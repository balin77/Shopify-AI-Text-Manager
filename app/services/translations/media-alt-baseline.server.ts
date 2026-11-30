/**
 * The PRIMARY digest baseline of a product image's alt text.
 *
 * One `PrimaryDigestBaseline` row per MediaImage GID (`resourceType
 * "MediaImage"`, digests `{ alt: <digest> }`), the same table and the same rule
 * one as every content surface (stale-translation-sync.server.ts): no stored
 * digest means no evidence, so the first look at an image only WRITES its row
 * and translates nothing. An alt text has no translation row that could carry
 * the digest the way a title's does, and an image nobody has translated has no
 * row at all - which is exactly why the row lives here.
 *
 * Three writers feed it and they must agree on what a row MEANS ("the alt
 * digest that has been SEEN and, where it moved, HANDED to whoever translates
 * it"):
 *  - the product sync, on a change event (`reconcileExternalAltChanges`): the
 *    new digest is written when its work was handed over or nothing was owed;
 *  - the full product sync, CREATE-ONLY (`seedMediaAltBaselines`);
 *  - every in-app alt write (`reconcileAfterPrimarySave`, `repairChangedProductAlts`):
 *    the digest of the text this app has just written, so the `products/update`
 *    webhook of that very write does not prove our own change a second time.
 *
 * Kept in a leaf module so both the repair module and the sync-side module can
 * import it without a cycle. Everything here is best-effort and never throws.
 */

import { logger } from "../../utils/logger.server";

type Db = typeof import("../../db.server").db;

/** The one key a MediaImage translates. */
export const MEDIA_ALT_KEY = "alt";

const MEDIA_IMAGE_GID_PREFIX = "gid://shopify/MediaImage/";

/** Only a real MediaImage GID gets a baseline row (a CollectionImage / ArticleImage GID is another surface). */
export function isMediaImageGid(id: string | null | undefined): id is string {
  return typeof id === "string" && id.startsWith(MEDIA_IMAGE_GID_PREFIX);
}

async function dbOf(client?: Db | null): Promise<Db> {
  return client ?? (await import("../../db.server")).db;
}

function altDigestOf(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const digest = (value as Record<string, unknown>)[MEDIA_ALT_KEY];
  return typeof digest === "string" && digest ? digest : null;
}

/**
 * mediaId -> stored alt digest, or `null` when the read FAILED (the caller then
 * neither acts nor writes: overwriting an unknown baseline erases the evidence
 * of a move it never compared against). A media with no row is simply absent.
 */
export async function loadMediaAltBaselines(
  shop: string,
  mediaIds: readonly string[],
  client?: Db | null,
): Promise<Map<string, string> | null> {
  const out = new Map<string, string>();
  const ids = [...new Set(mediaIds.filter(isMediaImageGid))];
  if (ids.length === 0) return out;
  try {
    const db = await dbOf(client);
    const rows = await db.primaryDigestBaseline.findMany({
      where: { shop, resourceId: { in: ids } },
      select: { resourceId: true, digests: true },
    });
    for (const row of rows as Array<{ resourceId: string; digests: unknown }>) {
      const digest = altDigestOf(row.digests);
      if (digest) out.set(row.resourceId, digest);
    }
    return out;
  } catch (error: unknown) {
    logger.warn("[MediaAltBaseline] Could not read the alt digest baselines", {
      context: "MediaAltBaseline",
      shop,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Record the alt digests that were SEEN (and handed over, or owed nothing).
 * Upsert per row; best-effort. Returns how many rows were written.
 */
export async function advanceMediaAltBaselines(
  shop: string,
  rows: ReadonlyArray<{ mediaId: string; digest: string }>,
  client?: Db | null,
): Promise<number> {
  const wanted = rows.filter((row) => isMediaImageGid(row.mediaId) && !!row.digest);
  if (wanted.length === 0) return 0;
  let written = 0;
  try {
    const db = await dbOf(client);
    for (const row of wanted) {
      try {
        await db.primaryDigestBaseline.upsert({
          where: { shop_resourceId: { shop, resourceId: row.mediaId } },
          create: { shop, resourceId: row.mediaId, resourceType: "MediaImage", digests: { [MEDIA_ALT_KEY]: row.digest } },
          update: { digests: { [MEDIA_ALT_KEY]: row.digest } },
        });
        written++;
      } catch (error: unknown) {
        logger.warn("[MediaAltBaseline] Could not advance an alt digest baseline", {
          context: "MediaAltBaseline",
          shop,
          mediaId: row.mediaId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  } catch {
    // dbOf failed: nothing to write to.
  }
  return written;
}

/**
 * CREATE-ONLY seed (a full sync, or the first look at an image): a row that
 * exists is never touched, so a full sync can never swallow a move the next
 * change event could still prove. `skipDuplicates` is the create-only rule,
 * enforced by the unique key rather than by a read.
 */
export async function seedMediaAltBaselines(
  shop: string,
  rows: ReadonlyArray<{ mediaId: string; digest: string }>,
  client?: Db | null,
): Promise<number> {
  const data = rows
    .filter((row) => isMediaImageGid(row.mediaId) && !!row.digest)
    .map((row) => ({
      shop,
      resourceId: row.mediaId,
      resourceType: "MediaImage",
      digests: { [MEDIA_ALT_KEY]: row.digest },
    }));
  if (data.length === 0) return 0;
  try {
    const db = await dbOf(client);
    const { count } = await db.primaryDigestBaseline.createMany({ data, skipDuplicates: true });
    return count;
  } catch (error: unknown) {
    logger.warn("[MediaAltBaseline] Could not seed alt digest baselines", {
      context: "MediaAltBaseline",
      shop,
      error: error instanceof Error ? error.message : String(error),
    });
    return 0;
  }
}

/**
 * The compare-and-swap behind every baseline claim (the content surfaces' second
 * entrance and this one): the row is moved from `expected` to `next` ONLY if it
 * still holds exactly `expected`. `won` = this caller owns the move; `lost` =
 * someone else got there first (their run is translating the same thing);
 * `error` = nothing is claimed and nothing is proven lost - the caller keeps
 * the evidence and does not act.
 */
export async function claimBaselineDigests(
  shop: string,
  resourceId: string,
  expected: Readonly<Record<string, string>>,
  next: Readonly<Record<string, string>>,
  client?: Db | null,
): Promise<"won" | "lost" | "error"> {
  try {
    const db = await dbOf(client);
    const { count } = await db.primaryDigestBaseline.updateMany({
      where: { shop, resourceId, digests: { equals: expected } },
      data: { digests: next },
    });
    return count === 1 ? "won" : "lost";
  } catch (error: unknown) {
    logger.warn("[PrimaryBaseline] Could not claim the primary baseline - not acting", {
      context: "PrimaryBaseline",
      shop,
      resourceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return "error";
  }
}

/** Take OUR claim back - only if the row still holds exactly what that claim wrote. */
export async function rollbackBaselineClaim(
  shop: string,
  resourceId: string,
  claimed: Readonly<Record<string, string>>,
  original: Readonly<Record<string, string>>,
  client?: Db | null,
): Promise<boolean> {
  try {
    const db = await dbOf(client);
    const { count } = await db.primaryDigestBaseline.updateMany({
      where: { shop, resourceId, digests: { equals: claimed } },
      data: { digests: original },
    });
    return count === 1;
  } catch (error: unknown) {
    logger.warn("[PrimaryBaseline] Could not take a baseline claim back", {
      context: "PrimaryBaseline",
      shop,
      resourceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
