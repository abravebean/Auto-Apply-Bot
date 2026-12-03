import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ExcelJS from 'exceljs';
import { beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/load.ts';
import {
  applicationStats,
  listApplications,
  recordApplication,
  setApplicationStatus,
  setReviewAction,
} from '../../src/db/applications.ts';
import { openDb, type Db } from '../../src/db/db.ts';
import { listJobs, upsertJob } from '../../src/db/jobs.ts';
import { normalizeJob } from '../../src/discovery/run.ts';
import type { RawJob } from '../../src/discovery/types.ts';
import { writeApplicationsWorkbook } from '../../src/export/excel.ts';
import { rankPending } from '../../src/ranking/run.ts';

const config = loadConfig('example');

function raw(id: string, company: string, source: RawJob['source'] = 'greenhouse'): RawJob {
  return {
    source,
    sourceJobId: id,
    company,
    title: 'QA Engineer',
    locations: ['Plano, TX'],
    descriptionText: 'Requirements\n- Playwright, TypeScript, SQL, Jira\nPayments software for banks.',
    listingUrl: `https://${company.toLowerCase()}.example/jobs/${id}`,
    applyUrl: `https://job-boards.greenhouse.io/${company.toLowerCase()}/jobs/${id}`,
    ats: 'greenhouse',
    postedAt: null,
  };
}

describe('applications', () => {
  let db: Db;
  beforeEach(() => {
    db = openDb(':memory:');
    for (const [id, co, src] of [
      ['1', 'Acme', 'greenhouse'],
      ['2', 'Globex', 'google_jobs'],
      ['3', 'Initech', 'greenhouse'],
    ] as const) {
      upsertJob(db, 'example', normalizeJob(raw(id, co, src), config), '2026-11-20T10:00:00.000Z');
    }
    rankPending(db, config);
  });

  it('records an application with its resume and keeps a status history', () => {
    recordApplication(db, 'example', { jobId: 1, method: 'manual', resumePath: 'data/resumes/example/1.pdf', at: '2026-11-24T15:00:00.000Z' });
    setApplicationStatus(db, 'example', 1, 'interview', '2026-11-30T15:00:00.000Z', 'Phone screen Tuesday');
    const [a] = listApplications(db, 'example');
    expect(a).toMatchObject({
      jobId: 1,
      company: 'Acme',
      status: 'interview',
      method: 'manual',
      resumePath: 'data/resumes/example/1.pdf',
      appliedAt: '2026-11-24T15:00:00.000Z',
      notes: 'Phone screen Tuesday',
    });
    expect(a!.history.map((h) => h.status)).toEqual(['applied', 'interview']);
  });

  it('refuses to apply to the same job twice', () => {
    recordApplication(db, 'example', { jobId: 1, method: 'manual', at: '2026-11-24T15:00:00.000Z' });
    expect(() => recordApplication(db, 'example', { jobId: 1, method: 'manual', at: '2026-11-25T15:00:00.000Z' })).toThrow(/already applied/i);
  });

  it('rejects unknown statuses and jobs from another profile', () => {
    recordApplication(db, 'example', { jobId: 1, method: 'manual', at: '2026-11-24T15:00:00.000Z' });
    expect(() => setApplicationStatus(db, 'example', 1, 'hired' as never, '2026-11-25T00:00:00.000Z')).toThrow(/status/i);
    expect(() => recordApplication(db, 'someone-else', { jobId: 2, method: 'manual', at: '2026-11-24T15:00:00.000Z' })).toThrow(/not found/i);
  });

  it('approves or skips review-queue jobs', () => {
    setReviewAction(db, 'example', 2, 'approve');
    setReviewAction(db, 'example', 3, 'skip');
    const status = (id: number) => listJobs(db, 'example').find((j) => j.id === id)!.status;
    expect(status(2)).toBe('approved');
    expect(status(3)).toBe('dismissed');
    setReviewAction(db, 'example', 3, 'reset');
    expect(status(3)).toBe('ranked');
  });

  it('computes weekly volume and interview rate by source and score band', () => {
    recordApplication(db, 'example', { jobId: 1, method: 'bot', at: '2026-11-17T15:00:00.000Z' });
    recordApplication(db, 'example', { jobId: 2, method: 'manual', at: '2026-11-24T15:00:00.000Z' });
    recordApplication(db, 'example', { jobId: 3, method: 'bot', at: '2026-11-25T15:00:00.000Z' });
    setApplicationStatus(db, 'example', 1, 'interview', '2026-11-26T00:00:00.000Z');
    setApplicationStatus(db, 'example', 1, 'rejected', '2026-11-28T00:00:00.000Z'); // still counts: it reached interview
    const s = applicationStats(db, 'example', new Date('2026-11-30T12:00:00Z'));
    expect(s.perWeek.map((w) => [w.weekStart, w.count])).toEqual(
      expect.arrayContaining([
        ['2026-11-16', 1],
        ['2026-11-23', 2],
      ]),
    );
    const gh = s.bySource.find((x) => x.key === 'greenhouse')!;
    expect(gh).toMatchObject({ applied: 2, interviews: 1 });
    expect(s.bySource.find((x) => x.key === 'google_jobs')).toMatchObject({ applied: 1, interviews: 0 });
    expect(s.byScoreBand.reduce((n, b) => n + b.applied, 0)).toBe(3);
  });

  it('writes an Excel workbook of applications, with links and a summary', async () => {
    recordApplication(db, 'example', { jobId: 1, method: 'manual', resumePath: 'data/resumes/example/1.pdf', at: '2026-11-24T15:00:00.000Z' });
    setApplicationStatus(db, 'example', 1, 'interview', '2026-11-30T15:00:00.000Z');
    const path = join(mkdtempSync(join(tmpdir(), 'xlsx-')), 'applications.xlsx');
    await writeApplicationsWorkbook(db, config, path);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(path);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Applications', 'Pipeline', 'All jobs']);
    const apps = wb.getWorksheet('Applications')!;
    const header = (apps.getRow(1).values as unknown[]).slice(1);
    expect(header).toEqual(expect.arrayContaining(['Applied', 'Company', 'Job title', 'Status', 'Fit score', 'Apply link', 'Resume']));
    const row = apps.getRow(2);
    const col = (name: string) => row.getCell(header.indexOf(name) + 1).value;
    expect(col('Company')).toBe('Acme');
    expect(col('Status')).toBe('Interview');
    expect((col('Apply link') as { hyperlink: string }).hyperlink).toBe('https://job-boards.greenhouse.io/acme/jobs/1');
    expect(wb.getWorksheet('All jobs')!.rowCount).toBe(4); // header + 3 jobs
  });
});
