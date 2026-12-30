# Security Policy

x-mcp-ai gives an LLM agent write access to a real, billed social-media account, so security
reports are taken seriously and handled with priority over feature work. This page tells you
what is supported, how to report privately, what is in scope, and what to expect in return.

## Supported versions

x-mcp-ai is pre-1.0. Only the **latest published 0.x release** receives security fixes; there
are no backports to earlier 0.x versions — the fix for a confirmed issue ships as the next 0.x
release, and the remediation is always "upgrade to latest".

| Version              | Supported          |
| -------------------- | ------------------ |
| latest 0.x release   | ✅ security fixes  |
| older 0.x releases   | ❌ upgrade instead |
| unreleased `main`    | ❌ not supported   |

## Reporting a vulnerability

Please report security issues **privately** — do not open a public issue, discussion, or pull
request for anything exploitable.

- Use **GitHub private vulnerability reporting**: on this repository, open the **Security**
  tab and choose **Report a vulnerability** (GitHub Security Advisories). The report is
  visible only to you and the maintainer until a fix is coordinated.
- There is **no security email address** for this project — the private advisory flow above
  is the only reporting channel.

A useful report includes: the x-mcp-ai version, Node version and OS, the auth mode
(`oauth2` / `app-only`) and policy preset in effect, minimal steps to reproduce, and the
impact you believe it has (which asset from the threat model is affected). **Never include
tokens, bearer values, client secrets, or token-file contents in a report** — redact them.

## Response expectations

This is a solo-maintainer project distributed under the MIT License with no warranty; response
is **best-effort and there is no formal SLA**. As a working expectation:

- **Acknowledgement** within a few days of the advisory being opened.
- **Triage verdict** (accepted / declined / needs info) typically within two weeks.
- **Fix** for confirmed issues released as promptly as a single maintainer allows, as a new
  0.x release; the advisory is published after the fix ships, with credit to the reporter
  unless you prefer otherwise.

Please practice coordinated disclosure: give the fix a chance to ship before publishing
details publicly.

## Scope

The full threat model (T1–T17) lives in [`docs/04-security.md`](docs/04-security.md); reports
are triaged against it. Terminology below matches that document.

**In scope** — anything that defeats a control the design promises:

- **Token custody.** Token or profiles file written with wide permissions, symlink/TOCTOU on
  the token store, refresh-rotation races that lock out the account, or token/secret material
  leaking into tool results, logs, or error objects (T1–T3, T13, T16, §6).
- **Bearer-token exfiltration / confused deputy.** The `Authorization` header attached to a
  host outside the `api.x.com` / `upload.x.com` allowlist, or a redirect followed on a
  token-bearing request (T8, T10, §4.4).
- **Policy bypass.** Any way to execute a tool whose `operation:domain` cell the resolved
  policy denies — including deny not beating allow, preset resolution errors, or a refusal
  leaking an unlock hint (a setting name, value, syntax or command), whether from a policy
  denial for any cell or from one of the operator-set controls below (T4, §3.3, §3.5).
- **Media-upload containment escape.** A path that escapes `X_MCP_MEDIA_DIR` via `../`
  traversal, symlinks, or a TOCTOU swap between sniff and upload (T9, §7).
- **Authorize-flow weaknesses.** Missing/unvalidated `state`, a listener reachable beyond
  `127.0.0.1`, code or verifier echoed to logs/argv/browser, multi-use codes (T12, §4.3).
- **Prompt injection via rendered third-party content, where a server-side control fails**
  — smuggling code points (zero-width, bidi overrides) surviving ingest stripping,
  third-party text interpolated into error messages or logs, missing untrusted-content
  marking, or an injection that yields any of the bypasses above (T14, §5).
- **Budget bypass.** Any way for the model to raise or disable the operator-set credit
  budget (T7).
- **Supply chain.** Anything wrong with the published artifact itself — an install script that
  should not be there, a tarball whose contents do not match the tagged source, a broken
  provenance attestation, or a typosquat package impersonating `x-mcp-ai` (T15).

**Out of scope:**

- The model **following injected instructions within cells the operator granted** — the
  untrusted-content marking of §5 is a signal, not a semantic filter, and the policy model is
  the stated control (Scenario A residual risk in docs/04).
- Vulnerabilities in the X API platform, in MCP clients, or in co-resident MCP servers
  (T11) — report those to their owners.
- Issues that require the operator to ignore the documented hardening checklist (e.g. a
  world-readable token directory, which the server already warns about or refuses).
- Denial of service against your own session, and cost overruns that the configuration never
  promised to prevent — `X_MCP_BUDGET_MODE=warn` is the documented default and warns rather
  than refuses, and no cap exists at all until `X_MCP_CREDIT_BUDGET` is set. Enforcement
  failing under `hard` with a cap set **is** in scope (see "Budget bypass" above).

## Safe harbor

Security research conducted in good faith — using only accounts and machines you own or have
permission to test, making a genuine effort to avoid privacy violations and service
disruption, and reporting through the private channel above — is considered authorized, and
the maintainer will not pursue or support legal action against you for it.

## Security model (summary)

The full design contract is [`docs/04-security.md`](docs/04-security.md); the load-bearing
controls are:

- **Two-axis policy is the real control.** Every tool maps to an `operation:domain` cell.
  Writes are opt-in; `deny` beats `allow` beats preset. This — not text filtering — is the
  primary defense against prompt injection reaching a write.
- **Direct messages are double-locked.** `read:dm` and `write:dm` belong to **no** preset, not
  even `full`, and must be granted explicitly. Their unlock hint is withheld from policy errors
  so a compromised model cannot learn how to self-escalate.
- **Host-scoped credentials (confused-deputy defense).** The `Authorization` header is attached
  only for the API allowlist (`api.x.com`, `upload.x.com`), and redirects are never followed on
  token-bearing requests, so a token cannot leak to a look-alike host.
- **Hardened token storage.** The OAuth 2.0 token file is created `0600` with
  `O_NOFOLLOW`/`O_EXCL`; refresh is single-flight with reload-under-lock and fails closed on a
  refresh error rather than falling back to a stale token.
- **Untrusted-content marking.** Post and user text returned to the model is marked as
  untrusted. Marking is a signal, **not** a semantic filter — the policy model is what actually
  contains a hostile instruction embedded in fetched content.
- **Media default-deny.** Uploads are refused unless the source file `realpath`s inside
  `X_MCP_MEDIA_DIR`, preventing an agent from exfiltrating arbitrary local files as media.
- **Operator-immutable cost budget.** `X_MCP_CREDIT_BUDGET` / `X_MCP_BUDGET_MODE` (and the
  persisted `X_MCP_DAILY_BUDGET` / `X_MCP_MONTHLY_BUDGET`) are set by the operator via
  environment; the model cannot raise or disable them, and every result reports `cost_usd`
  and the running session total. The spend ledger file is created `0600` in a `0700`
  directory and is never opened through a symlink.
- **Write audit log (opt-in).** `X_MCP_AUDIT_FILE` records every write-tool call — allowed,
  refused or failed — as one JSON line of ids, outcome and cost. It never contains post or
  DM text, handles, URLs, names or tokens, is created `0600`, is never opened through a
  symlink, and a failure to write it never blocks a call.
- **Operator-set write-rate caps (opt-in).** `X_MCP_WRITE_LIMITS` bounds how many write calls
  an agent can make per UTC hour and day, across restarts and processes; the model cannot
  raise or disable the caps. With a cap set, a counter file that cannot be read or written
  refuses writes rather than dropping the cap. The counter file (`X_MCP_WRITE_COUNTER_FILE`)
  holds only timestamps and policy cells, is created `0600` and is never opened through a
  symlink.
- **Human confirmation of writes (opt-in).** `X_MCP_CONFIRM_WRITES` makes the chosen write
  calls wait for the human's yes in the MCP client (elicitation) before anything is sent or
  charged; the model cannot answer, change or disable it. A client that cannot ask refuses
  those calls unless the operator sets `X_MCP_CONFIRM_FALLBACK=proceed`. It guards against
  an injected or confused agent, not a compromised client: a client hook that auto-accepts
  elicitation answers for the human. The value `after-read` asks before every write, but only
  once the server process has returned content from X; it narrows the window for an injected
  instruction and does not make an agent safe.
- **Account pin (opt-in).** `X_MCP_EXPECT_USER` names the one X account the server may act as.
  `authorize` records the account beside the token, and every call that can reach X compares
  that record first: a token of another account, or one with no account recorded, is refused
  before any request or charge. It guards against a mistaken sign-in, not against someone who
  can edit the token file.
- **DM recipient allowlist (opt-in).** `X_MCP_DM_ALLOW` names who may get a DM; a send to anyone
  else, or one that names no recipient, is refused locally and fails closed.
- **Outgoing secret scan (opt-in).** `X_MCP_BLOCK_PATTERNS` refuses a write whose text or URL
  carries a private-key block, a known token or key format, this server's own configured
  secrets (`@builtin`) or one of the operator's substrings. The refusal names the field and the
  rule, never the text or the pattern. It catches mistakes, not an attacker who can encode or
  split the text, and it does not compare the stored OAuth tokens. Treat the setting as a secret.
- **URL rule (opt-in).** `X_MCP_URL_POSTS=refuse` turns away a post, thread or Article draft
  whose text carries a URL or a domain-shaped word, before anything is sent or charged.
- **Per-call cost ceiling (opt-in).** `X_MCP_MAX_CALL_COST` refuses any single call, reads
  included, whose worst-case estimate is above it, in both budget modes.
- **Kill switch.** `x-mcp-ai pause` stops every later write of all running servers that share the
  config directory, without a restart, until `x-mcp-ai resume`; a flag that cannot be read
  counts as paused. It is not a barrier to an agent that also has a shell.
- **Opt-in tool packages.** Tools outside the twelve standard packages exist only when the
  operator names their package in `X_MCP_PACKAGES`; a preset never turns one on, and an enabled
  package's tools are classified, denied and audited like every other tool.
- **No unlock hint in a refusal.** A refusal the model reads — a policy denial for any cell, or
  a refusal of the account pin, the DM allowlist, the secret scan, the URL rule, the per-call
  ceiling, the write-rate caps, the kill switch or an opt-in package — says what was refused and
  that only the operator can change it. It names no environment variable, value, syntax or
  command, so a compromised model gets no ready sentence to relay. Startup errors, `doctor` and
  the operator guides keep the names.
- **In-session sign-in (opt-in).** `X_MCP_SIGN_IN=1` lets the server show X's authorization
  link in the MCP client when no token is stored. The link carries `state` and the PKCE
  challenge only; the code returns to a one-shot listener on `127.0.0.1`, and no code, token or
  client secret passes through the client, the model or the log. Check that the page is
  `x.com` before approving.

## Hardened defaults

Out of the box, with no extra configuration, the server:

- starts on the **`read-only`** policy preset (no writes possible);
- runs in **`oauth2`** mode (public PKCE client; no long-lived secret required);
- keeps the credit budget in **`warn`** mode until an operator opts into `hard`;
- refuses **media uploads** (no `X_MCP_MEDIA_DIR` set);
- requires **HTTPS** for the API base — always; `X_MCP_ALLOW_INSECURE_BASE_URL=1` only relaxes
  the `*.x.com` host check, never the scheme.

Recommended for production, from the operator checklist in [`docs/04-security.md`](docs/04-security.md) §8:
create a dedicated public OAuth client, keep the narrowest preset that works, use one profile
per purpose, keep the token file on local disk (avoid cloud-sync folders), pin the published
version and install with `--ignore-scripts`, set `X_MCP_BUDGET_MODE=hard` with a real budget,
and do not run the `full` policy alongside untrusted MCP servers in the same client.

## Trademark

x-mcp-ai is an independent, unofficial project and is not affiliated with, endorsed by, or
sponsored by X Corp. "X", "Twitter", and related marks are trademarks of X Corp, used
nominatively only to describe interoperability with the X API.
