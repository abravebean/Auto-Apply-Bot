import type { Db } from './db.ts';

export const APPLICATION_STATUSES = ['applied', 'response', 'interview', 'offer', 'rejected', 'withdrawn'] as const;
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];
export type ReviewAction = 'approve' | 'skip' | 'reset';

export interface Application {
  jobId: number;
  company: string;
  title: string;
  location: string;
  locationFit: string;
  score: number | null;
  decision: string | null;
  source: string;
  ats: string;
  applyUrl: string | null;
  listingUrl: string;
  appliedAt: string;
  method: 'bot' | 'manual';
  resumePath: string | null;
  status: ApplicationStatus;
  statusUpdatedAt: string;
  notes: string | null;
  history: Array<{ status: string; at: string; note: string | null }>;
}

function assertJob(db: Db, profileId: string, jobId: number): void {
  const row = db.prepare('SELECT 1 FROM jobs WHERE id = ? AND profile_id = ?').get(jobId, profileId);
  if (!row) throw new Error(`Job ${jobId} not found`);
}

function assertStatus(status: string): asserts status is ApplicationStatus {
  if (!(APPLICATION_STATUSES as readonly string[]).includes(status)) {
    throw new Error(`Unknown status "${status}" (use ${APPLICATION_STATUSES.join(', ')})`);
  }
}

/** Approve sends a review-queue job to the apply stage; skip dismisses it; reset undoes either. */
export function setReviewAction(db: Db, profileId: string, jobId: number, action: ReviewAction): void {
  assertJob(db, profileId, jobId);
  const ranked = db.prepare('SELECT 1 FROM rankings WHERE job_id = ?').get(jobId);
  const status = action === 'approve' ? 'approved' : action === 'skip' ? 'dismissed' : ranked ? 'ranked' : 'discovered';
  db.prepare(`UPDATE jobs SET status = ?, status_reason = ? WHERE id = ? AND profile_id = ? AND status != 'applied'`).run(
    status,
    action === 'reset' ? null : `review: ${action}`,
    jobId,
    profileId,
  );
}

/** Records one application. The bot and manual entries share this, so a job is never applied to twice. */
export function recordApplication(
  db: Db,
  profileId: string,
  a: { jobId: number; method: 'bot' | 'manual'; at: string; resumePath?: string | null; notes?: string | null; answers?: unknown; confirmationPath?: string | null },
): void {
  assertJob(db, profileId, a.jobId);
  if (db.prepare('SELECT 1 FROM applications WHERE job_id = ?').get(a.jobId)) {
    throw new Error(`Already applied to job ${a.jobId}`);
  }
  db.exec('BEGIN');
  try {
    db.prepare(
      `INSERT INTO applications (job_id, profile_id, applied_at, method, resume_path, status, status_updated_at, notes, answers_json, confirmation_path)
       VALUES (?, ?, ?, ?, ?, 'applied', ?, ?, ?, ?)`,
    ).run(
      a.jobId,
      profileId,
      a.at,
      a.method,
      a.resumePath ?? null,
      a.at,
      a.notes ?? null,
      a.answers === undefined ? null : JSON.stringify(a.answers),
      a.confirmationPath ?? null,
    );
    db.prepare(`INSERT INTO application_events (job_id, profile_id, status, at, note) VALUES (?, ?, 'applied', ?, ?)`).run(
      a.jobId,
      profileId,
      a.at,
      a.notes ?? null,
    );
    db.prepare(`UPDATE jobs SET status = 'applied', status_reason = NULL WHERE id = ?`).run(a.jobId);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** Moves an application along the pipeline (updated by hand from the dashboard). */
export function setApplicationStatus(db: Db, profileId: string, jobId: number, status: string, at: string, note?: string): void {
  assertStatus(status);
  const app = db.prepare('SELECT 1 FROM applications WHERE job_id = ? AND profile_id = ?').get(jobId, profileId);
  if (!app) throw new Error(`No application for job ${jobId}`);
  db.prepare(
    `UPDATE applications SET status = ?, status_updated_at = ?, notes = COALESCE(?, notes) WHERE job_id = ? AND profile_id = ?`,
  ).run(status, at, note ?? null, jobId, profileId);
  db.prepare('INSERT INTO application_events (job_id, profile_id, status, at, note) VALUES (?, ?, ?, ?, ?)').run(
    jobId,
    profileId,
    status,
    at,
    note ?? null,
  );
}

export function listApplications(db: Db, profileId: string): Application[] {
  const rows = db
    .prepare(
      `SELECT a.job_id, j.company, j.title, j.location_raw, j.location_fit, r.score, r.decision, j.source, j.ats,
              j.apply_url, j.listing_url, a.applied_at, a.method, a.resume_path, a.status, a.status_updated_at, a.notes
       FROM applications a JOIN jobs j ON j.id = a.job_id LEFT JOIN rankings r ON r.job_id = a.job_id
       WHERE a.profile_id = ? ORDER BY a.applied_at DESC`,
    )
    .all(profileId) as Array<Record<string, unknown>>;
  const events = db.prepare('SELECT status, at, note FROM application_events WHERE job_id = ? ORDER BY at, id');
  return rows.map((r) => ({
    jobId: r['job_id'] as number,
    company: r['company'] as string,
    title: r['title'] as string,
    location: r['location_raw'] as string,
    locationFit: r['location_fit'] as string,
    score: (r['score'] as number | null) ?? null,
    decision: (r['decision'] as string | null) ?? null,
    source: r['source'] as string,
    ats: r['ats'] as string,
    applyUrl: (r['apply_url'] as string | null) ?? null,
    listingUrl: r['listing_url'] as string,
    appliedAt: r['applied_at'] as string,
    method: r['method'] as 'bot' | 'manual',
    resumePath: (r['resume_path'] as string | null) ?? null,
    status: r['status'] as ApplicationStatus,
    statusUpdatedAt: r['status_updated_at'] as string,
    notes: (r['notes'] as string | null) ?? null,
    history: events.all(r['job_id'] as number) as Application['history'],
  }));
}

/** Monday (UTC) of the week containing `iso`, as YYYY-MM-DD. */
export function weekStart(iso: string): string {
  const d = new Date(iso);
  const day = (d.getUTCDay() + 6) % 7; // Monday = 0
  d.setUTCDate(d.getUTCDate() - day);
  return d.toISOString().slice(0, 10);
}

export interface RateRow {
  key: string;
  applied: number;
  interviews: number;
  rate: number;
}

export interface ApplicationStats {
  perWeek: Array<{ weekStart: string; count: number }>;
  bySource: RateRow[];
  byScoreBand: RateRow[];
  byStatus: Record<ApplicationStatus, number>;
  total: number;
  interviews: number;
}

export function scoreBand(score: number | null): string {
  if (score === null) return 'unranked';
  if (score >= 90) return '90-100';
  if (score >= 80) return '80-89';
  if (score >= 70) return '70-79';
  if (score >= 60) return '60-69';
  return 'under 60';
}

/** Volume per week and interview rate by source and score band, to tune the thresholds. */
export function applicationStats(db: Db, profileId: string, now = new Date(), weeks = 12): ApplicationStats {
  const apps = listApplications(db, profileId);
  const reachedInterview = (a: Application) => a.history.some((h) => h.status === 'interview' || h.status === 'offer');

  const thisWeek = weekStart(now.toISOString());
  const perWeek: ApplicationStats['perWeek'] = [];
  for (let i = weeks - 1; i >= 0; i--) {
    const d = new Date(`${thisWeek}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 7 * i);
    perWeek.push({ weekStart: d.toISOString().slice(0, 10), count: 0 });
  }
  for (const a of apps) {
    const w = perWeek.find((p) => p.weekStart === weekStart(a.appliedAt));
    if (w) w.count++;
  }

  const rates = (keyOf: (a: Application) => string, order?: string[]): RateRow[] => {
    const map = new Map<string, RateRow>();
    for (const a of apps) {
      const key = keyOf(a);
      const row = map.get(key) ?? { key, applied: 0, interviews: 0, rate: 0 };
      row.applied++;
      if (reachedInterview(a)) row.interviews++;
      map.set(key, row);
    }
    const rows = [...map.values()].map((r) => ({ ...r, rate: r.applied ? r.interviews / r.applied : 0 }));
    return order ? rows.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key)) : rows.sort((a, b) => b.applied - a.applied);
  };

  const byStatus = Object.fromEntries(APPLICATION_STATUSES.map((s) => [s, 0])) as Record<ApplicationStatus, number>;
  for (const a of apps) byStatus[a.status]++;

  return {
    perWeek,
    bySource: rates((a) => a.source),
    byScoreBand: rates((a) => scoreBand(a.score), ['90-100', '80-89', '70-79', '60-69', 'under 60', 'unranked']),
    byStatus,
    total: apps.length,
    interviews: apps.filter(reachedInterview).length,
  };
}
