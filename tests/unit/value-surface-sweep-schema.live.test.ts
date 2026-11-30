/**
 * @vitest-environment node
 *
 * The drift sweep's value-surface query, checked against Shopify's REAL 2026-07
 * schema. Opt-in (`SHOPIFY_SCHEMA_CHECK=1 npm run test`), like
 * collection-sources-schema.live.test.ts: the ordinary suite must not fetch.
 *
 * What it settles without a shop: that every resource type the sweep pages
 * (`METAOBJECT`, `LINK`, the five published-theme types, `FILTER`, `SHOP`) is a
 * value of `TranslatableResourceType` in the pinned version, and that the
 * composed document validates for it. What it cannot settle (and CLAUDE.md says
 * so): that the answers carry the shape the sweep reads on a real shop.
 */

import { describe, it, expect, beforeAll, vi } from "vitest";
import { buildClientSchema, getIntrospectionQuery, parse, validate, type GraphQLSchema, type IntrospectionQuery } from "graphql";

vi.mock("../../app/db.server", () => ({ db: {}, default: {} }));

import { scanValueSurfaces, VALUE_SURFACES } from "../../app/services/translations/translation-drift-value-surfaces.server";

const API_VERSION = "2026-07";
const ENDPOINT = `https://shopify.dev/admin-graphql-direct-proxy/${API_VERSION}`;
const enabled = process.env.SHOPIFY_SCHEMA_CHECK === "1";

let schema: GraphQLSchema;
let enumValues: string[] = [];

beforeAll(async () => {
  if (!enabled) return;
  const response = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: getIntrospectionQuery({ descriptions: false }) }),
  });
  const body = (await response.json()) as { data: IntrospectionQuery };
  schema = buildClientSchema(body.data);
  const type = (body.data.__schema.types as any[]).find((t) => t.name === "TranslatableResourceType");
  enumValues = (type?.enumValues ?? []).map((v: { name: string }) => v.name);
}, 180000);

describe.skipIf(!enabled)("the value-surface sweep against the real schema", () => {
  const types = VALUE_SURFACES.flatMap((surface) => surface.types.map((t) => t.shopify));

  it.each(types)("%s is a TranslatableResourceType", (type) => {
    expect(enumValues).toContain(type);
  });

  it("the composed document validates for every type, with several locales", async () => {
    const documents: string[] = [];
    const gateway = {
      graphql: async (query: string) => {
        documents.push(query);
        return {
          json: async () => ({ data: { translatableResources: { edges: [], pageInfo: { hasNextPage: false, endCursor: null } } } }),
        } as unknown as Response;
      },
    } as never;
    // A surface that resolves nothing: only the documents matter here.
    const surfaces = VALUE_SURFACES.map((surface) => ({ ...surface, prepare: async () => ({ resolve: async () => new Map() }) }));

    await scanValueSurfaces({ gateway, shop: "x.myshopify.com", foreignLocales: ["de", "fr", "it"], primaryLocale: "en", surfaces });

    expect(documents.length).toBe(types.length);
    for (const document of documents) {
      expect(validate(schema, parse(document)).map((error) => error.message)).toEqual([]);
    }
  });
});
