// The pause flag file (Q68, docs/07 PAUSE-*): one small JSON object, `{"since","reason"?}`,
// beside the spend ledger. It is there = writes are paused.
//
// Reading fails closed: only a missing file means "not paused". Anything else that is not a
// well-formed flag (no permission, a symlink, a directory, a FIFO, an empty, oversized or
// malformed file) is reported as broken, and the guard refuses writes. Synchronous, because a
// write check is; one open and one read of at most 4 KiB.
//
// Writing follows the token store's rules (api/oauth2/filestore): directory 0700, never through
// a directory that group or other can write to, file 0600, never through a symlink. The content
// goes to a temporary file that is renamed over the flag, so a reader sees the old or the new one.

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants as FSC,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

import { cleanReason } from '../core/guards/pause.js';
import type { BrokenPause, Pause, ReadPause } from '../core/guards/pause.js';

const MAX_BYTES = 4096;

/** POSIX-only flags: absent on win32, where they degrade to 0 (PLAT-2). */
const { O_NOFOLLOW = 0, O_NONBLOCK = 0 } = FSC as { O_NOFOLLOW?: number; O_NONBLOCK?: number };

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function errCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'unknown error';
}

function parseFlag(text: string): Pause | BrokenPause {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { broken: 'malformed' };
  }
  const { since, reason } = (value ?? {}) as { since?: unknown; reason?: unknown };
  if (
    typeof since !== 'string' ||
    !ISO_UTC.test(since) ||
    Number.isNaN(Date.parse(since)) ||
    (reason !== undefined && typeof reason !== 'string')
  ) {
    return { broken: 'malformed' };
  }
  // The file may have been edited by hand, so the reason is cleaned here too.
  const cleaned = cleanReason(reason);
  return { since, ...(cleaned !== undefined ? { reason: cleaned } : {}) };
}

/** Read the flag at `path`. Never throws. */
export function readPauseFlag(path: string): ReturnType<ReadPause> {
  let fd: number;
  try {
    // O_NONBLOCK: opening a FIFO must not hang the server.
    fd = openSync(path, FSC.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (err) {
    const code = errCode(err);
    return code === 'ENOENT' ? undefined : { broken: code };
  }
  try {
    if (!fstatSync(fd).isFile()) return { broken: 'not a regular file' };
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    if (bytes > MAX_BYTES) return { broken: 'too large' };
    return parseFlag(buffer.toString('utf8', 0, bytes));
  } catch (err) {
    return { broken: errCode(err) };
  } finally {
    closeSync(fd);
  }
}

/** The reader the write guard gets; it touches the disk on every call. */
export function pauseFlagReader(path: string): ReadPause {
  return () => readPauseFlag(path);
}

/** Create or replace the flag. Throws, with a message for the operator, when it cannot. */
export function writePauseFlag(path: string, pause: Pause): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    const mode = statSync(dir).mode;
    if ((mode & 0o022) !== 0) {
      throw new Error(
        `the directory ${dir} is writable by group or other (mode ${(mode & 0o777).toString(8)}). ` +
          `Run: chmod 700 ${dir}`,
      );
    }
  }
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing !== undefined && !existing.isFile()) {
    throw new Error(`${path} is not a regular file; remove it first`);
  }
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(pause)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** Remove the flag, whatever is in it; a symlink is removed, not followed. `false` = none. */
export function removePauseFlag(path: string): boolean {
  try {
    unlinkSync(path);
    return true;
  } catch (err) {
    if (errCode(err) === 'ENOENT') return false;
    throw err;
  }
}
