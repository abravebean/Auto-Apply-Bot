import type { Browser } from 'playwright';
import { runApply, type AttemptSummary } from '../apply/run.ts';
import type { BotConfig } from '../config/load.ts';
import type { Db } from '../db/db.ts';
import { rankPending } from '../ranking/run.ts';
import { tailorJobs } from '../tailoring/run.ts';
import { buildSummary } from '../dashboard/server.ts';

/**
 * The whole pipeline in one call, for cron: discover → rank → tailor → apply
 * → report. Each stage only does new work (already-seen jobs, rankings and
 * resumes are reused), so it is safe to run as often as you like.
 */
export interface PipelineSummary {
  newJobs: number;
  found: number;
  ranked: { auto: number; review: number; skip: number };
  resumesBuilt: number;
  resumesBlocked: number;
  attempts: Record<AttemptSummary['outcome'], number>;
  applied: number;
  waitingOnYou: number;
  dryRun: boolean;
  googleSearched: boolean;
  errors: string[];
}

/** Google Jobs runs every N days (SerpApi's free plan can't cover daily searches). */
export function googleDueToday(runs: Array<{ started_at: string; googleSearches?: number }>, now: Date, everyNDays: number): boolean {
  const last = runs
    .filter((r) => (r.googleSearches ?? 0) > 0)
    .map((r) => new Date(r.started_at).getTime())
    .sort((a, b) => b - a)[0];
  if (last === undefined) return true;
  return now.getTime() - last >= everyNDays * 86_400_000 - 3_600_000; // 1h slack for cron drift
}

export interface PipelineOptions {
  browser: Browser;
  dryRun: boolean;
  /** Runs discovery; returns how many new in-area jobs it stored. */
  discover: () => Promise<{ newJobs: number; errors?: string[]; googleSearched?: boolean }>;
  outDir: string;
  resumesDir: string;
  exportPath: string;
  sleep?: (ms: number) => Promise<void>;
  log?: (msg: string) => void;
  now?: () => Date;
}

/** One row per pipeline run (stage 'pipeline'); finished_at stays NULL if the run died or was stopped. */
export interface PipelineRun {
  id: number;
  startedAt: string;
  finishedAt: string | null;
  summary: PipelineSummary | null;
}

export function listPipelineRuns(db: Db, profileId: string, limit = 30): PipelineRun[] {
  const rows = db
    .prepare(`SELECT id, started_at, finished_at, summary_json FROM runs WHERE profile_id = ? AND stage = 'pipeline' ORDER BY id DESC LIMIT ?`)
    .all(profileId, limit) as Array<{ id: number; started_at: string; finished_at: string | null; summary_json: string | null }>;
  return rows.map((r) => ({
    id: r.id,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    summary: r.summary_json ? (JSON.parse(r.summary_json) as PipelineSummary) : null,
  }));
}

const emptyAttempts = (): PipelineSummary['attempts'] => ({
  ready: 0,
  submitted: 0,
  unconfirmed: 0,
  needs_review: 0,
  blocked: 0,
  closed: 0,
  no_form: 0,
  error: 0,
});

export async function runPipeline(db: Db, config: BotConfig, opts: PipelineOptions): Promise<PipelineSummary> {
  const log = opts.log ?? (() => {});
  const now = opts.now ?? (() => new Date());
  const errors: string[] = [];
  const runId = Number(
    db.prepare(`INSERT INTO runs (profile_id, stage, started_at) VALUES (?, 'pipeline', ?)`).run(config.profile.id, now().toISOString()).lastInsertRowid,
  );

  log('1/4 discover');
  const d = await opts.discover().catch((err: unknown) => {
    errors.push(`discover: ${(err as Error).message}`);
    return { newJobs: 0, errors: [] as string[], googleSearched: false };
  });
  errors.push(...(d.errors ?? []));

  log('2/4 rank');
  const ranked = rankPending(db, config);

  log('3/4 tailor');
  let resumesBuilt = 0;
  let resumesBlocked = 0;
  try {
    const t = await tailorJobs(db, config, { browser: opts.browser, outDir: opts.resumesDir });
    resumesBuilt = t.results.filter((r) => r.ok).length;
    resumesBlocked = t.results.length - resumesBuilt;
  } catch (err) {
    errors.push(`tailor: ${(err as Error).message}`); // e.g. master resume breaks a rule: nothing is applied
  }

  log(`4/4 apply${opts.dryRun ? ' (dry run)' : ''}`);
  const attempts = emptyAttempts();
  if (!errors.some((e) => e.startsWith('tailor:'))) {
    try {
      const results = await runApply(db, config, {
        browser: opts.browser,
        mode: opts.dryRun ? 'dry' : 'real',
        outRoot: opts.outDir,
        exportPath: opts.exportPath,
        sleep: opts.sleep,
      });
      for (const r of results) attempts[r.outcome]++;
    } catch (err) {
      errors.push(`apply: ${(err as Error).message}`); // the report line is still written
    }
  }

  const s = buildSummary(db, config);
  // Waiting on you: the review queue, plus eligible jobs the bot couldn't finish.
  const stuck = (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM (
           SELECT a.job_id, a.outcome, ROW_NUMBER() OVER (PARTITION BY a.job_id ORDER BY a.at DESC, a.id DESC) AS rn
           FROM apply_attempts a JOIN jobs j ON j.id = a.job_id
           WHERE a.profile_id = ? AND j.status NOT IN ('applied', 'closed', 'dismissed')
         ) WHERE rn = 1 AND outcome IN ('needs_review', 'blocked', 'no_form', 'error')`,
      )
      .get(config.profile.id) as { n: number }
  ).n;

  const noCompanyPage = (
    db
      .prepare(`SELECT COUNT(*) AS n FROM jobs WHERE profile_id = ? AND status = 'approved' AND apply_url IS NULL`)
      .get(config.profile.id) as { n: number }
  ).n;

  const summary: PipelineSummary = {
    newJobs: d.newJobs,
    found: s.counts.found,
    ranked: ranked.byDecision,
    resumesBuilt,
    resumesBlocked,
    attempts,
    applied: attempts.submitted + attempts.unconfirmed,
    // Approved jobs with no company page never get an attempt, so they aren't in `stuck`; count them here.
    waitingOnYou: s.counts.waitingOnYou + stuck + noCompanyPage,
    dryRun: opts.dryRun,
    googleSearched: d.googleSearched ?? false,
    errors,
  };
  db.prepare('UPDATE runs SET finished_at = ?, summary_json = ? WHERE id = ?').run(now().toISOString(), JSON.stringify(summary), runId);
  return summary;
}

/** The one-line report the user asked for, then the details. */
export function formatSummary(s: PipelineSummary): string {
  const head = `${s.found} found, ${s.applied} applied, ${s.waitingOnYou} waiting on you`;
  const details = [
    `${s.newJobs} new jobs${s.googleSearched ? ' (incl. Google Jobs)' : ''}`,
    `ranked ${s.ranked.auto} auto / ${s.ranked.review} review / ${s.ranked.skip} skip`,
    `${s.resumesBuilt} resumes built${s.resumesBlocked ? `, ${s.resumesBlocked} blocked by resume rules` : ''}`,
    s.dryRun ? `dry run: ${s.attempts.ready} ready to submit (nothing sent)` : `${s.attempts.unconfirmed} unconfirmed`,
    s.attempts.closed ? `${s.attempts.closed} postings closed` : '',
  ].filter(Boolean);
  const errors = s.errors.length ? `\nProblems: ${s.errors.join('; ')}` : '';
  return `${head}${s.dryRun ? ' (dry run)' : ''}\n  ${details.join(' · ')}${errors}`;
}
