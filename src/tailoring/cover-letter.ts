import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Browser } from 'playwright';
import { renderPdf, writePdf } from './render.ts';
import type { TailoredResume } from './types.ts';

/**
 * A cover letter built only from the person's own tailored resume: its summary and bullets, verbatim, plus
 * the job's title and company. It adds no claims: no skills, years, results or feelings that the resume
 * doesn't already state. Used when a form requires a cover letter or a "why are you interested" answer.
 */
export interface CoverLetter {
  /** The whole letter: greeting, body, sign-off. */
  text: string;
  /** The body alone, for a "why are you interested in this role?" box. */
  body: string;
}

const MAX_HIGHLIGHTS = 3;
const squash = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Up to three bullets, most relevant role first, one per role before a second from any role. */
function highlights(resume: TailoredResume): string[] {
  const roles = resume.experience.filter((e) => e.bullets.length > 0);
  const out: string[] = [];
  for (let depth = 0; out.length < MAX_HIGHLIGHTS && roles.some((r) => r.bullets.length > depth); depth++) {
    for (const role of roles) {
      const b = role.bullets[depth];
      if (b && out.length < MAX_HIGHLIGHTS) out.push(`${squash(b.text)} (${squash(role.title)}, ${squash(role.company)})`);
    }
  }
  return out;
}

export function writeCoverLetter(resume: TailoredResume, job: { company: string; title: string }): CoverLetter {
  const company = squash(job.company);
  const title = squash(job.title);
  const points = highlights(resume);
  const body = [
    `I am applying for the ${title} position at ${company}.`,
    squash(resume.summary.text),
    points.length ? `Highlights from my experience:\n${points.map((p) => `- ${p}`).join('\n')}` : '',
    'My resume is attached. Thank you for your time and consideration.',
  ]
    .filter(Boolean)
    .join('\n\n');
  const contact = [resume.contact.email, resume.contact.phone].filter(Boolean).join(' · ');
  const text = `Dear ${company} Hiring Team,\n\n${body}\n\nSincerely,\n${squash(resume.contact.name)}${contact ? `\n${contact}` : ''}`;
  return { text, body };
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function coverLetterHtml(letter: CoverLetter): string {
  const blocks = letter.text.split('\n\n').map((block) => {
    const lines = block.split('\n');
    if (lines.every((l) => l.startsWith('- '))) return `<ul>${lines.map((l) => `<li>${esc(l.slice(2))}</li>`).join('')}</ul>`;
    if (lines.length > 1 && lines.slice(1).every((l) => l.startsWith('- '))) {
      return `<p>${esc(lines[0]!)}</p><ul>${lines.slice(1).map((l) => `<li>${esc(l.slice(2))}</li>`).join('')}</ul>`;
    }
    return `<p>${lines.map(esc).join('<br>')}</p>`;
  });
  return `<!doctype html><html><head><meta charset="utf-8"><style>
@page { size: Letter; margin: 0.9in; }
body { font-family: Georgia, 'Times New Roman', serif; font-size: 11.5pt; line-height: 1.45; color: #111; }
p { margin: 0 0 12pt; } ul { margin: 0 0 12pt 18pt; padding: 0; } li { margin-bottom: 4pt; }
</style></head><body>${blocks.join('\n')}</body></html>`;
}

/** Writes cover-letter.pdf and cover-letter.txt into the job's folder; returns the PDF path. */
export async function saveCoverLetter(browser: Browser, letter: CoverLetter, dir: string): Promise<string> {
  const { pdf } = await renderPdf(browser, coverLetterHtml(letter));
  const path = join(dir, 'cover-letter.pdf');
  await writePdf(path, pdf);
  await writeFile(join(dir, 'cover-letter.txt'), `${letter.text}\n`);
  return path;
}
