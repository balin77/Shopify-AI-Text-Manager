// @vitest-environment node
/**
 * Facts probe (M2) and app proxy timing probe (M1): verdicts, the proxy branch,
 * clamping, concurrency and that the echo never carries a value.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const auth = vi.fn();
vi.mock("../../app/shopify.server", () => ({ authenticate: { public: { appProxy: (r: Request) => auth(r) } } }));
vi.mock("../../app/db.server", () => ({ db: {} }));
const products = vi.fn(async (): Promise<Array<{ id: string }>> => []);
vi.mock("~/db.server", () => ({ db: { product: { findMany: () => products() } } }));
vi.mock("~/utils/logger.server", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../app/services/direct-translation.server", () => ({
  getDictionary: vi.fn(),
  isDirectTranslationsAvailable: vi.fn(async () => false),
}));

import { chatTurns, costFromExtensions, factsMarkdown, judgeQuestion, type FactsAnswer } from "../../app/services/messages/probes/facts-probe.shared";
import { runFactsProbe } from "../../app/services/messages/probes/facts-probe.server";
import { bufferingVerdict, classifyDelay, clampInt, runProxySequence, summarizeProxy, type ProxyMeasurement, type ProxyStep } from "../../app/services/messages/probes/proxy-timing-probe.shared";
import { activeProbeRequests, handleProxyTimingProbe } from "../../app/services/messages/probes/proxy-timing-endpoint.server";
import "@shopify/shopify-api/adapters/web-api";
// @ts-expect-error the library's signature check has no public type at this path
import { validateHmac } from "../../node_modules/@shopify/shopify-api/dist/esm/lib/utils/hmac-validator.mjs";
import { directUrl, measure, probeUrl, runProxyTimingProbe } from "../../app/services/messages/probes/proxy-timing-probe.server";
import { loader } from "../../app/routes/proxy.dynamic-translations";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  auth.mockReset();
});

const answer = (nodes: FactsAnswer["nodes"], errors: string[] = []): FactsAnswer => ({ nodes, errors, cost: null, ms: 1 });
const judge = (kind: Parameters<typeof judgeQuestion>[0]["kind"], a: FactsAnswer) => judgeQuestion({ id: "q", label: "q", kind, answer: a }).verdict;

describe("facts verdicts", () => {
  it("is refused only on an error, and never reads an empty answer as no", () => {
    expect(judge("store", answer([], ["Field 'x' doesn't exist"]))).toBe("refused");
    expect(judge("store", { ...answer([]), transport: "HTTP 503" })).toBe("inconclusive");
    expect(judge("store", answer([]))).toBe("inconclusive");
    expect(judge("store", answer([{ onlineStoreUrl: null }]))).toBe("inconclusive");
    expect(judge("variantPrice", answer([{ variants: { nodes: [{ contextualPricing: { price: null } }] } }]))).toBe("inconclusive");
    expect(judge("productPrice", answer([{ contextualPricing: null }]))).toBe("inconclusive");
    expect(judge("translations", answer([{ translations: [] }]))).toBe("inconclusive");
    expect(judge("published", answer([{ publishedInContext: false }]))).toBe("yes");
    expect(judge("inventory", answer([{ variants: { nodes: [{ inventoryQuantity: 0, inventoryPolicy: "DENY" }] } }]))).toBe("yes");
  });

  it("derives chat turns from the restore rate", () => {
    const cost = costFromExtensions({ cost: { requestedQueryCost: 100, actualQueryCost: 50, throttleStatus: { maximumAvailable: 2000, restoreRate: 100 } } });
    expect(chatTurns(cost)).toMatchObject({ sustainedPerMinute: 120, burst: 20 });
    expect(chatTurns(null)?.sustainedPerMinute).toBeNull();
    expect(factsMarkdown({ generatedAt: "t", sampled: 1, foreignLocale: null, incomplete: false, questions: [], turns: null })).toContain("not measured");
  });

  it("refuses outside development and says when nothing is cached", async () => {
    const admin = { graphql: vi.fn() };
    vi.stubEnv("APP_ENV", "production");
    const refused = (await runFactsProbe({ admin, session: { shop: "s" } })) as { init?: { status?: number } };
    expect(refused.init?.status).toBe(403);
    vi.stubEnv("APP_ENV", "development");
    const empty = (await runFactsProbe({ admin, session: { shop: "s" } })) as { data: { error?: string } };
    expect(empty.data.error).toContain("No ACTIVE product");
    expect(admin.graphql).not.toHaveBeenCalled();
  });
});

describe("facts: who may say refused", () => {
  const facts = async (graphql: (q: string) => Promise<unknown>) => {
    vi.stubEnv("APP_ENV", "development");
    products.mockResolvedValue([{ id: "gid://shopify/Product/1" }]);
    const res = (await runFactsProbe({ admin: { graphql }, session: { shop: "s" } })) as { data: { report: any } };
    products.mockResolvedValue([]);
    return res.data.report;
  };

  it.each([
    ["a thrown 503", new Response(null, { status: 503 }), "HTTP 503"],
    ["a thrown 429", Object.assign(new Error("x"), { response: { code: 429 } }), "HTTP 429"],
    ["a network error", new Error("fetch failed"), "fetch failed"],
  ])("%s is inconclusive and marks the report incomplete", async (_n, error, why) => {
    const report = await facts(async () => Promise.reject(error));
    expect(report.questions.map((q: any) => q.verdict)).not.toContain("refused");
    expect(report.questions[0]).toMatchObject({ verdict: "inconclusive", why: `not answered: ${why}` });
    expect(report.incomplete).toBe(true);
  });

  it("is refused on Shopify's own GraphQL error", async () => {
    const refusal = Object.assign(new Error("g"), { body: { errors: { graphQLErrors: [{ message: "Field 'x' doesn't exist" }] } } });
    const report = await facts(async (q) => (q.includes("factsLocales") ? { json: async () => ({ data: { shopLocales: [] } }) } : Promise.reject(refusal)));
    expect(report.questions[0].verdict).toBe("refused");
    expect(report.incomplete).toBe(false);
  });

  const graphqlError = (message: string, code?: string) =>
    Object.assign(new Error(message), { body: { errors: { graphQLErrors: [{ message, extensions: code ? { code } : {} }] } } });
  const only = (error: unknown) => async (q: string) =>
    q.includes("factsLocales") ? { json: async () => ({ data: { shopLocales: [] } }) } : Promise.reject(error);

  it.each([
    ["TIMEOUT", "Timeout"],
    ["SERVICE_UNAVAILABLE", "Something went wrong"],
    [undefined, "Something went wrong"],
  ])("%s says nothing about the field", async (code, message) => {
    const report = await facts(only(graphqlError(message, code)));
    expect(report.questions[0]).toMatchObject({ verdict: "inconclusive", unanswered: true });
    expect(report.incomplete).toBe(true);
  });

  it("says a too expensive query is not forbidden", async () => {
    const report = await facts(only(graphqlError("Query cost exceeds the limit", "MAX_COST_EXCEEDED")));
    expect(report.questions[0].why).toContain("too expensive, not forbidden");
  });

  it.each([
    ["ACCESS_DENIED", "Access denied"],
    ["undefinedField", "Field 'x' doesn't exist on type 'Product'"],
    ["argumentNotAccepted", "Field 'x' doesn't accept argument 'context'"],
  ])("%s is a refusal", async (code, message) => {
    const report = await facts(only(graphqlError(message, code)));
    expect(report.questions[0].verdict).toBe("refused");
  });

  it.each([{ data: null }, { data: {} }])("treats a missing data.nodes (%o) as unanswered", async (body) => {
    const report = await facts(async (q) => ({ json: async () => (q.includes("factsLocales") ? { data: { shopLocales: [] } } : body) }));
    expect(report.questions[0]).toMatchObject({ verdict: "inconclusive", unanswered: true });
    expect(report.incomplete).toBe(true);
  });

  it("marks cost and turns incomplete when one question went unanswered", async () => {
    const node = { onlineStoreUrl: "u" };
    const report = await facts(async (q) => {
      if (q.includes("factsInventory")) throw new Response(null, { status: 502 });
      return { json: async () => ({ data: q.includes("factsLocales") ? { shopLocales: [] } : { nodes: [node] }, extensions: { cost: { requestedQueryCost: 10, actualQueryCost: 5, throttleStatus: { restoreRate: 100, maximumAvailable: 1000 } } } }) };
    });
    expect(report.incomplete).toBe(true);
    expect(report.turns.note).toContain("INCOMPLETE");
  });
});

const url = (q: string) => `https://app.test/proxy/dynamic-translations?${q}`;
const call = (q: string, init?: RequestInit) => loader({ request: new Request(url(q), init), params: {}, context: {} } as never);

describe("proxy branch", () => {
  it("is not active outside development", async () => {
    vi.stubEnv("APP_ENV", "production");
    auth.mockResolvedValue({ session: undefined });
    const res = (await call("cp_probe=timing&mode=echo")) as { data: { available: boolean } };
    expect(res.data.available).toBe(false);
  });

  it("does nothing before authentication succeeded", async () => {
    vi.stubEnv("APP_ENV", "development");
    auth.mockRejectedValue(new Response(null, { status: 400 }));
    await expect(call("cp_probe=timing&mode=echo")).rejects.toMatchObject({ status: 400 });
  });

  it("echoes names only", async () => {
    vi.stubEnv("APP_ENV", "development");
    auth.mockResolvedValue({ session: { shop: "s" } });
    const res = (await call("cp_probe=timing&mode=echo&signature=GUARD-SIG&path_prefix=%2Fapps%2Fcontentpilot", {
      headers: { Cookie: "cp_probe_cookie=GUARD-COOKIE; other=GUARD-OTHER", "X-Forwarded-For": "GUARD-IP" },
    })) as Response;
    expect(res.headers.get("cache-control")).toContain("no-transform");
    const text = await res.text();
    expect(text).not.toContain("GUARD");
    expect(JSON.parse(text).echo).toMatchObject({ cookieArrived: true, probeCookieArrived: true, pathPrefix: "/apps/contentpilot" });
  });

  it("repeats the environment check in the handler", async () => {
    vi.stubEnv("APP_ENV", "production");
    expect((await handleProxyTimingProbe(new Request(url("mode=echo")))).status).toBe(403);
  });

  it("clamps, caps concurrency and frees slots on abort", async () => {
    expect(clampInt("999999", 0, 90_000, 0)).toBe(90_000);
    expect(clampInt("-5", 0, 90_000, 0)).toBe(0);
    expect(clampInt("x", 1, 20, 6)).toBe(6);
    vi.stubEnv("APP_ENV", "development");
    const controllers = [1, 2, 3, 4].map(() => new AbortController());
    const pending = controllers.map((c) => handleProxyTimingProbe(new Request(url("mode=delay&ms=999999"), { signal: c.signal })));
    expect(activeProbeRequests()).toBe(4);
    expect((await handleProxyTimingProbe(new Request(url("mode=echo")))).status).toBe(429);
    controllers.forEach((c) => c.abort());
    await Promise.all(pending);
    expect(activeProbeRequests()).toBe(0);
  });

  it("streams padded lines and releases the slot when done or cancelled", async () => {
    vi.stubEnv("APP_ENV", "development");
    const res = await handleProxyTimingProbe(new Request(url("mode=stream&chunks=3&gap=1")));
    const text = await res.text();
    expect(text.match(/chunk=\d\/3 serverMs=\d+/g)).toHaveLength(3);
    expect(text.split("\n")[0].length).toBe(2047);
    expect(activeProbeRequests()).toBe(0);
    const other = await handleProxyTimingProbe(new Request(url("mode=stream&chunks=20&gap=1500")));
    await other.body!.cancel();
    expect(activeProbeRequests()).toBe(0);
  });
});

const m = (over: Partial<ProxyMeasurement>): ProxyMeasurement => ({
  step: "delay",
  localePrefix: "",
  status: 200,
  ok: true,
  totalMs: 1000,
  firstByteMs: 100,
  contentEncoding: null,
  chunkArrivalsMs: [],
  note: "",
  ...over,
});

describe("proxy verdicts", () => {
  it("tells buffered from streamed", () => {
    expect(bufferingVerdict([100, 1100, 2100, 3100, 4100, 5100], 6, 1000)).toBe("streamed");
    expect(bufferingVerdict([5100, 5105], 6, 1000)).toBe("buffered");
    expect(bufferingVerdict([100, 2100], 6, 1000)).toBe("inconclusive");
    expect(bufferingVerdict([], 6, 1000)).toBe("inconclusive");
  });

  it("builds the storefront url with a locale prefix", () => {
    expect(probeUrl("shop.example.com", "fr", "locale")).toBe("https://shop.example.com/fr/apps/contentpilot/dynamic-translations?cp_probe=timing&mode=echo");
  });

  it("reports the password redirect and never follows it", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 302, headers: { location: "https://shop.example.com/password" } }));
    vi.stubGlobal("fetch", fetchMock);
    const r = await measure("https://shop.example.com/x", { step: "echo", localePrefix: "" }, "shop.example.com", 1000);
    expect(r.note).toContain("password protected");
    expect(r.ok).toBe(false);
    expect((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].redirect).toBe("manual");
  });

  it("does not take a foreign 200 page for the probe answer and masks the domain", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html></html>", { status: 200 })));
    expect((await measure("u", { step: "echo", localePrefix: "" }, "d", 1000)).ok).toBe(false);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<title>shop.example.com down</title>", { status: 502 })));
    expect((await measure("u", { step: "delay", localePrefix: "" }, "shop.example.com", 1000)).note).toBe("status 502: <shop-domain> down");
  });

  it("refuses outside development and unknown delays", async () => {
    const admin = { graphql: vi.fn() };
    const run = async (fields: Record<string, string>) => {
      const fd = new FormData();
      for (const [k, v] of Object.entries(fields)) fd.set(k, v);
      return ((await runProxyTimingProbe({ admin, session: { shop: "s" }, formData: fd })) as { init?: { status?: number } }).init?.status;
    };
    vi.stubEnv("APP_ENV", "production");
    expect(await run({ step: "echo" })).toBe(403);
    vi.stubEnv("APP_ENV", "development");
    expect(await run({ step: "delay", delay: "600" })).toBe(400);
    expect(admin.graphql).not.toHaveBeenCalled();
  });
});

const echoOk = m({ step: "echo", echo: { headerNames: [], cookieArrived: false, probeCookieArrived: false, queryNames: [], pathPrefix: null } });
const dm = (delaySeconds: number, over: Partial<ProxyMeasurement> = {}) => m({ delaySeconds, totalMs: delaySeconds * 1000 + 100, ...over });

/** A run where the answer to a delay step is scripted per attempt. */
async function sequence(delay: (seconds: number, attempt: number) => ProxyMeasurement | Error, echo: ProxyMeasurement = echoOk) {
  const seen = new Map<number, number>();
  const calls: ProxyStep[] = [];
  const all = await runProxySequence(
    async (step, seconds) => {
      calls.push(step);
      if (step === "echo") return echo;
      if (step !== "delay") return m({ step });
      const n = (seen.get(seconds!) ?? 0) + 1;
      seen.set(seconds!, n);
      const out = delay(seconds!, n);
      if (out instanceof Error) throw out;
      return out;
    },
    { stopped: () => false, onResults: () => undefined },
  );
  return { all, calls, text: summarizeProxy(all).join("\n") };
}

describe("proxy run", () => {
  it("does not call a failure after the full delay a cut-off", async () => {
    const { text } = await sequence((s) => (s < 11 ? dm(s) : dm(s, { ok: false, status: 500, totalMs: 11_100, note: "status 500" })));
    expect(text).not.toContain("Cut off");
    expect(text).toContain("failed after the full delay (app error?)");
  });

  it("names a likely limit just above the last passed delay", async () => {
    const { text } = await sequence((s) => (s < 11 ? dm(s) : dm(s, { ok: false, status: 504, totalMs: 9_300, note: "status 504" })));
    expect(text).toContain("likely limit about 9 s");
  });

  it.each([
    ["a redeploy 502 after 0.2 s", { status: 502, totalMs: 200, note: "status 502" }],
    ["a 429 after 0.1 s", { status: 429, totalMs: 100, note: "status 429" }],
    ["a 301 to the custom domain", { status: 301, totalMs: 150, note: "redirect (301) to path /x" }],
    ["another app's answer", { status: 200, totalMs: 300, note: "200, but not the probe's answer" }],
  ])("does not call %s a cut-off", async (_n, over) => {
    const { text } = await sequence((s) => (s < 11 ? dm(s) : dm(s, { ok: false, ...over })));
    expect(text).not.toContain("Cut off");
    expect(text).not.toContain("came through; nothing longer");
    expect(text).toContain("INCONCLUSIVE at 11 s");
  });

  it("believes a cut-off only twice, and shows both attempts", async () => {
    const { text, all } = await sequence((s) => (s < 11 ? dm(s) : dm(s, { ok: false, status: 504, totalMs: 10_100, note: "status 504" })));
    expect(all.filter((r) => r.delaySeconds === 11)).toHaveLength(2);
    expect(text).toContain("Cut off at 11 s, twice: status 504 after 10.1 s");
    expect(classifyDelay(dm(11, { ok: false, status: 504, totalMs: 9_100 }), 9)).toBe("inconclusive");
    expect(classifyDelay(dm(11, { ok: false, status: 502, totalMs: 40_000 }), 9)).toBe("inconclusive");
  });

  it("goes on when the repeat passes", async () => {
    const { text } = await sequence((s, n) => (s === 11 && n === 1 ? dm(s, { ok: false, status: 502, totalMs: 10_500, note: "x" }) : dm(s)));
    expect(text).toContain("11 s failed once and passed");
    expect(text).toContain("came through; nothing longer than 61 s was tried");
  });

  it("records a failed request to our own app as inconclusive", async () => {
    const { text } = await sequence((s) => (s < 5 ? dm(s) : new Error("HTTP 502")));
    expect(text).toContain("INCONCLUSIVE at 5 s");
    expect(text).toContain("our own app failed: HTTP 502");
    expect(text).not.toContain("nothing longer");
  });

  it("stops unless the echo is OK", async () => {
    const { calls, text } = await sequence((s) => dm(s), m({ step: "echo", ok: false, status: 302, note: "storefront is password protected (redirect to /password)" }));
    expect(calls).toEqual(["echo"]);
    expect(text).toContain("INCONCLUSIVE");
    expect(text).toContain("password protected");
  });

  it("words buffering by the control", () => {
    const late = m({ step: "stream", chunkArrivalsMs: [5100] });
    const lines = (direct: ProxyMeasurement) => summarizeProxy([echoOk, late, direct]).join("\n");
    expect(lines(m({ step: "direct", chunkArrivalsMs: [100, 1100, 2100, 3100, 4100, 5100] }))).toContain("through Shopify's proxy");
    expect(lines(m({ step: "direct", chunkArrivalsMs: [5100] }))).toContain("NOT Shopify's proxy alone");
    expect(lines(m({ step: "direct", ok: false, status: 400 }))).toContain("between our server and the client");
  });

  it("signs the control request the way the app proxy does, with no secret in the url", async () => {
    const built = new URL(directUrl("https://app.test/", "s.example.com", "SECRET"));
    expect(built.pathname).toBe("/proxy/dynamic-translations");
    expect(built.toString()).not.toContain("SECRET");
    const check = validateHmac({ apiSecretKey: "SECRET" } as never);
    await expect(check(built.searchParams as never, { signator: "appProxy" })).resolves.toBe(true);
  });

  it("prints only the path of a redirect and refuses an early delay answer", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 301, headers: { location: "https://custom.example.com/de/x?a=1" } })));
    expect((await measure("u", { step: "echo", localePrefix: "" }, "shop.example.com", 1000)).note).toBe("redirect (301) to path /de/x");
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"ok":true}')));
    expect((await measure("u", { step: "delay", delaySeconds: 5, localePrefix: "" }, "d", 1000)).ok).toBe(false);
  });

  it("holds no slot for a HEAD stream request", async () => {
    vi.stubEnv("APP_ENV", "development");
    for (let i = 0; i < 6; i++) {
      const res = await handleProxyTimingProbe(new Request(url("mode=stream&chunks=3&gap=1"), { method: "HEAD" }));
      expect(res.status).toBe(200);
    }
    expect(activeProbeRequests()).toBe(0);
  });
});
