import { describe, expect, it } from "vitest";
import {
  AuthBrake,
  MailError,
  AUTH_LIMITS,
  IMAP_BOUNDS,
  MAIL_EHLO_NAME,
  buildImapOptions,
  buildSmtpOptions,
  classifyMailError,
  redactServerText,
  type MailEndpoint,
} from "../../app/services/messages/mail-connection.server";

const endpoint = (protocol: "imap" | "smtp", port: number): MailEndpoint => ({
  protocol,
  port,
  host: "mail.example.com",
  address: "203.0.114.5",
});
const credentials = { user: "shop@example.com", pass: "s3cret-pass" };

describe("connection options", () => {
  it("connects to the checked address and verifies the host name", () => {
    const imap = buildImapOptions(endpoint("imap", 993), credentials);
    expect(imap).toMatchObject({ host: "203.0.114.5", servername: "mail.example.com", secure: true, logger: false });
    expect(imap.tls).toEqual({ servername: "mail.example.com", minVersion: "TLSv1.2", rejectUnauthorized: true });
    expect(imap.doSTARTTLS).toBeUndefined();

    const smtp = buildSmtpOptions(endpoint("smtp", 465), credentials);
    expect(smtp).toMatchObject({
      host: "203.0.114.5",
      servername: "mail.example.com",
      secure: true,
      name: MAIL_EHLO_NAME,
      logger: false,
      socketCloseTimeout: 0,
      maxResponseSize: 256 * 1024,
    });
    expect(smtp.tls).toEqual({ servername: "mail.example.com", minVersion: "TLSv1.2", rejectUnauthorized: true });
  });

  it("bounds what an IMAP server can make us buffer", () => {
    expect(IMAP_BOUNDS).toEqual({ maxLineLength: 1 << 20, maxLiteralSize: 32 << 20, maxResponseSize: 40 << 20, disableCompression: true });
    expect(buildImapOptions(endpoint("imap", 993), credentials)).toMatchObject(IMAP_BOUNDS);
  });

  it("requires STARTTLS on 143 and 587", () => {
    expect(buildImapOptions(endpoint("imap", 143), credentials)).toMatchObject({ secure: false, doSTARTTLS: true });
    expect(buildSmtpOptions(endpoint("smtp", 587), credentials)).toMatchObject({ secure: false, requireTLS: true });
  });

  it("refuses every other port", () => {
    expect(() => buildImapOptions(endpoint("imap", 110), credentials)).toThrow(MailError);
    expect(() => buildSmtpOptions(endpoint("smtp", 25), credentials)).toThrow(MailError);
  });
});

describe("redactServerText / classifyMailError", () => {
  it("removes the login, addresses, IPs and everything after AUTH/LOGIN/PASS", () => {
    const out = redactServerText(
      "535 5.7.8 rejected for shop@example.com (shop) from 203.0.114.9, pass was s3cret-pass other@guard.test",
      credentials,
    )!;
    for (const guard of ["shop@example.com", "s3cret-pass", "other@guard.test", "203.0.114.9"]) {
      expect(out).not.toContain(guard);
    }
    expect(redactServerText("500 bad command: AUTH PLAIN AGFiYwBkZWY=")).toBe("500 bad command: AUTH PLAIN [redacted]");
    expect(redactServerText("x ".repeat(400))!.length).toBeLessThanOrEqual(200);
    expect(redactServerText(undefined)).toBeNull();
  });

  it.each([
    [{ authenticationFailed: true, responseText: "Authentication failed" }, "authFailed"],
    [{ code: "EAUTH", responseCode: 535 }, "authFailed"],
    [{ code: "EAUTH", responseCode: 502 }, "authMethodUnsupported"],
    [{ tlsFailed: true, message: "Server does not support STARTTLS" }, "starttlsMissing"],
    [{ code: "ETLS", command: "STARTTLS", message: "Error upgrading connection with STARTTLS" }, "starttlsMissing"],
    [{ code: "ERR_TLS_CERT_ALTNAME_INVALID" }, "tlsFailed"],
    [{ code: "ESOCKET", message: "self-signed certificate in certificate chain" }, "tlsFailed"],
    [{ code: "ECONNREFUSED" }, "connectRefused"],
    [{ code: "CONNECT_TIMEOUT" }, "connectTimeout"],
    [{ code: "GREETING_TIMEOUT" }, "connectTimeout"],
    [{ message: "something odd with shop@example.com" }, "protocolError"],
  ])("classifies %j as %s", (error, code) => {
    const result = classifyMailError(error, credentials);
    expect(result.code).toBe(code);
    expect(result.message).toBe(code);
  });
});

describe("server text handling", () => {
  it("stays fast on a megabyte of hostile text", () => {
    const hostile = ["a".repeat(1e6), "a@".repeat(5e5), "LOGIN ".repeat(2e5), "<html".repeat(2e5), "1.".repeat(5e5), " ".repeat(1e6)];
    const started = performance.now();
    for (const text of hostile) {
      redactServerText(text, credentials);
      classifyMailError({ code: "EAUTH", responseCode: 535, response: text, message: `Invalid login: ${text}` }, credentials);
    }
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("drops the word the length cut may have split", () => {
    const out = redactServerText(`x${" ".repeat(960)}${"y".repeat(20)} ${credentials.pass.repeat(9)}`, credentials);
    expect(out).not.toContain("s3cret");
  });

  it("removes SASL encodings of the login, however short", () => {
    const short = { user: "ab", pass: "c1" };
    const forms = ["c1", "ab", "\u0000ab\u0000c1"].map((v) => Buffer.from(v).toString("base64"));
    const out = redactServerText(`535 failed ${forms.join(" ")}`, short)!;
    for (const form of forms) expect(out).not.toContain(form.replace(/=+$/, ""));
  });

  it("keeps a provider's answer readable and names it", () => {
    const error = classifyMailError(
      { authenticationFailed: true, responseStatus: "NO", responseText: "Login failed: Application-specific password required" },
      credentials,
    );
    expect(error).toMatchObject({
      code: "authFailed",
      hint: "appPasswordRequired",
      detail: "Login failed: Application-specific password required",
    });
    expect(redactServerText('a1 LOGIN "someone" "secretword" rejected')).toBe("a1 LOGIN [redacted]");
    expect(
      classifyMailError({ code: "EAUTH", responseCode: 535, response: "535 5.7.139 basic authentication is disabled." }).hint,
    ).toBe("basicAuthDisabled");
  });

  it.each([
    [{ authenticationFailed: true, serverResponseCode: "UNAVAILABLE", responseStatus: "NO" }],
    [{ authenticationFailed: true, serverResponseCode: "LIMIT", responseStatus: "NO" }],
    [{ authenticationFailed: true, serverResponseCode: "INUSE", responseStatus: "NO" }],
    [{ authenticationFailed: true, responseStatus: "BAD" }],
    [{ code: "EAUTH", responseCode: 454 }],
    [{ code: "ECONNECTION", responseCode: 421 }],
  ])("reports %j as temporary, not as a wrong password", (error) => {
    expect(classifyMailError(error).code).toBe("temporarilyUnavailable");
  });

  it("does not call nodemailer's protocol error a TLS error, and names a lost connection", () => {
    expect(classifyMailError({ code: "EPROTOCOL", message: "Server response exceeds maximum allowed size" }).code).toBe("protocolError");
    expect(classifyMailError({ code: "EPROTO" }).code).toBe("tlsFailed");
    expect(classifyMailError({ code: "ECONNECTION", message: "Connection closed unexpectedly" }).code).toBe("connectRefused");
  });

  it("keeps a link in a server's answer", () => {
    expect(redactServerText("see https://support.google.com/accounts/answer/185833")).toContain("/accounts/answer/185833");
  });

  it("keeps a real rejection a rejection", () => {
    expect(classifyMailError({ authenticationFailed: true, serverResponseCode: "AUTHENTICATIONFAILED", responseStatus: "NO" }).code).toBe("authFailed");
    expect(classifyMailError({ code: "EAUTH", responseCode: 535, message: "Invalid login: 535 client certificate required" }).code).toBe("authFailed");
  });
});

describe("AuthBrake", () => {
  const host = "mail.example.com";
  const who = (scope = "a.myshopify.com", protocol: "imap" | "smtp" = "imap", on = host) => ({ scope, protocol, host: on });
  const take = (brake: AuthBrake, pass: string, user = credentials.user, id = who()) => brake.reserve(id, { user, pass });
  const reject = (brake: AuthBrake, pass: string, user?: string, id?: ReturnType<typeof who>) => {
    const { ticket } = take(brake, pass, user, id);
    ticket?.rejected();
    return !!ticket;
  };
  const ok = (brake: AuthBrake, pass: string, user?: string, id?: ReturnType<typeof who>) => {
    const { ticket } = take(brake, pass, user, id);
    ticket?.succeeded();
    return !!ticket;
  };

  it("sends one rejected password twice at most, until the window ends", () => {
    let now = 1000;
    const brake = new AuthBrake(() => now);
    expect(reject(brake, "a")).toBe(true);
    expect(reject(brake, "a", "SHOP@example.com", who(undefined, "imap", "MAIL.example.com"))).toBe(true);
    expect(reject(brake, "a")).toBe(false);
    expect(reject(brake, "a", undefined, who(undefined, "imap", "other.example.com"))).toBe(true);
    now += AUTH_LIMITS.windowMs + 1;
    expect(reject(brake, "a")).toBe(true);
  });

  it("requires a scope", () => {
    expect(() => take(new AuthBrake(), "a", credentials.user, who(""))).toThrow(/scope/);
  });

  it("counts IMAP and SMTP apart, and a success of one leaves the other's rejections", () => {
    const brake = new AuthBrake();
    let smtp = 0;
    for (let i = 0; i < 8; i++) {
      expect(ok(brake, "a")).toBe(true);
      if (reject(brake, "a", undefined, who(undefined, "smtp"))) smtp += 1;
    }
    expect(smtp).toBe(AUTH_LIMITS.samePasswordRejections);
  });

  it("takes back only the rejections of the password that succeeded", () => {
    const brake = new AuthBrake();
    reject(brake, "wrong");
    reject(brake, "wrong");
    expect(ok(brake, "right")).toBe(true);
    expect(reject(brake, "wrong")).toBe(false);
    reject(brake, "other");
    // Three rejections in all: nothing more for this login, not even the right one.
    expect(ok(brake, "right")).toBe(false);
  });

  it("keeps one shop from locking another out", () => {
    const brake = new AuthBrake();
    const invented = Array.from({ length: 50 }, (_, i) => reject(brake, "x", `u${i}@example.com`)).filter(Boolean);
    expect(invented).toHaveLength(AUTH_LIMITS.perScopeHost);
    reject(brake, "x", "victim@example.com", who("b.myshopify.com"));
    reject(brake, "x", "victim@example.com", who("b.myshopify.com"));
    expect(ok(brake, "y", "victim@example.com", who("c.myshopify.com"))).toBe(true);
  });

  it("caps a host over all shops, but never a password that has worked", () => {
    let now = 0;
    const brake = new AuthBrake(() => now);
    ok(brake, "good", "known@example.com", who("z"));
    let sent = 0;
    for (let s = 0; s < 6; s++) {
      for (let i = 0; i < 10; i++) if (reject(brake, "x", `u${s}-${i}@example.com`, who(`shop${s}`))) sent += 1;
    }
    expect(sent).toBe(AUTH_LIMITS.perHost);
    expect(ok(brake, "new", "new@example.com", who("z"))).toBe(false);
    expect(ok(brake, "good", "known@example.com", who("z"))).toBe(true);
    now += AUTH_LIMITS.windowMs + 1;
    expect(ok(brake, "new", "new@example.com", who("z"))).toBe(true);
  });

  it("holds against parallel attempts, but not for a password that works", () => {
    const brake = new AuthBrake();
    const many = () => Array.from({ length: 8 }, () => take(brake, "a").ticket);
    expect(many().filter(Boolean)).toHaveLength(2);
    const proven = new AuthBrake();
    ok(proven, "a");
    expect(Array.from({ length: 8 }, () => take(proven, "a").ticket).filter(Boolean)).toHaveLength(8);
  });

  it("counts running logins of one shop, so it cannot reach the host cap even in parallel", () => {
    const brake = new AuthBrake();
    const tickets = Array.from({ length: 60 }, (_, i) => take(brake, "a", `u${i}@example.com`).ticket).filter(Boolean);
    expect(tickets).toHaveLength(AUTH_LIMITS.perScopeHost);
    expect(take(brake, "a", "late@example.com")).toMatchObject({ code: "busyBackoff", retryMinutes: 1 });
    tickets[0]!.release();
    expect(take(brake, "a", "late@example.com").ticket).not.toBeNull();
    for (const ticket of tickets) ticket!.rejected();
    expect(ok(brake, "right", "new@example.com", who("b.myshopify.com"))).toBe(true);
  });

  it("answers busy, not braked, when only running logins stand in the way", () => {
    const brake = new AuthBrake();
    take(brake, "a");
    take(brake, "a");
    expect(take(brake, "a")).toMatchObject({ code: "busyBackoff", retryMinutes: 1 });
  });

  it("counts different logins for the host cap, not every mistype", () => {
    const brake = new AuthBrake();
    for (let s = 0; s < 10; s++) for (let i = 0; i < 3; i++) reject(brake, `typo${i}`, "me@example.com", who(`shop${s}`));
    expect(ok(brake, "right", "new@example.com", who("z"))).toBe(true);
  });

  it("counts host names of one address together", () => {
    const brake = new AuthBrake();
    let sent = 0;
    for (let h = 0; h < 20; h++) {
      for (let i = 0; i < 20; i++) {
        if (reject(brake, "x", `u${i}@example.com`, { ...who(undefined, "imap", `m${h}.example.com`), address: "192.0.2.9" } as never)) sent += 1;
      }
    }
    expect(sent).toBe(AUTH_LIMITS.perScopeHost);
  });

  it("gives a corrected password one more try and no more", () => {
    const brake = new AuthBrake();
    const sent = Array.from({ length: 10 }, (_, i) => reject(brake, `guess-${i}`)).filter(Boolean);
    expect(sent).toHaveLength(AUTH_LIMITS.perMailbox);
  });

  it("only backs off after a failure that is not a rejection", () => {
    let now = 0;
    const brake = new AuthBrake(() => now);
    const waits: number[] = [];
    for (let i = 0; i < 6; i++) {
      take(brake, "a").ticket!.failed();
      const refused = take(brake, "a");
      expect(refused).toMatchObject({ ticket: null, code: "busyBackoff" });
      if (!refused.ticket) waits.push(refused.retryMinutes);
      now += refused.ticket ? 0 : refused.retryMinutes * 60_000;
    }
    expect(waits).toEqual([1, 2, 4, 8, 15, 15]);
    expect(ok(brake, "a")).toBe(true);
  });

  it("counts nothing that never left, keeps no password, and stays bounded", () => {
    const brake = new AuthBrake();
    take(brake, "a").ticket!.release();
    expect(brake.size).toBe(0);
    reject(brake, "s3cret-password");
    expect(JSON.stringify([...(brake as unknown as { logins: Map<string, unknown> }).logins])).not.toContain("s3cret");
    for (let i = 0; i < AUTH_LIMITS.maxEntries + 100; i++) take(brake, "a", "u@example.com", who(`s${i}`)).ticket!.failed();
    expect(brake.size).toBe(AUTH_LIMITS.maxEntries);
  });
});
