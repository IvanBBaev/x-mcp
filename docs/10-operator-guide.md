# 10 — Operator guide

How to install, authorize, wire into an MCP client, and budget the server. Everything on
this page describes the code as it stands; the canonical env-var table is
[02-architecture.md](02-architecture.md) §4 and the canonical price table is
[01-api-landscape.md](01-api-landscape.md) §3.

Companion pages: [11-troubleshooting.md](11-troubleshooting.md) (when something fails),
[12-privacy.md](12-privacy.md) (what data goes where).

## 1. Before you start

| You need | Notes |
|---|---|
| **Node.js >= 22** | The launcher refuses older versions with a legible message. |
| **An X developer app** | Get the **OAuth 2.0 Client ID** from the app's "User authentication settings". A client secret exists only for confidential clients — PKCE public clients omit it. |
| **A redirect URL on the app** | Add `http://127.0.0.1:8371/callback` (and any other port you plan to pass to `authorize --port`) to the app's callback URLs. |
| **Prepaid X API credits** | The API bills per read and per write — see [§5](#5-cost-and-the-session-budget). |
| **App-only alternative** | For read-only deployments you can skip OAuth entirely and use an app-only **bearer token** (`X_MCP_AUTH_MODE=app-only`). It cannot reach user-context tools. |

Scopes are requested by `authorize`; you do not list them. By default it asks for every scope
the tool catalog uses, and `authorize --scopes policy` asks only for those your policy needs
([§3](#3-authorize-once-oauth-20-user-context)). Both sets include `offline.access`, without which X issues no
refresh token and the server cannot keep itself authenticated.

## 2. Install

> **Published on npm as `x-mcp-ai`** (currently `0.9.0`, released from CI with npm
> provenance). The fastest install is `npx -y x-mcp-ai@0.9.0` — pin the exact version while
> the project is on `0.x`, because an unpinned `npx -y x-mcp-ai` fetches the newest publish
> on every cold start. Installing from the repository remains supported for development.

Nothing to clone or build — `npx` fetches the pinned version on first spawn. Smoke test,
no API calls and no billing:

```bash
npx -y x-mcp-ai@0.9.0 doctor
```

Four equivalent ways to invoke the server — pick one and use it consistently in
your client config:

| Invocation | When to use |
|---|---|
| `npx -y x-mcp-ai@0.9.0` | Recommended. No checkout, no build, pinned version. |
| `node /abs/path/to/x-mcp/build/src/index.js` | Local checkout. Fewest moving parts, no npm resolution at spawn time. |
| `node /abs/path/to/x-mcp/bin/x-mcp-ai.cjs` | Local checkout through the packaged launcher (adds the Node-version guard). |
| `npx /abs/path/to/x-mcp` | Resolves the `bin` entry from the local checkout; slower to start. |

On Windows use the native path form and escape backslashes in JSON
(`"C:\\path\\to\\x-mcp\\build\\src\\index.js"`).

Claude Desktop has a fifth option, the **`.mcpb` extension bundle** — see §4.1.

### Check an installed copy

Run this from a checkout of the release you expect, passing the package
directory in an existing installation. The directory can be outside the checkout.

```sh
npm run gate:manifest -- --installed /path/to/project/node_modules/x-mcp-ai
```

The check compares the installed package name, MCP name and version with
`server.json`. It also reads the version declared by the installed JavaScript
server. Installed checks use the checkout's TypeScript development dependency
to read the exported version constant. The package directory may be a workspace
link. The checked files inside it must be regular files without symlinked path
components. The guard checks the module type, the `npx` launcher mapping and
the presence of the launcher and compiled entry point. This static check does
not import the package, contact X or install anything. Exit
code 1 indicates a mismatch. Exit code 2 means the arguments or files need
attention. Without the option, the command checks the checkout alone.
Both modes check the name, version, environment variables and transport
of each advertised launch option. This server supports only local stdio.

### Guided setup

`usage: x-mcp-ai init [--client <claude-code|claude-desktop|cursor|vscode>] [--dry-run] [--yes]`

In releases after 0.9.0, `x-mcp-ai init` does the steps of this page for one client. It prints
the X app checklist (app type, callback URL, scopes), adds the server to the client's
user-level config, runs `doctor`, and offers `authorize --port 8371`.

| `--client` | File it writes | Client ID in the entry |
|---|---|---|
| `claude-code` | `~/.claude.json`, or `$CLAUDE_CONFIG_DIR/.claude.json` | `${X_MCP_CLIENT_ID}` |
| `claude-desktop` | macOS `~/Library/Application Support/Claude/claude_desktop_config.json`, Windows `%APPDATA%\Claude\claude_desktop_config.json`, Linux `~/.config/Claude/claude_desktop_config.json` | a placeholder you replace |
| `cursor` | `~/.cursor/mcp.json` | `${env:X_MCP_CLIENT_ID}` |
| `vscode` | `~/.copilot/mcp-config.json`, or `$COPILOT_HOME/mcp-config.json` | `${X_MCP_CLIENT_ID}` |

- The entry is named `x`, pins the version of the `init` you ran, and starts read-only with a
  hard $5.00 session cap ([§5](#5-cost-and-the-session-budget)).
- **It shows the change and asks before writing.** `--dry-run` only shows it. `--yes` skips that
  question and is required without a terminal; it never starts a sign-in.
- **The rest of the file is not touched.** The entry is added after the other servers. The old
  file is kept next to it as `<file>.x-mcp-backup-<time>`, readable only by you; it can hold
  other servers' credentials, so delete it when you no longer need it.
- **It refuses rather than guesses:** a file that is not strict JSON (comments included), another
  server already named `x`, a symbolic link, or a file that changed while you were deciding.
  Where the file's content is the reason, it prints the entry to add by hand.
- **Running it again is safe.** An entry that already starts this server is left as it is, also
  when it pins another version.
- **No credential is written.** An `X_MCP_CLIENT_ID` reference works only if the client starts in
  an environment that has the variable; a client opened from the desktop often does not. Then
  put the Client ID itself in the file: it is not a secret.
- Close the client first. Claude Code keeps its own state in `~/.claude.json` and may write it.

### From source

```bash
git clone https://github.com/IvanBBaev/x-mcp.git
cd x-mcp
npm ci
npm run build          # tsc → build/src/index.js
```

Quick smoke test against the built tree, no API calls and no billing:

```bash
node build/src/index.js doctor
```

## 3. Authorize once (OAuth 2.0 user context)

Needed for every write, DMs, media upload, and the home timeline. Skip it if you are
running app-only.

```bash
X_MCP_AUTH_MODE=oauth2 \
X_MCP_CLIENT_ID=your-oauth2-client-id \
node build/src/index.js authorize
```

`usage: x-mcp-ai authorize [--manual] [--port <port>] [--scopes policy]`

- Opens `https://x.com/i/oauth2/authorize` in your browser, listens once on
  `127.0.0.1:<port>/callback` (nominal port `8371`), verifies the CSRF `state`, exchanges
  the code with PKCE (S256), and writes the token file. The URL is always printed too; if
  no browser can be launched (no opener installed, no `DISPLAY`/`WAYLAND_DISPLAY`, or an
  SSH session) you get a message pointing at the printed URL and at `--manual`.
- `--manual` — no local listener: print the URL, then paste the **full redirect URL** back.
  A bare authorization code is rejected, because the `state` must be verifiable.
- `--scopes policy` — least privilege: request only the scopes declared by the tools your policy
  allows, plus `tweet.read`, `users.read` and `offline.access` for the sign-in itself. The set is
  printed before the link. It is read from the environment of this command, so pass the same
  `X_MCP_POLICY*` (or profile) as the server uses. Under `read-only` it is 7 scopes instead of
  21; one of them is `media.write`, which `x_media_status` declares. If you widen the policy
  later, a tool whose scope was not granted fails with a `scope` error: run `authorize` again.
- `authorize` prints the scopes X granted and records them beside the account. `doctor` then lists
  granted scopes that no tool allowed by your policy uses, and scopes such tools use but the
  sign-in lacks. A token stored by 0.9.0 or older has none recorded until you authorize again.
- The callback wait times out after 5 minutes; nothing is written on timeout.
- It ends with `Signed in as @handle`. X authorizes whichever account the browser is logged
  in to, so check it. For another account run `revoke`, switch on x.com and authorize again.
  The handle comes from one `GET /2/users/me`, a user read of about $0.01 that is not in the
  spend ledger. If it fails, the sign-in still counts.
- X keeps one active grant per app and account
  ([X docs](https://docs.x.com/x-ads-api/mcp)). Signing in here with a client ID that the same
  account already uses on another machine, or in another program, revokes the tokens there.
  `authorize` says so before it shows the link. To stay signed in on two machines, register
  one X app for each and give each its own `X_MCP_CLIENT_ID`.
- Refresh tokens rotate. The server refreshes on its own from then on; you only re-run
  `authorize` if the refresh chain breaks (see
  [11-troubleshooting.md](11-troubleshooting.md) §4).

**Signing in from the MCP client** (opt-in). With `X_MCP_SIGN_IN=1` you can skip the terminal
step: the first call that needs your account shows X's sign-in link in the client, waits for
your approval, stores the tokens in the same place `authorize` does, and then goes on.

- It needs a client that declares URL-mode elicitation, `X_MCP_AUTH_MODE=oauth2`,
  `http://127.0.0.1:8371/callback` on the app (the port is fixed) and that port free.
- It always requests the default scope set; for a narrower one use `authorize --scopes policy`.
- The browser must run on the same computer as the server. For a remote or containerized
  server use `authorize --manual`.
- It asks only when **no** token is stored. A revoked or expired grant is still repaired with
  `authorize`. `x_auth_status`, local-only tools and dry runs never ask.
- It does not print the account. Ask for `x_auth_status` to see which one is signed in.
- It records neither the account nor the granted scopes beside the token, so `doctor` reports them
  as not recorded. `authorize` records both.
- You have 5 minutes. A client with a shorter tool-call timeout ends the call earlier;
  raise its timeout, or run `authorize` once instead. A client on MCP 2026-07-28 does not have
  to keep the call open: approve within the 5 minutes, and the next call finds the token.
- If you decline, dismiss the link or run out of time, nothing is sent or charged; the call
  fails with `kind: "auth"` and a `sign_in` field ([11](11-troubleshooting.md) §4).
- No client has been verified with it yet ([13 §6](13-compatibility.md)).

**Pinning the account** (opt-in). `X_MCP_EXPECT_USER` names the one account the server may act
as. Use it when you have several accounts, or one server per account.

- It takes a numeric account id (`X_MCP_EXPECT_USER=42`) or a handle with its `@`
  (`@your_handle`, in any case). Anything else, or `app-only` mode, stops the server at startup.
  Prefer the id: a handle can change hands.
- `authorize` stores the account's id and handle beside the token. The pin compares that record
  and makes no request of its own. A rename on X shows only after the next `authorize`.
- A token of another account is refused with `kind: "auth"`, before any request or charge. So is
  a token with no account recorded, which includes every token stored by 0.9.0 or older: run
  `authorize` again. Tools that never reach X still work.
- The store is read again on every call, so signing in with another account while the server runs
  is refused from the next call on. A call already running is not stopped.
- `X_MCP_SIGN_IN` is ignored while the pin is set, because it does not record the account.
- `doctor` shows the expected and the recorded account, and fails when they differ. With the
  keychain backend it reads the entry, with or without the pin, so the OS may ask for permission.
- Recording the account and the granted scopes makes the token file (or keychain entry)
  version 2, which 0.9.0 and older refuse. Older installs that share the file keep working until
  you run `authorize` with this version; then upgrade all of them. A downgrade after that needs
  `authorize` again.

**Where the token file lives** (`X_MCP_TOKEN_FILE` overrides it; a leading `~/` is
expanded):

| Platform | Default path |
|---|---|
| Windows | `%APPDATA%\x-mcp\tokens.json` |
| Everything else | `$XDG_CONFIG_HOME/x-mcp/tokens.json`, else `~/.config/x-mcp/tokens.json` |

The file is created `0600` (owner read/write only) with `O_NOFOLLOW`/`O_EXCL`. If it is
later widened, the server prints a one-line `chmod 600` warning to stderr at startup
(printed once, not once per check). On Windows mode bits are not enforced, so restricting
the file is up to you: startup instead prints a single warning at start that securing the
file is your responsibility, and points at `icacls "<tokenFile>"` to inspect it (`doctor`
prints the same command with the real path). Keep it out of cloud-synced folders —
`doctor` warns if it is inside one.

Authorize with the **same env** you will serve with. If the client config points at a
different `X_MCP_TOKEN_FILE`, the server will not find the tokens you just minted.

## 4. Per-client setup

All four clients are **documented to** spawn the server as a stdio subprocess and pass
`env` verbatim — that is derived from each client's own documentation, not from an
observed run, so treat it as the expectation rather than a guarantee. Proving that `env`
actually arrived is the first step of the per-client walkthrough in
[13-compatibility.md](13-compatibility.md) §7.2, and takes about ten seconds. Values must
be strings. Nothing is read from a `.env` file automatically — if you prefer one, run Node
with `--env-file=.env` yourself.

Client config formats do change; if a snippet is rejected, check that client's current
documentation — the `command`/`args`/`env` triple is what matters.

### 4.1 Claude Desktop

`claude_desktop_config.json` —
macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`,
Windows: `%APPDATA%\Claude\claude_desktop_config.json`.

```json
{
  "mcpServers": {
    "x": {
      "command": "npx",
      "args": ["-y", "x-mcp-ai@0.9.0"],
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

This and every snippet below spawn the published package. The local-checkout form —
`"command": "node", "args": ["/abs/path/to/x-mcp/build/src/index.js"]` — still works for
development, with the same `env` map.

Restart Claude Desktop after editing. The server writes nothing to stdout except JSON-RPC;
diagnostics go to stderr and land in the client's MCP log.

#### One-click extension (`.mcpb`)

Instead of editing `claude_desktop_config.json`, Claude Desktop can install the server as a
**desktop extension**: a `.mcpb` file (MCPB manifest 0.3) holding the built server and its
production dependencies, so nothing is fetched at spawn time.

1. Get `x-mcp-ai-<version>.mcpb` — attached to the GitHub release of each tag from the next
   release on, or built from a checkout with `npm ci && npm run bundle`
   (`build/mcpb/x-mcp-ai-<version>.mcpb`; the build is reproducible, the same tree gives
   the same SHA-256). A bundle from a release comes with a `.sha256` file and a provenance
   attestation: `gh attestation verify <file> --repo IvanBBaev/x-mcp`.
2. Open it with Claude Desktop (double-click, or Settings → Extensions → install from file)
   and fill in the settings. Every setting maps to one `X_MCP_*` variable of the env table
   (docs/02 §4); a field left empty is passed as an empty variable, which the server
   treats as unset, so its defaults apply exactly as in the `npx` setup. The OAuth 2.0
   client secret and the app-only bearer token are marked sensitive, so Desktop stores them
   as secrets. Flags take `1`/`0`, as in the env table.
3. **OAuth 2.0 user context still needs the one-time `authorize`** (§3) — the extension
   cannot open the browser flow itself. Run it in a terminal with the same client ID and
   the same token store as the extension settings — with *Token file* and *Use the OS
   keychain* left empty, both sides use the default token file:

   ```bash
   X_MCP_AUTH_MODE=oauth2 X_MCP_CLIENT_ID=your-oauth2-client-id npx -y x-mcp-ai@0.9.0 authorize
   ```

   App-only mode needs only the bearer token and no `authorize`.

The extension declares Node ≥ 22 as its runtime. Do not configure the server both as an
extension and in `claude_desktop_config.json` — Desktop would start two copies with two
separate session budgets.

### 4.2 Claude Code

```bash
claude mcp add x \
  --scope user \
  --env X_MCP_AUTH_MODE=oauth2 \
  --env X_MCP_CLIENT_ID=your-oauth2-client-id \
  --env X_MCP_POLICY=read-only \
  --env X_MCP_CREDIT_BUDGET=5.00 \
  --env X_MCP_BUDGET_MODE=hard \
  -- npx -y x-mcp-ai@0.9.0
```

Everything after `--` is the command line to spawn. Use `--scope project` to write a
committed `.mcp.json` instead of your user config — in that case keep secrets out of it and
inject them from the environment.

Project-scoped `.mcp.json` has the same shape as the Claude Desktop file:

```json
{
  "mcpServers": {
    "x": {
      "command": "npx",
      "args": ["-y", "x-mcp-ai@0.9.0"],
      "env": { "X_MCP_POLICY": "read-only" }
    }
  }
}
```

Verify with `/mcp` in the session, or `claude mcp list`.

### 4.3 VS Code

`.vscode/mcp.json` (workspace) or the user-level `mcp.json`. VS Code uses a `servers` map
and an explicit transport `type`, and can prompt for secrets via `inputs`:

```json
{
  "inputs": [
    {
      "id": "x-client-id",
      "type": "promptString",
      "description": "X OAuth 2.0 client ID",
      "password": true
    }
  ],
  "servers": {
    "x": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "x-mcp-ai@0.9.0"],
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

`~/.cursor/mcp.json` (global) or `.cursor/mcp.json` (project) — the Claude Desktop shape:

```json
{
  "mcpServers": {
    "x": {
      "command": "npx",
      "args": ["-y", "x-mcp-ai@0.9.0"],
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

### 4.5 Any other MCP client / MCP Inspector

The server is a plain stdio MCP server with no custom handshake:

```bash
npx @modelcontextprotocol/inspector node /abs/path/to/x-mcp/build/src/index.js
```

### 4.6 One-click install links

- [VS Code](https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522x%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522x-mcp-ai%25400.9.0%2522%255D%252C%2522env%2522%253A%257B%2522X_MCP_AUTH_MODE%2522%253A%2522oauth2%2522%252C%2522X_MCP_CLIENT_ID%2522%253A%2522your-oauth2-client-id%2522%252C%2522X_MCP_POLICY%2522%253A%2522read-only%2522%252C%2522X_MCP_CREDIT_BUDGET%2522%253A%25225.00%2522%252C%2522X_MCP_BUDGET_MODE%2522%253A%2522hard%2522%257D%257D)
- [Cursor](https://cursor.com/install-mcp?name=x&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIngtbWNwLWFpQDAuOS4wIl0sImVudiI6eyJYX01DUF9BVVRIX01PREUiOiJvYXV0aDIiLCJYX01DUF9DTElFTlRfSUQiOiJ5b3VyLW9hdXRoMi1jbGllbnQtaWQiLCJYX01DUF9QT0xJQ1kiOiJyZWFkLW9ubHkiLCJYX01DUF9DUkVESVRfQlVER0VUIjoiNS4wMCIsIlhfTUNQX0JVREdFVF9NT0RFIjoiaGFyZCJ9fQ%3D%3D)
- [LM Studio](https://lmstudio.ai/install-mcp?name=x&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIngtbWNwLWFpQDAuOS4wIl0sImVudiI6eyJYX01DUF9BVVRIX01PREUiOiJvYXV0aDIiLCJYX01DUF9DTElFTlRfSUQiOiJ5b3VyLW9hdXRoMi1jbGllbnQtaWQiLCJYX01DUF9QT0xJQ1kiOiJyZWFkLW9ubHkiLCJYX01DUF9DUkVESVRfQlVER0VUIjoiNS4wMCIsIlhfTUNQX0JVREdFVF9NT0RFIjoiaGFyZCJ9fQ%3D%3D)
- [Goose](https://goose-docs.ai/extension?cmd=npx&arg=-y&arg=x-mcp-ai%400.9.0&id=x&name=x&description=X%20MCP%20server&env=X_MCP_CLIENT_ID%3DOAuth%202.0%20client%20ID%20of%20your%20X%20app)

Each link opens a page of the client's vendor, which hands the configuration to the installed
app. It spawns the same pinned package as the snippets above.

- **VS Code, Cursor, LM Studio** get the `env` block of §4.1, with the placeholder
  `your-oauth2-client-id`. Replace it with your own Client ID, in the install dialog or
  afterwards in the client's MCP configuration.
- **Goose** takes variable names from a link but no values, so it asks for `X_MCP_CLIENT_ID`.
  The other settings keep their defaults: `oauth2`, `read-only` and **no spend cap**. Add
  `X_MCP_CREDIT_BUDGET` and `X_MCP_BUDGET_MODE=hard` to the extension's variables for a cap.

The links contain no credentials. Do not put a client secret or a token into one: the
configuration is only encoded, not encrypted, and it passes through the vendor's page. The
one-time `authorize` (§3) is still needed. The link formats come from the vendors' pages; the
links have not been clicked through in the clients.

## 5. Cost and the session budget

> **Pay-per-use is the only pricing model.** X retired the Free/Basic/Pro subscription
> tiers for new developers on **2026-02-06**. Every read and every write draws down prepaid
> credits — there is no free allowance to fall back on. An unattended agent left on a broad
> preset can spend real money quickly. Set a budget.

Indicative per-call prices (rates verified 2026-09-28; the authoritative table is
[01-api-landscape.md](01-api-landscape.md) §3):

| Cost class | Price | Typical tools |
|---|---|---|
| `local` | $0 | `x_rate_limit_status`, `x_media_status` |
| `owned` | $0.001 | `x_auth_status`, own `x_lists_owned`, own `x_timeline_mentions` |
| `r:post` | ~$0.005 / post | post lookup, search, timelines, counts |
| `r:list` | ~$0.005 | list metadata, `x_lists_owned` for another user |
| `r:user` | ~$0.010 / user | user lookup, user search, list members |
| `r:follows` | ~$0.010 | followers / following |
| `r:dm` | ~$0.010 / event | DM event lookups |
| `w:post` | **$0.015 — $0.20** | `x_post_create` |
| `w:dm` | $0.015 | `x_dm_send` |
| `w:list` | $0.010 | `x_list_create` |
| `w:action` | $0.005 — $0.015 (per operation) | likes, reposts, bookmarks, follows, mutes, blocks, list writes, post delete/hide-reply, archive counts, media alt-text — each priced individually; see [01-api-landscape.md](01-api-landscape.md) Appendix B for the full per-tool table |

**The URL multiplier.** Since **2026-04-16** a post whose text contains a URL costs
**$0.20** instead of $0.015 — **13×**. `x_post_create` resolves this dynamically and warns
distinctly when the text carries a URL. A loop that posts links is the most expensive thing
this server can do.

**The platform read cap.** X caps post reads at **3,000,000 per month**, independent of
credit balance. Hitting it returns a `billing` error with `platform_title:
"UsageCapExceeded"` — not a rate limit, so no retry helps until the month renews.

**The guardrail** is the session credit budget:

| Variable | Effect |
|---|---|
| `X_MCP_CREDIT_BUDGET` | Session spend cap in USD (e.g. `5.00`). Unset = no cap. |
| `X_MCP_BUDGET_MODE=warn` *(default)* | Calls proceed; a warning is attached once spend crosses **90%** and again over the cap. |
| `X_MCP_BUDGET_MODE=hard` | A call whose cost would exceed the cap is refused **before** it runs, with a typed `budget` error. |

Properties worth knowing before you rely on it:

- **A page is reserved in full.** A list or search call holds `max_results` × the unit price
  before it runs, and what X does not return is refunded afterwards. Near a `hard` cap, a
  large page can therefore be refused although it would have come back short: ask for a
  smaller `max_results`.
- **Per-process and advisory.** The counter lives in memory, starts at 0 on every server
  start, and never seeds itself from an X usage API. Restarting the client resets it — use
  the persisted daily/monthly caps below when a restart must not reset the guardrail.
- **Model-immutable.** There is no per-call budget override and no tool that raises the
  cap. A refusal says so: *"This is an operator-set limit; cannot be changed from within
  this session."*
- **Surfaced per call.** Every result carries `meta.cost_usd` and
  `meta.session_total_usd`.
- **An estimate.** It is the local price table applied to calls made, not a bill. Reconcile
  against your X developer portal.

**Per-call ceiling** (opt-in). `X_MCP_MAX_CALL_COST` is the most one call may cost, in USD. A
call that may cost more is refused with `kind: "budget"` before anything is sent or charged:

- **Reads too, in both modes.** `X_MCP_BUDGET_MODE=warn` does not soften it.
- **It judges what the call may cost**, not what comes back: a search counts `max_results` ×
  the unit price, a batch lookup every distinct reference, a thread all its posts. With
  `X_MCP_MAX_CALL_COST=0.10` a search for 20 posts ($0.10) runs and one for 50 ($0.25) does
  not; nor does a post with a URL ($0.20). A call exactly at the ceiling runs.
- **It does not limit the total.** Many small calls still add up: use it next to a session,
  daily or monthly cap, not in place of one.
- **Only you can raise it.** No tool input does. A dry run reports the same refusal, and a
  refused call asks no confirmation and uses up no write-rate allowance.

**Persisted daily and monthly caps** (opt-in). The same estimate, written to a local
append-only ledger so it survives restarts and is shared by every server process that uses
the same file:

| Variable | Effect |
|---|---|
| `X_MCP_DAILY_BUDGET` | Spend cap per **UTC day**, USD. |
| `X_MCP_MONTHLY_BUDGET` | Spend cap per **UTC month**, USD. |
| `X_MCP_SPEND_LEDGER_FILE` | Ledger path (`~` expanded). Default: `spend-ledger.jsonl` next to the default token file (`~/.config/x-mcp/`, `%APPDATA%\x-mcp\` on Windows). |

- **Off unless one of the three is set.** Setting only the file records spend with no cap.
- **Same mode as the session cap.** `X_MCP_BUDGET_MODE=hard` refuses a call that would push
  today's or this month's total past its cap, before anything is sent or charged; `warn`
  attaches a `budget_warning` from 90%.
- **Fails safe.** If the file cannot be read or written, `hard` mode refuses calls until it
  is fixed; `warn` mode carries on with a warning.
- **Multi-process.** Several clients may share one file — entries are only ever appended.
  The check is not a lock: two processes that check at the same instant can both pass, so a
  hard cap can be overshot by at most one call per other running process.
- **Profiles.** All profiles share the default file. Give each account its own
  `X_MCP_SPEND_LEDGER_FILE` if their spend should be counted separately.
- **Resetting.** Delete or truncate the file; every process starts again from the new
  contents. `x_usage_get` reports the totals as `spend_ledger`.

**Write audit log** (opt-in). `X_MCP_AUDIT_FILE=<path>` (`~` expanded, no default) appends
one JSON line per call of a write tool, whatever happened to it:

```json
{"ts":"2026-11-28T10:00:00.000Z","tool":"x_dm_send","cell":"write:dm","outcome":"ok","cost_usd":0.015,"target":{"participant":"777"},"result":{"conversation_id":"9-777","event_id":"1900000000000000009"},"profile":"work","pid":4242}
```

- **Outcomes.** `ok` (settled cost, result ids), `refused` (stopped locally before anything
  was sent: schema, policy, budget, rate-limit window; cost 0), `failed` (failed after a
  request was sent; the charged cost), `dry_run` (cost 0). Reads are not recorded.
- **Ids only.** Lines carry the tool, policy cell, outcome, error class, cost, `action` and
  numeric ids. Never post or DM text, handles, URLs, names, paths or tokens.
- **Safe to share across processes.** Append-only, one write per line, `0600`. Use `pid`
  and `profile` to tell processes and accounts apart.
- **Never blocks a call.** If the file cannot be written the call proceeds; one stderr
  warning names the error code.
- **Reading it.** `jq -c 'select(.outcome != "ok")' audit.jsonl` lists refusals and
  failures; rotate it by moving the file away (the next event creates a new one).

**Write-rate guard** (opt-in). Caps on how many write calls (every tool that is not a read)
the agent may make per **UTC hour** and per **UTC day**, independent of the dollar budget — a
$0 write still counts. A safety rail against a runaway loop:

| Variable | Effect |
|---|---|
| `X_MCP_WRITE_LIMITS` | Comma-separated `<scope>=<n>/h` or `<scope>=<n>/d`. Scope is `total` or a write cell (`write:content`, `write:dm`, `write:engagement`, `destructive:content`…). Example: `total=20/h,total=100/d,write:dm=5/h`. |
| `X_MCP_WRITE_COUNTER_FILE` | Counter path (`~` expanded). Default: `write-counter.jsonl` next to the spend ledger. |

- **Off unless one is set.** Setting only the file counts write calls with no cap (visible in
  `x_usage_get`). A malformed `X_MCP_WRITE_LIMITS` stops the server at startup with a message
  naming the bad entry; a cap that can never bind (a per-cell cap at or above `total`, an
  hourly cap at or above the daily one) is accepted with a startup warning.
- **Refused before anything is charged.** A call that would pass a cap fails with a
  `rate-limit` error naming the cap, how many calls were made and when it resets (`reset_at`,
  `retry_after_seconds`); nothing is sent and the budget is untouched. A call refused locally
  later (a hard budget cap, an invalid media id) is un-counted; a call that reached X stays
  counted.
- **Each post of a thread counts as one.** A thread that does not fit in what is left is
  refused whole, before its first post. If a thread stops part-way, the posts it never sent
  are un-counted. A cap below 25 therefore also limits how long a thread can be.
- **A bulk bookmark counts as one.** `x_bookmark_set` with `post_ids` adds up to 25 bookmarks
  in one request, and that call takes one write from the cap, however many posts it names.
- **Fixed UTC windows.** The hourly count resets at the top of each UTC hour, the daily one
  at 00:00 UTC. Up to twice an hourly cap can therefore land in the minutes around the top of
  an hour; set a daily cap as well if that matters.
- **Fails closed.** With a cap set, a counter that cannot be read or written refuses writes
  until it is fixed (the error names the code, e.g. `EACCES`). Count-only mode carries on.
- **Multi-process.** Several clients may share one counter, like the spend ledger. The check
  is not a lock: a cap can be overshot by at most one call (all posts of a
  thread) per other running process.
- **Seeing it.** `x_usage_get` reports `write_limits` (this hour's and today's counts per
  cell, each cap with `used`/`remaining`/`resets_at`), and a `dry_run: true` write shows the
  caps that apply to it without counting. `x_usage_get` needs the app-only credential;
  `x_rate_limit_status` reports the caps under either one.
- **Resetting.** Delete or truncate the file; every process starts again from the new
  contents.

**Human confirmation of writes** (opt-in). The chosen write calls wait for a yes from the
human in the MCP client before anything is sent or charged. The client shows a dialog (MCP
elicitation, form mode) naming the tool, its policy cell, the quoted cost and every argument
the model passed — the post text, the DM, the ids:

| Variable | Effect |
|---|---|
| `X_MCP_CONFIRM_WRITES` | `all`, or comma-separated write cells: `write:content`, `write:engagement`, `write:moderation`, `write:social-graph`, `write:dm`, `destructive:content`, `destructive:social-graph`. Example: `write:dm,destructive:content`. Also `after-read`, alone or in the list: see below. |
| `X_MCP_CONFIRM_FALLBACK` | What a covered call does in a client that cannot ask: `refuse` (default) or `proceed`. |

- **Off unless set.** A read cell, an unknown cell or `all` mixed with anything else stops the
  server at startup with a message naming the entry. The fallback alone is ignored with a startup
  warning.
- **`after-read`: ask only after a read.** Writes are sent without a question until this server
  process has returned content from X; from then on every write asks, until the process ends. Any
  successful call in a `read:*` cell that sent a request to X counts, whoever wrote the content,
  your own posts and `x_auth_status` (when it has to look up your handle) included. A read that was
  refused or failed, one answered without a request (`x_rate_limit_status`) and a dry run do not
  count. Cells in the same list always ask: `write:dm,after-read` asks for each DM from the start
  and for the other writes after the first read. `all,after-read` is refused at startup, because
  `all` already asks every time.
- **Limits of `after-read`.** It narrows the window for an injected instruction; it does not make an
  agent safe, and the policy stays the real control. It does not know what the agent read
  elsewhere, and a restart starts over. In a client that cannot ask, the default fallback refuses
  every write after the first read.
- **Asked last.** Schema, policy, the rate-limit window, the write-rate cap and a hard
  budget cap are checked first, so the human is never asked about a call that would be
  refused anyway. A dry run never asks.
- **Only accept sends.** Decline, cancel (closing the dialog), no answer within **5
  minutes** or a client error refuses the call with a typed `policy` error whose
  `confirmation` field says which (`declined`, `cancelled`, `timeout`, `failed`); nothing
  is sent or charged and the write-rate slot is released. The agent is told not to retry
  without asking you. Cancelling the call itself while the dialog is open ends it the same
  way.
- **What is not shown is named.** A string is shown up to 1000 characters, a list up to 25
  items and all arguments together up to 12,000 characters. When something does not fit, a
  `NOT SHOWN IN FULL` line above the arguments names it: accepting sends those parts too.
  `x_article_publish` can show only the draft id, so read the draft on X first.
- **Clients that cannot ask.** The server confirms only with a client that declared form
  elicitation. Otherwise `refuse` fails every covered call with `confirmation:
  "unavailable"`; `proceed` runs them unconfirmed and prints one stderr warning per process.
- **Claude Code.** The interactive client declares elicitation. Headless runs (`claude -p`,
  the Agent SDK) answer every question with cancel, so covered writes are refused there.
  An `Elicitation` / `ElicitationResult` hook in Claude Code's settings can answer the
  dialog automatically — and then answers for you; do not configure one for this server if
  you rely on the confirmation.
- **Verify your client.** Per-client support is not yet verified
  ([13 §7.2](13-compatibility.md)). Before relying on it, make one covered call (a DM to
  yourself, say) and check the dialog appears and that declining refuses the call.

**Always ask in Claude Code (opt-in).** `X_MCP_REQUIRE_APPROVAL` takes the same values as
`X_MCP_CONFIRM_WRITES` without `after-read`: `all`, or write cells such as
`write:dm,destructive:content`. The listed, allowed tools of those cells carry Claude Code's
`anthropic/requiresUserInteraction` hint in `tools/list`. Claude Code then shows its own
permission prompt on every call of those tools, also in `auto` and bypass-permissions mode, and
offers no "don't ask again". A run with nobody to answer (`claude -p`) denies the call.

- **A hint, not a check.** The server enforces nothing with it. Other clients ignore it, so use
  `X_MCP_CONFIRM_WRITES` where the server itself must ask. In Claude Code the two can be combined.
- **Denied tools carry no hint.** The policy refuses them anyway.
- **Malformed values stop the start**, like `X_MCP_CONFIRM_WRITES`.

Two more hints are always on and change only how Claude Code handles results and loading. The
post-page reads (search, the timelines, the list timeline, bookmarks) keep a result up to
100,000 characters in the conversation; past Claude Code's default of 50,000 it would save the
result to a file. This value applies to these tools whatever `MAX_MCP_OUTPUT_TOKENS` says.
`x_auth_status` loads upfront when Claude Code defers tools behind tool search.

**Allowed DM recipients (opt-in).** `X_MCP_DM_ALLOW` lists who may get a DM. It narrows
`write:dm` (§6.4) and does not grant it. Example: `42,@some_user,42-77,group:900`.

| Entry | Covers a send that names |
|---|---|
| `42` | the account by numeric id |
| `@some_user` (with the `@`) | the account by handle, in any case |
| `42-77` | that 1:1 conversation, ids in either order |
| `group:900` | that group conversation |

- **Off unless set.** A blank value is unset. A value without entries, a malformed entry or more
  than 1000 entries stops the server at startup; the message gives the entry's position.
- **Nothing is looked up.** The check costs nothing, so it cannot know that `42` and `@some_user`
  are one account. If the agent uses both forms, list both. The one exception is a handle that
  an earlier call in the same process already resolved to a listed id.
- **Prefer ids.** A handle is matched as text, and its owner can change it or lose it to another
  account.
- **1:1 conversation ids.** With `X_MCP_EXPECT_USER` set to a numeric id, a listed account also
  covers its 1:1 conversation with yours. Without it the server does not know which of the two
  ids is yours, so list the conversation id.
- **Groups.** Only `group:<conversation id>` covers a group, even if every member is listed. The
  list does not see who joins the group later.
- **Refused early.** The call ends as a `policy` error with `check: "dm-allow"`, dry runs
  included: nothing is sent, charged, counted or asked. The message says which form the list
  lacks, but not this variable's name, for the reason given in §6.3. DM reads are not affected.

**Outgoing secret scan** (opt-in). `X_MCP_BLOCK_PATTERNS` refuses a write whose text or URL contains
something that must not leave the machine. It is checked before anything is sent, asked or charged,
on a dry run too:

```bash
X_MCP_BLOCK_PATTERNS='@builtin'                          # the built-in set
X_MCP_BLOCK_PATTERNS='@builtin,Project Falcon,corp.lan'  # plus two patterns of your own
X_MCP_BLOCK_PATTERNS='Falcon\, phase 2'                  # one pattern with a comma in it
```

- **Off unless set.** `@builtin` turns the built-in set on; patterns alone do not.
- **The built-in set** refuses private-key blocks (PEM), the token and key formats the log
  redaction knows (a `Bearer` or `Basic` credential, an app-only bearer token, `token=…`,
  `client_secret=…`, `password=…`, a `?code=…` link and the like), and the bearer token or client
  secret this server is configured with. A post that quotes such a form as an example is refused too.
- **Your patterns** are plain text, not regular expressions, matched anywhere in the text in any
  case. Short ones match inside words: `ion` refuses "version".
- **Syntax.** Separate entries with commas; spaces around an entry are ignored. Write `\,` for a
  comma, `\\` for a backslash and `\@` for a leading `@`. In a JSON client config each backslash is
  doubled (`"Falcon\\, phase 2"`). At most 50 entries of 2 to 200 characters. A malformed value
  stops the server at startup.
- **What you see.** The refusal names the field and the rule, for example `The field "text" matches
  operator pattern 2`: the number is the entry's position in the setting, `@builtin` included. The
  pattern and the text are never printed, logged or written to the audit file.
- **What is scanned.** Posts, poll options, threads, DMs, Article drafts, list names and
  descriptions, bookmark folder names and media alt text. Not the content or name of a media file,
  and nothing you read.
- **Not covered: the stored OAuth access and refresh tokens.** The scan does not know their values.
  Neither does it know key formats of other vendors (add a prefix as a pattern), a configured secret
  under 8 characters, or text that was encoded or split. It catches accidents; the policy decides
  what the agent may do.

**Posts with a URL** (opt-in). X charges $0.20 instead of $0.015 for a post whose text carries a
URL. `X_MCP_URL_POSTS=refuse` turns such posts away on this machine:

| Value | Effect |
|---|---|
| `allow` (default) | Nothing changes; the result still names the higher price. |
| `refuse` | A post, a reply, a thread or an Article draft with a URL in its text is refused, dry runs included. Nothing is sent, charged, counted or asked. |

- **Any other value stops the server at startup.** A value `confirm` (ask you only about posts with
  a URL) is not available. To be asked about every post, set `X_MCP_CONFIRM_WRITES=write:content`.
- **Covered tools:** `x_post_create`, `x_thread_create` and `x_article_draft_create`, no others.
- **One URL refuses the whole call.** A thread with a URL in any of its posts sends none of them.
- **The detection is broad.** It is the one that sets the quoted price, and it counts words shaped
  like a domain: a post that says "node.js" is refused too.
- **DMs are not covered.** A URL does not change the price of a DM. Control DMs with the policy cell
  `write:dm` and with `X_MCP_CONFIRM_WRITES`.
- **Not checked:** poll options (X prices the post text only), list names and descriptions, media
  alt text, bookmark folder names, and the content behind `x_article_publish`, which sends only a
  draft id. A draft written on X can therefore carry a URL.
- The refusal is a `policy` error with `check: "url-posts"`. It says that the operator set the
  rule, but names neither this variable (the reason is in §6.3) nor the URL.

## 6. Env recipes

The full variable table is in the [README](../README.md#environment-variables); docs/02 §4
is canonical. Five deployments worth copying:

### 6.1 Minimal, app-only, read-only

No OAuth dance, no token file, no writes possible. User-context tools stay listed but fail
at call time.

```json
{
  "X_MCP_AUTH_MODE": "app-only",
  "X_MCP_BEARER_TOKEN": "your-app-only-bearer-token",
  "X_MCP_POLICY": "read-only",
  "X_MCP_CREDIT_BUDGET": "2.00",
  "X_MCP_BUDGET_MODE": "hard"
}
```

`X_MCP_BEARER_TOKEN` is valid **only** with `app-only`, and `app-only` requires it —
either mismatch is a startup error.

### 6.2 OAuth 2.0 user context

Run `authorize` once with the same values, then:

```json
{
  "X_MCP_AUTH_MODE": "oauth2",
  "X_MCP_CLIENT_ID": "your-oauth2-client-id",
  "X_MCP_TOKEN_FILE": "~/.config/x-mcp/tokens.json",
  "X_MCP_POLICY": "read-only",
  "X_MCP_CREDIT_BUDGET": "5.00",
  "X_MCP_BUDGET_MODE": "hard"
}
```

`X_MCP_TOKEN_FILE` is optional — omit it to take the OS default from §3. Add
`X_MCP_CLIENT_SECRET` only for a confidential client. `X_MCP_CLIENT_ID` /
`X_MCP_CLIENT_SECRET` require `X_MCP_AUTH_MODE=oauth2`.

### 6.3 Preset escalation

Presets are the main safety dial. Each one is a superset of the one above it:

| `X_MCP_POLICY` | Adds | Callable tools (of 49) |
|---|---|--:|
| `read-only` *(default)* | reads except DM reads | 25 |
| `engage` | `write:engagement` — like / repost / bookmark / list follow & pin, bookmark folder create | 31 |
| `publish` | `write:content`, `write:moderation` — post create, media upload, list create/update/members, hide reply, thread create, article draft & publish | 40 |
| `manage` | `destructive:content` — post delete, list delete | 42 |
| `full` | `write:social-graph`, `destructive:social-graph` — follow, mute, block | 45 |

Prefer a low preset plus a targeted allow over jumping a level:

```json
{ "X_MCP_POLICY": "read-only", "X_MCP_POLICY_ALLOW": "write:engagement" }
```

Deny beats allow beats preset, per cell. To run `full` minus blocking:

```json
{ "X_MCP_POLICY": "full", "X_MCP_POLICY_DENY": "destructive:social-graph" }
```

An unknown preset or cell name is a startup error listing the valid values — never
silently ignored.

**This section is where a blocked call points you.** A denied tool returns *"blocked cell
`<cell>`… see the operator guide"* and deliberately stops there — it names the cell but never
the variable that unlocks it. That is not to make your life harder: the server also tells the
model the full policy matrix via `x_auth_status`, so a denial that spelled out the variable
and its syntax would hand a prompt-injected agent a complete, ready-to-paste escalation line
for a cell you chose not to grant. Take the cell name from the error, look it up in the table
above, and set the variable yourself.

### 6.4 Direct messages — explicit allow required

`read:dm` and `write:dm` are in **no** preset, not even `full`. They exist only if you
name them:

```json
{
  "X_MCP_POLICY": "read-only",
  "X_MCP_POLICY_ALLOW": "read:dm"
}
```

Adds the three DM event-lookup tools. `"read:dm,write:dm"` also enables `x_dm_send`
(4 tools, total 49 callable when combined with `full`). DM tools are `user-only` — they
need OAuth 2.0 user context, not a bearer token. DM content is private third-party data;
read [12-privacy.md](12-privacy.md) before enabling this. With `write:dm`, limit who can get a
DM with `X_MCP_DM_ALLOW` (§5).

### 6.5 Budget and hygiene

```json
{
  "X_MCP_CREDIT_BUDGET": "1.00",
  "X_MCP_BUDGET_MODE": "hard",
  "X_MCP_HIDE_DENIED": "1",
  "X_MCP_LOG_LEVEL": "info",
  "X_MCP_TIMEOUT_MS": "30000"
}
```

`X_MCP_HIDE_DENIED=1` drops policy-denied tools from `tools/list` entirely — smaller
context, at the cost of the self-documenting "(disabled by policy …)" annotation.

`X_MCP_LOG_LEVEL` sets what reaches stderr (the client's MCP log), as single-line JSON
([04-security.md](04-security.md) §6). At the default `info` every X HTTP request writes one
line — method, route template (`/2/users/by/username/:username`), status, milliseconds — plus
the startup notices; `error` keeps only failed requests; `debug` adds the attempt number,
rate-limit bucket, X's request id, the API version X served and the `x-rate-limit-*` numbers; `silent` writes no
request lines or notices. Two things are written at every level: the `fatal:` startup line and
the startup security warnings (a token or profiles file other users can read, a non-default
base URL, an untrusted proxy). No level ever logs a query string, a body, a header, a token,
a handle or any post or DM text. The `authorize` and `revoke` commands log their token-endpoint
requests the same way.

**Media uploads** are default-deny: `x_media_upload` refuses every file unless
`X_MCP_MEDIA_DIR` is set and the file's `realpath` is inside it.

```json
{ "X_MCP_MEDIA_DIR": "~/Pictures/x-uploads" }
```

### 6.6 Try it without an X account (demo mode)

```json
{ "X_MCP_DEMO": "1", "X_MCP_POLICY": "publish" }
```

Every tool answers from a small set of invented accounts, posts, lists and messages. Nothing is
sent to X, and no token is needed or read, even if one is configured. Each result starts with
`[demo]`, and the server prints one `DEMO MODE` line when it starts.

- **What is real:** the policy, the budgets, the write checks, `x-mcp-ai pause` and the
  confirmation question. Use it to see what a policy or a cap refuses before you connect an
  account.
- **What is not:** the cost figures are demo figures and are not written to the spend ledger or
  the audit file. Daily, monthly and write-rate caps start from zero with each server process.
- **What it does not do:** a search ignores its query, and a post you "create" does not appear in
  a later read. Real accounts and posts are not in the data; take ids from a demo search. The
  account pin and the in-session sign-in are off. `x_media_upload` still reads the local file, and
  sends it nowhere.
- `x_usage_get` and `x_post_counts_archive` need `X_MCP_AUTH_MODE=app-only`, as with X; demo mode
  asks for no bearer token there.
- **Commands:** `doctor` says that demo mode is on. `authorize` and `revoke` stop with an error
  while it is set; `spend` still reports your real ledger, but shows the audit log as off.

To go live, remove `X_MCP_DEMO` and restart the server. A running server never switches.

### 6.7 Opt-in tool packages

The twelve standard packages (`auth`, `posts`, `users`, `search`, `engagement`, `timelines`,
`graph`, `lists`, `media`, `dm`, `archive`, `usage`) are always registered. Tools past them
ship in **opt-in packages**, which are off until you name them
([ADR 0005](decisions/0005-surface-growth-past-49-tools.md)):

```json
{ "X_MCP_PACKAGES": "all" }
```

- **Values:** `all` (every opt-in package), or comma-separated opt-in package names. Unset means
  the standard packages only.
- **Opt-in packages today:**

  | Package | Tools | Needs |
  |---|---|---|
  | `communities` | `x_community_search` (search Communities by keyword), `x_community_get` (one Community by id or URL) | Search needs `oauth2` user context; under `app-only` it is refused before any charge. Both bill $0.005 per community returned. |
  | `dm-extras` | `x_dm_group_create` (create a group DM with 2-49 other accounts and its first message), `x_dm_event_delete` (delete a DM you sent) | `oauth2` user context, and `write:dm` in `X_MCP_POLICY_ALLOW`: no preset grants it. With `X_MCP_DM_ALLOW` set, every member of a new group must be on the list by numeric id, and a delete is refused (it names no recipient the list could clear). A group create bills $0.015, a delete $0.010. |
  | `lists-extras` | `x_list_followers` (the users who follow a list, by id or `x.com/i/lists/<id>` URL) | Works under `oauth2` user context and `app-only`, like `x_list_members`. Bills $0.010 per user returned. |

- **It only adds.** A standard package name does not narrow the surface: it stops the start, as
  an unknown name, an empty list or `all` mixed with names do. To shrink what the model sees,
  use a policy preset with `X_MCP_HIDE_DENIED=1` (§6.5).
- **Off means absent.** A tool of a package that is off is not listed and cannot be called. A call
  to it is refused with `kind: "policy"`, saying its package is not enabled. The refusal names no
  setting: turning a package on is your decision, not the model's.
- **Context cost.** Every opt-in package you turn on adds its tools to `tools/list`, so each
  session pays for them. The context gate holds the standard set and `all` to separate caps.
- Policy presets, `X_MCP_HIDE_DENIED` and `X_MCP_AVAILABILITY` apply to an opt-in package's tools
  as to any other. A preset never turns a package on.

## 7. Command-line interface

| Command | What it does |
|---|---|
| `serve` *(default)* | Start the MCP server over stdio. No subcommand also serves. |
| `authorize [--manual] [--port <port>] [--scopes policy]` | One-time OAuth 2.0 PKCE flow; writes the token file. `--scopes policy` requests only the scopes the active policy needs. |
| `doctor [--connect]` | Print resolved config, path/permission checks, the granted scopes compared with the policy, and the policy matrix. `--connect` adds one unauthenticated `GET /2/openapi.json` and prints the X API version it reports. Exit 1 on any failing check. |
| `revoke` | Revoke the stored refresh and access tokens at X (`POST /2/oauth2/revoke`), then delete them from the token file or keychain entry the server reads. Exit 1 if any step failed. |
| `init [--client <name>] [--dry-run] [--yes]` | Add the server to one MCP client's config, then run `doctor` and offer `authorize` ([§2](#guided-setup)). Exit 1 on a refusal or a failed step. |
| `spend [--json]` | Print the persisted spend ledger's day and month totals and, when `X_MCP_AUDIT_FILE` is set, the audited write calls. No X call, no write. Exit 1 if a file could not be read. |
| `pause [--reason <text>]` | Refuse every write from now on, in servers already running too. Reads keep working. Exit 1 if the pause could not be set. |
| `resume` | Lift the pause. Exit 1 if it could not be lifted. |
| `call <tool> [--json '{…}']` | One tool call through the same policy, budget, guards and audit as the server. Prints the result as JSON; the exit code tells the error class (below). |

**`revoke`** uses the same configuration as the server (`X_MCP_AUTH_MODE=oauth2`, the
client id/secret and the token file or keychain), so it removes exactly the pair the server
would use. It revokes the refresh token first, then the access token. When X cannot be
reached or refuses, the local copy is deleted anyway and the command exits 1: to be sure the
app has no access left, remove it under X Settings and privacy → Security and account access →
Apps and sessions → Connected apps. Run `authorize` again to use the server afterwards.

**`spend`** reads the files the server writes and never changes them:

```text
$ X_MCP_DAILY_BUDGET=1 X_MCP_AUDIT_FILE=~/.config/x-mcp/audit.jsonl npx x-mcp-ai spend
Spend ledger (local estimate, warn mode, UTC):
  today 2026-12-19: $0.045 of $1 (4.5%), $0.955 left
  month 2026-12: $0.6 (no cap)
Write audit (UTC):
  today 2026-12-19: 3 write calls (ok 2, refused 1, failed 0, dry_run 0), $0.03 charged
  month 2026-12: 41 write calls (ok 37, refused 3, failed 1, dry_run 0), $0.555 charged
  by tool this month: x_post_create 30, x_dm_send 11
```

Run it with the same environment as the server (the MCP client config's `env` block), or it
looks at a different ledger or none. The figures are the server's local estimates, not X's
billing; `--json` prints the same data as one JSON object.

**`pause`** and **`resume`** are the kill switch for writes:

```text
$ npx x-mcp-ai pause --reason "checking yesterday's posts"
$ npx x-mcp-ai resume
```

Every tool outside `read:*` is refused from its next call, dry runs included, before anything is
sent, counted or charged. No restart is needed. The refusal has the class `policy` and is recorded
in the audit file. What to know:

- Run both with the same environment as the server. The flag, `paused.json`, sits in the directory
  of the spend ledger (the config directory unless `X_MCP_SPEND_LEDGER_FILE` moves it), whether or
  not the ledger is on. Servers that use another directory are not paused. The command prints the
  file it used.
- **The reason is shown to the model** in every refusal. Do not put anything sensitive in it. It is
  cut to 200 characters on one line.
- Both commands exit 0 when there was nothing to do, and 1 on a bad command line or a failure; the
  message then says whether writes are paused. Repeating `pause` keeps the first start time.
- A flag that cannot be read or is damaged counts as paused; `resume` removes it.
- `pause` refuses a directory that group or other can write to. `chmod 700` it.
- A write that was already sent is not recalled. On MCP 2025-11-25, a call that is waiting for your
  `X_MCP_CONFIRM_WRITES` answer when you pause is still sent if you accept it: decline it.
- A server from a version without this command does not know the flag; restart it after an upgrade.
- It stops this server's tools, not an agent that can run `x-mcp-ai resume` in a shell. To cut access
  off for good, use `revoke`.

**`call`** starts the server in-process, sends it one tool call and prints the answer:

```text
$ npx x-mcp-ai call x_post_get --json '{"ids":["1460323737035677698"]}'
```

It is a real call: a read or write is sent to X, billed and, for a write, audited. Without
`--json` the tool gets `{}`. Run it with the same environment as the server. What to know:

- stdout has one JSON document: the tool's structured result, or `{"error":{"kind":…}}` as an
  MCP client sees it. Diagnostics go to stderr. After exit 1 or a bad command line stdout is empty.
- Nobody can be asked. A write covered by `X_MCP_CONFIRM_WRITES` follows
  `X_MCP_CONFIRM_FALLBACK`: refused by default, sent unconfirmed with `proceed`. There is no
  flag that skips it. In-session sign-in is not available either; run `authorize` first.
- `X_MCP_CONFIRM_WRITES=after-read` does not protect a script. Each `call` is a new process, so a
  read in one call does not make the write in the next one ask. List the write cells, or use `all`.
- Each `call` is a session of its own, so `X_MCP_CREDIT_BUDGET` limits one call, not a script
  that makes many. `X_MCP_DAILY_BUDGET`, `X_MCP_MONTHLY_BUDGET` and `X_MCP_WRITE_LIMITS` are
  kept in files and count across calls and servers.
- Arguments are visible in the shell history and the process list.
- Ctrl-C or SIGTERM cancels the call. A request that was already sent may have taken effect.

| Exit code | Meaning |
|---|---|
| 0 | The tool succeeded |
| 1 | Startup failure or an internal error |
| 2 | Bad command line, unknown tool or input the tool refuses (`validation`) |
| 3 | `auth` |
| 4 | `scope` |
| 5 | `forbidden` |
| 6 | `rate-limit`: X's limit or `X_MCP_WRITE_LIMITS` |
| 7 | `budget` |
| 8 | `billing` |
| 9 | `policy`, including a write that was not confirmed or is paused |
| 10 | `not-found` |
| 11 | `api` |
| 12 | `network` |
| 130 | Interrupted (SIGINT or SIGTERM) |

A bad command line, an unknown tool and refused input fail before anything is sent or charged.

There is no `--help` or `--version` flag. Unknown leading tokens fall through to `serve`
and are rejected by the config contract.

## 8. Operating notes

- **Under `serve`, stdout is JSON-RPC only.** All diagnostics, warnings and fatal reasons go to stderr.
  Never wrap the command in a shell script that echoes to stdout.
- **Startup is fail-closed.** A configuration problem prints one
  `x-mcp-ai: fatal: <reason>` line and exits non-zero rather than starting degraded.
- **Proxy variables are ignored.** `HTTP_PROXY`/`HTTPS_PROXY` have no effect; the client
  dials the API origin directly. The one exception is Node's own env proxying
  (`NODE_USE_ENV_PROXY=1`, or `--use-env-proxy` in `NODE_OPTIONS`): then every request,
  including its `Authorization` header, goes through the proxy, and startup and `doctor`
  warn about it. If the proxy is yours and trusted, set `X_MCP_ALLOW_PROXY=1` to silence
  the warning (`doctor` then shows it as a note). The warning is also silenced, and
  `doctor` notes it instead, when `NO_PROXY`/`no_proxy` already exempts both
  `api.x.com` and `upload.x.com` — the proxy then never carries X traffic.
- **The base URL is pinned** to `https://api.x.com`. Any other host needs
  `X_MCP_ALLOW_INSECURE_BASE_URL=1` and is warned about loudly — testing only.
- **Tell the agent to call `x_auth_status` first** in any session that will write or needs
  user context. It reports auth mode, identity, granted scopes and the resolved policy
  matrix, and costs $0.001.
- **Rate limits are per endpoint per 15-minute window**, tracked separately for user and
  app context. An exhausted window is refused locally, without an HTTP request.
