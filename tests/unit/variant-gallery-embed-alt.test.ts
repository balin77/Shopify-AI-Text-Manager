import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { EXTENSION_DIR } from '../../scripts/minify-liquid-blocks.mjs';
import { forLiquidjs, makeEngine, read, type Variant } from './helpers/liquid-engine';

/**
 * Alt text of the variant gallery (Paket 0). The metafield's file object carries the PRIMARY
 * language's alt on every storefront language; product.media delivers it localized. So a gallery
 * entry takes the alt of the product.media entry with the same id and only without a hit its
 * own `item.alt` (today's behaviour); a variant's main image takes its own alt before the title.
 *
 * Rendered with liquidjs, which is NOT Shopify's Liquid: this pins the reading of the source.
 * That `item.id` equals the `product.media` id on a real shop is NOT measured (hence the
 * fallback cases and the diagnosis setting).
 */
const BLOCK = join(EXTENSION_DIR, 'blocks', 'variant-gallery-embed.liquid');

const img = (id: number | string, alt = '') => ({ id, src: `p/${id}.jpg`, alt, width: 800, height: 600, media_type: 'image' });
const mf = (value: unknown) => ({ value });

type Item = { type: string; alt?: string };

async function render(opts: {
  variant: Record<string, unknown>;
  media: unknown[];
  settings?: Record<string, unknown>;
  mode?: Variant;
  primary?: boolean;
}) {
  const v = { id: 9001, title: 'Candy', ...opts.variant };
  const prod = { id: 1, title: 'P', media: opts.media, variants: [v], selected_or_first_available_variant: v };
  const html = await makeEngine(opts.mode ?? 'source').parseAndRender(forLiquidjs(read(BLOCK)), {
    product: prod,
    request: { locale: { iso_code: opts.primary ? 'de' : 'fr', primary: opts.primary ?? false } },
    block: { id: 'blk1', settings: { thumbnail_size: 80, ...opts.settings } },
  });
  const m = html.match(/<script type="application\/json" id="cp-embed-data-blk1">([\s\S]*?)<\/script>/);
  expect(m, 'island present').not.toBeNull();
  return { items: JSON.parse(m![1])['9001'] as Item[], html };
}

const DE = 'Masszeichnung Stifthalter Tacta';
const FR = 'Dessin coté : Porte-stylos Tacta';

for (const mode of ['source', 'minified'] as Variant[]) {
  describe(`variant-gallery-embed alt text (${mode})`, () => {
    it('a gallery image takes the localized alt of the product.media entry with the same id', async () => {
      const { items } = await render({
        mode,
        media: [img(7, FR), img(8, 'other')],
        variant: { featured_image: null, metafields: { custom: { variant_gallery: mf([img(7, DE)]) } } },
      });
      expect(items.map((i) => i.alt)).toEqual([FR]);
    });

    it('a gallery image without a product.media hit keeps item.alt (library file / other id type)', async () => {
      const { items } = await render({
        mode,
        media: [img(8, 'other')],
        variant: { featured_image: null, metafields: { custom: { variant_gallery: mf([img(7, DE)]) } } },
      });
      expect(items.map((i) => i.alt)).toEqual([DE]);
    });

    it('a hit whose product.media alt is empty keeps item.alt, never an empty alt', async () => {
      const { items } = await render({
        mode,
        media: [img(7, '')],
        variant: { featured_image: null, metafields: { custom: { variant_gallery: mf([img(7, DE)]) } } },
      });
      expect(items.map((i) => i.alt)).toEqual([DE]);
    });

    it('the main image takes the alt of variant.featured_media', async () => {
      const { items } = await render({
        mode,
        media: [img(7, FR)],
        variant: {
          featured_image: img(5, 'image alt'),
          featured_media: img(5, 'Porte-stylos Tacta en Candy'),
          metafields: { custom: { variant_gallery: mf([img(7, DE)]) } },
        },
      });
      expect(items.map((i) => i.alt)).toEqual(['Porte-stylos Tacta en Candy', FR]);
    });

    it('the main image falls back to its own image alt, then to the variant title', async () => {
      const a = await render({
        mode,
        media: [],
        variant: { featured_image: img(5, 'image alt'), metafields: { custom: { variant_gallery: mf([img(7, DE)]) } } },
      });
      expect(a.items[0].alt).toBe('image alt');
      const b = await render({
        mode,
        media: [],
        variant: { featured_image: img(5, ''), metafields: { custom: { variant_gallery: mf([img(7, DE)]) } } },
      });
      expect(b.items[0].alt).toBe('Candy');
    });

    it('the gallery_order path uses the same rules', async () => {
      const { items } = await render({
        mode,
        media: [img(7, FR)],
        variant: {
          featured_image: null,
          metafields: {
            custom: { variant_gallery: mf([img(7, DE)]), variant_gallery_order: mf([{ kind: 'file', value: 'gid://shopify/MediaImage/7' }]) },
          },
        },
      });
      expect(items.map((i) => i.alt)).toEqual([FR]);
    });
    it.each([
      ['numeric entries', (n: number) => n],
      ['GID entries (what the app writes)', (n: number) => `gid://shopify/MediaImage/${n}`],
    ])('the gallery_order path orders by the entries and uses the same alt rules: %s', async (_n, val) => {
      const YT = 'https://youtu.be/dQw4w9WgXcQ';
      const { items } = await render({
        mode,
        media: [img(7, 'fr7'), img(8, 'fr8')],
        variant: {
          featured_image: null,
          metafields: {
            custom: {
              variant_gallery: mf([img(7, 'de7'), img(8, 'de8')]),
              // order differs from the natural vg order: 8, link, 7. Only the order branch can produce that
              variant_gallery_order: mf([{ kind: 'file', value: val(8) }, { kind: 'url', value: YT }, { kind: 'file', value: val(7) }]),
            },
          },
        },
      });
      expect(items.map((i) => i.type)).toEqual(['image', 'external_video', 'image']);
      expect(items.filter((i) => i.type === 'image').map((i) => i.alt)).toEqual(['fr8', 'fr7']);
    });
  });
}

describe('variant-gallery-embed alt: primary language skips the lookup', () => {
  it('in the primary language the metafield alt is kept, no product.media lookup', async () => {
    const { items } = await render({
      primary: true,
      media: [img(7, FR)],
      variant: { featured_image: null, metafields: { custom: { variant_gallery: mf([img(7, DE)]) } } },
    });
    expect(items.map((i) => i.alt)).toEqual([DE]);
  });
  it('an unknown primary flag (nil) behaves like the primary language: today\'s alt', async () => {
    const v = { id: 9001, title: 'Candy', featured_image: null, metafields: { custom: { variant_gallery: mf([img(7, DE)]) } } };
    const html = await makeEngine('source').parseAndRender(forLiquidjs(read(BLOCK)), {
      product: { id: 1, title: 'P', media: [img(7, FR)], variants: [v], selected_or_first_available_variant: v },
      block: { id: 'blk1', settings: {} },
    });
    expect(html).toContain(JSON.stringify(DE).slice(1, -1));
    expect(html).not.toContain(FR.replace(/"/g, ''));
  });
});

describe('variant-gallery-embed alt diagnosis setting', () => {
  const variant = { featured_image: null, metafields: { custom: { variant_gallery: mf([img(7, DE)]) } } };
  it('prints nothing while off (the default)', async () => {
    const { html } = await render({ media: [img(7, FR)], variant });
    expect(html).not.toContain('id="cp-vg-alt-debug');
  });
  for (const mode of ['source', 'minified'] as Variant[]) {
    it(`when on, prints a parseable island with item and product.media side by side, escaped (${mode})`, async () => {
      const { html } = await render({ mode, media: [img(7, FR + '</script>')], variant, settings: { debug_alt: true } });
      const m = html.match(/<script type="application\/json" id="cp-vg-alt-debug-blk1">([\s\S]*?)<\/script>/);
      expect(m).not.toBeNull();
      expect(m![1]).not.toContain('</script');
      const d = JSON.parse(m![1]);
      expect(d.locale).toBe('fr');
      expect(d.product_media_ids).toBe('7');
      expect(d.main_alt_embed).toBe('');
      expect(d.gallery).toEqual([{ item_id: 7, item_alt: DE, pm_id: 7, pm_alt: FR + '</script>' }]);
    });
  }
  it('names the main image alt the embed uses, and prints the probed product metafield', async () => {
    const v = { featured_image: img(5, 'own'), featured_media: img(5, 'media alt'), metafields: { custom: {} } };
    const { html } = await render({
      media: [],
      variant: v,
      settings: { debug_alt: true, debug_metafield: 'test.alt_probe' },
    });
    const m = html.match(/id="cp-vg-alt-debug-blk1">([\s\S]*?)<\/script>/)!;
    const d = JSON.parse(m[1]);
    expect(d.main_alt_embed).toBe('media alt');
    expect(d.probe.key).toBe('test.alt_probe');
    expect(d.probe.valid).toBe(true);
  });
  it.each(['', 'nodot', 'a.b.c', '.x'])('a probe key without exactly two parts (%j) is reported invalid and prints no value', async (key) => {
    const { html } = await render({
      media: [],
      variant: { featured_image: null, metafields: { custom: {} } },
      settings: { debug_alt: true, debug_metafield: key },
    });
    const d = JSON.parse(html.match(/id="cp-vg-alt-debug-blk1">([\s\S]*?)<\/script>/)![1]);
    expect(d.probe.valid).toBe(false);
    expect(d.probe.value).toBe('');
    expect(d.probe.type).toBe('');
  });
});

describe('older block variant-gallery.liquid: alt text', () => {
  const OLD = join(EXTENSION_DIR, 'blocks', 'variant-gallery.liquid');
  async function renderOld(primary: boolean | undefined) {
    const v = {
      id: 9001,
      title: 'Candy',
      featured_image: img(5, 'main own'),
      metafields: { custom: { variant_gallery: mf([img(7, DE)]) } },
    };
    const html = await makeEngine('source').parseAndRender(forLiquidjs(read(OLD)), {
      product: { id: 1, title: 'P', media: [img(7, FR)], variants: [v], selected_or_first_available_variant: v },
      request: { locale: { primary } },
      block: { id: 'blk1', settings: {} },
    });
    const m = html.match(/id="cp-gallery-data-blk1">([\s\S]*?)<\/script>/)!;
    return JSON.parse(m[1])['9001'] as Array<{ alt: string }>;
  }
  it('foreign language: gallery image takes product.media alt, main image its own alt', async () => {
    expect((await renderOld(false)).map((i) => i.alt)).toEqual(['main own', FR]);
  });
  it('primary or unknown language: no lookup, the file object alt', async () => {
    expect((await renderOld(true)).map((i) => i.alt)).toEqual(['main own', DE]);
    expect((await renderOld(undefined)).map((i) => i.alt)).toEqual(['main own', DE]);
  });
});
