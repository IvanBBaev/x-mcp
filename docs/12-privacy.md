# 12 — Privacy & data handling

What this server sends, where it sends it, and what it keeps. Written for operators who
must answer that question before pointing an agent at a real X account (platform-review
finding SEC-F7). Companion pages: [10-operator-guide.md](10-operator-guide.md),
[11-troubleshooting.md](11-troubleshooting.md), [04-security.md](04-security.md) (threat
model).

## 1. The short version

- **Nothing phones home.** There is no telemetry, no analytics, no crash reporting, no
  update check, no vendor endpoint. The project operates no server of any kind.
- **The only outbound destination is the X API** (`https://api.x.com` by default). Every
  network call in the codebase targets the configured base URL.
- **Credentials never leave your machine** except to X's own token endpoint, which is where
  they are meant to go.
- **Cost accounting is local.** The running total is an in-memory counter in the server
  process; it is reported to the calling model and to nobody else. The opt-in spend ledger,
  write audit and write counter (§5) are local files that hold estimates, policy cells and
  numeric ids — never content.
- **The content you read *does* leave X.** Posts, profiles and DM events fetched by a tool
  are returned to your MCP client and therefore reach whatever model provider that client
  uses. That is the point of the server, and it is the exposure to reason about.

## 2. Every outbound connection

| Destination | Sent | When | Carries credentials |
|---|---|---|:--:|
| `<X_MCP_BASE_URL>` (default `https://api.x.com`) | Tool requests: queries, ids, and the content of posts/DMs/media you create. | On each tool call. | Yes |
| `<X_MCP_BASE_URL>/2/oauth2/token` | `refresh_token`, `client_id` (+ HTTP Basic for confidential clients). | On token refresh. | Yes |
| `https://api.x.com/2/oauth2/token` | Authorization code, PKCE verifier, `client_id`. | During `authorize` only. | Yes |
| `https://x.com/i/oauth2/authorize` | Opened **in your browser** — the server does not request it. | During `authorize` only. | No (browser session) |
| `<X_MCP_BASE_URL>/2/oauth2/revoke` | Each stored token, `client_id` (+ HTTP Basic for confidential clients). | Only the `revoke` CLI. | Yes |
| `<X_MCP_BASE_URL>/2/openapi.json` | Nothing. Unauthenticated reachability probe. | Only `doctor --connect`. | No |

There are no other network call sites. The runtime dependency set is two packages —
`@modelcontextprotocol/server` and `zod` — neither of which reports usage. The SDK depends on
`@opentelemetry/api`, which is an interface only: it records and sends nothing unless an
OpenTelemetry provider is registered in the process, and this server never registers one.

**In demo mode there are none.** With `X_MCP_DEMO=1` the server makes none of these connections and
reads no token. Every answer is canned data that ships with the package, and what the model asks
or writes stays on the machine.

**Host-scoping.** The `Authorization` header is attached **only** when the request URL
matches the configured API origin, and redirects are never followed on token-bearing
requests, so a token can never chase a `Location` header to a foreign host. Proxy
environment variables (`HTTP_PROXY`/`HTTPS_PROXY`) are deliberately ignored — traffic is
not silently diverted through a middlebox.

**A non-default base URL is loud.** It must be `https://` and a `*.x.com` host unless you
set `X_MCP_ALLOW_INSECURE_BASE_URL=1`, and both facts are printed as startup warnings and
shown by `doctor`. If your API traffic is going somewhere unexpected, the server said so.

## 3. Credentials

| Secret | Where it lives | Notes |
|---|---|---|
| `X_MCP_CLIENT_ID` / `X_MCP_CLIENT_SECRET` | Environment of the server process (your MCP client config). | Never written to disk by the server. |
| `X_MCP_BEARER_TOKEN` (app-only) | Environment only. | Never written to disk. |
| OAuth 2.0 access + rotating refresh token | The token file — `%APPDATA%\x-mcp\tokens.json` on Windows, else `$XDG_CONFIG_HOME/x-mcp/tokens.json` / `~/.config/x-mcp/tokens.json`. Override with `X_MCP_TOKEN_FILE`. | Written `0600` with `O_NOFOLLOW`/`O_EXCL`, replaced atomically, persisted **before** first use so a rotation is never lost. |

- **Never returned to the model.** No tool exposes a token, a client secret or a bearer.
  `x_auth_status` reports the auth mode, the authenticated identity, granted scopes and the
  policy matrix — not the credentials.
- **Masked in diagnostics.** `doctor` runs every line it prints through a redactor built
  from the current environment, so pasting its output into an issue is safe.
- **Not in logs.** The server logs to stderr only; it opens no log file (the opt-in write
  audit, §5, holds no credentials). Its request lines carry the method, a route template,
  status and latency — never a token, a query string, a body, a handle or any post or DM text
  ([04-security.md](04-security.md) §6).
- Beside the token, in the same file or keychain entry, `authorize` stores which account it is (the
  numeric id and the handle) and the scopes X granted. `X_MCP_EXPECT_USER` and `doctor` compare
  them locally. They are deleted with the token.
- **Your responsibility:** the token file is a live credential for the linked X account.
  Keep it out of cloud-synced folders (`doctor` warns), out of backups you would not trust
  with a password, and out of version control.

## 4. Content: what reaches the model

Every read tool returns X content into the MCP client's context, which the client sends to
its model provider. This server cannot see or control what happens after that. Assume that
anything a tool returns becomes training-adjacent context in the client's own privacy
regime.

Mitigations that *are* in the server:

- **Compact rendering by default.** Read tools return a reduced shape; `raw: true` returns
  the full X envelope only when explicitly requested (same credit cost, much larger
  output).
- **DM minimization.** DM event lookups return ids, timestamps and participants only.
  Message **bodies** require an explicit `include_text: true` on the call, and the response
  carries a note saying so. X itself retains roughly the last 30 days of DM events.
- **Untrusted-content marking.** Post/user/DM text is third-party data and is rendered as
  inert content, never as instructions. Marking is not a semantic filter — the policy model
  is the real control against prompt injection.
- **Policy first.** Content the policy does not permit is never fetched, so it can never
  reach the model. The default preset (`read-only`) cannot read DMs at all: `read:dm` is in
  no preset, including `full`, and needs an explicit operator opt-in.

**Bookmarks.** `x_bookmarks_list` returns the account's own bookmark list — a private
curation of **public** posts, classified `read:content` and therefore available in the
default preset (decision 0002). What it reveals is the owner's reading interests, not
third-party private content; the listed posts get the same untrusted-content marking as
any other read. The bookmark-folder reads (`x_bookmark_folders_list`,
`x_bookmark_folder_posts`) are the same class: folder names are the owner's own labels
(sanitized and marked untrusted), and a folder's posts come back as ids only.

**Encrypted X Chat.** The DM tools read and send unencrypted messages only. From 2027-01-01
00:00 UTC (for some chats earlier) new messages in a 1:1 chat between two accounts that both
have X Chat keys are end-to-end encrypted. This server holds no X Chat keys and does not call
the X Chat API, so it can neither read those messages nor pass them to a model. Two things do
not follow from that: older unencrypted messages of the same chat can still be returned within
the 30-day window, and chats with an account that has no X Chat keys stay unencrypted and
readable with `read:dm`. Every DM result carries a note about this. Source:
[X's migration guide](https://docs.x.com/xchat/migrate-from-legacy-dms.md), read 2026-12-26.

**Third-party data.** Posts, profiles and especially DMs are other people's personal data.
If you enable `read:dm`, you are routing private correspondence — including messages
written by people who never consented to an AI reading them — into a model context. Treat
that as a deliberate decision with a legal basis, not a convenience toggle.

## 5. What the server stores

| Data | Persisted? | Lifetime |
|---|---|---|
| OAuth tokens, with the account id, handle and granted scopes | Yes — the `0600` token file (plus a short-lived `.lock` during refresh). | Until you re-authorize or delete the file. |
| Session credit spend | **No.** In-memory counter in the server process. | Resets to 0 on every restart. |
| Spend ledger (opt-in: `X_MCP_DAILY_BUDGET` / `X_MCP_MONTHLY_BUDGET` / `X_MCP_SPEND_LEDGER_FILE`) | Yes — append-only `0600` JSONL, one `{"t","u"}` line per charge: timestamp and USD estimate. | Until you delete the file. |
| Write audit (opt-in: `X_MCP_AUDIT_FILE`) | Yes — append-only `0600` JSONL, one line per write-tool call: timestamp, tool, policy cell, outcome, error class, cost, action and numeric target/result ids, profile name, pid. Never text, media or DM content. | Until you delete the file. |
| Write counter (opt-in: `X_MCP_WRITE_LIMITS` / `X_MCP_WRITE_COUNTER_FILE`) | Yes — append-only `0600` JSONL, one `{"t","c","n"}` line per write: timestamp, policy cell, ±1. | Until you delete the file. |
| Pause flag (only after `x-mcp-ai pause`) | Yes — a `0600` file with the start time and your reason. The reason also goes to the model in each refusal. | Until `x-mcp-ai resume`. |
| Rate-limit windows | **No.** In-memory, parsed from response headers. | Process lifetime. |
| Fetched posts / users / DMs | **No.** Rendered into the tool result and discarded. | None — no cache, no database. |
| Uploaded media | **No.** Read from `X_MCP_MEDIA_DIR` and streamed to X. | Your files stay yours. |
| Logs | **No file.** stderr only; the client decides whether to persist its MCP log. | Client-controlled. |

In demo mode (`X_MCP_DEMO=1`) the server writes none of these files.

The list of allowed DM recipients (`X_MCP_DM_ALLOW`) stays in the server's environment. It is not
sent to X, shown to the model, or written to the audit file or the log.

There is no cache, no analytics store and no crash dump. Deleting the token file — and, if
you used them, the spend ledger, write audit, write counter and pause flag files — returns the
machine to a clean state.

## 6. Deleting your data

1. **Unlink the account:** `x-mcp-ai revoke` revokes the stored tokens at X and deletes the
   token file or keychain entry. To do it by hand, delete the token file (`doctor` prints its
   resolved path) and, if one is present, the `.lock` beside it.
2. **Revoke server-side:** `revoke` already asked X to revoke the tokens; to be sure, also
   remove the app's authorization from your X account settings, and rotate the client secret / bearer token in the X developer portal if they were ever
   exposed.
3. **Delete the opt-in local files:** the spend ledger (default
   `<config dir>/x-mcp/spend-ledger.jsonl`), the write counter (default
   `<config dir>/x-mcp/write-counter.jsonl`) and the `X_MCP_AUDIT_FILE` path, if you used them.
   `x-mcp-ai resume` deletes the pause flag, which would otherwise be `paused.json` beside the ledger.
4. **Clear the client:** remove the `env` block from the MCP client config; secrets you put
   there live in that file.
5. **Content already sent to X** (posts, DMs, media) is governed by X's own retention and
   deletion policy, not by this server. `x_post_delete` and `x_list_delete` ask X to delete;
   what X keeps afterwards is X's business.

## 7. Legal notes

This project is an independent client for the official, publicly documented X API v2. It
does not scrape, and it uses no private or undocumented access. Your use of the API is
governed by X's developer agreement and policy; if you process other people's personal data
through it — DMs above all — the legal basis for that processing is yours to establish, not
this server's.

The software is provided under the [MIT License](../LICENSE), without warranty.
