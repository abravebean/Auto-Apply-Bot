import type { Employer } from '../../config/schema.ts';
import { htmlToText } from '../normalize.ts';
import type { RawJob, SourceContext } from '../types.ts';

/** Oracle Recruiting Cloud (used by JPMorgan Chase). Same JSON its candidate site uses. */
export interface OracleList {
  items: Array<{
    TotalJobsCount?: number;
    requisitionList?: Array<{
      Id: string;
      Title: string;
      PrimaryLocation?: string;
      PostedDate?: string;
      WorkplaceType?: string;
      secondaryLocations?: Array<{ Name?: string }>;
    }>;
  }>;
}

export interface OracleDetail {
  items: Array<{
    Id: string;
    Title: string;
    PrimaryLocation?: string;
    WorkplaceType?: string;
    ExternalPostedStartDate?: string;
    ExternalDescriptionStr?: string;
    ExternalQualificationsStr?: string;
    ExternalResponsibilitiesStr?: string;
    secondaryLocations?: Array<{ Name?: string }>;
  }>;
}

const PAGE_SIZE = 25;
const MAX_PER_TERM = 100;

export function oracleJobUrl(host: string, site: string, id: string): string {
  return `https://${host}/hcmUI/CandidateExperience/en/sites/${site}/job/${id}`;
}

export function parseOracleDetail(d: OracleDetail, employer: Employer): RawJob | null {
  const item = d.items[0];
  if (!item) return null;
  const { host, site } = employer.oracle!;
  const locations = [item.PrimaryLocation, ...(item.secondaryLocations ?? []).map((s) => s.Name)].filter(
    (l): l is string => Boolean(l),
  );
  if (item.WorkplaceType && /remote/i.test(item.WorkplaceType)) locations.push('Remote (United States)');
  const description = [item.ExternalDescriptionStr, item.ExternalResponsibilitiesStr, item.ExternalQualificationsStr]
    .filter(Boolean)
    .map((h) => htmlToText(h!))
    .join('\n\n');
  const url = oracleJobUrl(host, site, item.Id);
  return {
    source: 'oracle',
    sourceJobId: item.Id,
    company: employer.name,
    title: item.Title,
    locations,
    descriptionText: description,
    listingUrl: url,
    applyUrl: url,
    ats: 'oracle',
    postedAt: item.ExternalPostedStartDate ?? null,
  };
}

export async function fetchOracle(employer: Employer, ctx: SourceContext): Promise<RawJob[]> {
  const { host, site } = employer.oracle!;
  const api = `https://${host}/hcmRestApi/resources/latest`;
  const ids = new Set<string>();
  for (const term of ctx.searchTerms) {
    for (let offset = 0; offset < MAX_PER_TERM; offset += PAGE_SIZE) {
      const finder = `findReqs;siteNumber=${site},keyword="${term.replace(/"/g, '')}",limit=${PAGE_SIZE},offset=${offset}`;
      const url = `${api}/recruitingCEJobRequisitions?onlyData=true&expand=requisitionList.secondaryLocations&finder=${encodeURIComponent(finder)}`;
      const page = (await ctx.http.json<OracleList>(url)).items[0];
      const reqs = page?.requisitionList ?? [];
      for (const r of reqs) if (ctx.titleLooksRelevant(r.Title)) ids.add(r.Id);
      if (reqs.length < PAGE_SIZE || offset + PAGE_SIZE >= (page?.TotalJobsCount ?? 0)) break;
    }
  }
  const out: RawJob[] = [];
  for (const id of ids) {
    const finder = `ById;Id="${id}",siteNumber=${site}`;
    const url = `${api}/recruitingCEJobRequisitionDetails?onlyData=true&expand=all&finder=${encodeURIComponent(finder)}`;
    const job = parseOracleDetail(await ctx.http.json<OracleDetail>(url), employer);
    if (job) out.push(job);
  }
  return out;
}
