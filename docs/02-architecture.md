# 02 — Architecture

## 1. Goals & non-goals

**Goals**

1. Give LLM agents a *safe, legible* bridge to the X API v2 — typed tools, curated
   outputs, deterministic errors — not a 1:1 REST mirror.
2. Make writes impossible to trigger accidentally: everything mutating is gated by the
   two-axis policy model ([04-security.md](04-security.md) §3).
3. Survive the platform's pay-per-use economics: respect rate limits, price every call
   from a static cost table, and keep spend inside an operator-set **session credit
   budget** (sparse field selection, capped pagination — §7).
4. Stay operable by one person: exactly two runtime dependencies (the MCP SDK + zod —
   see §2), single-file config, no daemon, no database.

**Non-goals**: streaming ingestion (filtered stream is Phase 4 at earliest, see
[06-roadmap.md](06-roadmap.md)), multi-user OAuth flows, any storage of fetched
content.

## 2. Stack

Identical to the servicenow-mcp-ai family conventions:

- TypeScript **strict**, ESM (`"type": "module"`), Node ≥ 22 (raised from the family's
  Node 20 floor — `engines` is `>=22`).
- **Runtime dependencies — exactly two, and this is the authoritative statement for the
  whole corpus:** `@modelcontextprotocol/server` (^2.x, stdio transport) and `zod` (config
  validation + tool input schemas). Nothing else is declared at runtime; the SDK itself
  brings `@modelcontextprotocol/core` and `@opentelemetry/api`. The matching
  `@modelcontextprotocol/client` is a **dev** dependency (tests, context gate). **`undici` is *not* a
  runtime dependency** — Node ≥ 20 bundles it (the server uses the platform HTTP client),
  so `undici` is a **dev** dependency only, pinned for `MockAgent` in tests. Local `.env`
  files are loaded with Node's built-in **`--env-file`** flag (Node ≥ 20.6); **`dotenv`
  is not used.** This single statement supersedes any earlier "SDK + undici" or "~2 deps
  (SDK, dotenv)" phrasing elsewhere in the corpus — the dep budget is two runtime
  packages by design ([09 §7](09-parallel-execution-plan.md)).
- **stdio transport** (v1); Streamable HTTP is a possible Phase 4 addition, never a v1
  requirement.
- Build: bare `tsc` to `build/`, executable bit on `build/index.js`, CJS launcher in
  `bin/x-mcp-ai.cjs` for `npx` compatibility; the `authorize` / `doctor` subcommands
  (`cli/`, §3) compile into `build/` and ship with the package.
- Tests: `node --test` + `undici` `MockAgent`, coverage via `c8` with gates.
- Lint/format: eslint flat config + prettier, `npm run verify` / `npm run check`
  pipelines mirroring servicenow-mcp-ai.

## 3. Module layout (ports & adapters)

```
src/
  index.ts            # composition root: read process.env + profiles file → parseConfig
                      #   → wire adapters → start stdio server (does the I/O core cannot)
  core/               # pure domain logic, no I/O, no SDK imports
    config.ts         #   parseConfig(env, profilesJson?) → validated Config (zod); pure
    policy.ts         #   two-axis policy model: classify(tool) × resolve(env) → allow/deny
    budget.ts         #   session credit-budget counter: atomic check-and-reserve (§7)
    errors.ts         #   typed error taxonomy types (auth, forbidden, billing, budget, ...)
    ports.ts          #   injection seams: Clock, Sleep, Random, TokenStore, dispatcher
    tooldef.ts        #   the ToolDef shape (registry-as-data: name, class, availability,
                      #   scopes, endpointClass, annotations, input schema, handler)
    registry.ts       #   registry-as-data + the single pipeline wrapper (§6 choke point)
    render.ts         #   API JSON → compact LLM-facing shapes (post, user, dm, list)
    render-shapes.ts  #   the compact shape types (frozen contract)
    sanitize.ts       #   untrusted-content pipeline: zero-width/bidi strip, length caps
    resolve.ts        #   id / @handle / status-URL resolution + per-process cache
    guards/           #   local write checks: guard.ts (contract, runner), index.ts (the list) (Q64),
                      #   pause.ts (kill switch, Q68),
                      #   dmallow.ts (X_MCP_DM_ALLOW, Q66),
                      #   urlposts.ts (X_MCP_URL_POSTS, Q65),
                      #   secrets.ts (X_MCP_BLOCK_PATTERNS, Q67)
    accountpin.ts     #   X_MCP_EXPECT_USER: compares the recorded account before a call (Q61)
    paginate.ts       #   pagination contract helper (opaque token round-trip, clamping)
    timebounds.ts     #   start_time/end_time normalization shared by the time-bounded reads
    egress.ts         #   credential-egress allowlist, independent of X_MCP_BASE_URL (04 T10)
    log.ts            #   single-line JSON stderr notice formatting (CFG-5)
    ledger.ts         #   persisted daily/monthly spend caps over a LedgerStore seam (Q15)
    audit.ts          #   write-audit event shape and id extraction (Q16)
    writerate.ts      #   persisted write-rate guard over a WriteCountStore seam (Q19)
    confirm.ts        #   human confirmation of writes: message, refusals (Q18)
    clienthints.ts    #   Claude Code `_meta` hints on tools/list entries (Q76)
    packages.ts       #   standard and opt-in tool packages, `X_MCP_PACKAGES` (ADR 0005, Q84)
    signin.ts         #   in-session sign-in gate: single-flight, refusals (Q23)
    inputneeded.ts    #   signal that ends a call with a question (MCP 2026-07-28, Q44)
  api/                # the X API adapter (the only module that talks HTTP)
    http.ts           #   undici client, host-scoped auth injection, retry/backoff policy
    ratelimit.ts      #   per-endpoint-class limit tracking from response headers
    errors.ts         #   (status, headers, body) → typed XError mapping + remediation text
    jsonltail.ts      #   append-only JSONL mechanics (0600, O_APPEND, fold reset on rotate/delete)
    spendledger.ts    #   file LedgerStore for the Q15 spend ledger (on jsonltail)
    writecounter.ts   #   file WriteCountStore for the Q19 write counter (on jsonltail)
    auditlog.ts       #   append-only JSONL write-audit sink (Q16)
    pauseflag.ts      #   the kill switch's flag file: read per write, written by `pause` (Q68)
    oauth2/           #   OAuth 2.0 token manager — the refresh state machine (§4A)
      machine.ts      #     in-memory single-flight refresh state machine
      filestore.ts    #     file TokenStore: 0600, atomic tmp+rename, O_EXCL|O_NOFOLLOW locks
      index.ts        #     integration: reload-under-lock, adopt-on-disk-pair, persist-before-use
      keychain.ts     #     OS-keychain TokenStore backend (X_MCP_TOKEN_KEYCHAIN; Phase 3)
      store.ts        #     token-store backend selector shared by serve and authorize
      signin.ts       #     loopback sign-in core shared by authorize and X_MCP_SIGN_IN (Q23)
    (no oauth1.ts)    #   OAuth 1.0a: NO-GO, never built — docs/decisions/0001-oauth1-go-no-go.md
                      #   (T-307); its mode + credential vars removed from config by T-309
    endpoints/        #   thin typed wrappers: posts.ts, users.ts, dm.ts, lists.ts, ...
  demo/               # demo mode, X_MCP_DEMO=1 (Q73); imports no network, disk or token code
    data.ts           #   the invented users, posts, lists, DMs, news and counts
    transport.ts      #   EndpointInvoker that answers from data.ts instead of api/http
    stores.ts         #   in-memory stand-ins for the spend ledger and the write counter
    registry.ts       #   wrapper that marks every result, refusal and question
  cli/                # bin subcommands, compiled into build/ so they ship
    dispatch.ts       #   argv → subcommand router
    authorize.ts      #   PKCE authorize: CSRF state, one-shot 127.0.0.1 listener, --manual
    doctor.ts         #   env/paths/perms validation, resolved auth+policy print, exit 0/1
    revoke.ts         #   under the refresh lock: revoke the stored tokens at X (POST /2/oauth2/revoke),
                      #   delete locally (Q17)
    spend.ts          #   read-only ledger + audit totals, no X call, --json (Q17)
    call.ts           #   one tools/call to the composed server over an in-process transport;
                      #   exit code by error class (Q72)
    pause.ts          #   `pause` / `resume`: write and remove the pause flag, no X call (Q68)
  mcp/                # MCP adapter
    compose.ts        #   serve-path wiring: ports, gates, tools, registry from a Config
    server.ts         #   McpServer wiring, capability negotiation, tool registration
    rounds.ts         #   open questions and sealed requestState on MCP 2026-07-28 (Q44)
    schema.ts         #   zod → JSON-schema input definitions shared by tools
    structured.ts     #   outputSchema + structuredContent parity (Phase 3, WP-3.8)
    gates.ts          #   production policy/budget/rate-limit gates onto the registry seams
    session.ts        #   config-derived auth session snapshot for the auth tools
    progress.ts       #   media progress events → notifications/progress
    prompts.ts        #   prompts/list + prompts/get workflow templates, policy-filtered (Phase 4)
    resources.ts      #   resources/list + resources/read: local state and the price table, policy-filtered (Q74)
    skills.ts         #   the shipped plugin/skills/ over the MCP skills extension, policy-filtered (Q75)
  tools/              # one file per tool package; each exports ToolDef[]
    auth.ts  usage.ts  posts.ts  search.ts  archive.ts  timelines.ts  engagement.ts
    users.ts  graph.ts  lists.ts  media.ts  dm.ts
    params.ts  availability.ts  self-serve.ts   # shared helpers, not packages
```

Dependency rule: `tools → core + api/endpoints`, `api → core`, `mcp → tools + core`,
`cli → core + api`. `core` imports nothing from the other layers and performs **no I/O**
— `parseConfig` takes an injected `env` object plus optional parsed profiles JSON (the
composition root reads `process.env` and the profiles file), so `core` is exhaustively
unit-testable without mocks (ARCH-F8).

These module boundaries double as the exclusive-ownership boundaries for parallel
development — see [09-parallel-execution-plan.md](09-parallel-execution-plan.md) §2.
The file list above is kept in sync with that ownership map (the `ports.ts`,
`tooldef.ts`, `registry.ts`, `render-shapes.ts`, `sanitize.ts`, `resolve.ts`,
`paginate.ts` files, the `api/errors.ts` mapper, and the `oauth2/` and `cli/`
directories).

## 4. Configuration & profiles

All config is passed via **environment variables** (12-factor). `core/config` exposes a
pure `parseConfig(env, profilesJson?)` that validates with zod and returns a typed
`Config`; the composition root (`index.ts` and the `cli/` subcommands) reads
`process.env` and, if used, the profiles file, then calls it (ARCH-F8). On any fatal
config error the server prints one `x-mcp-ai: fatal: <reason>` line to stderr and exits
non-zero (CFG-5) — it never starts on invalid config.

This table is the **canonical, single source of truth** for the env-var surface (a
frozen Wave-0 contract, [09 §3](09-parallel-execution-plan.md)). Any other doc that
lists an `X_MCP_*` variable defers to this one.

| Variable | Default | Meaning |
|---|---|---|
| `X_MCP_AUTH_MODE` | `oauth2` | `oauth2` \| `app-only` |
| `X_MCP_CLIENT_ID` | — | OAuth 2.0 app client id (public-client PKCE needs only this) |
| `X_MCP_CLIENT_SECRET` | — | OAuth 2.0 client secret — confidential clients only |
| `X_MCP_TOKEN_FILE` | resolved (see below) | Path to the rotating OAuth 2.0 token store (written by `x-mcp-ai authorize`) |
| `X_MCP_TOKEN_KEYCHAIN` | `0` | `1` → store tokens in the OS keychain instead of a file (Phase 3); mutually exclusive with an explicit `X_MCP_TOKEN_FILE` |
| `X_MCP_BEARER_TOKEN` | — | App-only bearer token |
| `X_MCP_POLICY` | `read-only` | Preset: `read-only` \| `engage` \| `publish` \| `manage` \| `full` ([04 §3](04-security.md)) |
| `X_MCP_POLICY_ALLOW` / `X_MCP_POLICY_DENY` | — | Comma-separated `op:domain` cell overrides on top of the preset; **deny always wins** (POL-2) |
| `X_MCP_HIDE_DENIED` | `0` | `1` → drop policy-denied tools from registration entirely; default keeps them registered + annotated (POL-7) |
| `X_MCP_CREDIT_BUDGET` | — (no cap) | Session credit budget in **USD** (decimal), operator-set and model-immutable (§7, COST-1) |
| `X_MCP_BUDGET_MODE` | `warn` | `warn` (past-cap results carry `budget_warning`) \| `hard` (reads **and** writes fail with the typed `budget` error); applies to the session cap and to the persisted daily/monthly caps alike |
| `X_MCP_DAILY_BUDGET` | — (no cap) | Persisted spend cap per **UTC day**, USD; operator-set and model-immutable. Setting it turns the spend ledger on (§7, [07 §21](07-corner-cases.md) LEDGER-*) |
| `X_MCP_MONTHLY_BUDGET` | — (no cap) | Persisted spend cap per **UTC month**, USD; turns the spend ledger on. A daily cap above it is accepted with a warning (LEDGER-10) |
| `X_MCP_MAX_CALL_COST` | — (no ceiling) | Per-call cost ceiling, USD: a call whose worst-case estimate is above it fails with the typed `budget` error, reads **and** writes, in both budget modes; operator-set and model-immutable (§7, COST-10…13) |
| `X_MCP_SPEND_LEDGER_FILE` | resolved (`<config dir>/x-mcp/spend-ledger.jsonl`) | Path of the append-only spend ledger; setting it alone turns the ledger on, uncapped. Give each profile/account its own file to keep their totals apart |
| `X_MCP_AUDIT_FILE` | — (off) | Opt-in append-only JSONL write audit: one line per write-tool call (`ok`/`refused`/`failed`/`dry_run`, cost, ids only — never text). No default path ([07 §22](07-corner-cases.md) AUDIT-*) |
| `X_MCP_WRITE_LIMITS` | — (off) | Caps on write calls per UTC hour (`/h`) and UTC day (`/d`), `total` or per write cell, e.g. `total=20/h,write:dm=5/d`; a malformed value is fatal ([07 §23](07-corner-cases.md) WRATE-*) |
| `X_MCP_WRITE_COUNTER_FILE` | resolved (`<config dir>/x-mcp/write-counter.jsonl`) | Path of the append-only write counter; setting it alone counts write calls without a cap |
| `X_MCP_CONFIRM_WRITES` | — (off) | `all` or comma-separated write cells whose real calls the human confirms over MCP elicitation (form mode) before the charge and the first request; `after-read`, alone or in the list, covers every write cell once a read has returned content from X; a read or unknown cell, or `all` with anything else, is fatal ([07 §24](07-corner-cases.md) CONFIRM-*) |
| `X_MCP_CONFIRM_FALLBACK` | `refuse` | What a covered call does when the client did not declare form elicitation: `refuse` (typed `policy` refusal, fail closed) \| `proceed` (unconfirmed, one stderr warning per process); ignored with a warning when `X_MCP_CONFIRM_WRITES` is unset |
| `X_MCP_REQUIRE_APPROVAL` | — (off) | `all` or comma-separated write cells whose listed, allowed tools carry `_meta["anthropic/requiresUserInteraction"]: true` in `tools/list` (`src/core/clienthints.ts`): Claude Code then prompts on every call, in every permission mode. A hint only; other clients ignore it and the server enforces nothing with it. A read cell, an unknown cell or `all` mixed with cells is fatal ([07 §42](07-corner-cases.md) HINT-*) |
| `X_MCP_DM_ALLOW` | — (off) | Who may get a DM: comma-separated numeric account ids, `@handles`, 1:1 conversation ids (`42-77`) and `group:<conversation id>`, at most 1000; a malformed value is fatal. A recipient the list does not cover in the form the call uses is a typed `policy` refusal before any request or charge; nothing is looked up ([07 §35](07-corner-cases.md) DMALLOW-*) |
| `X_MCP_URL_POSTS` | `allow` | `refuse`: a post, a thread or an Article draft whose text carries a URL (COST-4 detection) is a typed `policy` refusal before anything is counted, asked or charged; DMs are not covered; any other value is fatal ([07 §38](07-corner-cases.md) URLP-*) |
| `X_MCP_DEMO` | `0` | `1` = demo mode: canned data from `src/demo/`, no X transport, no token store, no ledger or audit file; every result is marked `[demo]`. Startup-only; printed at every log level and by `doctor` ([07 §39](07-corner-cases.md) DEMO-*) |
| `X_MCP_SIGN_IN` | `0` (off) | `1`: a call that needs the user token while none is stored shows X's authorization link over MCP elicitation (URL mode) and waits, before the write confirmation and the charge; ignored with a warning outside `oauth2` mode ([07 §27](07-corner-cases.md) SIGNIN-*) |
| `X_MCP_EXPECT_USER` | — (off) | The one account this server may act as: a numeric account id or an `@handle`; anything else, or `app-only` mode, is refused at startup. A stored token of another account, or with none recorded, is a typed `auth` refusal before any request or charge; `X_MCP_SIGN_IN` is ignored with a warning ([07 §32](07-corner-cases.md) PIN-*) |
| `X_MCP_BLOCK_PATTERNS` | — (off) | Outgoing secret scan: comma-separated entries, `@builtin` for the built-in set, anything else a plain case-insensitive substring (`\,` `\\` `\@` escape; 2–200 characters, at most 50 entries). A malformed value is fatal and the message names the entry's number, never its text ([07 §36](07-corner-cases.md) SCAN-*) |
| `X_MCP_PACKAGES` | — (standard packages only) | Opt-in tool packages to register next to the twelve standard ones (`src/core/packages.ts`, ADR 0005): `all`, or comma-separated opt-in package names. It only adds; a standard package name, an unknown name, an empty list or `all` mixed with names is fatal. A tool of an opt-in package that is off is neither listed nor callable; its call is a typed `policy` refusal that names the package and gives no unlock hint. Opt-in packages: `communities`, `dm-extras`, `lists-extras` ([07 §43](07-corner-cases.md) PKG-*, §44 COMM-*, §45 DMX-*, §46 LFOL-*) |
| `X_MCP_AVAILABILITY` | conservative (none) | Which account-gated surface is reachable; gates only `pilot`/`premium-user`/`enterprise` tool registration (archive & `user_search` are `app+user`, budget-guarded), surfaced in `auth_status`. Value vocabulary is defined by [01](01-api-landscape.md) (WP-0.10) |
| `X_MCP_MEDIA_DIR` | — (default-deny) | **Required** for `media_upload`; every upload must `realpath` inside it (SEC-T9/MEDIA-5) |
| `X_MCP_PROFILES_FILE` | — | JSON file defining multiple named accounts (work/personal/bot) |
| `X_MCP_PROFILE` | — | Selects the active profile; **required** when `X_MCP_PROFILES_FILE` is set |
| `X_MCP_BASE_URL` | `https://api.x.com` | API base override; env-only, must be `https://`; a non-`*.x.com` host also requires `X_MCP_ALLOW_INSECURE_BASE_URL=1` (CFG-7) |
| `X_MCP_ALLOW_INSECURE_BASE_URL` | `0` | Dev flag enabling a non-`*.x.com` `X_MCP_BASE_URL` |
| `X_MCP_ALLOW_PROXY` | `0` | Marks a proxy as trusted: silences the startup warning when Node env proxying (`NODE_USE_ENV_PROXY=1` / `--use-env-proxy`) is on and a proxy var is set (CFG-7, AUTH-14) |
| `X_MCP_TIMEOUT_MS` | `30000` | Per-**HTTP-request** timeout (not per tool call — one tool may make several requests) |
| `X_MCP_LOG_LEVEL` | `info` | `silent` \| `error` \| `info` \| `debug` (§9) |

**Removed / never add** (folded away by the review pass): `X_MCP_READ_BUDGET` and
`X_MCP_READ_BUDGET_MODE` (the monthly read-budget model) are **gone** — replaced by
`X_MCP_CREDIT_BUDGET` + `X_MCP_BUDGET_MODE` above. There is **no** `ignore_budget`
per-call tool parameter: a model-set override would defeat the budget it exists to
enforce (ARCH-F3). The budget lives in operator space only.

**Validation rules** (all at startup):
- **Empty string = unset** for optional vars, and the same error as *missing* for
  required ones — never a valid value (CFG-4).
- **Unknown `X_MCP_*`** variables produce a startup **warning**, not a refusal — typo
  detection (`X_MCP_POLCY=full` must not silently run the default policy) (CFG-8).
- Invalid policy cells / preset names refuse startup and list the valid cells (POL-6).

**Path handling:**
- **`~` expansion:** a **leading** `~/` (or a bare `~`) in any path-valued var
  (`X_MCP_TOKEN_FILE`, `X_MCP_PROFILES_FILE`, `X_MCP_MEDIA_DIR`,
  `X_MCP_SPEND_LEDGER_FILE`, `X_MCP_AUDIT_FILE`, `X_MCP_WRITE_COUNTER_FILE`) expands to
  `os.homedir()`; a mid-string `~` is left untouched (CFG-1). MCP clients pass env
  values verbatim and Node never expands `~` itself, so the server must.
- **Token-file default** (OAuth2 mode, `X_MCP_TOKEN_FILE` unset):
  `$XDG_CONFIG_HOME/x-mcp/tokens.json`, falling back to `~/.config/x-mcp/tokens.json`
  on macOS/Linux and `%APPDATA%\x-mcp\tokens.json` on Windows (CFG-2). No hardcoded `/`
  joins — backslash paths and drive letters work (PLAT-3).
- The config directory is **`x-mcp`** on every platform — the npm package name
  `x-mcp-ai` deliberately does **not** leak into filesystem paths (CFG-2).

**Profiles-file vs direct-credentials conflict (CFG-3):** if `X_MCP_PROFILES_FILE` is
set, `X_MCP_PROFILE` is **required**, and any *direct* credential var present alongside
it — `X_MCP_BEARER_TOKEN`, `X_MCP_CLIENT_ID`, `X_MCP_CLIENT_SECRET` — is a
**startup error naming both sources**. No silent precedence: ambiguity fails loud (this
is how a wrong-account write is prevented). The profiles file is a secret (POSIX `0600`,
warn on wider perms; its policy cells are re-validated at load — CFG-6/SEC-T16).

**Profile vs environment precedence (CFG-3/CFG-6).** Credentials are the only *fatal*
overlap; the remaining profile keys resolve by a single rule — **the environment wins,
and says so**:

| Profile key | Colliding env var | Resolution |
| --- | --- | --- |
| any credential | `X_MCP_CLIENT_ID` / `X_MCP_CLIENT_SECRET` / `X_MCP_BEARER_TOKEN` | **startup error** naming both sources — triggered by the direct var existing at all, not by a per-key clash (above) |
| `auth_mode` | `X_MCP_AUTH_MODE` (different value) | **startup error** — "set one, not both"; an identical value is accepted |
| `token_file` | `X_MCP_TOKEN_FILE` | env wins, warning names the profile |
| `token_file` | `X_MCP_TOKEN_KEYCHAIN=1` | **startup error** — mutually exclusive stores |
| `policy` (preset) | `X_MCP_POLICY` | env wins, warning names the profile |
| `policy` (cell list) | `X_MCP_POLICY_ALLOW` | env wins, warning names the profile |
| — | `X_MCP_POLICY_DENY` | untouched by profiles; **deny always wins** (POL-2) |
| unknown key | — | warning, like an unknown `X_MCP_*` var (CFG-8); never refuses |

The asymmetry is deliberate. A credential collision cannot be resolved by precedence
because the wrong choice writes to the wrong account, so it fails closed. Every other
collision is recoverable and only needs to be *visible*, so it resolves to the more
explicit source — the one typed into the host config — and emits a warning naming the
profile it overrode. A profile can never *widen* what the environment denied.

Empty and whitespace-only values inside the file mean *unset*, exactly as in the
environment (CFG-4). Only the **selected** entry is validated in depth: an unrelated
profile's typo must not stop this process from starting. Two consumers protect the
file's contents beyond `parseConfig` — the composition root warns at startup when the
file is group/other-readable (the same rule as the token file, a warning rather than a
refusal because the operator authored this file and the server did not), and `doctor`
masks profile-sourced secrets in its output just as it masks env-sourced ones (T-205).

**Profiles** mirror servicenow-mcp-ai's multi-instance model: a profiles file maps
`name → {auth mode, credentials or token file, policy}`. Exactly one profile is active
per server process (selected by `X_MCP_PROFILE`); running two accounts concurrently
means two MCP server entries. A `profile_current` block inside `auth_status` output
makes the active identity unmistakable to the agent — critical before any write.

## 4A. OAuth 2.0 refresh state machine

Refresh-token rotation is the highest-risk mechanic in the project: X invalidates the
old refresh token when a new one is issued, so **two refreshes with the same token can
lock the account** (the top asset in the threat model, [04 §1](04-security.md)).
BLOCKER 2 of the reviews (ARCH-F1, SEC-F1) is that the original "advisory lockfile"
design serialized the *critical section* but did nothing about a **stale in-memory
refresh token** — a waiter that acquired the lock would then refresh with the token it
had read *before* waiting, double-spending a rotation a peer already performed. This
section specifies the full algorithm as text now; the code lands in Phase 2
(`api/oauth2/`, [08 WP-2.1](08-implementation-roadmap.md), tasks T-201/T-202/T-203).
The `TokenStore` port lives in `core/ports.ts`.

**Invariants**
1. **Single-flight (in-process):** N concurrent callers share **one** refresh promise;
   never N refreshes (AUTH-2, CONC-1).
2. **Reload-under-lock / adopt-on-disk-pair:** after taking the cross-process lock the
   token file is **re-read**; if the on-disk pair differs from the in-memory one, the
   on-disk pair is **adopted** and the refresh is skipped (AUTH-3, SEC-F1). This is the
   rule that prevents burning a peer's rotation.
3. **Reload-on-401:** any 401 reloads the file under the lock **before** deciding to
   refresh — a peer on the same `X_MCP_TOKEN_FILE` may have already rotated (AUTH-4).
4. **Persist-before-use:** a refreshed pair is written to disk (atomic `tmp`+`rename`,
   `0600`) **before** the new access token is used on any request (AUTH-1). A crash
   between the token response and the persist must never leave a used-but-unsaved
   rotation.
5. **Fail-closed, never break-and-refresh:** on any ambiguity the server emits a typed
   `auth` error with the recovery instruction `npx x-mcp-ai authorize`; it never retries
   into a second refresh of the same token (AUTH-5/AUTH-8).

**States** (per-process token manager)

| State | Meaning / exit |
|---|---|
| `VALID` | Access token has > 5 min of life → used directly. |
| `UNKNOWN_LIFETIME` | `expires_in`/`obtained_at` missing → eager refresh disabled; rely on the reactive-401 path (AUTH-11). |
| `EAGER` | ≤ 5 min of life left (via the injected `Clock`) → enter `REFRESH` before the request (AUTH-7). |
| `REACTIVE` | A token-bearing request returned 401 → enter `REFRESH` (at most once per triggering request). |
| `REFRESH` | Single-flight critical section: acquire lock → reload → maybe refresh. Concurrent callers **await the shared promise** instead of entering. |
| `ADOPTED` | Under lock the on-disk pair differed → adopt it, skip the HTTP refresh → `VALID` (AUTH-3). |
| `PERSISTING` | Refresh succeeded → write the new pair atomically before use (AUTH-1) → `VALID`. |
| `FAILED_CLOSED` | Refresh rejected, or stale-lock ambiguity → terminal typed `auth` error (AUTH-5/8) until the store holds a different pair (AUTH-18). |

```mermaid
stateDiagram-v2
  [*] --> VALID
  VALID --> EAGER: <=5min left (Clock)
  VALID --> REACTIVE: request -> 401
  VALID --> UNKNOWN_LIFETIME: no expires_in/obtained_at
  UNKNOWN_LIFETIME --> REACTIVE: request -> 401
  EAGER --> REFRESH
  REACTIVE --> REFRESH
  REFRESH --> ADOPTED: on-disk pair differs (reload-under-lock)
  REFRESH --> PERSISTING: refresh HTTP 200
  REFRESH --> FAILED_CLOSED: invalid_grant / stale-lock ambiguity
  ADOPTED --> VALID
  PERSISTING --> VALID: retry triggering request once
  FAILED_CLOSED --> VALID: store holds a re-authorized pair
  FAILED_CLOSED --> [*]
```

**`REFRESH` critical section (the single-flight body)**
1. If a refresh promise already exists in this process, **await it**, then re-read the
   in-memory pair and use it — do not start a second refresh (AUTH-2).
2. **Acquire the cross-process lock:** create `<token-file>.lock` with
   `O_CREAT|O_EXCL|O_NOFOLLOW`, mode `0600`, in the **token file's directory** (same
   filesystem, so the later `rename` is atomic). Lock content is `{pid, timestamp}`
   (AUTH-5, SEC-T13).
3. **Reload under the lock** (AUTH-3/4): re-read the token file.
   - On-disk pair **differs** from in-memory → **adopt** it, release the lock, **skip
     the refresh** (`ADOPTED` → `VALID`).
   - On-disk pair **matches** → proceed to refresh.
4. **Refresh HTTP call:** POST the current refresh token to the token endpoint with a
   timeout **strictly below** the 30 s staleness threshold (e.g. 25 s) so a hung refresh
   can never outlive its own lock's staleness window (AUTH-5).
   - Rejected (400 / 401, or another 4xx with an OAuth `error`) → release lock,
     `FAILED_CLOSED` (AUTH-8). No retry loop.
   - Not judged (5xx, 408, 429, or a 4xx without an OAuth `error`) → release lock, keep the
     tokens, throw a retryable error (AUTH-8).
   - `200` → **non-rotating tolerance** (AUTH-6): if the response carries a new
     `refresh_token`, use it; if it omits one, **retain** the old one; if it repeats the
     same value, persist without error. Rotation is observed behavior, never assumed.
5. **Persist-before-use** (AUTH-1): write `{access_token, refresh_token, scopes,
   obtained_at, expires_in}` to a tmp file (`O_CREAT|O_EXCL|O_NOFOLLOW`, `0600`) and
   `rename` over the token file (win32 rename-over-open-file retried briefly, then
   surfaced as `auth` — PLAT-1) **before** the new access token is used on any request.
   An unknown lifetime is written as `expires_in: null` and loads back as unknown — never
   as a corrupt file and never as an assumed default (AUTH-11).
6. **Release the lock**, update the in-memory pair, resolve the shared promise. The
   triggering 401 request is retried **exactly once**; a second 401 after a completed
   refresh is terminal (`FAILED_CLOSED`, AUTH-8).

**Stale-lock protocol (fail-closed).** The lock carries PID + timestamp; the staleness
threshold is 30 s and the refresh HTTP timeout is strictly under it (step 4). If the
lock exists and is **not** provably stale (age < 30 s, or the holder PID is alive), a
caller waits briefly and then **fails closed** rather than breaking the lock — a live
holder that is merely slow (laptop sleep, network stall mid-refresh) must never have its
lock broken into a second refresh (AUTH-5, PLAT-4). Only a provably dead **and** expired
lock may be reclaimed, and only under the `O_EXCL` mutex `<token file>.lock.reclaim`, where
it is re-read first: a process that judged the old lock stale must not delete the new lock a
faster peer has already taken. Symlink-safe creation (`O_NOFOLLOW`) plus a refusal to operate on
a group/other-writable token directory close the TOCTOU/symlink vector (SEC-T13).

**Clock & sleep-resume.** The 5-min eager boundary is computed from the injected `Clock`
at the point of use; there are **no long-lived timers**, so after a laptop resume the
lifetime is recomputed on next use and a stale timer can never fire late (PLAT-4). A
skewed clock may trigger an early refresh, but the single-flight + reload-under-lock
guards make a *double* refresh impossible (AUTH-7).

**The two canonical tests** (named here, green at
[08 exit gate 2](08-implementation-roadmap.md); built by T-203, cross-process variants by
T-206):
- **`one-refresh-for-N-concurrent-401s`** — N concurrent in-process requests each get a
  401; assert **exactly one** HTTP call to the token endpoint and that all N succeed with
  the new token (AUTH-2, CONC-1).
- **`waiter-adopts-disk-pair`** — a waiter that takes the lock *after* a peer has already
  rotated re-reads the file, finds a differing on-disk pair, **adopts it, and issues no
  refresh HTTP call** (AUTH-3, SEC-F1, CONC-4).

## 5. Tool surface principles

1. **Curated, not generated.** Tools map to *agent intents* (post something, find
   posts about T, who follows me), not to raw endpoints. 49 tools in 12 packages
   (all unconditional; a `read-only` deployment lists 49 and can call 25 —
   [03-tool-catalog.md](03-tool-catalog.md)). Curation cuts both ways: nine designed rows
   were dropped rather than shipped once they proved to be either answerable by an existing
   tool or out of shape for a text-only server ([decisions/0002](decisions/0002-remaining-catalogued-tools.md)).
2. **Compact outputs.** Raw v2 payloads are verbose and expansion-joined. `core/render`
   flattens each shape to what a model needs: post → `{id, author: "@handle", text,
   created_at, metrics: {...}, reply_to?, quoted?, media?: [...]}`. Full-fidelity JSON is
   available behind a `raw: true` input flag on every read tool (off by default).
3. **Uniform pagination.** Every list-returning tool accepts `max_results` (server-capped)
   and `page_token`, and returns `next_token` when more data exists. No tool ever
   auto-paginates more than one page — budget protection.
4. **Writes echo their effect.** Every write returns the created/affected object (id +
   canonical URL for posts) so the agent can confirm and reference it.
5. **Deterministic errors.** Typed error taxonomy rendered as structured tool errors:
   `auth` (bad/expired credentials — the refresh machine's terminal state, §4A),
   `scope` (missing OAuth scope — names the scope), `forbidden` (the platform refused
   this specific action — duplicate post, suspended/protected target — carrying X's
   `title`/`detail`, distinct from `api`), `rate-limit` (carries reset ISO timestamp +
   `retry_after_seconds`), `budget` (operator-set session credit budget exhausted, §7),
   `billing` (platform-side credit/enrollment rejection — COST-6), `policy` (blocked by
   local policy — names the blocked cell; for sensitive cells (`dm`, `destructive:*`,
   `social-graph`) it does **not** name the env var that would unlock it, so an injection
   cannot turn the error into an escalation recipe — POL-7/SEC-F10), `validation`,
   `not-found`, `api` (other), `network`. The agent should never need to parse prose to
   know what went wrong. (The old `tier` class is **removed** — access is pay-per-use, not
   tier-gated; account availability is surfaced via `auth_status` / `X_MCP_AVAILABILITY`,
   and platform credit rejections map to `billing`.)

## 6. Request pipeline

Every tool handler runs through **one** registry wrapper (`core/registry`) — enforcement
lives in a single choke point, never re-implemented per tool (ARCH-F2):

```
tool call
  → already cancelled? → typed `network` error, nothing runs (MCP-7)
  → zod input validation                    (mcp/schema)
  → policy check: classify × resolve        (core/registry → core/policy)  — deny → typed `policy` error
  → credential mode (AUTH-17)               (core/registry) — endpoint cannot take this credential → typed `auth` error
  → write checks (Q64, writes only)         (core/guards) — an operator rule refuses → typed error with the check's id, nothing counted
  → rate-limit preflight                    (api/ratelimit) — known-exhausted → typed `rate-limit` error, nothing charged
  → write-rate guard (Q19, writes only)     (core/writerate) — operator cap reached → typed `rate-limit` error, nothing counted
  → dry_run: true? (Q14)                    (core/registry) — quote the price, return the preview; nothing sent or charged
  → human confirmation (Q18, covered cells) (core/confirm)  — anything but accept → typed refusal, nothing charged
  → budget check + charge (reads + writes)  (core/budget, core/ledger) — over a cap in `hard` mode → typed `budget` error
  → handler → endpoint wrapper builds request (api/endpoints)
  → host-scoped auth injection + send       (api/http, api/oauth2)
  → 401 once? refresh (state machine §4A)   (api/oauth2)
  → response: update rate-limit table      (api/ratelimit)
  → render + sanitize compact shape         (core/render, core/sanitize)
  → settle credit cost by resources returned (CONC-2) → attach ResultMeta
  → MCP result
```

The write audit (Q16, `X_MCP_AUDIT_FILE`) wraps every write-tool call: one event per call,
whichever step it left at (`ok`, `refused`, `failed` or `dry_run`).

**Write checks (Q64).** `core/guards` holds an ordered list of local rules about what may leave the
machine. It runs for every tool whose policy cell is not `read:*`, a dry run included; the first
refusal ends the call. On MCP 2026-07-28 the call that brings an answer runs the whole pipeline
again, so it is checked again. A list with no guard switched on costs nothing and changes nothing.
The shipped guards, in order:

- `pause` (Q68): refuses every write while the operator's pause flag exists. The flag is
  `paused.json` in the directory of the spend ledger. It is read again for each write, so a running
  server obeys it at its next write. Core does no I/O: `mcp/compose.ts` passes the guard a
  synchronous reader (`readPause`) from `api/pauseflag.ts`. Only a missing file means "not paused";
  anything else that cannot be read counts as paused.
- `dm-allow` (Q66): with `X_MCP_DM_ALLOW` set, refuses a DM to a recipient the list does not cover
  (docs/07 §35).
- `url-posts` (Q65): with `X_MCP_URL_POSTS=refuse`, refuses a post, a thread or an Article draft
  whose text carries a URL. It reads `outbound.urls` and covers three tools by name
  (docs/07 §39).
- `secret-scan` (Q67): `X_MCP_BLOCK_PATTERNS`, off unless set.

A guard is `{ id, applies(tool), check(tool, input, facts) }`; `check` returns an `XError` or
nothing. `facts` carries what the pipeline already knows: the price, the handles resolved so far,
and `outbound`, the texts, URLs and recipients the call would send. The write tools that carry free
text to X declare `outbound` (posts, threads, DMs, Article drafts, list names and descriptions,
bookmark folder names, media alt text), so a guard never parses a tool's input. To add a guard:

1. one file under `src/core/guards/` that exports its factory, which returns nothing when its
   setting is off;
2. one line in `src/core/guards/index.ts`, where the order is the run order;
3. its setting in `core/config`, and its tests.

`registry.ts`, `compose.ts` and the tools stay as they are. A check is synchronous and does no I/O;
its error uses an existing kind and never quotes the text. A check that throws refuses the call.
The full contract is the header of `src/core/guards/guard.ts`; the cases are docs/07 §33 (GUARD-*).

Retry policy: GETs retry once on 5xx/network with jittered 250–750 ms backoff, or on a
429 whose reset is ≤ 5 s away (RATE-5, §7) — one retry per request whatever the cause; writes
never auto-retry (a timed-out `POST /2/tweets` may have landed — the error says so, and
the safe probe is re-issuing the **identical** text: a duplicate-`403` (`forbidden`)
proves the original landed, a success proves it did not; POST-4). This recovery never
depends on a paid timeline read. Every write — DM, like, follow, list, not only posts —
that fails with a 5xx or a network error after the request was sent is marked
non-retryable and ends with the same "outcome unknown, verify before re-issuing" note
(NET-4); a post tool replaces that note with its own tool-specific probe advice.

## 7. Rate-limit & cap handling

**Rate limits** (details in [01 §4](01-api-landscape.md); cases RATE-1…7):
- `api/ratelimit` keeps `{limit, remaining, reset}` per (endpoint class × auth context),
  updated from every response's headers; concurrent updates are last-reset-wins so newer
  data is never overwritten by older (CONC-3).
- The `x_rate_limit_status` tool dumps the table — the agent can plan batches. A call that reached
  X carries its own bucket's state in `meta.rate_limit` (RATE-8).
- Preemptive refusal when `remaining === 0` and reset is in the future (skew-tolerant,
  `reset − 5 s`); on 429, idempotent GETs may retry once if reset ≤ 5 s away, writes
  never (RATE-2/3/5).
- **The 429 retry reads the table back** (RATE-5). A fourth `api/http` seam,
  `rateLimitRetryDelay`, is consulted only after a GET came back 429 — after the observer
  below has already recorded it — and returns the milliseconds to the bucket's reset, or
  `null`. `mcp/compose` wires it to `tracker.retryDelayMs` under the same bucket key as
  the observer, so the delay already reflects the 429's own `retry-after` and
  `x-rate-limit-reset`, reconciled later-wins (RATE-7). Within `RATE_LIMIT_RETRY_MAX_MS`
  (5 s, the same bound as the preflight skew) the client sleeps the delay plus the
  250–750 ms jitter — X reports resets in whole seconds, so landing exactly on the
  boundary would risk a second 429 — and retries once; beyond it, or with nothing
  tracked, the typed `rate-limit` error returns at once. The retry shares the NET-3
  budget: a GET that already retried a 5xx does not retry a following 429. Only the
  standard 15-minute window is consulted; the 24-hour app window rides on write
  endpoints, which never retry.
- **Every response trains the table** (T-320 F6, closed 2026-09-19). `api/http` exposes
  a third seam beside `mapError` and `authorization`: an `onResponse` observer called
  synchronously with each response's status and headers, once per attempt, before the
  body is read and before the client decides to retry, refuse or map it. `mcp/compose`
  wires `tracker.record` through that seam on every per-bucket client, and the error
  mapper is pure mapping again. Consequence: the preemptive refusal is a genuine
  **look-ahead** — a 200 whose headers say `remaining: 0` exhausts the bucket, and the
  next call in it is refused locally before the origin ever answers 429 — and
  `x_rate_limit_status` shows a bucket after its first successful call, not only after
  its first failure. Through 0.8.0 the tracker was fed by the error mapper alone, so only
  non-2xx responses trained it and the refusal merely suppressed *repeat* 429s; that
  shape is gone. A transport failure yields no response and so trains nothing; a
  response without `x-rate-limit-*` headers leaves the table untouched (RATE-4).

**Session credit budget** (replaces the old monthly read-budget model — ARCH-F3/F4,
X-F4; cases COST-1…13):
- `X_MCP_CREDIT_BUDGET` caps estimated spend **in USD for the life of the process**. A
  stdio server lives one client session, not a month, so the budget is session-scoped by
  design; `X_MCP_BUDGET_MODE=warn|hard`. It is operator space only: **no** `usage`-API
  seeding and **no** per-call `ignore_budget` parameter (COST-1/2, ARCH-F3).
- `core/budget` starts at **zero spend** and counts locally from a **static
  per-endpoint cost table** (e.g. $0.005/post-read, $0.010/user-read, $0.015/post-create;
  a URL-bearing post is $0.20 — COST-3/4). The authoritative cost table is the appendix in
  [01](01-api-landscape.md) (WP-0.1). Restart resets the counter — the docs state plainly
  that this is per-process, advisory accounting, not a hard ledger (OPS-F10).
- **Per-call ceiling (opt-in).** `X_MCP_MAX_CALL_COST` refuses one call whose estimate — the
  amount the budget would reserve for it — is above the ceiling, whatever the mode and
  whatever is left in the budgets. The budget gate applies it in `check` and in `quote`,
  before the session budget and the ledger are looked at, so a dry run, a sign-in and a
  confirmation question are refused too. A settlement never applies it (COST-10…13).
- **Persisted spend ledger (Q15, opt-in).** `X_MCP_DAILY_BUDGET` / `X_MCP_MONTHLY_BUDGET` /
  `X_MCP_SPEND_LEDGER_FILE` turn on `core/ledger`: the same estimate, appended to a JSONL
  file (`api/spendledger`, 0600, `O_APPEND`, never through a symlink) and folded per UTC day
  and UTC month, so it survives restarts and is shared by every process on that file. The
  budget gate charges it in the same synchronous step as the session budget (session refusal
  first, then the ledger, then the session reserve), settles it by the same difference and
  releases it to $0. Same `warn`/`hard` semantics; a ledger I/O failure fails closed in
  `hard` and warns in `warn`. The cross-process check is not a lock — a hard cap may be
  overshot by at most one in-flight reservation per other process ([07 §21](07-corner-cases.md)).
- **Write audit (Q16, opt-in).** With `X_MCP_AUDIT_FILE` set, the registry hands an
  `AuditSink` one event per call of a write tool (every non-`read:*` cell) once the call has
  ended: `ok` with the settled cost, `refused` (anything before a request left; cost 0),
  `failed` (after a send; the cost charged at check) or `dry_run` (cost 0). `core/audit`
  reduces the input and result to digit ids under id-shaped keys, so no text can reach the
  line; `api/auditlog` appends it with one `O_APPEND` write (0600, never through a symlink).
  A failing write never fails the call: one stderr warning, by error code
  ([07 §22](07-corner-cases.md)).
- **Write-rate guard (Q19, opt-in).** `X_MCP_WRITE_LIMITS` / `X_MCP_WRITE_COUNTER_FILE` turn
  on `core/writerate`: caps on write calls (every non-`read:*` cell) per fixed UTC hour and
  UTC day, `total` or per cell, counted in an append-only JSONL file (`api/writecounter`,
  sharing `api/jsonltail` with the ledger: 0600, `O_APPEND`, never through a symlink, a fold
  per process). The registry checks and counts in step 3b — after the rate-limit preflight,
  before cost resolution and the budget — so a reached cap is a typed `rate-limit` refusal
  (`reset_at`, `retry_after_seconds`) with nothing charged; a later local refusal releases
  the slot with a `-1` entry dated to the reservation. With a cap configured an I/O failure
  fails closed; a dry run quotes without counting. Same cross-process bound as the ledger
  ([07 §23](07-corner-cases.md)).
- **Human confirmation (Q18, opt-in).** `X_MCP_CONFIRM_WRITES` names the write cells (or
  `all`) whose real calls need a human yes. `core/confirm` holds the parsing, the message and
  the refusals (no I/O); the registry asks in step 3c — after schema, policy, credential
  mode, the rate-limit preflight, the write-rate guard, the dry-run return and a budget quote
  (a hard-cap refusal never asks), before the budget charge and the first request. The
  protocol adapter builds a per-call `ConfirmChannel` only for a client that declared form
  elicitation and sends one field-less `elicitation/create` (form mode, spec 2025-11-25)
  tied to the `tools/call`, with its cancellation signal and a 5-minute timeout. Only
  `accept` continues; decline, cancel, timeout or a client error is a typed `policy` refusal
  (`data.confirmation`) with nothing sent or charged, a cancelled call a non-retryable
  `network` error. A client without form elicitation gets `X_MCP_CONFIRM_FALLBACK`. The
  server's own capabilities are unchanged ([07 §24](07-corner-cases.md)). With `after-read`
  (Q71) the coverage depends on a mark in the gate: the registry sets it when a `read:*` call
  that sent a request succeeds, and the pipeline reads it at step 3c of every run, so on
  2026-07-28 also in the round that carries the answer. The composition root builds one gate per
  process, so all of its connections share the mark.
- **In-session sign-in (Q23, opt-in).** With `X_MCP_SIGN_IN=1` the registry runs step 3b',
  just before the confirmation: a call that needs the user token while none is stored is
  quoted (a hard-cap refusal never asks) and then handed to the `core/signin` gate. The gate
  shows the authorization URL through a per-call `SignInChannel`, which the protocol adapter
  builds only for a client that declared URL-mode elicitation, and waits for the redirect, not
  for `accept`. The loopback listener, the PKCE exchange and the persist are
  `api/oauth2/signin`, the same code `authorize` runs. Concurrent calls share one sign-in; a
  failed one is a typed `auth` refusal (`data.sign_in`) with nothing sent or charged
  ([07 §27](07-corner-cases.md)).
- **Account pin (Q61, opt-in).** `authorize` stores the account's id and handle beside the token,
  and a refresh carries them over. With `X_MCP_EXPECT_USER` the registry is wrapped by
  `core/accountpin`: before a tool that can reach X runs, the token store is read and the recorded
  account compared. The pre-charge gates are synchronous and the store is not, hence a wrapper and
  not a gate. Without the setting there is no wrapper ([07 §32](07-corner-cases.md)).
- **Two protocol revisions (Q44).** `serveStdio` picks 2025-11-25 or 2026-07-28 from the client's
  first message and builds the protocol adapter per connection; everything stateful is built once
  in `mcp/compose`. A 2026-07-28 request cannot be asked while it runs, so its two channels throw
  `InputNeeded`: the registry releases the write-rate slot, charges and audits nothing, and the
  adapter returns an `input_required` result. The client's retry runs the whole pipeline again.
  `mcp/rounds` accepts an answer once, within 5 minutes, and only for the same tool and
  arguments; the sign-in listener stays open between the calls
  ([decisions/0004](decisions/0004-mcp-protocol-2026-07-28.md), [07 §28](07-corner-cases.md)).
- **Reads are priced per resource returned, writes per request** ([01 §3.1](01-api-landscape.md)).
  A handler reports how many billable resources its response carried (`ToolOutput.units`);
  the registry hands that count to the budget's settle step, and the price is
  `unit price × units`. A search that returns 100 posts costs $0.50, not $0.005; a page
  that came back empty costs nothing; a lookup of one post is unchanged. A `usd` override
  is an absolute per-call price (the URL post) and is never multiplied. Secondary
  `includes` expansions are not counted a second time — the platform prices what the
  endpoint is a read *of*. Two read shapes deliberately stay at one unit: a single-object
  lookup (one list, one usage report, the auth snapshot), and the counts endpoints, whose
  `data` holds time buckets rather than posts — how X prices a histogram is not something
  the response tells us, so it is left at the call price rather than guessed at per bucket.
  Through 0.8.0 every read was charged a single unit however many resources came back, so
  the running total under-reported multi-resource reads by up to two orders of magnitude.
- Every result carries `cost_usd` (this call) and the session running total (COST-3). At
  90 % a `budget_warning` is attached; at 100 % `warn` mode still returns results (with the
  warning) while `hard` mode fails **reads and writes** with the typed `budget` error
  ("operator-set limit; cannot be changed from within this session"). check-and-reserve is
  **atomic**, so two interleaved calls near the cap cannot both pass in `hard` mode
  (COST-5, CONC-2).
- **The unit charged is one tool call, not one HTTP request** (T-320 F9, 2026-08-07). A
  handler that sends several requests is charged **once**: media's chunked
  INIT/APPEND×N/FINALIZE is one `w:action` estimate, not one per segment. So the counter
  is a ceiling on *tool calls* priced by the static table, not a meter on wire traffic —
  consistent with the "advisory accounting, not a hard ledger" framing above, and stated
  here explicitly so the gap is not mistaken for drift.
- **When the charge lands: at the check, not after the handler.** The registry's seam is
  two-step (check before the call, settle after), and it does not mandate which step moves
  the counter; the shipped gate (`mcp/gates`, INT-2) charges at the **check**, because
  `SessionBudget.reserve` is a single synchronous check-and-reserve and splitting it would
  reopen the interleaving window CONC-2 closes. The consequence is deliberate: a call that
  reaches the API and then fails — a 429 from X, handler error, mid-page transport
  failure — **stays charged**, which is the honest accounting for requests the platform
  already served. A call the local rate-limit preflight refuses (RATE-2) never reaches the
  API and is **never charged**: the preflight runs before the budget check, in the same
  synchronous stretch, so CONC-2's no-await window is unchanged. Nor is a handler that
  refuses locally before sending its first request — `x_media_upload`'s path-security
  battery (MEDIA-5) needs the filesystem, so it cannot move into the schema: the registry
  tracks whether the handler ever handed a request to its invoker and, if it did not,
  releases the reservation (the gate settles it to $0). The full price was held for the
  whole handler run, so a `hard` budget still never under-counts; once any request has
  been handed off, the call stays charged. What is held is the most the call can cost: a
  paged read holds its whole page, a batch lookup one resource per reference (COST-3). The
  post-handler step is then a *settlement*: it moves the ledger by the difference between
  that ceiling and what the response actually carried. A read that X answered with an error
  settles to what was delivered, at least one resource; one without an answer stays charged
  in full. Settlement never throws, in either mode — the resources have been delivered and
  cannot be un-returned, so a `hard`-mode settle past the cap attaches a warning saying so
  and the **next** call is the one refused.
- Platform-side exhaustion is separate: X's own "out of credits" rejection maps to the
  `billing` error class (real body captured and locked by a Phase 1 live test — COST-6),
  and the 3M-posts/month platform hard cap — a 429 with problem type `usage-capped` — is
  surfaced as `billing` (not `rate-limit`, which would invite a pointless wait) when hit but
  not pre-tracked — the Q15 spend ledger persists USD estimates, not post-read counts (COST-7).

## 8. Field & expansion strategy

Curated presets as per-endpoint `tweet.fields` / `user.fields` / `expansions` constants in
`api/endpoints/*`, one per read shape:

- `post-compact` (default): `id,text,created_at,author_id,public_metrics,
  referenced_tweets,attachments` + `expansions=author_id,referenced_tweets.id` +
  minimal `user.fields`.
- `post-full`: adds `entities,context_annotations,geo,lang,possibly_sensitive,...`
  (behind `raw: true`).
- `user-compact` / `user-full`, `dm-compact`, `list-compact` — same pattern.

Rationale: exposing `tweet.fields` as a free-string tool param invites the model to
guess invalid combinations and bloats every schema; two presets cover ~all agent needs.

## 9. Observability

- All logging to **stderr** (stdout is the MCP wire), single-line JSON
  `{"ts","level","msg", ...fields}`, through `core/log.ts` and an injected `LogSink` port
  (`core/ports.ts`); the composition root (`src/index.ts`, `mcp/compose.ts`) wires the sink to
  `process.stderr`. `X_MCP_LOG_LEVEL` (`silent|error|info|debug`, default `info`) is a
  threshold: `silent` nothing, `error` only error lines, `info` adds notices (`warn`) and
  request lines, `debug` adds the debug detail. Startup security warnings ignore the
  threshold (LOG-11).
- `info` logs one line per X HTTP request (each attempt; also the OAuth token and revoke
  endpoints): method, route **template** (`/2/users/:id/tweets`,
  `/2/users/by/username/:username`), status, ms. `debug` adds attempt, rate-limit bucket,
  X's request id and the window's `x-rate-limit-*` numbers. Failed requests are `error`
  lines. **Never** query strings, bodies, headers, tokens, or post/DM content
  ([04-security.md](04-security.md) §6).
- Not implemented: a startup banner with the resolved policy matrix, auth mode and active
  profile. `x-mcp-ai doctor` prints that report on demand instead.
