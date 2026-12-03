import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { launchBrowser } from '../../src/browser.ts';
import { loadConfig } from '../../src/config/load.ts';
import { renderPdf, resumeHtml, formatMonth } from '../../src/tailoring/render.ts';
import { fromMaster } from '../../src/tailoring/validator.ts';

const { master } = loadConfig('example');

describe('resume PDF rendering', () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await launchBrowser();
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
  });

  it('renders the example master to a one-page PDF', async () => {
    const { pdf, pages } = await renderPdf(browser, resumeHtml(fromMaster(master)));
    expect(pages).toBe(1);
    expect(Buffer.from(pdf).subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('reports more pages when content overflows', async () => {
    const r = fromMaster(master);
    const many = Array.from({ length: 60 }, (_, i) => ({ id: `x${i}`, text: `Bullet number ${i} with enough words to fill a line` }));
    r.experience[0]!.bullets = many;
    const { pages } = await renderPdf(browser, resumeHtml(r));
    expect(pages).toBeGreaterThan(1);
  });

  it('escapes HTML in content so a bullet cannot inject markup', () => {
    const r = fromMaster(master);
    r.experience[0]!.bullets = [{ id: 'x', text: '<script>alert(1)</script> & more' }];
    const html = resumeHtml(r);
    expect(html).not.toContain('<script>alert');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt; &amp; more');
  });

  it('keeps ATS-friendly structure: standard headings, no tables or images', () => {
    const html = resumeHtml(fromMaster(master));
    for (const h of ['Professional Summary', 'Skills', 'Work Experience', 'Certifications &amp; Education']) {
      expect(html).toContain(`<h2>${h}</h2>`);
    }
    expect(html).not.toMatch(/<table|<img|<svg/);
  });

  it('formats dates like the master resume', () => {
    expect(formatMonth('2026-05')).toBe('May 2026');
    expect(formatMonth('present')).toBe('Present');
  });
});
