// MCP resources (queue Q74, docs/07 §40): read-only context a user can attach, or a client can
// read, without a tool call. Five fixed URIs, no templates:
//
//   x-mcp://policy                   the policy preset, the cell matrix and every listed tool's cell
//   x-mcp://spend                    the session estimate and, when on, the persisted ledger
//   x-mcp://rate-limits              the in-process rate-limit table and the write caps
//   x-mcp://pricing                  the price table the budget charges from, per listed tool
//   x-mcp://guide/search-operators   the query syntax of the search and count tools
//
// All of it is local: a read sends nothing to X, charges nothing and takes no rate-limit or
// write slot. It reads the same state the tools report (`x_auth_status`, `x_usage_get`,
// `x_rate_limit_status`), so it is policy-aware in the same way the prompts are: a resource
// whose tool the policy denies is not listed and reads as unknown, and the tool lists inside
// follow the `tools/list` view (a tool `X_MCP_HIDE_DENIED` hides is not named). The policy is
// fixed at startup, so the list is stable for the session (no `listChanged`, no `subscribe`).
//
// The guide's text is the body of the shipped `plugin/skills/search-operators/SKILL.md` (Q75),
// read at startup; without that folder the guide is not listed. The skill files themselves are
// served beside these under `skill://` (src/mcp/skills.ts).
//
// An unknown or hidden URI is the SDK's `ResourceNotFoundError`: `-32602` with `data.uri`, the
// code revision 2026-07-28 requires and earlier SDK releases already sent. The SDK fills the
// 2026-07-28 caching fields with `ttlMs: 0` and `cacheScope: "private"`, which is right for
// state that changes with every call.

import { ResourceNotFoundError } from '@modelcontextprotocol/server';
import type { ReadResourceResult, Resource } from '@modelcontextprotocol/server';

import type { RateLimitTracker } from '../api/ratelimit.js';
import {
  BLOCK_CREATE_USD,
  BOOKMARK_USD,
  CONTENT_MANAGE_USD,
  COST_TABLE,
  COUNTS_ARCHIVE_USD,
  INTERACTION_DELETE_USD,
  LIST_MANAGE_USD,
  MEDIA_METADATA_USD,
  MUTE_DELETE_USD,
  POST_DELETE_USD,
  USER_INTERACTION_CREATE_USD,
  priceOf,
} from '../core/budget.js';
import type { SessionBudget, SpendByTool } from '../core/budget.js';
import type { SpendLedger } from '../core/ledger.js';
import type { Registry } from '../core/registry.js';
import type { AnyToolDef, CostClass, CostEstimate } from '../core/tooldef.js';
import type { WriteRateGuard } from '../core/writerate.js';
import type { AuthSessionProvider } from '../tools/auth.js';
import { skillAllowed } from './skills.js';
import type { SkillSet } from './skills.js';

/** Everything the resources read. All of it is the read side of state the tools report too. */
export interface ResourceDeps {
  readonly registry: Registry;
  readonly session: AuthSessionProvider;
  readonly budget: Pick<SessionBudget, 'limit' | 'mode' | 'total'>;
  readonly spend: Pick<SpendByTool, 'snapshot'>;
  readonly ledger?: Pick<SpendLedger, 'snapshot'>;
  readonly rateLimit: Pick<RateLimitTracker, 'status'>;
  readonly writeRate?: Pick<WriteRateGuard, 'snapshot'>;
  /** Demo mode (Q73): every JSON resource says so, as every tool result does. */
  readonly demo?: true;
  /**
   * The shipped skills folder (Q75): served over the skills extension, and the source of the
   * guide's text. Absent → no skills and no guide.
   */
  readonly skills?: SkillSet;
}

interface ResourceDef {
  readonly uri: string;
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly mimeType: 'application/json' | 'text/markdown';
  readonly annotations: NonNullable<Resource['annotations']>;
  /**
   * The tools that report the same state. The resource is listed while at least one of them
   * is registered and allowed; none of them listed means none of this is the model's to see.
   * Empty: always listed (public prices).
   */
  readonly reportedBy: readonly string[];
  /** The skill whose `SKILL.md` body is the text (Q75); listed only while it was shipped. */
  readonly skill?: string;
  readonly read: (deps: ResourceDeps) => string;
}

/** The demo mark of a JSON resource (docs/07 DEMO-4: no answer is taken for a real one). */
const DEMO_NOTE = 'Demo mode: these figures come from canned answers; nothing was sent to X.';

/** Round money to 6 dp so binary-float tails never surface (as `x_usage_get` does). */
function usd(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/** A percentage at 1 dp; absent when there is nothing to divide by. */
function pct(part: number, whole: number): number | undefined {
  if (!Number.isFinite(whole) || whole <= 0) return undefined;
  return Math.round((part / whole) * 1000) / 10;
}

function json(deps: ResourceDeps, body: Record<string, unknown>): string {
  return JSON.stringify(deps.demo === true ? { demo: DEMO_NOTE, ...body } : body, null, 2);
}

/** The tools of the `tools/list` view that the policy allows, in registration order. */
function allowedTools(registry: Registry): readonly AnyToolDef[] {
  return registry
    .listForMcp()
    .filter((tool) => !tool.denied)
    .map((tool) => tool.def);
}

// --- policy ---------------------------------------------------------------------------

function readPolicy(deps: ResourceDeps): string {
  const { policy } = deps.session.snapshot();
  return json(deps, {
    preset: policy.preset,
    cells: policy.cells,
    tools: deps.registry.listForMcp().map((tool) => ({
      name: tool.name,
      cell: tool.def.policy,
      allowed: !tool.denied,
    })),
    note:
      'The policy is set by the operator before the server starts and cannot be changed from ' +
      'this session. A tool that is not allowed refuses every call with a `policy` error.',
  });
}

// --- spend ----------------------------------------------------------------------------

function readSpend(deps: ResourceDeps): string {
  const { budget } = deps;
  const spent = usd(budget.total());
  const byTool = deps.spend.snapshot();
  const limit = budget.limit;
  const percent = limit === undefined ? undefined : pct(spent, limit);
  const session = {
    spent_usd: spent,
    mode: budget.mode,
    ...(limit !== undefined
      ? { limit_usd: usd(limit), remaining_usd: usd(Math.max(0, limit - spent)) }
      : {}),
    ...(percent !== undefined ? { percent_used: percent } : {}),
    ...(Object.keys(byTool).length > 0 ? { by_tool: byTool } : {}),
  };
  const ledger = deps.ledger?.snapshot();
  return json(deps, {
    session_budget: session,
    ...(ledger !== undefined ? { spend_ledger: ledger } : {}),
    note:
      'Local advisory estimates priced from the static table in x-mcp://pricing, not billed ' +
      'spend: X publishes no spend API. session_budget starts at zero when the server starts' +
      (ledger !== undefined
        ? '; spend_ledger keeps the same estimate per UTC day and month across restarts.'
        : '.') +
      ' The limits are operator-set and cannot be changed from this session.',
  });
}

// --- rate limits ----------------------------------------------------------------------

function readRateLimits(deps: ResourceDeps): string {
  const status = deps.rateLimit.status();
  const writes = deps.writeRate?.snapshot();
  const withWrites = writes !== undefined && writes.limits.length > 0;
  return json(deps, {
    buckets: status.buckets,
    ...(withWrites ? { write_limits: writes.limits } : {}),
    ...(withWrites && writes.note !== undefined ? { write_limits_note: writes.note } : {}),
    note:
      'Rate-limit windows as the last X responses reported them, per endpoint bucket and auth ' +
      'context; a bucket appears once a call has used it. Reading this sends nothing to X.',
  });
}

// --- pricing --------------------------------------------------------------------------

/** What each class's price is counted per. */
const PRICED_PER: Readonly<Record<CostClass, string>> = {
  local: 'nothing: no X call',
  owned: 'own resource returned',
  'r:post': 'post returned',
  'r:user': 'user returned',
  'r:follows': 'follower or following returned',
  'r:list': 'list returned',
  'r:engage': 'like, mute or block returned',
  'r:dm': 'DM event returned',
  'w:post': 'post created',
  'w:dm': 'DM sent',
  'w:list': 'list created',
  'w:action': 'operation, see operations',
};

/** The per-operation `w:action` prices, under the pricing page's own labels (core/budget). */
const OPERATIONS: Readonly<Record<string, number>> = {
  'User Interaction: Create (like, repost, follow, mute)': USER_INTERACTION_CREATE_USD,
  'Interaction: Delete (unlike, unrepost, unfollow, unblock)': INTERACTION_DELETE_USD,
  'Mute: Delete (unmute)': MUTE_DELETE_USD,
  'Block: Create (block)': BLOCK_CREATE_USD,
  'Content: Manage (hide or unhide a reply)': CONTENT_MANAGE_USD,
  'Post: Delete': POST_DELETE_USD,
  'List: Manage (update, delete, members, follow, pin)': LIST_MANAGE_USD,
  'Bookmark (add or remove)': BOOKMARK_USD,
  'Media Metadata (alt text on an upload)': MEDIA_METADATA_USD,
  'Counts: All (full-archive counts)': COUNTS_ARCHIVE_USD,
};

/** A post whose text carries a URL (COST-4); the same figure `x_post_create` quotes. */
const URL_POST_USD = 0.2;

/** Keep the resolver's override as well as the base class for flat-rate count calls. */
function probeCost(tool: AnyToolDef): CostEstimate | undefined {
  if (typeof tool.cost !== 'function') return { class: tool.cost };
  try {
    return tool.cost({ ids: [], users: [] });
  } catch {
    return undefined;
  }
}

function readPricing(deps: ResourceDeps): string {
  const classes: Record<string, { usd: number; per: string }> = {};
  for (const [cls, price] of Object.entries(COST_TABLE) as [CostClass, number][]) {
    if (cls === 'w:action') continue;
    classes[cls] = { usd: price, per: PRICED_PER[cls] };
  }
  const tools: Record<string, string> = {};
  const perCall: Record<string, number> = {};
  for (const tool of allowedTools(deps.registry)) {
    const cost = probeCost(tool);
    tools[tool.name] = cost?.class ?? 'dynamic';
    if (
      cost !== undefined &&
      (tool.name === 'x_post_counts_recent' || tool.name === 'x_post_counts_archive')
    ) {
      perCall[tool.name] = priceOf(cost);
    }
  }
  return json(deps, {
    currency: 'USD',
    classes,
    operations: OPERATIONS,
    url_post_usd: URL_POST_USD,
    tools,
    per_call_usd: perCall,
    note:
      "List prices of X's pay-per-use plan as this server estimates them, before any call. " +
      'Post counts use per_call_usd once per request, regardless of the number of buckets. ' +
      'For paginated reads we reserve a full page and settle on the resources returned. ' +
      `A post whose text carries a URL costs $${URL_POST_USD.toFixed(2)}. ` +
      'w:action tools are priced by their operation. Every tool result reports what it was ' +
      'charged in meta.cost_usd.',
  });
}

// --- the catalogue --------------------------------------------------------------------

const SEARCH_TOOLS = [
  'x_search_recent',
  'x_search_archive',
  'x_post_counts_recent',
  'x_post_counts_archive',
];

export const RESOURCES: readonly ResourceDef[] = [
  {
    uri: 'x-mcp://policy',
    name: 'policy',
    title: 'Access policy',
    description:
      'The policy preset, which of the twelve policy cells are allowed, and the cell of every listed tool.',
    mimeType: 'application/json',
    annotations: { audience: ['user', 'assistant'], priority: 0.6 },
    reportedBy: ['x_auth_status'],
    read: readPolicy,
  },
  {
    uri: 'x-mcp://spend',
    name: 'spend',
    title: 'Spend estimate',
    description:
      'The local credit estimate of this session by tool, its limit and mode, and the daily and monthly totals when the spend ledger is on.',
    mimeType: 'application/json',
    annotations: { audience: ['user', 'assistant'], priority: 0.5 },
    reportedBy: ['x_usage_get'],
    read: readSpend,
  },
  {
    uri: 'x-mcp://rate-limits',
    name: 'rate-limits',
    title: 'Rate limits',
    description:
      'The rate-limit windows X reported per endpoint bucket, and the local write caps when they are set.',
    mimeType: 'application/json',
    annotations: { audience: ['assistant'], priority: 0.4 },
    reportedBy: ['x_rate_limit_status'],
    read: readRateLimits,
  },
  {
    uri: 'x-mcp://pricing',
    name: 'pricing',
    title: 'Price table',
    description:
      "The list prices the budget charges from (X's pay-per-use plan), per cost class and per operation, and the class of every allowed tool.",
    mimeType: 'application/json',
    annotations: { audience: ['user', 'assistant'], priority: 0.6 },
    reportedBy: [],
    read: readPricing,
  },
  {
    uri: 'x-mcp://guide/search-operators',
    name: 'search-operators',
    title: 'Search operators',
    description:
      'How to write a query for the search and count tools: operators, boolean rules and their precedence, limits, and the operators X rejects.',
    mimeType: 'text/markdown',
    annotations: { audience: ['assistant'], priority: 0.7 },
    reportedBy: SEARCH_TOOLS,
    skill: 'search-operators',
    read: (deps) => deps.skills?.body('search-operators') ?? '',
  },
];

/** The resources listed under the registry's policy view (and, for the guide, the skills). */
export function listedResources(
  deps: Pick<ResourceDeps, 'registry' | 'skills'>,
): readonly ResourceDef[] {
  const allowed = new Set(allowedTools(deps.registry).map((tool) => tool.name));
  return RESOURCES.filter(
    (resource) =>
      (resource.skill === undefined ||
        (deps.skills !== undefined &&
          skillAllowed(deps.skills, resource.skill, allowed) &&
          deps.skills.body(resource.skill) !== undefined)) &&
      (resource.reportedBy.length === 0 || resource.reportedBy.some((name) => allowed.has(name))),
  );
}

/** The MCP `resources/list` projection. */
export function resourceListing(deps: Pick<ResourceDeps, 'registry' | 'skills'>): Resource[] {
  return listedResources(deps).map((resource) => ({
    uri: resource.uri,
    name: resource.name,
    title: resource.title,
    description: resource.description,
    mimeType: resource.mimeType,
    annotations: resource.annotations,
  }));
}

/** The MCP `resources/read` result; an unknown or hidden URI is `ResourceNotFoundError`. */
export function readResource(deps: ResourceDeps, uri: string): ReadResourceResult {
  const resource = listedResources(deps).find((candidate) => candidate.uri === uri);
  if (resource === undefined) throw new ResourceNotFoundError(uri, `Unknown resource: ${uri}`);
  return {
    contents: [{ uri: resource.uri, mimeType: resource.mimeType, text: resource.read(deps) }],
  };
}
