import { describe, expect, it, vi } from "vitest";
import {
  isPubliclyRoutableAddress,
  mailPortSecurity,
  normalizeMailHost,
  resolvePublicMailHost,
} from "../../app/services/messages/mail-host.server";

describe("normalizeMailHost", () => {
  it.each([
    ["  IMAP.Mail.Example.COM. ", "imap.mail.example.com"],
    ["mail.bücher.ch", "mail.xn--bcher-kva.ch"],
    ["smtp-1.example.co.uk", "smtp-1.example.co.uk"],
  ])("accepts %s", (input, host) => {
    expect(normalizeMailHost(input)).toEqual({ ok: true, host });
  });

  it.each([
    "", "   ", "http://mail.example.com", "mail.example.com/path", "mail.example.com:993",
    "user@mail.example.com", "mail example.com", "mail\u0007.example.com", "mail%2eexample.com",
    "127.0.0.1", "10.1.2.3", "8.8.8.8", "::1", "[::1]", "2001:4860:4860::8888",
    "2130706433", "0x7f000001", "0177.0.0.1", "127.1", "0x7f.1", "１２７.０.０.１",
    "localhost", "intranet", "mail.internal", "db.railway.internal", "nas.local", "a.localhost",
    "x.localdomain", "router.lan", "thing.home.arpa",
    "-mail.example.com", "mail_x.example.com", `${"a".repeat(63)}.`.repeat(4) + "example.com",
  ])("refuses %j", (input) => {
    expect(normalizeMailHost(input).ok).toBe(false);
  });
});

describe("isPubliclyRoutableAddress", () => {
  it.each(["8.8.8.8", "1.1.1.1", "9.9.9.9", "2a00:1450:4001:80b::200e"])("allows %s", (a) => {
    expect(isPubliclyRoutableAddress(a)).toBe(true);
  });
  it.each([
    "127.0.0.1", "0.0.0.0", "10.0.0.5", "172.16.4.4", "192.168.1.1", "169.254.169.254", "100.64.0.1", "192.0.0.8",
    "192.0.2.10", "198.51.100.7", "203.0.113.9", "198.18.0.1", "198.19.255.1", "224.0.0.251", "240.0.0.1",
    "255.255.255.255", "::", "::1", "fe80::1", "fe80::1%eth0", "fd00::1", "fc00::1", "ff02::1", "fec0::1",
    "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::127.0.0.1", "64:ff9b::7f00:1", "64:ff9b:1::1", "2002:7f00:1::",
    "2001::1", "2001:db8::1", "3fff::1", "2001:2::1", "2001:10::1", "2001:20::1", "100::1", "not-an-address",
  ])("refuses %s", (a) => {
    expect(isPubliclyRoutableAddress(a)).toBe(false);
  });
});

describe("resolvePublicMailHost", () => {
  const to = (...list: [string, number][]) => async () => list.map(([address, family]) => ({ address, family }));

  it("prefers IPv4 and returns the one address to connect to", async () => {
    const result = await resolvePublicMailHost("mail.example.com", {
      resolve: to(["2a00:1450:4001:80b::200e", 6], ["8.8.8.8", 4]),
    });
    expect(result).toEqual({ ok: true, address: "8.8.8.8", addresses: ["8.8.8.8", "2a00:1450:4001:80b::200e"] });
  });

  it("refuses the host when ANY address is not public", async () => {
    const result = await resolvePublicMailHost("mail.example.com", { resolve: to(["8.8.8.8", 4], ["10.0.0.1", 4]) });
    expect(result).toEqual({ ok: false, reason: "privateAddress" });
  });

  it("reports no address, a failed lookup and a hanging lookup", async () => {
    expect(await resolvePublicMailHost("a.example.com", { resolve: to() })).toEqual({ ok: false, reason: "noAddress" });
    expect(
      await resolvePublicMailHost("a.example.com", { resolve: async () => { throw new Error("ENOTFOUND"); } }),
    ).toEqual({ ok: false, reason: "dnsFailed" });
    expect(
      await resolvePublicMailHost("a.example.com", { resolve: () => new Promise(() => {}), timeoutMs: 20 }),
    ).toEqual({ ok: false, reason: "dnsFailed" });
  });
});

describe("default resolution", () => {
  const none = async () => {
    throw Object.assign(new Error("none"), { code: "ENODATA" });
  };

  it("asks A and AAAA and refuses on a private AAAA", async () => {
    const client = { resolve4: async () => ["8.8.8.8"], resolve6: async () => ["fd00::1"], cancel: vi.fn() };
    expect(await resolvePublicMailHost("a.example.com", { dnsClient: () => client })).toEqual({ ok: false, reason: "privateAddress" });
  });

  it("continues with the public A answer when AAAA is dropped or fails", async () => {
    const hang = () => new Promise<string[]>(() => {});
    const fail = async () => Promise.reject(Object.assign(new Error("x"), { code: "ESERVFAIL" }));
    for (const resolve6 of [hang, fail]) {
      const client = { resolve4: async () => ["8.8.8.8"], resolve6, cancel: vi.fn() };
      expect(await resolvePublicMailHost("a.example.com", { dnsClient: () => client, aaaaMs: 20 })).toEqual({
        ok: true,
        address: "8.8.8.8",
        addresses: ["8.8.8.8"],
        aaaaUnanswered: true,
      });
    }
  });

  it("works without AAAA records", async () => {
    const client = { resolve4: async () => ["8.8.8.8"], resolve6: none, cancel: vi.fn() };
    expect(await resolvePublicMailHost("a.example.com", { dnsClient: () => client })).toMatchObject({ ok: true, address: "8.8.8.8" });
  });

  it("cancels the queries when it gives up", async () => {
    const hang = () => new Promise<string[]>(() => {});
    const client = { resolve4: hang, resolve6: hang, cancel: vi.fn() };
    expect(await resolvePublicMailHost("a.example.com", { dnsClient: () => client, timeoutMs: 20 })).toEqual({ ok: false, reason: "dnsFailed" });
    expect(client.cancel).toHaveBeenCalled();
  });
});

describe("mailPortSecurity", () => {
  it("allows only the four ports", () => {
    expect(mailPortSecurity("imap", 993)).toBe("implicit");
    expect(mailPortSecurity("imap", 143)).toBe("starttls");
    expect(mailPortSecurity("smtp", 465)).toBe("implicit");
    expect(mailPortSecurity("smtp", 587)).toBe("starttls");
    for (const port of [25, 110, 995, 2525, 80, 0]) {
      expect(mailPortSecurity("imap", port)).toBeNull();
      expect(mailPortSecurity("smtp", port)).toBeNull();
    }
  });
});
