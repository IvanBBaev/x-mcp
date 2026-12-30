// Tool packages (ADR 0005, Q84; docs/07 §43 PKG-*). A package is the `src/tools/<package>.ts`
// module that builds its tools (docs/02 §3). Two kinds:
//
//  - The STANDARD packages are always registered. They are the surface the context gate holds
//    to its 80,000 B / 44,000 B caps and its tool-count baseline.
//  - An OPT-IN package ships off. It is registered only when the operator names it in
//    `X_MCP_PACKAGES` (or writes `all`), so it costs nothing on the standard surface; the gate
//    measures `all` against a cap of its own.
//
// `X_MCP_PACKAGES` only ADDS packages; it never narrows the standard set (ADR 0005 Q-2).
// Naming a standard package is therefore an error, not a silent no-op: an operator who writes
// `X_MCP_PACKAGES=posts` expecting "posts only" would otherwise get all twelve.
//
// A tool of a package that is not enabled is not listed and not callable. A call to it is
// refused with a typed error that names the package and says it is not enabled, with no
// setting name, command or syntax (ADR 0005 Q-5; docs/04 §3, SEC-F10): turning a package on
// is the operator's decision, made outside the session.

import { policyError } from './errors.js';
import type { XError } from './errors.js';
import type { AnyToolDef } from './tooldef.js';

/** The standard packages, in registration order. Always registered. */
export const STANDARD_PACKAGES: readonly string[] = Object.freeze([
  'auth',
  'posts',
  'users',
  'search',
  'engagement',
  'timelines',
  'graph',
  'lists',
  'media',
  'dm',
  'archive',
  'usage',
]);

/**
 * The opt-in packages, in registration order. Off unless `X_MCP_PACKAGES` names them. Empty
 * until the first opt-in package lands (queue Q88–Q91).
 */
export const OPT_IN_PACKAGES: readonly string[] = Object.freeze([]);

/** The keyword that turns every opt-in package on. */
export const ALL_PACKAGES = 'all';

/**
 * Parse `X_MCP_PACKAGES` (PKG-1): `all`, or comma-separated opt-in package names, deduped in
 * the order given. An empty list, `all` mixed with names, a standard package and an unknown
 * name are errors. `optIn` is the catalog to check against (a test seam).
 */
export function parsePackages(
  spec: string,
  optIn: readonly string[] = OPT_IN_PACKAGES,
): { packages: readonly string[] } | { error: string } {
  const parts = spec
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p !== '');
  if (parts.length === 0) return { error: 'X_MCP_PACKAGES has no entries' };
  if (parts.includes(ALL_PACKAGES)) {
    if (parts.length > 1) {
      return { error: 'X_MCP_PACKAGES is "all" or a list of opt-in packages, not both' };
    }
    return { packages: [...optIn] };
  }
  const valid = optIn.length > 0 ? optIn.join(', ') : 'none yet';
  const packages: string[] = [];
  for (const part of parts) {
    if (STANDARD_PACKAGES.includes(part)) {
      return {
        error:
          `X_MCP_PACKAGES entry "${part}" is a standard package, which is always on; ` +
          `the setting only adds opt-in packages (${valid})`,
      };
    }
    if (!optIn.includes(part)) {
      return {
        error: `X_MCP_PACKAGES entry "${part}" is not "all" or an opt-in package (${valid})`,
      };
    }
    if (!packages.includes(part)) packages.push(part);
  }
  return { packages };
}

/** The tools one package module built. */
export interface ToolPackage {
  readonly name: string;
  readonly tools: readonly AnyToolDef[];
}

/** The registration-time partition of the built tools by package (PKG-2, PKG-3). */
export interface PackageGateResult {
  /** The tools of the standard and the enabled opt-in packages, in registration order. */
  readonly registered: readonly AnyToolDef[];
  /** Tool name → its package, for every tool of an opt-in package that is not enabled. */
  readonly notEnabled: ReadonlyMap<string, string>;
}

/**
 * Partition the built packages (PKG-2): a standard package is always registered, an opt-in
 * package only when `enabled` names it. A package that is neither is a wiring bug and throws
 * at startup, like the registry's duplicate-name guard.
 */
export function gateByPackage(
  packages: readonly ToolPackage[],
  enabled: readonly string[],
  optIn: readonly string[] = OPT_IN_PACKAGES,
): PackageGateResult {
  const registered: AnyToolDef[] = [];
  const notEnabled = new Map<string, string>();
  for (const pkg of packages) {
    if (
      STANDARD_PACKAGES.includes(pkg.name) ||
      (optIn.includes(pkg.name) && enabled.includes(pkg.name))
    ) {
      registered.push(...pkg.tools);
    } else if (optIn.includes(pkg.name)) {
      for (const tool of pkg.tools) notEnabled.set(tool.name, pkg.name);
    } else {
      throw new Error(`packages: "${pkg.name}" is neither a standard nor an opt-in package`);
    }
  }
  return { registered, notEnabled };
}

/**
 * The refusal of a call to a tool whose package is not enabled (PKG-3; ADR 0005 Q-5). It names
 * the package, so the human knows what was asked for, and nothing an agent could paste.
 */
export function packageNotEnabledError(tool: string, pkg: string): XError {
  return policyError(
    `Tool "${tool}" is in the \`${pkg}\` package, which is not enabled on this server. ` +
      'Enabling it is an operator decision made outside this session; see the operator guide.',
    { data: { package: pkg } },
  );
}
