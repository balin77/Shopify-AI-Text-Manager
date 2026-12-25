/**
 * Facts probe (M2): pure verdicts. "Refused" needs Shopify's own error, "yes"
 * needs a value in the answer, everything else is "inconclusive" - an empty
 * answer is never a "no". The report holds counts only, never titles, ids or
 * URLs, so it can be pasted into the public repo.
 */

export const FACT_COUNTRIES = ["CH", "DE", "US"] as const;
export const FACT_PRODUCT_COUNT = 8;

export type FactsVerdict = "yes" | "refused" | "inconclusive";

export interface CostInfo {
  requested: number | null;
  actual: number | null;
  maximumAvailable: number | null;
  currentlyAvailable: number | null;
  restoreRate: number | null;
}

export interface FactsAnswer {
  /** Errors Shopify's GraphQL API itself returned, verbatim (domain masked). */
  errors: string[];
  /** The request was not answered at all (HTTP status, network, throttle): says nothing about the field. */
  transport?: string | null;
  nodes: Array<Record<string, unknown> | null>;
  cost: CostInfo | null;
  ms: number;
}

export interface FactsQuestion {
  id: string;
  label: string;
  verdict: FactsVerdict;
  why: string;
  errors: string[];
  cost: CostInfo | null;
  ms: number;
  /** Not answered for a reason that has nothing to do with the field. */
  unanswered?: boolean;
}

export interface FactsReport {
  /** Some question went unanswered: the combined cost and turns are not the whole picture. */
  incomplete: boolean;
  generatedAt: string;
  sampled: number;
  foreignLocale: string | null;
  questions: FactsQuestion[];
  turns: { sustainedPerMinute: number | null; burst: number | null; note: string } | null;
}

/**
 * Only these say something about the FIELD (not allowed, not there, wrong
 * arguments). Timeouts, cost limits, outages and the like do not.
 */
export function isRefusal(error: { message?: string; extensions?: { code?: string } }): boolean {
  const code = error.extensions?.code ?? "";
  if (/^(ACCESS_DENIED|undefinedField|argument\w*|missingRequired\w*|variable\w*)$/i.test(code)) return true;
  return /access denied|doesn't exist on type|field '[^']*' doesn't exist|doesn't accept argument|\bargument '|\bvariable \$/i.test(error.message ?? "");
}

export function costFromExtensions(ext: unknown): CostInfo | null {
  const cost = (ext as { cost?: Record<string, unknown> } | null | undefined)?.cost;
  if (!cost) return null;
  const t = (cost.throttleStatus ?? {}) as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" ? v : null);
  return {
    requested: num(cost.requestedQueryCost),
    actual: num(cost.actualQueryCost),
    maximumAvailable: num(t.maximumAvailable),
    currentlyAvailable: num(t.currentlyAvailable),
    restoreRate: num(t.restoreRate),
  };
}

type Node = Record<string, any>;

export type QuestionKind = "store" | "variants" | "inventory" | "variantPrice" | "productPrice" | "published" | "translations" | "combined";

function judgeData(kind: QuestionKind, nodes: Node[]): { verdict: FactsVerdict; why: string } {
  const n = nodes.length;
  const variantsOf = (node: Node): Node[] => node.variants?.nodes ?? [];
  const inconclusive = (why: string) => ({ verdict: "inconclusive" as const, why });
  const yes = (why: string) => ({ verdict: "yes" as const, why });

  switch (kind) {
    case "store": {
      const withUrl = nodes.filter((p) => typeof p.onlineStoreUrl === "string" && p.onlineStoreUrl).length;
      const published = nodes.filter((p) => p.publishedAt).length;
      return withUrl > 0
        ? yes(`${withUrl}/${n} have an onlineStoreUrl, ${published}/${n} a publishedAt`)
        : inconclusive(`no sampled product has an onlineStoreUrl (${published}/${n} have publishedAt): none may be published to the online store`);
    }
    case "variants": {
      const variants = nodes.flatMap(variantsOf);
      const priced = variants.filter((v) => typeof v.availableForSale === "boolean" && v.price != null).length;
      return priced > 0 ? yes(`${priced}/${variants.length} variants carry availableForSale and price`) : inconclusive("no variant came back with availability and price");
    }
    case "inventory": {
      const variants = nodes.flatMap(variantsOf);
      const known = variants.filter((v) => typeof v.inventoryQuantity === "number" && v.inventoryPolicy).length;
      return known > 0 ? yes(`${known}/${variants.length} variants carry inventoryQuantity and inventoryPolicy`) : inconclusive("no variant came back with a quantity and policy");
    }
    case "variantPrice": {
      const variants = nodes.flatMap(variantsOf);
      const prices = variants.map((v) => v.contextualPricing?.price).filter((p) => p?.amount != null);
      return prices.length
        ? yes(`${prices.length}/${variants.length} variants priced, currency ${[...new Set(prices.map((p) => p.currencyCode))].join(", ")}`)
        : inconclusive("no variant has a price in this country (the country may not be in any market)");
    }
    case "productPrice": {
      const prices = nodes.map((p) => p.contextualPricing?.priceRange?.minVariantPrice).filter((p) => p?.amount != null);
      return prices.length
        ? yes(`${prices.length}/${n} products priced, currency ${[...new Set(prices.map((p: Node) => p.currencyCode))].join(", ")}`)
        : inconclusive("no product has a price range in this country");
    }
    case "published": {
      const answered = nodes.filter((p) => typeof p.publishedInContext === "boolean");
      if (!answered.length) return inconclusive("publishedInContext was not answered");
      const visible = answered.filter((p) => p.publishedInContext).length;
      return yes(`answered for ${answered.length}/${n}: ${visible} published, ${answered.length - visible} not published in this country`);
    }
    case "translations": {
      const withRows = nodes.filter((p) => (p.translations ?? []).some((t: Node) => t?.value)).length;
      return withRows > 0 ? yes(`${withRows}/${n} have a translation in this locale`) : inconclusive("no sampled product has a translation in this locale, which says nothing about the query");
    }
    case "combined":
      return yes(`one document answered for ${n} products`);
  }
}

export function judgeQuestion(args: { id: string; label: string; kind: QuestionKind; answer: FactsAnswer }): FactsQuestion {
  const { answer } = args;
  const base = { id: args.id, label: args.label, errors: answer.errors, cost: answer.cost, ms: answer.ms };
  const nodes = answer.nodes.filter((x): x is Node => !!x);
  if (answer.transport) {
    return { ...base, verdict: "inconclusive", unanswered: true, why: `not answered: ${answer.transport}` };
  }
  if (answer.errors.length) {
    return { ...base, verdict: "refused", why: answer.errors.join(" | ") };
  }
  if (!nodes.length) return { ...base, verdict: "inconclusive", why: "no products came back" };
  return { ...base, ...judgeData(args.kind, nodes) };
}

/** Chat turns per minute the shop's restore rate allows with one combined call each. */
export function chatTurns(cost: CostInfo | null): FactsReport["turns"] {
  if (!cost?.restoreRate || !cost.actual) return { sustainedPerMinute: null, burst: null, note: "no cost was reported for the combined query" };
  const burst = cost.maximumAvailable && cost.requested ? Math.floor(cost.maximumAvailable / cost.requested) : null;
  return {
    sustainedPerMinute: Math.floor((cost.restoreRate * 60) / cost.actual),
    burst,
    note: "Sustained uses the actual cost, the burst the requested cost. The bucket is shared with every other Admin API call of this app for the shop.",
  };
}

export function factsMarkdown(r: FactsReport): string {
  const c = (x: CostInfo | null) => (x ? `${x.requested ?? "?"}/${x.actual ?? "?"}` : "-");
  return [
    "## Facts probe (M2)",
    "",
    `${r.generatedAt} - ${r.sampled} ACTIVE products sampled, foreign locale ${r.foreignLocale ?? "none"}`,
    "",
    ...(r.incomplete ? ["**INCOMPLETE**: at least one question was not answered; run again before using cost or turns.", ""] : []),
    "| Question | Verdict | Why | Cost req/actual | ms |",
    "| --- | --- | --- | --- | --- |",
    ...r.questions.map((q) => `| ${q.label} | ${q.verdict} | ${q.why.replace(/\|/g, "/")} | ${c(q.cost)} | ${q.ms} |`),
    "",
    r.turns
      ? `Chat turns: ${r.turns.sustainedPerMinute ?? "?"} per minute sustained, ${r.turns.burst ?? "?"} in a burst. ${r.turns.note}`
      : "Chat turns: not measured.",
  ].join("\n");
}
