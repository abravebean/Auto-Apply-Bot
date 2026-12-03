import type { Employer } from '../config/schema.ts';
import type { Db } from '../db/db.ts';
import { COMPANY_SUFFIXES, normalizeCompany } from './dedupe.ts';
import { HttpError } from './http.ts';
import { fetchGreenhouse } from './sources/greenhouse.ts';
import type { RawJob, SourceContext } from './types.ts';

/**
 * Jobs found only through job boards (Google Jobs results that link to Indeed, LinkedIn, ZipRecruiter ...)
 * have no company application page, so the bot can never apply to them. Many of those companies post the
 * same job on a public Greenhouse board. This finds that board and returns the matching postings; recording
 * them through the normal upsert turns the job-board-only job into one with a company apply page.
 *
 * Safety, since a wrong match would send someone's application to the wrong employer:
 *  - Greenhouse only: its board reports the company's own name, which must match. Lever and Ashby boards
 *    don't say whose they are, so a same-spelled slug could be another company; they aren't probed.
 *  - A posting is returned only when it is the very same job (company + title + location, the dedupe key)
 *    as one waiting for a company page. So a lookup never adds a new job and never creates a second copy.
 */

/** A company's board is looked up again after this long when nothing was found. */
const MISS_TTL_DAYS = 30;

export interface BoardLookupResult {
  /** Companies probed for a board this run (cache misses). */
  probed: number;
  /** Boards found (new or cached) that had matching postings. */
  matched: Array<{ employer: Employer; jobs: RawJob[] }>;
}

interface Stuck {
  company: string;
  /** Dedupe keys of this company's jobs that are waiting for a company page. */
  keys: Set<string>;
}

/** Companies with jobs that still need a company page, and the titles of those jobs. */
function stuckCompanies(db: Db, profileId: string): Map<string, Stuck> {
  const rows = db
    .prepare(
      `SELECT company, dedupe_key FROM jobs
       WHERE profile_id = ? AND apply_url IS NULL AND status NOT IN ('closed', 'dismissed', 'applied', 'filtered')`,
    )
    .all(profileId) as Array<{ company: string; dedupe_key: string }>;
  const out = new Map<string, Stuck>();
  for (const r of rows) {
    const key = normalizeCompany(r.company);
    if (key.length < 4) continue; // too short to look up by name with any confidence
    const s = out.get(key) ?? { company: r.company, keys: new Set<string>() };
    s.keys.add(r.dedupe_key);
    out.set(key, s);
  }
  return out;
}

/** "Keeper Security, Inc." → ["keepersecurity", "keeper-security"]. */
export function boardSlugs(company: string): string[] {
  const joined = normalizeCompany(company);
  const words = company
    .toLowerCase()
    .replace(/&/g, ' ')
    .replace(COMPANY_SUFFIXES, ' ')
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (joined.length < 4) return []; // too short to identify a company by name
  return [...new Set([joined, words.join('-')])];
}

const notFound = (err: unknown) => err instanceof HttpError && (err.status === 404 || err.status === 400);

/**
 * Finds the company's public Greenhouse board, verified by the name the board itself reports.
 * Returns undefined when the answer isn't known (an error other than "not found"), so nothing is cached.
 */
export async function probeCompanyBoard(company: string, ctx: SourceContext): Promise<Pick<Employer, 'ats' | 'board'> | null | undefined> {
  const want = normalizeCompany(company);
  let unsure = false;
  for (const slug of boardSlugs(company)) {
    try {
      const board = await ctx.http.json<{ name?: string }>(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}`);
      if (normalizeCompany(board.name ?? '') === want) return { ats: 'greenhouse', board: slug };
    } catch (err) {
      if (!notFound(err)) unsure = true;
    }
  }
  return unsure ? undefined : null;
}

export async function findCompanyBoards(
  db: Db,
  profileId: string,
  ctx: SourceContext,
  opts: { now: Date; maxProbes: number; log?: (m: string) => void; /** The dedupe key a posting would be stored under. */ keyOf: (job: RawJob) => string },
): Promise<BoardLookupResult> {
  const log = opts.log ?? (() => {});
  const cached = db.prepare('SELECT ats, board, checked_at FROM company_boards WHERE company_norm = ?');
  const remember = db.prepare(
    `INSERT INTO company_boards (company_norm, ats, board, checked_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (company_norm) DO UPDATE SET ats = excluded.ats, board = excluded.board, checked_at = excluded.checked_at`,
  );
  const missCutoff = new Date(opts.now.getTime() - MISS_TTL_DAYS * 86_400_000).toISOString();
  const result: BoardLookupResult = { probed: 0, matched: [] };

  for (const [key, stuck] of stuckCompanies(db, profileId)) {
    const hit = cached.get(key) as { ats: string | null; board: string | null; checked_at: string } | undefined;
    let found: Pick<Employer, 'ats' | 'board'> | null | undefined;
    if (hit?.board && hit.ats === 'greenhouse') found = { ats: 'greenhouse', board: hit.board };
    else if (hit && hit.checked_at >= missCutoff) continue; // looked recently, nothing there
    else {
      if (result.probed >= opts.maxProbes) continue; // the rest wait for the next run
      result.probed++;
      found = await probeCompanyBoard(stuck.company, ctx);
      if (found === undefined) continue; // couldn't tell (rate limit, outage): try again next run
      remember.run(key, found?.ats ?? null, found?.board ?? null, opts.now.toISOString());
      if (found) log(`  found ${stuck.company} on ${found.ats} (${found.board})`);
    }
    if (!found) continue;
    const employer = { name: stuck.company, ats: found.ats, board: found.board } as Employer;
    try {
      const jobs = (await fetchGreenhouse(employer, ctx)).filter((j) => stuck.keys.has(opts.keyOf(j)));
      if (jobs.length) result.matched.push({ employer, jobs });
    } catch {
      // A board that fails today is simply tried again tomorrow.
    }
  }
  return result;
}
