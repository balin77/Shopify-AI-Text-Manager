/**
 * The one door for server-side requests to an address that a shop, a redirect
 * or a sitemap entry decides: every hop must be a public host, by name AND by
 * DNS resolution, on the scheme's default port. The host is checked right before
 * each request.
 */

import { isIP } from "node:net";
import { isPrivateOrLoopbackHost } from "./private-host";
import { isPubliclyRoutableAddress } from "../services/messages/mail-host.server";

export type LookupImpl = (hostname: string) => Promise<string[]>;

export const PUBLIC_FETCH_DNS_TIMEOUT_MS = 5_000;
/** Followed redirects per request (the global fetch allows 20). */
export const PUBLIC_FETCH_MAX_REDIRECTS = 5;
export const PUBLIC_HOST_CACHE_MS = 60_000;
export const PUBLIC_HOST_CACHE_MAX = 500;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const systemLookup: LookupImpl = async (hostname) => {
  const { promises } = await import("node:dns");
  const records = await promises.lookup(hostname, { all: true });
  return records.map((r) => r.address);
};

/** True when `hostname` (as `URL.hostname` gives it) may be requested. Fails
 *  closed; an abort of `signal` rejects with its reason. */
export async function isPublicHost(
  hostname: string,
  {
    lookupImpl = systemLookup,
    timeoutMs = PUBLIC_FETCH_DNS_TIMEOUT_MS,
    signal,
  }: { lookupImpl?: LookupImpl; timeoutMs?: number; signal?: AbortSignal | null } = {},
): Promise<boolean> {
  if (!hostname || isPrivateOrLoopbackHost(hostname)) return false;
  // IPv6 literals carry brackets in `URL.hostname`.
  const bare = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  if (isIP(bare)) return isPubliclyRoutableAddress(bare);

  signal?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const addresses = await Promise.race([
      lookupImpl(bare),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("dns_timeout")), timeoutMs);
        onAbort = () => reject(signal?.reason);
        signal?.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
    return addresses.length > 0 && addresses.every(isPubliclyRoutableAddress);
  } catch {
    signal?.throwIfAborted();
    return false;
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

/** Says neither which address a name resolved to nor why it was refused. */
export class PublicFetchRefused extends Error {
  constructor(
    readonly reason: "url" | "protocol" | "port" | "host" | "redirects",
    readonly host: string,
  ) {
    super(
      reason === "redirects"
        ? `Request refused: too many redirects (last host: ${host})`
        : `Request refused: not a public address that can be requested: ${host || "(invalid URL)"}`,
    );
    this.name = "PublicFetchRefused";
  }
}

export interface PublicFetchOptions {
  allowHttp?: boolean;
  lookupImpl?: LookupImpl;
  fetchImpl?: typeof fetch;
  dnsTimeoutMs?: number;
  now?: () => number;
}

export function createPublicFetch(options: PublicFetchOptions = {}): typeof fetch {
  const { allowHttp = false, lookupImpl, dnsTimeoutMs, now = Date.now } = options;
  /** Positive answers only, so a failure is asked again. */
  const publicUntil = new Map<string, number>();

  const assertAllowed = async (url: URL, signal?: AbortSignal | null) => {
    if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) {
      throw new PublicFetchRefused("protocol", url.hostname);
    }
    // `port` is empty for the scheme's own one; a storefront uses no other.
    if (url.port) throw new PublicFetchRefused("port", url.hostname);
    const host = url.hostname;
    if ((publicUntil.get(host) ?? 0) > now()) return;
    if (!(await isPublicHost(host, { lookupImpl, timeoutMs: dnsTimeoutMs, signal }))) {
      throw new PublicFetchRefused("host", host);
    }
    publicUntil.delete(host);
    if (publicUntil.size >= PUBLIC_HOST_CACHE_MAX) publicUntil.delete(publicUntil.keys().next().value as string);
    publicUntil.set(host, now() + PUBLIC_HOST_CACHE_MS);
  };

  const parse = (value: string, base?: URL): URL => {
    try {
      return new URL(value, base);
    } catch {
      throw new PublicFetchRefused("url", "");
    }
  };

  const publicFetchImpl = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    // A Request carries method and headers this function would drop.
    if (typeof input !== "string" && !(input instanceof URL)) {
      throw new TypeError("publicFetch takes a URL, not a Request");
    }
    const doFetch = options.fetchImpl ?? globalThis.fetch;
    const method = (init.method ?? "GET").toUpperCase();
    let headers = init.headers;
    let current = parse(String(input));

    for (let hop = 0; ; hop++) {
      init.signal?.throwIfAborted();
      await assertAllowed(current, init.signal);
      init.signal?.throwIfAborted();

      const res = await doFetch(current.toString(), { ...init, headers, redirect: "manual" });
      if (!res.url) Object.defineProperty(res, "url", { value: current.toString(), configurable: true });

      if (init.redirect === "manual" || !REDIRECT_STATUSES.has(res.status)) return res;
      const location = res.headers.get("location");
      if (!location) return res;

      void res.body?.cancel().catch(() => {});
      if (init.redirect === "error" || (method !== "GET" && method !== "HEAD")) {
        throw new PublicFetchRefused("redirects", current.hostname);
      }
      if (hop >= PUBLIC_FETCH_MAX_REDIRECTS) throw new PublicFetchRefused("redirects", current.hostname);

      const next = parse(location, current);
      if (next.origin !== current.origin && headers) {
        const stripped = new Headers(headers);
        stripped.delete("authorization");
        stripped.delete("cookie");
        headers = stripped;
      }
      current = next;
    }
  };

  return publicFetchImpl as typeof fetch;
}

export const publicFetch: typeof fetch = createPublicFetch();
