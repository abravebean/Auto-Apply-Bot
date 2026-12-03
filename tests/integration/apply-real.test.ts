import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { applyToForm } from '../../src/apply/engine.ts';
import { accountWallFor, applyCandidates, runApply } from '../../src/apply/run.ts';
import { launchBrowser } from '../../src/browser.ts';
import { loadConfig, type BotConfig } from '../../src/config/load.ts';
import { listApplications, setReviewAction } from '../../src/db/applications.ts';
import { openDb, type Db } from '../../src/db/db.ts';
import { upsertJob } from '../../src/db/jobs.ts';
import { normalizeJob } from '../../src/discovery/run.ts';
import { rankPending } from '../../src/ranking/run.ts';
import { selectResume } from '../../src/tailoring/select.ts';

// Real-mode submission, only ever against local mock forms.
const base = loadConfig('example');
const config: BotConfig = structuredClone(base);
(config.answers as Record<string, unknown>)['consent'] = { data_processing: true };
const form = (name: string) => pathToFileURL(resolve('tests/fixtures/forms', name)).href;

describe('real submission (mock forms)', () => {
  let browser: Browser;
  let dir: string;
  let resumePath: string;
  beforeAll(async () => {
    browser = await launchBrowser();
    dir = mkdtempSync(join(tmpdir(), 'real-'));
    resumePath = join(dir, 'resume.pdf');
    writeFileSync(resumePath, '%PDF-1.4\n% test\n');
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
  });

  const submit = async (name: string) => {
    const page = await browser.newPage();
    try {
      const r = await applyToForm(page, { url: form(name), mode: 'real', ctx: { config, resumePath, source: 'greenhouse' }, outDir: dir });
      return { r, submitted: await page.evaluate(() => document.body.dataset['submitted'] === 'true') };
    } finally {
      await page.close();
    }
  };

  describe('applyToForm', () => {
    it('submits a complete form and screenshots the confirmation', async () => {
      const { r, submitted } = await submit('greenhouse.html');
      expect(submitted).toBe(true);
      expect(r).toMatchObject({ outcome: 'submitted', reason: expect.stringMatching(/thank you for applying/i) });
      expect(existsSync(r.screenshot!)).toBe(true);
    }, 60_000);

    it('ticks a custom-styled checkbox whose real input is covered by a drawing', async () => {
      const { r, submitted } = await submit('custom-checkbox.html');
      expect(r.unanswered).toEqual([]);
      expect(r.outcome).toBe('submitted');
      expect(submitted).toBe(true);
    }, 60_000);

    it('follows Apply past a footer newsletter box instead of typing the applicant’s email into it', async () => {
      const page = await browser.newPage();
      try {
        const r = await applyToForm(page, { url: form('newsletter-footer.html'), mode: 'real', ctx: { config, resumePath, source: 'greenhouse' }, outDir: dir });
        expect(r.outcome).toBe('submitted');
        expect(r.answers.map((a) => a.label)).not.toContain('Enter work email');
      } finally {
        await page.close();
      }
    }, 60_000);

    it('treats a Cloudflare security check as a bot check, not a missing form', async () => {
      const { r } = await submit('cloudflare.html');
      expect(r).toMatchObject({ outcome: 'blocked', reason: expect.stringMatching(/bot check/) });
    }, 60_000);

    it('sends a required cover letter and "why us" answer built from the resume', async () => {
      const page = await browser.newPage();
      try {
        const coverLetter = { text: 'Dear Acme Hiring Team,\n\nletter', body: 'letter body', path: resumePath };
        const r = await applyToForm(page, { url: form('cover-letter.html'), mode: 'real', ctx: { config, resumePath, source: 'greenhouse', coverLetter }, outDir: dir });
        expect(r.unanswered).toEqual([]);
        expect(r.outcome).toBe('submitted');
        expect(r.answers.find((a) => a.key === 'why_interested')?.value).toBe('letter body');
        expect(r.answers.find((a) => a.key === 'cover_letter')?.kind).toBe('file');
      } finally {
        await page.close();
      }
    }, 60_000);

    it('fills type-to-search drop-downs (Greenhouse’s current forms) and skips their hidden helper inputs', async () => {
      const page = await browser.newPage();
      try {
        const r = await applyToForm(page, { url: form('greenhouse-remix.html'), mode: 'real', ctx: { config, resumePath, source: 'greenhouse' }, outDir: dir });
        expect(r.unanswered).toEqual([]);
        expect(r.outcome).toBe('submitted');
        const picked = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.combo')].map((c) => c.dataset['value']));
        expect(config.profile.current_location).toMatchObject({ city: 'Austin', state: 'TX' });
        expect(picked[0]).toBe('United States +1'); // not "United States Minor Outlying Islands"
        expect(picked[1]).toBe('Austin, Texas, United States'); // not Austin, Minnesota
        expect(picked.slice(2, 4)).toEqual(['Yes', 'No']); // authorized; WhatsApp declined: "No", not "I'd prefer not to say"
        expect(picked[4]).toBeUndefined(); // optional city with no matching option: left blank, didn't stop the form
        const eeo = await page.evaluate(() => ({
          gender: (document.querySelector('input[name="gender"]:checked') as HTMLInputElement | null)?.value,
          race: [...document.querySelectorAll<HTMLInputElement>('input[name="race[]"]:checked')].map((b) => b.value),
        }));
        expect(eeo).toEqual({ gender: 'd', race: ['d'] }); // radios inside a labelled section, and a checkbox group: declined
      } finally {
        await page.close();
      }
    }, 60_000);

    it('does not submit a form with unanswered questions', async () => {
      const { r, submitted } = await submit('unknown-question.html');
      expect(r.outcome).toBe('needs_review');
      expect(submitted).toBe(false);
    }, 60_000);

    it('stops when a CAPTCHA appears on submit and never solves it', async () => {
      const { r } = await submit('captcha-on-submit.html');
      expect(r).toMatchObject({ outcome: 'blocked', reason: expect.stringMatching(/captcha/i) });
    }, 60_000);

    it('reports a rejected submission (validation errors) for review', async () => {
      const { r } = await submit('validation-error.html');
      expect(r).toMatchObject({ outcome: 'needs_review', reason: expect.stringMatching(/rejected|required/i) });
    }, 60_000);

    it('flags a submit with no confirmation as unconfirmed (so it is still never retried)', async () => {
      const { r, submitted } = await submit('no-confirmation.html');
      expect(submitted).toBe(true);
      expect(r.outcome).toBe('unconfirmed');
    }, 60_000);

    it('counts a click as sent even if the page dies right after it (never retried)', async () => {
      const page = await browser.newPage();
      // The form is sent, then the tab goes away mid-watch (crash, closed window, killed context).
      void page
        .waitForFunction(() => document.body.dataset['submitted'] === 'true', undefined, { timeout: 30_000 })
        .then(() => page.close())
        .catch(() => {});
      const r = await applyToForm(page, { url: form('no-confirmation.html'), mode: 'real', ctx: { config, resumePath, source: 'greenhouse' }, outDir: dir });
      expect(r.outcome).toBe('unconfirmed');
      expect(r.reason).toMatch(/after clicking submit/i);
    }, 60_000);
  });

  describe('runApply (real)', () => {
    let db: Db;
    const addJob = (id: string, file: string, description: string) => {
      upsertJob(
        db,
        'example',
        normalizeJob(
          {
            source: 'greenhouse',
            sourceJobId: id,
            company: `Co${id}`,
            title: 'QA Engineer',
            locations: ['Plano, TX'],
            descriptionText: description,
            listingUrl: form(file),
            applyUrl: form(file),
            ats: 'greenhouse',
            postedAt: null,
          },
          config,
        ),
        '2026-11-30T10:00:00.000Z',
      );
    };
    const strong = 'Requirements\n- 2+ years of experience\n- Playwright, TypeScript, SQL, Jira, CI/CD with GitHub Actions\nPayments software for banks.';
    const weak = 'Requirements\n- Selenium\n- 4+ years of experience';

    beforeEach(() => {
      db = openDb(':memory:');
      addJob('1', 'greenhouse.html', strong); // auto
      addJob('2', 'greenhouse.html', strong.replace('Playwright', 'Playwright.').replace('Plano', 'Plano')); // auto (separate posting)
      addJob('3', 'lever.html', weak); // review
      rankPending(db, config);
      const ids = (db.prepare('SELECT id FROM jobs ORDER BY id').all() as Array<{ id: number }>).map((r) => r.id);
      for (const id of ids) {
        db.prepare(
          `INSERT INTO tailored_resumes (job_id, profile_id, tailor_version, ok, pdf_path, pages, resume_json, gaps_json, violations_json, created_at, inputs_hash)
           VALUES (?, 'example', 'test', 1, ?, 1, '{}', '[]', '[]', '2026-11-30T10:00:00.000Z', 'x')`,
        ).run(id, resumePath);
      }
    });

    const real = (opts: Partial<Parameters<typeof runApply>[2]> = {}) =>
      runApply(db, config, { browser, mode: 'real', outRoot: dir, sleep: async () => {}, exportPath: join(dir, 'apps.xlsx'), ...opts });

    it('submits auto jobs, records each application, and never applies twice', async () => {
      const decisions = db.prepare('SELECT j.id, r.decision FROM jobs j JOIN rankings r ON r.job_id = j.id').all() as Array<{ id: number; decision: string }>;
      expect(decisions.filter((d) => d.decision === 'auto')).toHaveLength(2);
      const first = await real();
      expect(first.map((a) => a.outcome)).toEqual(['submitted', 'submitted']);
      const apps = listApplications(db, 'example');
      expect(apps).toHaveLength(2);
      expect(apps[0]).toMatchObject({ method: 'bot', status: 'applied' });
      expect(existsSync(join(dir, 'apps.xlsx'))).toBe(true);
      expect(await real()).toEqual([]); // nothing left to apply to
    }, 120_000);

    it('does not reopen a form that already stopped at a wall or a question, unless asked by id', async () => {
      const [first, second] = (db.prepare(`SELECT j.id FROM jobs j JOIN rankings r ON r.job_id = j.id WHERE r.decision = 'auto' ORDER BY j.id`).all() as Array<{ id: number }>).map((r) => r.id);
      db.prepare(
        `INSERT INTO apply_attempts (job_id, profile_id, mode, outcome, reason, url, answers_json, unanswered_json, at)
         VALUES (?, 'example', 'real', 'blocked', 'Stopped at CAPTCHA on the page; needs you', ?, '[]', '[]', ?)`,
      ).run(first!, form('greenhouse.html'), new Date(Date.now() - 2 * 86_400_000).toISOString());
      expect(applyCandidates(db, config).map((c) => c.id)).toEqual([second]);
      expect(applyCandidates(db, config, { includeParked: true }).map((c) => c.id)).toContain(first); // assist mode
      const r = await real();
      expect(r.map((a) => a.jobId)).toEqual([second]); // the walled job waits for the person (assist)
      const explicit = await real({ jobIds: [first!] });
      expect(explicit.map((a) => [a.jobId, a.outcome])).toEqual([[first, 'submitted']]);
    }, 120_000);

    it('tries a parked form again after a week (the site may have changed)', async () => {
      const [first] = (db.prepare(`SELECT j.id FROM jobs j JOIN rankings r ON r.job_id = j.id WHERE r.decision = 'auto' ORDER BY j.id`).all() as Array<{ id: number }>).map((r) => r.id);
      db.prepare(
        `INSERT INTO apply_attempts (job_id, profile_id, mode, outcome, reason, url, answers_json, unanswered_json, at)
         VALUES (?, 'example', 'real', 'no_form', 'No application form found on the page', ?, '[]', '[]', ?)`,
      ).run(first!, form('greenhouse.html'), new Date(Date.now() - 8 * 86_400_000).toISOString());
      expect((await real()).map((a) => a.jobId)).toContain(first);
    }, 120_000);

    it('leaves a whole site alone for 14 days after its bot check flags us', async () => {
      const ids = (db.prepare(`SELECT j.id FROM jobs j JOIN rankings r ON r.job_id = j.id WHERE r.decision = 'auto' ORDER BY j.id`).all() as Array<{ id: number }>).map((r) => r.id);
      // Both auto jobs live on the same host (file:// fixtures share one "site"); flag the first.
      db.prepare(
        `INSERT INTO apply_attempts (job_id, profile_id, mode, outcome, reason, url, answers_json, unanswered_json, at)
         VALUES (?, 'example', 'dry', 'blocked', 'Stopped at a bot check (the site flagged automated access); needs you', ?, '[]', '[]', ?)`,
      ).run(ids[0]!, form("greenhouse.html"), new Date().toISOString());
      expect(await real()).toEqual([]); // neither job is attempted
    }, 60_000);

    it('does not open account-wall systems like Workday, says why, and leaves them for assist', async () => {
      const ids = (db.prepare(`SELECT j.id FROM jobs j JOIN rankings r ON r.job_id = j.id WHERE r.decision = 'auto' ORDER BY j.id`).all() as Array<{ id: number }>).map((r) => r.id);
      db.prepare(`UPDATE jobs SET apply_url = ? WHERE id = ?`).run('https://acme.wd1.myworkdayjobs.com/en-US/External/job/Dallas/QA-Engineer_R1', ids[0]!);
      let opened = 0;
      const counting = { newPage: async () => (opened++, browser.newPage()) } as unknown as Browser;
      const r = await real({ browser: counting });
      expect(r.map((a) => [a.jobId, a.outcome])).toEqual([[ids[0], 'blocked'], [ids[1], 'submitted']]);
      expect(r[0]!.reason).toMatch(/Workday needs a candidate account/);
      expect(opened).toBe(1); // only the Greenhouse form was opened
      expect(applyCandidates(db, config).map((c) => c.id)).not.toContain(ids[0]); // parked, shown under Needs you
      expect(applyCandidates(db, config, { includeParked: true }).map((c) => c.id)).toContain(ids[0]); // assist
      expect(accountWallFor('https://boards.greenhouse.io/acme/jobs/1')).toBeNull();
      expect(accountWallFor('https://acme.taleo.net/careersection/2/jobdetail.ftl')).toMatch(/Taleo/);
    }, 120_000);

    it('keeps going when one job crashes the browser, and records the failure', async () => {
      let calls = 0;
      const flaky = {
        newPage: async () => {
          if (calls++ === 0) throw new Error('Target page, context or browser has been closed');
          return browser.newPage();
        },
      } as unknown as Browser;
      const r = await real({ browser: flaky });
      expect(r.map((a) => a.outcome)).toEqual(['error', 'submitted']);
      expect(r[0]!.reason).toMatch(/browser has been closed/);
      const saved = db.prepare(`SELECT outcome FROM apply_attempts ORDER BY id`).all() as Array<{ outcome: string }>;
      expect(saved.map((s) => s.outcome)).toEqual(['error', 'submitted']);
    }, 120_000);

    it('builds the cover letter with a headless browser when the run’s browser can’t print PDFs (--headed)', async () => {
      const resume = selectResume(config.master, { title: 'QA Engineer', descriptionText: 'Playwright' }, { maxBulletsPerRole: 3 }).resume;
      db.prepare('UPDATE tailored_resumes SET resume_json = ?').run(JSON.stringify(resume));
      const noPdf = new Proxy(browser, {
        get(target, key) {
          if (key === 'newPage') {
            return async () => {
              const page = await target.newPage();
              page.pdf = async () => {
                throw new Error('PDF generation is only supported for headless');
              };
              return page;
            };
          }
          const v = Reflect.get(target, key) as unknown;
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
      let launched = 0;
      const r = await runApply(db, config, {
        browser: noPdf,
        mode: 'dry',
        outRoot: dir,
        sleep: async () => {},
        launchPdfBrowser: async () => {
          launched++;
          return launchBrowser();
        },
      });
      expect(r.length).toBeGreaterThan(1);
      expect(launched).toBe(1); // started once, reused for every job
      for (const a of r) expect(existsSync(join(dir, 'example', String(a.jobId), 'cover-letter.pdf'))).toBe(true);
    }, 120_000);

    it('stops at the daily auto-submission cap', async () => {
      const capped: BotConfig = structuredClone(config);
      capped.rules.apply.max_auto_submissions_per_day = 1;
      const r = await runApply(db, capped, { browser, mode: 'real', outRoot: dir, sleep: async () => {} });
      expect(r.filter((a) => a.outcome === 'submitted')).toHaveLength(1);
      expect(listApplications(db, 'example')).toHaveLength(1);
    }, 120_000);

    it('refuses --job for a review-queue job the user has not approved, and submits once approved', async () => {
      const reviewId = (db.prepare(`SELECT job_id FROM rankings WHERE decision != 'auto'`).get() as { job_id: number }).job_id;
      await expect(real({ jobIds: [reviewId] })).rejects.toThrow(/not approved/i);
      setReviewAction(db, 'example', reviewId, 'approve');
      const r = await real({ jobIds: [reviewId] });
      expect(r[0]!.outcome).toBe('submitted'); // Lever form: consent opted in for this profile
    }, 120_000);
  });
});
