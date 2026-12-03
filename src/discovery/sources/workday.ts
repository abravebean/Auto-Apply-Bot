import type { Employer } from '../../config/schema.ts';
import { htmlToText } from '../normalize.ts';
import type { RawJob, SourceContext } from '../types.ts';

/**
 * Workday has no documented public API, but every Workday career site is
 * backed by the same JSON endpoints its own pages call (/wday/cxs/...).
 * We read those for discovery only. Applying on Workday requires an account,
 * so the apply stage records these as needing the person (`accountWallFor`)
 * without opening them; `assist` opens them for the person to sign in.
 */
export interface WorkdayList {
  total: number;
  jobPostings: Array<{ title: string; externalPath: string; locationsText?: string; postedOn?: string }>;
}

export interface WorkdayDetail {
  jobPostingInfo: {
    id?: string;
    title: string;
    jobDescription?: string;
    location?: string;
    additionalLocations?: string[];
    remoteType?: string;
    startDate?: string;
    jobReqId?: string;
    externalUrl: string;
    country?: { descriptor?: string };
  };
}

const PAGE_SIZE = 20;
const MAX_PER_TERM = 100;

export function parseWorkdayDetail(d: WorkdayDetail, employer: Employer, externalPath: string): RawJob {
  const info = d.jobPostingInfo;
  const country = info.country?.descriptor ?? '';
  const locations = [info.location, ...(info.additionalLocations ?? [])]
    .filter((l): l is string => Boolean(l))
    .map((l) => (country && !l.includes(country) ? `${l}, ${country}` : l));
  if (info.remoteType && /remote/i.test(info.remoteType)) locations.push(`Remote (${country || 'unspecified'})`);
  return {
    source: 'workday',
    sourceJobId: info.jobReqId ?? externalPath,
    company: employer.name,
    title: info.title,
    locations,
    descriptionText: htmlToText(info.jobDescription ?? ''),
    listingUrl: info.externalUrl,
    applyUrl: info.externalUrl,
    ats: 'workday',
    postedAt: info.startDate ?? null,
  };
}

export async function fetchWorkday(employer: Employer, ctx: SourceContext): Promise<RawJob[]> {
  const { host, tenant, site } = employer.workday!;
  const base = `https://${host}/wday/cxs/${tenant}/${site}`;
  const paths = new Set<string>();
  for (const term of ctx.searchTerms) {
    for (let offset = 0; offset < MAX_PER_TERM; offset += PAGE_SIZE) {
      const page = await ctx.http.postJson<WorkdayList>(`${base}/jobs`, {
        appliedFacets: {},
        limit: PAGE_SIZE,
        offset,
        searchText: term,
      });
      for (const p of page.jobPostings) if (ctx.titleLooksRelevant(p.title)) paths.add(p.externalPath);
      if (offset + PAGE_SIZE >= page.total || page.jobPostings.length === 0) break;
    }
  }
  const out: RawJob[] = [];
  for (const path of paths) {
    out.push(parseWorkdayDetail(await ctx.http.json<WorkdayDetail>(`${base}${path}`), employer, path));
  }
  return out;
}
