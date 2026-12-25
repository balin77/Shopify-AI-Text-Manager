/**
 * Settings → Probes → Messages: app proxy timing (M1), `probe=proxy`. The
 * client runs one measurement per POST, in order, and stops raising the delay
 * after the first cut-off.
 */
import { useEffect, useRef, useState } from "react";
import { Banner, BlockStack, Button, Card, DataTable, InlineStack, Text } from "@shopify/polaris";
import { proxyMarkdown, runProxySequence, summarizeProxy, type ProxyMeasurement, type ProxyStep } from "../services/messages/probes/proxy-timing-probe.shared";
import { appFetch } from "../utils/app-fetch";

async function measureOnce(step: ProxyStep, delay?: number): Promise<ProxyMeasurement> {
  const fd = new FormData();
  fd.set("kind", "messages");
  fd.set("probe", "proxy");
  fd.set("step", step);
  if (delay !== undefined) fd.set("delay", String(delay));
  const response = await appFetch("/api/translation-probe", { method: "POST", body: fd });
  const body = (await response.json()) as { measurement?: ProxyMeasurement; error?: string };
  if (!response.ok || !body.measurement) throw new Error(body.error || `HTTP ${response.status}`);
  return body.measurement;
}

export function ProxyTimingProbeCard() {
  const [running, setRunning] = useState<string | null>(null);
  const [results, setResults] = useState<ProxyMeasurement[]>([]);
  const [copied, setCopied] = useState(false);
  const [blockedCopy, setBlockedCopy] = useState<string | null>(null);
  const stopRef = useRef(false);
  useEffect(() => () => { stopRef.current = true; }, []);

  const copy = async () => {
    const text = proxyMarkdown(results);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setBlockedCopy(null);
    } catch {
      setBlockedCopy(text);
    }
  };

  const run = async () => {
    setCopied(false);
    setBlockedCopy(null);
    stopRef.current = false;
    setResults([]);
    await runProxySequence(measureOnce, { stopped: () => stopRef.current, onProgress: setRunning, onResults: setResults });
    setRunning(null);
  };

  return (
    <Card>
      <BlockStack gap="300">
        <Text as="h3" variant="headingSm">App proxy: answer time, streaming, locale paths (M1)</Text>
        <Text as="p" tone="subdued">
          Calls this shop&apos;s own storefront through the app proxy. Takes up to about three minutes. The storefront
          must not be password protected.
        </Text>
        <InlineStack gap="200" blockAlign="center">
          <Button onClick={() => void run()} loading={!!running}>Run</Button>
          <Button onClick={() => { stopRef.current = true; }} disabled={!running}>Stop</Button>
          {results.length > 0 && !running && (
            <Button onClick={() => void copy()}>{copied ? "Copied" : "Copy report"}</Button>
          )}
          {running && <Text as="span" variant="bodySm">Measuring: {running}</Text>}
        </InlineStack>
        {blockedCopy && (
          <BlockStack gap="100">
            <Text as="p" tone="critical">Copying is blocked here; select the report text below instead.</Text>
            <div style={{ whiteSpace: "pre-wrap" }}>{blockedCopy}</div>
          </BlockStack>
        )}
        {results.length > 0 && (
          <BlockStack gap="200">
            <Banner tone="info">
              <BlockStack gap="100">{summarizeProxy(results).map((line, i) => <Text as="p" key={i}>{line}</Text>)}</BlockStack>
            </Banner>
            <DataTable
              columnContentTypes={["text", "text", "numeric", "numeric", "text"]}
              headings={["Step", "Status", "total ms", "first byte ms", "note"]}
              rows={results.map((r) => [
                r.delaySeconds !== undefined ? `delay ${r.delaySeconds} s` : r.step,
                r.status ?? "-",
                r.totalMs,
                r.firstByteMs ?? "-",
                <div key="n" style={{ whiteSpace: "normal" }}>{r.note || "ok"}</div>,
              ])}
            />
          </BlockStack>
        )}
      </BlockStack>
    </Card>
  );
}
