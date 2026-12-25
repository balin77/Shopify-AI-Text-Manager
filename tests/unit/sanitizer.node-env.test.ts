// @vitest-environment node
/**
 * Unit tests — HTML sanitization ON THE SERVER.
 *
 * The environment docblock above is the whole point of this file. The suite's
 * default environment is happy-dom, which puts `Element`, `Node` & friends on
 * globalThis — so a sanitizer bug that depends on those globals being ABSENT
 * cannot reproduce there. Production is Node: isomorphic-dompurify works
 * through jsdom, and jsdom does not export its DOM constructors as globals.
 *
 * That gap shipped: an `instanceof Element` guard inside an afterSanitizeAttributes
 * hook threw `ReferenceError: Element is not defined` for ANY input containing a
 * single tag, so every settings save carrying HTML (the AI format examples) 500ed
 * in production while the whole unit suite stayed green.
 *
 * Anything added to app/utils/sanitizer.ts belongs here, not in a DOM-environment
 * test. Since DOMPurify 3.4.8 that is not only about globals: happy-dom's DOM is
 * not good enough for it any more (it drops the wrong node, so a `<script>` comes
 * back out), while jsdom, which the server uses, and real browsers are correct. A
 * sanitizer assertion in happy-dom therefore says nothing about production.
 */

import { describe, it, expect } from "vitest";
import {
  sanitizeHTML,
  sanitizeFormatExample,
  stripHTML,
  escapeHTML,
} from "../../app/utils/sanitizer";

describe("server environment", () => {
  it("has no DOM constructors on globalThis — the condition production runs under", () => {
    expect(typeof (globalThis as Record<string, unknown>).Element).toBe("undefined");
  });
});

describe("sanitizeHTML", () => {
  it("sanitizes markup without throwing (the ReferenceError regression)", () => {
    expect(sanitizeHTML("<p>Produktbeschreibung</p>")).toBe("<p>Produktbeschreibung</p>");
  });

  it("survives every tag the AI format examples actually contain", () => {
    const html =
      '<h2>Titel</h2><p><strong>fett</strong> und <em>kursiv</em></p>' +
      '<ul><li>eins</li><li>zwei</li></ul><a href="https://example.com">Link</a>' +
      '<img src="https://cdn.example.com/a.png" alt="a">';
    const out = sanitizeHTML(html);
    expect(out).toContain("<h2>Titel</h2>");
    expect(out).toContain("<li>zwei</li>");
    expect(out).toContain('href="https://example.com"');
  });

  it("still strips a script tag", () => {
    expect(sanitizeHTML('<p>ok</p><script>alert(1)</script>')).toBe("<p>ok</p>");
  });

  it("returns '' for empty input without touching DOMPurify", () => {
    expect(sanitizeHTML("")).toBe("");
  });
});

describe("the afterSanitizeAttributes hooks still do their job", () => {
  it("forces rel=noopener noreferrer on a targeted link", () => {
    const out = sanitizeHTML('<a href="https://example.com" target="_blank">x</a>');
    expect(out).toContain('rel="noopener noreferrer"');
  });

  it("defuses a Liquid placeholder in src", () => {
    const out = sanitizeHTML(`<img src="{{ 'no-image.png' | shopify_asset_url }}" alt="a">`);
    // `src` no longer sends the browser after a Liquid string...
    expect(out).toMatch(/\ssrc="data:image\/gif;base64,/);
    // ...while the original is KEPT in the data attribute on purpose.
    expect(out).toContain("data-liquid-src=\"{{ 'no-image.png' | shopify_asset_url }}\"");
  });

  it("defuses a Liquid placeholder in href", () => {
    const out = sanitizeHTML(`<a href="{% if x %}/a{% endif %}">x</a>`);
    expect(out).toContain('href="#"');
    expect(out).toContain("data-liquid-href");
  });
});

describe("the other exported sanitizers run server-side too", () => {
  it("sanitizeFormatExample keeps table markup", () => {
    const out = sanitizeFormatExample("<table><tbody><tr><td>a</td></tr></tbody></table>");
    expect(out).toContain("<td>a</td>");
  });

  it("stripHTML returns plain text", () => {
    expect(stripHTML("<p>Hallo <strong>Welt</strong></p>")).toBe("Hallo Welt");
  });

  it("escapeHTML needs no DOM at all", () => {
    expect(escapeHTML('<a href="x">')).toBe("&lt;a href=&quot;x&quot;&gt;");
  });
});

// Moved unchanged from utils2.test.ts, which runs in happy-dom.
describe('sanitizer', () => {
  describe('sanitizeHTML', () => {
    it('returns empty string for empty input', () => {
      expect(sanitizeHTML('')).toBe('');
    });

    it('allows safe HTML tags', () => {
      const result = sanitizeHTML('<p>Hello <strong>World</strong></p>');
      expect(result).toContain('<p>');
      expect(result).toContain('<strong>');
    });

    it('removes script tags', () => {
      const result = sanitizeHTML('<p>Safe</p><script>alert("xss")</script>');
      expect(result).not.toContain('<script>');
      expect(result).not.toContain('alert');
    });

    it('removes onerror attributes', () => {
      const result = sanitizeHTML('<img onerror="alert(1)" src="x">');
      expect(result).not.toContain('onerror');
    });
  });

  describe('sanitizeFormatExample', () => {
    it('returns empty string for empty input', () => {
      expect(sanitizeFormatExample('')).toBe('');
    });

    it('allows heading tags', () => {
      const result = sanitizeFormatExample('<h1>Title</h1>');
      expect(result).toContain('<h1>');
    });

    it('strips script tags', () => {
      const result = sanitizeFormatExample('<script>evil()</script><p>text</p>');
      expect(result).not.toContain('<script>');
    });
  });

  describe('stripHTML', () => {
    it('returns empty string for empty input', () => {
      expect(stripHTML('')).toBe('');
    });

    it('strips top-level block tags returning plain text content', () => {
      const result = stripHTML('<p>Hello World</p>');
      // isomorphic-dompurify with ALLOWED_TAGS:[] strips block-level wrappers
      // The text content should always be preserved
      expect(result).toContain('Hello World');
    });

    it('strips script tags', () => {
      const result = stripHTML('<script>evil()</script>safe text');
      expect(result).not.toContain('<script>');
      expect(result).not.toContain('evil');
    });
  });

  describe('escapeHTML', () => {
    it('returns empty string for empty input', () => {
      expect(escapeHTML('')).toBe('');
    });

    it('escapes & < > " \'', () => {
      const result = escapeHTML('a & b < c > d " e \'');
      expect(result).toContain('&amp;');
      expect(result).toContain('&lt;');
      expect(result).toContain('&gt;');
      expect(result).toContain('&quot;');
      expect(result).toContain('&#39;');
    });

    it('does not escape normal text', () => {
      const result = escapeHTML('hello world');
      expect(result).toBe('hello world');
    });
  });
});
