import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/load.ts';
import { openDb } from '../../src/db/db.ts';
import { runApply } from '../../src/apply/run.ts';
import { browserProfileDir } from '../../src/apply/assist-cli.ts';
import { assertMaySubmit, listProfileIds, profileIdFor, readiness, writeProfile, type PersonSetup } from '../../src/onboard/profile.ts';
import { validateResume, fromMaster } from '../../src/tailoring/validator.ts';
import type { Browser } from 'playwright';

const example = loadConfig('example');

function setup(over: Partial<PersonSetup> = {}): PersonSetup {
  return {
    id: 'alex-rivera',
    managedBy: 'Kevin',
    contact: { firstName: 'Alex', lastName: 'Rivera', email: 'alex@example.com', phone: '720-555-0142', linkedin: 'linkedin.com/in/alex-rivera' },
    location: { city: 'Denver', state: 'co' },
    experienceYears: 4,
    master: {
      ...structuredClone(example.master),
      education: [{ line: 'University of Colorado Denver, B.S. Economics' }, { line: 'Denver Data Bootcamp' }],
    },
    targets: { titles: ['Data Analyst', 'BI Analyst'], nearbyCities: ['Aurora'], remoteUs: true, industries: ['retail'] },
    answers: {
      authorizedToWorkInUs: true,
      requiresSponsorship: false,
      salaryUsd: null,
      noticeWeeks: 2,
      willingToRelocate: false,
      arrangements: ['hybrid', 'remote'],
      over18: true,
      backgroundCheckOk: true,
      consentDataProcessing: false,
    },
    authorization: null,
    ...over,
  };
}

const root = () => mkdtempSync(join(tmpdir(), 'people-'));

describe('adding a person', () => {
  it('writes a valid, private profile from the setup and the person’s own answers', () => {
    const dir = root();
    const c = writeProfile(setup(), dir);
    expect(listProfileIds(dir)).toEqual(['alex-rivera']);
    expect(c.profile).toMatchObject({ display_name: 'Alex Rivera', managed_by: 'Kevin', current_location: { state: 'CO' } });
    expect(c.profile.contact.linkedin_url).toBe('https://linkedin.com/in/alex-rivera');
    expect(c.targets).toMatchObject({ role_family: 'custom', search_terms: ['Data Analyst', 'BI Analyst'] });
    expect(c.targets.locations.metro.cities).toEqual(['Denver', 'Aurora']);
    expect(c.targets.google_jobs.locations).toEqual(['Denver, Colorado, United States']);
    expect(c.answers.work_authorization).toEqual({ authorized_to_work_in_us: true, requires_sponsorship_now_or_future: false });
    const a = c.answers as Record<string, any>;
    expect(a['compensation']).toBeUndefined(); // no salary given → none written
    expect(a['legal']).toEqual({ over_18: true, background_check_ok: true }); // nothing assumed
    expect(a['work_arrangement']).toEqual({ preferred: 'hybrid', accepts: ['hybrid', 'remote'] });
    expect(Object.values(c.answers.eeo).every((v) => v === 'decline')).toBe(true);
    expect(statSync(join(dir, 'profiles', 'alex-rivera', 'answers.yaml')).mode & 0o077).toBe(0); // owner-only
    // Their whole resume validates under their own rules (several education lines, no fixed line).
    expect(validateResume(fromMaster(c.master), c.master, c.rules.resume_rules)).toEqual([]);
  });

  it('keeps the QA title rules for a QA person', () => {
    const c = writeProfile(setup({ id: 'sam-qa', targets: { titles: ['QA Analyst', 'SDET'], nearbyCities: [], remoteUs: true, industries: [] } }), root());
    expect(c.targets.role_family).toBe('qa');
  });

  it('refuses to overwrite a profile or use a reserved id, and leaves nothing half-written', () => {
    const dir = root();
    writeProfile(setup(), dir);
    expect(() => writeProfile(setup(), dir)).toThrow(/already exists/);
    expect(() => writeProfile(setup({ id: 'me' }), dir)).toThrow(/Invalid profile id/);
    expect(() => writeProfile(setup({ id: 'bad-email', contact: { ...setup().contact, email: 'not an email' } }), dir)).toThrow(/email/i);
    expect(listProfileIds(dir)).toEqual(['alex-rivera']);
  });

  it('picks a free id from the name', () => {
    expect(profileIdFor('Alex Rivera', [])).toBe('alex-rivera');
    expect(profileIdFor('Alex Rivera', ['alex-rivera'])).toBe('alex-rivera-2');
    expect(profileIdFor('José Núñez', [])).toBe('jose-nunez');
    expect(profileIdFor('Me', [])).toBe('me-2');
  });
});

describe('permission to apply for someone else', () => {
  it('blocks real submissions and assist mode until the person’s permission is recorded', async () => {
    const dir = root();
    const c = writeProfile(setup(), dir);
    expect(readiness(c)).toEqual({ canSubmit: false, missing: ["Alex Rivera's permission to apply on their behalf"] });
    expect(() => assertMaySubmit(c)).toThrow(/has not given permission/);
    const db = openDb(':memory:');
    const browser = {} as Browser; // never reached
    await expect(runApply(db, c, { browser, mode: 'real', outRoot: dir })).rejects.toThrow(/has not given permission/);
    await expect(runApply(db, c, { browser, mode: 'dry', outRoot: dir })).resolves.toEqual([]); // dry runs are fine

    const ok = writeProfile(setup({ id: 'alex-ok', authorization: { grantedBy: 'Alex Rivera', grantedAt: '2026-12-02', how: 'text message' } }), dir);
    expect(readiness(ok).canSubmit).toBe(true);
    expect(() => assertMaySubmit(ok)).not.toThrow();
  });

  it('your own profile needs no permission record', () => {
    expect(readiness(example).canSubmit).toBe(true);
  });

  it('gives each person their own saved browser sign-ins', () => {
    expect(browserProfileDir('me')).toBe(join('data', 'browser-profile'));
    expect(browserProfileDir('alex-rivera')).toBe(join('data', 'browser-profiles', 'alex-rivera'));
  });
});
