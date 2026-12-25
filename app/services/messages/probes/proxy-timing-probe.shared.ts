/**
 * App proxy timing probe (M1): parameters, measurement types and verdicts. Pure;
 * the storefront endpoint and the admin side both read the limits from here.
 */

export const PROBE_QUERY = "cp_probe";
export const PROBE_COOKIE = "cp_probe_cookie";
export const DELAY_SECONDS = [1, 5, 9, 11, 20, 31, 61] as const;
export const MAX_DELAY_MS = 90_000;
export const MAX_CHUNKS = 20;
export const MAX_GAP_MS = 1500;
export const STREAM_CHUNKS = 6;
export const STREAM_GAP_MS = 1000;
export const MAX_CONCURRENT = 4;

export function clampInt(raw: string | null | undefined, min: number, max: number, fallback: number): number {
  const n = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

/** "direct" = the stream again, straight to our own app URL, as the control. */
export type ProxyStep = "echo" | "locale" | "stream" | "direct" | "delay";

export interface EchoAnswer {
  headerNames: string[];
  cookieArrived: boolean;
  probeCookieArrived: boolean;
  queryNames: string[];
  pathPrefix: string | null;
}

export interface ProxyMeasurement {
  step: ProxyStep;
  delaySeconds?: number;
  /** Storefront locale prefix used ("" = primary). */
  localePrefix: string;
  status: number | null;
  ok: boolean;
  totalMs: number;
  /** Until the response headers arrived. */
  firstByteMs: number | null;
  contentEncoding: string | null;
  /** Ms after the request at which each body read arrived. */
  chunkArrivalsMs: number[];
  /** Why it did not succeed, in words; never the body itself. */
  note: string;
  echo?: EchoAnswer;
  /** The POST to our own app failed: nothing was measured at all. */
  adminFailed?: boolean;
}

/**
 * Chunks that arrive spread over the gaps the server left were streamed; chunks
 * that arrive together at the end were held back somewhere on the way.
 */
export function bufferingVerdict(arrivalsMs: number[], chunks: number, gapMs: number): "streamed" | "buffered" | "inconclusive" {
  const expected = (chunks - 1) * gapMs;
  if (expected <= 0 || !arrivalsMs.length) return "inconclusive";
  const spread = arrivalsMs[arrivalsMs.length - 1] - arrivalsMs[0];
  if (spread < expected * 0.3) return "buffered";
  if (spread > expected * 0.6) return "streamed";
  return "inconclusive";
}

/**
 * Whether a failed delay MAY be the proxy's limit. Anything that answers
 * quickly (a redeploy 502, a 429, a redirect, another app's page) is not: a
 * limit shows up after clearly longer than what still passed, and not after the
 * answer would have been due anyway.
 */
export function classifyDelay(m: ProxyMeasurement, longestPassedSeconds: number): "passed" | "candidate" | "inconclusive" {
  if (m.ok) return "passed";
  const delayMs = (m.delaySeconds ?? 0) * 1000;
  const limitLike = !m.adminFailed && (m.status === null || m.status >= 500);
  // At or after the full delay the app was about to answer: its own error, not a limit.
  return limitLike && m.totalMs > longestPassedSeconds * 1000 + 500 && m.totalMs < delayMs ? "candidate" : "inconclusive";
}

/** Two attempts that failed the same way at about the same time. */
function sameCut(a: ProxyMeasurement, b: ProxyMeasurement): boolean {
  return a.status === b.status && Math.abs(a.totalMs - b.totalMs) <= Math.max(3000, a.totalMs * 0.25);
}

export interface DelayOutcome {
  delaySeconds: number;
  outcome: "passed" | "cut-off" | "inconclusive";
  attempts: ProxyMeasurement[];
}

export function delayOutcomes(results: ProxyMeasurement[]): DelayOutcome[] {
  const delays = [...new Set(results.filter((r) => r.step === "delay").map((r) => r.delaySeconds ?? 0))].sort((a, b) => a - b);
  let longest = 0;
  return delays.map((delaySeconds) => {
    const attempts = results.filter((r) => r.step === "delay" && r.delaySeconds === delaySeconds);
    let outcome: DelayOutcome["outcome"] = "inconclusive";
    if (attempts.some((r) => r.ok)) {
      outcome = "passed";
      longest = delaySeconds;
    } else if (
      attempts.length >= 2 &&
      attempts.every((r) => classifyDelay(r, longest) === "candidate") &&
      sameCut(attempts[0], attempts[1])
    ) {
      outcome = "cut-off";
    }
    return { delaySeconds, outcome, attempts };
  });
}

const failure = (r: ProxyMeasurement) => `status ${r.status ?? "none"} after ${(r.totalMs / 1000).toFixed(1)} s (${r.note || "no note"})`;

/**
 * The run itself, one measurement at a time. It stops unless the echo is OK,
 * repeats a delay once before believing a cut-off, and records a failed request
 * to our own app as a measurement like any other.
 */
export async function runProxySequence(
  measureOnce: (step: ProxyStep, delaySeconds?: number) => Promise<ProxyMeasurement>,
  hooks: { stopped: () => boolean; onProgress?: (label: string) => void; onResults: (all: ProxyMeasurement[]) => void },
): Promise<ProxyMeasurement[]> {
  const all: ProxyMeasurement[] = [];
  const step = async (kind: ProxyStep, delaySeconds?: number) => {
    hooks.onProgress?.(delaySeconds === undefined ? kind : `delay ${delaySeconds} s`);
    let m: ProxyMeasurement;
    try {
      m = await measureOnce(kind, delaySeconds);
    } catch (error) {
      m = {
        step: kind,
        delaySeconds,
        localePrefix: "",
        status: null,
        ok: false,
        adminFailed: true,
        totalMs: 0,
        firstByteMs: null,
        contentEncoding: null,
        chunkArrivalsMs: [],
        note: `the request to our own app failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    all.push(m);
    hooks.onResults([...all]);
    return m;
  };

  const echo = await step("echo");
  if (!echo.ok || !echo.echo) return all;
  for (const kind of ["locale", "stream", "direct"] as const) {
    if (hooks.stopped()) return all;
    await step(kind);
  }
  let longest = 0;
  for (const delay of DELAY_SECONDS) {
    if (hooks.stopped()) return all;
    let m = await step("delay", delay);
    if (!m.ok && classifyDelay(m, longest) === "candidate" && !hooks.stopped()) m = await step("delay", delay);
    if (!m.ok) return all;
    longest = delay;
  }
  return all;
}

function streamLines(results: ProxyMeasurement[]): string[] {
  const stream = results.find((r) => r.step === "stream");
  if (!stream) return [];
  const verdictOf = (r: ProxyMeasurement | undefined) =>
    r?.ok ? bufferingVerdict(r.chunkArrivalsMs, STREAM_CHUNKS, STREAM_GAP_MS) : "inconclusive";
  const at = (r: ProxyMeasurement) => r.chunkArrivalsMs.map((t) => (t / 1000).toFixed(1)).join(", ");
  const verdict = verdictOf(stream);
  if (verdict === "inconclusive") return [`Streaming: INCONCLUSIVE (${stream.ok ? `reads at ${at(stream)} s` : failure(stream)}).`];
  const head = `Streaming through the storefront: ${verdict.toUpperCase()} (reads at ${at(stream)} s, first byte ${stream.firstByteMs ?? "?"} ms).`;
  if (verdict !== "buffered") return [head];
  const direct = results.find((r) => r.step === "direct");
  const control = verdictOf(direct);
  return [
    head,
    control === "streamed"
      ? `Control straight to our own app URL: streamed (reads at ${at(direct!)} s), so the buffering happens on the storefront path through Shopify's proxy.`
      : control === "buffered"
        ? "Control straight to our own app URL: buffered too, so it is NOT Shopify's proxy alone (our server or hosting edge holds it back)."
        : "No usable control: buffered somewhere between our server and the client.",
  ];
}

function inconclusiveDelay(d: DelayOutcome, longestPassed: number | null): string {
  const last = d.attempts[d.attempts.length - 1];
  const limitLike = !last.adminFailed && (last.status === null || last.status >= 500);
  const line = `INCONCLUSIVE at ${d.delaySeconds} s: ${d.attempts.map(failure).join("; ")}`;
  if (limitLike && last.totalMs >= d.delaySeconds * 1000) return `${line}; failed after the full delay (app error?).`;
  // Failing about where the last passed delay ended still hints at the number.
  const near = limitLike && longestPassed !== null && d.delaySeconds > longestPassed && last.totalMs >= longestPassed * 900;
  return near ? `${line}; likely limit about ${Math.round(last.totalMs / 1000)} s.` : `${line}.`;
}

export function summarizeProxy(results: ProxyMeasurement[]): string[] {
  const echo = results.find((r) => r.step === "echo");
  if (!echo) return [];
  if (!echo.ok || !echo.echo) return [`INCONCLUSIVE: the run stopped at the first request, nothing was measured (${failure(echo)}).`];
  const out = [
    `Proxy reachable. path_prefix ${echo.echo.pathPrefix ?? "not sent"}; our cookie ${echo.echo.probeCookieArrived ? "ARRIVED" : "did not arrive"} (any cookie header: ${echo.echo.cookieArrived ? "yes" : "no"}).`,
    `Query parameters at the app: ${echo.echo.queryNames.join(", ") || "none"}.`,
    `Request headers at the app: ${echo.echo.headerNames.join(", ") || "none"}.`,
  ];

  const locale = results.find((r) => r.step === "locale");
  if (locale) {
    out.push(
      locale.ok
        ? `Locale prefix /${locale.localePrefix}: the proxy answers.`
        : `Locale prefix${locale.localePrefix ? ` /${locale.localePrefix}` : ""}: INCONCLUSIVE (${failure(locale)}).`,
    );
  }
  out.push(...streamLines(results));

  const delays = delayOutcomes(results);
  if (delays.length) {
    const passed = delays.filter((d) => d.outcome === "passed");
    const longest = passed.length ? passed[passed.length - 1].delaySeconds : null;
    out.push(longest === null ? "No delay came through." : `Longest delay that came through: ${longest} s.`);
    for (const d of delays) {
      if (d.outcome === "cut-off") out.push(`Cut off at ${d.delaySeconds} s, twice: ${d.attempts.map(failure).join("; ")}.`);
      else if (d.outcome === "inconclusive") out.push(inconclusiveDelay(d, longest));
      else if (d.attempts.some((a) => !a.ok)) out.push(`${d.delaySeconds} s failed once and passed when repeated.`);
    }
    // Only when nothing that was tried failed.
    if (delays.every((d) => d.outcome === "passed")) out.push(`Every tried delay came through; nothing longer than ${longest} s was tried.`);
  }
  return out;
}

export function proxyMarkdown(results: ProxyMeasurement[]): string {
  return [
    "## App proxy timing probe (M1)",
    "",
    ...summarizeProxy(results).map((v) => `- ${v}`),
    "",
    "| Step | Status | total ms | first byte ms | encoding | note |",
    "| --- | --- | --- | --- | --- | --- |",
    ...results.map(
      (r) =>
        `| ${r.step}${r.delaySeconds !== undefined ? ` ${r.delaySeconds}s` : ""} | ${r.status ?? "-"} | ${r.totalMs} | ${r.firstByteMs ?? "-"} | ${r.contentEncoding ?? "-"} | ${(r.note || "ok").replace(/\|/g, "/")} |`,
    ),
  ].join("\n");
}
