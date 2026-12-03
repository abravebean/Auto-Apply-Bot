import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/load.ts';
import { answerField, type AnswerContext } from '../../src/apply/questions.ts';
import { writeCoverLetter } from '../../src/tailoring/cover-letter.ts';
import { selectResume } from '../../src/tailoring/select.ts';
import { resumeText } from '../../src/tailoring/validator.ts';

const config = loadConfig('example');
const { resume } = selectResume(config.master, { title: 'QA Engineer', descriptionText: 'Playwright and API testing' }, { maxBulletsPerRole: 5 });
const letter = writeCoverLetter(resume, { company: 'Acme  Corp', title: 'QA Engineer' });

describe('writeCoverLetter', () => {
  it('uses only lines from the resume, plus the job title and company', () => {
    const allowed = resumeText(resume);
    const framing = [
      /^Dear Acme Corp Hiring Team,$/,
      /^I am applying for the QA Engineer position at Acme Corp\.$/,
      /^Highlights from my experience:$/,
      /^My resume is attached\. Thank you for your time and consideration\.$/,
      /^Sincerely,$/,
    ];
    for (const line of letter.text.split('\n').filter(Boolean)) {
      if (framing.some((re) => re.test(line))) continue;
      const core = line.replace(/^- /, '').replace(/ \([^()]+, [^()]+\)$/, '').split(' · ')[0]!;
      expect(allowed, `"${line}" is not from the resume`).toContain(core);
    }
  });
  it('lists the most relevant bullets, at most three, naming the role each came from', () => {
    const points = letter.body.split('\n').filter((l) => l.startsWith('- '));
    expect(points.length).toBeGreaterThan(0);
    expect(points.length).toBeLessThanOrEqual(3);
    const first = resume.experience.find((e) => e.bullets.length)!;
    expect(points[0]).toBe(`- ${first.bullets[0]!.text} (${first.title}, ${first.company})`);
  });
  it('signs with the resume’s own name and contact details', () => {
    expect(letter.text).toContain(`Sincerely,\n${resume.contact.name}\n${resume.contact.email}`);
    expect(letter.body).not.toMatch(/Dear|Sincerely/);
  });
});

describe('answering with the cover letter', () => {
  const ctx: AnswerContext = { config, resumePath: '/r.pdf', source: 'greenhouse', coverLetter: { ...letter, path: '/cl.pdf' } };
  const ask = (label: string, type: 'textarea' | 'file' | 'text', required = true) => answerField({ label, type, required }, ctx);

  it('fills a required cover letter: the PDF for an upload, the text for a box', () => {
    expect(ask('Cover Letter', 'file')).toMatchObject({ kind: 'file', path: '/cl.pdf' });
    expect(ask('Cover letter', 'textarea')).toMatchObject({ kind: 'text', value: letter.text });
  });
  it('leaves an optional cover letter alone', () => {
    expect(ask('Cover Letter', 'file', false).kind).toBe('skip');
  });
  it('answers a required "why are you interested" question with the letter body', () => {
    expect(ask('Why are you interested in working at Acme or in consulting?', 'textarea')).toMatchObject({ kind: 'text', value: letter.body });
    expect(ask('What interests you about this role?', 'textarea').kind).toBe('text');
    expect(ask('Why do you want to join our team?', 'text').kind).toBe('text');
  });
  it('does not use it for questions that ask for other facts', () => {
    expect(ask('Why are you leaving your current role?', 'textarea').kind).toBe('unknown');
    expect(ask('Please explain any gaps in employment. Why?', 'textarea').kind).toBe('unknown');
  });
  it('still sends the job to the person when no letter could be built', () => {
    const bare = { ...ctx, coverLetter: undefined };
    expect(answerField({ label: 'Cover Letter', type: 'file', required: true }, bare).kind).toBe('unknown');
    expect(answerField({ label: 'Why are you interested in this role?', type: 'textarea', required: true }, bare).kind).toBe('unknown');
  });
});
