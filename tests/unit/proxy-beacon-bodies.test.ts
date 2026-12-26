/** The storefront beacons read their body under a cap. */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { record404Hit, recordAiReferral, recordWebVitalSample } = vi.hoisted(() => ({
  record404Hit: vi.fn(async () => true),
  recordAiReferral: vi.fn(async () => true),
  recordWebVitalSample: vi.fn(async () => true),
}));

vi.mock("~/shopify.server", () => ({
  authenticate: { public: { appProxy: async () => ({ session: { shop: "s.myshopify.com" } }) } },
}));
vi.mock("~/db.server", () => ({ db: {} }));
vi.mock("~/services/seo/redirects.service", () => ({ record404Hit, allow404Hit: () => true }));
vi.mock("~/services/seo/ai-referral.service", () => ({
  recordAiReferral,
  allowReferralHit: () => true,
  classifyAiReferral: () => "chatgpt",
}));
vi.mock("~/services/seo/web-vitals.service", () => ({
  recordWebVitalSample,
  allowWebVitalSample: () => true,
}));

import { action as seo404 } from "~/routes/proxy.seo-404";
import { action as referral } from "~/routes/proxy.ai-referral";
import { action as vitals } from "~/routes/proxy.web-vitals";
import { MAX_BEACON_BODY_BYTES } from "~/utils/read-body-capped.server";

const routes = [
  ["seo-404", seo404, record404Hit],
  ["ai-referral", referral, recordAiReferral],
  ["web-vitals", vitals, recordWebVitalSample],
] as const;

async function post(action: any, body: string) {
  const request = new Request("https://app.example/proxy", { method: "POST", body });
  const answer = await action({ request, params: {}, context: {} });
  return { data: answer.data, status: answer.init?.status };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe.each(routes)("%s", (_name, action, record) => {
  it("records a body within the cap", async () => {
    expect(await post(action, JSON.stringify({ path: "/a" }))).toEqual({ data: { ok: true }, status: 200 });
    expect(record).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["over the cap", JSON.stringify({ path: "/" + "a".repeat(MAX_BEACON_BODY_BYTES) })],
    ["unparsable", "{"],
    ["null", "null"],
    ["empty", ""],
  ])("answers a body that is %s without recording", async (_label, body) => {
    expect(await post(action, body)).toEqual({ data: { ok: false }, status: 200 });
    expect(record).not.toHaveBeenCalled();
  });
});
