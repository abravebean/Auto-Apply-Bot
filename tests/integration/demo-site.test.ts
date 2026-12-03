import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { exportDemoSite, staticPath } from '../../src/demo/static-export.ts';

describe('demo-site (read-only static demo)', () => {
  it('saves every read-only API response and ships the dashboard with the shim', async () => {
    const out = join(mkdtempSync(join(tmpdir(), 'demo-site-')), 'site');
    await exportDemoSite({ outDir: out, pdfs: false });
    const people = JSON.parse(readFileSync(join(out, 'api/people.json'), 'utf8')) as Array<{ id: string }>;
    expect(people.map((p) => p.id)).toEqual(['example', 'riley-chen']);
    for (const { id } of people) {
      for (const page of ['summary', 'activity', 'jobs', 'applications', 'stats']) {
        expect(existsSync(join(out, staticPath(`/api/${page}`, id))), `${id} ${page}`).toBe(true);
      }
      const jobs = JSON.parse(readFileSync(join(out, staticPath('/api/jobs', id)), 'utf8')) as Array<{ id: number }>;
      for (const j of jobs) expect(existsSync(join(out, staticPath(`/api/jobs/${j.id}`, id)))).toBe(true);
    }
    const html = readFileSync(join(out, 'index.html'), 'utf8');
    expect(html.indexOf('static-demo.js')).toBeLessThan(html.indexOf('app.js')); // the shim loads first
    expect(html).not.toMatch(/(href|src)="\/(?!api\/)/); // relative paths, so it works under /<repo>/ on GitHub Pages (the shim rewrites /api links)
    expect(html).toContain('read-only');
    // The shim's copy of staticPath must match this one.
    expect(readFileSync(join(out, 'static-demo.js'), 'utf8')).toContain("return `api/p/${profile}/${rest}${ext}`;");
  }, 120_000);

  it('maps API paths to file names', () => {
    expect(staticPath('/api/people', 'x')).toBe('api/people.json');
    expect(staticPath('/api/jobs/14', 'example')).toBe('api/p/example/jobs/14.json');
    expect(staticPath('/api/jobs/14/resume', 'example')).toBe('api/p/example/jobs/14/resume.pdf');
    expect(staticPath('/api/jobs/14/screenshot', 'example')).toBe('api/p/example/jobs/14/screenshot.png');
    expect(staticPath('/api/export.xlsx', 'example')).toBe('api/p/example/export.xlsx');
  });
});
