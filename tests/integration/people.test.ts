import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { launchBrowser } from '../../src/browser.ts';
import { loadConfig } from '../../src/config/load.ts';
import { openDb, type Db } from '../../src/db/db.ts';
import { fileProfiles } from '../../src/dashboard/people.ts';
import { startDashboard, type Dashboard } from '../../src/dashboard/server.ts';
import { seedSecondPerson } from '../../src/demo/second-person.ts';
import { renderPdf, resumeHtml } from '../../src/tailoring/render.ts';
import { fromMaster } from '../../src/tailoring/validator.ts';

// Several people on one dashboard: their own data, their own permission, nothing leaking between them.
const RESUME_TEXT = `Morgan Lee
Austin, TX | morgan.lee@example.com | (555) 010-0199

SUMMARY
Customer success manager with 4 years of onboarding and renewals for B2B software customers.

SKILLS
Tools: Salesforce, Zendesk, Gainsight

EXPERIENCE
Customer Success Manager | Example Cloud Co | Austin, TX | Feb 2023 – Present
• Managed 45 mid-market accounts with 96% gross retention
`;

describe('people', () => {
  let root: string;
  let db: Db;
  let dash: Dashboard;
  let base: string;
  let browser: Browser;
  let page: Page;
  const errors: string[] = [];

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'people-dash-'));
    cpSync('profiles/example', join(root, 'profiles', 'example'), { recursive: true });
    db = openDb(':memory:');
    seedSecondPerson(db, root, new Date('2026-12-02T12:00:00Z'));
    const config = loadConfig('example', root);
    dash = await startDashboard({ db, config, port: 0, exportDir: join(root, 'exports'), resumesDir: join(root, 'resumes'), people: fileProfiles(root, { includeExample: true }) });
    base = dash.url;
    browser = await launchBrowser();
    page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
    await dash?.close();
  });

  const post = (path: string, body: unknown, headers: Record<string, string> = { Origin: base }) =>
    fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const get = async (path: string) => (await fetch(`${base}${path}`)).json();

  it('lists everyone with their permission status, you first', async () => {
    const people = await get('/api/people');
    expect(people.map((p: { id: string }) => p.id)).toEqual(['example', 'riley-chen']);
    expect(people[0]).toMatchObject({ managedBy: null, readiness: { canSubmit: true } });
    expect(people[1]).toMatchObject({ name: 'Riley Chen', managedBy: 'Jordan Example', permission: { grantedBy: 'Riley Chen', how: 'text message' } });
  });

  it('keeps each person’s jobs separate', async () => {
    const mine = await get('/api/jobs');
    const riley = await get('/api/jobs?profile=riley-chen');
    expect(riley.length).toBeGreaterThan(2); // Denver jobs count as local for a Denver person
    expect(riley.every((j: { company: string }) => !mine.some((m: { company: string }) => m.company === j.company))).toBe(true);
    // Another person's job id can't be read or changed through someone else's profile.
    expect((await fetch(`${base}/api/jobs/${riley[0].id}`)).status).toBe(404);
    expect((await post(`/api/jobs/${riley[0].id}/review?profile=example`, { action: 'skip' })).status).toBe(404);
    expect((await fetch(`${base}/api/summary?profile=nobody`)).status).toBe(404);
    expect((await fetch(`${base}/api/summary?profile=..%2Fme`)).status).toBe(404);
  });

  it('reads a resume into a draft, creates the person, and only lets them submit after permission', async () => {
    const draft = await (await post('/api/people/draft', { text: RESUME_TEXT })).json();
    expect(draft).toMatchObject({ name: 'Morgan Lee', email: 'morgan.lee@example.com', suggest: { firstName: 'Morgan', lastName: 'Lee', city: 'Austin', state: 'TX', titles: ['Customer Success Manager'] } });
    expect((await post('/api/people/draft', { pdfBase64: Buffer.from('not a pdf').toString('base64') })).status).toBe(400);

    const body = {
      managedBy: 'Jordan Example',
      contact: { firstName: 'Morgan', lastName: 'Lee', email: 'morgan.lee@example.com', phone: '(555) 010-0199' },
      location: { city: 'Austin', state: 'TX' },
      experienceYears: 4,
      master: draft.master,
      targets: { titles: ['Customer Success Manager'], nearbyCities: [], remoteUs: true, industries: ['saas'] },
      answers: {
        authorizedToWorkInUs: true, requiresSponsorship: false, salaryUsd: null, noticeWeeks: 2, willingToRelocate: false,
        arrangements: ['remote'], over18: true, backgroundCheckOk: true, consentDataProcessing: false,
      },
      authorization: null,
    };
    expect((await post('/api/people', { ...body, contact: { ...body.contact, email: 'nope' } })).status).toBe(400);
    expect((await post('/api/people', body, {})).status).toBe(403); // other websites can't add people
    const created = await (await post('/api/people', body)).json();
    expect(created).toEqual({ id: 'morgan-lee' });
    expect(existsSync(join(root, 'profiles', 'morgan-lee', 'master-resume.yaml'))).toBe(true);
    const summary = await get('/api/summary?profile=morgan-lee');
    expect(summary.person).toMatchObject({ managedBy: 'Jordan Example', readiness: { canSubmit: false } });

    const p = await (await post('/api/people/morgan-lee/authorization', { grantedBy: 'Morgan Lee', how: 'Email' })).json();
    expect(p).toMatchObject({ permission: { grantedBy: 'Morgan Lee', how: 'Email' }, readiness: { canSubmit: true } });
    expect(readFileSync(join(root, 'profiles', 'morgan-lee', 'profile.yaml'), 'utf8')).toMatch(/authorization:\n\s+granted_by: Morgan Lee/);
    expect((await post('/api/people/example/authorization', { grantedBy: 'x', how: 'y' })).status).toBe(400); // your own profile
  });

  it('adds a person from a PDF in the browser, then switches between people', async () => {
    const b = await launchBrowser();
    const morgan = loadConfig('morgan-lee', root);
    const { pdf } = await renderPdf(b, resumeHtml(fromMaster({ ...morgan.master, contact: { ...morgan.master.contact, name: 'Casey Park', email: 'casey@example.com' } })));
    await b.close();
    const file = join(root, 'casey.pdf');
    writeFileSync(file, pdf);

    await page.goto(`${base}/#/people`);
    await page.locator('a.person-add').click();
    await page.setInputFiles('#drop input[type=file]', file);
    await page.getByRole('button', { name: 'Read resume' }).click();
    await expect.poll(() => page.inputValue('input[name=firstName]')).toBe('Casey');
    expect(await page.inputValue('input[name=email]')).toBe('casey@example.com');
    await page.getByRole('button', { name: 'Next' }).click();
    for (const [n, v] of [['authorized', 'yes'], ['sponsorship', 'no'], ['over18', 'yes'], ['background', 'yes'], ['relocate', 'no']]) {
      await page.check(`input[name=${n}][value=${v}]`);
    }
    await page.getByRole('button', { name: 'Next' }).click();
    await page.getByRole('button', { name: /Create Casey's profile/ }).click(); // no permission ticked
    await expect.poll(() => page.textContent('#page-title')).toBe('Hi, Casey');
    await expect.poll(() => page.isVisible('#person-banner')).toBe(true);
    await expect.poll(() => page.inputValue('#person-switch select')).toBe('casey-park');

    await page.selectOption('#person-switch select', 'riley-chen');
    await expect.poll(() => page.textContent('#brand-sub')).toBe('Riley Chen');
    await expect.poll(() => page.isVisible('#person-banner')).toBe(false);
    await page.goto(`${base}/#/jobs`);
    await expect.poll(() => page.locator('#jobs-table tbody tr').count()).toBeGreaterThan(2);
    await expect.poll(() => page.locator('.seg button', { hasText: 'Denver' }).count()).toBe(1); // their metro, not DFW
    expect(errors).toEqual([]);
  }, 90_000);

  it('asks for dates the resume left out, takes a round salary, and resets the Read button after an error', async () => {
    await page.goto(`${base}/#/people/new`);
    await page.locator('details.table-toggle summary').click();
    // A PDF that isn't one: the server says no and the button comes back.
    await page.setInputFiles('#drop input[type=file]', { name: 'x.pdf', mimeType: 'application/pdf', buffer: Buffer.from('nope') });
    await page.getByRole('button', { name: 'Read resume' }).click();
    await expect.poll(() => page.locator('.wiz button[type=submit]').textContent()).toBe('Read resume');
    await page.setInputFiles('#drop input[type=file]', []);
    await page.fill('textarea[name=text]', 'Dana Cruz\nAustin, TX | dana@example.com | (555) 010-0111\n\nSUMMARY\nSupport lead.\n\nEXPERIENCE\nSupport Lead | Example Desk Co\n- Ran a team of 6 agents\n');
    await page.getByRole('button', { name: 'Read resume' }).click();
    await expect.poll(() => page.inputValue('input[name=firstName]')).toBe('Dana');
    expect(await page.inputValue('input[name=start-0]')).toBe('');
    await page.fill('input[name=titles]', 'Support Lead');
    await page.getByRole('button', { name: 'Next' }).click();
    expect(await page.isVisible('form[data-wiz="2"]')).toBe(true); // blocked until dates are entered
    await page.fill('input[name=start-0]', '2022-04');
    await page.fill('input[name=end-0]', 'Present');
    await page.getByRole('button', { name: 'Next' }).click();
    for (const [n, v] of [['authorized', 'yes'], ['sponsorship', 'no'], ['over18', 'yes'], ['background', 'yes'], ['relocate', 'no']]) {
      await page.check(`input[name=${n}][value=${v}]`);
    }
    await page.fill('input[name=salary]', '75000');
    await page.getByRole('button', { name: 'Next' }).click();
    expect(await page.isVisible('form[data-wiz="4"]')).toBe(true); // 75000 is a valid salary
    await page.getByRole('button', { name: /Create Dana's profile/ }).click();
    await expect.poll(() => page.textContent('#page-title')).toBe('Hi, Dana');
    const master = readFileSync(join(root, 'profiles', 'dana-cruz', 'master-resume.yaml'), 'utf8');
    expect(master).toMatch(/start: 2022-04/);
    expect(master).toMatch(/end: present/);
    expect(errors.filter((e) => !/400/.test(e))).toEqual([]);
  }, 90_000);

  it('shows permission recorded for the dashboard’s own profile without a restart', async () => {
    const own = await startDashboard({ db, config: loadConfig('dana-cruz', root), port: 0, exportDir: join(root, 'exports'), resumesDir: join(root, 'resumes'), people: fileProfiles(root, { includeExample: true }) });
    try {
      const before = await (await fetch(`${own.url}/api/summary`)).json();
      expect(before.person.readiness.canSubmit).toBe(false);
      const r = await fetch(`${own.url}/api/people/dana-cruz/authorization`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: own.url }, body: JSON.stringify({ grantedBy: 'Dana Cruz', how: 'Email' }) });
      expect(r.status).toBe(200);
      const after = await (await fetch(`${own.url}/api/summary`)).json();
      expect(after.person.readiness.canSubmit).toBe(true);
    } finally {
      await own.close();
    }
  });

  it('keeps working when one profile folder has a mistake in it', async () => {
    mkdirSync(join(root, 'profiles', 'zz-broken'), { recursive: true });
    writeFileSync(join(root, 'profiles', 'zz-broken', 'profile.yaml'), 'id: [not, valid\n');
    const res = await fetch(`${base}/api/people`);
    expect(res.status).toBe(200);
    expect((await res.json()).map((p: { id: string }) => p.id)).not.toContain('zz-broken');
    const one = await fetch(`${base}/api/summary?profile=zz-broken`);
    expect(one.status).toBe(400);
    expect((await one.json()).error).toMatch(/profiles\/zz-broken has a problem/);
  });
});
