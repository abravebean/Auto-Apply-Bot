import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/load.ts';
import { findBlockers } from '../../src/ranking/blockers.ts';
import { rankJob, candidateFromConfig, type JobInput } from '../../src/ranking/score.ts';
import { classifyLines } from '../../src/ranking/sections.ts';
import { findSkills } from '../../src/ranking/skills.ts';

// The example profile: Playwright, TypeScript, JavaScript, SQL, PostgreSQL, Jira,
// Postman, GitHub Actions, Page Object Model; 2 years of experience.
const config = loadConfig('example');
const candidate = candidateFromConfig(config);

function job(description: string, overrides: Partial<JobInput> = {}): JobInput {
  return {
    title: 'QA Engineer',
    company: 'Acme',
    descriptionText: description,
    locationFit: 'dfw',
    locationRaw: 'Plano, TX',
    yearsMin: null,
    ...overrides,
  };
}

describe('findSkills', () => {
  it('recognizes tools by their common spellings', () => {
    const s = findSkills('Experience with Playwright, Postgres, REST APIs, CI/CD (GitHub Actions) and k8s.');
    expect([...s].sort()).toEqual(['api testing', 'ci/cd', 'github actions', 'kubernetes', 'playwright', 'postgresql']);
  });

  it('does not confuse Java with JavaScript, or Node.js with a "js" skill', () => {
    expect([...findSkills('JavaScript and Node.js')].sort()).toEqual(['javascript', 'node.js']);
    expect([...findSkills('Java 17 services')]).toEqual(['java']);
  });

  it('does not read SQL inside PostgreSQL or MySQL as plain SQL', () => {
    expect(findSkills('PostgreSQL').has('sql')).toBe(false);
  });
});

describe('classifyLines', () => {
  it('tags lines by the section heading above them', () => {
    const lines = classifyLines(
      [
        'About Us',
        'We are a fintech company.',
        'Responsibilities',
        '- Build Playwright tests',
        'Required Qualifications:',
        '- 3+ years of QA experience',
        'Nice to Have',
        '- Cypress',
        'Benefits',
        '- Health insurance and Docker stipend',
      ].join('\n'),
    );
    const ctx = (needle: string) => lines.find((l) => l.text.includes(needle))?.context;
    expect(ctx('Build Playwright')).toBe('other');
    expect(ctx('3+ years')).toBe('required');
    expect(ctx('Cypress')).toBe('preferred');
    expect(ctx('Health insurance')).toBe('ignore');
  });

  it('understands Verizon-style headings (curly apostrophes, trailing "...")', () => {
    const lines = classifyLines(
      'What you’ll be doing...\n- Write tests\nYou’ll need to have:\n- SQL\nEven better if you have:\n- Bachelor’s degree in Computer Science or related field.',
    );
    const ctx = (needle: string) => lines.find((l) => l.text.includes(needle))?.context;
    expect(ctx('Write tests')).toBe('other');
    expect(ctx('SQL')).toBe('required');
    expect(ctx('Bachelor')).toBe('preferred');
    expect(findBlockers(lines, { requiresSponsorship: false })).toEqual([]);
  });

  it('ignores company-overview boilerplate but keeps "About the role"', () => {
    const lines = classifyLines('Company Overview\nWe value people.\nAbout Fidelity\nFounded in 1946.\nAbout the Role\n- Write tests');
    const ctx = (needle: string) => lines.find((l) => l.text.includes(needle))?.context;
    expect(ctx('We value people')).toBe('ignore');
    expect(ctx('Founded')).toBe('ignore');
    expect(ctx('Write tests')).toBe('other');
  });

  it('treats a line that says "preferred" or "a plus" as preferred anywhere', () => {
    const lines = classifyLines('Requirements\n- SQL\n- Experience with Docker is a plus');
    expect(lines.find((l) => l.text.includes('Docker'))?.context).toBe('preferred');
    expect(lines.find((l) => l.text.includes('SQL'))?.context).toBe('required');
  });
});

describe('findBlockers', () => {
  const blockers = (text: string, requiresSponsorship = false) =>
    findBlockers(classifyLines(text), { requiresSponsorship }).map((b) => b.kind);

  it.each([
    ["Bachelor's degree in Computer Science required", ['degree']],
    ['BS in Computer Science or related field', ['degree']],
    ["Bachelor's degree or equivalent experience", []],
    ["Bachelor's degree in CS or equivalent work experience", []],
    ["Bachelor's degree preferred", []],
    ['Degree in CS, or 4 years of relevant experience in lieu of a degree', []],
    // Real Google Jobs text (run-on paragraphs, missing spaces) misjudged on the second run:
    ["1-3 years Quality Assurance experience, or a bachelor's degree in Computer Science or other technology field", []],
    ['Skills/background neededNo experience or degree required. A willingness to learn.', []],
    ['Bachelor’s degree in Computer Science, Engineering, or at least two years of work experience in a quality assurance role', []],
    ['Working knowledge of WMS systems. Bachelor’s degree or equivalent experience. Active Secret clearance a plus.', []],
    ['Build REST API tests in Postman. You will join a growing team. Bachelor’s degree in Computer Science required.', ['degree']],
    ["Master's degree in Computer Science or closely related field", ['degree']],
    ['Proficient with MS Office and MS Word.', []],
    ['A drive to learn and master new technologies and techniques.', []],
    ['A degree is helpful but not essential.', []],
    ["Bachelor's Degree, or Associate's Degree plus 6 plus years of experience, or High School Diploma plus 8 years", []],
    ['MS or BS in Computer Science.', ['degree']],
    ['Master’s degree in Engineering required.', ['degree']],
    // Real postings that were misjudged on the first live run:
    ["Bachelor's degree or four or more years of work experience.", []], // Verizon
    ['We are a privately held company that places a high degree of value in our people', []], // Fidelity
    ['- Bachelor’s degree or greater is required', ['degree']], // Fidelity (curly apostrophe)
    ['Active Secret security clearance required', ['clearance']],
    ['Must be able to obtain a Top Secret clearance', ['clearance']],
    ['Must be a U.S. citizen', ['citizenship']],
    ['U.S. citizenship is required for this role', ['citizenship']],
    ['Applicants must be authorized to work in the US without sponsorship', []],
    ['We are unable to sponsor visas for this role', []],
  ])('%s → %j', (text, expected) => {
    expect(blockers(text)).toEqual(expected);
  });

  it.each([
    'This is an entry-level role with full training provided, so no prior testing experience is needed.',
    'Beginner-friendly Software QA Tester, work from home, no experience required!',
  ])('flags job-spam wording as suspicious: %s', (text) => {
    expect(blockers(text)).toEqual(['suspicious']);
  });

  it('flags "no sponsorship" only for someone who needs sponsorship', () => {
    expect(blockers('We are unable to sponsor visas for this role', true)).toEqual(['sponsorship']);
  });

  it('ignores degree text in the EEO/about boilerplate', () => {
    expect(blockers("About Us\nOur founders hold a Bachelor's degree required by nobody.\nBenefits\n- Tuition help")).toEqual([]);
  });

  it('quotes only the offending sentence from a run-on paragraph', () => {
    const [b] = findBlockers(classifyLines('We test payments. Bachelor’s degree in Computer Science required. Great benefits.'), {
      requiresSponsorship: false,
    });
    expect(b?.evidence).toBe('Bachelor’s degree in Computer Science required.');
  });

  it('quotes the line it found as evidence', () => {
    const [b] = findBlockers(classifyLines("Requirements\n- Bachelor's degree in Computer Science required"), {
      requiresSponsorship: false,
    });
    expect(b?.evidence).toBe("- Bachelor's degree in Computer Science required");
  });
});

describe('rankJob', () => {
  const strong = [
    'Responsibilities',
    '- Automate regression tests with Playwright and TypeScript',
    '- Validate payments data with SQL against PostgreSQL',
    'Requirements',
    '- 2+ years of QA experience',
    '- Playwright, JavaScript, SQL, Jira',
    '- CI/CD with GitHub Actions',
    'Nice to have',
    '- Cypress',
    'We are a fintech payments company serving banks and lenders.',
  ].join('\n');

  it('scores a close match high, with every component explained', () => {
    const r = rankJob(job(strong, { yearsMin: 2 }), candidate, config);
    expect(r.breakdown).toMatchObject({ seniority: 20, domain: 15, location: 15, title: 10 });
    expect(r.breakdown.skills).toBeGreaterThanOrEqual(30);
    expect(r.score).toBeGreaterThanOrEqual(80);
    expect(r.decision).toBe('auto');
    expect(r.matchedSkills).toEqual(expect.arrayContaining(['playwright', 'sql', 'jira']));
    expect(r.missingSkills.map((m) => m.name)).toContain('cypress');
    expect(r.reasons).toHaveLength(3);
    expect(r.gaps.join(' ')).toMatch(/cypress/i);
  });

  it('loses seniority points per missing year and flags senior roles', () => {
    const r = rankJob(job(strong, { yearsMin: 5, title: 'Senior QA Engineer' }), candidate, config);
    expect(r.breakdown.seniority).toBeLessThan(10);
    expect(r.seniorFlag).toBe(true);
    expect(r.gaps.join(' ')).toMatch(/5\+ years/);
  });

  it('gives no location points outside the target area and skips the job', () => {
    const r = rankJob(job(strong, { locationFit: 'other', locationRaw: 'Columbus, OH' }), candidate, config);
    expect(r.breakdown.location).toBe(0);
    expect(r.decision).toBe('skip');
  });

  it('sends a high scorer with a hard blocker to review, never auto', () => {
    const r = rankJob(job(`${strong}\nRequirements\n- Active Secret clearance required`, { yearsMin: 2 }), candidate, config);
    expect(r.score).toBeGreaterThanOrEqual(80);
    expect(r.blockers.map((b) => b.kind)).toEqual(['clearance']);
    expect(r.decision).toBe('review');
  });

  it('scores a weak match below the review threshold', () => {
    const weak = 'Requirements\n- 7+ years of experience with C#, .NET, Appium, JMeter and Azure DevOps';
    const r = rankJob(job(weak, { yearsMin: 7, title: 'Lead SDET' }), candidate, config);
    expect(r.score).toBeLessThan(60);
    expect(r.decision).toBe('skip');
  });

  it('never auto-applies to a senior-flagged role, even with a high score', () => {
    // Real case: a Lead SDET asking 5+ years scored 80 on skills/domain/location alone.
    const noGaps = strong.replace('Nice to have\n- Cypress\n', '');
    const r = rankJob(job(noGaps, { yearsMin: 5, title: 'Lead SDET' }), candidate, config);
    expect(r.score).toBeGreaterThanOrEqual(80);
    expect(r.seniorFlag).toBe(true);
    expect(r.decision).toBe('review');
  });

  it('gives full title credit to SDET spelled out', () => {
    const r = rankJob(job(strong, { yearsMin: 2, title: 'Software Engineer in Test' }), candidate, config);
    expect(r.breakdown.title).toBe(10);
  });

  it('never auto-applies when no company application page was found', () => {
    const r = rankJob(job(strong, { yearsMin: 2, applyResolved: false }), candidate, config);
    expect(r.score).toBeGreaterThanOrEqual(80);
    expect(r.decision).toBe('review');
    expect(r.gaps.join(' ')).toMatch(/no company application page/i);
  });

  it('scales skill points down when a posting names very few tools', () => {
    // Real case: a 450-character snippet naming only Playwright scored 40/40.
    const r = rankJob(job('Remote QA Automation Engineer. Work with Playwright.'), candidate, config);
    expect(r.breakdown.skills).toBeLessThanOrEqual(15);
  });

  it('is deterministic', () => {
    const a = rankJob(job(strong, { yearsMin: 2 }), candidate, config);
    const b = rankJob(job(strong, { yearsMin: 2 }), candidate, config);
    expect(a).toEqual(b);
  });
});

describe('candidateFromConfig', () => {
  it('derives skills only from the master resume, never from elsewhere', () => {
    expect(candidate.skills.has('playwright')).toBe(true);
    expect(candidate.skills.has('docker')).toBe(false);
    expect(candidate.years).toBe(2);
  });
});
