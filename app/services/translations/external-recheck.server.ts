/**
 * The DELAYED RE-CHECK of an object an outside-change entrance stood down for.
 *
 * Every entrance that proves an edit made outside this app (an image alt, an
 * option or metafield, a content field, a featured alt) stands down - WITHOUT
 * touching a baseline - while a save or run of OURS marks the object (the 30 s
 * windows of `translation-save-lock.server.ts`) or while the cache says the app
 * wrote the alt in the last five minutes. That is right for our own writes, and
 * wrong for a REAL outside edit that lands inside the window: no further event
 * comes, so the move was never proven (cp-testbericht 3.2, 2026-11-30: a new alt
 * 15 s after the app removed the old translations; a collection alt cleared 1 s
 * after the app wrote them). A product image is caught by the nightly sweep at
 * best; a featured alt and a sub-resource by nothing.
 *
 * So a stand-down plans ONE re-check of that object: once the window is over the
 * EXISTING sync path runs again with `reconcileTranslations: true` (the same call
 * the update webhooks and the reconcile sweeps make). Our own save has
 * written its baseline by then, so the re-check finds nothing for it.
 *
 * Rules, each one a failure mode:
 *  - PROCESS-LOCAL and deduplicated per (shop, kind, id): one pending re-check is
 *    enough, a later stand-down POSTPONES it (bounded: it never slides past
 *    `MAX_TOTAL_DEFER_MS` from the first request, or a busy object would never be
 *    looked at). A request that arrives while the re-check RUNS asks for another
 *    one, within the attempt budget.
 *  - At most `MAX_ATTEMPTS` re-checks per object per chain: a re-check that meets
 *    a lock again may plan one more, never a loop.
 *  - At most `MAX_PENDING_PER_SHOP` pending objects per shop (a bulk save of
 *    hundreds of products stands every webhook down); the rest is dropped and
 *    logged - they are our own writes, and the nightly sweep is the net for
 *    images.
 *  - The timer is `unref`'d (never keeps the process alive) and nothing but ids
 *    is kept: the admin client is built when the re-check RUNS
 *    (`createAdminClientFromShop`), never held across the wait (offline tokens
 *    expire).
 *
 * Why not the durable `WebhookRetry` table: it is a failure queue (attempt
 * counters, backoff, deleted on success) with no dedupe, no postpone and no way
 * for the sync to tell the queue "stood down again". Bending it to that would
 * cost a payload convention and more code than the residual it saves. The cost of
 * the process-local choice (stated in KNOWN_ISSUES): a restart inside the window
 * loses the re-check - product images are then caught by the nightly sweep, a
 * featured alt and a sub-resource are not.
 */

import { logger } from "../../utils/logger.server";

export type RecheckKind = "product" | "collection" | "article";

export interface RecheckRequest {
  shop: string;
  kind: RecheckKind;
  /** The Shopify GID of the product / collection / article. */
  id: string;
  /** Wait this long (default: `RECHECK_DEFAULT_DELAY_MS`). */
  delayMs?: number;
}

/** The longest lock window is 30 s; the buffer covers a lagging last mark. */
export const RECHECK_DEFAULT_DELAY_MS = 45_000;
export const MAX_ATTEMPTS = 3;
export const MAX_PENDING_PER_SHOP = 50;
export const MAX_TOTAL_DEFER_MS = 10 * 60_000;

export type ScheduleOutcome = "scheduled" | "postponed" | "queued-after-run" | "capped" | "exhausted";

type Runner = (request: { shop: string; kind: RecheckKind; id: string }) => Promise<void>;

interface Entry {
  shop: string;
  kind: RecheckKind;
  id: string;
  timer: ReturnType<typeof setTimeout> | null;
  attempts: number;
  running: boolean;
  /** A request that arrived while the re-check ran (its delay). */
  again: number | null;
  firstRequestedAt: number;
  /** When the pending timer fires. */
  dueAt: number;
}

const entries = new Map<string, Entry>();
let runnerOverride: Runner | null = null;

const keyOf = (shop: string, kind: RecheckKind, id: string) => `${shop}\u0000${kind}\u0000${id}`;

/** The real runner: the existing sync path, change-event semantics. */
async function defaultRunner(request: { shop: string; kind: RecheckKind; id: string }): Promise<void> {
  const { createAdminClientFromShop } = await import("../../utils/admin-client.server");
  const admin = await createAdminClientFromShop(request.shop);
  if (request.kind === "product") {
    const { ProductSyncService } = await import("../product-sync.service");
    await new ProductSyncService(admin, request.shop).syncProduct(request.id, false, { reconcileTranslations: true });
    return;
  }
  const { ContentSyncService } = await import("../content-sync.service");
  const sync = new ContentSyncService(admin, request.shop);
  if (request.kind === "collection") await sync.syncCollection(request.id, false, { reconcileTranslations: true });
  else await sync.syncArticle(request.id, false, { reconcileTranslations: true });
}

function pendingCount(shop: string): number {
  let count = 0;
  for (const entry of entries.values()) if (entry.shop === shop) count++;
  return count;
}

function arm(entry: Entry, delayMs: number): void {
  if (entry.timer) clearTimeout(entry.timer);
  entry.dueAt = Date.now() + delayMs;
  const timer = setTimeout(() => {
    void fire(entry);
  }, delayMs);
  // Never keeps the process alive; a restart loses the re-check (stated).
  (timer as { unref?: () => void }).unref?.();
  entry.timer = timer;
}

async function fire(entry: Entry): Promise<void> {
  entry.timer = null;
  entry.running = true;
  entry.attempts++;
  entry.again = null;
  try {
    await (runnerOverride ?? defaultRunner)({ shop: entry.shop, kind: entry.kind, id: entry.id });
  } catch (error: unknown) {
    // A blocked shop, a dead token, a failed sync: the sync path logs its own
    // failures; nothing here is worth a second attempt.
    logger.debug("[ExternalRecheck] The re-check could not run", {
      context: "ExternalRecheck",
      shop: entry.shop,
      kind: entry.kind,
      id: entry.id,
      error: error instanceof Error ? error.message : String(error),
    });
    entry.again = null;
  } finally {
    entry.running = false;
  }
  const key = keyOf(entry.shop, entry.kind, entry.id);
  if (entry.again !== null && entry.attempts < MAX_ATTEMPTS) {
    // The re-check met a lock again: ONE more try, never a loop.
    const delay = entry.again;
    entry.again = null;
    entry.firstRequestedAt = Date.now();
    arm(entry, delay);
    return;
  }
  if (entries.get(key) === entry) entries.delete(key);
}

/**
 * Plan (or postpone) the re-check of one object. Never throws, never awaits.
 * Called by an entrance at the moment it stands down because of a lock or a
 * recent-save window.
 */
export function scheduleExternalRecheck(request: RecheckRequest): ScheduleOutcome {
  try {
    const delay = Math.max(1_000, request.delayMs ?? RECHECK_DEFAULT_DELAY_MS);
    const key = keyOf(request.shop, request.kind, request.id);
    const existing = entries.get(key);
    if (existing) {
      if (existing.running) {
        if (existing.attempts >= MAX_ATTEMPTS) return "exhausted";
        existing.again = Math.max(existing.again ?? 0, delay);
        return "queued-after-run";
      }
      // Pending: a later stand-down moves it back, but never past the bound.
      const latest = existing.firstRequestedAt + MAX_TOTAL_DEFER_MS;
      // The LATER time wins: a request never pulls a pending re-check forward.
      const wanted = Math.max(1_000, Math.min(delay, latest - Date.now()));
      if (Date.now() + wanted > existing.dueAt) arm(existing, wanted);
      return "postponed";
    }
    if (pendingCount(request.shop) >= MAX_PENDING_PER_SHOP) {
      logger.debug("[ExternalRecheck] Too many pending re-checks for this shop - not planned", {
        context: "ExternalRecheck",
        shop: request.shop,
        kind: request.kind,
        id: request.id,
      });
      return "capped";
    }
    const entry: Entry = {
      shop: request.shop,
      kind: request.kind,
      id: request.id,
      timer: null,
      attempts: 0,
      running: false,
      again: null,
      firstRequestedAt: Date.now(),
      dueAt: 0,
    };
    entries.set(key, entry);
    arm(entry, delay);
    return "scheduled";
  } catch {
    return "capped";
  }
}

/** The kind for a `ContentTranslation.resourceType` that has a re-checkable sync path, else null. */
export function recheckKindOfResourceType(resourceType: string | undefined): RecheckKind | null {
  if (resourceType === "Product") return "product";
  if (resourceType === "Collection") return "collection";
  if (resourceType === "Article") return "article";
  return null;
}

/** Test seams. */
export function __setRecheckRunnerForTests(runner: Runner | null): void {
  runnerOverride = runner;
}

export function __resetExternalRechecksForTests(): void {
  for (const entry of entries.values()) if (entry.timer) clearTimeout(entry.timer);
  entries.clear();
  runnerOverride = null;
}

export function __pendingExternalRechecksForTests(shop?: string): number {
  return shop ? pendingCount(shop) : entries.size;
}

// Test runs only: let the shared test setup (tests/setup.ts) drop pending timers after
// every test, so a stand-down in one test can never fire a real re-check in a later one.
if (process.env.NODE_ENV === "test") {
  (globalThis as { __cpExternalRecheckReset?: () => void }).__cpExternalRecheckReset = __resetExternalRechecksForTests;
}
