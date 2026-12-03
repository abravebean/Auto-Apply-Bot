import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { openAssisted, recordAssisted, waitForConfirmation } from '../../src/apply/assist.ts';
import { fillPage } from '../../src/apply/engine.ts';
import { launchBrowser } from '../../src/browser.ts';
import { loadConfig, type BotConfig } from '../../src/config/load.ts';
import { listApplications } from '../../src/db/applications.ts';
import { openDb } from '../../src/db/db.ts';
import { upsertJob } from '../../src/db/jobs.ts';
import { normalizeJob } from '../../src/discovery/run.ts';

// Assist mode: the bot fills, the person handles CAPTCHAs/sign-ins and clicks submit.
const config: BotConfig = structuredClone(loadConfig('example'));
(config.answers as Record<string, unknown>)['consent'] = { data_processing: true };
const form = (name: string) => pathToFileURL(resolve('tests/fixtures/forms', name)).href;

describe('assist mode', () => {
  let browser: Browser;
  let dir: string;
  let resumePath: string;
  beforeAll(async () => {
    browser = await launchBrowser();
    dir = mkdtempSync(join(tmpdir(), 'assist-'));
    resumePath = join(dir, 'resume.pdf');
    writeFileSync(resumePath, '%PDF-1.4\n');
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
  });

  const ctx = () => ({ config, resumePath, source: 'greenhouse' as const, jobTitle: 'QA Engineer' });
  const submitted = (page: Page) => page.evaluate(() => document.body.dataset['submitted'] === 'true');

  it('fills a form that has a CAPTCHA, leaving only the CAPTCHA and submit to the person', async () => {
    const page = await browser.newPage();
    const r = await openAssisted(page, { url: form('captcha.html'), ctx: ctx(), outDir: dir });
    expect(r.wall).toMatch(/captcha/i);
    expect(r.answers.map((a) => a.key)).toEqual(['first_name', 'email']);
    expect(await page.inputValue('input[name="first"]')).toBe('Jordan');
    expect(await submitted(page)).toBe(false); // never clicks submit
    await page.close();
  }, 60_000);

  it('does not type into a sign-in wall; fills once the person has signed in', async () => {
    const page = await browser.newPage();
    const r = await openAssisted(page, { url: form('workday.html'), ctx: ctx(), outDir: dir });
    expect(r.wall).toMatch(/sign.?in|account/i);
    expect(r.answers).toEqual([]);
    expect(await page.inputValue('input[name="password"]')).toBe('');
    // The person signs in and lands on the form; "fill again" fills the current page.
    await page.goto(form('greenhouse.html'));
    const again = await fillPage(page, ctx());
    expect(again.unanswered).toEqual([]);
    expect(await page.inputValue('#first_name')).toBe('Jordan');
    await page.close();
  }, 60_000);

  it('notices the confirmation page after the person clicks submit', async () => {
    const page = await browser.newPage();
    await openAssisted(page, { url: form('greenhouse.html'), ctx: ctx(), outDir: dir });
    const watcher = waitForConfirmation(page, { timeoutMs: 10_000 });
    await page.click('#submit_app'); // the person clicks submit
    expect(await watcher).toMatch(/thank you for applying/i);
    await page.close();
  }, 60_000);

  it('returns null if no confirmation appears in time', async () => {
    const page = await browser.newPage();
    await openAssisted(page, { url: form('greenhouse.html'), ctx: ctx(), outDir: dir });
    expect(await waitForConfirmation(page, { timeoutMs: 1500 })).toBeNull();
    await page.close();
  }, 60_000);

  it('records an assisted application as submitted by the person, once', () => {
    const db = openDb(':memory:');
    upsertJob(
      db,
      'example',
      normalizeJob(
        {
          source: 'greenhouse',
          sourceJobId: '1',
          company: 'Acme',
          title: 'QA Engineer',
          locations: ['Plano, TX'],
          descriptionText: 'Playwright',
          listingUrl: 'https://acme.example/1',
          applyUrl: 'https://acme.example/1',
          ats: 'greenhouse',
          postedAt: null,
        },
        config,
      ),
      '2026-11-30T10:00:00.000Z',
    );
    recordAssisted(db, config, { jobId: 1, resumePath, answers: [], confirmation: 'Thank you for applying!', screenshot: null });
    const [a] = listApplications(db, 'example');
    expect(a).toMatchObject({ method: 'manual', status: 'applied', notes: expect.stringMatching(/assisted.*thank you for applying/i) });
    expect(() => recordAssisted(db, config, { jobId: 1, resumePath, answers: [], confirmation: null, screenshot: null })).toThrow(/already applied/i);
  });

  it('leaves a page with only a newsletter box untouched', async () => {
    const page = await browser.newPage();
    const r = await openAssisted(page, { url: form('newsletter-only.html'), ctx: ctx(), outDir: dir });
    expect(r.answers).toEqual([]);
    expect(r.unanswered[0]?.reason).toMatch(/no application form/);
    expect(await page.inputValue('#nl')).toBe('');
    await page.close();
  }, 60_000);
});
