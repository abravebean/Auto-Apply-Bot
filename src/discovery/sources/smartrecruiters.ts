import type { Employer } from '../../config/schema.ts';
import { htmlToText } from '../normalize.ts';
import type { RawJob, SourceContext } from '../types.ts';

export interface SmartRecruitersList {
  content: Array<{
    id: string;
    name: string;
    ref: string;
    releasedDate?: string;
    location?: { city?: string; region?: string; country?: string; remote?: boolean };
  }>;
}

export interface SmartRecruitersDetail {
  id: string;
  name: string;
  postingUrl?: string;
  applyUrl?: string;
  location?: { city?: string; region?: string; country?: string; remote?: boolean };
  jobAd?: { sections?: Record<string, { title?: string; text?: string }> };
  releasedDate?: string;
}

function locString(l: SmartRecruitersList['content'][number]['location']): string[] {
  if (!l) return [];
  const base = [l.city, l.region, l.country?.toUpperCase()].filter(Boolean).join(', ');
  return l.remote ? [base, `Remote (${l.country?.toUpperCase() ?? 'unspecified'})`] : [base];
}

export function parseSmartRecruitersDetail(d: SmartRecruitersDetail, employer: Employer): RawJob {
  const sections = Object.values(d.jobAd?.sections ?? {})
    .map((s) => `${s.title ?? ''}\n${htmlToText(s.text ?? '')}`)
    .join('\n\n');
  const listingUrl = d.postingUrl ?? `https://jobs.smartrecruiters.com/${employer.board}/${d.id}`;
  return {
    source: 'smartrecruiters',
    sourceJobId: d.id,
    company: employer.name,
    title: d.name,
    locations: locString(d.location),
    descriptionText: sections.trim(),
    listingUrl,
    applyUrl: d.applyUrl ?? listingUrl,
    ats: 'smartrecruiters',
    postedAt: d.releasedDate ?? null,
  };
}

export async function fetchSmartRecruiters(employer: Employer, ctx: SourceContext): Promise<RawJob[]> {
  const company = encodeURIComponent(employer.board!);
  const seen = new Map<string, SmartRecruitersList['content'][number]>();
  for (const term of ctx.searchTerms) {
    const url = `https://api.smartrecruiters.com/v1/companies/${company}/postings?q=${encodeURIComponent(term)}&limit=100`;
    const list = await ctx.http.json<SmartRecruitersList>(url);
    for (const p of list.content) if (ctx.titleLooksRelevant(p.name)) seen.set(p.id, p);
  }
  const out: RawJob[] = [];
  for (const p of seen.values()) {
    out.push(parseSmartRecruitersDetail(await ctx.http.json<SmartRecruitersDetail>(p.ref), employer));
  }
  return out;
}
