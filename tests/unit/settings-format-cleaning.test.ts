// @vitest-environment node
/**
 * The format examples of `saveInstructions` are cleaned in the worker, in one
 * job, before anything of the request is written.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const authenticate = { admin: vi.fn() };
vi.mock("~/shopify.server", () => ({ authenticate }));
vi.mock("../../app/shopify.server", () => ({ authenticate }));

const aISettings = { findUnique: vi.fn(), upsert: vi.fn(async () => ({})) };
const aIInstructions = { upsert: vi.fn(async () => ({})) };
const dbStub = { aISettings, aIInstructions };
vi.mock("~/db.server", () => ({ db: dbStub, default: dbStub }));
vi.mock("../../app/db.server", () => ({ db: dbStub, default: dbStub }));
vi.mock("~/services/seo/html-worker.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/services/seo/html-worker.server")>();
  return { ...actual, sanitizeHtmlValuesInWorker: vi.fn(actual.sanitizeHtmlValuesInWorker) };
});

const { action } = await import("~/routes/app.settings");
const { HtmlAnalysisError, sanitizeHtmlValuesInWorker } = await import("~/services/seo/html-worker.server");

const SHOP = "test.myshopify.com";

async function save(fields: Record<string, string>) {
  const body = new FormData();
  body.set("actionType", "saveInstructions");
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  const request = { method: "POST", formData: async () => body } as unknown as Request;
  const response = (await action({ request, params: {}, context: {} } as never)) as unknown as {
    data: Record<string, unknown>;
    init?: { status?: number };
  };
  return { status: response.init?.status ?? 200, body: response.data };
}

beforeEach(() => {
  aISettings.upsert.mockClear();
  aIInstructions.upsert.mockClear();
  vi.mocked(sanitizeHtmlValuesInWorker).mockClear();
  authenticate.admin.mockResolvedValue({ admin: {}, session: { shop: SHOP } });
  aISettings.findUnique.mockResolvedValue({ subscriptionPlan: "max" });
});

describe("saveInstructions — format examples", () => {
  it("stores the cleaned values, from one job", async () => {
    const { status } = await save({
      productDescriptionFormat: "<p>a</p><script>x()</script>",
      pageDescriptionFormat: "",
      policyDescriptionFormat: "<h2>b</h2>",
    });
    expect(status).toBe(200);
    expect(sanitizeHtmlValuesInWorker).toHaveBeenCalledTimes(1);
    expect(sanitizeHtmlValuesInWorker).toHaveBeenCalledWith(["<p>a</p><script>x()</script>", "<h2>b</h2>"], {
      owner: SHOP,
      interactive: true,
    });
    const call = (aIInstructions.upsert.mock.calls[0] as unknown as [{ update: unknown }])[0];
    expect(call.update).toEqual({
      productDescriptionFormat: "<p>a</p>",
      pageDescriptionFormat: null,
      policyDescriptionFormat: "<h2>b</h2>",
    });
  });

  it("asks for nothing to be cleaned in a save without format fields", async () => {
    await save({ writingStyleInstructions: "kurz" });
    // The wrapper is asked with an empty list and starts no worker for it.
    expect(vi.mocked(sanitizeHtmlValuesInWorker).mock.calls[0]?.[0]).toEqual([]);
    expect(aIInstructions.upsert).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["timeout", 422, "formatNotProcessed"],
    ["memory", 422, "formatNotProcessed"],
    ["failed", 422, "formatNotProcessed"],
    ["unavailable", 503, "formatUnavailable"],
  ] as const)("a %s job writes nothing", async (reason, expected, errorCode) => {
    vi.mocked(sanitizeHtmlValuesInWorker).mockRejectedValueOnce(new HtmlAnalysisError(reason, "x"));
    const { status, body } = await save({
      productDescriptionFormat: "<p>a</p>",
      writingStyleInstructions: "kurz",
      translationMode: "exact",
      sendImagesToAI: "true",
    });
    expect(status).toBe(expected);
    expect(body).toMatchObject({ success: false, errorCode, actionType: "saveInstructions" });
    expect(aIInstructions.upsert).not.toHaveBeenCalled();
    expect(aISettings.upsert).not.toHaveBeenCalled();
  });
});
