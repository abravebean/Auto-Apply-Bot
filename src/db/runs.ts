import type { Db } from './db.ts';

/** What each discovery run recorded (parsed once here instead of in every caller). */
export interface DiscoverRun {
  id: number;
  started_at: string;
  finished_at: string | null;
  googleSearches: number;
  newJobs: number;
  bySource: Record<string, { fetched: number; new: number }>;
  errors: Array<{ name: string; error: string }>;
}

/** Finished discovery runs, newest first, for one profile or (null) everyone. */
export function discoverRuns(db: Db, profileId: string | null, limit = 10_000): DiscoverRun[] {
  const rows = db
    .prepare(
      `SELECT id, started_at, finished_at, summary_json FROM runs
       WHERE (? IS NULL OR profile_id = ?) AND stage = 'discover' AND summary_json IS NOT NULL ORDER BY id DESC LIMIT ?`,
    )
    .all(profileId, profileId, limit) as Array<{ id: number; started_at: string; finished_at: string | null; summary_json: string }>;
  return rows.map((r) => {
    let s: Partial<{ googleSearches: number; newJobIds: number[]; bySource: DiscoverRun['bySource']; errors: DiscoverRun['errors'] }> = {};
    try {
      s = JSON.parse(r.summary_json) as typeof s;
    } catch {
      // a corrupt row counts as an empty run rather than breaking every caller
    }
    return {
      id: r.id,
      started_at: r.started_at,
      finished_at: r.finished_at,
      googleSearches: s.googleSearches ?? 0,
      newJobs: s.newJobIds?.length ?? 0,
      bySource: s.bySource ?? {},
      errors: s.errors ?? [],
    };
  });
}

export interface SourceHealth {
  name: string;
  /** Consecutive most recent runs in which this source failed. 0 = healthy. */
  failingRuns: number;
  lastError: string | null;
  /** Jobs it returned the last time it worked. */
  lastFetched: number | null;
  lastOkAt: string | null;
}

/** How each source has done over the given runs (newest first), worst first. */
export function sourceHealth(runs: DiscoverRun[]): SourceHealth[] {
  const names = new Set<string>();
  for (const r of runs) {
    for (const n of Object.keys(r.bySource)) names.add(n);
    for (const e of r.errors) names.add(e.name);
  }
  const out: SourceHealth[] = [];
  for (const name of names) {
    const h: SourceHealth = { name, failingRuns: 0, lastError: null, lastFetched: null, lastOkAt: null };
    let streak = true;
    for (const r of runs) {
      const err = r.errors.find((e) => e.name === name);
      const ok = r.bySource[name];
      if (!err && !ok) continue; // not part of this run (e.g. --employer, Google not due)
      if (err) {
        if (streak) h.failingRuns++;
        h.lastError ??= err.error;
      } else {
        streak = false;
        if (h.lastOkAt === null) {
          h.lastOkAt = r.started_at;
          h.lastFetched = ok!.fetched;
        }
      }
      if (!streak && h.lastOkAt !== null && h.lastError !== null) break;
    }
    out.push(h);
  }
  return out.sort((a, b) => b.failingRuns - a.failingRuns || a.name.localeCompare(b.name));
}
