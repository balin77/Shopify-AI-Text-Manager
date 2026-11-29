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
 * NOT measured until the owner reports the output (see CLAUDE.md).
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
  productImage: { updateMany: (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => Promise<unknown> };
  webhookLog?: {
    findMany: (args: Record<string, unknown>) => Promise<Array<{ topic: string; createdAt: Date; processed: boolean; error: string | null }>>;
  };
};

let probeRunning = false;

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

async function pickCandidate(graphql: Graphql): Promise<Candidate | null> {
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
  // The task asks for an image WITH an alt text: an empty one gives no
  // translatable `alt` key to compare against.
  for (const p of products) {
    if ((p.metafield?.value ?? "").trim()) continue;
    for (const m of p.media?.nodes ?? []) {
      if (m.mediaContentType !== "IMAGE" || m.status !== "READY" || taken.has(m.id)) continue;
      const alt = m.alt ?? "";
      if (!alt.trim() || alt.endsWith(MARKER)) continue;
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
  try {
    candidate = await pickCandidate(graphql);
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
      // Restore through the writer under test first, then through the other
      // one; either confirmation counts. A throw is retried once.
      const order: AltTimingPhase[] = phase === "fileUpdate" ? ["fileUpdate", "productUpdateMedia"] : ["productUpdateMedia", "fileUpdate"];
      for (let attempt = 0; attempt < 2 && !report.restoreConfirmed; attempt++) {
        for (const via of order) {
          try {
            if (await writeAlt(graphql, via, candidate.productId, candidate.mediaId, originalAlt)) { report.restoreConfirmed = true; break; }
          } catch (error) {
            logger.warn("[alt-timing-probe] restore attempt threw", { via, error: error instanceof Error ? error.message : String(error) });
          }
        }
        if (!report.restoreConfirmed && attempt === 0) await sleep(2000);
      }
      if (!report.restoreConfirmed) {
        try {
          const st = await readState(graphql, candidate.mediaId);
          report.restoreConfirmed = (st.mediaAlt ?? "") === originalAlt;
        } catch { /* reported below */ }
      }
      await cacheUpdate(candidate.mediaId, { altText: report.markerAlt }, { altText: originalAlt });
      report.restoreFailed = !report.restoreConfirmed;
    }
  }

  report.verdict = computeTimingVerdict(report);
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
  args: { shop: string; productId: string; from: Date; restoreSentAt: Date | null; windowS?: number },
  db?: ProbeDb,
): Promise<WebhookCheckReport> {
  const conn = db ?? ((await import("~/db.server")).db as unknown as ProbeDb);
  const to = new Date(args.from.getTime() + (args.windowS ?? 60) * 1000);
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
    verdict: computeWebhookVerdict(views),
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
    return json({ webhooks: await checkAltWebhooks({ shop, productId, from, restoreSentAt: restore && !Number.isNaN(restore.getTime()) ? restore : null }) });
  }
  if (phase !== "fileUpdate" && phase !== "productUpdateMedia") {
    return json({ error: "phase must be fileUpdate, productUpdateMedia or webhooks." }, { status: 400 });
  }
  if (formData?.get("confirm") !== "true") {
    return json({ error: "confirm=true required (this probe edits one image alt and restores it)." }, { status: 400 });
  }
  return json({ report: await runAltTimingProbe(admin.graphql as unknown as Graphql, phase, { shop }) });
}
