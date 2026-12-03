import { describe, expect, it } from 'vitest';
import { loadConfig, type BotConfig } from '../../src/config/load.ts';
import { classifyLocation, locationKey, titleMatcher } from '../../src/discovery/normalize.ts';
import { resumeSkillDefs } from '../../src/ranking/skills.ts';
import { inState } from '../../src/config/states.ts';
import { candidateFromConfig, rankJob } from '../../src/ranking/score.ts';
import { selectResume } from '../../src/tailoring/select.ts';
import { extraSkillsFor } from '../../src/ranking/score.ts';

// Someone who is not a QA engineer: titles and skills come from their own profile.
function analyst(): BotConfig {
  const c: BotConfig = structuredClone(loadConfig('example'));
  c.targets.role_family = 'custom';
  c.targets.search_terms = ['Data Analyst', 'Business Intelligence Analyst'];
  c.master.skills = [
    { category: 'Analytics', items: ['SQL', 'Tableau', 'Power BI', 'Excel'] },
    { category: 'Tools', items: ['Jira'] },
  ];
  c.master.experience[0]!.bullets.push({ id: 'acme-tableau', text: 'Built Tableau dashboards tracking weekly payment volume for finance leadership' });
  return c;
}

const posting = (title: string, description: string) => ({
  title,
  company: 'Acme',
  descriptionText: description,
  locationFit: 'dfw' as const,
  locationRaw: 'Dallas, TX',
  yearsMin: 2,
});

describe('a metro area outside Texas', () => {
  const denver = { cities: ['Denver', 'Aurora'], state: 'CO' };
  it('counts jobs in the person’s own metro and state', () => {
    expect(classifyLocation(['Denver, CO'], denver)).toBe('dfw'); // stored name for "local"
    expect(classifyLocation(['Aurora, Colorado'], denver)).toBe('dfw');
    expect(classifyLocation(['Aurora, IL'], denver)).toBe('other'); // same city name, other state
    expect(classifyLocation(['Plano, TX'], denver)).toBe('other');
    expect(classifyLocation(['Remote - US'], denver)).toBe('remote_us');
  });
  it('treats typed city names as text, not patterns', () => {
    const odd = { cities: ['Fort Worth (Alliance', 'St. Paul'], state: 'TX' };
    expect(() => locationKey(['Fort Worth (Alliance, TX'], 'dfw', odd)).not.toThrow();
    expect(locationKey(['Fort Worth (Alliance, TX'], 'dfw', odd)).toBe('fort worth (alliance');
    expect(classifyLocation(['Stx Paul, TX'], odd)).toBe('other'); // "." is not a wildcard
  });
  it('matches state codes that are also words only in capitals', () => {
    expect(inState('IN', 'Indianapolis, IN')).toBe(true);
    expect(inState('IN', 'Remote or in office')).toBe(false);
    expect(inState('TX', 'Plano, tx')).toBe(true);
  });
  it('names the person’s metro in reasons and gaps', () => {
    const c = analyst();
    c.targets.locations.metro = { name: 'Denver area', cities: ['Denver'], state: 'CO' };
    c.rules.scoring.domain_keywords = ['retail'];
    const r = rankJob({ ...posting('Data Analyst', 'Requirements\n- SQL'), locationRaw: 'Denver, CO' }, candidateFromConfig(c), c);
    expect(r.reasons).toContain('In Denver (Denver, CO)');
    expect(r.gaps).toContain('No retail signal');
    expect(r.gaps.join(' ')).not.toMatch(/fintech/);
  });
});

describe('custom role family', () => {
  it('matches titles by the words of the person’s own target titles', () => {
    const m = titleMatcher(analyst().targets);
    expect(m.looksRelevant('Senior Data Analyst II')).toBe(true);
    expect(m.matches('Business Intelligence Analyst (Remote)', '')).toBe(true);
    expect(m.matches('Data Engineer', '')).toBe(false);
    expect(m.matches('QA Engineer', '')).toBe(false); // the QA rules don't apply to this person
  });

  it('keeps the original QA rules for QA profiles', () => {
    const qa = titleMatcher(loadConfig('example').targets);
    expect(qa.matches('Software Engineer in Test', '')).toBe(true);
    expect(qa.matches('Data Analyst', '')).toBe(false);
  });

  it('scores skills from the person’s resume even when the built-in dictionary lacks them', () => {
    const c = analyst();
    const job = posting('Data Analyst', 'Requirements\n- 2+ years of experience\n- SQL and Tableau\n- Power BI a plus\n- Advanced Excel');
    const r = rankJob(job, candidateFromConfig(c), c);
    expect(r.matchedSkills).toEqual(expect.arrayContaining(['sql', 'tableau', 'power bi', 'excel']));
    expect(r.breakdown.title).toBe(c.rules.scoring.title_match_points);
    expect(r.reasons.join(' ')).not.toMatch(/QA-related/);
    // The same posting means nothing to the QA profile's dictionary for these tools.
    const qa = loadConfig('example');
    expect(rankJob(job, candidateFromConfig(qa), qa).matchedSkills).not.toContain('tableau');
  });

  it('tailoring prefers the bullets that mention the posting’s skills', () => {
    const c = analyst();
    const { relevance } = selectResume(
      c.master,
      { title: 'Data Analyst', descriptionText: 'Requirements\n- Tableau dashboards for finance' },
      { maxBulletsPerRole: 3, extraSkills: extraSkillsFor(c) },
    );
    expect(relevance.get('acme:acme-tableau')).toBeGreaterThan(relevance.get('acme:acme-sql') ?? 0);
  });
});

describe('resume skills outside the built-in dictionary', () => {
  it('keeps an item that only mentions a known skill, and drops one that is fully known', () => {
    const names = resumeSkillDefs(['Epic EHR reporting with SQL', 'SQL', 'SQL and Excel', 'QuickBooks']).map((d) => d.name);
    expect(names).toEqual(['epic ehr reporting with sql', 'quickbooks']);
  });
});
