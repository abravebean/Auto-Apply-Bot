import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../../src/db/db.ts';
import { countSources, listJobs, reResolveAggregatorJobs, upsertJob } from '../../src/db/jobs.ts';
import { resolveApplyUrl } from '../../src/discovery/sources/google-jobs.ts';
import { dedupeKey } from '../../src/discovery/dedupe.ts';
import type { NormalizedJob } from '../../src/discovery/types.ts';

function job(overrides: Partial<NormalizedJob> = {}): NormalizedJob {
  const base: NormalizedJob = {
    source: 'greenhouse',
    sourceJobId: '1',
    company: 'Acme',
    title: 'QA Engineer',
    titleNorm: 'qa engineer',
    locations: ['Plano, TX'],
    locationFit: 'dfw',
    descriptionText: 'Playwright',
    listingUrl: 'https://acme.example/jobs/1',
    applyUrl: 'https://job-boards.greenhouse.io/acme/jobs/1',
    ats: 'greenhouse',
    postedAt: null,
    yearsMin: 2,
    dedupeKey: dedupeKey('Acme', 'QA Engineer', 'plano'),
  };
  return { ...base, ...overrides };
}

const T1 = '2026-11-28T10:00:00.000Z';
const T2 = '2026-11-29T10:00:00.000Z';

describe('upsertJob', () => {
  let db: Db;
  beforeEach(() => {
    db = openDb(':memory:');
  });

  it('stores a new job, then reports the same posting as seen on the next run', () => {
    expect(upsertJob(db, 'me', job(), T1)).toBe('new');
    expect(upsertJob(db, 'me', job(), T2)).toBe('seen');
    const [row] = listJobs(db, 'me');
    expect(row).toMatchObject({ company: 'Acme', status: 'discovered', first_seen_at: T1 });
  });

  it('merges the same job from a second source instead of storing it twice', () => {
    upsertJob(db, 'me', job(), T1);
    const fromGoogle = job({ source: 'google_jobs', sourceJobId: 'g-77', ats: 'greenhouse' });
    expect(upsertJob(db, 'me', fromGoogle, T1)).toBe('duplicate');
    const rows = listJobs(db, 'me');
    expect(rows).toHaveLength(1);
    expect(countSources(db, rows[0]!.id)).toBe(2);
  });

  it('upgrades an aggregator-only job when the company ATS posting shows up', () => {
    upsertJob(db, 'me', job({ source: 'google_jobs', sourceJobId: 'g-1', applyUrl: null, ats: 'unknown' }), T1);
    expect(listJobs(db, 'me')[0]).toMatchObject({ status: 'unresolved', ats: 'unknown' });
    upsertJob(db, 'me', job(), T2);
    expect(listJobs(db, 'me')[0]).toMatchObject({
      status: 'discovered',
      ats: 'greenhouse',
      source: 'greenhouse',
      apply_url: 'https://job-boards.greenhouse.io/acme/jobs/1',
    });
  });

  it('stores out-of-area jobs as filtered so the run summary can count them', () => {
    upsertJob(db, 'me', job({ locationFit: 'other', locations: ['Columbus, OH'], dedupeKey: 'acme|qa engineer|columbus oh' }), T1);
    expect(listJobs(db, 'me', { status: 'filtered' })[0]).toMatchObject({ status_reason: 'location' });
  });

  it('re-resolves aggregator jobs from stored links, demoting job-board links', () => {
    upsertJob(
      db,
      'me',
      job({
        source: 'google_jobs',
        sourceJobId: 'g-9',
        applyUrl: 'https://www.jobleads.com/us/job/qa',
        ats: 'unknown',
        applyLinks: ['https://www.jobleads.com/us/job/qa'],
      }),
      T1,
    );
    const r = reResolveAggregatorJobs(db, 'me', resolveApplyUrl);
    expect(r).toEqual({ checked: 1, changed: 1, nowUnresolved: 1 });
    expect(listJobs(db, 'me')[0]).toMatchObject({ apply_url: null, status: 'unresolved' });
  });

  it('keeps profiles isolated', () => {
    upsertJob(db, 'me', job(), T1);
    expect(upsertJob(db, 'someone-else', job(), T1)).toBe('new');
    expect(listJobs(db, 'me')).toHaveLength(1);
    expect(listJobs(db, 'someone-else')).toHaveLength(1);
  });
});
