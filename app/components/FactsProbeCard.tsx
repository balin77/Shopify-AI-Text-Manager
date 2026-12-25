/**
 * Settings → Probes → Messages: live product facts for the chatbot (M2),
 * `probe=facts`. Read-only.
 */
import { useState } from "react";
import { Badge, Banner, BlockStack, Button, Card, DataTable, InlineStack, Text } from "@shopify/polaris";
import { factsMarkdown, type FactsReport } from "../services/messages/probes/facts-probe.shared";
import { appFetch } from "../utils/app-fetch";

export function FactsProbeCard() {
  const [loading, setLoading] = useState(false);
  const [report, setReport] = useState<FactsReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [blockedCopy, setBlockedCopy] = useState<string | null>(null);

  const copy = async () => {
    if (!report) return;
    const text = factsMarkdown(report);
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
    setLoading(true);
    setError(null);
    try {
      const fd = new FormData();
      fd.set("kind", "messages");
      fd.set("probe", "facts");
      const response = await appFetch("/api/translation-probe", { method: "POST", body: fd });
      const body = (await response.json()) as { report?: FactsReport; error?: string };
      if (!response.ok || !body.report) throw new Error(body.error || `HTTP ${response.status}`);
      setReport(body.report);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  return (
    <Card>
      <BlockStack gap="300">
        <Text as="h3" variant="headingSm">Live product facts for the chatbot (M2)</Text>
        <Text as="p" tone="subdued">
          Reads up to 8 active products: store address, price per country, availability, visibility, translations, and
          what one combined query costs. Read-only.
        </Text>
        <InlineStack gap="200">
          <Button onClick={() => void run()} loading={loading}>Run</Button>
          {report && <Button onClick={() => void copy()}>{copied ? "Copied" : "Copy report"}</Button>}
        </InlineStack>
        {blockedCopy && (
          <BlockStack gap="100">
            <Text as="p" tone="critical">Copying is blocked here; select the report text below instead.</Text>
            <div style={{ whiteSpace: "pre-wrap" }}>{blockedCopy}</div>
          </BlockStack>
        )}
        {error && <Banner tone="critical"><Text as="p">Probe failed: {error}</Text></Banner>}
        {report && (
          <BlockStack gap="200">
            <Text as="p" variant="bodySm">
              {report.sampled} products sampled{report.sampled < 8 ? " (the cache holds fewer than 8 active products)" : ""}, foreign locale{" "}
              {report.foreignLocale ?? "none"}.
            </Text>
            {report.incomplete && (
              <Banner tone="warning"><Text as="p">Incomplete: at least one question was not answered. Run again before using cost or turns.</Text></Banner>
            )}
            <DataTable
              columnContentTypes={["text", "text", "text", "text", "numeric"]}
              headings={["Question", "Verdict", "Why", "Cost req/actual", "ms"]}
              rows={report.questions.map((q) => [
                q.label,
                <Badge key={q.id} tone={q.verdict === "yes" ? "success" : q.verdict === "refused" ? "critical" : "attention"}>{q.verdict}</Badge>,
                <div key={q.id} style={{ whiteSpace: "normal" }}>{q.why}</div>,
                q.cost ? `${q.cost.requested ?? "?"}/${q.cost.actual ?? "?"}` : "-",
                q.ms,
              ])}
            />
            {report.turns && (
              <Text as="p">
                Chat turns: {report.turns.sustainedPerMinute ?? "?"} per minute sustained, {report.turns.burst ?? "?"} in a burst. {report.turns.note}
              </Text>
            )}
          </BlockStack>
        )}
      </BlockStack>
    </Card>
  );
}
