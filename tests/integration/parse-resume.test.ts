import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { launchBrowser } from '../../src/browser.ts';
import { loadConfig } from '../../src/config/load.ts';
import { MasterResumeSchema } from '../../src/config/schema.ts';
import { parseResume, pdfLines, textLines, toYearMonth, yearsOfExperience } from '../../src/onboard/parse-resume.ts';
import { renderPdf, resumeHtml } from '../../src/tailoring/render.ts';
import { fromMaster } from '../../src/tailoring/validator.ts';

const example = loadConfig('example');

describe('parseResume from a PDF', () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await launchBrowser();
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
  });

  it('recovers the example resume from its own one-page PDF, word for word', async () => {
    const { pdf } = await renderPdf(browser, resumeHtml(fromMaster(example.master)));
    const d = parseResume(await pdfLines(pdf));
    expect(d).toMatchObject({ name: 'Jordan Example', email: 'jordan@example.com', phone: '(555) 010-0100', location: 'Austin, TX' });
    expect(d.linkedin).toBe('linkedin.com/in/jordan-example');
    expect(d.master.summaries[0]!.text).toBe(example.master.summaries[0]!.text);
    expect(d.master.skills).toEqual(example.master.skills);
    expect(d.master.experience.map((e) => [e.title, e.company, e.location, e.start, e.end])).toEqual([
      ['QA Engineer', 'Acme Payments', 'Austin, TX', '2024-06', 'present'],
      ['QA Tester', 'Widget Labs', 'Remote', '2023-01', '2024-05'],
    ]);
    // Every bullet is the original text, including one that wrapped onto two lines in the PDF.
    expect(d.master.experience.flatMap((e) => e.bullets.map((b) => b.text))).toEqual(
      example.master.experience.flatMap((e) => e.bullets.map((b) => b.text)),
    );
    expect(d.master.certifications).toEqual(example.master.certifications);
    expect(d.master.education).toEqual(example.master.education);
    expect(MasterResumeSchema.safeParse(d.master).success).toBe(true);
  }, 60_000);
});

describe('parseResume from pasted text', () => {
  const resume = `Alex Rivera
Denver, CO • alex.rivera@example.com • 720-555-0142 • https://www.linkedin.com/in/alex-rivera/

SUMMARY
Data analyst with four years of reporting and dashboard work for retail and logistics teams.

TECHNICAL SKILLS
Analytics: SQL, Excel, Tableau, Power BI
Languages: Python; R

PROFESSIONAL EXPERIENCE
Senior Data Analyst | Northwind Retail | Denver, CO | Mar 2022 – Present
• Built 25 Tableau dashboards used by store operations in 140 locations
• Cut the weekly sales report from 6 hours to 20 minutes by automating it in
  Python and SQL
Data Analyst — Contoso Freight — 06/2020 - 02/2022
• Modeled delivery delays in Excel and Power BI for the regional ops team

PROJECTS
Bike share demand model | github.com/alex-rivera/bikes
• Forecast hourly demand with Python and scikit-learn

EDUCATION
University of Colorado Denver, B.S. Economics, 2020
Tableau Desktop Specialist certification
`;

  it('handles bullet glyphs, other separators, wrapped bullets and number dates', () => {
    const d = parseResume(textLines(resume));
    expect(d).toMatchObject({ name: 'Alex Rivera', email: 'alex.rivera@example.com', phone: '720-555-0142', location: 'Denver, CO', linkedin: 'linkedin.com/in/alex-rivera' });
    expect(d.master.skills).toEqual([
      { category: 'Analytics', items: ['SQL', 'Excel', 'Tableau', 'Power BI'] },
      { category: 'Languages', items: ['Python', 'R'] },
    ]);
    const [a, b] = d.master.experience;
    expect(a).toMatchObject({ title: 'Senior Data Analyst', company: 'Northwind Retail', location: 'Denver, CO', start: '2022-03', end: 'present' });
    expect(a!.bullets.map((x) => x.text)).toEqual([
      'Built 25 Tableau dashboards used by store operations in 140 locations',
      'Cut the weekly sales report from 6 hours to 20 minutes by automating it in Python and SQL',
    ]);
    expect(b).toMatchObject({ title: 'Data Analyst', company: 'Contoso Freight', location: null, start: '2020-06', end: '2022-02' });
    expect(d.master.projects).toEqual([
      { id: expect.any(String), name: 'Bike share demand model', url: 'github.com/alex-rivera/bikes', bullets: [{ id: expect.any(String), text: 'Forecast hourly demand with Python and scikit-learn' }] },
    ]);
    expect(d.master.education).toEqual([{ line: 'University of Colorado Denver, B.S. Economics, 2020' }]);
    expect(d.master.certifications).toEqual(['Tableau Desktop Specialist certification']);
    expect(d.warnings).toEqual([]);
    expect(MasterResumeSchema.safeParse(d.master).success).toBe(true);
  });

  it('joins skill lines that wrapped and keeps commas inside parentheses', () => {
    const d = parseResume(
      textLines('Pat Kim\npat@example.com\n\nSKILLS\nQA Methods: regression, test cases and\nscripts, mobile testing (iOS, Android), Agile\nTools: Jira\n'),
    );
    expect(d.master.skills).toEqual([
      { category: 'QA Methods', items: ['regression', 'test cases and scripts', 'mobile testing (iOS, Android)', 'Agile'] },
      { category: 'Tools', items: ['Jira'] },
    ]);
  });

  it('lists what it could not find instead of guessing', () => {
    const d = parseResume(textLines('Sam Lee\n\nEXPERIENCE\nCashier at a store\n- Helped customers\n'));
    expect(d.warnings).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/no email/i),
        expect.stringMatching(/no phone/i),
        expect.stringMatching(/no summary/i),
        expect.stringMatching(/no skills/i),
        expect.stringMatching(/no date range/i),
      ]),
    );
  });

  it('leaves dates empty instead of inventing them, and does not count that role as experience', () => {
    const d = parseResume(textLines('Sam Lee\nsam@example.com\n\nEXPERIENCE\nData Analyst | Acme Corp\n- Built reports\n'));
    expect(d.master.experience[0]).toMatchObject({ title: 'Data Analyst', company: 'Acme Corp', start: '', end: '' });
    expect(d.experienceYears).toBe(0);
    expect(MasterResumeSchema.safeParse(d.master).success).toBe(false); // can't be saved until dates are entered
  });

  it('converts dates and counts overlapping roles once', () => {
    expect(['Jun 2024', 'Sept. 2021', '03/2021', '2019', 'Present'].map(toYearMonth)).toEqual(['2024-06', '2021-09', '2021-03', '2019-01', 'present']);
    const now = new Date('2026-12-01T00:00:00Z');
    expect(yearsOfExperience([{ start: '2024-01', end: '2024-12' }, { start: '2024-07', end: '2025-12' }], now)).toBe(2);
    expect(yearsOfExperience([{ start: '', end: '' }, { start: '2025-01', end: '2025-12' }], now)).toBe(1);
  });
});
