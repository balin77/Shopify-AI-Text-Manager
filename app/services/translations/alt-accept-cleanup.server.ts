/**
 * The cleanup after "accept and translate" of an alt text, shared by BOTH
 * handlers that translate an alt into several languages (the page action in
 * actions/content/alt-text.action.ts and the `/api/ai` handler in
 * routes/api-ai-handlers/alt-text.handler.ts) - the editor's foreign-language
 * flow reaches the second one, the primary-language flow the first.
 *
 * It deletes / re-translates what the translate step did NOT write, so it must
 * be certain that the new PRIMARY alt really is stored: the primary save is a
 * separate request, it may have failed or still be running, and cleaning up
 * after an alt that did not change would delete the valid translations of an
 * UNCHANGED text. So the alt is read from SHOPIFY (never the local mirror) and
 * nothing happens unless it equals the text the caller says it saved. A save
 * still in flight is waited for a few seconds; a read that fails or never
 * matches does nothing (stale translations stay, which is the safe direction).
 */

import type { PrismaClient } from "@prisma/client";
import { logger } from "../../utils/logger.server";
import type { ShopifyApiGateway } from "../shopify-api-gateway.service";

export interface FeaturedAltCleaner {
  invalidateFeaturedImageAltTranslations(p: {
    resourceId: string;
    resourceType: "Article" | "Collection";
    shop: string;
    db: PrismaClient;
    foreignLocales: readonly string[];
    globalLocales?: readonly string[];
  }): Promise<void>;
}

export type AcceptCleanupTarget =
  | { kind: "product"; productId: string; productTitle: string; imageId: string; mediaId: string }
  | {
      kind: "featured";
      resourceId: string;
      resourceType: "Article" | "Collection";
      contentService: FeaturedAltCleaner;
    };

const READ_ATTEMPTS = 3;
const READ_WAIT_MS = 1500;

/** The primary alt as SHOPIFY holds it; `null` when it could not be read. */
export async function readLivePrimaryAlt(
  gateway: ShopifyApiGateway,
  target: AcceptCleanupTarget,
): Promise<string | null> {
  try {
    if (target.kind === "product") {
      const res = await gateway.graphql(
        `#graphql
          query liveMediaAlt($id: ID!) {
            node(id: $id) {
              ... on MediaImage { alt }
            }
          }`,
        { variables: { id: target.mediaId } },
      );
      const data = (await res.json()) as { data?: { node?: { alt?: string | null } | null }; errors?: unknown[] };
      if (data.errors?.length || !data.data?.node) return null;
      return data.data.node.alt ?? "";
    }
    const field = target.resourceType === "Article" ? "article" : "collection";
    const res = await gateway.graphql(
      `#graphql
        query liveFeaturedAlt($id: ID!) {
          ${field}(id: $id) {
            image { altText }
          }
        }`,
      { variables: { id: target.resourceId } },
    );
    const data = (await res.json()) as {
      data?: Record<string, { image?: { altText?: string | null } | null } | null>;
      errors?: unknown[];
    };
    if (data.errors?.length || !data.data?.[field]) return null;
    return data.data[field]?.image?.altText ?? "";
  } catch {
    return null;
  }
}

export async function cleanupAfterAcceptTranslate(opts: {
  gateway: ShopifyApiGateway;
  db: PrismaClient;
  shop: string;
  target: AcceptCleanupTarget;
  /** The primary alt the caller says it just saved. */
  primaryAltText: string;
  /** Locales already written exactly (this request's saved ones plus the caller's). */
  keepLocales: readonly string[];
  /** Test seam. */
  wait?: (ms: number) => Promise<void>;
}): Promise<{ taskIds: string[]; skipped?: "primaryNotStored" }> {
  const wait = opts.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const expected = opts.primaryAltText.trim();
  try {
    let stored = false;
    for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
      const live = await readLivePrimaryAlt(opts.gateway, opts.target);
      if (live !== null && live.trim() === expected) {
        stored = true;
        break;
      }
      if (attempt < READ_ATTEMPTS - 1) await wait(READ_WAIT_MS);
    }
    if (!stored) {
      logger.warn("[AltCleanup] The new primary alt is not stored (yet) - nothing cleaned up", {
        context: "AltCleanup",
        shop: opts.shop,
      });
      return { taskIds: [], skipped: "primaryNotStored" };
    }

    if (opts.target.kind === "product") {
      const { repairAltRemainingLocales } = await import("./product-alt-repair.server");
      const repaired = await repairAltRemainingLocales({
        gateway: opts.gateway,
        db: opts.db,
        shop: opts.shop,
        productId: opts.target.productId,
        productTitle: opts.target.productTitle,
        imageId: opts.target.imageId,
        mediaId: opts.target.mediaId,
        alt: opts.primaryAltText,
        keepLocales: opts.keepLocales,
      });
      return { taskIds: repaired.taskId ? [repaired.taskId] : [] };
    }

    const { loadTranslationChangePolicy } = await import("./translation-change-policy.server");
    const policy = await loadTranslationChangePolicy(opts.shop, opts.db);
    if (!policy.purgeUnreconciledSurfaces) return { taskIds: [] };
    const [{ fetchShopLocales }, { translationForeignLocales }] = await Promise.all([
      import("../sync-utils"),
      import("./stale-translations.shared"),
    ]);
    const foreignLocales = translationForeignLocales(
      await fetchShopLocales(opts.gateway.graphql.bind(opts.gateway)),
    );
    if (foreignLocales.length === 0) return { taskIds: [] }; // an empty list is a failed lookup
    const keep = new Set(opts.keepLocales);
    await opts.target.contentService.invalidateFeaturedImageAltTranslations({
      resourceId: opts.target.resourceId,
      resourceType: opts.target.resourceType,
      shop: opts.shop,
      db: opts.db,
      foreignLocales,
      globalLocales: foreignLocales.filter((l) => !keep.has(l)),
    });
    return { taskIds: [] };
  } catch (error: unknown) {
    logger.warn("[AltCleanup] Cleanup after accept-and-translate skipped", {
      context: "AltCleanup",
      shop: opts.shop,
      error: error instanceof Error ? error.message : String(error),
    });
    return { taskIds: [] };
  }
}
