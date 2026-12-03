import { describe, expect, it } from 'vitest';
import { openDb } from '../../src/db/db.ts';
import { discoverRuns, sourceHealth, type DiscoverRun } from '../../src/db/runs.ts';

const run = (started_at: string, bySource: DiscoverRun['bySource'], errors: DiscoverRun['errors'] = []): DiscoverRun => ({
  id: 0,
  started_at,
  finished_at: started_at,
  googleSearches: 0,
  newJobs: 0,
  bySource,
  errors,
});

describe('sourceHealth', () => {
  it('counts consecutive recent failures and remembers the last good run', () => {
    const wd = 'Capital One (workday)';
    const gh = 'Affirm (greenhouse)';
    const runs = [
      run('2026-12-03', { [gh]: { fetched: 40, new: 1 } }, [{ name: wd, error: 'HTTP 429 (skipped: rate-limited)' }]),
      run('2026-12-02', { [gh]: { fetched: 39, new: 0 } }, [{ name: wd, error: 'HTTP 429' }]),
      run('2026-12-01', { [wd]: { fetched: 12, new: 2 }, [gh]: { fetched: 38, new: 0 } }),
      run('2026-11-30', {}, [{ name: wd, error: 'HTTP 500' }]), // older failure, streak already broken
    ];
    expect(sourceHealth(runs)).toEqual([
      { name: wd, failingRuns: 2, lastError: 'HTTP 429 (skipped: rate-limited)', lastFetched: 12, lastOkAt: '2026-12-01' },
      { name: gh, failingRuns: 0, lastError: null, lastFetched: 40, lastOkAt: '2026-12-03' },
    ]);
  });

  it('ignores runs a source was not part of', () => {
    const runs = [run('2026-12-03', {}), run('2026-12-02', { 'Google Jobs': { fetched: 30, new: 4 } })];
    expect(sourceHealth(runs)[0]).toMatchObject({ name: 'Google Jobs', failingRuns: 0, lastFetched: 30 });
  });
});

describe('discoverRuns', () => {
  it('reads finished runs newest first and survives a corrupt summary', () => {
    const db = openDb(':memory:');
    const ins = db.prepare(`INSERT INTO runs (profile_id, stage, started_at, finished_at, summary_json) VALUES ('p', ?, ?, ?, ?)`);
    ins.run('discover', '2026-12-01', '2026-12-01', JSON.stringify({ googleSearches: 14, bySource: {}, errors: [] }));
    ins.run('discover', '2026-12-02', '2026-12-02', '{not json');
    ins.run('discover', '2026-12-03', null, null); // still running: excluded
    ins.run('pipeline', '2026-12-03', '2026-12-03', '{}'); // other stage: excluded
    const runs = discoverRuns(db, 'p');
    expect(runs.map((r) => [r.started_at, r.googleSearches])).toEqual([
      ['2026-12-02', 0],
      ['2026-12-01', 14],
    ]);
  });
});
