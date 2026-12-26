// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { AIService } from "../../src/services/ai.service";

const CDN = "https://cdn.shopify.com/s/files/a.jpg";
const load = (url: string) =>
  (AIService.prototype as unknown as { fetchImageAsBase64(u: string): Promise<string> }).fetchImageAsBase64.call(
    Object.create(AIService.prototype),
    url,
  );
const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });
const stub = (...answers: Response[]) => {
  const fetchMock = vi.fn(async (..._args: unknown[]) => answers.shift()!);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};

afterEach(() => vi.unstubAllGlobals());

describe("image download for vision", () => {
  it("encodes the body", async () => {
    stub(new Response("abc"));
    expect(await load(CDN)).toBe(Buffer.from("abc").toString("base64"));
  });

  it("follows a redirect that stays on the allowlist", async () => {
    const fetchMock = stub(redirect("/s/files/b.jpg"), new Response("abc"));
    await load(CDN);
    expect(fetchMock.mock.calls[1][0]).toBe("https://cdn.shopify.com/s/files/b.jpg");
  });

  it("does not request a redirect target outside the allowlist", async () => {
    const fetchMock = stub(redirect("https://elsewhere.example/a.jpg"));
    await expect(load(CDN)).rejects.toThrow("Failed to fetch image for vision AI");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("refuses a body declared or delivered past the size limit", async () => {
    stub(new Response("abc", { headers: { "content-length": String(26 * 1024 * 1024) } }));
    await expect(load(CDN)).rejects.toThrow();
    stub(new Response(new Uint8Array(26 * 1024 * 1024)));
    await expect(load(CDN)).rejects.toThrow();
  });
});
