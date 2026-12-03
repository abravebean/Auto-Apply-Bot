import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { launchBrowser } from '../../src/browser.ts';
import { loadConfig } from '../../src/config/load.ts';
import { openDb } from '../../src/db/db.ts';
import { upsertJob } from '../../src/db/jobs.ts';
import { startDashboard, type Dashboard } from '../../src/dashboard/server.ts';
import { normalizeJob } from '../../src/discovery/run.ts';
import { rankPending } from '../../src/ranking/run.ts';

// End-to-end: the real dashboard in a real browser, driven like a user would.
const config = loadConfig('example');

describe('dashboard UI', () => {
  let browser: Browser;
  let page: Page;
  let dash: Dashboard;
  const errors: string[] = [];

  beforeAll(async () => {
    const db = openDb(':memory:');
    const job = (id: string, company: string, description: string) =>
      upsertJob(
        db,
        'example',
        normalizeJob(
          {
            source: 'google_jobs',
            sourceJobId: id,
            company,
            title: 'QA Analyst',
            locations: ['Dallas, TX'],
            descriptionText: description,
            listingUrl: `https://${company.toLowerCase()}.com/jobs/${id}`,
            applyUrl: null, // job-board only → goes to the review queue
            ats: 'unknown',
            postedAt: null,
          },
          config,
        ),
        '2026-11-28T10:00:00.000Z',
      );
    job('1', 'Acme', 'Requirements\n- Playwright, TypeScript, SQL, Jira\nPayments software for banks.');
    job('2', 'Globex', 'Requirements\n- Selenium, Java, Jira, SQL\nWe build lending software.');
    rankPending(db, config);
    const dir = mkdtempSync(join(tmpdir(), 'ui-'));
    dash = await startDashboard({ db, config, port: 0, exportDir: dir, resumesDir: join(dir, 'resumes') });
    browser = await launchBrowser();
    page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await dash?.close();
  });

  it('shows the overview with counts and the goal countdown', async () => {
    await page.goto(`${dash.url}/#/overview`);
    await expect.poll(() => page.locator('.stage', { hasText: 'Rank' }).locator('.stage-value').textContent()).toBe('2');
    expect(await page.locator('#goal-card').isVisible()).toBe(true);
    expect(await page.locator('#nav-review').textContent()).toBe('2');
  });

  it('approves one job and skips another from the review queue', async () => {
    await page.goto(`${dash.url}/#/review`);
    await page.locator('.rcard', { hasText: 'Acme' }).getByRole('button', { name: 'Approve' }).click();
    // Acme has only job-board links: approving it must not promise a submission, and it's listed for the person.
    await expect.poll(() => page.locator('.toast').first().textContent()).toContain('only you can apply');
    await page.locator('.rcard', { hasText: 'Globex' }).getByRole('button', { name: 'Skip' }).click();
    await expect.poll(() => page.locator('.rcard').count()).toBe(0);
    expect(await page.locator('.empty strong').textContent()).toBe('Nothing waiting on you');
    expect(await page.locator('#you-apply .ya-row').count()).toBe(1);
    expect(await page.locator('#you-apply').textContent()).toMatch(/Acme[\s\S]*Only job-board links/);
    await page.goto(`${dash.url}/#/overview`);
    await expect.poll(() => page.locator('.todo', { hasText: 'only you can apply to' }).locator('.todo-n').textContent()).toBe('1');
  });

  it('opens a job, explains its score, and logs a manual application', async () => {
    await page.goto(`${dash.url}/#/jobs`);
    await page.locator('tr', { hasText: 'Acme' }).locator('td').first().click(); // the score cell, not the row's own buttons
    const drawer = page.locator('#drawer');
    await expect.poll(() => drawer.isVisible()).toBe(true);
    await expect.poll(() => drawer.locator('.bd').count()).toBe(5);
    await expect.poll(() => drawer.textContent()).toContain('No company application page found');
    await drawer.getByRole('button', { name: 'I applied' }).click();
    await expect.poll(() => drawer.locator('.timeline').textContent()).toContain('Applied');
    await page.keyboard.press('Escape');
    await expect.poll(() => drawer.isVisible()).toBe(false);
  });

  it('moves the application along the pipeline board', async () => {
    await page.goto(`${dash.url}/#/applications`);
    await page.locator('select[data-status-for]').selectOption('interview');
    await expect.poll(() => page.locator('section.col[aria-label="Interview"] .acard').count()).toBe(1);
  });

  it('renders insights and filters the job table without console errors', async () => {
    await page.goto(`${dash.url}/#/insights`);
    await expect.poll(() => page.locator('svg.chart').count()).toBe(1);
    expect(await page.locator('.hbar-value').first().textContent()).toBe('100%'); // 1 of 1 reached interview
    await page.goto(`${dash.url}/#/jobs`);
    await page.fill('#q', 'globex');
    await expect.poll(() => page.locator('tbody tr').count()).toBe(1);
    expect(errors).toEqual([]);
  });
});
