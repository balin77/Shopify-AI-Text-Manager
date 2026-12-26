// @vitest-environment node
/**
 * The theme richtext autofix rewrites values in the worker: what is pushed and
 * mirrored is the rewritten value, and a failed job rewrites nothing.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~/services/translations/translation-change-policy.server", () => ({
  loadTranslationChangePolicy: vi.fn(async () => ({
    purgeOnPrimaryChange: false,
    purgeUnreconciledSurfaces: false,
    autoTranslateExternalChanges: false,
    autoTranslateHandles: false,
  })),
  isPurgeOnPrimaryChangeEnabled: vi.fn(async () => false),
}));
vi.mock("~/services/theme-selection.server", () => ({
  resolveSelectedThemeId: vi.fn(async () => "gid://shopify/OnlineStoreTheme/1"),
}));
vi.mock("~/services/seo/html-worker.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/services/seo/html-worker.server")>();
  return { ...actual, normalizeRichtextValuesInWorker: vi.fn(actual.normalizeRichtextValuesInWorker) };
});

import { handleUpdateContent } from "../../app/actions/templates/templates-update.action";
import { HtmlAnalysisError, normalizeRichtextValuesInWorker } from "~/services/seo/html-worker.server";

const KEY = "general.brand_description";
const OLD = "<p>old</p>";
const TYPED = "hello<div>world</div>";
const NORMALIZED = "<p>hello</p><p>world</p>";

let upserts: string[] = [];
let mirrored: string[] = [];

function run(mode: "autofix" | "normalize", typed = TYPED) {
  const file = { filename: "config/settings_data.json", body: { content: JSON.stringify({ current: { brand_description: OLD } }) } };
  const admin = {
    graphql: vi.fn(async (query: string, o?: { variables?: any }) => {
      if (query.includes("themeFilesUpsert")) {
        const value = JSON.parse(o!.variables.files[0].body.value).current.brand_description as string;
        upserts.push(value);
        const refused = !value.startsWith("<p>");
        return {
          json: async () => ({
            data: {
              themeFilesUpsert: {
                upsertedThemeFiles: refused ? [] : [{ filename: file.filename }],
                userErrors: refused ? [{ message: "All top level nodes must be '<p>' tags" }] : [],
              },
            },
          }),
        };
      }
      if (query.includes("files(")) return { json: async () => ({ data: { theme: { files: { nodes: [file] } } } }) };
      return {
        json: async () => ({
          data: { shopLocales: [{ locale: "de", primary: true, published: true }] },
        }),
      };
    }),
  };
  const db = {
    aISettings: { findUnique: vi.fn(async () => ({ themeRichtextMode: mode })) },
    themeContent: {
      updateMany: vi.fn(async (args: any) => {
        mirrored.push(args.data.translatableContent.find((c: any) => c.key === KEY).value);
        return { count: 1 };
      }),
    },
    themeTranslation: { deleteMany: vi.fn(async () => ({ count: 0 })), upsert: vi.fn(async () => ({})), findMany: vi.fn(async () => []) },
  };
  const formData = new FormData();
  formData.set("locale", "de");
  formData.set("primaryLocale", "de");
  formData.set(KEY, typed);
  formData.set("changedFields", JSON.stringify([KEY]));
  const group = {
    groupId: "g",
    resourceId: "gid://shopify/OnlineStoreThemeSettingsCategory/1",
    translatableContent: [{ key: KEY, value: OLD, digest: "d" }],
  };
  return handleUpdateContent({
    admin,
    db,
    session: { shop: "s.myshopify.com" },
    formData,
    domain: "theme",
    groupId: "g",
    themeGroups: [group],
    firstGroup: group,
    resourceId: group.resourceId,
    keyToResourceId: new Map([[KEY, group.resourceId]]),
    keyToResourceType: new Map([[KEY, "ONLINE_STORE_THEME_SETTINGS_CATEGORY"]]),
    selectedThemeId: "gid://shopify/OnlineStoreTheme/1",
  } as never) as unknown as Promise<{ data: { success: boolean; errors?: Array<{ errorKey: string }> } }>;
}

beforeEach(() => {
  upserts = [];
  mirrored = [];
  vi.mocked(normalizeRichtextValuesInWorker).mockClear();
});

const refusal = (res: { data: { success: boolean; errors?: Array<{ errorKey: string }> } }) => {
  expect(res.data.success).toBe(false);
  expect(res.data.errors?.map((e) => e.errorKey)).toContain("themeSaveRichtext");
};

describe("theme richtext rewrite", () => {
  it("autofix: pushes as typed, then the rewritten value, and mirrors that", async () => {
    const res = await run("autofix");
    expect(res.data.success).toBe(true);
    expect(upserts).toEqual([TYPED, NORMALIZED]);
    expect(mirrored).toEqual([NORMALIZED]);
    expect(normalizeRichtextValuesInWorker).toHaveBeenCalledWith([TYPED], { owner: "s.myshopify.com", interactive: true });
  });

  it("autofix: an accepted value starts no job", async () => {
    const res = await run("autofix", "<p>fine</p>");
    expect(res.data.success).toBe(true);
    expect(normalizeRichtextValuesInWorker).not.toHaveBeenCalled();
  });

  it("autofix: a failed job is the original refusal; nothing further is pushed or mirrored", async () => {
    vi.mocked(normalizeRichtextValuesInWorker).mockRejectedValueOnce(new HtmlAnalysisError("timeout", "x"));
    refusal(await run("autofix"));
    expect(upserts).toEqual([TYPED]);
    expect(mirrored).toEqual([]);
  });

  it("normalize: pushes only the rewritten value", async () => {
    const res = await run("normalize");
    expect(res.data.success).toBe(true);
    expect(upserts).toEqual([NORMALIZED]);
    expect(mirrored).toEqual([NORMALIZED]);
  });

  it("normalize: a failed job leaves the value as typed, which Shopify refuses", async () => {
    vi.mocked(normalizeRichtextValuesInWorker).mockRejectedValueOnce(new HtmlAnalysisError("unavailable", "x"));
    refusal(await run("normalize"));
    expect(upserts).toEqual([TYPED]);
    expect(mirrored).toEqual([]);
  });
});
