// @vitest-environment node
/** Every hop of a storefront request must be a public address. */

import { describe, expect, it, vi } from "vitest";
import {
  createPublicFetch,
  isPublicHost,
  PublicFetchRefused,
  PUBLIC_FETCH_MAX_REDIRECTS,
  PUBLIC_HOST_CACHE_MS,
} from "~/utils/public-fetch.server";

const PUBLIC = "93.184.216.34";
const dns: Record<string, string[]> = {
  "shop.example": [PUBLIC],
  "other.example": [PUBLIC, "2606:2800:220:1:248:1893:25c8:1946"],
  "inner.example": ["10.0.0.5"],
  "mixed.example": [PUBLIC, "192.168.0.2"],
  "empty.example": [],
};
const lookupImpl = async (host: string) => {
  if (!(host in dns)) throw new Error("ENOTFOUND");
  return dns[host];
};

/** url -> [status, location?] */
function server(routes: Record<string, [number, string?]>) {
  return vi.fn(async (url: string, _init?: RequestInit) => {
    const [status, location] = routes[url] ?? [200];
    return new Response(status >= 300 && status < 400 ? null : "ok", {
      status,
      headers: location ? { location } : {},
    });
  });
}
const make = (routes: Record<string, [number, string?]> = {}, extra: Parameters<typeof createPublicFetch>[0] = {}) => {
  const fetchImpl = server(routes);
  return { fetchImpl, f: createPublicFetch({ lookupImpl, fetchImpl: fetchImpl as unknown as typeof fetch, ...extra }) };
};

describe("isPublicHost", () => {
  it.each([["shop.example"], ["other.example"], [PUBLIC], ["192.0.78.24"], ["[2606:2800:220:1:248:1893:25c8:1946]"]])("passes %s", async (h) => {
    expect(await isPublicHost(h, { lookupImpl })).toBe(true);
  });

  it.each([
    ["127.0.0.1"], ["10.1.2.3"], ["192.0.0.8"], ["192.0.2.1"], ["[::1]"], ["224.0.0.1"], ["localhost"], ["a.localhost"], [""],
    ["inner.example"], ["mixed.example"], ["empty.example"], ["missing.example"],
  ])("refuses %s", async (h) => {
    expect(await isPublicHost(h, { lookupImpl })).toBe(false);
  });

  it("refuses a lookup that does not answer in time", async () => {
    expect(await isPublicHost("slow.example", { lookupImpl: () => new Promise(() => {}), timeoutMs: 5 })).toBe(false);
  });
});

describe("publicFetch", () => {
  it("requests a public host and reports the url", async () => {
    const { f, fetchImpl } = make();
    const res = await f("https://shop.example/a");
    expect(res.status).toBe(200);
    expect(res.url).toBe("https://shop.example/a");
    expect(fetchImpl.mock.calls[0][1]?.redirect).toBe("manual");
  });

  it.each([
    ["https://inner.example/"], ["https://mixed.example/"], ["https://missing.example/"],
    ["https://127.0.0.1/"], ["http://shop.example/"], ["file:///etc/hosts"], ["not a url"],
  ])("refuses %s without requesting it", async (url) => {
    const { f, fetchImpl } = make();
    await expect(f(url)).rejects.toBeInstanceOf(PublicFetchRefused);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("allows http only when asked", async () => {
    const { f } = make({}, { allowHttp: true });
    expect((await f("http://shop.example/")).status).toBe(200);
  });

  it("uses the scheme's default port only", async () => {
    const { f, fetchImpl } = make({ "https://shop.example/r": [302, "https://shop.example:8443/x"] }, { allowHttp: true });
    await expect(f("http://shop.example:8080/")).rejects.toBeInstanceOf(PublicFetchRefused);
    await expect(f("https://shop.example/r")).rejects.toBeInstanceOf(PublicFetchRefused);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect((await f("https://shop.example:443/")).status).toBe(200);
  });

  it("gives the same message for a private and an unresolvable name", async () => {
    const { f } = make();
    const message = (url: string, host: string) => f(url).catch((e: Error) => e.message.replace(host, "X"));
    const priv = await message("https://inner.example/", "inner.example");
    expect(priv).toBe(await message("https://missing.example/", "missing.example"));
    expect(priv).not.toContain("10.0.0.5");
  });

  it("follows a chain and reports the last hop", async () => {
    const { f, fetchImpl } = make({
      "https://shop.example/a": [301, "/b"],
      "https://shop.example/b": [302, "https://other.example/c"],
    });
    const res = await f("https://shop.example/a", { redirect: "follow" });
    expect(res.status).toBe(200);
    expect(res.url).toBe("https://other.example/c");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("never requests a redirect target that is not public", async () => {
    const { f, fetchImpl } = make({ "https://shop.example/a": [302, "https://inner.example/x"] });
    await expect(f("https://shop.example/a")).rejects.toMatchObject({ reason: "host", host: "inner.example" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("stops at the redirect cap", async () => {
    const { f, fetchImpl } = make({ "https://shop.example/loop": [302, "/loop"] });
    await expect(f("https://shop.example/loop")).rejects.toMatchObject({ reason: "redirects" });
    expect(fetchImpl).toHaveBeenCalledTimes(PUBLIC_FETCH_MAX_REDIRECTS + 1);
  });

  it("does not follow with redirect: manual", async () => {
    const { f, fetchImpl } = make({ "https://shop.example/a": [302, "https://inner.example/"] });
    expect((await f("https://shop.example/a", { redirect: "manual" })).status).toBe(302);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not follow for a method with a body", async () => {
    const { f, fetchImpl } = make({ "https://shop.example/a": [307, "/b"] });
    await expect(f("https://shop.example/a", { method: "POST" })).rejects.toBeInstanceOf(PublicFetchRefused);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("notices an abort while the name is still being looked up", async () => {
    let fail!: (e: Error) => void;
    const fetchImpl = server({});
    const f = createPublicFetch({
      lookupImpl: () => new Promise<string[]>((_, reject) => (fail = reject)),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const pending = f("https://shop.example/a", { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(fetchImpl).not.toHaveBeenCalled();
    // The abandoned lookup may still fail later without an unhandled rejection.
    fail(new Error("late"));
  });

  it("honours an abort signal across hops", async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(async () => {
      controller.abort();
      return new Response(null, { status: 302, headers: { location: "/b" } });
    });
    const f = createPublicFetch({ lookupImpl, fetchImpl: fetchImpl as unknown as typeof fetch });
    await expect(f("https://shop.example/a", { signal: controller.signal })).rejects.toThrow(/abort/i);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("remembers a public host until the entry expires, never a failure", async () => {
    let clock = 0;
    const spy = vi.fn(lookupImpl);
    const { f } = make({}, { lookupImpl: spy, now: () => clock });
    await f("https://shop.example/1");
    await f("https://shop.example/2");
    expect(spy).toHaveBeenCalledTimes(1);
    clock = PUBLIC_HOST_CACHE_MS + 1;
    await f("https://shop.example/3");
    expect(spy).toHaveBeenCalledTimes(2);
    await expect(f("https://missing.example/")).rejects.toThrow();
    await expect(f("https://missing.example/")).rejects.toThrow();
    expect(spy).toHaveBeenCalledTimes(4);
  });
});
