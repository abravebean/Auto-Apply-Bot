import type { Employer } from '../../config/schema.ts';
import type { RawJob, SourceContext } from '../types.ts';

export interface AshbyResponse {
  jobs: Array<{
    id: string;
    title: string;
    location?: string;
    secondaryLocations?: Array<{ location?: string }>;
    isRemote?: boolean;
    workplaceType?: 'OnSite' | 'Remote' | 'Hybrid' | string;
    isListed?: boolean;
    address?: { postalAddress?: { addressRegion?: string; addressCountry?: string; addressLocality?: string } };
    jobUrl: string;
    applyUrl?: string;
    descriptionPlain?: string;
    publishedAt?: string;
  }>;
}

export function parseAshby(data: AshbyResponse, employer: Employer): RawJob[] {
  return data.jobs
    .filter((j) => j.isListed !== false)
    .map((j) => {
      const addr = j.address?.postalAddress;
      const primary = [j.location, addr?.addressRegion, addr?.addressCountry].filter(Boolean).join(', ');
      const locations = [primary, ...(j.secondaryLocations ?? []).map((s) => s.location ?? '')].filter(Boolean);
      // isRemote is true for hybrid roles too; only workplaceType=Remote means remote.
      if (j.workplaceType === 'Remote') locations.push(`Remote (${addr?.addressCountry ?? 'unspecified'})`);
      return {
        source: 'ashby',
        sourceJobId: j.id,
        company: employer.name,
        title: j.title,
        locations,
        descriptionText: j.descriptionPlain ?? '',
        listingUrl: j.jobUrl,
        applyUrl: j.applyUrl ?? `${j.jobUrl}/application`,
        ats: 'ashby',
        postedAt: j.publishedAt ?? null,
      } satisfies RawJob;
    });
}

export async function fetchAshby(employer: Employer, ctx: SourceContext): Promise<RawJob[]> {
  const url = `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(employer.board!)}`;
  return parseAshby(await ctx.http.json<AshbyResponse>(url), employer);
}
