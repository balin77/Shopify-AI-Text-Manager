/**
 * Mailbox probe (Settings → Probes → Messages): report types, masking,
 * verdicts and the paste-able export. Client-safe and pure; no Node imports.
 *
 * The export is meant to be pasted into a PUBLIC repository: everything taken
 * from a mail is masked here, and a host the owner typed by hand is left out.
 */

export const PROBE_PROVIDERS = [
  { id: "hostpoint", label: "Hostpoint", imapHost: "imap.mail.hostpoint.ch", imapPort: 993, smtpHost: "asmtp.mail.hostpoint.ch", smtpPort: 465 },
  { id: "infomaniak", label: "Infomaniak", imapHost: "mail.infomaniak.com", imapPort: 993, smtpHost: "mail.infomaniak.com", smtpPort: 465 },
  { id: "ionos", label: "IONOS", imapHost: "imap.ionos.de", imapPort: 993, smtpHost: "smtp.ionos.de", smtpPort: 465 },
  { id: "gmail", label: "Gmail (app password)", imapHost: "imap.gmail.com", imapPort: 993, smtpHost: "smtp.gmail.com", smtpPort: 465 },
  { id: "custom", label: "Custom", imapHost: "", imapPort: 993, smtpHost: "", smtpPort: 465 },
] as const;

export const HIGHLIGHTED_CAPABILITIES = [
  "IDLE", "MOVE", "UIDPLUS", "CONDSTORE", "QRESYNC", "SPECIAL-USE", "APPENDLIMIT", "X-GM-EXT-1", "AUTH=XOAUTH2",
] as const;

export interface ProbeError {
  code: string;
  tlsCode?: string | null;
  detail?: string | null;
  /** A recognised refusal that names what to change at the provider. */
  hint?: string | null;
  /** Refused after the password had gone out: the text may name the account. */
  atLogin?: boolean;
}

export interface ProtocolReport {
  host: string;
  port: number;
  security: string | null;
  tcpMs?: number;
  tlsMs?: number;
  tlsVersion?: string | null;
  cipher?: string | null;
  certificate?: { issuer: string; validFrom: string; validTo: string };
  /** IMAP capabilities / SMTP EHLO extensions seen before any login. */
  preLogin?: string[];
  postLogin?: string[];
  loginOk?: boolean;
  loginMs?: number;
  /** PREAUTH: the server treated us as logged in; the password was never sent. */
  serverSkippedLogin?: boolean;
  /** The name server did not answer for IPv6; the IPv4 address was checked. */
  aaaaUnanswered?: boolean;
  error?: ProbeError;
}

export interface SpecialFolder {
  role: string;
  path: string;
  identifiedBy: string;
}

export interface HeaderStats {
  messages: number;
  messageId: number;
  inReplyTo: number;
  references: number;
  authenticationResults: number;
  spfPass: number;
  dkimPass: number;
  dmarcPass: number;
  listUnsubscribe: number;
  autoSubmitted: number;
  precedence: number;
  spamHeaders: Record<string, number>;
  withAttachments: number;
  attachments: number;
  charsets: Record<string, number>;
  htmlOnly: number;
  sizeBytes: { min: number; median: number; max: number } | null;
}

export interface ContactFormCandidate {
  fromDomain: string;
  fromLocal: string | null;
  matchedBy: string[];
  replyToPresent: boolean;
  replyToDiffersFromFrom: boolean;
  subject: string;
  bodySource: "text" | "html" | "none";
  body: string[];
  mime: string[];
  htmlLang: string | null;
  contentLanguage: string | null;
  /** Names from a fixed list only; other names can carry a company's name. */
  headerNames: string[];
  otherHeaderCount: number;
  shopifyHeaderNames: string[];
}

export interface CheckReport {
  step: "check";
  nodeVersion: string;
  durationMs: number;
  imap: ProtocolReport;
  smtp: ProtocolReport;
  smtpLoginSkipped?: string;
  folders?: { count: number; delimiter: string | null; special: SpecialFolder[] };
  inbox?: { messages: number | null; uidValidity: string | null; uidNext: number | null; highestModseq: string | null };
  headerStats?: HeaderStats;
  seenFlags?: { checked: number; changed: number };
  contactForm?: { scanned: number; candidates: ContactFormCandidate[]; unreadable: number };
  /** Section → why it could not be measured. Such a section states no result. */
  notMeasured?: Record<string, string>;
  errors: string[];
}

export interface SendTestReport {
  step: "sendTest";
  nodeVersion: string;
  durationMs: number;
  imap: ProtocolReport;
  smtp: ProtocolReport;
  /** "unknown": the message may have gone out, the server's answer is missing. */
  sent: boolean | "unknown";
  sendMs?: number;
  arrived?: boolean;
  arrivedAfterMs?: number;
  arrivedIn?: string | null;
  messageIdKept?: boolean | null;
  authResults?: { spf: string | null; dkim: string | null; dmarc: string | null };
  hosterCopyInSent?: boolean | null;
  append?: "notNeeded" | "ok" | "appendedNotFound" | "appendedUnverified" | "failed" | "noSentFolder" | "notTried";
  appendError?: ProbeError;
  /** Where the two ways of searching for the test mail disagreed. */
  searchNotes?: string[];
  notMeasured?: Record<string, string>;
  errors: string[];
}

export type MailboxProbeReport = CheckReport | SendTestReport;

export interface MailboxProbeResponse {
  report: MailboxProbeReport;
  verdict: string[];
  markdown: string;
}

// ── masking ─────────────────────────────────────────────────────────────────

/**
 * Every letter becomes x/X and every digit 9; punctuation and spacing stay.
 * Symbols become x too: circled and squared letters are symbols, not letters,
 * and would otherwise spell a name in clear.
 */
export function maskText(value: string): string {
  return value
    .replace(/\p{M}/gu, "")
    // One pass: a second one over letters would turn the X back into x.
    .replace(/\p{L}/gu, (c) => (/[\p{Lu}\p{Lt}]/u.test(c) ? "X" : "x"))
    .replace(/\p{N}/gu, "9")
    .replace(/\p{So}/gu, "x");
}

/**
 * Words of form labels (en, de, fr, it, es, nl, pt). A label line is shown in
 * clear only when EVERY word of it is in here: a customer's own "Hallo Max:"
 * has the shape of a label too and must not survive.
 */
const LABEL_WORDS = new Set(
  (
    "name first last full vorname nachname nom prénom prenom nome cognome nombre apellido naam voornaam achternaam " +
    "email e mail courriel correo adresse address indirizzo dirección adres " +
    "phone telephone tel number telefon nummer telefonnummer rufnummer téléphone numéro telefono numero teléfono número telefoonnummer " +
    "message nachricht messaggio mensaje mensagem bericht comment comments kommentar commentaire commento comentario opmerking " +
    "body text content inhalt corpo cuerpo contenu " +
    "subject betreff sujet oggetto asunto onderwerp " +
    "country code land ländercode länderkennzeichen pays paese país pais landcode " +
    "order bestellung commande ordine pedido bestelling " +
    "company firma société azienda empresa bedrijf " +
    "contact form kontakt formular your ihr ihre votre il su uw"
  ).split(" "),
);

export function isKnownLabelLine(line: string): boolean {
  const text = line.trim();
  // Only plain words: a symbol would be skipped by the word split below and
  // shown in clear with the line.
  if (text.length > 40 || !/^[\p{L}\p{M} '’/-]+:$/u.test(text)) return false;
  const words = text.slice(0, -1).toLowerCase().split(/[^\p{L}]+/u).filter(Boolean);
  if (!words.length) return false;
  return words.every((w) => LABEL_WORDS.has(w));
}

export function maskBody(body: string, maxLines = 40): string[] {
  return body
    .split(/\r\n|\r|\n/)
    .slice(0, maxLines)
    .map((line) => (isKnownLabelLine(line) ? line.trim() : maskText(line.slice(0, 200))));
}

/** Words a Shopify sender's local part is built from; everything else is masked. */
const SENDER_WORDS = new Set(["mailer", "store", "shop", "no", "reply", "noreply", "support", "info", "notifications", "email", "mail"]);

/** `store+73648291` → `store+99999999`: the number identifies the shop. */
export function maskSenderLocalPart(local: string): string {
  return local
    .slice(0, 100)
    .split(/([^\p{L}\p{N}]+)/u)
    .map((part) => (SENDER_WORDS.has(part.toLowerCase()) ? part : maskText(part)))
    .join("");
}

/**
 * Header names that may be shown. Any other name can carry an organisation's
 * name (mail filters build names like that), so it is only counted.
 */
const KNOWN_HEADERS = new Set(
  (
    "from to reply-to sender return-path subject date message-id mime-version content-type content-transfer-encoding " +
    "content-language auto-submitted precedence authentication-results list-id list-help list-unsubscribe " +
    "list-unsubscribe-post x-mailer x-priority x-auto-response-suppress x-entity-ref-id x-sg-eid x-sg-id " +
    "x-feedback-id x-ses-outgoing x-originating-ip x-spam x-spam-status x-spam-score x-spam-flag x-spam-level " +
    "x-spam-bar x-spam-report x-spamd-result x-spamd-bar x-rspamd-server x-rspamd-action x-rspamd-queue-id " +
    "x-rspamd-score x-virus-scanned x-virus-status x-ham-report x-junk x-junk-score x-ms-exchange-organization-scl " +
    "x-microsoft-antispam x-forefront-antispam-report"
  ).split(" "),
);

const KNOWN_SHOPIFY_HEADERS = new Set(
  (
    "x-shopify-shop-id x-shopify-shop-domain x-shopify-store-id x-shopify-topic x-shopify-stage x-shopify-api-version " +
    "x-shopify-webhook-id x-shopify-event-id x-shopify-message-id x-shopify-mail-id x-shopify-email-id " +
    "x-shopify-notification-type x-shopify-template"
  ).split(" "),
);

export function isKnownHeaderName(name: string): boolean {
  const lower = name.toLowerCase();
  return KNOWN_HEADERS.has(lower) || KNOWN_SHOPIFY_HEADERS.has(lower);
}

/** An X-Shopify name in clear if known, else only its shape (a sender chooses names). */
export function shopifyHeaderName(name: string): string {
  return isKnownHeaderName(name) ? name : `X-Shopify-${maskText(name.slice("x-shopify-".length, 60))}`;
}

const KNOWN_CHARSETS = /^(utf-8|utf-7|utf-16(le|be)?|us-ascii|ascii|iso-8859-\d{1,2}|iso-2022-jp|windows-125\d|cp125\d|cp850|koi8-[ru]|gbk|gb2312|gb18030|big5|shift_jis|euc-jp|euc-kr|macintosh)$/i;
export const safeCharset = (charset: string) => (KNOWN_CHARSETS.test(charset) ? charset.toLowerCase() : "other");

/** Folder names that are the same everywhere; every other part is someone's own. */
const STANDARD_FOLDERS = new Set(
  [
    "inbox", "sent", "sent items", "sent messages", "sent mail", "drafts", "draft", "junk", "junk e-mail", "junk email",
    "spam", "trash", "deleted", "deleted items", "deleted messages", "bin", "archive", "archives", "all", "all mail",
    "[gmail]", "[google mail]", "important", "starred", "gesendet", "gesendete objekte", "gesendete elemente",
    "entwürfe", "papierkorb", "gelöscht", "gelöschte elemente", "archiv", "spamverdacht", "envoyés", "brouillons",
    "corbeille", "indésirables", "inviata", "posta inviata", "bozze", "cestino", "enviados", "borradores", "papelera",
  ],
);

export function maskFolderPath(path: string, delimiter?: string | null): string {
  const parts = path.slice(0, 300).split(delimiter || /([/.])/);
  return parts
    .map((part) => (part === "/" || part === "." || STANDARD_FOLDERS.has(part.toLowerCase()) ? part : maskText(part)))
    .join(delimiter || "");
}

export function isShopifyDomain(domain: string): boolean {
  return /(^|\.)(shopify|shopifyemail)\.com$/i.test(domain);
}

// ── verdicts ────────────────────────────────────────────────────────────────

const ERROR_TEXT: Record<string, string> = {
  portNotAllowed: "port not allowed (IMAP 993/143, SMTP 465/587)",
  hostRefused: "host name refused",
  dnsFailed: "DNS lookup failed",
  connectTimeout: "connection timed out",
  connectRefused: "connection refused or reset",
  tlsFailed: "TLS / certificate error",
  starttlsMissing: "server does not offer STARTTLS; nothing was sent",
  authFailed: "login rejected",
  temporarilyUnavailable: "the server could not check the login right now (not a statement about the password)",
  authMethodUnsupported: "no login method we support",
  authBraked: "login not attempted: too many failed logins in the last hour",
  protocolError: "protocol error",
  busyBackoff: "server busy, not attempted",
  tooMuchData: "the server sent more than 64 MB; the connection was closed",
  invalidAddress: "not a single plain mail address",
};

const HINT_TEXT: Record<string, string> = {
  appPasswordRequired: "the provider requires an app password",
  basicAuthDisabled: "the provider has switched off password login",
  webLoginRequired: "the provider requires a login in the web browser first",
  imapDisabled: "IMAP is switched off for this mailbox",
};

export function describeError(error: ProbeError): string {
  const base = ERROR_TEXT[error.code] ?? error.code;
  const hint = error.hint ? `- ${HINT_TEXT[error.hint] ?? error.hint}` : "";
  return [base, hint, error.tlsCode ? `(${error.tlsCode})` : "", error.detail ? `- server: ${error.detail}` : ""]
    .filter(Boolean)
    .join(" ");
}

export function hasCapability(list: string[] | undefined, name: string): boolean {
  return !!list?.some((c) => c.toUpperCase() === name || c.toUpperCase().startsWith(`${name}=`));
}

function protocolVerdict(label: string, p: ProtocolReport): string[] {
  if (p.error) return [`${label}: FAILED - ${describeError(p.error)}`];
  const parts: string[] = [];
  if (p.tlsVersion) parts.push(`${p.tlsVersion}, certificate verified`);
  if (p.serverSkippedLogin) parts.push("server skipped login (PREAUTH); the password was not checked");
  if (p.loginOk) parts.push(`login ok${p.loginMs !== undefined ? ` in ${p.loginMs} ms` : ""}`);
  return parts.length ? [`${label}: OK - ${parts.join("; ")}`] : [];
}

const SECTION_LABEL: Record<string, string> = {
  folders: "Folders",
  inbox: "Inbox counters",
  headerStats: "Header statistics",
  readStatus: "Read status",
  contactForm: "Contact-form mail",
  arrival: "Arrival of the test mail",
  messageId: "Message-ID",
  authResults: "Authentication results",
  sentCopy: "Copy in Sent",
};

/** Every statement below is made only from a value that was really measured. */
export function computeMailboxVerdict(report: MailboxProbeReport): string[] {
  const out = [...protocolVerdict("IMAP", report.imap), ...protocolVerdict("SMTP", report.smtp)];
  const missing = report.notMeasured ?? {};
  if (report.step === "check") {
    if (report.smtpLoginSkipped) out.push(`SMTP login skipped: ${report.smtpLoginSkipped}`);
    if (report.imap.postLogin) {
      // AUTH= mechanisms are only advertised before login.
      const all = [...(report.imap.preLogin ?? []), ...report.imap.postLogin];
      const present = HIGHLIGHTED_CAPABILITIES.filter((c) => hasCapability(all, c));
      const absent = HIGHLIGHTED_CAPABILITIES.filter((c) => !present.includes(c));
      out.push(`IMAP extensions present: ${present.join(", ") || "none"}; missing: ${absent.join(", ") || "none"}`);
    }
    if (report.folders && !missing.folders) {
      const sent = report.folders.special.find((f) => f.role === "Sent");
      out.push(sent ? `Sent folder found (${sent.identifiedBy})` : "No Sent folder identified");
    }
    if (report.seenFlags && !missing.readStatus) {
      out.push(
        report.seenFlags.changed === 0
          ? `Read status untouched (${report.seenFlags.checked} messages re-checked)`
          : `WARNING: the read status of ${report.seenFlags.changed} message(s) changed during the run (another mail client, or PEEK is not honoured)`,
      );
    }
    if (report.contactForm) {
      const { candidates, unreadable, scanned } = report.contactForm;
      if (candidates.length) out.push(`${candidates.length} possible Shopify contact-form mail(s) found`);
      if (unreadable) out.push(`${unreadable} possible contact-form mail(s) could not be read`);
      if (!candidates.length && !unreadable && !missing.contactForm) {
        out.push(
          `No Shopify contact-form mail among the newest ${scanned} messages (looked for a From domain of shopify.com / shopifyemail.com, an X-Shopify-* header or a Shopify Message-ID domain)`,
        );
      }
    }
  } else {
    if (report.sent === true) out.push(`Test mail accepted by SMTP${report.sendMs !== undefined ? ` in ${report.sendMs} ms` : ""}`);
    if (report.sent === "unknown") out.push("Whether the test mail was sent is UNKNOWN: the server's answer is missing. It may still arrive.");
    if (report.sent === false && !report.imap.error) {
      out.push(report.smtp.error ? "The test mail was not sent (it failed before sending or was refused)" : "The test mail was not sent");
    }
    if (report.arrived !== undefined) {
      out.push(
        report.arrived
          ? `Arrived in ${report.arrivedIn} after ${report.arrivedAfterMs} ms`
          : "The test mail did NOT arrive within the wait",
      );
    }
    if (typeof report.messageIdKept === "boolean") {
      out.push(report.messageIdKept ? "Our Message-ID was kept" : "Our Message-ID was REPLACED by the server");
    }
    out.push(...(report.searchNotes ?? []));
    if (typeof report.hosterCopyInSent === "boolean") {
      out.push(report.hosterCopyInSent ? "The provider puts its own copy into Sent (do not append)" : "No copy in Sent from the provider within about 4 s after arrival (one that comes later would mean two)");
    }
    if (report.append === "ok") out.push("Appending to Sent works (copy verified by search)");
    if (report.append === "appendedNotFound") out.push("Append was accepted but the copy was not found");
    if (report.append === "appendedUnverified") out.push("Append was accepted; whether the copy is there was not measured");
    if (report.append === "failed") out.push(`Append to Sent failed${report.appendError ? `: ${describeError(report.appendError)}` : ""}`);
    if (report.append === "noSentFolder") out.push("No Sent folder identified, append not tried");
  }
  for (const [section, why] of Object.entries(missing)) out.push(`${SECTION_LABEL[section] ?? section}: not measured (${why})`);
  return out.concat(report.errors);
}

// ── export ──────────────────────────────────────────────────────────────────

/** A hand-typed host can carry the merchant's own domain: keep preset hosts only. */
export function exportHost(host: string): string {
  const known = PROBE_PROVIDERS.some((p) => p.id !== "custom" && (p.imapHost === host || p.smtpHost === host));
  return known ? host : "(custom host, not exported)";
}

/**
 * Server extensions that may be copied; any other token can be a name a server
 * made up (some carry their host), so it is only counted.
 */
const KNOWN_CAPABILITIES = new Set(
  (
    "IMAP4 IMAP4REV1 IMAP4REV2 ACL ANNOTATE APPENDLIMIT AUTH BINARY CATENATE CHILDREN COMPRESS CONDSTORE CONTEXT " +
    "CREATE-SPECIAL-USE ENABLE ESEARCH ESORT ID IDLE LIST-EXTENDED LIST-STATUS LITERAL+ LITERAL- LOGIN-REFERRALS " +
    "LOGINDISABLED METADATA MOVE MULTIAPPEND NAMESPACE NOTIFY OBJECTID PREVIEW QRESYNC QUOTA RIGHTS SASL-IR " +
    "SAVEDATE SEARCHRES SNIPPET SORT SPECIAL-USE STARTTLS STATUS=SIZE THREAD UIDPLUS UNAUTHENTICATE UNSELECT " +
    "UTF8 WITHIN X-GM-EXT-1 XLIST QUOTASET " +
    "8BITMIME BINARYMIME CHUNKING DELIVERBY DSN ENHANCEDSTATUSCODES ETRN EXPN HELP PIPELINING SIZE SMTPUTF8 VRFY " +
    "REQUIRETLS FUTURERELEASE MT-PRIORITY LIMITS"
  ).split(" "),
);
const KNOWN_MECHANISMS = /^(PLAIN|LOGIN|XOAUTH2|OAUTHBEARER|CRAM-MD5|DIGEST-MD5|SCRAM-SHA-(1|256)(-PLUS)?|NTLM|GSSAPI|EXTERNAL|ANONYMOUS|PLAIN-CLIENTTOKEN)$/i;

export function exportCapabilities(list: string[] | undefined): string[] | undefined {
  if (!list) return list;
  const kept: string[] = [];
  let others = 0;
  for (const token of list) {
    // "AUTH=PLAIN" (IMAP), "AUTH PLAIN LOGIN" and "SIZE 1000" (SMTP).
    const [name, ...values] = token.slice(0, 200).split(/[= ]+/);
    const upper = name.toUpperCase();
    const fine =
      KNOWN_CAPABILITIES.has(upper) &&
      (upper === "AUTH" ? values.every((v) => KNOWN_MECHANISMS.test(v)) : values.every((v) => /^(\d{1,15}|DEFLATE|ACCEPT|[A-Z]{2,12})$/i.test(v) && !/[.]/.test(v)));
    if (fine) kept.push(token);
    else others += 1;
  }
  return others ? [...kept, `+${others} other`] : kept;
}

/** A refusal of the login: its text can name the account holder. */
const LOGIN_REFUSALS = new Set(["authFailed", "authMethodUnsupported", "temporarilyUnavailable", "busyBackoff"]);

/**
 * The report as it may be published. Free server text can name a person or a
 * company, which no pattern finds, so it is left out for a hand-typed host and
 * for a refused login: the code and the hint remain.
 */
export function exportReport<T extends MailboxProbeReport>(report: T): T {
  const custom = (p: ProtocolReport) => exportHost(p.host) !== p.host;
  const error = (e: ProbeError | undefined, drop: boolean) =>
    e && (drop || e.atLogin || LOGIN_REFUSALS.has(e.code)) ? { ...e, detail: null } : e;
  const protocol = (p: ProtocolReport): ProtocolReport => ({
    ...p,
    host: exportHost(p.host),
    preLogin: exportCapabilities(p.preLogin),
    postLogin: exportCapabilities(p.postLogin),
    ...(p.error ? { error: error(p.error, custom(p)) } : {}),
  });
  const imapCustom = custom(report.imap);
  const out = { ...report, imap: protocol(report.imap), smtp: protocol(report.smtp) } as MailboxProbeReport;
  if (out.notMeasured && (imapCustom || report.imap.error)) {
    out.notMeasured = Object.fromEntries(
      Object.entries(out.notMeasured).map(([k, why]) => [k, why.replace(/^(the request failed: \w+),[\s\S]*$/, "$1")]),
    );
  }
  if (out.step === "sendTest" && out.appendError) out.appendError = error(out.appendError, imapCustom);
  return out as T;
}

/**
 * Replaces every word carrying one of these domains, over the finished export.
 * Preset provider names stay: they say nothing about the merchant.
 */
function hideDomains(text: string, names: string[]): string {
  const domains = names
    .map((h) => h.toLowerCase().split(".").filter(Boolean).slice(-2).join("."))
    .filter((d) => d.length >= 4);
  if (!domains.length) return text;
  return text.replace(/[A-Za-z0-9._-]+/g, (word) => {
    const lower = word.toLowerCase();
    if (PROBE_PROVIDERS.some((p) => p.imapHost === lower || p.smtpHost === lower)) return word;
    return domains.some((d) => lower.includes(d)) ? "(hidden domain)" : word;
  });
}

/** `privateDomains`: the login's and the sender's, always hidden. */
export function toMailboxMarkdown(full: MailboxProbeReport, privateDomains: string[] = []): string {
  const report = exportReport(full);
  const verdict = computeMailboxVerdict(report);
  const lines: string[] = [`## Mailbox probe: ${report.step}`, "", `Node ${report.nodeVersion}, ${report.durationMs} ms`, ""];
  lines.push("### Verdict", ...verdict.map((v) => `- ${v}`), "");
  const block = (title: string, value: unknown) => {
    lines.push(`### ${title}`, "```json", JSON.stringify(value, null, 2), "```", "");
  };
  block("IMAP connection", report.imap);
  block("SMTP connection", report.smtp);
  const { imap: _imap, smtp: _smtp, errors: _errors, nodeVersion: _node, durationMs: _ms, step: _step, ...rest } = report;
  block(report.step === "check" ? "Mailbox" : "Send test", rest);
  const customHosts = [full.imap.host, full.smtp.host].filter((h) => exportHost(h) !== h);
  return hideDomains(lines.join("\n"), [...customHosts, ...privateDomains]);
}
