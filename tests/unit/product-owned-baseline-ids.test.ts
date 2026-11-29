import { describe, it, expect, vi } from "vitest";
import { collectProductOwnedBaselineIds } from "~/services/translations/sub-resource-baseline.server";

const OPT = "gid://shopify/ProductOption/1";
const VAL = "gid://shopify/ProductOptionValue/2";
const MF = "gid://shopify/Metafield/3";
const M_OWN = "gid://shopify/MediaImage/10";
const M_SHARED = "gid://shopify/MediaImage/11";
const M_LIB = "gid://shopify/MediaImage/12";

function tx(over: Record<string, unknown> = {}) {
  return {
    productImage: {
      findMany: vi.fn(async (args: any) =>
        args.where.productId.notIn
          ? [{ mediaId: M_SHARED }]
          : [{ mediaId: M_OWN }, { mediaId: M_SHARED }, { mediaId: M_LIB }, { mediaId: null }],
      ),
    },
    productOption: { findMany: vi.fn(async () => [{ id: OPT, values: JSON.stringify([{ id: VAL, name: "x" }, { name: "no id" }]) }]) },
    productMetafield: { findMany: vi.fn(async () => [{ id: MF }, { id: "legacy-numeric-id" }]) },
    mediaLibraryImage: { findMany: vi.fn(async () => [{ id: M_LIB }]) },
    ...over,
  } as never;
}

describe("collectProductOwnedBaselineIds", () => {
  it("names the sub-resources and only the media nothing else still uses", async () => {
    const ids = await collectProductOwnedBaselineIds(tx(), "s.myshopify.com", ["gid://shopify/Product/1"]);
    expect(ids.sort()).toEqual([MF, OPT, VAL, M_OWN].sort());
  });

  it("answers [] for no products and on a failed read (orphans cost rows, never data)", async () => {
    expect(await collectProductOwnedBaselineIds(tx(), "s", [])).toEqual([]);
    const failing = tx({ productOption: { findMany: vi.fn(async () => { throw new Error("db"); }) } });
    expect(await collectProductOwnedBaselineIds(failing, "s", ["p"])).toEqual([]);
  });
});
