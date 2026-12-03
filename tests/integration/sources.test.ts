import { describe, expect, it } from 'vitest';
import type { Employer } from '../../src/config/schema.ts';
import { parseAshby } from '../../src/discovery/sources/ashby.ts';
import {
  atsFromUrl,
  fetchGoogleJobs,
  parseSerpApiJobs,
  resolveApplyUrl,
  searchesUsedThisMonth,
} from '../../src/discovery/sources/google-jobs.ts';
import { PoliteHttp } from '../../src/discovery/http.ts';
import { parseGreenhouse } from '../../src/discovery/sources/greenhouse.ts';
import { parseLever } from '../../src/discovery/sources/lever.ts';
import { parseOracleDetail } from '../../src/discovery/sources/oracle.ts';
import { parseWorkdayDetail } from '../../src/discovery/sources/workday.ts';

// Fixtures mirror the real response shapes of each public endpoint (fake data).

describe('Greenhouse', () => {
  const employer: Employer = { name: 'Acme Lending', ats: 'greenhouse', board: 'acme' };
  it('maps jobs, decodes escaped HTML, and points apply at the hosted form', () => {
    const [job] = parseGreenhouse(
      {
        jobs: [
          {
            id: 42,
            title: 'QA Engineer',
            absolute_url: 'https://careers.acme.example/jobs?gh_jid=42',
            location: { name: 'United States | Remote' },
            offices: [{ name: 'Remote - United States' }],
            content: '&lt;p&gt;3+ years of experience with Playwright&lt;/p&gt;',
            first_published: '2026-11-01T10:00:00-05:00',
          },
        ],
      },
      employer,
    );
    expect(job).toMatchObject({
      source: 'greenhouse',
      sourceJobId: '42',
      company: 'Acme Lending',
      locations: ['United States | Remote', 'Remote - United States'],
      descriptionText: '3+ years of experience with Playwright',
      applyUrl: 'https://job-boards.greenhouse.io/acme/jobs/42',
      ats: 'greenhouse',
    });
  });
});

describe('Lever', () => {
  it('adds a remote location when workplaceType is remote', () => {
    const [job] = parseLever(
      [
        {
          id: 'abc',
          text: 'SDET',
          hostedUrl: 'https://jobs.lever.co/acme/abc',
          workplaceType: 'remote',
          country: 'US',
          categories: { location: 'Austin, TX' },
          descriptionPlain: 'Own our test framework.',
          lists: [{ text: 'Requirements', content: '<li>2+ years of experience</li>' }],
          createdAt: Date.UTC(2026, 10, 1),
        },
      ],
      { name: 'Acme', ats: 'lever', board: 'acme' },
    );
    expect(job?.locations).toEqual(['Austin, TX', 'Remote (US)']);
    expect(job?.applyUrl).toBe('https://jobs.lever.co/acme/abc/apply');
    expect(job?.descriptionText).toContain('2+ years of experience');
    expect(job?.postedAt).toBe('2026-11-01T00:00:00.000Z');
  });
});

describe('Ashby', () => {
  const base = { jobUrl: 'https://jobs.ashbyhq.com/acme/1', title: 'QA Engineer', id: '1' };
  it('does not treat a hybrid role flagged isRemote as remote', () => {
    const [job] = parseAshby(
      {
        jobs: [
          {
            ...base,
            location: 'San Francisco HQ',
            isRemote: true,
            workplaceType: 'Hybrid',
            address: { postalAddress: { addressRegion: 'California', addressCountry: 'United States' } },
          },
        ],
      },
      { name: 'Acme', ats: 'ashby', board: 'acme' },
    );
    expect(job?.locations).toEqual(['San Francisco HQ, California, United States']);
  });

  it('skips unlisted jobs', () => {
    expect(parseAshby({ jobs: [{ ...base, isListed: false }] }, { name: 'Acme', ats: 'ashby', board: 'acme' })).toEqual([]);
  });
});

describe('Workday', () => {
  it('maps a job detail and appends the country to each location', () => {
    const job = parseWorkdayDetail(
      {
        jobPostingInfo: {
          title: 'QA Analyst',
          jobDescription: '<p>Test our credit platform</p>',
          location: 'Plano, TX',
          additionalLocations: ['Richmond, VA'],
          jobReqId: 'R100',
          startDate: '2026-11-24',
          externalUrl: 'https://acme.wd1.myworkdayjobs.com/Careers/job/Plano-TX/QA-Analyst_R100',
          country: { descriptor: 'United States of America' },
        },
      },
      { name: 'Acme', ats: 'workday', workday: { host: 'acme.wd1.myworkdayjobs.com', tenant: 'acme', site: 'Careers' } },
      '/job/Plano-TX/QA-Analyst_R100',
    );
    expect(job).toMatchObject({
      sourceJobId: 'R100',
      locations: ['Plano, TX, United States of America', 'Richmond, VA, United States of America'],
      descriptionText: 'Test our credit platform',
      ats: 'workday',
    });
  });
});

describe('Oracle Recruiting Cloud', () => {
  it('builds the candidate-site URL and joins the description sections', () => {
    const job = parseOracleDetail(
      {
        items: [
          {
            Id: '2101',
            Title: 'QA Automation Engineer',
            PrimaryLocation: 'Plano, TX, United States',
            ExternalDescriptionStr: '<p>Automate tests</p>',
            ExternalQualificationsStr: '<p>2+ years of experience</p>',
            ExternalPostedStartDate: '2026-11-20T00:00:00+00:00',
          },
        ],
      },
      { name: 'Big Bank', ats: 'oracle', oracle: { host: 'bank.fa.oraclecloud.com', site: 'CX_1' } },
    );
    expect(job?.applyUrl).toBe('https://bank.fa.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1/job/2101');
    expect(job?.descriptionText).toBe('Automate tests\n\n2+ years of experience');
  });

  it('returns null for an empty detail response', () => {
    expect(parseOracleDetail({ items: [] }, { name: 'X', ats: 'oracle', oracle: { host: 'h', site: 's' } })).toBeNull();
  });
});

describe('Google Jobs (SerpApi)', () => {
  it('resolves to the company ATS, never to LinkedIn or Indeed', () => {
    const [job] = parseSerpApiJobs({
      jobs_results: [
        {
          job_id: 'g1',
          title: 'QA Engineer',
          company_name: 'Acme',
          location: 'Dallas, TX',
          description: 'Selenium and SQL',
          apply_options: [
            { title: 'LinkedIn', link: 'https://www.linkedin.com/jobs/view/1' },
            { title: 'Indeed', link: 'https://www.indeed.com/viewjob?jk=1' },
            { title: 'Acme Careers', link: 'https://job-boards.greenhouse.io/acme/jobs/9' },
          ],
        },
      ],
    });
    expect(job?.applyUrl).toBe('https://job-boards.greenhouse.io/acme/jobs/9');
    expect(job?.ats).toBe('greenhouse');
  });

  it("falls back to the company's own site, else leaves apply unresolved", () => {
    expect(resolveApplyUrl(['https://www.indeed.com/x', 'https://careers.acme.com/qa'], 'Acme')).toEqual({
      url: 'https://careers.acme.com/qa',
      ats: 'unknown',
    });
    expect(resolveApplyUrl(['https://www.linkedin.com/jobs/view/1', 'https://www.ziprecruiter.com/c/x'], 'Acme')).toEqual({
      url: null,
      ats: 'unknown',
    });
  });

  // Real links from the first Google Jobs run that were wrongly treated as company pages.
  it.each([
    ['https://www.jobleads.com/us/job/remote-sdet', 'Keeper Security'],
    ['https://www.tealhq.com/job/qa-analyst_7ea1', 'Codetech'],
    ['https://dailyremote.com/remote-job/software-qa-analyst', 'INPUT 1 LLC'],
    ['https://jooble.org/jdp/175478764486989298', 'INFUSE'],
    ['https://remotejobusa0.wpcomstaging.com/software-qa-tester', 'Remote Job USA'],
    ['https://sensenigs.com/jobs/job/operations-analyst', 'TradeJobsWorkForce'],
  ])('does not accept %s as the apply page for %s', (link, company) => {
    expect(resolveApplyUrl([link], company).url).toBeNull();
  });

  it.each([
    ['https://www.talascend.com/portal/jobseekers/jobs/137542', 'Talascend', 'unknown'],
    ['https://brightvisiontechnologies.applytojob.com/apply/ZSJ4u3V89Z', 'Bright Vision Technologies', 'jazzhr'],
    ['https://careers-acme.icims.com/jobs/123/job', 'Acme', 'icims'],
    ['https://apply.workable.com/acme/j/ABC/', 'Acme', 'workable'],
  ])('accepts %s for %s (ats %s)', (link, company, ats) => {
    expect(resolveApplyUrl([link], company)).toEqual({ url: link, ats });
  });

  it('stops spending SerpApi searches at the budget', async () => {
    let calls = 0;
    const http = new PoliteHttp({
      userAgent: 't',
      minIntervalMs: 0,
      sleep: async () => {},
      fetchImpl: (async () => {
        calls++;
        return new Response(JSON.stringify({ jobs_results: [] }), { status: 200 });
      }) as typeof fetch,
    });
    const result = await fetchGoogleJobs(
      { apiKey: 'k', locations: ['Dallas, Texas, United States'], remoteLocation: 'United States', maxPagesPerQuery: 1, searchBudget: 3 },
      { http, searchTerms: ['QA Analyst', 'SDET'], titleLooksRelevant: () => true },
    );
    expect(calls).toBe(3); // 2 terms x 2 locations would be 4
    expect(result).toMatchObject({ searches: 3, budgetExhausted: true });
  });

  it('counts only this month’s searches toward the budget', () => {
    const now = new Date('2026-12-05T12:00:00Z');
    expect(
      searchesUsedThisMonth(
        [
          { started_at: '2026-11-30T10:00:00.000Z', googleSearches: 14 },
          { started_at: '2026-12-01T10:00:00.000Z', googleSearches: 14 },
          { started_at: '2026-12-03T10:00:00.000Z', googleSearches: 9 },
          { started_at: '2026-12-04T10:00:00.000Z' },
        ],
        now,
      ),
    ).toBe(23);
  });

  it.each([
    ['https://capitalone.wd12.myworkdayjobs.com/Capital_One/job/1', 'workday'],
    ['https://jobs.lever.co/acme/1', 'lever'],
    ['https://jobs.ashbyhq.com/acme/1', 'ashby'],
    ['https://jpmc.fa.oraclecloud.com/hcmUI/x', 'oracle'],
    ['not a url', 'unknown'],
  ])('atsFromUrl(%s) = %s', (url, ats) => {
    expect(atsFromUrl(url)).toBe(ats);
  });
});
