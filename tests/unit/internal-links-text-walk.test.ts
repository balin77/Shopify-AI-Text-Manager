/** The linear text-node walk picks the same nodes, in the same order, as the
 *  selector-based implementation it replaced (kept here as the reference). */

import * as cheerio from "cheerio";
import { describe, expect, it } from "vitest";
import { collectTextNodes } from "~/services/seo/internal-links.service";

const EXCLUDED = "a, h1, h2, h3, h4, h5, h6, script, style, title";

function reference($: cheerio.CheerioAPI) {
  const out: { el: any; text: string }[] = [];
  $("*")
    .addBack()
    .contents()
    .each((_i, el: any) => {
      if (el.type !== "text") return;
      const text = el.data;
      if (!text || !text.trim()) return;
      const parent = $(el).parent();
      if (parent.length && parent.closest(EXCLUDED).length > 0) return;
      out.push({ el, text });
    });
  return out;
}

const FIXTURES = [
  "",
  "plain text",
  "top <b>bold <i>both</i></b> tail <!-- comment --> more",
  "<p>one <a href=x>two <b>three</b></a> four</p><h2>five <span>six</span></h2><h3></h3>seven",
  "<h1><a><style>eight</style></a></h1><script>nine</script><style>ten</style><title>t</title>x",
  "<template>direct <p>inner <a>link</a> text</p></template>after",
  "<a href=y><template><p>inside a link's template</p> loose</template></a>",
  "<svg><title>svg title</title><a>svg link</a><text>svg text</text></svg> done",
  "R &amp; D &nbsp; &uuml;",
  "<!doctype html><html><head><title>t</title></head><body>b<div>c</div></body></html>",
  "<table><tr><td>cell</td></tr>stray</table><ul><li>a<li>b</ul>",
  "<noscript><p>ns</p></noscript><textarea><p>ta</p></textarea><select><option>o</option></select>",
  "<math><mi>m</mi><![CDATA[cd]]></math><div>  </div><br>y",
];

describe("collectTextNodes", () => {
  for (const [name, load] of [
    ["document", (h: string) => cheerio.load(h)],
    ["fragment", (h: string) => cheerio.load(h, null, false)],
  ] as const) {
    it(`matches the previous implementation in ${name} mode`, () => {
      for (const html of FIXTURES) {
        const $ = load(html);
        const got = collectTextNodes($);
        const want = reference($);
        expect(got.map((n) => n.text), html).toEqual(want.map((n) => n.text));
        got.forEach((n, i) => expect(n.el).toBe(want[i].el));
      }
    });
  }

  it("is not quadratic on deeply nested markup", () => {
    const $ = cheerio.load("<div>x".repeat(3000), null, false);
    const started = Date.now();
    expect(collectTextNodes($)).toHaveLength(3000);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
