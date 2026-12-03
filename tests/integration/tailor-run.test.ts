import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { launchBrowser } from '../../src/browser.ts';
import { loadConfig, type BotConfig } from '../../src/config/load.ts';
import { openDb, type Db } from '../../src/db/db.ts';
import { upsertJob } from '../../src/db/jobs.ts';
import { normalizeJob } from '../../src/discovery/run.ts';
import { rankPending } from '../../src/ranking/run.ts';
import { tailorJobs } from '../../src/tailoring/run.ts';

const base = loadConfig('example');

describe('tailorJobs', () => {
  let browser: Browser;
  let db: Db;
  let outDir: string;
  beforeAll(async () => {
    browser = await launchBrowser();
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
  });
  beforeEach(() => {
    db = openDb(':memory:');
    outDir = mkdtempSync(join(tmpdir(), 'resumes-'));
    upsertJob(
      db,
      'example',
      normalizeJob(
        {
          source: 'greenhouse',
          sourceJobId: '1',
          company: 'Acme Payments',
          title: 'QA Engineer',
          locations: ['Plano, TX'],
          descriptionText: 'Requirements\n- Playwright, TypeScript, SQL, Jira\nWe build payments software for banks.',
          listingUrl: 'https://acme.example/1',
          applyUrl: 'https://job-boards.greenhouse.io/acme/jobs/1',
          ats: 'greenhouse',
          postedAt: null,
        },
        base,
      ),
      '2026-11-30T10:00:00.000Z',
    );
    rankPending(db, base);
  });

  it('writes a validated one-page PDF and does not redo it on the next run', async () => {
    const first = await tailorJobs(db, base, { browser, outDir });
    expect(first.results).toHaveLength(1);
    expect(first.results[0]).toMatchObject({ ok: true, pages: 1 });
    expect(existsSync(first.results[0]!.pdfPath!)).toBe(true);
    expect((await tailorJobs(db, base, { browser, outDir })).results).toHaveLength(0);
  }, 60_000);

  it('rebuilds when the master resume changes (no stale PDFs)', async () => {
    await tailorJobs(db, base, { browser, outDir });
    const edited: BotConfig = structuredClone(base);
    edited.master.experience[0]!.bullets[0]!.text += ' daily';
    const again = await tailorJobs(db, edited, { browser, outDir });
    expect(again.results).toHaveLength(1);
    expect(JSON.stringify(again.results[0])).not.toContain('"text":"Automated 40 regression checks with Playwright and TypeScript, running them on every pull request"');
  }, 60_000);

  it('rebuilds when resume rules change, and deletes the old PDF if it now fails', async () => {
    const first = await tailorJobs(db, base, { browser, outDir });
    const stricter: BotConfig = structuredClone(base);
    stricter.rules.resume_rules.forbidden_terms.push('Playwright');
    await expect(tailorJobs(db, stricter, { browser, outDir })).rejects.toThrow(/master-resume.yaml breaks your resume rules/);
    // The master itself now fails, so nothing is rebuilt; the stale PDF must not stay marked ok.
    const row = db.prepare('SELECT ok, pdf_path FROM tailored_resumes').get() as { ok: number; pdf_path: string | null };
    expect(row).toEqual({ ok: 0, pdf_path: null });
    expect(existsSync(first.results[0]!.pdfPath!)).toBe(false);
  }, 60_000);

  it('rejects invalid job ids and reports ids that have no ranking', async () => {
    const r = await tailorJobs(db, base, { browser, outDir, jobIds: [1, 999] });
    expect(r.notRanked).toEqual([999]);
    await expect(tailorJobs(db, base, { browser, outDir, jobIds: [Number.NaN] })).rejects.toThrow(/invalid job id/i);
  }, 60_000);
});
