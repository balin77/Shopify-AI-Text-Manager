/**
 * Session behaviour of the connection layer with fake libraries: the hard time
 * limit, what counts against the login brake, and PREAUTH.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  imap: "ok" as "ok" | "rejected" | "bye" | "preauth" | "hang" | "refused",
  smtp: "ok" as "ok" | "hang" | "rejected" | "temporary" | "closed",
  closed: 0,
  logins: 0,
  received: 0,
}));

vi.mock("imapflow", () => ({
  ImapFlow: class {
    states = { NOT_AUTHENTICATED: 1, AUTHENTICATED: 2 };
    state = 1;
    on() {}
    stats() {
      return { received: fake.received };
    }
    async authenticate() {
      if (this.state !== 1) return true;
      fake.logins += 1;
      if (fake.imap === "rejected") throw Object.assign(new Error("no"), { authenticationFailed: true, responseStatus: "NO" });
      if (fake.imap === "bye") throw Object.assign(new Error("closed"), { code: "NoConnection" });
      return true;
    }
    async connect() {
      if (fake.imap === "hang") return new Promise(() => {});
      if (fake.imap === "refused") throw Object.assign(new Error("x"), { code: "ECONNREFUSED" });
      if (fake.imap === "preauth") this.state = 2;
      await this.authenticate();
    }
    close() {
      fake.closed += 1;
    }
  },
}));

vi.mock("nodemailer/lib/smtp-connection", () => ({
  default: class {
    private listeners: Record<string, (e?: unknown) => void> = {};
    on(name: string, fn: (e?: unknown) => void) {
      this.listeners[name] = fn;
    }
    once(name: string, fn: (e?: unknown) => void) {
      this.listeners[name] = fn;
    }
    connect(done: () => void) {
      done();
    }
    login(_auth: unknown, done: (e?: unknown) => void) {
      fake.logins += 1;
      if (fake.smtp === "ok") done();
      else if (fake.smtp === "rejected") done(Object.assign(new Error("Invalid login"), { code: "EAUTH", responseCode: 535 }));
      else if (fake.smtp === "temporary") done(Object.assign(new Error("Invalid login"), { code: "EAUTH", responseCode: 454 }));
      else if (fake.smtp === "closed") this.listeners.end?.();
    }
    send() {}
    quit() {}
    close() {
      fake.closed += 1;
    }
  },
}));

import { AuthBrake, connectImap, withSmtp, type MailEndpoint } from "../../app/services/messages/mail-connection.server";

const imap: MailEndpoint = { protocol: "imap", port: 993, host: "mail.example.com", address: "203.0.114.5" };
const smtp: MailEndpoint = { ...imap, protocol: "smtp", port: 465 };
const credentials = { user: "shop@example.com", pass: "s3cret-pass" };
const timeouts = { connectionMs: 100, greetingMs: 100, socketMs: 100, totalMs: 40 };
const code = (p: Promise<unknown>) => p.then(() => "ok", (e: { code: string }) => e.code);

beforeEach(() => {
  Object.assign(fake, { imap: "ok", smtp: "ok", closed: 0, logins: 0, received: 0 });
});

async function four(run: (brake: AuthBrake) => Promise<string>) {
  const brake = new AuthBrake();
  const out: string[] = [];
  for (let i = 0; i < 4; i++) out.push(await run(brake));
  return out;
}

describe("IMAP session", () => {
  const open = (brake: AuthBrake, onPreauth?: () => void) =>
    code(connectImap(imap, credentials, { scope: "s", brake, timeouts, onPreauth }));

  it("ends at its hard limit, closes, and counts nothing when no password went out", async () => {
    fake.imap = "hang";
    const brake = new AuthBrake();
    expect(await open(brake)).toBe("connectTimeout");
    expect(fake.closed).toBeGreaterThan(0);
    expect(brake.size).toBe(0);
  });

  it("backs off after a connection lost once the password went out", async () => {
    fake.imap = "bye";
    const out = await four(open);
    expect(out[3]).toBe("busyBackoff");
    expect(fake.logins).toBe(1);
  });

  it("does not count a refused connection", async () => {
    fake.imap = "refused";
    expect((await four(open))[3]).toBe("connectRefused");
  });

  it("reports PREAUTH and does not let it clear the brake", async () => {
    const brake = new AuthBrake();
    fake.imap = "rejected";
    await open(brake);
    await open(brake);
    fake.imap = "preauth";
    const onPreauth = vi.fn();
    // Blocked: the same password was rejected twice.
    expect(await open(brake, onPreauth)).toBe("authBraked");
    expect(await code(connectImap(imap, { ...credentials, pass: "other-pass" }, { scope: "s", brake, timeouts, onPreauth }))).toBe("ok");
    expect(onPreauth).toHaveBeenCalled();
    expect(fake.logins).toBe(2);
    expect(await open(brake)).toBe("authBraked");
  });
});

describe("SMTP session", () => {
  const verify = (brake: AuthBrake) => code(withSmtp(smtp, credentials, (s) => s.verify(), { scope: "s", brake, timeouts }));

  it.each([
    ["rejected", "authFailed", "authBraked", 2],
    ["temporary", "temporarilyUnavailable", "busyBackoff", 1],
    ["closed", "connectRefused", "busyBackoff", 1],
  ] as const)("brakes %s logins", async (mode, expected, after, logins) => {
    fake.smtp = mode;
    const out = await four(verify);
    expect(out[0]).toBe(expected);
    expect(out[3]).toBe(after);
    expect(fake.logins).toBe(logins);
  });

  it("ends a login that never answers, and closes the connection", async () => {
    fake.smtp = "hang";
    expect(await verify(new AuthBrake())).toBe("connectTimeout");
    expect(fake.closed).toBeGreaterThan(0);
  });

  it("releases the slot when the caller's own callback throws", async () => {
    const brake = new AuthBrake();
    for (let i = 0; i < 3; i++) {
      await expect(
        connectImap(imap, credentials, {
          scope: "s",
          brake,
          timeouts,
          onClient: () => {
            throw new Error("caller");
          },
        }),
      ).rejects.toThrow();
    }
    expect(brake.size).toBe(0);
  });

  it("closes a connection that receives more than its budget", async () => {
    fake.imap = "hang";
    fake.received = 2048;
    const run = code(connectImap(imap, credentials, { scope: "s", brake: new AuthBrake(), timeouts, byteBudget: 1024 }));
    expect(await run).toBeDefined();
    expect(fake.closed).toBeGreaterThan(0);
    fake.received = 0;
  });

  it.each([
    ["a@b.ch> NOTIFY=SUCCESS", "a@b.ch"],
    ["a@b.ch", "a@b.ch, c@d.ch"],
    ["a@b.ch", "a@b.ch\r\nRCPT TO:<c@d.ch>"],
    ["", "a@b.ch"],
  ])("refuses to send from %j to %j", async (from, to) => {
    const run = withSmtp(smtp, credentials, (s) => s.sendMail({ envelope: { from, to: [to] }, raw: Buffer.from("x") }), {
      scope: "s",
      brake: new AuthBrake(),
      timeouts,
    });
    await expect(run).rejects.toMatchObject({ code: "invalidAddress", nothingSent: true });
  });

  it("ends a send that never answers, and hands out a close handle", async () => {
    let close: (() => void) | undefined;
    const run = code(
      withSmtp(smtp, credentials, (s) => s.sendMail({ envelope: { from: "a@b.ch", to: ["a@b.ch"] }, raw: Buffer.from("x") }), {
        scope: "s",
        brake: new AuthBrake(),
        timeouts,
        onOpen: (c) => {
          close = c;
        },
      }),
    );
    expect(typeof close).toBe("function");
    expect(await run).toBe("connectTimeout");
  });
});
