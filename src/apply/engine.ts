import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { answerField, type Answer, type AnswerContext, type FormField } from './questions.ts';
import { inState, STATE_NAMES } from '../config/states.ts';

/**
 * Fills a company's own application form in a real browser.
 *
 * Guarantees, in every mode:
 *  - stops at a CAPTCHA, sign-in page or account-creation wall (never solves,
 *    never types a password, never creates an account)
 *  - fills only answers derived from the user's config (see questions.ts)
 *  - logs every answer next to the question it answered and screenshots the form
 * Real mode submits only when every required question is answered, then waits
 * for the company's confirmation and screenshots it. A CAPTCHA that appears on
 * submit stops it (never solved); validation errors send the job to review.
 *
 * In dry-run mode it never clicks submit, and from the moment it starts filling
 * it blocks every request that sends data (POST/PUT/PATCH/DELETE): resume
 * uploads and autosaves never reach the company. Requests the page makes to load
 * itself before that (many forms load via POST) are allowed; they carry none of
 * the user's data. (Real submission is stage 5.)
 */
export type ApplyMode = 'dry' | 'real';
export type ApplyOutcome = 'ready' | 'submitted' | 'unconfirmed' | 'needs_review' | 'blocked' | 'closed' | 'no_form' | 'error';

export interface LoggedAnswer {
  label: string;
  key?: string;
  kind: Answer['kind'];
  value: string;
}

export interface ApplyResult {
  outcome: ApplyOutcome;
  reason: string | null;
  url: string;
  answers: LoggedAnswer[];
  unanswered: Array<{ label: string; reason: string }>;
  screenshot: string | null;
}

interface DiscoveredField extends FormField {
  id: string;
}

// ---------------------------------------------------------------- page inspection (runs in the browser)
export async function detectWall(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    };
    const captcha = document.querySelectorAll(
      'iframe[src*="recaptcha/api2/anchor"], iframe[src*="recaptcha/api2/bframe"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare.com"], .g-recaptcha:not([data-size="invisible"]), .h-captcha, .cf-turnstile',
    );
    if ([...captcha].some(visible)) return 'CAPTCHA on the page';
    const body = document.body?.innerText ?? '';
    if (/access (is )?(temporarily )?(restricted|denied)|unusual (activity|traffic)|automated \(?bot\)? activity|verify (that )?you are (a )?human|are you a robot|checking your browser|performing security verification/i.test(body)) {
      return 'a bot check (the site flagged automated access)';
    }
    if (/verification code|one-time (pass)?code|we (sent|emailed) (you )?a code|enter the code/i.test(body)) {
      return 'an emailed verification code (identity check)';
    }
    if ([...document.querySelectorAll('input[type="password"]')].some(visible)) return 'sign-in page (password field)';
    const account = [...document.querySelectorAll('a, button, h1, h2, h3, [role="button"]')].find(
      (el) => visible(el) && /create (an )?account|sign in to apply|log ?in to apply|register to apply/i.test(el.textContent ?? ''),
    );
    if (account) return `account wall ("${(account.textContent ?? '').trim().slice(0, 40)}")`;
    return null;
  });
}

const CLOSED =
  /page (you are|you're) looking for (doesn['’]t|does not|no longer) exist|job not found|no longer (available|accepting applications|open)|position (has been |is )?(filled|closed)|job (posting )?(is |has )?(closed|expired|been removed)|this job is no longer|requisition (is )?closed|posting (has )?expired/i;

export async function detectClosed(page: Page): Promise<string | null> {
  const text = await page.evaluate(() => document.body?.innerText ?? '');
  const m = text.match(CLOSED);
  if (!m) return null;
  const line = text.split('\n').find((l) => CLOSED.test(l)) ?? m[0];
  return line.trim().slice(0, 120);
}

export async function discoverFields(page: Page): Promise<DiscoveredField[]> {
  const fields = await scanFields(page);
  for (const f of fields) if (f.combobox) f.options = await comboOptions(page, f);
  return fields;
}

const visibleOptions = async (page: Page): Promise<string[]> =>
  (await page.locator('[role="option"]').filter({ visible: true }).allTextContents()).map((t) => t.replace(/\s+/g, ' ').trim()).filter(Boolean);

/** Opens a type-to-search drop-down to read its options, then closes it. Search-as-you-type ones have none yet. */
async function comboOptions(page: Page, field: DiscoveredField): Promise<string[]> {
  const input = page.locator(`[data-aab-id="${field.id}"]`).first();
  try {
    await input.click({ timeout: 3000 });
    await page.waitForTimeout(300);
    return await visibleOptions(page);
  } catch {
    return [];
  } finally {
    await input.press('Escape').catch(() => {});
  }
}

/**
 * Picks an option in a type-to-search drop-down: types `search`, waits for options, and clicks the first one
 * `choose` accepts. Throws when none fits, so the question goes to the person instead of a wrong pick.
 */
async function pickFromCombo(page: Page, field: DiscoveredField, search: string, choose: (options: string[]) => string | undefined): Promise<string> {
  const input = page.locator(`[data-aab-id="${field.id}"]`).first();
  await input.click({ timeout: 3000 });
  await input.fill('');
  await input.pressSequentially(search, { delay: 25 });
  const deadline = Date.now() + 6000;
  let options: string[] = [];
  while (Date.now() < deadline) {
    await page.waitForTimeout(300);
    options = await visibleOptions(page);
    const pick = choose(options);
    if (pick !== undefined) {
      // The exact option, not the first one containing the text ("No" must not click "I'd prefer not to say").
      await page.getByRole('option', { name: pick, exact: true }).filter({ visible: true }).first().click({ timeout: 3000 });
      return pick;
    }
  }
  await input.press('Escape').catch(() => {});
  throw new Error(`no option matching "${search}"${options.length ? ` (saw: ${options.slice(0, 4).join(' | ')})` : ''}`);
}

/** For a city answer ("Dallas, TX"): an option naming that city in that state ("Dallas, Texas, United States"). */
export function cityOptionMatcher(value: string): (options: string[]) => string | undefined {
  const [city = '', state = ''] = value.split(',').map((p) => p.trim());
  const cityRe = new RegExp(`^${city.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
  return (options) =>
    options.find((o) => cityRe.test(o) && (!state || inState(state, o) || new RegExp(`\\b${STATE_NAMES[state.toUpperCase()] ?? state}\\b`, 'i').test(o)));
}

/**
 * For a typed answer in a search drop-down: the option that is the answer, or the only option that starts with
 * it ("Bachelor's" → "Bachelor's Degree"). Two candidates means it isn't clear which, so nothing is picked.
 */
export function textOptionMatcher(value: string): (options: string[]) => string | undefined {
  const v = value.toLowerCase();
  return (options) => {
    const exact = options.find((o) => o.toLowerCase() === v);
    if (exact) return exact;
    const starts = options.filter((o) => o.toLowerCase().startsWith(v));
    return starts.length === 1 ? starts[0] : undefined;
  };
}

async function scanFields(page: Page): Promise<DiscoveredField[]> {
  return page.evaluate(() => {
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    };
    const textOf = (node: Element | null): string => {
      if (!node) return '';
      const clone = node.cloneNode(true) as Element;
      clone.querySelectorAll('input, select, textarea, button, script, style').forEach((n) => n.remove());
      return clone.textContent ?? '';
    };
    const clean = (t: string) => t.replace(/[*✱]/g, ' ').replace(/\s+/g, ' ').trim();
    const starred = (t: string) => /[*✱]/.test(t);
    const labelFor = (el: HTMLElement): string => {
      const labels = (el as HTMLInputElement).labels;
      if (labels && labels.length) return textOf(labels[0]!);
      const by = el.getAttribute('aria-labelledby');
      if (by) return by.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
      return el.getAttribute('aria-label') ?? el.getAttribute('placeholder') ?? el.getAttribute('name') ?? '';
    };

    // The question for a set of inputs with no fieldset/legend (e.g. Ashby): the nearest ancestor holding all
    // of them, minus the options' own labels.
    // A [role="group"] wrapper names a checkbox group, but for radios it is often a whole section
    // ("Voluntary Self-Identification") holding several questions, so radios use fieldset/radiogroup only.
    const questionFor = (el: Element, inputs: Element[], allowRoleGroup = false): string => {
      const group = el.closest(allowRoleGroup ? 'fieldset, [role="radiogroup"], [role="group"]' : 'fieldset, [role="radiogroup"]');
      let questionText = group?.querySelector('legend')?.textContent ?? group?.getAttribute('aria-label') ?? '';
      if (!questionText.trim()) {
        let box: Element | null = el.parentElement;
        while (box && !inputs.every((r) => box!.contains(r))) box = box.parentElement;
        if (box) {
          const clone = box.cloneNode(true) as Element;
          clone.querySelectorAll('input, label, script, style').forEach((n) => n.remove());
          questionText = clone.textContent ?? '';
        }
      }
      return questionText;
    };

    const fields: Array<{ id: string; label: string; type: string; required: boolean; options?: string[]; combobox?: boolean; group?: boolean }> = [];
    const seenGroups = new Set<string>();
    let n = 0;
    for (const el of document.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input, select, textarea')) {
      const type = el instanceof HTMLSelectElement ? 'select' : el instanceof HTMLTextAreaElement ? 'textarea' : (el.type || 'text').toLowerCase();
      if (['hidden', 'submit', 'button', 'image', 'reset', 'search', 'password'].includes(type)) continue;
      if (type !== 'file' && type !== 'radio' && type !== 'checkbox' && !visible(el)) continue;
      // Invisible helper inputs that only carry a drop-down's "required" flag: no label, nothing to answer.
      if (type !== 'file' && type !== 'radio' && type !== 'checkbox' && getComputedStyle(el).opacity === '0' && !clean(labelFor(el as HTMLElement))) continue;

      // "Select all that apply": checkboxes sharing a name like question_1[] are one question, not one per box.
      if (type === 'checkbox' && /\[\]$/.test(el.getAttribute('name') ?? '')) {
        const name = el.getAttribute('name')!;
        const boxes = [...document.querySelectorAll<HTMLInputElement>(`input[type="checkbox"][name="${CSS.escape(name)}"]`)];
        if (boxes.length > 1) {
          if (seenGroups.has(name)) continue;
          seenGroups.add(name);
          const question = questionFor(el, boxes, true);
          const rawLabel = question.trim() ? question : name;
          const id = `aab${n++}`;
          boxes.forEach((b) => (b.dataset['aabId'] = id));
          fields.push({
            id,
            label: clean(rawLabel),
            type: 'checkbox',
            group: true,
            required: boxes.some((b) => b.required) || starred(rawLabel),
            options: boxes.map((b) => clean(textOf(b.labels?.[0] ?? null)) || b.value),
          });
          continue;
        }
      }

      if (type === 'radio') {
        const name = el.getAttribute('name') ?? `radio${n}`;
        if (seenGroups.has(name)) continue;
        seenGroups.add(name);
        const radios = [...document.querySelectorAll<HTMLInputElement>(`input[type="radio"][name="${CSS.escape(name)}"]`)];
        const questionText = questionFor(el, radios);
        const rawLabel = questionText.trim() ? questionText : name;
        const id = `aab${n++}`;
        radios.forEach((r) => (r.dataset['aabId'] = id));
        fields.push({
          id,
          label: clean(rawLabel),
          type: 'radio',
          required: radios.some((r) => r.required) || starred(rawLabel),
          options: radios.map((r) => clean(textOf(r.labels?.[0] ?? null)) || r.value),
        });
        continue;
      }

      const rawLabel = labelFor(el);
      const id = `aab${n++}`;
      el.dataset['aabId'] = id;
      if (el.getAttribute('role') === 'combobox' && el instanceof HTMLInputElement) {
        // Options load when it opens; discoverFields' caller reads them.
        fields.push({ id, label: clean(rawLabel), type: 'select', combobox: true, required: el.required || el.getAttribute('aria-required') === 'true' || starred(rawLabel), options: [] });
        continue;
      }
      fields.push({
        id,
        label: clean(rawLabel),
        type: ['text', 'email', 'tel', 'url', 'number', 'date', 'file', 'checkbox', 'select', 'textarea'].includes(type) ? type : 'text',
        required: el.required || el.getAttribute('aria-required') === 'true' || starred(rawLabel),
        options:
          el instanceof HTMLSelectElement
            ? [...el.options].filter((o) => o.value !== '' && !/^(please )?select|^--|^choose/i.test(o.text.trim())).map((o) => o.text.trim())
            : undefined,
      });
    }
    return fields;
  }) as Promise<DiscoveredField[]>;
}

/**
 * The company's own form, without the careers-site wrapper. Greenhouse jobs often redirect to the employer's
 * site, where the form sits in an iframe or behind a Cloudflare check; Greenhouse's
 * hosted form for the same job is the same application. Lever and Ashby job pages put the form one click away.
 */
export function directFormUrl(url: string): string {
  try {
    const u = new URL(url);
    if (/^(job-boards|boards)\.greenhouse\.io$/.test(u.hostname)) {
      const m = u.pathname.match(/^\/([^/]+)\/jobs\/(\d+)\/?$/);
      if (m && m[1] !== 'embed') return `https://job-boards.greenhouse.io/embed/job_app?for=${encodeURIComponent(m[1]!)}&token=${m[2]}`;
    }
    const uuid = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})';
    if (u.hostname === 'jobs.lever.co') {
      const m = u.pathname.match(new RegExp(`^/([^/]+)/${uuid}/?$`, 'i'));
      if (m) return `https://jobs.lever.co/${m[1]}/${m[2]}/apply`;
    }
    if (u.hostname === 'jobs.ashbyhq.com') {
      const m = u.pathname.match(new RegExp(`^/([^/]+)/${uuid}/?$`, 'i'));
      if (m) return `https://jobs.ashbyhq.com/${m[1]}/${m[2]}/application`;
    }
  } catch {
    // not a URL: leave it alone
  }
  return url;
}

/**
 * Whether the fields on a page are a job application rather than, say, a newsletter box in the footer (the
 * bot once typed the applicant's email into a careers page's marketing sign-up). An application asks for a name or a
 * resume; anything else means the form is still behind an Apply button, or not there at all.
 */
export function looksLikeApplication(fields: Array<Pick<FormField, 'label' | 'type'> & { required?: boolean }>): boolean {
  if (fields.some((f) => f.type === 'file' || /first name|last name|full name|legal name|given name|surname|family name|^name$|your name|resume|résumé|\bcv\b/i.test(f.label))) {
    return true;
  }
  // A step of a multi-step form that asks several required things (a newsletter box asks one).
  return fields.filter((f) => f.required && f.type !== 'checkbox').length >= 2;
}

// ---------------------------------------------------------------- filling
async function fill(page: Page, field: DiscoveredField, answer: Answer): Promise<void> {
  const target = page.locator(`[data-aab-id="${field.id}"]`);
  if (field.combobox) {
    if (answer.kind === 'option') {
      const want = answer.value;
      await pickFromCombo(page, field, want.replace(/\s*\+\d+$/, '').slice(0, 40), (opts) => opts.find((o) => o === want));
      return;
    }
    if (answer.kind === 'text') {
      // Search-as-you-type (city, school): only an option that clearly is the answer is picked.
      const value = answer.value;
      const choose = answer.key === 'location' ? cityOptionMatcher(value) : textOptionMatcher(value);
      await pickFromCombo(page, field, answer.key === 'location' ? value.split(',')[0]!.trim() : value, choose);
      return;
    }
    throw new Error('drop-down needs an option');
  }
  if (field.group) {
    if (answer.kind === 'check' && !answer.value) return; // "leave it unticked": nothing to do
    if (answer.kind !== 'option') throw new Error('a "select all that apply" question needs a person');
    const boxes = await target.all();
    for (const b of boxes) {
      const label = (await b.evaluate((el) => (el as HTMLInputElement).labels?.[0]?.textContent ?? (el as HTMLInputElement).value)).replace(/[*✱]/g, '').trim();
      if (label === answer.value) return void (await b.check({ force: true }));
    }
    throw new Error(`option "${answer.value}" not found`);
  }
  switch (answer.kind) {
    case 'text':
      await target.first().fill(answer.value);
      return;
    case 'option':
      if (field.type === 'radio') {
        const radios = await target.all();
        for (const r of radios) {
          const label = (await r.evaluate((el) => (el as HTMLInputElement).labels?.[0]?.textContent ?? (el as HTMLInputElement).value)).replace(/[*✱]/g, '').trim();
          if (label === answer.value) return void (await r.check());
        }
        throw new Error(`radio option "${answer.value}" not found`);
      }
      await target.first().selectOption({ label: answer.value });
      return;
    case 'check': {
      // Custom-styled checkboxes hide the real input under a drawing: try a normal
      // click briefly, then its <label> (what a person clicks), then force it.
      const box = target.first();
      try {
        await box.setChecked(answer.value, { timeout: 3000 });
      } catch {
        if ((await box.isChecked()) !== answer.value) {
          const id = await box.getAttribute('id');
          const label = id ? page.locator(`label[for="${id}"]`) : box.locator('xpath=ancestor::label[1]');
          if (await label.count()) await label.first().click({ timeout: 3000 }).catch(() => {});
          if ((await box.isChecked()) !== answer.value) await box.setChecked(answer.value, { force: true, timeout: 3000 }).catch(() => {});
          // Last resort for a box Playwright can't reach (inside a clipped scroll area): the DOM's own click.
          if ((await box.isChecked()) !== answer.value) await box.evaluate((el) => (el as HTMLInputElement).click());
        }
      }
      if ((await box.isChecked()) !== answer.value) throw new Error('checkbox did not change');
      return;
    }
    case 'file':
      await target.first().setInputFiles(answer.path);
      return;
    default:
      return;
  }
}

/** Answers and fills the given fields; unknown required questions are listed, never guessed. */
async function fillFields(
  page: Page,
  fields: DiscoveredField[],
  ctx: AnswerContext,
): Promise<Pick<ApplyResult, 'answers' | 'unanswered'>> {
  const out: Pick<ApplyResult, 'answers' | 'unanswered'> = { answers: [], unanswered: [] };
  for (const field of fields) {
    const answer = answerField(field, ctx);
    if (answer.kind === 'unknown') {
      out.unanswered.push({ label: field.label, reason: answer.reason });
      continue;
    }
    if (answer.kind === 'skip') continue;
    try {
      await fill(page, field, answer);
      out.answers.push({
        label: field.label,
        key: answer.key,
        kind: answer.kind,
        value: answer.kind === 'file' ? answer.path.split(/[\\/]/).pop()! : String(answer.value),
      });
    } catch (err) {
      // An optional field the bot couldn't fill is left blank, like any optional unknown; only required ones stop it.
      if (field.required) out.unanswered.push({ label: field.label, reason: `could not fill: ${(err as Error).message.split('\n')[0]}` });
    }
  }
  return out;
}

/** Fills whatever form is on the current page (assist mode's "fill again" after the person signs in). */
export async function fillPage(page: Page, ctx: AnswerContext): Promise<Pick<ApplyResult, 'answers' | 'unanswered'>> {
  return fillFields(page, await discoverFields(page), ctx);
}

const SUBMIT = /^\s*(submit( (my |your )?application)?|send( application)?|apply( now)?|complete application|finish)\s*$/i;
export const CONFIRMED =
  /thank you for (applying|your application|your interest|submitting)|application (has been |was )?(received|submitted|sent|complete)|we('ve| have) received your application|successfully (submitted|applied)|you('ve| have) (successfully )?applied/i;
const REJECTED = /(is|are) required|please (enter|fill|complete|select|provide|correct)|invalid|correct the (errors|following)|there (was|were) (a |some )?(problem|errors?)|could not be submitted/i;

/**
 * Clicks the form's submit button once, then watches for 20s: a confirmation
 * (submitted), a CAPTCHA (blocked, never solved), or new error text (rejected,
 * sent to review). A click with none of these is "unconfirmed".
 */
async function submitAndConfirm(page: Page, result: ApplyResult, shoot: (name: string) => Promise<void>): Promise<ApplyResult> {
  const wallBefore = await detectWall(page);
  if (wallBefore) {
    await shoot('blocked');
    return { ...result, outcome: 'blocked', reason: `Stopped at ${wallBefore} before submitting; needs you` };
  }
  const button = page
    .locator('form button[type="submit"], form input[type="submit"]')
    .or(page.getByRole('button', { name: SUBMIT }))
    .filter({ visible: true })
    .last();
  if (!(await button.count())) {
    return { ...result, outcome: 'needs_review', reason: 'Form filled, but no submit button was found' };
  }
  const before = new Set((await page.evaluate(() => document.body.innerText)).split('\n').map((l) => l.trim()));
  const urlBefore = page.url();
  // Playwright only throws from click() before the event is dispatched, so a throw here means nothing was sent.
  await button.click();

  // From here on the form may have been sent. Any failure must count as "sent" (unconfirmed), never as an
  // error: errors stay eligible, and the next run would submit the same application a second time.
  try {
    return await watchAfterSubmit(page, result, shoot, before, urlBefore);
  } catch (err) {
    await shoot('after-submit').catch(() => {});
    return {
      ...result,
      outcome: 'unconfirmed',
      reason: `Page failed after clicking submit (${(err as Error).message.split('\n')[0]}); treated as sent, check your email`,
    };
  }
}

async function watchAfterSubmit(
  page: Page,
  result: ApplyResult,
  shoot: (name: string) => Promise<void>,
  before: Set<string>,
  urlBefore: string,
): Promise<ApplyResult> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    await page.waitForTimeout(500);
    const text = await page.evaluate(() => document.body?.innerText ?? '').catch(() => '');
    const confirmed = text.split('\n').find((l) => CONFIRMED.test(l));
    if (confirmed) {
      await shoot('confirmation');
      return { ...result, outcome: 'submitted', reason: `Confirmed: "${confirmed.trim().slice(0, 100)}"` };
    }
    const wall = await detectWall(page).catch(() => null);
    if (wall) {
      await shoot('blocked-on-submit');
      return { ...result, outcome: 'blocked', reason: `${wall} appeared on submit; needs you` };
    }
    const newLines = text.split('\n').map((l) => l.trim()).filter((l) => l && !before.has(l));
    const error = newLines.find((l) => REJECTED.test(l));
    if (error && page.url() === urlBefore) {
      await shoot('rejected');
      return { ...result, outcome: 'needs_review', reason: `Submission rejected by the form: "${error.slice(0, 100)}"` };
    }
  }
  await shoot('after-submit');
  return { ...result, outcome: 'unconfirmed', reason: 'Clicked submit but saw no confirmation; check your email' };
}

export const APPLY_LINK = /^\s*(apply( now| for this (job|position|role)| here| to (this )?job)?|i['’]m interested|start (your )?application)\s*$/i;

export async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
}

const COOKIE_REJECT = /^\s*(reject( all)?|decline( all)?|necessary only|only (necessary|essential)( cookies)?|use necessary cookies only|deny)\s*$/i;

/** After clicking Apply: wait (up to 15s) for actual form fields or a wall, not just any content. */
export async function waitForForm(page: Page): Promise<void> {
  await page
    .waitForFunction(
      () =>
        [...document.querySelectorAll('input:not([type=hidden]), select, textarea')].some((el) => (el as HTMLElement).offsetParent !== null) ||
        /verification code|create (an )?account|sign in|access (is )?(temporarily )?restricted/i.test(document.body?.innerText ?? ''),
      undefined,
      { timeout: 15_000 },
    )
    .catch(() => {});
}

/** If a cookie banner is showing, choose the most privacy-preserving option. Never "accept". */
export async function declineCookies(page: Page): Promise<void> {
  const btn = page.getByRole('button', { name: COOKIE_REJECT }).first();
  if (await btn.isVisible().catch(() => false)) await btn.click({ timeout: 3000 }).catch(() => {});
}

/** JS-heavy job pages render late: wait (up to 12s) for a form field, an apply button, or a closed notice. */
export async function waitForContent(page: Page): Promise<void> {
  await page
    .waitForFunction(
      (src) => {
        const re = new RegExp(src, 'i');
        const visible = (el: Element) => (el as HTMLElement).offsetParent !== null;
        if ([...document.querySelectorAll('input:not([type=hidden]), select, textarea')].some(visible)) return true;
        if (/access (is )?(temporarily )?restricted|unusual activity|no longer available|doesn.t exist/i.test(document.body?.innerText ?? '')) return true;
        return [...document.querySelectorAll('a, button, [role="button"]')].some((el) => visible(el) && re.test((el.textContent ?? '').trim()));
      },
      APPLY_LINK.source,
      { timeout: 12_000 },
    )
    .catch(() => {});
}

export async function applyToForm(
  startPage: Page,
  opts: { url: string; mode: ApplyMode; ctx: AnswerContext; outDir: string },
): Promise<ApplyResult> {
  let page = startPage;
  const result: ApplyResult = { outcome: 'error', reason: null, url: opts.url, answers: [], unanswered: [], screenshot: null };
  await mkdir(opts.outDir, { recursive: true });
  const shoot = async (name: string) => {
    const path = join(opts.outDir, `${opts.mode}-${name}-${Date.now()}.png`);
    await page.screenshot({ path, fullPage: true }).catch(() => {});
    result.screenshot = path;
  };

  try {
    let filling = false;
    if (opts.mode === 'dry') {
      // Context-wide, so a form that opens in a new tab is guarded too.
      await page.context().route('**/*', (route) =>
        filling && !['GET', 'HEAD', 'OPTIONS'].includes(route.request().method()) ? route.abort('blockedbyclient') : route.continue(),
      );
    }
    await page.goto(directFormUrl(opts.url), { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await settle(page);
    await waitForContent(page);
    await declineCookies(page);

    const closed = await detectClosed(page);
    if (closed) {
      await shoot('closed');
      return { ...result, outcome: 'closed', reason: `Posting closed: "${closed}"` };
    }

    let wall = await detectWall(page);
    let fields = wall ? [] : await discoverFields(page);

    // Job pages often show the description first, with an "Apply" link to the form.
    if (!wall && !looksLikeApplication(fields)) {
      const link = page
        .getByRole('link', { name: APPLY_LINK })
        .or(page.getByRole('button', { name: APPLY_LINK }))
        .or(page.locator('a, button, [role="button"]').filter({ hasText: APPLY_LINK }))
        .first();
      if (await link.count()) {
        const popup = page.context().waitForEvent('page', { timeout: 4000 }).catch(() => null);
        await link.click();
        const opened = await popup;
        if (opened) page = opened; // some sites open the application in a new tab
        await settle(page);
        await waitForForm(page);
        await declineCookies(page);
        wall = await detectWall(page);
        fields = wall ? [] : await discoverFields(page);
      }
    }
    if (wall) {
      await shoot('blocked');
      return { ...result, outcome: 'blocked', reason: `Stopped at ${wall}; needs you` };
    }
    if (!looksLikeApplication(fields)) {
      await shoot('no-form');
      return { ...result, outcome: 'no_form', reason: 'No application form found on the page' };
    }

    filling = true; // from here on, nothing the page tries to send leaves the machine (dry run)
    const filled = await fillFields(page, fields, opts.ctx);
    result.answers.push(...filled.answers);
    result.unanswered.push(...filled.unanswered);

    await shoot('filled');
    if (result.unanswered.length) {
      return { ...result, outcome: 'needs_review', reason: `${result.unanswered.length} question(s) need your answer` };
    }
    if (opts.mode === 'dry') {
      return { ...result, outcome: 'ready', reason: 'All required questions answered; would submit in a real run' };
    }
    return await submitAndConfirm(page, result, shoot);
  } catch (err) {
    await shoot('error');
    return { ...result, outcome: 'error', reason: (err as Error).message.split('\n')[0] ?? 'unknown error' };
  }
}
