import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { acquireLock, LockedError } from '../../src/lock.ts';

const lockPath = () => join(mkdtempSync(join(tmpdir(), 'lock-')), 'bot.lock');

describe('single-instance lock', () => {
  it('lets one process in and refuses a second while the first is alive', () => {
    const path = lockPath();
    const lock = acquireLock(path, 'run');
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ pid: process.pid, command: 'run' });
    // Another live process (the parent of this test runner) already holds it.
    writeFileSync(path, JSON.stringify({ pid: process.ppid, command: 'run', since: '2026-12-02T08:30:00.000Z' }));
    expect(() => acquireLock(path, 'apply')).toThrow(LockedError);
    expect(() => acquireLock(path, 'apply')).toThrow(/already running \(run, pid \d+/);
    lock.release(); // not ours any more: leaves the other owner's lock alone
    expect(existsSync(path)).toBe(true);
  });

  it('releases its own lock so the next run can start', () => {
    const path = lockPath();
    acquireLock(path, 'run').release();
    expect(existsSync(path)).toBe(false);
    acquireLock(path, 'apply').release();
  });

  it('takes over a lock left by a process that no longer exists', () => {
    const path = lockPath();
    writeFileSync(path, JSON.stringify({ pid: 2 ** 22 + 12345, command: 'run', since: 'yesterday' }));
    const lock = acquireLock(path, 'run');
    expect(JSON.parse(readFileSync(path, 'utf8')).pid).toBe(process.pid);
    lock.release();
  });

  it('takes over an unreadable lock file', () => {
    const path = lockPath();
    writeFileSync(path, 'garbage');
    acquireLock(path, 'run').release();
  });
});
