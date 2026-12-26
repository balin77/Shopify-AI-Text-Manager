// @vitest-environment node
/**
 * The process is shared by every merchant, and parsing foreign HTML can take
 * far longer than its size suggests. So parsing happens in the worker
 * (`html-worker.server.ts`); a new `cheerio.load` belongs there, not beside a
 * request. Each entry below carries its reason.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");

/** The worker side: the only modules that may load a parser. */
const ALLOWED_TO_PARSE = ["app/utils/html-analysis.js", "app/utils/internal-links-html.js"];

const PARSER_NAMES = /cheerio|parse5|htmlparser2|css-select/;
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
