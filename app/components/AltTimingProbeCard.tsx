/**
 * Settings → Probes → Translation: alt-timing probe (M-a / M-b), routed through
 * api.translation-probe.tsx with `kind=altTiming`. Three buttons: two writers
 * (each ~35 s, alt restored afterwards) and the webhook check.
 */
import { useCallback, useEffect, useState } from "react";
import { Banner, BlockStack, Button, Card, InlineStack, Text } from "@shopify/polaris";
import type { AltTimingReport, WebhookCheckReport } from "../services/localized-media/alt-timing-probe.shared";
import { appFetch } from "../utils/app-fetch";

export function AltTimingProbeCard() {
  const [loading, setLoading] = useState<string | null>(null);
  const [report, setReport] = useState<AltTimingReport | null>(null);
  const [hooks, setHooks] = useState<WebhookCheckReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const post = useCallback(async (fields: Record<string, string>, label: string) => {
    setLoading(label);
    setError(null);
    try {
      const fd = new FormData();
      fd.set("kind", "altTiming");
      for (const [k, v] of Object.entries(fields)) fd.set(k, v);
      const r = await appFetch("/api/translation-probe", { method: "POST", body: fd });
      const j = (await r.json()) as { report?: AltTimingReport; webhooks?: WebhookCheckReport; error?: string };
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      if (j.report) { setReport(j.report); setHooks(null); }
      if (j.webhooks) setHooks(j.webhooks);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(null);
    }
  }, []);

  const windowEnd = report?.writeSentAt ? new Date(report.writeSentAt).getTime() + 60_000 : 0;
  const secondsLeft = Math.max(0, Math.ceil((windowEnd - nowMs) / 1000));
  const canCheck = !!report?.productId && !!report.writeSentAt && secondsLeft === 0;

  return (
    <Card>
      <BlockStack gap="300">
        <Text as="h3" variant="headingSm">Alt write: webhook and translatable-resource timing</Text>
        <Text as="p" tone="subdued">
          Measures (1) whether a fileUpdate of a product image alt fires products/update and (2) after how
          many seconds translatableResource shows the new alt value and digest. Each run takes about 35 s,
          sets ONE image alt to its current alt plus &quot; [timing-probe]&quot; and restores it. Run
          fileUpdate first, then click &quot;Check webhooks&quot; (it reads the webhook log of the 60 s
          after the write and unlocks when that window is over). Wait at least 120 s between runs. If a run was
          cut off by a redeploy, the next run finds the leftover &quot; [timing-probe]&quot; suffix and puts the
          original alt back by itself (dev build, one instance; an alt that really ends with that suffix is never used as a sample). Then optionally productUpdateMedia.
        </Text>
        <InlineStack gap="200">
          <Button onClick={() => post({ phase: "fileUpdate", confirm: "true" }, "fileUpdate")} loading={loading === "fileUpdate"} disabled={!!loading}>
            1. Run fileUpdate
          </Button>
          <Button
            onClick={() => report && post({
              phase: "webhooks",
              productId: report.productId!,
              writeSentAt: report.writeSentAt!,
              restoreSentAt: report.restoreSentAt ?? "",
              previousRestoreSentAt: report.previousRestoreSentAt ?? "",
              writer: report.phase,
              recoveredInRun: String(report.recovered.length > 0),
            }, "webhooks")}
            loading={loading === "webhooks"}
            disabled={!!loading || !canCheck}
          >
            {secondsLeft > 0 && report ? `2. Check webhooks (wait ${secondsLeft} s)` : "2. Check webhooks of last run"}
          </Button>
          <Button onClick={() => post({ phase: "productUpdateMedia", confirm: "true" }, "productUpdateMedia")} loading={loading === "productUpdateMedia"} disabled={!!loading}>
            3. Run productUpdateMedia
          </Button>
        </InlineStack>
        {error && <Banner tone="critical"><Text as="p">Probe failed: {error}</Text></Banner>}
        {report && (
          <BlockStack gap="200">
            <Banner tone={report.restoreFailed ? "critical" : report.verdict[0]?.startsWith("ANSWER") ? "success" : "info"}>
              <BlockStack gap="100">{report.verdict.map((v, i) => <Text as="p" key={i}>{v}</Text>)}</BlockStack>
            </Banner>
            <Text as="p" variant="bodySm">Phase {report.phase} · image <code>{report.mediaId ?? "-"}</code> · product <code>{report.productId ?? "-"}</code></Text>
            <Text as="p" variant="bodySm">Write sent: {report.writeSentAt ?? "-"} (confirmed: {String(report.writeConfirmed)}) · restore sent: {report.restoreSentAt ?? "-"} (confirmed: {String(report.restoreConfirmed)})</Text>
            <Text as="p" variant="bodySm">Baseline digest: <code>{report.baselineDigest ?? "-"}</code></Text>
            {report.samples.map((s) => (
              <Text as="p" variant="bodySm" key={s.offsetS}>
                +{s.offsetS}s ({s.tookMs} ms): value new={String(s.valueIsNew)} · digest changed={String(s.digestChanged)} · media alt=<code>{JSON.stringify(s.mediaAlt)}</code>
                {s.error ? ` · error: ${s.error}` : ""}
              </Text>
            ))}
            {report.error && <Text as="p" variant="bodySm" tone="critical">{report.error}</Text>}
          </BlockStack>
        )}
        {hooks && (
          <BlockStack gap="200">
            <Banner tone="info"><BlockStack gap="100">{hooks.verdict.map((v, i) => <Text as="p" key={i}>{v}</Text>)}</BlockStack></Banner>
            <Text as="p" variant="bodySm">Window {hooks.windowFrom} to {hooks.windowTo}; restore sent {hooks.restoreSentAt ?? "-"}</Text>
            {hooks.rows.map((r, i) => (
              <Text as="p" variant="bodySm" key={i}>
                {r.topic} at +{r.secondsAfterWrite}s ({r.beforeRestore ? "before restore" : "after restore"}) processed={String(r.processed)}{r.error ? ` error: ${r.error}` : ""}
              </Text>
            ))}
          </BlockStack>
        )}
      </BlockStack>
    </Card>
  );
}
