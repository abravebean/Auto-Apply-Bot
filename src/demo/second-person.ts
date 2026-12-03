import type { BotConfig } from '../config/load.ts';
import { recordApplication, setApplicationStatus } from '../db/applications.ts';
import type { Db } from '../db/db.ts';
import { upsertJob } from '../db/jobs.ts';
import { normalizeJob } from '../discovery/run.ts';
import { writeProfile, type PersonSetup } from '../onboard/profile.ts';
import { rankPending } from '../ranking/run.ts';

/**
 * A second fictional person for the demo, in a different field and city, so the people switcher and the
 * "titles and skills come from each person's resume" behaviour can be shown. Created through the same
 * writeProfile() the "Add a person" page uses, in the demo's temp folder.
 */
export const RILEY: PersonSetup = {
  id: 'riley-chen',
  managedBy: 'Jordan Example',
  contact: { firstName: 'Riley', lastName: 'Chen', email: 'riley.chen@example.com', phone: '(555) 010-0177', linkedin: 'linkedin.com/in/riley-chen-example' },
  location: { city: 'Denver', state: 'CO' },
  experienceYears: 3,
  master: {
    contact: { name: 'Riley Chen', location: 'Denver, CO', phone: '(555) 010-0177', email: 'riley.chen@example.com', linkedin: 'linkedin.com/in/riley-chen-example' },
    summaries: [
      {
        id: 'sum-resume',
        approved: true,
        text: 'Data analyst with 3 years of reporting for retail operations. Builds Tableau and Power BI dashboards and automates recurring reports with SQL and Python.',
      },
    ],
    skills: [
      { category: 'Analytics', items: ['SQL', 'Tableau', 'Power BI', 'Excel'] },
      { category: 'Programming', items: ['Python', 'pandas'] },
      { category: 'Tools', items: ['Snowflake', 'dbt', 'Jira'] },
    ],
    experience: [
      {
        id: 'northwind',
        title: 'Data Analyst',
        company: 'Northwind Outfitters',
        location: 'Denver, CO',
        start: '2023-08',
        end: 'present',
        bullets: [
          { id: 'northwind-1', text: 'Built 18 Tableau dashboards used weekly by 60 store managers' },
          { id: 'northwind-2', text: 'Automated the weekly sales report with SQL and Python, cutting it from 5 hours to 15 minutes' },
          { id: 'northwind-3', text: 'Modeled inventory data in Snowflake and dbt for the merchandising team' },
        ],
      },
      {
        id: 'contoso',
        title: 'Reporting Analyst',
        company: 'Contoso Freight',
        location: 'Remote',
        start: '2022-01',
        end: '2023-07',
        bullets: [{ id: 'contoso-1', text: 'Maintained Power BI and Excel reports on delivery times for regional operations' }],
      },
    ],
    projects: [],
    certifications: ['Tableau Desktop Specialist'],
    education: [{ line: 'Example State University, B.A. Economics' }],
  },
  targets: { titles: ['Data Analyst', 'BI Analyst', 'Reporting Analyst'], nearbyCities: ['Aurora', 'Lakewood', 'Boulder'], remoteUs: true, industries: ['retail', 'ecommerce', 'consumer'] },
  answers: {
    authorizedToWorkInUs: true,
    requiresSponsorship: false,
    salaryUsd: null,
    noticeWeeks: 2,
    willingToRelocate: false,
    arrangements: ['hybrid', 'remote'],
    over18: true,
    backgroundCheckOk: true,
    consentDataProcessing: true,
  },
  authorization: { grantedBy: 'Riley Chen', grantedAt: '2026-11-20', how: 'text message' },
};

const POSTINGS: Array<{ company: string; title: string; location: string; reqs: string[]; about: string; daysAgo: number }> = [
  { company: 'Aspen Outdoor Co', title: 'Data Analyst', location: 'Denver, CO', reqs: ['2+ years of analytics experience', 'SQL', 'Tableau', 'Excel', 'Snowflake'], about: 'We are a retail and ecommerce brand.', daysAgo: 20 },
  { company: 'Columbine Grocers', title: 'BI Analyst', location: 'Aurora, CO', reqs: ['3+ years', 'Power BI', 'SQL', 'Excel', 'dbt'], about: 'A regional retail grocery chain.', daysAgo: 15 },
  { company: 'Front Range Apparel', title: 'Senior Data Analyst', location: 'Boulder, CO', reqs: ['6+ years of analytics', 'SQL', 'Looker', 'Python'], about: 'A consumer apparel company.', daysAgo: 11 },
  { company: 'Summit Health Partners', title: 'Reporting Analyst', location: 'Remote (US)', reqs: ['2+ years', 'SQL', 'Excel', 'Epic Clarity'], about: 'A hospital network.', daysAgo: 8 },
  { company: 'Pikes Peak Logistics', title: 'Data Analyst II', location: 'Lakewood, CO', reqs: ['2+ years', 'SQL', 'Python', 'pandas', 'Tableau'], about: 'Freight and ecommerce fulfillment.', daysAgo: 4 },
  { company: 'Mile High Media', title: 'Marketing Analyst', location: 'Denver, CO', reqs: ['Google Analytics', 'SQL'], about: 'A digital media agency.', daysAgo: 3 },
  { company: 'Cascade Retail Labs', title: 'Data Analyst', location: 'Seattle, WA', reqs: ['SQL', 'Tableau'], about: 'Retail analytics.', daysAgo: 2 },
];

export function seedSecondPerson(db: Db, root: string, now = new Date()): BotConfig {
  const config = writeProfile(RILEY, root);
  const p = config.profile.id;
  POSTINGS.forEach((x, i) => {
    const url = `https://careers.${x.company.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.example/jobs/${2000 + i}`;
    const raw = {
      source: 'greenhouse' as const,
      sourceJobId: `riley-${i}`,
      company: x.company,
      title: x.title,
      locations: [x.location],
      descriptionText: `About us\n${x.about}\n\nRequirements\n${x.reqs.map((r) => `- ${r}`).join('\n')}`,
      listingUrl: url,
      applyUrl: `${url}/apply`,
      ats: 'greenhouse' as const,
      postedAt: null,
    };
    upsertJob(db, p, normalizeJob(raw, config), new Date(now.getTime() - x.daysAgo * 86_400_000).toISOString());
  });
  db.prepare(`UPDATE jobs SET status = 'filtered' WHERE profile_id = ? AND location_fit = 'other'`).run(p);
  rankPending(db, config, { now: () => now });
  const ids = (db.prepare(`SELECT j.id FROM jobs j JOIN rankings r ON r.job_id = j.id WHERE j.profile_id = ? AND r.decision = 'auto' ORDER BY j.first_seen_at`).all(p) as Array<{ id: number }>).map((r) => r.id);
  if (ids[0]) {
    recordApplication(db, p, { jobId: ids[0], method: 'bot', at: new Date(now.getTime() - 18 * 86_400_000).toISOString() });
    setApplicationStatus(db, p, ids[0], 'interview', new Date(now.getTime() - 9 * 86_400_000).toISOString(), 'Phone screen, then a SQL exercise');
  }
  if (ids[1]) recordApplication(db, p, { jobId: ids[1], method: 'bot', at: new Date(now.getTime() - 12 * 86_400_000).toISOString() });
  return config;
}
