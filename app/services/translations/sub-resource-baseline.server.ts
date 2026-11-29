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
