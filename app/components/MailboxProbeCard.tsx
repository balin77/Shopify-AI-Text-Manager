/**
 * Settings → Probes → Messages: mailbox probe (M3 / M4 / M7). Two buttons: a
 * read-only check and a send test that mails the mailbox itself.
 *
 * The password stays in component state only and is sent with the one request
 * that uses it.
 */
import { useCallback, useState } from "react";
import { Banner, BlockStack, Button, Card, InlineGrid, InlineStack, Select, Text, TextField } from "@shopify/polaris";
import { PROBE_PROVIDERS, type MailboxProbeResponse } from "../services/messages/probes/mailbox-probe.shared";
import { appFetch } from "../utils/app-fetch";
import { ToggleRow } from "./ToggleRow";

export function MailboxProbeCard() {
  const [provider, setProvider] = useState<string>("custom");
  const [imapHost, setImapHost] = useState("");
  const [imapPort, setImapPort] = useState("993");
  const [smtpHost, setSmtpHost] = useState("");
  const [smtpPort, setSmtpPort] = useState("465");
  const [user, setUser] = useState("");
  const [password, setPassword] = useState("");
  const [from, setFrom] = useState("");
  // The confirmed address itself, so that changing it takes the confirmation back.
  const [confirmedRecipient, setConfirmedRecipient] = useState("");
  const recipient = (from || user).trim();
  const needsConfirmation = !user.includes("@") && recipient.includes("@");
  const [loading, setLoading] = useState<string | null>(null);
  const [result, setResult] = useState<MailboxProbeResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const pickProvider = useCallback((id: string) => {
    setProvider(id);
    const preset = PROBE_PROVIDERS.find((p) => p.id === id);
    if (!preset || preset.id === "custom") return;
    setImapHost(preset.imapHost);
    setImapPort(String(preset.imapPort));
    setSmtpHost(preset.smtpHost);
    setSmtpPort(String(preset.smtpPort));
  }, []);

  const post = useCallback(
    async (step: "check" | "sendTest") => {
      setLoading(step);
      setError(null);
      setCopied(false);
      try {
        const fd = new FormData();
        const fields: Record<string, string> = {
          kind: "messages",
          probe: "mailbox",
          step,
          imapHost,
          imapPort,
          smtpHost,
          smtpPort,
          user,
          password,
        };
        if (step === "sendTest") {
          fields.from = from || user;
          fields.confirm = "true";
          fields.confirmRecipient = confirmedRecipient;
        }
        for (const [key, value] of Object.entries(fields)) fd.set(key, value);
        const response = await appFetch("/api/translation-probe", { method: "POST", body: fd });
        const body = (await response.json()) as Partial<MailboxProbeResponse> & { error?: string };
        if (!response.ok || !body.report) throw new Error(body.error || `HTTP ${response.status}`);
        setResult(body as MailboxProbeResponse);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(null);
      }
    },
    [imapHost, imapPort, smtpHost, smtpPort, user, password, from, confirmedRecipient],
  );

  const copy = useCallback(async () => {
    if (!result) return;
    try {
      await navigator.clipboard.writeText(result.markdown);
      setCopied(true);
    } catch {
      setError("Copying is blocked here; select the report text below instead.");
    }
  }, [result]);

  const ready = !!imapHost && !!smtpHost && !!user && !!password && !loading;

  return (
    <Card>
      <BlockStack gap="300">
        <Text as="h3" variant="headingSm">Mailbox: IMAP / SMTP and the contact-form mail</Text>
        <Text as="p" tone="subdued">
          Use a TEST mailbox. Before running the check, send one message through your shop&apos;s contact form to
          that mailbox, so the probe can describe how Shopify builds that mail (all text is masked). The check
          only reads and does not mark anything as read. The send test sends one mail from the mailbox to itself
          and may put one copy into the Sent folder; both test mails stay in the mailbox. The password is used for
          this request only and is not stored. Within one hour the same rejected password is sent at most twice,
          and after three rejected logins a mailbox is left alone (counted separately for receiving and sending);
          there are further limits per shop and mail server. If the server is busy, the next try has to wait 1 to
          15 minutes. For Gmail use an app password.
        </Text>
        <Select
          label="Provider"
          options={PROBE_PROVIDERS.map((p) => ({ label: p.label, value: p.id }))}
          value={provider}
          onChange={pickProvider}
        />
        <InlineGrid columns={{ xs: 1, md: 2 }} gap="300">
          <TextField label="IMAP host" value={imapHost} onChange={setImapHost} autoComplete="off" />
          <Select label="IMAP port" options={[{ label: "993 (TLS)", value: "993" }, { label: "143 (STARTTLS)", value: "143" }]} value={imapPort} onChange={setImapPort} />
          <TextField label="SMTP host" value={smtpHost} onChange={setSmtpHost} autoComplete="off" />
          <Select label="SMTP port" options={[{ label: "465 (TLS)", value: "465" }, { label: "587 (STARTTLS)", value: "587" }]} value={smtpPort} onChange={setSmtpPort} />
          <TextField label="User name" value={user} onChange={setUser} autoComplete="off" />
          <TextField label="Password" type="password" value={password} onChange={setPassword} autoComplete="off" />
          <TextField
            label="Sender address (send test only)"
            value={from}
            onChange={setFrom}
            autoComplete="off"
            placeholder={user}
            helpText="Leave empty if the user name is the mail address. The mail goes to this same address."
          />
        </InlineGrid>
        {needsConfirmation && (
          <ToggleRow
            layout="inline"
            label={`The user name is not an address: ${recipient} is this mailbox's own address, send the test mail there`}
            checked={confirmedRecipient === recipient}
            onChange={(on) => setConfirmedRecipient(on ? recipient : "")}
          />
        )}
        <InlineStack gap="200">
          <Button onClick={() => post("check")} loading={loading === "check"} disabled={!ready}>
            1. Run check (read only)
          </Button>
          <Button onClick={() => post("sendTest")} loading={loading === "sendTest"} disabled={!ready || (needsConfirmation && confirmedRecipient !== recipient)}>
            2. Send test mail to itself
          </Button>
          {result && (
            <Button onClick={copy}>{copied ? "Copied" : "Copy report"}</Button>
          )}
        </InlineStack>
        {loading && <Text as="p" tone="subdued">Running, this can take up to 75 seconds.</Text>}
        {error && <Banner tone="critical"><Text as="p">Probe failed: {error}</Text></Banner>}
        {result && (
          <BlockStack gap="200">
            <Banner tone={result.report.imap.error || result.report.smtp.error ? "warning" : "info"}>
              <BlockStack gap="100">{result.verdict.map((v, i) => <Text as="p" key={i}>{v}</Text>)}</BlockStack>
            </Banner>
            <Text as="p" tone="subdued">Server texts shown above can name you; for your own host or a refused login they are not in the copy. Publish only the copied report.</Text>
            <pre style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", margin: 0, fontSize: 12 }}>{result.markdown}</pre>
          </BlockStack>
        )}
      </BlockStack>
    </Card>
  );
}
