import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BotConfig } from '../config/load.ts';
import {
  APPLICATION_STATUSES,
  applicationStats,
  listApplications,
  recordApplication,
  setApplicationStatus,
  setReviewAction,
  type ReviewAction,
} from '../db/applications.ts';
import type { Db } from '../db/db.ts';
import { searchesUsedThisMonth } from '../discovery/sources/google-jobs.ts';
import { writeApplicationsWorkbook } from '../export/excel.ts';
import { listRanked } from '../ranking/run.ts';
import { lastAttempt, youApplyReason } from '../apply/run.ts';
import { listPipelineRuns } from '../pipeline/run.ts';
import { discoverRuns, sourceHealth } from '../db/runs.ts';
import { readiness } from '../onboard/profile.ts';
import { metroLabel } from '../config/states.ts';
import { AuthorizeBodySchema, draftFromUpload, setupFromBody, SetupBodySchema, type PeopleStore } from './people.ts';

/**
 * Local-only dashboard. Binds to 127.0.0.1, accepts requests only for a
 * localhost Host header (blocks DNS rebinding), and accepts writes only from
 * its own origin (blocks other websites posting to it). No accounts: it is a
 * single-user tool running on the user's machine.
 */
export interface DashboardOptions {
  db: Db;
  config: BotConfig;
  port: number;
  /** Where the Excel tracker is written. */
  exportDir: string;
  /** Tailored PDFs are only served from inside this folder. */
  resumesDir: string;
  /** Apply screenshots are only served from inside this folder. */
  screenshotsDir?: string;
  /** Marks the UI as showing fictional demo data. */
  demo?: boolean;
  /** Other people's profiles (switcher + "Add a person"). Without it the dashboard shows `config` only. */
  people?: PeopleStore;
  log?: (msg: string) => void;
}

export interface Dashboard {
  server: Server;
  url: string;
  close: () => Promise<void>;
}

const PUBLIC_DIR = join(fileURLToPath(new URL('.', import.meta.url)), 'public');
const STATIC: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8' },
};
// style-src-attr allows only style="" attributes (bar widths), never <style> blocks or scripts.
const CSP = "default-src 'self'; img-src 'self' data:; style-src 'self'; style-src-attr 'unsafe-inline'; script-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(json);
}

async function readJson(req: IncomingMessage, limit = 16_384): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, 'Request too large');
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, unknown>;
  } catch {
    throw new HttpError(400, 'Body must be a JSON object');
  }
}

const optString = (v: unknown, field: string, max = 2000): string | undefined => {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || v.length > max) throw new HttpError(400, `${field} must be text up to ${max} characters`);
  return v;
};

export function buildSummary(db: Db, config: BotConfig, now = new Date()) {
  const p = config.profile.id;
  const count = (sql: string, ...params: Array<string | number>) => (db.prepare(sql).get(p, ...params) as { n: number }).n;
  const ranked = listRanked(db, p);
  const offerBy = config.profile.goals?.offer_by;
  const goalDate = offerBy ? new Date(offerBy instanceof Date ? offerBy : `${offerBy}T00:00:00Z`) : null;
  const runs = discoverRuns(db, p);
  const searches = searchesUsedThisMonth(runs, now);
  const stats = applicationStats(db, p, now);
  const [lastRun] = listPipelineRuns(db, p, 1);
  return {
    profileName: config.profile.display_name,
    metro: metroLabel(config.targets.locations.metro.name),
    roleFamily: config.targets.role_family,
    lastRun: lastRun ? { startedAt: lastRun.startedAt, finishedAt: lastRun.finishedAt, summary: lastRun.summary } : null,
    goal: {
      offerBy: goalDate ? goalDate.toISOString().slice(0, 10) : null,
      daysLeft: goalDate ? Math.ceil((goalDate.getTime() - now.getTime()) / 86_400_000) : null,
    },
    counts: {
      found: ranked.length,
      filteredOut: count(`SELECT COUNT(*) AS n FROM jobs WHERE profile_id = ? AND status = 'filtered'`),
      auto: ranked.filter((r) => r.decision === 'auto' && !['applied', 'closed'].includes(r.status)).length,
      waitingOnYou: ranked.filter((r) => r.decision === 'review' && !['approved', 'dismissed', 'applied', 'closed'].includes(r.status)).length,
      approved: ranked.filter((r) => r.status === 'approved').length,
      youApply: ranked.filter((r) => youApplyReason(r)).length,
      skipped: ranked.filter((r) => r.decision === 'skip').length,
      resumes: count(`SELECT COUNT(*) AS n FROM tailored_resumes WHERE profile_id = ? AND ok = 1`),
      applied: stats.total,
      interviews: stats.interviews,
      offers: stats.byStatus.offer,
    },
    serpApi: { used: searches, budget: config.targets.google_jobs.monthly_search_budget },
    lastDiscovery: runs[0]?.finished_at ?? null,
    topMatches: ranked
      .filter((r) => !['applied', 'dismissed', 'closed'].includes(r.status) && r.decision !== 'skip')
      .slice(0, 6)
      .map((r) => ({ id: r.id, company: r.company, title: r.title, score: r.score, decision: r.decision, where: r.location_fit })),
  };
}

/** What the bot has been doing: pipeline runs, form attempts and application status changes. */
export function activity(db: Db, config: BotConfig) {
  const p = config.profile.id;
  const attempts = db
    .prepare(
      `SELECT a.job_id, j.company, j.title, a.mode, a.outcome, a.reason, a.at,
              (SELECT COUNT(*) FROM json_each(a.unanswered_json)) AS unanswered
       FROM apply_attempts a JOIN jobs j ON j.id = a.job_id WHERE a.profile_id = ? ORDER BY a.at DESC, a.id DESC LIMIT 40`,
    )
    .all(p) as Array<{ job_id: number; company: string; title: string; mode: string; outcome: string; reason: string | null; at: string; unanswered: number }>;
  const events = db
    .prepare(
      `SELECT e.job_id, j.company, j.title, e.status, e.at, e.note, a.method
       FROM application_events e JOIN jobs j ON j.id = e.job_id JOIN applications a ON a.job_id = e.job_id
       WHERE e.profile_id = ? ORDER BY e.at DESC, e.id DESC LIMIT 40`,
    )
    .all(p) as Array<{ job_id: number; company: string; title: string; status: string; at: string; note: string | null; method: string }>;
  return {
    runs: listPipelineRuns(db, p, 30),
    sources: sourceHealth(discoverRuns(db, p, 10)),
    // Discovery history predates pipeline-run records, so the chart uses it.
    discoveries: discoverRuns(db, p, 30).map((r) => ({ startedAt: r.started_at, newJobs: r.newJobs })),
    attempts: attempts.map((a) => ({ jobId: a.job_id, company: a.company, title: a.title, mode: a.mode, outcome: a.outcome, reason: a.reason, at: a.at, unanswered: a.unanswered })),
    events: events.map((e) => ({ jobId: e.job_id, company: e.company, title: e.title, status: e.status, at: e.at, note: e.note, method: e.method })),
  };
}

function jobList(db: Db, config: BotConfig) {
  const p = config.profile.id;
  const resumes = new Map(
    (db.prepare('SELECT job_id, ok FROM tailored_resumes WHERE profile_id = ?').all(p) as Array<{ job_id: number; ok: number }>).map((r) => [
      r.job_id,
      r.ok === 1,
    ]),
  );
  const apps = new Map(listApplications(db, p).map((a) => [a.jobId, a.status]));
  const extra = new Map(
    (db.prepare('SELECT id, source, listing_url, first_seen_at FROM jobs WHERE profile_id = ?').all(p) as Array<{
      id: number;
      source: string;
      listing_url: string;
      first_seen_at: string;
    }>).map((j) => [j.id, j]),
  );
  return listRanked(db, p).map((r) => ({
    id: r.id,
    company: r.company,
    title: r.title,
    location: r.location_raw,
    where: r.location_fit,
    source: extra.get(r.id)?.source,
    ats: r.ats,
    score: r.score,
    decision: r.decision,
    status: r.status,
    breakdown: r.ranking.breakdown,
    seniorFlag: r.senior_flag === 1,
    blockers: r.ranking.blockers.map((b) => b.kind),
    hasResume: resumes.get(r.id) === true,
    applicationStatus: apps.get(r.id) ?? null,
    applyUrl: r.apply_url,
    listingUrl: extra.get(r.id)?.listing_url,
    firstSeen: extra.get(r.id)?.first_seen_at,
    topReason: r.ranking.reasons[0] ?? null,
    topGap: r.ranking.gaps[0] ?? null,
    youApply: youApplyReason(r),
  }));
}

function jobDetail(db: Db, config: BotConfig, id: number) {
  const [r] = listRanked(db, config.profile.id, { jobId: id });
  if (!r) throw new HttpError(404, `Job ${id} not found`);
  const job = db.prepare('SELECT source, listing_url, description_text, first_seen_at, years_min FROM jobs WHERE id = ?').get(id) as {
    source: string;
    listing_url: string;
    description_text: string;
    first_seen_at: string;
    years_min: number | null;
  };
  const sources = db.prepare('SELECT source, listing_url FROM job_sources WHERE job_id = ?').all(id);
  const resume = db.prepare('SELECT ok, pages, gaps_json, violations_json, created_at FROM tailored_resumes WHERE job_id = ?').get(id) as
    | { ok: number; pages: number | null; gaps_json: string; violations_json: string; created_at: string }
    | undefined;
  const application = listApplications(db, config.profile.id).find((a) => a.jobId === id) ?? null;
  return {
    id: r.id,
    company: r.company,
    title: r.title,
    location: r.location_raw,
    where: r.location_fit,
    ats: r.ats,
    status: r.status,
    score: r.score,
    decision: r.decision,
    seniorFlag: r.senior_flag === 1,
    breakdown: r.ranking.breakdown,
    reasons: r.ranking.reasons,
    gaps: r.ranking.gaps,
    blockers: r.ranking.blockers,
    matchedSkills: r.ranking.matchedSkills,
    missingSkills: r.ranking.missingSkills,
    yearsMin: job.years_min,
    applyUrl: r.apply_url,
    youApply: youApplyReason(r),
    listingUrl: job.listing_url,
    source: job.source,
    sources,
    firstSeen: job.first_seen_at,
    description: job.description_text.slice(0, 6000),
    resume: resume
      ? { ok: resume.ok === 1, pages: resume.pages, gaps: JSON.parse(resume.gaps_json), violations: JSON.parse(resume.violations_json), builtAt: resume.created_at }
      : null,
    application,
    lastAttempt: lastAttempt(db, id),
    maxPoints: { skills: config.rules.scoring.weights.skills, seniority: config.rules.scoring.weights.seniority, domain: config.rules.scoring.weights.domain, location: config.rules.scoring.weights.location, title: config.rules.scoring.title_match_points },
  };
}

export async function startDashboard(opts: DashboardOptions): Promise<Dashboard> {
  const { db } = opts;
  const log = opts.log ?? (() => {});
  const resumesRoot = resolve(opts.resumesDir);
  const screenshotsRoot = resolve(opts.screenshotsDir ?? join(opts.resumesDir, '..', 'applications'));
  let port = opts.port;

  /** The person this request is about: ?profile=<id> (must exist), else the dashboard's own profile. */
  // The dashboard's own profile goes through the store too when there is one, so recording permission for it
  // (dashboard --profile <someone>) shows up without a restart.
  const self = (): BotConfig => {
    const own = opts.config.profile.id;
    if (!opts.people?.list().includes(own)) return opts.config;
    try {
      return opts.people.load(own);
    } catch {
      return opts.config; // edited into an invalid state since startup: keep showing what loaded
    }
  };
  const pick = (url: URL) => {
    const id = url.searchParams.get('profile');
    if (!id || id === opts.config.profile.id) return self();
    if (!opts.people || !/^[a-z0-9-]+$/.test(id) || !opts.people.list().includes(id)) throw new HttpError(404, `No profile "${id}"`);
    try {
      return opts.people.load(id);
    } catch (err) {
      throw new HttpError(400, `profiles/${id} has a problem: ${(err as Error).message}`);
    }
  };
  const personOf = (c: BotConfig) => ({
    id: c.profile.id,
    name: c.profile.display_name,
    managedBy: c.profile.managed_by ?? null,
    permission: c.profile.authorization ? { grantedBy: c.profile.authorization.granted_by, at: String(c.profile.authorization.granted_at).slice(0, 10), how: c.profile.authorization.how } : null,
    readiness: readiness(c),
  });

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
    if (!allowedHosts.includes(req.headers.host ?? '')) throw new HttpError(403, 'Forbidden host');
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
    const path = url.pathname;
    const method = req.method ?? 'GET';

    if (method === 'POST') {
      const origin = req.headers.origin;
      if (!origin || !allowedHosts.map((h) => `http://${h}`).includes(origin)) throw new HttpError(403, 'Forbidden origin');
      if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) throw new HttpError(415, 'Use application/json');
    }

    // ---- static app
    const asset = STATIC[path];
    if (method === 'GET' && asset) {
      res.writeHead(200, { 'Content-Type': asset.type, 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache' });
      res.end(readFileSync(join(PUBLIC_DIR, asset.file)));
      return;
    }

    // ---- people (multi-profile)
    let m: RegExpMatchArray | null;
    if (path.startsWith('/api/people')) return handlePeople(req, res, method, path);

    // ---- API (per person)
    const config = pick(url);
    const profileId = config.profile.id;
    const xlsxPath = join(opts.exportDir, `${profileId}-applications.xlsx`);
    const refreshExcel = async () => {
      try {
        await writeApplicationsWorkbook(db, config, xlsxPath);
      } catch (err) {
        log(`Could not update ${xlsxPath} (is it open in Excel?): ${(err as Error).message}`);
      }
    };
    if (method === 'GET' && path === '/api/summary') {
      return send(res, 200, { ...buildSummary(db, config), demo: opts.demo === true, person: personOf(config), multiPerson: Boolean(opts.people) });
    }
    if (method === 'GET' && path === '/api/activity') return send(res, 200, activity(db, config));
    if (method === 'GET' && path === '/api/jobs') return send(res, 200, jobList(db, config));
    if (method === 'GET' && path === '/api/applications') return send(res, 200, listApplications(db, profileId));
    if (method === 'GET' && path === '/api/stats') return send(res, 200, applicationStats(db, profileId));
    if (method === 'GET' && (m = path.match(/^\/api\/jobs\/(\d+)$/))) return send(res, 200, jobDetail(db, config, Number(m[1])));

    if (method === 'GET' && (m = path.match(/^\/api\/jobs\/(\d+)\/resume$/))) {
      const row = db.prepare('SELECT pdf_path FROM tailored_resumes WHERE job_id = ? AND profile_id = ? AND ok = 1').get(Number(m[1]), profileId) as
        | { pdf_path: string | null }
        | undefined;
      const file = row?.pdf_path ? resolve(row.pdf_path) : null;
      if (!file || !file.startsWith(resumesRoot + sep) || !existsSync(file)) throw new HttpError(404, 'No resume for this job yet');
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': 'inline', 'X-Content-Type-Options': 'nosniff' });
      createReadStream(file).pipe(res);
      return;
    }

    if (method === 'GET' && (m = path.match(/^\/api\/jobs\/(\d+)\/screenshot$/))) {
      const row = db.prepare('SELECT screenshot_path FROM apply_attempts WHERE job_id = ? AND profile_id = ? ORDER BY at DESC, id DESC LIMIT 1').get(Number(m[1]), profileId) as
        | { screenshot_path: string | null }
        | undefined;
      const file = row?.screenshot_path ? resolve(row.screenshot_path) : null;
      if (!file || !file.startsWith(screenshotsRoot + sep) || !existsSync(file)) throw new HttpError(404, 'No screenshot for this job');
      res.writeHead(200, { 'Content-Type': 'image/png', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
      createReadStream(file).pipe(res);
      return;
    }

    if (method === 'GET' && path === '/api/export.xlsx') {
      await writeApplicationsWorkbook(db, config, xlsxPath);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="${profileId}-applications.xlsx"`,
      });
      createReadStream(xlsxPath).pipe(res);
      return;
    }

    if (method === 'POST' && (m = path.match(/^\/api\/jobs\/(\d+)\/review$/))) {
      const body = await readJson(req);
      const action = body['action'];
      if (action !== 'approve' && action !== 'skip' && action !== 'reset') throw new HttpError(400, 'action must be approve, skip or reset');
      try {
        setReviewAction(db, profileId, Number(m[1]), action as ReviewAction);
      } catch (err) {
        throw new HttpError(404, (err as Error).message);
      }
      return send(res, 200, { ok: true });
    }

    if (method === 'POST' && (m = path.match(/^\/api\/jobs\/(\d+)\/applied$/))) {
      const jobId = Number(m[1]);
      const body = await readJson(req);
      const notes = optString(body['notes'], 'notes');
      const resume = db.prepare('SELECT pdf_path FROM tailored_resumes WHERE job_id = ? AND profile_id = ? AND ok = 1').get(jobId, profileId) as { pdf_path: string } | undefined;
      try {
        recordApplication(db, profileId, { jobId, method: 'manual', at: new Date().toISOString(), resumePath: resume?.pdf_path ?? null, notes });
      } catch (err) {
        const msg = (err as Error).message;
        throw new HttpError(/already applied/i.test(msg) ? 409 : 404, msg);
      }
      await refreshExcel();
      return send(res, 200, { ok: true });
    }

    if (method === 'POST' && (m = path.match(/^\/api\/applications\/(\d+)\/status$/))) {
      const body = await readJson(req);
      const status = body['status'];
      if (typeof status !== 'string' || !(APPLICATION_STATUSES as readonly string[]).includes(status)) {
        throw new HttpError(400, `status must be one of ${APPLICATION_STATUSES.join(', ')}`);
      }
      try {
        setApplicationStatus(db, profileId, Number(m[1]), status, new Date().toISOString(), optString(body['note'], 'note'));
      } catch (err) {
        throw new HttpError(404, (err as Error).message);
      }
      await refreshExcel();
      return send(res, 200, { ok: true });
    }

    throw new HttpError(404, 'Not found');
  };

  const handlePeople = async (req: IncomingMessage, res: ServerResponse, method: string, path: string): Promise<void> => {
    const people = opts.people;
    if (method === 'GET' && path === '/api/people') {
      const ids = people ? people.list().filter((id) => id !== opts.config.profile.id) : [];
      // One hand-edited profile with a mistake must not take the whole dashboard down: leave it out and say why.
      const all = [self()];
      for (const id of ids) {
        try {
          all.push(people!.load(id));
        } catch (err) {
          log(`People: skipped profiles/${id}: ${(err as Error).message}`);
        }
      }
      return send(
        res,
        200,
        all.map((c) => {
          const s = buildSummary(db, c);
          return { ...personOf(c), counts: { found: s.counts.found, applied: s.counts.applied, waiting: s.counts.waitingOnYou, interviews: s.counts.interviews } };
        }),
      );
    }
    if (!people) throw new HttpError(404, 'Not found');
    if (method === 'POST' && path === '/api/people/draft') {
      const body = await readJson(req, 8_000_000); // a resume PDF, base64
      try {
        return send(res, 200, await draftFromUpload(body));
      } catch (err) {
        throw new HttpError(400, `Could not read that resume: ${(err as Error).message}`);
      }
    }
    if (method === 'POST' && path === '/api/people') {
      const parsed = SetupBodySchema.safeParse(await readJson(req, 500_000));
      if (!parsed.success) {
        throw new HttpError(400, parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).slice(0, 5).join('; '));
      }
      try {
        const c = people.create(setupFromBody(parsed.data, [opts.config.profile.id, 'me', 'example', ...people.list()]));
        log(`Added profile ${c.profile.id} (${c.profile.display_name})`);
        return send(res, 200, { id: c.profile.id });
      } catch (err) {
        throw new HttpError(400, (err as Error).message);
      }
    }
    let m: RegExpMatchArray | null;
    if (method === 'POST' && (m = path.match(/^\/api\/people\/([a-z0-9-]+)\/authorization$/))) {
      if (!people.list().includes(m[1]!)) throw new HttpError(404, `No profile "${m[1]}"`);
      const parsed = AuthorizeBodySchema.safeParse(await readJson(req));
      if (!parsed.success) throw new HttpError(400, 'grantedBy and how are required');
      try {
        const c = people.authorize(m[1]!, { ...parsed.data, at: new Date().toISOString().slice(0, 10) });
        log(`Recorded ${parsed.data.grantedBy}'s permission for profile ${c.profile.id} (${parsed.data.how})`);
        return send(res, 200, personOf(c));
      } catch (err) {
        throw new HttpError(400, (err as Error).message);
      }
    }
    throw new HttpError(404, 'Not found');
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) log(`dashboard error: ${(err as Error).stack ?? String(err)}`);
      if (!res.headersSent) send(res, status, { error: status === 500 ? 'Internal error' : (err as Error).message });
      else res.end();
    });
  });

  await new Promise<void>((ok) => server.listen(opts.port, '127.0.0.1', ok));
  port = (server.address() as AddressInfo).port;
  return {
    server,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((ok, fail) => server.close((e) => (e ? fail(e) : ok()))),
  };
}
