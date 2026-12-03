import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig, type BotConfig } from './config/load.ts';
import { openDb } from './db/db.ts';
import { listJobs, reResolveAggregatorJobs } from './db/jobs.ts';
import { resolveApplyUrl } from './discovery/sources/google-jobs.ts';
import { PoliteHttp } from './discovery/http.ts';
import { discover, type DiscoverySummary } from './discovery/run.ts';
import { listRanked, rankPending, type RankedRow } from './ranking/run.ts';
import type { Decision } from './ranking/score.ts';
import { tailorJobs } from './tailoring/run.ts';
import { acquireLock, type Lock } from './lock.ts';
import { discoverRuns } from './db/runs.ts';

/** Commands that drive a browser against real application forms: one at a time per database. */
const EXCLUSIVE = new Set(['run', 'apply', 'assist']);
const DEFAULT_MAX_MINUTES = 120;

const USAGE = `Usage: node src/cli.ts <command> [options]

Commands:
  discover   Find matching jobs on company ATS boards (and Google Jobs) and store them
  reresolve  Re-check aggregator jobs' apply links against the company-page allowlist (free)
  rank       Score new jobs 0-100 against your master resume (rules-only, free)
  ranked     List ranked jobs by score (--decision auto|review|skip)
  show <id>  Explain one job's score: breakdown, reasons, gaps, blockers
  tailor     Build a validated one-page PDF resume for each auto/review job (--job <id>, --limit, --force)
  apply      Fill and SUBMIT eligible company forms (auto jobs + ones you approved), capped per day.
             --dry-run fills without submitting. Saves screenshots and every answer.
             (--job <id>, --limit, --headed to watch)
  assist     Fill each approved form in a visible Chrome window; YOU solve CAPTCHAs/sign-ins
             and click submit, and it records the application (--job <id>, --limit)
  run        Whole pipeline for cron: discover → rank → tailor → apply → one-line report, for you and
             everyone added on the People page (people without recorded permission get a dry run).
             --dry-run fills forms without submitting; --profile <id> runs one person
  dashboard  Open the local dashboard (--port, default 4173)
  demo-site  The demo as a read-only static site (GitHub Pages) in site/ or the folder given
  demo       Dashboard with fictional demo data in a temp database, for showing the project
             without personal data (--port, --no-pdf to skip building resume PDFs)
  export     Write the Excel tracker to data/exports/<profile>-applications.xlsx
  jobs       List stored jobs

Options:
  --profile <id>      Profile folder under profiles/ (default: me; run: everyone, see the People page)
  --db <path>         SQLite file (default: data/app.db)
  --employer <name>   discover: only this employer (repeatable)
  --no-google         discover: skip Google Jobs
  --no-boards         discover: skip company ATS boards (Google Jobs only)
  --status <status>   jobs: filter by status (discovered, filtered, unresolved, ...)
  --limit <n>         jobs: max rows (default 50); tailor: max resumes to build
  --all               rank: re-rank every job (after editing rules or the master resume)
  --decision <d>      ranked: only auto, review or skip
  --max-minutes <n>   run: give up after n minutes so a hung browser can't block tomorrow's run (default ${DEFAULT_MAX_MINUTES})
`;

function printRankedRow(r: RankedRow): void {
  const b = r.ranking.breakdown;
  const flags = [r.senior_flag ? 'senior' : '', r.ranking.blockers.length ? 'BLOCKER' : ''].filter(Boolean).join(',');
  console.log(
    `${pad(String(r.id), 5)}${String(r.score).padStart(3)}  ${pad(r.decision, 7)}${pad(r.company, 21)}${pad(r.title, 48)}${pad(r.location_fit, 10)}` +
      `${pad(`${b.skills}/${b.seniority}/${b.domain}/${b.location}/${b.title}`, 15)}${flags}`,
  );
}

function printShow(r: RankedRow): void {
  const b = r.ranking.breakdown;
  console.log(`\n#${r.id}  ${r.title} — ${r.company}`);
  console.log(`${r.location_raw}  ·  ${r.ats}  ·  ${r.apply_url ?? '(no company apply page found)'}`);
  console.log(`\nScore ${r.score}/100 → ${r.decision.toUpperCase()}`);
  console.log(`  skills    ${String(b.skills).padStart(3)} / 40`);
  console.log(`  seniority ${String(b.seniority).padStart(3)} / 20`);
  console.log(`  domain    ${String(b.domain).padStart(3)} / 15`);
  console.log(`  location  ${String(b.location).padStart(3)} / 15`);
  console.log(`  title     ${String(b.title).padStart(3)} / 10`);
  console.log('\nWhy it fits:');
  for (const reason of r.ranking.reasons) console.log(`  + ${reason}`);
  console.log('\nGaps:');
  for (const gap of r.ranking.gaps) console.log(`  - ${gap}`);
  if (r.ranking.gaps.length === 0) console.log('  (none)');
  console.log(`\nMatched skills: ${r.ranking.matchedSkills.join(', ') || '(none)'}`);
}

function loadDotEnv(file = '.env'): void {
  if (!existsSync(file)) return;
  process.loadEnvFile(file);
}

/** Parses an optional positive-integer flag, rejecting values like "abc" or "0". */
function positiveInt(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${flag} must be a positive whole number, got "${value}"`);
  return n;
}

function pad(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s.padEnd(n);
}

function printDiscovery(summary: DiscoverySummary): void {
  console.log('\nSource'.padEnd(36), 'fetched  QA-title  in-target  new  dup  seen');
  for (const [name, s] of Object.entries(summary.bySource)) {
    console.log(
      pad(name, 35),
      String(s.fetched).padStart(7),
      String(s.titleMatched).padStart(9),
      String(s.inTargetLocation).padStart(10),
      String(s.new).padStart(4),
      String(s.duplicate).padStart(4),
      String(s.seen).padStart(5),
    );
  }
  for (const s of summary.skipped) console.log(`skipped  ${s.name}: ${s.reason}`);
  for (const e of summary.errors) console.log(`ERROR    ${e.name}: ${e.error}`);
  console.log(`\n${summary.newJobIds.length} new jobs in DFW or US-remote · ${summary.requests} HTTP requests · run #${summary.runId}`);
}

function parseCli() {
  return parseArgs({
    allowPositionals: true,
    options: {
      profile: { type: 'string' },
      db: { type: 'string', default: join('data', 'app.db') },
      employer: { type: 'string', multiple: true },
      'no-google': { type: 'boolean', default: false },
      'no-boards': { type: 'boolean', default: false },
      status: { type: 'string' },
      limit: { type: 'string' },
      all: { type: 'boolean', default: false },
      decision: { type: 'string' },
      job: { type: 'string', multiple: true },
      force: { type: 'boolean', default: false },
      port: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      headed: { type: 'boolean', default: false },
      'max-minutes': { type: 'string' },
      'no-pdf': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
}

async function main(): Promise<void> {
  const { values, positionals } = parseCli();
  const command = positionals[0];
  if (values.help || !command) {
    console.log(USAGE);
    return;
  }

  if (command === 'demo') {
    // Never reads profiles/me, data/ or .env.
    const { runDemo } = await import('./demo/run.ts');
    await runDemo({ port: positiveInt(values.port, '--port') ?? 4173, pdfs: !values['no-pdf'] });
    return;
  }

  if (command === 'demo-site') {
    // The demo as static files (GitHub Pages): fictional data only, read-only.
    const { exportDemoSite } = await import('./demo/static-export.ts');
    const outDir = positionals[1] ?? 'site';
    const r = await exportDemoSite({ outDir, pdfs: !values['no-pdf'], log: (m) => console.log(m) });
    console.log(`Wrote ${r.files} files to ${outDir}/ (open it with any static file server).`);
    return;
  }

  loadDotEnv();
  const config = loadConfig(values.profile ?? 'me');
  // Taken before the database is opened, so a second run can't even start reading candidates.
  const lock: Lock | null = EXCLUSIVE.has(command) && values.db !== ':memory:' ? acquireLock(`${values.db}.lock`, command) : null;
  const db = openDb(values.db);
  try {
    await runCommand(command, values, positionals, config, db);
  } finally {
    db.close();
    lock?.release();
  }
}

type Values = ReturnType<typeof parseCli>['values'];

async function runCommand(command: string, values: Values, positionals: string[], config: ReturnType<typeof loadConfig>, db: ReturnType<typeof openDb>): Promise<void> {
  switch (command) {
    case 'discover': {
      const http = new PoliteHttp({
        userAgent: config.rules.http.user_agent,
        minIntervalMs: config.rules.http.min_interval_ms_per_host,
      });
      const summary = await discover({
        config,
        db,
        http,
        log: (m) => console.log(m),
        onlyEmployers: values.employer,
        includeGoogle: !values['no-google'],
        includeBoards: !values['no-boards'],
        serpApiKey: process.env['SERPAPI_KEY'] || undefined,
      });
      printDiscovery(summary);
      break;
    }
    case 'reresolve': {
      const r = reResolveAggregatorJobs(db, config.profile.id, resolveApplyUrl);
      console.log(`Checked ${r.checked} aggregator jobs: ${r.changed} changed, ${r.nowUnresolved} now have no company apply page`);
      break;
    }
    case 'rank': {
      const s = rankPending(db, config, { all: values.all });
      console.log(`Ranked ${s.ranked} jobs → ${s.byDecision.auto} auto-apply, ${s.byDecision.review} review, ${s.byDecision.skip} skip`);
      console.log('\nRun `node src/cli.ts ranked` for the list, `node src/cli.ts show <id>` for one job.');
      break;
    }
    case 'ranked': {
      const decision = values.decision as Decision | undefined;
      if (decision && !['auto', 'review', 'skip'].includes(decision)) throw new Error('--decision must be auto, review or skip');
      const rows = listRanked(db, config.profile.id, { decision });
      console.log(`${pad('id', 5)}scr  ${pad('decide', 7)}${pad('company', 21)}${pad('title', 48)}${pad('where', 10)}${pad('sk/sn/dm/lc/ti', 15)}flags`);
      for (const r of rows) printRankedRow(r);
      console.log(`\n${rows.length} ranked jobs`);
      break;
    }
    case 'show': {
      const id = Number(positionals[1]);
      const [row] = Number.isInteger(id) ? listRanked(db, config.profile.id, { jobId: id }) : [];
      if (!row) {
        console.error(`No ranked job with id "${positionals[1] ?? ''}". Run \`rank\` first or check \`ranked\`.`);
        process.exitCode = 1;
      } else printShow(row);
      break;
    }
    case 'tailor': {
      const jobIds = values.job?.map(Number);
      const limit = positiveInt(values.limit, '--limit');
      // Loaded here so commands that never open a browser do not need Playwright.
      const { launchBrowser } = await import('./browser.ts');
      const browser = await launchBrowser();
      try {
        const { results, notRanked } = await tailorJobs(db, config, {
          browser,
          outDir: join('data', 'resumes'),
          jobIds,
          limit,
          force: values.force,
        });
        for (const r of results) {
          const status = r.ok ? `OK  ${r.pages}p ${String(r.bullets).padStart(2)} bullets` : 'BLOCKED';
          console.log(`${pad(String(r.jobId), 5)}${pad(status, 21)}${pad(r.company, 21)}${pad(r.title, 44)}${r.pdfPath ?? ''}`);
          for (const v of r.violations) console.log(`       ✗ ${v.rule}: ${v.detail}`);
        }
        for (const id of notRanked) console.log(`job ${id} has no ranking yet; run \`rank\` first`);
        const ok = results.filter((r) => r.ok).length;
        console.log(`\n${ok} resumes written, ${results.length - ok} blocked${results.length === 0 ? ' (nothing new to tailor; use --force to rebuild)' : ''}`);
      } finally {
        await browser.close();
      }
      break;
    }
    case 'apply': {
      const mode = values['dry-run'] ? 'dry' : 'real';
      if (mode === 'real') {
        console.log(`REAL MODE: eligible forms will be SUBMITTED (auto jobs + jobs you approved; max ${config.rules.apply.max_auto_submissions_per_day}/day). Use --dry-run to preview.\n`);
      }
      const jobIds = values.job?.map(Number);
      for (const id of jobIds ?? []) if (!Number.isInteger(id) || id <= 0) throw new Error(`Invalid job id "${id}"`);
      const { launchBrowser } = await import('./browser.ts');
      const { runApply } = await import('./apply/run.ts');
      const browser = await launchBrowser({ headless: !values.headed });
      try {
        const icon = { ready: 'READY  ', submitted: 'APPLIED', unconfirmed: 'SENT?  ', needs_review: 'REVIEW ', blocked: 'BLOCKED', closed: 'CLOSED ', no_form: 'NO FORM', error: 'ERROR  ' } as const;
        const results = await runApply(db, config, {
          browser,
          mode,
          outRoot: join('data', 'applications'),
          exportPath: join('data', 'exports', `${config.profile.id}-applications.xlsx`),
          jobIds,
          limit: positiveInt(values.limit, '--limit'),
          onAttempt: (a) => {
            console.log(`${pad(String(a.jobId), 5)}${icon[a.outcome]} ${pad(a.company, 22)}${pad(a.title, 44)}${a.answers.length} answered`);
            console.log(`       ${a.reason ?? ''}`);
            for (const u of a.unanswered) console.log(`       ? ${u.label}  (${u.reason})`);
          },
        });
        if (mode === 'dry') {
          const ready = results.filter((r) => r.outcome === 'ready').length;
          console.log(`\nDry run: ${results.length} forms opened, ${ready} would submit, ${results.length - ready} need you. Nothing was submitted.`);
        } else {
          const sent = results.filter((r) => r.outcome === 'submitted' || r.outcome === 'unconfirmed').length;
          console.log(`\n${sent} applications submitted, ${results.length - sent} need you. The dashboard and Excel file are updated.`);
        }
        if (results.length === 0) console.log('No eligible jobs: approve some in the dashboard review queue, or pass --job <id>.');
      } finally {
        await browser.close();
      }
      break;
    }
    case 'assist': {
      const jobIds = values.job?.map(Number);
      for (const id of jobIds ?? []) if (!Number.isInteger(id) || id <= 0) throw new Error(`Invalid job id "${id}"`);
      const { runAssist } = await import('./apply/assist-cli.ts');
      await runAssist(db, config, { jobIds, limit: positiveInt(values.limit, '--limit') });
      break;
    }
    case 'run': {
      // Watchdog: launchd won't start tomorrow's run while this one is alive, so a hang must end the process.
      // It restarts for each person, so a long run for one person doesn't eat the time of the people after them.
      const maxMinutes = positiveInt(values['max-minutes'], '--max-minutes') ?? DEFAULT_MAX_MINUTES;
      let watchdog: NodeJS.Timeout | undefined;
      const armWatchdog = (who: string) => {
        clearTimeout(watchdog);
        watchdog = setTimeout(() => {
          console.error(`[${new Date().toLocaleTimeString()}] Stopped: the run for ${who} took longer than ${maxMinutes} minutes (--max-minutes). Nothing half-done is recorded as applied unless its submit was clicked.`);
          process.exit(3);
        }, maxMinutes * 60_000);
        watchdog.unref();
      };
      const { launchBrowser } = await import('./browser.ts');
      const { runPipeline, formatSummary, googleDueToday } = await import('./pipeline/run.ts');
      const { listProfileIds, readiness } = await import('./onboard/profile.ts');
      // Without --profile, everyone: you, plus each person added on the People page. Someone whose permission
      // isn't recorded yet gets a dry run (found, ranked, tailored, forms filled, nothing submitted).
      const ids = values.profile ? [values.profile] : ['me', ...listProfileIds().filter((id) => id !== 'me' && id !== 'example')];
      const browser = await launchBrowser({ headless: !values.headed });
      try {
        for (const id of ids) {
          let person;
          try {
            person = id === config.profile.id ? config : loadConfig(id);
          } catch (err) {
            console.error(`\n[${id}] skipped: ${(err as Error).message}`);
            continue;
          }
          const ready = readiness(person);
          const dryRun = values['dry-run'] || !ready.canSubmit;
          const why = dryRun && !values['dry-run'] ? ` (dry run: needs ${ready.missing.join(', ')})` : '';
          if (ids.length > 1) console.log(`\n=== ${person.profile.display_name}${why}`);
          else if (why) console.log(`${person.profile.display_name}${why}`);
          armWatchdog(person.profile.display_name);
          await runOne(person, dryRun);
        }
      } finally {
        clearTimeout(watchdog);
        await browser.close();
      }
      break;

      async function runOne(config: BotConfig, dryRun: boolean): Promise<void> {
        const started = new Date();
        const includeGoogle = googleDueToday(discoverRuns(db, config.profile.id), started, config.targets.google_jobs.every_n_days);
        const summary = await runPipeline(db, config, {
          browser,
          dryRun,
          outDir: join('data', 'applications'),
          resumesDir: join('data', 'resumes'),
          exportPath: join('data', 'exports', `${config.profile.id}-applications.xlsx`),
          log: (m) => console.log(`[${new Date().toLocaleTimeString()}] ${m}`),
          discover: async () => {
            const http = new PoliteHttp({ userAgent: config.rules.http.user_agent, minIntervalMs: config.rules.http.min_interval_ms_per_host });
            const d = await discover({ config, db, http, includeGoogle, serpApiKey: process.env['SERPAPI_KEY'] || undefined });
            return {
              newJobs: d.newJobIds.length,
              googleSearched: d.googleSearches > 0,
              errors: d.errors.map((e) => `${e.name}: ${e.error}`),
            };
          },
        });
        console.log(`\n${started.toLocaleString()}  ${formatSummary(summary)}`);
      }
    }
    case 'dashboard': {
      const { startDashboard } = await import('./dashboard/server.ts');
      const dash = await startDashboard({
        db,
        config,
        port: positiveInt(values.port, '--port') ?? 4173,
        exportDir: join('data', 'exports'),
        resumesDir: join('data', 'resumes'),
        screenshotsDir: join('data', 'applications'),
        people: (await import('./dashboard/people.ts')).fileProfiles(process.cwd()),
        log: (m) => console.error(m),
      });
      console.log(`Dashboard running at ${dash.url}  (Ctrl+C to stop)`);
      await new Promise<void>((resolveStop) => process.once('SIGINT', () => resolveStop()));
      await dash.close();
      break;
    }
    case 'export': {
      const { writeApplicationsWorkbook } = await import('./export/excel.ts');
      const path = await writeApplicationsWorkbook(db, config, join('data', 'exports', `${config.profile.id}-applications.xlsx`));
      console.log(`Wrote ${path}`);
      break;
    }
    case 'jobs': {
      const rows = listJobs(db, config.profile.id, { status: values.status, limit: positiveInt(values.limit, '--limit') ?? 50 });
      console.log(`${pad('id', 5)}${pad('company', 22)}${pad('title', 52)}${pad('where', 10)}${pad('yrs', 5)}${pad('ats', 11)}status`);
      for (const r of rows) {
        console.log(
          `${pad(String(r.id), 5)}${pad(r.company, 22)}${pad(r.title, 52)}${pad(r.location_fit, 10)}${pad(r.years_min === null ? '-' : `${r.years_min}+`, 5)}${pad(r.ats, 11)}${r.status}${r.status_reason ? ` (${r.status_reason})` : ''}`,
        );
      }
      console.log(`\n${rows.length} rows`);
      break;
    }
    default:
      console.error(`Unknown command "${command}"\n`);
      console.log(USAGE);
      process.exitCode = 2;
  }
}

main().catch((err: unknown) => {
  // Plain message for expected errors; full stack only with DEBUG=1.
  if (process.env['DEBUG'] || !(err instanceof Error)) console.error(err);
  else console.error(`Error: ${err.message}`);
  process.exitCode = 1;
});
