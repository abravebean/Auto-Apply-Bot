import { describe, expect, it } from 'vitest';
import {
  classifyLocation,
  extractYearsRequired,
  htmlToText,
  locationKey,
  matchesTargetTitle,
  normalizeTitle,
  titleLooksRelevant,
} from '../../src/discovery/normalize.ts';

const metro = {
  cities: ['Dallas', 'Fort Worth', 'Plano', 'Irving', 'Frisco', 'Arlington', 'Westlake'],
  state: 'TX',
};

describe('classifyLocation', () => {
  it.each([
    [['Plano, TX'], 'dfw'],
    [['Dallas, Texas, United States'], 'dfw'],
    [['Hybrid - Irving, TX'], 'dfw'],
    [['Dallas-Fort Worth Metroplex'], 'dfw'],
    [['New York, NY', 'Plano, TX, United States'], 'dfw'],
    [['United States | Remote'], 'remote_us'],
    [['Remote - US'], 'remote_us'],
    [['Remote'], 'remote_us'],
    [['Remote (United States)'], 'remote_us'],
    [['Remote - Canada'], 'other'],
    [['Remote, India'], 'other'],
    [['Arlington, VA'], 'other'],
    [['Columbus, OH, United States'], 'other'],
    [[], 'other'],
  ] as const)('%j → %s', (locations, expected) => {
    expect(classifyLocation([...locations], metro)).toBe(expected);
  });

  it('treats remote as out of target when remote is disabled', () => {
    expect(classifyLocation(['Remote - US'], metro, false)).toBe('other');
  });
});

describe('locationKey', () => {
  it('uses the specific DFW city so Plano and Irving stay distinct', () => {
    expect(locationKey(['Plano, TX'], 'dfw', metro)).toBe('plano');
    expect(locationKey(['Irving, Texas'], 'dfw', metro)).toBe('irving');
  });

  it('collapses every remote variant to "remote"', () => {
    expect(locationKey(['United States | Remote'], 'remote_us', metro)).toBe('remote');
  });
});

describe('title matching', () => {
  it.each([
    'QA Analyst',
    'Senior QA Engineer',
    'Quality Assurance Engineer II',
    'SDET',
    'Software Development Engineer in Test',
    'QA Automation Engineer',
    'Test Automation Engineer',
    'Software Test Engineer',
    'Lead Software Engineer - Quality Assurance / Test Automation / Agentic Systems',
    'Software Quality Engineer',
  ])('accepts "%s"', (title) => {
    expect(titleLooksRelevant(title)).toBe(true);
    expect(matchesTargetTitle(title, '')).toBe(true);
  });

  it.each([
    'Account Executive - HELOC',
    'KYC Quality Assurance & Testing Manager – Vice President',
    'Product Quality Manager, Home Lending & Auto',
    'Senior Engineering Manager, Site Reliability',
    'Supplier Quality Engineer',
  ])('rejects "%s"', (title) => {
    expect(matchesTargetTitle(title, 'manufacturing plant audits')).toBe(false);
  });

  it('accepts an ambiguous "Quality Engineer" only when the description is about software', () => {
    expect(titleLooksRelevant('Quality Engineer')).toBe(true);
    expect(matchesTargetTitle('Quality Engineer', 'Build Playwright regression suites')).toBe(true);
    expect(matchesTargetTitle('Quality Engineer', 'Inspect stamped parts on the assembly line')).toBe(false);
  });
});

describe('normalizeTitle', () => {
  it('expands abbreviations and strips requisition ids and punctuation', () => {
    expect(normalizeTitle('Sr. QA Eng - R1004592')).toBe('senior qa engineer');
    expect(normalizeTitle('QA & Test Automation')).toBe('qa and test automation');
  });
});

describe('extractYearsRequired', () => {
  it.each([
    ['3+ years of experience in software testing', 3],
    ['Minimum of 2 years experience with Selenium', 2],
    ['5+ years of QA experience and 2+ years of Python experience', 5],
    ['three years of professional experience', 3],
    ['2-4 years of relevant experience', 2],
    ['We have been in business for 25 years. Experience with SQL is a plus', null],
    ['No experience requirement listed', null],
  ])('%s → %s', (text, expected) => {
    expect(extractYearsRequired(text)).toBe(expected);
  });
});

describe('htmlToText', () => {
  it('decodes entity-escaped HTML (Greenhouse content) into readable lines', () => {
    const escaped = '&lt;p&gt;About &amp;amp; us&lt;/p&gt;&lt;ul&gt;&lt;li&gt;Playwright&lt;/li&gt;&lt;li&gt;SQL&lt;/li&gt;&lt;/ul&gt;';
    expect(htmlToText(escaped)).toBe('About & us\n\n- Playwright\n- SQL');
  });

  it('drops script and style blocks', () => {
    expect(htmlToText('<style>p{}</style><p>Hello&nbsp;world</p><script>x()</script>')).toBe('Hello world');
  });
});
