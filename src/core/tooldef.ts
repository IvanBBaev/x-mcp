// ToolDef — the registry-as-data contract (docs/02 §5, §6). FROZEN; owned by T-102.
//
// A tool is DATA, not a bespoke handler wired by hand: each entry declares its policy
// cell, availability class, OAuth scopes, cost class, MCP annotations, and a zod input
// schema, plus one async handler. The registry (core/registry, T-115) is the single
// choke point — it validates input, checks policy → budget → rate-limit, invokes the
// handler through the endpoint layer, then reserves credit and renders. Nothing here
// does I/O; the handler receives its capabilities via `ToolContext`.
//
// `zod` is imported as a TYPE only (the runtime schema VALUES come from each tool
// module); this keeps `core/tooldef` dependency-light and erasable.

import type { z } from 'zod';
import type { Ports } from './ports.js';
import type { ResolveCache } from './resolve.js';

// --- Axes (const-unions so config/validation can enumerate them) -----------------

/** Account-gating class (docs/01 §3.2). Only the last three are gated by X_MCP_AVAILABILITY. */
export const AVAILABILITY_CLASSES = [
  'app+user',
  'user-only',
  'pilot',
  'premium-user',
  'enterprise',
] as const;
export type AvailabilityClass = (typeof AVAILABILITY_CLASSES)[number];

/** Policy operation axis (docs/04 §3). `destructive` is a strictly higher bar than `write`. */
export const OPERATIONS = ['read', 'write', 'destructive'] as const;
export type Operation = (typeof OPERATIONS)[number];

/** Policy domain axis (docs/03 class column ∪ docs/04 §3 presets). */
export const DOMAINS = [
  'content',
  'user',
  'account',
  'engagement',
  'social-graph',
  'moderation',
  'dm',
] as const;
export type Domain = (typeof DOMAINS)[number];

/**
 * The 12 valid policy cells (`operation:domain`). This is the authoritative set POL-6
 * lists when refusing an unknown cell. Not every operation×domain combination is a real
 * cell — only these are. Sensitive cells (`*:dm`, `destructive:*`, `*:social-graph`)
 * never leak their unlock env var in a `policy` error (POL-7 / SEC-F10).
 */
export const POLICY_CELLS = [
  'read:content',
  'read:user',
  'read:account',
  'read:social-graph',
  'read:dm',
  'write:content',
  'write:engagement',
  'write:moderation',
  'write:social-graph',
  'write:dm',
  'destructive:content',
  'destructive:social-graph',
] as const;
export type PolicyClass = (typeof POLICY_CELLS)[number];

/**
 * Indicative pay-per-use cost bucket (docs/03 legend; authoritative USD table in
 * docs/01 §3, owned by core/budget T-112). `local` spends nothing; `w:post` is
 * $0.015 but $0.20 when the post carries a URL — hence `CostSpec` below can resolve a
 * per-call override.
 */
export const COST_CLASSES = [
  'local',
  'owned',
  'r:post',
  'r:user',
  'r:follows',
  'r:list',
  'r:engage',
  'r:dm',
  'w:post',
  'w:dm',
  'w:list',
  'w:action',
] as const;
export type CostClass = (typeof COST_CLASSES)[number];

/**
 * Known X OAuth 2.0 scopes a tool may require. Kept as an explicit union for typo-safety
 * across ~50 tool definitions; extending the X surface means adding the scope here first
 * (a frozen-contract change that goes through the integrator).
 */
export const X_OAUTH_SCOPES = [
  'tweet.read',
  'tweet.write',
  'tweet.moderate.write',
  'users.read',
  'users.email',
  'follows.read',
  'follows.write',
  'offline.access',
  'space.read',
  'mute.read',
  'mute.write',
  'like.read',
  'like.write',
  'list.read',
  'list.write',
  'block.read',
  'block.write',
  'bookmark.read',
  'bookmark.write',
  'dm.read',
  'dm.write',
  'media.write',
] as const;
export type OAuthScope = (typeof X_OAUTH_SCOPES)[number];

// --- Handler-side contract -------------------------------------------------------

/**
 * A single low-level X API request. The endpoint layer (api/endpoints, T-119) builds
 * these from typed args; `send` injects host-scoped auth, handles the 401-once refresh,
 * updates the rate-limit table, and maps errors to `XError`. `scopes` lets `send`
 * pick the right token and produce a precise `scope` error on a 403.
 */
export interface XApiRequest {
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** Path under the API base, e.g. `/2/tweets`. */
  readonly path: string;
  readonly query?: Readonly<Record<string, string | number | boolean | undefined>>;
  readonly body?: unknown;
  /** OAuth scopes this endpoint requires. */
  readonly scopes?: readonly OAuthScope[];
  /**
   * Cooperative cancellation for THIS request (MCP-7). Endpoint wrappers normally leave it
   * unset: the registry wraps the `EndpointInvoker` it hands a handler so every request
   * automatically carries the `tools/call` signal (core/registry, T-311). A wrapper that
   * sets it anyway (e.g. its own sub-timeout) is COMBINED with the call signal, never
   * substituted for it — either aborting tears the request down.
   */
  readonly signal?: AbortSignal;
}

/** The host-scoped endpoint invoker a handler calls. Implemented in api/http (T-114). */
export interface EndpointInvoker {
  send<T>(req: XApiRequest): Promise<T>;
}

/**
 * Everything a handler is allowed to touch. The pipeline has ALREADY enforced policy,
 * budget, and rate limits before the handler runs, and reserves credit AFTER — so a
 * handler only maps validated input → API call → compact output. No config, budget, or
 * clock access leaks in beyond the ports.
 */
export interface ToolContext {
  readonly ports: Ports;
  readonly http: EndpointInvoker;
  /**
   * The process-scoped `@handle` → id memo (REND-8, core/resolve). Handle resolution passes
   * it to `resolveUserId`, so a handle costs its `GET /2/users/by/username/:username` once
   * per process instead of once per call. Optional so a handler under test can run without
   * one (every lookup then goes to the network). It holds handle↔id pairs only — never the
   * acting account's own id, which changes when the user re-authenticates as someone else.
   */
  readonly resolveCache?: ResolveCache;
  /** Cooperative cancellation from the MCP host. */
  readonly signal?: AbortSignal;
}

/** What a handler returns: the agent-facing structured payload plus an optional summary. */
export interface ToolOutput {
  /** JSON-serializable result — a CompactPost, `Page<CompactUser>`, `{ ok: true }`, … */
  readonly data: unknown;
  /** Optional one-line human summary; the adapter still renders `data`. */
  readonly summary?: string;
  /**
   * How many billable platform resources this response actually carried. The platform
   * bills reads PER RESOURCE RETURNED and writes PER REQUEST (docs/01 §3.1), so a page of
   * 100 posts costs 100 unit prices while a lookup of one post, or any write
   * acknowledgement, costs one. Omitting it means ONE — the pre-1.0 behaviour, which is
   * still right for every single-resource tool.
   *
   * The registry hands it to the budget's settle step (pipeline step 6), which adjusts the
   * reservation the gate already took at check time (INT-2) to what the response really
   * carried. `0` is a legitimate value: an empty page returned no resources, so it bills
   * nothing. The count is the tool's own primary resources; secondary expansions
   * (`includes`-style authors, list owners) are not counted twice — the platform prices
   * what the endpoint is a read OF.
   */
  readonly units?: number;
}

/** The per-result cost meta the pipeline attaches to EVERY tool result (docs/02 §5.2). */
export interface ResultMeta {
  /** USD this call reserved. */
  readonly cost_usd: number;
  /** Running session spend after this call. */
  readonly session_total_usd: number;
  /** Present at ≥90% of the credit budget (BUDGET warn threshold). */
  readonly budget_warning?: string;
}

export type ToolHandler<I> = (input: I, ctx: ToolContext) => Promise<ToolOutput>;

/**
 * What a write would send, computed WITHOUT sending it (Q14 dry run). The registry calls a
 * tool's previewer instead of its handler when the validated input carries `dry_run: true`;
 * every gate in front of the handler has already run, so a refusal stays a refusal.
 */
export interface ToolPreview {
  /** The exact requests, in send order, a real call would make. */
  readonly requests: readonly XApiRequest[];
  /** Where the preview is not exact (a value only known at send time), in our own prose. */
  readonly note?: string;
}

/**
 * A pure, synchronous previewer: no invoker, no ports, no network, no token access — only
 * the process-scoped handle memo, which is read and never filled.
 */
export type ToolPreviewer<I> = (
  input: I,
  ctx: { readonly resolveCache?: ResolveCache },
) => ToolPreview;

/** A resolved per-call cost. `usd` overrides the class→table lookup (e.g. w:post with URL). */
export interface CostEstimate {
  readonly class: CostClass;
  readonly usd?: number;
  /**
   * Resource multiplier for the class price (default 1). A pre-call estimate sets it to the
   * MOST resources the call can return (core/pagecost), because that estimate is all `hard`
   * mode holds back; the registry then replaces it with {@link ToolOutput.units} when it
   * settles the reservation. A `usd` override is an ABSOLUTE per-call price (COST-4) and is therefore
   * never multiplied.
   */
  readonly units?: number;
  /**
   * Why this call is priced off the table (COST-4), in our own prose. A hard-mode refusal
   * appends it, so the agent sees why a call near the cap costs more than the base price.
   */
  readonly note?: string;
}

/** A tool's cost: a static class, or an input-dependent resolver (for the URL-post case). */
export type CostSpec<I> = CostClass | ((input: I) => CostEstimate);

/**
 * MCP tool annotations (hints for the host UI). `title` is required; the hints are
 * derived from the policy class (a `read:*` tool is readOnly, a `destructive:*` tool is
 * destructive & non-idempotent) but declared explicitly so they stay auditable.
 */
export interface ToolAnnotations {
  readonly title: string;
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

/**
 * The frozen tool contract. One object per tool; the registry collects them as data.
 * `I` is inferred from `input` via `defineTool`.
 */
export interface ToolDef<I = unknown> {
  /** Public MCP tool name, e.g. `x_post_get`. Unique across the registry. */
  readonly name: string;
  readonly title: string;
  readonly description: string;
  /** Policy cell governing this tool. */
  readonly policy: PolicyClass;
  /** Account-gating class. */
  readonly availability: AvailabilityClass;
  /** OAuth scopes the handler's API calls require. */
  readonly scopes: readonly OAuthScope[];
  /** Cost class or per-call resolver. */
  readonly cost: CostSpec<I>;
  readonly annotations: ToolAnnotations;
  /** Validated input schema; the registry runs it before the handler. */
  readonly input: z.ZodType<I>;
  readonly handler: ToolHandler<I>;
  /** Roadmap phase gating registration (docs/08). */
  readonly phase: 1 | 2 | 3;
  /** True for a tool registered only when a precondition holds (e.g. x_usage_get, WP-3.11). */
  readonly conditional?: boolean;
  /**
   * Set ONLY on a tool whose endpoint accepts an app-only bearer token and nothing else
   * (OpenAPI `security`, AUTH-17; reviews/12 F-1, OD-1). Its availability class still says
   * `app+user`, because registration does not depend on the credential mode. The registry
   * reads this marker at call time: under user-context OAuth it refuses the call locally,
   * before any charge. The other direction needs no marker, because the `user-only` class
   * already states that the endpoint needs a user-context token.
   */
  readonly credential?: 'app-only';
  /**
   * For a mixed read, name the option that selects a user-only endpoint, if any.
   * Return only a fixed label, never user data. The registry checks this after policy
   * and before pricing the batch (AUTH-17).
   */
  readonly userOnlyFor?: (input: I) => string | undefined;
  /**
   * Set on a write that accepts `dry_run` (Q14). With `dry_run: true` the registry runs every
   * local gate, quotes the price without charging, and returns this preview in place of the
   * handler's result — no request, no charge, no token refresh.
   */
  readonly preview?: ToolPreviewer<I>;
  /**
   * An extra line for the write confirmation (CONFIRM-10), for a tool whose arguments alone
   * do not show the human what becomes public.
   */
  readonly confirmNote?: string;
  /**
   * How many writes one call makes, for the write-rate guard (WRATE-10). Omitted means 1. A
   * tool that sets it sends exactly one request per write, so the registry can hand back the
   * ones a stopped call never sent.
   */
  readonly writeUnits?: (input: I) => number;
  /**
   * What the call would send to other people, for the local write checks (core/guards). A
   * pure function of the parsed input. Declared by the write tools that carry free text or a
   * recipient; the checks read this instead of each tool's input fields.
   */
  readonly outbound?: (input: I) => Outbound;
}

/** Who a call writes to. Handles are without `@`. */
export type OutboundRecipient =
  | { readonly kind: 'id'; readonly id: string }
  | { readonly kind: 'handle'; readonly handle: string }
  | { readonly kind: 'conversation'; readonly id: string };

/** What a call would send, in the caller's own words: untrusted, never logged or quoted. */
export interface Outbound {
  /** Every free text of the call, one entry per post, poll option, title or block. */
  readonly texts: readonly string[];
  /** The URLs in the text, by the detection that prices a URL post (COST-4). */
  readonly urls: readonly string[];
  /** Who receives it; empty for a public post. */
  readonly recipients: readonly OutboundRecipient[];
}

/** The registry holds heterogeneous tools; input types are erased at the collection boundary. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyToolDef = ToolDef<any>;

/**
 * Ergonomic constructor: infers the handler/cost input type from the zod schema so a
 * tool module writes its schema once. Returns the same object, typed.
 */
export function defineTool<S extends z.ZodType>(def: {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly policy: PolicyClass;
  readonly availability: AvailabilityClass;
  readonly scopes: readonly OAuthScope[];
  readonly cost: CostSpec<z.infer<S>>;
  readonly annotations: ToolAnnotations;
  readonly input: S;
  readonly handler: ToolHandler<z.infer<S>>;
  readonly phase: 1 | 2 | 3;
  readonly conditional?: boolean;
  readonly credential?: 'app-only';
  readonly userOnlyFor?: (input: z.infer<S>) => string | undefined;
  readonly preview?: ToolPreviewer<z.infer<S>>;
  readonly confirmNote?: string;
  readonly writeUnits?: (input: z.infer<S>) => number;
  readonly outbound?: (input: z.infer<S>) => Outbound;
}): ToolDef<z.infer<S>> {
  // zod v4's `ZodType` carries its internals in a third type parameter, so TypeScript
  // cannot prove the generic `S` is a `ZodType<z.infer<S>>` inside this body; the cast
  // bridges that variance gap only — call sites stay fully inferred and checked.
  return def as ToolDef<z.infer<S>>;
}
