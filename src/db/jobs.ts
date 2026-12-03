import type { Db } from './db.ts';
import type { LocationFit, NormalizedJob, SourceName } from '../discovery/types.ts';

export type UpsertOutcome = 'new' | 'duplicate' | 'seen';

/** Sources that point at the company's own board, preferred over aggregators. */
const ATS_SOURCES: ReadonlySet<SourceName> = new Set([
  'greenhouse',
  'lever',
  'ashby',
  'smartrecruiters',
  'workday',
  'oracle',
]);

export interface JobRow {
  id: number;
  company: string;
  title: string;
  location_raw: string;
  location_fit: LocationFit;
  ats: string;
  source: string;
  apply_url: string | null;
  years_min: number | null;
  status: string;
  status_reason: string | null;
  first_seen_at: string;
}

/** Sources that list a company's whole board (see closeVanished in discovery). */
const FULL_BOARD_SOURCES = new Set<string>(['greenhouse', 'lever', 'ashby']);

function initialStatus(job: NormalizedJob): { status: string; reason: string | null } {
  if (job.locationFit === 'other') return { status: 'filtered', reason: 'location' };
  if (!job.applyUrl) return { status: 'unresolved', reason: 'no company apply page found' };
  return { status: 'discovered', reason: null };
}

/**
 * Inserts a job, or records it as another sighting of a job already stored.
 *  - seen:      this exact source posting was stored before (refreshes last_seen_at)
 *  - duplicate: same company + title + location already stored from another source
 *  - new:       first time this job appears
 * An ATS sighting replaces an aggregator-sourced row's URLs and description.
 */
export function upsertJob(db: Db, profileId: string, job: NormalizedJob, now: string): UpsertOutcome {
  const known = db
    .prepare('SELECT job_id FROM job_sources WHERE profile_id = ? AND source = ? AND source_job_id = ?')
    .get(profileId, job.source, job.sourceJobId) as { job_id: number } | undefined;
  if (known) {
    db.prepare('UPDATE jobs SET last_seen_at = ? WHERE id = ?').run(now, known.job_id);
    // Back on the company board after discovery marked it gone from there (a glitch): open it again, approval
    // included. Only that board can say so; a stale Google or email listing of a taken-down job can't.
    if (FULL_BOARD_SOURCES.has(job.source)) {
      db.prepare(
        `UPDATE jobs SET status = CASE WHEN status_reason LIKE '%[was approved]' THEN 'approved'
                                        WHEN EXISTS (SELECT 1 FROM rankings WHERE job_id = jobs.id) THEN 'ranked'
                                        ELSE 'discovered' END,
           status_reason = NULL
         WHERE id = ? AND status = 'closed' AND status_reason LIKE 'No longer on the company board%'`,
      ).run(known.job_id);
    }
    db.prepare('UPDATE job_sources SET seen_at = ? WHERE profile_id = ? AND source = ? AND source_job_id = ?').run(
      now,
      profileId,
      job.source,
      job.sourceJobId,
    );
    return 'seen';
  }

  const existing = db
    .prepare('SELECT id, source FROM jobs WHERE profile_id = ? AND dedupe_key = ?')
    .get(profileId, job.dedupeKey) as { id: number; source: SourceName } | undefined;

  if (existing) {
    db.prepare(
      'INSERT INTO job_sources (job_id, profile_id, source, source_job_id, listing_url, seen_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(existing.id, profileId, job.source, job.sourceJobId, job.listingUrl, now);
    if (!ATS_SOURCES.has(existing.source) && ATS_SOURCES.has(job.source)) {
      const { status, reason } = initialStatus(job);
      db.prepare(
        `UPDATE jobs SET source = ?, source_job_id = ?, listing_url = ?, apply_url = ?, ats = ?,
           description_text = ?, years_min = ?, posted_at = ?, last_seen_at = ?,
           status = CASE WHEN status IN ('unresolved', 'discovered', 'filtered') THEN ? ELSE status END,
           status_reason = CASE WHEN status IN ('unresolved', 'discovered', 'filtered') THEN ? ELSE status_reason END
         WHERE id = ?`,
      ).run(
        job.source,
        job.sourceJobId,
        job.listingUrl,
        job.applyUrl,
        job.ats,
        job.descriptionText,
        job.yearsMin,
        job.postedAt,
        now,
        status,
        reason,
        existing.id,
      );
      // Its ranking was made without a company apply page (so it could never be auto); rank it again.
      db.prepare(`DELETE FROM rankings WHERE job_id = ? AND (SELECT status FROM jobs WHERE id = ?) = 'discovered'`).run(existing.id, existing.id);
    } else {
      db.prepare('UPDATE jobs SET last_seen_at = ? WHERE id = ?').run(now, existing.id);
    }
    return 'duplicate';
  }

  const { status, reason } = initialStatus(job);
  const result = db
    .prepare(
      `INSERT INTO jobs (profile_id, dedupe_key, source, source_job_id, company, title, title_norm,
         location_raw, location_fit, listing_url, apply_url, ats, description_text, years_min, posted_at,
         first_seen_at, last_seen_at, status, status_reason, apply_links_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      profileId,
      job.dedupeKey,
      job.source,
      job.sourceJobId,
      job.company,
      job.title,
      job.titleNorm,
      job.locations.join(' | '),
      job.locationFit,
      job.listingUrl,
      job.applyUrl,
      job.ats,
      job.descriptionText,
      job.yearsMin,
      job.postedAt,
      now,
      now,
      status,
      reason,
      job.applyLinks ? JSON.stringify(job.applyLinks) : null,
    );
  db.prepare(
    'INSERT INTO job_sources (job_id, profile_id, source, source_job_id, listing_url, seen_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(Number(result.lastInsertRowid), profileId, job.source, job.sourceJobId, job.listingUrl, now);
  return 'new';
}

export function listJobs(db: Db, profileId: string, opts: { status?: string; limit?: number } = {}): JobRow[] {
  const where = opts.status ? 'AND status = ?' : '';
  const params: Array<string | number> = [profileId];
  if (opts.status) params.push(opts.status);
  params.push(opts.limit ?? 500);
  return db
    .prepare(
      `SELECT id, company, title, location_raw, location_fit, ats, source, apply_url, years_min, status,
              status_reason, first_seen_at
       FROM jobs WHERE profile_id = ? ${where}
       ORDER BY first_seen_at DESC, company, title LIMIT ?`,
    )
    .all(...params) as unknown as JobRow[];
}

/**
 * Re-applies apply-link resolution to jobs found through aggregators, using the
 * links stored at discovery (or the stored apply_url for rows saved before links
 * were kept). Spends no API searches. Returns how many rows changed.
 */
export function reResolveAggregatorJobs(
  db: Db,
  profileId: string,
  resolve: (links: string[], company: string) => { url: string | null; ats: string },
): { checked: number; changed: number; nowUnresolved: number } {
  const rows = db
    .prepare(
      `SELECT id, company, apply_url, ats, status, apply_links_json FROM jobs
       WHERE profile_id = ? AND source IN ('google_jobs', 'gmail_alert', 'manual')`,
    )
    .all(profileId) as Array<{ id: number; company: string; apply_url: string | null; ats: string; status: string; apply_links_json: string | null }>;
  const update = db.prepare(
    `UPDATE jobs SET apply_url = ?, ats = ?,
       status = CASE WHEN ? IS NULL AND status IN ('discovered', 'ranked') THEN 'unresolved'
                     WHEN ? IS NOT NULL AND status = 'unresolved' THEN 'discovered' ELSE status END,
       status_reason = CASE WHEN ? IS NULL THEN 'no company apply page found' ELSE NULL END
     WHERE id = ?`,
  );
  let changed = 0;
  let nowUnresolved = 0;
  for (const r of rows) {
    const links: string[] = r.apply_links_json ? JSON.parse(r.apply_links_json) : r.apply_url ? [r.apply_url] : [];
    const { url, ats } = resolve(links, r.company);
    if (url !== r.apply_url || ats !== r.ats) {
      update.run(url, ats, url, url, url, r.id);
      changed++;
      if (url === null) nowUnresolved++;
    }
  }
  return { checked: rows.length, changed, nowUnresolved };
}

export function countSources(db: Db, jobId: number): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM job_sources WHERE job_id = ?').get(jobId) as { n: number }).n;
}
