/**
 * The change event that Shopify does not send.
 *
 * Products and collections have `products/update` / `collections/update`, so an
 * edit made in the Shopify admin, by another app or by an importer reaches the
 * stale-translation reconciliation by itself. Pages, articles, blogs and shop
 * policies have NO webhook at all — MEASURED, not assumed: the content
 * resources are simply absent from `WebhookSubscriptionTopic`, and Shopify's own
 * developer forum carries an open request for them. So for those four types the
 * only moment anything in this app knew a text had moved was a save WE made, or
 * a merchant pressing reload on that one item.
 *
 * That is the gap this closes: one cheap sweep that plays the part of the
 * missing webhook, and then hands each changed resource to exactly the same
 * `reconcileStaleTranslations` a real webhook would have reached. Nothing about
 * the decision — purge, re-translate, decline, the digest gate, the market
 * layer — lives here. This module only answers "which of these resources moved
 * since we last looked".
 *
 * Four things shape it:
 *
 * 1. ONE PAGED QUERY PER TYPE, not one per resource. `translatableResources`
 *    carries `translatableContent { key value digest }` AND a
 *    `translations(locale:)` alias per published locale in the same node — the
 *    shape the menu sweep already uses — so a shop's whole page catalogue costs
 *    a couple of round trips instead of one per page per locale.
 *
 * 2. TWO DIGEST BASELINES, each in ONE query per type rather than one per
 *    resource: the translation mirror's (per locale and key, on the rows) and
 *    the PRIMARY one (`PrimaryDigestBaseline`, per resource). The second is
 *    what reaches a page nobody has translated yet — without it such a page
 *    could never be proven changed. No previous digest is still no evidence,
 *    which keeps a first sweep harmless: it only WRITES primary baselines.
 *
 *    That costs the old shortcut, and deliberately: a type the shop never
 *    translated used to cost zero Shopify calls, because a resource with no
 *    mirror row was skipped before anything else. With the primary baseline
 *    there is something to learn about every resource, so every type is paged
 *    on every sweep — at most `MAX_PAGES_PER_TYPE` queries per type, and only
 *    for shops with the auto-translation switched on (the tick's own filter).
 *    Baselines are written only where they CHANGED, so a quiet night after the
 *    first costs reads and no writes.
 *
 * 3. A CAP on how many resources one sweep hands over, PER TYPE rather than as
 *    one shared pool: every handover can start an unattended AI run on the
 *    merchant's own key, and with a single pool a shop whose pages always fill
 *    it would never have its articles, blogs or policies swept at all. What is
 *    left over is the next sweep's work rather than a loss — but only because
 *    the budget is spent on resources the gate really finds stale, which is why
 *    the pre-check below is the FULL gate and not just its digest half.
 *
 * 4. IT NEVER THROWS, and it never reports silence it did not establish. A
 *    failed type, a truncated baseline and a paging ceiling are all named in the
 *    result; a sweep whose every node was unknown to the mirror says so rather
 *    than looking like a shop with nothing to do.
 */

import { createHash } from "node:crypto";
import type { ShopifyApiGateway } from "../shopify-api-gateway.service";
import { logger } from "../../utils/logger.server";
import type { SyncedTranslation, PrimaryContentEntry, StaleTranslation } from "./stale-translations.shared";

/**
 * The four types with no webhook, whose keys are a fixed vocabulary. Metaobject
 * fields, menu links, theme texts, filters and shop metadata have no such
 * vocabulary and no row digest to compare: they are the VALUE surfaces, swept by
 * `translation-drift-value-surfaces.server.ts` (called at the end of
 * `scanTranslationDrift`) on a per-resource primary baseline instead.
 */
const SCANNED_TYPES = [
  { shopify: "PAGE", mirror: "Page", contentKind: "page" as const },
  { shopify: "ARTICLE", mirror: "Article", contentKind: "blog" as const },
  { shopify: "BLOG", mirror: "Blog", contentKind: "blog" as const },
  { shopify: "SHOP_POLICY", mirror: "ShopPolicy", contentKind: "page" as const },
] as const;

/**
 * Nodes per page, DIVIDED BY THE LOCALE COUNT — the half of the menu sweep's
 * shape that is easy to copy without and impossible to survive without.
 *
 * Each node carries `translatableContent` plus one `translations(locale:)`
 * alias per published locale, so the query's cost scales with the language
 * count. `menu-translations.server.ts` measured this: at a fixed page size a
 * five-language shop blows the 1000-point single-query ceiling and the whole
 * document is refused with `MAX_COST_EXCEEDED` — which arrives as a top-level
 * `errors` entry, i.e. a THROW that takes the entire type with it, every 24
 * hours, on exactly the multilingual shops this feature exists for.
 *
 * The floor keeps a ten-language shop from paging one node at a time.
 */
const SWEEP_MAX_NODES = 100;
const SWEEP_MIN_NODES = 10;

/** Pages per type, so one enormous catalogue cannot hold a tick open. */
const MAX_PAGES_PER_TYPE = 20;

/**
 * Resources ONE sweep may hand to the reconciliation. Each is a potential
 * detached AI run; the remainder is the next sweep's work, not a loss.
 */
export const MAX_DRIFT_HANDOVERS = 25;

/**
 * Rows the baseline query may materialise per type. The one query here with no
 * natural ceiling: a shop with thousands of articles times keys times locales
 * would otherwise pull the lot into a Map for a sweep that hands over at most
 * MAX_DRIFT_HANDOVERS resources. Truncation is SAFE in the only direction that
 * matters — a resource whose baseline was cut looks like "no evidence" and is
 * skipped — and it is reported rather than silent.
 */
const MAX_BASELINE_ROWS = 50_000;

/** Candidates one sweep collects per type before handing any over. */
const MAX_CANDIDATES = 1000;

/**
 * Per shop and type: the stale-entry signature of every resource an earlier
 * sweep handed over. Process-local ORDER hint only — see `handOver`.
 */
const handedMemory = new Map<string, Map<string, { signature: string; at: number }>>();
let handoverClock = 0;

/** Test seam. */
export function clearDriftHandoverMemory(): void {
  handedMemory.clear();
}

interface Candidate {
  node: ScanNode;
  primaryContent: Record<string, PrimaryContentEntry>;
  translations: SyncedTranslation[];
  previousDigests: Record<string, string | null>;
  previousPrimary: Record<string, string>;
  staleEntries: StaleTranslation[];
  signature: string;
}

function staleSignature(entries: ReadonlyArray<{ key: string; locale: string; digest?: string | null }>): string {
  // A hash, not the list: the memory holds up to 1000 of these per type.
  return createHash("sha1")
    .update(
      entries
        .map((entry) => `${entry.locale}/${entry.key}/${entry.digest ?? ""}`)
        .sort()
        .join("|"),
    )
    .digest("hex");
}

export interface DriftScanResult {
  /** Resources the gate found stale — including any past the cap. */
  changed: number;
  /** Of those, how many were handed to the reconciliation. */
  handed: number;
  /** Types whose query failed — reported, never counted as "nothing changed". */
  failedTypes: string[];
  /** Types whose baseline was truncated or whose paging hit its ceiling, so
   *  "nothing else changed" is NOT what this sweep established for them. */
  truncatedTypes: string[];
}

interface ScanNode {
  resourceId: string;
  translatableContent: Array<{ key: string; value: string | null; digest: string | null }> | null;
  [alias: string]: unknown;
}

/**
 * Sweep one shop's webhook-less types and reconcile what moved.
 *
 * `foreignLocales` are the shop's published non-primary locales — the sweep
 * asks Shopify for each one's translations inline, so an empty list means there
 * is nothing that could be stale and the whole sweep is skipped.
 */
export async function scanTranslationDrift(params: {
  gateway: ShopifyApiGateway;
  shop: string;
  foreignLocales: readonly string[];
  /** Test seam — the reconciliation is otherwise resolved at call time. */
  reconcile?: typeof import("./stale-translation-sync.server").reconcileStaleTranslations;
  /**
   * Record the PRIMARY baselines and hand nothing over. For a shop this sweep
   * has not been looking at (the switch was off, the plan was below Max, or it
   * never ran): a page edited in the Shopify admin while nobody was sweeping
   * has a baseline from the last look, and comparing against it now would
   * replay months-old edits as fresh evidence and translate them — "a change
   * seen while the switch was off must not be replayed" had no way to hold for
   * the four types without a webhook. One quiet sweep resets the reference
   * point; from the next one on, moves are proven against what is there today.
   */
  baselineOnly?: boolean;
  /**
   * The merchant's handle opt-in, as the pre-check must know it: without it a
   * page whose only move is its primary HANDLE is never handed over, and the
   * reconciliation (which would fill the untranslated languages' handles) never
   * sees it. Omitted, the sweep reads the policy itself — once per sweep.
   */
  translateHandles?: boolean;
  /**
   * The shop's primary locale. Present = the sweep ALSO covers the value
   * surfaces (metaobject fields, menu links, theme texts, filters, shop
   * metadata - `translation-drift-value-surfaces.server.ts`), which translate
   * from it; omitted = they are not swept at all (and not reported either:
   * the tick always passes it).
   */
  primaryLocale?: string;
  /**
   * The MARKET layer is deliberately not read here. `collectTranslations`
   * reports global rows only, so a locale that holds an override and no global
   * translation is absent from the market purge's scope downstream — the
   * webhook path covers it (its sync fetches every layer), this entrance does
   * not. Reading market layers would mean knowing the shop's markets and
   * carrying an alias per (locale, market) into an already cost-bound query.
   */
}): Promise<DriftScanResult> {
  const { gateway, shop, foreignLocales } = params;
  const result: DriftScanResult = { changed: 0, handed: 0, failedTypes: [], truncatedTypes: [] };
  if (foreignLocales.length === 0) return result;

  const { db } = await import("../../db.server");
  const sync = await import("./stale-translation-sync.server");
  const reconcile = params.reconcile ?? sync.reconcileStaleTranslations;
  const { digestBaselineKey, findStaleTranslations, nextPrimaryDigestBaseline, classifyStaleTranslation } = await import(
    "./stale-translations.shared"
  );
  // One policy read per sweep, and only where a handover is possible at all.
  // A failed read answers false, which can only cost a handle-only move its
  // handover tonight — never a URL written that nobody asked for.
  const translateHandles =
    params.translateHandles ??
    (params.baselineOnly
      ? false
      : await import("./translation-change-policy.server")
          .then(({ loadTranslationChangePolicy }) => loadTranslationChangePolicy(shop))
          .then((policy) => policy.autoTranslateHandles)
          .catch(() => false));

  // A budget PER TYPE, not one shared pool walked in a fixed order: with one
  // pool a shop whose pages always fill it means its articles, blogs and
  // policies are never swept at all, on any night.
  const perType = Math.max(1, Math.ceil(MAX_DRIFT_HANDOVERS / SCANNED_TYPES.length));
  /** Types this sweep really asked Shopify about — see the log at the end. */
  const queriedTypes: string[] = [];
  /** A managed-AI stand-down is shop-wide (budget, consent, kill switch): from
   *  then on a resource with anything to TRANSLATE would be refused the same
   *  way, so it is left alone and does not spend a handover slot — but the
   *  sweep goes on, because a resource that needs only REMOVALS involves no AI
   *  call, and its baseline still has to be written. */
  let standDown = false;

  for (const type of SCANNED_TYPES) {

    // The mirror's whole baseline for this type, in ONE query. Keyed by
    // resource, then by `digestBaselineKey(locale, key)` — the exact shape
    // `reconcileStaleTranslations` expects, so nothing is re-derived per node.
    let baseline: Map<string, Record<string, string | null>>;
    try {
      const rows = await db.contentTranslation.findMany({
        where: { shop, resourceType: type.mirror, marketId: "" },
        select: { resourceId: true, key: true, locale: true, digest: true },
        take: MAX_BASELINE_ROWS,
      });
      if (rows.length === MAX_BASELINE_ROWS) result.truncatedTypes.push(type.shopify);
      baseline = new Map();
      for (const row of rows) {
        const entry = baseline.get(row.resourceId) ?? {};
        entry[digestBaselineKey(row.locale, row.key)] = row.digest;
        baseline.set(row.resourceId, entry);
      }
    } catch (error: unknown) {
      result.failedTypes.push(type.shopify);
      logger.warn("[DriftScan] Could not read the digest baseline", {
        context: "DriftScan",
        shop,
        type: type.shopify,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    // The PRIMARY baseline for the whole type, in one query too. A failure
    // here fails the TYPE rather than sweeping on without it: the sweep would
    // otherwise write baselines over ones it could not read, erasing the
    // evidence of every move it did not compare against.
    let primaryBaselines: Map<string, Record<string, string>>;
    try {
      const rows = await db.primaryDigestBaseline.findMany({
        where: { shop, resourceType: type.mirror },
        select: { resourceId: true, digests: true },
        take: MAX_BASELINE_ROWS,
      });
      if (rows.length === MAX_BASELINE_ROWS && !result.truncatedTypes.includes(type.shopify)) {
        result.truncatedTypes.push(type.shopify);
      }
      primaryBaselines = new Map(rows.map((row) => [row.resourceId, sync.primaryDigestMap(row.digests)]));
    } catch (error: unknown) {
      result.failedTypes.push(type.shopify);
      logger.warn("[DriftScan] Could not read the primary digest baseline", {
        context: "DriftScan",
        shop,
        type: type.shopify,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    // No shortcut for a type with no mirror rows any more — see point 2 of the
    // header: the primary baseline has something to learn about every resource.

    try {
      queriedTypes.push(type.shopify);
      await scanType(type, baseline, primaryBaselines);
    } catch (error: unknown) {
      result.failedTypes.push(type.shopify);
      logger.warn("[DriftScan] Sweep failed for a type — its resources stay unchecked", {
        context: "DriftScan",
        shop,
        type: type.shopify,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // The value surfaces: one pass per surface in their own module, so the
  // content types above and any further pass never edit each other. They share
  // this sweep's `baselineOnly`, and a managed stand-down seen above stops
  // their translations the same way it stops the next content type's.
  if (params.primaryLocale) {
    const { scanValueSurfaces } = await import("./translation-drift-value-surfaces.server");
    const values = await scanValueSurfaces({
      gateway,
      shop,
      foreignLocales,
      primaryLocale: params.primaryLocale,
      baselineOnly: params.baselineOnly,
      standDown,
      ...(params.reconcile ? { reconcile: params.reconcile } : {}),
    });
    result.changed += values.changed;
    result.handed += values.handed;
    result.failedTypes.push(...values.failedTypes);
    result.truncatedTypes.push(...values.truncatedTypes);
    queriedTypes.push(...values.queriedTypes);
    standDown = standDown || values.managedStandDown;

    // The images' alt texts (Paket 5): its own pass, because it pages thousands
    // of one-key nodes with a cursor that continues across nights, and hands
    // over per PRODUCT - none of which the type sweeps above can express.
    const { scanMediaImages } = await import("./translation-drift-media-sweep.server");
    const media = await scanMediaImages({
      gateway,
      shop,
      foreignLocales,
      primaryLocale: params.primaryLocale,
      baselineOnly: params.baselineOnly,
      standDown,
    });
    result.changed += media.changed;
    result.handed += media.handed;
    result.failedTypes.push(...media.failedTypes);
    result.truncatedTypes.push(...media.truncatedTypes);
    queriedTypes.push(...media.queriedTypes);
  }

  // Logged whenever a type was actually QUERIED, not only when something was
  // found. A sweep that found nothing used to log nothing at all, so "ran and
  // found nothing" was indistinguishable from "never ran" — and that is the
  // first question anyone asks of an unattended feature.
  if (queriedTypes.length > 0 || result.failedTypes.length > 0) {
    logger.info("[DriftScan] Swept the webhook-less types", {
      context: "DriftScan",
      shop,
      queriedTypes,
      changed: result.changed,
      handed: result.handed,
      failedTypes: result.failedTypes,
      truncatedTypes: result.truncatedTypes,
    });
  }
  return result;

  async function scanType(
    type: (typeof SCANNED_TYPES)[number],
    baseline: Map<string, Record<string, string | null>>,
    primaryBaselines: Map<string, Record<string, string>>,
  ): Promise<void> {
    let cursor: string | null = null;
    /** Resources the gate found stale, in page order — handed over AFTER the
     *  whole type was paged, see `handOver`. */
    const candidates: Candidate[] = [];
    /** Baselines to write for the nodes this page did NOT hand over, flushed
     *  once per page — see `flushBaselines`. */
    const pendingBaselines: Array<{ resourceId: string; digests: Record<string, string>; exists: boolean }> = [];
    /** A node Shopify returned whose id the baseline does not know — see the
     *  mismatch warning below. */
    let unmatched = 0;
    let seen = 0;
    for (let page = 0; page < MAX_PAGES_PER_TYPE; page++) {
      const { nodes, next } = await fetchPage(type.shopify, cursor);
      for (const node of nodes) {
        seen++;
        const mirrored = baseline.get(node.resourceId);
        if (!mirrored) unmatched++;
        // No mirror row is no longer a reason to skip: it is exactly the page
        // nobody has translated yet, which the PRIMARY baseline now covers.
        const previousDigests = mirrored ?? {};
        const previousPrimary = primaryBaselines.get(node.resourceId) ?? {};

        const primaryContent: Record<string, PrimaryContentEntry> = {};
        for (const entry of node.translatableContent ?? []) {
          primaryContent[entry.key] = { value: entry.value ?? "", digest: entry.digest };
        }
        // Nothing readable came back for this resource. An empty
        // `translatableContent` LIST is indistinguishable from an unread node, so
        // it is skipped rather than acted on - and no baseline is written from it
        // either. (A field cleared on Shopify is NOT an empty list but an entry
        // with `value: ""`, MEASURED 2026-11-30; that is handled per key.)
        if (Object.keys(primaryContent).length === 0) continue;

        const translations = collectTranslations(node);

        if (params.baselineOnly) {
          const next = nextPrimaryDigestBaseline(previousPrimary, primaryContent);
          if (next) {
            pendingBaselines.push({ resourceId: node.resourceId, digests: next, exists: primaryBaselines.has(node.resourceId) });
          }
          // The mirror's own digests are evidence too: the background sync holds
          // them while a translation is outdated, so a move seen while the switch
          // was off would otherwise be replayed by the first sweep after it is on.
          await advanceRowDigests(
            node.resourceId,
            translations.flatMap((row) => {
              const from = previousDigests[digestBaselineKey(row.locale, row.key)];
              const to = primaryContent[row.key]?.digest ?? null;
              return from && from !== to ? [{ locale: row.locale, key: row.key, from, to }] : [];
            }),
          );
          continue;
        }

        // The FULL gate, both entrances, exactly as the reconciliation will run
        // it — the same pure function rather than a hand-copied pre-check. A
        // hand copy of only the digest half is how this sweep once handed over
        // pages the gate then refused (re-translated in the Shopify admin:
        // digest moved, `outdated: false`), so nothing advanced their baseline
        // and they took a budget slot every night forever. Run WITH the fill,
        // because this sweep only ever runs for shops whose auto-translation is
        // on (the tick filters on it), and the fill is what the second entrance
        // produces.
        //
        // `reconcileStaleTranslations` remains the authority and runs the gate
        // again; this only decides what is worth asking it about.
        const staleEntries =
          findStaleTranslations(translations, primaryContent, previousDigests, {
            fillLocales: foreignLocales,
            previousPrimaryDigests: previousPrimary,
            // The same option the reconciliation passes, or a handle-only move
            // is refused here and never reaches the fill that exists for it —
            // and, like there, never for a BLOG, whose handle the resolver
            // always refuses (a handover slot spent on nothing).
            translateHandles: translateHandles && type.mirror !== "Blog",
          });
        if (staleEntries.length === 0) {
          // Nothing to repair: record what we saw, so the NEXT move of this
          // resource is provable. Only where it changed — see the header.
          const next = nextPrimaryDigestBaseline(previousPrimary, primaryContent);
          if (next) {
            pendingBaselines.push({ resourceId: node.resourceId, digests: next, exists: primaryBaselines.has(node.resourceId) });
          }
          continue;
        }

        // A stale node's baseline is NOT written here: the reconciliation writes
        // it after it decided, and a node not handed over this night must not
        // have its baseline advanced past a move nobody compared.
        if (candidates.length < MAX_CANDIDATES) {
          candidates.push({
            node,
            primaryContent,
            translations,
            previousDigests,
            previousPrimary,
            staleEntries,
            signature: staleSignature(staleEntries),
          });
        }
      }
      await flushBaselines();
      if (!next) break;
      cursor = next;
      if (page === MAX_PAGES_PER_TYPE - 1) result.truncatedTypes.push(type.shopify);
    }
    warnOnTotalMismatch();
    await handOver();

    /**
     * Hand the candidates over, at most `perType` of them.
     *
     * ORDER is the only protection against one thing: a resource the
     * reconciliation decided on but left standing (a handle it deliberately
     * kept, a run that failed) stays provably stale — the background sync holds
     * its digest and Shopify keeps saying `outdated` — so every night it would
     * be first in page order and, with `perType` of them, starve the rest of
     * the type. So a resource handed over by an earlier sweep with the SAME
     * stale entries (key, locale, digest) goes after every candidate that is new
     * or changed. Nothing is ever FILTERED: the whole type is paged first, the
     * repeated ones are still handed over whenever slots are left (always,
     * unless the type has more than `perType` genuinely new ones), and a
     * restart only forgets the hint. The hint is process-local on purpose — an
     * earlier attempt to remember "already handed over" in the primary baseline
     * hid moves for good, because that baseline also records "seen".
     */
    async function handOver(): Promise<void> {
      const memoryKey = `${shop}\u0000${type.mirror}`;
      const before = handedMemory.get(memoryKey) ?? new Map<string, { signature: string; at: number }>();
      const isRepeat = (c: Candidate) => before.get(c.node.resourceId)?.signature === c.signature;
      const ordered = [
        ...candidates.filter((c) => !isRepeat(c)),
        // Repeats: the one handed over LONGEST ago first, so they rotate.
        ...candidates
          .filter(isRepeat)
          .sort((a, b) => before.get(a.node.resourceId)!.at - before.get(b.node.resourceId)!.at),
      ];
      const clock = ++handoverClock;
      const handedNow = new Set<string>();
      let handedHere = 0;
      for (const candidate of ordered) {
        if (handedHere >= perType) break;
        const { node, primaryContent, translations, previousDigests, previousPrimary, staleEntries } = candidate;

        // After a managed stand-down only a resource with NOTHING to translate
        // is handed over (removals involve no AI call and are never refused).
        // The others are left exactly as they are — baseline included — and do
        // not spend a slot, so they are first in line when the budget returns.
        if (
          standDown &&
          staleEntries.some(
            (entry) => classifyStaleTranslation(entry, true, { translateHandles: translateHandles && type.mirror !== "Blog" }) === "retranslate",
          )
        ) {
          continue;
        }

        result.changed++;
        result.handed++;
        handedHere++;
        handedNow.add(node.resourceId);
        // The reconciliation writes this resource's next baseline itself, after
        // it has decided — or holds it back, when the daily brake refuses.
        const outcome = await reconcile({
          client: gateway,
          shop,
          resourceId: node.resourceId,
          resourceType: type.mirror,
          contentKind: type.contentKind,
          // Without this every sweep-started run shows a raw GID in the Tasks
          // tab; the title is right there in the node we already fetched.
          ...(primaryContent.title?.value ? { resourceTitle: primaryContent.title.value } : {}),
          translations,
          primaryContent,
          previousDigests,
          // Only a baseline this sweep actually LOADED is handed over. A
          // resource missing from the map (a truncated type, an id spelled
          // differently by another writer) may well have a row, and `{}` would
          // tell the reconciliation "no row" — it would then write a fresh map
          // over the real one, discarding held keys and the move it records.
          // Left undefined, the reconciliation reads the row itself.
          ...(primaryBaselines.has(node.resourceId) ? { previousPrimaryDigests: previousPrimary } : {}),
          // The FILL: the sweep already knows the shop's published foreign
          // locales — it queries a `translations(locale:)` alias per locale —
          // so a key it proved moved is translated into all of them, not only
          // into the ones that happened to hold a translation before.
          foreignLocales,
        });
        if (outcome?.managedStandDown) {
          // Nothing was touched; the proof stays where it is for the night the
          // budget is back. No row digest is ever advanced for a handed-over
          // entry: a successful register mirrors the new digest, a confirmed
          // removal deletes the row (Shopify then stops reporting `outdated`
          // and the background sync advances by itself), and advancing here
          // would erase the proof of a run that fails afterwards.
          standDown = true;
        }
      }
      // What to remember: the signature of every candidate handed over now, and
      // of those handed over earlier that are still waiting unchanged.
      const remembered = new Map<string, { signature: string; at: number }>();
      for (const candidate of candidates) {
        const id = candidate.node.resourceId;
        if (handedNow.has(id)) remembered.set(id, { signature: candidate.signature, at: clock });
        else if (isRepeat(candidate)) remembered.set(id, before.get(id)!);
      }
      if (remembered.size === 0) handedMemory.delete(memoryKey);
      else handedMemory.set(memoryKey, remembered);
    }

    /**
     * Write the collected baselines: one `createMany` for the resources seen
     * for the first time (the whole catalogue, once, on a shop's first sweep)
     * and one update per resource whose text really moved. Best-effort — a
     * failed write only means the same comparison runs again next night.
     */
    async function flushBaselines(): Promise<void> {
      if (pendingBaselines.length === 0) return;
      const batch = pendingBaselines.splice(0);
      try {
        const fresh = batch.filter((entry) => !entry.exists);
        if (fresh.length > 0) {
          await db.primaryDigestBaseline.createMany({
            data: fresh.map((entry) => ({
              shop,
              resourceId: entry.resourceId,
              resourceType: type.mirror,
              digests: entry.digests,
            })),
            skipDuplicates: true,
          });
        }
        for (const entry of batch.filter((candidate) => candidate.exists)) {
          await db.primaryDigestBaseline.updateMany({
            where: { shop, resourceId: entry.resourceId },
            data: { digests: entry.digests },
          });
        }
      } catch (error: unknown) {
        logger.warn("[DriftScan] Could not write primary digest baselines", {
          context: "DriftScan",
          shop,
          type: type.shopify,
          count: batch.length,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    /**
     * Every node Shopify returned was unknown to the baseline, while the
     * baseline is not empty. The likely cause is that the two sides spell the
     * same resource's GID differently — pages have historically been
     * `gid://shopify/OnlineStorePage/...` as well as `gid://shopify/Page/...`.
     * Nothing here can repair that, but a permanent silent no-op is the one
     * outcome a sweep must never have, so it says so with one id from each side.
     */
    function warnOnTotalMismatch(): void {
      if (seen === 0 || unmatched < seen || baseline.size === 0) return;
      logger.warn("[DriftScan] No swept resource matched the mirror — check the id spelling", {
        context: "DriftScan",
        shop,
        type: type.shopify,
        seen,
        mirrorRows: baseline.size,
        mirrorExample: [...baseline.keys()][0],
      });
    }
  }

  /**
   * Move mirror digests from the value that was read to the current one. Each
   * write is CONDITIONAL on the digest still being what was read, so a repair
   * (or save) that wrote the row meanwhile is never overwritten. Best-effort.
   */
  async function advanceRowDigests(
    resourceId: string,
    moves: Array<{ locale: string; key: string; from: string; to: string | null }>,
  ): Promise<void> {
    if (moves.length === 0) return;
    try {
      for (const move of moves) {
        await db.contentTranslation.updateMany({
          where: { shop, resourceId, locale: move.locale, key: move.key, marketId: "", digest: move.from },
          data: { digest: move.to },
        });
      }
    } catch (error: unknown) {
      logger.warn("[DriftScan] Could not advance mirror digests", {
        context: "DriftScan",
        shop,
        resourceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Every published locale's translations of one node, as the reconciliation
   *  reads them. Global layer only — the market overrides are removed by the
   *  purge that follows, and are never a reason to start one. */
  function collectTranslations(node: ScanNode): SyncedTranslation[] {
    const out: SyncedTranslation[] = [];
    foreignLocales.forEach((locale, index) => {
      const rows = node[`l${index}`] as
        | Array<{ key: string; value: string | null; outdated?: boolean }>
        | null
        | undefined;
      for (const row of rows ?? []) {
        // Shopify answers with a row per translatable KEY and `value: null`
        // where that locale has nothing — every sweep in this repo filters on
        // it, or an untranslated locale reads as translated.
        if (row.value === null || row.value === undefined) continue;
        out.push({
          key: row.key,
          value: row.value,
          locale,
          marketId: "",
          ...(row.outdated === undefined ? {} : { outdated: row.outdated }),
        });
      }
    });
    return out;
  }

  async function fetchPage(
    resourceType: string,
    after: string | null,
  ): Promise<{ nodes: ScanNode[]; next: string | null }> {
    // One alias per locale, exactly like the menu sweep: the alternative is a
    // query per locale per page, which multiplies the only expensive part of
    // this module by the number of languages the shop publishes.
    const variableDefs = foreignLocales.map((_, i) => `$loc${i}: String!`).join(", ");
    const localeSelections = foreignLocales
      .map((_, i) => `l${i}: translations(locale: $loc${i}) { key value outdated }`)
      .join("\n            ");
    const pageSize = Math.min(
      SWEEP_MAX_NODES,
      Math.max(SWEEP_MIN_NODES, Math.floor(SWEEP_MAX_NODES / Math.max(1, foreignLocales.length))),
    );
    const variables: Record<string, unknown> = { first: pageSize, after };
    foreignLocales.forEach((locale, i) => {
      variables[`loc${i}`] = locale;
    });

    const response = await gateway.graphql(
      `#graphql
        query translationDriftSweep($first: Int!, $after: String${variableDefs ? `, ${variableDefs}` : ""}) {
          translatableResources(first: $first, after: $after, resourceType: ${resourceType}) {
            edges {
              node {
                resourceId
                translatableContent { key value digest }
                ${localeSelections}
              }
            }
            pageInfo { hasNextPage endCursor }
          }
        }`,
      { variables },
    );
    const payload = (await response.json()) as {
      data?: {
        translatableResources?: {
          edges?: Array<{ node: ScanNode }> | null;
          pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } | null;
        } | null;
      };
      errors?: Array<{ message?: string }>;
    };
    if (payload.errors?.length) throw new Error(payload.errors[0]?.message || "GraphQL error");
    const connection = payload.data?.translatableResources;
    return {
      nodes: (connection?.edges ?? []).map((edge) => edge.node),
      next: connection?.pageInfo?.hasNextPage ? (connection.pageInfo.endCursor ?? null) : null,
    };
  }
}
