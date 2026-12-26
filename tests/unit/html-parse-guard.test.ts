// @vitest-environment node
/**
 * The process is shared by every merchant, and parsing foreign HTML can take
 * far longer than its size suggests. So parsing happens in the worker
 * (`html-worker.server.ts`); a new `cheerio.load` belongs there, not beside a
 * request. The same holds for DOMPurify on the server. Each entry below carries
 * its reason.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");

/** The worker side: the only modules that may load a parser. */
const ALLOWED_TO_PARSE = ["app/utils/html-analysis.js", "app/utils/internal-links-html.js"];

const PARSER_NAMES = /cheerio|parse5|htmlparser2|css-select|dompurify|jsdom/;
const PARSERS = /^(cheerio|parse5|htmlparser2|css-select)(\/|$)/;

/** Whole-document operations: called by the worker side only. */
const WORKER_ONLY =
  /\b(analyzeStorefrontPage|parseSitemapXml|matchSourceAgainstTargets|insertLinkIntoHtml|insertFirstCandidate|eligibleAnchorText|htmlAlreadyLinksTo)\s*\(/;

function sources(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sources(rel);
    return /\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) ? [rel] : [];
  });
}

const code = (file: string) =>
  readFileSync(path.join(ROOT, file), "utf8").replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");

/** Every module a file loads at runtime; type-only imports are not counted. */
function valueImports(file: string): string[] {
  const out: string[] = [];
  const visit = (node: ts.Node) => {
    let specifier: ts.Expression | undefined;
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const named = clause?.namedBindings;
      const typeOnly =
        clause?.isTypeOnly ||
        (!!clause && !clause.name && !!named && ts.isNamedImports(named) && named.elements.length > 0 && named.elements.every((e) => e.isTypeOnly));
      if (!typeOnly) specifier = node.moduleSpecifier;
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly) {
      specifier = node.moduleSpecifier;
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText() === "require")
    ) {
      specifier = node.arguments[0];
    }
    if (specifier && ts.isStringLiteralLike(specifier)) out.push(specifier.text);
    ts.forEachChild(node, visit);
  };
  const text = readFileSync(path.join(ROOT, file), "utf8");
  // Parsing every file is slow; one that names no parser cannot import one.
  if (!PARSER_NAMES.test(text)) return out;
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  return out;
}

describe("HTML parsing stays in the worker", () => {
  const files = [...sources("app"), ...sources("src")];

  it("only the worker-side modules import a parser", { timeout: 30_000 }, () => {
    const importing = files.filter((f) => !f.endsWith(".d.ts") && valueImports(f).some((m) => PARSERS.test(m)));
    expect(importing.sort()).toEqual(ALLOWED_TO_PARSE);
  });

  it("only the worker side calls the whole-document operations", { timeout: 30_000 }, () => {
    const callers = files.filter((f) => !f.endsWith(".d.ts") && WORKER_ONLY.test(code(f)));
    expect(callers.sort()).toEqual([...ALLOWED_TO_PARSE.slice(0, 1), "app/utils/html-analysis.worker.js", ...ALLOWED_TO_PARSE.slice(1)]);
  });
});

/** Loads DOMPurify: run by the worker on the server, and by the browser. */
const DOM_LIBRARY = /^(isomorphic-dompurify|dompurify|jsdom)(\/|$)/;
const ALLOWED_TO_SANITIZE = ["app/utils/html-sanitize.js", "app/utils/richtext-normalize.js"];

const SANITIZER = /\b(sanitizeHTML|sanitizeFormatExample|stripHTML|normalizeShopifyRichtext)\b/;
/** Called or handed on as a value; an import or re-export alone does not count. */
const usesSanitizer = (file: string) =>
  SANITIZER.test(code(file).replace(/^(?:import|export)\s[^;]*?\sfrom\s*["'][^"']+["'];?/gm, ""));

/** Every place that calls a sanitiser on the main side, and why it never runs on the server. */
const BROWSER_CALLERS: Record<string, string> = {
  "app/components/AIEditableHTMLField.tsx": "inside effects",
  "app/components/AIInstructionFieldGroup.tsx": "inside an effect",
  "app/hooks/useHtmlFormatting.ts": "inside an undo/redo event handler",
  "app/components/AISuggestionBanner.tsx":
    "in render, but only for a suggestion, which exists only after a client action (client-side store, empty on the server)",
  "app/routes/app.seo.internal-links.tsx":
    "in render, but only for a preview answer of a client-submitted fetcher (undefined on the server)",
};

describe("sanitising stays out of the server's main thread", () => {
  const files = [...sources("app"), ...sources("src")].filter((f) => !f.endsWith(".d.ts"));

  it("only the two plain-JS modules load a DOM library", { timeout: 30_000 }, () => {
    const importing = files.filter((f) => valueImports(f).some((m) => DOM_LIBRARY.test(m)));
    expect(importing.sort()).toEqual(ALLOWED_TO_SANITIZE);
  });

  it("only known browser-side places call a sanitiser", { timeout: 30_000 }, () => {
    const workerSide = [...ALLOWED_TO_SANITIZE, "app/utils/html-analysis.worker.js"];
    const callers = files.filter((f) => !workerSide.includes(f) && usesSanitizer(f));
    expect(callers.sort()).toEqual(Object.keys(BROWSER_CALLERS).sort());
  });
});
