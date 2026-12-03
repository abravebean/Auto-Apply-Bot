import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Forward-only migrations. Every table carries profile_id so one database can
 * later serve several users without schema changes.
 */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE jobs (
    id               INTEGER PRIMARY KEY,
    profile_id       TEXT NOT NULL,
    dedupe_key       TEXT NOT NULL,
    source           TEXT NOT NULL,
    source_job_id    TEXT NOT NULL,
    company          TEXT NOT NULL,
    title            TEXT NOT NULL,
    title_norm       TEXT NOT NULL,
    location_raw     TEXT NOT NULL,
    location_fit     TEXT NOT NULL CHECK (location_fit IN ('dfw', 'remote_us', 'other')),
    listing_url      TEXT NOT NULL,
    apply_url        TEXT,
    ats              TEXT NOT NULL,
    description_text TEXT NOT NULL,
    years_min        INTEGER,
    posted_at        TEXT,
    first_seen_at    TEXT NOT NULL,
    last_seen_at     TEXT NOT NULL,
    status           TEXT NOT NULL,
    status_reason    TEXT,
    UNIQUE (profile_id, dedupe_key)
  );
  CREATE INDEX jobs_status ON jobs (profile_id, status);

  CREATE TABLE job_sources (
    id            INTEGER PRIMARY KEY,
    job_id        INTEGER NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
    profile_id    TEXT NOT NULL,
    source        TEXT NOT NULL,
    source_job_id TEXT NOT NULL,
    listing_url   TEXT NOT NULL,
    seen_at       TEXT NOT NULL,
    UNIQUE (profile_id, source, source_job_id)
  );

  CREATE TABLE runs (
    id           INTEGER PRIMARY KEY,
    profile_id   TEXT NOT NULL,
    stage        TEXT NOT NULL,
    started_at   TEXT NOT NULL,
    finished_at  TEXT,
    summary_json TEXT
  );
  `,
  `
  CREATE TABLE rankings (
    job_id              INTEGER PRIMARY KEY REFERENCES jobs (id) ON DELETE CASCADE,
    profile_id          TEXT NOT NULL,
    ranker_version      TEXT NOT NULL,
    score               INTEGER NOT NULL CHECK (score BETWEEN 0 AND 100),
    decision            TEXT NOT NULL CHECK (decision IN ('auto', 'review', 'skip')),
    senior_flag         INTEGER NOT NULL,
    breakdown_json      TEXT NOT NULL,
    reasons_json        TEXT NOT NULL,
    gaps_json           TEXT NOT NULL,
    blockers_json       TEXT NOT NULL,
    matched_skills_json TEXT NOT NULL,
    missing_skills_json TEXT NOT NULL,
    ranked_at           TEXT NOT NULL
  );
  CREATE INDEX rankings_score ON rankings (profile_id, score DESC);
  `,
  `ALTER TABLE jobs ADD COLUMN apply_links_json TEXT;`,
  `
  CREATE TABLE tailored_resumes (
    job_id          INTEGER PRIMARY KEY REFERENCES jobs (id) ON DELETE CASCADE,
    profile_id      TEXT NOT NULL,
    tailor_version  TEXT NOT NULL,
    ok              INTEGER NOT NULL,
    pdf_path        TEXT,
    pages           INTEGER,
    resume_json     TEXT NOT NULL,
    gaps_json       TEXT NOT NULL,
    violations_json TEXT NOT NULL,
    created_at      TEXT NOT NULL
  );
  `,
  `ALTER TABLE tailored_resumes ADD COLUMN inputs_hash TEXT;`,
  `
  CREATE TABLE applications (
    job_id            INTEGER PRIMARY KEY REFERENCES jobs (id) ON DELETE CASCADE,
    profile_id        TEXT NOT NULL,
    applied_at        TEXT NOT NULL,
    method            TEXT NOT NULL CHECK (method IN ('bot', 'manual')),
    resume_path       TEXT,
    status            TEXT NOT NULL CHECK (status IN ('applied', 'response', 'interview', 'offer', 'rejected', 'withdrawn')),
    status_updated_at TEXT NOT NULL,
    notes             TEXT,
    answers_json      TEXT,
    confirmation_path TEXT
  );
  CREATE TABLE application_events (
    id         INTEGER PRIMARY KEY,
    job_id     INTEGER NOT NULL REFERENCES applications (job_id) ON DELETE CASCADE,
    profile_id TEXT NOT NULL,
    status     TEXT NOT NULL,
    at         TEXT NOT NULL,
    note       TEXT
  );
  `,
  `
  CREATE TABLE apply_attempts (
    id              INTEGER PRIMARY KEY,
    job_id          INTEGER NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
    profile_id      TEXT NOT NULL,
    mode            TEXT NOT NULL CHECK (mode IN ('dry', 'real')),
    outcome         TEXT NOT NULL,
    reason          TEXT,
    url             TEXT NOT NULL,
    answers_json    TEXT NOT NULL,
    unanswered_json TEXT NOT NULL,
    screenshot_path TEXT,
    at              TEXT NOT NULL
  );
  CREATE INDEX apply_attempts_job ON apply_attempts (job_id, at DESC);
  `,
  `
  -- Which public ATS board (if any) a company posts on, found by looking it up. Shared by every profile;
  -- a miss is remembered too (board NULL) so the same company isn't probed every day.
  CREATE TABLE company_boards (
    company_norm TEXT PRIMARY KEY,
    ats          TEXT,
    board        TEXT,
    checked_at   TEXT NOT NULL
  );
  `,
];

export type Db = DatabaseSync;

export function openDb(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 10000;'); // wait for a concurrent run instead of failing
  migrate(db);
  return db;
}

function migrate(db: Db): void {
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
  const row = db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number | null };
  const current = row.v ?? 0;
  for (let i = current; i < MIGRATIONS.length; i++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[i]!);
      db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(i + 1);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}
