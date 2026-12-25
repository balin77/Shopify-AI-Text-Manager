import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { redactString, scrubBreadcrumb, scrubEvent } from "../../app/utils/sentry-scrub";

/** @sentry/node attaches a multipart / form / JSON request body as a raw string. */
describe("scrubEvent request body", () => {
  it.each([
    '--x\r\nContent-Disposition: form-data; name="password"\r\n\r\nGuardPassw0rd\r\n--x--',
    "user=a&password=GuardPassw0rd",
    '{"password":"GuardPassw0rd"}',
  ])("drops a string body whole", (data) => {
    const event = scrubEvent({ request: { data } });
    expect(JSON.stringify(event)).not.toContain("GuardPassw0rd");
  });

  it.each([
    [{ password: "GuardPassw0rd" }],
    [{ pass: "GuardPassw0rd" }],
    [["password=GuardPassw0rd"]],
    [Buffer.from("GuardPassw0rd")],
    [{ payload: '{"password":"GuardPassw0rd"}' }],
  ])("drops a body of any shape", (data) => {
    expect(scrubEvent({ request: { data } }).request.data).toBe("[redacted]");
  });

  it("key-scrubs pass, pwd and passwd without touching words that contain them", () => {
    const event = scrubEvent({ extra: { pass: "x1", imapPass: "x2", smtp_pwd: "x3", passwd: "x4", passed: 3, bypass: "no" } });
    expect(event.extra).toEqual({
      pass: "[redacted]", imapPass: "[redacted]", smtp_pwd: "[redacted]", passwd: "[redacted]", passed: 3, bypass: "no",
    });
  });

  it("scrubs a transaction's request and spans", () => {
    const event = scrubEvent({
      type: "transaction",
      request: { data: "password=GuardPassw0rd" },
      spans: [{ data: { password: "GuardPassw0rd" }, description: "POST for a@guard.test" }],
    });
    expect(JSON.stringify(event)).not.toContain("GuardPassw0rd");
    expect(JSON.stringify(event)).not.toContain("a@guard.test");
  });
});

describe("Sentry init", () => {
  it.each(["server.js", "app/utils/sentry.server.ts", "app/utils/sentry.client.ts"])(
    "%s scrubs transactions as well as events",
    (file) => {
      const source = readFileSync(resolve(__dirname, "../..", file), "utf8");
      expect(source).toMatch(/beforeSend: \(event\) => (sentryScrub\.)?scrubEvent\(event\)/);
      expect(source).toMatch(/beforeSendTransaction: \(event\) => (sentryScrub\.)?scrubEvent\(event\)/);
    },
  );
});

describe("traces, long strings and a scrubber that fails", () => {
  it("strips queries and client addresses from transactions and spans", () => {
    const event = scrubEvent({
      transaction: "GET /app/x?shop=secret-shop",
      contexts: {
        trace: {
          data: {
            "http.url": "https://a.example/p?token=abc",
            "http.target": "/p?token=abc",
            "http.query": "token=abc",
            "http.client_ip": "203.0.113.9",
            "net.peer.ip": "203.0.113.9",
            "http.request.header.x-forwarded-for": "203.0.113.9",
          },
        },
      },
      spans: [{ description: "GET https://a.example/p?token=abc", data: { "url.full": "https://a.example/p?token=abc", "url.query": "token=abc" } }],
      extra: { body: "Dear Gertrude", nested: { response_body: "Dear Gertrude" } },
    });
    expect(JSON.stringify(event)).not.toMatch(/token=abc|secret-shop|203\.0\.113|Gertrude/);
    expect(event.contexts.trace.data["http.url"]).toBe("https://a.example/p?[redacted]");
  });

  it("cuts long strings before any pattern, without keeping half a secret", () => {
    const hostile = ["a".repeat(2e5), "eyJ".repeat(5e4), "a@".repeat(1e5), "a.".repeat(1e5) + "@", "http://".repeat(3e4)];
    const started = performance.now();
    for (const text of hostile) redactString(text);
    expect(performance.now() - started).toBeLessThan(250);
    const out = String(redactString("x ".repeat(4090) + "someone.secret@example-domain.com tail"));
    expect(out.endsWith("…[cut]")).toBe(true);
    expect(out).not.toContain("someone");
    expect(redactString("t eyJhbGciOi.eyJzdWIiOi.sig_-1 end")).toBe("t [redacted-jwt] end");
  });

  it("drops the event or breadcrumb instead of sending it unscrubbed", () => {
    const bad = {
      get request() {
        throw new Error("x");
      },
    };
    expect(scrubEvent(bad)).toBeNull();
    const crumb = {
      get data() {
        throw new Error("x");
      },
    };
    expect(scrubBreadcrumb(crumb)).toBeNull();
  });
});

describe("sentry-scrub.js as a browser file", () => {
  // It ships in the client entry chunk. Safari/iOS below 16.4 cannot parse a
  // look-behind, so one here would stop hydration on every page.
  it("uses no look-behind", () => {
    const source = readFileSync(resolve(process.cwd(), "app/utils/sentry-scrub.js"), "utf8");
    expect(source).not.toMatch(/\(\?<[=!]/);
  });

  it("still redacts addresses and URI credentials", () => {
    expect(redactString("mail a.b+c@x-y.example.com and a@@b")).toBe("mail [redacted-email] and a@@b");
    expect(redactString("at postgres://user:pa:ss@db:5432/x")).toBe("at postgres://[redacted]@db:5432/x");
    expect(redactString("see https://example.com/a")).toBe("see https://example.com/a");
  });
});
