import { join } from 'node:path';
import type { Browser } from 'playwright';
import type { BotConfig } from '../config/load.ts';
import type { Db } from '../db/db.ts';
import type { SourceName } from '../discovery/types.ts';
import { recordApplication } from '../db/applications.ts';
import { writeApplicationsWorkbook } from '../export/excel.ts';
import { applyToForm, type ApplyMode, type ApplyResult } from './engine.ts';
import { assertMaySubmit } from '../onboard/profile.ts';
import { atsFromUrl } from '../discovery/sources/google-jobs.ts';
import type { Ats } from '../config/schema.ts';
import type { AnswerContext } from './questions.ts';
import { saveCoverLetter, writeCoverLetter } from '../tailoring/cover-letter.ts';
import type { TailoredResume } from '../tailoring/types.ts';

/**
 * Application systems that always put a candidate account (or an emailed one-time code) in front of the form.
 * The bot never creates accounts or reads codes, so opening these only ever ends at a wall; it says so up front
 * instead, without visiting the site. `assist` still opens them: there a person signs in and finishes.
 */
const ACCOUNT_WALL_ATS: Partial<Record<Ats, string>> = {
  workday: 'Workday',
  taleo: 'Taleo',
  successfactors: 'SuccessFactors',
  icims: 'iCIMS',
  oracle: 'Oracle Recruiting',
};

/** Why the bot can't apply on this page by itself, or null when it can try. */
export function accountWallFor(url: string): string | null {
  const name = ACCOUNT_WALL_ATS[atsFromUrl(url)];
  return name ? `${name} needs a candidate account, which the bot never creates; apply yourself or use assist` : null;
}

export interface ApplyCandidate {
  id: number;
  company: string;
  title: string;
  apply_url: string;
  source: SourceName;
  pdf_path: string;
  /** The tailored resume (TailoredResume JSON), for the cover letter. */
  resume_json: string;
  decision: string;
  status: string;
}

/**
 * Builds the job's cover letter from its tailored resume and saves it (PDF + text) in the job's folder.
 * Never throws: without a letter, a form that requires one simply goes to "Needs you" as before.
 */
export async function prepareCoverLetter(
  browser: Browser,
  job: Pick<ApplyCandidate, 'company' | 'title' | 'resume_json'>,
  outDir: string,
): Promise<AnswerContext['coverLetter']> {
  try {
    const letter = writeCoverLetter(JSON.parse(job.resume_json) as TailoredResume, job);
    const path = await saveCoverLetter(browser, letter, outDir).catch(() => null);
    return { ...letter, path };
  } catch {
    return undefined;
  }
}

export interface AttemptSummary extends ApplyResult {
  jobId: number;
  company: string;
  title: string;
}

/**
 * Jobs eligible to apply to: decision auto (score >= threshold, no blockers,
 * not senior-flagged) or approved by the user in the review queue, with a
 * validated resume and a company application page, and never applied to.
 * Explicit --job ids may name any job that has a resume and an apply page.
 */
/**
 * For a job the person wants (scored auto, or approved by them) that the bot cannot send by itself: why, in plain
 * words. Null when the bot can try it, or when nobody wants it yet. These need the person to apply themselves
 * (or use assist), so the dashboard lists them instead of letting them sit approved forever.
 */
export function youApplyReason(job: { decision: string | null; status: string; apply_url: string | null }): string | null {
  if (['applied', 'closed', 'dismissed'].includes(job.status)) return null;
  if (job.decision !== 'auto' && job.status !== 'approved') return null;
  if (!job.apply_url) return `Only job-board links were found (no company application page), so the bot can't apply. Open the posting and apply yourself.`;
  return accountWallFor(job.apply_url);
}

/** "jobs.smartrecruiters.com" → "file:" or "smartrecruiters.com": one bot check covers the whole site. */
export function siteOf(url: string): string {
  try {
    const u = new URL(url);
    if (!u.hostname) return u.protocol;
    return u.hostname.split('.').slice(-2).join('.');
  } catch {
    return url;
  }
}

const BOT_CHECK_COOLDOWN_DAYS = 14;

/** Sites whose bot check flagged us recently. We never retry them early: that would be evasion. */
export function flaggedSites(db: Db, profileId: string, now = new Date()): Set<string> {
  const since = new Date(now.getTime() - BOT_CHECK_COOLDOWN_DAYS * 86_400_000).toISOString();
  const rows = db
    .prepare(`SELECT url FROM apply_attempts WHERE profile_id = ? AND outcome = 'blocked' AND reason LIKE '%bot check%' AND at >= ?`)
    .all(profileId, since) as Array<{ url: string }>;
  return new Set(rows.map((r) => siteOf(r.url)));
}

const PARK_DAYS = 7;

/**
 * Jobs whose last attempt (within PARK_DAYS) stopped at something only the person can fix: a CAPTCHA or
 * sign-in wall, a question with no answer, or no form. Reopening them every day changes nothing and keeps
 * visiting sites that already challenged us; they wait in "Needs you" for `assist`. After a week they are
 * tried once more, since postings and forms change. Errors are not parked: those are usually transient.
 */
export function parkedJobs(db: Db, profileId: string, now = new Date()): Set<number> {
  const since = new Date(now.getTime() - PARK_DAYS * 86_400_000).toISOString();
  const rows = db
    .prepare(
      `SELECT job_id, outcome FROM (
         SELECT job_id, outcome, at, ROW_NUMBER() OVER (PARTITION BY job_id ORDER BY at DESC, id DESC) AS rn
         FROM apply_attempts WHERE profile_id = ?
       ) WHERE rn = 1 AND at >= ? AND outcome IN ('blocked', 'needs_review', 'no_form')`,
    )
    .all(profileId, since) as Array<{ job_id: number }>;
  return new Set(rows.map((r) => r.job_id));
}

export function applyCandidates(
  db: Db,
  config: BotConfig,
  opts: { jobIds?: number[]; limit?: number; includeParked?: boolean } = {},
): ApplyCandidate[] {
  const flagged = flaggedSites(db, config.profile.id);
  // Naming a job with --job is the person asking for another try (e.g. after editing answers.yaml);
  // assist mode wants parked jobs, since a person is there to get past the wall.
  const parked = opts.jobIds?.length || opts.includeParked ? new Set<number>() : parkedJobs(db, config.profile.id);
  return applyCandidatesUnfiltered(db, config, opts).filter((c) => !flagged.has(siteOf(c.apply_url)) && !parked.has(c.id));
}

function applyCandidatesUnfiltered(db: Db, config: BotConfig, opts: { jobIds?: number[]; limit?: number } = {}): ApplyCandidate[] {
  const ids = opts.jobIds ?? [];
  const pick = ids.length ? `AND j.id IN (${ids.map(() => '?').join(',')})` : `AND (r.decision = 'auto' OR j.status = 'approved')`;
  return db
    .prepare(
      `SELECT j.id, j.company, j.title, j.apply_url, j.source, t.pdf_path, t.resume_json, r.decision, j.status
       FROM jobs j
       JOIN rankings r ON r.job_id = j.id
       JOIN tailored_resumes t ON t.job_id = j.id AND t.ok = 1
       LEFT JOIN applications a ON a.job_id = j.id
       WHERE j.profile_id = ? AND j.apply_url IS NOT NULL AND a.job_id IS NULL
         AND j.status NOT IN ('dismissed', 'applied', 'closed') ${pick}
       ORDER BY r.score DESC LIMIT ?`,
    )
    .all(config.profile.id, ...ids, opts.limit ?? 1_000_000) as unknown as ApplyCandidate[];
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const defaultPdfBrowser = async (): Promise<Browser> => (await import('../browser.ts')).launchBrowser({ headless: true });

export async function runApply(
  db: Db,
  config: BotConfig,
  opts: {
    browser: Browser;
    mode: ApplyMode;
    outRoot: string;
    jobIds?: number[];
    limit?: number;
    /** Seconds to wait between applications [min, max]; polite pacing, not evasion. */
    pacingSeconds?: [number, number];
    sleep?: (ms: number) => Promise<void>;
    now?: () => Date;
    onAttempt?: (a: AttemptSummary) => void;
    /** Excel tracker to refresh after each real application. */
    exportPath?: string;
    /** Starts a headless browser for cover-letter PDFs when `browser` can't print them (headed). For tests. */
    launchPdfBrowser?: () => Promise<Browser>;
  },
): Promise<AttemptSummary[]> {
  const sleep = opts.sleep ?? realSleep;
  const pacing = config.rules.apply.pacing;
  const [minS, maxS] =
    opts.pacingSeconds ?? (opts.mode === 'real' ? [pacing.min_seconds_between_applications, pacing.max_seconds_between_applications] : [3, 8]);

  if (opts.mode === 'real') {
    assertMaySubmit(config);
    // --job can never skip the review queue: a real submission needs decision=auto or the user's approval.
    for (const id of opts.jobIds ?? []) {
      const row = db.prepare('SELECT r.decision, j.status FROM jobs j LEFT JOIN rankings r ON r.job_id = j.id WHERE j.id = ? AND j.profile_id = ?').get(id, config.profile.id) as
        | { decision: string | null; status: string }
        | undefined;
      if (!row) throw new Error(`Job ${id} not found`);
      if (row.decision !== 'auto' && row.status !== 'approved') {
        throw new Error(`Job ${id} is not approved: approve it in the dashboard review queue first`);
      }
    }
  }
  const remainingToday = opts.mode === 'real' ? Math.max(0, config.rules.apply.max_auto_submissions_per_day - botApplicationsToday(db, config, opts.now?.() ?? new Date())) : Infinity;
  if (remainingToday === 0) return [];
  const candidates = applyCandidates(db, config, { jobIds: opts.jobIds, limit: opts.limit });
  const save = db.prepare(
    `INSERT INTO apply_attempts (job_id, profile_id, mode, outcome, reason, url, answers_json, unanswered_json, screenshot_path, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const out: AttemptSummary[] = [];
  let submittedThisRun = 0;
  let visited = false;
  // PDFs only render headless; under --headed the cover letter is rendered by a headless browser started on demand.
  let pdfBrowser: Browser | null = null;
  const letterFor = async (job: ApplyCandidate, outDir: string) => {
    const letter = await prepareCoverLetter(opts.browser, job, outDir);
    if (!letter || letter.path) return letter;
    pdfBrowser ??= await (opts.launchPdfBrowser ?? defaultPdfBrowser)().catch(() => null);
    return pdfBrowser ? prepareCoverLetter(pdfBrowser, job, outDir) : letter;
  };
  try {
    for (const job of candidates) {
      if (submittedThisRun >= remainingToday) break; // daily cap
      let result: ApplyResult;
      const wall = accountWallFor(job.apply_url);
      if (wall) {
        // Recorded as blocked, so it is parked like any other wall and shows up under "Needs you".
        result = { outcome: 'blocked', reason: wall, url: job.apply_url, answers: [], unanswered: [], screenshot: null };
      } else {
        try {
          if (visited) await sleep(1000 * (minS + Math.random() * Math.max(0, maxS - minS)));
          visited = true;
          // applyToForm never throws; this catches the browser itself failing (crash, closed context).
          const outDir = join(opts.outRoot, config.profile.id, String(job.id));
          const coverLetter = await letterFor(job, outDir);
          const page = await opts.browser.newPage();
          try {
            result = await applyToForm(page, {
              url: job.apply_url,
              mode: opts.mode,
              ctx: { config, resumePath: job.pdf_path, source: job.source, jobTitle: job.title, coverLetter },
              outDir,
            });
          } finally {
            await page.close().catch(() => {});
          }
        } catch (err) {
          const reason = `Browser failed: ${(err as Error).message.split('\n')[0]}`;
          result = { outcome: 'error', reason, url: job.apply_url, answers: [], unanswered: [], screenshot: null };
        }
      }
      save.run(
        job.id,
        config.profile.id,
        opts.mode,
        result.outcome,
        result.reason,
        result.url,
        JSON.stringify(result.answers),
        JSON.stringify(result.unanswered),
        result.screenshot,
        (opts.now?.() ?? new Date()).toISOString(),
      );
      if (result.outcome === 'submitted' || result.outcome === 'unconfirmed') {
        // Recorded even when unconfirmed: the form was sent, so it must never be sent again.
        submittedThisRun++;
        recordApplication(db, config.profile.id, {
          jobId: job.id,
          method: 'bot',
          at: (opts.now?.() ?? new Date()).toISOString(),
          resumePath: job.pdf_path,
          answers: result.answers,
          confirmationPath: result.screenshot,
          notes: result.outcome === 'unconfirmed' ? 'Submitted, but no confirmation page was detected: check your email' : null,
        });
        if (opts.exportPath) await writeApplicationsWorkbook(db, config, opts.exportPath).catch(() => {});
      }
      if (result.outcome === 'closed') {
        db.prepare(`UPDATE jobs SET status = 'closed', status_reason = ? WHERE id = ?`).run(result.reason, job.id);
      }
      const summary = { ...result, jobId: job.id, company: job.company, title: job.title };
      opts.onAttempt?.(summary);
      out.push(summary);
    }
  } finally {
    // Assigned inside letterFor, which TypeScript's narrowing can't see.
    await (pdfBrowser as Browser | null)?.close().catch(() => {});
  }
  return out;
}

/** Bot submissions so far today (local calendar day), for the daily cap. */
export function botApplicationsToday(db: Db, config: BotConfig, now: Date): number {
  const today = now.toLocaleDateString('en-CA');
  const rows = db.prepare(`SELECT applied_at FROM applications WHERE profile_id = ? AND method = 'bot'`).all(config.profile.id) as Array<{ applied_at: string }>;
  return rows.filter((r) => new Date(r.applied_at).toLocaleDateString('en-CA') === today).length;
}

export function lastAttempt(db: Db, jobId: number) {
  const row = db
    .prepare('SELECT mode, outcome, reason, url, answers_json, unanswered_json, screenshot_path, at FROM apply_attempts WHERE job_id = ? ORDER BY at DESC, id DESC LIMIT 1')
    .get(jobId) as
    | { mode: string; outcome: string; reason: string | null; url: string; answers_json: string; unanswered_json: string; screenshot_path: string | null; at: string }
    | undefined;
  if (!row) return null;
  return {
    mode: row.mode,
    outcome: row.outcome,
    reason: row.reason,
    url: row.url,
    answers: JSON.parse(row.answers_json) as ApplyResult['answers'],
    unanswered: JSON.parse(row.unanswered_json) as ApplyResult['unanswered'],
    hasScreenshot: Boolean(row.screenshot_path),
    at: row.at,
  };
}
