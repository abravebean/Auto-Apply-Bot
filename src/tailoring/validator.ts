import type { MasterResume, Rules } from '../config/schema.ts';
import type { TailoredResume } from './types.ts';

/**
 * The no-invention guarantee, enforced in code. A tailored resume may only
 * select and reorder master content; any line that cannot be traced to the
 * master, or that breaks one of the user's resume rules, blocks the application.
 */
export type ViolationRule =
  | 'contact_mismatch'
  | 'untraceable_summary'
  | 'untraceable_bullet'
  | 'role_mismatch'
  | 'missing_role'
  | 'locked_title'
  | 'forbidden_title'
  | 'untraceable_skill'
  | 'untraceable_project'
  | 'untraceable_certification'
  | 'education_line'
  | 'forbidden_term'
  | 'forbidden_pattern'
  | 'degree_claim'
  | 'page_limit';

export interface Violation {
  rule: ViolationRule;
  detail: string;
}

// Dotted forms end in "." so they use (?!\w) rather than \b; "masters" counts only before in/of/degree.
const DEGREE_CLAIM =
  /(?<!\w)(bachelor(['’]?s)?|master['’]s|masters?(?=\s+(in|of|degree)\b)|associate['’]?s degree|[bm]\.\s?[sa]\.|ph\.?\s?d\.?|(bs|ba|ms)(?=\s+(in|degree)\b)|degree in)(?!\w)/i;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Whole-term match that also works for terms starting or ending in a symbol (C++, C#, .NET). */
const termRegex = (term: string) => new RegExp(`(?<!\\w)${escape(term)}(?!\\w)`, 'i');

/** The full resume built straight from the master: the baseline every rule must accept. */
export function fromMaster(master: MasterResume): TailoredResume {
  const summary = master.summaries.find((s) => s.approved) ?? master.summaries[0]!;
  return {
    contact: { ...master.contact },
    summary: { id: summary.id, text: summary.text },
    skills: master.skills.map((s) => ({ category: s.category, items: [...s.items] })),
    experience: master.experience.map((e) => ({
      id: e.id,
      title: e.title,
      company: e.company,
      location: e.location,
      start: e.start,
      end: e.end,
      bullets: e.bullets.map((b) => ({ ...b })),
    })),
    projects: master.projects.map((p) => ({ id: p.id, name: p.name, url: p.url, bullets: p.bullets.map((b) => ({ ...b })) })),
    certifications: [...master.certifications],
    education: master.education.map((e) => e.line),
  };
}

/** Every string that ends up on the page. */
export function resumeText(r: TailoredResume): string {
  return [
    ...Object.values(r.contact).filter((v): v is string => typeof v === 'string'),
    r.summary.text,
    ...r.skills.flatMap((s) => [s.category, ...s.items]),
    ...r.experience.flatMap((e) => [e.title, e.company, e.location ?? '', ...e.bullets.map((b) => b.text)]),
    ...r.projects.flatMap((p) => [p.name, p.url ?? '', ...p.bullets.map((b) => b.text)]),
    ...r.certifications,
    ...r.education,
  ].join('\n');
}

export function validateResume(r: TailoredResume, master: MasterResume, rules: Rules['resume_rules']): Violation[] {
  const v: Violation[] = [];
  const add = (rule: ViolationRule, detail: string) => v.push({ rule, detail });

  // contact
  const mc = master.contact;
  for (const key of Object.keys({ ...mc, ...r.contact }) as Array<keyof typeof mc>) {
    if (r.contact[key] !== mc[key]) add('contact_mismatch', `${key}: "${String(r.contact[key])}"`);
  }

  // summary: must be an approved master summary, verbatim
  const summary = master.summaries.find((s) => s.id === r.summary.id);
  if (!summary || !summary.approved || summary.text !== r.summary.text) {
    add('untraceable_summary', r.summary.text.slice(0, 80));
  }

  // experience: same roles, same facts, bullets verbatim from that same role
  const masterRoles = new Map(master.experience.map((e) => [e.id, e]));
  for (const role of r.experience) {
    const m = masterRoles.get(role.id);
    if (!m) {
      add('role_mismatch', `unknown role "${role.id}"`);
      continue;
    }
    for (const field of ['title', 'company', 'location', 'start', 'end'] as const) {
      if (role[field] !== m[field]) add('role_mismatch', `${role.id}.${field}: "${String(role[field])}" (master: "${String(m[field])}")`);
    }
    const locked = rules.locked_titles[role.id];
    if (locked !== undefined && role.title !== locked) add('locked_title', `${role.id} must be titled "${locked}"`);
    for (const word of rules.forbidden_titles_for[role.id] ?? []) {
      if (termRegex(word).test(role.title)) add('forbidden_title', `${role.id} titled "${role.title}"`);
    }
    const allowed = new Map(m.bullets.map((b) => [b.id, b.text]));
    for (const b of role.bullets) {
      if (allowed.get(b.id) !== b.text) add('untraceable_bullet', `${role.id}: "${b.text.slice(0, 80)}"`);
    }
  }
  const present = new Set(r.experience.map((e) => e.id));
  for (const m of master.experience) if (!present.has(m.id)) add('missing_role', `${m.title} at ${m.company}`);

  // skills: each item verbatim, under its master category
  const masterSkills = new Map(master.skills.map((s) => [s.category, new Set(s.items)]));
  for (const group of r.skills) {
    for (const item of group.items) {
      if (!masterSkills.get(group.category)?.has(item)) add('untraceable_skill', `${group.category}: ${item}`);
    }
  }

  // projects
  const masterProjects = new Map(master.projects.map((p) => [p.id, p]));
  for (const p of r.projects) {
    const m = masterProjects.get(p.id);
    if (!m || m.name !== p.name || m.url !== p.url) {
      add('untraceable_project', p.name);
      continue;
    }
    const allowed = new Map(m.bullets.map((b) => [b.id, b.text]));
    for (const b of p.bullets) if (allowed.get(b.id) !== b.text) add('untraceable_bullet', `${p.id}: "${b.text.slice(0, 80)}"`);
  }

  // certifications and education
  const certs = new Set(master.certifications);
  for (const c of r.certifications) if (!certs.has(c)) add('untraceable_certification', c);
  if (rules.required_education_line) {
    if (r.education.length !== 1 || r.education[0] !== rules.required_education_line) {
      add('education_line', `must be exactly "${rules.required_education_line}"`);
    }
  } else {
    // No fixed line set (most people): every education line must come from the master resume.
    const lines = new Set(master.education.map((e) => e.line));
    for (const e of r.education) if (!lines.has(e)) add('education_line', `"${e}" is not in the master resume`);
  }

  // rules over the whole page
  const text = resumeText(r);
  for (const term of rules.forbidden_terms) {
    if (termRegex(term).test(text)) add('forbidden_term', term);
  }
  for (const pattern of rules.forbidden_patterns) {
    if (new RegExp(pattern, 'i').test(text)) add('forbidden_pattern', pattern);
  }
  if (rules.forbid_degree_claims) {
    const m = text.match(DEGREE_CLAIM);
    if (m) add('degree_claim', m[0]);
  }
  return v;
}
