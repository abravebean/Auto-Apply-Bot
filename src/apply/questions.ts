import type { BotConfig } from '../config/load.ts';
import type { SourceName } from '../discovery/types.ts';

/**
 * Maps one application-form field to an answer from the user's own config.
 * It never invents free text and never guesses. The one piece of prose it fills is a required cover letter
 * or "why are you interested" box, from a letter built only of resume lines (tailoring/cover-letter.ts).
 * A required field it cannot
 * answer from profile.yaml / answers.yaml / the master resume comes back as
 * `unknown`, which sends the job to the review queue.
 */
export interface FormField {
  label: string;
  type: 'text' | 'email' | 'tel' | 'url' | 'number' | 'date' | 'textarea' | 'select' | 'radio' | 'checkbox' | 'file';
  required: boolean;
  options?: string[];
  /** A type-to-search drop-down: its options list may be partial until you type. */
  combobox?: boolean;
  /** Several checkboxes answering one question ("select all that apply"): answered with one of `options`. */
  group?: boolean;
}

/** Fields answered by picking one of their options: selects, radios, and checkbox groups. */
const pickable = (f: FormField) => f.type === 'select' || f.type === 'radio' || (f.type === 'checkbox' && f.group === true);

export type Answer =
  | { kind: 'text'; value: string; key: string }
  | { kind: 'option'; value: string; key: string }
  | { kind: 'check'; value: boolean; key: string }
  | { kind: 'file'; path: string; key: string }
  | { kind: 'skip'; reason: string; key?: string }
  | { kind: 'unknown'; reason: string; key?: string };

export interface AnswerContext {
  config: BotConfig;
  resumePath: string;
  source: SourceName;
  /** The posting's title, for "which position are you applying for?". */
  jobTitle?: string;
  /**
   * A cover letter built from the person's own tailored resume (tailoring/cover-letter.ts). Used only where a
   * form requires one: a cover-letter upload or box, or a required "why are you interested" question.
   */
  coverLetter?: { text: string; body: string; path: string | null };
}

// ---------------------------------------------------------------- answers.yaml access
interface AnswersShape {
  work_authorization: { authorized_to_work_in_us: boolean; requires_sponsorship_now_or_future: boolean };
  compensation?: { expected_annual_salary_usd?: number; answer_only_if_required?: boolean };
  availability?: { start_date_answer?: string; notice_period_weeks?: number };
  relocation?: { willing_to_relocate?: boolean };
  work_arrangement?: { preferred?: string; accepts?: string[] };
  legal?: Partial<Record<
    'over_18' | 'background_check_ok' | 'drug_screen_ok' | 'bound_by_non_compete_or_non_solicit' | 'previously_employed_by_company' | 'previously_applied_to_company',
    boolean
  >>;
  how_did_you_hear?: { by_source?: Record<string, string>; default?: string };
  experience?: { years_qa_text?: string; years_qa_for_ranges?: number };
  consent?: { data_processing?: boolean };
  /** Exactly as the resume states it; unset means education questions go to the person. */
  education?: { school?: string; degree?: string; discipline?: string };
}
const answersOf = (c: BotConfig) => c.answers as unknown as AnswersShape;

// ---------------------------------------------------------------- option helpers
const YES = /^\s*yes\b/i;
const NO = /^\s*no\b/i;
const DECLINE = /decline|prefer not|don['’]?t wish|do not wish|not wish to|not to (answer|disclose|self)|choose not|rather not/i;

function yesNo(field: FormField, yes: boolean | undefined, key: string): Answer {
  if (yes === undefined) return { kind: 'unknown', reason: `no "${key}" in answers.yaml`, key };
  if (field.type === 'checkbox' && !field.group) return { kind: 'check', value: yes, key };
  if (pickable(field)) {
    const option = field.options?.find((o) => (yes ? YES : NO).test(o));
    return option ? { kind: 'option', value: option, key } : { kind: 'unknown', reason: `no ${yes ? 'Yes' : 'No'} option`, key };
  }
  return { kind: 'text', value: yes ? 'Yes' : 'No', key };
}

/** "2-3", "2 - 3 years", "6+", "Less than 1", "1 to 3", "$80,000 - $100,000", "80k-100k" → [lo, hi]. */
export function parseRange(option: string): [number, number] | null {
  const nums = [...option.replace(/,/g, '').matchAll(/(\d+(?:\.\d+)?)\s*(k)?/gi)].map((m) => Number(m[1]) * (m[2] ? 1000 : 1));
  if (nums.length === 0) return null;
  if (/less than|under|<|fewer than/i.test(option)) return [0, nums[0]!];
  if (/\+|or more|and above|over|more than/i.test(option) && nums.length === 1) return [nums[0]!, Infinity];
  if (nums.length >= 2) return [nums[0]!, nums[1]!];
  return [nums[0]!, nums[0]!];
}

function pickRange(field: FormField, value: number, key: string): Answer {
  const option = field.options?.find((o) => {
    const r = parseRange(o);
    return r !== null && value >= r[0] && value <= r[1] + (r[1] === r[0] ? 0 : 0.99);
  });
  return option ? { kind: 'option', value: option, key } : { kind: 'unknown', reason: `no option contains ${value}`, key };
}

function decline(field: FormField, key: string): Answer {
  if (pickable(field)) {
    const option = field.options?.find((o) => DECLINE.test(o));
    if (option) return { kind: 'option', value: option, key };
    return field.required ? { kind: 'unknown', reason: 'no "decline to answer" option', key } : { kind: 'skip', reason: 'EEO: optional, left blank', key };
  }
  return field.required ? { kind: 'unknown', reason: 'EEO free-text field', key } : { kind: 'skip', reason: 'EEO: optional, left blank', key };
}

const text = (value: string | undefined, key: string, field: FormField): Answer =>
  value ? { kind: 'text', value, key } : field.required ? { kind: 'unknown', reason: `no ${key} on file`, key } : { kind: 'skip', reason: `no ${key} on file`, key };

/**
 * The role a "current employer" question means: the one marked present. "Current or previous" / "most recent"
 * also accepts the latest past role, since that is what such a question asks for.
 */
function latestRole(c: AnswerContext, label: string): { company: string; title: string } | undefined {
  const roles = c.config.master.experience;
  const present = roles.find((e) => e.end === 'present');
  if (present || !/previous|most recent|last|former/i.test(label)) return present;
  return [...roles].sort((a, b) => (b.end || '').localeCompare(a.end || ''))[0];
}

/** "US", "USA", "United States" (and Greenhouse's "United States +1"), not "United States Minor Outlying Islands". */
function countryOption(field: FormField, country: string): Answer {
  const us = /^(us|usa|u\.s\.a?\.?|united states( of america)?)$/i;
  const wanted = (o: string) => {
    const name = o.replace(/\s*\+\d+$/, '').trim();
    return us.test(country) ? us.test(name) : name.toLowerCase() === country.toLowerCase();
  };
  if (!field.options?.length) return { kind: 'text', value: country, key: 'country' };
  const option = field.options?.find(wanted);
  return option ? { kind: 'option', value: option, key: 'country' } : { kind: 'unknown', reason: `no option for ${country}`, key: 'country' };
}

/** An education answer: the option that names it (e.g. "Bachelor's Degree" for "Bachelor's"), or the text. */
function educationAnswer(field: FormField, value: string | undefined, key: string): Answer {
  if (!value) return field.required ? { kind: 'unknown', reason: `no education.${key} in answers.yaml`, key } : { kind: 'skip', reason: `no education.${key}`, key };
  if (field.combobox) {
    // Type-to-search: the list shown may be only the first page, so a value not in it is searched for.
    const v = value.toLowerCase();
    const option = field.options?.find((o) => o.toLowerCase() === v);
    return option ? { kind: 'option', value: option, key } : { kind: 'text', value, key };
  }
  if (pickable(field)) {
    const v = value.toLowerCase();
    const starts = (field.options ?? []).filter((o) => o.toLowerCase().startsWith(v));
    const option = field.options?.find((o) => o.toLowerCase() === v) ?? (starts.length === 1 ? starts[0] : undefined);
    if (option) return { kind: 'option', value: option, key };
    return field.required ? { kind: 'unknown', reason: `no option like "${value}"`, key } : { kind: 'skip', reason: `no option like "${value}"`, key };
  }
  return { kind: 'text', value, key };
}

// ---------------------------------------------------------------- rules (order matters)
type Rule = { key: string; test: RegExp; answer: (f: FormField, ctx: AnswerContext) => Answer };

const RULES: Rule[] = [
  // documents first, so "cover letter" is never mistaken for anything else
  {
    key: 'cover_letter',
    test: /cover letter|letter of (interest|motivation)/i,
    answer: (f, ctx) => {
      if (!f.required) return { kind: 'skip', reason: 'optional cover letter', key: 'cover_letter' };
      const cl = ctx.coverLetter;
      if (f.type === 'file' && cl?.path) return { kind: 'file', path: cl.path, key: 'cover_letter' };
      if ((f.type === 'textarea' || f.type === 'text') && cl) return { kind: 'text', value: cl.text, key: 'cover_letter' };
      return { kind: 'unknown', reason: 'cover letter required, and none could be built from the resume', key: 'cover_letter' };
    },
  },
  {
    // "Why are you interested in working at X?": answered with the cover letter's body (resume facts only),
    // and only when required. Not "why are you leaving", gaps, or anything else that asks for new facts.
    key: 'why_interested',
    test: /^(?!.*\b(leav|left|gap|terminat|fired)).*(why (are you|do you want|would you like|did you apply|do you wish)\b.{0,60}\b(interest|work|join|apply|role|position|company|team|us\b)|what (interests|excites|attracts|draws|motivates) you|why .{0,40}\b(this (role|position|job|opportunity)|our (company|team|firm)))/i,
    answer: (f, ctx) => {
      if (!f.required) return { kind: 'skip', reason: 'optional motivation question', key: 'why_interested' };
      if ((f.type === 'textarea' || f.type === 'text') && ctx.coverLetter) return { kind: 'text', value: ctx.coverLetter.body, key: 'why_interested' };
      return { kind: 'unknown', reason: 'motivation question (no cover letter to answer it from)', key: 'why_interested' };
    },
  },
  {
    key: 'resume',
    test: /resume|résumé|\bcv\b|curriculum vitae/i,
    answer: (f, ctx) =>
      f.type === 'file'
        ? { kind: 'file', path: ctx.resumePath, key: 'resume' }
        : f.required
          ? { kind: 'unknown', reason: 'resume as pasted text', key: 'resume' }
          : { kind: 'skip', reason: 'optional pasted resume', key: 'resume' },
  },
  // marketing channels (WhatsApp, texts, newsletters): always No, the most privacy-preserving answer
  {
    key: 'marketing_opt_in',
    test: /whatsapp|opt[- ]?in to (receive|get)|(receive|get) (text|sms|marketing)|marketing (communications|emails|messages)|newsletter/i,
    answer: (f) => {
      if (f.type === 'checkbox' && !f.group) return { kind: 'check', value: false, key: 'marketing_opt_in' };
      if (f.type === 'select' || f.type === 'radio') return yesNo(f, false, 'marketing_opt_in');
      // A text box ("Phone number (WhatsApp)") or a channel list is a different question: never "No".
      return f.required ? { kind: 'unknown', reason: 'mentions a messaging channel; not a yes/no question', key: 'marketing_opt_in' } : { kind: 'skip', reason: 'optional', key: 'marketing_opt_in' };
    },
  },
  // contact
  { key: 'first_name', test: /first name|given name|legal first/i, answer: (f, c) => text(c.config.profile.contact.legal_first_name, 'first_name', f) },
  { key: 'last_name', test: /last name|surname|family name|legal last/i, answer: (f, c) => text(c.config.profile.contact.legal_last_name, 'last_name', f) },
  { key: 'preferred_name', test: /preferred (first )?name|nickname/i, answer: (f, c) => text(c.config.profile.contact.preferred_name, 'preferred_name', f) },
  {
    key: 'full_name',
    test: /^\s*(full |legal )?name\b|your name|full (legal )?name|legal name/i,
    answer: (f, c) => text(`${c.config.profile.contact.legal_first_name} ${c.config.profile.contact.legal_last_name}`, 'full_name', f),
  },
  { key: 'email', test: /e-?mail/i, answer: (f, c) => text(c.config.profile.contact.email, 'email', f) },
  { key: 'phone', test: /phone|mobile|cell/i, answer: (f, c) => text(c.config.profile.contact.phone, 'phone', f) },
  { key: 'linkedin', test: /linkedin/i, answer: (f, c) => text(c.config.profile.contact.linkedin_url, 'linkedin', f) },
  { key: 'github', test: /github/i, answer: (f, c) => text(c.config.profile.contact.github_url, 'github', f) },
  { key: 'website', test: /portfolio|personal (web)?site|website/i, answer: (f, c) => text(c.config.profile.contact.portfolio_url ?? c.config.profile.contact.github_url, 'website', f) },
  {
    key: 'position_applied',
    test: /(what|which) (full[- ]time )?(job|position|role)\(?s?\)? (are you|you are) applying|position applied for|job title applying/i,
    answer: (f, c) => text(c.jobTitle, 'position_applied', f),
  },
  {
    key: 'country',
    test: /^country$|^country of residence$|(which|what|select the) country (where |in which |do )?you (currently )?(reside|live)|country (where|in which) you (currently )?(reside|live)/i,
    answer: (f, c) => countryOption(f, c.config.profile.current_location.country),
  },
  {
    // Where the person expects to work: the country they live in (answers.yaml covers authorization there only).
    key: 'work_country',
    test: /countr(y|ies) (that )?you (anticipate|plan|expect|intend) (to )?(be )?work(ing)? in/i,
    answer: (f, c) => countryOption(f, c.config.profile.current_location.country),
  },
  {
    key: 'plan_remote',
    test: /(do|would) you (plan|intend|prefer|want) to work remote(ly)?|plan to work from a remote location/i,
    answer: (f, c) => {
      const preferred = answersOf(c.config).work_arrangement?.preferred;
      return yesNo(f, preferred ? preferred === 'remote' : undefined, 'plan_remote');
    },
  },
  {
    key: 'location',
    test: /^(current )?location( \(city\))?$|^(current )?city$|^city,? state$|where are you (currently )?(located|based)|(what|which) city( and state)? (do )?you (currently )?(reside|live)|city and state (do )?you (currently )?(reside|live)/i,
    answer: (f, c) => text(`${c.config.profile.current_location.city}, ${c.config.profile.current_location.state}`, 'location', f),
  },
  {
    key: 'current_company',
    test: /^(?!.*\bwhy\b)(.*((current|present|most recent)( or (most recent|previous|last|former))? (company|employer)|present employer))/i,
    answer: (f, c) => text(latestRole(c, f.label)?.company, 'current_company', f),
  },
  {
    key: 'current_title',
    test: /^(?!.*\bwhy\b)(.*((current|most recent)( or (most recent|previous|last|former))? (job )?title|current (role|position)))/i,
    answer: (f, c) => text(latestRole(c, f.label)?.title, 'current_title', f),
  },
  // screening: sponsorship before authorization ("authorized ... without sponsorship")
  {
    key: 'sponsorship',
    test: /(require|need|will you).{0,60}sponsor|sponsorship (is |will be )?required|visa sponsorship/i,
    answer: (f, c) => yesNo(f, answersOf(c.config).work_authorization.requires_sponsorship_now_or_future, 'sponsorship'),
  },
  {
    key: 'work_authorization',
    test: /authori[sz]ed to work|work authori[sz]ation|eligible to work|legally (able|permitted) to work|right to work/i,
    answer: (f, c) => yesNo(f, answersOf(c.config).work_authorization.authorized_to_work_in_us, 'work_authorization'),
  },
  { key: 'relocate', test: /relocat/i, answer: (f, c) => yesNo(f, answersOf(c.config).relocation?.willing_to_relocate, 'relocate') },
  {
    key: 'onsite',
    test: /(work|commute|report).{0,40}(on-?site|in (the |our )?office|hybrid)|(on-?site|hybrid).{0,30}(work|schedule|days)/i,
    answer: (f, c) => {
      const accepts = answersOf(c.config).work_arrangement?.accepts;
      return yesNo(f, accepts ? accepts.includes('onsite') || accepts.includes('hybrid') : undefined, 'onsite');
    },
  },
  { key: 'over_18', test: /18 years|age of 18|at least 18|over 18/i, answer: (f, c) => yesNo(f, answersOf(c.config).legal?.over_18, 'over_18') },
  { key: 'background_check', test: /background (check|screen)/i, answer: (f, c) => yesNo(f, answersOf(c.config).legal?.background_check_ok, 'background_check') },
  { key: 'drug_screen', test: /drug (test|screen)/i, answer: (f, c) => yesNo(f, answersOf(c.config).legal?.drug_screen_ok, 'drug_screen') },
  {
    key: 'non_compete',
    test: /non-?compete|non-?solicit|restrictive covenant/i,
    answer: (f, c) => yesNo(f, answersOf(c.config).legal?.bound_by_non_compete_or_non_solicit, 'non_compete'),
  },
  {
    key: 'previously_employed',
    test: /(previously|ever|formerly) (been )?(employed|worked) (for|at|by)|former employee/i,
    answer: (f, c) => yesNo(f, answersOf(c.config).legal?.previously_employed_by_company, 'previously_employed'),
  },
  {
    key: 'previously_applied',
    test: /(previously|ever) applied/i,
    answer: (f, c) => yesNo(f, answersOf(c.config).legal?.previously_applied_to_company, 'previously_applied'),
  },
  {
    key: 'salary',
    test: /salary|compensation|pay (expectation|range|requirement)|desired pay|expected (pay|wage)/i,
    answer: (f, c) => {
      const comp = answersOf(c.config).compensation;
      const value = comp?.expected_annual_salary_usd;
      if (!f.required && comp?.answer_only_if_required !== false) return { kind: 'skip', reason: 'optional salary left blank', key: 'salary' };
      if (value === undefined) return { kind: 'unknown', reason: 'no salary in answers.yaml', key: 'salary' };
      if (f.type === 'select' || f.type === 'radio') return pickRange(f, value, 'salary');
      return { kind: 'text', value: String(value), key: 'salary' };
    },
  },
  {
    key: 'start_date',
    test: /^(?!.*\b(month|year)\b)(.*(start date|when can you start|available to start|availability|notice period))/i,
    answer: (f, c) => {
      const a = answersOf(c.config).availability;
      if (f.type === 'date') return { kind: 'unknown', reason: 'start date needs a calendar date', key: 'start_date' };
      if (/notice/i.test(f.label) && a?.notice_period_weeks !== undefined) return { kind: 'text', value: `${a.notice_period_weeks} weeks`, key: 'notice_period' };
      return text(a?.start_date_answer, 'start_date', f);
    },
  },
  {
    key: 'years_experience',
    test: /years of (relevant |professional |qa |testing |work )?experience|how many years/i,
    answer: (f, c) => {
      const e = answersOf(c.config).experience;
      if (f.type === 'number') return { kind: 'unknown', reason: 'numeric years field (answers.yaml says not to guess a number)', key: 'years_experience' };
      if ((f.type === 'select' || f.type === 'radio') && e?.years_qa_for_ranges !== undefined) return pickRange(f, e.years_qa_for_ranges, 'years_experience');
      return text(e?.years_qa_text, 'years_experience', f);
    },
  },
  {
    key: 'how_did_you_hear',
    test: /how did you (hear|find|learn)|where did you (hear|find)|referral source|^source$/i,
    answer: (f, c) => {
      const h = answersOf(c.config).how_did_you_hear;
      const bucket = c.source === 'google_jobs' ? 'google_jobs' : c.source === 'gmail_alert' ? 'linkedin_alert' : c.source === 'manual' ? 'default' : 'ats_board';
      const wanted = h?.by_source?.[bucket] ?? h?.default;
      if (!wanted) return { kind: 'unknown', reason: 'no how_did_you_hear in answers.yaml', key: 'how_did_you_hear' };
      if (f.type !== 'select' && f.type !== 'radio') return { kind: 'text', value: wanted, key: 'how_did_you_hear' };
      const opts = f.options ?? [];
      const companySite = /company (web)?site|careers? (page|site|website)|company careers|corporate (web)?site|our website/i;
      const match =
        opts.find((o) => o.toLowerCase() === wanted.toLowerCase()) ??
        opts.find((o) => (/google/i.test(wanted) ? /google/i.test(o) : companySite.test(o) || /website/i.test(o))) ??
        opts.find((o) => /^other\b/i.test(o));
      return match ? { kind: 'option', value: match, key: 'how_did_you_hear' } : { kind: 'unknown', reason: `no option like "${wanted}"`, key: 'how_did_you_hear' };
    },
  },
  // education: only what answers.yaml says, which is copied from the resume
  { key: 'school', test: /^(school|university|college|school name|name of (school|university|college))$/i, answer: (f, c) => educationAnswer(f, answersOf(c.config).education?.school, 'school') },
  { key: 'degree', test: /^(degree|degree type|highest (level of )?(degree|education)( (earned|completed|obtained))?)$/i, answer: (f, c) => educationAnswer(f, answersOf(c.config).education?.degree, 'degree') },
  { key: 'discipline', test: /^(discipline|major|field of study|area of study)$/i, answer: (f, c) => educationAnswer(f, answersOf(c.config).education?.discipline, 'discipline') },
  // EEO: always decline (answers.yaml), never guessed
  { key: 'eeo_gender', test: /gender|sex\b/i, answer: (f) => decline(f, 'eeo_gender') },
  { key: 'eeo_hispanic', test: /hispanic|latino/i, answer: (f) => decline(f, 'eeo_hispanic') },
  { key: 'eeo_race', test: /race|ethnic/i, answer: (f) => decline(f, 'eeo_race') },
  { key: 'eeo_veteran', test: /veteran|military/i, answer: (f) => decline(f, 'eeo_veteran') },
  { key: 'eeo_disability', test: /disabilit/i, answer: (f) => decline(f, 'eeo_disability') },
  { key: 'eeo_orientation', test: /sexual orientation|lgbt/i, answer: (f) => decline(f, 'eeo_orientation') },
  { key: 'pronouns', test: /pronoun/i, answer: (f) => decline(f, 'pronouns') },
  // consent: only with an explicit opt-in in answers.yaml
  {
    key: 'consent',
    // Only about privacy, personal data or terms. "I understand this role is on-site 5 days" or "Do you acknowledge
    // the salary range?" are questions about the job, and go to the person.
    test: /^(?=.*\b(privacy|personal (data|information)|data protection|data processing|terms (and|&) conditions|terms of (service|use)|arbitration|gdpr|ccpa|candidate (privacy|data))\b).*\b(consent|agree|acknowledge|understand|accept|confirm|permission|read)/i,
    answer: (f, c) => {
      if (answersOf(c.config).consent?.data_processing !== true) {
        return f.required
          ? { kind: 'unknown', reason: 'consent box: set consent.data_processing: true in answers.yaml to allow', key: 'consent' }
          : { kind: 'skip', reason: 'optional consent left unticked', key: 'consent' };
      }
      if (pickable(f)) {
        const option = f.options?.find((o) => /^(yes|i (confirm|acknowledge|agree|understand|accept)|confirm(ed)?|acknowledged?|agreed?|accept(ed)?)\b/i.test(o.trim()));
        return option ? { kind: 'option', value: option, key: 'consent' } : { kind: 'unknown', reason: 'no agreeing option', key: 'consent' };
      }
      return { kind: 'check', value: true, key: 'consent' };
    },
  },
];

export function answerField(field: FormField, ctx: AnswerContext): Answer {
  const label = field.label.replace(/\s*\*\s*$/, '').trim();
  const rule = RULES.find((r) => r.test.test(label));
  if (!rule) {
    return field.required
      ? { kind: 'unknown', reason: 'question not covered by answers.yaml' }
      : { kind: 'skip', reason: 'optional, not covered by answers.yaml' };
  }
  let answer = rule.answer(field, ctx);
  // A rule that produced text can't tick a box ("Current role" checkbox next to a job-title field).
  if (answer.kind === 'text' && field.type === 'checkbox') {
    answer = field.required ? { kind: 'unknown', reason: 'checkbox, not a text question', key: rule.key } : { kind: 'skip', reason: 'checkbox, not a text question', key: rule.key };
  }
  // A rule may produce an option for a select; make sure it exists verbatim.
  if (answer.kind === 'option' && !field.options?.includes(answer.value)) {
    return { kind: 'unknown', reason: `option "${answer.value}" not offered`, key: rule.key };
  }
  return answer;
}
