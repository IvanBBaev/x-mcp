// CLI `call` — one tool call from the shell (Q72, docs/07 CALL-*).
//
// This is a client of the server, not a second way into the registry: it connects the MCP
// server the composition root builds to an in-process transport, sends one `tools/call` and
// prints the answer. Policy, credential mode, rate limits, the write-rate guard,
// confirmation, budget, ledger and audit are therefore the server's own. It declares no
// elicitation, because nobody can be asked: a write that needs a confirmation follows
// `X_MCP_CONFIRM_FALLBACK`, as in any client that cannot ask (CONFIRM-5).
//
// stdout carries the tool's JSON (the result, or the typed error payload) and nothing else.

import { InMemoryTransport, LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/server';
import type { CallToolResult, JSONRPCMessage, Server } from '@modelcontextprotocol/server';

import type { ErrorClass } from '../core/errors.js';

const USAGE = "usage: x-mcp-ai call <tool> [--json '{…}']";

/** The command itself failed: startup, or an internal error without a class. */
export const EXIT_FAILURE = 1;
/** Bad command-line arguments; shared with `validation`, since both mean "fix the call". */
export const EXIT_USAGE = 2;
/** Interrupted, by the shell convention for SIGINT. */
export const EXIT_CANCELLED = 130;

/** Exit code by error class (docs/10 §7). A published contract: never renumber. */
export const EXIT_CODES: Readonly<Record<ErrorClass, number>> = {
  validation: EXIT_USAGE,
  auth: 3,
  scope: 4,
  forbidden: 5,
  'rate-limit': 6,
  budget: 7,
  billing: 8,
  policy: 9,
  'not-found': 10,
  api: 11,
  network: 12,
};

/** Everything `call` touches, injected. */
export interface CallDeps {
  /** Compose the server. Called once, and only after the command line parsed. */
  readonly createServer: () => Server;
  /** Aborts the call (SIGINT / SIGTERM). */
  readonly signal?: AbortSignal;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

type ParsedArgs =
  { readonly tool: string; readonly args: Record<string, unknown> } | { readonly problem: string };

function parseArgs(rest: readonly string[]): ParsedArgs {
  let tool: string | undefined;
  let json: string | undefined;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? '';
    if (arg === '--json') {
      if (json !== undefined) return { problem: '--json was given twice' };
      i += 1;
      json = rest[i];
      if (json === undefined) return { problem: '--json needs a JSON object' };
    } else if (arg.startsWith('-') || tool !== undefined) {
      return { problem: `unknown argument "${arg}"` };
    } else {
      tool = arg;
    }
  }
  if (tool === undefined || tool === '') return { problem: 'a tool name is required' };
  if (json === undefined) return { tool, args: {} };
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    // The parser's message quotes the input, which may be the text of a post or a DM.
    return { problem: '--json is not valid JSON' };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { problem: '--json must be a JSON object' };
  }
  return { tool, args: value as Record<string, unknown> };
}

/** Send one `tools/call` to `server`; resolves `null` when `signal` aborted it. */
async function callOnce(
  server: Server,
  tool: string,
  args: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<CallToolResult | null> {
  const [client, serverSide] = InMemoryTransport.createLinkedPair();
  const pending = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (error: Error) => void }
  >();
  client.onmessage = (message: JSONRPCMessage) => {
    if (!('id' in message) || 'method' in message) return;
    const waiter = pending.get(Number(message.id));
    if (waiter === undefined) return;
    if ('error' in message) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result);
  };
  const request = (
    id: number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> => {
    const reply = new Promise<unknown>((resolve, reject) => {
      pending.set(id, { resolve, reject });
    });
    return client.send({ jsonrpc: '2.0', id, method, params }).then(() => reply);
  };

  await server.connect(serverSide);
  await client.start();
  await request(1, 'initialize', {
    protocolVersion: LATEST_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'x-mcp-ai-call', version: '1' },
  });
  await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  if (signal?.aborted === true) return null;

  const cancelled = new Promise<null>((resolve) => {
    signal?.addEventListener(
      'abort',
      () => {
        // The server is left connected: the aborted call still settles its charge and audit.
        void client.send({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: 2 },
        });
        resolve(null);
      },
      { once: true },
    );
  });
  const result = await Promise.race([
    request(2, 'tools/call', { name: tool, arguments: args }),
    cancelled,
  ]);
  if (result !== null) await client.close();
  return result as CallToolResult | null;
}

/** The error class and message of a typed error payload, or undefined when it is not one. */
function readError(text: string): { kind: ErrorClass; message: string } | undefined {
  try {
    const { error } = JSON.parse(text) as { error: { kind: ErrorClass; message: string } };
    return Object.hasOwn(EXIT_CODES, error.kind) ? error : undefined;
  } catch {
    return undefined;
  }
}

/** Build the `call` subcommand; resolves to the exit code. */
export function createCallCli(deps: CallDeps): (rest: readonly string[]) => Promise<number> {
  const note = (text: string): void => {
    deps.stderr(`x-mcp-ai call: ${text.replace(/\s*[\r\n]+\s*/g, ' ').trim()}`);
  };
  return async (rest) => {
    const parsed = parseArgs(rest);
    if ('problem' in parsed) {
      note(parsed.problem);
      deps.stderr(USAGE);
      return EXIT_USAGE;
    }

    let result: CallToolResult | null;
    try {
      result = await callOnce(deps.createServer(), parsed.tool, parsed.args, deps.signal);
    } catch (error) {
      note(`internal error: ${error instanceof Error ? error.message : String(error)}`);
      return EXIT_FAILURE;
    }
    if (result === null) {
      note('cancelled; a request that was already sent may have taken effect');
      return EXIT_CANCELLED;
    }

    const block = result.content[0];
    const text = block?.type === 'text' ? block.text : '';
    deps.stdout(text);
    if (result.isError !== true) return 0;
    const error = readError(text);
    if (error === undefined) return EXIT_FAILURE;
    note(`${error.kind}: ${error.message}`);
    return EXIT_CODES[error.kind];
  };
}
