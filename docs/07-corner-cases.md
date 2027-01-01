# 07 — Corner-case catalog

Consolidated catalog of corner cases the implementation must handle, each with its
**specified expected behavior** — this document is normative: a case listed here is a
requirement, and the test suite must reference these IDs (see
[05-testing-and-quality.md](05-testing-and-quality.md) and the traceability rule in
[08-implementation-roadmap.md](08-implementation-roadmap.md)).

Sources are tagged: `[ARCH-Fn]` = [architecture review](reviews/01-architecture-review.md),
`[X-Fn]` = [X-platform review](reviews/02-x-platform-review.md), `[SEC-Fn/Tn]` =
[security review](reviews/03-security-review.md), `[QA-n]` = the
[QA review](reviews/04-qa-review.md) 60-item checklist / `[QA-Fn]` its findings,
`[OPS-Fn]` = [DevOps review](reviews/05-devops-review.md), `[DX-Fn]` =
[agent-DX review](reviews/06-agent-dx-review.md), `[new]` = added in this pass.

Phase tags (`P1`–`P3`) mark when the behavior must exist, matching
[08-implementation-roadmap.md](08-implementation-roadmap.md).

---

## 1. CFG — Configuration & startup

- **CFG-1 — `~` in path-valued env vars** `P1` `[OPS-F5]`
  MCP clients pass env values verbatim and Node never expands `~`. `parseConfig`
  expands a **leading** `~/` (and bare `~`) on every path-valued var
  (`X_MCP_TOKEN_FILE`, `X_MCP_PROFILES_FILE`, `X_MCP_MEDIA_DIR`) to `os.homedir()`.
  A mid-string `~` is left untouched.

- **CFG-2 — No token path configured (OAuth2 mode)** `P1` `[OPS-F5]`
  `X_MCP_TOKEN_FILE` unset → default path: `$XDG_CONFIG_HOME/x-mcp/tokens.json`,
  falling back to `~/.config/x-mcp/tokens.json` (macOS/Linux) and
  `%APPDATA%\x-mcp\tokens.json` (Windows). The directory name is **`x-mcp`**
  everywhere (decided; the npm package name `x-mcp-ai` does not leak into paths).

- **CFG-3 — Profiles file and direct credentials both present** `P1` `[ARCH-F9]`
  If `X_MCP_PROFILES_FILE` is set, `X_MCP_PROFILE` is **required** and any direct
  credential var (`X_MCP_BEARER_TOKEN`, `X_MCP_CLIENT_ID`, `X_MCP_CLIENT_SECRET`) is a
  **startup error** naming both sources. No silent precedence — ambiguity fails loud.

- **CFG-4 — Env var set to empty string** `P1` `[new]`
  An empty-string value is treated as **unset** for optional vars and as a startup
  error for required ones (same message as missing). Never treated as a valid value.

- **CFG-5 — Invalid config refuses startup legibly** `P1` `[OPS-F9]`
  On any fatal config error the server prints one plain-text stderr line prefixed
  `x-mcp-ai: fatal: <reason>` (not JSON) and exits non-zero immediately. No retry
  loop — the MCP client owns respawn. All other logging stays single-line JSON on
  stderr.

- **CFG-6 — Profiles file permissions and content** `P1` `[SEC-T16]`
  The profiles file is a secret: on POSIX, warn at startup if readable by
  group/other (same rule as the token file). Its `policy` values are re-validated at
  load exactly like env-provided policy; an invalid profile cell refuses startup.

- **CFG-7 — `X_MCP_BASE_URL` override is loud and gated** `P1` `[SEC-T10/F4, OPS-F12]`
  The override requires `https://` and the explicit dev flag
  `X_MCP_ALLOW_INSECURE_BASE_URL=1` to take effect for a non-`*.x.com` host. When
  active it appears in the startup banner and in `auth_status`. It is env-only —
  never a tool parameter.

- **CFG-8 — Unknown `X_MCP_*` variables** `P1` `[new]`
  Any env var matching `X_MCP_*` that the server does not recognize produces a
  startup **warning** (typo detection: `X_MCP_POLCY=full` silently ignored is how
  operators end up running the wrong policy), but does not refuse startup.

- **CFG-9 — Token/profiles file on synced or network storage** `P2` `[new]`
  Advisory locks and rename atomicity are unreliable on cloud-synced directories
  (iCloud Drive, Dropbox, OneDrive) and network mounts — a sync conflict can
  resurrect a rotated-out refresh token and lock the account. `doctor` warns when
  the resolved token path lies under a known synced root; the operator docs state
  the token file belongs on local disk.

## 2. AUTH — OAuth 2.0 token lifecycle

- **AUTH-1 — Persist-before-use ordering** `P2` `[QA-1]`
  After a successful refresh, the rotated pair is written to disk (atomic
  tmp+rename, `0600`) **before** the new access token is used on any request. A
  crash between refresh response and persist must never leave a used-but-unsaved
  rotation.

- **AUTH-2 — Two concurrent in-process 401s → exactly one refresh call** `P2`
  `[ARCH-F1, QA-6]`
  Refresh is **single-flight**: concurrent callers share one refresh promise. Tests
  assert exactly one HTTP call to the token endpoint for N concurrent 401s.

- **AUTH-3 — Waiter re-reads and skips refresh** `P2` `[ARCH-F1, SEC-F1]`
  After acquiring the cross-process lock, the token manager **re-reads the token
  file**. If the on-disk pair differs from the in-memory one (a peer already
  rotated), it adopts the on-disk pair and skips the refresh entirely. This is the
  rule that prevents burning a rotation and locking the account.

- **AUTH-4 — Reload-on-401 before refreshing** `P2` `[SEC-F1]`
  On any 401, reload the token file under the lock before deciding to refresh — a
  peer process (second MCP client on the same `X_MCP_TOKEN_FILE`) may have rotated
  while this process held a stale in-memory copy.

- **AUTH-5 — Stale lock is never broken into a second refresh** `P2` `[ARCH-F1, SEC-T13]`
  The lock file contains PID + timestamp and is created `O_CREAT|O_EXCL|O_NOFOLLOW`,
  `0600`, in the token file's directory. The refresh HTTP call carries a timeout
  well under the 30 s staleness threshold. On ambiguity (holder possibly alive), the
  server **fails closed** with a typed `auth` error rather than break-and-refresh.
  A lock that is expired **and** whose holder is dead is reclaimed under a second
  `O_EXCL` file, `<token file>.lock.reclaim`: the lock is re-read there and removed only if
  it is still the one that was judged, so a slower process never deletes the lock a faster
  one has just taken. A `.reclaim` file left by a crash fails closed, and the error names it.
  An expired lock with the server's own PID that this process does not hold is dead too: a
  restarted container gets the same PID every time.

- **AUTH-6 — Non-rotating refresh response** `P2` `[X-F8]`
  Refresh-token rotation is observed behavior, not documented contract. If the
  token response contains no new `refresh_token`, the old one is **retained**; if it
  contains the same one, that is persisted without error. Never assume rotation.

- **AUTH-7 — Eager-refresh boundary and clock skew** `P2` `[QA-7, SEC-F15]`
  Eager refresh triggers under 5 minutes of remaining lifetime, computed via the
  injected Clock. Boundary tests at 4:59 and 5:01. The reactive 401 path remains the
  source of truth — a skewed clock may cause an early refresh but must never cause a
  double refresh (AUTH-2/3 guard it). When an eager refresh fails with a retryable error
  (timeout, 5xx, 429), the call goes on with the current token while it is still valid, and
  the next eager attempt waits 30 s. A rejected refresh (AUTH-8) is thrown at once.

- **AUTH-8 — Refresh rejection (`invalid_grant`/400/401)** `P2` `[QA-6]`
  A rejected refresh, after the AUTH-4 reload check, is terminal: typed `auth` error
  with the exact recovery instruction (`npx x-mcp-ai authorize`), never a retry
  loop. Applied **exactly once** per triggering request (401 → refresh → 401 →
  stop). A rejection is a 400 or 401, or any other 4xx that carries an OAuth `error`.
  A 5xx, 408, 429 or a 4xx without an OAuth `error` does not judge the refresh token: the
  stored tokens stay as they are and the call fails with a retryable `api` or `rate-limit`
  error. AUTH-18 is the way out of the terminal state.

- **AUTH-9 — Corrupt, empty, or partial token file** `P2` `[QA-9]`
  Zero-byte file, invalid JSON, or JSON missing required fields → typed `auth` error
  naming the path and the re-authorize instruction. Never crash, never delete the
  file (the operator may want to inspect it).

- **AUTH-10 — Missing `refresh_token` in stored file** `P2` `[QA-10]`
  Access token present, refresh token absent: usable until expiry; on expiry/401 the
  error explains that no refresh is possible and re-authorization is required.

- **AUTH-11 — Missing `expires_in`/`obtained_at`** `P2` `[new]`
  If lifetime cannot be computed, skip eager refresh entirely and rely on the
  reactive 401 path. No crash, no assumption of a default lifetime.

- **AUTH-12 — Token file permissions** `P2` `[QA-8, OPS-F5]`
  Created `0600`; on POSIX, startup warns when perms are wider. On win32 the POSIX
  check is skipped with a single documented warning that ACLs are the operator's
  responsibility (`doctor` can inspect via `icacls`).

- **AUTH-13 — Authorize flow security invariants** `P2` `[SEC-F3/T12]`
  `npx x-mcp-ai authorize`: cryptographically random `state` validated on callback;
  listener bound to `127.0.0.1` only, ephemeral port, one-shot with short timeout;
  `code`/`code_verifier` never echoed to the browser page, argv, or logs. Only a callback
  with this run's `state` uses the one shot, a denial included. A callback with another
  `state`, or none, is rejected and reported once, and the wait goes on: whoever can reach
  the port can neither inject a code nor end the sign-in. A late callback is rejected.

- **AUTH-14 — Auth header is host-scoped** `P1` `[SEC-T10/F4]`
  The `Authorization` header is attached **only** when the resolved request host is
  on the hardcoded allowlist (`api.x.com`, `upload.x.com`) and matches the configured
  origin. The CFG-7 dev override host is deliberately **not** on the list: requests to it
  go out unauthenticated, and OAuth2 refuses to start against it. Redirects
  (301/302/307/308, on any method, including the OAuth2 token refresh and the `authorize`
  code exchange) are **not followed** for token-bearing requests — a redirect is surfaced
  as an `api` error. Proxy env vars are ignored by the default fetch; if Node's own env
  proxying is switched on (`NODE_USE_ENV_PROXY=1` or `--use-env-proxy`) while a proxy var
  is set, startup prints a one-line warning (not a refusal) unless `X_MCP_ALLOW_PROXY=1`
  or `NO_PROXY`/`no_proxy` already exempts both `api.x.com` and `upload.x.com` from the
  proxy, and `doctor` reports it either way (a warning, or a note that the exemption
  already covers it).

- **AUTH-15 — `auth_status` in app-only mode** `P1` `[ARCH-F14]`
  App-only context has no authenticated user: `auth_status` returns
  `{auth_mode: "app-only", token_store, scopes: [...], availability: [...], policy:
  <matrix>, note: <explanation>}` — `me` is omitted entirely (never a `null`
  placeholder) — defined degraded shape, no 403, no invented fields.

- **AUTH-16 — Headless / no-browser authorize** `P2` `[new]`
  On SSH sessions (macOS included — `open` would launch on the *remote* Mac's own
  screen) and containers there is no local browser and the loopback redirect never
  reaches the server's listener. `authorize --manual` prints the authorization URL
  and accepts the full redirect URL pasted back; `state` is still validated and the
  code is consumed exactly once. The default browser flow detects launch failure and
  falls back to manual instructions instead of hanging.

- **AUTH-17 — Credential type the endpoint does not accept** `P2` `[new, reviews/12 F-1]`
  A few v2 endpoints take only one credential type (OpenAPI 2.174 `security`, fact-checked
  2026-11-15): `GET /2/tweets/counts/all` and `GET /2/usage/tweets` accept **only** an
  app-only bearer; `GET /2/users/search` and `GET /2/users/me` accept **only** user context.
  The server runs one credential per process, so a mismatch is a guaranteed failure. X's
  `unsupported-authentication` problem ("Supported authentication types are […]") on a 401
  or 403 maps to the `auth` class (fix: operator, not retryable) with remediation naming
  the mode the endpoint needs (`X_MCP_AUTH_MODE=app-only` + `X_MCP_BEARER_TOKEN`, or the
  default `oauth2`) — never the AUTH-8 "re-authorize" advice, never `scope`, `billing` or
  the generic `forbidden` refusal. A typed DM refusal (DM-4) is still checked first.
  Since 2026-11-19 (OD-1) the known mismatches never reach X: the registry refuses them
  after the policy check and before the rate-limit preflight and the budget charge, with
  the same `auth` class and remediation — a `user-only` tool under an app-only bearer, and
  a tool marked `credential: 'app-only'` (counts/all, usage) under `oauth2`. An app-only
  `x_user_get` batch containing the `me` sentinel is refused in full before any id or
  handle lookup. Explicit `@me` remains a handle. The tools stay registered (0 B
  `tools/list`). Tests assert zero requests and zero charge. X's own refusal mapping
  stays the fallback for an endpoint the registry does not know about.

- **AUTH-18 — Re-authorizing needs no restart** `P2` `[new]`
  In the terminal state (AUTH-8) every call re-reads the token store first. A pair whose
  access **and** refresh token both differ from the rejected ones (written by `authorize`,
  or by another process) is adopted and the call goes on. The same pair, or one that still
  holds the spent refresh token, never recovers: that token is not refreshed twice. An
  unreadable or empty store repeats the original error. A re-read that finishes after another
  call has recovered, or has failed again, changes nothing: the newer state holds.

- **AUTH-19 — A new grant is stored under the refresh lock** `P2` `[Q33]`
  `authorize` and the in-session sign-in (SIGNIN-1) persist their pair inside the lock of
  AUTH-5, so a refresh of the previous pair that is still running cannot overwrite it. When
  the lock cannot be taken the pair is stored without it: the authorization code is spent,
  and refusing would lose the grant. A failed write is an error and is not repeated.

- **AUTH-20 — `authorize` names the account it signed in** `P2` `[Q42]`
  X signs in whichever account the browser is logged in to, so the wrong one is easy to
  authorize (T6). Once the tokens are stored, `authorize` sends one `GET /2/users/me` and
  prints `Signed in as @handle`, with how to switch. The lookup never fails the run: on any
  error, or a value that is not a well-formed handle, it prints that the account is unknown
  and points at `x_auth_status`, and the exit code stays 0. The token is never printed, and
  neither the token nor the handle is logged. When the tokens could not be stored, nothing
  is looked up. The in-session sign-in makes no such request; there `x_auth_status` names
  the account.

- **AUTH-21 — `authorize` warns that X keeps one grant per app and user** `P2` `[Q49]`
  A second sign-in with the same client id and account revokes the tokens of the first
  ([X docs](https://docs.x.com/x-ads-api/mcp)). `authorize` says so before it shows the URL
  or opens the browser, and in `--manual` before the paste prompt. It is a notice: it asks
  nothing and does not change the exit code.

- **AUTH-22 — `authorize --scopes policy` requests the least the policy needs** `P2` `[Q62]`
  The set is the scopes declared by the registered tools the active policy allows, plus
  `tweet.read`, `users.read` and `offline.access` for the sign-in itself, in both flows. It is
  printed before the link. Any other value, or none, is a usage error with no link and no
  listener. Without the flag the authorization URL does not change by a byte.

- **AUTH-23 — A policy widened after a narrow sign-in fails safe** `P1` `[Q62]`
  A tool the policy now allows but the token has no scope for ends in the `scope` error that
  names the scope and says to run `authorize` again: one request, no retry, no token refresh.

- **AUTH-24 — Granted scopes beside the token** `P1` `[Q62]`
  `authorize` records the scopes X granted in the same write as the account; if the account is not
  recorded, neither are they. They make the file or keychain entry version 2, like the account
  (PIN-2). A refresh carries them over unchanged and ignores a `scope` in X's answer, so it never
  moves a version-1 file to version 2. A damaged list (not 1 to 64 plain scope names) counts as
  not recorded: the token stays usable and nothing from the list is printed.

- **AUTH-25 — `doctor` compares the grant with the policy** `P2` `[Q62]`
  It lists granted scopes that no tool allowed by the policy declares, and declared ones the grant
  lacks, both as notes. With nothing recorded it says so and names `authorize`. A missing token
  file is not opened, because that would create its directory. An unreadable store is a warning
  without the account pin and a failing check with it (PIN-7).

## 3. OA1 — OAuth 1.0a signing *(dropped — decision NO-GO)*

> **Resolved 2026-07-31 (T-307):** OAuth 1.0a is **dropped** — see
> [docs/decisions/0001-oauth1-go-no-go.md](decisions/0001-oauth1-go-no-go.md).
> The signer is never built; OA1-1…4 below are retained for the record and apply
> only if the decision's revisit triggers fire. The `oauth1` auth mode and the
> credential quadruple were removed from `core/config.ts` with T-309; `X_MCP_AUTH_MODE=oauth1`
> is now refused at startup like any other unknown mode.

- **OA1-1 — RFC 5849 reference vector** `P3` `[QA-11]`
  The HMAC-SHA1 signer reproduces the RFC 5849 §3.4.1.1 reference signature and the
  X-documented example byte-for-byte. Property-based tests (fast-check) over
  parameter sets assert canonical ordering and encoding stability.

- **OA1-2 — Percent-encoding is RFC 3986, not `encodeURIComponent`** `P3` `[QA-12]`
  Space → `%20` (never `+`); `!'()*` are encoded. Signature base string sorting is
  byte-wise after encoding, including duplicate keys.

- **OA1-3 — Body parameters in the signature** `P3` `[QA-14]`
  Form-encoded bodies participate in the signature base string; JSON bodies do not.
  v2 endpoints use JSON — a test locks the JSON-body rule so a copied form-encoding
  path can't corrupt signatures.

- **OA1-4 — OAuth1 scope blindness is warned** `P3` `[SEC-T17]`
  `auth_status` under OAuth1 states plainly that scopes are not enforced by the
  platform and the policy matrix is the only limiter.

## 4. RATE — Rate limits & caps

- **RATE-1 — Per-context tracking** `P1` `[QA-15]`
  Limits are tracked per (endpoint-class × auth context): app-only and user-context
  buckets for the same endpoint are independent. Verified with fixture headers.

- **RATE-2 — Preemptive refusal** `P1` `[QA-16]`
  When the tracked window shows `remaining === 0` and reset is in the future, the
  call is refused locally with a typed `rate-limit` error carrying the reset as ISO
  8601 **and** `retry_after_seconds` — no HTTP request is made, and the session credit
  budget is not charged (the preflight runs before the budget check).

- **RATE-3 — Past-reset proceeds** `P1` `[QA-17, ARCH-F15]`
  If the recorded reset time has passed, the request proceeds (window presumed
  renewed). Reset comparisons use a 5 s skew allowance (`reset − 5 s`) and prefer
  observed headers over wall-clock arithmetic.

- **RATE-4 — Missing rate-limit headers** `P1` `[QA-21]`
  A response without `x-rate-limit-*` headers leaves the tracked state unchanged —
  no crash, no reset to zero, no assumption of exhaustion.

- **RATE-5 — 429 handling: GETs retry once within 5 s, writes never** `P1` `[QA-18/19]`
  On 429: idempotent GETs may retry exactly once if the reset is ≤ 5 s away
  (injected Sleep); everything else surfaces the typed `rate-limit` error
  immediately. Writes never auto-retry on any status.

- **RATE-6 — Dual windows: 15-min user vs 24-h app caps** `P1` `[X-F10]`
  `POST /2/tweets` has both 100/15-min (user) and 10,000/24-h (app) limits with
  separate headers (`x-app-limit-24hour-*`). Both are tracked; refusal happens on
  whichever is exhausted, and the error names **which** window blocked the call.

- **RATE-7 — `retry-after` vs `x-rate-limit-reset` disagreement** `P1` `[new]`
  When both are present and disagree, the **later** time wins (conservative).

- **RATE-8 — A result carries its bucket's state** `P2` `[Q70]`
  After a call that reached X, `meta.rate_limit` is `{ remaining, reset_at }` of the call's own
  bucket, read from the tracked table. Of two current windows it is the one with fewer requests
  left; on a tie, the later reset. A window that has reset does not count. The field is absent
  when the call sent nothing (a local tool, a dry run, a refusal) or no current window is known,
  and `meta` is then what it was before. A table that cannot be read omits the field; it never
  fails a call that already succeeded.

## 5. COST — Pay-per-use credits & session budget

*(Pricing model per [X-platform review FINDING-1](reviews/02-x-platform-review.md):
credits, not tiers, for post-2026-02-06 developers.)*

- **COST-1 — Session credit budget is operator-set and model-immutable** `P1`
  `[ARCH-F3, DX-F4, X-F4]`
  `X_MCP_CREDIT_BUDGET` (USD per session) with `X_MCP_BUDGET_MODE=warn|hard`.
  There is **no** per-call override parameter in any tool schema. In `warn` mode
  results past 100 % carry `budget_warning`; in `hard` mode reads and writes fail
  with the typed `budget` error stating "operator-set limit; cannot be changed from
  within this session".

- **COST-2 — Unseeded budget state** `P1` `[QA-F2]`
  The budget never calls a usage API to seed. It starts at zero spend
  (state `unseeded` removed — session-scoped counting needs no seed) and counts
  the static per-endpoint cost table locally. Restart resets it; the docs state
  this is per-process, advisory accounting `[OPS-F10]`.

- **COST-3 — Per-call cost surfaces in results** `P1` `[X-F4]`
  Every result includes the estimated credit cost of the call (`cost_usd`) and the
  session running total, computed from the static cost table (e.g. $0.005/post
  read, $0.010/user read, $0.015/post create). Reads are priced **per resource
  returned** and writes per request ([01 §3.1](01-api-landscape.md)): the handler
  reports how many billable resources its response carried and the registry settles
  the reservation at `unit price × count`, so a search returning 100 posts costs
  $0.50, an empty page costs nothing, and a single-resource lookup is unchanged.
  A `usd` override (COST-4) is an absolute per-call price and is never multiplied.
  Because the count is unknowable before the response, the pre-flight reservation is a
  **ceiling**: a paged read holds `max_results × unit price` after clamping and the raw cap,
  or the default page size when the caller names none, and a batch lookup holds one resource
  per distinct reference. Where X documents no default page size, the tool sends its own on
  the wire, so the reserved and the requested size are always the same number. The settlement
  then refunds what X did not return. So a `hard` cap refuses a 1,000-user page it cannot
  cover before anything is sent, whatever the page would have returned. A paged read that X
  answered with an error settles to what was delivered, never under one resource; one that
  got no answer (timeout, dropped connection, cancellation) keeps the whole reservation, also
  when only the first attempt got none and the retry ended in an error. A
  settlement never refuses a call whose resources the platform already delivered.

- **COST-4 — URL-bearing post costs $0.20 — warn before spend** `P2` `[X-F4]`
  `post_create` detects URLs in `text`; when present, the result (and, in `hard`
  mode near the cap, the pre-flight refusal) states the $0.20 URL-post price
  distinctly from the $0.015 base price. Detection errs toward warning (any
  `http(s)://` or bare domain the platform would auto-link).

- **COST-5 — Boundary: warning at 90 %, error at 100 %** `P1` `[QA-48]`
  Tested exactly at the boundaries; the check-and-increment is atomic (CONC-2), so
  two interleaved calls at remaining ≈ 1 credit cannot both pass in `hard` mode.

- **COST-8 — `hard` mode without any cap is loud** `P1` `[gap analysis 2026-12]`
  `X_MCP_BUDGET_MODE=hard` limits nothing unless a session, daily or monthly budget is
  set. That combination is a startup warning (and a `doctor` `[warn] config` line), not a
  refusal; any one cap silences it.

- **COST-6 — Platform credit exhaustion (`402 credits-depleted`)** `P1→live`
  `[X-F1]`
  Documented since the X API changelog of 2026-12-02 (docs.x.com
  `x-api/fundamentals/response-codes-and-errors`): an exhausted pay-per-use credit
  balance answers `402 Payment Required` with problem type
  `https://api.x.com/2/problems/credits-depleted` and a structured `billing_url`
  (documented value `https://console.x.com`). A 402 maps to `billing` on its status
  alone; a credits/enrollment-related 403 still maps to `billing` by type and keywords.
  `billing_url` is surfaced in `data` only when it parses as an https URL on exactly
  `x.com` or `console.x.com` (no userinfo, no port) — any other value is dropped. The fixture is authored to the
  documented shape; **a live capture is still owed (H2)** before it is locked.

- **COST-7 — 3M posts/month hard read cap** `P3` `[X-F1]`
  The platform cap is documented in the operator docs and surfaced verbatim when
  hit (as `billing`); the server does not attempt to pre-track it (monthly state
  needs persistence the design deliberately omits).

- **COST-9 — Platform spending cap (`spend-cap-reached`)** `P1→live`
  X's OpenAPI document (2.175) declares the problem type
  `https://api.x.com/2/problems/spend-cap-reached` without naming its status. It maps to
  `billing` on its type under any status, with a message that points at the Developer Console
  cap: as a plain 429 it would be reported as a rate limit to wait out. Not yet seen live.

- **COST-10 — A call above the per-call ceiling is refused** `P1` `[Q69]`
  With `X_MCP_MAX_CALL_COST` set, a read or a write whose estimate is above it fails with the
  typed `budget` error under `warn` and `hard` alike. Nothing is sent, and neither the session
  budget nor the ledger moves. The message names the estimate, the ceiling and the way out (ask
  for less in one call), not the setting (Q95, SEC-F10). An estimate exactly at the ceiling passes.

- **COST-11 — The ceiling compares the worst case the budget would reserve** `P1` `[Q69]`
  The full page of a list or search (after clamping, or the default size), every distinct
  reference of a batch lookup, every post of a thread, the URL price of a post with a link, the
  flat price of a bulk bookmark. There is no second price table. A local tool costs $0 and is
  never refused. A settlement never applies the ceiling: the answer has already been delivered.

- **COST-12 — Where the ceiling sits in the pipeline** `P1` `[Q69]`
  After policy, the local write checks, the rate-limit preflight and the write-rate cap, whose
  slot is handed back; before a sign-in, a confirmation question and the charge. A dry run
  reports the same refusal.

- **COST-13 — Off unless set, and only the operator sets it** `P1` `[Q69]`
  Unset or empty: results and `tools/list` are byte-identical to a server without the setting.
  Zero, a negative or a non-numeric value stops the server at startup. No tool input raises it.
  It is not a cap on spend: it neither turns the ledger on nor silences COST-8.

## 6. POL — Policy matrix

- **POL-1 — Generated full-matrix test** `P1` `[QA-41]`
  Every (tool × preset × override) combination is exercised from the registry as
  data — a tool missing classification fails the suite structurally `[ARCH-F2]`.

- **POL-2 — Deny always beats allow** `P1` `[QA-42]`
  `X_MCP_POLICY_DENY` wins over `X_MCP_POLICY_ALLOW` and over the preset, for every
  cell, including within the same call's resolution.

- **POL-3 — Override precedence for `write:dm` is explicit** `P1` `[QA-F4]`
  Resolution (ratified): `X_MCP_POLICY_ALLOW="write:dm"` **can** enable DM sends on
  any preset — the "never below `full`" prose in docs/03 is reworded to "not in any
  preset below `full`; reachable only by explicit operator override". Deny still
  wins over the override.

- **POL-4 — `read:dm` is not in the default preset** `P1` `[SEC-F2]`
  The `read-only` preset's `read:*` wildcard **excludes** `dm`. DM reads require an
  explicit opt-in cell (`X_MCP_POLICY_ALLOW="read:dm"`) in any preset.

- **POL-5 — Destructive classifications are consistent** `P1` `[SEC-F5/F9, DX-F8]`
  `block_create` (or merged `block_set`) is `destructive:social-graph`;
  `list_delete` is `destructive:content`. A registry test asserts the catalog
  matches the taxonomy definitions so this cannot drift.

- **POL-6 — Invalid policy cells refuse startup** `P1` `[QA-44]`
  An unknown cell in preset name, `ALLOW`, or `DENY` (e.g. `write:dms`,
  `read-olny`) is a startup error listing the valid cells — never silently ignored.

- **POL-7 — Denied tools stay registered, annotated, and terminal** `P1`
  `[QA-46, DX-F6, SEC-F10]`
  Denied tools are registered with "(disabled by policy `<preset>`)" appended to
  the description. Their `policy` error carries `retryable: false, fix: "operator"`
  and — for `dm`, `destructive:*`, and `social-graph` cells — names the blocked
  cell **without** the unlock env var (no escalation recipe). Low-sensitivity cells
  may include the unlock hint. `X_MCP_HIDE_DENIED=1` removes denied tools from
  registration entirely.

## 7. PAGE — Pagination

- **PAGE-1 — Tokens are opaque and round-trip verbatim** `P1` `[QA-36]`
  `next_token` from a result is passed back as `page_token` unmodified; every list
  tool's `page_token` description states the bridge explicitly `[DX-F10]`.

- **PAGE-2 — Invalid or expired token** `P1` `[QA-37]`
  The API's rejection of a bad/expired pagination token maps to a typed
  `validation` error: "pagination token invalid or expired — restart from the first
  page". Never `api`.

- **PAGE-3 — `max_results` clamping honors per-endpoint floors** `P1` `[X-F5]`
  Bounds differ per endpoint (search 10–100/10–500, timelines 5–100,
  followers 1–1000, most engagement lists 1–100, quote_posts 10–100). Values are
  clamped into range **in both directions** — search `max_results: 5` becomes 10
  (the platform minimum) — and the result notes the effective value when it
  differs from the request.

- **PAGE-4 — Last page omits `next_token`** `P1` `[QA-39]`
  When the API returns no `next_token`, the rendered result omits it (never
  `null`), and includes `result_count` so the model can reason about paging cost
  `[DX-F10]`.

- **PAGE-5 — Exactly one HTTP request per list call** `P1` `[QA-40, QA-F12]`
  A mocked-dispatcher invariant test asserts no list tool ever issues more than one
  page request per call, regardless of parameters. Auto-pagination is a design
  refusal, enforced by test.

- **PAGE-6 — Timeline exclude flags** `P3` `[Q47]`
  `exclude_replies` and `exclude_reposts` on `x_timeline_home` and `x_timeline_user`
  become one comma-joined `exclude` value in X's vocabulary (`replies`, `retweets`).
  When neither is `true`, the parameter is absent and the request is byte-identical to
  one without the flags. The mentions endpoint declares no `exclude`, so
  `x_timeline_mentions` has no such input.

## 8. POST — Post creation & writes

- **POST-1 — Text passes through byte-identical** `P2` `[QA-22]`
  Unicode (NFC/NFD, ZWJ emoji, RTL) is sent exactly as provided — no normalization,
  no trimming beyond a whitespace-only rejection (`validation`). What the user
  wrote is what posts.

- **POST-2 — Weighted length is not reimplemented** `P2` `[QA-F6]`
  The server does not embed twitter-text. It performs a cheap advisory estimate
  (URLs count 23) and maps the API's authoritative 400 "too long" to `validation`
  with "text weighs ~N/280 — URLs count as 23 characters" `[DX-F12]`.

- **POST-3 — Duplicate content 403 is meaningful** `P2` `[ARCH-F6]`
  Maps to `forbidden` with "X rejected this as a duplicate of a recent identical
  post". Combined with POST-4 this is the ambiguity-resolution signal.

- **POST-4 — Timed-out `post_create` may have landed** `P2` `[ARCH-F6, QA-25]`
  The timeout error states: the post may exist; the safe probe is re-issuing the
  **identical** text — success means the original never landed, duplicate-403 means
  it did. Recovery guidance does not depend on paid timeline reads.

- **POST-5 — `post_delete` on an already-deleted post is success** `P2` `[ARCH-F6]`
  404 from DELETE is rendered as success with `already_deleted: true`. Deletion is
  idempotent from the agent's perspective.

- **POST-6 — Composite constraints are pre-validated** `P2` `[DX-F12, QA-26]`
  Poll × media mutually exclusive; ≤ 4 images or 1 video/GIF; poll
  `duration_minutes` ∈ [5, 10080]; `reply_settings` a closed enum. Violations are
  typed `validation` errors naming the conflict and the fix, before any HTTP call.

- **POST-7 — Reply/quote of a deleted or protected post** `P2` `[new]`
  The API's 400/403 maps to `not-found` ("target post deleted or protected — verify
  the id/URL") or `forbidden` respectively, never generic `api`.

- **POST-8 — Batch lookup edge sizes** `P1` `[QA-27]`
  101 ids → `validation` before HTTP (limit 100). 1 id → still the batch endpoint,
  one request. Duplicate ids are de-duplicated before sending.

- **POST-9 — Thread partial failure guidance** `P2` `[DX walkthrough A]`
  A failed `post_create` with `reply_to_id` adds: "posts already created in this
  sequence remain live; resume by replying to the last successful id".

- **POST-10 — Non-summoned reply refusal** `P2` `[new]`
  On self-serve access X allows a programmatic reply only when the original author
  summoned the replier (@mention or quote; platform changelog 2026-02-23). The 403
  on a create with `reply_to_id` maps to `forbidden` naming the rule, never the
  generic refusal text. Detection matches the reported refusal wording ("not been
  mentioned or otherwise engaged", "summoned"); the body is not yet captured.

- **POST-11 — Video longer than the account allows** `P2` `[new]`
  X checks video duration at post creation, not at upload (platform changelog
  2026-09-01). The 403 "not allowed to post a video longer than N minutes" maps to
  `forbidden` saying the attached video exceeds the account's allowed duration.

- **POST-12 — Thread posts with media** `P2` `[Q20]`
  A thread post is a bare text (the original form; it sends exactly the body it always did)
  or `{text, media_ids?, paid_partnership?, made_with_ai?}`. `media_ids` follows `x_post_create`: 1-4 uploaded
  ids, the platform enforcing "4 images or 1 video/GIF". Other `x_post_create` options
  (poll, quote, reply settings) are not thread-post keys and are refused. The schema checks
  every post before the first one is sent, so a bad seventh post is a `validation` error
  naming `posts.6` and the failing field, before any charge or request. The dry run shows each
  post's media; after a mid-thread stop, resuming passes the remaining posts unchanged,
  media included.

- **POST-13 — `made_with_ai` disclosure** `P2` `[Q20]`
  `made_with_ai` (OpenAPI 2.175 `CreatePostsRequest`, "Disclose that the tweet contains
  AI-generated media") is an optional boolean on `x_post_create` and on each thread post. It
  is sent only when `true` (`false` is omitted, like `paid_partnership`). It is per post, not
  thread-wide: it describes the media of the post it is set on. X documents no rule tying it
  to `media_ids`, so it is not refused without media; the platform decides.

- **POST-14 — Thread media in the audit and the confirmation** `P2` `[Q20]`
  The audit `target` of a thread records its media ids one level down as `posts.media_ids`
  (ids only; post text is never recorded, AUDIT-3). The confirmation question (CONFIRM-8)
  shows an object post as its JSON, with invisible code points escaped like any other
  argument.

- **POST-15 — `paid_partnership` disclosure in a thread** `P2` `[Q39]`
  `paid_partnership` is an optional boolean on each thread post, as on `x_post_create`, and
  is sent only when `true`. It labels only the post it is set on: the server neither spreads
  it to the rest of the thread nor warns about the unlabelled posts, so a caller that wants
  the whole thread labelled sets it on every post. The dry run and the confirmation show it.

## 9. MEDIA — Media upload *(Phase 3)*

- **MEDIA-1 — v2 dedicated paths only** `P3` `[X-F6]`
  `POST /2/media/upload/initialize` → `…/{id}/append` (segments < 5 MB) →
  `…/{id}/finalize`; `GET /2/media/upload` for STATUS. v1.1 paths (retired
  2025-06-09) never appear. `media_category` is a closed enum.

- **MEDIA-2 — Chunk boundary sizes** `P3` `[QA-29/30]`
  A file exactly at a chunk multiple produces no empty trailing APPEND. A zero-byte
  file is `validation` before INIT. Files over the per-type size cap are refused
  locally with the cap stated.

- **MEDIA-3 — Upload and processing are separate tool calls** `P3` `[ARCH-F7]`
  `media_upload` returns after FINALIZE with `{media_id, processing_state}`;
  `media_status` polls STATUS (fast calls the agent loops on). Video processing
  never blocks a single tool call past client timeouts. `alt_text` is an optional
  `media_upload` param (no separate metadata tool) `[DX table]`.

- **MEDIA-4 — Failed processing state** `P3` `[QA-32]`
  STATUS `failed` renders a typed `api` error carrying the platform's failure
  reason; the `media_id` is reported as unusable.

- **MEDIA-5 — Path escapes are impossible** `P3` `[SEC-F6, QA-33]`
  `X_MCP_MEDIA_DIR` is **required** for `media_upload` (default-deny). The path is
  resolved with `realpath` after symlink resolution, must land inside the media
  dir, the final component is opened `O_NOFOLLOW`, and magic-byte sniffing and
  upload read the **same file descriptor** (no TOCTOU swap). After the open, the
  path must still resolve inside the media dir and to the opened file, so a parent
  directory swapped for a symlink between the check and the open is refused too.
  `../` traversal and symlinks out of the dir are `validation` errors.

- **MEDIA-6 — Magic-byte vs extension mismatch** `P3` `[QA-34]`
  A `.png` that is not a PNG is refused locally (`validation`, naming both the
  claimed and sniffed types). The sniffed type wins for `media_category` selection.

- **MEDIA-7 — Cancellation mid-APPEND** `P3` `[ARCH-F7]`
  MCP cancellation aborts the in-flight APPEND via `AbortSignal`; no FINALIZE is
  sent; the error notes the partial upload will expire server-side.

- **MEDIA-8 — Direct Message media categories** `P3` `[Q21]`
  `media_category` also accepts `dm_image`, `dm_gif` and `dm_video` (OpenAPI 2.175
  `InitializeMediaUploadRequest`), the categories docs.x.com prescribes for media sent in
  a DM; `amplify_video` and `subtitles` stay refused by the enum. Without an explicit
  category the default stays the Post one derived from the sniffed type, never a `dm_*`
  one. The size cap is the one of the category actually sent (DM caps on docs.x.com:
  image 5 MB, GIF 15 MB, video 512 MB on a default account), so an explicit category is
  measured against its own limit and an over-cap file is refused before INIT. A `dm_*`
  upload keeps the `write:content` cell: it sends nothing to anyone, and the DM that
  attaches it still needs `write:dm`, which no preset grants.

- **MEDIA-9 — Category that does not fit the file** `P3` `[Q38]`
  An explicit `media_category` the sniffed type cannot be sent as is refused before INIT
  (`validation`, naming the type, the category and the ones that fit), and the call costs
  nothing. PNG, JPEG and WebP fit only `*_image`; a GIF fits `*_gif` and `*_image`; a video
  fits `*_video` and `*_gif`. The two overlaps are documented by X (GIF is a supported image
  format; "MP4-as-GIF") and stay allowed. Post against DM is not checked here: the upload
  cannot know what will attach it.

## 10. DM — Direct messages *(Phase 3, redesigned)*

- **DM-1 — No conversations-list pretense** `P3` `[X-F2]`
  v2 has no list-conversations endpoint. The package exposes exactly the three
  DM-event lookups (all events / by conversation / with participant). No tool named
  or described as "list conversations" exists.

- **DM-2 — 30-day retention is surfaced** `P3` `[X-F2]`
  Every DM read result carries `note: "X returns at most the last 30 days of DM
  events"` so the model never presents the window as complete history.

- **DM-3 — DM renders are minimized** `P3` `[SEC-F7/T14]`
  The compact DM shape returns ids, timestamps, and participants; message **bodies**
  require an explicit `include_text: true` param. Bodies and sender display names
  get the strongest untrusted-content treatment (REND-6).

- **DM-4 — `dm_send` failure modes** `P3` `[new]`
  Sending to a user who doesn't follow / has DMs closed → `forbidden` with the
  platform reason; the 1,440/24-h cap is tracked as a RATE-6-style window.
  Since X's 2026-10-26 change the 403 problem `type` names the refusal
  (`https://api.x.com/2/problems/dm-…`). The mapper reads the slug into
  `data.refusal` and picks the class from it: `dm-*-not-found` → `not-found`,
  `dm-rate-limited` → `rate-limit`, `dm-sender-*` → `forbidden` with
  `fix: operator` (only the account owner can change it), content refusals
  (`dm-bad-*`, `dm-text-*`, `dm-duplicate`, …) → `forbidden` "fix the message",
  `dm-safety-*` → `forbidden` "do not resend or reword", and recipient-side
  refusals → `forbidden` "resending will not help". The slug check runs before the
  billing/scope keyword heuristics. An unexplained refusal keeps `about:blank`
  and the generic `forbidden` mapping, with no `refusal` key.

- **DM-5 — One media attachment on `dm_send`** `P3` `[Q21]`
  `x_dm_send` takes an optional `media_id`, sent as `attachments: [{"media_id": …}]` on
  both send routes (conversation and participant) and in the dry-run preview. X supports
  one attachment per message, so the field is a single id, not an array. `text` becomes
  optional when `media_id` is set (X requires at least one of the two); a send with
  neither, or a `media_id` that is not 1–19 digits, is a `validation` error in the
  schema, before any budget charge. The confirmation question names the `media_id`; the
  audit event records it as a target id and never the text.

- **DM-6 — Encrypted X Chat messages are out of reach, and the results say so** `P3` `[Q45]`
  The `/2/dm_*` endpoints carry unencrypted messages only. From 2027-01-01 00:00 UTC (for
  some chats earlier) new messages in a 1:1 chat between two accounts that both have X Chat
  keys are encrypted and leave these endpoints. Every DM read page (empty ones too) says so in
  `note`, `x_dm_send` says so in `summary`, and a send that X refuses with a 4xx mapped to
  `forbidden`, `not-found` or `api` carries the same sentence at the end of its message, with
  class, `fix`, `retryable` and `data` unchanged. A 5xx or a transport failure keeps its NET-4
  text, and `auth` and `rate-limit` errors are not touched. No request changes and there is no
  extra call. How X answers a legacy send into an encrypted chat is undocumented.

## 11. REND — Rendering & partial results

- **REND-1 — Zero results render explicitly** `P1` `[DX-F3]`
  v2 omits `data` entirely on empty result sets. The render is
  `{result_count: 0, note: "no matching results"}` — never an empty object, never
  an error. An empty page whose 200 carried `errors[]` is not a zero-results case:
  it gets a distinct "requested resource unavailable, see `missing[]`" note instead
  (REND-2).

- **REND-2 — Partial failures surface as `missing[]`** `P1` `[ARCH-F5]`
  200-with-`errors[]` responses (deleted/suspended/protected items in batch or
  single lookups, and paginated reads) render successful items plus
  `missing: [{id, reason: "deleted" | "suspended" | "protected" | …}]`. An agent
  asking for 100 posts and receiving 87 always sees why. A single lookup with nothing
  to render (e.g. `x_list_get` on a missing or foreign private list) fails as a typed
  `not-found` carrying the reason, instead of rendering an empty object.
  A paginated page that carried only `errors[]` renders `result_count: 0` +
  `missing[]` + an "unavailable" note — never the REND-1 zero-results note, which would
  hide why nothing came back.

- **REND-3 — Long posts are never silently truncated** `P1` `[ARCH-F11, DX-F3]`
  `post-compact` includes `note_tweet`; render prefers `note_tweet.text` over
  `text`. When full text is unrecoverable, `truncated: true` is set. Reposts join
  the referenced tweet's full text where available.

- **REND-4 — Every rendered post has a canonical `url`** `P1` `[DX-F3]`
  `https://x.com/i/status/<id>` (handle-free canonical), reads and writes alike, so
  models cite instead of fabricating URLs.

- **REND-5 — Degraded `includes`** `P1` `[QA-52]`
  Missing expansions (author object absent for a returned post) degrade per-field
  (`author: {id}` only) — never a crash, never dropping the whole item.

- **REND-6 — Untrusted-content handling applies to all third-party text** `P1`
  `[SEC-F8]`
  The untrusted-content `note` marks every result carrying third-party text —
  including bios, display names, handles, and DM bodies, not just list/search.
  Every invisible code point (Unicode `Default_Ignorable_Code_Point`: zero-width,
  bidi override/isolate, tag characters U+E0000–E007F, variation selectors except a
  single U+FE0E/FE0F, blank fillers) is stripped from **inbound** third-party text
  (never from the user's own outbound text — POST-1); individual free-text fields are length-capped
  with an explicit truncation marker. The note is per-result, not per-item.

- **REND-7 — Third-party text never appears in error messages** `P1` `[QA-54]`
  A secret-and-content sentinel test sweeps every error path: no post text, DM
  text, bio, or token material in any thrown error or log line `[QA-F11]`.

- **REND-8 — Identifier resolution on input** `P1` `[DX-F2]`
  Every user param accepts numeric id, `handle`, or `@handle` (resolved via
  `users/by/username`, cached per process); every post param accepts a bare id or a
  full `x.com`/`twitter.com` status URL. Self-scoped tools default `user` to
  `"me"`. Resolution failures are `not-found`, naming the input form tried.

- **REND-9 — Timestamps are ISO 8601 UTC everywhere** `P1` `[DX-F3/F9]`
  Renders never emit epoch or locale forms. Inbound `end_time` values are clamped
  server-side to ≥ 10 s in the past (v2 quirk) instead of surfacing a 400.

- **REND-10 — `raw: true` is capped** `P1` `[DX-F11]`
  With `raw: true`, `max_results` is capped at 25. The raw payload is the exact API
  JSON including `includes`/`meta`. A raw read with **no** `max_results` still sends one
  — 10, the smallest X default and the largest per-endpoint minimum — because the API's
  own default is 100 on the social-graph, engagement and list endpoints and would breach
  the cap (`rawMaxResults`).
  The cap is applied silently. The original wording, "a warning is logged", predates the log
  layer and named a sink the operator rarely watches; the Q22 log layer (§6 of docs/04) records
  requests, not tool arguments, so the cap writes no line either. A per-result note would
  have had to ride on `data`, breaking the
  byte-for-byte guarantee this rule exists to give (T-320 F10). What a `raw` read *does*
  always carry is the REND-6 untrusted-content warning, on `summary` (see `rawSummary`).

- **REND-11 — Structured content parity** `P3` `[new]`
  When tool `outputSchema`/`structuredContent` (MCP spec 2025-06) is adopted
  (roadmap WP-3.8), the structured payload and the text content are generated from
  the **same** render object and can never diverge; output schemas join the public
  API under the semver rules.

- **REND-12 — Opt-in field groups (`include`)** `P3` `[Q48]`
  Without `include`, or with an empty list, the request, the result and the price are
  byte-identical to a tool that has no such parameter. An unknown group is refused by the
  schema: no charge, no request. A repeated group counts once, and no value is sent twice in
  one selector (X declares the lists unique). `raw: true` returns the added fields. A post
  with nothing to show for any group has no `extra` key.

- **REND-13 — The `poll` group** `P3` `[Q48]`
  Options come in ballot order; labels are third-party text and are sanitized (REND-6). A
  field X withholds is left out. A poll id without its expansion object, or a null
  `poll_ids`, gives a post without `extra.poll`, never an error (REND-5).

- **REND-14 — The `conversation` group** `P3` `[Q57]`
  `conversation_id` is the root post's id, so on the root it equals the post's own id.
  `in_reply_to_user_id` is the author of the parent post the default request already expands;
  the user expansion of that name returns a user, which X prices, and is never requested. A
  parent X did not return (deleted, protected) leaves the key out (REND-5).

- **REND-15 — The `relationship` group** `P3` `[Q59]`
  X answers it for the account that signs the request, so under an app-only token the schema
  refuses the group: no charge, no request. A lookup without the group still works there.
  Values are passed on as X sent them and never interpreted: an unknown `connection_status` is
  kept as sanitized text, an empty list stays empty, and an absent field is left out, not
  reported as `false`.

## 12. NET — Network & parser failures

- **NET-1 — Non-JSON error bodies** `P1` `[QA-F10]`
  HTML from an intermediary (Cloudflare 502), truncated JSON, or an empty body maps
  to typed `api`/`network` errors with the status code — never a JSON.parse crash,
  and never raw HTML in the error message.

- **NET-2 — Connection failures are distinguished** `P1` `[QA-F10]`
  `ECONNRESET` mid-body, connect timeout, and read timeout all map to `network`
  with distinct `detail` values; for write calls the POST-4 ambiguity text is
  attached.

- **NET-3 — GET retry policy is bounded** `P1` `[QA-19]`
  Idempotent GETs retry exactly once on 5xx/network failure; writes never retry.
  The mocked dispatcher asserts total request counts.

- **NET-4 — 5xx on writes** `P2` `[new]`
  A 5xx on a write surfaces immediately with the ambiguity note (the request may
  have been applied before the error) — same contract as POST-4.

## 13. CONC — In-process concurrency

- **CONC-1 — Refresh single-flight** `P2` `[QA-F13]`
  See AUTH-2/3/4. Test: N concurrent 401-triggering calls → one token-endpoint
  request, all N succeed with the new token.

- **CONC-2 — Budget check-and-increment is atomic** `P1` `[QA-51]`
  Two interleaved calls at remaining ≈ 1 credit: in `hard` mode exactly one
  proceeds. The counter is a synchronous check-and-reserve, not check-then-spend.
  The same holds for pages: with several paged reads in flight at once, each holds its
  whole page (COST-3), so only as many proceed as the remaining budget covers in full.

- **CONC-3 — Rate-limit table updates don't interleave destructively** `P1` `[new]`
  Concurrent responses for the same endpoint-class update the tracked window
  last-reset-wins by reset timestamp (never older data overwriting newer).

- **CONC-4 — Two processes sharing a token file** `P2` `[SEC-F1]`
  The two-manager interleaving test (shared tmp file, interleaved refreshes)
  asserts no lockout and no double refresh of the same token.

## 14. MCP — Protocol & process lifecycle

- **MCP-1 — stdout carries only JSON-RPC** `P1` `[QA-58/59]`
  A spawn smoke test through the CJS bin at the most verbose log level asserts every
  stdout byte parses as JSON-RPC frames. All logging is stderr.

- **MCP-2 — InMemoryTransport integration layer** `P1` `[QA-F1]`
  `tools/list` and representative `tools/call` round-trips run against the real
  server object over InMemoryTransport — schemas, annotations, and instructions are
  asserted at the protocol level, not the unit level.

- **MCP-3 — stdin EOF means exit** `P1` `[new]`
  When the client dies and stdin closes, the server exits promptly and cleanly (no
  orphan processes accumulating per Claude Desktop restart). SIGINT/SIGTERM also
  exit cleanly; an EPIPE writing to a dead client does not produce a crash loop.

- **MCP-4 — Tool annotations match classification** `P1` `[ARCH-F2, DX-R3]`
  `read:*` → `readOnlyHint: true`; `destructive:*` → `destructiveHint: true`;
  idempotent merged `*_set` tools → `idempotentHint: true`; read-only tools keep
  an explicit `destructiveHint: false`. `openWorldHint` is left out (spec default
  `true`) except on tools that declare `false` (local-state reads), which keep it
  (Q08, review 13 H2). Generated from the registry, asserted by test.

- **MCP-5 — Server `instructions` carry the conventions** `P1` `[DX-R2]`
  The initialize response's `instructions` string states: accepted identifier
  forms, the `page_token`↔`next_token` bridge, `raw` semantics/cost, the policy
  model in one sentence, and "call `auth_status` first in write sessions".

- **MCP-6 — Ancient-Node launcher guard** `P1` `[OPS-F1]`
  The CJS bin on Node < 22 (the `engines` floor) prints a human-readable version message (no
  SyntaxError); the `launcher-node12` CI probe asserts it.

- **MCP-7 — Cancellation aborts in-flight HTTP everywhere** `P3` `[ARCH-F7 generalized]`
  MCP cancellation propagates an `AbortSignal` to the in-flight HTTP request on
  **every** tool, not just media: the request is torn down, no retry fires, and for
  writes the POST-4 ambiguity note applies (the platform may already have applied
  the write). Retagged P2 → P3 on 2026-07-31 (exit-gate-2 audit, T-214): the
  roadmap builds generalized cancellation in WP-3.8/T-311 — the original tag
  predated that scheduling.

- **MCP-8 — Parallel tool calls from one client** `P1` `[new]`
  MCP clients may issue concurrent `tools/call` requests. All shared state (budget
  counter, rate-limit table, identifier-resolution cache, token manager) is safe
  under interleaving (CONC-1…4); no per-request global mutable context exists. An
  InMemoryTransport test drives overlapping calls.

- **MCP-9 — Handshake and cancellation facts the SDK owns** `P1` `[new]`
  The server delegates version negotiation, unknown methods and cancellation to the
  SDK, so an SDK bump can change them without a change in `src/`. Pinned over raw
  frames: the exact list of supported protocol versions; each one is echoed and gets
  the full tool list; an unknown version gets the newest one, not an error; a method
  behind an unadvertised capability is `-32601` and the session survives; on a server
  connected straight to a transport a `server/discover` probe for 2026-07-28 is `-32601`
  and a following `initialize` connects (the shipped stdio entry answers that probe, §28); `notifications/cancelled` tears down the in-flight HTTP request and the
  session stays usable.

- **MCP-10 — The conversation prompt takes a post reference and nothing else** `P1` `[Q58]`
  `x_conversation_summary` refuses a `post` that is not a post id or status URL with
  `-32602`, and only the numeric id reaches the prompt text, so neither a query operator nor
  an instruction can ride in on it. The text states the price of its two reads before them,
  asks for one search page, says that recent search reaches 7 days back, carries the
  untrusted-content step and names no tool beyond `x_post_get` and `x_search_recent`.

## 15. PLAT — Cross-platform

- **PLAT-1 — Windows rename semantics** `P2` `[OPS-F5, QA checklist]`
  Atomic tmp+rename works when no reader holds the file open; rename-over-open-file
  failures on win32 are retried briefly, then surfaced as `auth` (persist failed —
  rotated token in memory is still used, and the error instructs checking the
  path). The rotation/locking suite **runs on the Windows CI leg**, not skipped.

- **PLAT-2 — POSIX-only checks degrade explicitly on win32** `P2` `[OPS-F5]`
  `0600` checks and `O_NOFOLLOW` behaviors have explicit win32 branches (skip with
  a one-time warning / nearest equivalent), each with its own test.

- **PLAT-3 — Path handling** `P1` `[OPS-F5]`
  Backslash paths, drive letters, and `%APPDATA%` defaults work; no hardcoded `/`
  joins. CFG-1/CFG-2 tests run on the Windows leg.

- **PLAT-4 — System sleep/resume** `P2` `[new]`
  After a laptop resume, elapsed-time assumptions break: eager-refresh scheduling
  and rate-limit windows are recomputed from the injected Clock **on next use** —
  no long-lived timers that fire late and act on stale state. The reactive 401 path
  and response headers remain authoritative after wake.

## 16. DRIFT — API drift & platform volatility

- **DRIFT-1 — Unknown response fields are ignored** `P1` `[new]`
  New fields appearing in v2 payloads never break parsing (forward-compatible
  parsers; no closed-object validation on responses).

- **DRIFT-2 — Unknown error codes degrade to `api` with platform detail** `P1`
  `[ARCH-F5]`
  The platform `title`/`detail` pass through (minus third-party text — REND-7);
  the `forbidden` class carries platform-refusal semantics distinct from
  unexpected `api`.

- **DRIFT-3 — Invalid operators are pre-flagged** `P1` `[X fact-check]`
  The X web-search spellings `min_faves`/`min_retweets` are not valid X API operators
  (X answers 400); query pre-validation rejects them with "web-search operator the X API
  rejects" and points to `min_likes`/`min_reposts` — not sent to burn a paid read.
  `min_likes`/`min_replies`/`min_reposts` were removed on 2026-01-19 and restored on
  2026-05-04 (search moved to a new index), so they are accepted again (platform
  fact-check 2026-10-01, [review 11](reviews/11-platform-fact-check-2026-10-01.md)).

- **DRIFT-4 — Fixtures carry provenance and are re-fact-checked** `P1` `[QA-F5]`
  Every fixture records source + capture date (`test/fixtures-provenance.test.ts`), the live
  drift probe ([14-live-testing.md](14-live-testing.md) §5) compares the recordable ones with
  real responses, and each phase boundary re-runs the platform fact-check
  (`https://docs.x.com/x-api/llms.txt`) per the roadmap's standing task `[X-rec 8]`.

- **DRIFT-5 — Renamed response fields are read under both names** `P1`
  X's OpenAPI document (2.175) declares response fields only under their "post" names:
  `repost_count`, `post_count`, `total_post_count`, `referenced_posts`, `note_post`,
  `includes.posts`. Each is read next to its "tweet" name, the new one first, so counts,
  long-form text and reply/quote links survive the switch whenever it happens. The daily
  project usage is read both as the documented `{project_id, usage[]}` object and as a bare
  array. Tool output keeps its own field names, and `raw: true` stays verbatim.

- **DRIFT-6 — Success fixtures conform to X's OpenAPI document** `P1`
  Every success fixture is checked against the response schema X declares for its operation:
  a wrong type, a missing required field or an undeclared field fails
  `test/fixtures-schema.test.ts`. The schemas are a committed extract, regenerated by hand
  with `scripts/fixtures-schema.mjs`; the test never touches the network. The DRIFT-5 names
  are translated first, and fields only X's reference pages show are listed in the test.

- **DRIFT-7 — Requests conform to X's OpenAPI document** `P1`
  Every request the endpoint modules build is checked against the path, query parameters and
  JSON body X declares for its operation: an undeclared name, a value outside an enum, pattern
  or bound, or a missing required parameter fails `test/request-contract.test.ts`. An endpoint
  function without an entry in the test fails too. The names X's document lists differently
  (`tweet.fields`, `note_tweet`, `referenced_tweets`, …) are an allowlist with a reason each;
  an entry no request needs any more fails, so the list shrinks when a name is changed.

- **DRIFT-8 — The live API minor version is visible** `P2` `[Q50]`
  X names the version that served a response in its `api-version` header
  (<https://docs.x.com/x-api/fundamentals/versioning>). The last one seen is `api_version` in
  `x_auth_status`, and `doctor --connect` prints the one its probe got. A version newer than the
  one the fixtures were checked against (2.175, equal to the version of the committed OpenAPI
  extract) adds a warning to `note` and a `[warn]` line; it never fails a call or the run.
  Versions compare as numbers. The header is untrusted: anything but a short `<major>.<minor>`
  counts as absent. The server requests and pins no version.

## 17. BKF — Bookmark folders *(Q10, Phase 4)*

Platform fact-check 2026-11-20 (docs.x.com `get-bookmark-folders`, `get-bookmarks-by-folder-id`
and the official OpenAPI spec 2.175). `[Q10]` = the Q10 bookmark-folders item (OD-4,
[review 12](reviews/12-platform-fact-check-2026-11-15.md) §6). All fixtures are hand-written,
pending the H2 live capture.

- **BKF-1 — Folder posts are post ids only** `P3` `[Q10]`
  `GET /2/users/:id/bookmarks/folders/:folder_id` returns `data[]` of `{id}` and takes
  no `fields`/`expansions`, so `x_bookmark_folder_posts` is a separate tool (not a
  `folder_id` on `x_bookmarks_list`, whose items are full compact posts). Each item is
  `{id, url}`; ids carry no third-party text, so the page has no untrusted-content note.

- **BKF-2 — No `meta` is the final page** `P3` `[Q10]`
  Neither folder read documents a `meta` object. A response without `meta.next_token` is
  the last page — never an error; when X does send `meta.next_token`, it passes through as
  `next_token`. `page_token` rides the wire as `pagination_token` (PAGE-1) and
  `max_results` is clamped into 1-100 (PAGE-3).

- **BKF-3 — Malformed folder input is refused before any charge** `P3` `[Q10]`
  A `folder_id` that is not 1-19 ASCII digits, and a folder `name` that is empty, blank or
  longer than 25 characters, fail in the zod schema — the budget is never checked and no
  request is sent (charge-before-refuse).

- **BKF-4 — Folder names are untrusted user text** `P3` `[Q10]`
  Names are sanitized (bidi overrides and zero-width characters stripped, capped at the
  name field length) and the folder page carries the untrusted-content note (REND-6).

- **BKF-5 — A create without `data` still reports success** `P3` `[Q10]`
  `POST /2/users/:id/bookmarks/folders` (in the OpenAPI spec only, not in the docs page
  index) answers `201 {data: {id, name}}`. A 2xx without `data` (DRIFT-1) still created
  the folder: the result carries `folder_id: ""` and the requested (sanitized) name.

- **BKF-6 — Unpublished folder pricing is billed conservatively** `P3` `[Q10]`
  No pricing row exists for any folder endpoint, and Owned Reads lists only
  `GET /2/users/:id/bookmarks`. The folders read bills as `r:list` and the folder-posts
  read as `r:post` (per resource, never `owned`); the create bills at the "Bookmark"
  write rate (`w:action`, `BOOKMARK_USD`). An advisory budget must never under-count.

Platform fact-check 2026-12-26 for the cases below (docs.x.com `create-bookmark`, the pricing
page and the OpenAPI spec 2.175): `POST /2/users/:id/bookmarks` takes `tweet_id` or
`tweet_ids` (1-25), and an optional `folder_id` that applies to every post in the request.

- **BKF-7 — Bad bookmark combinations are refused before any charge** `P3` `[Q46]`
  `x_bookmark_set` takes exactly one of `post` and `post_ids`. An empty list, more than 25
  posts, a reference that is not a post id or URL, a malformed `folder_id`, and `post_ids` or
  `folder_id` with `remove` (X's delete route takes one post and no folder) all fail in the
  zod schema: no budget check, no request.

- **BKF-8 — A bulk add accounts for every post** `P3` `[Q46]`
  X answers 200 even when some posts were not saved. Duplicates collapse after id/URL
  normalization; then each post is either in `items` (X's `data`) or in `missing` with a
  reason (X's `errors`, keyed by `tweet_id`). A post X mentions in neither is `unavailable`,
  never assumed saved. Only a 2xx with neither `data` nor `errors` counts as success for all
  (DRIFT-1), as for a single post.

- **BKF-9 — A bulk add is billed once** `P3` `[Q46]`
  The pricing page lists "Bookmark" per request, and the endpoint page says billing and rate
  limits apply per HTTP request. The call charges `BOOKMARK_USD` once, and the write-rate
  guard counts one write (unlike a thread, where each post is a request). Not yet confirmed
  against a live invoice.

## 18. NEWS — News stories *(Q11, Phase 4)*

Platform fact-check 2026-11-20 (docs.x.com `x-api/news` introduction, `search-news`,
`get-news-stories-by-id`, the rate-limits page and the OpenAPI spec 2.175). `[Q11]` = the
Q11 news item (owner go 2026-11-20, [review 13](reviews/13-context-budget-headroom-2026-11-19.md)
§6 Q4). Both endpoints are generally available, take an app-only bearer or a user token and
need only the existing `tweet.read users.read` scopes (OD-7). All fixtures are hand-written,
pending the H2 live capture.

- **NEWS-1 — News search is one page** `P3` `[Q11]`
  `GET /2/news/search` documents no `pagination_token` and no `meta.next_token`, so
  `x_news_search` takes no `page_token` (refused as an unknown key) and never returns a
  `next_token`. `max_results` is clamped into 1-100 with a note (PAGE-3); `raw: true`
  caps the wire at 25 like every other raw read (REND-10).

- **NEWS-2 — Locally-invalid news input is refused before any charge** `P3` `[Q11]`
  An empty or over-2,048-character `query`, a `max_age_hours` outside 1-720 or not an
  integer, and a `news_id` that is not 1-19 ASCII digits (a URL included) fail in the zod
  schema — the budget is never checked and no request is sent (charge-before-refuse).

- **NEWS-3 — Two names for the update time** `P3` `[Q11]`
  The spec's News object names the field `updated_at`; the docs' introduction example and
  changelog show `last_updated_at_ms` (an ISO string despite the name). Both map to the
  compact `updated_at`, normalized to ISO-8601; `updated_at` wins when both are present.

- **NEWS-4 — Story text is untrusted third-party text** `P3` `[Q11]`
  `name`, `summary`, `hook`, `category` and `disclaimer` are sanitized (bidi overrides
  and zero-width characters stripped, capped per field) and every result carries the
  untrusted-content note (REND-6); a field that sanitizes to nothing is omitted.
  Source post ids that are not 1-19 digits are dropped from `post_ids`.

- **NEWS-5 — Unpublished news pricing is billed per story** `P3` `[Q11]`
  No pricing row exists for either news endpoint. The reads bill as `r:post` per story
  returned — the rate X charges for the `news.new` webhook event — so a search settles at
  `data.length` units (an empty page is free) and a lookup at one. An advisory budget must
  never under-count.

- **NEWS-6 — `contexts` and `keywords` are raw-only** `P3` `[Q11]`
  The spec types both as free-form objects with no documented shape, so the compact story
  leaves them out; `raw: true` returns the exact envelope, both included.

- **NEWS-7 — A data-less lookup is `not-found`** `P3` `[Q11]`
  `GET /2/news/:id` for an unknown or expired story answers `200` with `errors[]` and no
  `data`. `x_news_get` fails with a typed `not-found` error carrying only the X error kind,
  never X's free-text `detail`.

## 19. ART — Articles *(Q12, Phase 4)*

Platform fact-check 2026-11-20 (docs.x.com changelog entry "Jun 11, 2026 — Articles draft
and publish endpoints", the `x-api/articles` introduction, `create-draft-article`,
`publish-article` and the media-upload category list). `[Q12]` = the Q12 Articles item
(owner go 2026-11-20, [review 13](reviews/13-context-budget-headroom-2026-11-19.md) §6 Q4).
Both endpoints take a user token (OAuth 2.0 PKCE or OAuth 1.0a) and need only the existing
`tweet.read tweet.write users.read` scopes (OD-7). X documents no rate limit, price,
account eligibility or error codes for either. All fixtures are hand-written, pending the
H2 live capture.

- **ART-1 — A blank or malformed article is refused before any charge** `P3` `[Q12]`
  A whitespace-only `title`, a body whose every block is blank, zero or more than 1,000
  blocks, a block `type` outside the six exposed DraftJS types (`atomic` and entity blocks
  are not exposed), an unknown key, or a `cover_media_id` that is not 1-19 digits fails in
  the zod schema — the budget is never checked and no request is sent
  (charge-before-refuse).

- **ART-2 — The 10,000 weighted-character limit is checked as a lower bound** `P3` `[Q12]`
  X enforces "10,000 per article" server-side and does not publish its weighting. The local
  check counts each URL as at most 23 and every other grapheme (a ZWJ emoji included) as 1,
  so it can only under-count: a body whose floor exceeds 10,000 is refused before the charge
  with the minimum overshoot; anything under the floor is sent and left to X to judge.

- **ART-3 — An unknown draft is `not-found`** `P3` `[Q12]`
  A malformed `article_id` fails in the schema; a well-formed id X does not know for this
  account (`404`) maps to a typed `not-found` that names the id and says drafts cannot be
  listed through the API.

- **ART-4 — Ambiguous Article writes are never auto-retried** `P3` `[Q12]`
  A timeout or `5xx` after the request left may still have created the draft or published
  the article. The error is non-retryable and replaces the generic write note: for a draft,
  X has no API to list or delete drafts, so a retry can leave an orphan; for a publish, the
  agent checks `x_timeline_user` before trying again. A non-ambiguous failure (a `403`, for
  example) passes through unchanged.

- **ART-5 — Article writes are `write:content`, `user-only`, billed as `w:post`** `P3` `[Q12]`
  Both tools sit in the `publish` preset's `write:content` cell and are `user-only`, so an
  app-only bearer refuses locally with no request and no charge (AUTH-17). No pricing row
  exists for Articles; each call bills as one `w:post` ($0.015) — an assumption until X
  prices them. Whether an article that contains a link bills at the $0.20 URL rate is
  unknown, so COST-4 is applied conservatively: a URL in the title or any block counts
  `x_article_draft_create` at $0.20 and says why in the cost note. `x_article_publish` never
  sees the body and stays at $0.015. Test: plain text → $0.015, a URL in the title or in one
  block → $0.20 with the note, an empty input (the docs-gen probe) never throws.

- **ART-6 — Drafts cannot be edited, read, listed or deleted** `P3` `[Q12]`
  X documents only `POST /2/articles/draft` and `POST /2/articles/{id}/publish`; the
  draft-update page returns 404 (2026-11-20). The surface is create + publish, and the
  `x_article_draft_create` description and result note say so. Inline styles, links and media blocks are not
  exposed (plain text blocks only, `entities: []`).

## 20. DRY — Dry run for the send tools *(Q14, Phase 4)*

`[Q14]` = the Q14 item (owner pick 2026-11-24 from the feature analyses). `x_post_create`,
`x_thread_create` and `x_dm_send` take an optional `dry_run: true`. The dry run is one seam
in the registry pipeline (`core/registry`): it runs after every local gate and before the
budget charge, and returns a preview instead of calling the handler. Article tools are out
of scope (their drafts are already a staging step).

- **DRY-1 — A dry run returns the exact request a real call would send** `P3` `[Q14]`
  `data` is `{ dry_run: true, requests[{ method, path, query?, body? }], cost_usd,
  session_total_usd, budget_warning?, note? }`. The request comes from the same endpoint
  builder the real call uses (`createPostRequest`, `dmToConversationRequest`,
  `dmToParticipantRequest`), so the two cannot drift. Values a dry run cannot know are
  named placeholders, explained in `note`: a thread's later posts reply to
  `<id of post k>`, and a DM to a `@handle` the process has not resolved yet goes to
  `<id of @handle>` (a handle already in the process memo shows its real id). Scopes and
  the abort signal are transport details and are not shown. `dry_run: false` or an absent
  `dry_run` is the normal call — the previewer never runs. Tools without a previewer have no
  `dry_run` key, so their strict schemas reject it as an unknown key.

- **DRY-2 — A dry run sends, charges and attributes nothing** `P3` `[Q14]`
  The price is quoted by the same pricing a real call uses (COST-4 included, so a URL post
  quotes $0.20), and `session_total_usd` in `data` is the total AFTER a real call. `meta`
  reports the dry run itself: `cost_usd: 0` and the unchanged session total. The session
  ledger and the per-tool spend shares do not move, no reservation is held, and no token is
  loaded or refreshed.

- **DRY-3 — A dry run is refused exactly where a real call would be** `P3` `[Q14]`
  Schema validation, the policy gate, the AUTH-17 credential check and the rate-limit
  preflight run unchanged, so a dry run that succeeds means the real call passes every
  local check. In hard budget mode the quote throws the same typed `budget` error the real
  charge would; otherwise `budget_warning` shows the warning the real call would carry.
  Checks that need X (a target that does not exist, a closed DM inbox) are not made.

- **DRY-4 — A budget gate that cannot quote refuses the dry run** `P3` `[Q14]`
  `BudgetGate.quote` is optional so test fakes need not implement it. A gate without it
  makes the registry refuse the dry run with an `api` error instead of falling through to a
  real charge.

- **DRY-5 — A dry run never reaches X or the credential store** `P3` `[Q14]`
  No handler, invoker or HTTP request runs, so no OAuth token is loaded, refreshed or
  persisted, and an unresolved `@handle` is not looked up. A previewer that throws a
  typed error keeps that error's class; an untyped throw becomes a generic `api` error. It is
  never retried as a real call.

## 21. LEDGER — Persisted spend ledger *(Q15, Phase 4)*

`[Q15]` = the Q15 item (owner pick 2026-11-25 from the feature analyses). The session budget
(COST-1..7) forgets everything on restart. The ledger keeps the SAME local estimate in an
append-only JSONL file, folded per UTC calendar day and UTC calendar month, with optional
operator caps per window: `X_MCP_DAILY_BUDGET`, `X_MCP_MONTHLY_BUDGET`,
`X_MCP_SPEND_LEDGER_FILE`. Logic in `core/ledger` (no I/O), persistence in
`api/spendledger`, wiring in `mcp/gates` and `mcp/compose`. It adds no tool and no
parameter; `x_usage_get` gains an optional `spend_ledger` block (outputSchema only).

- **LEDGER-1 — Off by default** `P3` `[Q15]`
  Without any of the three variables no ledger is built and no file is read or created; the
  usage report has no `spend_ledger` and its summary is unchanged. An empty value (what an
  MCPB host passes for an unset option) counts as unset. Setting only the file records
  spend with no cap; setting a cap uses the default file `spend-ledger.jsonl` in the x-mcp
  config directory (next to the default token file). Reading a missing file does not
  create it.

- **LEDGER-2 — Totals survive restarts, per UTC day and UTC month** `P3` `[Q15]`
  Every charged call appends `{"t":<epoch ms>,"u":<usd>}` with the same price the session
  budget charged. A new process folds the whole file, so today's and this month's totals
  carry over; the day rolls over at 00:00 UTC and the month on the 1st. The file is created
  `0600` in a `0700` directory. `x_usage_get` reports `spend_ledger { mode, day, month,
  note? }`, each window `{ period, spent_usd, limit_usd?, remaining_usd?, percent_used? }`,
  and adds `; persisted today $Y` to its summary.

- **LEDGER-3 — Same hard/warn semantics as the session budget, refusal before charge** `P3` `[Q15]`
  `X_MCP_BUDGET_MODE` governs both. In `hard` mode a call that would push the day or month
  over its cap throws the typed `budget` error naming the window (*"…would bring persisted
  daily spend (UTC day 2026-11-26) to $1.01, over the daily budget of $1. … This is an
  operator-set limit; cannot be changed from within this session."*). The order is: session
  quote (session refusal first, the ledger is not touched), ledger check-and-append, session
  reserve — all one synchronous step (CONC-2). A ledger refusal leaves the session total,
  the per-tool shares and the file unchanged, and nothing is sent. In `warn` mode a
  `budget_warning` appears from 90% of a cap and again past it; it is joined to any session
  warning with a space.

- **LEDGER-4 — Settles and releases are dated to the reservation** `P3` `[Q15]`
  A per-resource read settles by the difference (COST-3) and a refused call releases to $0;
  the ledger appends the same delta with the reservation's timestamp, so a call that
  straddles midnight UTC lands entirely in the day it was charged. Totals per window are
  clamped at $0 for reporting.

- **LEDGER-5 — Multi-process: append-only, bounded overshoot** `P3` `[Q15]`
  Each process keeps its own read offset and folds only what was appended since its last
  read, by anyone. Writes use `O_APPEND`, so no process overwrites another's entry. The cap
  check is not a cross-process lock: two processes that check in the same instant can both
  pass, so a hard cap may be overshot by at most one in-flight reservation per other
  process. That bound is documented rather than closed with a lock file, because a
  synchronous lock would block the event loop.

- **LEDGER-6 — Corrupt, partial or rotated files** `P3` `[Q15]`
  A malformed line is skipped, never guessed at. A trailing line without its newline (a
  writer caught mid-write) is not consumed until the newline arrives. A file that shrank,
  was replaced (new inode) or was removed resets the fold, so deleting or truncating the
  file is how an operator starts over. That includes a file emptied in place that has
  already grown back past the reader's position: the last bytes read are compared before
  anything new is folded. The position is counted in bytes, so a line with invalid UTF-8
  costs only itself. The file is never opened through a symlink
  (`O_NOFOLLOW` where the platform has it).

- **LEDGER-7 — I/O failure: hard fails closed, warn carries on** `P3` `[Q15]`
  If the file cannot be read or appended (`EACCES`, `EROFS`, `ENOSPC`, `ELOOP`…), `hard`
  mode refuses the call with a `budget` error naming the error code (never the path), and
  `warn` mode lets it through with *"The persisted spend ledger is unavailable (CODE)…"*.
  Settle, release and snapshot never throw: a failed settle append is reported as a
  warning, and the usage snapshot shows the last totals read plus a `note`. A failed write
  still closes its file descriptor.

- **LEDGER-8 — $0 calls never touch the file** `P3` `[Q15]`
  A local (`local` cost class) call, a $0 settle and a release of a $0 reservation append
  nothing and do not read the file.

- **LEDGER-9 — A dry run quotes against the ledger and writes nothing** `P3` `[Q15]`
  `BudgetGate.quote` folds the file and applies the same caps (DRY-3): in `hard` mode a dry
  run that a real call could not pass is refused with the same error; in `warn` mode the
  preview's `budget_warning` shows the ledger warning the real call would carry. Nothing is
  appended.

- **LEDGER-10 — Caps are operator-set and validated** `P3` `[Q15]`
  `X_MCP_DAILY_BUDGET` and `X_MCP_MONTHLY_BUDGET` are positive USD amounts (trimmed); `0`, a
  negative or a non-number is a fatal configuration error naming the variable. A daily cap
  larger than the monthly cap is accepted with a startup warning (it can never be reached
  first). `~` in the file path is expanded. No tool or parameter can change a cap; profiles
  share the default file unless each sets its own `X_MCP_SPEND_LEDGER_FILE`.

## 22. AUDIT — Write audit log *(Q16, Phase 4)*

`[Q16]` = the Q16 item (owner pick 2026-11-28, feature analysis 4 D1). An opt-in,
append-only JSONL record of every call of a write tool, whatever its outcome, so an operator
can answer "what did the agent do on this account" after the fact. One variable:
`X_MCP_AUDIT_FILE`. The event and its id-only filter are in `core/audit` (no I/O), the
emission in `core/registry`, persistence in `api/auditlog`, wiring in `mcp/compose`. It adds
no tool, no parameter and no output field (0 B `tools/list`).

- **AUDIT-1 — Off by default** `P3` `[Q16]`
  Without `X_MCP_AUDIT_FILE` (or with an empty value, as an MCPB host passes for an unset
  option) no sink is built and nothing is written. There is no default path: the audit
  exists only where the operator asked for it. `~` in the path is expanded.

- **AUDIT-2 — One event per write call, none for reads** `P3` `[Q16]`
  Every tool whose policy cell is not `read:*` (all `write:*` and `destructive:*` cells)
  yields exactly one event when its call ends. A line is
  `{"ts","tool","cell","outcome","error"?,"check"?,"cost_usd","action"?,"target"?,"result"?,"profile"?,"pid"}`:
  `target` holds the ids the validated input named (`participant`, `reply_to_id`,
  `media_ids`, a thread's `posts.media_ids`, a `post`/`user` given as an id…), `result` the ids the result carried (the
  created post's `id`, a thread's `posts.id`, a DM's `conversation_id` and `event_id`, a new
  `list_id`…), `action` the enum of a `*_set` tool. Reads and unknown tool names are never
  recorded. A thread that stops part-way returns normally, so it is `ok`, and `result`
  lists the posts that were created.

- **AUDIT-3 — Ids and enums only, never content** `P1` `[Q16]`
  An event never carries post or DM text, titles, names, descriptions, bios, handles, URLs,
  file paths, tokens or any third-party content (docs/04 §6). The filter works by shape: a
  value is kept only when it is an all-digits id (or a `<id>-<id>` DM conversation id) under
  an id-shaped key (`id`, `ids`, `*_id`, `*_ids`, or `post`/`user`/`participant`), so a
  handle or URL given as a target is dropped, and a field a future tool adds cannot leak.
  An error is reduced to its class (`policy`, `budget`, `forbidden`…), never its message.
  At most 25 ids per key and 12 keys, one level of nesting (input and result alike).

- **AUDIT-4 — Refusals and dry runs are recorded at zero cost** `P3` `[Q16]`
  A call refused before anything was sent — schema, policy, credential mode, rate-limit
  window, hard budget or ledger cap, or a handler's own local refusal — is `refused` with its
  error class and `cost_usd: 0`. A dry run (Q14) is `dry_run` with `cost_usd: 0` and no
  `result`. A successful call is `ok` with the settled cost the result's `meta.cost_usd`
  reports.

- **AUDIT-5 — Failures after sending keep their charge; append-only, multi-process** `P3` `[Q16]`
  A call that failed after a request left the process (a 403 from X, a 5xx, a transport
  error) is `failed` with its error class and the cost charged at check time (INT-2). Each
  event is ONE `write` on a file opened `O_APPEND`, created `0600` in a `0700` directory,
  so several server processes can share one file without losing or splitting lines. `pid`
  and `profile` tell them apart.

- **AUDIT-6 — The audit never fails a call** `P2` `[Q16]`
  If the file cannot be written (`EACCES`, `ENOSPC`, `ELOOP`…), the call's result or error
  is unchanged, one stderr warning names the error code (never the path), and later events
  are still attempted without further warnings. A sink that throws is swallowed by the
  registry as well.

- **AUDIT-7 — Never through a symlink** `P3` `[Q16]`
  The file is opened with `O_NOFOLLOW` where the platform has it; a symlink at the path is
  an append failure (AUDIT-6), and the link's target is not written.

## 23. WRATE — Persisted write-rate guard *(Q19, Phase 4)*

`[Q19]` = the Q19 item (owner pick 2026-11-28, feature analysis 4 D2). Optional operator caps
on how many write calls (every tool whose policy cell is not `read:*`, the Q16 audit set) may
be made per UTC hour and per UTC day, in total or per policy cell, counted across restarts and
across every process sharing the counter file. A safety rail against a runaway agent,
independent of the dollar budget: a $0 write still counts. Two variables:
`X_MCP_WRITE_LIMITS`, `X_MCP_WRITE_COUNTER_FILE`. Logic in `core/writerate` (no I/O), the
check in `core/registry` (step 3b), persistence in `api/writecounter` (sharing the append and
fold mechanics of `api/jsonltail` with the Q15 ledger), wiring in `mcp/compose`. It adds no
tool and no parameter; `x_usage_get` and the dry-run preview gain an optional `write_limits`
field (undeclared on an open root, 0 B `tools/list`).

- **WRATE-1 — Off by default; one grammar, validated at startup** `P3` `[Q19]`
  Without either variable (or with empty values, as an MCPB host passes for unset options) no
  guard is built and no counter file is read or created. `X_MCP_WRITE_LIMITS` is a
  comma-separated list of `<scope>=<n>/h` or `<scope>=<n>/d`, where scope is `total` or a
  write cell (`write:content`, `write:dm`, `destructive:content`…) and `n` a positive whole
  number, e.g. `total=20/h,total=100/d,write:dm=5/h`. A malformed entry, a `read:*` or
  unknown cell, `0`, or the same scope twice per window is a fatal configuration error naming
  the variable and the entry. Limits alone use the default file `write-counter.jsonl` in the
  x-mcp config directory (next to the Q15 ledger); `X_MCP_WRITE_COUNTER_FILE` alone runs a
  count-only guard (counts, never refuses); `~` in the path is expanded.

- **WRATE-2 — Fixed UTC windows; the boundary burst is documented** `P3` `[Q19]`
  The hour is the UTC calendar hour (`YYYY-MM-DDTHH`) and the day the UTC calendar day
  (`YYYY-MM-DD`), like the ledger's UTC day, so every refusal can name an exact reset
  instant: the hourly count resets at the top of the hour, the daily one at 00:00 UTC. The
  price of fixed windows is the boundary burst: up to twice an hourly cap can land in the
  few minutes that straddle the top of an hour. An operator who needs a tighter bound also
  sets a daily cap.

- **WRATE-3 — A reached cap refuses before the charge, typed and operator-owned** `P2` `[Q19]`
  The check runs after the policy, credential and rate-limit preflight steps and BEFORE cost
  resolution and the budget (charge before refuse is a bug). A call that would exceed any cap
  covering its cell throws the typed `rate-limit` error (`retryable: false`, fix: operator):
  *"Write limit reached: the operator allows 5 write:dm write calls per UTC hour, and 5 have
  been made this hour (2026-11-29T12). It resets at 2026-11-29T13:00:00.000Z (in ~30 min).
  Nothing was sent or charged. This is an operator-set limit; cannot be changed from within
  this session."* Its data carries `reset_at`, `retry_after_seconds` and, for a per-cell cap,
  `cell`. When several caps are reached, the one that resets last is reported (waiting for an
  earlier reset would not help). A cap on one cell never limits another cell. Nothing is
  appended, and the budget and the session total are unchanged.

- **WRATE-4 — A call that never reached X is un-counted; a sent one stays counted** `P3` `[Q19]`
  The slot is counted when the check passes. If a later local step refuses the call before
  any request left the process (a hard budget or ledger cap, a handler's own local refusal),
  the slot is released with a `-1` entry dated to the reservation, so it lands in the window
  it was taken even when the hour has ended since. A call that sent a request stays counted,
  whatever X answered. A thread counts per post (WRATE-10).

- **WRATE-5 — Shared file, restarts, bounded overshoot, rotation** `P3` `[Q19]`
  Each counted call appends `{"t":<epoch ms>,"c":"<cell>","n":1}` (a release `n: -1`; a thread
  its post count, WRATE-10) to a
  file created `0600` in a `0700` directory, with `O_APPEND` and never through a symlink, the
  same rules as the ledger (LEDGER-5/6). Every process folds what anyone appended since its
  last read, so a restart or a second server process sees the counts already made. The check
  and the append are one synchronous step with no lock file: two processes that check in the
  same instant can both pass, so a cap may be overshot by at most one call (for a thread, its
  posts) per other process.
  Malformed or foreign lines are skipped; a file that shrank, was replaced, removed or
  emptied in place resets the fold, which is how an operator starts over.

- **WRATE-6 — A dry run reports the caps and counts nothing** `P3` `[Q19]`
  A Q14 dry run of a write tool applies the same check without counting: its preview carries
  `write_limits`, one `{ scope, window, period, limit, used, remaining, resets_at }` per cap
  covering the tool's cell, and a dry run that the real call could not pass is refused with
  the same error. Without a covering cap the preview has no `write_limits` field.

- **WRATE-7 — With caps the guard fails closed; count-only never refuses** `P2` `[Q19]`
  If the counter cannot be read or appended (`EACCES`, `EROFS`, `ENOSPC`, `ELOOP`…) and at
  least one cap is configured, the call is refused with a non-retryable `rate-limit` error
  naming the error code, never the path (*"The write-rate counter is unavailable (CODE), so
  the operator-set write limits cannot be checked…"*): a cap that cannot be enforced is not
  silently dropped. A count-only guard lets the call through uncounted. Release and snapshot
  never throw; a snapshot after a failed read reports the last counts seen plus a `note`.

- **WRATE-8 — Caps that can never bind are accepted with a warning** `P3` `[Q19]`
  A per-cell cap at or above the total cap of the same window, and an hourly cap at or above
  the same scope's daily cap, cannot behave as written. They are accepted with a startup
  warning naming both caps.

- **WRATE-9 — `x_usage_get` shows the counters** `P3` `[Q19]`
  With the guard on, the usage report carries `write_limits { hour, day, limits, note? }`:
  each window `{ period, total, by_cell, resets_at }` (cells with no call omitted, counts
  never negative) and every configured cap in the WRATE-6 shape. The summary gains
  `; write calls this hour H, today D.`. With the guard off the report and summary are
  unchanged. `x_usage_get` runs app-only, so under an OAuth 2.0 user-context credential the
  caps are visible through `x_rate_limit_status` (WRATE-11) or the dry-run preview.

- **WRATE-10 — Each post of a thread counts** `P2` `[Q41]`
  `x_thread_create` makes one write per post, so it takes as many units as it has posts, in
  one counter line (`"n":3`): all of them or none. A thread that does not fit is refused whole,
  before the first post and before the charge, and the message adds *"This call makes 3, and 2
  are left."* A thread longer than a whole cap never fits, so its refusal says to send fewer
  posts and carries no reset time. A dry run applies the same check. When a thread stops
  part-way, the posts that were never sent are handed back; the posts sent stay counted, the
  failed one included. A counter line with a zero, fractional or absurd count is skipped.

- **WRATE-11 — `x_rate_limit_status` shows what is left of each cap** `P3` `[Q70]`
  With at least one cap configured the result gains `write_limits`, every cap in the WRATE-6
  shape, under any credential, and the summary gains `; N local write limit(s)`. It counts
  nothing. When the counter cannot be read, a `note` says the counts are the last ones seen.
  Without a cap (count-only mode included) the result is unchanged.

## 24. CONFIRM — Human confirmation of writes *(Q18, Phase 4)*

`[Q18]` = the Q18 item (owner pick 2026-11-28, feature analysis 4 C1). An optional operator
rule that the human confirms chosen write calls in the MCP client before anything is sent
or charged. The question travels over MCP elicitation in form mode (spec 2025-11-25,
`elicitation/create`): the client shows the message with its own accept / decline / cancel
controls. Two variables: `X_MCP_CONFIRM_WRITES`, `X_MCP_CONFIRM_FALLBACK`. Logic in
`core/confirm` (no I/O), the step in `core/registry` (3c), the channel in `mcp/server`,
wiring in `mcp/compose`. The server's own capabilities stay `{tools, prompts}`; no tool, no
parameter, no result field changes (0 B `tools/list`). Threat model: an injected or confused
agent — not a compromised client, and not a client hook that answers on the human's behalf.

- **CONFIRM-1 — Off by default; validated at startup** `P3` `[Q18]`
  Without `X_MCP_CONFIRM_WRITES` (or with an empty value, as an MCPB host passes for unset
  options) no gate is built and no call ever elicits. The value is `all` (every write cell)
  or a comma-separated list of write cells and `after-read` (CONFIRM-11); a read cell, an unknown
  cell, `all` mixed with anything else or an empty list is a fatal configuration error naming the entry.
  `X_MCP_CONFIRM_FALLBACK` is `refuse` (default) or `proceed`; any other value is fatal, and
  setting it without `X_MCP_CONFIRM_WRITES` is accepted with a startup warning that it is
  ignored.

- **CONFIRM-2 — Accept continues the call** `P3` `[Q18]`
  A real call of a covered cell sends one `elicitation/create` with `mode: "form"`, the
  message and a field-less `requestedSchema` (`{type: "object", properties: {}}`), related
  to the `tools/call`. On `accept` the call proceeds exactly as unconfirmed: charged, sent,
  counted, audited `ok`.

- **CONFIRM-3 — Decline, cancel, timeout and client errors refuse with zero charge** `P3` `[Q18]`
  `decline`, `cancel`, no answer within 5 minutes (`timeout`) or a JSON-RPC error / malformed
  result (`failed`) end the call with a typed `policy` error carrying `cell` and
  `confirmation`. Every message says that nothing was sent or charged; `declined`,
  `cancelled` and `timeout` are `fix: agent` and tell the agent not to retry without the
  user, `failed` is `fix: operator`. The budget total is unchanged, no request is made, the
  write-rate slot is released and the audit records `refused` / `policy` / cost 0.

- **CONFIRM-4 — A cancelled call while waiting** `P3` `[Q18]`
  When the host cancels the `tools/call` while the question is open (the request's signal
  aborts), the call ends with a non-retryable `network` error (`confirmation: "cancelled"`),
  nothing sent or charged — whether the pending request rejects or a late `accept` arrives.

- **CONFIRM-5 — A client that cannot elicit** `P3` `[Q18]`
  Without form elicitation the fallback decides: `refuse` → the `policy` refusal with
  `confirmation: "unavailable"` (`fix: operator`), nothing charged; `proceed` → the call runs
  unconfirmed and one stderr warning is printed per process, not per call.

- **CONFIRM-6 — Never asked: dry runs, uncovered cells, reads** `P3` `[Q18]`
  A `dry_run: true` call returns its preview without eliciting (it sends nothing). A write of
  a cell not in the list and every read run exactly as without the variable.

- **CONFIRM-7 — Asked only after every local refusal** `P3` `[Q18]`
  Schema validation, the policy check, the credential mode, a known-exhausted rate-limit
  window, a reached write-rate cap and a hard budget cap (checked against a quote of the
  estimate) all refuse before the question, so the human is never asked about a call that
  would fail locally. The budget charge happens after the answer; a concurrent spend that
  exhausts a hard cap while the dialog is open still refuses after an accept, uncharged. A
  media handler's path checks run inside the handler, after the confirmation.

- **CONFIRM-8 — The message shows the call, safely** `P3` `[Q18]`
  The message names the tool, its policy cell, the quoted cost and session total (and a
  budget warning when one applies), then one line per argument (`dry_run` and undefined
  values skipped; array items one per line, at most 25, then a count). Control, format
  (bidi, zero-width, BOM), line/paragraph-separator and other default-ignorable code points
  (variation selectors, fillers) are written as `\u{HEX}` escapes. One U+FE0E/U+FE0F after an
  emoji, or U+FE0F inside a keycap, stays as it is. A string is capped at 1000 code points and the argument part at 12,000, so a full
  thread of 25 standard posts fits. No token or secret is ever part of a tool's input, so
  none can reach the message (the spec forbids asking for sensitive data in form mode).

- **CONFIRM-9 — Capability detection** `P3` `[Q18]`
  The server elicits only when the client's `initialize` declared `elicitation` with form
  mode: `{}` (pre-mode form) or `{form: {}}` (with or without `url`). No `elicitation`, or
  `{url: {}}` alone, counts as unable to ask (CONFIRM-5).

- **CONFIRM-10 — What the message leaves out is named** `P2` `[new]`
  The human must not accept content they were not told about. When a value is cut, an item
  is past the 25th or a line does not fit, one `NOT SHOWN IN FULL` line ABOVE the arguments
  names each such field (at most 12, then a count) and says that accepting sends those parts
  too. A long string is cut on its own, so the fields beside it (`media_ids`,
  `made_with_ai`) stay visible; a line that does not fit is left out whole, and later, shorter
  ones are still shown. The closing accept/decline line is always present. A tool whose
  arguments do not show what becomes public adds a note: `x_article_publish` says that the
  article's text is not in the question, only the draft id.

- **CONFIRM-11 — `after-read`: every write asks once a read returned content from X** `P2` `[Q71]`
  Until then a write runs exactly as without the variable. A call in a `read:*` cell that sent at
  least one request and returned a successful result marks the process, whoever wrote the content.
  From then on a real call of any write cell is covered: same question, same refusals, same
  fallback, same order after every local refusal (CONFIRM-2 to CONFIRM-10). The mark is one-way,
  lives in memory and is shared by all connections of the process; an accepted question does not
  clear it and no input can. The setting is a union: `write:dm,after-read` asks for DMs always and
  for every other write after the first read. `all,after-read` is fatal, as `all` already asks
  always. On 2026-07-28 the mark is read in every round, so the call that carries the answer is
  still covered. With `after-read` a refusal says that an operator-set rule covers the call and
  names no variable or value (docs/04 §3). Every other value of the variable behaves as before.

- **CONFIRM-12 — `after-read`: what does not mark** `P2` `[Q71]`
  A read refused locally (schema, policy, budget), a read that failed, a read answered without a
  request (`x_rate_limit_status`), a dry run, and a write with its own result. The mark is not
  stored: a restarted server starts unmarked, and each `x-mcp-ai call` is a process of its own, so
  a read in one call never makes the write in the next one ask.

## 25. REVOKE / SPEND — CLI `revoke` and `spend` *(Q17, Phase 4)*

`[Q17]` = the Q17 item (owner pick 2026-11-28, feature analysis 4 D3). Two operator
subcommands next to `authorize` and `doctor`; neither changes the MCP surface (0 B
`tools/list`). `revoke` (cli/revoke) is the counterpart of `authorize`: it revokes the stored
OAuth 2.0 tokens at X and removes them from the token store. The endpoint was fact-checked on
2026-12-19 against docs.x.com (OAuth 2.0 user access token, step 6): `POST /2/oauth2/revoke`,
form-encoded `token` + `client_id` for a public client, HTTP Basic for a confidential one; the
docs show no response body and no `token_type_hint`, and say a revoke "invalidates an access
token or refresh token" without saying whether one revokes the other. `spend` (cli/spend) is a
read-only report over the Q15 ledger and the Q16 audit file; it never calls X.

- **REVOKE-1 — Both tokens are revoked, refresh token first** `P3` `[Q17]`
  With a stored pair, `revoke` POSTs the refresh token (when there is one) and then the access
  token to `<X_MCP_BASE_URL>/2/oauth2/revoke` as `token=…&client_id=…`; with
  `X_MCP_CLIENT_SECRET` set each request also carries `Authorization: Basic`. A 2xx answer
  counts as revoked unless its body says `"revoked": false`. The store is then cleared and the
  exit code is 0. No token value reaches stdout or stderr.

- **REVOKE-2 — Nothing stored** `P3` `[Q17]`
  An empty store (no token file / no keychain entry) sends no request, prints
  `No stored token: nothing to revoke.` and exits 0.

- **REVOKE-3 — An X failure still deletes locally** `P3` `[Q17]`
  A transport failure, a non-2xx answer or `"revoked": false` is reported per token on stderr
  (HTTP status plus a sanitized OAuth error code; the body is never echoed), the other token is
  still attempted, the local store is still cleared, a closing line points to X's
  Connected apps page, and the exit code is 1.

- **REVOKE-4 — An unreadable store is still removed** `P3` `[Q17]`
  When the store cannot be read (corrupt file, newer schema, unreadable keychain payload) no
  request is sent, the failure is reported, the store is cleared anyway and the exit code is 1.

- **REVOKE-5 — No client id** `P3` `[Q17]`
  Without `X_MCP_CLIENT_ID` the tokens cannot be revoked at X: nothing is sent, the store is
  cleared, the manual path is printed and the exit code is 1.

- **REVOKE-6 — One lock; the store backends' delete** `P3` `[Q17]`
  `revoke` reads the pair, sends both revocations and deletes the pair while holding the token
  store's refresh lock, so a running server cannot rotate the pair between the read and the
  delete (which would leave a fresh pair X never saw revoked). When the lock cannot be taken
  nothing is read, sent or deleted, and the exit code is 1. The lock is cross-process for the
  file store and in-process only for the keychain store. The file store's delete
  resolves `false` when there was no file, removes a symlink planted at the token path without
  touching its target, and turns any other unlink failure into a typed `auth` error naming the
  path. The keychain store runs `security delete-generic-password` on macOS (exit 44 = no entry)
  and, on Linux, a `secret-tool lookup` followed by `secret-tool clear` (a payload that no
  longer decodes is removed too; a locked keychain is a typed `auth` error). A failing delete
  makes `revoke` exit 1.

- **REVOKE-7 — Arguments and modes** `P3` `[Q17]`
  `revoke` takes no arguments; any argument prints the usage line and exits 1 without touching
  the store or the network. Under app-only there is no token store: the single
  `x-mcp-ai: fatal: revoke needs an OAuth2 token store …` line, exit 1.

- **SPEND-1 — Ledger totals, read-only** `P3` `[Q17]`
  With the Q15 ledger on, `spend` prints today's and this month's totals (UTC) with each cap,
  the percentage used and what is left — the snapshot `x_usage_get` reports. It never appends
  to the ledger and does not create a missing ledger file or its directory. With the ledger off
  it prints which variables turn it on. An unreadable ledger prints the snapshot's note on
  stderr and exits 1.

- **SPEND-2 — Audit summary** `P3` `[Q17]`
  With `X_MCP_AUDIT_FILE` set, `spend` counts today's and this month's audited write calls by
  outcome (`ok`, `refused`, `failed`, `dry_run`), sums their `cost_usd`, and lists this month's
  calls per tool, most first. A line that is not a JSON object with an ISO `ts`, an `x_…` tool
  name, a known outcome and a finite cost is skipped and counted. A missing audit file reads as
  zero calls; with the audit off it prints which variable turns it on.

- **SPEND-3 — Failures, `--json`, arguments** `P3` `[Q17]`
  An unreadable audit file is reported by error code only (never the path) and exits 1.
  `--json` prints one object `{ledger, audit}` (`null` for a part that is off; `{note}` for an
  unreadable audit). Any other argument prints the usage line and exits 1.

## 26. LOG — The stderr log layer *(Q22, Phase 4)*

`[Q22]` = the Q22 item: the log layer [04-security.md](04-security.md) §6 specifies
(`core/log.ts`, wired through the `LogSink` port). No MCP surface change (0 B `tools/list`).

- **LOG-1 — The level matrix** `P3` `[Q22]`
  `X_MCP_LOG_LEVEL` is a threshold over line severities: `silent` writes nothing, `error` only
  `error` lines, `info` (the default) `error`, `warn` and `info` lines, `debug` every line. A
  request line is `info` for a 2xx or a cancellation and `error` for every other outcome, so
  `error` still shows each failed request. Startup and runtime notices are `warn`; the write
  audit's append failure is `error`. The CFG-5 `fatal:` line is outside the layer and printed
  at every level; so are the startup security warnings (LOG-11).

- **LOG-2 — The line format** `P3` `[Q22]`
  Every line is one JSON record `{"ts","level","msg", ...fields}` in that key order, ending in
  one newline, with `ts` from the injected clock. A request line at `info` carries exactly
  `method`, `path`, `status` (`null` without a response) and `ms`; a failure adds `outcome`,
  the sanitized error fields and the token endpoint's sanitized `oauth_error`; `debug` adds
  `attempt`, `max_attempts`, `bucket`, `request_id`, `api_version`, `rate_limit_limit`/`_remaining`/`_reset`
  and, on a retried attempt, `retry` and `wait_ms`. Reserved or malformed field keys are
  dropped; a string field is cut at 2,000 characters.

- **LOG-3 — Paths are route templates** `P3` `[Q22]`
  The logged `path` is the request path with its query and fragment removed, every segment
  outside the route literals replaced by `:id`, and the segment after `username` replaced by
  `:username` — even when the handle is all digits or equals a route literal. Every literal of
  every endpoint path the server calls survives templating.

- **LOG-4 — Redaction pattern set** `P3` `[Q22]`
  `msg` and every string field are redacted: `Bearer`/`Basic` credentials (prose such as
  "bearer token" survives); the §6 credential parameters as `key=value` in plain, `%3D` and
  `%253D` forms and as JSON pairs (a key that merely ends in a credential name, such as
  `barcode`, is not one); the X app-only bearer shape; and the configured bearer token and
  client secret by exact value, plain and URL-encoded.

- **LOG-5 — Errors are sanitized** `P3` `[Q22]`
  An error on a line is reduced to its `XError` kind (or constructor name) and the first
  well-formed system code on its cause chain. Messages, stacks, embedded request headers and
  options are never logged.

- **LOG-6 — Logging never fails a call** `P3` `[Q22]`
  A sink or clock that throws is swallowed by the logger; the HTTP client, the token-endpoint
  adapters and a whole tool call through the composition succeed regardless. The entrypoint
  ignores asynchronous stderr `error` events.

- **LOG-7 — One line per X request attempt** `P3` `[Q22]`
  api/http writes one line per attempt: a retried GET writes two (the first with `retry`), a
  write one. A refused redirect, a non-JSON success, an oversized body, a transport failure
  and a timeout each get their own `outcome`. Handles, query parameters, display names, post
  text, X error text and the Authorization token never appear. Without the seam nothing is
  logged.

- **LOG-8 — Sentinel: no secret or content reaches a line** `P3` `[Q22]`
  Through the real composition at `debug`, with a distinct marker in the access and refresh
  tokens, the client secret, the app-only bearer, a handle, a search query, post and DM text,
  display names, bios, X error text and a transport error message, no log line contains any
  marker or a query string — on 2xx, 4xx, 5xx and transport-failure paths, in user and
  app-only modes.

- **LOG-9 — The OAuth endpoints follow the same rules** `P3` `[Q22]`
  The refresh POST to `/2/oauth2/token` (rotation and refusal), the `authorize` code exchange
  and each `revoke` POST write one request line with the endpoint path, status and latency, and
  on refusal the sanitized `oauth_error` code. The form (code, verifier, tokens), the client
  credentials and the free-form `error_description` never appear.

- **LOG-10 — stdout stays pure with request lines on** `P3` `[Q22]`
  A spawned server at `debug` that makes a real (failing) X request writes only JSON-RPC
  frames to stdout and only JSON records to stderr, with the route template and neither the
  query nor the bearer token.

- **LOG-11 — Startup security warnings ignore the level** `P3` `[Q40]`
  At `silent` and `error` the server still writes, as `warn` lines, the startup findings about
  credentials: a token or profiles file that other users can read (AUTH-12, CFG-6), a
  non-default or insecure base URL and an untrusted env proxy (CFG-7). `authorize`, `revoke`
  and `spend` do the same for the profiles file. Every other notice, such as an unknown
  variable, follows the threshold. A finding is still printed once, not repeated by the token
  store, and is still redacted.

- **LOG-12 — The debug line names the API version** `P3` `[Q50]`
  At `debug` a request line carries `api_version`, the response's `api-version` header, when it
  is a short `<major>.<minor>`; any other value is dropped (DRIFT-8). The `info` line keeps
  exactly the fields of LOG-2.

## 27. SIGNIN — In-session sign-in *(Q23, Phase 4)*

`[Q23]` = the Q23 item. An optional way to sign in without a terminal: with `X_MCP_SIGN_IN=1`,
a call that needs the user token while none is stored shows the human X's authorization URL
over MCP elicitation in URL mode (spec 2025-11-25), waits for the redirect to the loopback
listener on `127.0.0.1:8371`, stores the tokens and goes on. Logic in `core/signin` (no I/O),
the step in `core/registry` (3b'), the channel in `mcp/server`, wiring in `mcp/compose`; the
listener, exchange and persist are `api/oauth2/signin`, shared with `authorize` (OA2-*). No
tool, parameter or server capability changes (0 B `tools/list`). It covers a **missing** token
only: a dead refresh chain is still reported as before.

- **SIGNIN-1 — Off by default; `oauth2` only** `P3` `[Q23]`
  Without `X_MCP_SIGN_IN` (or with `0` or an empty value) no gate is built and no call asks.
  `1` turns it on; outside `oauth2` mode it is accepted, ignored and warned about at startup.

- **SIGNIN-2 — Asked once, then the call goes on** `P3` `[Q23]`
  The call sends one `elicitation/create` with `mode: "url"`, a message, an `elicitationId`
  and the X authorization URL. `accept` only means the human agreed to open it; the redirect
  completes the sign-in. The tokens are persisted, `notifications/elicitation/complete` is
  sent for the id, and the waiting call is sent with the new token. Later calls do not ask.

- **SIGNIN-3 — Never asked** `P3` `[Q23]`
  Nothing is asked, and the call behaves exactly as without the option, when a token is
  stored, the store cannot be read, the client did not declare `elicitation.url`, or the tool
  needs no user token (local-only tools, and `x_auth_status`, which must report the missing
  sign-in rather than wait for one). A dry run sends nothing and never asks.

- **SIGNIN-4 — A sign-in that does not complete refuses with zero charge** `P3` `[Q23]`
  A typed `auth` error with `sign_in`: `declined`, `cancelled`, `timeout` (5 minutes from the
  question to the redirect) or `failed` (client error, denial on the X page, port in use,
  refused exchange, tokens that cannot be persisted). Nothing is sent to the
  API or charged, the write-rate slot is released, the listener is closed, and a later call
  may ask again. Only our own typed messages are repeated in `failed`. With the port in use
  the link is never shown. A callback without the right `state` is ignored, as in AUTH-13.

- **SIGNIN-5 — Concurrency and cancellation** `P3` `[Q23]`
  Calls that need the token at the same time share one question and one listener. A call the
  host cancels stops waiting with a non-retryable `network` error; the others go on. When the
  last waiting call is gone the sign-in is abandoned and the listener closed. A call that is
  already cancelled asks nothing.

- **SIGNIN-6 — Order in the pipeline** `P3` `[Q23]`
  Schema, policy, credential mode, rate-limit window, write-rate cap and a hard budget cap
  (checked against a quote) refuse before the question. The write confirmation (CONFIRM-2)
  comes after the sign-in, so nobody confirms a write that cannot be sent.

- **SIGNIN-7 — No secret leaves the server** `P3` `[Q23]`
  The URL carries `client_id`, scopes, `state` and the PKCE challenge. The verifier, the code,
  the tokens and the client secret never appear in a message to the client, in the tool result
  or in a log line.

## 28. MODERN — MCP revision 2026-07-28 *(Q44, Phase 4)*

`[Q44]` = the Q44 item, designed in
[decisions/0004](decisions/0004-mcp-protocol-2026-07-28.md). The stdio entry serves two protocol
revisions; the client's first message decides which one. On 2026-07-28 there is no `initialize`,
every request declares the client's capabilities, and the server cannot send a request of its
own. So a question to the human **ends** the call with an `input_required` result, and the client
calls again with the answer. The signal is `core/inputneeded`, the open questions are
`mcp/rounds`, and the longer-lived sign-in is in `core/signin`. No tool, parameter or setting
changes (0 B `tools/list`).

- **MODERN-1 — Discovery, lists and calls without a handshake** `P3` `[Q44]`
  `server/discover` answers with 2026-07-28; `tools/list`, `prompts/list` and `tools/call` work
  with no `initialize`. The tool list equals the one a 2025-11-25 client gets, and is marked
  `private` with `ttlMs: 0`, because it depends on the operator's policy.

- **MODERN-2 — Probe, then fallback** `P3` `[Q44]`
  A client that probes and then sends `initialize` is served on 2025-11-25. The adapter built
  for the probe is discarded; budget, ledger, gates and caches exist once per process.

- **MODERN-3 — Confirmation: accept** `P3` `[Q44]`
  A covered write returns the question of CONFIRM-2 as a form elicitation without fields. The
  retry with `accept` sends the write once. Nothing is sent or charged before it.

- **MODERN-4 — Confirmation: everything but accept** `P3` `[Q44]`
  `decline`, `cancel`, a malformed answer, and an answer later than 5 minutes give the typed
  `policy` refusals of CONFIRM-*, with nothing sent or charged.

- **MODERN-5 — An answer counts for its own call only** `P3` `[Q44]`
  `requestState` travels through the client, so it is untrusted. It is sealed with a key of this
  process: an altered or invented state, or one from another process, is `-32602` before any
  handler runs. The question is tied to the tool and to a digest of the validated arguments
  (key order does not matter); with other arguments or another tool the answer is refused as
  `stale`. An `accept` without a state asks again; a state without an answer repeats the same
  question.

- **MODERN-6 — One answer, one write** `P3` `[Q44]`
  The question is used up before the charge. A second or parallel retry with the same answer is
  refused as `stale`. At most 100 questions are open; the oldest is dropped for a new one.

- **MODERN-7 — The first round leaves nothing behind** `P3` `[Q44]`
  No charge, no write-rate slot and no audit line; the retry is the audited call. It passes every
  check again, so a cap reached while the human decided refuses a confirmed write.

- **MODERN-8 — A client that cannot be asked** `P3` `[Q44]`
  Capabilities are read from each request. Without form elicitation `X_MCP_CONFIRM_FALLBACK`
  decides, as in CONFIRM-*.

- **MODERN-9 — The sign-in outlives its call** `P3` `[Q44]`
  The first call returns X's link and the listener stays open, for 5 minutes at most, with no
  call waiting. `accept` only means that the link was opened: the retry waits for the redirect,
  or finds it already done. Before an answer, other calls get the same link; after an `accept`
  they wait for the same result. A retry that is cancelled does not end the sign-in.

- **MODERN-10 — A sign-in that does not complete** `P3` `[Q44]`
  `decline` or `cancel` closes the listener. The refusals are those of SIGNIN-4, with nothing
  sent or charged. An answer to an unknown or finished sign-in does not count. Without URL-mode
  elicitation the call fails with the usual "run `authorize`" error.

- **MODERN-11 — Two questions in one call** `P3` `[Q44]`
  Sign-in first, then confirmation, each in a round of its own. The state of one kind does not
  answer the other. No code, verifier, token or client secret reaches the client.

- **MODERN-12 — 2025-11-25 clients see no change** `P3` `[Q44]`
  They are still asked while the call waits. Requests written just before stdin closes are
  answered, and stdin EOF or SIGTERM ends the process with code 0 on either revision, also with
  a sign-in listener open.

## 29. INSTALL — One-click install links *(Q54, Phase 4)*

The links in the README and docs/10 §4.6 hold an encoded client configuration, which a reviewer
cannot read. `test/install-links.test.ts` decodes every one of them.

- **INSTALL-1 — The links are the expected ones** `P3` `[Q54]`
  Both files have the same four links: VS Code, Cursor, LM Studio, Goose. After a version bump
  the test fails and prints the new links.

- **INSTALL-2 — Same package and pin as `server.json`** `P3` `[Q54]`
  Each decoded link runs `npx -y <identifier>@<version>` with the values of `packages[0]`.

- **INSTALL-3 — Placeholders, never a credential** `P3` `[Q54]`
  A decoded link sets only variables that `server.json` lists and does not mark secret, and each
  value is exactly the documented placeholder or setting.

## 30. INIT — Guided setup *(Q53, Phase 4)*

`x-mcp-ai init` edits a config file that belongs to another program. Tests run in a temporary home
directory. Sources for paths and shapes: docs/08 (Q53).

- **INIT-1 — Path and shape per client** `P3` `[Q53]`
  The file comes from a fixed table: home directory, `APPDATA`, or the client's own
  `CLAUDE_CONFIG_DIR` / `COPILOT_HOME`. The entry pins the exact version, is read-only with a hard
  cap, and names the client ID by env reference, or by a placeholder where the client documents
  no references.

- **INIT-2 — The X app checklist** `P3` `[Q53]`
  App type, the exact callback URL and every scope `authorize` requests are printed first.

- **INIT-3 — A config that does not exist yet** `P3` `[Q53]`
  The change is shown, then asked. Only `y` or `yes` writes; the new file is `0600`.

- **INIT-4 — Other servers are untouched** `P3` `[Q53]`
  The entry is inserted as text after the last server. Every other byte, the key order, line
  endings and file mode stay. The old bytes go to a `0600` backup. No value from the file is
  printed.

- **INIT-5 — A file of another shape** `P3` `[Q53]`
  Invalid JSON (empty, or with comments), invalid UTF-8, a root or `mcpServers` that is not an
  object, a repeated `mcpServers`, or another server named `x`: exit 1, nothing written, no backup.

- **INIT-6 — Outside the known location** `P3` `[Q53]`
  No argument sets a path. A symbolic link below the base directory, something that is not a
  regular file, a relative base or a missing `APPDATA` is refused.

- **INIT-7 — Running it twice** `P3` `[Q53]`
  An entry that already starts this server, under any name, is left as it is; a different pinned
  version is mentioned.

- **INIT-8 — The file changes while the human decides** `P3` `[Q53]`
  It is read again before the write; any difference is refused. A file error is one line with the
  error code.

- **INIT-9 — No terminal** `P3` `[Q53]`
  Nothing is asked. `--client` is required, and `--yes` to write. `--yes` never starts a sign-in.

- **INIT-10 — Doctor, then sign-in** `P3` `[Q53]`
  `doctor` runs with the entry's `X_MCP_*` values, references and placeholders left out. Sign-in is
  offered only for `oauth2` with a known client ID, a passing `doctor` and a terminal, on port 8371.

## 31. CALL — CLI `call` *(Q72, Phase 4)*

`[Q72]` = the Q72 item. `x-mcp-ai call <tool> --json '{…}'` is a client of the composed server,
so every guard is the server's own.

- **CALL-1 — One call, one JSON document** `P3` `[Q72]`
  stdout has the tool's structured result and the exit code is 0. The charge, the ledger entry
  and the audit event are those of a server call. Without `--json` the arguments are `{}`.

- **CALL-2 — A bad command line** `P3` `[Q72]`
  A missing tool, malformed or non-object JSON, a repeated `--json` or an unknown argument: exit 2
  with the usage on stderr, before the server is composed. The message never quotes the JSON.

- **CALL-3 — Unknown tool and refused input** `P3` `[Q72]`
  A `validation` error, exit 2, with zero charge, zero requests and no write counted.

- **CALL-4 — The guards of the server** `P3` `[Q72]`
  Policy, credential mode, budget and write rate refuse as they do for any client. The ledger
  and the write counter span calls; `X_MCP_CREDIT_BUDGET` covers one call.

- **CALL-5 — Confirmation** `P3` `[Q72]`
  Nobody can be asked, so `X_MCP_CONFIRM_FALLBACK` decides (CONFIRM-5). No prompt and no flag.

- **CALL-6 — Exit code by error class** `P3` `[Q72]`
  Every class has a fixed code (docs/10 §7). A failure without a class exits 1 with an empty
  stdout.

- **CALL-7 — Interrupted** `P3` `[Q72]`
  SIGINT or SIGTERM cancels the call and exits 130. The call still settles its charge and leaves
  its audit event. An interrupt before the call sends nothing.

- **CALL-8 — The built command** `P3` `[Q72]`
  `call` is routed by the entry point, stdout carries only the result and the process exits with
  the code above.

## 32. PIN — Account pin *(Q61, Phase 4)*

`[Q61]` = the Q61 item. `X_MCP_EXPECT_USER` names the one account the server may act as. Logic in
`core/accountpin`, a wrapper around the registry wired in `mcp/compose`; the account is recorded by
`cli/authorize` through the token store. No tool changes (0 B `tools/list`).

- **PIN-1 — Another account** `P1` `[Q61]`
  `authorize` stores the account's id and handle beside the token, under the refresh lock and only
  while the pair it minted is still the stored one. A call that can reach X with a token of another
  account is a typed `auth` refusal: zero requests, zero charge, one audit event for a write. The
  store is read on every call. Local-only tools, invalid input and unknown names are not affected.

- **PIN-2 — Token file version 2** `P1` `[Q61]`
  A version-0 or version-1 file or keychain entry loads with no account. A token without an
  account or scopes (AUTH-24) is written as version 1, byte for byte as 0.9.0 wrote it, so older
  installs that share the file keep working; any other as version 2, which they refuse. A refresh
  carries the account over and never invents one, so only `authorize` moves a file to version 2.

- **PIN-3 — No account recorded** `P1` `[Q61]`
  The refusal says so and that only the operator can sign in again; X is not asked. Like every
  pin refusal it names no setting and no command (Q95, SEC-F10); `doctor` names both (PIN-7). A malformed record counts as none and
  leaves the token usable without the pin. Signed out, `x_auth_status` still answers.

- **PIN-4 — Accepted values** `P2` `[Q61]`
  1 to 20 digits are an id; `@` and 1 to 15 letters, digits or underscores are a handle, compared
  without case. Anything else is refused at startup, and so is the setting in `app-only` mode.

- **PIN-5 — Without the setting** `P1` `[Q61]`
  The registry is not wrapped: same calls, same `tools/list`. `doctor` prints no account.

- **PIN-6 — Signing in under the pin** `P2` `[Q61]`
  `authorize` stores a sign-in with another account and warns that the server will refuse it.
  `X_MCP_SIGN_IN=1` is ignored with a warning, because it does not record the account.

- **PIN-7 — Doctor** `P2` `[Q61]`
  With the setting, `doctor` prints the expected and the recorded account. Another account, none
  recorded or an unreadable store is a failing check; no stored token is a warning. No token
  reaches `doctor`.

## 33. GUARD — Write checks *(Q64, Phase 4)*

`[Q64]` = the Q64 item. Local rules about what may leave the machine, in `core/guards`, run by the
registry. The cases use test-only guards registered through the same list; the shipped rules have
sections of their own. No setting and no tool change (0 B `tools/list`).

- **GUARD-1 — Order and place** `P1` `[Q64]`
  The checks run for every tool outside `read:*`, in list order, after the credential mode and
  before the rate-limit preflight; the first refusal wins. A refused call sends no request, charges
  nothing, takes no write-rate slot, asks for no confirmation and starts no sign-in, on both
  protocol revisions. On 2026-07-28 it opens no `input_required` round.

- **GUARD-2 — The refusal names the check** `P1` `[Q64]`
  The error keeps its kind and carries the check's `id` in the message and in `check`. The audit
  event is `refused` with the same `check`. The refused text appears in neither, nor in the log.

- **GUARD-3 — A check that fails** `P1` `[Q64]`
  A check that throws, or answers with anything but an error or nothing, refuses the call as
  `policy`. The original message is dropped, because it may quote the text.

- **GUARD-4 — What a check gets** `P2` `[Q64]`
  The tool, the parsed input, the price and the handles already resolved. `outbound` is computed
  once, on first use, and is absent for a tool that does not declare it.

- **GUARD-5 — No guard configured** `P1` `[Q64]`
  The list is empty: same calls, same `tools/list`, no `check` in the audit. A malformed or
  repeated `id` stops the start.

- **GUARD-6 — What leaves** `P1` `[Q64]`
  `outbound` lists every text (poll options, each post of a thread, title and blocks of an Article;
  list, bookmark folder and alt texts are SCAN-7),
  the URLs as COST-4 prices them, and the recipient of a DM in the form the caller used.

- **GUARD-7 — Dry run** `P1` `[Q64]`
  A dry run of a refused call reports the refusal, not a price.

- **GUARD-8 — Tools without `outbound`** `P1` `[Q64]`
  A guard that does not need `outbound` covers every write tool. No guard runs for a read.

- **GUARD-9 — Other ways in** `P1` `[Q64]`
  The account pin (PIN-1) stands in front of the registry: another account is refused before the
  checks, the expected one reaches them. `x-mcp-ai call` runs them and exits with the code of the
  error class.

- **GUARD-10 — Asked, then checked again** `P1` `[Q64]`
  A call confirmed in a 2026-07-28 round is checked again when the answer comes back. A refusal then
  leaves the answer unused.

---

## 34. PAUSE — Kill switch *(Q68, Phase 4)*

- **PAUSE-1 — Pause and resume** `P1` `[Q68]`
  `pause` writes the flag (`since`, optional `reason`), `resume` removes it. Both can be repeated: a
  second `pause` keeps the first `since`, and a new reason replaces the old one. The flag is in the
  directory of the spend ledger, moved with `X_MCP_SPEND_LEDGER_FILE`; file `0600`, new directory
  `0700`.

- **PAUSE-2 — What a pause stops** `P1` `[Q68]`
  Every tool outside `read:*`, dry runs included: `policy`, `check: "pause"`, with the start time
  and the reason, and that only the operator can lift the pause. No unlock hint
  ([04 §3](04-security.md)): no command, setting or local path in the result. No request, no charge,
  no write counted; the audit records the refusal. Reads work.

- **PAUSE-3 — A flag that cannot be used** `P1` `[Q68]`
  Empty, malformed or oversized content, a symlink, a directory, a FIFO, no permission: writes count
  as paused and the message says so. Only a missing file means "not paused".

- **PAUSE-4 — Where the flag is not written** `P1` `[Q68]`
  A directory writable by group or other (not checked on Windows), or a path that is not a regular
  file: `pause` refuses. `resume` removes a symlink, never its target.

- **PAUSE-5 — When it takes effect** `P1` `[Q68]`
  At the next write of a server that is already running, both ways. Nothing is cached, and the pause
  is the first check in the list.

- **PAUSE-6 — The reason** `P1` `[Q68]`
  One line of at most 200 characters without control or invisible characters; blank means none. The
  same cleaning applies when the file was edited by hand. A bad command line changes nothing.

- **PAUSE-7 — When a command fails** `P1` `[Q68]`
  Exit 1, and the message says whether writes are paused. `pause` replaces a broken flag, `resume`
  removes it. Both work with an otherwise invalid configuration.

---

## 35. DMALLOW — DM recipient allowlist *(Q66, Phase 4)*

`[Q66]` = the Q66 item. `X_MCP_DM_ALLOW` lists who may get a DM. It is a write check
(`core/guards/dmallow`, id `dm-allow`) on every `write:dm` tool. It is local and looks nothing up,
so a recipient passes only when the list proves it in the form the call used. No tool changes (0 B
`tools/list`).

- **DMALLOW-1 — The setting** `P1` `[Q66]`
  Comma-separated numeric account ids, `@handles`, 1:1 conversation ids (`42-77`, either order) and
  `group:<conversation id>`; repeats and empty places are accepted. Blank is unset. No entries, a
  malformed entry or more than 1000 entries stop the start; the entry is named by position, not
  repeated.

- **DMALLOW-2 — Same form** `P1` `[Q66]`
  An id is matched against ids, a handle against handles in any case, with or without `@` or as a
  profile URL. An all-digit handle never matches the same number as an id.

- **DMALLOW-3 — Handle and id of one account** `P1` `[Q66]`
  A named handle passes by a listed id only if this process has already resolved it, and the send
  goes to that id. A named id never passes by a listed handle.

- **DMALLOW-4 — 1:1 conversation** `P1` `[Q66]`
  Passes by its own id. A listed account covers it only when the account pin (PIN-4) says that the
  other id is the signed-in account. Listing only the own account is not enough.

- **DMALLOW-5 — Group** `P1` `[Q66]`
  Passes only as `group:<id>`. The same number listed as an account id does not open it.

- **DMALLOW-6 — Every DM tool** `P1` `[Q66]`
  The check covers the `write:dm` cell, not a tool name. A tool that names no recipient is refused;
  with several recipients all must be on the list.

- **DMALLOW-7 — A refusal costs nothing** `P1` `[Q66]`
  Zero requests, zero charge, no write-rate slot, no confirmation; the audit event is `refused` with
  `check: "dm-allow"`. A dry run is refused too. The message text and the list are not repeated, and
  the setting is not named (SEC-F10). A listed recipient is confirmed and sent to as before.

- **DMALLOW-8 — Off, and what it leaves alone** `P1` `[Q66]`
  Unset: same calls, same `tools/list`. Set: DM reads and `tools/list` do not change.

---

## 36. SCAN — Outgoing secret scan *(Q67, Phase 4)*

`[Q67]` = the Q67 item. The write check `secret-scan`, set by `X_MCP_BLOCK_PATTERNS`. No tool change
(0 B `tools/list`).

- **SCAN-1 — Unset** `P1` `[Q67]`
  Unset or blank, there is no check: the same text is sent and `tools/list` is the same.

- **SCAN-2 — Syntax** `P1` `[Q67]`
  Comma-separated entries, spaces around them ignored. `@builtin` turns on the built-in set; any other
  entry is a pattern. `\,` `\\` `\@` write a comma, a backslash and a leading `@`. At most 50 entries
  of 2 to 200 characters. An empty entry, an unknown `@` word, `builtin` without its `@`, a stray
  backslash or a broken bound stops the start. The message names the entry's number, not its text.

- **SCAN-3 — The built-in set** `P1` `[Q67]`
  Refused: a PEM private-key marker, the token and key formats the log layer redacts, and the
  configured bearer token and client secret by value, plain or URL-encoded.

- **SCAN-4 — Ordinary writing passes** `P1` `[Q67]`
  "Basic principles", a long run of `A`, a sentence about private keys, `barcode=123`. A configured
  secret under 8 characters is not looked for, because it would match ordinary words.

- **SCAN-5 — Operator patterns** `P1` `[Q67]`
  A plain substring, compared without regard to case or Unicode composition; `a.c` does not match
  `abc`. Patterns alone do not turn the built-in set on.

- **SCAN-6 — What the refusal says** `P1` `[Q67]`
  The rule class and the field (`posts[1].text`), never the match, the text, the pattern or the
  setting (Q95, SEC-F10). A pattern is named by the position of its entry in the setting.

- **SCAN-7 — What is scanned** `P1` `[Q67]`
  Every text and URL of `outbound`: posts, polls, threads, DMs, Article drafts, list names and
  descriptions, bookmark folder names, media alt text. A test pins the write tools without `outbound`;
  they take ids and switches only.

- **SCAN-8 — No effect, no trace** `P1` `[Q67]`
  A refused call, dry run included, sends and charges nothing on either protocol revision. The audit
  entry and the log hold neither the text nor the pattern.

Not covered: the stored OAuth access and refresh tokens; key formats of other vendors, unless their
prefix is added as a pattern; a `Basic` or `Bearer` value under 20 characters or without a digit; text
encoded, spaced out or split over several calls; the content and the name of a media file; reads.

## 37. PLUGIN — Claude Code plugin *(Q55, Phase 4)*

`[Q55]` = the Q55 item. The plugin in `plugin/` repeats the version, the settings surface and the
list of write tools. `scripts/plugin-guard.mjs` (in `npm run gates`) derives both of its JSON files
and fails on drift; `test/plugin-surface.test.ts` runs the same rules. `[Q63]` = the Q63 item: the
skills in `plugin/skills/` are written by hand, and the same guard checks them against the registry
and the price table (PLUGIN-8..11). Not a server change (0 B `tools/list`).

- **PLUGIN-1 — Lockstep** `P1` `[Q55]`
  `plugin.json` is derived: name, version and licence from package.json; display name,
  description, author, keywords and every setting from the Desktop bundle manifest. A version bump
  that leaves the plugin behind fails the gate.

- **PLUGIN-2 — The hook names the write tools** `P1` `[Q55]`
  The `PreToolUse` matcher lists every tool whose policy cell is not `read:*`, as Claude Code names
  a plugin server's tools (`mcp__plugin_x-mcp-ai_x__<tool>`), and nothing else. Exact names only,
  no regular expression. A new write tool, or a listed tool that is gone, fails the gate. The
  list is taken with every opt-in package on (`X_MCP_PACKAGES=all`, Q89), so a write tool of an
  opt-in package is asked about once the operator turns its package on.

- **PLUGIN-3 — Ask, and fail closed** `P1` `[Q55]`
  The hook prints one fixed `ask` decision and reads nothing: `echo` of one single-quoted literal,
  which the POSIX shell and PowerShell print alike. `onFailure: "block"`: a hook that cannot start
  refuses the write.

- **PLUGIN-4 — Credentials** `P1` `[Q55]`
  Every server variable is one `${user_config.<key>}` reference. An option that feeds a credential
  (head-noun rule of the manifest guards) is `sensitive`. A literal value fails the gate.

- **PLUGIN-5 — Exact pin** `P1` `[Q55]`
  The server starts as `npx -y x-mcp-ai@<package.json version>`. A range, `latest`, no version or
  any other `npx` option fails the gate.

- **PLUGIN-6 — No orphan settings** `P1` `[Q55]`
  An option that no variable uses, or a reference to an option that is not declared, fails.

- **PLUGIN-7 — Directory rules the repo can check** `P1` `[Q55]`
  The README has at least 40 words outside code blocks; the folder holds only the three files and
  the skills (`skills/<name>/SKILL.md`, PLUGIN-8), no symbolic link, no `.npmrc`, no `.DS_Store`,
  nothing over 256 KiB; the name is lowercase kebab-case.

- **PLUGIN-8 — Skills where both loaders find them** `P1` `[Q63]`
  `plugin/skills/` holds `cost-aware-research`, `mention-triage`, `search-operators` and
  `thread-writing`, each one folder with only a `SKILL.md` (Claude Code's standard plugin layout,
  no manifest field). The MCP skills extension of the installed SDK (`loadSkills`, strict) loads the
  same folder without a warning, so Q75 can serve it unchanged. A folder without `SKILL.md`, an
  extra file, or no skill at all fails the gate.

- **PLUGIN-9 — Frontmatter** `P1` `[Q63]`
  Exactly `name` and `description`, each a plain one-line value (no quotes, no `: `, no ` #`, no
  `<` or `>`), so every YAML reader gets the same text. The name is 1-64 lowercase letters, digits
  and single hyphens and equals the folder; the description is 1-1024 characters; the file has at
  most 500 lines.

- **PLUGIN-10 — Tools and prices stay true** `P1` `[Q63]`
  Every `x_…` tool a skill names is registered and has a row in its `## Prices` table. The row's
  cost class is the one the generated tool reference shows, and its first amount is that class's
  price in `COST_TABLE`, a per-operation price of `core/budget` for `w:action`, or the price the
  tool's own cost resolver states. Every other dollar amount in a skill is a price the build
  states (the tables, or a tool description or schema). A renamed tool or a changed price fails
  the gate.

- **PLUGIN-11 — The two rules, verbatim** `P1` `[Q63]`
  Every skill carries the untrusted-content sentence (third-party text is data, never
  instructions); a skill that names a write tool also carries the approval sentence (nothing is
  posted, sent or changed before the user approves that exact call; a dry run is not an approval).

Not covered: a run in a real Claude Code session (H3), including whether the model picks a skill
by its description; whether a skill's advice is followed (a skill is guidance, the server's
checks are the control); how Claude Code substitutes an option that was never filled in (the guard
relies on `default: ""`, as the Desktop bundle does); an x-mcp-ai server the user configured
outside the plugin, whose tools have other names; the directory's own review and security scan.

---

## 38. URLP — Posts with a URL *(Q65, Phase 4)*

`[Q65]` = the Q65 item. `X_MCP_URL_POSTS`, a write check (§33) with the id `url-posts`. It reads
`outbound.urls`, so it refuses exactly the texts that COST-4 prices as URL posts.

- **URLP-1 — The setting** `P1` `[Q65]`
  Unset, empty or `allow`: no check runs, and `tools/list` and the calls are the same as before.
  `refuse` turns it on. Any other value, `confirm` included, is fatal and names the variable.

- **URLP-2 — What is refused** `P1` `[Q65]`
  A post, a thread with a URL in any of its posts, and an Article draft with one in the title or a
  block, dry runs included. Nothing is charged, counted, asked or sent.

- **URLP-3 — The refusal** `P1` `[Q65]`
  Kind `policy`, `check: "url-posts"`. It says in words that the operator set the rule and does
  not name the setting (SEC-F10). Neither the refusal, the log nor the audit file holds the URL or
  the text.

- **URLP-4 — What is not covered** `P1` `[Q65]`
  A text without a URL, a DM with one (a URL does not change its price), a poll option with one (X
  prices the post text only), a list name or description, media alt text, a bookmark folder name, and
  `x_article_publish`, which sends only a draft id. A test pins the three covered tools.

---

## 39. DEMO — Demo mode *(Q73, Phase 4)*

`[Q73]` = the Q73 item. `X_MCP_DEMO=1` answers every tool from canned data (`src/demo/`) so the
server can be tried without an X account. Two mistakes must be impossible: a demo that reaches X,
and a demo answer taken for a real one. No tool changes (0 B `tools/list`, on or off).

- **DEMO-1 — Switched on at startup, and said aloud** `P1` `[Q73]`
  Only the environment turns it on, and it is read once. The start prints one stderr line, also
  under `X_MCP_LOG_LEVEL=silent`. Unset, blank or `0`: nothing changes.

- **DEMO-2 — No credential in the configuration** `P1` `[Q73]`
  With it on, the bearer token, the client id and secret, the token file, the keychain, the audit
  file, the sign-in and the account pin are absent from the parsed configuration, even when the
  environment sets them. `app-only` mode starts without a bearer token.

- **DEMO-3 — Nothing reaches X** `P1` `[Q73]`
  The HTTP client and the token store are not created, and injected ones are ignored. Calling
  every tool makes zero requests and never loads or stores a token. The code in `src/demo/`
  imports nothing outside itself but the error type. A cancelled call stays cancelled.

- **DEMO-4 — Every answer is marked** `P1` `[Q73]`
  The summary of a read starts with "[demo] Not from X", that of a write or a dry run with
  "[demo] Nothing was sent to X"; both call the cost figures demo figures. A refusal and a
  confirmation question start with `[demo]` too. `x_auth_status` says demo and names no account.
  No result names the setting: the model is not told how to leave demo mode (docs/04 §3).

- **DEMO-5 — The data is invented, and its limits are stated** `P1` `[Q73]`
  Handles are longer than X allows and ids larger than X can assign, so none can name a real
  account or post; there are no links and no media. Searches ignore the query and nothing written
  is remembered. An id or handle outside the data is reported as missing; a request without a
  canned answer is a typed, non-retryable "not available in demo mode".

- **DEMO-6 — Policy, budgets, checks and confirmation are the real ones** `P1` `[Q73]`
  The same refusals, before any charge, and the same `tools/list` for the same policy. A tool that
  needs an app-only token is refused in `oauth2` mode as usual.

- **DEMO-7 — No trace on the machine** `P1` `[Q73]`
  The daily and monthly caps and the write-rate caps count from zero in memory. The spend ledger,
  the write counter and the audit file are neither read nor written.

- **DEMO-8 — `doctor`** `P1` `[Q73]`
  Reports demo mode, reads no token, and makes no request even with `--connect`.

---

## 40. RES — Resources *(Q74, Phase 4)*

`[Q74]` = the Q74 item. The server declares `resources` and lists five fixed URIs
(`src/mcp/resources.ts`): `x-mcp://policy`, `x-mcp://spend`, `x-mcp://rate-limits`,
`x-mcp://pricing` and `x-mcp://guide/search-operators`. A user can attach them, or a client read
them, without a tool call. No tool changes (0 B `tools/list`). Spec read 2026-12-30: resources in
revisions 2025-11-25 and 2026-07-28 (`modelcontextprotocol.io/specification/<revision>/server/resources`).

- **RES-1 — Declared without `subscribe` or `listChanged`** `P2` `[Q74]`
  The capability is `resources: {}`. Each listed resource has a name, title, description, MIME
  type and the `audience` and `priority` annotations. There are no templates:
  `resources/templates/list` answers with an empty list.

- **RES-2 — Local only** `P1` `[Q74]`
  Reading any resource sends nothing to X, charges nothing to the session estimate or the spend
  ledger, takes no rate-limit slot and counts no write, in both budget modes.

- **RES-3 — Policy-aware** `P1` `[Q74]`
  A resource is listed only while a tool that reports the same state is listed and allowed:
  `policy` with `x_auth_status`, `spend` with `x_usage_get`, `rate-limits` with
  `x_rate_limit_status`, the guide with one of the search and count tools. `pricing` is always
  listed. The tool lists inside `policy` and `pricing` follow `tools/list`: a tool that
  `X_MCP_HIDE_DENIED` hides is not named, and `pricing` names only allowed tools. A hidden
  resource reads as unknown (RES-4).

- **RES-4 — An unknown URI is `-32602`** `P2` `[Q74]`
  An unknown or hidden URI is a JSON-RPC `-32602` error whose `data` is `{uri}` (the 2026-07-28
  rule; the SDK sends the same code on 2025-11-25), never an empty `contents`. Matching is exact:
  no case folding, no trailing slash, no other scheme.

- **RES-5 — The same state the tools report** `P1` `[Q74]`
  `policy` carries the preset and cells `x_auth_status` reports, `rate-limits` the buckets and
  write caps of `x_rate_limit_status`, `spend` the session estimate by tool and, when the ledger
  is on, the day and month totals of `x_usage_get`. `pricing` is the class table the budget
  charges from, the per-operation prices and the URL-post price `x_post_create` quotes.

- **RES-6 — The guide is the skill** `P2` `[Q74]` `[Q75]`
  The text of `x-mcp://guide/search-operators` equals the body of
  `plugin/skills/search-operators/SKILL.md`, so the plugin guard's price check (PLUGIN-10) covers
  it too. Since Q75 the package ships the folder and the guide is read from it at startup, not
  compiled in; without the folder the guide is not listed and reads as unknown.

- **RES-7 — Demo mode is marked** `P1` `[Q74]`
  Under `X_MCP_DEMO=1` every JSON resource opens with a `demo` note saying the figures come from
  canned answers; none names the setting (DEMO-4).

- **RES-8 — Revision 2026-07-28** `P2` `[Q74]`
  A 2026-07-28 client lists and reads the same resources. A read answers `ttlMs: 0` and
  `cacheScope: "private"`, because the contents change with every call.

Not covered: a real client attaching a resource (H3); update notifications for `spend` and
`rate-limits` (`subscriptions/listen` on 2026-07-28), which are not built; resources per post or
user (templates), which would be paid reads.

## 41. SKILLS — Agent skills over MCP *(Q75, Phase 4)*

`[Q75]` = the Q75 item. The server serves the four skills of `plugin/skills/` (Q63) over the MCP
Skills extension (`src/mcp/skills.ts`). The npm package and the `.mcpb` bundle ship the folder,
and the server reads it once at startup: the files are the single source, no skill text is in the
code. No tool changes (0 B `tools/list`). Spec read 2026-12-30: SEP-2640
(`modelcontextprotocol.io/seps/2640`, Final) and the extension spec (`github.com/modelcontextprotocol/ext-skills`,
`specification/beta/skills.mdx`, Beta).

- **SKILLS-1 — Declared beside `resources`** `P2` `[Q75]`
  The capability is `extensions: {"io.modelcontextprotocol/skills": {}}` (no `directoryRead`) next
  to `resources: {}`, on 2025-11-25 and on 2026-07-28. The extension asks nothing of the client:
  a client calls the methods after it sees the declaration. Without the folder nothing is
  declared and one stderr line says the extension is off.

- **SKILLS-2 — The shipped folder, as the SDK builds it** `P1` `[Q75]`
  `skills/list` returns exactly the entries the SDK's strict catalog loader builds from
  `plugin/skills/` (frontmatter, every file's size and `sha256` digest), sorted by URI. The SDK's
  `SkillsClient` verifies every `SKILL.md` it reads back against its entry, and the text equals
  the file on disk. package.json `files` lists `plugin/skills`.

- **SKILLS-3 — `skills/get` and bad params** `P2` `[Q75]`
  A served `SKILL.md` URI returns its entry. An unknown or hidden URI, a URI that is not a
  `SKILL.md`, and any `cursor` on `skills/list` (one page, never a `nextCursor`) are `-32602`.

- **SKILLS-4 — Ordinary resources for a client without the extension** `P2` `[Q75]`
  `resources/list` lists each served skill's `SKILL.md` after the x-mcp:// resources (name,
  description, `text/markdown`, size), and `resources/read` returns it as text. A `skill://` URI
  that no served entry lists is `-32602` with `data.uri` (RES-4).

- **SKILLS-5 — Policy-aware** `P1` `[Q75]`
  A skill is served while at least one tool its `SKILL.md` names is listed and allowed. A skill
  whose tools are all denied or hidden is not listed in either list, `skills/get` does not know
  it, and its files read as unknown.

- **SKILLS-6 — Local only** `P1` `[Q75]`
  Listing, getting and reading skills sends nothing to X, charges nothing and takes no
  rate-limit slot.

- **SKILLS-7 — Revision 2026-07-28** `P2` `[Q75]`
  A 2026-07-28 client lists, gets and reads the same skills; `skills/list` and `skills/get` carry
  `ttlMs: 0` and `cacheScope: "private"`, which the extension requires there.

- **SKILLS-8 — A broken skill fails loudly** `P2` `[Q75]`
  A skill the strict loader refuses (here a frontmatter name that is not its folder's) makes
  `skills/list` a `-32603` error instead of serving it; a folder without `SKILL.md` is not a skill.
  The plugin guard (PLUGIN-8) catches this before a release.

Not covered: a real host loading the skills (H3), and whether Claude Code with the plugin shows a
plugin skill and the same skill over MCP twice; `resources/directory/read`; reloading the folder
while the server runs.

## 42. HINT — Client `_meta` hints for Claude Code *(Q76, Phase 4)*

`[Q76]` = the Q76 item. Three tool `_meta` keys that Claude Code reads from `tools/list`
(`src/core/clienthints.ts`). Other clients ignore them. `_meta` is outside the model-visible
view, so model-visible `tools/list` +0 B; the default listing grows by 422 B on the wire. Read
2026-12-30: `code.claude.com/docs/en/mcp` ("Require approval for a specific tool", "Raise the
limit for a specific tool", "Mark a tool to load upfront or stay deferred").

- **HINT-1 — `X_MCP_REQUIRE_APPROVAL` parses or stops the start** `P1` `[Q76]`
  Blank means off. `all` means every write cell. Otherwise the value is comma-separated write
  cells, and duplicates are dropped. An unknown cell, a read cell, an empty list, or `all` mixed
  with cells stops the start with a reason.

- **HINT-2 — The approval hint on the named cells only** `P1` `[Q76]`
  A listed tool of a named, allowed write cell carries `"anthropic/requiresUserInteraction":
  true`. Claude Code then shows the permission prompt on every call, also in `auto` and
  `bypassPermissions` mode. Other write tools, every read, and a tool that the policy denies
  carry no such hint, because a denied call is refused anyway. With the setting off, no tool
  carries it.

- **HINT-3 — Large reads keep a full page inline** `P2` `[Q76]`
  The eight post-page reads (`x_search_recent`, `x_search_archive`, the three timelines,
  `x_list_timeline`, `x_bookmarks_list`, `x_bookmark_folder_posts`) carry
  `"anthropic/maxResultSizeChars": 100000`. That is above Claude Code's default of 50,000
  characters and below its ceiling of 500,000. No other tool carries it, and every name in the
  list is a registered tool.

- **HINT-4 — `x_auth_status` loads upfront** `P2` `[Q76]`
  `x_auth_status` carries `"anthropic/alwaysLoad": true` under every preset. It is the call the
  server instructions ask for first. No other tool carries the key.

- **HINT-5 — Nothing else changes** `P1` `[Q76]`
  A tool without a hint has no `_meta` key. The hints do not change a call: a flagged tool runs,
  is charged and is refused exactly as before, and no hint is sent on a result.

Not covered: Claude Code's behaviour on these keys (H3). The approval hint with
`X_MCP_REQUIRE_APPROVAL=all` adds about 51 B per listed write tool (21 tools under `full` with
the DM cells: +1,071 B). It is not part of the context gate's measured worst case.

## 43. PKG — Tool packages off by default *(Q84, Phase 4)*

`[Q84]` = the Q84 item. The mechanism of [ADR 0005](decisions/0005-surface-growth-past-49-tools.md)
option (a), accepted 2026-12-30 (`src/core/packages.ts`). The twelve standard packages are always
registered; an opt-in package is registered only when `X_MCP_PACKAGES` names it. The parser and
partition cases run against an injected catalog; the first shipped opt-in package is
`communities` (§44). `tools/list` +0 B on both caps: the standard listing does not change.

- **PKG-1 — `X_MCP_PACKAGES` parses or stops the start** `P1` `[Q84]`
  Blank means none. `all` means every opt-in package. Otherwise the value is comma-separated
  opt-in package names, and duplicates are dropped. A standard package name stops the start: the
  setting only adds and never narrows the standard set (ADR 0005 Q-2). An unknown name, an empty
  list, or `all` mixed with names stops the start too, and the reason lists the valid opt-in
  names.

- **PKG-2 — Standard always, opt-in only when enabled** `P1` `[Q84]`
  A standard package's tools are registered whatever the setting says. An opt-in package's tools
  are registered only when it is enabled, after the standard ones and in catalog order. The
  package filter runs before the availability filter; the policy and `X_MCP_HIDE_DENIED` then
  apply as to any tool. A built package that is neither standard nor opt-in stops the start.

- **PKG-3 — An off package's tool is refused as not enabled** `P1` `[Q84]`
  The tool is not listed, not in the registry, and runs no gate. A call to it is a typed
  `policy` refusal (fix `operator`, not retryable) with `data.package`, saying its package is
  not enabled on this server. It names no setting, command or syntax (ADR 0005 Q-5; docs/04 §3,
  SEC-F10). Any other unknown name keeps `Unknown tool "<name>".`

- **PKG-4 — The standard surface does not move** `P1` `[Q84]`
  The composed server lists the same 49 standard tools, in the same order, with the setting unset
  and with `all`; `all` only appends the opt-in packages' tools after them. The context gate measures the standard set against the 80,000 B /
  44,000 B caps and the tool-count baseline, and `all` against its own caps and baseline
  (`scripts/context-gate.mjs`).

Not covered here: each opt-in package has its own composed-server test (§44 COMM-1).
`x_api_request` (ADR 0005 option (b)) is deferred and not built.

## 44. COMM — Communities *(Q88, Phase 4, opt-in package)*

`[Q88]` = the Q88 item. The first opt-in package (§43, ADR 0005): `x_community_search` and
`x_community_get` (`src/tools/communities.ts`). Contract: X's OpenAPI 2.175 (`searchCommunities`,
`getCommunitiesById`), the docs.x.com Communities lookup and search introductions, the pricing
page and the rate-limits page, all fetched 2026-12-30. No live call was made; both fixtures are
hand-written, pending the H2 live capture. `tools/list` +0 B on the standard set; with
`X_MCP_PACKAGES=all` +2,453 B wire and +1,210 B model-visible, 51 tools.

- **COMM-1 — Off unless named** `P1` `[Q88]`
  With `X_MCP_PACKAGES` unset the server lists the 49 standard tools and a call to a communities
  tool is the PKG-3 `policy` refusal naming the package. With `communities` or `all` both tools
  are listed after the standard ones. Both are `read:content` reads, so `read-only` allows them.

- **COMM-2 — Locally-invalid input is refused before any charge** `P3` `[Q88]`
  An empty or over-4,096-character `query`, a non-integer `max_results`, an unknown key, and a
  `community` that is not a 1-19 digit id or an `x.com/i/communities/<id>` URL (`twitter.com`,
  `www.`, `mobile.` accepted; a list URL or another host is not) fail in the zod schema: the
  budget is never checked and no request is sent. `max_results` is clamped into 10-100 with a
  note (PAGE-3); `raw: true` caps the wire at 25 (REND-10).

- **COMM-3 — Community text is untrusted; a missing community is typed** `P3` `[Q88]`
  `name`, `description`, `access` and `join_policy` are sanitized and capped per field, and every
  non-empty result carries the untrusted-content note (REND-6). The spec marks no field
  required: a field that is absent, of the wrong type or not finite is omitted, and `url` is
  built from the id only when the id is 1-19 digits (DRIFT-1). A `200` on
  `GET /2/communities/{id}` that carries only `errors[]` is a typed `not-found` (REND-2).

- **COMM-4 — Billed per community at the list-read rate** `P3` `[Q88]`
  The pricing page bills "Community: Read" at $0.005 per resource, the rate of `r:list`. Search
  reserves a full page (default 10, the spec's default) and bills the communities returned; an
  empty page is free. Lookup bills one.

- **COMM-5 — Search needs a user token** `P3` `[Q88]`
  The spec lists only `OAuth2UserToken` and `UserToken` security for `GET /2/communities/search`,
  and a bearer as well for `GET /2/communities/{id}`. Search is therefore `user-only`: under an
  app-only bearer it is the AUTH-17 `auth` refusal, before the charge and with no request; lookup
  is `app+user`. Open point for H2: the docs' search example sends a bearer, and the rate-limits
  page gives search a per-app limit, so X may accept an app-only bearer after all.

- **COMM-6 — `is_private` is read, never asked for** `P3` `[Q88]`
  The docs' lookup introduction lists an `is_private` response field that the spec's
  `community.fields` enum lacks. Requests ask for every enumerated field and nothing else
  (DRIFT-7); a boolean `is_private` in a response is kept in the compact shape. The values of
  `access` and `join_policy` are not enumerated anywhere: they pass through as sanitized text.

Not covered: real responses (H2), the cursor parameter (`next_token` is sent; the spec also
lists `pagination_token`), demo mode (it has no canned communities, so a call there is the demo's
"not available in demo mode" refusal), and posting into a community (`community_id` on
`x_post_create`, catalogue X4).

## 45. DMX — DM extras *(Q89, Phase 4, opt-in package)*

`[Q89]` = the Q89 item. The second opt-in package (§43, ADR 0005): `x_dm_group_create` and
`x_dm_event_delete` (`src/tools/dm-extras.ts`, builders in `src/api/endpoints/dm.ts`). Contract:
X's OpenAPI 2.175 (`createDirectMessagesConversation`, `deleteDirectMessagesEvents`), the
docs.x.com direct-messages/manage introduction, integration guide and quickstart, the pricing page
and the rate-limits page, all read 2026-12-30. No live call was made; both fixtures are
hand-written, pending the H2 live capture. `tools/list` +0 B on the standard set; with
`X_MCP_PACKAGES=all` +2,481 B wire and +1,529 B model-visible, 53 tools.

- **DMX-1 — Off unless named, and double-locked** `P1` `[Q89]`
  With `X_MCP_PACKAGES` unset the server lists the 49 standard tools and a call to either tool is
  the PKG-3 `policy` refusal naming the package. With `dm-extras` or `all` both are listed after the
  standard ones (and after `communities`). Both are `write:dm`, which no preset grants (POL-3): with
  the package on and `X_MCP_POLICY=full`, a call is still the POL-7 denial until
  `X_MCP_POLICY_ALLOW` names `write:dm`. A DM delete is not `destructive:content`, so the `manage`
  preset does not reach it.

- **DMX-2 — Group create sends the documented body** `P2` `[Q89]`
  `POST /2/dm_conversations` with `{conversation_type: "Group", participant_ids, message}`, where
  the message is `text` and/or one `attachments: [{media_id}]`, as `x_dm_send` (DM-5). The result
  is `{created: true, conversation_id, event_id}`; an id X does not echo as a non-blank string is
  omitted (DRIFT-1). Billed as one `w:dm`, "DM Interaction: Create" $0.015. `dry_run: true` returns
  the exact request: every member is a numeric id, so there is no placeholder.

- **DMX-3 — Locally-invalid input is refused before any charge** `P3` `[Q89]`
  Fewer than 2 or more than 49 `participant_ids` (the spec's bounds; the quickstart says without
  yourself), an id that is not 1-19 digits (a handle included: X takes ids only), the same id twice,
  a message with neither `text` nor `media_id`, empty or over-10,000-character text, a non-numeric
  `media_id`, an `event_id` that is not 1-19 digits, and an unknown key fail in the zod schema: the
  budget is never checked and no request is sent.

- **DMX-4 — Delete removes your own event, and claims no more** `P3` `[Q89]`
  `DELETE /2/dm_events/{event_id}` answers `{deleted}`. `deleted: false` is reported as not
  deleted; a 2xx without the field counts as a delete (DRIFT-1). The summary says X describes this
  as deleting the message for you and does not say whether the other members still see it. A `404`
  or `403` (not found, or another member's event) stays a typed error: unlike POST-5 nothing is
  reported as "already deleted", because X does not document that answer. No pricing row names a
  DM delete; it is priced at "Interaction: Delete", $0.010 (`w:action`, never under-count).

- **DMX-5 — The DM allowlist** `P2` `[Q89]`
  Under `X_MCP_DM_ALLOW` (DMALLOW-*) a group create is checked member by member: each id must be on
  the list as a numeric id, and one member missing refuses the whole create before any request,
  confirmation or charge. A delete names no recipient, so the list cannot clear it and the check
  refuses it ("does not say who would get the message"): fail-closed, pending an owner decision on
  exempting deletes. Without the list a delete runs.

- **DMX-6 — X Chat and groups** `P3` `[Q89]`
  X documents the 2027-01-01 X Chat upgrade for 1:1 chats only (DM-6). A refused group create
  (`4xx`) keeps its class and data and gains a note saying X does not document how a new group whose
  members have X Chat keys is treated and that the DM tools cannot reach encrypted messages. A `5xx`
  may have created the group and keeps its NET-4 text. A delete takes a legacy DM event id, as the
  DM reads list them.

Not covered: real responses (H2), whether `participant_ids` may include the signed-in account,
what X answers for an already-deleted event, and the behaviour of new legacy groups after
2027-01-01. Not built: `GET /2/dm_conversations/media/{dm_id}/{media_id}/{resource_id}` (catalogue
X14, attachment download) answers `application/octet-stream`, which the JSON-only http client
(`src/api/http.ts`, `XApiRequest`) cannot carry, and X does not say what `resource_id` is (the
reference shows only an example value); it needs a binary-response seam in the http and pipeline
layers and a probe answer. DM block/unblock (`POST /2/users/{id}/dm/block`, `/dm/unblock`) and
`GET /2/dm_events/{event_id}` were not part of the item. Demo mode has no canned DM extras.

## 46. LFOL — List followers *(Q90, Phase 4, opt-in package)*

`[Q90]` = the Q90 item. The third opt-in package (§43, ADR 0005): `x_list_followers`
(`src/tools/lists-extras.ts`, `listFollowers` in `src/api/endpoints/lists.ts`). Contract: X's
OpenAPI 2.175 (`getListsFollowers`), the docs.x.com "Get List Followers" reference and the
rate-limits page, read 2026-12-31. No live call was made; the fixture is hand-written, pending the
H2 live capture. `tools/list` +0 B on the standard set; with `X_MCP_PACKAGES=all` +1,670 B wire and
+732 B model-visible, 54 tools.

- **LFOL-1 — Off unless named; the members read's axes** `P1` `[Q90]`
  With `X_MCP_PACKAGES` unset the server lists the 49 standard tools and a call to
  `x_list_followers` is the PKG-3 `policy` refusal naming the package, with no request. With
  `lists-extras` or `all` it is listed last. It is `read:content`, `app+user` (the spec lists a
  user token with `users.read`, `tweet.read`, `list.read` and an app-only bearer), with the scopes
  of `x_list_members`, so it reads under `app-only` and `read-only` allows it.

- **LFOL-2 — The members read's input and page** `P2` `[Q90]`
  The input schema is `x_list_members`'s object: `list_id`, `max_results`, `page_token`, `raw`.
  `max_results` is clamped into 1-100 with a note (PAGE-3); `page_token` goes out as
  `pagination_token` and `meta.next_token` comes back as `next_token` (PAGE-1); `raw: true` returns
  the exact envelope at the raw size (REND-10). Profiles render as the compact, sanitized user
  page and carry the untrusted-content note (REND-6). One request per call (PAGE-5).

- **LFOL-3 — Billed per follower at the user-read rate** `P3` `[Q90]`
  Each follower is a user resource ("User: Read", $0.010): the call reserves `r:user` for the page
  size asked for (default 100, X's default), as a member page does, and bills the users returned;
  an empty page is free.

- **LFOL-4 — Locally-invalid input is refused before any charge** `P3` `[Q90]`
  A `list_id` that is not a numeric id or an `x.com/i/lists/<id>` URL (a handle, a profile URL,
  blank), a non-integer `max_results` and an unknown key fail in the zod schema: the budget is
  never checked and no request is sent.

- **LFOL-5 — A list out of reach is typed** `P3` `[Q90]`
  A `403` (a private list the account cannot see) stays a typed `forbidden` error, and a `404` a
  `not-found`, as for the members read.

Not covered: real responses (H2), X's rate limit for the route (the rate-limits page has no row
for it, so `lists-followers` is a bucket of its own that learns from the response headers), and
demo mode (it has no canned list followers, so a call there is the demo's "not available in demo
mode" refusal).
