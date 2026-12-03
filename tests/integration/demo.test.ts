import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { launchBrowser } from '../../src/browser.ts';
import { loadConfig } from '../../src/config/load.ts';
import { listApplications } from '../../src/db/applications.ts';
import { openDb, type Db } from '../../src/db/db.ts';
import { activity, startDashboard, type Dashboard } from '../../src/dashboard/server.ts';
import { DEMO_POSTINGS, seedDemo } from '../../src/demo/seed.ts';
import { listRanked } from '../../src/ranking/run.ts';

// The interview demo: fictional data, pushed through the real ranking code.
const config = loadConfig('example');
const now = new Date('2026-12-02T18:00:00.000Z');

describe('demo seed', () => {
  let db: Db;
  beforeAll(async () => {
    db = openDb(':memory:');
    await seedDemo(db, config, { now });
  });

  it('uses only fictional companies on reserved .example domains', () => {
    const urls = db.prepare('SELECT listing_url, apply_url FROM jobs').all() as Array<{ listing_url: string; apply_url: string | null }>;
    for (const u of urls) {
      expect(new URL(u.listing_url).hostname).toMatch(/\.example$/);
      if (u.apply_url) expect(new URL(u.apply_url).hostname).toMatch(/\.example$/);
    }
    expect(urls.filter((u) => !u.apply_url)).toHaveLength(1); // one job-board-only job, for "only you can apply"
    expect(config.profile.display_name).toBe('Jordan Example');
  });

  it('shows every kind of decision, scored by the real ranker', () => {
    const ranked = listRanked(db, 'example');
    expect(ranked).toHaveLength(DEMO_POSTINGS.filter((p) => !/WA|MA/.test(p.location)).length);
    const by = (d: string) => ranked.filter((r) => r.decision === d).length;
    expect(by('auto')).toBeGreaterThanOrEqual(10);
    expect(by('review')).toBeGreaterThanOrEqual(4);
    expect(by('skip')).toBeGreaterThanOrEqual(4);
    // Blockers and the senior flag appear, so the demo can show why a job is held back.
    expect(ranked.some((r) => r.ranking.blockers.some((b) => b.kind === 'clearance'))).toBe(true);
    expect(ranked.some((r) => r.ranking.blockers.some((b) => b.kind === 'degree'))).toBe(true);
    expect(ranked.some((r) => r.senior_flag === 1)).toBe(true);
    // Scores vary like real postings do, not one number repeated.
    expect(new Set(ranked.filter((r) => r.decision === 'auto').map((r) => r.score)).size).toBeGreaterThanOrEqual(4);
  });

  it('only ever "applied" to jobs the rules would allow, each once, never in the future', () => {
    const apps = listApplications(db, 'example');
    expect(apps.length).toBeGreaterThanOrEqual(8);
    expect(new Set(apps.map((a) => a.jobId)).size).toBe(apps.length);
    for (const a of apps) {
      expect(a.decision).toBe('auto');
      expect(new Date(a.appliedAt).getTime()).toBeLessThanOrEqual(now.getTime());
      for (const h of a.history) expect(new Date(h.at).getTime()).toBeLessThanOrEqual(now.getTime());
    }
    expect(apps.some((a) => a.status === 'interview')).toBe(true);
  });

  it('has three weeks of daily run history and recent form attempts', () => {
    const a = activity(db, config);
    expect(a.runs).toHaveLength(21);
    expect(a.runs.every((r) => r.finishedAt && r.summary)).toBe(true);
    expect(a.attempts.map((x) => x.outcome)).toEqual(expect.arrayContaining(['blocked', 'needs_review', 'submitted']));
    expect(a.events.length).toBeGreaterThan(0);
    // Source health: the rate-limited Workday board is listed first, failing for the last two runs.
    expect(a.sources[0]).toMatchObject({ name: 'Kestrel Logistics (workday)', failingRuns: 2, lastFetched: 64 });
    expect(a.sources.filter((s) => s.failingRuns === 0).length).toBeGreaterThanOrEqual(5);
  });
});

describe('demo dashboard in a browser', () => {
  let browser: Browser;
  let page: Page;
  let dash: Dashboard;
  const errors: string[] = [];

  beforeAll(async () => {
    const db = openDb(':memory:');
    await seedDemo(db, config);
    const dir = mkdtempSync(join(tmpdir(), 'demo-ui-'));
    dash = await startDashboard({ db, config, port: 0, exportDir: dir, resumesDir: join(dir, 'resumes'), demo: true });
    browser = await launchBrowser();
    page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
    await dash?.close();
  });

  it('marks the data as a demo and tells the pipeline story on the overview', async () => {
    await page.goto(`${dash.url}/#/overview`);
    await expect.poll(() => page.locator('#demo-banner').isVisible()).toBe(true);
    await expect.poll(() => page.locator('.stage').count()).toBe(5);
    expect(await page.locator('.todo').count()).toBeGreaterThanOrEqual(2); // review queue + a CAPTCHA wall
    expect(await page.locator('.feed li').count()).toBeGreaterThan(0);
  });

  it('shows run history and form attempts on the activity page, reachable by keyboard', async () => {
    await page.goto(`${dash.url}/#/overview`);
    await page.locator('.stage').first().waitFor();
    await page.keyboard.press('5');
    await expect.poll(() => page.locator('#page-title').textContent()).toBe('Activity');
    const card = (title: string) => page.locator('.card', { has: page.locator('h2', { hasText: new RegExp(`^${title}$`) }) });
    await expect.poll(() => card('Runs').locator('tbody tr').count()).toBe(21);
    await expect.poll(() => card('Job sources').locator('tbody tr').count()).toBeGreaterThanOrEqual(6);
    await expect.poll(() => page.locator('table.runs tbody tr', { hasText: 'Rate-limited (HTTP 429)' }).count()).toBe(1);
    await expect.poll(() => page.locator('svg.chart').count()).toBe(1);
    await page.locator('.feed li', { hasText: 'Blocked' }).first().click();
    await expect.poll(() => page.locator('#drawer').isVisible()).toBe(true);
    await page.keyboard.press('Escape');
    expect(errors).toEqual([]);
  });

  it('"/" jumps to the job search', async () => {
    await page.goto(`${dash.url}/#/overview`);
    await page.locator('.stage').first().waitFor();
    await page.keyboard.press('/');
    await page.keyboard.type('Bison'); // typed at once, even before the jobs page has loaded: every keystroke must land
    await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe('q');
    await expect.poll(() => page.locator('#jobs-table tbody tr').count()).toBe(1);
    expect(await page.inputValue('#q')).toBe('Bison');
  });
});
