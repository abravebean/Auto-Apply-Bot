import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config/load.ts';

/** Copies profiles/example into a temp root, optionally editing one file. */
function tempRoot(edit?: { file: string; from: string; to: string }): string {
  const root = mkdtempSync(join(tmpdir(), 'bot-config-'));
  cpSync(join('profiles', 'example'), join(root, 'profiles', 'example'), { recursive: true });
  if (edit) {
    const p = join(root, 'profiles', 'example', edit.file);
    writeFileSync(p, readFileSync(p, 'utf8').replace(edit.from, edit.to));
  }
  return root;
}

describe('loadConfig', () => {
  it('loads and validates the committed example profile', () => {
    const config = loadConfig('example');
    expect(config.profile.display_name).toBe('Jordan Example');
    expect(config.targets.employers.length).toBeGreaterThan(0);
    expect(config.master.experience.map((e) => e.id)).toEqual(['acme', 'widget']);
    expect(config.rules.apply.auto_submit_min_score).toBe(80);
  });

  it('rejects a workday employer without its workday settings, naming the field', () => {
    const root = tempRoot({
      file: 'targets.yaml',
      from: '    workday: { host: capitalone.wd12.myworkdayjobs.com, tenant: capitalone, site: Capital_One }\n',
      to: '',
    });
    expect(() => loadConfig('example', root)).toThrow(/Capital One: ats=workday requires "workday"/);
  });

  it('refuses rules that would let the bot create accounts', () => {
    const root = tempRoot({ file: 'rules.yaml', from: 'create_accounts: true', to: 'create_accounts: false' });
    expect(() => loadConfig('example', root)).toThrow(ConfigError);
  });

  it('rejects malformed resume dates', () => {
    const root = tempRoot({ file: 'master-resume.yaml', from: 'start: 2024-06', to: 'start: June 2024' });
    expect(() => loadConfig('example', root)).toThrow(/expected YYYY-MM/);
  });

  it('rejects profile ids that could escape the profiles folder', () => {
    expect(() => loadConfig('../etc')).toThrow(/Invalid profile id/);
  });
});
