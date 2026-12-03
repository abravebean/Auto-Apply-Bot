import type { Ats } from '../../config/schema.ts';
import { normalizeCompany } from '../dedupe.ts';
import type { RawJob, SourceContext } from '../types.ts';

/**
 * Google Jobs via SerpApi (Google offers no official Jobs API). Used for
 * discovery only: each result is resolved to the company's own application
 * page. Aggregator links (LinkedIn, Indeed, ...) are never used as apply URLs.
 */
export interface SerpApiJobsResponse {
  jobs_results?: Array<{
    job_id?: string;
    title: string;
    company_name: string;
    location?: string;
    description?: string;
    share_link?: string;
    apply_options?: Array<{ title?: string; link: string }>;
    detected_extensions?: { posted_at?: string; work_from_home?: boolean };
  }>;
  serpapi_pagination?: { next_page_token?: string };
  error?: string;
}

/** Applicant tracking systems that host company-owned application forms. */
const ATS_HOSTS: Array<[RegExp, Ats]> = [
  [/(^|\.)greenhouse\.io$/, 'greenhouse'],
  [/(^|\.)lever\.co$/, 'lever'],
  [/(^|\.)ashbyhq\.com$/, 'ashby'],
  [/(^|\.)(myworkdayjobs|myworkdaysite)\.com$/, 'workday'],
  [/(^|\.)smartrecruiters\.com$/, 'smartrecruiters'],
  [/(^|\.)oraclecloud\.com$/, 'oracle'],
  [/(^|\.)jobvite\.com$/, 'jobvite'],
  [/(^|\.)icims\.com$/, 'icims'],
  [/(^|\.)applytojob\.com$/, 'jazzhr'],
  [/(^|\.)bamboohr\.com$/, 'bamboohr'],
  [/(^|\.)workable\.com$/, 'workable'],
  [/(^|\.)breezy\.hr$/, 'breezy'],
  [/(^|\.)recruitee\.com$/, 'recruitee'],
  [/(^|\.)paylocity\.com$/, 'paylocity'],
  [/(^|\.)(ultipro|ukg)\.(com|net)$/, 'ukg'],
  [/(^|\.)adp\.com$/, 'adp'],
  [/(^|\.)taleo\.net$/, 'taleo'],
  [/(^|\.)successfactors\.(com|eu)$/, 'successfactors'],
  [/(^|\.)teamtailor\.com$/, 'teamtailor'],
  [/(^|\.)rippling\.com$/, 'rippling'],
  [/(^|\.)dayforcehcm\.com$/, 'dayforce'],
];

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function atsFromUrl(url: string): Ats {
  const host = hostOf(url);
  if (!host) return 'unknown';
  return ATS_HOSTS.find(([re]) => re.test(host))?.[1] ?? 'unknown';
}

/**
 * True when the link's domain is plausibly the company's own: its main label
 * matches the normalized company name ("careers.acme.com" for "Acme Inc.").
 */
export function isCompanyDomain(url: string, company: string): boolean {
  const host = hostOf(url);
  if (!host) return false;
  const labels = host.split('.');
  const main = labels.length >= 2 ? labels[labels.length - 2]! : host;
  const name = normalizeCompany(company);
  if (main.length < 4 || name.length < 4) return main === name;
  return main === name || name.startsWith(main) || main.startsWith(name);
}

/**
 * Allowlist, not blocklist: a link is the company's application page only if
 * it is a known ATS or the company's own domain. Anything else (job boards,
 * aggregators, spam sites) leaves the job unresolved, so it is never auto-applied.
 */
export function resolveApplyUrl(links: string[], company: string): { url: string | null; ats: Ats } {
  const ats = links.find((l) => atsFromUrl(l) !== 'unknown');
  if (ats) return { url: ats, ats: atsFromUrl(ats) };
  const own = links.find((l) => isCompanyDomain(l, company));
  return { url: own ?? null, ats: 'unknown' };
}

export function parseSerpApiJobs(data: SerpApiJobsResponse): RawJob[] {
  return (data.jobs_results ?? []).map((j) => {
    const links = (j.apply_options ?? []).map((o) => o.link);
    const { url, ats } = resolveApplyUrl(links, j.company_name);
    const locations = [j.location ?? ''].filter(Boolean);
    if (j.detected_extensions?.work_from_home) locations.push('Remote (United States)');
    return {
      source: 'google_jobs',
      sourceJobId: j.job_id ?? `${j.company_name}|${j.title}|${j.location ?? ''}`,
      company: j.company_name,
      title: j.title,
      locations,
      descriptionText: j.description ?? '',
      listingUrl: j.share_link ?? url ?? links[0] ?? '',
      applyUrl: url,
      applyLinks: links,
      ats,
      postedAt: null, // SerpApi gives relative text ("3 days ago") only
    };
  });
}

export interface GoogleJobsOptions {
  apiKey: string;
  locations: string[];
  remoteLocation: string;
  maxPagesPerQuery: number;
  /** Searches this run may still spend; the run stops when it reaches 0. */
  searchBudget: number;
}

export interface GoogleJobsResult {
  jobs: RawJob[];
  searches: number;
  budgetExhausted: boolean;
}

export async function fetchGoogleJobs(opts: GoogleJobsOptions, ctx: SourceContext): Promise<GoogleJobsResult> {
  const queries: Array<{ q: string; location: string }> = [];
  for (const term of ctx.searchTerms) {
    for (const location of opts.locations) queries.push({ q: term, location });
    queries.push({ q: `${term} remote`, location: opts.remoteLocation });
  }
  const jobs: RawJob[] = [];
  let searches = 0;
  for (const { q, location } of queries) {
    let token: string | undefined;
    for (let page = 0; page < opts.maxPagesPerQuery; page++) {
      if (searches >= opts.searchBudget) return { jobs, searches, budgetExhausted: true };
      const params = new URLSearchParams({ engine: 'google_jobs', q, location, api_key: opts.apiKey });
      if (token) params.set('next_page_token', token);
      searches++;
      const data = await ctx.http.json<SerpApiJobsResponse>(`https://serpapi.com/search.json?${params}`);
      if (data.error) break; // e.g. "Google hasn't returned any results for this query."
      jobs.push(...parseSerpApiJobs(data));
      token = data.serpapi_pagination?.next_page_token;
      if (!token) break;
    }
  }
  return { jobs, searches, budgetExhausted: false };
}

/** Searches already spent this calendar month (UTC), from earlier runs' summaries. */
export function searchesUsedThisMonth(summaries: Array<{ started_at: string; googleSearches?: number }>, now: Date): number {
  const month = now.toISOString().slice(0, 7);
  return summaries.filter((s) => s.started_at.startsWith(month)).reduce((n, s) => n + (s.googleSearches ?? 0), 0);
}
