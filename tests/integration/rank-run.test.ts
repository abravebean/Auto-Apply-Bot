import { beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/load.ts';
import { openDb, type Db } from '../../src/db/db.ts';
import { listJobs, upsertJob } from '../../src/db/jobs.ts';
import { normalizeJob } from '../../src/discovery/run.ts';
import type { RawJob } from '../../src/discovery/types.ts';
import { listRanked, rankPending } from '../../src/ranking/run.ts';

const config = loadConfig('example');

function raw(id: string, title: string, description: string, locations = ['Plano, TX']): RawJob {
  return {
    source: 'greenhouse',
    sourceJobId: id,
    company: 'Acme Payments',
    title,
    locations,
    descriptionText: description,
    listingUrl: `https://acme.example/jobs/${id}`,
    applyUrl: `https://job-boards.greenhouse.io/acme/jobs/${id}`,
    ats: 'greenhouse',
    postedAt: null,
  };
}

describe('rankPending', () => {
  let db: Db;
  beforeEach(() => {
    db = openDb(':memory:');
    const t = '2026-11-28T10:00:00.000Z';
    upsertJob(db, 'example', normalizeJob(raw('1', 'QA Engineer', 'Requirements\n- 2+ years of experience\n- Playwright, TypeScript, SQL, Jira\nWe build payments software for banks.'), config), t);
    upsertJob(db, 'example', normalizeJob(raw('2', 'Lead SDET', 'Requirements\n- 8+ years of experience with C#, Appium and JMeter'), config), t);
    upsertJob(db, 'example', normalizeJob(raw('3', 'QA Engineer', 'Playwright', ['Columbus, OH']), config), t);
  });

  it('ranks in-area jobs only, stores the explanation, and marks them ranked', () => {
    const s = rankPending(db, config);
    expect(s.ranked).toBe(2); // the Columbus job was filtered at discovery
    const rows = listRanked(db, 'example');
    expect(rows.map((r) => r.title)).toEqual(['QA Engineer', 'Lead SDET']); // best first
    expect(rows[0]).toMatchObject({ decision: 'auto', status: 'ranked' });
    expect(rows[0]!.ranking.reasons.length).toBeGreaterThan(0);
    expect(rows[1]!.decision).toBe('skip');
    expect(listJobs(db, 'example', { status: 'filtered' })).toHaveLength(1);
  });

  it('does not re-rank on the next run unless asked', () => {
    rankPending(db, config);
    expect(rankPending(db, config).ranked).toBe(0);
    expect(rankPending(db, config, { all: true }).ranked).toBe(2);
  });
});
