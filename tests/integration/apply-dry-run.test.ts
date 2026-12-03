import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { launchBrowser } from '../../src/browser.ts';
import { applyToForm } from '../../src/apply/engine.ts';
import { loadConfig } from '../../src/config/load.ts';

// Playwright against local mock Greenhouse / Lever / Workday forms. Nothing here
// touches the network, and dry runs must never submit.
const config = loadConfig('example');
const form = (name: string) => pathToFileURL(resolve('tests/fixtures/forms', name)).href;

describe('applyToForm (dry run)', () => {
  let browser: Browser;
  let outDir: string;
  let resumePath: string;
  beforeAll(async () => {
    browser = await launchBrowser();
    outDir = mkdtempSync(join(tmpdir(), 'apply-'));
    resumePath = join(outDir, 'resume.pdf');
    writeFileSync(resumePath, '%PDF-1.4\n% test resume\n');
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
  });

  const run = async (name: string, cfg = config) => {
    const page = await browser.newPage();
    try {
      const result = await applyToForm(page, { url: form(name), mode: 'dry', ctx: { config: cfg, resumePath, source: 'greenhouse' }, outDir });
      const submitted = await page.evaluate(() => document.body.dataset['submitted'] === 'true');
      const values = await page.evaluate(() => {
        const out: Record<string, string> = {};
        for (const el of document.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input, select, textarea')) {
          if (el instanceof HTMLInputElement && el.type === 'radio') {
            out[el.name] ??= '';
            if (el.checked) out[el.name] = el.value; // a group reports its checked value
          } else if (el instanceof HTMLInputElement && el.type === 'checkbox') out[el.name] = el.checked ? el.value : '';
          else if (el instanceof HTMLInputElement && el.type === 'file') out[el.name] = el.files?.[0]?.name ?? '';
          else out[el.name] = el.value;
        }
        return out;
      });
      return { result, submitted, values };
    } finally {
      await page.close();
    }
  };

  it('fills a Greenhouse form completely from config, but does not submit', async () => {
    const { result, submitted, values } = await run('greenhouse.html');
    expect(result.outcome).toBe('ready');
    expect(submitted).toBe(false);
    expect(values).toMatchObject({
      first_name: 'Jordan',
      last_name: 'Example',
      email: 'jordan@example.com',
      phone: '(555) 010-0100',
      resume: 'resume.pdf',
      cover_letter: '', // optional cover letter left empty
      q_auth: 'Yes',
      q_spon: 'No',
      q_hear: 'Company Website',
      gender: 'Decline To Self Identify',
      veteran: "I don't wish to answer",
      disability: "I don't wish to answer",
    });
    expect(result.unanswered).toEqual([]);
    expect(existsSync(result.screenshot!)).toBe(true);
    // every answer is logged with the question it answered
    expect(result.answers.find((a) => a.label.startsWith('Will you now'))).toMatchObject({ key: 'sponsorship', value: 'No' });
  }, 60_000);

  it('fills a Lever form (full name, radio cards) and stops at the consent box it may not tick', async () => {
    const { result, submitted, values } = await run('lever.html');
    expect(submitted).toBe(false);
    expect(values).toMatchObject({ name: 'Jordan Example', 'cards[relocate]': 'Yes', 'cards[years]': '2-3', org: 'Acme Payments', consent: '' });
    expect(result.outcome).toBe('needs_review');
    expect(result.unanswered.map((u) => u.label)).toEqual(['I consent to the processing of my personal data']);
  }, 60_000);

  it('ticks consent only after the user opts in, then the Lever form is ready', async () => {
    const optedIn = structuredClone(config);
    (optedIn.answers as Record<string, unknown>)['consent'] = { data_processing: true };
    const { result, values } = await run('lever.html', optedIn);
    expect(values['consent']).toBe('on');
    expect(result.outcome).toBe('ready');
  }, 60_000);

  it('stops at a Workday sign-in / create-account wall and never types a password', async () => {
    const { result, values } = await run('workday.html');
    expect(result).toMatchObject({ outcome: 'blocked', reason: expect.stringMatching(/account|sign.?in/i) });
    expect(values['password']).toBe('');
    expect(values['email']).toBe('');
  }, 60_000);

  it('stops at a CAPTCHA without touching it', async () => {
    const { result, submitted } = await run('captcha.html');
    expect(result).toMatchObject({ outcome: 'blocked', reason: expect.stringMatching(/captcha/i) });
    expect(submitted).toBe(false);
  }, 60_000);

  it('lists the questions it could not answer instead of guessing', async () => {
    const { result, values } = await run('unknown-question.html');
    expect(result.outcome).toBe('needs_review');
    expect(result.unanswered.map((u) => u.label)).toEqual(['Describe a bug you found recently', 'Years of experience']);
    expect(values['bug']).toBe('');
    expect(values['yrs']).toBe('');
    expect(values['fn']).toBe('Jordan'); // what it does know is still filled for you
  }, 60_000);

  it('sends nothing to the company: a form that uploads the resume on attach gets no data', async () => {
    // A local "company" server that counts every request carrying data.
    const received: string[] = [];
    const server = createServer((req, res) => {
      if (req.method !== 'GET') received.push(`${req.method} ${req.url}`);
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><form><label for="fn">First Name *</label><input id="fn" required>
        <label for="cv">Resume *</label><input id="cv" type="file" required>
        <button type="submit">Submit</button></form>
        <script>
          document.getElementById('cv').addEventListener('change', () =>
            fetch('/upload-resume', { method: 'POST', body: 'pdf-bytes' }).then(() => document.body.dataset.upload = 'sent', () => document.body.dataset.upload = 'blocked'));
          document.querySelector('form').addEventListener('submit', (e) => { e.preventDefault(); fetch('/submit', { method: 'POST' }); });
        </script>`);
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/apply`;
    const page = await browser.newPage();
    try {
      const result = await applyToForm(page, { url, mode: 'dry', ctx: { config, resumePath, source: 'greenhouse' }, outDir });
      await expect.poll(() => page.evaluate(() => document.body.dataset['upload'])).toBe('blocked');
      expect(result.outcome).toBe('ready');
      expect(received).toEqual([]);
    } finally {
      await page.close();
      server.close();
    }
  }, 60_000);

  it('lets a page load its form with POST, then blocks data once filling starts', async () => {
    // Like Ashby: the form arrives via a POST API call made by the page itself.
    const received: string[] = [];
    const server = createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/api/form') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ fields: [['fn', 'First Name *'], ['em', 'Email *']] }));
      }
      if (req.method !== 'GET') received.push(`${req.method} ${req.url}`);
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><div id="app">Loading…</div><script>
        fetch('/api/form', { method: 'POST' }).then((r) => r.json()).then(({ fields }) => {
          document.getElementById('app').innerHTML = '<form>' + fields.map(([id, l]) => '<label for="' + id + '">' + l + '</label><input id="' + id + '" required>').join('') + '</form>';
          document.getElementById('fn').addEventListener('input', () => fetch('/autosave', { method: 'POST', body: 'x' }).catch(() => {}));
        });
      </script>`);
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const page = await browser.newPage();
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/job`;
      const result = await applyToForm(page, { url, mode: 'dry', ctx: { config, resumePath, source: 'greenhouse' }, outDir });
      expect(result.outcome).toBe('ready');
      expect(result.answers.map((a) => a.key)).toEqual(['first_name', 'email']);
      expect(received).toEqual([]); // the autosave fired while filling never arrived
    } finally {
      await page.close();
      server.close();
    }
  }, 60_000);

  it('treats a removed job page as closed', async () => {
    const { result } = await run('removed.html');
    expect(result.outcome).toBe('closed');
  }, 60_000);

  it('waits for a late "I’m interested" button (SmartRecruiters) and follows it', async () => {
    const { result } = await run('interested.html');
    expect(result.outcome).toBe('needs_review'); // reached the Lever-style form; only the consent box is left
    expect(result.answers.length).toBeGreaterThan(3);
  }, 60_000);

  it('stops at a bot-detection page and does not try to get around it', async () => {
    const { result } = await run('bot-check.html');
    expect(result).toMatchObject({ outcome: 'blocked', reason: expect.stringMatching(/bot check/i) });
  }, 60_000);

  it('declines cookies, follows an APPLY NOW button, and stops at an emailed-code check', async () => {
    const page = await browser.newPage();
    try {
      const result = await applyToForm(page, { url: form('oracle-like.html'), mode: 'dry', ctx: { config, resumePath, source: 'oracle' }, outDir });
      expect(result).toMatchObject({ outcome: 'blocked', reason: expect.stringMatching(/verification code/i) });
      expect(await page.evaluate(() => document.body.dataset['cookies'] ?? 'none')).not.toBe('accepted');
    } finally {
      await page.close();
    }
  }, 60_000);

  it('logs radio questions by their visible question text, not the field id (Ashby EEO)', async () => {
    const { result, values } = await run('ashby-eeo.html');
    expect(result.answers.find((a) => a.key === 'eeo_gender')).toMatchObject({ label: 'Gender', value: 'Decline to self-identify' });
    expect(values['5cb1f42e__systemfield_eeoc_gender']).toBe('Decline');
  }, 60_000);

  it('recognizes a closed posting', async () => {
    const { result } = await run('closed.html');
    expect(result).toMatchObject({ outcome: 'closed', reason: expect.stringMatching(/no longer available/i) });
  }, 60_000);

  it('follows an "Apply for this job" link to reach the form', async () => {
    const { result } = await run('job-page.html');
    expect(result.outcome).toBe('ready');
  }, 60_000);
});
