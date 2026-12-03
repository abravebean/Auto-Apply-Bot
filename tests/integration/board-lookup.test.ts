import { describe, expect, it } from 'vitest';
import { loadConfig, type BotConfig } from '../../src/config/load.ts';
import { openDb, type Db } from '../../src/db/db.ts';
import { upsertJob } from '../../src/db/jobs.ts';
import { boardSlugs } from '../../src/discovery/board-lookup.ts';
import { PoliteHttp } from '../../src/discovery/http.ts';
import { discover, normalizeJob } from '../../src/discovery/run.ts';
import { rankPending } from '../../src/ranking/run.ts';

// Job-board-only jobs get their company apply page from the company's own public board (fake data).

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const STRONG = 'Requirements\n- 2+ years of experience\n- Playwright, TypeScript, SQL, Jira, CI/CD with GitHub Actions\nPayments software for banks.';
const keeperBoard = {
  jobs: [
    { id: 71, title: 'QA Engineer', absolute_url: 'https://keeper.example/jobs/71', location: { name: 'Dallas, Texas, United States' }, content: STRONG },
    { id: 72, title: 'QA Engineer II', absolute_url: 'https://keeper.example/jobs/72', location: { name: 'Dallas, TX' }, content: 'Selenium' },
  ],
};

function fakeHttp(calls: string[], routes: Record<string, () => Response>) {
  return new PoliteHttp({
    userAgent: 'test',
    minIntervalMs: 0,
    retries: 0,
    sleep: async () => {},
    fetchImpl: (async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      for (const [part, res] of Object.entries(routes)) if (url.includes(part)) return res();
      return json({ error: 'not found' }, 404);
    }) as typeof fetch,
  });
}

function config(): BotConfig {
  const c: BotConfig = structuredClone(loadConfig('example'));
  c.targets.employers = [];
  c.targets.board_search_terms = ['QA'];
  return c;
}

/** A Google Jobs result that only had an Indeed link. */
function jobBoardOnly(db: Db, c: BotConfig, company: string, title = 'QA Engineer') {
  upsertJob(
    db,
    'example',
    normalizeJob(
      {
        source: 'google_jobs',
        sourceJobId: `g-${company}-${title}`,
        company,
        title,
        locations: ['Dallas, TX'],
        descriptionText: 'Requirements\n- Playwright, TypeScript, SQL, Jira',
        listingUrl: 'https://www.google.com/search?q=job',
        applyUrl: null,
        applyLinks: ['https://www.indeed.com/viewjob?jk=1'],
        ats: 'unknown',
        postedAt: null,
      },
      c,
    ),
    '2026-12-01T08:30:00.000Z',
  );
}

const now = () => new Date('2026-12-02T08:30:00.000Z');
const job = (db: Db, company: string) =>
  db.prepare('SELECT id, source, apply_url, ats, status FROM jobs WHERE company = ? ORDER BY id').all(company) as Array<{ id: number; source: string; apply_url: string | null; ats: string; status: string }>;

describe('company board lookup', () => {
  it('finds the posting on the company’s Greenhouse board and gives the job its company apply page', async () => {
    const db = openDb(':memory:');
    const c = config();
    jobBoardOnly(db, c, 'Keeper Security, Inc.');
    rankPending(db, c);
    const calls: string[] = [];
    const routes = {
      'boards-api.greenhouse.io/v1/boards/keepersecurity/jobs': () => json(keeperBoard),
      'boards-api.greenhouse.io/v1/boards/keepersecurity': () => json({ name: 'Keeper Security' }),
    };
    await discover({ config: c, db, http: fakeHttp(calls, routes), now, includeGoogle: false });

    const [k, ...rest] = job(db, 'Keeper Security, Inc.');
    expect(rest).toEqual([]); // "QA Engineer II" is on the board too, but nobody was waiting for it
    expect(k).toMatchObject({ source: 'greenhouse', apply_url: 'https://job-boards.greenhouse.io/keepersecurity/jobs/71', status: 'discovered' });
    // Re-ranked now that it has a company page, so it can be auto-applied.
    expect(db.prepare('SELECT COUNT(*) AS n FROM rankings WHERE job_id = ?').get(k!.id)).toEqual({ n: 0 });
    expect(rankPending(db, c).byDecision.auto).toBe(1);

    // The board is remembered: no new probe next time.
    jobBoardOnly(db, c, 'Keeper Security, Inc.', 'Software Test Engineer');
    const again: string[] = [];
    await discover({ config: c, db, http: fakeHttp(again, routes), now, includeGoogle: false });
    expect(again.filter((u) => u.endsWith('/boards/keepersecurity'))).toEqual([]);
    expect(again.some((u) => u.includes('/boards/keepersecurity/jobs'))).toBe(true);
  });

  it('ignores a board whose name is a different company, and remembers the miss for a month', async () => {
    const db = openDb(':memory:');
    const c = config();
    jobBoardOnly(db, c, 'Keeper Security');
    const routes = { 'boards-api.greenhouse.io/v1/boards/keepersecurity': () => json({ name: 'Keeper Foods' }) };
    await discover({ config: c, db, http: fakeHttp([], routes), now, includeGoogle: false });
    expect(job(db, 'Keeper Security')[0]).toMatchObject({ source: 'google_jobs', apply_url: null, status: 'unresolved' });
    expect(db.prepare('SELECT board FROM company_boards').all()).toEqual([{ board: null }]);

    const calls: string[] = [];
    await discover({ config: c, db, http: fakeHttp(calls, routes), now, includeGoogle: false });
    expect(calls).toEqual([]); // nothing probed again within the month
  });

  it('does not remember anything when a board API is failing, so it tries again next run', async () => {
    const db = openDb(':memory:');
    const c = config();
    jobBoardOnly(db, c, 'Keeper Security');
    await discover({ config: c, db, http: fakeHttp([], { 'boards-api.greenhouse.io': () => json({}, 503) }), now, includeGoogle: false });
    expect(db.prepare('SELECT COUNT(*) AS n FROM company_boards').get()).toEqual({ n: 0 });
  });

  it('only takes the very same job (title and location), and never trusts Lever or Ashby slugs', async () => {
    const db = openDb(':memory:');
    const c = config();
    jobBoardOnly(db, c, 'Keeper Security');
    const remoteOnly = { jobs: [{ ...keeperBoard.jobs[0]!, location: { name: 'Remote - US' } }] };
    const calls: string[] = [];
    await discover({
      config: c,
      db,
      http: fakeHttp(calls, {
        'boards-api.greenhouse.io/v1/boards/keepersecurity/jobs': () => json(remoteOnly),
        'boards-api.greenhouse.io/v1/boards/keepersecurity': () => json({ name: 'Keeper Security' }),
      }),
      now,
      includeGoogle: false,
    });
    // Same title in another place is another job: no copy is added, and the Dallas job keeps waiting.
    expect(job(db, 'Keeper Security')).toEqual([expect.objectContaining({ source: 'google_jobs', apply_url: null })]);
    expect(calls.some((u) => u.includes('lever.co') || u.includes('ashbyhq.com'))).toBe(false);
  });

  it('probes at most the configured number of companies per run', async () => {
    const db = openDb(':memory:');
    const c = config();
    for (const co of ['Alpha Widgets', 'Bravo Widgets', 'Charlie Widgets']) jobBoardOnly(db, c, co);
    await discover({ config: c, db, http: fakeHttp([], {}), now, includeGoogle: false, boardLookups: 2 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM company_boards').get()).toEqual({ n: 2 });
  });

  it('builds board names from the company name', () => {
    expect(boardSlugs('Keeper Security, Inc.')).toEqual(['keepersecurity', 'keeper-security']);
    expect(boardSlugs('Ziosk')).toEqual(['ziosk']);
    expect(boardSlugs('AT&T')).toEqual([]); // too short to look up by name
  });
});
