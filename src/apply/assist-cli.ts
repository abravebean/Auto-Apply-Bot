import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { BotConfig } from '../config/load.ts';
import type { Db } from '../db/db.ts';
import { writeApplicationsWorkbook } from '../export/excel.ts';
import { launchAssistContext, launchBrowser } from '../browser.ts';
import { openAssisted, recordAssisted, waitForConfirmation } from './assist.ts';
import { fillPage } from './engine.ts';
import { applyCandidates, prepareCoverLetter } from './run.ts';
import { assertMaySubmit } from '../onboard/profile.ts';

/**
 * Interactive loop: for each approved job, fill the form in a visible browser
 * and wait for the person. Enter = I submitted, f = fill again, s = skip, q = quit.
 * A confirmation page is detected and recorded without pressing anything.
 */
/** Each person gets their own browser profile, so one person's saved sign-ins are never used for another. */
export function browserProfileDir(profileId: string): string {
  return profileId === 'me' ? join('data', 'browser-profile') : join('data', 'browser-profiles', profileId);
}

export async function runAssist(db: Db, config: BotConfig, opts: { jobIds?: number[]; limit?: number }): Promise<void> {
  assertMaySubmit(config);
  // Parked jobs (stopped at a CAPTCHA or sign-in) are exactly what assist is for.
  const jobs = applyCandidates(db, config, { jobIds: opts.jobIds, limit: opts.limit, includeParked: true });
  const exportPath = join('data', 'exports', `${config.profile.id}-applications.xlsx`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let recorded = 0;

  if (jobs.length) {
    console.log(`Assist mode: ${jobs.length} jobs. The bot fills each form; you solve any CAPTCHA, sign in if asked, check it, and click submit.\n`);
    const context = await launchAssistContext(browserProfileDir(config.profile.id));
    // PDFs only render headless, so cover letters come from a small headless browser beside the visible one.
    const pdfBrowser = await launchBrowser().catch(() => null);
    try {
      for (const [i, job] of jobs.entries()) {
        console.log(`\n[${i + 1}/${jobs.length}] ${job.title} — ${job.company}`);
        const tab = await context.newPage();
        const outDir = join('data', 'applications', config.profile.id, String(job.id));
        const coverLetter = pdfBrowser ? await prepareCoverLetter(pdfBrowser, job, outDir) : undefined;
        const ctx = { config, resumePath: job.pdf_path, source: job.source, jobTitle: job.title, coverLetter };
        let r = await openAssisted(tab, { url: job.apply_url, ctx, outDir }).catch(
          (err: unknown) => ({ page: tab, wall: `error: ${(err as Error).message.split('\n')[0]}`, closed: null, answers: [], unanswered: [], screenshot: null }),
        );
        if (r.closed) {
          console.log(`  Posting closed: "${r.closed}". Skipping.`);
          db.prepare(`UPDATE jobs SET status = 'closed', status_reason = ? WHERE id = ?`).run(`Posting closed: "${r.closed}"`, job.id);
          await tab.close();
          continue;
        }
        const report = () => {
          console.log(`  Filled ${r.answers.length} fields (resume: ${job.pdf_path.split('/').pop()}).`);
          if (r.wall) console.log(`  You need to: ${/captcha/i.test(r.wall) ? 'solve the CAPTCHA' : `get past the ${r.wall}, then press f`}`);
          for (const u of r.unanswered) console.log(`  You need to answer: ${u.label}`);
        };
        report();

        let done = false;
        while (!done) {
          const ac = new AbortController();
          type Event = { kind: 'confirmed'; c: string } | { kind: 'typed'; t: string } | null;
          const typed: Promise<Event> = rl
            .question('  [Enter] I submitted · f fill again · s skip · q quit > ', { signal: ac.signal })
            .then((t): Event => ({ kind: 'typed', t: t.trim().toLowerCase() }))
            .catch((): Event => null);
          // A confirmation page wins on its own; if the watcher gives up, wait for the keyboard.
          const confirmed: Promise<Event> = waitForConfirmation(r.page, { timeoutMs: 60 * 60_000, signal: ac.signal }).then(
            (c): Event | Promise<Event> => (c ? { kind: 'confirmed', c } : typed),
          );
          const first: Event = await Promise.race([confirmed, typed]);
          ac.abort();
          if (!first) continue;
          if (first.kind === 'confirmed' || first.t === '') {
            const confirmation = first.kind === 'confirmed' ? first.c : await waitForConfirmation(r.page, { timeoutMs: 1500 });
            const shot = join('data', 'applications', config.profile.id, String(job.id), `assist-confirmation-${Date.now()}.png`);
            await r.page.screenshot({ path: shot, fullPage: true }).catch(() => {});
            recordAssisted(db, config, { jobId: job.id, resumePath: job.pdf_path, answers: r.answers, confirmation, screenshot: shot });
            await writeApplicationsWorkbook(db, config, exportPath).catch(() => {});
            recorded++;
            console.log(`\n  Recorded as applied${confirmation ? ` (confirmation: "${confirmation}")` : ''}. Excel updated.`);
            done = true;
          } else if (first.t === 'f') {
            const page = r.page.context().pages().at(-1) ?? r.page; // the form may be in a newer tab now
            const again = await fillPage(page, ctx);
            r = { ...r, page, wall: null, answers: [...r.answers, ...again.answers], unanswered: again.unanswered };
            report();
          } else if (first.t === 's') {
            console.log('  Skipped (still approved; it will come up again next time).');
            done = true;
          } else if (first.t === 'q') {
            await tab.close().catch(() => {});
            throw new QuitSignal();
          }
        }
        await tab.close().catch(() => {});
      }
    } catch (err) {
      if (!(err instanceof QuitSignal)) throw err;
    } finally {
      await pdfBrowser?.close().catch(() => {});
      await context.close();
    }
  }

  // Approved jobs only listed on job boards: the person applies in their own browser.
  const manual = db
    .prepare(
      `SELECT j.id, j.company, j.title, j.listing_url, t.pdf_path FROM jobs j
       JOIN rankings r ON r.job_id = j.id LEFT JOIN tailored_resumes t ON t.job_id = j.id AND t.ok = 1
       LEFT JOIN applications a ON a.job_id = j.id
       WHERE j.profile_id = ? AND j.apply_url IS NULL AND a.job_id IS NULL
         AND (r.decision = 'auto' OR j.status = 'approved') ORDER BY r.score DESC`,
    )
    .all(config.profile.id) as Array<{ id: number; company: string; title: string; listing_url: string; pdf_path: string | null }>;
  if (manual.length) {
    console.log(`\n${manual.length} approved jobs have no company form the bot can reach. Apply in your own browser, then click "I applied" in the dashboard:`);
    for (const m of manual) console.log(`  #${m.id} ${m.title} — ${m.company}\n      ${m.listing_url}\n      resume: ${m.pdf_path ?? '(none yet: run tailor)'}`);
  }
  console.log(`\n${recorded} applications recorded this session.`);
  rl.close();
}

class QuitSignal extends Error {}
