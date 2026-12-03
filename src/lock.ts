import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * One bot process at a time per database. Two overlapping runs (the daily
 * schedule plus a manual run) would both read the same candidates and both
 * submit before either records the application: the same job applied to twice.
 *
 * The lock is a file holding the owner's pid. A lock left behind by a process
 * that no longer exists (crash, kill -9, reboot) is taken over.
 */
export interface Lock {
  release: () => void;
}

interface Owner {
  pid: number;
  command: string;
  since: string;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'; // exists, owned by someone else
  }
}

function readOwner(path: string): Owner | null {
  try {
    const o = JSON.parse(readFileSync(path, 'utf8')) as Partial<Owner>;
    return typeof o.pid === 'number' ? { pid: o.pid, command: String(o.command ?? '?'), since: String(o.since ?? '?') } : null;
  } catch {
    return null;
  }
}

export class LockedError extends Error {
  readonly owner: Owner;
  constructor(owner: Owner) {
    super(`Another bot process is already running (${owner.command}, pid ${owner.pid}, since ${owner.since}). Wait for it to finish, or stop it first.`);
    this.owner = owner;
  }
}

export function acquireLock(path: string, command: string, opts: { pid?: number; now?: Date } = {}): Lock {
  mkdirSync(dirname(path), { recursive: true });
  const me: Owner = { pid: opts.pid ?? process.pid, command, since: (opts.now ?? new Date()).toISOString() };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx'); // atomic: fails if the file exists
      writeSync(fd, JSON.stringify(me));
      closeSync(fd);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        if (readOwner(path)?.pid === me.pid) rmSync(path, { force: true });
        process.off('exit', release);
      };
      process.on('exit', release);
      return { release };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const owner = readOwner(path);
      if (owner && owner.pid !== me.pid && alive(owner.pid)) throw new LockedError(owner);
      rmSync(path, { force: true }); // stale (dead owner or unreadable): take it over
    }
  }
  throw new Error(`Could not take the lock at ${path}`);
}
