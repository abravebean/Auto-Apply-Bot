import { describe, expect, it } from 'vitest';
import type { MasterResume, Rules } from '../../src/config/schema.ts';
import type { TailoredResume } from '../../src/tailoring/types.ts';
import { fromMaster, validateResume } from '../../src/tailoring/validator.ts';

// A fictional master shaped like a real one, with the kinds of rules a user sets.
const master: MasterResume = {
  contact: { name: 'Jordan Example', location: 'Austin, TX', phone: '(555) 010-0100', email: 'jordan@example.com' },
  summaries: [
    { id: 'sum-a', approved: true, text: 'QA engineer with 2 years of testing.' },
    { id: 'sum-b', approved: false, text: 'Draft summary not yet approved.' },
  ],
  skills: [
    { category: 'Programming', items: ['JavaScript', 'SQL'] },
    { category: 'Test Automation', items: ['Playwright', 'Selenium WebDriver'] },
  ],
  experience: [
    {
      id: 'acme',
      title: 'QA Engineer',
      company: 'Acme Payments',
      location: 'Austin, TX',
      start: '2024-06',
      end: 'present',
      bullets: [
        { id: 'acme-1', text: 'Automated 40 regression checks with Playwright' },
        { id: 'acme-2', text: 'Validated payment records with SQL' },
      ],
    },
    {
      id: 'bank',
      title: 'Associate Software Engineer',
      company: 'Big Bank',
      location: null,
      start: '2022-01',
      end: '2024-05',
      bullets: [{ id: 'bank-1', text: 'Tested REST APIs with Postman' }],
    },
  ],
  projects: [{ id: 'proj', name: 'Test Bench', url: 'github.com/x/y', bullets: [{ id: 'proj-1', text: 'Built 50 Playwright tests' }] }],
  certifications: ['ISTQB Certified Tester Foundation Level (CTFL)'],
  education: [{ line: 'Example Bootcamp (Coursework)' }],
};

const rules: Rules['resume_rules'] = {
  required_education_line: 'Example Bootcamp (Coursework)',
  locked_titles: { bank: 'Associate Software Engineer' },
  forbidden_titles_for: { bank: ['SDET'] },
  forbidden_terms: ['TestNG', 'JUnit', 'Cucumber'],
  forbidden_patterns: ['p95', 'repeat defects from 10 to 3'],
  forbid_degree_claims: true,
  max_pages: 1,
};

const rulesOf = (r: TailoredResume) => validateResume(r, master, rules).map((v) => v.rule);

describe('validateResume', () => {
  it('accepts a resume built only from the master', () => {
    expect(validateResume(fromMaster(master), master, rules)).toEqual([]);
  });

  it('accepts a subset of bullets in a different order', () => {
    const r = fromMaster(master);
    r.experience[0]!.bullets.reverse();
    r.experience[0]!.bullets.pop();
    expect(rulesOf(r)).toEqual([]);
  });

  it('blocks a bullet whose wording was changed, even slightly', () => {
    const r = fromMaster(master);
    r.experience[0]!.bullets[0]!.text = 'Automated 400 regression checks with Playwright';
    expect(rulesOf(r)).toEqual(['untraceable_bullet']);
  });

  it('blocks an invented bullet', () => {
    const r = fromMaster(master);
    r.experience[0]!.bullets.push({ id: 'acme-9', text: 'Led a team of 10 SDETs' });
    expect(rulesOf(r)).toContain('untraceable_bullet');
  });

  it('blocks moving a bullet to a different job', () => {
    const r = fromMaster(master);
    r.experience[1]!.bullets.push({ id: 'acme-1', text: 'Automated 40 regression checks with Playwright' });
    expect(rulesOf(r)).toContain('untraceable_bullet');
  });

  it('blocks relabeling a locked title', () => {
    const r = fromMaster(master);
    r.experience[1]!.title = 'SDET';
    expect(rulesOf(r)).toEqual(expect.arrayContaining(['role_mismatch', 'locked_title', 'forbidden_title']));
  });

  it('blocks a skill that is not in the master', () => {
    const r = fromMaster(master);
    r.skills[1]!.items.push('Cypress');
    expect(rulesOf(r)).toEqual(['untraceable_skill']);
  });

  it('blocks forbidden tools anywhere in the text', () => {
    const r = fromMaster(master);
    r.skills[1]!.items.push('JUnit');
    expect(rulesOf(r)).toEqual(expect.arrayContaining(['untraceable_skill', 'forbidden_term']));
  });

  it('blocks forbidden metrics', () => {
    const r = fromMaster(master);
    r.summary = { id: 'sum-a', text: 'Reduced repeat defects from 10 to 3 and cut p95 latency.' };
    expect(rulesOf(r)).toEqual(expect.arrayContaining(['untraceable_summary', 'forbidden_pattern']));
  });

  it('blocks an unapproved summary', () => {
    const r = fromMaster(master);
    r.summary = { id: 'sum-b', text: 'Draft summary not yet approved.' };
    expect(rulesOf(r)).toEqual(['untraceable_summary']);
  });

  it('requires the education line exactly, and nothing else', () => {
    const r = fromMaster(master);
    r.education = ['Example Bootcamp'];
    expect(rulesOf(r)).toEqual(['education_line']);
  });

  it('blocks any degree claim', () => {
    const r = fromMaster(master);
    r.education = ['Example Bootcamp (Coursework)', "Bachelor's Degree in Computer Science"];
    expect(rulesOf(r)).toEqual(expect.arrayContaining(['education_line', 'degree_claim']));
  });

  // From /code-review: these all slipped past the degree check.
  it.each(['B.S. in Computer Science', 'M.S. Software Engineering', 'Bachelors in CS', 'Masters in CS', 'BS in Computer Science', "Master’s degree"])(
    'blocks the degree claim "%s"',
    (claim) => {
      const r = fromMaster(master);
      r.education = ['Example Bootcamp (Coursework)', claim];
      expect(rulesOf(r)).toEqual(expect.arrayContaining(['degree_claim']));
    },
  );

  it('does not treat "masters new tools" as a degree claim', () => {
    const m: MasterResume = { ...master, summaries: [{ id: 'sum-a', approved: true, text: 'Masters new tools quickly.' }] };
    expect(validateResume(fromMaster(m), m, rules)).toEqual([]);
  });

  it('detects forbidden terms that start or end with a symbol (C++, C#, .NET)', () => {
    const symbolRules = { ...rules, forbidden_terms: ['C++', 'C#', '.NET'] };
    for (const term of ['C++', 'C#', '.NET']) {
      const m: MasterResume = { ...master, skills: [{ category: 'Programming', items: [term, 'Java'] }] };
      expect(validateResume(fromMaster(m), m, symbolRules).map((v) => v.rule)).toEqual(['forbidden_term']);
    }
  });

  it('requires every job from the master, so there are no unexplained gaps', () => {
    const r = fromMaster(master);
    r.experience.pop();
    expect(rulesOf(r)).toEqual(['missing_role']);
  });

  it('blocks changed contact details', () => {
    const r = fromMaster(master);
    r.contact = { ...r.contact, email: 'someone@else.com' };
    expect(rulesOf(r)).toEqual(['contact_mismatch']);
  });

  it('reports a master resume that itself breaks a rule', () => {
    const bad: MasterResume = { ...master, skills: [{ category: 'Tools', items: ['JUnit'] }] };
    expect(validateResume(fromMaster(bad), bad, rules).map((v) => v.rule)).toEqual(['forbidden_term']);
  });
});
