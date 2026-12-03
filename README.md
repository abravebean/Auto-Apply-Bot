# Auto-Apply

[![CI](https://github.com/abravebean/Auto-Apply-Bot/actions/workflows/ci.yml/badge.svg)](https://github.com/abravebean/Auto-Apply-Bot/actions/workflows/ci.yml)
**[▶ Live demo](https://abravebean.github.io/Auto-Apply-Bot/)**: the real dashboard with fictional data, read-only, nothing to install.

A job-application agent that finds roles, ranks them against a real resume, builds a truthful one-page resume (and, where a form requires one, a cover letter) for each, and applies on the company's own application form. It refuses to invent facts, guess at answers, or get past anything meant to stop a bot.

Built in TypeScript on Node 26 with Playwright, SQLite and zero paid APIs. **370+ tests**, including Playwright suites against mock Greenhouse (classic and current type-to-search forms), Lever, Workday, Oracle-style and CAPTCHA forms.

```
discover ─► rank ─► tailor ─► apply ─► report
 company      rules-only   one-page PDF,    fills the company's form,
 job boards   0-100 score  every line       submits only when every
 + Google     with reasons traced to the    question is answered from
 Jobs         and gaps     master resume    the user's own config
```

## See it in 30 seconds

Open the **[live demo](https://abravebean.github.io/Auto-Apply-Bot/)**: click any job for its score breakdown, tailored resume PDF and the bot's last form attempt; switch people in the sidebar; press `/` to search, `1`–`7` to change pages. Or run it locally, where approvals and the rest are clickable:

```bash
npm install
npm run demo               # http://127.0.0.1:4173
npm run demo:site          # the read-only static copy, written to site/
```

The demo uses a fictional candidate and fictional companies (on reserved `.example` domains). Their postings go through the real ranking and tailoring code, so every score, reason, blocker and one-page PDF on screen is what the system actually computes. The history (applications, interviews, three weeks of daily runs) is scripted. The demo never reads real profiles, `data/` or `.env`, makes no network requests, and deletes its temp database on exit.

![Overview: the pipeline with live counts, what needs a human, recent activity](docs/screenshots/overview.png)

| | |
|---|---|
| ![Job detail: score breakdown, reasons, gaps, the bot's last attempt](docs/screenshots/job-detail.png) | ![Review queue: 60-79 scores and blocked jobs wait for a human](docs/screenshots/review-queue.png) |
| ![Activity: every scheduled run and every form attempt](docs/screenshots/activity.png) | ![Dark mode](docs/screenshots/overview-dark.png) |
| ![Insights: applications per week and interview rate by source and fit score](docs/screenshots/insights.png) | |

## What it does

| Stage | What happens | Key guarantee |
|---|---|---|
| **Discover** | Pulls jobs from Greenhouse, Lever, Ashby, SmartRecruiters, Workday and Oracle public JSON endpoints, plus Google Jobs (via SerpApi) | LinkedIn/Indeed are never automated; aggregator links resolve to the company's own page (or its Greenhouse board, verified by name and matched by company + title + location), or the job is marked unresolved. Jobs taken off a company board are closed |
| **Rank** | Scores 0-100: skills 40, seniority 20, domain 15, location 15, title 10 | Every score stores its breakdown, top reasons and gaps; hard blockers quote the posting line |
| **Tailor** | Picks the most relevant bullets per role, reorders skills, chooses an approved summary, renders an ATS-friendly PDF | A validator rejects any line not traceable to the master resume, plus user-defined forbidden terms, metrics and titles |
| **Apply** | Opens the company's own form (Greenhouse's hosted form, Lever/Ashby's application step), fills text, drop-downs and type-to-search fields, attaches the resume and, where required, a cover letter; logs every answer and screenshots the confirmation | Never guesses, never creates accounts, never solves CAPTCHAs or enters emailed codes, never applies twice; dry runs send no data. The cover letter is the tailored resume's own summary and bullets, verbatim |
| **Track** | Local dashboard + Excel tracker | Binds to 127.0.0.1, blocks DNS rebinding and cross-origin writes |

## Design decisions worth talking about

**Code decides, data describes.** Ranking and tailoring are deterministic rules, not an LLM. That makes every decision explainable (`show <id>` prints why a job scored 82), testable (each rule has unit tests), free to run, and — most importantly — makes the no-invention guarantee *enforceable in code*: tailoring can only select and reorder verbatim master-resume lines, and the validator proves it before a PDF is written.

**Never guess.** The form filler maps each question to the user's `answers.yaml`. A required question it can't answer (a free-text essay, a numeric "years of experience" field, a consent box the user hasn't opted into, an EEO question with no "decline" option) stops the application and lists the question for the user. Optional unknowns stay blank. The one piece of prose it writes is a required cover letter (or required "why are you interested" box): a letter assembled from the tailored resume's own summary and top bullets, verbatim, with nothing added.

**Walls are walls.** CAPTCHAs, sign-in pages, account creation, emailed verification codes and bot-detection pages all stop the run and queue the job. There is deliberately no code path that works around them.

**Say what only the person can do.** Workday, Taleo, SuccessFactors, iCIMS and Oracle always need a candidate account or an emailed code, so the bot doesn't open them at all: it records why and leaves them for `assist`. Jobs found only on job boards have no form the bot may use. Both kinds are listed on the review page under "Only you can apply", with the link and an "I applied" button, instead of sitting approved forever.

**Assist mode, because walls are common.** On the first real run every reachable form stopped at a CAPTCHA, an account wall or an emailed code. Rather than weaken the rules, `assist` splits the work: the bot opens the form in a visible browser and fills everything it can answer from the user's config, and the person does the parts meant for a person (the CAPTCHA, the sign-in, the final submit). The bot watches for the confirmation page and records the application. A saved local browser profile keeps sign-ins between applications.

**Never twice, even when things go wrong.** A duplicate application is the worst failure, so the run loop is built for it. Anything that happens after the submit click (the tab crashes, the page closes) counts as *sent* and is recorded, never retried. `run`, `apply` and `assist` take a single-instance lock, so the daily schedule and a manual run can't race to the same form. A watchdog ends a hung run so launchd can start the next one. One job crashing the browser is logged and the queue moves on.

**For other people too, with their permission.** The People page adds someone from their resume: the PDF is read into a draft (every line verbatim, anything unclear flagged rather than guessed), you check it, *they* answer the questions only they can (work authorization, sponsorship, relocation, consent), and you record their permission: who, how, when. Their job titles, skills, metro area and industries come from their own profile, so a data analyst in Denver is ranked as a data analyst in Denver. A profile without recorded permission still finds, ranks, tailors and dry-runs forms, but never submits; the daily `run` covers everyone and keeps each person's data, browser sign-ins and Excel tracker separate.

**Real data drove the tests.** Each live run was checked by hand, and every misjudgment became a regression test. Some examples:

- 22 of 23 "auto-apply" jobs from Google pointed at job boards, not the company → apply links became an **allowlist** (known ATS or the company's own domain)
- "Bachelor's degree or four or more years of work experience" was read as a hard degree requirement → equivalence clauses are parsed per sentence, including spelled-out numbers
- "a high degree of value" and "MS Office" were read as degree requirements → handled as idioms
- A Lead SDET scored exactly 80 and would have been auto-submitted → senior-flagged roles never auto-apply
- **An Ashby form uploaded the resume the moment it was attached** → dry runs now block every data-sending request once filling starts (test: a local server that counts what it receives)
- A SerpApi 401 put the API key into the logs → URLs are redacted in every error
- 59 approved jobs had only job-board links and could never be sent, silently → the "Only you can apply" list, and a lookup of the company's own Greenhouse board
- Every Workday posting ended as "no form" after a full page load → account-wall systems are recognised before opening them
- A careers page's footer newsletter box was taken for the application form, and the applicant's email typed into it → a page counts as an application only if it asks for a name or a resume
- Greenhouse's current forms use type-to-search drop-downs for country, city, school and every yes/no question: one real posting showed 51 "unanswered" questions → the bot now opens each drop-down, searches, and picks only an exact match (a city must match the state too); that posting went to zero
- "Why are you leaving your current role?" matched the current-job-title rule → questions asking *why* never get a fact-field answer
- One Wi-Fi drop failed every job board in a run → network errors are retried, then fail fast for the rest of an outage

## Quick start

```bash
npm install
cp -r profiles/example profiles/me      # then edit every file in profiles/me (gitignored)
cp .env.example .env                     # SERPAPI_KEY=... (optional; free plan works)

npm run bot -- run --dry-run             # whole pipeline, fills forms, submits nothing
npm run bot -- dashboard                 # http://127.0.0.1:4173
```

Uses the installed Google Chrome; otherwise `npx playwright install chromium`.

## Commands

| Command | Purpose |
|---|---|
| `run [--dry-run]` | Whole pipeline for cron, ending in one line: `X found, Y applied, Z waiting on you` (`--max-minutes`, default 120) |
| `discover` | Find jobs (`--no-google`, `--no-boards`, `--employer`) |
| `rank` / `ranked` / `show <id>` | Score jobs, list them, explain one |
| `tailor [--job <id>]` | Build validated one-page PDFs |
| `apply [--dry-run] [--job <id>]` | Fill and submit eligible forms (auto-ranked or approved), capped per day |
| `assist [--job <id>]` | Fill each approved form in a visible browser; **you** solve the CAPTCHA / sign in and click submit; the confirmation is recorded automatically |
| `dashboard` | Local web UI: overview, jobs, review queue, applications board, activity, insights, people (`/` search, `1`-`7` pages) |
| `demo` | The dashboard with fictional data in a throwaway database (two people; try "Add a person") |
| `demo-site [dir]` | The demo as a read-only static site (what the live demo is); a GitHub Actions workflow rebuilds it daily |
| `export` | Write the Excel tracker (`data/exports/<profile>-applications.xlsx`) |

## Configuration (per user)

Everything personal lives in `profiles/<id>/` (only `profiles/example` is committed):

- `profile.yaml` — contact details, location, years of experience, goal date
- `master-resume.yaml` — the single source of truth; bullets have ids
- `answers.yaml` — screening answers, EEO preferences, consent opt-in
- `targets.yaml` — search terms, DFW/remote, employers and their ATS, Google Jobs budget
- `rules.yaml` — score weights, thresholds (auto 80+, review 60-79), daily cap, pacing, resume rules

Every table carries `profile_id`, so the same database can serve several users later without schema changes.

## Scheduling

The pipeline is idempotent: each run only does new work. On macOS, `scheduling/auto-apply.plist.example` is a launchd template that runs `run` daily; Google Jobs is searched every 2 days to stay inside SerpApi's free plan.

## Testing

```bash
npm test            # 370+ tests: unit, integration, Playwright against mock ATS forms
npm run typecheck   # strict TypeScript
```

| Suite | Covers |
|---|---|
| `tests/unit` | location/title/years parsing, dedupe, polite HTTP (rate limits, retries, redaction), scoring, blockers, the resume validator, bullet selection, question→answer mapping |
| `tests/integration` | each ATS parser, SQLite repositories, resume rendering (one page, escaping), tailoring staleness, dashboard API security, Excel output |
| Playwright | dry-run and real submission against mock Greenhouse (classic and type-to-search)/Lever/Workday/CAPTCHA/Cloudflare/Oracle-style/SPA forms; the dashboard driven end to end |

## Project layout

```
src/
  discovery/   sources/ (one file per ATS), normalize, dedupe, polite http
  ranking/     skills dictionary, section parser, blockers, scoring
  tailoring/   selection, validator, PDF rendering, cover letters
  apply/       question mapping, form engine, run loop
  dashboard/   server (node:http) + public/ (vanilla JS, no build step)
  export/      Excel writer
  pipeline/    the cron entry point
  demo/        fictional seed data for `demo`, and the static export for the live demo
  lock.ts      one bot process per database
tests/         unit, integration, fixtures/forms (mock ATS pages)
profiles/      example/ committed; real profiles gitignored
```
