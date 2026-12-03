import { writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Browser } from 'playwright';
import type { TailoredResume } from './types.ts';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function formatMonth(ym: string): string {
  if (ym === 'present') return 'Present';
  const [y, m] = ym.split('-');
  return `${MONTHS[Number(m) - 1]} ${y}`;
}

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * ATS-friendly layout: one column, real text (no images or icons), standard
 * section headings, a common font, and no tables, so parsers read it in order.
 */
export function resumeHtml(r: TailoredResume): string {
  const c = r.contact;
  const contactLine = [c.location, c.availability_note, c.phone, c.email, c.linkedin, c.github].filter(Boolean).map((x) => esc(x!)).join(' | ');
  const bullets = (bs: Array<{ text: string }>) => (bs.length ? `<ul>${bs.map((b) => `<li>${esc(b.text)}</li>`).join('')}</ul>` : '');
  const roles = r.experience
    .map((e) => {
      const meta = [e.company, e.location, `${formatMonth(e.start)} – ${formatMonth(e.end)}`].filter(Boolean).map((x) => esc(x!)).join(' | ');
      return `<div class="role"><div class="title">${esc(e.title)}</div><div class="meta">${meta}</div>${bullets(e.bullets)}</div>`;
    })
    .join('');
  const projects = r.projects
    .filter((p) => p.bullets.length > 0)
    .map((p) => `<div class="role"><div class="title">${esc(p.name)}${p.url ? ` | ${esc(p.url)}` : ''}</div>${bullets(p.bullets)}</div>`)
    .join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(c.name)} - Resume</title>
<style>
  @page { size: Letter; margin: 0.45in 0.55in; }
  * { box-sizing: border-box; }
  body { font-family: Arial, Helvetica, sans-serif; font-size: 10pt; line-height: 1.25; color: #000; margin: 0; }
  h1 { font-size: 18pt; text-align: center; margin: 0 0 2pt; }
  .contact { text-align: center; font-size: 9.5pt; margin-bottom: 6pt; }
  h2 { font-size: 11pt; text-transform: uppercase; border-bottom: 1px solid #000; margin: 8pt 0 3pt; padding-bottom: 1pt; }
  p { margin: 0; }
  .skills p { margin: 0 0 1pt; }
  .role { margin-bottom: 4pt; }
  .title { font-weight: bold; }
  .meta { font-style: italic; }
  ul { margin: 1pt 0 0; padding-left: 14pt; }
  li { margin: 0 0 1pt; }
  .edu p { font-weight: bold; }
</style></head><body>
<h1>${esc(c.name)}</h1>
<div class="contact">${contactLine}</div>
<h2>Professional Summary</h2>
<p>${esc(r.summary.text)}</p>
<h2>Skills</h2>
<div class="skills">${r.skills.map((s) => `<p><b>${esc(s.category)}:</b> ${s.items.map(esc).join(', ')}</p>`).join('')}</div>
<h2>Work Experience</h2>
${roles}
${projects ? `<h2>Projects</h2>${projects}` : ''}
<h2>Certifications &amp; Education</h2>
<div class="edu">${[...r.certifications, ...r.education].map((l) => `<p>${esc(l)}</p>`).join('')}</div>
</body></html>`;
}

/** Counts page objects in a Chromium-generated PDF. */
export function countPdfPages(pdf: Uint8Array): number {
  const text = Buffer.from(pdf).toString('latin1');
  return (text.match(/\/Type\s*\/Page(?![a-z])/g) ?? []).length;
}

export async function renderPdf(browser: Browser, html: string): Promise<{ pdf: Uint8Array; pages: number }> {
  const page = await browser.newPage();
  try {
    await page.setContent(html, { waitUntil: 'load' });
    const pdf = await page.pdf({ format: 'Letter', printBackground: false, preferCSSPageSize: true });
    return { pdf, pages: countPdfPages(pdf) };
  } finally {
    await page.close();
  }
}

export async function writePdf(path: string, pdf: Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, pdf);
}
