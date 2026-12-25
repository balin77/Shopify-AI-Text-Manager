/**
 * Facts probe (M2) - dev build only, read-only, `probe=facts`: with today's
 * scopes, can one Admin GraphQL call give a chatbot live facts for up to eight
 * products? One small document per question, because an unknown or refused
 * field fails the WHOLE document and would hide the others.
 */
import { data as json } from "react-router";
import { db } from "~/db.server";
import { logger } from "~/utils/logger.server";
import { fetchPrimaryDomain } from "../../../utils/shop-domain.server";
import {
  chatTurns,
  costFromExtensions,
  FACT_COUNTRIES,
  FACT_PRODUCT_COUNT,
  isRefusal,
  judgeQuestion,
  type FactsAnswer,
  type FactsQuestion,
  type FactsReport,
  type QuestionKind,
} from "./facts-probe.shared";

type Admin = { graphql: (query: string, options?: { variables?: Record<string, unknown> }) => Promise<Response> };

const STORE = `#graphql
  query factsStore($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Product { id status onlineStoreUrl publishedAt }
    }
  }`;

const VARIANTS = `#graphql
  query factsVariants($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Product { id variants(first: 10) { nodes { id availableForSale price } } }
    }
  }`;

const INVENTORY = `#graphql
  query factsInventory($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Product { id variants(first: 10) { nodes { id inventoryQuantity inventoryPolicy } } }
    }
  }`;

const VARIANT_PRICE = `#graphql
  query factsVariantPrice($ids: [ID!]!, $country: CountryCode!) {
    nodes(ids: $ids) {
      ... on Product {
        id
        variants(first: 10) { nodes { id contextualPricing(context: {country: $country}) { price { amount currencyCode } } } }
      }
    }
  }`;

const PRODUCT_PRICE = `#graphql
  query factsProductPrice($ids: [ID!]!, $country: CountryCode!) {
    nodes(ids: $ids) {
      ... on Product {
        id
        contextualPricing(context: {country: $country}) {
          priceRange { minVariantPrice { amount currencyCode } maxVariantPrice { amount currencyCode } }
        }
      }
    }
  }`;

const PUBLISHED = `#graphql
  query factsPublished($ids: [ID!]!, $country: CountryCode!) {
    nodes(ids: $ids) {
      ... on Product { id publishedInContext(context: {country: $country}) }
    }
  }`;

const TRANSLATIONS = `#graphql
  query factsTranslations($ids: [ID!]!, $locale: String!) {
    nodes(ids: $ids) {
      ... on Product { id translations(locale: $locale) { key value } }
    }
  }`;

const LOCALES = `#graphql
  query factsLocales { shopLocales { locale primary published } }`;

/**
 * The app's admin.graphql THROWS on a top-level errors array, so the refusal is
 * read back out of the thrown error (same as market-address.server.ts).
 */
async function run(admin: Admin, document: string, variables: Record<string, unknown>, mask: (s: string) => string): Promise<FactsAnswer> {
  const at = Date.now();
  type Body = { data?: { nodes?: unknown; shopLocales?: unknown } | null; errors?: Array<{ message?: string; extensions?: { code?: string } }>; extensions?: unknown };
  let body: Body;
  let transport: string | null = null;
  try {
    body = (await (await admin.graphql(document, { variables })).json()) as Body;
  } catch (error) {
    // Only Shopify's own GraphQL errors may speak about a field. A thrown
    // Response, an HTTP error or a dropped connection says nothing about it.
    const thrown = error as {
      body?: { errors?: { graphQLErrors?: Body["errors"] }; extensions?: unknown };
      response?: { code?: number; status?: number };
      status?: number;
    };
    const gql = thrown?.body?.errors?.graphQLErrors;
    if (Array.isArray(gql) && gql.length) body = { errors: gql, extensions: thrown.body?.extensions };
    else {
      const status = error instanceof Response ? error.status : (thrown?.response?.code ?? thrown?.response?.status);
      transport = status ? `HTTP ${status}` : mask(error instanceof Error ? error.message : String(error));
      body = {};
    }
  }
  const refusals = (body.errors ?? []).filter(isRefusal);
  if (refusals.length) body = { ...body, errors: refusals };
  else if (body.errors?.length) {
    transport = body.errors.some((e) => e.extensions?.code === "MAX_COST_EXCEEDED")
      ? "the query is too expensive, not forbidden"
      : mask(body.errors.map((e) => e.message ?? e.extensions?.code ?? "GraphQL error").join(" | "));
    body = { ...body, errors: [] };
  } else if (!transport && !Array.isArray(body.data?.nodes)) transport = "the answer carried no data.nodes";
  const nodes = Array.isArray(body.data?.nodes) ? (body.data!.nodes as FactsAnswer["nodes"]) : [];
  return {
    errors: (body.errors ?? []).map((e) => mask(e.message ?? "GraphQL error")),
    transport,
    nodes,
    cost: costFromExtensions(body.extensions),
    ms: Date.now() - at,
  };
}

function combinedDocument(worked: Set<string>, country: string, locale: string | null): string {
  const product = ["id"];
  const variant = ["id"];
  if (worked.has("store")) product.push("status", "onlineStoreUrl", "publishedAt");
  if (worked.has("variants")) variant.push("availableForSale", "price");
  if (worked.has("inventory")) variant.push("inventoryQuantity", "inventoryPolicy");
  if (worked.has(`variantPrice-${country}`)) variant.push(`contextualPricing(context: {country: ${country}}) { price { amount currencyCode } }`);
  if (worked.has(`productPrice-${country}`)) {
    product.push(`contextualPricing(context: {country: ${country}}) { priceRange { minVariantPrice { amount currencyCode } } }`);
  }
  if (worked.has(`published-${country}`)) product.push(`publishedInContext(context: {country: ${country}})`);
  if (worked.has("translations") && locale) product.push("translations(locale: $locale) { key value }");
  if (variant.length > 1) product.push(`variants(first: 10) { nodes { ${variant.join(" ")} } }`);
  const args = worked.has("translations") && locale ? "($ids: [ID!]!, $locale: String!)" : "($ids: [ID!]!)";
  return `#graphql
  query factsCombined${args} { nodes(ids: $ids) { ... on Product { ${product.join(" ")} } } }`;
}

export async function runFactsProbe({
  admin: rawAdmin,
  session,
}: {
  admin: { graphql: unknown };
  session: { shop: string };
  formData?: FormData;
}) {
  if (process.env.APP_ENV !== "development") return json({ error: "Probes run on the dev app only." }, { status: 403 });
  const admin = rawAdmin as Admin;

  const rows = await db.product.findMany({
    where: { shop: session.shop, status: "ACTIVE" },
    select: { id: true },
    orderBy: { shopifyUpdatedAt: "desc" },
    take: FACT_PRODUCT_COUNT,
  });
  if (!rows.length) return json({ error: "No ACTIVE product in this shop's cache. Sync products first." });
  const ids = rows.map((r) => r.id);

  const domain = await fetchPrimaryDomain(admin as never, session.shop);
  const mask = (s: string) => s.split(domain).join("<shop-domain>").split(session.shop).join("<shop>");

  // A foreign locale, published preferred; none is a fact about the shop, not an error.
  let foreignLocale: string | null = null;
  let localesUnread = false;
  try {
    const response = await admin.graphql(LOCALES);
    const body = (await response.json()) as { data?: { shopLocales?: Array<{ locale: string; primary: boolean; published: boolean }> } };
    const foreign = (body.data?.shopLocales ?? []).filter((l) => !l.primary);
    foreignLocale = (foreign.find((l) => l.published) ?? foreign[0])?.locale ?? null;
  } catch (error) {
    localesUnread = true;
    logger.warn("[FactsProbe] locales not read", { context: "FactsProbe", error: error instanceof Error ? error.message : String(error) });
  }

  const questions: FactsQuestion[] = [];
  const worked = new Set<string>();
  const ask = async (id: string, label: string, kind: QuestionKind, document: string, variables: Record<string, unknown>) => {
    const answer = await run(admin, document, { ids, ...variables }, mask);
    const q = judgeQuestion({ id, label, kind, answer });
    questions.push(q);
    // Anything but a refusal or a throttle can go into the combined document:
    // an empty answer proves nothing against the field.
    if (q.verdict !== "refused" && !q.unanswered) worked.add(id);
    return q;
  };

  await ask("store", "onlineStoreUrl, status, publishedAt", "store", STORE, {});
  await ask("variants", "variants: availableForSale, price", "variants", VARIANTS, {});
  await ask("inventory", "variants: inventoryQuantity, inventoryPolicy", "inventory", INVENTORY, {});
  for (const country of FACT_COUNTRIES) {
    await ask(`variantPrice-${country}`, `variant contextualPricing ${country}`, "variantPrice", VARIANT_PRICE, { country });
    await ask(`productPrice-${country}`, `product contextualPricing ${country}`, "productPrice", PRODUCT_PRICE, { country });
    await ask(`published-${country}`, `publishedInContext ${country}`, "published", PUBLISHED, { country });
  }
  if (foreignLocale) await ask("translations", `translations (${foreignLocale})`, "translations", TRANSLATIONS, { locale: foreignLocale });
  else {
    const why = localesUnread ? "not answered: the shop's languages could not be read" : "the shop has no foreign locale";
    questions.push({ id: "translations", label: "translations", verdict: "inconclusive", unanswered: localesUnread, why, errors: [], cost: null, ms: 0 });
  }

  // The combined call uses the first country that returned prices.
  const country =
    FACT_COUNTRIES.find((c) => questions.some((q) => q.id === `variantPrice-${c}` && q.verdict === "yes")) ?? FACT_COUNTRIES[0];
  const combined = await ask(
    "combined",
    `everything that worked, one document, ${country}`,
    "combined",
    combinedDocument(worked, country, foreignLocale),
    worked.has("translations") && foreignLocale ? { locale: foreignLocale } : {},
  );

  const report: FactsReport = {
    generatedAt: new Date().toISOString(),
    sampled: ids.length,
    foreignLocale,
    questions,
    incomplete: questions.some((q) => q.unanswered),
    turns: combined.verdict === "yes" ? chatTurns(combined.cost) : null,
  };
  if (report.incomplete && report.turns) {
    report.turns.note = `INCOMPLETE: a question went unanswered, so the combined query may lack fields. ${report.turns.note}`;
  }
  return json({ report });
}
