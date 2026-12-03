import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from 'playwright';
import type { BotConfig } from '../config/load.ts';
import { recordApplication } from '../db/applications.ts';
import type { Db } from '../db/db.ts';
import {
  APPLY_LINK,
  CONFIRMED,
  declineCookies,
  detectClosed,
  detectWall,
  directFormUrl,
  looksLikeApplication,
  discoverFields,
  fillPage,
  settle,
  waitForContent,
  waitForForm,
  type LoggedAnswer,
} from './engine.ts';
import type { AnswerContext } from './questions.ts';

/**
 * Assist mode: the bot does the typing, the person does what only a person
 * should. It fills the company's form in a visible browser, then hands over.
 * It never clicks submit, never touches a CAPTCHA, and never types into a
 * sign-in or account page; the person handles those, then can ask it to fill
 * again. A confirmation page is noticed and recorded automatically.
 */
export interface AssistResult {
  /** The page the form is on (an Apply button may open a new tab). */
  page: Page;
  wall: string | null;
  closed: string | null;
  answers: LoggedAnswer[];
  unanswered: Array<{ label: string; reason: string }>;
  screenshot: string | null;
}

export async function openAssisted(
  start: Page,
  opts: { url: string; ctx: AnswerContext; outDir: string },
): Promise<AssistResult> {
  let page = start;
  const result: AssistResult = { page, wall: null, closed: null, answers: [], unanswered: [], screenshot: null };
  await page.goto(directFormUrl(opts.url), { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await settle(page);
  await waitForContent(page);
  await declineCookies(page);

  result.closed = await detectClosed(page);
  if (result.closed) return result;

  let wall = await detectWall(page);
  // A CAPTCHA is the person's job, but everything else on the form can still be filled.
  const hardWall = (w: string | null) => w !== null && !/captcha/i.test(w);
  if (!hardWall(wall) && !looksLikeApplication(await discoverFields(page))) {
    const link = page
      .getByRole('link', { name: APPLY_LINK })
      .or(page.getByRole('button', { name: APPLY_LINK }))
      .or(page.locator('a, button, [role="button"]').filter({ hasText: APPLY_LINK }))
      .first();
    if (await link.count()) {
      const popup = page.context().waitForEvent('page', { timeout: 4000 }).catch(() => null);
      await link.click();
      page = (await popup) ?? page;
      result.page = page;
      await settle(page);
      await waitForForm(page);
      await declineCookies(page);
      wall = await detectWall(page);
    }
  }
  result.wall = wall;
  if (hardWall(wall)) return result; // sign-in / account / code: the person goes first

  // Not an application (e.g. only a newsletter box): touch nothing; the person opens the form and presses f.
  if (!looksLikeApplication(await discoverFields(page))) {
    result.unanswered = [{ label: 'Application form', reason: 'no application form on this page yet: open it, then press f to fill' }];
    return result;
  }
  const filled = await fillPage(page, opts.ctx);
  result.answers = filled.answers;
  result.unanswered = filled.unanswered;
  await mkdir(opts.outDir, { recursive: true });
  result.screenshot = join(opts.outDir, `assist-filled-${Date.now()}.png`);
  await page.screenshot({ path: result.screenshot, fullPage: true }).catch(() => (result.screenshot = null));
  return result;
}

/** Polls the page for a confirmation message until it appears, the timeout passes, or the signal aborts. */
export async function waitForConfirmation(
  page: Page,
  opts: { timeoutMs: number; pollMs?: number; signal?: AbortSignal },
): Promise<string | null> {
  const deadline = Date.now() + opts.timeoutMs;
  while (Date.now() < deadline && !opts.signal?.aborted && !page.isClosed()) {
    const text = await page.evaluate(() => document.body?.innerText ?? '').catch(() => '');
    const line = text.split('\n').find((l) => CONFIRMED.test(l));
    if (line) return line.trim().slice(0, 120);
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 1000));
  }
  return null;
}

/** Records an application the person submitted with the bot's help. */
export function recordAssisted(
  db: Db,
  config: BotConfig,
  a: { jobId: number; resumePath: string; answers: LoggedAnswer[]; confirmation: string | null; screenshot: string | null; at?: string },
): void {
  recordApplication(db, config.profile.id, {
    jobId: a.jobId,
    method: 'manual',
    at: a.at ?? new Date().toISOString(),
    resumePath: a.resumePath,
    answers: a.answers,
    confirmationPath: a.screenshot,
    notes: `Assisted: form pre-filled by the bot, submitted by you.${a.confirmation ? ` Confirmation: "${a.confirmation}"` : ' No confirmation page was detected.'}`,
  });
}
