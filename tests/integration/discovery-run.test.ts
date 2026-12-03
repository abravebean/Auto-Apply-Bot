import { describe, expect, it } from 'vitest';
import { loadConfig, type BotConfig } from '../../src/config/load.ts';
import { openDb } from '../../src/db/db.ts';
import { PoliteHttp } from '../../src/discovery/http.ts';
import { discover } from '../../src/discovery/run.ts';
import { fetchSmartRecruiters } from '../../src/discovery/sources/smartrecruiters.ts';

// discover() end to end, with every job board answered by an in-memory fake (fake data).

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const greenhouse = {
  jobs: [
    { id: 1, title: 'QA Engineer', absolute_url: 'https://acme.example/1', location: { name: 'Plano, TX' }, content: '&lt;p&gt;Playwright&lt;/p&gt;' },
    { id: 2, title: 'QA Engineer II', absolute_url: 'https://acme.example/2', location: { name: 'Seattle, WA' }, content: 'Selenium' },
    { id: 3, title: 'Account Executive', absolute_url: 'https://acme.example/3', location: { name: 'Dallas, TX' }, content: 'Sales' },
  ],
};
const smartList = {
  content: [
    { id: 'sr1', name: 'Software Test Engineer', ref: 'https://api.smartrecruiters.com/v1/companies/beta/postings/sr1', location: { city: 'Irving', region: 'TX', country: 'us' } },
    { id: 'sr2', name: 'Payroll Specialist', ref: 'https://api.smartrecruiters.com/v1/companies/beta/postings/sr2' },
  ],
};
const smartDetail = {
  id: 'sr1',
  name: 'Software Test Engineer',
  postingUrl: 'https://jobs.smartrecruiters.com/beta/sr1',
  location: { city: 'Irving', region: 'TX', country: 'us', remote: true },
  jobAd: { sections: { qualifications: { title: 'Qualifications', text: '<ul><li>3+ years of test automation</li></ul>' } } },
  releasedDate: '2026-11-20T00:00:00Z',
};
const serp = {
  jobs_results: [
    {
      title: 'QA Analyst',
      company_name: 'Gamma Bank',
      location: 'Dallas, TX',
      description: 'SQL and manual testing',
      job_id: 'g1',
      apply_options: [{ title: 'Gamma', link: 'https://boards.greenhouse.io/gamma/jobs/9' }],
    },
    { title: 'QA Analyst', company_name: 'Never Corp', location: 'Dallas, TX', description: 'x', job_id: 'g2', apply_options: [] },
  ],
};

function fakeHttp(calls: string[]) {
  return new PoliteHttp({
    userAgent: 'test',
    minIntervalMs: 0,
    retries: 0,
    sleep: async () => {},
    fetchImpl: (async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('boards-api.greenhouse.io/v1/boards/acme/')) return json(greenhouse);
      if (url.includes('boards-api.greenhouse.io/v1/boards/broken/')) return json({ error: 'down' }, 500);
      if (url.includes('/companies/beta/postings?')) return json(smartList);
      if (url.endsWith('/postings/sr1')) return json(smartDetail);
      if (url.includes('serpapi.com')) return json(serp);
      return json({ error: `unexpected ${url}` }, 404);
    }) as typeof fetch,
  });
}

function testConfig(): BotConfig {
  const c: BotConfig = structuredClone(loadConfig('example'));
  c.targets.employers = [
    { name: 'Acme', ats: 'greenhouse', board: 'acme' },
    { name: 'Beta', ats: 'smartrecruiters', board: 'beta' },
    { name: 'Broken', ats: 'greenhouse', board: 'broken' },
    { name: 'Tyler', ats: 'jobvite' },
  ];
  c.targets.never_apply = ['Never Corp'];
  c.targets.board_search_terms = ['QA'];
  c.targets.search_terms = ['QA Analyst'];
  c.targets.google_jobs.locations = ['Dallas, Texas, United States'];
  c.targets.google_jobs.monthly_search_budget = 10;
  return c;
}

const now = () => new Date('2026-12-02T08:30:00.000Z');

describe('discover()', () => {
  it('stores in-area QA jobs from every board, isolates a failing board, and records the run', async () => {
    const db = openDb(':memory:');
    const calls: string[] = [];
    const s = await discover({ config: testConfig(), db, http: fakeHttp(calls), now, includeGoogle: false });

    expect(s.bySource['Acme (greenhouse)']).toMatchObject({ fetched: 3, titleMatched: 2, inTargetLocation: 1, new: 2 });
    expect(s.bySource['Beta (smartrecruiters)']).toMatchObject({ fetched: 1, titleMatched: 1, inTargetLocation: 1, new: 1 });
    expect(s.errors).toEqual([{ name: 'Broken (greenhouse)', error: expect.stringMatching(/HTTP 500/) }]);
    expect(s.skipped).toEqual([{ name: 'Tyler', reason: expect.stringMatching(/no public job API/) }]);
    // Only in-area jobs count as new for the report (Seattle is stored but filtered).
    expect(s.newJobIds).toHaveLength(2);
    // SmartRecruiters: the irrelevant title never costs a detail request.
    expect(calls.some((u) => u.endsWith('/sr2'))).toBe(false);

    const run = db.prepare('SELECT stage, finished_at, summary_json FROM runs WHERE id = ?').get(s.runId) as { stage: string; finished_at: string; summary_json: string };
    expect(run).toMatchObject({ stage: 'discover', finished_at: '2026-12-02T08:30:00.000Z' });
    expect(JSON.parse(run.summary_json).newJobIds).toEqual(s.newJobIds);
  });

  it('counts a second sighting of the same job as seen, not new', async () => {
    const db = openDb(':memory:');
    const config = testConfig();
    await discover({ config, db, http: fakeHttp([]), now, includeGoogle: false, onlyEmployers: ['acme'] });
    const again = await discover({ config, db, http: fakeHttp([]), now, includeGoogle: false, onlyEmployers: ['ACME'] });
    expect(again.bySource['Acme (greenhouse)']).toMatchObject({ new: 0, seen: 2 });
    expect(again.newJobIds).toEqual([]);
    expect(Object.keys(again.bySource)).toEqual(['Acme (greenhouse)']); // --employer filter
  });

  it('skips Google Jobs without an API key, and never spends past the monthly budget', async () => {
    const db = openDb(':memory:');
    const config = testConfig();
    const noKey = await discover({ config, db, http: fakeHttp([]), now, includeBoards: false });
    expect(noKey.skipped).toContainEqual({ name: 'Google Jobs', reason: expect.stringMatching(/SERPAPI_KEY/) });

    const calls: string[] = [];
    const withKey = await discover({ config, db, http: fakeHttp(calls), now, includeBoards: false, serpApiKey: 'secret' });
    expect(withKey.googleSearches).toBeGreaterThan(0);
    // Both searches (DFW + remote) return the same two results. The never-apply company is dropped; the
    // other job is stored once, with its company apply page, and its second sighting is not new.
    expect(withKey.bySource['Google Jobs']).toMatchObject({ fetched: 4, titleMatched: 2, new: 1 });
    const job = db.prepare('SELECT company, apply_url FROM jobs').get() as { company: string; apply_url: string };
    expect(job).toEqual({ company: 'Gamma Bank', apply_url: 'https://boards.greenhouse.io/gamma/jobs/9' });

    config.targets.google_jobs.monthly_search_budget = withKey.googleSearches;
    calls.length = 0;
    const over = await discover({ config, db, http: fakeHttp(calls), now, includeBoards: false, serpApiKey: 'secret' });
    expect(over.skipped).toContainEqual({ name: 'Google Jobs', reason: expect.stringMatching(/budget used/) });
    expect(calls).toEqual([]);
  });
});

describe('shared SerpApi budget', () => {
  it('stops one person’s Google searches when everyone together has used the free plan', async () => {
    const db = openDb(':memory:');
    db.prepare(`INSERT INTO runs (profile_id, stage, started_at, finished_at, summary_json) VALUES ('someone-else', 'discover', ?, ?, ?)`).run(
      '2026-12-01T08:30:00.000Z',
      '2026-12-01T08:40:00.000Z',
      JSON.stringify({ googleSearches: 240 }),
    );
    const calls: string[] = [];
    const s = await discover({ config: testConfig(), db, http: fakeHttp(calls), now, includeBoards: false, serpApiKey: 'secret' });
    expect(s.skipped).toContainEqual({ name: 'Google Jobs', reason: expect.stringMatching(/shared SerpApi budget used by all profiles \(240\/240\)/) });
    expect(calls).toEqual([]);
  });
});

describe('SmartRecruiters', () => {
  it('searches each term once, dedupes postings, and fetches details only for QA titles', async () => {
    const calls: string[] = [];
    const jobs = await fetchSmartRecruiters(
      { name: 'Beta', ats: 'smartrecruiters', board: 'beta' },
      { http: fakeHttp(calls), searchTerms: ['QA', 'Test'], titleLooksRelevant: (t) => /test|qa/i.test(t) },
    );
    expect(calls.filter((u) => u.includes('/postings?'))).toHaveLength(2);
    expect(calls.filter((u) => u.endsWith('/sr1'))).toHaveLength(1); // seen under both terms, fetched once
    expect(jobs).toEqual([
      expect.objectContaining({
        source: 'smartrecruiters',
        sourceJobId: 'sr1',
        locations: ['Irving, TX, US', 'Remote (US)'],
        descriptionText: expect.stringContaining('3+ years of test automation'),
        listingUrl: 'https://jobs.smartrecruiters.com/beta/sr1',
        applyUrl: 'https://jobs.smartrecruiters.com/beta/sr1',
        postedAt: '2026-11-20T00:00:00Z',
      }),
    ]);
  });

  it('marks a job closed when it disappears from its company board, and reopens it if it comes back', async () => {
    const db = openDb(':memory:');
    const config = testConfig();
    const board = (jobs: typeof greenhouse.jobs) =>
      new PoliteHttp({
        userAgent: 'test',
        minIntervalMs: 0,
        retries: 0,
        sleep: async () => {},
        fetchImpl: (async () => json({ jobs })) as unknown as typeof fetch,
      });
    const status = () =>
      (db.prepare(`SELECT j.title, j.status, j.status_reason FROM jobs j ORDER BY j.id`).all() as Array<{ title: string; status: string; status_reason: string | null }>).map((r) => [r.title, r.status]);
    const run = (jobs: typeof greenhouse.jobs) => discover({ config, db, http: board(jobs), now, includeGoogle: false, onlyEmployers: ['acme'] });

    await run(greenhouse.jobs);
    expect(status()).toEqual([['QA Engineer', 'discovered'], ['QA Engineer II', 'filtered']]);
    await run(greenhouse.jobs.filter((j) => j.id !== 1)); // taken down
    expect(status()).toEqual([['QA Engineer', 'closed'], ['QA Engineer II', 'filtered']]);
    expect((db.prepare('SELECT status_reason FROM jobs WHERE title = ?').get('QA Engineer') as { status_reason: string }).status_reason).toMatch(/No longer on the company board/);
    await run([]); // an empty answer is more likely a glitch: closes nothing, reopens nothing
    expect(status()[0]).toEqual(['QA Engineer', 'closed']);
    await run(greenhouse.jobs); // back again
    expect(status()[0]).toEqual(['QA Engineer', 'discovered']);
  });

  it('keeps a reposted job open, restores an approval, and ignores stale listings from other sources', async () => {
    const db = openDb(':memory:');
    const config = testConfig();
    const http = (jobs: typeof greenhouse.jobs, extra: Record<string, unknown> = {}) =>
      new PoliteHttp({
        userAgent: 'test',
        minIntervalMs: 0,
        retries: 0,
        sleep: async () => {},
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input);
          for (const [part, body] of Object.entries(extra)) if (url.includes(part)) return json(body);
          return url.includes('greenhouse') ? json({ jobs }) : json({}, 404);
        }) as unknown as typeof fetch,
      });
    const board = (jobs: typeof greenhouse.jobs) => discover({ config, db, http: http(jobs), now, includeGoogle: false, onlyEmployers: ['acme'] });
    const qa = () => db.prepare(`SELECT id, status FROM jobs WHERE title = 'QA Engineer'`).get() as { id: number; status: string };
    const plano = greenhouse.jobs[0]!;

    await board([plano]);
    // Reposted under a new id: the old id is gone but the job is still on the board.
    await board([{ ...plano, id: 99 }]);
    expect(qa().status).toBe('discovered');

    // The person approves it; it drops off the board; then a stale Google listing of it shows up.
    db.prepare(`UPDATE jobs SET status = 'approved' WHERE id = ?`).run(qa().id);
    await board([greenhouse.jobs[1]!]);
    expect(qa().status).toBe('closed');
    const stale = { jobs_results: [{ title: 'QA Engineer', company_name: 'Acme', location: 'Plano, TX', description: 'x', job_id: 'g-acme', apply_options: [] }] };
    await discover({ config, db, http: http([], { serpapi: stale }), now, serpApiKey: 'k', includeBoards: false });
    await discover({ config, db, http: http([], { serpapi: stale }), now, serpApiKey: 'k', includeBoards: false });
    expect(qa().status).toBe('closed'); // Google can't reopen what the company board took down
    await board([{ ...plano, id: 99 }]); // back on the board
    expect(qa().status).toBe('approved'); // with the person's approval
  });

  it('closes a job first stored under another spelling of the company name', async () => {
    const db = openDb(':memory:');
    const config = testConfig();
    const serp = { jobs_results: [{ title: 'QA Engineer', company_name: 'Acme, Inc.', location: 'Plano, TX', description: 'Playwright', job_id: 'g1', apply_options: [] }] };
    const http = (body: unknown) =>
      new PoliteHttp({ userAgent: 'test', minIntervalMs: 0, retries: 0, sleep: async () => {}, fetchImpl: (async () => json(body)) as unknown as typeof fetch });
    await discover({ config, db, http: http(serp), now, serpApiKey: 'k', includeBoards: false });
    await discover({ config, db, http: http(greenhouse), now, includeGoogle: false, onlyEmployers: ['acme'] }); // merged into the Google job
    await discover({ config, db, http: http({ jobs: [greenhouse.jobs[1]] }), now, includeGoogle: false, onlyEmployers: ['acme'] });
    expect(db.prepare(`SELECT company, status FROM jobs WHERE title = 'QA Engineer'`).get()).toEqual({ company: 'Acme, Inc.', status: 'closed' });
  });
});
