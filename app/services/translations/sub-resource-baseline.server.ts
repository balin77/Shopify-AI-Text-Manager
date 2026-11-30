/**
 * The PRIMARY digest baseline of a product's SUB-RESOURCES: an option's name,
 * an option value's name and a metafield's value.
 *
 * One `PrimaryDigestBaseline` row per sub-resource GID (`resourceType`
 * "ProductOption" / "ProductOptionValue" / "Metafield", digests `{ name: d }`
 * or `{ value: d }`) - the same table, the same rule one and the same row shape
 * as every value surface (`valueBaseline` in stale-translation-sync.server.ts,
 * which the in-app save also writes through, so an own save and an outside edit
 * agree on what a row MEANS: "the digest that has been SEEN and, where it
 * moved, HANDED to whoever translates it").
 *
 * A sub-resource translation row carries no digest of its own (the mirror
 * stores `digest: null`), so unlike a product's title there is nothing on the
 * translation side to prove a move with - the baseline row is the only
 * evidence, and an option nobody ever translated has none until it is seeded.
 *
 * Kept in its own leaf module (no import of the repair module) so the product
 * sync can seed from it without a cycle. Everything here is best-effort and
 * never throws. The compare-and-swap helpers are the generic ones of
 * media-alt-baseline.server.ts.
 */

import { logger } from "../../utils/logger.server";

type Db = typeof import("../../db.server").db;

export type SubResourceType = "ProductOption" | "ProductOptionValue" | "Metafield";

/** The one key each sub-resource type translates. */
export const SUB_RESOURCE_KEY: Readonly<Record<SubResourceType, "name" | "value">> = {
  ProductOption: "name",
  ProductOptionValue: "name",
  Metafield: "value",
};

const GID_PREFIX: Readonly<Record<SubResourceType, string>> = {
  ProductOption: "gid://shopify/ProductOption/",
  ProductOptionValue: "gid://shopify/ProductOptionValue/",
  Metafield: "gid://shopify/Metafield/",
};

/** The sub-resource type a GID names, or `null` for anything else (never guessed). */
export function subResourceTypeOfGid(id: string | null | undefined): SubResourceType | null {
  if (typeof id !== "string") return null;
  for (const type of Object.keys(GID_PREFIX) as SubResourceType[]) {
    if (id.startsWith(GID_PREFIX[type])) return type;
  }
  return null;
}

async function dbOf(client?: Db | null): Promise<Db> {
  return client ?? (await import("../../db.server")).db;
}

function digestMapOf(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [key, digest] of Object.entries(value as Record<string, unknown>)) {
    if (typeof digest === "string" && digest) out[key] = digest;
  }
  return out;
}

/**
 * id -> the stored key -> digest map, or `null` when the read FAILED (the caller
 * then neither acts nor writes: overwriting an unknown baseline erases the
 * evidence of a move it never compared against). A GID with no row is absent.
 */
export async function loadSubResourceBaselines(
  shop: string,
  ids: readonly string[],
  client?: Db | null,
): Promise<Map<string, Record<string, string>> | null> {
  const out = new Map<string, Record<string, string>>();
  const wanted = [...new Set(ids.filter((id) => subResourceTypeOfGid(id) !== null))];
  if (wanted.length === 0) return out;
  try {
    const db = await dbOf(client);
    const rows = await db.primaryDigestBaseline.findMany({
      where: { shop, resourceId: { in: wanted } },
      select: { resourceId: true, digests: true },
    });
    for (const row of rows as Array<{ resourceId: string; digests: unknown }>) {
      out.set(row.resourceId, digestMapOf(row.digests));
    }
    return out;
  } catch (error: unknown) {
    logger.warn("[SubResourceBaseline] Could not read the sub-resource digest baselines", {
      context: "SubResourceBaseline",
      shop,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * CREATE-ONLY seed (a full sync, or the first look at a sub-resource): a row
 * that exists is never touched, so a full sync can never swallow a move the next
 * change event could still prove. `skipDuplicates` enforces it by the unique
 * key. Returns how many rows were written.
 */
export async function seedSubResourceBaselines(
  shop: string,
  rows: ReadonlyArray<{ resourceId: string; digest: string; key?: string }>,
  client?: Db | null,
): Promise<number> {
  const data: Array<{ shop: string; resourceId: string; resourceType: string; digests: Record<string, string> }> = [];
  for (const row of rows) {
    const type = subResourceTypeOfGid(row.resourceId);
    if (!type || !row.digest) continue;
    data.push({
      shop,
      resourceId: row.resourceId,
      resourceType: type,
      digests: { [row.key ?? SUB_RESOURCE_KEY[type]]: row.digest },
    });
  }
  if (data.length === 0) return 0;
  try {
    const db = await dbOf(client);
    const { count } = await db.primaryDigestBaseline.createMany({ data, skipDuplicates: true });
    return count;
  } catch (error: unknown) {
    logger.warn("[SubResourceBaseline] Could not seed sub-resource digest baselines", {
      context: "SubResourceBaseline",
      shop,
      error: error instanceof Error ? error.message : String(error),
    });
    return 0;
  }
}

/**
 * The ids of every PrimaryDigestBaseline row a set of products OWNS besides
 * their own: the product media (MediaImage GIDs) and the sub-resources (option,
 * option value, metafield GIDs). Read BEFORE the products are deleted - the
 * cascade takes the cache rows with it and the baseline rows (FK-less) would
 * otherwise live on as orphans. A medium is left out while any OTHER
 * `ProductImage` row (another product) or a media-library cache row still
 * names it, because the sweep that owns that file keeps using its baseline.
 *
 * `productsDeletedOnShopify` (default false: the old, conservative rule) is for
 * a delete that REALLY happened in Shopify (the products/delete webhook, the
 * app's own delete). MEASURED 2026-11-30 (CP_MESSBERICHT_2026-11-30.md):
 * `productDelete` takes the product's media out of the file library too, so a
 * library cache row that only says `usageKind: "product"` describes a file that
 * is gone with the product and no longer keeps the baseline; a row with another
 * usage still does. The plan-cap cleanup keeps the products in Shopify and so
 * must NOT pass it: those images still exist and keep their baseline (rule one).
 * Never throws: a failed read answers `[]` (orphans cost rows, never data).
 */
export async function collectProductOwnedBaselineIds(
  tx: Pick<Db, "productImage" | "productOption" | "productMetafield" | "mediaLibraryImage">,
  shop: string,
  productIds: readonly string[],
  opts: { productsDeletedOnShopify?: boolean } = {},
): Promise<string[]> {
  if (productIds.length === 0) return [];
  try {
    const ids = [...productIds];
    const [images, options, metafields] = await Promise.all([
      tx.productImage.findMany({ where: { productId: { in: ids }, product: { shop } }, select: { mediaId: true } }),
      tx.productOption.findMany({ where: { productId: { in: ids }, product: { shop } }, select: { id: true, values: true } }),
      tx.productMetafield.findMany({ where: { productId: { in: ids }, product: { shop } }, select: { id: true } }),
    ]);
    const out = new Set<string>();
    for (const option of options as Array<{ id: string; values: string | null }>) {
      out.add(option.id);
      try {
        const parsed: unknown = JSON.parse(option.values ?? "[]");
        if (Array.isArray(parsed)) {
          for (const value of parsed) {
            const id = (value as { id?: unknown } | null)?.id;
            if (typeof id === "string") out.add(id);
          }
        }
      } catch {
        // A values column that is not JSON names no value ids.
      }
    }
    for (const metafield of metafields as Array<{ id: string }>) out.add(metafield.id);
    const sub = [...out].filter((id) => subResourceTypeOfGid(id) !== null);

    const media = [...new Set((images as Array<{ mediaId: string | null }>).map((i) => i.mediaId).filter((m): m is string => !!m))];
    let ownedMedia: string[] = [];
    if (media.length > 0) {
      const [elsewhere, library] = await Promise.all([
        tx.productImage.findMany({
          where: { mediaId: { in: media }, productId: { notIn: ids }, product: { shop } },
          select: { mediaId: true },
        }),
        tx.mediaLibraryImage.findMany({ where: { shop, id: { in: media } }, select: { id: true, usageKind: true } }),
      ]);
      const keep = new Set<string>([
        ...(elsewhere as Array<{ mediaId: string | null }>).map((r) => r.mediaId ?? ""),
        ...(library as Array<{ id: string; usageKind?: string | null }>)
          // A cache row that only says "product" names a file the deleted product took along.
          .filter((r) => !(opts.productsDeletedOnShopify && r.usageKind === "product"))
          .map((r) => r.id),
      ]);
      ownedMedia = media.filter((id) => !keep.has(id));
    }
    return [...sub, ...ownedMedia];
  } catch (error: unknown) {
    logger.warn("[SubResourceBaseline] Could not collect the baseline ids of deleted products", {
      context: "SubResourceBaseline",
      shop,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}
