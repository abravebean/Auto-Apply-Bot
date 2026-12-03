import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/load.ts';
import { selectResume, trimOneBullet } from '../../src/tailoring/select.ts';
import { validateResume } from '../../src/tailoring/validator.ts';

const config = loadConfig('example');
const { master } = config;

const sqlJob = {
  title: 'QA Analyst',
  descriptionText: 'Requirements\n- Strong SQL and PostgreSQL\n- Validate payment records\n- Jira\nNice to have\n- Playwright',
};

describe('selectResume', () => {
  it('produces a resume that passes the validator (only master content)', () => {
    const { resume } = selectResume(master, sqlJob, { maxBulletsPerRole: 5 });
    expect(validateResume(resume, master, config.rules.resume_rules)).toEqual([]);
  });

  it('puts the most relevant bullet first in each role', () => {
    const { resume } = selectResume(master, sqlJob, { maxBulletsPerRole: 5 });
    expect(resume.experience[0]!.bullets[0]!.id).toBe('acme-sql');
  });

  it('caps bullets per role', () => {
    const { resume } = selectResume(master, sqlJob, { maxBulletsPerRole: 1 });
    expect(resume.experience.every((e) => e.bullets.length <= 1)).toBe(true);
  });

  it('keeps every role, in master order', () => {
    const { resume } = selectResume(master, sqlJob, { maxBulletsPerRole: 5 });
    expect(resume.experience.map((e) => e.id)).toEqual(['acme', 'widget']);
  });

  it('mirrors the posting by putting the skills it asks for first', () => {
    const { resume } = selectResume(master, sqlJob, { maxBulletsPerRole: 5 });
    const programming = resume.skills.find((s) => s.category === 'Programming')!;
    expect(programming.items[0]).toBe('SQL');
    const tools = resume.skills.find((s) => s.category === 'Tools')!;
    expect(tools.items.slice(0, 2).sort()).toEqual(['Jira', 'PostgreSQL']);
  });

  it('is deterministic', () => {
    expect(selectResume(master, sqlJob, { maxBulletsPerRole: 5 })).toEqual(selectResume(master, sqlJob, { maxBulletsPerRole: 5 }));
  });
});

describe('selection quality (cases from the first real resume)', () => {
  // A master with a non-QA support job and a portfolio project, like a real career switch.
  const withSupport = {
    ...master,
    summaries: [
      { id: 'long', approved: true, text: `QA engineer. ${'Writes careful test cases. '.repeat(8)}` },
      { id: 'short', approved: true, text: 'QA engineer. Writes careful test cases.' },
    ],
    experience: [
      ...master.experience,
      {
        id: 'help',
        title: 'Technology Support Agent',
        company: 'Helpdesk Co',
        location: null,
        start: '2022-01',
        end: '2022-12',
        bullets: [
          { id: 'help-1', text: 'Logged bugs in Jira with clear steps' },
          { id: 'help-2', text: 'Kept 95% customer satisfaction on 15+ daily tickets' },
        ],
      },
    ],
    projects: [
      {
        id: 'bench',
        name: 'Bank Test Bench',
        bullets: [
          { id: 'bench-1', text: 'Wrote 150+ Playwright tests in TypeScript' },
          { id: 'bench-2', text: 'Proved no double spending with a 20-request race test' },
        ],
      },
    ],
  };
  const jiraJob = { title: 'QA Analyst I', descriptionText: 'Requirements\n- Jira\n- Write test cases\n- Agile' };

  it('keeps at most one bullet from a non-QA role', () => {
    const { resume } = selectResume(withSupport, jiraJob, { maxBulletsPerRole: 5 });
    expect(resume.experience.find((e) => e.id === 'help')!.bullets).toHaveLength(1);
  });

  it('keeps skill categories in master order, reordering only items', () => {
    const { resume } = selectResume(master, { title: 'QA', descriptionText: 'Requirements\n- Jira\n- Postman' }, { maxBulletsPerRole: 5 });
    expect(resume.skills.map((s) => s.category)).toEqual(master.skills.map((s) => s.category));
  });

  it('prefers the shorter summary when two fit equally well', () => {
    const { resume } = selectResume(withSupport, { title: 'QA', descriptionText: 'Nothing specific' }, { maxBulletsPerRole: 5 });
    expect(resume.summary.id).toBe('short');
  });

  it('prefers quantified bullets when the posting gives no signal', () => {
    const { relevance } = selectResume(withSupport, { title: 'QA', descriptionText: 'Nothing specific' }, { maxBulletsPerRole: 5 });
    expect(relevance.get('bench:bench-1')!).toBeGreaterThan(0);
  });

  it('keeps one project bullet until every role is at its minimum', () => {
    let { resume } = selectResume(withSupport, jiraJob, { maxBulletsPerRole: 5 });
    const { relevance } = selectResume(withSupport, jiraJob, { maxBulletsPerRole: 5 });
    const bulletsOf = (id: string) => resume.experience.find((e) => e.id === id)!.bullets.length;
    while (bulletsOf('acme') > 1 || bulletsOf('widget') > 1) {
      resume = trimOneBullet(resume, relevance, 1)!;
      expect(resume.projects[0]!.bullets.length).toBeGreaterThanOrEqual(1);
    }
  });
});

describe('word overlap', () => {
  it('matches a word at the end of a posting sentence ("Playwright.")', () => {
    const m = {
      ...master,
      experience: [{ ...master.experience[0]!, bullets: [{ id: 'a', text: 'Wrote suites in Cypressish' }, { id: 'b', text: 'Maintained dashboards daily' }] }, master.experience[1]!],
    };
    const { relevance } = selectResume(m, { title: 'QA', descriptionText: 'You need dashboards.' }, { maxBulletsPerRole: 5 });
    expect(relevance.get('acme:b')!).toBeGreaterThan(relevance.get('acme:a')!);
  });
});

describe('trimOneBullet', () => {
  it('drops the least relevant bullet, never emptying a role', () => {
    const { resume, relevance } = selectResume(master, sqlJob, { maxBulletsPerRole: 5 });
    const before = resume.experience.flatMap((e) => e.bullets).length;
    const trimmed = trimOneBullet(resume, relevance, 1);
    expect(trimmed).not.toBeNull();
    expect(trimmed!.experience.flatMap((e) => e.bullets).length).toBe(before - 1);
    expect(trimmed!.experience.every((e) => e.bullets.length >= 1)).toBe(true);
    expect(trimmed!.experience[0]!.bullets.map((b) => b.id)).toContain('acme-sql');
  });

  it('returns null when nothing more can be dropped', () => {
    let { resume } = selectResume(master, sqlJob, { maxBulletsPerRole: 5 });
    const { relevance } = selectResume(master, sqlJob, { maxBulletsPerRole: 5 });
    for (;;) {
      const next = trimOneBullet(resume, relevance, 1);
      if (!next) break;
      resume = next;
    }
    expect(resume.experience.every((e) => e.bullets.length === 1)).toBe(true);
    expect(resume.projects.every((p) => p.bullets.length === 0)).toBe(true);
  });
});
