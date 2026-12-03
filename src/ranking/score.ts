import type { BotConfig } from '../config/load.ts';
import { metroLabel } from '../config/states.ts';
import { normalizeTitle, titleMatcher } from '../discovery/normalize.ts';
import type { LocationFit } from '../discovery/types.ts';
import { findBlockers, type Blocker, type BlockerKind } from './blockers.ts';
import { classifyLines, type LineContext } from './sections.ts';
import { findSkills, resumeSkillDefs, SKILL_KIND, withImplied, type SkillDef } from './skills.ts';

/** Bump when scoring logic changes so stored rankings are recomputed. */
export const RANKER_VERSION = 'rules-2';

export interface Candidate {
  skills: Set<string>;
  years: number;
}

export interface JobInput {
  title: string;
  company: string;
  descriptionText: string;
  locationFit: LocationFit;
  locationRaw: string;
  yearsMin: number | null;
  /** False when discovery found no company-owned application page. Defaults to true. */
  applyResolved?: boolean;
}

/** Postings naming fewer tools than this give proportionally less skill credit. */
const MIN_SKILL_EVIDENCE = 3;

export type Decision = 'auto' | 'review' | 'skip';

export interface Ranking {
  score: number;
  breakdown: { skills: number; seniority: number; domain: number; location: number; title: number };
  matchedSkills: string[];
  missingSkills: Array<{ name: string; context: 'required' | 'preferred' }>;
  domainHits: string[];
  blockers: Blocker[];
  seniorFlag: boolean;
  reasons: string[];
  gaps: string[];
  decision: Decision;
}

/** Extra dictionary entries for this person (their own resume skills), or none for the QA profile. */
export function extraSkillsFor(config: BotConfig): SkillDef[] {
  return config.targets.role_family === 'custom' ? resumeSkillDefs(config.master.skills.flatMap((s) => s.items)) : [];
}

/** Skills come only from the master resume, so scores reflect real experience. */
export function candidateFromConfig(config: BotConfig): Candidate {
  const m = config.master;
  const text = [
    ...m.summaries.filter((s) => s.approved).map((s) => s.text),
    ...m.skills.flatMap((s) => s.items),
    ...m.experience.flatMap((e) => [e.title, ...e.bullets.map((b) => b.text)]),
    ...m.projects.flatMap((p) => p.bullets.map((b) => b.text)),
    ...m.certifications,
  ].join('\n');
  return { skills: withImplied(findSkills(text, extraSkillsFor(config))), years: config.profile.experience_years };
}

const CONTEXT_WEIGHT: Record<Exclude<LineContext, 'ignore'>, number> = { required: 1, other: 0.75, preferred: 0.4 };
const KIND_WEIGHT = { tool: 1, practice: 0.5 } as const;
const STRONG_SENIOR = /\b(lead|principal|staff|manager|director|architect|head)\b/i;
const MILD_SENIOR = /\b(senior|sr)\b/i;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Skills a posting asks for, each weighted by the strongest section it appears
 * in: requirements 1, responsibilities 0.75, nice-to-have 0.4. Boilerplate is ignored.
 */
export function askedSkills(title: string, descriptionText: string, extra: readonly SkillDef[] = []): Map<string, number> {
  const asked = new Map<string, number>();
  const bump = (skill: string, weight: number) => asked.set(skill, Math.max(asked.get(skill) ?? 0, weight));
  for (const skill of findSkills(title, extra)) bump(skill, CONTEXT_WEIGHT.required);
  for (const line of classifyLines(descriptionText)) {
    if (line.context === 'ignore') continue;
    for (const skill of findSkills(line.text, extra)) bump(skill, CONTEXT_WEIGHT[line.context]);
  }
  return asked;
}

export function rankJob(job: JobInput, candidate: Candidate, config: BotConfig): Ranking {
  const { rules, targets } = config;
  const w = rules.scoring.weights;
  const lines = classifyLines(job.descriptionText);

  // ---- skills: weight each skill by the strongest section it appears in
  const asked = askedSkills(job.title, job.descriptionText, extraSkillsFor(config));
  let total = 0;
  let matched = 0;
  const matchedSkills: Array<[string, number]> = [];
  const missing: Array<[string, number]> = [];
  for (const [skill, ctxWeight] of asked) {
    const weight = ctxWeight * KIND_WEIGHT[SKILL_KIND.get(skill) ?? 'tool'];
    total += weight;
    if (candidate.skills.has(skill)) {
      matched += weight;
      matchedSkills.push([skill, weight]);
    } else {
      missing.push([skill, ctxWeight]);
    }
  }
  const byWeight = (a: [string, number], b: [string, number]) => b[1] - a[1] || a[0].localeCompare(b[0]);
  matchedSkills.sort(byWeight);
  missing.sort(byWeight);
  // A snippet naming one tool you have is weak evidence of fit, so scale it down.
  const evidence = Math.min(1, total / MIN_SKILL_EVIDENCE);
  const skillsPts =
    total === 0 ? Math.round(w.skills * 0.25) : Math.round(((w.skills * matched) / total) * evidence);

  // ---- seniority
  const perYear = w.seniority * 0.3;
  let seniorityPts =
    job.yearsMin === null
      ? Math.round(w.seniority * 0.75)
      : job.yearsMin <= candidate.years
        ? w.seniority
        : Math.max(0, w.seniority - perYear * (job.yearsMin - candidate.years));
  const strongWord = job.title.match(STRONG_SENIOR)?.[0];
  const mildWord = job.title.match(MILD_SENIOR)?.[0];
  if (strongWord) seniorityPts -= w.seniority * 0.4;
  else if (mildWord) seniorityPts -= w.seniority * 0.2;
  seniorityPts = Math.max(0, Math.round(seniorityPts));
  const seniorWord = rules.scoring.senior_title_words.find((word) =>
    new RegExp(`\\b${escape(word.replace(/\.$/, ''))}\\b`, 'i').test(job.title),
  );
  const seniorFlag = Boolean(seniorWord) || (job.yearsMin ?? 0) >= rules.scoring.senior_flag_min_years;

  // ---- domain (full text: "About us" is where companies say they are a bank)
  const haystack = `${job.title}\n${job.company}\n${job.descriptionText}`;
  const domainHits = rules.scoring.domain_keywords.filter((kw) => new RegExp(`\\b${escape(kw)}s?\\b`, 'i').test(haystack));
  const domainPts = domainHits.length >= 2 ? w.domain : domainHits.length === 1 ? Math.round(w.domain / 2) : 0;

  // ---- location
  const locationPts = job.locationFit === 'other' ? 0 : w.location;

  // ---- title ("Software Engineer in Test" is SDET; "Quality Assurance" is QA)
  const titleNorm = normalizeTitle(job.title)
    .replace(/\bsoftware (development )?engineer in test\b/g, 'sdet')
    .replace(/\bquality assurance\b/g, 'qa');
  const termNorm = (t: string) => normalizeTitle(t).replace(/\bquality assurance\b/g, 'qa');
  const matchedTerm = targets.search_terms.find((t) => titleNorm.includes(termNorm(t)));
  const titleMax = rules.scoring.title_match_points;
  const titlePts = matchedTerm ? titleMax : titleMatcher(targets).looksRelevant(job.title) ? Math.round(titleMax * 0.6) : 0;

  const score = Math.max(0, Math.min(100, skillsPts + seniorityPts + domainPts + locationPts + titlePts));

  // ---- blockers
  const enabled: Record<BlockerKind, boolean> = {
    degree: rules.blockers.degree_required_without_equivalent,
    clearance: rules.blockers.security_clearance,
    citizenship: rules.blockers.visa_restriction,
    sponsorship: rules.blockers.visa_restriction,
    suspicious: true,
  };
  const blockers = findBlockers(lines, {
    requiresSponsorship: config.answers.work_authorization.requires_sponsorship_now_or_future,
  }).filter((b) => enabled[b.kind]);

  // ---- decision
  let decision: Decision;
  if (job.locationFit === 'other') decision = 'skip';
  else if (blockers.length > 0) decision = 'review';
  // Auto-submit only to the company's own form, and never to a role above the candidate's level.
  else if (score >= rules.apply.auto_submit_min_score && !seniorFlag && job.applyResolved !== false) decision = 'auto';
  else if (score >= rules.apply.review_min_score) decision = 'review';
  else decision = 'skip';

  // ---- explanation
  const skillCount = asked.size;
  const reasonCandidates: Array<[number, string]> = [
    [
      skillsPts,
      skillCount === 0
        ? 'No specific tools listed in the posting'
        : `Has ${matchedSkills.length} of ${skillCount} skills it lists: ${matchedSkills.slice(0, 5).map(([s]) => s).join(', ') || 'none'}`,
    ],
    [
      seniorityPts,
      job.yearsMin === null ? 'No years-of-experience requirement stated' : `Asks ${job.yearsMin}+ years; you have ~${candidate.years}`,
    ],
    [domainPts, targets.role_family === 'custom' ? `Industry match (${domainHits.join(', ')})` : `Fintech/banking domain (${domainHits.join(', ')})`],
    [locationPts, job.locationFit === 'dfw' ? `In ${metroLabel(targets.locations.metro.name)} (${job.locationRaw})` : 'Remote (US)'],
    [titlePts, matchedTerm ? `Title matches your target "${matchedTerm}"` : targets.role_family === 'custom' ? 'Related title' : 'QA-related title'],
  ];
  const reasons = reasonCandidates
    .filter(([pts]) => pts > 0)
    .sort((a, b) => b[0] - a[0])
    .slice(0, 3)
    .map(([, text]) => text);

  const gaps: string[] = [];
  for (const b of blockers) gaps.push(`Blocker (${b.kind}): "${b.evidence}"`);
  if (job.applyResolved === false) gaps.push('No company application page found (listed only on job boards)');
  if (total > 0 && evidence < 1) gaps.push('Posting names few tools; skill fit is uncertain');
  const missingRequired = missing.filter(([, c]) => c >= CONTEXT_WEIGHT.other).map(([s]) => s);
  const missingPreferred = missing.filter(([, c]) => c < CONTEXT_WEIGHT.other).map(([s]) => s);
  if (missingRequired.length) gaps.push(`Missing listed skills: ${missingRequired.slice(0, 5).join(', ')}`);
  if (missingPreferred.length) gaps.push(`Missing nice-to-haves: ${missingPreferred.slice(0, 5).join(', ')}`);
  if (job.yearsMin !== null && job.yearsMin > candidate.years) {
    gaps.push(`Asks ${job.yearsMin}+ years (you have ~${candidate.years})`);
  }
  if (strongWord || mildWord) gaps.push(`Senior-level title ("${strongWord ?? mildWord}")`);
  if (job.locationFit === 'other') gaps.push(`Outside ${metroLabel(targets.locations.metro.name)} and not US-remote (${job.locationRaw})`);
  if (domainHits.length === 0 && rules.scoring.domain_keywords.length > 0) {
    gaps.push(targets.role_family === 'custom' ? `No ${rules.scoring.domain_keywords.slice(0, 3).join('/')} signal` : 'No fintech/banking signal');
  }

  return {
    score,
    breakdown: { skills: skillsPts, seniority: seniorityPts, domain: domainPts, location: locationPts, title: titlePts },
    matchedSkills: matchedSkills.map(([s]) => s),
    missingSkills: missing.map(([name, c]) => ({ name, context: c < CONTEXT_WEIGHT.other ? 'preferred' : 'required' })),
    domainHits,
    blockers,
    seniorFlag,
    reasons,
    gaps: gaps.slice(0, 5),
    decision,
  };
}
