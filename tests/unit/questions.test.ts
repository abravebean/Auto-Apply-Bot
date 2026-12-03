import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/load.ts';
import { answerField, type FormField } from '../../src/apply/questions.ts';

// Example profile: Jordan Example, authorized, no sponsorship, salary 75000 only if required.
const config = loadConfig('example');
const ctx = { config, resumePath: '/tmp/resume.pdf', source: 'google_jobs' as const };

const text = (label: string, extra: Partial<FormField> = {}): FormField => ({ label, type: 'text', required: true, ...extra });
const select = (label: string, options: string[], extra: Partial<FormField> = {}): FormField => ({
  label,
  type: 'select',
  required: true,
  options,
  ...extra,
});

describe('answerField: identity and contact', () => {
  it.each([
    ['First Name', 'Jordan'],
    ['Last Name', 'Example'],
    ['Full name', 'Jordan Example'],
    ['Email', 'jordan@example.com'],
    ['Phone', '(555) 010-0100'],
    ['LinkedIn Profile', 'https://linkedin.com/in/jordan-example'],
    ['GitHub URL', 'https://github.com/jordan-example'],
    ['Current location', 'Austin, TX'],
    ['Current company', 'Acme Payments'],
  ])('%s → %s', (label, value) => {
    expect(answerField(text(label), ctx)).toMatchObject({ kind: 'text', value });
  });

  it('attaches the tailored resume to a resume upload', () => {
    expect(answerField({ label: 'Resume/CV', type: 'file', required: true }, ctx)).toEqual({
      kind: 'file',
      path: '/tmp/resume.pdf',
      key: 'resume',
    });
  });
});

describe('answerField: questions seen on real forms', () => {
  it('answers "full legal name" phrased as a question', () => {
    expect(answerField(text('Please state your full legal name:'), ctx)).toMatchObject({ kind: 'text', value: 'Jordan Example' });
  });

  it('answers "which job are you applying for" with the posting title', () => {
    expect(answerField(text('What full time job(s) are you applying for?'), { ...ctx, jobTitle: 'Test Automation Engineer' })).toMatchObject({
      kind: 'text',
      value: 'Test Automation Engineer',
    });
    expect(answerField(text('What position are you applying for?'), ctx)).toMatchObject({ kind: 'unknown' }); // no title known
  });
});

describe('answerField: screening questions', () => {
  it('answers work authorization and sponsorship from answers.yaml', () => {
    expect(answerField(select('Are you legally authorized to work in the United States?', ['Yes', 'No']), ctx)).toMatchObject({
      kind: 'option',
      value: 'Yes',
    });
    expect(
      answerField(select('Will you now or in the future require sponsorship for employment visa status?', ['Yes', 'No']), ctx),
    ).toMatchObject({ kind: 'option', value: 'No' });
  });

  it.each([
    ['Are you willing to relocate?', 'Yes'],
    ['Are you at least 18 years of age?', 'Yes'],
    ['Are you willing to undergo a background check?', 'Yes'],
    ['Have you previously been employed by this company?', 'No'],
    ['Are you bound by a non-compete agreement?', 'No'],
    ['Are you able to work on-site in our Plano office 3 days a week?', 'Yes'],
  ])('%s → %s', (label, value) => {
    expect(answerField(select(label, ['Yes', 'No']), ctx)).toMatchObject({ kind: 'option', value });
  });

  it('leaves optional salary blank but answers it when required', () => {
    expect(answerField(text('Desired salary', { required: false }), ctx)).toMatchObject({ kind: 'skip' });
    expect(answerField(text('Desired salary'), ctx)).toMatchObject({ kind: 'text', value: '75000' });
  });

  it('answers years of experience in text, picks the matching range, and never guesses a bare number', () => {
    expect(answerField(text('How many years of QA experience do you have?'), ctx)).toMatchObject({ kind: 'text', value: 'Nearly 3 years' });
    expect(answerField(select('Years of experience', ['0-1', '2-3', '4-5', '6+']), ctx)).toMatchObject({ kind: 'option', value: '2-3' });
    expect(answerField(text('Years of experience', { type: 'number' }), ctx)).toMatchObject({ kind: 'unknown' });
  });

  it('picks "how did you hear" by where the job was found', () => {
    expect(answerField(select('How did you hear about us?', ['LinkedIn', 'Google', 'Company website', 'Other']), ctx)).toMatchObject({
      kind: 'option',
      value: 'Google',
    });
    expect(
      answerField(select('How did you hear about us?', ['LinkedIn', 'Indeed', 'Careers page', 'Other']), { ...ctx, source: 'greenhouse' }),
    ).toMatchObject({ kind: 'option', value: 'Careers page' });
  });
});

describe('answerField: EEO and consent', () => {
  it.each([
    ['Gender', ['Male', 'Female', 'Decline To Self Identify'], 'Decline To Self Identify'],
    ['Race', ['White', 'Asian', 'I don’t wish to answer'], 'I don’t wish to answer'],
    ['Veteran Status', ['I am a veteran', 'I am not a veteran', 'I prefer not to answer'], 'I prefer not to answer'],
    ['Disability Status', ['Yes', 'No', "I don't wish to answer"], "I don't wish to answer"],
  ])('declines %s', (label, options, value) => {
    expect(answerField(select(label, options), ctx)).toMatchObject({ kind: 'option', value });
  });

  it('does not guess an EEO answer when there is no decline option', () => {
    expect(answerField(select('Gender', ['Male', 'Female']), ctx)).toMatchObject({ kind: 'unknown' });
  });

  it('never ticks a required consent box unless the user opted in', () => {
    const consent: FormField = { label: 'I consent to the processing of my personal data', type: 'checkbox', required: true };
    expect(answerField(consent, ctx)).toMatchObject({ kind: 'unknown' });
    const optedIn = structuredClone(config);
    (optedIn.answers as Record<string, unknown>)['consent'] = { data_processing: true };
    expect(answerField(consent, { ...ctx, config: optedIn })).toMatchObject({ kind: 'check', value: true });
  });
});

describe('consent wording', () => {
  const optedIn = structuredClone(config);
  (optedIn.answers as Record<string, unknown>)['consent'] = { data_processing: true };
  it.each([
    'By submitting this application, you give us permission to store your personal information, and use it in the consideration of your fitness for the position.',
    'By submitting this application, you agree to our Terms of Service.',
    'I accept the terms and conditions',
  ])('recognizes "%s" as consent (ticked only after opting in)', (label) => {
    const f: FormField = { label, type: 'checkbox', required: true };
    expect(answerField(f, ctx)).toMatchObject({ kind: 'unknown', key: 'consent' });
    expect(answerField(f, { ...ctx, config: optedIn })).toMatchObject({ kind: 'check', value: true });
  });
});

describe('answerField: never guesses', () => {
  it('sends an unrecognized required question to review', () => {
    expect(answerField({ label: 'Describe a bug you found recently', type: 'textarea', required: true }, ctx)).toMatchObject({
      kind: 'unknown',
    });
  });

  it('leaves unrecognized optional fields blank', () => {
    expect(answerField(text('Favorite color', { required: false }), ctx)).toMatchObject({ kind: 'skip' });
  });

  it('does not fill a required cover letter when none was built from the resume', () => {
    expect(answerField({ label: 'Cover Letter', type: 'textarea', required: true }, ctx)).toMatchObject({ kind: 'unknown' });
    expect(answerField({ label: 'Cover Letter', type: 'file', required: false }, ctx)).toMatchObject({ kind: 'skip' });
  });

  it('reports an unknown when a yes/no question has no matching option', () => {
    expect(answerField(select('Are you legally authorized to work in the US?', ['Citizen', 'Green card', 'Visa']), ctx)).toMatchObject({
      kind: 'unknown',
    });
  });
});

describe('Greenhouse-style questions', () => {
  it('picks the person’s country, not a look-alike', () => {
    const f = select('Country', ['Afghanistan +93', 'United States Minor Outlying Islands +1', 'United States +1']);
    expect(answerField(f, ctx)).toMatchObject({ kind: 'option', value: 'United States +1' });
    expect(answerField(select('Please select the country where you currently reside.', ['Canada', 'US']), ctx)).toMatchObject({ value: 'US' });
  });
  it('answers city-and-state questions from the profile', () => {
    const { city, state } = config.profile.current_location;
    expect(answerField(text('If located in the US, in what city and state do you reside?'), ctx)).toMatchObject({ value: `${city}, ${state}` });
    expect(answerField(text('Location (City)'), ctx)).toMatchObject({ key: 'location' });
  });
  it('answers "current or previous employer" with the latest role', () => {
    const latest = config.master.experience.find((e) => e.end === 'present') ?? config.master.experience[0]!;
    expect(answerField(text('Who is your current or previous employer?'), ctx)).toMatchObject({ value: latest.company });
    expect(answerField(text('What is your current or previous job title?'), ctx)).toMatchObject({ value: latest.title });
  });
  it('declines marketing channels and never mistakes them for the email field', () => {
    expect(answerField(select('Do you opt-in to receive WhatsApp messages from Acme Recruiting?', ['Yes', 'No']), ctx)).toMatchObject({ value: 'No' });
    expect(answerField({ label: 'Send me marketing emails about future roles', type: 'checkbox', required: false }, ctx)).toMatchObject({ kind: 'check', value: false });
  });
});

describe('education, dates and confirmations', () => {
  const withEdu = structuredClone(config);
  (withEdu.answers as Record<string, unknown>)['education'] = { school: 'State University', degree: "Bachelor's" };
  (withEdu.answers as Record<string, unknown>)['consent'] = { data_processing: true };
  const eduCtx = { ...ctx, config: withEdu };

  it('answers education only from answers.yaml', () => {
    expect(answerField(select('Degree', ["Associate's Degree", "Bachelor's Degree", "Master's Degree"]), eduCtx)).toMatchObject({ value: "Bachelor's Degree" });
    expect(answerField(text('School'), eduCtx)).toMatchObject({ kind: 'text', value: 'State University' });
    expect(answerField(text('School'), ctx)).toMatchObject({ kind: 'unknown' }); // nothing on file: the person answers
    expect(answerField(select('Discipline', ['Economics']), eduCtx)).toMatchObject({ kind: 'unknown' });
  });
  it('does not answer a work-history date with the start-date answer', () => {
    expect(answerField(select('Start date month', ['January', 'February']), ctx).key).not.toBe('start_date');
  });
  it('never types text into a checkbox', () => {
    expect(answerField({ label: 'Current role', type: 'checkbox', required: false }, ctx)).toMatchObject({ kind: 'skip' });
  });
  it('confirms a required acknowledgement drop-down after opting in', () => {
    const f = select('Please confirm receipt of the above linked Global Data Privacy Notice and US Arbitration Agreement.', ['I confirm']);
    expect(answerField(f, eduCtx)).toMatchObject({ kind: 'option', value: 'I confirm' });
    expect(answerField(f, ctx)).toMatchObject({ kind: 'unknown' });
  });
});

describe('where the person will work', () => {
  it('answers "countries you anticipate working in" with their country', () => {
    const f: FormField = { label: 'Please select the country or countries you anticipate working in for the role in which you are applying.', type: 'checkbox', required: true, options: ['Canada', 'UK', 'US'] };
    expect(answerField(f, ctx)).toMatchObject({ kind: 'option', value: 'US' });
  });
  it('answers "do you plan to work remotely" from work_arrangement.preferred, and only when it is set', () => {
    const f = select('If this role offers the option to work from a remote location, do you plan to work remotely?', ['Yes', 'No']);
    const onsite = structuredClone(config);
    (onsite.answers as Record<string, unknown>)['work_arrangement'] = { preferred: 'onsite', accepts: ['onsite', 'remote'] };
    expect(answerField(f, { ...ctx, config: onsite })).toMatchObject({ value: 'No' });
    const unset = structuredClone(config);
    (unset.answers as Record<string, unknown>)['work_arrangement'] = { accepts: ['remote'] };
    expect(answerField(f, { ...ctx, config: unset }).kind).toBe('unknown');
  });
});

describe('code-review fixes', () => {
  const optedIn = structuredClone(config);
  (optedIn.answers as Record<string, unknown>)['consent'] = { data_processing: true };
  (optedIn.answers as Record<string, unknown>)['education'] = { degree: "Bachelor's" };
  const yes = { ...ctx, config: optedIn };

  it('never types "No" into a text box that mentions a messaging channel', () => {
    expect(answerField(text('Phone number (WhatsApp)'), ctx)).toMatchObject({ kind: 'unknown' });
    expect(answerField(text('Phone number (WhatsApp)', { required: false }), ctx)).toMatchObject({ kind: 'skip' });
  });
  it('treats statements about the job as questions for the person, even after opting in to consent', () => {
    expect(answerField({ label: 'I understand this role requires travel up to 50% of the time', type: 'checkbox', required: true }, yes).kind).toBe('unknown');
    expect(answerField(select('Do you acknowledge the salary range for this role is $90,000 - $110,000?', ['Yes', 'No']), yes).kind).toBe('unknown');
    expect(answerField({ label: 'I have read and agree to the Candidate Privacy Notice', type: 'checkbox', required: true }, yes)).toMatchObject({ kind: 'check', value: true });
  });
  it('answers "select all that apply" checkbox groups with an option', () => {
    const race: FormField = { label: 'Race', type: 'checkbox', group: true, required: true, options: ['Asian', 'White', "I don't wish to answer"] };
    expect(answerField(race, ctx)).toMatchObject({ kind: 'option', value: "I don't wish to answer" });
  });
  it('does not type an education answer into a plain drop-down that lacks it', () => {
    expect(answerField(select('Degree', ['Bachelors', 'Masters']), yes).kind).toBe('unknown');
    expect(answerField(select('Degree', ['Bachelors', 'Masters'], { required: false }), yes).kind).toBe('skip');
    expect(answerField({ label: 'Degree', type: 'select', required: true, combobox: true, options: [] }, yes)).toMatchObject({ kind: 'text', value: "Bachelor's" });
  });
});
