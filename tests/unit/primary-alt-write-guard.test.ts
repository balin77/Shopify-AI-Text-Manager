import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "fs";
import path from "path";

/**
 * Every code place that WRITES A PRIMARY ALT TEXT must repair the translations
 * of the alt it replaced (AUTO_TRANSLATION_GAPS, "Tests"; the sibling of
 * translation-write-guard.test.ts and alt-translation-write-sites.test.ts,
 * which only cover the FOREIGN writes).
 *
 * "Writes" is matched by what a file does, on comment-stripped source:
 *   - a `productUpdateMedia(` / `fileUpdate(` mutation (product media and
 *     library files), or
 *   - an `image: { altText ... }` input (a collection's / article's featured
 *     image, sent through collectionUpdate / articleUpdate).
 *
 * A new writer without an entry fails the first test; an entry names the
 * repair it relies on (`requires` must still occur in the file) so deleting a
 * call also fails. An entry whose file stopped writing fails the last test, or
 * the list would hide a future regression.
 */

const SKIP_DIRS = new Set(["node_modules", ".git", "build", "dist", "coverage", ".react-router", ".claude"]);
const SOURCE_EXT = /\.(ts|tsx|js|mjs|cjs)$/;
const REPO_ROOT = path.resolve(__dirname, "../..");
const SCAN_ROOTS = ["app", "src", "scripts"];

interface Entry {
  why: string;
  /** Substrings that must still appear in the (comment-stripped) file. */
  requires: string[];
  /** Patterns that must NOT appear (an entry that is a non-write by claim). */
  forbids?: RegExp[];
}

const ALLOWLIST: Record<string, Entry> = {
  "app/services/localized-media/alt-timing-probe.server.ts": {
    why:
      "Owner measurement probe (dev build only): writes a marker alt and restores the ORIGINAL value in a finally, " +
      "so the primary text never ends changed and there is nothing to repair.",
    requires: ["restore"],
  },
  "app/actions/product/update.actions.ts": {
    why: "The product editor's save (productUpdateMedia): purges or re-translates the changed alts of the images it wrote.",
    requires: ["repairChangedProductAlts"],
  },
  "app/actions/content/alt-text.action.ts": {
    why:
      "saveImageAltTextPrimary (image manager, SEO page, SKU generator) and the SKU generator's bulk fileUpdate: " +
      "snapshot before, repairAltsAfterWrite + repairLibraryAltsAfterWrite (re-translation or removal) after; accept-and-translate cleans the remaining " +
      "languages through repairAltRemainingLocales / the featured remainder.",
    requires: [
      "repairAltsAfterWrite",
      "repairLibraryAltsAfterWrite",
      "cleanupAfterAcceptTranslate",
    ],
  },
  "app/routes/api.apply-alt-text-templates.tsx": {
    why:
      "Template apply (fileUpdate): snapshot before the loop, one repair per product for what was CONFIRMED " +
      "written, also after an unexpected throw (runRepairs).",
    requires: ["repairAltsAfterWrite", "repairLibraryAltsAfterWrite", "runRepairs"],
  },
  "app/routes/api-ai-handlers/seo-bulk-fix.handler.ts": {
    why: "SEO bulk fix, product-image branch (productUpdateMedia): repairAltsAfterWrite; collections/articles go through updateContent.",
    requires: ["repairAltsAfterWrite"],
  },
  "app/services/bulk-editor/apply.server.ts": {
    why:
      "Bulk editor image rows / main-image alt (productUpdateMedia, fileUpdate) and the featured alt: §6.6 " +
      "invalidation or the collected auto-translate repair, hung on the confirmed Shopify write.",
    requires: ["invalidateAfterConfirmedWrite", "invalidateStaleFeaturedImageAltTranslations"],
  },
  "src/services/shopify-content.service.ts": {
    why: "updateContent's featured-image alt (collectionUpdate / articleUpdate): purge or reconcileAfterPrimarySave beside it.",
    requires: ["invalidateFeaturedImageAltTranslations", "reconcileAfterPrimarySave"],
  },
  "app/actions/content/create.actions.ts": {
    why: "CREATES a collection / article with its image alt: a new resource has no translation of an older alt to repair.",
    requires: [],
  },
  "app/graphql/content.mutations.ts": {
    why: "Only DEFINES the collectionUpdate / articleUpdate documents; the writer is ShopifyContentService.updateContent (allowlisted above).",
    requires: [],
  },
  "app/routes/app.seo.performance.tsx": {
    why: "The SEO performance page's alt generator calls saveImageAltTextPrimary, which snapshots, writes and repairs (repairAltsAfterWrite + library purge) itself.",
    requires: ["saveImageAltTextPrimary"],
  },
  "app/services/localized-media/image-stamp-probe.server.ts": {
    why: "Probe (Settings > Probes): writes an alt to measure a stamp and restores the original value; nothing translated is at stake.",
    requires: [],
  },
  "app/routes/api.update-variant-galleries.tsx": {
    why: "fileUpdate only ATTACHES a file to the product (referencesToAdd); it writes no alt text.",
    requires: [],
    forbids: [/\balt\s*:/],
  },
};

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (SOURCE_EXT.test(entry.name)) out.push(full);
  }
  return out;
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
}

// Direct forms, plus the indirect one: a collection / article update document
// in a file that also builds an `altText` (the input may be assembled in a
// variable or helper, e.g. `const image = { altText }`), and `image.altText =`.
const WRITE_DIRECT =
  /\b(?:productUpdateMedia|fileUpdate|writeMediaAltText|writeFileAltText|saveImageAltTextPrimary)\s*\(|\bimage\s*[:=]\s*\{[^}]*\baltText\b(?!\s*\??:\s*(?:string|null))|\bimage\.altText\s*=/;
const WRITE = {
  test(code: string): boolean {
    return WRITE_DIRECT.test(code) || (/\b(?:collectionUpdate|articleUpdate)\s*\(/.test(code) && /\baltText\b/.test(code));
  },
};

// The repo-root JS files too (webp-processor and friends run outside app/).
const rootFiles = readdirSync(REPO_ROOT, { withFileTypes: true })
  .filter((e) => e.isFile() && SOURCE_EXT.test(e.name))
  .map((e) => path.join(REPO_ROOT, e.name));
const files = [...SCAN_ROOTS.flatMap((r) => sourceFiles(path.join(REPO_ROOT, r))), ...rootFiles];
const rel = (f: string) => path.relative(REPO_ROOT, f).split(path.sep).join("/");
const code = (name: string) => stripComments(readFileSync(path.join(REPO_ROOT, name), "utf8"));

describe("primary alt-text write guard", () => {
  it("scans a meaningful number of files", () => {
    expect(files.length).toBeGreaterThan(200);
  });

  it("no file outside the allowlist writes a primary alt text", () => {
    const offenders = files.map(rel).filter((name) => !(name in ALLOWLIST) && WRITE.test(code(name)));
    expect(
      offenders,
      "A new primary alt-text write path needs a repair of the translations it makes stale: " +
        "repairAltsAfterWrite / repairChangedProductAlts (app/services/translations/product-alt-repair.server.ts) " +
        "or the featured-alt pass. Add an entry (with the repair it uses) to this test.",
    ).toEqual([]);
  });

  it("every entry still writes and still carries the repair it names", () => {
    const problems: string[] = [];
    for (const [name, entry] of Object.entries(ALLOWLIST)) {
      let source: string;
      try {
        source = code(name);
      } catch {
        problems.push(`${name}: file is gone`);
        continue;
      }
      if (!WRITE.test(source)) problems.push(`${name}: no longer writes an alt (stale entry)`);
      for (const needle of entry.requires) {
        if (!source.includes(needle)) problems.push(`${name}: lost "${needle}"`);
      }
      for (const re of entry.forbids ?? []) {
        if (re.test(source)) problems.push(`${name}: matches forbidden ${re}`);
      }
    }
    expect(problems).toEqual([]);
  });
});
