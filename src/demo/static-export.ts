import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { startDemo } from './run.ts';

/**
 * `demo-site`: a read-only copy of the demo dashboard as plain files, for GitHub Pages or any static host.
 *
 * It starts the normal demo (fictional people and companies only), saves every read-only API response as a
 * file under api/, and ships the dashboard's own HTML/CSS/JS unchanged plus static-demo.js, which answers
 * the dashboard's /api requests from those files. Anything that would change data (approve, mark applied,
 * add a person) answers "read-only demo". No server, no personal data, nothing to run.
 */
const PUBLIC = join('src', 'dashboard', 'public');

/** Where a dashboard request is saved: api/people.json, api/p/<person>/jobs/14.json, .../resume.pdf. Shared with the shim. */
export function staticPath(path: string, profile: string): string {
  const rest = path.replace(/^\/api\//, '');
  if (rest === 'people') return 'api/people.json';
  const ext = rest.endsWith('/resume') ? '.pdf' : rest.endsWith('/screenshot') ? '.png' : rest.endsWith('.xlsx') ? '' : '.json';
  return `api/p/${profile}/${rest}${ext}`;
}

export async function exportDemoSite(opts: { outDir: string; pdfs: boolean; log?: (m: string) => void }): Promise<{ files: number }> {
  const log = opts.log ?? (() => {});
  rmSync(opts.outDir, { recursive: true, force: true });
  mkdirSync(opts.outDir, { recursive: true });
  const demo = await startDemo({ port: 0, pdfs: opts.pdfs });
  let files = 0;
  const save = (rel: string, body: Buffer | string) => {
    const target = join(opts.outDir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
    files++;
  };
  const get = async (path: string, profile?: string): Promise<Response> => {
    const url = new URL(path, demo.url);
    if (profile) url.searchParams.set('profile', profile);
    return fetch(url);
  };
  try {
    const people = (await (await get('/api/people')).json()) as Array<{ id: string }>;
    save(staticPath('/api/people', ''), JSON.stringify(people));
    for (const { id: profile } of people) {
      for (const path of ['/api/summary', '/api/activity', '/api/jobs', '/api/applications', '/api/stats']) {
        const res = await get(path, profile);
        if (!res.ok) throw new Error(`${path} for ${profile}: HTTP ${res.status}`);
        save(staticPath(path, profile), await res.text());
      }
      const xlsx = await get('/api/export.xlsx', profile);
      if (xlsx.ok) save(staticPath('/api/export.xlsx', profile), Buffer.from(await xlsx.arrayBuffer()));
      const jobs = (await (await get('/api/jobs', profile)).json()) as Array<{ id: number }>;
      for (const { id } of jobs) {
        const detail = await get(`/api/jobs/${id}`, profile);
        if (!detail.ok) continue;
        const d = (await detail.json()) as { resume?: { ok?: boolean }; lastAttempt?: { hasScreenshot?: boolean } };
        save(staticPath(`/api/jobs/${id}`, profile), JSON.stringify(d));
        for (const [want, kind] of [[d.resume?.ok, 'resume'], [d.lastAttempt?.hasScreenshot, 'screenshot']] as const) {
          if (!want) continue;
          const file = await get(`/api/jobs/${id}/${kind}`, profile);
          if (file.ok) save(staticPath(`/api/jobs/${id}/${kind}`, profile), Buffer.from(await file.arrayBuffer()));
        }
      }
      log(`  ${profile}: ${jobs.length} jobs`);
    }
  } finally {
    await demo.close();
  }

  // The dashboard itself, unchanged except for relative asset paths and the read-only shim loading first.
  let html = readFileSync(join(PUBLIC, 'index.html'), 'utf8')
    .replace('href="/styles.css"', 'href="styles.css"')
    .replace('<script type="module" src="/app.js"></script>', '<script src="static-demo.js"></script>\n  <script type="module" src="app.js"></script>');
  if (!html.includes('static-demo.js')) throw new Error('index.html changed: could not insert the static demo shim');
  const banner = 'Fictional candidate and companies, scored and tailored by the real pipeline. Nothing here is sent anywhere.';
  if (!html.includes(banner)) throw new Error('index.html changed: could not find the demo banner');
  html = html.replace(banner, `${banner} This copy is read-only: browse everything; buttons that change data are switched off.`);
  save('index.html', html);
  for (const f of ['app.js', 'styles.css']) copyFileSync(join(PUBLIC, f), join(opts.outDir, f));
  save('static-demo.js', readFileSync(join('src', 'demo', 'static-demo.js'), 'utf8'));
  save('.nojekyll', '');
  return { files: files + 2 };
}
