/**
 * Admin side of the app proxy timing probe (M1), dev build only, `probe=proxy`.
 * One POST = one measurement: it fetches the shop's OWN storefront through the
 * proxy, so the client can show progress and stop at the first cut-off.
 */
import { createHmac } from "node:crypto";
import { data as json } from "react-router";
import { fetchPrimaryDomain } from "../../../utils/shop-domain.server";
import { publicFetch } from "../../../utils/public-fetch.server";
import { readResponseCapped } from "../../seo/capped-body.server";
import {
  DELAY_SECONDS,
  PROBE_COOKIE,
  PROBE_QUERY,
  STREAM_CHUNKS,
  STREAM_GAP_MS,
  type EchoAnswer,
  type ProxyMeasurement,
  type ProxyStep,
} from "./proxy-timing-probe.shared";

/** [app_proxy] prefix/subpath of both TOMLs. */
const PROXY_PATH = "/apps/contentpilot/dynamic-translations";

type Admin = { graphql: (query: string, options?: unknown) => Promise<{ json: () => Promise<any> }> };

const LOCALES = `#graphql
  query proxyProbeLocales { shopLocales { locale primary published } }`;

export function probeUrl(domain: string, localePrefix: string, step: ProxyStep, delaySeconds?: number): string {
  const params = new URLSearchParams({ [PROBE_QUERY]: "timing" });
  if (step === "stream" || step === "direct") {
    params.set("mode", "stream");
    params.set("chunks", String(STREAM_CHUNKS));
    params.set("gap", String(STREAM_GAP_MS));
  } else if (step === "delay") {
    params.set("mode", "delay");
    params.set("ms", String((delaySeconds ?? 1) * 1000));
  } else params.set("mode", "echo");
  return `https://${domain}${localePrefix ? `/${localePrefix}` : ""}${PROXY_PATH}?${params}`;
}

/**
 * Sign query parameters the way Shopify's app proxy does, so the control request
 * passes the same verification. Secret and signature stay on the server.
 */
export function signProxyParams(params: URLSearchParams, secret: string): URLSearchParams {
  const grouped = new Map<string, string[]>();
  for (const [key, value] of params) grouped.set(key, [...(grouped.get(key) ?? []), value]);
  const message = [...grouped]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, values]) => `${key}=${values.join(",")}`)
    .join("");
  const signed = new URLSearchParams(params);
  signed.set("signature", createHmac("sha256", secret).update(message).digest("hex"));
  return signed;
}

/** The same stream, asked of our own app URL instead of the storefront. */
export function directUrl(appUrl: string, shop: string, secret: string, nowMs: number = Date.now()): string {
  const params = new URL(probeUrl("x.invalid", "", "direct")).searchParams;
  params.set("shop", shop);
  params.set("logged_in_customer_id", "");
  params.set("path_prefix", "/apps/contentpilot");
  params.set("timestamp", String(Math.trunc(nowMs / 1000)));
  return `${appUrl.replace(/\/+$/, "")}/proxy/dynamic-translations?${signProxyParams(params, secret)}`;
}

/** Most that is read of a probe answer. */
const MAX_PROBE_BODY_BYTES = 256 * 1024;

/** The `<title>` text, found in one pass over the start of the page. */
function pageTitle(body: string): string {
  const head = body.slice(0, 64 * 1024);
  const open = /<title\b/i.exec(head);
  const from = open ? head.indexOf(">", open.index) + 1 : 0;
  if (!from) return "";
  const close = /<\/title>/gi;
  close.lastIndex = from;
  const end = close.exec(head);
  return end ? head.slice(from, end.index).trim() : "";
}

export async function measure(
  url: string,
  base: Pick<ProxyMeasurement, "step" | "delaySeconds" | "localePrefix">,
  domain: string,
  timeoutMs: number,
  fetchImpl?: typeof fetch,
): Promise<ProxyMeasurement> {
  const at = Date.now();
  const result: ProxyMeasurement = {
    ...base,
    status: null,
    ok: false,
    totalMs: 0,
    firstByteMs: null,
    contentEncoding: null,
    chunkArrivalsMs: [],
    note: "",
  };
  const mask = (s: string) => s.split(domain).join("<shop-domain>");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await (fetchImpl ?? fetch)(url, {
      redirect: "manual",
      signal: controller.signal,
      headers: { "User-Agent": "ContentPilot-ProxyProbe", Cookie: `${PROBE_COOKIE}=1` },
    });
    result.status = response.status;
    // Includes the address check of `publicFetch` (normally a few ms).
    result.firstByteMs = Date.now() - at;
    result.contentEncoding = response.headers.get("content-encoding");
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400) {
      // The PATH only: a redirect may name the shop's other domain.
      const path = location ? new URL(location, "https://x.invalid").pathname : "nowhere";
      result.note = path.startsWith("/password")
        ? "storefront is password protected (redirect to /password)"
        : `redirect (${response.status}) to path ${mask(path)}`;
      return result;
    }
    // The arrival times are taken on the way into the capped read.
    const timed = response.body?.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, out) {
          result.chunkArrivalsMs.push(Date.now() - at);
          out.enqueue(chunk);
        },
      }),
    );
    const read = await readResponseCapped(new Response(timed ?? null), MAX_PROBE_BODY_BYTES, controller, {
      idleMs: timeoutMs,
      totalMs: timeoutMs,
    });
    if (!read) throw new Error("the connection ended before the answer was complete");
    const body = read.text;
    if (response.status !== 200) {
      const title = pageTitle(body);
      result.note = `status ${response.status}${title ? `: ${mask(title).slice(0, 120)}` : ""}`;
      return result;
    }
    // A 200 is only a success if it is OUR answer and complete; a themed error or
    // password page also answers 200.
    if (base.step === "stream" || base.step === "direct") {
      const lines = body.match(/chunk=\d+\/\d+/g)?.length ?? 0;
      result.ok = lines === STREAM_CHUNKS;
      if (!result.ok) result.note = `${lines} of ${STREAM_CHUNKS} chunks arrived`;
    } else {
      let parsed: { ok?: boolean; echo?: EchoAnswer } | null = null;
      try {
        parsed = JSON.parse(body);
      } catch {
        parsed = null;
      }
      result.ok = parsed?.ok === true;
      if (parsed?.echo) result.echo = parsed.echo;
      if (!result.ok) result.note = "200, but not the probe's answer (is this the dev build behind the proxy?)";
      // An answer faster than the delay did not come from a probe that waited.
      if (result.ok && base.step === "delay" && Date.now() - at < (base.delaySeconds ?? 0) * 1000) {
        result.ok = false;
        result.note = "answered before the requested delay had passed";
      }
    }
    return result;
  } catch (error) {
    result.note = controller.signal.aborted ? `no complete answer within ${timeoutMs / 1000} s` : mask(error instanceof Error ? error.message : String(error));
    return result;
  } finally {
    clearTimeout(timer);
    result.totalMs = Date.now() - at;
  }
}

export async function runProxyTimingProbe({
  admin: rawAdmin,
  session,
  formData,
}: {
  admin: { graphql: unknown };
  session: { shop: string };
  formData: FormData;
}) {
  if (process.env.APP_ENV !== "development") return json({ error: "Probes run on the dev app only." }, { status: 403 });
  const admin = rawAdmin as Admin;

  const step = String(formData.get("step") ?? "") as ProxyStep;
  if (!["echo", "locale", "stream", "direct", "delay"].includes(step)) return json({ error: "Unknown step." }, { status: 400 });
  const delaySeconds = step === "delay" ? Number(formData.get("delay")) : undefined;
  if (step === "delay" && !DELAY_SECONDS.includes(delaySeconds as (typeof DELAY_SECONDS)[number])) {
    return json({ error: "Delay is not in the fixed list." }, { status: 400 });
  }

  if (step === "direct") {
    const appUrl = (process.env.SHOPIFY_APP_URL ?? "").trim();
    const secret = (process.env.SHOPIFY_API_SECRET ?? "").trim();
    if (!appUrl || !secret) return json({ error: "SHOPIFY_APP_URL or the app secret is not set." }, { status: 500 });
    const measurement = await measure(
      directUrl(appUrl, session.shop, secret),
      { step, localePrefix: "" },
      new URL(appUrl).host,
      (STREAM_CHUNKS + 30) * 1000,
    );
    return json({ measurement });
  }

  const domain = await fetchPrimaryDomain(admin as never, session.shop);
  let localePrefix = "";
  if (step === "locale") {
    const response = await admin.graphql(LOCALES);
    const body = await response.json();
    const locale = (body?.data?.shopLocales as Array<{ locale: string; primary: boolean; published: boolean }> | undefined)?.find(
      (l) => !l.primary && l.published,
    )?.locale;
    if (!locale) {
      const measurement: ProxyMeasurement = {
        step,
        localePrefix: "",
        status: null,
        ok: false,
        totalMs: 0,
        firstByteMs: null,
        contentEncoding: null,
        chunkArrivalsMs: [],
        note: "the shop has no published second language, so there is no prefixed URL",
      };
      return json({ measurement });
    }
    localePrefix = locale.toLowerCase();
  }

  const measurement = await measure(
    probeUrl(domain, localePrefix, step, delaySeconds),
    { step, delaySeconds, localePrefix },
    domain,
    ((delaySeconds ?? STREAM_CHUNKS) + 30) * 1000,
    // The storefront address is the shop's; `direct` above is our own app.
    publicFetch,
  );
  return json({ measurement });
}
