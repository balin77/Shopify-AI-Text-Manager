/**
 * `Task.error` holds a machine code for the task types that have no locale
 * context when they write it — the detached crawl handler, the stuck-task
 * reaper (task-recovery.service.js) and every runner in
 * `app/routes/api-ai-handlers/`, which finishes long after the request that
 * started it. Those codes must be translated at render time, never shown raw.
 *
 * Everything else keeps storing a human-readable message and passes through
 * untouched, so this is safe to apply to any task's error.
 *
 * ── The wire format ──────────────────────────────────────────────────────
 *
 * `<code>[:<arg>[:<arg>…]]`, colon-separated, and it is a WIRE FORMAT: rows
 * written by an older build sit in merchants' databases until `expiresAt`
 * (up to three days), so a code may never be renamed or have its argument
 * order changed — the old row would render as its own machine string. The
 * same rule is what protects the ENGLISH sentences those runners used to
 * store: none of them contains a colon before its first word, so they miss
 * every case below and reach the merchant through the pass-through exactly
 * as they do today.
 *
 * Numbers are arguments and are substituted into the translated sentence at
 * render time. A recognised code whose numeric arguments cannot be read falls
 * back to a neutral sentence — never to a half-substituted template, and never
 * to the raw code.
 *
 * The " (invalid AI API key)" note the bulk runners used to glue onto their
 * English sentence is a FLAG argument (`1`), so it is translated with the rest
 * instead of being English appended to German.
 */
/**
 * True for the machine code the orphan recovery writes (`task_interrupted`).
 * Pages show it as a WARNING, not a red error: nothing is wrong with the
 * merchant's shop or input, the app was restarted under the run.
 */
export function isInterruptedTaskError(error: string | null | undefined): boolean {
  return typeof error === "string" && error.split(":")[0] === "task_interrupted";
}

/** `BlockSource` (crawl.service.ts) → its explanatory text in `seo.crawlPage`.
 *  Shared with the crawl page so both render the same attribution. */
export const BLOCK_SOURCE_TEXT_KEY: Record<string, string> = {
  cloudflare_challenge: "blockedByCloudflareChallenge",
  cloudflare_waf: "blockedByCloudflareWaf",
  cloudflare_unattributed: "blockedByCloudflareUnattributed",
  shopify_rate_limit: "blockedByShopifyRateLimit",
  shopify_security: "blockedByShopifySecurity",
  rate_limit: "blockedByRateLimit",
  unknown: "blockedByUnknown",
};

/**
 * English fallbacks for the counted codes, used when the bundle does not carry
 * the key (an older language file, a partial `t` in a test). Same shape as the
 * `t?.tasks?.x || "…"` fallbacks the crawl codes above already use — the point
 * is that a missing translation costs the merchant the language, never the
 * information.
 */
const FALLBACK: Record<string, string> = {
  rowsFailed: "{count} row(s) could not be saved.",
  rowsFailedOfTotal: "{count} of {total} row(s) could not be saved.",
  itemsFailed: "{count} of {total} item(s) failed.",
  imagesFailed: "{count} of {total} image(s) failed.",
  fixesFailed: "{count} of {total} fix(es) failed.",
  altImagesFailed: "{count} of {total} image(s) failed.",
  batchesAllFailed: "Every AI batch call failed ({total} in total).",
  batchesFailed: "{count} of {total} AI batch call(s) failed — the entries in them received no keyword suggestions.",
  localeScansFailed: "Every language scan failed ({total} in total) — see the logs for details.",
  aiEmptyValue: "The AI returned an empty value.",
  itemMissing: "This entry no longer exists in the content cache — reload it and try again.",
  webpBatchNotStarted: "The image conversion could not be started. No image was changed — please try again.",
  webpExpiredInQueue:
    "Not converted: the conversion waited in the queue for too long and was not started any more. The image is unchanged and the image operation was credited back — start it again if you still want it.",
  slugEmpty: "The translated URL slug for {language} came out empty and was not saved.",
  invalidApiKey: "(the AI API key was rejected)",
  someFailed: "Some entries could not be processed — open the task for details.",
  translationsNotMirrored:
    "{count} translation(s) were saved on Shopify but could not be written to this app's cache — reload the item to see them here.",
  seoOtherHalfUnreadable:
    "The other half of the SEO text (title or description) could not be read from Shopify, so nothing was saved. Your text is kept - please try again.",
  translationRepairIncomplete:
    "The automatic translation could not be carried out for {count} field(s) because the changed text could not be read from Shopify. Existing translations were not deleted but may be out of date — save the item again or reload it.",
  translationsNoneUsable: "The automatic re-translation produced no usable translation.",
  managedAiBudgetExceeded:
    "The AI volume included in your plan is used up for this period. Nothing was changed — your translations were left as they are.",
  managedAiTasterExhausted:
    "Your free AI trial is used up — it is a one-time grant and does not reset. Nothing was changed. Add your own API key to continue for free, or choose an AI-included plan.",
  managedAiConsentMissing:
    "AI processing has not been confirmed for this shop, so this ran nothing and changed nothing. Confirm it in Settings and try again.",
  managedAiUnavailable:
    "The included AI was temporarily unavailable, so this ran nothing and changed nothing. Please try again later.",
  serverShuttingDown:
    "The server was restarted during this run. Entries translated before that were saved where possible; the rest was not translated. Please check the result and run it again.",
  handleRedirectsMissing:
    "{count} URL handle(s) were re-translated, but no redirect could be created for the previous address — add it under URL redirects, or old links will lead nowhere.",
  batchSubmitRefused:
    "The AI provider did not accept the job, so nothing was started and nothing was charged. You can run it again immediately instead.",
  batchSubmitRefusedWithDetail:
    "The AI provider did not accept the job ({detail}), so nothing was started and nothing was charged. You can run it again immediately instead.",
  batchSubmitUnconfirmed:
    "The AI provider did not confirm whether it accepted the job, so nothing was written. If the job did run at the provider, the estimated maximum cost is charged as a precaution (or only the part that actually ran, where that could be established). Please start the run again, or run it immediately.",
  batchExpired:
    "The AI provider did not finish the job within its time limit, so nothing was written. Nothing was charged for work that was not done. Please start the run again.",
  batchFailed:
    "The AI provider could not process this job, so nothing was written. Please start the run again, or run it immediately.",
  batchCollectFailed:
    "The AI provider's result could not be fully retrieved or applied; some translations may already be saved. A new run only fills in what is still missing.",
  batchNotAvailable:
    "The cheaper batch mode is not available for this store, so nothing was started. Run it immediately instead.",
  batchNothingToSubmit:
    "Nothing in this selection could be sent as a batch. Run it immediately instead.",
  aiKeyMissing:
    "The AI key this job was submitted with is no longer stored, so the result could not be collected. Add the key again and start the run again.",
  autoTranslateDailyLimit:
    "Automatic first translations paused for today: your daily limit of {cap} items was reached, and {count} further items are on the retry list. They are translated in the nightly retry as soon as the limit allows.",
};

function phrase(t: any, key: string): string {
  const value = t?.tasks?.taskErrors?.[key];
  if (typeof value === "string" && value.trim() !== "") return value;
  // A key that is in neither table would hand `fill()` an `undefined` and
  // throw inside a render — the neutral sentence is the floor.
  return FALLBACK[key] ?? FALLBACK.someFailed;
}

/** Substitutes every `{name}` occurrence. Never leaves a placeholder behind
 *  for a value it was given, and never throws on one it was not. */
function fill(template: string, vars: Record<string, string | number>): string {
  let out = template;
  for (const [name, value] of Object.entries(vars)) {
    out = out.split(`{${name}}`).join(String(value));
  }
  return out;
}

/** A count argument is a plain non-negative integer or it is unusable — a
 *  `parseInt` would happily read "3 of 40 row(s)" as 3. */
function count(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!/^\d{1,9}$/.test(trimmed)) return null;
  return Number(trimmed);
}

/** The rejected-key note rides on the same line rather than in a second
 *  sentence: it is the REASON the count is what it is. */
function withApiKeyNote(text: string, flagged: boolean, t: any): string {
  return flagged ? `${text} ${phrase(t, "invalidApiKey")}` : text;
}

export function taskErrorText(raw: string | null | undefined, t: any): string | null {
  if (!raw) return null;

  const crawl = t?.seo?.crawlPage ?? {};
  // The crawl encodes attribution as `bot_blocked:<blocker>` — the code is
  // everything before the colon, and the counted codes below read their
  // arguments out of the same split.
  const parts = raw.split(":");
  const neutral = () => phrase(t, "someFailed");

  switch (parts[0]) {
    case "task_timed_out":
      return t?.tasks?.taskTimedOut || "Task timed out — no progress within the allowed time.";
    // Written by the orphan recovery (orphan-run-recovery.js) when the process
    // that owned a detached run is gone — a redeploy, an OOM kill. A different
    // code from `task_timed_out` on purpose: "we restarted under it" is
    // actionable ("start it again"), "it stopped reporting progress" invites the
    // merchant to look for a fault in their own shop.
    case "task_interrupted":
      return t?.tasks?.taskInterrupted || "Interrupted by a server restart. Please start it again.";
    // The provider stopped answering for a waiting batch (BulkTranslateBatch,
    // PLAN_BULK_TRANSLATE_BATCHING 19.4): written with Task.status of the same name.
    case "batch_unreachable":
      return t?.tasks?.batchUnreachable || "The AI provider no longer answers for this job. Nothing was written. Please start the run again.";
    // The Batch-API mode of the bulk translate run (PLAN_BULK_TRANSLATE_BATCHING). The provider's own
    // words (when it gave any) ride after the first colon and may themselves contain colons.
    case "batch_submit_refused": {
      const detail = parts.slice(1).join(":").trim();
      return detail
        ? fill(phrase(t, "batchSubmitRefusedWithDetail"), { detail })
        : phrase(t, "batchSubmitRefused");
    }
    case "batch_submit_unconfirmed":
      return phrase(t, "batchSubmitUnconfirmed");
    case "batch_expired":
      return phrase(t, "batchExpired");
    case "batch_failed":
      return phrase(t, "batchFailed");
    case "batch_collect_failed":
      return phrase(t, "batchCollectFailed");
    case "batch_not_available":
      return phrase(t, "batchNotAvailable");
    case "batch_nothing_to_submit":
      return phrase(t, "batchNothingToSubmit");
    case "ai_key_missing":
      return phrase(t, "aiKeyMissing");
    case "bot_blocked": {
      const base = crawl.errorBotBlocked || null;
      // Without the attribution the merchant only sees "something blocked the
      // crawl" and is left guessing — which is what the generic text used to
      // do, badly, by pointing at a Cloudflare dashboard most shops don't have.
      const detailKey = BLOCK_SOURCE_TEXT_KEY[parts[1] ?? ""];
      const detail = detailKey ? crawl[detailKey] : null;
      return base && detail ? `${base} ${detail}` : base;
    }
    case "storefront_password":
      return crawl.errorStorefrontPassword || null;
    case "invalid_domain":
    case "crawl_failed":
    case "analysis_unavailable":
      return crawl.errorGeneric || null;
    case "links_analysis_unavailable":
      return t?.tasks?.linksAnalysisUnavailable || null;
    // The snapshot half of the same event, as written to SeoCrawlSnapshot.error.
    case "interrupted":
      return crawl.errorInterrupted || null;

    // ── Counted partial failures (the bulk runners) ──────────────────────
    //
    // `rows_failed` carries a total where the runner knows one and only the
    // count where it does not (the bulk translate run counts saved UNITS, not
    // rows, so `saved + failed` would not be the number of rows).
    // The auto-translation repair registered on Shopify but could not write
    // some of those rows to the local mirror. NOT a failure of the translation
    // — the storefront serves it — but every editor in this app renders from
    // the mirror, so the merchant would see an empty field and no reason for
    // it. The advice names the ITEM rather than a product: the repair is
    // generic over every surface (a page's body, a metaobject field, a theme
    // key, a menu title), and the Task row already says which resource it was.
    // Nothing the AI returned could be registered — a provider error, an empty
    // answer, an echo that never came. Its own code rather than a count: zero
    // of zero says nothing a merchant can act on.
    // A one-sided SEO save whose other half could not be read (seo-half-refusal.shared.ts): nothing was
    // saved. The SAME code is the editor's error text and a bulk run's per-item failure.
    case "seoOtherHalfUnreadable":
      return phrase(t, "seoOtherHalfUnreadable");
    case "translations_none_usable":
      return phrase(t, "translationsNoneUsable");
    // The brake on first translations proven by the primary digest baseline
    // alone (stale-translation-sync.server.ts): `<refused>:<cap>`. Written from
    // a webhook, which has no merchant locale — hence a code.
    case "auto_translate_daily_limit": {
      const refused = count(parts[1]);
      const cap = count(parts[2]);
      if (refused === null || cap === null) return neutral();
      return fill(phrase(t, "autoTranslateDailyLimit"), { count: refused, cap });
    }
    // A handle was re-translated but its OLD foreign URL got no redirect —
    // unattended, so the Task row is the only place the merchant learns it.
    case "handle_redirects_missing": {
      const missed = count(parts[1]);
      if (missed === null) return neutral();
      return fill(phrase(t, "handleRedirectsMissing"), { count: missed });
    }
    // A repair that could not be carried out (the changed text could not be
    // read back, or the repair threw before it started) on a surface no retry
    // row can rebuild: `<count>`. Nothing was deleted.
    case "translation_repair_incomplete": {
      const owed = count(parts[1]);
      if (owed === null) return neutral();
      return fill(phrase(t, "translationRepairIncomplete"), { count: owed });
    }
    case "translations_not_mirrored": {
      const missed = count(parts[1]);
      if (missed === null) return neutral();
      return fill(phrase(t, "translationsNotMirrored"), { count: missed });
    }
    // A managed run that STOOD DOWN. It is deliberately not a failure of the
    // automation: nothing was translated and — the part the merchant cares
    // about — nothing was deleted. The reason is the machine code's second
    // half; an unknown one still says the safe thing rather than falling
    // through to the raw string.
    case "managed_ai_refused": {
      const reason = parts[1];
      if (reason === "budgetExceeded") return phrase(t, "managedAiBudgetExceeded");
      if (reason === "tasterExhausted") return phrase(t, "managedAiTasterExhausted");
      if (reason === "consentMissing") return phrase(t, "managedAiConsentMissing");
      return phrase(t, "managedAiUnavailable");
    }
    // The run was cut short by a server restart (deploy): see the bulk-editor
    // translate runner. Not a failure of the text; the finished part was saved.
    case "server_shutting_down":
      return phrase(t, "serverShuttingDown");
    case "rows_failed": {
      const failed = count(parts[1]);
      if (failed === null) return neutral();
      const total = count(parts[2]);
      return total === null
        ? fill(phrase(t, "rowsFailed"), { count: failed })
        : fill(phrase(t, "rowsFailedOfTotal"), { count: failed, total });
    }
    // The three SEO bulk-fix runners. Same shape, different noun — a merchant
    // reading "3 of 40 failed" on the alt-text run wants to know it is images.
    case "items_failed":
    case "images_failed":
    case "fixes_failed": {
      const failed = count(parts[1]);
      const total = count(parts[2]);
      if (failed === null || total === null) return neutral();
      const key =
        parts[0] === "items_failed"
          ? "itemsFailed"
          : parts[0] === "images_failed"
            ? "imagesFailed"
            : "fixesFailed";
      return withApiKeyNote(fill(phrase(t, key), { count: failed, total }), parts[3] === "1", t);
    }
    // The alt-text generator's own count. Its third argument is not a flag but
    // the last provider message, which is free text and may itself contain
    // colons — so everything past the second argument is the detail.
    case "alt_images_failed": {
      const failed = count(parts[1]);
      const total = count(parts[2]);
      if (failed === null || total === null) return neutral();
      const text = fill(phrase(t, "altImagesFailed"), { count: failed, total });
      const detail = parts.slice(3).join(":").trim();
      return detail ? `${text} ${detail}` : text;
    }
    case "batches_all_failed": {
      const total = count(parts[1]);
      if (total === null) return neutral();
      return withApiKeyNote(fill(phrase(t, "batchesAllFailed"), { total }), parts[2] === "1", t);
    }
    case "batches_failed": {
      const failed = count(parts[1]);
      const total = count(parts[2]);
      if (failed === null || total === null) return neutral();
      return fill(phrase(t, "batchesFailed"), { count: failed, total });
    }
    case "locale_scans_failed": {
      const total = count(parts[1]);
      if (total === null) return neutral();
      return fill(phrase(t, "localeScansFailed"), { total });
    }

    // ── Single-cause failures ────────────────────────────────────────────
    case "ai_empty_value":
      return phrase(t, "aiEmptyValue");
    case "item_missing":
      return phrase(t, "itemMissing");
    // A WebP conversion run whose per-image work items were never written (the
    // batch has an aggregate row and nothing under it). Its own code rather
    // than a counted one: no image was attempted, so "0 of 20 failed" would
    // describe twenty conversions that never started.
    case "webp_batch_not_started":
      return phrase(t, "webpBatchNotStarted");
    // One image of a WebP run that waited past WEBP_QUEUE_MAX_AGE_MS
    // (app/config/webp-tasks.js) and was refused rather than run — its
    // original was never touched. It reaches the merchant through the batch's
    // failure list (TaskDetailsPanel), not as a row's own error.
    case "webp_expired_in_queue":
      return phrase(t, "webpExpiredInQueue");
    case "slug_empty": {
      // The locale code is the only thing the runner knows; a name would need a
      // shop lookup this module has no business doing.
      const locale = (parts[1] ?? "").trim();
      if (!locale) return neutral();
      return fill(phrase(t, "slugEmpty"), { language: locale });
    }

    default:
      return raw;
  }
}
