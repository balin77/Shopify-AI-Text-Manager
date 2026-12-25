import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  runMailboxProbeRoute,
  runMailboxProbe,
  parseProbeInput,
  buildProbeMessage,
  computeHeaderStats,
  describeContactForm,
  htmlLangOf,
  fetchRows,
  type MailboxProbeDeps,
} from "../../app/services/messages/probes/mailbox-probe.server";
import { MailError } from "../../app/services/messages/mail-connection.server";
import { runMessagesProbeRoute } from "../../app/services/messages/probes/messages-probe.server";
import {
  computeMailboxVerdict,
  isKnownLabelLine,
  maskBody,
  maskText,
  toMailboxMarkdown,
  maskFolderPath,
  safeCharset,
  shopifyHeaderName,
  type MailboxProbeReport,
} from "../../app/services/messages/probes/mailbox-probe.shared";

// Invented guard strings: none of them may reach a report or the export.
const NAME = "Gertrude Zwingli";
const MAIL = "gertrude.zwingli@guard-mail.test";
const PHONE = "+41 79 555 44 33";
const ORDER = "#10457";
const PASSWORD = "GuardPassw0rd!";
const USER = "inbox@guard-shop.test";
const GUARDS = [NAME, "Gertrude", "Zwingli", MAIL, "guard-mail", PHONE, "555 44", "10457", PASSWORD, USER, "guard-shop"];

const source = Buffer.from(
  [
    "From: Guard Shop <mailer@shopify.com>",
    `Reply-To: ${NAME} <${MAIL}>`,
    `To: ${USER}`,
    `Subject: New customer message from ${NAME} ${ORDER}`,
    "Message-ID: <abc@shopify.com>",
    "X-Shopify-Shop-Id: 1",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Country Code:",
    "CH",
    "",
    "Name:",
    NAME,
    "",
    "Email:",
    MAIL,
    "",
    "Phone:",
    PHONE,
    "",
    "Body:",
    `Hallo ${NAME}:`,
    `Gertrude:`,
    `Wo ist meine Bestellung ${ORDER}?`,
    "",
  ].join("\r\n"),
);

function fakeClient(overrides: Record<string, unknown> = {}) {
  const message = {
    seq: 1,
    uid: 7,
    flags: new Set<string>(),
    headers: source.subarray(0, source.indexOf("\r\n\r\n")),
    envelope: {
      from: [{ address: "mailer@shopify.com" }],
      replyTo: [{ address: MAIL }],
      messageId: "<abc@shopify.com>",
    },
    bodyStructure: { type: "text/plain", parameters: { charset: "utf-8" } },
    size: source.length,
    source,
  };
  const client = {
    capabilities: new Map<string, unknown>([["IDLE", true], ["APPENDLIMIT", 100]]),
    mailbox: { exists: 1 },
    status: vi.fn(async () => ({ messages: 1, uidValidity: 5n, uidNext: 8, highestModseq: 9n })),
    list: vi.fn(async () => [
      { path: "INBOX", delimiter: ".", specialUse: "\\Inbox" },
      { path: "Sent", delimiter: ".", specialUse: "\\Sent", specialUseSource: "extension" },
      { path: `Ordner ${NAME}`, delimiter: "." },
    ]),
    getMailboxLock: vi.fn(async () => ({ release: vi.fn() })),
    fetchAll: vi.fn(async () => [message]),
    fetchOne: vi.fn(async () => message),
    noop: vi.fn(async () => {}),
    search: vi.fn(async () => [7]),
    append: vi.fn(async () => ({})),
    logout: vi.fn(async () => {}),
    close: vi.fn(),
    // Rows come one by one in the library; the tests describe them as a list.
    fetch: vi.fn(async function* (range: string, query: object, options?: { uid: boolean }): AsyncGenerator<unknown> {
      yield* await (client.fetchAll as unknown as (...a: unknown[]) => Promise<unknown[]>)(range, query, options);
    }),
    ...overrides,
  };
  return client;
}

function deps(client: ReturnType<typeof fakeClient>, extra: Partial<MailboxProbeDeps> = {}) {
  const sent: unknown[] = [];
  const transport = { verify: vi.fn(async () => true), sendMail: vi.fn(async (m: unknown) => { sent.push(m); return {}; }) };
  const value: MailboxProbeDeps = {
    resolveHost: async () => ({ ok: true, address: "8.8.8.8", addresses: ["8.8.8.8"] }),
    preflight: async () => ({
      tcpMs: 1, tlsMs: 2, tlsVersion: "TLSv1.3", cipher: "X",
      certificate: { issuer: "CA", validFrom: "a", validTo: "b" }, capabilities: ["IMAP4rev1"],
    }),
    connectImap: (async () => client) as never,
    withSmtp: (async (_e: unknown, _c: unknown, run: (t: typeof transport) => Promise<unknown>) => run(transport)) as never,
    sleep: async () => {},
    ...extra,
  };
  return { value, transport, sent };
}

function form(step: string, extra: Record<string, string> = {}) {
  const fd = new FormData();
  const fields = {
    step, imapHost: "imap.mail.hostpoint.ch", imapPort: "993", smtpHost: "mail.guard-shop.test", smtpPort: "465",
    user: USER, password: PASSWORD, ...extra,
  };
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
}

const input = (step: string, extra: Record<string, string> = {}) => {
  const parsed = parseProbeInput(form(step, extra), "s.myshopify.com");
  if ("error" in parsed) throw new Error(parsed.error);
  return parsed;
};

describe("masking", () => {
  it("masks letters and digits, keeps shape", () => {
    expect(maskText("Grüezi, Ab-12!")).toBe("Xxxxxx, Xx-99!");
    expect(maskText("a\u0308B")).toBe("xX");
  });

  it("keeps only label lines made of form words", () => {
    for (const label of ["Name:", "Email:", "Country Code:", "Telefonnummer:", "Nachricht:", "Adresse e-mail:"]) {
      expect(isKnownLabelLine(label)).toBe(true);
    }
    for (const line of ["Hallo Gertrude:", "Gertrude:", "Order 10457:", "name", "a@b.ch:"]) {
      expect(isKnownLabelLine(line)).toBe(false);
    }
    expect(maskBody("Name:\nGertrude")).toEqual(["Name:", "Xxxxxxxx"]);
    expect(maskBody("x\n".repeat(100))).toHaveLength(40);
  });
});

describe("check step", () => {
  it("describes the contact-form mail without leaking anything from it", async () => {
    const client = fakeClient();
    const { value } = deps(client);
    const result = await runMailboxProbe(input("check"), value);
    const all = JSON.stringify(result.report) + result.markdown + result.verdict.join("\n");
    for (const guard of GUARDS) {
      // The typed SMTP host is echoed to the owner, but never exported.
      if (guard === "guard-shop") {
        expect(result.markdown).not.toContain(guard);
        continue;
      }
      expect(all).not.toContain(guard);
    }
    if (result.report.step !== "check") throw new Error("step");
    const [candidate] = result.report.contactForm!.candidates;
    expect(candidate).toMatchObject({ fromDomain: "shopify.com", fromLocal: "mailer", replyToDiffersFromFrom: true });
    expect(candidate.body).toContain("Name:");
    expect(candidate.shopifyHeaderNames).toEqual(["X-Shopify-Shop-Id"]);
    expect(result.report.notMeasured).toEqual({});
    expect(result.report.folders).toMatchObject({ count: 3, special: [{ role: "Sent", identifiedBy: "SPECIAL-USE flag" }] });
    expect(result.report.seenFlags).toEqual({ checked: 1, changed: 0 });
    expect(client.getMailboxLock).toHaveBeenCalledWith("INBOX");
    expect(client.logout).toHaveBeenCalled();
    expect(result.markdown).toContain("imap.mail.hostpoint.ch");
    expect(result.markdown).toContain("(custom host, not exported)");
  });

  it("does not try SMTP after the IMAP login was rejected", async () => {
    const { value, transport } = deps(fakeClient(), {
      connectImap: (async () => {
        throw Object.assign(new Error("no"), { authenticationFailed: true, responseText: `bad ${USER} ${PASSWORD}` });
      }) as never,
    });
    const result = await runMailboxProbe(input("check"), value);
    expect(transport.verify).not.toHaveBeenCalled();
    expect(result.report.imap.error?.code).toBe("authFailed");
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
    expect(JSON.stringify(result)).not.toContain(USER);
  });

  it("sends no credentials when the preflight fails, and none to a refused host", async () => {
    const connectImap = vi.fn();
    const { value, transport } = deps(fakeClient(), {
      preflight: async () => { throw Object.assign(new Error("x"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" }); },
      connectImap: connectImap as never,
    });
    const result = await runMailboxProbe(input("check"), value);
    expect(result.report.imap.error).toMatchObject({ code: "tlsFailed", tlsCode: "ERR_TLS_CERT_ALTNAME_INVALID" });
    const refused = await runMailboxProbe(input("check", { imapHost: "localhost", smtpHost: "127.0.0.1" }), value);
    expect(refused.report.imap.error?.code).toBe("hostRefused");
    expect(refused.report.smtp.error?.code).toBe("hostRefused");
    expect(connectImap).not.toHaveBeenCalled();
    expect(transport.verify).not.toHaveBeenCalled();
  });

  it("ends at the overall deadline and closes what it opened", async () => {
    const client = fakeClient({ list: vi.fn(() => new Promise(() => {})) });
    const { value } = deps(client, {
      deadlineMs: 30,
      connectImap: (async (_e: unknown, _c: unknown, o: { onClient: (c: unknown) => void }) => {
        o.onClient(client);
        return client;
      }) as never,
    });
    const result = await runMailboxProbe(input("check"), value);
    expect(result.verdict.join(" ")).toContain("overall time limit");
    expect(client.close).toHaveBeenCalled();
  });
});

describe("send test", () => {
  it("sends to the mailbox itself only, whatever else the form says", async () => {
    const client = fakeClient();
    const { value, sent } = deps(client);
    const data = input("sendTest", {
      confirm: "true", from: USER, to: "victim@elsewhere.test", recipient: "victim@elsewhere.test",
    });
    const result = await runMailboxProbe(data, value);
    expect(sent).toHaveLength(1);
    const message = sent[0] as { envelope: unknown; raw: Buffer };
    expect(message.envelope).toEqual({ from: USER, to: [USER] });
    const raw = message.raw.toString();
    expect(raw).toContain(`To: ${USER}\r\n`);
    expect(raw).not.toContain("victim");
    expect(raw).not.toMatch(/^(Cc|Bcc):/im);
    expect(result.report).toMatchObject({ sent: true, arrived: true, arrivedIn: "INBOX", append: "notNeeded" });
    expect(client.append).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(USER);
  });

  it("appends to Sent only when the provider made no copy, and verifies it", async () => {
    let appended = false;
    const client = fakeClient({
      append: vi.fn(async () => { appended = true; return {}; }),
    });
    let path = "";
    client.getMailboxLock = vi.fn(async (...args: unknown[]) => {
      path = String(args[0]);
      return { release: vi.fn() };
    }) as never;
    client.search = vi.fn(async () => (path === "Sent" && !appended ? [] : [7])) as never;
    const { value } = deps(client);
    const result = await runMailboxProbe(input("sendTest", { confirm: "true", from: USER }), value);
    expect(client.append).toHaveBeenCalledWith("Sent", expect.any(Buffer), ["\\Seen"]);
    expect(result.report).toMatchObject({ hosterCopyInSent: false, append: "ok" });
  });

  it.each([
    [{ from: USER }, "confirm"],
    [{ confirm: "true", from: "a@b.test, c@d.test" }, "From"],
    [{ confirm: "true", from: "a@b.test\r\nBcc: c@d.test" }, "From"],
    [{ confirm: "true", from: "Name <a@b.test>" }, "From"],
    [{ confirm: "true", from: "not-an-address" }, "From"],
  ])("refuses %j", (extra, word) => {
    const parsed = parseProbeInput(form("sendTest", extra), "s.myshopify.com");
    expect((parsed as { error: string }).error).toContain(word);
  });

  it("sends only to the login address, or to a confirmed one", () => {
    const other = parseProbeInput(form("sendTest", { confirm: "true", from: "other@elsewhere.test" }), "s.myshopify.com");
    expect((other as { error: string }).error).toContain("login address");
    const unconfirmed = parseProbeInput(form("sendTest", { confirm: "true", user: "web123", from: "me@guard-shop.test" }), "s.myshopify.com");
    expect((unconfirmed as { error: string }).error).toContain("confirm");
    expect("error" in parseProbeInput(form("sendTest", { confirm: "true", user: "web123", from: "me@guard-shop.test", confirmRecipient: "me@guard-shop.test" }), "s.myshopify.com")).toBe(false);
  });

  it("refuses line breaks in the login and a port outside the list", () => {
    expect("error" in parseProbeInput(form("check", { password: "a\r\nb LOGOUT" }), "s.myshopify.com")).toBe(true);
    expect("error" in parseProbeInput(form("check", { imapPort: "110" }), "s.myshopify.com")).toBe(true);
    expect("error" in parseProbeInput(form("check", { smtpPort: "25" }), "s.myshopify.com")).toBe(true);
  });
});

describe("dev gate and dispatcher", () => {
  const previous = process.env.APP_ENV;
  beforeEach(() => { process.env.APP_ENV = "development"; });
  afterEach(() => { process.env.APP_ENV = previous; });
  const args = (formData: FormData) => ({ admin: { graphql: null }, session: { shop: "test.myshopify.com" }, formData });
  const status = (r: unknown) => (r as { init?: { status?: number } }).init?.status ?? 200;

  it("answers 403 outside the development build, before anything is read", async () => {
    for (const env of ["production", "test", undefined]) {
      if (env === undefined) delete process.env.APP_ENV;
      else process.env.APP_ENV = env;
      const fd = form("check");
      fd.set("probe", "mailbox");
      expect(status(await runMessagesProbeRoute(args(fd)))).toBe(403);
      expect(status(await runMailboxProbeRoute(args(fd)))).toBe(403);
    }
  });

  it("answers 400 for an unknown probe and dispatches mailbox", async () => {
    const fd = new FormData();
    fd.set("probe", "nope");
    expect(status(await runMessagesProbeRoute(args(fd)))).toBe(400);
    fd.set("probe", "mailbox");
    const answer = await runMessagesProbeRoute(args(fd));
    expect(status(answer)).toBe(400);
    expect((answer as { data: { error: string } }).data.error).toContain("step");
  });

  it("runs one mailbox probe at a time", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { value } = deps(fakeClient(), {
      resolveHost: async () => { await gate; return { ok: false, reason: "noAddress" }; },
    });
    const first = runMailboxProbeRoute(args(form("check")), value);
    expect(status(await runMailboxProbeRoute(args(form("check")), value))).toBe(409);
    release();
    expect(status(await first)).toBe(200);
  });
});

describe("verdict", () => {
  it("names a changed read status and a replaced Message-ID", () => {
    const base = { nodeVersion: "22", durationMs: 1, errors: [], imap: { host: "h", port: 993, security: "implicit" }, smtp: { host: "h", port: 465, security: "implicit" } };
    expect(
      computeMailboxVerdict({ ...base, step: "check", seenFlags: { checked: 3, changed: 1 } } as MailboxProbeReport).join(" "),
    ).toContain("WARNING");
    expect(
      computeMailboxVerdict({ ...base, step: "sendTest", sent: true, arrived: true, arrivedIn: "INBOX", messageIdKept: false } as MailboxProbeReport).join(" "),
    ).toContain("REPLACED");
  });
});

describe("a step that did not happen is never a result", () => {
  const send = () => input("sendTest", { confirm: "true", from: USER });
  const run = async (client: ReturnType<typeof fakeClient>, extra: Partial<MailboxProbeDeps> = {}, data = send()) => {
    const { value } = deps(client, extra);
    const result = await runMailboxProbe(data, value);
    return { ...result, text: result.verdict.join("\n") };
  };
  const clock = () => {
    let t = 0;
    return { now: () => t, sleep: async (ms: number) => void (t += ms) };
  };

  it("does not call a refused SEARCH 'did not arrive', and appends nothing", async () => {
    const client = fakeClient({ search: vi.fn(async () => false) });
    const { text, report } = await run(client, clock());
    expect(text).toContain("Arrival of the test mail: not measured");
    expect(text).not.toContain("did NOT arrive");
    expect(text).not.toContain("No copy in Sent");
    expect(client.append).not.toHaveBeenCalled();
    expect(report).toMatchObject({ sent: true });
  });

  it("says so after a full wait with answered searches", async () => {
    const client = fakeClient({ search: vi.fn(async () => []) });
    const { text } = await run(client, clock());
    expect(text).toContain("did NOT arrive");
    expect(text).toContain("No copy in Sent");
    expect(client.append).toHaveBeenCalledTimes(1);
  });

  it("finds the mail by Message-ID where the subject search fails to, and says so", async () => {
    const client = fakeClient({
      search: vi.fn(async (query: { subject?: string }) => (query.subject ? [] : [7])),
    });
    const { text, report } = await run(client, clock());
    expect(report).toMatchObject({ arrived: true, append: "notNeeded" });
    expect(text).toContain("searches disagree");
    expect(client.append).not.toHaveBeenCalled();
  });

  it("reads a deadline during the wait as not measured", async () => {
    const client = fakeClient({ search: vi.fn(async () => []) });
    const { text } = await run(client, { deadlineMs: 60, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))) });
    expect(text).toContain("Arrival of the test mail: not measured");
    expect(text).not.toContain("did NOT arrive");
    expect(client.append).not.toHaveBeenCalled();
  });

  it("does not call an empty FETCH a replaced Message-ID", async () => {
    const { text } = await run(fakeClient({ fetchOne: vi.fn(async () => false) }));
    expect(text).toContain("Message-ID: not measured");
    expect(text).not.toContain("REPLACED");
  });

  it("says 'unknown' when the answer to a send is missing", async () => {
    const client = fakeClient({ search: vi.fn(async () => []) });
    const { text, report } = await run(client, {
      ...clock(),
      withSmtp: (async (_e: unknown, _c: unknown, send_: (t: unknown) => Promise<unknown>) => {
        await send_({ sendMail: async () => {} });
        throw Object.assign(new Error("gone"), { code: "ETIMEDOUT" });
      }) as never,
    });
    expect(report).toMatchObject({ sent: "unknown" });
    expect(text).toContain("UNKNOWN");
    expect(client.append).not.toHaveBeenCalled();
  });

  it("says 'unknown' when the deadline passes while sending", async () => {
    const { report } = await run(fakeClient(), {
      deadlineMs: 40,
      withSmtp: (async (_e: unknown, _c: unknown, send_: (t: unknown) => Promise<unknown>) =>
        send_({ sendMail: () => new Promise(() => {}) })) as never,
    });
    expect(report).toMatchObject({ sent: "unknown" });
  });

  it("says 'not sent' when the server refused the message", async () => {
    const { report } = await run(fakeClient(), {
      withSmtp: (async (_e: unknown, _c: unknown, send_: (t: unknown) => Promise<unknown>) =>
        send_({
          sendMail: async () => {
            throw Object.assign(new Error("refused"), { code: "EMESSAGE", responseCode: 550 });
          },
        })) as never,
    });
    expect(report).toMatchObject({ sent: false });
  });

  const check = () => input("check");
  const noContactForm = "No Shopify contact-form mail";

  it.each([
    ["answers NO", async () => { throw new Error("NO"); }],
    ["returns no rows", async () => []],
  ])("does not claim there is no contact-form mail when the header scan %s", async (_name, scan) => {
    const plain = fakeClient();
    const rows = await plain.fetchAll();
    const client = fakeClient({
      fetchAll: vi.fn(async (_range: string, query: { envelope?: boolean }) => (query.envelope ? scan() : rows)),
    });
    const { text } = await run(client, {}, check());
    expect(text).toContain("Contact-form mail: not measured");
    expect(text).not.toContain(noContactForm);
  });

  it("reports a candidate whose body cannot be read", async () => {
    const { text, report } = await run(fakeClient({ fetchOne: vi.fn(async () => false) }), {}, check());
    expect(report).toMatchObject({ contactForm: { unreadable: 1, candidates: [] } });
    expect(text).toContain("could not be read");
    expect(text).not.toContain(noContactForm);
  });

  it("does not call an unanswered flag re-read 'untouched'", async () => {
    const plain = fakeClient();
    const rows = await plain.fetchAll();
    const client = fakeClient({
      fetchAll: vi.fn(async (_r: string, _q: unknown, options?: { uid: boolean }) => (options?.uid ? [] : rows)),
    });
    const { text } = await run(client, {}, check());
    expect(text).toContain("Read status: not measured");
    expect(text).not.toContain("Read status untouched");
  });

  it("says that PREAUTH checked no password", async () => {
    const client = fakeClient();
    const { text } = await run(
      client,
      { connectImap: (async (_e: unknown, _c: unknown, o: { onPreauth: () => void }) => { o.onPreauth(); return client; }) as never },
      check(),
    );
    expect(text).toContain("server skipped login (PREAUTH)");
    expect(text).not.toMatch(/IMAP: OK.*login ok/);
  });

  it("does not try SMTP after a braked or a lost IMAP login, and words it", async () => {
    for (const [error, word] of [
      [new MailError("authBraked"), "not attempted"],
      [Object.assign(new MailError("connectRefused"), { credentialsSent: true }), "after the password was sent"],
    ] as const) {
      const verify = vi.fn();
      const { report } = await run(
        fakeClient(),
        { connectImap: (async () => { throw error; }) as never, withSmtp: verify as never },
        check(),
      );
      expect(verify).not.toHaveBeenCalled();
      expect((report as { smtpLoginSkipped: string }).smtpLoginSkipped).toContain(word);
      expect((report as { smtpLoginSkipped: string }).smtpLoginSkipped).not.toContain("was rejected");
    }
  });
});

describe("what goes into the public report", () => {
  it("masks the sender number, unknown header names, stylised letters and a custom host", async () => {
    const raw = Buffer.from(
      [
        "From: x <store+73648291@g.shopifyemail.com>",
        "X-MusterTreuhandAG-MailScanner-SpamCheck: no",
        "X-Shopify-Shop-Id: s",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Name Ⓜ:",
        "ⓂⒶⓍ 🅼🅰🆇",
        "",
      ].join("\r\n"),
    );
    const candidate = await describeContactForm(
      { uid: 1, fromAddress: "store+73648291@g.shopifyemail.com", replyToAddress: "", messageId: "", headerNames: [] },
      raw,
      undefined,
    );
    expect(candidate.fromLocal).toBe("store+99999999");
    expect(candidate.headerNames).toEqual(["From", "X-Shopify-Shop-Id", "Content-Type"]);
    expect(candidate.otherHeaderCount).toBe(1);
    expect(JSON.stringify(candidate)).not.toMatch(/Muster|Ⓜ|Ⓐ|🅼|73648291/);
    const stats = computeHeaderStats([{ headers: [{ name: "X-MusterTreuhandAG-MailScanner-SpamCheck", value: "x" }] }]);
    expect(stats.spamHeaders).toEqual({ "(other spam-related header)": 1 });
    expect(maskText("ⓂⒶⓍ")).toBe("xxx");

    const protocol = { host: "mail.mueller-treuhand.ch", port: 465, security: "implicit" };
    const markdown = toMailboxMarkdown(
      { step: "sendTest", sent: false, nodeVersion: "22", durationMs: 1, errors: [], imap: protocol, smtp: protocol },
      ["SMTP: FAILED - server: 535 mail.mueller-treuhand.ch closing, see MX2.Mueller-Treuhand.ch"],
    );
    expect(markdown.toLowerCase()).not.toContain("mueller");
  });

  it("leaves free server text of a custom host or a refused login out of the copy, and hides the login's domain", () => {
    const report = {
      step: "check",
      nodeVersion: "22",
      durationMs: 1,
      errors: [],
      imap: {
        host: "mail.guard-shop.test",
        port: 993,
        security: "implicit",
        preLogin: ["IMAP4rev1", "AUTH=PLAIN", "XSRV-kunde-mueller"],
        error: { code: "protocolError", tlsCode: null, detail: "welcome Gertrude Zwingli" },
      },
      smtp: {
        host: "smtp.mail.hostpoint.ch",
        port: 465,
        security: "implicit",
        error: { code: "authFailed", tlsCode: null, detail: "account of Gertrude Zwingli locked, see secret-domain.ch" },
      },
    } as never;
    const markdown = toMailboxMarkdown(report, ["secret-domain.ch"]);
    expect(markdown).not.toMatch(/Gertrude|secret-domain|mueller|guard-shop/);
    expect(markdown).toContain("+1 other");
    expect(markdown).toContain("authFailed");
  });

  it("masks folders that are not standard, made-up header names and charsets", () => {
    expect(maskFolderPath("INBOX.Sent", ".")).toBe("INBOX.Sent");
    expect(maskFolderPath("INBOX.Mueller 2024", ".")).toBe("INBOX.Xxxxxxx 9999");
    expect(shopifyHeaderName("X-Shopify-Shop-Id")).toBe("X-Shopify-Shop-Id");
    expect(shopifyHeaderName("X-Shopify-Mueller")).toBe("X-Shopify-Xxxxxxx");
    expect(safeCharset("UTF-8")).toBe("utf-8");
    expect(safeCharset("mueller-ag")).toBe("other");
  });

  it("stops reading rows from a server that sends far more than asked", async () => {
    const close = vi.fn();
    const client = {
      close,
      async *fetch() {
        for (let i = 1; ; i++) yield { seq: i, uid: i };
      },
    };
    await expect(fetchRows(client as never, "1:2", { uid: true }, 2, (r) => r.seq <= 2)).rejects.toMatchObject({ code: "tooMuchData" });
    expect(close).toHaveBeenCalled();
  });

  it("finds the html language without scanning a whole hostile body", () => {
    expect(htmlLangOf('<!doctype html><html dir="ltr" lang="de-CH">')).toBe("de-CH");
    const started = performance.now();
    expect(htmlLangOf("<html".repeat(2e5))).toBeNull();
    expect(performance.now() - started).toBeLessThan(100);
  });

  it("puts the nonce in plain ASCII into the subject, outside a short encoded word", () => {
    const { raw } = buildProbeMessage("a@b.ch", "0123456789abcdef", "<i@b.ch>", new Date());
    const subject = raw.toString().match(/^Subject: (.*)$/m)![1].trim();
    expect(subject).toContain("0123456789abcdef =?UTF-8?B?");
    expect(subject.slice(subject.indexOf("=?")).length).toBeLessThanOrEqual(75);
  });
});

describe("single flight", () => {
  const previous = process.env.APP_ENV;
  beforeEach(() => { process.env.APP_ENV = "development"; });
  afterEach(() => { process.env.APP_ENV = previous; });

  it("stays taken while an abandoned run is still working", async () => {
    let finish!: () => void;
    const hanging = new Promise<void>((resolve) => { finish = resolve; });
    const { value } = deps(fakeClient(), {
      deadlineMs: 20,
      resolveHost: async () => { await hanging; return { ok: false, reason: "noAddress" }; },
    });
    const args = () => ({ session: { shop: "test.myshopify.com" }, formData: form("check") });
    const status = (r: unknown) => (r as { init?: { status?: number } }).init?.status ?? 200;
    expect(status(await runMailboxProbeRoute(args(), value))).toBe(200);
    expect(status(await runMailboxProbeRoute(args(), value))).toBe(409);
    finish();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(status(await runMailboxProbeRoute(args(), value))).toBe(200);
    finish();
  });
});
