import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { launchBrowser } from '../../src/browser.ts';
import { loadConfig } from '../../src/config/load.ts';
import { openDb } from '../../src/db/db.ts';
import { upsertJob } from '../../src/db/jobs.ts';
import { normalizeJob } from '../../src/discovery/run.ts';
import { formatSummary, googleDueToday, listPipelineRuns, runPipeline } from '../../src/pipeline/run.ts';

const config = loadConfig('example');
const form = (name: string) => pathToFileURL(resolve('tests/fixtures/forms', name)).href;

describe('googleDueToday', () => {
  const now = new Date('2026-12-10T08:00:00Z');
  it('runs Google Jobs every N days, based on the last run that used it', () => {
    expect(googleDueToday([], now, 2)).toBe(true);
    expect(googleDueToday([{ started_at: '2026-12-09T08:00:00Z', googleSearches: 14 }], now, 2)).toBe(false);
    expect(googleDueToday([{ started_at: '2026-12-08T07:00:00Z', googleSearches: 14 }], now, 2)).toBe(true);
    expect(googleDueToday([{ started_at: '2026-12-09T08:00:00Z', googleSearches: 0 }], now, 2)).toBe(true); // a run that skipped Google doesn't count
  });
});

describe('runPipeline (dry run, discovery stubbed with local forms)', () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await launchBrowser();
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
  });

  it('discovers → ranks → tailors → dry-run applies, and summarizes in one line', async () => {
    const db = openDb(':memory:');
    const dir = mkdtempSync(join(tmpdir(), 'pipe-'));
    const fakeDiscover = async () => {
      const add = (id: string, file: string, description: string, title = 'QA Engineer') =>
        upsertJob(
          db,
          'example',
          normalizeJob(
            {
              source: 'greenhouse',
              sourceJobId: id,
              company: `Co${id}`,
              title,
              locations: ['Plano, TX'],
              descriptionText: description,
              listingUrl: form(file),
              applyUrl: form(file),
              ats: 'greenhouse',
              postedAt: null,
            },
            config,
          ),
          '2026-12-10T08:00:00.000Z',
        );
      add('1', 'greenhouse.html', 'Requirements\n- 2+ years of experience\n- Playwright, TypeScript, SQL, Jira, CI/CD with GitHub Actions\nPayments for banks.');
      add('2', 'unknown-question.html', 'Requirements\n- Playwright, SQL, Jira\n- 2+ years of experience\nLending software.');
      add('3', 'greenhouse.html', 'Requirements\n- 8+ years with C#, .NET, Appium', 'Principal SDET');
      return { newJobs: 3 };
    };
    const s = await runPipeline(db, config, {
      browser,
      dryRun: true,
      discover: fakeDiscover,
      outDir: dir,
      resumesDir: join(dir, 'resumes'),
      exportPath: join(dir, 'apps.xlsx'),
      sleep: async () => {},
    });
    expect(s.newJobs).toBe(3);
    expect(s.ranked.auto + s.ranked.review + s.ranked.skip).toBe(3);
    expect(s.resumesBuilt).toBeGreaterThanOrEqual(1);
    expect(s.attempts.ready).toBeGreaterThanOrEqual(1); // job 1: complete form
    expect(s.applied).toBe(0); // dry run
    expect(formatSummary(s)).toMatch(/^\d+ found, \d+ applied, \d+ waiting on you/);
    // The run is recorded for the dashboard's activity page.
    const [run] = listPipelineRuns(db, 'example');
    expect(run).toMatchObject({ finishedAt: expect.any(String), summary: { newJobs: 3, dryRun: true } });
  }, 180_000);
});
