import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../config/load.ts';
import { openDb } from '../db/db.ts';
import { seedDemo } from './seed.ts';
import { seedSecondPerson } from './second-person.ts';
import { fileProfiles } from '../dashboard/people.ts';

/**
 * `demo`: a throwaway database in a temp folder, seeded with the fictional
 * example profile and fictional companies, served on the dashboard. Nothing
 * touches data/ or profiles/me, and nothing goes over the network.
 */
export async function runDemo(opts: { port: number; pdfs: boolean }): Promise<void> {
  const demo = await startDemo(opts);
  console.log(`\nDemo dashboard running at ${demo.url}  (Ctrl+C to stop; the demo data is deleted on exit)`);
  await new Promise<void>((resolveStop) => {
    process.once('SIGINT', () => resolveStop());
    process.once('SIGTERM', () => resolveStop());
  });
  await demo.close();
}

/** Builds the demo database and serves it; `close()` stops the server and deletes the temp folder. */
export async function startDemo(opts: { port: number; pdfs: boolean }): Promise<{ url: string; close: () => Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), 'auto-apply-demo-'));
  // The demo's own profiles folder: the example person plus a second fictional person. "Add a person"
  // in the demo writes here too, so it never touches the real profiles/.
  cpSync(join('profiles', 'example'), join(dir, 'profiles', 'example'), { recursive: true });
  const config = loadConfig('example', dir);
  const db = openDb(join(dir, 'demo.db'));
  const resumesDir = join(dir, 'resumes');
  console.log('Building demo data (fictional candidate and companies)…');

  let browser: import('playwright').Browser | undefined;
  if (opts.pdfs) {
    try {
      const { launchBrowser } = await import('../browser.ts');
      browser = await launchBrowser();
    } catch {
      console.log('No Chrome/Chromium found: skipping resume PDFs (run `npx playwright install chromium` to include them).');
    }
  }
  try {
    const r = await seedDemo(db, config, { browser, resumesDir, log: (m) => console.log(`  ${m}`) });
    console.log(`  ${r.jobs} jobs, ${r.resumes} tailored resumes, ${r.applications} applications`);
    const riley = seedSecondPerson(db, dir);
    console.log(`  second person: ${riley.profile.display_name} (${riley.targets.search_terms.join(', ')}, ${riley.profile.current_location.city})`);
  } finally {
    await browser?.close();
  }

  const { startDashboard } = await import('../dashboard/server.ts');
  const dash = await startDashboard({
    db,
    config,
    port: opts.port,
    exportDir: join(dir, 'exports'),
    resumesDir,
    screenshotsDir: join(dir, 'applications'),
    demo: true,
    people: fileProfiles(dir, { includeExample: true }),
    log: (m) => console.error(m),
  });
  return {
    url: dash.url,
    close: async () => {
      await dash.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
