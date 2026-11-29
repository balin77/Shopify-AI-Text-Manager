/**
 * The PRIMARY digest baseline of a library file's alt text, written by the app's
 * OWN alt save.
 *
 * One `PrimaryDigestBaseline` row per MediaImage GID (`resourceType "MediaImage"`,
 * digests `{ alt: <digest> }`) -- the same row and the same meaning as the one
 * product media get ("the alt digest that has been SEEN and handed to whoever
 * translates it"). An in-app alt save performs the change itself and hands it to
 * the repair, so it records the digest of the text it just wrote: a later change
 * detection (the drift sweep for media, a webhook) must not prove OUR OWN change
 * a second time and translate it again on the merchant's key.
 *
 * The digest is read back from Shopify, because the digest that registers is the
 * one of the text that is there NOW; a read-back that does not yet show the text
 * we wrote (Shopify indexes asynchronously) writes NOTHING -- a baseline over a
 * digest of the OLD text would hide the move, a missing one only costs a repeat.
 * Best-effort, never throws.
 *
 * NOTE (merge): the product-media counterpart lives in `media-alt-baseline.server.ts`
 * (Paket 3). Both write the same row shape; when both are on one branch this
 * file's body can delegate to that module's writer.
 */

import { logger } from "../../utils/logger.server";
import type { ShopifyApiGateway } from "../shopify-api-gateway.service";

const MEDIA_IMAGE_GID_PREFIX = "gid://shopify/MediaImage/";

export async function recordLibraryAltBaseline(
  gateway: ShopifyApiGateway,
  shop: string,
  mediaId: string,
  writtenAlt: string,
): Promise<boolean> {
  if (!mediaId.startsWith(MEDIA_IMAGE_GID_PREFIX) || !writtenAlt.trim()) return false;
  try {
    const response = await gateway.graphql(
      `#graphql
        query libraryAltDigest($id: ID!) {
          translatableResource(resourceId: $id) {
            translatableContent { key value digest }
          }
        }`,
      { variables: { id: mediaId } },
    );
    const payload = (await response.json()) as {
      data?: { translatableResource?: { translatableContent?: Array<{ key: string; value: string | null; digest: string | null }> | null } | null };
      errors?: unknown[];
    };
    if (payload.errors?.length) return false;
    const entry = payload.data?.translatableResource?.translatableContent?.find((item) => item.key === "alt");
    if (!entry?.digest || (entry.value ?? "").trim() !== writtenAlt.trim()) return false;
    const { db } = await import("../../db.server");
    await db.primaryDigestBaseline.upsert({
      where: { shop_resourceId: { shop, resourceId: mediaId } },
      create: { shop, resourceId: mediaId, resourceType: "MediaImage", digests: { alt: entry.digest } },
      update: { digests: { alt: entry.digest } },
    });
    return true;
  } catch (error: unknown) {
    logger.warn("[LibraryAltBaseline] Could not record the alt digest baseline", {
      context: "LibraryAltBaseline",
      shop,
      mediaId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
