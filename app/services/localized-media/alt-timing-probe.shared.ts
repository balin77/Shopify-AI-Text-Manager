/**
 * Client-safe half of the alt-timing probe (alt-timing-probe.server.ts): report
 * shapes and the pure verdicts. Imports nothing.
 *
 * M-a: does a `fileUpdate` of a product image's alt fire `products/update`?
 * M-b: how long until `translatableResource(<MediaImage>)` shows the new alt
 *      value and the new digest of key `alt` after `fileUpdate` /
 *      `productUpdateMedia`?
 */

export type AltTimingPhase = "fileUpdate" | "productUpdateMedia";

/** Seconds after the write returned at which the translatable resource is read. */
export const ALT_TIMING_OFFSETS_S = [0, 1, 2, 4, 8, 15, 30] as const;

export interface AltTimingSample {
  offsetS: number;
  tookMs: number;
  mediaAlt: string | null;
  translatableValue: string | null;
  translatableDigest: string | null;
  valueIsNew: boolean;
  digestChanged: boolean;
  error: string | null;
}

export interface AltTimingReport {
  phase: AltTimingPhase;
  ranAt: string;
  productId: string | null;
  mediaId: string | null;
  originalAlt: string | null;
  markerAlt: string | null;
  baselineDigest: string | null;
  baselineValue: string | null;
  writeSentAt: string | null;
  writeConfirmed: boolean;
  samples: AltTimingSample[];
  firstValueNewS: number | null;
  firstDigestNewS: number | null;
  restoreSentAt: string | null;
  previousRestoreSentAt: string | null;
  recovered: string[];
  foreignChange: boolean;
  restoreConfirmed: boolean;
  restoreFailed: boolean;
  verdict: string[];
  error: string | null;
}

export interface WebhookRowView {
  topic: string;
  createdAt: string;
  secondsAfterWrite: number;
  beforeRestore: boolean;
  processed: boolean;
  error: string | null;
}

export interface WebhookCheckReport {
  phase: string;
  pending: boolean;
  contaminated: boolean;
  productId: string;
  windowFrom: string;
  windowTo: string;
  restoreSentAt: string | null;
  rows: WebhookRowView[];
  verdict: string[];
}

export function firstSampleWhere(samples: AltTimingSample[], pick: (s: AltTimingSample) => boolean): number | null {
  const s = samples.find(pick);
  return s ? s.offsetS : null;
}

export function computeTimingVerdict(r: Pick<AltTimingReport, "phase" | "writeConfirmed" | "samples" | "firstValueNewS" | "firstDigestNewS" | "baselineDigest">): string[] {
  const out: string[] = [];
  if (!r.writeConfirmed) return ["INCONCLUSIVE: the write was not confirmed by its echo."];
  if (!r.samples.some((s) => s.translatableValue !== null || s.translatableDigest !== null)) {
    return [`INCONCLUSIVE: translatableResource never returned a key "alt" for this image (no read succeeded or the key is absent).`];
  }
  const via = r.phase;
  out.push(
    r.firstValueNewS === null
      ? `ANSWER (${via}): translatableContent value did NOT show the new alt within ${r.samples[r.samples.length - 1]?.offsetS ?? 0} s.`
      : `ANSWER (${via}): translatableContent value showed the new alt from ${r.firstValueNewS} s after the write.`,
  );
  if (r.baselineDigest === null) out.push("NOTE: no baseline digest was readable, so the digest verdict is not possible.");
  else {
    out.push(
      r.firstDigestNewS === null
        ? `ANSWER (${via}): the digest of key alt did NOT change within the window.`
        : `ANSWER (${via}): the digest of key alt changed from ${r.firstDigestNewS} s after the write.`,
    );
  }
  return out;
}

/** Webhook topics are stored lowercased with a slash, but tolerate PRODUCTS_UPDATE too. */
export function normalizeTopic(topic: string): string {
  return topic.toLowerCase().replace("_", "/");
}

export function computeWebhookVerdict(
  rows: WebhookRowView[],
  ctx: { phase?: string; pending?: boolean; contaminated?: boolean; contaminationReason?: string; waitUntil?: string } = {},
): string[] {
  const w = ctx.phase ? ` (writer: ${ctx.phase})` : "";
  if (ctx.contaminated) {
    return [`UNCLEAR (contaminated)${w}: ${ctx.contaminationReason ?? "another products/update or an earlier probe run is too close before this window"}. Wait a few minutes and repeat the run.`];
  }
  const updates = rows.filter((x) => normalizeTopic(x.topic) === "products/update");
  const before = updates.filter((x) => x.beforeRestore);
  if (before.length > 0) {
    return [`ANSWER${w}: YES - ${before.length} products/update arrived for this product BEFORE the restore was sent, first at ${Math.min(...before.map((x) => x.secondsAfterWrite))} s after the write. The alt write fires the webhook (valid only if nobody else edited this product in the window).`];
  }
  if (updates.length > 0) {
    return [`UNCLEAR${w}: ${updates.length} products/update arrived only after the restore was sent (first at ${Math.min(...updates.map((x) => x.secondsAfterWrite))} s). It may come from the restore, not the first write. Re-run the check later or repeat the measurement.`];
  }
  if (ctx.pending) {
    return [`WAIT${w}: the 60 s window is not over yet (until ${ctx.waitUntil ?? "?"}); no products/update has arrived so far. This is provisional - click again after the window.`];
  }
  return ["ANSWER"+w+": NO products/update row for this product in the window. The webhook may also not have reached this app (dev tunnel) - confirm with a manual edit that products/update rows show up at all."];
}
