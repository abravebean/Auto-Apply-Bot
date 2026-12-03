import { extraSkillsFor } from '../ranking/score.ts';
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser } from 'playwright';
import type { BotConfig } from '../config/load.ts';
import type { Db } from '../db/db.ts';
import { renderPdf, resumeHtml, writePdf } from './render.ts';
import { selectResume, trimOneBullet } from './select.ts';
import type { TailoredResume } from './types.ts';
import { fromMaster, validateResume, type Violation } from './validator.ts';

/** Bump when selection or layout changes so resumes are regenerated. */
export const TAILOR_VERSION = 'rules-2';
const MAX_BULLETS_PER_ROLE = 5;

export class MasterResumeError extends Error {
  override name = 'MasterResumeError';
}

export interface TailorResult {
  jobId: number;
  company: string;
  title: string;
  ok: boolean;
  pdfPath: string | null;
  pages: number | null;
  bullets: number;
  violations: Violation[];
  gaps: string[];
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);

interface JobRow {
  id: number;
  company: string;
  title: string;
  description_text: string;
  missing_skills_json: string;
}

/**
 * Fingerprint of everything a resume is built from. A stored resume whose
 * fingerprint differs (master edited, rules changed, new tailor version) is
 * stale and gets rebuilt, so an old PDF can never be sent after an edit.
 */
export function tailorInputsHash(config: BotConfig): string {
  const input = JSON.stringify({ v: TAILOR_VERSION, master: config.master, rules: config.rules.resume_rules });
  return createHash('sha256').update(input).digest('hex').slice(0, 16);
}

export interface TailorRun {
  results: TailorResult[];
  /** Requested --job ids that have no ranking yet (run `rank` first). */
  notRanked: number[];
}

/** Marks every stored resume unusable and deletes its PDF (used when the master itself breaks a rule). */
function invalidateAll(db: Db, profileId: string, reason: Violation[]): void {
  const rows = db.prepare('SELECT job_id, pdf_path FROM tailored_resumes WHERE profile_id = ? AND ok = 1').all(profileId) as Array<{
    job_id: number;
    pdf_path: string | null;
  }>;
  for (const r of rows) if (r.pdf_path) rmSync(r.pdf_path, { force: true });
  db.prepare('UPDATE tailored_resumes SET ok = 0, pdf_path = NULL, violations_json = ? WHERE profile_id = ?').run(
    JSON.stringify(reason),
    profileId,
  );
}

/**
 * Builds a one-page PDF resume for each auto/review job that has none, or
 * whose resume is stale. A resume that fails validation is recorded with its
 * violations and no PDF, which blocks the apply stage for that job.
 */
export async function tailorJobs(
  db: Db,
  config: BotConfig,
  opts: { browser: Browser; outDir: string; jobIds?: number[]; limit?: number; force?: boolean; now?: () => Date },
): Promise<TailorRun> {
  const { master, rules, profile } = config;
  const resumeRules = rules.resume_rules;

  for (const id of opts.jobIds ?? []) {
    if (!Number.isInteger(id) || id <= 0) throw new Error(`Invalid job id "${id}": use the numeric id from \`ranked\``);
  }

  // The master itself must obey the rules, or every tailored resume would inherit the problem.
  const masterIssues = validateResume(fromMaster(master), master, resumeRules);
  if (masterIssues.length > 0) {
    invalidateAll(db, profile.id, masterIssues);
    throw new MasterResumeError(
      `master-resume.yaml breaks your resume rules:\n${masterIssues.map((v) => `  - ${v.rule}: ${v.detail}`).join('\n')}`,
    );
  }

  const ids = opts.jobIds ?? [];
  const notRanked = ids.filter((id) => !db.prepare('SELECT 1 FROM rankings WHERE job_id = ? AND profile_id = ?').get(id, profile.id));
  const hash = tailorInputsHash(config);
  const idFilter = ids.length ? `AND j.id IN (${ids.map(() => '?').join(',')})` : `AND r.decision IN ('auto', 'review')`;
  const jobs = db
    .prepare(
      `SELECT j.id, j.company, j.title, j.description_text, r.missing_skills_json, t.pdf_path AS old_pdf
       FROM rankings r JOIN jobs j ON j.id = r.job_id
       LEFT JOIN tailored_resumes t ON t.job_id = j.id
       WHERE r.profile_id = ? ${idFilter}
         AND (? = 1 OR t.job_id IS NULL OR t.inputs_hash IS NOT ?)
       ORDER BY r.score DESC LIMIT ?`,
    )
    .all(profile.id, ...ids, opts.force ? 1 : 0, hash, opts.limit ?? 1_000_000) as unknown as Array<JobRow & { old_pdf: string | null }>;

  const save = db.prepare(
    `INSERT INTO tailored_resumes (job_id, profile_id, tailor_version, ok, pdf_path, pages, resume_json, gaps_json, violations_json, created_at, inputs_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (job_id) DO UPDATE SET tailor_version = excluded.tailor_version, ok = excluded.ok,
       pdf_path = excluded.pdf_path, pages = excluded.pages, resume_json = excluded.resume_json,
       gaps_json = excluded.gaps_json, violations_json = excluded.violations_json, created_at = excluded.created_at,
       inputs_hash = excluded.inputs_hash`,
  );

  const results: TailorResult[] = [];
  for (const job of jobs) {
    // Skills the posting wants that the master does not have: logged, never added.
    const gaps = (JSON.parse(job.missing_skills_json) as Array<{ name: string }>).map((m) => m.name);
    const { resume: selected, relevance, shorterSummaries } = selectResume(
      master,
      { title: job.title, descriptionText: job.description_text },
      { maxBulletsPerRole: MAX_BULLETS_PER_ROLE, domainKeywords: rules.scoring.domain_keywords, extraSkills: extraSkillsFor(config) },
    );

    let resume: TailoredResume = selected;
    let violations = validateResume(resume, master, resumeRules);
    let pdf: Uint8Array | null = null;
    let pages: number | null = null;

    if (violations.length === 0) {
      // Fit the page limit: first use a shorter approved summary, then drop the
      // least relevant bullets (down to 2 per role, then 1).
      const summaries = [...shorterSummaries];
      for (let minPerRole = 2; ; ) {
        const rendered = await renderPdf(opts.browser, resumeHtml(resume));
        pdf = rendered.pdf;
        pages = rendered.pages;
        if (pages <= resumeRules.max_pages) break;
        const shorter = summaries.shift();
        if (shorter) {
          resume = { ...resume, summary: shorter };
          continue;
        }
        const next = trimOneBullet(resume, relevance, minPerRole);
        if (next) resume = next;
        else if (minPerRole > 1) minPerRole = 1;
        else break; // cannot fit; recorded below as a page-limit failure
      }
      violations = validateResume(resume, master, resumeRules);
    }

    const fits = pages !== null && pages <= resumeRules.max_pages;
    const ok = violations.length === 0 && fits && pdf !== null;
    let pdfPath: string | null = null;
    // Never leave an earlier PDF behind for a job whose current resume is not valid.
    if (job.old_pdf) rmSync(job.old_pdf, { force: true });
    if (ok) {
      pdfPath = join(opts.outDir, profile.id, `${job.id}-${slug(job.company)}-${slug(job.title)}.pdf`);
      await writePdf(pdfPath, pdf!);
    }
    const allViolations: Violation[] =
      fits || violations.length > 0
        ? violations
        : [{ rule: 'page_limit', detail: `${pages} pages even with 1 bullet per role (limit ${resumeRules.max_pages})` }];

    save.run(
      job.id,
      profile.id,
      TAILOR_VERSION,
      ok ? 1 : 0,
      pdfPath,
      pages,
      JSON.stringify(resume),
      JSON.stringify(gaps),
      JSON.stringify(allViolations),
      (opts.now?.() ?? new Date()).toISOString(),
      hash,
    );
    results.push({
      jobId: job.id,
      company: job.company,
      title: job.title,
      ok,
      pdfPath,
      pages,
      bullets: resume.experience.reduce((n, e) => n + e.bullets.length, 0) + resume.projects.reduce((n, p) => n + p.bullets.length, 0),
      violations: allViolations,
      gaps,
    });
  }
  return { results, notRanked };
}
