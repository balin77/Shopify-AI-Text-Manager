/**
 * The periodic sweep that stands in for the webhook Shopify does not send.
 *
 * Sibling of `SeoAuditAutoRunService` and `SeoCrawlAutoRunService`, and the tick
 * semantics are deliberately identical to theirs — hourly ticks so a restart
 * cannot make a shop miss its window, entitlement AND consent filtered IN THE
 * QUERY, a backoff STAMP written on every path (an unstamped shop wins the due
 * query forever), a per-tick cap, longest-waiting first with nulls first
 * (Postgres sorts NULLS LAST and would otherwise starve a shop that has never
 * been swept).
 *
 * What is different, and why:
 *
 * - CONSENT IS THE FEATURE'S OWN SWITCH, not a new one. `autoTranslateExternal-
 *   Changes` is exactly the merchant's answer to "notice when a text changes
 *   outside the app and do something about it", and this sweep is how that
 *   promise reaches the four types with no webhook. A second checkbox for the
 *   same decision would only be a way for the two to disagree.
 *
 * - THE PLAN GATE IS THE FEATURE'S OWN (`AUTO_TRANSLATE_MIN_PLAN`), ANDed with
 *   the switch, because the column survives a downgrade by design and every
 *   read of it is supposed to re-check the plan.
 *
 * - DAILY rather than weekly. The sweep reads digests the shop already has and
 *   only pays a Shopify round trip for types the shop actually translated, so
 *   it is far cheaper than the crawl; and a translation describing text that no
 *   longer exists is live on the storefront the whole time it goes unnoticed.
 *
 * What it deliberately does NOT do: decide anything. It hands each changed
 * resource to `reconcileStaleTranslations`, the same function a real webhook
 * reaches, and every rule about purging, re-translating, declining, the digest
 * gate and the market layer stays there.
 */

import { db } from "../../db.server";
import { createAdminClientFromShop } from "../../utils/admin-client.server";
import { isShopConnectionBlockedError } from "../../utils/shop-connection-state.server";
import { logger } from "../../utils/logger.server";
import { meetsPlan } from "../../utils/planUtils";
import type { Plan } from "../../config/plans";
import { PLAN_CONFIG } from "../../config/plans";
import { AUTO_TRANSLATE_MIN_PLAN } from "./translation-change-policy.shared";

/** Disable the whole sweep without a redeploy. */
const SWEEP_DISABLED = process.env.TRANSLATION_DRIFT_SCAN_DISABLED === "true";

/** How often the sweep looks for due shops. Default 1h. */
const TICK_INTERVAL_MS = parseInt(
  process.env.TRANSLATION_DRIFT_SCAN_INTERVAL_MS || String(60 * 60 * 1000),
  10,
);

/** A shop becomes due again this long after its last sweep. Default 24h. */
const DUE_AFTER_MS = parseInt(
  process.env.TRANSLATION_DRIFT_SCAN_DUE_MS || String(24 * 60 * 60 * 1000),
  10,
);

/**
 * Shops swept per tick. Each sweep is a handful of paged queries plus, for the
 * few resources that really moved, a reconciliation that may start a detached
 * AI run — so this is a concurrency limit on those runs, not a batch size.
 */
/**
 * Past this since the last sweep, the shop's baselines are treated as the text
 * of a time nobody was watching and the sweep only re-records them (see
 * `baselineOnly` in the scan). Three missed days rather than one, so a restart
 * or a slow night never costs a shop its repairs.
 */
const STALE_SWEEP_AFTER_MS = DUE_AFTER_MS * 3;

/** Failed baseline-only nights in a row after which the shop is stamped anyway. */
const MAX_BASELINE_FAILED_NIGHTS = 3;

const MAX_SHOPS_PER_TICK = Math.max(
  1,
  parseInt(process.env.TRANSLATION_DRIFT_SCAN_BATCH_SIZE || "5", 10),
);

/** Plans entitled to the auto-translation — derived, never hardcoded. */
const ENTITLED_PLANS: Plan[] = (Object.keys(PLAN_CONFIG) as Plan[]).filter((plan) =>
  meetsPlan(plan, AUTO_TRANSLATE_MIN_PLAN),
);

export interface TranslationDriftTickStats {
  candidates: number;
  /** Resources handed to the reconciliation across every shop in this tick. */
  handed: number;
  errored: number;
  /** Sweeps that could not establish silence for at least one type — a failed
   *  query, a truncated baseline or a paging ceiling. Carried out of the scan
   *  so "0 handed" is never read as "0 changed". */
  incomplete: number;
  /** Retries from the retry list that started a run. */
  retried: number;
}

export class TranslationDriftAutoRunService {
  private static instance: TranslationDriftAutoRunService;
  private intervalId: NodeJS.Timeout | null = null;
  private isRunning = false;
  /** Overlap guard: a tick can outlast the interval (slow shops, a retry list). */
  private ticking = false;
  /**
   * Shops whose BASELINE-ONLY night did not finish cleanly (a type failed). They
   * stay unstamped so the next pass is baseline-only again, and this map keeps
   * them out of the due query until their next window, so they neither run
   * hourly nor starve the other shops of the per-tick cap. Process-local: a
   * restart only brings the retry forward (a baseline-only pass starts no AI).
   */
  private baselineRetryAfter = new Map<string, number>();
  /** Failed baseline-only nights in a row per shop (process-local). */
  private baselineFailures = new Map<string, number>();

  private constructor() {}

  static getInstance(): TranslationDriftAutoRunService {
    if (!TranslationDriftAutoRunService.instance) {
      TranslationDriftAutoRunService.instance = new TranslationDriftAutoRunService();
    }
    return TranslationDriftAutoRunService.instance;
  }

  /**
   * Start the sweep. Runs once immediately, then on TICK_INTERVAL_MS.
   * Idempotent — safe to call from every authenticated request.
   */
  start(): void {
    if (this.isRunning) return;
    if (SWEEP_DISABLED) {
      logger.info("[TranslationDrift] Disabled via TRANSLATION_DRIFT_SCAN_DISABLED - not starting");
      return;
    }
    if (ENTITLED_PLANS.length === 0) {
      logger.info("[TranslationDrift] No plan grants auto-translation - not starting");
      return;
    }

    this.isRunning = true;
    logger.info(
      `[TranslationDrift] Starting sweep (every ${Math.round(TICK_INTERVAL_MS / 60000)}min, ` +
        `due after ${Math.round(DUE_AFTER_MS / 3600000)}h, batch ${MAX_SHOPS_PER_TICK})`,
    );

    this.tick().catch((err) =>
      logger.error("[TranslationDrift] Unhandled error in initial tick", {
        error: err instanceof Error ? err.message : String(err),
      }),
    );

    this.intervalId = setInterval(() => {
      this.tick().catch((err) =>
        logger.error("[TranslationDrift] Unhandled error in scheduled tick", {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }, TICK_INTERVAL_MS);
  }

  /** Stop the sweep. */
  stop(): void {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    this.isRunning = false;
    logger.info("[TranslationDrift] Stopped");
  }

  /** One sweep over the due shops. Public so tests can drive it directly. */
  async tick(now: Date = new Date()): Promise<TranslationDriftTickStats> {
    const stats: TranslationDriftTickStats = { candidates: 0, handed: 0, errored: 0, incomplete: 0, retried: 0 };
    if (this.ticking) return stats;
    this.ticking = true;
    try {
      return await this.runTick(now, stats);
    } finally {
      this.ticking = false;
    }
  }

  private async runTick(now: Date, stats: TranslationDriftTickStats): Promise<TranslationDriftTickStats> {
    const shops = await this.findDueShops(now);
    stats.candidates = shops.length;
    if (shops.length === 0) return stats;

    const { scanTranslationDrift } = await import("./translation-drift-scan.server");
    const { translationForeignLocales } = await import("./stale-translations.shared");
    const { getCachedShopLocales } = await import("../../utils/shop-locales-cache.server");
    const { ShopifyApiGateway } = await import("../shopify-api-gateway.service");

    for (const settings of shops) {
      // The stamp is a BACKOFF, and skipping it is how a shop gets retried on
      // the next tick instead of in 24 hours. Only ONE case earns that: a
      // locale lookup that failed, where the sweep never ran at all. Every
      // other path stamps, including a failure — an unstamped shop wins the due
      // query forever and would be swept on every tick.
      let stampThisShop = true;
      let preStamped = false;
      try {
        const admin = await createAdminClientFromShop(settings.shop);
        // CLAUDE.md's rule is "never gate on a failed lookup, and do not catch
        // around it — it re-throws 401 so the request can re-authenticate".
        // Here there is no request to re-authenticate: this is a background
        // tick, and an uncaught throw would only cost the whole shop's sweep.
        // So it is caught AND the shop is left unstamped, which is the only
        // thing that actually makes it "try again next tick": an empty locale
        // list would otherwise be indistinguishable from a single-language shop
        // and the sweep would report a clean no-op for a whole day.
        let localeLookupFailed = false;
        let blockedMeanwhile = false;
        const locales = await getCachedShopLocales(admin as never, settings.shop).catch((e: unknown) => {
          if (isShopConnectionBlockedError(e)) blockedMeanwhile = true;
          else localeLookupFailed = true;
          return [];
        });
        if (blockedMeanwhile) {
          // The shop got blocked after the client was created: quiet skip, stamped.
          logger.debug(`[TranslationDrift] ${settings.shop} skipped - connection blocked`);
          continue;
        }
        // `getCachedShopLocales` answers `[]` for a lookup that failed quietly; a
        // shop always has its primary locale, so an empty list is a failed read
        // and never "no languages".
        if (!localeLookupFailed && !blockedMeanwhile && locales.length === 0) localeLookupFailed = true;
        if (localeLookupFailed) {
          stats.errored++;
          stampThisShop = false;
          logger.warn(`[TranslationDrift] Locale lookup failed for ${settings.shop} - not stamping`, {
            context: "TranslationDrift",
          });
          continue;
        }
        // Every non-primary locale, unpublished ones included (a language being
        // prepared is translated like an active one).
        const foreignLocales = translationForeignLocales(locales);

        // A shop whose last sweep is long past (or missing) was not being
        // looked at — switch off, plan below Max — so its baselines describe
        // the text as it was then. This sweep only re-records them.
        const baselineOnly =
          !settings.lastTranslationScanAt ||
          now.getTime() - settings.lastTranslationScanAt.getTime() > STALE_SWEEP_AFTER_MS;
        // Stamp BEFORE the sweep, so a sweep that crashes the process (or
        // outlasts the tick) is not started again on every following tick. Not
        // for a baseline-only shop: there a crash must leave the old stamp, or
        // the next night would be a NORMAL sweep against baselines of a time
        // nobody was watching (the replay this mode exists to prevent). The
        // mode itself was decided from the stamp read above, so stamping now
        // does not change it.
        if (!baselineOnly) {
          await this.stamp(settings.shop, now);
          preStamped = true;
        }
        const result = await scanTranslationDrift({
          gateway: new ShopifyApiGateway(admin as never, settings.shop),
          shop: settings.shop,
          foreignLocales,
          baselineOnly,
          primaryLocale: locales.find((l: { primary: boolean }) => l.primary)?.locale,
        });
        stats.handed += result.handed;

        // THE RETRY LIST (translation-retry.server.ts): work the merchant's
        // daily limit refused, and runs that failed. Here and not in a tick of
        // its own, because this is already the one place that runs per shop,
        // entitled and consenting, once a day — and a failure of it must not
        // cost the sweep above, so it is caught on its own.
        try {
          const { processTranslationRetries } = await import("./translation-retry.server");
          const retries = await processTranslationRetries({
            shop: settings.shop,
            client: admin as never,
            foreignLocales,
            dailyLimit: (
              await (await import("./translation-change-policy.server")).loadTranslationChangePolicy(settings.shop)
            ).autoTranslateDailyLimit,
          });
          stats.retried += retries.started;
        } catch (err) {
          logger.warn(`[TranslationDrift] Retry list failed for ${settings.shop}`, {
            context: "TranslationDrift",
            error: err instanceof Error ? err.message : String(err),
          });
        }
        if (baselineOnly && result.failedTypes.length > 0) {
          // The references were not all re-recorded: a normal sweep tomorrow
          // would compare against old digests. Leave the stamp as it was (still
          // stale, so the next pass is baseline-only again) and retry in a day.
          // A type that fails every night must not hold the shop back for good:
          // after MAX_BASELINE_FAILED_NIGHTS the shop is stamped anyway and the
          // broken type goes the normal failure way (reported each sweep), while
          // the other types are swept normally.
          const failures = (this.baselineFailures.get(settings.shop) ?? 0) + 1;
          if (failures >= MAX_BASELINE_FAILED_NIGHTS) {
            logger.warn(`[TranslationDrift] Baseline-only night failed ${failures} times in a row for ${settings.shop} - stamping anyway`, {
              context: "TranslationDrift",
              shop: settings.shop,
              failedTypes: result.failedTypes,
            });
            this.baselineFailures.delete(settings.shop);
            this.baselineRetryAfter.delete(settings.shop);
          } else {
            this.baselineFailures.set(settings.shop, failures);
            stampThisShop = false;
            this.baselineRetryAfter.set(settings.shop, now.getTime() + DUE_AFTER_MS);
          }
        } else {
          this.baselineFailures.delete(settings.shop);
          this.baselineRetryAfter.delete(settings.shop);
        }
        if (result.failedTypes.length > 0 || result.truncatedTypes.length > 0) {
          stats.incomplete++;
          logger.warn(`[TranslationDrift] Sweep incomplete for ${settings.shop}`, {
            context: "TranslationDrift",
            failedTypes: result.failedTypes,
            truncatedTypes: result.truncatedTypes,
          });
        }
      } catch (err) {
        if (isShopConnectionBlockedError(err)) {
          // Known dead access (the BLOCKED line was logged once): skip quietly.
          // Still stamped below, so the shop is looked at again in a day.
          logger.debug(`[TranslationDrift] ${settings.shop} skipped - connection blocked`);
          continue;
        }
        stats.errored++;
        logger.warn(`[TranslationDrift] Sweep failed for ${settings.shop}`, {
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (stampThisShop && !preStamped) await this.stamp(settings.shop, now);
      }
    }

    logger.info(
      `[TranslationDrift] Tick done: ${stats.candidates} shop(s), ${stats.handed} resource(s) ` +
        `reconciled, ${stats.retried} retried, ${stats.incomplete} incomplete, ${stats.errored} errored`,
    );
    return stats;
  }

  /**
   * Shops entitled to the auto-translation, with the switch on, whose last
   * sweep is missing or older than the due window — longest-waiting first.
   */
  private async findDueShops(now: Date) {
    const dueBefore = new Date(now.getTime() - DUE_AFTER_MS);
    for (const [shop, until] of this.baselineRetryAfter) {
      if (until <= now.getTime()) this.baselineRetryAfter.delete(shop);
    }
    const backedOff = [...this.baselineRetryAfter.keys()];
    return db.aISettings.findMany({
      where: {
        ...(backedOff.length > 0 ? { shop: { notIn: backedOff } } : {}),
        subscriptionPlan: { in: ENTITLED_PLANS },
        // Entitlement AND consent, both in the query: the column survives a
        // downgrade by design, so neither half may be assumed from the other.
        autoTranslateExternalChanges: true,
        OR: [{ lastTranslationScanAt: null }, { lastTranslationScanAt: { lt: dueBefore } }],
      },
      select: { shop: true, lastTranslationScanAt: true },
      // Nulls first: a shop never swept is the longest waiting.
      orderBy: { lastTranslationScanAt: { sort: "asc", nulls: "first" } },
      take: MAX_SHOPS_PER_TICK,
    });
  }

  /** Backoff stamp — never a lock. A failed write must not abort the sweep. */
  private async stamp(shop: string, now: Date): Promise<void> {
    await db.aISettings
      .update({ where: { shop }, data: { lastTranslationScanAt: now } })
      .catch(() => {});
  }
}
