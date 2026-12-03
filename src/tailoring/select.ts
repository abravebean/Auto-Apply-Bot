import type { MasterResume } from '../config/schema.ts';
import { askedSkills } from '../ranking/score.ts';
import { findSkills as findSkillsBase, type SkillDef } from '../ranking/skills.ts';
import type { Bullet, TailoredResume } from './types.ts';

/**
 * Rules-only tailoring: picks and orders master content by relevance to the
 * posting. It never writes text; it only chooses among verbatim master lines.
 */
export interface SelectOptions {
  maxBulletsPerRole: number;
  /** Industry words (rules.scoring.domain_keywords); bullets sharing them with the posting rank higher. */
  domainKeywords?: string[];
  /** The person's own resume skills as extra dictionary entries (non-QA profiles). */
  extraSkills?: readonly SkillDef[];
}

export interface Selection {
  resume: TailoredResume;
  /** Relevance per bullet, keyed "<roleOrProjectId>:<bulletId>". */
  relevance: Map<string, number>;
  /** Approved summaries shorter than the chosen one, shortest last, for fitting the page. */
  shorterSummaries: Array<{ id: string; text: string }>;
}

/** Roles that show QA/engineering work. Others (e.g. support) contribute at most one bullet. */
const CORE_ROLE = /\b(qa|quality|test|tester|testing|sdet|engineer|developer|analyst|automation)\b/i;
export const isCoreRole = (title: string) => CORE_ROLE.test(title);
const QUANTIFIED = /\d/;
const QUANTIFIED_BONUS = 0.3;
const DOMAIN_BONUS = 0.5;

const STOPWORDS = new Set(
  'with that this from they their have will your into each about using across before after while within team teams work working build building'.split(' '),
);

function tokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9+#.]+/)
      .map((t) => t.replace(/^\.+|\.+$/g, '')) // "playwright." → "playwright"; keeps "node.js"
      .filter((t) => t.length >= 4 && !STOPWORDS.has(t)),
  );
}

export interface JobText {
  title: string;
  descriptionText: string;
}

export function selectResume(master: MasterResume, job: JobText, opts: SelectOptions): Selection {
  const extra = opts.extraSkills ?? [];
  const findSkills = (text: string) => findSkillsBase(text, extra);
  const asked = askedSkills(job.title, job.descriptionText, extra);
  const jobTokens = tokens(`${job.title}\n${job.descriptionText}`);
  const relevance = new Map<string, number>();

  const domainRe = (opts.domainKeywords ?? []).map((k) => new RegExp(`\\b${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}s?\\b`, 'i'));
  const postingDomain = domainRe.some((re) => re.test(`${job.title}\n${job.descriptionText}`));

  const score = (text: string): number => {
    let s = 0;
    for (const skill of findSkills(text)) s += asked.get(skill) ?? 0;
    let shared = 0;
    for (const t of tokens(text)) if (jobTokens.has(t)) shared++;
    s += 0.1 * shared;
    // When the posting gives little signal, measurable results and same-industry work still stand out.
    if (QUANTIFIED.test(text)) s += QUANTIFIED_BONUS;
    if (postingDomain && domainRe.some((re) => re.test(text))) s += DOMAIN_BONUS;
    return s;
  };

  const pick = (ownerId: string, bullets: Bullet[], max: number): Bullet[] => {
    const scored = bullets.map((b, i) => {
      const r = score(b.text);
      relevance.set(`${ownerId}:${b.id}`, r);
      return { b, r, i };
    });
    return scored
      .sort((a, b) => b.r - a.r || a.i - b.i)
      .slice(0, max)
      .map((x) => ({ ...x.b }));
  };

  // Summary: the approved one naming the most of what the posting asks for, but
  // judged on skills only (a long summary should not win on word overlap), shorter on ties.
  const skillScore = (text: string) => [...findSkills(text)].reduce((n, s) => n + (asked.get(s) ?? 0), 0);
  const approved = master.summaries.filter((s) => s.approved);
  const ranked = approved
    .map((s, i) => ({ s, r: skillScore(s.text), i }))
    .sort((a, b) => b.r - a.r || a.s.text.length - b.s.text.length || a.i - b.i);
  const summary = ranked[0]!.s;
  const shorterSummaries = approved
    .filter((s) => s.text.length < summary.text.length)
    .sort((a, b) => b.text.length - a.text.length)
    .map((s) => ({ id: s.id, text: s.text }));

  // Skills: categories stay in master order; within each, what the posting asks for comes first.
  const itemWeight = (item: string) => Math.max(0, ...[...findSkills(item)].map((s) => asked.get(s) ?? 0));
  const skills = master.skills.map((group) => ({
    category: group.category,
    items: group.items
      .map((item, i) => ({ item, w: itemWeight(item), i }))
      .sort((a, b) => b.w - a.w || a.i - b.i)
      .map((x) => x.item),
  }));

  return {
    resume: {
      contact: { ...master.contact },
      summary: { id: summary.id, text: summary.text },
      skills,
      experience: master.experience.map((e) => ({
        id: e.id,
        title: e.title,
        company: e.company,
        location: e.location,
        start: e.start,
        end: e.end,
        bullets: pick(e.id, e.bullets, isCoreRole(e.title) ? opts.maxBulletsPerRole : 1),
      })),
      projects: master.projects.map((p) => ({ id: p.id, name: p.name, url: p.url, bullets: pick(p.id, p.bullets, 2) })),
      certifications: [...master.certifications],
      education: master.education.map((e) => e.line),
    },
    relevance,
    shorterSummaries,
  };
}

/**
 * Removes the single least relevant bullet to help the page fit. Ties go to the
 * role with the most bullets, so no one job is gutted. Roles keep at least
 * `minPerRole` bullets (non-QA roles 1); one project bullet is kept until
 * every role is at its minimum. Returns null when nothing more can be removed.
 */
export function trimOneBullet(resume: TailoredResume, relevance: Map<string, number>, minPerRole: number): TailoredResume | null {
  type Candidate = { kind: 'project' | 'role'; owner: number; idx: number; r: number; size: number };
  const roleCandidates: Candidate[] = [];
  resume.experience.forEach((e, owner) => {
    const min = isCoreRole(e.title) ? minPerRole : Math.min(1, minPerRole);
    if (e.bullets.length <= min) return;
    e.bullets.forEach((b, idx) =>
      roleCandidates.push({ kind: 'role', owner, idx, r: relevance.get(`${e.id}:${b.id}`) ?? 0, size: e.bullets.length }),
    );
  });
  const projectBullets = resume.projects.reduce((n, p) => n + p.bullets.length, 0);
  const projectCandidates: Candidate[] = [];
  resume.projects.forEach((p, owner) =>
    p.bullets.forEach((b, idx) =>
      projectCandidates.push({ kind: 'project', owner, idx, r: relevance.get(`${p.id}:${b.id}`) ?? 0, size: p.bullets.length }),
    ),
  );
  // Protect the best project bullet while roles can still give something up.
  const keepOneProject = roleCandidates.length > 0 && projectBullets > 0;
  const projectPool = keepOneProject
    ? projectCandidates.sort((a, b) => b.r - a.r || a.owner - b.owner || a.idx - b.idx).slice(1)
    : projectCandidates;
  const candidates = [...roleCandidates, ...projectPool];
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.r - b.r || b.size - a.size || b.owner - a.owner || b.idx - a.idx);
  const drop = candidates[0]!;
  const next: TailoredResume = structuredClone(resume);
  const list = drop.kind === 'project' ? next.projects[drop.owner]!.bullets : next.experience[drop.owner]!.bullets;
  list.splice(drop.idx, 1);
  return next;
}
