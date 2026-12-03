import type { BotConfig } from '../config/load.ts';
import type { Db } from '../db/db.ts';
import type { LocationFit } from '../discovery/types.ts';
import { candidateFromConfig, rankJob, RANKER_VERSION, type Decision, type Ranking } from './score.ts';

export interface RankSummary {
  ranked: number;
  byDecision: Record<Decision, number>;
}

interface PendingJob {
  id: number;
  title: string;
  company: string;
  description_text: string;
  location_fit: LocationFit;
  location_raw: string;
  years_min: number | null;
  apply_url: string | null;
}

/**
 * Ranks every in-area job that has no ranking yet, or whose ranking came from
 * an older RANKER_VERSION. With `all`, re-ranks everything (after editing
 * rules.yaml or the master resume).
 */
export function rankPending(db: Db, config: BotConfig, opts: { all?: boolean; now?: () => Date } = {}): RankSummary {
  const now = opts.now ?? (() => new Date());
  const profileId = config.profile.id;
  const candidate = candidateFromConfig(config);
  const pending = db
    .prepare(
      `SELECT j.id, j.title, j.company, j.description_text, j.location_fit, j.location_raw, j.years_min, j.apply_url
       FROM jobs j LEFT JOIN rankings r ON r.job_id = j.id
       WHERE j.profile_id = ? AND j.status IN ('discovered', 'unresolved', 'ranked')
         AND (? = 1 OR r.job_id IS NULL OR r.ranker_version != ?)`,
    )
    .all(profileId, opts.all ? 1 : 0, RANKER_VERSION) as unknown as PendingJob[];

  const upsert = db.prepare(
    `INSERT INTO rankings (job_id, profile_id, ranker_version, score, decision, senior_flag, breakdown_json,
       reasons_json, gaps_json, blockers_json, matched_skills_json, missing_skills_json, ranked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (job_id) DO UPDATE SET ranker_version = excluded.ranker_version, score = excluded.score,
       decision = excluded.decision, senior_flag = excluded.senior_flag, breakdown_json = excluded.breakdown_json,
       reasons_json = excluded.reasons_json, gaps_json = excluded.gaps_json, blockers_json = excluded.blockers_json,
       matched_skills_json = excluded.matched_skills_json, missing_skills_json = excluded.missing_skills_json,
       ranked_at = excluded.ranked_at`,
  );
  const markRanked = db.prepare(`UPDATE jobs SET status = 'ranked' WHERE id = ? AND status = 'discovered'`);

  const summary: RankSummary = { ranked: 0, byDecision: { auto: 0, review: 0, skip: 0 } };
  db.exec('BEGIN');
  try {
    for (const j of pending) {
      const r = rankJob(
        {
          title: j.title,
          company: j.company,
          descriptionText: j.description_text,
          locationFit: j.location_fit,
          locationRaw: j.location_raw,
          yearsMin: j.years_min,
          applyResolved: j.apply_url !== null,
        },
        candidate,
        config,
      );
      upsert.run(
        j.id,
        profileId,
        RANKER_VERSION,
        r.score,
        r.decision,
        r.seniorFlag ? 1 : 0,
        JSON.stringify(r.breakdown),
        JSON.stringify(r.reasons),
        JSON.stringify(r.gaps),
        JSON.stringify(r.blockers),
        JSON.stringify(r.matchedSkills),
        JSON.stringify(r.missingSkills),
        now().toISOString(),
      );
      markRanked.run(j.id);
      summary.ranked++;
      summary.byDecision[r.decision]++;
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return summary;
}

export interface RankedRow {
  id: number;
  company: string;
  title: string;
  location_fit: LocationFit;
  location_raw: string;
  ats: string;
  apply_url: string | null;
  status: string;
  score: number;
  decision: Decision;
  senior_flag: number;
  ranking: Pick<Ranking, 'breakdown' | 'reasons' | 'gaps' | 'blockers' | 'matchedSkills' | 'missingSkills'>;
}

export function listRanked(db: Db, profileId: string, opts: { decision?: Decision; jobId?: number } = {}): RankedRow[] {
  const params: Array<string | number> = [profileId];
  let where = '';
  if (opts.decision) {
    where += ' AND r.decision = ?';
    params.push(opts.decision);
  }
  if (opts.jobId !== undefined) {
    where += ' AND j.id = ?';
    params.push(opts.jobId);
  }
  const rows = db
    .prepare(
      `SELECT j.id, j.company, j.title, j.location_fit, j.location_raw, j.ats, j.apply_url, j.status,
              r.score, r.decision, r.senior_flag, r.breakdown_json, r.reasons_json, r.gaps_json, r.blockers_json,
              r.matched_skills_json, r.missing_skills_json
       FROM rankings r JOIN jobs j ON j.id = r.job_id
       WHERE r.profile_id = ? ${where}
       ORDER BY r.score DESC, j.company, j.title`,
    )
    .all(...params) as unknown as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    id: row['id'] as number,
    company: row['company'] as string,
    title: row['title'] as string,
    location_fit: row['location_fit'] as LocationFit,
    location_raw: row['location_raw'] as string,
    ats: row['ats'] as string,
    apply_url: row['apply_url'] as string | null,
    status: row['status'] as string,
    score: row['score'] as number,
    decision: row['decision'] as Decision,
    senior_flag: row['senior_flag'] as number,
    ranking: {
      breakdown: JSON.parse(row['breakdown_json'] as string),
      reasons: JSON.parse(row['reasons_json'] as string),
      gaps: JSON.parse(row['gaps_json'] as string),
      blockers: JSON.parse(row['blockers_json'] as string),
      matchedSkills: JSON.parse(row['matched_skills_json'] as string),
      missingSkills: JSON.parse(row['missing_skills_json'] as string),
    },
  }));
}
