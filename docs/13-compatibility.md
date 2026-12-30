# 13 — Client compatibility

Which MCP clients this server works in, and — just as important — how confident anyone is
allowed to be about each one. Every claim on this page carries an explicit evidence level,
because a compatibility matrix that quietly upgrades "should work" into "verified" is the
kind of document that gets an operator stuck at 2 a.m. Companion pages:
[10-operator-guide.md](10-operator-guide.md) (setup, env recipes),
[11-troubleshooting.md](11-troubleshooting.md) (symptoms),
[02-architecture.md](02-architecture.md) (why the protocol surface looks like this).

> **Disclosure.** No third-party GUI client was launched while writing this page. Claude
> Desktop, VS Code, Cursor, Zed and Continue.dev were **not** run against this server. The
> rows for those clients describe an expectation derived from the protocol surface plus
> each client's published configuration format — nothing more. The one exception is
> Claude Code: its **headless CLI** (`claude -p`) was run against the built server on
> 2026-08-31 (2.1.251) and 2026-12-24 (2.1.355) — see §4.2.1 — but its interactive client was not; the cells only
> a GUI can show stay expectations. Section 7 is the checklist that turns the remaining
> rows into observations.

## 1. Evidence vocabulary

Four levels, in descending order of trust. They are used consistently in the **Evidence**
column of the matrix and nowhere loosely.

| Level | What it means | Can it regress silently? |
|---|---|---|
| `protocol-verified` | Pinned by an in-repo automated test that speaks the real MCP protocol (SDK `Client` over `InMemoryTransport`, or a spawned process over real stdio). Cited as `file:line`. | No — CI fails first. |
| `probe-verified` | Run live against the built server during authorship, with a reproducible command recorded here. Not pinned by a test. | Yes. |
| `spec-derived` | The client's documented configuration format and advertised capabilities say this works, and the server side is `protocol-verified`. Nobody ran this server in that client. | Yes, on either side. |
| `unverified` | Plausible, but nothing was run and no client-side source is cited. Needs a human. | — |

Cell markers inside the matrix:

- **yes** — observed working at the row's evidence level.
- **exp** — *expected*: the server side is `protocol-verified`, the client documents the
  feature, but this pairing was never exercised. Not a claim of success.
- **no** — observed or documented not to work.
- **n/a** — the feature does not apply to that client.

## 2. The protocol surface every client sees

All `exp` cells in the matrix rest on this section. These are server-side facts, verified
independently of any client.

| Property | Value | Evidence |
|---|---|---|
| Transport | stdio only. One JSON-RPC frame per line on stdout; nothing else ever reaches stdout. | `protocol-verified` — [`test/mcp/spawn.test.ts:111`](../test/mcp/spawn.test.ts) |
| Protocol version | Echoes the client's request when it is one of `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`, `2024-10-07`. An unrecognised version falls back to `2025-11-25`. | `protocol-verified` — [`test/mcp/protocol.test.ts`](../test/mcp/protocol.test.ts) |
| Capabilities | Exactly `{"tools":{},"prompts":{},"resources":{},"extensions":{"io.modelcontextprotocol/skills":{}}}` (the skills extension only while the shipped `plugin/skills/` folder is found). No `listChanged`, no resource `subscribe`, no logging, completions, sampling, elicitation or roots. With `X_MCP_CONFIRM_WRITES` set the server *sends* `elicitation/create` (form mode) to a client that declared the `elicitation` capability — a request, not a server capability (Q18, §6). With `X_MCP_SIGN_IN=1` it does the same in URL mode, and sends `notifications/elicitation/complete`, to a client that declared `elicitation.url` (Q23, §6). | `protocol-verified` — [`src/mcp/server.ts`](../src/mcp/server.ts), [`test/mcp/prompts.test.ts`](../test/mcp/prompts.test.ts) |
| Prompts | `prompts/list` returns up to 5 workflow templates over the existing tools (`x_mentions_triage`, `x_thread_draft`, `x_topic_digest`, `x_conversation_summary`, `x_account_overview`); a prompt whose required tools are denied by the policy is not listed. `prompts/get` returns one `user` message; an unknown or hidden prompt, a missing required argument, an unknown argument, an over-long value or a malformed `post` reference is `-32602 Invalid params`. Not part of `tools/list` — no context-budget bytes. | `protocol-verified` — [`test/mcp/prompts.test.ts`](../test/mcp/prompts.test.ts) |
| Resources | `resources/list` returns up to 5 local resources: `x-mcp://policy`, `x-mcp://spend`, `x-mcp://rate-limits` and `x-mcp://pricing` (JSON) and `x-mcp://guide/search-operators` (Markdown), each with `audience` and `priority` annotations, then the `SKILL.md` of each served skill (`skill://<name>/SKILL.md`, see Skills). A resource whose reporting tool the policy denies is not listed. `resources/read` sends nothing to X and charges nothing; an unknown or hidden URI is `-32602 Invalid params` with `data.uri`. `resources/templates/list` is empty. On 2026-07-28 a read carries `ttlMs: 0`, `cacheScope: "private"`. Not part of `tools/list` — no context-budget bytes. | `protocol-verified` — [`test/mcp/resources.test.ts`](../test/mcp/resources.test.ts) |
| Skills | The MCP Skills extension (SEP-2640, extension status Beta): `skills/list` returns the four skills of the shipped `plugin/skills/` folder in one page (`mention-triage`, `thread-writing`, `cost-aware-research`, `search-operators`), each entry with its frontmatter and every file's size and `sha256` digest, built by the SDK's catalog loader (strict). `skills/get` answers for a served `SKILL.md` URI; an unknown or hidden URI, or any `cursor`, is `-32602`. Files read through `resources/read` (`skill://…`), as text. A skill whose named tools the policy all denies is not served. No `directoryRead`. Served on 2025-11-25 too; on 2026-07-28 every result carries `ttlMs: 0`, `cacheScope: "private"`. Not part of `tools/list` — no context-budget bytes. | `protocol-verified` — [`test/mcp/skills.test.ts`](../test/mcp/skills.test.ts) (with the SDK's `SkillsClient`, which verifies digests and frontmatter) |
| Client `_meta` hints | `tools/list` entries carry Claude Code keys in `_meta`: `anthropic/maxResultSizeChars: 100000` on the eight post-page reads, `anthropic/alwaysLoad: true` on `x_auth_status`, and with `X_MCP_REQUIRE_APPROVAL` set, `anthropic/requiresUserInteraction: true` on the listed, allowed tools of the named write cells. Other clients ignore them. A tool without a hint has no `_meta`. | `protocol-verified` — [`test/mcp/hints.test.ts`](../test/mcp/hints.test.ts); Claude Code's handling not yet run (H3) |
| `instructions` | 944 characters returned on `initialize`. | `protocol-verified` — [`test/mcp/server.test.ts:179`](../test/mcp/server.test.ts) |
| `tools/list` | 49 tools, delivered in one response (~77 KB, 77,050 B), `nextCursor` absent. Every tool carries `inputSchema`, `outputSchema` and `annotations`. | `protocol-verified` — [`test/mcp/spawn.test.ts:129`](../test/mcp/spawn.test.ts) (count), [`test/mcp/server.test.ts:134`](../test/mcp/server.test.ts) (schemas), [`test/mcp/structured.test.ts:174`](../test/mcp/structured.test.ts) (output-schema coverage) |
| `tools/call` success | `content[0]` is a JSON text block **and** `structuredContent` is the same object. | `protocol-verified` — [`test/mcp/structured.test.ts:134`](../test/mcp/structured.test.ts) |
| `tools/call` failure | Text-only result with `isError: true`. No `structuredContent` — deliberate, since the spec exempts error results from `outputSchema` conformance. | `protocol-verified` — [`test/mcp/server.test.ts:300`](../test/mcp/server.test.ts) |
| Unknown tool name | A typed `validation` **tool result**, not a JSON-RPC error. Clients that only surface protocol errors still see the message. | `protocol-verified` — [`test/mcp/server.test.ts:529`](../test/mcp/server.test.ts) |
| Cancellation | `notifications/cancelled` aborts the in-flight HTTP request and the call is rejected on the client side; the session stays usable. | Plumbing `protocol-verified` — [`test/core/registry.test.ts:484`](../test/core/registry.test.ts), [`test/tools/media.test.ts:1259`](../test/tools/media.test.ts); end-to-end over MCP [`test/mcp/protocol.test.ts`](../test/mcp/protocol.test.ts) |
| Progress notifications | `x_media_upload` only: a `tools/call` that sends `_meta.progressToken` receives one `notifications/progress` per accepted APPEND segment (`progress` = bytes uploaded, `total` = file size, plus a "segment i of n" message), all before the result. Without a token, or for any other tool, no progress is sent. Progress is advisory and can never fail a call. | `protocol-verified` — [`test/mcp/progress.test.ts`](../test/mcp/progress.test.ts), [`src/mcp/progress.ts`](../src/mcp/progress.ts) |
| Unknown methods | `resources/list`, anything unrecognised → `-32601 Method not found`. `ping` works (SDK built-in). | `protocol-verified` — [`test/mcp/protocol.test.ts`](../test/mcp/protocol.test.ts) |
| Startup failure | One `x-mcp-ai: fatal: <reason>` line on **stderr**, empty stdout, exit 1. | `protocol-verified` — [`test/mcp/spawn.test.ts:155`](../test/mcp/spawn.test.ts) |
| Shutdown | Clean exit 0 on stdin EOF, SIGINT or SIGTERM. | `protocol-verified` — [`test/mcp/spawn.test.ts:111`](../test/mcp/spawn.test.ts), [`:140`](../test/mcp/spawn.test.ts) |

**What this means for a client.** A client needs nothing beyond stdio spawn, `env`
injection, `initialize`, `tools/list` and `tools/call`. Any client that cannot do those
five things cannot use this server; any client that can needs no other feature — prompts
are optional convenience templates and resources optional context, and a client that ignores
them loses no tool. There is no tool-, prompt- or resource-list-changed notification, so a
client that caches a list across a session sees a stable list — which is correct here, since the policy is fixed at startup.

## 3. The matrix

| Client | Launch | Env passing | `tools/list` | `tools/call` | `structuredContent` | Cancellation | Instructions | Evidence | Notes |
|---|:--:|:--:|:--:|:--:|:--:|:--:|:--:|---|---|
| **Reference SDK `Client`** (`@modelcontextprotocol/client` 2.6.0) | yes | yes | yes | yes | yes | yes | yes | `protocol-verified` | The baseline the test suite speaks. If something breaks here, CI is red. |
| **Raw stdio JSON-RPC host** (hand-written frames) | yes | yes | yes | yes | yes | exp | yes | `probe-verified` | Lowest common denominator. See the stdin caveat in §7.4. |
| **MCP Inspector 2.20.0 — `--cli`** | yes | yes | yes | yes | yes | exp | n/a | `probe-verified` | Returned 49 tools, 49 with `outputSchema`, 49 with `annotations`; showed `structuredContent` of `x_rate_limit_status`; rendered a policy refusal for `x_post_create` under `read-only`. CLI mode does not display `instructions`. Re-probed 2026-12-24 on SDK v2 — see §4.5.1. |
| **MCP Inspector 2.20.0 — GUI** | exp | exp | exp | exp | exp | exp | exp | `unverified` | Same binary as the row above, different front end. Not launched — no browser in this environment. |
| **Claude Desktop** | exp | exp | exp | exp | exp | exp | exp | `unverified` (config shape `spec-derived`) | Config format matches [10-operator-guide §4.1](10-operator-guide.md). Not launched. |
| **Claude Code 2.1.355** | yes | yes | yes | yes | exp | exp | yes | `probe-verified` (headless CLI) | Probed 2026-12-24 on macOS via `claude -p --mcp-config` — see §4.2.1. 49 tools registered; `x_auth_status` echoed `app-only` + `read-only`; `x_rate_limit_status` succeeded; `x_post_create` refused with the typed `policy` error and no post. Connects on protocol 2026-07-28 (2026-12-26). Declares form and URL elicitation. Defers MCP tool schemas behind an in-client ToolSearch step. The `instructions` cell is from the 2026-08-31 probe of 2.1.251. `structuredContent` and cancellation are not observable headlessly — those cells stay `exp`, and the interactive client was not run. |
| **VS Code** (Copilot agent mode) | exp | exp | exp | exp | exp | exp | exp | `unverified` (config shape `spec-derived`) | Needs `"type": "stdio"`; supports `inputs` prompts for secrets — see [10-operator-guide §4.3](10-operator-guide.md). Not launched. |
| **Cursor** | exp | exp | exp | exp | exp | exp | exp | `unverified` (config shape `spec-derived`) | Claude Desktop config shape — see [10-operator-guide §4.4](10-operator-guide.md). Not launched. |
| **Zed** | exp | exp | exp | exp | exp | exp | exp | `unverified` | Zed calls stdio MCP servers "context servers" and configures them under `context_servers` in `settings.json`. Format not confirmed against a running Zed. |
| **Continue.dev** | exp | exp | exp | exp | exp | exp | exp | `unverified` | Configured as an MCP block in the assistant/`config.yaml`. Format not confirmed against a running Continue. |

**Six rows are `unverified`.** They are, in matrix order: Inspector GUI, Claude Desktop,
VS Code, Cursor, Zed, Continue.dev. Nothing on this page should be read as a statement
that this server has been seen working inside any of them.

## 4. Configuration snippets

These are the snippets from [10-operator-guide.md §4](10-operator-guide.md) — that page is
the source of truth for setup; this page repeats the shapes only so the matrix rows are
self-contained. Replace `/abs/path/to/x-mcp` with the checkout path. `npx -y x-mcp-ai@0.9.0`
works now that the package is published; the snippets below still spawn Node against the
built entry point, because that is the form the probes on this page were run against — the
npx form is the same process with npm resolution in front of it.

Two equivalent launch commands, both `probe-verified`:

| Command | Behaviour |
|---|---|
| `node /abs/path/to/x-mcp/build/src/index.js` | Direct entry. What all the snippets below use. |
| `node /abs/path/to/x-mcp/bin/x-mcp-ai.cjs` | The packaged launcher. Identical, plus a Node-version guard that prints `x-mcp-ai: fatal: Node <v> is not supported - Node >= 22 is required` and exits 1 on an old runtime — legible instead of a syntax error. Prefer this when the client's Node is not the one you tested with. |

### 4.1 Claude Desktop

`~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or
`%APPDATA%\Claude\claude_desktop_config.json` (Windows):

```json
{
  "mcpServers": {
    "x": {
      "command": "node",
      "args": ["/abs/path/to/x-mcp/build/src/index.js"],
      "env": {
        "X_MCP_AUTH_MODE": "oauth2",
        "X_MCP_CLIENT_ID": "your-oauth2-client-id",
        "X_MCP_POLICY": "read-only",
        "X_MCP_CREDIT_BUDGET": "5.00",
        "X_MCP_BUDGET_MODE": "hard"
      }
    }
  }
}
```

### 4.2 Claude Code

```bash
claude mcp add x \
  --scope user \
  --env X_MCP_AUTH_MODE=oauth2 \
  --env X_MCP_CLIENT_ID=your-oauth2-client-id \
  --env X_MCP_POLICY=read-only \
  --env X_MCP_CREDIT_BUDGET=5.00 \
  --env X_MCP_BUDGET_MODE=hard \
  -- node /abs/path/to/x-mcp/build/src/index.js
```

Project scope writes a `.mcp.json` with the Claude Desktop shape; keep secrets out of it.

#### 4.2.1 Headless CLI probe record (2026-08-31, Claude Code 2.1.251, macOS)

Claude Code has a non-interactive mode — `claude -p` — that loads MCP servers from an
explicit config file, which makes part of the §7.2 checklist automatable. Four probes were
run against the built tree at the cheapest possible blast radius: a config file in the
Claude Desktop shape (§4.1) carrying `X_MCP_AUTH_MODE=app-only`, a dummy
`X_MCP_BEARER_TOKEN`, `X_MCP_POLICY=read-only`, `X_MCP_CREDIT_BUDGET=1.00`,
`X_MCP_BUDGET_MODE=hard`, `X_MCP_LOG_LEVEL=silent` — no live credential existed and none
was needed; every probed tool is offline. The first probe, verbatim:

```bash
claude -p "Call the x_auth_status tool and report exactly which auth mode and policy preset it returns." \
  --mcp-config mcp-config.json --strict-mcp-config \
  --allowedTools "mcp__x__x_auth_status" \
  --output-format stream-json --verbose
```

Observed, from the stream-json transcripts:

- **Env arrived (§7.2 step 2).** The `x_auth_status` tool result carried
  `"auth_mode":"app-only"` and `"policy":{"preset":"read-only", ...}` — the configured
  env reached the server intact.
- **Tool exposure (§7.2 step 3, headless variant).** Every session's `init` event listed
  the server as `{"name":"x","status":"connected"}` and exactly **41** `mcp__x__*` tools.
  Worth recording: 2.1.251 defers MCP tool schemas behind an in-client ToolSearch step —
  the model fetched each tool's schema on demand before calling it — so the ~78 KB list is
  not injected into the prompt wholesale, but all 41 names registered.
- **`tools/call` (§7.2 step 4).** Same pattern with `x_rate_limit_status` → success:
  `{"data":{"buckets":[]},"summary":"rate-limit: 0 bucket(s) tracked","meta":{"cost_usd":0,"session_total_usd":0}}`.
- **Policy refusal (§7.2 step 6).** `x_post_create` with
  `--allowedTools "mcp__x__x_post_create"` → a tool result with `is_error: true` carrying
  `{"kind":"policy","retryable":false,"fix":"operator","cell":"write:content"}` and the
  message naming the `read-only` preset. **No post was created** — the refusal fires at
  the policy layer before any network call, and the dummy token could not have posted
  anyway: two independent layers, both held.
- **`instructions` (§7.2 step 7).** A fresh session with every `mcp__x__*` tool
  disallowed, asked what the server's usage guidance says about pagination and `raw`,
  answered without a single tool call — correctly paraphrasing the `next_token` →
  `page_token` bridge and the `raw: true` same-cost/larger-output semantics. The
  944-character `instructions` block surfaces in headless context.

Not observable headlessly, so their matrix cells stay **exp**: `structuredContent` (the
transcript shows only the rendered text block — it cannot tell whether the client parsed
the structured field), cancellation (`-p` mode has no stop control), and the interactive
tool-panel count. Those are the steps §7.2 still leaves to a human in interactive Claude
Code. The `claude mcp add` command in §4.2 was likewise not exercised — the probes passed
the same JSON shape via `--mcp-config` instead.

**Repeated on 2026-12-24 with Claude Code 2.1.355**, macOS, same configuration, with the
stdio frames recorded between the two processes:

- **Protocol.** Claude Code opens with a `server/discover` probe for revision 2026-07-28 and an
  `initialize` for `2025-11-25`. The server answers the probe with `-32601 Method not found`
  and the handshake normally; the session continues on 2025-11-25.
- **Capabilities.** `initialize` declares `{"roots":{"listChanged":true},"elicitation":{"form":{},"url":{}}}`,
  also in headless mode. Whether a dialog is shown was not tested.
- **Surface.** `tools/list` and `prompts/list` were both requested; the `init` event listed all
  49 tools, with schemas still deferred behind ToolSearch.
- **Calls.** `x_auth_status`, `x_rate_limit_status` and the refused `x_post_create` gave the
  same results as above. The `instructions` probe was not repeated.

**Repeated on 2026-12-26 with the same client**, against the build that serves 2026-07-28
(Q44): the `server/discover` probe is answered, Claude Code stays on 2026-07-28 and sends no
`initialize`. `prompts/list`, `tools/list` and an `x_auth_status` call succeeded. Every request
declares form and URL elicitation. No write confirmation or sign-in was tried.

### 4.3 VS Code

`.vscode/mcp.json` — note the `servers` map (not `mcpServers`) and the explicit `type`:

```json
{
  "inputs": [
    { "id": "x-client-id", "type": "promptString", "description": "X OAuth 2.0 client ID", "password": true }
  ],
  "servers": {
    "x": {
      "type": "stdio",
      "command": "node",
      "args": ["/abs/path/to/x-mcp/build/src/index.js"],
      "env": {
        "X_MCP_AUTH_MODE": "oauth2",
        "X_MCP_CLIENT_ID": "${input:x-client-id}",
        "X_MCP_POLICY": "read-only",
        "X_MCP_CREDIT_BUDGET": "5.00",
        "X_MCP_BUDGET_MODE": "hard"
      }
    }
  }
}
```

### 4.4 Cursor

`~/.cursor/mcp.json` (global) or `.cursor/mcp.json` (project) — the Claude Desktop shape,
identical to §4.1.

### 4.5 MCP Inspector

```bash
# GUI (unverified — needs a browser)
npx @modelcontextprotocol/inspector node /abs/path/to/x-mcp/build/src/index.js

# CLI (probe-verified)
npx @modelcontextprotocol/inspector@2.20.0 --cli \
  node /abs/path/to/x-mcp/build/src/index.js \
  -e X_MCP_AUTH_MODE=app-only -e X_MCP_BEARER_TOKEN=AAAA -e X_MCP_LOG_LEVEL=silent \
  --method tools/list
```

**Argument order matters on older versions.** Inspector 2.1.0 and 2.4.0 exit with
`No servers found in config file` if the `-e` flags come before the launch command; 2.20.0
accepts both orders. The order above works on all of them: `node <entry>` immediately after
`--cli`, then the `-e` pairs, then `--method`.

#### 4.5.1 Re-probe at the 49-tool surface (2026-12-24, SDK v2 2.6.0, Inspector 2.20.0)

The CLI probe is repeated when the tool surface or the SDK moves. This run is the first on
SDK v2; the one before it was 2026-09-26, with 42 tools, SDK 1.30.0 and Inspector 2.1.0.
Dummy token, `read-only` policy, no call to X:

- `tools/list` → **49 tools, 49 with `outputSchema`, 49 with `annotations`**, and **24 with
  "(disabled by policy `read-only`)"** in the description: a denied tool stays listed
  (§3.3 of [04-security.md](04-security.md)).
- The `tools/list` result, serialized without whitespace, measured **77,840 bytes**, the same
  number as `npm run gate:context`. The gate measures what a client receives. (Q43 has since
  made it 75,236 bytes; the tools are the same.)
- `tools/call x_post_create` → `isError: true` with
  `{"kind":"policy","retryable":false,"fix":"operator","cell":"write:content"}` and the
  message *"…(blocked cell `write:content`). Enabling it is an operator decision made outside
  this session; see the operator guide."* **No environment variable is named.**
- `tools/call x_post_hide_reply` with an unknown argument and no `action` → a typed
  `validation` error with `fix: "agent"` that names both fields.
- `tools/call x_rate_limit_status` → success, with the same data in the text block and in
  `structuredContent`.
- `prompts/list` → the server's prompts with their arguments.

Two things changed in Inspector since 2.1.0. It now sends `--tool-arg reply_id=1` as a string
when the schema asks for one; 2.1.0 sent a number, which the server refused. And it exits with
code 5 when the tool result has `isError: true`, so a script must not read that as a crash.
Inspector 2.20.0 asks for Node 22.23.4, 24.22.1 or 26.12.1 and later; on 22.23.2 it warns and
works.

### 4.6 Zed and Continue.dev — `unverified`

Both are stdio MCP hosts and need the same three facts: `command` = `node`, `args` = the
absolute entry path, and an `env` map of `X_MCP_*` strings. Zed places this under
`context_servers` in `settings.json`; Continue.dev places it in an MCP block of the
assistant config. **Neither format was confirmed against a running client** — consult that
client's current documentation and treat §7 as the acceptance test.

## 5. Minimum supported

| Requirement | Value | Evidence |
|---|---|---|
| Node.js | **>= 22**. Declared in `package.json` `engines`; enforced at launch by `bin/x-mcp-ai.cjs` before any `node:`-prefixed import, so an old runtime gets one readable fatal line rather than a parse error. | `protocol-verified` — [`test/mcp/launcher.test.ts:26`](../test/mcp/launcher.test.ts); CI job `launcher probe (Node 12)` at [`.github/workflows/ci.yml:151`](../.github/workflows/ci.yml) |
| MCP protocol | `2025-03-26` and newer, up to `2025-11-25`. `2024-11-05` and `2024-10-07` are accepted and echoed too. A test runs the handshake and `tools/list` on all five. Revision 2026-07-28 is served next to them; the client's first message decides ([07 §28](07-corner-cases.md) MODERN-*). | `protocol-verified` — [`test/mcp/protocol.test.ts`](../test/mcp/protocol.test.ts), [`test/mcp/modern.test.ts`](../test/mcp/modern.test.ts) |
| Transport | stdio only. No HTTP, no SSE, no WebSocket. A client that can only speak a remote transport cannot use this server. | `protocol-verified` — [`src/index.ts`](../src/index.ts) uses the SDK's `serveStdio` exclusively |
| MCP SDK | `@modelcontextprotocol/server` `^2.6.0` declared, 2.6.0 installed and tested against (SDK v2 since 2026-12-24; the protocol versions above did not change). `npm run check` gates on `npm audit --omit=dev --audit-level=high`. Earlier, on SDK v1: `^1.23.0` declared (raised from `^1.12.0` by the zod 4 migration, 2026-08-29), 1.30.0 installed and tested against. Bumped from 1.29.0 on 2026-08-07 by a lockfile-only `npm audit fix` closing two **high** advisories in the SDK's own transitive tree (`fast-uri` host confusion, `ip-address` SSRF/trust-boundary) plus `js-yaml`, `hono` and `undici`. Neither high advisory is reachable from this server — both sit under the SDK's HTTP/SSE transport and JSON-Schema validator, and this server is stdio-only with hand-rolled Zod validation — but `npm run check` gates on `npm audit --omit=dev --audit-level=high` and does not grade reachability, deliberately: a "not reachable today" exception is a claim that has to be re-proved on every dependency change, and nobody re-proves it. | `package.json` |
| Platforms | CI runs the full gate — including the spawned-stdio tests — on ubuntu (Node 22 and 24), macOS (Node 22) and Windows (Node 22), and the same gate without coverage on ubuntu with Node 26. A packed-tarball smoke job checks that the shipped `files` set actually boots. | `protocol-verified` — [`.github/workflows/ci.yml:31`](../.github/workflows/ci.yml), [`:175`](../.github/workflows/ci.yml) |
| Client features required | Spawn a subprocess, pass `env`, `initialize` (not on 2026-07-28), `tools/list`, `tools/call`. Nothing else — except that `X_MCP_CONFIRM_WRITES` needs form elicitation and `X_MCP_SIGN_IN` needs URL-mode elicitation (§6). | §2 |

## 6. Client limitations worth knowing — all `spec-derived`

None of these were observed here; they are recorded because they are the failure modes most
likely to be mistaken for a server bug.

- **`PATH` is not the shell's `PATH`.** GUI clients launched from a desktop environment
  often inherit a minimal `PATH` that does not include a version-manager shim, so a bare
  `"command": "node"` can resolve to a Node 18 that trips the version guard, or to nothing
  at all. Use an absolute interpreter path if the client's log shows `spawn node ENOENT`.
- **Relative paths do not work.** There is no defined working directory for a spawned
  server. Every path in a client config must be absolute — including
  `X_MCP_PROFILES_FILE`.
- **`env` values must be strings.** `"X_MCP_CREDIT_BUDGET": 5.00` is a JSON number and some
  clients will refuse the config outright; quote it.
- **No `.env` file is read.** Nothing in this server loads one. If you want a file, spawn
  `node --env-file=.env ...` yourself.
- **Interactive OAuth cannot happen inside a client.** `authorize` opens a browser and
  binds a loopback port; run it once from a terminal before the client ever starts the
  server. See [10-operator-guide §3](10-operator-guide.md).
- **Some clients truncate or hide `instructions`.** The 944-character instruction block is
  what tells the model about presets, budgets and confirmation tokens. If a client ignores
  it, the model may attempt denied tools and get policy refusals it does not understand —
  a UX problem, not a correctness one.
- **A large `tools/list` costs context.** 49 tools with descriptions is ~77 KB of JSON (77,050 B).
  Clients that inject the whole tool list into the prompt will feel it. Use
  `X_MCP_HIDE_DENIED=1` with a narrow preset to shrink the list to the callable set.
- **Write confirmation needs form elicitation** (`X_MCP_CONFIRM_WRITES`, Q18). The server
  asks only a client whose `initialize` (2026-07-28: the request itself) declared `elicitation` with form mode (`{}` or
  `{"form":{}}`; URL mode alone cannot confirm). No client in §3 has been seen showing the
  dialog — it is `unverified` for every row. Claude Code 2.1.355 declares form and URL mode
  (§4.2.1), but the dialog itself was not seen.
  Claude Code's documentation says the interactive client supports elicitation, its
  headless modes (`claude -p`, the Agent SDK) answer cancel, and an `Elicitation` hook can
  answer automatically. A client that declares the capability but never shows the question
  times the call out after 5 minutes with nothing charged. Check with §7.2's optional step.
- **In-session sign-in needs URL-mode elicitation** (`X_MCP_SIGN_IN`, Q23). The server shows
  the link only to a client whose `initialize` (2026-07-28: the request itself) declared `{"elicitation":{"url":{}}}`; `{}` and
  `{"form":{}}` do not count. For any other client the option changes nothing: the call fails
  with the usual "run `authorize`" error. `unverified` for every client in §3;
  Claude Code 2.1.355 declares the capability (§4.2.1). The call stays
  open while the human signs in (up to 5 minutes), so a client with a shorter tool-call
  timeout ends it first; tokens are stored only if the call is still waiting. On 2026-07-28 the
  sign-in does not depend on a waiting call: it completes within its 5 minutes, and the next call
  finds the token.

## 7. Needs a human to verify

This is the handoff. Each subsection is self-contained: exact commands, exact expected
output, and the one thing that means "stop, this is broken". Work through §7.1 first — if
the protocol surface is wrong, no client result means anything.

Every step assumes a built tree:

```bash
cd /abs/path/to/x-mcp
npm run build
```

### 7.1 Confirm the protocol surface (no client needed) — 2 minutes

```bash
npm run build
node --test "build/test/mcp/**/*.test.js"
```

**Expected:** `# fail 0`. The pass count grows as tools are added (154 on
2026-12-22) — the count is not the assertion, the zero is. A failure here is a server
regression: stop and fix it before touching any client.

Then confirm the tool count that the matrix quotes (argument order as in §4.5):

```bash
npx @modelcontextprotocol/inspector --cli \
  node "$PWD/build/src/index.js" \
  -e X_MCP_AUTH_MODE=app-only -e X_MCP_BEARER_TOKEN=AAAA -e X_MCP_LOG_LEVEL=silent \
  --method tools/list 2>/dev/null | node -e '
let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{const t=JSON.parse(s).tools;
console.log("tools",t.length,
"| outputSchema",t.filter(x=>x.outputSchema).length,
"| annotations",t.filter(x=>x.annotations).length);});'
```

**Expected output, exactly:** `tools 49 | outputSchema 49 | annotations 49`.

The `2>/dev/null` is required — npm deprecation warnings otherwise mix into the JSON.

### 7.2 Promote each GUI client from `unverified` — 10 minutes each

Run this identically for **Claude Desktop, Claude Code, VS Code, Cursor, Zed,
Continue.dev, Inspector GUI**. (For Claude Code, §4.2.1 already covers steps 2, 4, 6
and 7 headlessly; steps 3, 5 and 8 remain for the interactive client.) Do not skip
step 2; a client that starts the server but
silently drops `env` will still list tools, and the failure only shows up as a confusing
auth error much later.

1. **Configure** using the matching snippet from §4. Use `X_MCP_POLICY=read-only` and
   `X_MCP_CREDIT_BUDGET=1.00`, `X_MCP_BUDGET_MODE=hard` — the cheapest possible blast
   radius. Restart the client fully; most read MCP config only at startup.
2. **Prove `env` arrived.** Ask the model to call `x_auth_status`. Expected: a result whose
   `structuredContent` reports the configured auth mode (`app-only` or `oauth2`) and the
   active policy preset `read-only`. If it reports a *different* mode — without `env` the
   server starts on its defaults (`oauth2`, `read-only`, no credentials) — the client is not
   passing `env`; record
   **env passing: no** and stop for that client.
3. **Prove `tools/list`.** Open the client's tool/MCP panel and count the tools it shows.
   Expected: **49** (with `X_MCP_HIDE_DENIED` unset). Fewer means the client paginates,
   caps, or filters the list — record the number in the Notes column; it is a real
   compatibility limit worth documenting.
4. **Prove `tools/call`.** Ask for `x_rate_limit_status`. Expected: a successful result. No
   network call is required for this tool, so it works even without live credentials.
5. **Prove `structuredContent`.** In the client's raw/log view for that same call, confirm
   the response object has **both** a `content` text block and a `structuredContent` field
   carrying the same JSON. Record **yes** only if you saw `structuredContent` — many
   clients render only the text block, which is not evidence either way about whether they
   parsed the structured field.
6. **Prove policy refusal.** Ask for `x_post_create` with any text. Expected: an **error
   result** (`isError: true`) whose text explains that the tool is denied by the
   `read-only` preset. Expected: **no post is created**. If a post appears, stop
   everything — that is a policy-enforcement bug, not a compatibility finding.
7. **Prove `instructions`.** Ask the model, in a fresh session, "what policy preset is this
   X server running and what does it let you do?" A client that surfaced the instructions
   answers from them without calling a tool. If it must call `x_auth_status` to answer,
   record **Instructions: no**.
8. **Prove cancellation** (optional, needs live credentials). Start a long call —
   `x_search_recent` with a broad query and a large `max_results` — and press the client's
   stop/interrupt control. Expected: the call rejects promptly (well under a second in the
   in-repo probe, versus a 60 s upstream delay) and **the session remains usable** — the
   next `tools/list` still returns 49. A client that has no stop control is **exp**, not
   **no**.
   **Optional — confirm a write (Q18).** Restart with `X_MCP_POLICY=publish`,
   `X_MCP_POLICY_ALLOW=write:dm`, `X_MCP_CONFIRM_WRITES=write:dm` under OAuth 2.0 user
   context and ask for `x_dm_send` to your own account with `dry_run: true` first (expected:
   a preview, no dialog), then without it. Expected: a dialog naming `x_dm_send`, the cost
   and the text; **decline** gives an error result with `"confirmation":"declined"` and no
   DM is sent. A client that refuses with `"confirmation":"unavailable"` does not support
   form elicitation — record that in Notes.
   **Optional — sign in from the client (Q23).** Set `X_MCP_SIGN_IN=1` and point
   `X_MCP_TOKEN_FILE` at a path that does not exist, then ask for `x_timeline_home` with
   a small `max_results` (a billed read). Expected: the client shows an `https://x.com/i/oauth2/authorize` link; after the approval the browser
   shows the success page and the same call returns posts. The "run `authorize`" error
   instead means the client does not declare URL-mode elicitation — record that in Notes.
9. **Record the result** by editing the matrix row: change `unverified` to
   `protocol-verified` only if you add a test, otherwise `probe-verified`, and put the
   client version and OS in Notes. A row that says `probe-verified` without a version is
   not much better than `unverified`.

### 7.3 Confirm the Node floor — 1 minute

With any Node older than 22 available (nvm, Docker, whatever):

```bash
node18 /abs/path/to/x-mcp/bin/x-mcp-ai.cjs ; echo "exit=$?"
```

**Expected:** exactly one line on stderr matching
`x-mcp-ai: fatal: Node 18.x.x is not supported - Node >= 22 is required`, nothing on
stdout, and `exit=1`. CI already asserts this on Node 12
([`.github/workflows/ci.yml:151`](../.github/workflows/ci.yml)); this step exists so you can
recognise the message when a client's bundled Node is old.

### 7.4 Caveat for anyone scripting a raw stdio check

Do **not** verify by piping frames into the server and closing stdin immediately:

```bash
# DO NOT do this — the response is truncated
printf '%s\n' "$INIT" "$INITIALIZED" "$LIST" | node build/src/index.js
```

Closing stdin fires the EOF shutdown path while the ~74 KB `tools/list` response is still
buffered, and the process exits before the pipe drains. Measured across three consecutive
runs: **66,589 of 75,496 bytes** arrived, every time, with the second frame cut mid-JSON.
Real clients keep stdin open for the life of the session, so this never affects them — but
a batch smoke test written this way reports corrupt JSON and sends you hunting for a
serialisation bug that does not exist. Read the response frame **first**, then close stdin
or send `SIGTERM`. The Inspector CLI recipe in §7.1 does the right thing already.
