// The local write checks, in the order they run (contract: ./guard.ts). One line per guard.

import { dmAllow } from './dmallow.js';
import type { WriteGuard, WriteGuardDeps, WriteGuardFactory } from './guard.js';
import { pauseGuard } from './pause.js';
import { secretScanGuard } from './secrets.js';
import { urlPostsGuard } from './urlposts.js';

export const WRITE_GUARDS: readonly WriteGuardFactory[] = [
  // First: a pause answers before any rule about the content (Q68).
  pauseGuard,
  dmAllow, // X_MCP_DM_ALLOW (Q66)
  urlPostsGuard, // X_MCP_URL_POSTS (Q65)
  secretScanGuard,
];

/** `id` goes into the audit file and into messages, so its shape is fixed here. */
const GUARD_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/** The guards this configuration turns on. A malformed or repeated `id` is a wiring bug. */
export function buildWriteGuards(
  deps: WriteGuardDeps,
  factories: readonly WriteGuardFactory[] = WRITE_GUARDS,
): readonly WriteGuard[] {
  const guards = factories.flatMap((factory) => factory(deps) ?? []);
  const seen = new Set<string>();
  for (const { id } of guards) {
    if (!GUARD_ID.test(id)) throw new Error(`malformed write guard id "${id}"`);
    if (seen.has(id)) throw new Error(`duplicate write guard id "${id}"`);
    seen.add(id);
  }
  return guards;
}
