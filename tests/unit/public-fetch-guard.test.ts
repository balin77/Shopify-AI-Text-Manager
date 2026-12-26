// @vitest-environment node
/**
 * Requests to an address a shop decides go through `public-fetch.server.ts`.
 * Every server-side use of the global `fetch` is listed here with its reason,
 * so a new one fails.
 *
 * Scanned: app/, src/ and the root *.js. Not scanned, because they run in the
 * browser: app/components, app/hooks, app/contexts and *.client.* files.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");

const BROWSER_ONLY = /^app\/(components|hooks|contexts)\/|\.client\.[tj]sx?$/;

const ADMIN = "the Admin API of the session's shop";
const FIXED = "a fixed endpoint";

/** file -> number of uses of the global fetch, and why. */
const ALLOWED: Record<string, [number, string]> = {
  "app/routes/api.ai-models.tsx": [2, FIXED],
  "app/routes/api.collection-model-probe.tsx": [1, ADMIN],
  "app/routes/api.indexnow-probe.tsx": [1, "the fixed IndexNow endpoint"],
  "app/routes/api.menu-translation-probe.tsx": [1, ADMIN],
  "app/routes/api.translation-probe.tsx": [1, ADMIN],
  "app/services/editor/content-action-endpoint.shared.ts": [1, "browser code, the app's own page"],
  "app/services/editor/sub-resource-copy.shared.ts": [1, "browser code, the app's own API"],
  "app/services/google-search-console.server.ts": [7, FIXED],
  "app/services/messages/probes/proxy-timing-probe.server.ts": [
    1,
    "the default for our own app URL; the storefront step passes publicFetch",
  ],
  "app/services/ops-alert.server.ts": [1, "the operator's own webhook URL"],
  "app/services/seo/external-links.server.ts": [1, "every hop passes isPublicHost first"],
  "app/services/seo/index-now.service.ts": [1, FIXED],
  "app/services/seo/keyword-suggestions.service.ts": [1, FIXED],
  "app/services/seo/pagespeed.service.ts": [1, FIXED],
  "app/services/taxonomy-localization.server.ts": [1, FIXED],
  "app/utils/admin-client.server.ts": [1, ADMIN],
  "app/utils/app-fetch.ts": [1, "browser code, the app's own API"],
  "app/utils/cookie-banner-availability.server.ts": [1, ADMIN],
  "app/utils/public-fetch.server.ts": [1, "the checked door itself"],
  "app/utils/rate-limit-retry.ts": [4, "browser code, installed by entry.client around the page fetch"],
  "src/services/ai.service.ts": [1, "the CDN allowlist is checked on every hop"],
  "stale-image-cleanup.service.js": [1, ADMIN],
  "webp-processor.service.js": [2, "the Admin API, and downloads behind their own allowlist per hop"],
};

function sources(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sources(rel);
    return /\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) && !entry.name.endsWith(".d.ts") ? [rel] : [];
  });
}

/** `globalThis` and its aliases, also behind parentheses or a cast. */
function isGlobalObject(node: ts.Expression): boolean {
  let inner = node;
  while (ts.isParenthesizedExpression(inner) || ts.isAsExpression(inner) || ts.isNonNullExpression(inner)) {
    inner = inner.expression;
  }
  return ts.isIdentifier(inner) && /^(globalThis|window|global|self)$/.test(inner.text);
}

/** Value uses of the global `fetch`: `fetch(`, `x = fetch`, `{ fetch }`, `globalThis.fetch`. */
function globalFetchUses(file: string, text: string): number {
  // Parsing every file is slow; most never name it.
  if (!/\bfetch\b/.test(text)) return 0;
  let uses = 0;
  const visit = (node: ts.Node) => {
    if (ts.isTypeNode(node)) return;
    if (ts.isIdentifier(node) && node.text === "fetch") {
      const parent: ts.Node = node.parent;
      const named = parent as { name?: ts.Node; propertyName?: ts.Node };
      if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
        if (isGlobalObject(parent.expression)) uses++;
      } else if (ts.isShorthandPropertyAssignment(parent)) {
        uses++;
      } else if (ts.isBindingElement(parent) && parent.propertyName === node) {
        uses++;
      } else if (named.name !== node && named.propertyName !== node) {
        uses++;
      }
    } else if (
      ts.isElementAccessExpression(node) &&
      isGlobalObject(node.expression) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      node.argumentExpression.text === "fetch"
    ) {
      uses++;
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  return uses;
}

describe("storefront requests use the checked door", () => {
  it("every server-side use of the global fetch is listed", { timeout: 30_000 }, () => {
    const rootJs = readdirSync(ROOT).filter((name) => name.endsWith(".js"));
    const found: Record<string, number> = {};
    for (const file of [...sources("app"), ...sources("src"), ...rootJs]) {
      if (BROWSER_ONLY.test(file)) continue;
      const uses = globalFetchUses(file, readFileSync(path.join(ROOT, file), "utf8"));
      if (uses) found[file] = uses;
    }
    expect(found).toEqual(Object.fromEntries(Object.entries(ALLOWED).map(([file, [n]]) => [file, n])));
  });

  it("sees the forms a fetch is used in", () => {
    const sample = 'const a = "*/*"; fetch(u); const f = x ?? fetch; globalThis.fetch(u); client.fetch(u); let t: typeof fetch;';
    expect(globalFetchUses("s.ts", sample)).toBe(3);
    const handedOn = 'run({ fetch }); const { fetch: f } = globalThis; (globalThis as any).fetch(u); globalThis["fetch"](u); self.fetch(u);';
    expect(globalFetchUses("s.ts", handedOn)).toBe(5);
  });
});
