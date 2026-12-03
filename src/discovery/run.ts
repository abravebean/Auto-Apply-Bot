import type { BotConfig } from '../config/load.ts';
import type { Employer } from '../config/schema.ts';
import type { Db } from '../db/db.ts';
import { upsertJob, type UpsertOutcome } from '../db/jobs.ts';
import { discoverRuns } from '../db/runs.ts';
import { findCompanyBoards } from './board-lookup.ts';
import { dedupeKey, normalizeCompany } from './dedupe.ts';
import type { PoliteHttp } from './http.ts';
import {
  classifyLocation,
  extractYearsRequired,
  locationKey,
  normalizeTitle,
  titleMatcher,
} from './normalize.ts';
import { fetchAshby } from './sources/ashby.ts';
import { fetchGoogleJobs, searchesUsedThisMonth } from './sources/google-jobs.ts';

/** SerpApi's free plan is 250 searches a month; leave a little room for manual checks. */
export const SERPAPI_SHARED_MONTHLY_CAP = 240;
import { fetchGreenhouse } from './sources/greenhouse.ts';
import { fetchLever } from './sources/lever.ts';
import { fetchOracle } from './sources/oracle.ts';
import { fetchSmartRecruiters } from './sources/smartrecruiters.ts';
import { fetchWorkday } from './sources/workday.ts';
import type { NormalizedJob, RawJob, SourceContext } from './types.ts';

export interface SourceStats {
  fetched: number;
  titleMatched: number;
  new: number;
  duplicate: number;
  seen: number;
  inTargetLocation: number;
}

export interface DiscoverySummary {
  runId: number;
  bySource: Record<string, SourceStats>;
  skipped: Array<{ name: string; reason: string }>;
  errors: Array<{ name: string; error: string }>;
  newJobIds: number[];
  requests: number;
  googleSearches: number;
}

export interface DiscoverOptions {
  config: BotConfig;
  db: Db;
  http: PoliteHttp;
  now?: () => Date;
  log?: (msg: string) => void;
  /** Only these employer names (case-insensitive). */
  onlyEmployers?: string[];
  includeGoogle?: boolean;
  /** Set false to run only the aggregator sources (e.g. Google Jobs). */
  includeBoards?: boolean;
  serpApiKey?: string;
  /**
   * Look up the company's own Greenhouse/Lever/Ashby board for jobs found only on job boards (default on with
   * company boards). At most this many new companies are probed per run; found boards are cached.
   */
  boardLookups?: number;
}

export function normalizeJob(raw: RawJob, config: BotConfig): NormalizedJob {
  const metro = config.targets.locations.metro;
  const locationFit = classifyLocation(raw.locations, metro, config.targets.locations.remote_us);
  return {
    ...raw,
    titleNorm: normalizeTitle(raw.title),
    locationFit,
    yearsMin: extractYearsRequired(raw.descriptionText),
    dedupeKey: dedupeKey(raw.company, raw.title, locationKey(raw.locations, locationFit, metro)),
  };
}

async function fetchEmployer(employer: Employer, ctx: SourceContext): Promise<RawJob[] | string> {
  switch (employer.ats) {
    case 'greenhouse':
      return fetchGreenhouse(employer, ctx);
    case 'lever':
      return fetchLever(employer, ctx);
    case 'ashby':
      return fetchAshby(employer, ctx);
    case 'smartrecruiters':
      return fetchSmartRecruiters(employer, ctx);
    case 'workday':
      return fetchWorkday(employer, ctx);
    case 'oracle':
      return fetchOracle(employer, ctx);
    default:
      return `no public job API for ats=${employer.ats} (covered by Google Jobs instead)`;
  }
}

/** Sources whose fetch returns the company's whole board, so a missing posting really is gone. */
const FULL_BOARD = new Set<Employer['ats']>(['greenhouse', 'lever', 'ashby']);
export const GONE_FROM_BOARD = 'No longer on the company board';

/**
 * After a successful full-board fetch, open jobs from that board that weren't in it have been taken down:
 * mark them closed so nobody approves or visits them. An empty answer closes nothing (more likely a glitch
 * than a company with no jobs), and a posting that comes back is reopened by upsertJob.
 */
export function closeVanished(db: Db, profileId: string, employer: Employer, fetched: RawJob[], now: string): number {
  if (!FULL_BOARD.has(employer.ats) || fetched.length === 0) return 0;
  const live = new Set(fetched.map((j) => j.sourceJobId));
  const company = normalizeCompany(employer.name);
  const rows = db
    .prepare(
      `SELECT j.id, j.company, j.status, s.source_job_id FROM jobs j JOIN job_sources s ON s.job_id = j.id
       WHERE j.profile_id = ? AND s.source = ? AND j.status NOT IN ('applied', 'closed', 'dismissed', 'filtered')`,
    )
    .all(profileId, employer.ats) as Array<{ id: number; company: string; status: string; source_job_id: string }>;
  // A job can have several postings on the board (a repost under a new id): it's gone only when all are.
  const jobs = new Map<number, { status: string; live: boolean }>();
  for (const r of rows) {
    // Same company even when the job was first stored under Google's spelling ("Acme, Inc.").
    if (normalizeCompany(r.company) !== company) continue;
    const j = jobs.get(r.id) ?? { status: r.status, live: false };
    j.live ||= live.has(r.source_job_id);
    jobs.set(r.id, j);
  }
  const close = db.prepare(`UPDATE jobs SET status = 'closed', status_reason = ? WHERE id = ?`);
  let n = 0;
  for (const [id, j] of jobs) {
    if (j.live) continue;
    // The person's approval is kept in the reason, so it comes back if the posting does.
    close.run(`${GONE_FROM_BOARD} (checked ${now.slice(0, 10)})${j.status === 'approved' ? ' [was approved]' : ''}`, id);
    n++;
  }
  return n;
}

const emptyStats = (): SourceStats => ({ fetched: 0, titleMatched: 0, new: 0, duplicate: 0, seen: 0, inTargetLocation: 0 });

export async function discover(opts: DiscoverOptions): Promise<DiscoverySummary> {
  const { config, db, http } = opts;
  const now = opts.now ?? (() => new Date());
  const log = opts.log ?? (() => {});
  const profileId = config.profile.id;
  const startedAt = now().toISOString();
  const runId = Number(
    db.prepare('INSERT INTO runs (profile_id, stage, started_at) VALUES (?, ?, ?)').run(profileId, 'discover', startedAt)
      .lastInsertRowid,
  );

  const summary: DiscoverySummary = {
    runId,
    bySource: {},
    skipped: [],
    errors: [],
    newJobIds: [],
    requests: 0,
    googleSearches: 0,
  };
  const titles = titleMatcher(config.targets);
  const boardCtx: SourceContext = {
    http,
    searchTerms: config.targets.board_search_terms ?? config.targets.search_terms,
    titleLooksRelevant: titles.looksRelevant,
  };
  const googleCtx: SourceContext = { ...boardCtx, searchTerms: config.targets.search_terms };
  const blocked = new Set(config.targets.never_apply.map(normalizeCompany));

  const record = (label: string, raws: RawJob[]) => {
    const stats = (summary.bySource[label] ??= emptyStats());
    stats.fetched += raws.length;
    for (const raw of raws) {
      if (blocked.has(normalizeCompany(raw.company))) continue;
      if (!titles.matches(raw.title, raw.descriptionText)) continue;
      stats.titleMatched++;
      const job = normalizeJob(raw, config);
      if (job.locationFit !== 'other') stats.inTargetLocation++;
      const outcome: UpsertOutcome = upsertJob(db, profileId, job, now().toISOString());
      stats[outcome]++;
      if (outcome === 'new' && job.locationFit !== 'other') {
        const row = db.prepare('SELECT id FROM jobs WHERE profile_id = ? AND dedupe_key = ?').get(profileId, job.dedupeKey) as { id: number };
        summary.newJobIds.push(row.id);
      }
    }
  };

  const only = opts.onlyEmployers?.map((n) => n.toLowerCase());
  if (config.targets.sources.ats_boards && opts.includeBoards !== false) {
    for (const employer of config.targets.employers) {
      if (only && !only.includes(employer.name.toLowerCase())) continue;
      const label = `${employer.name} (${employer.ats})`;
      log(`→ ${label}`);
      try {
        const result = await fetchEmployer(employer, boardCtx);
        if (typeof result === 'string') summary.skipped.push({ name: employer.name, reason: result });
        else {
          record(label, result);
          const closed = closeVanished(db, profileId, employer, result, now().toISOString());
          if (closed) log(`  ${closed} job(s) no longer on the board: marked closed`);
        }
      } catch (err) {
        summary.errors.push({ name: label, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  if (config.targets.sources.google_jobs && opts.includeGoogle !== false && !only) {
    if (!opts.serpApiKey) {
      summary.skipped.push({ name: 'Google Jobs', reason: 'SERPAPI_KEY not set in .env' });
    } else {
      const g = config.targets.google_jobs;
      // Everyone shares one SerpApi key, so its free plan caps all profiles together, not just this one.
      const used = searchesUsedThisMonth(discoverRuns(db, profileId), now());
      const usedByAll = searchesUsedThisMonth(discoverRuns(db, null), now());
      const remaining = Math.min(g.monthly_search_budget - used, SERPAPI_SHARED_MONTHLY_CAP - usedByAll);
      if (remaining <= 0) {
        summary.skipped.push({
          name: 'Google Jobs',
          reason:
            used >= g.monthly_search_budget
              ? `monthly SerpApi budget used (${used}/${g.monthly_search_budget})`
              : `shared SerpApi budget used by all profiles (${usedByAll}/${SERPAPI_SHARED_MONTHLY_CAP})`,
        });
      } else {
        log(`→ Google Jobs (SerpApi, ${remaining} searches left this month)`);
        try {
          const result = await fetchGoogleJobs(
            {
              apiKey: opts.serpApiKey,
              locations: g.locations,
              remoteLocation: g.remote_location,
              maxPagesPerQuery: g.max_pages_per_query,
              searchBudget: remaining,
            },
            googleCtx,
          );
          summary.googleSearches = result.searches;
          record('Google Jobs', result.jobs);
          if (result.budgetExhausted) {
            const own = g.monthly_search_budget - used <= SERPAPI_SHARED_MONTHLY_CAP - usedByAll;
            summary.skipped.push({
              name: 'Google Jobs (partial)',
              reason: own
                ? `hit monthly budget of ${g.monthly_search_budget}`
                : `hit the shared SerpApi budget of ${SERPAPI_SHARED_MONTHLY_CAP} across all profiles`,
            });
          }
        } catch (err) {
          summary.errors.push({ name: 'Google Jobs', error: err instanceof Error ? err.message : String(err) });
        }
      }
    }
  }

  // Jobs that came only with job-board links: find the same posting on the company's own board.
  const maxProbes = opts.boardLookups ?? 25;
  if (config.targets.sources.ats_boards && opts.includeBoards !== false && !only && maxProbes > 0) {
    log('→ Company boards for job-board-only listings');
    try {
      const keyOf = (raw: RawJob) => normalizeJob(raw, config).dedupeKey;
      const found = await findCompanyBoards(db, profileId, boardCtx, { now: now(), maxProbes, log, keyOf });
      for (const { employer, jobs } of found.matched) record(`${employer.name} (${employer.ats}, looked up)`, jobs);
    } catch (err) {
      summary.errors.push({ name: 'Company board lookup', error: err instanceof Error ? err.message : String(err) });
    }
  }

  summary.requests = http.requestCount;
  db.prepare('UPDATE runs SET finished_at = ?, summary_json = ? WHERE id = ?').run(
    now().toISOString(),
    JSON.stringify(summary),
    runId,
  );
  return summary;
}
