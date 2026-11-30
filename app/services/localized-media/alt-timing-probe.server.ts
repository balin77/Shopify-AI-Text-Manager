/**
 * Alt-timing probe (M-a / M-b): run from api.translation-probe.tsx
 * (`kind=altTiming`, dev only, `confirm=true`).
 *
 * `phase=fileUpdate|productUpdateMedia`: picks ONE product image, writes its alt
 * (original + marker), then reads `translatableResource` at 0,1,2,4,8,15,30 s
 * and records when value and digest of key `alt` show the new state. The alt is
 * ALWAYS restored (finally, echo-verified, result reported). One request takes
 * about 35 s, which is why the two writers are two separate runs.
 *
 * `phase=webhooks`: reads WebhookLog (rows are written for EVERY products/*
 * webhook with a lowercased topic and the product GID, and processed rows are
 * only pruned after 24 h) for the product in the window. A separate click so no
 * request has to block for the 60 s webhook window; rows sent BEFORE the restore
 * can only come from the probe's first write, later ones are ambiguous.
 *
 * MEASURED 2026-11-30 (CP_MESSBERICHT_2026-11-30.md, B1/B2): M-a - `fileUpdate`
 * (3/3) and `productUpdateMedia` (3/3) both fire `products/update`, 2.7-4.0 s
 * after the write (a plain `metafieldsSet` fires it too, 2/2); M-b - value AND
 * new digest of key `alt` are already there at the FIRST read, 0.3-0.4 s after
 * the write, with both writers. The probe stays so a later API version can be
 * re-measured in one click.
 */
import { data as json } from "react-router";
import { logger } from "~/utils/logger.server";
import {
  LOCALIZED_MEDIA_KEY,
  LOCALIZED_MEDIA_NAMESPACE,
  parseLocalizedMediaValue,
} from "./localized-media.shared";
import {
  ALT_TIMING_OFFSETS_S,
  computeTimingVerdict,
  computeWebhookVerdict,
  firstSampleWhere,
  type AltTimingPhase,
  type AltTimingReport,
  type AltTimingSample,
  type WebhookCheckReport,
} from "./alt-timing-probe.shared";

type Graphql = (query: string, opts?: { variables?: Record<string, unknown> }) => Promise<Response>;

const MARKER = " [timing-probe]";

type ProbeDb = {
  productImage: {
    updateMany: (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => Promise<unknown>;
  };
  mediaLibraryImage?: { updateMany: (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => Promise<unknown> };
  webhookLog?: {
    findMany: (args: Record<string, unknown>) => Promise<Array<{ topic: string; createdAt: Date; processed: boolean; error: string | null }>>;
  };
};

let probeRunning = false;
// End of the last run's restore (this process): a second run too soon would make
// the webhook window of this run overlap with the restore webhook of the last.
let lastRestoreAtMs: number | null = null;
export const WEBHOOK_WINDOW_S = 60;
const LOOKBACK_S = 120;
// Equal to the webhook lookback: a run closer than that would find the last run's restore webhook.
export const MIN_PAUSE_BETWEEN_RUNS_MS = LOOKBACK_S * 1000;
export function resetAltTimingStateForTests() { lastRestoreAtMs = null; probeRunning = false; }

// Prose stays out of the documents (CLAUDE.md: #graphql literals are sent verbatim).
const CANDIDATES = `#graphql
  query altTimingCandidates($namespace: String!, $key: String!) {
    products(first: 25) {
      nodes {
        id
        metafield(namespace: $namespace, key: $key) { value }
        media(first: 10) {
          nodes {
            id
            mediaContentType
            ... on MediaImage { alt status }
          }
        }
      }
    }
  }
`;

const READ = `#graphql
  query altTimingRead($id: ID!) {
    node(id: $id) { id ... on MediaImage { alt } }
    translatableResource(resourceId: $id) {
      resourceId
      translatableContent { key value digest locale }
    }
  }
`;

const FILE_UPDATE = `#graphql
  mutation altTimingFileUpdate($files: [FileUpdateInput!]!) {
    fileUpdate(files: $files) {
      files { ... on MediaImage { id alt } }
      userErrors { field message code }
    }
  }
`;

const MEDIA_UPDATE = `#graphql
  mutation altTimingMediaUpdate($productId: ID!, $media: [UpdateMediaInput!]!) {
    productUpdateMedia(productId: $productId, media: $media) {
      media { id alt }
      mediaUserErrors { field message }
    }
  }
`;

async function call<T>(graphql: Graphql, query: string, variables: Record<string, unknown>): Promise<T | null> {
  const res = await graphql(query, { variables });
  const body = (await res.json()) as { data?: T; errors?: unknown };
  logger.info("[alt-timing-probe] raw answer", { variables, body: JSON.stringify(body).slice(0, 1200) });
  return body.data ?? null;
}

interface Candidate { productId: string; mediaId: string; alt: string | null }
interface Leftover { productId: string; mediaId: string; original: string }

async function pickCandidate(graphql: Graphql, leftovers: Leftover[]): Promise<Candidate | null> {
  const data = await call<{
    products: { nodes: Array<{
      id: string;
      metafield: { value: string } | null;
      media: { nodes: Array<{ id: string; mediaContentType: string; alt?: string | null; status?: string }> };
    }> };
  }>(graphql, CANDIDATES, { namespace: LOCALIZED_MEDIA_NAMESPACE, key: LOCALIZED_MEDIA_KEY });
  const products = data?.products?.nodes ?? [];
  const taken = new Set<string>();
  for (const p of products) {
    for (const e of parseLocalizedMediaValue(p.metafield?.value ?? null)) {
      if (e.m) taken.add(e.m);
      if (e.f) taken.add(e.f);
    }
  }
  // A leftover marker means an earlier run died (redeploy, crash) before it
  // restored: the original is encoded in front of the marker.
  for (const p of products) {
    for (const m of p.media?.nodes ?? []) {
      const a = m.alt ?? "";
      if (m.mediaContentType === "IMAGE" && a.endsWith(MARKER)) {
        leftovers.push({ productId: p.id, mediaId: m.id, original: a.slice(0, a.length - MARKER.length) });
      }
    }
  }
  // The task asks for an image WITH an alt text: an empty one gives no
  // translatable `alt` key to compare against.
  for (const p of products) {
    if ((p.metafield?.value ?? "").trim()) continue;
    for (const m of p.media?.nodes ?? []) {
      if (m.mediaContentType !== "IMAGE" || m.status !== "READY" || taken.has(m.id)) continue;
      const alt = m.alt ?? "";
      // An alt that is not trimmed would come back normalised and read as a failed restore.
      if (!alt.trim() || alt !== alt.trim() || alt.endsWith(MARKER)) continue;
      // original + marker must still fit Shopify's 512 character alt limit.
      if (alt.length > 512 - MARKER.length) continue;
      return { productId: p.id, mediaId: m.id, alt };
    }
  }
  return null;
}

async function readState(graphql: Graphql, id: string) {
  const data = await call<{
    node: { alt?: string | null } | null;
    translatableResource: { translatableContent: Array<{ key: string; value: string | null; digest: string | null }> } | null;
  }>(graphql, READ, { id });
  const alt = data?.translatableResource?.translatableContent?.find((c) => c.key === "alt");
  return {
    mediaAlt: data?.node?.alt ?? null,
    value: alt?.value ?? null,
    digest: alt?.digest ?? null,
  };
}

async function writeAlt(graphql: Graphql, via: AltTimingPhase, productId: string, mediaId: string, alt: string): Promise<boolean> {
  if (via === "fileUpdate") {
    const d = await call<{ fileUpdate: { files: Array<{ id?: string; alt?: string | null }> | null; userErrors: unknown[] } | null }>(
      graphql, FILE_UPDATE, { files: [{ id: mediaId, alt }] },
    );
    const r = d?.fileUpdate;
    if (!r || (r.userErrors ?? []).length > 0) return false;
    const e = (r.files ?? []).find((f) => f?.id === mediaId);
    return !!e && (e.alt ?? "") === alt;
  }
  const d = await call<{ productUpdateMedia: { media: Array<{ id: string; alt: string | null }> | null; mediaUserErrors: unknown[] } | null }>(
    graphql, MEDIA_UPDATE, { productId, media: [{ id: mediaId, alt }] },
  );
  const r = d?.productUpdateMedia;
  if (!r || (r.mediaUserErrors ?? []).length > 0) return false;
  const e = (r.media ?? []).find((m) => m.id === mediaId);
  return !!e && (e.alt ?? "") === alt;
}

export interface AltTimingOpts {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  offsetsS?: readonly number[];
  shop?: string;
  db?: ProbeDb;
}

function emptyReport(phase: AltTimingPhase): AltTimingReport {
  return {
    phase, ranAt: new Date().toISOString(), productId: null, mediaId: null, originalAlt: null, markerAlt: null,
    previousRestoreSentAt: lastRestoreAtMs ? new Date(lastRestoreAtMs).toISOString() : null, recovered: [], foreignChange: false,
    baselineDigest: null, baselineValue: null, writeSentAt: null, writeConfirmed: false, samples: [],
    firstValueNewS: null, firstDigestNewS: null, restoreSentAt: null, restoreConfirmed: false, restoreFailed: false,
    verdict: [], error: null,
  };
}

export async function runAltTimingProbe(graphql: Graphql, phase: AltTimingPhase, opts: AltTimingOpts = {}): Promise<AltTimingReport> {
  if (probeRunning) {
    const r = emptyReport(phase);
    r.error = "already running";
    r.verdict = ["INCONCLUSIVE: the alt-timing probe is already running; wait for it to finish."];
    return r;
  }
  const t = (opts.now ?? (() => Date.now()))();
  if (lastRestoreAtMs !== null && t - lastRestoreAtMs < MIN_PAUSE_BETWEEN_RUNS_MS) {
    const r = emptyReport(phase);
    const wait = Math.ceil((MIN_PAUSE_BETWEEN_RUNS_MS - (t - lastRestoreAtMs)) / 1000);
    r.error = "too soon after the last run";
    r.verdict = [`INCONCLUSIVE: the last run ended less than 120 s ago, its restore would disturb this run's webhook window. Wait ${wait} more seconds.`];
    return r;
  }
  probeRunning = true;
  try {
    return await inner(graphql, phase, opts);
  } finally {
    probeRunning = false;
  }
}

async function inner(graphql: Graphql, phase: AltTimingPhase, opts: AltTimingOpts): Promise<AltTimingReport> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? (() => Date.now());
  const offsets = opts.offsetsS ?? ALT_TIMING_OFFSETS_S;
  const report = emptyReport(phase);

  let cacheDb: ProbeDb | null = opts.db ?? null;
  const cacheUpdate = async (mediaId: string, where: Record<string, unknown>, data: Record<string, unknown>) => {
    try {
      cacheDb ??= (await import("~/db.server")).db as unknown as ProbeDb;
      await cacheDb.productImage.updateMany({
        where: { mediaId, ...(opts.shop ? { product: { shop: opts.shop } } : {}), ...where },
        data,
      });
    } catch (error) {
      logger.warn("[alt-timing-probe] cache update failed", { error: error instanceof Error ? error.message : String(error) });
    }
  };

  let candidate: Candidate | null = null;
  const leftovers: Leftover[] = [];
  try {
    candidate = await pickCandidate(graphql, leftovers);
    for (const l of leftovers) {
      try {
        const ok = await writeAlt(graphql, "fileUpdate", l.productId, l.mediaId, l.original);
        report.recovered.push(`${l.mediaId}: ${ok ? "restored to" : "COULD NOT be restored, set by hand to"} ${JSON.stringify(l.original)}`);
        if (ok) await cacheUpdate(l.mediaId, { altText: l.original + MARKER }, { altText: l.original });
      } catch (error) {
        report.recovered.push(`${l.mediaId}: recovery threw (${error instanceof Error ? error.message : String(error)}), set by hand to ${JSON.stringify(l.original)}`);
      }
    }
  } catch (error) {
    report.error = `candidate lookup failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (!candidate) {
    report.error = report.error ?? "no READY product image with an alt text outside a replacement was found";
    report.verdict = ["INCONCLUSIVE: " + report.error];
    return report;
  }
  report.productId = candidate.productId;
  report.mediaId = candidate.mediaId;
  report.originalAlt = candidate.alt;
  const originalAlt = candidate.alt ?? "";
  report.markerAlt = originalAlt + MARKER;

  let touched = false;
  try {
    const base = await readState(graphql, candidate.mediaId);
    report.baselineDigest = base.digest;
    report.baselineValue = base.value;

    // Shield the cached row: the write may fire products/update, whose sync
    // would adopt the marker (altTextModifiedAt keeps it off for 5 min).
    await cacheUpdate(candidate.mediaId, {}, { altTextModifiedAt: new Date() });

    touched = true;
    const t0 = now();
    report.writeSentAt = new Date(t0).toISOString();
    report.writeConfirmed = await writeAlt(graphql, phase, candidate.productId, candidate.mediaId, report.markerAlt);
    const tDone = now();

    for (const off of offsets) {
      const wait = tDone + off * 1000 - now();
      if (wait > 0) await sleep(wait);
      const ts = now();
      const s: AltTimingSample = {
        offsetS: off, tookMs: 0, mediaAlt: null, translatableValue: null, translatableDigest: null,
        valueIsNew: false, digestChanged: false, error: null,
      };
      try {
        const st = await readState(graphql, candidate.mediaId);
        s.mediaAlt = st.mediaAlt;
        s.translatableValue = st.value;
        s.translatableDigest = st.digest;
        s.valueIsNew = st.value === report.markerAlt;
        s.digestChanged = st.digest !== null && report.baselineDigest !== null && st.digest !== report.baselineDigest;
      } catch (error) {
        s.error = error instanceof Error ? error.message : String(error);
      }
      s.tookMs = now() - ts;
      report.samples.push(s);
    }
    report.firstValueNewS = firstSampleWhere(report.samples, (x) => x.valueIsNew);
    report.firstDigestNewS = firstSampleWhere(report.samples, (x) => x.digestChanged);
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
  } finally {
    if (touched) {
      report.restoreSentAt = new Date(now()).toISOString();
      // Somebody else may have edited the alt in the meantime: never overwrite that.
      let current: string | null = null;
      try { current = (await readState(graphql, candidate.mediaId)).mediaAlt ?? ""; } catch { current = null; }
      if (current !== null && current !== report.markerAlt) {
        report.foreignChange = current !== originalAlt;
        report.restoreConfirmed = current === originalAlt;
      }
      // Restore through the writer under test first, then through the other
      // one; either confirmation counts. A throw is retried once.
      const order: AltTimingPhase[] = phase === "fileUpdate" ? ["fileUpdate", "productUpdateMedia"] : ["productUpdateMedia", "fileUpdate"];
      for (let attempt = 0; attempt < 2 && !report.restoreConfirmed && !report.foreignChange; attempt++) {
        for (const via of order) {
          try {
            if (await writeAlt(graphql, via, candidate.productId, candidate.mediaId, originalAlt)) { report.restoreConfirmed = true; break; }
          } catch (error) {
            logger.warn("[alt-timing-probe] restore attempt threw", { via, error: error instanceof Error ? error.message : String(error) });
          }
        }
        if (!report.restoreConfirmed && attempt === 0) await sleep(2000);
      }
      if (!report.restoreConfirmed && !report.foreignChange) {
        try {
          const st = await readState(graphql, candidate.mediaId);
          report.restoreConfirmed = (st.mediaAlt ?? "") === originalAlt;
        } catch { /* reported below */ }
      }
      lastRestoreAtMs = now();
      await cacheUpdate(candidate.mediaId, { altText: report.markerAlt }, { altText: originalAlt });
      // The library cache may have adopted the marker too.
      try {
        cacheDb ??= (await import("~/db.server")).db as unknown as ProbeDb;
        await cacheDb.mediaLibraryImage?.updateMany({
          where: { id: candidate.mediaId, ...(opts.shop ? { shop: opts.shop } : {}), altText: report.markerAlt },
          data: { altText: originalAlt },
        });
      } catch (error) {
        logger.warn("[alt-timing-probe] library cache restore failed", { error: error instanceof Error ? error.message : String(error) });
      }
      // The shield stamp (altTextModifiedAt) is left alone: it expires by itself after 5 min.
      report.restoreFailed = !report.restoreConfirmed && !report.foreignChange;
    }
  }

  report.verdict = computeTimingVerdict(report);
  for (const note of report.recovered) report.verdict.push(`RECOVERED a leftover marker from an interrupted run: ${note}`);
  if (report.foreignChange) {
    report.verdict.unshift(`FOREIGN CHANGE, NOT RESTORED: the alt of ${report.mediaId} was changed by someone else during the run, so the probe left it alone. Original before the probe: ${JSON.stringify(report.originalAlt)}.`);
  }
  if (report.restoreFailed) {
    report.verdict.unshift(
      `RESTORE FAILED: set the alt of ${report.mediaId} (product ${report.productId}) back by hand to exactly: ${JSON.stringify(report.originalAlt)}`,
    );
  }
  return report;
}

/**
 * Reads WebhookLog for products/update of one product between `from` (the
 * write) and `to`. `restoreSentAt` splits attributable rows from ambiguous ones.
 */
export async function checkAltWebhooks(
  args: { shop: string; productId: string; from: Date; restoreSentAt: Date | null; phase?: string; previousRestoreSentAt?: Date | null; recoveredInRun?: boolean; windowS?: number; now?: () => number },
  db?: ProbeDb,
): Promise<WebhookCheckReport> {
  const conn = db ?? ((await import("~/db.server")).db as unknown as ProbeDb);
  const to = new Date(args.from.getTime() + (args.windowS ?? WEBHOOK_WINDOW_S) * 1000);
  const nowMs = (args.now ?? (() => Date.now()))();
  const pending = nowMs < to.getTime();
  // Anything for this product just BEFORE the window (another edit, the previous
  // run's restore) would read as this run's webhook.
  const before = (await conn.webhookLog!.findMany({
    where: { shop: args.shop, productId: args.productId, createdAt: { gte: new Date(args.from.getTime() - LOOKBACK_S * 1000), lt: args.from } },
    orderBy: { createdAt: "asc" },
  })) ?? [];
  let contaminationReason: string | undefined;
  if (before.length > 0) contaminationReason = `${before.length} webhook row(s) for this product in the ${LOOKBACK_S} s before the write (another edit or an earlier probe run)`;
  else if (args.previousRestoreSentAt && args.from.getTime() - args.previousRestoreSentAt.getTime() < 60_000) contaminationReason = "the previous run's restore was sent less than 60 s before this run's write";
  if (!contaminationReason && args.recoveredInRun) contaminationReason = "the run recovered a leftover marker (an extra alt write that can fire its own webhook)";
  const contaminated = !!contaminationReason;
  const rows = (await conn.webhookLog!.findMany({
    where: { shop: args.shop, productId: args.productId, createdAt: { gte: args.from, lte: to } },
    orderBy: { createdAt: "asc" },
  })) ?? [];
  const views = rows.map((r) => ({
    topic: r.topic,
    createdAt: r.createdAt.toISOString(),
    secondsAfterWrite: Math.round((r.createdAt.getTime() - args.from.getTime()) / 100) / 10,
    beforeRestore: !!args.restoreSentAt && r.createdAt.getTime() < args.restoreSentAt.getTime(),
    processed: r.processed,
    error: r.error,
  }));
  return {
    productId: args.productId,
    windowFrom: args.from.toISOString(),
    windowTo: to.toISOString(),
    restoreSentAt: args.restoreSentAt?.toISOString() ?? null,
    rows: views,
    phase: args.phase ?? "",
    pending,
    contaminated,
    verdict: computeWebhookVerdict(views, { phase: args.phase, pending, contaminated, contaminationReason, waitUntil: to.toISOString() }),
  };
}

export async function runAltTimingProbeRoute({
  admin, formData, shop,
}: { admin: { graphql: unknown }; formData: FormData | null; shop?: string }) {
  if (process.env.APP_ENV !== "development") {
    return json({ error: "Not available." }, { status: 403 });
  }
  const phase = String(formData?.get("phase") ?? "");
  if (phase === "webhooks") {
    const productId = String(formData?.get("productId") ?? "");
    const from = new Date(String(formData?.get("writeSentAt") ?? ""));
    const rs = formData?.get("restoreSentAt");
    const restore = rs ? new Date(String(rs)) : null;
    if (!shop || !/^gid:\/\/shopify\/Product\/\d+$/.test(productId) || Number.isNaN(from.getTime())) {
      return json({ error: "productId and writeSentAt required." }, { status: 400 });
    }
    const prev = formData?.get("previousRestoreSentAt");
    const prevDate = prev ? new Date(String(prev)) : null;
    return json({
      webhooks: await checkAltWebhooks({
        shop, productId, from,
        restoreSentAt: restore && !Number.isNaN(restore.getTime()) ? restore : null,
        previousRestoreSentAt: prevDate && !Number.isNaN(prevDate.getTime()) ? prevDate : null,
        phase: String(formData?.get("writer") ?? ""),
        recoveredInRun: formData?.get("recoveredInRun") === "true",
      }),
    });
  }
  if (phase !== "fileUpdate" && phase !== "productUpdateMedia") {
    return json({ error: "phase must be fileUpdate, productUpdateMedia or webhooks." }, { status: 400 });
  }
  if (formData?.get("confirm") !== "true") {
    return json({ error: "confirm=true required (this probe edits one image alt and restores it)." }, { status: 400 });
  }
  return json({ report: await runAltTimingProbe(admin.graphql as unknown as Graphql, phase, { shop }) });
}
