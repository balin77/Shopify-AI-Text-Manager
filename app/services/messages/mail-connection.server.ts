/**
 * The one place that opens a connection to a merchant's mailbox: imapflow for
 * IMAP, nodemailer for SMTP.
 *
 * Invariants (each one is deliberate, see the comments at its use):
 *  - connect to the address `resolvePublicMailHost` returned, verify the
 *    certificate against the HOST name;
 *  - TLS 1.2+, verification on, STARTTLS REQUIRED on 143/587, never plaintext;
 *  - no library logging (both libraries can log credentials and mail content);
 *  - rejected logins are counted against hard limits, other failures slow the
 *    next attempt down (`AuthBrake`);
 *  - a session has a hard total time limit, whatever the server keeps sending;
 *  - what a server can make this process buffer is bounded;
 *  - errors leave this module as a `MailError` with a code and a sanitized
 *    server response, never a library message.
 *
 * No imports from the Admin API, the database or AI.
 */
import { createHmac, randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { ImapFlow, type ImapFlowOptions } from "imapflow";
import SMTPConnection from "nodemailer/lib/smtp-connection";
import { mailPortSecurity, type MailProtocol } from "./mail-host.server";

export interface MailEndpoint {
  protocol: MailProtocol;
  /** The normalized name: used for SNI and certificate verification. */
  host: string;
  port: number;
  /** The checked address the socket really goes to. */
  address: string;
}

export interface MailCredentials {
  user: string;
  pass: string;
}

export interface MailTimeouts {
  connectionMs: number;
  greetingMs: number;
  socketMs: number;
  /** Hard limit for the whole session setup (SMTP: the whole operation). */
  totalMs?: number;
}

export const DEFAULT_MAIL_TIMEOUTS: MailTimeouts = { connectionMs: 15_000, greetingMs: 10_000, socketMs: 30_000 };

/**
 * The library timeouts above are idle timers: a server that keeps dripping
 * bytes never trips them. This is the limit that does.
 */
const MAX_TOTAL_MS = 40_000;
const totalMsOf = (t: MailTimeouts) => t.totalMs ?? Math.min(t.connectionMs + t.greetingMs + t.socketMs, MAX_TOTAL_MS);

/**
 * What one IMAP server may make us hold. imapflow's defaults are about 1 GB per
 * line or literal and 2 GB per response, and it switches on COMPRESS=DEFLATE by
 * itself, which lets a small stream expand without end. Our largest wanted
 * answer is a 256 KB message source.
 */
export const IMAP_BOUNDS = {
  maxLineLength: 1 << 20,
  maxLiteralSize: 32 << 20,
  maxResponseSize: 40 << 20,
  disableCompression: true,
} as const;
const SMTP_MAX_RESPONSE_BYTES = 256 * 1024;

/**
 * Everything one IMAP connection may receive. The bounds above are per line and
 * per response; a server can still send any number of responses (FETCH rows,
 * LIST lines), and each one is kept or parsed. A check of 200 header blocks and
 * three 256 KB sources stays far below this.
 * Memory is not bounded by the same figure: the measured peak RSS per
 * connection with hostile answers is up to about 720 MB (nested BODYSTRUCTURE,
 * endless SEARCH), so an inbox polling several mailboxes at once needs a much
 * smaller budget per poll.
 */
export const IMAP_BYTE_BUDGET = 64 << 20;
const BUDGET_CHECK_MS = 50;

const overBudget = new WeakSet<object>();
/** The connection was closed because the server sent more than the budget. */
export const overByteBudget = (client: object) => overBudget.has(client);

/**
 * What we call ourselves in EHLO. nodemailer's default is the machine's
 * hostname, which on a container host names our infrastructure; this address
 * literal is its own fallback for a machine without a domain name.
 */
export const MAIL_EHLO_NAME = "[127.0.0.1]";

export type MailErrorCode =
  | "portNotAllowed"
  | "hostRefused"
  | "dnsFailed"
  | "connectTimeout"
  | "connectRefused"
  | "tlsFailed"
  | "starttlsMissing"
  | "authFailed"
  | "temporarilyUnavailable"
  | "authMethodUnsupported"
  | "authBraked"
  | "busyBackoff"
  | "tooMuchData"
  | "invalidAddress"
  | "protocolError";

/** Refusals that name what the merchant has to change at the provider. */
export type MailHint = "appPasswordRequired" | "basicAuthDisabled" | "webLoginRequired" | "imapDisabled";

export class MailError extends Error {
  hint: MailHint | null = null;
  /** The password had left this process when the error happened. */
  credentialsSent = false;
  /** SMTP reply code of an explicit refusal by the server. */
  responseCode: number | null = null;
  /** It is certain that no message data left this process. */
  nothingSent = false;

  constructor(
    readonly code: MailErrorCode,
    /** Sanitized server response, or null. Never a library message. */
    readonly detail: string | null = null,
    /** Node's certificate / TLS error code. */
    readonly tlsCode: string | null = null,
  ) {
    super(code);
    this.name = "MailError";
  }
}

/** Server text is cut to this length BEFORE any pattern is run over it. */
const MAX_SERVER_TEXT = 1000;

/** The values that must not come back: as typed and as SASL encodes them. */
export function secretVariants(credentials?: Partial<MailCredentials>): string[] {
  const user = credentials?.user ?? "";
  const pass = credentials?.pass ?? "";
  const out = [pass, user, user.split("@")[0]].filter((s) => s.length >= 3);
  const encoded = [pass, user, user.split("@")[0]];
  if (pass.length >= 3 && encodeURIComponent(pass) !== pass) out.push(encodeURIComponent(pass));
  if (user && pass) encoded.push(`\u0000${user}\u0000${pass}`, `${user}\u0000${user}\u0000${pass}`);
  for (const value of encoded) {
    if (!value) continue;
    const base64 = Buffer.from(value, "utf8").toString("base64");
    out.push(base64, base64.replace(/=+$/, ""));
  }
  // Longest first, so a short secret does not cut a longer one in two.
  return [...new Set(out)].filter(Boolean).sort((a, b) => b.length - a.length);
}

/**
 * Replaces every token holding an "@". One pass over non-overlapping tokens:
 * the obvious `\S+@\S+` pattern is quadratic on a long run without an "@".
 */
export function maskEmails(text: string): string {
  return text.replace(/[^\s<>()[\]"',;]+/g, (token) => {
    const at = token.indexOf("@");
    return at > 0 && at < token.length - 1 ? "[email]" : token;
  });
}

/**
 * A server's refusal text can quote the login name, an address, our IP or the
 * command it rejected (with the credential). All of that is cut before the text
 * can reach a screen or a report.
 */
export function redactServerText(text: unknown, credentials?: Partial<MailCredentials>): string | null {
  if (typeof text !== "string" || !text) return null;
  let out = text.slice(0, MAX_SERVER_TEXT);
  out = out.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ");
  if (text.length > MAX_SERVER_TEXT) {
    // The cut may have split a secret, so the last word goes as a whole.
    const space = out.lastIndexOf(" ");
    out = space > 0 ? out.slice(0, space) : "[data]";
  }
  for (const secret of secretVariants(credentials)) {
    out = out.replace(new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "[redacted]");
  }
  out = maskEmails(
    out
      // Only ECHOED COMMANDS: "Login failed: Application-specific password
      // required" is the answer itself and has to stay readable.
      .replace(/\b(AUTH(?:ENTICATE)? +(?:PLAIN|LOGIN|XOAUTH2|CRAM-MD5))\b.*$/i, "$1 [redacted]")
      .replace(/\b(LOGIN) +(?=["{]|\[redacted\]|[^ @:]{1,320}@)\S.*$/i, "$1 [redacted]")
      .replace(/\b(PASS) +\S.*$/, "$1 [redacted]"),
  )
    .replace(/\b\d{1,3}(\.\d{1,3}){3}\b/g, "[ip]")
    // IPv6, also shortened with "::", and reverse names that spell an address
    // with dashes. Token by token, so nothing backtracks.
    .replace(/[A-Za-z0-9._:-]+/g, (word) => {
      const colons = word.split(":").length - 1;
      if (colons >= 2 && /^[0-9a-f:.]+$/i.test(word) && (word.includes("::") || colons >= 4 || /[a-f]/i.test(word))) return "[ip]";
      return /(?:\d{1,3}-){3}\d{1,3}/.test(word) ? "[host]" : word;
    })
    // Long base64-looking runs: SASL payloads echoed back. A link is left whole,
    // its path looks the same and says what to do.
    .replace(/[^ ]+/g, (word) => (word.includes("://") ? word : word.replace(/[A-Za-z0-9+/]{24,}={0,2}/g, "[data]")))
    .trim();
  return out.slice(0, 200) || null;
}

const HINTS: [MailHint, RegExp][] = [
  ["appPasswordRequired", /application[- ]specific password|app[- ]specific password|app password required|InvalidSecondFactor/i],
  ["basicAuthDisabled", /basic auth(?:entication)? is disabled|SmtpClientAuthentication is disabled|\b5\.7\.139\b/i],
  ["webLoginRequired", /web ?login required|WEBALERT|log ?in (?:via|with) your web ?browser/i],
  ["imapDisabled", /IMAP (?:access )?(?:is )?(?:disabled|not enabled)|not enabled for IMAP|enable IMAP/i],
];

// EPROTO exactly: nodemailer's own "EPROTOCOL" is not a TLS error.
const TLS_CODE = /^(ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_|ERR_OSSL_)|^EPROTO$/;
const CERT_TEXT = /certificate|self[- ]signed|altnames|SSL routines|wrong version number/i;
const TEMPORARY_CODES = ["UNAVAILABLE", "LIMIT", "INUSE", "SERVERBUG", "SERVERDOWN"];
const TEMPORARY_TEXT = /too many (?:simultaneous |concurrent )?(?:connections|login)|temporar|try again later/i;

/** Maps whatever a library threw to a code. The library's own message is never kept. */
export function classifyMailError(error: unknown, credentials?: Partial<MailCredentials>): MailError {
  if (error instanceof MailError) return error;
  const e = (error ?? {}) as Record<string, unknown>;
  const code = typeof e.code === "string" ? e.code : "";
  const message = typeof e.message === "string" ? e.message.slice(0, 2 * MAX_SERVER_TEXT) : "";
  const cause = (e.cause ?? {}) as Record<string, unknown>;
  const causeCode = typeof cause.code === "string" ? cause.code : "";
  const responseCode = typeof e.responseCode === "number" ? e.responseCode : null;
  const rawValue = e.responseText ?? e.response ?? e.reason;
  const raw = typeof rawValue === "string" ? rawValue.slice(0, MAX_SERVER_TEXT) : "";
  const detail = redactServerText(rawValue, credentials);
  const hint = HINTS.find(([, pattern]) => pattern.test(raw))?.[0] ?? null;
  const make = (c: MailErrorCode, tlsCode: string | null = null) => {
    const out = new MailError(c, detail, tlsCode);
    out.hint = hint;
    out.responseCode = responseCode;
    return out;
  };
  const transientReply = responseCode !== null && responseCode >= 400 && responseCode < 500;

  if (e.authenticationFailed === true || code === "EAUTH") {
    // 500/502/503/504: the server does not know the command or mechanism.
    if (responseCode !== null && responseCode >= 500 && responseCode <= 504) return make("authMethodUnsupported");
    if (/unsupported authentication|login is disabled|unknown authentication/i.test(message)) return make("authMethodUnsupported");
    if (hint) return make("authFailed");
    const serverCode = typeof e.serverResponseCode === "string" ? e.serverResponseCode.toUpperCase() : "";
    // "Not now" is not "wrong password".
    if (transientReply || TEMPORARY_CODES.includes(serverCode) || e.responseStatus === "BAD" || TEMPORARY_TEXT.test(raw)) {
      return make("temporarilyUnavailable");
    }
    return make("authFailed");
  }
  if (/does not support STARTTLS|STARTTLS is not possible|transport can not start TLS/i.test(message) || e.command === "STARTTLS") {
    return make("starttlsMissing");
  }
  // nodemailer replaces the socket's code with ESOCKET and keeps it here.
  const originalCode = typeof e.originalCode === "string" ? e.originalCode : "";
  const tlsCode = [originalCode, code, causeCode].find((c) => TLS_CODE.test(c));
  if (tlsCode) return make("tlsFailed", tlsCode);
  if (transientReply || TEMPORARY_TEXT.test(raw)) return make("temporarilyUnavailable");
  if (CERT_TEXT.test(message)) return make("tlsFailed", code || null);
  if (/unsupported authentication/i.test(message)) return make("authMethodUnsupported");
  if (e.tlsFailed === true || code === "ETLS") return make("tlsFailed", code || null);
  if (["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ECONNRESET"].some((c) => c === code || c === causeCode || message.includes(c))) {
    return make("connectRefused");
  }
  if (/TIMEOUT|ETIMEDOUT/i.test(code) || /timeout|timed out/i.test(message)) return make("connectTimeout");
  if (code === "NoConnection" || /connection closed|closed unexpectedly/i.test(message)) return make("connectRefused");
  if (code === "EDNS" || code === "ENOTFOUND") return make("dnsFailed");
  return make("protocolError");
}

/**
 * All shops share our static IPs, so a hoster that bans them for one shop's
 * mistake bans every shop at that hoster. A login is described by
 * (scope, protocol, host, user); the scope is the shop, so that one shop's
 * mistakes, or what it types about somebody else's address, never count against
 * another shop's mailbox. Per hour:
 *  - per login: the same rejected password at most twice, three rejections in
 *    all (a corrected password gets one more try);
 *  - per scope and host: ten rejected or still running logins, so invented user
 *    names do not get around the line above, even in parallel, and twenty
 *    unsuccessful logins of any kind (some hosters just hang up on a wrong
 *    password);
 *  - per host over all scopes: thirty different logins (scope and user) with a
 *    rejection, so that a few merchants mistyping several times do not block
 *    everybody at a large hoster. This protects the shared IPs. One shop stops
 *    at ten, so it cannot reach it alone; it takes several hostile shops, and
 *    the damage is then limited to NEW passwords at that host for up to an hour:
 *    a password that has already worked here is never held back by the two
 *    host wide limits.
 * "Host" means the name AND the address connected to: each is counted, and
 * either one over its cap refuses, so many names for one server do not add up.
 * A failure that is not a rejection (server busy, connection lost) only delays
 * the next attempt of that login: one minute, doubling up to fifteen.
 *
 * In-process only; a restart forgets everything.
 */
export const AUTH_LIMITS = {
  samePasswordRejections: 2,
  perMailbox: 3,
  perScopeHost: 10,
  perScopeHostUnsuccessful: 20,
  perHost: 30,
  backoffMs: 60_000,
  maxBackoffMs: 15 * 60_000,
  windowMs: 60 * 60 * 1000,
  maxEntries: 5000,
} as const;

export interface LoginIdentity {
  /** Who asks, i.e. the shop domain. */
  scope: string;
  protocol: MailProtocol;
  host: string;
  /** The IP address connected to. */
  address?: string;
}

interface Attempt {
  at: number;
  /** HMAC under a per-process salt; the password itself is never kept. */
  password: string;
  /** Scope and user, hashed: what the host wide cap counts. */
  login: string;
  state: "pending" | "rejected" | "failed" | "void";
}

interface LoginState {
  attempts: Attempt[];
  failures: number;
  retryAt: number;
}

export interface AuthTicket {
  /** The server refused this password. */
  rejected(): void;
  /** The password went out and the login did not succeed for another reason. */
  failed(): void;
  /** The password never left this process: nothing to count. */
  release(): void;
  /** The server accepted the password. */
  succeeded(): void;
}

export type Reservation = { ticket: AuthTicket } | { ticket: null; code: "authBraked" | "busyBackoff"; retryMinutes: number };

/** A map that forgets the entry touched longest ago once it is full. */
function touch<V>(map: Map<string, V>, key: string, create: () => V): V {
  const value = map.get(key) ?? create();
  map.delete(key);
  map.set(key, value);
  if (map.size > AUTH_LIMITS.maxEntries) map.delete(map.keys().next().value as string);
  return value;
}

export class AuthBrake {
  private readonly salt = randomBytes(32);
  private readonly logins = new Map<string, LoginState>();
  private readonly scopes = new Map<string, Attempt[]>();
  private readonly hosts = new Map<string, Attempt[]>();
  /** Credentials a server has accepted, hashed. */
  private readonly proven = new Map<string, true>();

  constructor(private readonly now: () => number = Date.now) {}

  private digest(value: string): string {
    return createHmac("sha256", this.salt).update(value).digest("hex");
  }

  get size(): number {
    return this.logins.size;
  }

  /** Drops what is older than the window, in place (the lists stay shared). */
  private recent(list: Attempt[] | undefined): Attempt[] {
    if (!list) return [];
    const oldest = this.now() - AUTH_LIMITS.windowMs;
    let kept = 0;
    for (const attempt of list) if (attempt.at > oldest && attempt.state !== "void") list[kept++] = attempt;
    list.length = kept;
    return list;
  }

  /**
   * Takes the slot BEFORE anything is connected, so parallel logins cannot all
   * pass the check. Settle the ticket exactly once.
   */
  reserve(who: LoginIdentity, credentials: MailCredentials): Reservation {
    if (!who.scope) throw new Error("AuthBrake needs a scope");
    const host = who.host.toLowerCase();
    const user = credentials.user.toLowerCase();
    const password = this.digest(credentials.pass);
    const loginKey = this.digest(JSON.stringify([who.scope, who.protocol, host, user]));
    const hostKeys = who.address ? [host, `ip:${who.address}`] : [host];
    const scopeKeys = hostKeys.map((key) => `${who.scope}|${key}`);
    const login = this.digest(JSON.stringify([who.scope, user]));
    const provenKey = this.digest(JSON.stringify([who.protocol, host, user, credentials.pass]));
    const isProven = this.proven.has(provenKey);
    const refuse = (code: "authBraked" | "busyBackoff", ms: number): Reservation => ({
      ticket: null,
      code,
      retryMinutes: Math.max(1, Math.ceil(ms / 60_000)),
    });

    const state = this.logins.get(loginKey);
    const own = this.recent(state?.attempts);
    if (state && state.retryAt > this.now()) return refuse("busyBackoff", state.retryAt - this.now());
    const rejected = own.filter((a) => a.state === "rejected");
    // Parallel logins with a password that has never worked count as if they
    // were going to be rejected; with a proven one they do not.
    const open = isProven ? [] : own.filter((a) => a.state === "pending");
    const same = (list: Attempt[]) => list.filter((a) => a.password === password).length;
    // What has really been rejected refuses for the hour; a refusal that only
    // the running logins cause is over as soon as they are.
    if (rejected.length >= AUTH_LIMITS.perMailbox || same(rejected) >= AUTH_LIMITS.samePasswordRejections) {
      return refuse("authBraked", AUTH_LIMITS.windowMs);
    }
    let busy =
      rejected.length + open.length >= AUTH_LIMITS.perMailbox ||
      same(rejected) + same(open) >= AUTH_LIMITS.samePasswordRejections ||
      open.length >= AUTH_LIMITS.samePasswordRejections;
    if (!isProven) {
      for (const [index, hostKey] of hostKeys.entries()) {
        const scope = this.recent(this.scopes.get(scopeKeys[index]));
        const settledOnes = scope.filter((a) => a.state !== "pending");
        const rejectedHere = settledOnes.filter((a) => a.state === "rejected").length;
        const rejectedLogins = new Set(this.recent(this.hosts.get(hostKey)).filter((a) => a.state === "rejected").map((a) => a.login));
        if (
          rejectedHere >= AUTH_LIMITS.perScopeHost ||
          settledOnes.length >= AUTH_LIMITS.perScopeHostUnsuccessful ||
          rejectedLogins.size >= AUTH_LIMITS.perHost
        ) {
          return refuse("authBraked", AUTH_LIMITS.windowMs);
        }
        busy ||= rejectedHere + scope.length - settledOnes.length >= AUTH_LIMITS.perScopeHost;
      }
    }
    if (busy) return refuse("busyBackoff", 60_000);

    const entry = touch(this.logins, loginKey, () => ({ attempts: [], failures: 0, retryAt: 0 }));
    const attempt: Attempt = { at: this.now(), password, login, state: "pending" };
    entry.attempts.push(attempt);
    const countForScope = () => {
      for (const key of scopeKeys) touch(this.scopes, key, (): Attempt[] => []).push(attempt);
    };
    // Counted from the start, so that parallel logins see each other.
    if (!isProven) countForScope();
    const forget = () => {
      for (const key of scopeKeys) if (!this.recent(this.scopes.get(key)).length) this.scopes.delete(key);
    };
    let settled = false;
    const settle = (action: () => void) => () => {
      if (settled) return;
      settled = true;
      action();
    };
    const count = () => {
      if (isProven) countForScope();
      if (attempt.state !== "rejected") return;
      for (const key of hostKeys) touch(this.hosts, key, (): Attempt[] => []).push(attempt);
    };
    return {
      ticket: {
        rejected: settle(() => {
          attempt.state = "rejected";
          entry.failures = 0;
          // It worked once, it does not now: the password was changed.
          this.proven.delete(provenKey);
          count();
        }),
        failed: settle(() => {
          attempt.state = "failed";
          entry.failures += 1;
          entry.retryAt = this.now() + Math.min(AUTH_LIMITS.backoffMs * 2 ** (entry.failures - 1), AUTH_LIMITS.maxBackoffMs);
          count();
        }),
        release: settle(() => {
          attempt.state = "void";
          forget();
          if (!this.recent(entry.attempts).length && entry.retryAt <= this.now()) this.logins.delete(loginKey);
        }),
        succeeded: settle(() => {
          attempt.state = "void";
          // Only rejections of THIS password are taken back.
          for (const other of entry.attempts) if (other.password === password) other.state = "void";
          entry.failures = 0;
          entry.retryAt = 0;
          touch(this.proven, provenKey, () => true as const);
          forget();
          if (!this.recent(entry.attempts).length) this.logins.delete(loginKey);
        }),
      },
    };
  }
}

export const sharedAuthBrake = new AuthBrake();

function take(brake: AuthBrake | undefined, who: LoginIdentity, credentials: MailCredentials): AuthTicket {
  const reservation = (brake ?? sharedAuthBrake).reserve(who, credentials);
  if (reservation.ticket) return reservation.ticket;
  throw new MailError(
    reservation.code,
    reservation.code === "busyBackoff" ? `try again in ${reservation.retryMinutes} min` : null,
  );
}

function securityOf(endpoint: MailEndpoint) {
  const security = mailPortSecurity(endpoint.protocol, endpoint.port);
  if (!security) throw new MailError("portNotAllowed");
  return security;
}

function tlsOptions(host: string) {
  // rejectUnauthorized is spelled out so NODE_TLS_REJECT_UNAUTHORIZED=0 in the
  // environment cannot switch verification off.
  return { servername: host, minVersion: "TLSv1.2" as const, rejectUnauthorized: true };
}

export function buildImapOptions(
  endpoint: MailEndpoint,
  credentials: MailCredentials,
  timeouts: MailTimeouts = DEFAULT_MAIL_TIMEOUTS,
): ImapFlowOptions {
  const security = securityOf(endpoint);
  return {
    host: endpoint.address,
    servername: endpoint.host,
    port: endpoint.port,
    secure: security === "implicit",
    // `true` makes imapflow refuse a server without STARTTLS BEFORE it logs in.
    // Left unset it would carry on in plaintext.
    ...(security === "starttls" ? { doSTARTTLS: true } : {}),
    tls: tlsOptions(endpoint.host),
    auth: { user: credentials.user, pass: credentials.pass },
    logger: false,
    ...IMAP_BOUNDS,
    // Sent in the IMAP ID command. Naming `os` ourselves also stops imapflow
    // from adding the container's kernel version.
    clientInfo: { name: "ContentPilot", os: "server" },
    // We never wait for new mail on these connections.
    disableAutoIdle: true,
    connectionTimeout: timeouts.connectionMs,
    greetingTimeout: timeouts.greetingMs,
    socketTimeout: timeouts.socketMs,
  };
}

export function buildSmtpOptions(
  endpoint: MailEndpoint,
  credentials: MailCredentials,
  timeouts: MailTimeouts = DEFAULT_MAIL_TIMEOUTS,
): SMTPConnection.Options {
  const security = securityOf(endpoint);
  return {
    host: endpoint.address,
    port: endpoint.port,
    secure: security === "implicit",
    // requireTLS sends STARTTLS even when it is not advertised and fails the
    // connection if that is refused, before any AUTH.
    requireTLS: security === "starttls",
    tls: tlsOptions(endpoint.host),
    servername: endpoint.host,
    name: MAIL_EHLO_NAME,
    logger: false,
    debug: false,
    maxResponseSize: SMTP_MAX_RESPONSE_BYTES,
    // close() destroys the socket at once instead of waiting for the peer.
    socketCloseTimeout: 0,
    connectionTimeout: timeouts.connectionMs,
    greetingTimeout: timeouts.greetingMs,
    socketTimeout: timeouts.socketMs,
    dnsTimeout: timeouts.connectionMs,
  };
}

export interface MailSessionOptions {
  /** Who asks (the shop domain); the brake counts per scope. */
  scope: string;
  brake?: AuthBrake;
  timeouts?: MailTimeouts;
}

/** Rejects after `ms` and calls `onTimeout`, whatever the promise does later. */
async function withDeadline<T>(promise: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  promise.catch(() => {});
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout();
          reject(new MailError("connectTimeout"));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function settleFailure(ticket: AuthTicket, sent: boolean, error: MailError): MailError {
  error.credentialsSent = sent;
  if (!sent) ticket.release();
  else if (error.code === "authFailed") ticket.rejected();
  else ticket.failed();
  return error;
}

/**
 * A connected, logged-in IMAP client. Exactly one login attempt: imapflow picks
 * one mechanism and does not try another after a rejection. The caller closes
 * it (`logout()`, `close()` as the fallback).
 *
 * `onPreauth`: the server greeted us as already logged in, so the password was
 * never sent and nothing is known about it.
 */
export async function connectImap(
  endpoint: MailEndpoint,
  credentials: MailCredentials,
  options: MailSessionOptions & { onClient?: (client: ImapFlow) => void; onPreauth?: () => void; byteBudget?: number },
): Promise<ImapFlow> {
  const imapOptions = buildImapOptions(endpoint, credentials, options.timeouts);
  const ticket = take(options.brake, { scope: options.scope, protocol: "imap", host: endpoint.host, address: endpoint.address }, credentials);
  let client: ImapFlow | undefined;
  let sent = false;
  try {
    const opened = new ImapFlow(imapOptions);
    client = opened;
    // imapflow emits 'error' besides rejecting; unhandled it would kill the process.
    opened.on("error", () => {});
    const budget = options.byteBudget ?? IMAP_BYTE_BUDGET;
    const watch = setInterval(() => {
      if ((opened.stats?.().received ?? 0) <= budget) return;
      overBudget.add(opened);
      clearInterval(watch);
      opened.close();
    }, BUDGET_CHECK_MS);
    watch.unref?.();
    opened.on("close", () => clearInterval(watch));
    // To know whether the password went out: imapflow has no public signal for
    // it. Without the method, every failure counts (the safe direction).
    const internal = opened as unknown as { authenticate?: () => Promise<unknown>; state?: unknown; states?: { NOT_AUTHENTICATED?: unknown } };
    const authenticate = internal.authenticate?.bind(opened);
    sent = !authenticate;
    if (authenticate) {
      internal.authenticate = () => {
        if (internal.state === internal.states?.NOT_AUTHENTICATED) sent = true;
        return authenticate();
      };
    }
    options.onClient?.(opened);
    await withDeadline(opened.connect(), totalMsOf(options.timeouts ?? DEFAULT_MAIL_TIMEOUTS), () => opened.close());
  } catch (error) {
    client?.close();
    // A server's goodbye ("too many connections") says more than the lost socket.
    const bye = (client as unknown as { byeReason?: unknown } | undefined)?.byeReason;
    const source =
      typeof bye === "string" && bye !== "Server closed connection" && !(error as { responseText?: unknown })?.responseText
        ? Object.assign(Object(error), { reason: bye })
        : error;
    const failure = client && overByteBudget(client) ? new MailError("tooMuchData") : classifyMailError(source, credentials);
    throw settleFailure(ticket, sent, failure);
  }
  if (sent) ticket.succeeded();
  else {
    ticket.release();
    options.onPreauth?.();
  }
  return client;
}

/** One plain address: nothing that could add a recipient or an ESMTP parameter. */
export const SINGLE_ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

function checkedEnvelope(envelope: { from: string; to: string[] }) {
  const plain = (a: unknown): a is string => typeof a === "string" && a.length <= 320 && SINGLE_ADDRESS.test(a);
  const to = Array.isArray(envelope.to) ? envelope.to : [];
  if (!plain(envelope.from) || !to.length || !to.every(plain)) {
    const error = new MailError("invalidAddress");
    error.nothingSent = true;
    throw error;
  }
  return { from: envelope.from, to: [...to] };
}

/** A logged-in SMTP session. */
export interface SmtpSession {
  /** Login already happened; resolves when the session is usable. */
  verify(): Promise<true>;
  sendMail(message: { envelope: { from: string; to: string[] }; raw: Buffer }): Promise<unknown>;
}

/**
 * Logs in once, runs `run` and closes. Built on SMTPConnection and not on the
 * pooling transport: only here is there a handle that can cut the connection,
 * and a certain answer to "did the password go out".
 */
export async function withSmtp<T>(
  endpoint: MailEndpoint,
  credentials: MailCredentials,
  run: (session: SmtpSession) => Promise<T>,
  options: MailSessionOptions & { onOpen?: (close: () => void) => void },
): Promise<T> {
  const smtpOptions = buildSmtpOptions(endpoint, credentials, options.timeouts);
  const ticket = take(options.brake, { scope: options.scope, protocol: "smtp", host: endpoint.host, address: endpoint.address }, credentials);
  const connection = new SMTPConnection(smtpOptions);

  let fail!: (error: unknown) => void;
  const broken = new Promise<never>((_, reject) => {
    fail = reject;
  });
  broken.catch(() => {});
  connection.on("error", (error) => fail(error));
  // After close() the library calls no callback any more.
  connection.once("end", () => fail(new MailError("connectRefused")));
  const close = () => {
    fail(new MailError("connectTimeout"));
    connection.close();
  };
  const step = <R>(start: (done: (error?: unknown, value?: R) => void) => void) =>
    Promise.race([
      new Promise<R>((resolve, reject) => {
        start((error, value) => (error ? reject(error) : resolve(value as R)));
      }),
      broken,
    ]);

  const session: SmtpSession = {
    verify: async () => true,
    sendMail: async ({ envelope, raw }) => {
      const checked = checkedEnvelope(envelope);
      // The library reads the body only after the server has asked for it, so
      // an untouched stream proves that nothing was sent.
      const body = Readable.from([raw], { objectMode: false });
      const pipe = body.pipe.bind(body);
      mail = "offered";
      body.pipe = ((...args: Parameters<typeof pipe>) => {
        mail = "started";
        return pipe(...args);
      }) as typeof body.pipe;
      return step((done) => connection.send(checked, body, (error, info) => done(error, info)));
    },
  };
  let mail: "none" | "offered" | "started" = "none";

  let sent = false;
  const work = async () => {
    await step<void>((done) => connection.connect((error) => done(error)));
    sent = true;
    await step((done) => connection.login({ user: credentials.user, pass: credentials.pass }, (error) => done(error)));
    ticket.succeeded();
    const result = await run(session);
    connection.quit();
    return result;
  };
  try {
    options.onOpen?.(close);
    return await withDeadline(work(), totalMsOf(options.timeouts ?? DEFAULT_MAIL_TIMEOUTS), close);
  } catch (error) {
    // No-op on the ticket when the login had already succeeded.
    const failure = settleFailure(ticket, sent, classifyMailError(error, credentials));
    if ((mail as string) === "offered") failure.nothingSent = true;
    throw failure;
  } finally {
    connection.close();
  }
}
