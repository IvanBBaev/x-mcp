// Append-only JSONL tail store — the persistence mechanics shared by the Q15 spend ledger
// (api/spendledger, docs/07 §21 LEDGER-*) and the Q19 write-rate counter (api/writecounter,
// docs/07 §23 WRATE-*). One small JSON object per line; what a line MEANS is the caller's
// codec, how lines are appended and folded is this module's.
//
// Why append-only: every process that shares the file only ever ADDS lines, opened with
// `O_APPEND`, so the kernel places each small write at the current end — two processes never
// overwrite each other's entries and no read-modify-write cycle exists to lose an update
// (LEDGER-5). A reader keeps a byte offset and folds only the complete lines past it.
//
// Synchronous on purpose: the callers fold, check and append in ONE synchronous step
// (CONC-2). The lines are tiny (~35-60 B), so a sync append costs about as much as the stat
// that precedes it.
//
// Robustness (LEDGER-6):
//   • A trailing line without its newline (a writer caught mid-write) is not consumed: the
//     offset stops at the last newline, and the line is read once it is complete.
//   • A malformed line is skipped, never guessed at.
//   • A file that shrank, was replaced (new inode) or was removed resets the fold, so an
//     operator who rotates or deletes the file starts from the new file's contents.
//   • So does a file emptied in place (`: > file`) that has already grown back past the
//     offset: the last bytes consumed are kept and compared before anything new is read.
//   • The file is created 0600 in a 0700 directory and never opened through a symlink
//     (`O_NOFOLLOW`, where the platform has it).
// Errors propagate with their `code`; the core callers turn them into refusals or warnings
// and never show the path to the model.

import {
  closeSync,
  constants as FSC,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  statSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';

/** The filesystem calls the store makes — injectable so tests can simulate failures. */
export interface JsonlFs {
  statSync(path: string): { size: number; ino: number; dev: number };
  openSync(path: string, flags: number, mode?: number): number;
  fstatSync(fd: number): { size: number };
  readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number): number;
  writeSync(fd: number, data: string): number;
  closeSync(fd: number): void;
  mkdirSync(path: string, options: { recursive: true; mode: number }): unknown;
}

const nodeFs: JsonlFs = {
  statSync: (p) => statSync(p),
  openSync: (p, flags, mode) => openSync(p, flags, mode),
  fstatSync: (fd) => fstatSync(fd),
  readSync: (fd, buffer, offset, length, position) =>
    readSync(fd, buffer, offset, length, position),
  writeSync: (fd, data) => writeSync(fd, data),
  closeSync: (fd) => closeSync(fd),
  mkdirSync: (p, options) => mkdirSync(p, options),
};

/** `O_NOFOLLOW` is POSIX-only; on win32 the flag is absent and degrades to 0. */
const NOFOLLOW = (FSC as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;

/** The calls {@link appendLine} makes — shared with the Q16 audit sink (api/auditlog). */
export type AppendFs = Pick<JsonlFs, 'openSync' | 'writeSync' | 'closeSync' | 'mkdirSync'>;

function errCode(err: unknown): unknown {
  return typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
}

/**
 * Append one line (`line` has no newline) to an append-only file, in one `O_APPEND` write:
 *   • the directory is created 0700 on the first append, and again when it has since been
 *     removed (an operator who deletes the config directory to start over must not leave the
 *     store failing until the process restarts);
 *   • the file is created 0600 and never opened through a symlink;
 *   • a short write (possible on a full disk without an error) is not taken for success: the
 *     torn line is closed with a newline so the NEXT line from any process stays intact (the
 *     torn one is skipped as malformed), and an `EIO`-coded error is thrown for the caller to
 *     fail closed or warn.
 * `state.dirReady` caches the directory check across calls.
 */
export function appendLine(
  fs: AppendFs,
  path: string,
  line: string,
  state: { dirReady: boolean },
): void {
  const flags = FSC.O_WRONLY | FSC.O_APPEND | FSC.O_CREAT | NOFOLLOW;
  const ensureDir = (): void => {
    fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    state.dirReady = true;
  };
  if (!state.dirReady) ensureDir();
  let fd: number;
  try {
    fd = fs.openSync(path, flags, 0o600);
  } catch (err) {
    if (errCode(err) !== 'ENOENT') throw err;
    ensureDir();
    fd = fs.openSync(path, flags, 0o600);
  }
  try {
    const data = `${line}\n`;
    const written = fs.writeSync(fd, data);
    if (written !== Buffer.byteLength(data, 'utf8')) {
      try {
        fs.writeSync(fd, '\n');
      } catch {
        // Best effort: the error below is what the caller acts on.
      }
      throw Object.assign(new Error(`short write (${String(written)} bytes)`), { code: 'EIO' });
    }
  } finally {
    fs.closeSync(fd);
  }
}

function isEnoent(err: unknown): boolean {
  return errCode(err) === 'ENOENT';
}

/** How one entry type maps to and from a line. `parse` returns `undefined` for a bad line. */
export interface JsonlCodec<T> {
  parse(line: string): T | undefined;
  /** One JSON object, without the trailing newline. */
  format(entry: T): string;
}

/** What {@link JsonlTailStore.readNew} returns. */
export interface JsonlRead<T> {
  /**
   * `true` when the backing file was truncated, replaced or removed since the last read: the
   * entries are then the WHOLE new file and every total folded so far must be dropped.
   */
  readonly reset: boolean;
  readonly entries: readonly T[];
}

/** The synchronous tail store. Both methods throw on an I/O failure. */
export interface JsonlTailStore<T> {
  /** Entries appended by ANY process (this one included) since the previous call. */
  readNew(): JsonlRead<T>;
  /** Durably append one entry as one line, in one write. */
  append(entry: T): void;
}

/**
 * The largest |epoch ms| a `Date` can hold (ECMA-262 §21.4.1.1). A line stamped outside it is
 * malformed: folding it would call `toISOString()` on an invalid date, which throws mid-fold and
 * would drop every later entry of the same read (LEDGER-6, WRATE-5).
 */
const MAX_EPOCH_MS = 8.64e15;

/** `true` for a finite epoch-ms value a `Date` can represent. */
export function isEpochMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= MAX_EPOCH_MS;
}

/** Parse a line into a plain object, or `undefined` when it is blank or not a JSON object. */
export function parseJsonObject(line: string): Record<string, unknown> | undefined {
  if (line.trim() === '') return undefined;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

const NEWLINE = 0x0a;

/** How many of the last consumed bytes are kept to recognise the file on the next read. */
const ANCHOR_BYTES = 128;
const NO_ANCHOR = Buffer.alloc(0);

/** Read up to `length` bytes from `position`; shorter when the file ends first. */
function readRange(fs: JsonlFs, fd: number, position: number, length: number): Buffer {
  const buffer = Buffer.alloc(Math.max(0, length));
  let read = 0;
  while (read < buffer.length) {
    const n = fs.readSync(fd, buffer, read, buffer.length - read, position + read);
    if (n <= 0) break;
    read += n;
  }
  return buffer.subarray(0, read);
}

export function createJsonlTailStore<T>(
  path: string,
  codec: JsonlCodec<T>,
  fs: JsonlFs = nodeFs,
): JsonlTailStore<T> {
  let offset = 0;
  /** The bytes that end at `offset`. */
  let anchor: Buffer = NO_ANCHOR;
  let identity: { ino: number; dev: number } | undefined;
  const appendState = { dirReady: false };

  return {
    readNew(): JsonlRead<T> {
      let stat: { size: number; ino: number; dev: number };
      try {
        stat = fs.statSync(path);
      } catch (err) {
        if (!isEnoent(err)) throw err;
        // No file (yet, or any more). Removal after a read resets the fold.
        const reset = identity !== undefined;
        identity = undefined;
        offset = 0;
        anchor = NO_ANCHOR;
        return { reset, entries: [] };
      }
      let reset = false;
      if (
        identity !== undefined &&
        (identity.ino !== stat.ino || identity.dev !== stat.dev || stat.size < offset)
      ) {
        reset = true;
        offset = 0;
        anchor = NO_ANCHOR;
      }
      identity = { ino: stat.ino, dev: stat.dev };
      if (stat.size <= offset) return { reset, entries: [] };

      const fd = fs.openSync(path, FSC.O_RDONLY | NOFOLLOW);
      let bytes: Buffer;
      try {
        // Re-measure through the descriptor: a writer may have appended since the stat.
        const size = fs.fstatSync(fd).size;
        const start = offset - anchor.length;
        bytes = readRange(fs, fd, start, size - start);
        if (bytes.subarray(0, anchor.length).equals(anchor)) {
          bytes = bytes.subarray(anchor.length);
        } else {
          // Same inode, already past the old offset, different content before it: the file
          // was emptied in place and has grown back.
          reset = true;
          offset = 0;
          anchor = NO_ANCHOR;
          bytes = readRange(fs, fd, 0, size);
        }
      } finally {
        fs.closeSync(fd);
      }
      // Counted in bytes, not in decoded text: an invalid UTF-8 byte decodes to a longer
      // replacement character and would push the offset past lines nobody has read.
      const end = bytes.lastIndexOf(NEWLINE);
      if (end < 0) return { reset, entries: [] };
      offset += end + 1;
      anchor = Buffer.from(bytes.subarray(Math.max(0, end + 1 - ANCHOR_BYTES), end + 1));
      const complete = bytes.toString('utf8', 0, end + 1);
      const entries: T[] = [];
      for (const line of complete.split('\n')) {
        const entry = codec.parse(line);
        if (entry !== undefined) entries.push(entry);
      }
      return { reset, entries };
    },
    append(entry: T): void {
      appendLine(fs, path, codec.format(entry), appendState);
    },
  };
}
