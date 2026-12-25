/**
 * Mailbox probe (dev build only): how a real mailbox at a real hoster behaves
 * over IMAP/SMTP from this server, and what a Shopify contact-form mail looks
 * like. PLAN_MESSAGE_CENTER §12, M3 / M4 / M7.
 *
 * The credentials live for this one request: never stored, never logged, never
 * part of an answer. Nothing of a mail's content is logged. No message is ever
 * deleted, moved or flagged (a plain EXPUNGE could remove other messages); the
 * send test leaves its mails in the mailbox.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { simpleParser } from "mailparser";
import type { FetchMessageObject, FetchOptions, FetchQueryObject, ImapFlow, MessageStructureObject } from "imapflow";
import { data as json } from "react-router";
import { logger } from "../../../utils/logger.server";
import {
  MailError,
  SINGLE_ADDRESS,
  classifyMailError,
  overByteBudget,
  connectImap as realConnectImap,
  maskEmails,
  secretVariants,
  withSmtp as realWithSmtp,
  type MailCredentials,
  type MailEndpoint,
} from "../mail-connection.server";
import { mailPortSecurity, normalizeMailHost, resolvePublicMailHost, type MailProtocol, type ResolvedMailHost } from "../mail-host.server";
import { preflightMailEndpoint } from "./mailbox-preflight.server";
import {
  computeMailboxVerdict,
  isKnownHeaderName,
  isShopifyDomain,
  maskBody,
  maskFolderPath,
  maskSenderLocalPart,
  safeCharset,
  shopifyHeaderName,
  maskText,
  toMailboxMarkdown,
  type CheckReport,
  type ContactFormCandidate,
  type HeaderStats,
  type MailboxProbeReport,
  type ProbeError,
  type ProtocolReport,
  type SendTestReport,
  type SpecialFolder,
} from "./mailbox-probe.shared";

export const PROBE_DEADLINE_MS = 75_000;
const ARRIVAL_WAIT_MS = 45_000;
const SCAN_FOR_CONTACT_FORM = 200;
const SOURCE_LIMIT_BYTES = 256 * 1024;
/** How long an abandoned run may take to end before a new one is allowed anyway. */
const SETTLE_BACKSTOP_MS = 30_000;

/** Test seams. The route never passes any of these. */
export interface MailboxProbeDeps {
  resolveHost?: (host: string) => Promise<ResolvedMailHost>;
  preflight?: typeof preflightMailEndpoint;
  connectImap?: typeof realConnectImap;
  withSmtp?: typeof realWithSmtp;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  deadlineMs?: number;
}

interface ProbeInput {
  /** The shop: the login brake counts per scope. */
  scope: string;
  step: "check" | "sendTest";
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
  credentials: MailCredentials;
  from: string;
  count: number;
}

/** CR, LF or NUL in a login value could become a second protocol command. */
const BREAKS = /[\r\n\u0000]/;

export function parseProbeInput(form: FormData, scope: string): ProbeInput | { error: string } {
  const text = (name: string) => String(form.get(name) ?? "");
  const step = text("step");
  if (step !== "check" && step !== "sendTest") return { error: "step must be check or sendTest." };
  const user = text("user").trim();
  const pass = text("password");
  if (!user || !pass) return { error: "User name and password are required." };
  if (user.length > 320 || pass.length > 1024 || BREAKS.test(user) || BREAKS.test(pass)) return { error: "User name or password is not usable." };
  const imapPort = Number(text("imapPort"));
  const smtpPort = Number(text("smtpPort"));
  if (!mailPortSecurity("imap", imapPort)) return { error: "IMAP port must be 993 or 143." };
  if (!mailPortSecurity("smtp", smtpPort)) return { error: "SMTP port must be 465 or 587." };
  let from = "";
  if (step === "sendTest") {
    if (text("confirm") !== "true") return { error: "confirm=true required (this sends one mail from the mailbox to itself)." };
    const raw = text("from");
    from = raw.trim();
    if (BREAKS.test(raw) || from.length > 320 || !SINGLE_ADDRESS.test(from)) return { error: "From must be one plain mail address." };
    // The test mail goes to `from`, so `from` must be the mailbox. A login that
    // is an address says which one; otherwise the owner confirms it by name.
    if (user.includes("@")) {
      if (from.toLowerCase() !== user.toLowerCase()) return { error: "From must be the login address: the mail goes to the mailbox itself." };
    } else if (text("confirmRecipient") !== from) {
      return { error: `The user name is not a mail address: confirm that ${from} is this mailbox's own address.` };
    }
  }
  const wanted = Math.floor(Number(text("count")) || 30);
  return {
    scope,
    step,
    imapHost: text("imapHost"),
    imapPort,
    smtpHost: text("smtpHost"),
    smtpPort,
    credentials: { user, pass },
    from,
    count: Math.min(50, Math.max(1, wanted)),
  };
}

// ── run context ─────────────────────────────────────────────────────────────

class Run {
  aborted = false;
  private closers: (() => void)[] = [];
  register = (close: () => void) => {
    if (this.aborted) close();
    else this.closers.push(close);
  };
  abort() {
    this.aborted = true;
    this.closers.splice(0).forEach((close) => {
      try {
        close();
      } catch {
        // closing is best effort
      }
    });
  }
  /** Nothing new is started once the deadline has passed. */
  check() {
    if (this.aborted) throw new MailError("connectTimeout");
  }
}

function probeError(error: unknown, credentials: MailCredentials): ProbeError {
  const mail = classifyMailError(error, credentials);
  return { code: mail.code, tlsCode: mail.tlsCode, detail: mail.detail, ...(mail.hint ? { hint: mail.hint } : {}), ...(mail.credentialsSent ? { atLogin: true } : {}) };
}

/** Why a step produced no result, in words for the report. */
function whyNot(run: Run, error: unknown, credentials: MailCredentials, client?: ImapFlow): string {
  if (run.aborted) return "the run's time limit was reached";
  if (client && overByteBudget(client)) return "the server sent more than 64 MB and the connection was closed";
  const mail = classifyMailError(error, credentials);
  if (client && mail.code === "connectRefused") return "the connection had already been closed";
  return `the request failed: ${mail.code}${mail.detail ? `, ${mail.detail}` : ""}`;
}

async function endpointFor(
  protocol: MailProtocol,
  report: ProtocolReport,
  deps: MailboxProbeDeps,
): Promise<MailEndpoint | null> {
  const name = normalizeMailHost(report.host);
  if (!name.ok) {
    report.error = { code: "hostRefused", detail: name.reason };
    return null;
  }
  report.host = name.host;
  const resolved = await (deps.resolveHost ?? resolvePublicMailHost)(name.host);
  if (!resolved.ok) {
    report.error = { code: resolved.reason === "privateAddress" ? "hostRefused" : "dnsFailed", detail: resolved.reason };
    return null;
  }
  if (resolved.aaaaUnanswered) report.aaaaUnanswered = true;
  return { protocol, host: name.host, port: report.port, address: resolved.address };
}

async function preflight(run: Run, endpoint: MailEndpoint, report: ProtocolReport, deps: MailboxProbeDeps) {
  run.check();
  const result = await (deps.preflight ?? preflightMailEndpoint)(endpoint, { register: run.register });
  report.tcpMs = result.tcpMs;
  report.tlsMs = result.tlsMs;
  report.tlsVersion = result.tlsVersion;
  report.cipher = result.cipher;
  report.certificate = result.certificate;
  report.preLogin = result.capabilities;
}

async function loginImap(run: Run, endpoint: MailEndpoint, input: ProbeInput, report: ProtocolReport, deps: MailboxProbeDeps) {
  run.check();
  const started = Date.now();
  let preauth = false;
  const client = await (deps.connectImap ?? realConnectImap)(endpoint, input.credentials, {
    scope: input.scope,
    onClient: (c) => run.register(() => c.close()),
    onPreauth: () => {
      preauth = true;
    },
  });
  if (preauth) report.serverSkippedLogin = true;
  else {
    report.loginOk = true;
    report.loginMs = Date.now() - started;
  }
  report.postLogin = [...client.capabilities.entries()].map(([k, v]) => (typeof v === "number" ? `${k}=${v}` : String(k))).sort();
  return client;
}

async function closeImap(client: ImapFlow) {
  try {
    await Promise.race([client.logout(), new Promise((resolve) => setTimeout(resolve, 3000).unref?.())]);
  } catch {
    // closing is best effort
  }
  client.close();
}

/**
 * FETCH with a row limit. `fetchAll` keeps every row a server cares to send; a
 * server can send any number, asked for or not. Rows outside the request are
 * ignored, split answers for one message are merged, and a server that goes on
 * far beyond what was asked loses the connection.
 */
export async function fetchRows(
  client: ImapFlow,
  range: string,
  query: FetchQueryObject,
  expected: number,
  wanted: (row: FetchMessageObject) => boolean,
  options?: FetchOptions,
): Promise<FetchMessageObject[]> {
  const rows = new Map<number, FetchMessageObject>();
  let seen = 0;
  for await (const row of client.fetch(range, query, options)) {
    if (++seen > expected * 2 + 100) {
      client.close();
      throw new MailError("tooMuchData", "far more rows than asked for");
    }
    if (wanted(row)) rows.set(row.seq, { ...rows.get(row.seq), ...row });
  }
  return [...rows.values()];
}

const ROLES = ["Sent", "Drafts", "Junk", "Trash", "Archive", "All"];

async function readFolders(client: ImapFlow): Promise<NonNullable<CheckReport["folders"]>> {
  const list = await client.list();
  const special: SpecialFolder[] = [];
  for (const entry of list) {
    const role = entry.specialUse?.replace(/^\\/, "");
    if (!role || !ROLES.includes(role)) continue;
    const source = entry.specialUseSource;
    special.push({
      role,
      path: entry.path,
      identifiedBy: source === "extension" ? "SPECIAL-USE flag" : source === "name" ? "name guess" : String(source ?? "unknown"),
    });
  }
  return { count: list.length, delimiter: list[0]?.delimiter ?? null, special };
}

// ── headers and structure ───────────────────────────────────────────────────

export function parseHeaderBlock(raw: Buffer | string | undefined): { name: string; value: string }[] {
  const text = raw ? raw.toString() : "";
  const out: { name: string; value: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    if (/^[ \t]/.test(line) && out.length) {
      out[out.length - 1].value += ` ${line.trim()}`;
      continue;
    }
    const at = line.indexOf(":");
    if (at > 0) out.push({ name: line.slice(0, at).trim(), value: line.slice(at + 1).trim() });
  }
  return out;
}

const HEADER_NAME = /^[A-Za-z0-9-]{1,60}$/;
const TOKEN = /^[A-Za-z0-9._+:/-]{1,60}$/;
const safeToken = (value: string | undefined | null) => (value && TOKEN.test(value) ? value.toLowerCase() : null);

interface Parts {
  attachments: number;
  charsets: string[];
  text: boolean;
  html: boolean;
  tree: string[];
}

export function walkStructure(node: MessageStructureObject | undefined, depth = 0, into: Parts = { attachments: 0, charsets: [], text: false, html: false, tree: [] }): Parts {
  if (!node || depth > 8 || into.tree.length > 60) return into;
  const type = safeToken(node.type) ?? "unknown";
  const charset = safeToken(node.parameters?.charset);
  const disposition = safeToken(node.disposition);
  const encoding = safeToken(node.encoding);
  into.tree.push(`${"  ".repeat(depth)}${type}${charset ? `; charset=${safeCharset(charset)}` : ""}${encoding ? `; ${encoding}` : ""}${disposition ? `; ${disposition}` : ""}`);
  if (charset) into.charsets.push(safeCharset(charset));
  if (!node.childNodes?.length) {
    const attachment = disposition === "attachment" || (!type.startsWith("text/") && !type.startsWith("multipart/") && !!node.dispositionParameters?.filename);
    if (attachment) into.attachments += 1;
    else if (type === "text/plain") into.text = true;
    else if (type === "text/html") into.html = true;
  }
  node.childNodes?.forEach((child) => walkStructure(child, depth + 1, into));
  return into;
}

export interface HeaderSample {
  headers: { name: string; value: string }[];
  structure?: MessageStructureObject;
  size?: number;
}

export function computeHeaderStats(samples: HeaderSample[]): HeaderStats {
  const stats: HeaderStats = {
    messages: samples.length, messageId: 0, inReplyTo: 0, references: 0, authenticationResults: 0,
    spfPass: 0, dkimPass: 0, dmarcPass: 0, listUnsubscribe: 0, autoSubmitted: 0, precedence: 0,
    spamHeaders: {}, withAttachments: 0, attachments: 0, charsets: {}, htmlOnly: 0, sizeBytes: null,
  };
  const sizes: number[] = [];
  for (const sample of samples) {
    const names = new Set(sample.headers.map((h) => h.name.toLowerCase()));
    if (names.has("message-id")) stats.messageId += 1;
    if (names.has("in-reply-to")) stats.inReplyTo += 1;
    if (names.has("references")) stats.references += 1;
    if (names.has("list-unsubscribe")) stats.listUnsubscribe += 1;
    if (names.has("auto-submitted")) stats.autoSubmitted += 1;
    if (names.has("precedence")) stats.precedence += 1;
    const auth = sample.headers.filter((h) => h.name.toLowerCase() === "authentication-results").map((h) => h.value).join(" ");
    if (auth) stats.authenticationResults += 1;
    if (/\bspf=pass\b/i.test(auth)) stats.spfPass += 1;
    if (/\bdkim=pass\b/i.test(auth)) stats.dkimPass += 1;
    if (/\bdmarc=pass\b/i.test(auth)) stats.dmarcPass += 1;
    const spam = new Set(
      sample.headers
        .map((h) => h.name)
        .filter((n) => HEADER_NAME.test(n) && /spam|rspam|virus|junk|x-ham/i.test(n))
        .map((n) => (isKnownHeaderName(n) ? n : "(other spam-related header)")),
    );
    for (const name of spam) stats.spamHeaders[name] = (stats.spamHeaders[name] ?? 0) + 1;
    const parts = walkStructure(sample.structure);
    stats.attachments += parts.attachments;
    if (parts.attachments) stats.withAttachments += 1;
    if (parts.html && !parts.text) stats.htmlOnly += 1;
    for (const charset of new Set(parts.charsets)) stats.charsets[charset] = (stats.charsets[charset] ?? 0) + 1;
    if (typeof sample.size === "number") sizes.push(sample.size);
  }
  sizes.sort((a, b) => a - b);
  if (sizes.length) stats.sizeBytes = { min: sizes[0], median: sizes[Math.floor(sizes.length / 2)], max: sizes[sizes.length - 1] };
  return stats;
}

// ── contact form ────────────────────────────────────────────────────────────

export interface ScannedMessage {
  uid: number;
  fromAddress: string;
  replyToAddress: string;
  messageId: string;
  headerNames: string[];
}

const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1).replace(/[>\s]/g, "").toLowerCase();

export function contactFormMatch(message: ScannedMessage): string[] {
  const matched: string[] = [];
  if (message.fromAddress.includes("@") && isShopifyDomain(domainOf(message.fromAddress))) matched.push("From domain");
  if (message.headerNames.some((n) => /^x-shopify/i.test(n))) matched.push("X-Shopify header");
  if (message.messageId.includes("@") && isShopifyDomain(domainOf(message.messageId))) matched.push("Message-ID domain");
  return matched;
}

/** Up to three, a differing Reply-To first (a form mail has the customer there), then newest. */
export function pickContactFormCandidates(messages: ScannedMessage[]): ScannedMessage[] {
  const differs = (m: ScannedMessage) => !!m.replyToAddress && m.replyToAddress.toLowerCase() !== m.fromAddress.toLowerCase();
  return messages
    .filter((m) => contactFormMatch(m).length)
    .sort((a, b) => Number(differs(b)) - Number(differs(a)) || b.uid - a.uid)
    .slice(0, 3);
}

const LANG = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$/;

/** The `lang` of the `<html>` tag, looked for only there: one pattern over a whole body is quadratic. */
export function htmlLangOf(html: string): string | null {
  const head = html.slice(0, 4096);
  const at = head.toLowerCase().indexOf("<html");
  if (at < 0) return null;
  const end = head.indexOf(">", at);
  const tag = head.slice(at, Math.min(end < 0 ? head.length : end, at + 500));
  return tag.match(/\slang=["']?([A-Za-z0-9-]{1,40})/i)?.[1] ?? null;
}

export async function describeContactForm(
  message: ScannedMessage,
  source: Buffer,
  structure: MessageStructureObject | undefined,
): Promise<ContactFormCandidate> {
  const parsed = await simpleParser(source, { skipImageLinks: true, skipTextLinks: true });
  const names = [...new Set(parseHeaderBlock(source.toString("latin1").split(/\r?\n\r?\n/)[0]).map((h) => h.name))].filter((n) => HEADER_NAME.test(n));
  const domain = message.fromAddress.includes("@") ? domainOf(message.fromAddress) : "";
  const shopify = !!domain && isShopifyDomain(domain);
  const html = typeof parsed.html === "string" ? parsed.html : "";
  const lang = htmlLangOf(html);
  const contentLanguage = parseHeaderBlock(source.toString("latin1").split(/\r?\n\r?\n/)[0])
    .find((h) => h.name.toLowerCase() === "content-language")?.value ?? null;
  const parts = walkStructure(structure);
  const bodySource = !parsed.text ? "none" : parts.text ? "text" : "html";
  return {
    fromDomain: shopify ? domain : "(not a Shopify domain)",
    fromLocal: shopify ? maskSenderLocalPart(message.fromAddress.slice(0, message.fromAddress.lastIndexOf("@"))) : null,
    matchedBy: contactFormMatch(message),
    replyToPresent: !!message.replyToAddress,
    replyToDiffersFromFrom: !!message.replyToAddress && message.replyToAddress.toLowerCase() !== message.fromAddress.toLowerCase(),
    subject: maskText((parsed.subject ?? "").slice(0, 200)),
    bodySource,
    body: maskBody(parsed.text ?? ""),
    mime: parts.tree,
    htmlLang: lang && LANG.test(lang) ? lang : null,
    contentLanguage: contentLanguage && LANG.test(contentLanguage) ? contentLanguage : null,
    headerNames: names.filter(isKnownHeaderName),
    otherHeaderCount: names.filter((n) => !isKnownHeaderName(n)).length,
    shopifyHeaderNames: names.filter((n) => /^x-shopify-/i.test(n)).map(shopifyHeaderName),
  };
}

// ── step: check ─────────────────────────────────────────────────────────────

/**
 * Runs one part of the check. `notMeasured[key]` is set beforehand and removed
 * only when the part really produced its result; a returned string is the reason
 * it did not.
 */
async function measure(
  run: Run,
  input: ProbeInput,
  notMeasured: Record<string, string>,
  key: string,
  part: () => Promise<string | void>,
  client?: ImapFlow,
) {
  try {
    run.check();
    const why = await part();
    if (why) notMeasured[key] = why;
    else delete notMeasured[key];
  } catch (error) {
    notMeasured[key] = whyNot(run, error, input.credentials, client);
  }
}

async function analyseInbox(run: Run, client: ImapFlow, input: ProbeInput, report: CheckReport) {
  const missing = report.notMeasured!;
  await measure(run, input, missing, "inbox", async () => {
    const status = await client.status("INBOX", { messages: true, uidValidity: true, uidNext: true, highestModseq: true });
    if (!status) return "the server did not answer STATUS";
    report.inbox = {
      messages: status.messages ?? null,
      uidValidity: status.uidValidity !== undefined ? String(status.uidValidity) : null,
      uidNext: status.uidNext ?? null,
      highestModseq: status.highestModseq !== undefined ? String(status.highestModseq) : null,
    };
  }, client);

  // Read-WRITE on purpose: the later inbox needs it, so the proof that nothing
  // gets marked read has to come from PEEK, not from a read-only EXAMINE.
  let lock: Awaited<ReturnType<ImapFlow["getMailboxLock"]>>;
  try {
    run.check();
    lock = await client.getMailboxLock("INBOX");
  } catch (error) {
    const why = whyNot(run, error, input.credentials, client);
    for (const key of ["headerStats", "readStatus", "contactForm"]) missing[key] = why;
    return;
  }
  try {
    const exists = client.mailbox ? client.mailbox.exists : 0;
    if (!exists) {
      for (const key of ["headerStats", "readStatus", "contactForm"]) missing[key] = "the inbox is empty";
      return;
    }
    const range = `${Math.max(1, exists - SCAN_FOR_CONTACT_FORM + 1)}:*`;
    const expected = Math.min(exists, SCAN_FOR_CONTACT_FORM);
    const first = Math.max(1, exists - SCAN_FOR_CONTACT_FORM + 1);
    // Mail that arrives during the run has a higher number and belongs to it.
    const inRange = (row: FetchMessageObject) => row.seq >= first;

    let seenBefore: Map<number, boolean> | null = null;
    await measure(run, input, missing, "readStatus", async () => {
      const before = await fetchRows(client, range, { uid: true, flags: true }, expected, inRange);
      if (!before.length) return "the server returned no flags";
      seenBefore = new Map(before.map((m) => [m.uid, !!m.flags?.has("\\Seen")]));
      return "the run stopped before the flags were read again";
    }, client);

    await measure(run, input, missing, "headerStats", async () => {
      const statRange = `${Math.max(1, exists - input.count + 1)}:*`;
      const statFirst = Math.max(1, exists - input.count + 1);
      const sample = await fetchRows(client, statRange, { uid: true, headers: true, bodyStructure: true, size: true }, input.count, (row) => row.seq >= statFirst);
      if (!sample.length) return "the server returned no header rows";
      report.headerStats = computeHeaderStats(
        sample.map((m) => ({ headers: parseHeaderBlock(m.headers), structure: m.bodyStructure, size: m.size })),
      );
    }, client);

    await measure(run, input, missing, "contactForm", async () => {
      const scanned = await fetchRows(client, range, { uid: true, envelope: true, headers: true }, expected, inRange);
      if (!scanned.length) return "the server returned no header rows";
      const found = { scanned: scanned.length, candidates: [] as ContactFormCandidate[], unreadable: 0 };
      const candidates = pickContactFormCandidates(
        scanned.map((m) => ({
          uid: m.uid,
          fromAddress: m.envelope?.from?.[0]?.address ?? "",
          replyToAddress: m.envelope?.replyTo?.[0]?.address ?? "",
          messageId: m.envelope?.messageId ?? "",
          headerNames: parseHeaderBlock(m.headers).map((h) => h.name),
        })),
      );
      report.contactForm = found;
      for (const candidate of candidates) {
        run.check();
        try {
          const full = await client.fetchOne(String(candidate.uid), { bodyStructure: true, source: { maxLength: SOURCE_LIMIT_BYTES } }, { uid: true });
          if (full && full.source) found.candidates.push(await describeContactForm(candidate, full.source, full.bodyStructure));
          else found.unreadable += 1;
        } catch {
          found.unreadable += 1;
        }
      }
      if (scanned.length < expected && !candidates.length) return `only ${scanned.length} of ${expected} header rows arrived`;
    }, client);

    const before = seenBefore as Map<number, boolean> | null;
    if (before) {
      await measure(run, input, missing, "readStatus", async () => {
        const after = await fetchRows(client, [...before.keys()].join(","), { uid: true, flags: true }, before.size, (row) => before.has(row.uid), { uid: true });
        let checked = 0;
        let changed = 0;
        for (const m of after) {
          if (!m.flags) continue;
          checked += 1;
          if (before.get(m.uid) !== m.flags.has("\\Seen")) changed += 1;
        }
        if (!changed && checked < before.size) return `only ${checked} of ${before.size} messages could be re-checked`;
        report.seenFlags = { checked, changed };
      }, client);
    }
  } finally {
    lock.release();
  }
}

const IMAP_NOT_OK: Record<string, string> = {
  authFailed: "the IMAP login with the same password was rejected",
  authBraked: "the IMAP login was not attempted (too many failed logins), so SMTP was not tried either",
  busyBackoff: "the IMAP login was not attempted (server busy a moment ago), so SMTP was not tried either",
};

const MAILBOX_SECTIONS = ["folders", "inbox", "headerStats", "readStatus", "contactForm"];

async function runCheck(run: Run, input: ProbeInput, report: CheckReport, deps: MailboxProbeDeps) {
  report.notMeasured = Object.fromEntries(
    MAILBOX_SECTIONS.map((k) => [k, "the run stopped before this was measured"]),
  );
  const [imap, smtp] = await Promise.all([
    endpointFor("imap", report.imap, deps),
    endpointFor("smtp", report.smtp, deps),
  ]);
  for (const [endpoint, protocol] of [[imap, report.imap], [smtp, report.smtp]] as const) {
    if (!endpoint) continue;
    try {
      await preflight(run, endpoint, protocol, deps);
    } catch (error) {
      protocol.error = probeError(error, input.credentials);
    }
  }

  let client: ImapFlow | null = null;
  // Set when the password must not be sent a second time.
  let skipSmtp: string | null = null;
  if (imap && !report.imap.error) {
    try {
      client = await loginImap(run, imap, input, report.imap, deps);
    } catch (error) {
      const mail = classifyMailError(error, input.credentials);
      report.imap.error = probeError(mail, input.credentials);
      skipSmtp =
        IMAP_NOT_OK[mail.code] ??
        (mail.credentialsSent ? "the IMAP login did not succeed after the password was sent" : null);
    }
  }
  if (!client) for (const key of MAILBOX_SECTIONS) report.notMeasured[key] = "no mailbox connection";
  try {
    if (smtp && !report.smtp.error) {
      if (skipSmtp) {
        report.smtpLoginSkipped = skipSmtp;
      } else {
        const started = Date.now();
        try {
          run.check();
          await (deps.withSmtp ?? realWithSmtp)(smtp, input.credentials, (t) => t.verify(), { scope: input.scope, onOpen: run.register });
          report.smtp.loginOk = true;
          report.smtp.loginMs = Date.now() - started;
        } catch (error) {
          report.smtp.error = probeError(error, input.credentials);
        }
      }
    }
    if (client) {
      const connected = client;
      const missing = report.notMeasured;
      await measure(run, input, missing, "folders", async () => {
        const folders = await readFolders(connected);
        if (!folders.count) return "the server listed no folders";
        report.folders = {
          ...folders,
          special: folders.special.map((f) => ({ ...f, path: maskFolderPath(f.path, folders.delimiter) })),
        };
      }, connected);
      await analyseInbox(run, connected, input, report);
    }
  } finally {
    if (client) await closeImap(client);
  }
}

// ── step: send test ─────────────────────────────────────────────────────────

export function buildProbeMessage(from: string, nonce: string, messageId: string, date: Date): { subject: string; raw: Buffer } {
  // The nonce stays plain ASCII outside the encoded word: not every server
  // decodes RFC 2047 when it searches.
  const plain = `[ContentPilot probe] ${nonce}`;
  const umlauts = "Umlaute äöü ÄÖÜ ß";
  const subject = `${plain} ${umlauts}`;
  const boundary = `cp-${nonce}`;
  const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");
  const lines = [
    `From: ${from}`,
    // Always the mailbox itself (see parseProbeInput); there is no recipient parameter.
    `To: ${from}`,
    `Subject: ${plain} =?UTF-8?B?${Buffer.from(umlauts, "utf8").toString("base64")}?=`,
    `Message-ID: ${messageId}`,
    `Date: ${date.toUTCString().replace("GMT", "+0000")}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    b64("ContentPilot mailbox probe. Umlaute: äöü ÄÖÜ ß é è à. You can delete this mail."),
    `--${boundary}`,
    "Content-Type: text/html; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    b64("<p>ContentPilot mailbox probe. Umlaute: <b>äöü ÄÖÜ ß é è à</b>. You can delete this mail.</p>"),
    `--${boundary}--`,
    "",
  ];
  return { subject, raw: Buffer.from(lines.join("\r\n"), "utf8") };
}

const sleepFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface Found {
  uid: number | null;
  byId: boolean;
  bySubject: boolean;
}

/**
 * Looks for the test mail by Message-ID header AND by the nonce in the subject.
 * A hit from either counts. "Not there" counts only when BOTH searches were
 * answered: a refused SEARCH comes back as `false`, not as an empty list.
 */
async function findProbe(client: ImapFlow, path: string, nonce: string, messageId: string): Promise<Found> {
  const lock = await client.getMailboxLock(path);
  try {
    const once = async () => {
      await client.noop();
      const byId = await client.search({ header: { "message-id": messageId } }, { uid: true });
      const bySubject = await client.search({ subject: nonce }, { uid: true });
      const hits = [...(Array.isArray(byId) ? byId : []), ...(Array.isArray(bySubject) ? bySubject : [])];
      if (!hits.length && (!Array.isArray(byId) || !Array.isArray(bySubject))) {
        throw new MailError("protocolError", "the server refused the SEARCH");
      }
      return {
        uid: hits.length ? hits.reduce((a, b) => Math.max(a, b)) : null,
        byId: Array.isArray(byId) && byId.length > 0,
        bySubject: Array.isArray(bySubject) && bySubject.length > 0,
      };
    };
    const first = await once();
    // The mail can arrive between the two searches: ask again before reporting a difference.
    return first.byId === first.bySubject ? first : await once();
  } finally {
    lock.release();
  }
}

async function runSendTest(run: Run, input: ProbeInput, report: SendTestReport, deps: MailboxProbeDeps) {
  const sleep = deps.sleep ?? sleepFor;
  const now = deps.now ?? Date.now;
  const [imap, smtp] = await Promise.all([
    endpointFor("imap", report.imap, deps),
    endpointFor("smtp", report.smtp, deps),
  ]);
  if (!imap || !smtp) return;

  // IMAP first: a wrong password then costs one login, and nothing is sent that
  // we could not check.
  let client: ImapFlow;
  try {
    client = await loginImap(run, imap, input, report.imap, deps);
  } catch (error) {
    report.imap.error = probeError(error, input.credentials);
    return;
  }
  const missing: Record<string, string> = {};
  report.notMeasured = missing;
  const notes = new Set<string>();
  const find = async (path: string, nonce: string, messageId: string) => {
    const found = await findProbe(client, path, nonce, messageId);
    if (found.byId !== found.bySubject) {
      notes.add(
        `In ${maskFolderPath(path)} the two searches disagree: by Message-ID ${found.byId ? "found" : "not found"}, by subject ${found.bySubject ? "found" : "not found"}`,
      );
      report.searchNotes = [...notes];
    }
    return found.uid;
  };
  try {
    const folders = await readFolders(client);
    const pathOf = (role: string) => folders.special.find((f) => f.role === role)?.path;
    const sentPath = pathOf("Sent");

    const nonce = randomBytes(8).toString("hex");
    const messageId = `<cp-probe-${randomUUID()}@${domainOf(input.from)}>`;
    const { raw } = buildProbeMessage(input.from, nonce, messageId, new Date());

    const sendStarted = now();
    let started = false;
    try {
      run.check();
      await (deps.withSmtp ?? realWithSmtp)(
        smtp,
        input.credentials,
        (session) => {
          // From here on the message may leave, whatever happens to the answer.
          started = true;
          report.sent = "unknown";
          return session.sendMail({ envelope: { from: input.from, to: [input.from] }, raw });
        },
        { scope: input.scope, onOpen: run.register },
      );
      report.sent = true;
      report.sendMs = now() - sendStarted;
    } catch (error) {
      const mail = classifyMailError(error, input.credentials);
      report.smtp.error = probeError(mail, input.credentials);
      // Only an explicit refusal by the server proves that nothing was sent.
      if (!started || mail.nothingSent || (mail.responseCode !== null && mail.responseCode >= 400)) {
        report.sent = false;
        return;
      }
    }
    report.smtp.loginOk = started;
    const shown = (path: string) => maskFolderPath(path, folders.delimiter);

    const waitStarted = now();
    missing.arrival = "the run stopped while waiting for the mail";
    let found: { uid: number; path: string } | null = null;
    try {
      do {
        run.check();
        const uid = await find("INBOX", nonce, messageId);
        if (uid) found = { uid, path: "INBOX" };
        else await sleep(3000);
      } while (!found && now() - waitStarted < ARRIVAL_WAIT_MS);
      for (const role of found ? [] : ["Junk", "All"]) {
        const path = pathOf(role);
        if (!path) continue;
        run.check();
        const uid = await find(path, nonce, messageId);
        if (uid) {
          found = { uid, path };
          break;
        }
      }
      report.arrived = !!found;
      delete missing.arrival;
    } catch (error) {
      missing.arrival = whyNot(run, error, input.credentials);
    }

    if (found) {
      report.sent = true;
      report.arrivedAfterMs = now() - waitStarted;
      report.arrivedIn = shown(found.path);
      missing.messageId = missing.authResults = "the message was not read";
      try {
        run.check();
        const lock = await client.getMailboxLock(found.path);
        try {
          const message = await client.fetchOne(String(found.uid), { envelope: true, headers: true }, { uid: true });
          if (!message) {
            missing.messageId = missing.authResults = "the server returned no data for the message";
          } else {
            if (message.envelope?.messageId) {
              report.messageIdKept = message.envelope.messageId === messageId;
              delete missing.messageId;
            } else {
              missing.messageId = "the server returned no Message-ID";
            }
            if (message.headers) {
              const auth = parseHeaderBlock(message.headers)
                .filter((h) => h.name.toLowerCase() === "authentication-results")
                .map((h) => h.value)
                .join(" ");
              const value = (key: string) => auth.match(new RegExp(`\\b${key}=([a-z]+)`, "i"))?.[1]?.toLowerCase() ?? null;
              report.authResults = { spf: value("spf"), dkim: value("dkim"), dmarc: value("dmarc") };
              delete missing.authResults;
            } else {
              missing.authResults = "the server returned no headers";
            }
          }
        } finally {
          lock.release();
        }
      } catch (error) {
        missing.messageId = missing.authResults = whyNot(run, error, input.credentials);
      }
    }

    if (!folders.count) {
      missing.sentCopy = "the server listed no folders";
      report.append = "notTried";
      return;
    }
    if (!sentPath) {
      report.hosterCopyInSent = null;
      report.append = "noSentFolder";
      return;
    }
    missing.sentCopy = "the run stopped before the Sent folder was searched";
    report.append = "notTried";
    let copy: number | null = null;
    try {
      // A provider's own copy can lag behind the delivery.
      for (let attempt = 0; attempt < 3 && !copy; attempt++) {
        if (attempt) await sleep(2000);
        run.check();
        copy = await find(sentPath, nonce, messageId);
      }
    } catch (error) {
      missing.sentCopy = whyNot(run, error, input.credentials);
      return;
    }
    if (copy) {
      report.sent = true;
      report.hosterCopyInSent = true;
      report.append = "notNeeded";
      delete missing.sentCopy;
      return;
    }
    if (report.sent !== true) {
      // Appending would put a copy of a maybe never sent mail into Sent.
      missing.sentCopy = "it is not known whether the mail was sent at all";
      return;
    }
    report.hosterCopyInSent = false;
    delete missing.sentCopy;
    try {
      run.check();
      const appended = await client.append(sentPath, raw, ["\\Seen"]);
      if (!appended) {
        report.append = "failed";
        return;
      }
    } catch (error) {
      report.append = "failed";
      report.appendError = probeError(error, input.credentials);
      return;
    }
    report.append = "appendedUnverified";
    try {
      report.append = (await find(sentPath, nonce, messageId)) ? "ok" : "appendedNotFound";
    } catch {
      // stays "appendedUnverified"
    }
  } catch (error) {
    report.errors.push(`The send test stopped: ${probeError(error, input.credentials).code}`);
  } finally {
    await closeImap(client);
  }
}

// ── entry point ─────────────────────────────────────────────────────────────

/** Belt and braces: nothing typed into the form may come back in an answer. */
function scrubSecrets<T>(value: T, secrets: string[]): T {
  if (typeof value === "string") {
    let out: string = value;
    for (const secret of secrets) if (secret.length >= 3) out = out.split(secret).join("[redacted]");
    return maskEmails(out) as T;
  }
  if (Array.isArray(value)) return value.map((v) => scrubSecrets(v, secrets)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubSecrets(v, secrets)])) as T;
  }
  return value;
}

/** `onSettled` fires when nothing of the run is still working (or after the backstop). */
export async function runMailboxProbe(
  input: ProbeInput,
  deps: MailboxProbeDeps = {},
  onSettled: () => void = () => {},
): Promise<{ report: MailboxProbeReport; verdict: string[]; markdown: string }> {
  const started = Date.now();
  const protocol = (host: string, port: number, name: MailProtocol): ProtocolReport => ({
    host: host.trim().slice(0, 260),
    port,
    security: mailPortSecurity(name, port),
  });
  const base = {
    nodeVersion: process.versions.node,
    durationMs: 0,
    imap: protocol(input.imapHost, input.imapPort, "imap"),
    smtp: protocol(input.smtpHost, input.smtpPort, "smtp"),
    errors: [] as string[],
  };
  const report: MailboxProbeReport =
    input.step === "check" ? { step: "check", ...base } : { step: "sendTest", sent: false, ...base };

  const run = new Run();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work =
    report.step === "check" ? runCheck(run, input, report, deps) : runSendTest(run, input, report, deps);
  let done = false;
  const ended = work.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  try {
    await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new MailError("connectTimeout")), deps.deadlineMs ?? PROBE_DEADLINE_MS);
      }),
    ]);
  } catch (error) {
    const code = classifyMailError(error).code;
    report.errors.push(
      code === "connectTimeout"
        ? "The run hit its overall time limit; the report is incomplete."
        : `The run stopped: ${code}`,
    );
  } finally {
    clearTimeout(timer);
    run.abort();
  }
  report.durationMs = Date.now() - started;

  // Without the local part: a mailbox "shop@…" must not blank every "shop".
  const secrets = [
    ...secretVariants(input.credentials).filter((v) => v !== input.credentials.user.split("@")[0]),
    input.from,
  ];
  // The host is echoed as typed on purpose; scrub everything else.
  const { imap, smtp, ...rest } = report;
  const safe = {
    ...scrubSecrets(rest, secrets),
    imap: { ...scrubSecrets(imap, secrets), host: imap.host },
    smtp: { ...scrubSecrets(smtp, secrets), host: smtp.host },
  } as MailboxProbeReport;
  const verdict = computeMailboxVerdict(safe);
  // The abandoned work ends on its closed sockets.
  if (done) onSettled();
  else {
    let backstop: ReturnType<typeof setTimeout>;
    void Promise.race([
      ended,
      new Promise<void>((resolve) => {
        backstop = setTimeout(resolve, SETTLE_BACKSTOP_MS);
        backstop.unref?.();
      }),
    ]).then(() => {
      clearTimeout(backstop);
      onSettled();
    });
  }
  return { report: safe, verdict, markdown: toMailboxMarkdown(safe, [input.credentials.user, input.from].filter((a) => a.includes("@")).map(domainOf)) };
}

let running = false;

export async function runMailboxProbeRoute(
  { session, formData }: { admin?: unknown; session: { shop: string }; formData: FormData },
  deps: MailboxProbeDeps = {},
) {
  if (process.env.APP_ENV !== "development") {
    return json({ error: "Not available." }, { status: 403 });
  }
  const input = parseProbeInput(formData, session.shop);
  if ("error" in input) return json({ error: input.error }, { status: 400 });
  if (running) return json({ error: "A mailbox probe is already running." }, { status: 409 });
  running = true;
  // Freed only when the run's work has really ended, not when the answer leaves.
  const free = () => {
    running = false;
  };
  try {
    logger.info("[MAILBOX-PROBE] run", { context: "MailboxProbe", shop: session.shop, step: input.step });
    return json(await runMailboxProbe(input, deps, free));
  } catch (error) {
    const code = classifyMailError(error).code;
    logger.warn("[MAILBOX-PROBE] failed", { context: "MailboxProbe", code });
    free();
    return json({ error: `The probe failed (${code}).` }, { status: 500 });
  }
}
