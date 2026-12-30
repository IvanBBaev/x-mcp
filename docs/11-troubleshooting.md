# 11 — Troubleshooting

Symptom → cause → fix. Setup lives in [10-operator-guide.md](10-operator-guide.md); data
handling in [12-privacy.md](12-privacy.md).

## 1. Where failures show up

There are exactly two failure surfaces, and they need different responses.

| Surface | Looks like | Who fixes it |
|---|---|---|
| **Startup** | One line on **stderr**: `x-mcp-ai: fatal: <reason>`, then exit code 1. The client shows the server as failed/disconnected. | The operator, in the env. |
| **A tool call** | A structured tool error (`isError: true`) carrying `kind`, `message`, `retryable`, `fix`. The server stays up. | `fix: "agent"` → the model retries or corrects arguments. `fix: "operator"` → you change config or credentials. |

Everything else the server writes goes to stderr as single-line JSON, one object per line,
in the fixed key order `{"ts": "<ISO-8601>", "level": "…", "msg": "<text>", …}`
([04-security.md](04-security.md) §6):

- **Notices** (`level: "warn"`) — for example `{"ts":"2026-09-24T12:00:00.000Z","level":"warn",
  "msg":"profiles file ... is readable by group or other ..."}`.
- **Request lines** (`msg: "X API request"`) — one per X HTTP request, retries included:
  `{"ts":"…","level":"info","msg":"X API request","method":"GET","path":"/2/users/:id/tweets","status":200,"ms":182}`.
  A failed request is a `level: "error"` line with an `outcome` (`http_error`, `network`,
  `timeout`, …) and `status: null` when no response arrived. Paths are route templates —
  handles become `:username`, ids `:id` — and no query, body, header or token is ever logged.

`X_MCP_LOG_LEVEL` filters them: `silent` nothing, `error` only failed requests (and the
write-audit failure), `info` (default) adds notices and successful requests, `debug` adds the
attempt number, rate-limit bucket, X's `request_id`, the `api_version` X served and the `x-rate-limit-*` numbers to each
request line — the first thing to turn on when a call is slow or rate-limited. Startup security
warnings (file permissions, base URL, proxy) are written at every level, `silent` included.
**stdout is JSON-RPC only** — if you see anything else there, something in your wrapper is
polluting it and the client will fail to parse the stream.

The 11 error classes and their defaults:

| `kind` | `retryable` | `fix` | Means |
|---|:--:|---|---|
| `auth` | no | operator | Missing / expired / unusable credentials. |
| `scope` | no | operator | The token lacks an OAuth scope this endpoint needs. |
| `forbidden` | no | agent | X refused this specific action (blocked, protected, duplicate content). |
| `rate-limit` | **yes** | agent | Window exhausted; carries `reset_at` / `retry_after_seconds`. An operator write cap (`Write limit reached…`) or an unavailable write counter is `retryable: false`, `fix: operator` (§5). |
| `budget` | no | operator | The session credit budget would be exceeded (`hard` mode). |
| `billing` | no | operator | X refused for account/credit reasons. |
| `policy` | no | operator | The tool's policy cell is not allowed, or a covered write was not confirmed (`data.confirmation`: `declined` / `cancelled` / `timeout` → `fix: agent`; `unavailable` / `failed` → operator; §7). |
| `validation` | no | agent | Bad arguments. |
| `not-found` | no | agent | No such post/user/list. |
| `api` | no | agent | An X API error that fits nowhere more specific. |
| `network` | **yes** | agent | Transport failure or timeout. |

## 2. The server will not start

Run the diagnostics first — it validates the same config the server does, without making
billable calls:

```bash
node /abs/path/to/x-mcp/build/src/index.js doctor
```

Every configuration error names the environment variable, so the message is directly
actionable. Format: `invalid configuration — X_MCP_FOO: <what is wrong>`.

| Fatal reason contains | Cause | Fix |
|---|---|---|
| `X_MCP_AUTH_MODE: Invalid option: expected one of "oauth2"\|"app-only", received "…"` | Only `oauth2` and `app-only` exist. `oauth1` was dropped (decision 0001) and is now an unknown value. | Use `oauth2` or `app-only`. |
| `X_MCP_AUTH_MODE=app-only requires X_MCP_BEARER_TOKEN` | App-only mode with no bearer. | Set `X_MCP_BEARER_TOKEN`, or switch to `oauth2`. |
| `X_MCP_BEARER_TOKEN is only valid when X_MCP_AUTH_MODE=app-only` | Bearer left over from an earlier setup. | Remove it, or set the mode to `app-only`. |
| `X_MCP_CLIENT_ID / X_MCP_CLIENT_SECRET require X_MCP_AUTH_MODE=oauth2` | Same mismatch, other direction. | Remove them, or set `oauth2`. |
| `X_MCP_PROFILE is required when X_MCP_PROFILES_FILE is set` | A profiles file with no selection. | Set `X_MCP_PROFILE`. |
| `X_MCP_PROFILES_FILE is set together with direct credentials` | Two credential sources at once. | Choose one: the profiles file **or** the direct vars. |
| `X_MCP_TOKEN_KEYCHAIN=1 is mutually exclusive with an explicit X_MCP_TOKEN_FILE` | Both stores requested. | Drop one. The two backends never fall back to each other, so the server refuses rather than guess which one holds your token. |
| `X_MCP_POLICY: Invalid option: expected one of …` / `invalid policy cell(s): …` / `profile "…" has an invalid policy` | Typo in `X_MCP_POLICY`, `X_MCP_POLICY_ALLOW`, `X_MCP_POLICY_DENY`, or a profile's `policy`. | The message lists every valid preset / cell — copy one. |
| `X_MCP_CREDIT_BUDGET must be a positive USD amount` | `0`, negative, or non-numeric. | Use e.g. `5.00`, or unset for no cap. |
| `X_MCP_DAILY_BUDGET` / `X_MCP_MONTHLY_BUDGET must be a positive USD amount` | Same, for the persisted caps. | Use e.g. `2.00`, or unset for no cap. |
| `X_MCP_MAX_CALL_COST must be a positive USD amount` | Same, for the per-call ceiling. | Use e.g. `0.25`, or unset for no ceiling. |
| `X_MCP_WRITE_LIMITS entry "…" is not <scope>=<n>/h or <scope>=<n>/d` (or `scope "…" is not "total" or a write cell`, `must allow a positive whole number of calls`, `sets "…" per … more than once`) | Malformed write caps. | e.g. `total=20/h,write:dm=5/d`. |
| `X_MCP_CONFIRM_WRITES entry "…" is not "all" or a write cell` (or `is "all" or a list of write cells, not both`) | A read cell, an unknown cell, or `all` mixed with cells or `after-read`. | `all`, or write cells and/or `after-read`. |
| `X_MCP_PACKAGES entry "…" is a standard package, which is always on` (or `is not "all" or an opt-in package`, `is "all" or a list of opt-in packages, not both`, `has no entries`) | The setting only adds opt-in packages; it cannot narrow the standard set. | `all`, or the opt-in package names the message lists. |
| `X_MCP_REQUIRE_APPROVAL entry "…" is not "all" or a write cell` (or `is "all" or a list of write cells, not both`, `has no entries`) | A read cell, an unknown cell, or `all` mixed with cells. | `all`, or write cells such as `write:dm,destructive:content`. |
| `X_MCP_CONFIRM_FALLBACK: Invalid option: expected one of "refuse"\|"proceed", …` | Typo in the fallback. | `refuse` (default) or `proceed`. |
| `X_MCP_DM_ALLOW entry <n> is not a numeric account id (42), an @handle with its @, …` (or `has no entries`, `has <n> entries; the most is 1000`) | Malformed list of DM recipients; `<n>` counts the non-empty entries. | e.g. `42,@some_user,42-77,group:900`. A handle needs its `@`, a group its `group:`. |
| `X_MCP_BLOCK_PATTERNS entry N …` / `takes at most 50 entries` | Malformed secret-scan setting. The message gives the entry's number, never its text. | Count the entries from 1, `@builtin` included. Write `\,` for a comma inside a pattern, `\\` for a backslash, `\@` for a leading `@` ([10 §5](10-operator-guide.md)). |
| `X_MCP_URL_POSTS: Invalid option: expected one of "allow"\|"refuse", …` | Typo, or `confirm`, which is not available. | `allow` (default) or `refuse`. |
| `X_MCP_TIMEOUT_MS must be a positive integer number of milliseconds` | Non-integer or `0`. | e.g. `30000`. |
| `X_MCP_BASE_URL must use https://` / `host "…" is not *.x.com` | A custom base URL. | Unset it (default `https://api.x.com`), or set `X_MCP_ALLOW_INSECURE_BASE_URL=1` if you genuinely intend a test host. **The flag relaxes the host check only — `https://` stays mandatory no matter what it is set to**, so it will not get you a plain-`http://` endpoint. The name is broader than the behaviour; the behaviour is the conservative one. |
| `authorize needs an OAuth2 token store` | `authorize` run in `app-only` mode, which has no user token to mint. | Run it with `X_MCP_AUTH_MODE=oauth2`. Either backend works — `authorize` writes to whichever store the same configuration makes the server read from. |
| `Node … is not supported` | Node < 22 reached the launcher. | Install Node >= 22. |

**Warnings that are not fatal but usually mean something is wrong:**

- `Unknown environment variable X_MCP_… (ignored — possible typo)` — the server recognizes
  a fixed set of names; anything else is ignored. Check the spelling against the
  [README table](../README.md#environment-variables). A typo'd `X_MCP_POLCY` means you are
  silently running the default preset.
- `X_MCP_PROFILE is set but X_MCP_PROFILES_FILE is not — the selection is ignored`.
- `Using non-default X API base URL: …` and
  `X_MCP_ALLOW_INSECURE_BASE_URL is enabled` — these should never appear in production.
- `X_MCP_DAILY_BUDGET is larger than X_MCP_MONTHLY_BUDGET — the daily cap can never be
  reached first` — likely a swapped pair.
- `X_MCP_BUDGET_MODE=hard has nothing to enforce` — `hard` refuses calls over a cap, and no cap
  is set. Set `X_MCP_CREDIT_BUDGET`, `X_MCP_DAILY_BUDGET` or `X_MCP_MONTHLY_BUDGET`.
- `X_MCP_CONFIRM_FALLBACK is set but X_MCP_CONFIRM_WRITES is not — the fallback is ignored`.
- `X_MCP_SIGN_IN=1 needs X_MCP_AUTH_MODE=oauth2 — it is ignored` — app-only mode has no user
  to sign in.
- `X_MCP_SIGN_IN=1 is ignored while X_MCP_EXPECT_USER is set` — the in-client sign-in does not
  record the account. Sign in with `npx x-mcp-ai authorize`.
- `X_MCP_WRITE_LIMITS: <cell>=<n> per <window> can never bind before …` — a per-cell cap at
  or above the total cap, or an hourly cap at or above the same scope's daily cap.
- `Node env proxying is enabled (NODE_USE_ENV_PROXY / --use-env-proxy) and <VAR> is set` —
  API requests, `Authorization` header included, go through that proxy. Unset it, or set
  `X_MCP_ALLOW_PROXY=1` if the proxy is trusted.

## 3. `doctor`

```
usage: x-mcp-ai doctor [--connect]
```

Exit code 0 = healthy (warnings allowed), 1 = at least one failing check. Output lines are
`[level] area: text` with level `ok` / `note` / `warn` / `fail`; secrets are scrubbed from
every line before printing.

What it checks:

| Check | Failure meaning |
|---|---|
| Configuration | Same validation the server runs (CFG-5). If this fails, later checks are skipped — fix it first. |
| Token directory permissions | **fail** if group/other-writable — another user could swap your tokens. Fix: `chmod 700 <dir>`. |
| Token file permissions | **warn** if wider than `0600` (`chmod 600 <file>`); **fail** if it is not a regular file (symlink/dir). |
| Leftover `<token-file>.lock` | Reported with its age. It is never removed automatically — see §4. |
| Profiles file permissions | Same hygiene as the token file. |
| `X_MCP_MEDIA_DIR` exists | **fail** if the configured media root is missing — uploads would deny everything. |
| Cloud-synced location | **warn** if the token store sits in iCloud Drive, Dropbox, OneDrive or Google Drive. Move it. |
| Granted scopes | **note**: scopes the sign-in has but no tool allowed by the policy uses (`authorize --scopes policy` drops them), scopes such tools use but the sign-in lacks (run `authorize` again), or that none are recorded. **warn** if the token store could not be read. |

It then prints the resolved auth mode, masked credentials, base URL, policy preset, allowed
cells, and the denied cells with their fate (annotated vs hidden). `--connect` adds one
unauthenticated `GET <base-url>/2/openapi.json` to prove DNS/TLS/HTTP reachability — no
credentials, no billing. It also prints the X API version the response names. A `[warn]` there
(and the same warning in the `note` of `x_auth_status`) means X serves a newer minor version than
this release was checked against. Nothing is blocked; look for a newer `x-mcp-ai` release if
results look wrong.

## 4. Authentication and refresh

**`No stored OAuth tokens to refresh` / `No stored OAuth tokens were found`** — you never
completed `authorize`, or the server is looking at a different `X_MCP_TOKEN_FILE` than the
one `authorize` wrote. Compare `doctor` output with the path you authorized under, then run
`npx x-mcp-ai authorize` (or `node build/src/index.js authorize`).
With `X_MCP_SIGN_IN=1` this error means the client did not declare URL-mode elicitation, so
no link could be shown.

**`No X account is signed in: …`** (`X_MCP_SIGN_IN=1`) is `kind: "auth"` with `data.sign_in`:
`declined` or `cancelled` — you turned the link down or closed it; `timeout` — no approval
within 5 minutes; `failed` — the message says why. Port 8371 in use: stop the other process
(often a running `authorize`). X shows an error page instead of the approval: add
`http://127.0.0.1:8371/callback` to the app's callback URLs. The browser is on another
computer: run `authorize --manual`. Nothing was sent or charged; a later call asks again.

**`This server may act only as …, but …`** — the account pin (`X_MCP_EXPECT_USER`) refused the
call; nothing was sent or charged. The refusal names neither the setting nor a command, so the
model has nothing to relay; `doctor` prints the same verdict with both. `the stored token belongs
to @…`: run `authorize` with the expected account, or correct the setting. `has no account
recorded`: the token was stored by 0.9.0 or older, or X did not name the account during
`authorize`; run `authorize` again. `no token is stored`: run `authorize`.

**`Stored OAuth tokens could not be read (corrupt or unreadable token store)`** — the file
is damaged or unreadable. Re-run `authorize`; it rewrites the store atomically.

**`the authorization code was rejected (invalid_grant)`** during `authorize` — the code
expired or was already used. Re-run `authorize` and complete the browser step promptly.

**`invalid_client`** during `authorize` — the client credentials do not match the app.
Verify `X_MCP_CLIENT_ID` (and `X_MCP_CLIENT_SECRET`, if the app is a confidential client)
against the X developer portal.

**`the callback state did not match this run`** — a stale redirect URL from an earlier
attempt, or a genuine CSRF attempt. Re-run `authorize` and use the URL from *that* run. In
`--manual` mode paste the **entire** redirect URL, not just the code — a bare code is
rejected by design.

**Repeated `401` on tool calls, refresh not helping** — the refresh chain broke (rotation
lost, token revoked in the portal, or the app's scopes changed). Re-run `authorize`. If the
run warns that **no refresh token was issued**, the app is missing `offline.access` in its
allowed scopes — fix that first, or the server cannot stay authenticated past the access
token's lifetime.

**Signed out after `authorize` ran somewhere else** — X keeps one active grant per app and
account ([X docs](https://docs.x.com/x-ads-api/mcp)), so signing in on a second machine with
the same client ID revokes the tokens of the first. Re-running `authorize` on the first machine
then signs out the second. Register one X app per machine and give each its own
`X_MCP_CLIENT_ID`.

**`scope` errors** — the token was minted without a scope the endpoint needs (typical after
adding new tool packages, after re-scoping the app, or after widening the policy of a sign-in
made with `authorize --scopes policy`). Re-run `authorize` to mint a token with the current
scope set; with `--scopes policy`, pass the new policy. `doctor` lists the scopes the
sign-in lacks when `authorize` recorded them.

**A `<token-file>.lock` that will not go away** — refresh is single-flight through a lock
file. The stale-lock protocol is deliberately fail-closed: a lock is only reclaimed when it
is both older than 30 s **and** its recorded PID is provably gone. If a lock survives, the
server refuses to refresh rather than racing. Confirm no other `x-mcp-ai` process is
running, then remove the lock file manually and retry.

**Token file location** — defaults: `%APPDATA%\x-mcp\tokens.json` on Windows, otherwise
`$XDG_CONFIG_HOME/x-mcp/tokens.json` or `~/.config/x-mcp/tokens.json`. Created `0600` with
`O_NOFOLLOW`/`O_EXCL`. The config directory is `x-mcp` on every platform.

**App-only limits** — with `X_MCP_AUTH_MODE=app-only` there is no user. `x_auth_status`
returns a degraded shape, and every `user-only` tool (all writes, DMs, media, home
timeline) fails with an `auth` error. That is expected; switch to `oauth2` if you need them.

## 5. Rate limits

X enforces limits **per endpoint per 15-minute window**, separately for user and app
context; `POST /2/tweets` additionally carries a 24-hour app-level cap surfaced through
`x-app-limit-24hour-*` headers.

- The server tracks the headers per bucket. When a tracked window is exhausted and its
  reset is still in the future, the call is refused **locally** — no HTTP request is made,
  no credits are spent.
- The error is `kind: "rate-limit"`, `retryable: true`, and carries `reset_at` plus
  `retry_after_seconds`. The correct response is to wait, not to re-run immediately.
- **`Write limit reached: the operator allows …`** is not X's limit but yours
  (`X_MCP_WRITE_LIMITS`): `kind: "rate-limit"`, `retryable: false`, `fix: "operator"`, with
  `reset_at` / `retry_after_seconds` (and `cell` for a per-cell cap). Nothing was sent or
  charged. Wait for `reset_at` (UTC hour/day windows) or raise the cap and restart.
- **`The write-rate counter is unavailable (<code>)…`** — with a cap set, the counter file
  (`X_MCP_WRITE_COUNTER_FILE`) cannot be read or written, so every write is refused
  (`retryable: false`, `fix: "operator"`) until you fix its permissions or path.
- A **read** that X answers with 429 while its window renews within 5 seconds is not
  reported at all: the server waits for the reset and retries it once, so the call just
  takes a few seconds longer. A reset further away, a second 429, or any **write** returns
  the error immediately — writes are never retried.
- `x_rate_limit_status` prints the known windows and costs nothing. After a call that reached X,
  `meta.rate_limit` has the same `remaining` and `reset_at` for that call's window.
- Rate limits are *not* the credit budget. A rate-limit refusal costs $0; a budget refusal
  means you hit **your** spend cap.
- A 429 for X's **monthly usage cap** is not a rate limit: it comes back as `billing`
  (`platform_title: "UsageCapExceeded"`), because no reset window lifts it — waiting and
  retrying only repeats the refusal (COST-7). It clears when the monthly period renews or
  the cap is raised on the developer account.

## 6. Budget refusals

`kind: "budget"`, ending with *"This is an operator-set limit; cannot be changed from
within this session."* — `X_MCP_BUDGET_MODE=hard` refused a call that would push
`session_total_usd` past `X_MCP_CREDIT_BUDGET`.

- Raise `X_MCP_CREDIT_BUDGET` (operator-side only) and restart, or switch to
  `X_MCP_BUDGET_MODE=warn` to let calls through with a warning.
- The counter is per process and resets on restart — restarting the client clears it,
  which is a footgun as much as a fix.
- A `budget_warning` on successful results means you crossed 90% of the cap.
- If the spend surprised you, check for `x_post_create` calls with URLs in the text: those
  cost $0.20 instead of $0.015.
- *"…would bring persisted daily spend (UTC day …) to $…, over the daily budget of $…"* (or
  *monthly*) — the persisted cap (`X_MCP_DAILY_BUDGET` / `X_MCP_MONTHLY_BUDGET`) refused it.
  A restart does **not** clear it; the day rolls over at 00:00 UTC. Raise the cap, or delete
  the ledger file to start over.
- *"The persisted spend ledger is unavailable (EACCES)…"* — the ledger file (or its
  directory) cannot be read or written. Fix its permissions or point
  `X_MCP_SPEND_LEDGER_FILE` elsewhere; `hard` mode refuses calls until then.
- *"This call may cost up to $…, over the per-call ceiling of $…"* — `X_MCP_MAX_CALL_COST`
  refused this one call, in either mode and whatever is left in the budgets. Ask for less in
  one call (a smaller `max_results`, fewer references or posts), or raise the ceiling and
  restart. The refusal names no setting: the model is only told to ask for less.

## 7. A tool is missing from `tools/list`

Three different mechanisms, in order of likelihood:

1. **`X_MCP_HIDE_DENIED=1`.** Policy-denied tools are dropped from registration entirely.
   Unset it and the tool reappears with `(disabled by policy <preset>)` appended to its
   description — that annotation is the fastest way to see *why*.
2. **DM tools.** `read:dm` / `write:dm` are in no preset, not even `full`. Without an
   explicit `X_MCP_POLICY_ALLOW=read:dm[,write:dm]` the four DM tools are denied (and
   hidden, if `X_MCP_HIDE_DENIED=1`).
3. **Availability class-gating.** `X_MCP_AVAILABILITY` gates only the specially-provisioned
   classes (`pilot`, `premium-user`, `enterprise`); such tools are absent from the listing
   entirely, not annotated. **No tool in the current surface uses those classes** — all 49
   are `app+user` or `user-only` and always register. So if a tool is missing today, it is
   (1) or (2), not this.
4. **Opt-in packages.** A tool of an opt-in package is registered only when `X_MCP_PACKAGES`
   names its package (or says `all`). Off, it is absent from the listing, and a call to it
   returns `kind: "policy"` saying its package is not enabled. The opt-in packages are listed in
   docs/10 §6.7 (today: `communities`, `dm-extras` and `lists-extras`).

Distinguishing the two failure modes at call time: a **policy** denial returns
`kind: "policy"` naming the blocked cell; an absent tool returns a typed `validation`
result, `Unknown tool "<name>".` Note that a denial on a **sensitive** cell (`*:dm`, `destructive:*`,
`*:social-graph`) deliberately does **not** tell the model which variable would unlock it —
that is by design, so the model cannot hand you an escalation recipe. Consult
[04-security.md](04-security.md) §3 for the cell → preset mapping.

**Writes are refused: paused** — `kind: "policy"` with `check: "pause"`. Nothing was sent or
charged, and reads still work.

- *"Writes are paused by the operator since …"*: someone ran `x-mcp-ai pause`. `x-mcp-ai resume`
  lifts it; no restart is needed. The refusal does not tell the model this command.
- *"The pause flag is there but cannot be used (…)"*: the flag is damaged, is not a regular file
  or cannot be read (`EACCES`, `ELOOP`, …). Writes count as paused. `x-mcp-ai resume` removes it;
  if that fails, fix the permissions of the directory it names.
- Still paused after `resume`, or not paused after `pause`: the command and the server look in
  different directories. Run it with the server's `X_MCP_SPEND_LEDGER_FILE`, as an absolute path,
  and the same `XDG_CONFIG_HOME` / `APPDATA`.

**Write confirmation refusals** (`X_MCP_CONFIRM_WRITES`) are `kind: "policy"` with
`data.confirmation`: `declined`, `cancelled` or `timeout` — the human did not accept; ask
before retrying; `unavailable` — the client does not support form elicitation (use one that
does, or `X_MCP_CONFIRM_FALLBACK=proceed`); `failed` — the client failed the request. With
`after-read` they start only after the first successful read, so the same write can pass early in a
session and be asked about later.
Nothing was sent or charged in any case.

**A DM refused with `check: "dm-allow"`:** `X_MCP_DM_ALLOW` is set and does not cover the
recipient in the form the call used. The server looks nothing up, so an account listed by id is
refused when the call names its handle, and the other way round. The message says which form is
missing: add it and restart the server, or have the call use a listed form. See
[docs/10 §5](10-operator-guide.md).

**Secret scan refusals** (`X_MCP_BLOCK_PATTERNS`) are `kind: "policy"` with `check: "secret-scan"`.
The message names the field and the rule, never the setting: `operator pattern N` is the Nth entry
of `X_MCP_BLOCK_PATTERNS`. Take the match out of the text, or change that entry and restart the
server. Nothing was sent or charged.

**`Refused by the local write check "url-posts"`** (`X_MCP_URL_POSTS=refuse`) — the text carries a
URL or a word shaped like a domain ("node.js"). Remove it, or unset the variable and restart the
server. Nothing was sent or charged.

## 8. Media upload refusals

`x_media_upload` is default-deny:

- **`X_MCP_MEDIA_DIR` unset** → every upload is refused. Set it to a directory you control.
- **File outside the root** → refused after `realpath` resolution, so symlinks pointing out
  of the root do not help.
- **Missing media dir** → `doctor` fails this check; create the directory.
- Media uploads go to the same API origin as everything else and are subject to the same
  timeout (`X_MCP_TIMEOUT_MS`); large files on a slow link may need a higher value.

## 9. Client-side problems

| Symptom | Likely cause |
|---|---|
| Server never appears in the client | Wrong absolute path in `args`, or the build was never run (`npm run build`). Try the exact `command`+`args` by hand in a terminal — it should sit waiting on stdin, not exit. |
| Appears, then immediately disconnects | A startup fatal. Read the client's MCP log for the `x-mcp-ai: fatal:` line. |
| "Failed to parse message" / protocol errors | Something is writing to stdout. Do not wrap the command in a script that echoes. |
| Tools listed but every call fails with `auth` | `authorize` was run with different env than the client passes (usually a different `X_MCP_TOKEN_FILE`, or the client does not inherit your shell env). |
| Works in the terminal, not in the client | GUI clients do not inherit your shell profile: `node` may not be on their `PATH` and your exported env is absent. Use an absolute path to `node` and put every `X_MCP_*` value in the client's `env` block. |
| Changes to env have no effect | The client caches the spawned server. Fully restart the client. |
| Windows path errors | Escape backslashes in JSON, or use forward slashes. |

## 10. A DM conversation or message is missing

The DM tools use X's `/2/dm_*` endpoints, which return less than the X app shows. In order of
likelihood:

1. **The chat is encrypted X Chat.** From 2027-01-01 00:00 UTC X upgrades 1:1 chats between two
   accounts that both have X Chat keys. It can happen earlier, when an account sets up X Chat,
   and it cannot be undone. New messages in such a chat are available only through X's separate
   X Chat API, which this server does not implement: read and send them in the X app. Older
   unencrypted messages stay listed within the 30-day window, so the chat looks as if it had
   stopped.
2. **The events are older than about 30 days.** X does not return them.
3. **The page is not the last one.** Pass `next_token` back as `page_token`.

Chats with an account that has no X Chat keys stay on these endpoints. For group conversations
X's pages disagree: the [migration guide](https://docs.x.com/xchat/migrate-from-legacy-dms.md)
names only 1:1 chats, the [X Chat troubleshooting page](https://docs.x.com/xchat/troubleshooting.md)
says all conversations are converted.

An `x_dm_send` that X refuses ends with the same note. It is one possible reason, not a
diagnosis: look at `refusal` and `platform_detail` in the error first.

When reporting a problem, include the `doctor` output (it is already secret-scrubbed), the
client name and version, and the `kind`/`message` of the failing tool result — never a
token.
