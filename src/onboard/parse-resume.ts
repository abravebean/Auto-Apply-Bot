import type { MasterResume } from '../config/schema.ts';

/**
 * Turns a resume (PDF text with positions, or pasted plain text) into a DRAFT master resume.
 *
 * Rules, same as the rest of the bot: every line in the draft is copied from the resume word for word, and
 * nothing is inferred beyond structure (which line is a title, which is a bullet, which dates belong to a
 * role). Anything it can't find is left empty and listed in `warnings`, and a person reviews the draft before
 * it is used. This is heuristic by nature: resumes have no standard layout.
 */
export interface ResumeLine {
  text: string;
  /** Left edge in points (0 for pasted text). */
  x: number;
  /** Font size in points (0 when unknown). */
  size: number;
}

export interface ResumeDraft {
  name: string;
  email: string;
  phone: string;
  location: string;
  linkedin: string;
  github: string;
  master: MasterResume;
  /** Total years across roles (overlaps counted once), rounded to the half year. */
  experienceYears: number;
  warnings: string[];
}

// ------------------------------------------------------------------ text extraction

/** Groups a PDF's positioned text items into lines, top to bottom, page by page. */
export async function pdfLines(pdf: Uint8Array): Promise<ResumeLine[]> {
  const { getDocumentProxy } = await import('unpdf');
  const doc = await getDocumentProxy(pdf);
  const lines: ResumeLine[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    const rows = new Map<number, Array<{ x: number; str: string; size: number }>>();
    for (const item of content.items as Array<{ str?: string; transform?: number[]; height?: number }>) {
      if (!item.str?.trim() || !item.transform) continue;
      const y = Math.round(item.transform[5]! / 2) * 2; // items on one baseline differ by a fraction of a point
      const row = rows.get(y) ?? [];
      row.push({ x: item.transform[4]!, str: item.str, size: item.height ?? 0 });
      rows.set(y, row);
    }
    for (const y of [...rows.keys()].sort((a, b) => b - a)) {
      const row = rows.get(y)!.sort((a, b) => a.x - b.x);
      const text = row
        .map((r) => r.str)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      lines.push({ text, x: Math.round(row[0]!.x), size: Math.round(Math.max(...row.map((r) => r.size))) });
    }
  }
  return lines;
}

export function textLines(text: string): ResumeLine[] {
  return text
    .split(/\r?\n/)
    .map((l) => ({ raw: l, text: l.replace(/\s+/g, ' ').trim() }))
    .filter((l) => l.text)
    .map((l) => ({ text: l.text, x: l.raw.search(/\S/) * 4, size: 0 }));
}

// ------------------------------------------------------------------ patterns

const EMAIL = /[\w.+-]+@[\w-]+(\.[\w-]+)+/;
const PHONE = /(\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/;
const LINKEDIN = /(https?:\/\/)?(www\.)?linkedin\.com\/in\/[\w-]+\/?/i;
const GITHUB = /(https?:\/\/)?(www\.)?github\.com\/[\w-]+\/?/i;
const CITY_STATE = /\b([A-Z][a-zA-Z.]+(?: [A-Z][a-zA-Z.]+)*),\s*([A-Z]{2})\b/;
const BULLET = /^[•●▪◦‣∙·*\-–—■□➢►✓]\s*/;

const MONTHS: Record<string, string> = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', sept: '09', oct: '10', nov: '11', dec: '12',
};
const MONTH_WORD = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?';
const DATE = `(?:${MONTH_WORD}\\s+\\d{4}|\\d{1,2}/\\d{4}|\\d{4})`;
const RANGE = new RegExp(`(${DATE})\\s*(?:–|—|-|to)\\s*(${DATE}|present|current|now|today)`, 'i');

type Section = 'summary' | 'skills' | 'experience' | 'projects' | 'education' | 'certifications' | 'other';
const HEADINGS: Array<[RegExp, Section]> = [
  [/^(professional )?(summary|profile|objective|about( me)?)$/i, 'summary'],
  [/^(technical |core |key )?(skills|competencies|technologies|tools)( (and|&) (tools|technologies|certifications))?$/i, 'skills'],
  [/^(work |professional |relevant )?(experience|employment( history)?|work history)$/i, 'experience'],
  [/^(personal |selected |academic )?projects$/i, 'projects'],
  [/^certifications?( (and|&) education)?$/i, 'certifications'],
  [/^education( (and|&) (certifications?|training))?$/i, 'education'],
];

function headingOf(line: ResumeLine): Section | null {
  const t = line.text.replace(/[:\s]+$/, '');
  if (t.length > 40) return null;
  for (const [re, section] of HEADINGS) if (re.test(t)) return section;
  return null;
}

/** "Jun 2024" → "2024-06"; "03/2021" → "2021-03"; "2023" → "2023-01"; "Present" → "present". */
export function toYearMonth(s: string): string {
  const t = s.trim().toLowerCase();
  if (/^(present|current|now|today)$/.test(t)) return 'present';
  let m = t.match(/^([a-z]+)\.?\s+(\d{4})$/);
  if (m) return `${m[2]}-${MONTHS[m[1]!.slice(0, 4) === 'sept' ? 'sept' : m[1]!.slice(0, 3)] ?? '01'}`;
  m = t.match(/^(\d{1,2})\/(\d{4})$/);
  if (m) return `${m[2]}-${m[1]!.padStart(2, '0')}`;
  return `${t}-01`;
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 24) || 'item';

// ------------------------------------------------------------------ parsing

interface Block {
  header: string[];
  bullets: string[];
}

/**
 * Splits a section into entries: header lines (title, company, dates) followed by bullets. A line is a
 * bullet when it starts with a bullet glyph or sits further right than the section's left edge. A bullet
 * line that starts lowercase right after a full-width line is a wrapped continuation of that bullet.
 */
function blocks(lines: ResumeLine[]): Block[] {
  const left = Math.min(...lines.map((l) => l.x));
  // With bullet glyphs, an indented line without one is a wrapped bullet. Without glyphs (CSS-drawn
  // bullets), only a line that starts in lowercase can safely be called a continuation.
  const usesGlyphs = lines.some((l) => BULLET.test(l.text));
  const out: Block[] = [];
  let cur: Block | null = null;
  let prev: ResumeLine | null = null;
  for (const line of lines) {
    const glyph = BULLET.test(line.text);
    const indented = line.x > left + 6;
    const text = line.text.replace(BULLET, '').trim();
    const continues =
      prev !== null && cur !== null && cur.bullets.length > 0 && !glyph && indented && (usesGlyphs || /^[a-z0-9(,&]/.test(text));
    if (continues) {
      cur!.bullets[cur!.bullets.length - 1] += ` ${text}`;
    } else if (glyph || (indented && cur && (cur.bullets.length > 0 || cur.header.length > 0))) {
      cur ??= { header: [], bullets: [] };
      cur.bullets.push(text);
    } else {
      if (!cur || cur.bullets.length > 0) {
        cur = { header: [], bullets: [] };
        out.push(cur);
      }
      cur.header.push(text);
    }
    prev = line;
  }
  return out.filter((b) => b.header.length || b.bullets.length);
}

function splitOutsideParens(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === '(' || ch === '[') depth++;
    if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    if (depth === 0 && /[,;|•·]/.test(ch)) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out.map((x) => x.trim().replace(/\.$/, '')).filter(Boolean);
}

function splitParts(s: string): string[] {
  return s
    .split(/\s*[|•·]\s*|\s+[–—-]\s+|\s{2,}/)
    .map((p) => p.trim().replace(/[,;]$/, ''))
    .filter(Boolean);
}

export function parseResume(lines: ResumeLine[]): ResumeDraft {
  const warnings: string[] = [];
  const all = lines.map((l) => l.text).join('\n');
  const email = all.match(EMAIL)?.[0] ?? '';
  const phone = all.match(PHONE)?.[0]?.trim() ?? '';
  const linkedin = all.match(LINKEDIN)?.[0]?.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '') ?? '';
  const github = all.match(GITHUB)?.[0]?.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '') ?? '';

  // Split into sections; everything before the first heading is the header (name + contact).
  const sections = new Map<Section, ResumeLine[]>();
  const head: ResumeLine[] = [];
  let current: Section | null = null;
  for (const line of lines) {
    const h = headingOf(line);
    if (h) {
      current = h;
      if (!sections.has(h)) sections.set(h, []);
      continue;
    }
    if (current) sections.get(current)!.push(line);
    else head.push(line);
  }

  const biggest = head.length ? head.reduce((a, b) => (b.size > a.size ? b : a), head[0]!) : null;
  const nameLine = biggest && biggest.size > 0 ? biggest : head[0];
  const name = nameLine && !EMAIL.test(nameLine.text) ? nameLine.text.replace(/\s*\|.*$/, '') : '';
  if (!name) warnings.push('Could not find the name at the top of the resume.');
  const contactText = head.filter((l) => l !== nameLine).map((l) => l.text).join(' | ');
  const location = contactText.match(CITY_STATE)?.[0] ?? (/\bremote\b/i.test(contactText) ? 'Remote' : '');
  if (!email) warnings.push('No email address found.');
  if (!phone) warnings.push('No phone number found.');
  if (!location) warnings.push('No "City, ST" location found in the header.');

  // Summary: the section's text as one paragraph.
  const summaryText = (sections.get('summary') ?? []).map((l) => l.text).join(' ').trim();
  if (!summaryText) warnings.push('No summary section: add one before tailoring (it is used at the top of every resume).');

  // Skills: "Category: a, b, c" lines; a line without a category continues the previous one (it wrapped).
  // Items split on commas/semicolons outside parentheses, so "mobile testing (iOS, Android)" stays whole.
  const rawSkills: Array<{ category: string; text: string }> = [];
  for (const line of sections.get('skills') ?? []) {
    const text = line.text.replace(BULLET, '');
    const m = text.match(/^([^:,()]{2,40}):\s*(.+)$/);
    if (m) rawSkills.push({ category: m[1]!.trim(), text: m[2]! });
    else if (rawSkills.length && !BULLET.test(line.text)) rawSkills[rawSkills.length - 1]!.text += ` ${text}`;
    else rawSkills.push({ category: 'Skills', text });
  }
  const skills: MasterResume['skills'] = [];
  for (const { category, text } of rawSkills) {
    const items = splitOutsideParens(text).filter((x) => x.length <= 60);
    if (!items.length) continue;
    const existing = skills.find((x) => x.category === category);
    if (existing) existing.items.push(...items);
    else skills.push({ category, items });
  }
  if (!skills.length) warnings.push('No skills section found.');

  // Experience: header lines carry title / company / location / dates.
  const experience: MasterResume['experience'] = [];
  const usedIds = new Set<string>();
  const uniqueId = (base: string) => {
    let id = slug(base);
    for (let i = 2; usedIds.has(id); i++) id = `${slug(base)}-${i}`;
    usedIds.add(id);
    return id;
  };
  for (const b of blocks(sections.get('experience') ?? [])) {
    const headerText = b.header.join(' | ');
    const range = headerText.match(RANGE);
    const parts = splitParts(headerText.replace(RANGE, ' ')).filter((p) => !/^(\d{4}|present)$/i.test(p));
    const locIdx = parts.findIndex((p) => CITY_STATE.test(p) || /^remote$/i.test(p) || /^hybrid$/i.test(p));
    const loc = locIdx >= 0 ? parts.splice(locIdx, 1)[0]! : null;
    const [title = '', company = ''] = parts;
    const label = `${title || '?'} at ${company || '?'}`;
    if (!range) warnings.push(`${label}: no date range found; enter its start and end below.`);
    if (!company) warnings.push(`${label}: could not tell the company apart from the title.`);
    if (!b.bullets.length) {
      warnings.push(`${label}: no bullet points found under this role; it was left out.`);
      continue;
    }
    const id = uniqueId(company || title);
    experience.push({
      id,
      title,
      company,
      location: loc,
      // Left empty when the resume has no dates: the setup page asks for them instead of inventing any.
      start: range ? toYearMonth(range[1]!) : '',
      end: range ? toYearMonth(range[2]!) : '',
      bullets: b.bullets.map((text, i) => ({ id: `${id}-${i + 1}`, text })),
    });
  }
  if (!experience.length) warnings.push('No work experience with bullet points found.');

  const projects: MasterResume['projects'] = [];
  for (const b of blocks(sections.get('projects') ?? [])) {
    const nameText = splitParts(b.header.join(' | '))[0] ?? 'Project';
    const url = b.header.join(' ').match(/https?:\/\/\S+|(?:github\.com|gitlab\.com)\/\S+/)?.[0];
    if (!b.bullets.length) continue;
    const id = uniqueId(nameText);
    projects.push({ id, name: nameText, ...(url ? { url } : {}), bullets: b.bullets.map((text, i) => ({ id: `${id}-${i + 1}`, text })) });
  }

  // Education and certifications: one line each, kept verbatim.
  const certifications: string[] = [];
  const education: MasterResume['education'] = [];
  for (const section of ['education', 'certifications'] as const) {
    for (const line of sections.get(section) ?? []) {
      const text = line.text.replace(BULLET, '').trim();
      // A line naming a school is education even when it says "certificate" (a college certificate program).
      const isSchool = /\b(college|university|institute|academy|school|bootcamp|polytechnic)\b/i.test(text);
      const isCert = !isSchool && /\b(certifi\w*|licen[sc]e\w*|ISTQB|PMP|CompTIA)/i.test(text);
      if (isCert) certifications.push(text);
      else education.push({ line: text });
    }
  }

  return {
    name,
    email,
    phone,
    location,
    linkedin,
    github,
    experienceYears: yearsOfExperience(experience),
    warnings,
    master: {
      contact: {
        name,
        location,
        phone,
        email,
        ...(linkedin ? { linkedin } : {}),
        ...(github ? { github } : {}),
      },
      summaries: [{ id: 'sum-resume', approved: true, text: summaryText }],
      skills,
      experience,
      projects,
      certifications,
      education,
    },
  };
}

/** Months covered by any role (overlapping roles count once), as years rounded to the half. */
export function yearsOfExperience(roles: Array<{ start: string; end: string }>, now = new Date()): number {
  const months = new Set<number>();
  const idx = (ym: string) => (ym === 'present' ? now.getFullYear() * 12 + now.getMonth() : Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7)) - 1);
  const known = (ym: string) => ym === 'present' || /^\d{4}-\d{2}$/.test(ym);
  for (const r of roles) {
    if (!known(r.start) || !known(r.end)) continue; // a role without dates adds nothing rather than a guess
    for (let m = idx(r.start); m <= idx(r.end); m++) months.add(m);
  }
  return Math.round((months.size / 12) * 2) / 2;
}
