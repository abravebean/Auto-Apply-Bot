import type { Browser } from 'playwright';
import type { BotConfig } from '../config/load.ts';
import { recordApplication, setApplicationStatus, setReviewAction, type ApplicationStatus } from '../db/applications.ts';
import type { Db } from '../db/db.ts';
import { upsertJob } from '../db/jobs.ts';
import { normalizeJob } from '../discovery/run.ts';
import type { RawJob } from '../discovery/types.ts';
import { rankPending } from '../ranking/run.ts';
import { tailorJobs } from '../tailoring/run.ts';
import type { PipelineSummary } from '../pipeline/run.ts';

/**
 * Demo data for showing the dashboard without anyone's personal data: a
 * fictional candidate (the committed example profile) and fictional companies
 * on .example domains. The postings go through the real normalize → rank →
 * tailor code, so every score, reason, blocker and resume in the demo is what
 * the system actually computes; only the history (applications, responses,
 * past runs) is scripted.
 */

const DAY = 86_400_000;

/** Small deterministic PRNG so the demo looks the same every time. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface DemoPosting {
  company: string;
  title: string;
  location: string;
  ats: 'greenhouse' | 'lever' | 'ashby' | 'workday' | 'smartrecruiters';
  /** Requirement lines (become a "Requirements" section). */
  reqs: string[];
  about: string;
  extra?: string;
  daysAgo: number;
}

const FINTECH = 'We build payments and lending software used by community banks and credit unions.';
const SAAS = 'We build workflow software for operations teams.';

const STRONG = ['2+ years of QA experience', 'Playwright with TypeScript', 'SQL for validating data', 'Jira', 'API testing with Postman', 'CI/CD with GitHub Actions'];
// Realistic variety: most good postings also ask for a tool or two the candidate doesn't list.
const PLUS_SELENIUM = ['3+ years of QA experience', 'Playwright or Selenium', 'TypeScript or Java', 'SQL', 'Jira', 'GitHub Actions'];
const PLUS_DOCKER = ['2+ years of test automation', 'Playwright', 'JavaScript', 'SQL and PostgreSQL', 'Docker', 'REST API testing'];
const PLUS_PYTHON = ['2+ years in QA', 'Playwright', 'Python or TypeScript', 'SQL', 'Postman', 'Jira', 'Kubernetes a plus'];
const LEAN = ['2+ years of QA experience', 'Playwright', 'SQL', 'Jira', 'Agile/Scrum'];

export const DEMO_POSTINGS: DemoPosting[] = [
  // Strong fits: DFW or remote, the candidate's stack, finance domain.
  { company: 'Bluebonnet Payments', title: 'QA Engineer', location: 'Plano, TX', ats: 'greenhouse', reqs: STRONG, about: FINTECH, daysAgo: 52 },
  { company: 'Northwind Lending', title: 'QA Automation Engineer', location: 'Irving, TX', ats: 'lever', reqs: PLUS_SELENIUM, about: FINTECH, daysAgo: 49 },
  { company: 'Trinity Credit Union Tech', title: 'Software QA Engineer', location: 'Dallas, TX', ats: 'ashby', reqs: STRONG, about: FINTECH, daysAgo: 45 },
  { company: 'Lone Star Ledger', title: 'QA Engineer', location: 'Remote - United States', ats: 'greenhouse', reqs: PLUS_DOCKER, about: FINTECH, daysAgo: 41 },
  { company: 'Pecan Financial', title: 'Test Automation Engineer', location: 'Frisco, TX', ats: 'lever', reqs: PLUS_PYTHON, about: FINTECH, daysAgo: 38 },
  { company: 'Mesquite Pay', title: 'QA Engineer II', location: 'Richardson, TX', ats: 'greenhouse', reqs: STRONG, about: FINTECH, daysAgo: 34 },
  { company: 'Cedar Loan Systems', title: 'QA Automation Engineer', location: 'Remote (US)', ats: 'ashby', reqs: LEAN, about: FINTECH, daysAgo: 30 },
  { company: 'Redbud Bank Labs', title: 'Quality Assurance Engineer', location: 'Plano, TX', ats: 'smartrecruiters', reqs: PLUS_PYTHON, about: FINTECH, daysAgo: 27 },
  { company: 'Armadillo Card Services', title: 'QA Engineer', location: 'Addison, TX', ats: 'greenhouse', reqs: PLUS_DOCKER, about: FINTECH, daysAgo: 23 },
  { company: 'Prairie Payments', title: 'Software Test Engineer', location: 'Remote - US', ats: 'lever', reqs: PLUS_SELENIUM, about: FINTECH, daysAgo: 20 },
  { company: 'Gulf Coast Credit', title: 'QA Engineer', location: 'Fort Worth, TX', ats: 'greenhouse', reqs: STRONG, about: FINTECH, daysAgo: 16 },
  { company: 'Longhorn Lending Co', title: 'QA Automation Engineer', location: 'Dallas, TX', ats: 'ashby', reqs: PLUS_PYTHON, about: FINTECH, daysAgo: 12 },
  { company: 'Juniper Pay', title: 'QA Engineer', location: 'Remote (United States)', ats: 'greenhouse', reqs: STRONG, about: FINTECH, daysAgo: 6 },
  { company: 'Bison Bank Tech', title: 'Test Automation Engineer', location: 'Irving, TX', ats: 'lever', reqs: LEAN, about: FINTECH, daysAgo: 3 },
  { company: 'Sagebrush Fintech', title: 'QA Engineer', location: 'Plano, TX', ats: 'greenhouse', reqs: STRONG, about: FINTECH, daysAgo: 1 },
  // Good but not automatic: other domain, missing tools, more years, or a blocker.
  { company: 'Kestrel Logistics', title: 'QA Engineer', location: 'Dallas, TX', ats: 'workday', reqs: ['3+ years of QA experience', 'Selenium WebDriver with Java', 'SQL', 'Jira'], about: SAAS, daysAgo: 44 },
  { company: 'Harbor Health Systems', title: 'QA Analyst', location: 'Remote (US)', ats: 'workday', reqs: ['2+ years of software testing', 'Cypress or Playwright', 'Jira', 'HIPAA awareness'], about: 'We build patient scheduling software.', daysAgo: 37 },
  { company: 'Copperline Insurance', title: 'Software QA Engineer', location: 'Richardson, TX', ats: 'workday', reqs: ['4+ years of QA experience', 'Playwright', 'SQL', 'Azure DevOps'], about: SAAS, extra: "Bachelor's degree in Computer Science required.", daysAgo: 25 },
  { company: 'Atlas Freight', title: 'QA Automation Engineer', location: 'Fort Worth, TX', ats: 'smartrecruiters', reqs: ['3+ years with Cypress', 'JavaScript', 'REST API testing', 'Jenkins'], about: SAAS, daysAgo: 19 },
  { company: 'Meridian Gov Solutions', title: 'QA Engineer', location: 'Plano, TX', ats: 'workday', reqs: ['2+ years of QA', 'Playwright', 'SQL'], about: SAAS, extra: 'Must be able to obtain and maintain a Secret security clearance.', daysAgo: 14 },
  { company: 'Willow Retail Tech', title: 'QA Analyst', location: 'Remote - United States', ats: 'lever', reqs: ['2+ years of manual testing', 'Jira', 'TestRail', 'SQL'], about: SAAS, daysAgo: 9 },
  { company: 'Quarry Analytics', title: 'Senior QA Engineer', location: 'Dallas, TX', ats: 'greenhouse', reqs: ['5+ years of QA experience', 'Playwright', 'TypeScript', 'SQL', 'Mentoring'], about: SAAS, daysAgo: 5 },
  { company: 'Falcon Media', title: 'QA Tester', location: 'Remote (US)', ats: 'ashby', reqs: ['1+ year of testing', 'Mobile testing on iOS and Android', 'Jira'], about: 'We build streaming apps.', daysAgo: 2 },
  // Poor fits: different stack and much more experience.
  { company: 'Ironclad Embedded', title: 'Principal SDET', location: 'Dallas, TX', ats: 'workday', reqs: ['10+ years of experience', 'C# and .NET', 'Appium', 'Hardware-in-the-loop testing'], about: 'We build avionics firmware.', daysAgo: 31 },
  { company: 'Vantage Games', title: 'QA Lead', location: 'Remote (US)', ats: 'greenhouse', reqs: ['7+ years in game QA', 'Unity', 'Console certification'], about: 'We build console games.', daysAgo: 22 },
  { company: 'Polaris Semiconductors', title: 'Test Engineer', location: 'Richardson, TX', ats: 'workday', reqs: ['6+ years of ATE test development', 'Python', 'LabVIEW'], about: 'We design analog chips.', daysAgo: 8 },
  // Outside the target area: stored but filtered out before ranking.
  { company: 'Evergreen Payments', title: 'QA Engineer', location: 'Seattle, WA', ats: 'greenhouse', reqs: STRONG, about: FINTECH, daysAgo: 11 },
  { company: 'Harborview Bank', title: 'QA Engineer', location: 'Boston, MA', ats: 'lever', reqs: STRONG, about: FINTECH, daysAgo: 7 },
];

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function toRaw(p: DemoPosting, i: number, now: Date): RawJob {
  const host = `careers.${slug(p.company)}.example`;
  const url = `https://${host}/jobs/${1000 + i}`;
  const description = [`About us\n${p.about}`, `Requirements\n${p.reqs.map((r) => `- ${r}`).join('\n')}`, p.extra ?? ''].filter(Boolean).join('\n\n');
  return {
    source: p.ats,
    sourceJobId: `demo-${i}`,
    company: p.company,
    title: p.title,
    locations: [p.location],
    descriptionText: description,
    listingUrl: url,
    applyUrl: `${url}/apply`,
    ats: p.ats,
    postedAt: new Date(now.getTime() - (p.daysAgo + 1) * DAY).toISOString(),
  };
}

/** Scripted outcomes for the strongest jobs, oldest first: how a real search tends to go. */
const OUTCOMES: Array<{ status: ApplicationStatus; path: ApplicationStatus[]; method: 'bot' | 'manual' }> = [
  { status: 'offer', path: ['response', 'interview', 'offer'], method: 'bot' },
  { status: 'rejected', path: ['response', 'interview', 'rejected'], method: 'bot' },
  { status: 'interview', path: ['response', 'interview'], method: 'manual' },
  { status: 'rejected', path: ['rejected'], method: 'bot' },
  { status: 'interview', path: ['response', 'interview'], method: 'bot' },
  { status: 'applied', path: [], method: 'bot' },
  { status: 'response', path: ['response'], method: 'manual' },
  { status: 'rejected', path: ['rejected'], method: 'bot' },
  { status: 'response', path: ['response'], method: 'bot' },
  { status: 'applied', path: [], method: 'bot' },
  { status: 'applied', path: [], method: 'manual' },
];

const NOTES: Partial<Record<ApplicationStatus, string>> = {
  response: 'Recruiter email: phone screen scheduled',
  interview: 'Technical interview with the QA team',
  offer: 'Verbal offer, written offer to follow',
  rejected: 'Position filled',
};

export interface DemoSeedResult {
  jobs: number;
  ranked: number;
  resumes: number;
  applications: number;
}

export async function seedDemo(
  db: Db,
  config: BotConfig,
  opts: { now?: Date; browser?: Browser; resumesDir?: string; log?: (m: string) => void } = {},
): Promise<DemoSeedResult> {
  const now = opts.now ?? new Date();
  const log = opts.log ?? (() => {});
  const p = config.profile.id;
  const rand = rng(42);
  const at = (daysAgo: number, hour = 9) => {
    const d = new Date(now.getTime() - daysAgo * DAY);
    d.setHours(hour, Math.floor(rand() * 59), 0, 0);
    return d.toISOString();
  };

  // 1. Discover: the same normalization as live discovery.
  DEMO_POSTINGS.forEach((posting, i) => upsertJob(db, p, normalizeJob(toRaw(posting, i, now), config), at(posting.daysAgo, 8)));
  db.prepare(`UPDATE jobs SET status = 'filtered', status_reason = 'outside target locations' WHERE profile_id = ? AND location_fit = 'other'`).run(p);

  // 2. Rank with the real rules.
  const ranked = rankPending(db, config, { now: () => now });
  log(`ranked ${ranked.ranked} demo jobs: ${ranked.byDecision.auto} auto, ${ranked.byDecision.review} review, ${ranked.byDecision.skip} skip`);

  // 3. Tailor real one-page PDFs for the fictional candidate (needs a browser).
  let resumes = 0;
  if (opts.browser && opts.resumesDir) {
    const t = await tailorJobs(db, config, { browser: opts.browser, outDir: opts.resumesDir });
    resumes = t.results.filter((r) => r.ok).length;
  }

  // 4. History: applications to the strongest jobs (oldest first), then responses over time.
  const strong = db
    .prepare(
      `SELECT j.id, j.first_seen_at, j.apply_url, r.decision FROM jobs j JOIN rankings r ON r.job_id = j.id
       WHERE j.profile_id = ? AND r.decision IN ('auto', 'review') ORDER BY r.decision = 'auto' DESC, j.first_seen_at`,
    )
    .all(p) as Array<{ id: number; first_seen_at: string; apply_url: string; decision: string }>;
  const autoJobs = strong.filter((j) => j.decision === 'auto').sort((a, b) => a.first_seen_at.localeCompare(b.first_seen_at));
  const reviewJobs = strong.filter((j) => j.decision === 'review');
  const resumeOf = db.prepare('SELECT pdf_path FROM tailored_resumes WHERE job_id = ? AND ok = 1');

  let applications = 0;
  OUTCOMES.forEach((o, i) => {
    const job = autoJobs[i];
    if (!job) return;
    const seen = new Date(job.first_seen_at).getTime();
    const appliedAt = new Date(seen + (0.2 + rand() * 0.8) * DAY);
    recordApplication(db, p, {
      jobId: job.id,
      method: o.method,
      at: appliedAt.toISOString(),
      resumePath: (resumeOf.get(job.id) as { pdf_path: string } | undefined)?.pdf_path ?? null,
      notes: o.method === 'manual' ? 'Assisted: form pre-filled by the bot, submitted by you. Confirmation: "Thank you for applying!"' : null,
      confirmationPath: null,
    });
    if (o.method === 'bot') {
      db.prepare(
        `INSERT INTO apply_attempts (job_id, profile_id, mode, outcome, reason, url, answers_json, unanswered_json, at) VALUES (?, ?, 'real', 'submitted', ?, ?, ?, '[]', ?)`,
      ).run(job.id, p, 'Confirmed: "Thank you for applying!"', job.apply_url, JSON.stringify(demoAnswers()), appliedAt.toISOString());
    }
    let t = appliedAt.getTime();
    for (const step of o.path) {
      t += (3 + rand() * 6) * DAY;
      if (t > now.getTime()) break;
      setApplicationStatus(db, p, job.id, step, new Date(t).toISOString(), NOTES[step]);
    }
    applications++;
  });

  // Remaining auto jobs: what the most recent run saw on their forms.
  const pending = autoJobs.slice(OUTCOMES.length);
  const attempt = db.prepare(
    `INSERT INTO apply_attempts (job_id, profile_id, mode, outcome, reason, url, answers_json, unanswered_json, at) VALUES (?, ?, 'real', ?, ?, ?, ?, ?, ?)`,
  );
  const scripted: Array<[string, string, Array<{ label: string; reason: string }>]> = [
    ['blocked', 'Stopped at a CAPTCHA; needs you', []],
    ['needs_review', '1 question(s) need your answer', [{ label: 'Describe a bug you found that others missed *', reason: 'free-text question with no answer in answers.yaml' }]],
  ];
  pending.slice(0, scripted.length).forEach((job, i) => {
    const [outcome, reason, unanswered] = scripted[i]!;
    attempt.run(job.id, p, outcome, reason, job.apply_url, JSON.stringify(demoAnswers()), JSON.stringify(unanswered), at(0, 8));
  });

  // The person's decisions in the review queue.
  if (reviewJobs[0]) setReviewAction(db, p, reviewJobs[0].id, 'approve');
  if (reviewJobs[1]) setReviewAction(db, p, reviewJobs[1].id, 'skip');
  if (reviewJobs[2]) {
    // Found only on job boards (no company page): approved, so it shows under "only you can apply".
    db.prepare('UPDATE jobs SET apply_url = NULL WHERE id = ?').run(reviewJobs[2].id);
    setReviewAction(db, p, reviewJobs[2].id, 'approve');
  }

  // 5. Run history: a daily 8:30 run for three weeks, with Google Jobs every other day.
  const insertRun = db.prepare('INSERT INTO runs (profile_id, stage, started_at, finished_at, summary_json) VALUES (?, ?, ?, ?, ?)');
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  for (let d = 20; d >= 0; d--) {
    const start = new Date(now.getTime() - d * DAY);
    start.setHours(8, 30, 0, 0);
    if (start > now) start.setTime(start.getTime() - DAY);
    const google = d % 2 === 0;
    const minutes = 4 + Math.floor(rand() * 9);
    const end = new Date(start.getTime() + minutes * 60_000).toISOString();
    // Per-source results; one Workday board starts rate-limiting two runs ago (shown on the Activity page).
    const bySource: Record<string, { fetched: number; new: number }> = {
      'Bluebonnet Payments (greenhouse)': { fetched: 38 + Math.floor(rand() * 4), new: 0 },
      'Northwind Lending (lever)': { fetched: 21 + Math.floor(rand() * 3), new: 0 },
      'Cedar Loan Systems (ashby)': { fetched: 17, new: 0 },
      'Redbud Bank Labs (smartrecruiters)': { fetched: 9, new: 0 },
    };
    const errors: Array<{ name: string; error: string }> = [];
    if (d <= 1) errors.push({ name: 'Kestrel Logistics (workday)', error: 'HTTP 429 for https://kestrel.wd1.myworkdayjobs.example/wday/cxs/kestrel/jobs' });
    else bySource['Kestrel Logistics (workday)'] = { fetched: 64, new: 0 };
    if (google) bySource['Google Jobs'] = { fetched: 120 + Math.floor(rand() * 30), new: 0 };
    insertRun.run(
      p,
      'discover',
      start.toISOString(),
      end,
      JSON.stringify({ googleSearches: google && start.getTime() >= monthStart ? 14 : 0, newJobIds: Array.from({ length: d === 0 ? 2 : Math.floor(rand() * 4) }, (_, k) => k), bySource, errors }),
    );
    const applied = d % 4 === 1 ? 1 : 0;
    const summary: PipelineSummary = {
      newJobs: d === 0 ? 2 : Math.floor(rand() * 4),
      found: 0,
      ranked: { auto: Math.floor(rand() * 2), review: Math.floor(rand() * 3), skip: Math.floor(rand() * 3) },
      resumesBuilt: Math.floor(rand() * 3),
      resumesBlocked: 0,
      attempts: { ready: 0, submitted: applied, unconfirmed: 0, needs_review: d === 0 ? 1 : 0, blocked: d === 0 ? 1 : 0, closed: d === 9 ? 1 : 0, no_form: 0, error: 0 },
      applied,
      waitingOnYou: 0,
      dryRun: false,
      googleSearched: google,
      errors: d === 13 ? ['Kestrel Logistics (workday): HTTP 429 for https://kestrel.wd1.myworkdayjobs.example/… (retried later)'] : [],
    };
    insertRun.run(p, 'pipeline', start.toISOString(), end, JSON.stringify(summary));
  }
  const found = (db.prepare(`SELECT COUNT(*) AS n FROM rankings WHERE profile_id = ?`).get(p) as { n: number }).n;
  db.prepare(`UPDATE runs SET summary_json = json_set(summary_json, '$.found', ?) WHERE profile_id = ? AND stage = 'pipeline'`).run(found, p);

  const jobs = (db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE profile_id = ?').get(p) as { n: number }).n;
  return { jobs, ranked: found, resumes, applications };
}

function demoAnswers() {
  return [
    { label: 'First Name', key: 'first_name', kind: 'text', value: 'Jordan' },
    { label: 'Last Name', key: 'last_name', kind: 'text', value: 'Example' },
    { label: 'Email', key: 'email', kind: 'text', value: 'jordan@example.com' },
    { label: 'Resume/CV', key: 'resume', kind: 'file', value: 'resume.pdf' },
    { label: 'Are you legally authorized to work in the United States?', key: 'work_authorized', kind: 'choice', value: 'Yes' },
    { label: 'Will you now or in the future require sponsorship?', key: 'sponsorship', kind: 'choice', value: 'No' },
    { label: 'How did you hear about us?', key: 'how_did_you_hear', kind: 'choice', value: 'Company website' },
    { label: 'Gender', key: 'eeo_gender', kind: 'choice', value: 'I decline to self-identify' },
  ];
}
