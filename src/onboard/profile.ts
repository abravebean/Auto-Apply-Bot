import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { loadConfig, type BotConfig } from '../config/load.ts';
import type { MasterResume } from '../config/schema.ts';
import { titleLooksRelevant } from '../discovery/normalize.ts';
import { STATE_NAMES } from '../config/states.ts';

/**
 * Creates a profile for another person from their reviewed resume draft and the answers THEY gave.
 *
 * What only the person can say (work authorization, sponsorship, salary, relocation, EEO, consent to share
 * data with employers) comes from the setup form, never from the resume. Missing answers are not filled in:
 * the bot then sends any form asking that question to the review queue.
 */
export interface PersonSetup {
  id: string;
  /** Who runs the bot for this person (shown on the dashboard; gates real submissions). */
  managedBy: string;
  contact: { firstName: string; lastName: string; email: string; phone: string; linkedin?: string; github?: string };
  location: { city: string; state: string };
  experienceYears: number;
  master: MasterResume;
  targets: {
    /** Job titles to search for, e.g. ["Data Analyst", "BI Analyst"]. */
    titles: string[];
    /** Extra nearby cities that count as local. */
    nearbyCities: string[];
    remoteUs: boolean;
    /** Industry words that earn domain points, e.g. ["healthcare", "hospital"]. */
    industries: string[];
  };
  answers: {
    authorizedToWorkInUs: boolean;
    requiresSponsorship: boolean;
    /** Only used when a form requires it. */
    salaryUsd: number | null;
    noticeWeeks: number;
    willingToRelocate: boolean;
    /** Work arrangements the person accepts, preferred first. */
    arrangements: Array<'remote' | 'hybrid' | 'onsite'>;
    over18: boolean;
    backgroundCheckOk: boolean;
    /** Lets the bot tick required privacy/terms boxes on application forms. */
    consentDataProcessing: boolean;
  };
  /** The person's permission for real submissions. Null = dry runs only, until it is recorded. */
  authorization: { grantedBy: string; grantedAt: string; how: string } | null;
}


export function profileIdFor(name: string, taken: string[]): string {
  const base =
    name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '') // accents: "José" → "jose"
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 30) || 'person';
  let id = base;
  for (let i = 2; taken.includes(id) || id === 'example' || id === 'me'; i++) id = `${base}-${i}`;
  return id;
}

export function listProfileIds(root = process.cwd()): string[] {
  const dir = join(root, 'profiles');
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(dir, d.name, 'profile.yaml')))
    .map((d) => d.name)
    .sort();
}

const url = (s: string | undefined) => (s ? (/^https?:\/\//.test(s) ? s : `https://${s}`) : undefined);

export function setupToFiles(s: PersonSetup): Record<string, unknown> {
  const state = s.location.state.toUpperCase();
  const stateName = STATE_NAMES[state] ?? state;
  // The built-in QA title rules fit QA people; everyone else is matched on their own titles.
  const qa = s.targets.titles.length > 0 && s.targets.titles.every((t) => titleLooksRelevant(t));
  const name = `${s.contact.firstName} ${s.contact.lastName}`.trim();
  return {
    'profile.yaml': {
      id: s.id,
      display_name: name,
      contact: {
        legal_first_name: s.contact.firstName,
        legal_last_name: s.contact.lastName,
        email: s.contact.email,
        phone: s.contact.phone,
        ...(url(s.contact.linkedin) ? { linkedin_url: url(s.contact.linkedin) } : {}),
        ...(url(s.contact.github) ? { github_url: url(s.contact.github) } : {}),
      },
      current_location: { city: s.location.city, state, country: 'US', timezone: 'America/Chicago' },
      experience_years: s.experienceYears,
      master_resume: 'master-resume.yaml',
      managed_by: s.managedBy,
      ...(s.authorization
        ? { authorization: { granted_by: s.authorization.grantedBy, granted_at: s.authorization.grantedAt, how: s.authorization.how } }
        : {}),
    },
    'master-resume.yaml': s.master,
    'targets.yaml': {
      role_family: qa ? 'qa' : 'custom',
      search_terms: s.targets.titles,
      board_search_terms: s.targets.titles.slice(0, 5),
      locations: {
        remote_us: s.targets.remoteUs,
        metro: { name: `${s.location.city} area`, cities: [s.location.city, ...s.targets.nearbyCities], state },
      },
      experience: { max_years_preferred: Math.max(2, Math.ceil(s.experienceYears) + 2) },
      // No company boards yet: Google Jobs finds postings and resolves them to company pages.
      employers: [],
      never_apply: [],
      sources: { ats_boards: true, google_jobs: true, linkedin_alert_emails: false, indeed_alert_emails: false, manual_urls: true },
      google_jobs: {
        max_pages_per_query: 1,
        locations: [`${s.location.city}, ${stateName}, United States`],
        remote_location: 'United States',
        monthly_search_budget: 60,
        every_n_days: 4,
      },
    },
    'rules.yaml': {
      llm: { enabled: false },
      scoring: {
        weights: { skills: 40, seniority: 20, domain: 15, location: 15 },
        title_match_points: 10,
        domain_keywords: s.targets.industries,
        senior_flag_min_years: Math.max(5, Math.ceil(s.experienceYears) + 3),
        senior_title_words: ['Senior', 'Sr.', 'Lead', 'Principal', 'Staff', 'Manager', 'Director'],
      },
      blockers: { degree_required_without_equivalent: s.master.education.length === 0, security_clearance: true, visa_restriction: true },
      apply: {
        auto_submit_min_score: 80,
        review_min_score: 60,
        max_auto_submissions_per_day: 10,
        pacing: { min_seconds_between_applications: 90, max_seconds_between_applications: 300 },
        never: { create_accounts: true, solve_captchas: true, guess_answers: true, apply_twice: true },
      },
      resume_rules: {
        required_education_line: '',
        locked_titles: Object.fromEntries(s.master.experience.map((e) => [e.id, e.title])),
        forbidden_titles_for: {},
        forbidden_terms: [],
        forbidden_patterns: [],
        forbid_degree_claims: false,
        max_pages: 1,
      },
    },
    'answers.yaml': {
      work_authorization: {
        authorized_to_work_in_us: s.answers.authorizedToWorkInUs,
        requires_sponsorship_now_or_future: s.answers.requiresSponsorship,
      },
      ...(s.answers.salaryUsd ? { compensation: { expected_annual_salary_usd: s.answers.salaryUsd, answer_only_if_required: true } } : {}),
      availability: {
        notice_period_weeks: s.answers.noticeWeeks,
        start_date_answer: s.answers.noticeWeeks ? `${s.answers.noticeWeeks} weeks after offer acceptance` : 'Immediately',
      },
      relocation: { willing_to_relocate: s.answers.willingToRelocate },
      ...(s.answers.arrangements.length
        ? { work_arrangement: { preferred: s.answers.arrangements[0], accepts: s.answers.arrangements } }
        : {}),
      // Only what the person told us. "Previously employed here?" etc. stay unanswered, so those forms go to review.
      legal: { over_18: s.answers.over18, background_check_ok: s.answers.backgroundCheckOk },
      how_did_you_hear: { default: 'Company website', by_source: { google_jobs: 'Google', ats_board: 'Company website' } },
      experience: {
        years_qa_text: `${s.experienceYears} years`,
        years_qa_for_ranges: s.experienceYears,
      },
      // Self-identification questions are always declined unless the person changes this file.
      eeo: {
        gender: 'decline',
        race_ethnicity: 'decline',
        hispanic_latino: 'decline',
        veteran_status: 'decline',
        disability_status: 'decline',
        sexual_orientation: 'decline',
        pronouns: 'decline',
      },
      learned: [],
      consent: { data_processing: s.answers.consentDataProcessing },
    },
  };
}

/** Writes profiles/<id>/ and loads it back through the normal validated loader. Refuses to overwrite. */
export function writeProfile(s: PersonSetup, root = process.cwd()): BotConfig {
  if (!/^[a-z0-9-]+$/.test(s.id) || s.id === 'me' || s.id === 'example') throw new Error(`Invalid profile id "${s.id}"`);
  const dir = join(root, 'profiles', s.id);
  if (existsSync(dir)) throw new Error(`profiles/${s.id} already exists`);
  mkdirSync(dir, { recursive: true });
  try {
    for (const [file, data] of Object.entries(setupToFiles(s))) {
      writeFileSync(join(dir, file), `# Created by the dashboard's "Add a person" setup. Edit freely.\n${stringify(data)}`, { mode: 0o600 });
    }
    return loadConfig(s.id, root);
  } catch (err) {
    rmSync(dir, { recursive: true, force: true }); // never leave a half-written profile behind
    throw err;
  }
}

export interface Readiness {
  /** Real submissions are allowed. */
  canSubmit: boolean;
  /** Everything a person must still do, in plain words. */
  missing: string[];
}

/** What stands between this profile and real applications. Your own profile only needs a valid resume. */
export function readiness(config: BotConfig): Readiness {
  const missing: string[] = [];
  const p = config.profile;
  if (p.managed_by && !p.authorization) missing.push(`${p.display_name}'s permission to apply on their behalf`);
  if (!config.master.summaries.some((x) => x.approved && x.text.trim())) missing.push('a summary for the top of the resume');
  if (!config.master.experience.length) missing.push('at least one role with bullet points');
  return { canSubmit: missing.length === 0, missing };
}

export class NotAuthorizedError extends Error {}

/** Real submissions (bot or assisted) for someone else need their recorded permission. Dry runs never do. */
export function assertMaySubmit(config: BotConfig): void {
  const p = config.profile;
  if (p.managed_by && !p.authorization) {
    throw new NotAuthorizedError(
      `${p.display_name} has not given permission to apply on their behalf yet. Record it in the dashboard (People → ${p.display_name}) first; dry runs work without it.`,
    );
  }
}
