import { request } from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/load.ts';
import { openDb, type Db } from '../../src/db/db.ts';
import { upsertJob } from '../../src/db/jobs.ts';
import { startDashboard, type Dashboard } from '../../src/dashboard/server.ts';
import { normalizeJob } from '../../src/discovery/run.ts';
import { rankPending } from '../../src/ranking/run.ts';

const config = loadConfig('example');

describe('dashboard API', () => {
  let db: Db;
  let dash: Dashboard;
  let base: string;
  let exportDir: string;

  beforeAll(async () => {
    db = openDb(':memory:');
    for (const [id, co, loc] of [
      ['1', 'Acme', 'Plano, TX'],
      ['2', 'Globex', 'Remote - US'],
    ] as const) {
      upsertJob(
        db,
        'example',
        normalizeJob(
          {
            source: 'greenhouse',
            sourceJobId: id,
            company: co,
            title: 'QA Engineer',
            locations: [loc],
            descriptionText: 'Requirements\n- Playwright, TypeScript, SQL, Jira\nPayments software for banks.',
            listingUrl: `https://${co}.example/${id}`,
            applyUrl: `https://job-boards.greenhouse.io/${co}/jobs/${id}`,
            ats: 'greenhouse',
            postedAt: null,
          },
          config,
        ),
        '2026-11-28T10:00:00.000Z',
      );
    }
    rankPending(db, config);
    exportDir = mkdtempSync(join(tmpdir(), 'dash-'));
    dash = await startDashboard({ db, config, port: 0, exportDir, resumesDir: join(exportDir, 'resumes') });
    base = `http://127.0.0.1:${(dash.server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await dash?.close();
  });

  const post = (path: string, body: unknown, headers: Record<string, string> = { Origin: base }) =>
    fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

  it('serves the app shell and its assets', async () => {
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/html/);
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect((await fetch(`${base}/app.js`)).status).toBe(200);
  });

  it('returns a summary with counts and the goal countdown', async () => {
    const s = await (await fetch(`${base}/api/summary`)).json();
    expect(s.counts.found).toBe(2);
    expect(s.goal).toHaveProperty('daysLeft');
    expect(s.profileName).toBe('Jordan Example');
  });

  it('lists approved jobs the bot cannot send, with the reason', async () => {
    const [a, b] = (db.prepare('SELECT id FROM jobs ORDER BY id').all() as Array<{ id: number }>).map((r) => r.id);
    db.prepare(`UPDATE jobs SET status = 'approved', apply_url = NULL WHERE id = ?`).run(a!);
    db.prepare(`UPDATE jobs SET status = 'approved', apply_url = 'https://globex.wd5.myworkdayjobs.com/External/job/QA_R2' WHERE id = ?`).run(b!);
    try {
      const jobs = await (await fetch(`${base}/api/jobs`)).json();
      const by = new Map(jobs.map((j: { id: number; youApply: string | null }) => [j.id, j.youApply]));
      expect(by.get(a)).toMatch(/Only job-board links/);
      expect(by.get(b)).toMatch(/Workday needs a candidate account/);
      expect((await (await fetch(`${base}/api/summary`)).json()).counts.youApply).toBe(2);
      expect((await (await fetch(`${base}/api/jobs/${a}`)).json()).youApply).toMatch(/Only job-board links/);
    } finally {
      db.prepare(`UPDATE jobs SET status = 'ranked', apply_url = 'https://job-boards.greenhouse.io/x/jobs/' || id WHERE id IN (?, ?)`).run(a!, b!);
    }
    expect((await (await fetch(`${base}/api/summary`)).json()).counts.youApply).toBe(0);
  });

  it('returns activity (runs, attempts, events) and flags demo mode only when asked', async () => {
    const a = await (await fetch(`${base}/api/activity`)).json();
    expect(a).toEqual({ runs: [], sources: [], discoveries: [], attempts: [], events: [] });
    const s = await (await fetch(`${base}/api/summary`)).json();
    expect(s).toMatchObject({ demo: false, lastRun: null });
  });

  it('lists ranked jobs with scores and returns one job in detail', async () => {
    const jobs = await (await fetch(`${base}/api/jobs`)).json();
    expect(jobs).toHaveLength(2);
    expect(jobs[0]).toHaveProperty('score');
    const detail = await (await fetch(`${base}/api/jobs/${jobs[0].id}`)).json();
    expect(detail.reasons.length).toBeGreaterThan(0);
    expect(detail.breakdown).toHaveProperty('skills');
    expect((await fetch(`${base}/api/jobs/9999`)).status).toBe(404);
  });

  it('approves a job and logs a manual application, updating the Excel file', async () => {
    expect((await post('/api/jobs/1/review', { action: 'approve' })).status).toBe(200);
    const applied = await post('/api/jobs/1/applied', { notes: 'Applied on company site' });
    expect(applied.status).toBe(200);
    expect((await post('/api/jobs/1/applied', {})).status).toBe(409); // never twice
    expect((await post('/api/applications/1/status', { status: 'interview' })).status).toBe(200);
    const apps = await (await fetch(`${base}/api/applications`)).json();
    expect(apps[0]).toMatchObject({ jobId: 1, status: 'interview', method: 'manual' });
    const xlsx = await fetch(`${base}/api/export.xlsx`);
    expect(xlsx.status).toBe(200);
    expect(xlsx.headers.get('content-disposition')).toMatch(/attachment; filename=".*applications\.xlsx"/);
  });

  it('rejects writes from other websites (missing or foreign Origin)', async () => {
    expect((await post('/api/jobs/2/review', { action: 'skip' }, {})).status).toBe(403);
    expect((await post('/api/jobs/2/review', { action: 'skip' }, { Origin: 'https://evil.example' })).status).toBe(403);
  });

  it('rejects requests whose Host is not localhost (DNS rebinding)', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const u = new URL(`${base}/api/summary`);
      const req = request({ host: u.hostname, port: u.port, path: u.pathname, headers: { Host: 'evil.example' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(403);
  });

  it('serves the latest form screenshot, but only from inside the screenshots folder', async () => {
    const shotsDir = join(exportDir, 'applications', 'example', '2');
    mkdirSync(shotsDir, { recursive: true });
    const inside = join(shotsDir, 'real-blocked-1.png');
    writeFileSync(inside, Buffer.from('89504e470d0a1a0a', 'hex'));
    const outside = join(exportDir, 'elsewhere.png');
    writeFileSync(outside, 'not for you');
    const attempt = db.prepare(
      `INSERT INTO apply_attempts (job_id, profile_id, mode, outcome, reason, url, answers_json, unanswered_json, screenshot_path, at)
       VALUES (2, 'example', 'real', 'blocked', 'CAPTCHA', 'https://x.example', '[]', '[]', ?, ?)`,
    );
    attempt.run(inside, '2026-12-01T09:00:00.000Z');
    const ok = await fetch(`${base}/api/jobs/2/screenshot`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('image/png');
    const detail = await (await fetch(`${base}/api/jobs/2`)).json();
    expect(detail.lastAttempt).toMatchObject({ outcome: 'blocked', hasScreenshot: true });
    attempt.run(outside, '2026-12-02T09:00:00.000Z'); // a tampered path in the DB
    expect((await fetch(`${base}/api/jobs/2/screenshot`)).status).toBe(404);
  });

  it('validates input and does not serve files outside the app', async () => {
    expect((await post('/api/jobs/2/review', { action: 'delete-everything' })).status).toBe(400);
    expect((await post('/api/applications/1/status', { status: 'hired' })).status).toBe(400);
    expect((await fetch(`${base}/../package.json`)).status).toBe(404);
    expect((await fetch(`${base}/api/jobs/2/resume`)).status).toBe(404); // no resume built
  });
});
