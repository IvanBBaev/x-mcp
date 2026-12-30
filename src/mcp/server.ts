// The MCP protocol adapter (T-130; docs/02 §5). Builds the stdio-served MCP server over
// the tool registry. Deliberately the LOW-LEVEL SDK `Server`, not `McpServer`: the
// high-level API validates tool input itself and rejects with a protocol-level `ProtocolError`
// BEFORE the callback, which would bypass the registry choke point (ARCH-F2) and its typed
// `validation` tool results. With raw `tools/list` / `tools/call` handlers, every call
// enters `registry.call` untouched and every deterministic failure renders as a structured
// tool result (`isError: true`), exactly as docs/02 §5 specifies.

import { SdkError, SdkErrorCode, Server } from '@modelcontextprotocol/server';
import type { ServerContext } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type {
  CallToolResult,
  ClientCapabilities,
  ElicitRequest,
  GetPromptResult,
  InputRequiredResult,
  ListPromptsResult,
  ListResourceTemplatesResult,
  ListResourcesResult,
  ListToolsResult,
  ReadResourceResult,
} from '@modelcontextprotocol/server';

import { toolMeta } from '../core/clienthints.js';
import { CONFIRM_TIMEOUT_MS } from '../core/confirm.js';
import type { ConfirmChannel } from '../core/confirm.js';
import { XError } from '../core/errors.js';
import { SIGN_IN_TIMEOUT_MS } from '../core/signin.js';
import type { WaitingSignInChannel } from '../core/signin.js';
import { InputNeeded } from '../core/inputneeded.js';
import type { Ports } from '../core/ports.js';
import type { Registry } from '../core/registry.js';
import type { EndpointInvoker, PolicyClass } from '../core/tooldef.js';
import type { ResolveCache } from '../core/resolve.js';
import type { ProgressBridge } from './progress.js';
import { promptListing, renderPrompt } from './prompts.js';
import { readResource, resourceListing } from './resources.js';
import type { ResourceDeps } from './resources.js';
import { requestCapabilities } from './rounds.js';
import {
  SKILLS_EXTENSION_ID,
  getSkill,
  isSkillUri,
  listSkills,
  readSkillFile,
  skillResources,
} from './skills.js';
import type { InputRounds } from './rounds.js';
import { toolInputSchema } from './schema.js';
import { renderStructuredResult, toolOutputSchema } from './structured.js';

export const SERVER_NAME = 'x-mcp-ai';
/** Kept in sync with package.json by hand (no assert-free JSON import); `gate:manifest` checks it. */
export const SERVER_VERSION = '0.9.0';

/**
 * Server-level usage guidance (MCP-5): identifier forms, the pagination bridge, `raw`
 * semantics and cost, the policy model in one sentence, and the auth-status-first hint.
 */
export const INSTRUCTIONS =
  'Tools for the X (Twitter) API v2. Identifier forms: posts accept a numeric post id or a ' +
  'full x.com/twitter.com status URL; users accept a numeric id, an @handle, a bare handle, ' +
  'or the sentinel `me` (the authenticated account). Pagination: pass a previous result’s ' +
  '`next_token` as the next call’s `page_token` to fetch the following page. Read tools ' +
  'accept `raw: true` to return the uncompacted X API envelope instead of the compact ' +
  'shape — much larger output at the same per-call credit cost, so prefer the compact ' +
  'default. Tool access is governed by an operator-set policy preset: denied tools stay ' +
  'listed but are marked "(disabled by policy …)" and refuse calls with a typed `policy` ' +
  'error. Every result carries `meta.cost_usd` and `meta.session_total_usd` (advisory ' +
  'per-session credit accounting). In a session that will write or needs user context, call ' +
  '`x_auth_status` first to confirm the auth mode, granted scopes, and the policy matrix.';

/** What the protocol adapter needs from the composition (T-130). */
export interface McpServerDeps {
  readonly registry: Registry;
  readonly ports: Ports;
  /** The rate-limit-recording invoker for a tool's endpoint bucket (INT-3). */
  readonly invokerFor: (toolName: string) => EndpointInvoker;
  /** The questions open on 2026-07-28 requests, shared by every connection (ADR 0004). */
  readonly rounds: InputRounds;
  /** The process-scoped handle → id memo every call's handler resolves through (REND-8). */
  readonly resolveCache?: ResolveCache;
  /**
   * The progress bridge (WP-3.3): a call that sends `_meta.progressToken` gets its signal
   * bound to a `notifications/progress` sender for the call's lifetime. Absent → no call
   * ever emits progress.
   */
  readonly progress?: ProgressBridge;
  /**
   * What the resources report from (Q74); the registry in it is the one above. Absent → no
   * `resources` capability and no resource handler (a bare adapter in a test).
   */
  readonly resources?: ResourceDeps;
  /**
   * The write cells whose tools carry Claude Code's approval hint (`X_MCP_REQUIRE_APPROVAL`,
   * Q76). Absent → none.
   */
  readonly requireApproval?: readonly PolicyClass[];
}

/**
 * Did the client declare form-mode elicitation (spec 2025-11-25)? `elicitation: {}` predates
 * the modes and means form only; `{ url: {} }` alone means URL only, which cannot confirm.
 */
export function supportsFormElicitation(capabilities: ClientCapabilities | undefined): boolean {
  const elicitation = capabilities?.elicitation;
  if (elicitation === undefined) return false;
  return elicitation.form !== undefined || elicitation.url === undefined;
}

/**
 * Q18: the per-call confirmation channel over `elicitation/create` (form mode). The form has
 * no fields — the client's own accept / decline / cancel controls are the answer — and the
 * request is tied to the `tools/call` it belongs to (`relatedRequestId`), carries the call's
 * cancellation signal and gives up after {@link CONFIRM_TIMEOUT_MS}.
 */
function confirmChannel(
  send: (request: ElicitRequest, signal: AbortSignal | undefined) => Promise<{ action: string }>,
): ConfirmChannel {
  return {
    async ask(message, signal) {
      try {
        const result = await send(
          {
            method: 'elicitation/create',
            params: {
              mode: 'form',
              message,
              requestedSchema: { type: 'object', properties: {} },
            },
          },
          signal,
        );
        if (result.action === 'accept' || result.action === 'decline') return result.action;
        return 'cancel';
      } catch (err) {
        if (err instanceof SdkError && err.code === SdkErrorCode.RequestTimeout) {
          if (signal?.aborted !== true) return 'timeout';
        }
        throw err;
      }
    },
  };
}

/** Did the client declare URL-mode elicitation (spec 2025-11-25)? Only `url` itself says so. */
export function supportsUrlElicitation(capabilities: ClientCapabilities | undefined): boolean {
  return capabilities?.elicitation?.url !== undefined;
}

/**
 * Q23: the per-call sign-in channel over `elicitation/create` (URL mode). `complete` sends the
 * optional `notifications/elicitation/complete`; the sign-in is already done by then, so a
 * failure to send it changes nothing.
 */
function signInChannel(
  server: Server,
  send: (request: ElicitRequest, signal: AbortSignal) => Promise<{ action: string }>,
): WaitingSignInChannel {
  return {
    async ask({ id, message, url }, signal) {
      try {
        const result = await send(
          {
            method: 'elicitation/create',
            params: { mode: 'url', message, elicitationId: id, url },
          },
          signal,
        );
        if (result.action === 'accept' || result.action === 'decline') return result.action;
        return 'cancel';
      } catch (err) {
        if (err instanceof SdkError && err.code === SdkErrorCode.RequestTimeout) {
          if (!signal.aborted) return 'timeout';
        }
        throw err;
      }
    },
    async complete(id) {
      try {
        await server.createElicitationCompletionNotifier(id)();
      } catch {
        // Best effort: the waiting call goes on either way.
      }
    },
  };
}

/** Params of `skills/list` (paginated) and `skills/get` (SEP-2640); `_meta` passes through. */
const ListSkillsParams = z.object({ cursor: z.string().optional() });
const GetSkillParams = z.object({ uri: z.string() });

/**
 * The caching fields a 2026-07-28 skills result must carry (the extension's rule; the SDK adds
 * them to core results only). The same defaults as the SDK's: nothing is cached.
 */
function skillCacheFields(ctx: ServerContext): { ttlMs?: number; cacheScope?: 'private' } {
  return requestCapabilities(ctx) === undefined ? {} : { ttlMs: 0, cacheScope: 'private' };
}

/** Render a typed XError as a structured tool error result (docs/02 §5 — never a crash). */
function renderError(error: XError): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(error.toPayload()) }] };
}

/**
 * Construct the MCP server over the registry, one per connection: `serveStdio` (production) may
 * build two, one it discards after a `server/discover` probe and the one that serves. So nothing
 * here holds state; everything process-wide is in `deps`. Tests connect an in-memory pair
 * (MCP-2).
 */
export function buildMcpServer(deps: McpServerDeps): Server {
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: {
        tools: {},
        prompts: {},
        ...(deps.resources === undefined ? {} : { resources: {} }),
        // Q75 — the skills extension needs `resources` (SEP-2640), so it rides on them.
        ...(deps.resources?.skills === undefined
          ? {}
          : { extensions: { [SKILLS_EXTENSION_ID]: {} } }),
      },
      instructions: INSTRUCTIONS,
      requestState: { verify: deps.rounds.verify },
      // A 2025-11-25 client is asked by a request of its own, exactly as before (MODERN-12).
      inputRequired: { legacyShim: false },
    },
  );

  // tools/list — the registry's MCP view verbatim: derived annotations (MCP-4), the
  // denied-description suffix or hide-denied drop (POL-7), JSON-Schema inputs (MCP-2),
  // and the T-310 output schemas (REND-11). Advertising and rendering are wired in the
  // same change on purpose: the SDK client caches an advertised outputSchema and then
  // REQUIRES structuredContent on every non-error result for that tool. Q76: the Claude Code
  // `_meta` hints come last (core/clienthints), on the tools that have one.
  server.setRequestHandler('tools/list', (): ListToolsResult => {
    return {
      tools: deps.registry.listForMcp().map((tool) => {
        const outputSchema = toolOutputSchema(tool.name);
        const meta = toolMeta(
          { name: tool.name, policy: tool.def.policy, denied: tool.denied },
          deps.requireApproval,
        );
        return {
          name: tool.name,
          description: tool.description,
          inputSchema: toolInputSchema(tool.def),
          ...(outputSchema !== undefined ? { outputSchema } : {}),
          annotations: tool.annotations,
          ...(meta !== undefined ? { _meta: meta } : {}),
        };
      }),
    };
  });

  // tools/call — raw arguments straight into the registry choke point.
  //
  // MCP-8: every value this handler touches is either a parameter or a fresh per-call local
  // (`name`, `args`, the CallContext literal). The adapter closes over `deps` only, which it
  // never mutates — there is no per-request global, no "current call" field, no shared
  // buffer. So N overlapping `tools/call` requests cannot cross-talk: each result is derived
  // solely from its own arguments, and the only shared state is behind the process-scoped
  // atomic gates (budget CONC-2, rate-limit table CONC-3) the registry enforces through.
  //
  // MCP-7: `ctx.mcpReq.signal` is the SDK's per-request cancellation signal — it aborts when the
  // client sends notifications/cancelled for THIS request id (and when the connection
  // closes). Handing it to `registry.call` is the whole of the adapter's cancellation duty:
  // the registry binds it to the invoker, so it reaches every in-flight HTTP request the
  // call makes, on every tool.
  //
  // Q18: a covered write is confirmed over elicitation, so the channel is built per call and
  // only for a client that declared form mode; the registry decides whether to use it.
  //
  // ADR 0004: a 2026-07-28 request declares its capabilities itself and cannot be asked while
  // it runs. Its channels end the call with `InputNeeded`, which leaves here as an
  // `input_required` result; the client calls again and the whole pipeline runs again.
  //
  // WP-3.3: the same per-request signal is the progress correlation key. Only a request
  // that carries `_meta.progressToken` is bound, and the binding is dropped in `finally`
  // before the result goes back — no notification can follow the response. A failed send
  // (closed transport) is advisory and never fails the call.
  server.setRequestHandler(
    'tools/call',
    async (request, ctx): Promise<CallToolResult | InputRequiredResult> => {
      const name = request.params.name;
      const args: unknown = request.params.arguments ?? {};
      const progressToken = request.params._meta?.progressToken;
      const unbind =
        progressToken === undefined || deps.progress === undefined
          ? undefined
          : deps.progress.bind(ctx.mcpReq.signal, (update) => {
              ctx.mcpReq
                .notify({
                  method: 'notifications/progress',
                  params: { progressToken, ...update },
                })
                .catch(() => undefined);
            });
      const modern = requestCapabilities(ctx);
      const capabilities = modern ?? server.getClientCapabilities();
      const rounds = modern === undefined ? undefined : deps.rounds.channels(ctx);
      const confirm = supportsFormElicitation(capabilities)
        ? (rounds?.confirm ??
          confirmChannel((elicit, signal) =>
            ctx.mcpReq.send(elicit, {
              timeout: CONFIRM_TIMEOUT_MS,
              ...(signal === undefined ? {} : { signal }),
            }),
          ))
        : undefined;
      const signIn = supportsUrlElicitation(capabilities)
        ? (rounds?.signIn ??
          signInChannel(server, (elicit, signal) =>
            ctx.mcpReq.send(elicit, { timeout: SIGN_IN_TIMEOUT_MS, signal }),
          ))
        : undefined;
      try {
        const result = await deps.registry.call(name, args, {
          ports: deps.ports,
          http: deps.invokerFor(name),
          signal: ctx.mcpReq.signal,
          ...(deps.resolveCache === undefined ? {} : { resolveCache: deps.resolveCache }),
          ...(confirm === undefined ? {} : { confirm }),
          ...(signIn === undefined ? {} : { signIn }),
        });
        // Text block and structuredContent are built from the SAME render object
        // (REND-11 by construction); typed errors stay text-only (schemas cover success).
        return renderStructuredResult(result);
      } catch (error) {
        if (error instanceof InputNeeded) return await deps.rounds.ask(error.question, ctx);
        // Every deterministic failure leaves the registry as a typed XError and renders as
        // a tool result. Anything else is a wiring bug — let the SDK surface it as a
        // JSON-RPC internal error rather than disguising it as a tool outcome.
        if (XError.is(error)) return renderError(error);
        throw error;
      } finally {
        unbind?.();
      }
    },
  );

  // prompts/list + prompts/get (queue Q02) — workflow templates over the tools above, filtered
  // by the same policy view `tools/list` uses. No `listChanged`: the policy is fixed at
  // startup, so the list cannot change within a session. Bad arguments are JSON-RPC
  // InvalidParams errors (prompts have no tool-result channel to carry a typed refusal).
  server.setRequestHandler('prompts/list', (): ListPromptsResult => ({
    prompts: promptListing(deps.registry),
  }));
  server.setRequestHandler('prompts/get', (request): GetPromptResult =>
    renderPrompt(deps.registry, request.params.name, request.params.arguments),
  );

  // resources/list + resources/read (queue Q74) — local state and reference text, filtered by
  // the same policy view. No `subscribe`, no `listChanged`: the list is fixed for the session,
  // and the contents are read fresh on every request. No templates, so an empty template list.
  // Q75: the served skills' `SKILL.md` files are listed after the x-mcp:// resources, and a
  // `skill://` URI reads a file of a served skill.
  const resources = deps.resources;
  if (resources !== undefined) {
    const skills = resources.skills;
    server.setRequestHandler('resources/list', async (): Promise<ListResourcesResult> => ({
      resources: [
        ...resourceListing(resources),
        ...(skills === undefined ? [] : await skillResources(skills, resources.registry)),
      ],
    }));
    server.setRequestHandler('resources/templates/list', (): ListResourceTemplatesResult => ({
      resourceTemplates: [],
    }));
    server.setRequestHandler('resources/read', async (request): Promise<ReadResourceResult> => {
      const uri = request.params.uri;
      if (skills !== undefined && isSkillUri(uri)) {
        return await readSkillFile(skills, resources.registry, uri);
      }
      return readResource(resources, uri);
    });

    // skills/list + skills/get (queue Q75, SEP-2640) — the shipped skills, under the same
    // policy view. The methods are custom requests on the low-level server, so they are
    // registered with their params schemas and carry their own 2026-07-28 caching fields.
    if (skills !== undefined) {
      server.setRequestHandler(
        'skills/list',
        { params: ListSkillsParams },
        async (params, ctx) => ({
          ...(await listSkills(skills, resources.registry, params.cursor)),
          ...skillCacheFields(ctx),
        }),
      );
      server.setRequestHandler('skills/get', { params: GetSkillParams }, async (params, ctx) => ({
        ...(await getSkill(skills, resources.registry, params.uri)),
        ...skillCacheFields(ctx),
      }));
    }
  }

  return server;
}
