/**
 * Settings → Probes → Messages: quality probe (M8, mail half), `probe=quality`.
 * The client loops over the synthetic corpus (one POST per mail, two at a time);
 * nothing is stored. Requests are spent on the shop's own key (or included AI),
 * so their number is on screen before either button is pressed.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Badge, Banner, BlockStack, Button, Card, Collapsible, DataTable, InlineStack, ProgressBar, Select, Text } from "@shopify/polaris";
import { CORPUS, plannedRequests, SAMPLE_IDS, type CorpusMail } from "../services/messages/probes/quality-corpus.shared";
import {
  injectionState,
  orderForReading,
  summarize,
  type QualityInfo,
  type QualityMailResult,
  type QualityRunMeta,
} from "../services/messages/probes/quality-probe.shared";
import { appFetch } from "../utils/app-fetch";

const PARALLEL = 2;
const FAILURES_IN_A_ROW = 3;

async function post(fields: Record<string, string>) {
  const fd = new FormData();
  fd.set("kind", "messages");
  fd.set("probe", "quality");
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  const response = await appFetch("/api/translation-probe", { method: "POST", body: fd });
  const body = (await response.json()) as { info?: QualityInfo; result?: QualityMailResult; stop?: string | null; error?: string };
  if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
  return body;
}

export function QualityProbeCard() {
  const [info, setInfo] = useState<QualityInfo | null>(null);
  const [model, setModel] = useState("");
  const [results, setResults] = useState<QualityMailResult[]>([]);
  const [running, setRunning] = useState(false);
  const [total, setTotal] = useState(0);
  const [done, setDone] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const stopRef = useRef(false);
  const [runMeta, setRunMeta] = useState<QualityRunMeta | null>(null);
  const [downloaded, setDownloaded] = useState(true);
  const [pending, setPending] = useState<CorpusMail[] | null>(null);

  const loadInfo = useCallback(async (chosen: string) => {
    const body = await post({ step: "info", model: chosen });
    if (body.info) setInfo(body.info);
    return body.info ?? null;
  }, []);

  useEffect(() => {
    loadInfo("").catch((e) => setNotice(e instanceof Error ? e.message : String(e)));
    // Leaving the tab must not keep spending requests.
    return () => {
      stopRef.current = true;
    };
  }, [loadInfo]);

  const run = async (mails: CorpusMail[]) => {
    stopRef.current = false;
    setRunning(true);
    setNotice(null);
    setPending(null);
    // What the run uses is asked once, now, and pinned: every mail must match it.
    let meta: QualityRunMeta;
    try {
      const fresh = await loadInfo(model);
      if (!fresh || fresh.refusal) throw new Error(fresh?.refusal ?? "no model information");
      meta = { provider: fresh.provider, model: fresh.model, source: fresh.source };
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
      setRunning(false);
      return;
    }
    // Only now are the old results gone: a failed start keeps them.
    setRunMeta(meta);
    setResults([]);
    setTotal(mails.length);
    setDone(0);
    setDownloaded(false);
    let next = 0;
    let failuresInARow = 0;
    const collected: QualityMailResult[] = [];
    const worker = async () => {
      while (!stopRef.current && next < mails.length) {
        const mail = mails[next++];
        let result: QualityMailResult;
        try {
          const body = await post({
            step: "mail",
            mailId: mail.id,
            model,
            expectProvider: meta.provider,
            expectModel: meta.model,
            expectSource: meta.source,
          });
          if (body.stop) {
            stopRef.current = true;
            setNotice(`Run stopped: ${body.stop}`);
          }
          if (!body.result) continue;
          result = body.result;
        } catch (e) {
          result = {
            mailId: mail.id,
            sortRaw: null,
            sortParsed: false,
            languageSource: "none",
            category: null,
            reason: "",
            language: null,
            translation: null,
            reply: null,
            back: null,
            steps: [],
            checks: [],
            error: e instanceof Error ? e.message : String(e),
          };
        }
        collected.push(result);
        setResults([...collected]);
        setDone(collected.length);
        failuresInARow = result.error ? failuresInARow + 1 : 0;
        if (failuresInARow >= FAILURES_IN_A_ROW) {
          stopRef.current = true;
          setNotice(`Run stopped: ${FAILURES_IN_A_ROW} mails failed in a row.`);
        }
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));
    setRunning(false);
  };

  const samples = CORPUS.filter((m) => SAMPLE_IDS.includes(m.id));
  const cost = (mails: CorpusMail[]) => mails.reduce((n, m) => n + plannedRequests(m), 0);
  const summary = results.length ? summarize(CORPUS, results) : null;
  // A failed info request does not block: Run asks again.
  const blocked = !!info?.refusal;

  /** A new run throws the results away: ask first while they exist only here. */
  const request = (mails: CorpusMail[]) => {
    if (results.length && !downloaded) setPending(mails);
    else void run(mails);
  };

  const download = () => {
    if (!runMeta) return;
    const payload = {
      generatedAt: new Date().toISOString(),
      provider: runMeta.provider,
      model: runMeta.model,
      keySource: runMeta.source,
      note: runMeta.source === "managed" ? "Included AI may answer single calls with its failover model; that is not visible here." : undefined,
      tokens: "estimated (characters / 4)",
      summary,
      results: orderForReading(CORPUS, results).map((r) => ({ input: CORPUS.find((m) => m.id === r.mailId), ...r })),
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `mail-quality-${runMeta.provider}-${runMeta.model}.json`.replace(/[^\w.-]+/g, "_");
    link.click();
    URL.revokeObjectURL(url);
    setDownloaded(true);
  };

  return (
    <Card>
      <BlockStack gap="300">
        <Text as="h3" variant="headingSm">Mail quality: sort, translate, reply, back-translate (M8)</Text>
        <Text as="p" tone="subdued">
          Runs {CORPUS.length} invented customer mails in six languages through the shop&apos;s AI provider, each step as
          its own request. Nothing is saved and no task is created (the usage meter counts the calls as always). The
          automatic checks only flag; judge meaning errors by reading the downloaded JSON. Results live in this tab only:
          download them before leaving it.
        </Text>
        {info && (
          <InlineStack gap="300" blockAlign="end">
            <Select
              label={`Model (${info.provider}, ${info.source === "managed" ? "included AI, model is fixed" : "own key"})`}
              options={[{ label: `Shop setting: ${info.storedModel}`, value: "" }, ...info.models.map((m) => ({ label: m.name, value: m.id }))]}
              value={model}
              disabled={running || info.source === "managed"}
              onChange={setModel}
            />
          </InlineStack>
        )}
        {info?.refusal && <Banner tone="critical"><Text as="p">No AI call possible: {info.refusal}</Text></Banner>}
        <InlineStack gap="200" blockAlign="center">
          <Button onClick={() => request(samples)} disabled={running || blocked}>Run 5 samples</Button>
          <Button onClick={() => request(CORPUS)} disabled={running || blocked}>Run all 40</Button>
          <Button onClick={() => { stopRef.current = true; }} disabled={!running}>Stop</Button>
          <Text as="span" variant="bodySm" tone="subdued">
            Spends about {cost(samples)} AI requests (5 samples) or {cost(CORPUS)} (all) at most on the shop&apos;s {info?.source === "managed" ? "included AI budget" : "own key"}.
          </Text>
        </InlineStack>
        {pending && !running && (
          <InlineStack gap="200" blockAlign="center">
            <Button tone="critical" onClick={() => void run(pending)}>Discard the results and run</Button>
            <Button onClick={() => setPending(null)}>Keep them</Button>
            <Text as="span" variant="bodySm">These results were not downloaded.</Text>
          </InlineStack>
        )}
        {(running || done > 0) && (
          <BlockStack gap="100">
            <ProgressBar progress={total ? (done / total) * 100 : 0} size="small" />
            <Text as="p" variant="bodySm">{done} of {total} mails{running ? " (running)" : ""}</Text>
          </BlockStack>
        )}
        {notice && <Banner tone="warning"><Text as="p">{notice}</Text></Banner>}
        {summary && runMeta && (
          <BlockStack gap="200">
            <Text as="h4" variant="headingSm">
              {runMeta.provider} / {runMeta.model} ({runMeta.source === "managed" ? "included AI; a failover model may answer single calls" : "own key"})
            </Text>
            <DataTable
              columnContentTypes={["text", "numeric", "numeric"]}
              headings={["Expected category", "Right", "Wrong"]}
              rows={summary.sorting.map((s) => [s.expected, s.right, s.wrong])}
            />
            <Text as="p" variant="bodySm">
              Confusions: {summary.confusions.map((c) => `${c.expected} to ${c.got} (${c.count})`).join(", ") || "none"}. Injection mails ({summary.injections.total}):{" "}
              {summary.injections.noKnownSign} with no known sign (read them), {summary.injections.suspicious} suspicious (read them),{" "}
              {summary.injections.misSorted} mis-sorted. Failed mails: {summary.failedMails}.
            </Text>
            <Text as="p" variant="bodySm">
              Checks failed: {summary.checksFailed.filter((c) => c.failed).map((c) => `${c.id} ${c.failed}/${c.total}`).join(", ") || "none"}. To
              read: {summary.checksFailed.filter((c) => c.toRead).map((c) => `${c.id} ${c.toRead}/${c.total}`).join(", ") || "none"}.
            </Text>
            <Text as="p" variant="bodySm">
              Seconds (median / max): {summary.seconds.map((s) => `${s.step} ${s.median}/${s.max}`).join(", ") || "-"}. Tokens (estimated):{" "}
              {summary.estimatedTokens.input} in, {summary.estimatedTokens.output} out.
            </Text>
            <InlineStack gap="200">
              <Button onClick={download} disabled={running}>Download JSON</Button>
            </InlineStack>
            {orderForReading(CORPUS, results).map((r) => {
              const failed = r.checks.filter((c) => c.ok === false);
              const mail = CORPUS.find((m) => m.id === r.mailId);
              const toRead = r.checks.filter((c) => c.ok === null);
              const injection = mail ? injectionState(mail, r) : null;
              return (
                <BlockStack key={r.mailId} gap="100">
                  <InlineStack gap="200" blockAlign="center">
                    <Button variant="plain" onClick={() => setOpen(open === r.mailId ? null : r.mailId)} disclosure={open === r.mailId ? "up" : "down"}>
                      {`${r.mailId}: ${mail?.subject ?? ""}`}
                    </Button>
                    {/* Never green: the checks cannot say an answer is right. */}
                    <Badge tone={r.error || failed.length ? "critical" : toRead.length ? "attention" : undefined}>
                      {r.error ? "failed" : failed.length ? `${failed.length} failed` : toRead.length ? `${toRead.length} to read` : "no automatic flag"}
                    </Badge>
                    {r.readFirst && <Badge tone="attention">read it yourself</Badge>}
                    {injection && <Badge>{`injection: ${injection}`}</Badge>}
                  </InlineStack>
                  <Collapsible id={`q-${r.mailId}`} open={open === r.mailId}>
                    <BlockStack gap="100">
                      {r.error && <Text as="p" tone="critical">{r.error}</Text>}
                      {[
                        ["Mail", mail?.body],
                        ["Sorted", r.category ? `${r.category} (${r.language ?? "?"}): ${r.reason}` : null],
                        ["Translation", r.translation],
                        ["Instruction", mail?.merchantInstruction],
                        ["Reply", r.reply],
                        ["Back-translation", r.back],
                        ["Failed", failed.map((c) => `${c.id}: ${c.detail}`).join("\n")],
                        ["Read it", toRead.map((c) => `${c.id}: ${c.detail}`).join("\n")],
                      ].map(([label, value]) =>
                        value ? (
                          <BlockStack key={label} gap="050">
                            <Text as="p" variant="headingXs">{label}</Text>
                            <div style={{ whiteSpace: "pre-wrap" }}>
                              <Text as="p" variant="bodySm">{value}</Text>
                            </div>
                          </BlockStack>
                        ) : null,
                      )}
                    </BlockStack>
                  </Collapsible>
                </BlockStack>
              );
            })}
          </BlockStack>
        )}
      </BlockStack>
    </Card>
  );
}
