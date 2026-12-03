import type { Employer } from '../../config/schema.ts';
import { htmlToText } from '../normalize.ts';
import type { RawJob, SourceContext } from '../types.ts';

export type LeverResponse = Array<{
  id: string;
  text: string;
  hostedUrl: string;
  applyUrl?: string;
  createdAt?: number;
  workplaceType?: 'remote' | 'hybrid' | 'onsite' | 'unspecified';
  country?: string;
  categories?: { location?: string; allLocations?: string[] };
  descriptionPlain?: string;
  lists?: Array<{ text?: string; content?: string }>;
  additionalPlain?: string;
}>;

export function parseLever(data: LeverResponse, employer: Employer): RawJob[] {
  return data.map((p) => {
    const locations = [p.categories?.location, ...(p.categories?.allLocations ?? [])].filter(
      (l): l is string => Boolean(l),
    );
    if (p.workplaceType === 'remote') locations.push(`Remote (${p.country ?? 'unspecified'})`);
    const lists = (p.lists ?? []).map((l) => `${l.text ?? ''}\n${htmlToText(l.content ?? '')}`).join('\n');
    return {
      source: 'lever',
      sourceJobId: p.id,
      company: employer.name,
      title: p.text,
      locations: [...new Set(locations)],
      descriptionText: [p.descriptionPlain, lists, p.additionalPlain].filter(Boolean).join('\n\n').trim(),
      listingUrl: p.hostedUrl,
      applyUrl: p.applyUrl ?? `${p.hostedUrl}/apply`,
      ats: 'lever',
      postedAt: p.createdAt ? new Date(p.createdAt).toISOString() : null,
    };
  });
}

export async function fetchLever(employer: Employer, ctx: SourceContext): Promise<RawJob[]> {
  const url = `https://api.lever.co/v0/postings/${encodeURIComponent(employer.board!)}?mode=json`;
  return parseLever(await ctx.http.json<LeverResponse>(url), employer);
}
