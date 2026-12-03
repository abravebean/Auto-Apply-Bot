import { normalizeTitle } from './normalize.ts';

export const COMPANY_SUFFIXES =
  /\b(incorporated|inc|llc|l\.l\.c|ltd|limited|corp|corporation|co|company|plc|group|holdings|the|n\.a|na)\b\.?/g;

/** "JPMorgan Chase & Co." and "JPMorganChase" both become "jpmorganchase". */
export function normalizeCompany(name: string): string {
  return name
    .toLowerCase()
    .replace(/&/g, ' ')
    .replace(COMPANY_SUFFIXES, ' ')
    .replace(/[^a-z0-9]/g, '');
}

/**
 * Two postings are the same job when company, normalized title and location
 * key all match, regardless of which source reported them.
 */
export function dedupeKey(company: string, title: string, locationKey: string): string {
  return `${normalizeCompany(company)}|${normalizeTitle(title)}|${locationKey}`;
}
