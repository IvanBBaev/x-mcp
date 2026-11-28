// File-backed AuditSink: the write audit's persistence (Q16, docs/07 §22 AUDIT-*). It is an
// append-only JSONL file with one line per audited write call:
//
//   {"ts":"2026-11-28T10:00:00.000Z","tool":"x_post_create","cell":"write:content",
//    "outcome":"ok","cost_usd":0.015,"result":{"id":"1800000000000000000"},"profile":"work","pid":4242}
//
// The event itself (core/audit) carries only ids, enums and numbers. This module adds the
// timestamp, the profile name (when a profile is selected) and the process id.
//
// Concurrency (AUDIT-5): the file is opened with `O_APPEND` and each event is ONE write call,
// so the kernel places the whole line at the current end. Several server processes can share
// one file without overwriting each other's lines, and no read-modify-write cycle exists to
// lose one. This is the same rule the Q15 spend ledger follows (api/spendledger).
//
// Permissions: the file is created 0600 in a 0700 directory and never opened through a
// symlink (`O_NOFOLLOW`, where the platform has it).
//
// Failure (AUDIT-6): `record` never throws. The first failed write is reported once on stderr
// through `warn`, by error code only; the path is not printed and the event is not repeated.
// Later events are still attempted, so a transient failure (a full disk that is freed) heals.

import { closeSync, constants as FSC, mkdirSync, openSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

import type { AuditEvent, AuditSink } from '../core/audit.js';

/** The filesystem calls the sink makes; injectable so tests can simulate failures. */
export interface AuditFs {
  openSync(path: string, flags: number, mode?: number): number;
  writeSync(fd: number, data: string): number;
  closeSync(fd: number): void;
  mkdirSync(path: string, options: { recursive: true; mode: number }): unknown;
}

const nodeFs: AuditFs = {
  openSync: (p, flags, mode) => openSync(p, flags, mode),
  writeSync: (fd, data) => writeSync(fd, data),
  closeSync: (fd) => closeSync(fd),
  mkdirSync: (p, options) => mkdirSync(p, options),
};

/** `O_NOFOLLOW` is POSIX-only; on win32 the flag is absent and degrades to 0. */
const NOFOLLOW = (FSC as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;

export interface FileAuditSinkOptions {
  /** Epoch milliseconds; the composition passes the process clock. */
  readonly now: () => number;
  /** The selected profile's name, recorded on every line. */
  readonly profile?: string;
  /** The process id recorded on every line (default `process.pid`). */
  readonly pid?: number;
  /** One stderr notice for the first failed write (AUDIT-6). */
  readonly warn: (message: string) => void;
  readonly fs?: AuditFs;
}

/** Render one audit line (no trailing newline). Exported for tests and for `x-mcp spend`. */
export function formatAuditLine(
  event: AuditEvent,
  ts: string,
  profile: string | undefined,
  pid: number,
): string {
  return JSON.stringify({ ts, ...event, ...(profile !== undefined ? { profile } : {}), pid });
}

function errorCode(err: unknown): string {
  const code =
    typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'unknown error';
}

export function createFileAuditSink(path: string, options: FileAuditSinkOptions): AuditSink {
  const fs = options.fs ?? nodeFs;
  const pid = options.pid ?? process.pid;
  let dirReady = false;
  let warned = false;

  return {
    record(event: AuditEvent): void {
      try {
        const line = formatAuditLine(
          event,
          new Date(options.now()).toISOString(),
          options.profile,
          pid,
        );
        if (!dirReady) {
          fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
          dirReady = true;
        }
        const fd = fs.openSync(path, FSC.O_WRONLY | FSC.O_APPEND | FSC.O_CREAT | NOFOLLOW, 0o600);
        try {
          fs.writeSync(fd, `${line}\n`);
        } finally {
          fs.closeSync(fd);
        }
      } catch (err) {
        if (warned) return;
        warned = true;
        try {
          options.warn(
            `Write audit: could not append to X_MCP_AUDIT_FILE (${errorCode(err)}); ` +
              'tool calls continue, the audit misses this event, and later failures are not reported again.',
          );
        } catch {
          // A failing warn channel must not fail the call either.
        }
      }
    },
  };
}
