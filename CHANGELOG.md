# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). The full
development chronology lives in `WORKLOG.md`.

## [Unreleased]

### Added

- A third opt-in tool package, `lists-extras` (`X_MCP_PACKAGES=lists-extras` or `all`):
  `x_list_followers` reads the users who follow a list, by id or `x.com/i/lists/<id>` URL, with
  the same input, paging and compact user page as `x_list_members`; it works under `app-only`
  too and is billed $0.010 per user returned. `tools/list` +0 B on the standard set; +1,670 B wire
  and +732 B model-visible with `all` (54 tools).

- A second opt-in tool package, `dm-extras` (`X_MCP_PACKAGES=dm-extras` or `all`):
  `x_dm_group_create` creates a group conversation with 2-49 other accounts by numeric id and
  sends its first message (text and/or one `media_id`, `dry_run` supported), billed $0.015;
  `x_dm_event_delete` deletes a DM the signed-in account sent, billed $0.010. Both are `write:dm`,
  which no preset grants. Under `X_MCP_DM_ALLOW` every member of a new group must be on the list,
  and a delete is refused because it names no recipient. Media download, DM block/unblock and
  reading one event are not included. `tools/list` +0 B on the standard set; +2,481 B wire and
  +1,529 B model-visible with `all` (53 tools).

- The first opt-in tool package, `communities` (`X_MCP_PACKAGES=communities` or `all`):
  `x_community_search` searches Communities by keyword, with paging; `x_community_get` reads one
  Community by id or `x.com/i/communities/<id>` URL. Both return a compact, sanitized
  `{id, url, name, description, member_count, access, join_policy, created_at}` and bill $0.005
  per community returned. Search needs user context: under an app-only bearer it is refused
  before any charge. `tools/list` +0 B on the standard set; +2,453 B wire and +1,210 B
  model-visible with `all` (51 tools). The generated docs count presets over the standard set and
  mark opt-in packages.

- Opt-in tool packages ([ADR 0005](docs/decisions/0005-surface-growth-past-49-tools.md),
  accepted 2026-12-30). The twelve standard packages are always registered; a new package can
  ship off by default and is registered only when the new `X_MCP_PACKAGES` names it (`all`, or
  package names). The setting only adds and cannot narrow the standard set. A call to a tool of a
  package that is off is refused as `policy`, saying its package is not enabled, with no unlock
  hint. `doctor` prints the enabled packages; the context gate measures `all` against caps of its
  own (120,000 B wire, 66,000 B model-visible). No opt-in package ships yet. `tools/list` +0 B.

- `npm run gate:manifest -- --installed DIRECTORY` also compares an installed copy's
  package identity and compiled server version with `server.json`. It checks the
  launcher and compiled entry point without starting the installed copy.
  The manifest check now verifies every listed package and flags remote transports
  that the stdio server does not implement.

- Claude Code hints in `tools/list`: the eight post-page reads carry
  `_meta["anthropic/maxResultSizeChars"]: 100000`, so a full page stays in the conversation
  instead of a file. `x_auth_status` carries `_meta["anthropic/alwaysLoad"]: true`, so it loads
  upfront under tool search. New opt-in `X_MCP_REQUIRE_APPROVAL` (`all` or write cells) puts
  `_meta["anthropic/requiresUserInteraction"]: true` on those cells' allowed tools, and Claude
  Code then asks before every call in every permission mode. Other clients ignore the keys.
  `tools/list` +422 B on the wire, model-visible +0 B.

- The agent skills over MCP: the server declares the MCP Skills extension
  (`io.modelcontextprotocol/skills`) and serves the four skills of `plugin/skills/` through
  `skills/list`, `skills/get` and `resources/read` (`skill://<name>/SKILL.md`), with the sizes and
  digests a host verifies. The npm package and the Desktop bundle now ship `plugin/skills/`, and
  the server reads it at startup, so the skill files are the single source: the text of
  `x-mcp://guide/search-operators` is now read from the `search-operators` skill instead of being
  compiled in. A skill whose tools the policy all denies is not served. Nothing is sent to X or
  charged. 0 B of `tools/list`.

- MCP resources: `x-mcp://policy`, `x-mcp://spend`, `x-mcp://rate-limits`, `x-mcp://pricing` and
  `x-mcp://guide/search-operators`. They carry the policy matrix, the local spend estimate, the
  rate-limit table, the price table and the search query syntax, so a user can attach them
  without a tool call. Reading one sends nothing to X and charges nothing. A resource whose tool
  the policy denies is not listed, and an unknown URI is an `Invalid params` error. The server
  now declares the `resources` capability. 0 B of `tools/list`.
- Four agent skills in the Claude Code plugin (`plugin/skills/`): `mention-triage`,
  `thread-writing`, `cost-aware-research` and `search-operators`. Each names the tools it uses
  with their list prices, has a price step before the first paid call, treats what X returns as
  data, and the two that can write ask for approval of each call. `scripts/plugin-guard.mjs`
  checks them against the registry and the price table, so a renamed tool or a changed price
  fails the gate. The MCP skills extension of the SDK loads the same folder unchanged. 0 B of
  `tools/list`.
- A Claude Code plugin in `plugin/`: it starts this server as `npx -y x-mcp-ai@<version>`, pinned
  to the release, asks for the same settings as the Desktop bundle (credentials as sensitive
  options), and adds a `PreToolUse` hook that asks you before each of the 21 write tools. The
  list of write tools comes from the policy cells; `scripts/plugin-guard.mjs` in `npm run gates`
  fails when the plugin, the version or the list drift. Built, not submitted to any directory.
  Not yet tried in a real Claude Code session. 0 B of `tools/list`.
- Demo mode: `X_MCP_DEMO=1` answers every tool with canned, invented data, so the server can be
  tried without an X account. Nothing is sent to X and no token is needed or read. Every result,
  refusal and confirmation question starts with `[demo]`, and `x_auth_status`, `doctor` and the
  startup log say it. Policy, budgets and write checks behave as they do for real; no ledger,
  counter or audit file is written. One new setting, no tool change (0 B `tools/list`).
- `X_MCP_DM_ALLOW` lists who may get a DM: numeric account ids, `@handles`, 1:1 conversation ids
  (`42-77`) and `group:<conversation id>`. Any other recipient is refused before anything is sent,
  charged or asked, also on a dry run. Nothing is looked up, so an account listed by id is refused
  when the call names its handle, unless this process has already resolved it. Unset, nothing
  changes. 0 B of `tools/list`.
- `X_MCP_MAX_CALL_COST`: the most one call may cost, in USD. A call that may cost more is refused
  with a `budget` error before anything is sent or charged, reads included and in both budget
  modes. It counts the full page, batch or thread the call asks for. Unset, nothing changes. One
  new setting, no tool change (0 B `tools/list`).
- `X_MCP_CONFIRM_WRITES` takes `after-read`: writes are sent without a question until the server
  process has returned content from X, and from then on every write asks you, as for a listed cell.
  It can stand beside write cells, which always ask (`write:dm,after-read`), but not beside `all`.
  Any successful read that reached X counts. The mark is not stored, so with `x-mcp-ai call`, one
  process per call, it does not protect a script. The policy stays the real control. Existing
  values behave as before; 0 B of `tools/list`.
- `x-mcp-ai pause [--reason <text>]` stops every write, in servers that are already running too, and
  `x-mcp-ai resume` lifts it. Reads keep working. The refusal tells the model since when, the reason
  and that only the operator can lift the pause, so keep the reason free of anything sensitive. A
  pause flag that is damaged or cannot be read counts as paused. No new setting, 0 B of `tools/list`.
- A result of a call that reached X carries `meta.rate_limit`: `remaining` and `reset_at` of that
  call's rate-limit window, as X reported them. It is absent when nothing was sent or X reported no
  limit. No extra request, 0 B of `tools/list`.
- `x_rate_limit_status` reports `write_limits`, what is left of each cap in `X_MCP_WRITE_LIMITS`,
  so the caps are visible under OAuth 2.0 too, where `x_usage_get` is refused. Without a cap the
  result is unchanged. 0 B of `tools/list`.
- `X_MCP_URL_POSTS=refuse` refuses a post, a thread or an Article draft whose text carries a URL,
  before anything is sent, charged, counted or confirmed. X charges $0.20 for such a post instead of
  $0.015. Words shaped like a domain ("node.js") count as URLs, as they do in the quoted price. DMs
  are not covered. The default, `allow`, changes nothing (0 B `tools/list`).
- `x-mcp-ai authorize --scopes policy` asks X only for the scopes that the tools allowed by your
  policy need, and prints them before the link. Under `read-only` that is 7 scopes instead of 21.
  Without the flag nothing changes. If you widen the policy later, run `authorize` again.
- `authorize` records the scopes X granted beside the account, and `doctor` compares them with your
  policy: it lists granted scopes that no allowed tool uses, and scopes that allowed tools use but
  the sign-in lacks. Both are information and do not change the exit code. For a token stored
  without them it says so; `authorize` records them. `doctor` therefore now reads the stored token
  entry on every run, so with the keychain backend the OS may ask for permission.
- `x_user_get` takes `include` with the group `relationship`: `connection_status`,
  `receives_your_dm` and `subscribes_to_you` between the signed-in account and each user, under
  `extra.relationship`, as X sends them. It needs a user-context token; with an app-only one the
  group is refused before anything is sent or charged, and plain lookups work as before. It is
  part of the same user read, so the price does not change. It costs 300 B of `tools/list`
  (170 B of it model-visible). Not yet confirmed on a live call.
- A place in the call pipeline for local write checks. It runs before a write is counted,
  confirmed or charged, also on a dry run; a refusal names the check, in the result and as `check`
  in the audit file. Without a check switched on nothing changes: no tool change (0 B
  `tools/list`).
- `X_MCP_BLOCK_PATTERNS`: refuse a write whose text or URL carries a secret, before anything is sent,
  asked or charged. The entry `@builtin` turns on the built-in set (private-key blocks, token and key
  formats, this server's configured bearer token and client secret); every other comma-separated entry
  is a plain substring of your own, in any case. The refusal names the field and the rule, never the
  text or the pattern. Unset, nothing changes. Not covered: the stored OAuth access and refresh
  tokens. 0 B of `tools/list`.
- `x_post_get` takes `include`, a list of opt-in field groups that appear under `extra` on each
  post. The first group is `poll`: the options with their votes, the voting status and the end
  time. It is part of the same post read, so the price does not change; without `include` the
  request and the result are the same as before. `raw: true` returns the added fields too. It
  costs 358 B of `tools/list` (150 B of it model-visible).
- `x_post_get` accepts `include: ["conversation"]`: `extra.conversation` holds `conversation_id`
  (the id of the thread's root post) and, on a reply whose parent X returned,
  `in_reply_to_user_id`. The price of the read does not change. +68 B of `tools/list`, all of it
  model-visible.
- Prompt `x_conversation_summary`: given a post id or status URL, the model reads the post and one
  page of recent search for its conversation, and summarises it. The prompt has the model state
  the price first (up to $0.505) and says that search reaches only 7 days back. It is listed when
  `read:content` is allowed. 0 B of `tools/list`.
- MCP revision 2026-07-28 over stdio, next to 2025-11-25; the client's first message decides. On
  the new revision a write confirmation or a sign-in link is returned as an `input_required`
  result and the client calls again with the answer. An answer counts once, within 5 minutes and
  only for the same tool and arguments; anything else is refused (`confirmation: "stale"`, or
  `-32602` for an altered state) with nothing sent or charged. A sign-in no longer needs the
  first call to stay open. Clients on 2025-11-25 and older see no change. No new setting, no tool
  or schema change (0 B `tools/list`). The dialogs are not yet verified in a real client.
- `x-mcp-ai authorize`, also with `--manual`, says before it shows the link that X keeps one
  active sign-in per app and account: approving here ends a sign-in of the same account with
  the same client id on another machine.
- One-click install links for VS Code, Cursor, LM Studio and Goose in the README and docs/10
  §4.6. They carry the package and version of `server.json` and placeholders, no credentials; a
  test decodes each link and checks both. Not yet tried in the clients themselves.
- `x-mcp-ai init`: guided setup for Claude Code, Claude Desktop, Cursor and VS Code (Copilot). It
  prints the X app checklist, adds the server to the client's user-level config, runs `doctor` and
  offers `authorize`. It shows the change first, leaves every other byte of the file alone, keeps
  a backup, and refuses a file it cannot edit safely. No credential is written. `--dry-run` only
  shows the change. No new setting, no tool change (0 B `tools/list`).
- `x_bookmark_set` adds up to 25 posts in one call with `post_ids`, and files them in a
  bookmark folder with `folder_id`. X bills such a request once ($0.005). Posts X could not
  save are listed in `missing`. Tested against hand-written fixtures only, like the rest.
  +480 B of `tools/list`, to 75,716 of 80,000 B (model-visible 41,194 of 44,000 B).
- Live-test probes for drafts, private metrics and analytics, `Idempotency-Key`, refused posts,
  edits, clips and bulk bookmarks (docs/14 §7). They run only when an operator opts in, each file
  under the $0.20 cap. No change to the server.
- `x_timeline_home` takes `exclude_replies` and `exclude_reposts`, as `x_timeline_user` does.
  They are sent as X's `exclude` parameter; without them the request is unchanged. It costs
  +123 B of `tools/list`, to 75,839 of 80,000 B (model-visible 41,317 of 44,000 B).
- `x-mcp-ai call <tool> --json '{…}'` runs one tool call from the shell through the same policy,
  budget, guards and audit as the server. The result goes to stdout as JSON and the exit code
  tells the error class (table in `docs/10-operator-guide.md` §7). A write that needs a
  confirmation follows `X_MCP_CONFIRM_FALLBACK`.
- `X_MCP_EXPECT_USER`: the one X account the server may act as, a numeric account id or an
  `@handle`. `authorize` now stores the account's id and handle beside the token. With the setting,
  a stored token of another account, or with no account recorded, is an `auth` refusal before any
  request or charge. Tokens stored by 0.9.0 or older have none recorded: run `authorize` again
  before using it. `doctor` shows both accounts. `X_MCP_SIGN_IN` is ignored while it is set. Without the setting calls behave as
  before. No tool change (0 B `tools/list`).

### Changed

- Refusals of the account pin, the outgoing secret scan and the per-call ceiling no longer name a
  setting or a command, so the model has no ready sentence to relay to the operator (docs/04 §3.5).
  The pin now says `This server may act only as …, but …` and that only the operator can sign in;
  the scan says the field matches a rule of "the operator's secret scan"; the ceiling offers only
  asking for less. `doctor` and startup errors still name the settings. `X_MCP_BLOCK_PATTERNS` is
  now required to be marked secret in every manifest (head noun `PATTERNS`).

- The three DM reads, the `x_dm_send` result and a refused `x_dm_send` say what the DM tools
  cannot reach: from 2027-01-01 00:00 UTC (for some chats earlier), new messages in a 1:1 chat
  between two accounts that both have X Chat keys are encrypted. The requests are unchanged.
  See docs/11 §10 and docs/12 §4.
- The X API version that serves your requests is visible, read from X's `api-version` response
  header: `x_auth_status` reports the last one seen as `api_version`, `doctor --connect` prints
  it, and request lines carry it at `X_MCP_LOG_LEVEL=debug`. The first two warn when it is newer
  than the version this release was checked against (2.175). No version is requested or pinned.
- `authorize` now records the account and the granted scopes, which makes the token file or keychain
  entry version 2.
  0.9.0 and older refuse version 2 and ask for an upgrade. Until you run `authorize` with the new
  version, the file stays version 1, token refreshes included, and older installs that share it
  keep working. After that, upgrade every install that shares it; a downgrade needs `authorize`
  again.

### Fixed

- Under app-only authentication, `x_user_get` refuses a batch containing the `me` self
  reference before sending any requests or charging the session. Use a user token for
  self lookups. The explicit handle `@me` still works with an app token.
- List reads now count returned rows only when X supplies an array. A string or an object
  with a `length` property could overstate the session cost estimate or interrupt a partial
  page. Compact pages keep the cursor and missing entries, and raw page summaries use the
  same count as the session budget. Mixed user lookups also keep valid profiles and
  reported errors when `me` returns a malformed value instead of a profile.
- Recent and archive histograms keep readable buckets and the next page when X returns
  malformed entries. Partial reports identify whether the total came from X or from the
  readable buckets. A page with errors shows `missing[]` and distinguishes unavailable
  results from zero matches. Raw summaries count only array entries.
- Recent and archive post counts now use a valid older field when the newer name carries
  an invalid count. A reported zero still wins. Both tools sum the buckets only when
  neither reported total is usable.
- `x_usage_get` skips impossible or incomplete calendar dates in daily project usage.
  A February 29 reading in a non-leap year no longer appears as an extra March 1 entry.
- `x_usage_get` ignores malformed read counts and caps. Negative reads no longer reduce app
  totals, and an unsafe total or a percentage based on an invalid cap stays out of the report.
- `x_usage_get` now labels a missing or invalid project read count as unknown, even when
  X returns the cap or a daily breakdown. A measured zero still shows as zero.
- `x_usage_get` keeps project totals and valid daily and app rows when a usage breakdown
  contains malformed entries. A missing date no longer appears as January 1, 1970.
- `x_post_create` keeps a successful write and its URL pricing note when X returns an empty
  response or an unusable ID. It returns an empty ID and the base status URL in that case.
- `x_thread_create` stops if X reports success without a usable post ID. It keeps earlier
  receipts and asks you to verify the post before resuming, so a later reply cannot use a
  broken ID or duplicate a post that may already be live.
- The `x_media_upload` output schema now accepts direct message images, GIFs and
  videos so validating clients can use their upload receipts with `x_dm_send`.
- A missing upload receipt or a reply for a different media ID no longer
  reports a ready attachment. Check the original ID with `x_media_status`.
  Unusable initialization IDs stop the upload before its first segment.
- A failed processing result on FINALIZE now explains the failure immediately,
  before writing alt text. An unreadable processing state no longer means ready.
- A rejected upload progress notification no longer creates an unhandled rejection.
- Upload and status results now omit malformed optional media keys, expiry times and progress
  hints. A confirmed media ID remains available, and invalid delays no longer appear in polling advice.
- `x_dm_send`, `x_dm_group_create` and `x_dm_event_delete` now handle an empty or null
  response body after a successful write. Missing IDs stay omitted.
- `x_dm_send` still reports a successful send when a receipt includes a blank or non-string
  conversation or event ID. The result keeps any usable ID and omits the malformed one.
- List writes now report the state X returned when it differs from the request. A malformed
  confirmation asks you to verify the list. An empty success body retains the usual fallback.
- `x_list_create` keeps a successful creation receipt when X returns a malformed ID or name.
  An unusable ID becomes an empty string. A missing or blank name falls back to the requested
  name. Both name sources use the same text cleanup as list reads.
- `x_bookmark_folder_create` keeps a successful creation when X omits or damages the
  receipt. It checks the folder ID and name separately and falls back to the requested name.
- A bulk `x_bookmark_set` keeps valid results when another entry is unreadable. An empty
  error list alone no longer marks every requested post as saved.
- For a single post, `x_bookmark_set` reports the bookmark state that X returned. If the
  state is unreadable, it asks you to verify your bookmarks before trying again.
- `x_repost_set` keeps a successful empty receipt and respects the returned repost state.
  If X sends an unreadable state, it asks you to verify the post before trying again.
- Bookmark folder and folder post pages keep usable entries, partial errors and the next
  cursor when another entry is malformed. Raw and compact reads count only rows in
  the returned array. A raw read reports an API error if the response has no object
  envelope.
- `x_bookmarks_list` keeps usable posts, expansions, partial errors and the next cursor
  when a saved post has no usable ID. Compact billing counts all returned array rows.
- Compact reads keep the post and usable details when an expanded author, referenced
  post, media item or poll is malformed. A broken parent does not hide the conversation ID.
- Compact reads keep successful items and readable failure reasons when part of
  `errors[]` is malformed. An unreadable error list on an empty page now reports
  an unavailable result.
- Compact reads omit invalid timestamps from X. A null date no longer appears
  as January 1970, and a damaged date leaves the rest of the report readable.
- Compact pages and count reports omit blank and non-string cursors. Search
  no longer advertises more results when X returns a null cursor.

## [0.9.0] - 2026-12-25

The first release since 0.8.0: 49 tools, up from 41. There is no recorded run against the live
X API yet: responses are tested against hand-written fixtures whose shape is checked against X's
published OpenAPI document. In-session sign-in and write confirmation have not been verified in
a real client.

### Upgrading from 0.8.0

What an existing setup will notice without changing any setting:

- The server writes one JSON line per X request to stderr. `X_MCP_LOG_LEVEL=error` keeps only
  the failed requests; the startup security warnings are still written at every level.
- With `X_MCP_BUDGET_MODE=hard`, a list, timeline or search read is refused when its whole
  page could pass the cap. It used to be charged only after the response arrived. Ask for a
  smaller `max_results`, or raise the cap.
- `cost_usd` and the session total are higher for the same reads, because reads are priced
  per returned resource (see Changed).
- `x_media_upload` checks a file against the size cap of the `media_category` you pass, and
  refuses a category that does not fit the file type.
- A `tools/call` with malformed params answers `-32602` instead of `-32603`.
- The launcher refuses Node 20 and 21. Node 22 was already the documented minimum.

### Added

- In-session sign-in (opt-in): with `X_MCP_SIGN_IN=1` in `oauth2` mode, a call that needs your
  X account while no token is stored shows X's own authorization link in the MCP client (MCP
  elicitation, URL mode, spec 2025-11-25), waits up to 5 minutes for the approval, stores the
  tokens and then goes on. It asks after every local check and before the write confirmation;
  a declined, dismissed, timed-out or failed sign-in is a typed `auth` refusal
  (`sign_in`: `declined` / `cancelled` / `timeout` / `failed`) with nothing sent or charged.
  Neither the code nor a token passes through the client. It needs a client that declares
  URL-mode elicitation, a browser on the same computer, the callback
  `http://127.0.0.1:8371/callback` on the X app and that port free; without URL elicitation
  the call fails as before and `x-mcp-ai authorize` is the way in. Not yet verified in a real
  client. No tool or schema change (0 B `tools/list`).
- `x_thread_create` posts can carry media: each post is either a bare text, as before (it
  sends exactly the body it always did), or `{text, media_ids?, made_with_ai?}`, with the
  same 1-4 uploaded media ids as `x_post_create`. Every post is validated before the first
  one is sent, so a fifth media id on the last post is refused with the post index and the
  failing field, before anything is charged. The dry run shows each post's media, and the
  audit log records a thread's media ids as `posts.media_ids` (ids only, never text).
- `made_with_ai: true` on `x_post_create` and on each thread post discloses that the post
  contains AI-generated media (X's `made_with_ai` field, OpenAPI 2.175); `false` is omitted
  from the request. It is per post, not thread-wide. With the thread media above it costs
  +429 B of `tools/list`.
- `paid_partnership: true` on a thread post labels that post as a paid promotion, as on
  `x_post_create`. It is per post, so set it on every post that needs the label. It costs
  +128 B of `tools/list`, to 77,840 of 80,000 B (model-visible 40,930 of 44,000 B).
- Media in Direct Messages. `x_dm_send` takes an optional `media_id`, sent as the documented
  `attachments: [{"media_id": …}]` body on both send routes and shown in the dry-run preview;
  X allows one attachment per message, so it is a single id. `text` is optional when
  `media_id` is set; a send with neither, or a `media_id` that is not 1–19 digits, is refused
  in the schema before any charge. `x_media_upload` accepts the `dm_image`, `dm_gif` and
  `dm_video` categories (docs.x.com: use the DM category for media sent in a DM); the default
  without `media_category` is unchanged. The upload stays in the `write:content` cell; the
  send still needs `write:dm`, which no preset grants. It costs +253 B of
  `tools/list`.
- The stderr log layer (docs/04 §6). **Default runs now print one JSON line per X HTTP
  request on stderr**: at the default `X_MCP_LOG_LEVEL=info` each request (every attempt,
  including the OAuth token-endpoint refresh and the `authorize`/`revoke` exchanges) writes
  `{"ts","level":"info","msg":"X API request","method","path","status","ms"}`; set
  `X_MCP_LOG_LEVEL=error` to keep only failed requests or `silent` for none. The level now
  means what it says: `error` writes only error lines (failed requests, the write-audit
  failure) and drops the ordinary startup warnings; `debug` adds the attempt number, rate-limit bucket,
  X's `request_id` and the `x-rate-limit-*` numbers. Paths are route templates
  (`/2/users/by/username/:username`, `/2/users/:id/likes/:id`); query strings, bodies,
  headers, tokens, handles and post or DM text are never logged at any level, errors are
  reduced to their kind and system code, and the §6 redaction pattern set plus the configured
  bearer token and client secret are scrubbed from every line as defence in depth. The token
  store's notices now obey the level too. stdout stays JSON-RPC only, and a failing log write
  never fails a tool call. No tool or schema change (0 B `tools/list`).
- CLI `revoke` and `spend`. `x-mcp-ai revoke` revokes the stored OAuth 2.0 refresh and access
  tokens at X (`POST /2/oauth2/revoke`, fact-checked against docs.x.com) and deletes them from
  the token file or OS keychain entry the server reads, all under the token store's refresh
  lock (nothing is touched if the lock cannot be taken); the local delete also runs when X
  cannot be reached or refuses, and the exit code is 1 when any step failed. No token is ever
  printed. `x-mcp-ai spend [--json]` prints today's and this month's totals (UTC) from the
  persisted spend ledger and, when `X_MCP_AUDIT_FILE` is set, the audited write calls by
  outcome, cost and tool — read-only, no X call. No tool or schema change (0 B `tools/list`).
- Human confirmation of writes (opt-in): `X_MCP_CONFIRM_WRITES` names the write cells — or
  `all` — whose calls the MCP client must confirm with the human before anything is sent or
  charged, e.g. `write:dm,destructive:content`. The server asks over MCP elicitation (form
  mode, spec 2025-11-25) after every local check: the question names the tool, its policy
  cell, the quoted cost and every argument (control and invisible characters written out
  as `\u{…}`). Decline, cancel, no answer within 5 minutes or a client error ends the call
  with a typed `policy` refusal (`confirmation`: `declined` / `cancelled` / `timeout` /
  `failed`) and nothing charged. For a client that does not support elicitation,
  `X_MCP_CONFIRM_FALLBACK` decides: `refuse` (default — the `unavailable` refusal) or
  `proceed` (unconfirmed, one stderr warning per process). A dry run never asks. Client
  support is not yet verified per client; a client hook that auto-answers elicitation
  answers on the human's behalf. No tool or schema change (0 B `tools/list`).
- Write-rate guard (opt-in): `X_MCP_WRITE_LIMITS` caps write calls (every non-read tool) per
  UTC hour and UTC day, in total or per policy cell — e.g. `total=20/h,total=100/d,write:dm=5/h`
  — and `X_MCP_WRITE_COUNTER_FILE` sets where they are counted (default
  `write-counter.jsonl` in the x-mcp config directory; setting it alone counts without a
  cap). The counter is an append-only JSONL file with the spend ledger's rules (`0600`,
  never through a symlink, shared by every process on the file), so counts survive
  restarts. A reached cap is refused before anything is sent or charged with a typed
  `rate-limit` error naming the limit and its reset time (`reset_at`,
  `retry_after_seconds`) and `retryable: false`. A call refused locally after the check is un-counted. Each
  post of a thread counts as one: a thread that does not fit is refused whole, and the posts a
  stopped thread never sent are un-counted. With a cap set, a counter that cannot be read or written fails
  closed. Dry runs report `write_limits` without counting, and `x_usage_get` shows this
  hour's and today's counts. Windows are fixed UTC hours and days, so up to twice an hourly
  cap can land around the top of an hour; across processes a cap can be overshot by at most
  one call per other process. A malformed value is a fatal configuration error.
  `tools/list` +0 B. docs/07 WRATE-1..10.
- Write audit log (opt-in): `X_MCP_AUDIT_FILE` appends one JSON line per call of a write
  tool — `ok` (settled cost and the ids it created), `refused` (stopped locally before
  anything was sent; cost 0), `failed` (failed after sending; the charged cost) or `dry_run`
  — with the tool, policy cell, error class, `action`, target ids, profile and pid. Lines
  carry digit ids only, never post or DM text, handles, URLs, names or tokens. The file is
  append-only (`0600`, one write per line, never through a symlink), safe to share across
  processes, and a failure to write it never fails a call (one stderr warning). Reads are
  not recorded. `tools/list` +0 B. docs/07 AUDIT-1..7.
- Persisted spend ledger (opt-in): `X_MCP_DAILY_BUDGET` and `X_MCP_MONTHLY_BUDGET` cap the
  local spend estimate per UTC day and UTC month, and `X_MCP_SPEND_LEDGER_FILE` sets where it
  is kept (default `spend-ledger.jsonl` in the x-mcp config directory). Any of the three
  turns it on. The ledger is an append-only JSONL file (`0600`, never opened through a
  symlink), so totals survive restarts and are shared by every process on the same file.
  `X_MCP_BUDGET_MODE` applies to it too: `hard` refuses a call that would pass a cap before
  anything is sent or charged, `warn` attaches a `budget_warning` from 90%. A ledger that
  cannot be read or written fails closed in `hard` mode and warns in `warn` mode. Dry runs
  quote against it without writing. `x_usage_get` reports the totals as `spend_ledger`.
  The cross-process check is not a lock: a hard cap can be overshot by at most one call per
  other running process. `tools/list` grows by 611 B to 77,015 of 80,000 B (outputSchema only;
  model-visible +0 B, 40,105 of 44,000 B). docs/07 LEDGER-1..10.
- `dry_run` for the send tools: `x_post_create`, `x_thread_create` and `x_dm_send` take an
  optional `dry_run: true` that returns the exact request(s) the call would send (method,
  path, body), the quoted cost and the session total after a real call, with any budget
  warning, and sends, charges and loads nothing. A dry run passes the same validation,
  policy, credential, rate-limit and hard-budget checks as a real call, so a refusal shows
  up before anything is sent. Values only X can supply are named placeholders: a thread's
  later parents (`<id of post k>`) and a DM `@handle` not yet resolved in this process
  (`<id of @handle>`). The result's `data` schema is an `anyOf` of the normal result and the
  preview. `tools/list` grows by 1,614 B, to 76,404 of 80,000 B (model-visible +303 B, to
  40,105 of 44,000 B). docs/07 DRY-1..5.
- Articles (two new writes in the `posts` package, 47 → 49): `x_article_draft_create`
  creates a private long-form draft from a `title`, 1-1000 text `blocks` (paragraph,
  heading, list item, quote) and an optional cover image, and `x_article_publish` publishes a
  draft by `article_id`, returning the post id and URL. Both are `write:content` (the
  `publish` preset), `user-only`, existing `tweet.read tweet.write users.read` scopes — no
  new OAuth scope. X publishes no price for Articles, so each call is budgeted as one post
  write ($0.015); a draft whose title or blocks contain a URL is budgeted at the $0.20
  URL-post rate (COST-4), so the session budget errs toward over-counting. A blank title or body, an unknown block type or a body certainly over X's
  10,000 weighted characters is refused at validation and never charged; an ambiguous
  failure is never auto-retried. X offers no endpoint to edit, list or delete drafts.
  `tools/list` grows by 2,198 B, to 74,790 of 80,000 B.
- News (two new read-only tools in the `search` package, 45 → 47): `x_news_search` searches
  the news stories X curates from posts (`query`, optional `max_age_hours` 1-720, one page —
  X returns no cursor) and `x_news_get` reads one story by id. Stories come back as
  `{id, name, summary, hook, category, disclaimer, updated_at, post_ids}`, all text
  sanitized and marked untrusted; the undocumented `contexts` / `keywords` objects only with
  `raw: true`. App-only bearer or user token, existing `tweet.read users.read` scopes — no
  new OAuth scope. X publishes no price for news, so each story is budgeted at the post-read
  rate. An empty or over-long query, an out-of-range `max_age_hours` or a malformed
  `news_id` is refused at validation and never charged. `tools/list` grows by 2,675 B, to
  72,592 of 80,000 B.
- Bookmark folders (three new tools, 42 → 45): `x_bookmark_folders_list` lists the
  authenticated user's folders as `{id, name}` (names sanitized, marked untrusted);
  `x_bookmark_folder_posts` lists one folder's posts as `{id, url}`, since X returns ids only
  (pass them to `x_post_get`); `x_bookmark_folder_create` creates a folder (`name` 1-25
  characters, `write:engagement`, so the `engage` preset and above). Existing bookmark scopes
  only — no new OAuth scope. X publishes no price for the folder endpoints, so the reads are
  budgeted per resource returned (not as owned reads) and the create at the bookmark write
  rate. A malformed `folder_id` or folder name is refused at validation and never charged.
  `tools/list` grows by 3,160 B, to 69,917 of 80,000 B.
- Claude Desktop extension bundle (`.mcpb`, MCPB manifest 0.3): `manifest.json` maps every
  `X_MCP_*` variable of `server.json` to a Desktop setting (client secret and bearer token
  marked sensitive; an empty setting reaches the server as unset), and `npm run bundle`
  builds `build/mcpb/x-mcp-ai-<version>.mcpb` reproducibly — the server plus its production
  dependencies, sorted entries, fixed timestamps, same tree → same SHA-256. A new guard
  (`scripts/mcpb-guard.mjs`, in `npm run gates` and CI) checks the manifest against the
  official 0.3 schema and keeps it in lockstep with `package.json`, `server.json` and the
  env surface. The tag workflow builds the bundle after the npm publish and attaches it to
  the tag's GitHub release when one exists. Setup: docs/10 §4.1. Runtime dependencies and
  `tools/list` bytes are unchanged.
- MCP prompts: the server now declares the `prompts` capability and lists four workflow
  templates over the existing tools — `x_mentions_triage`, `x_thread_draft`,
  `x_topic_digest` and `x_account_overview` (README §Prompts). A prompt is listed only when
  the policy allows every tool it requires (the thread draft needs `write:content`), and
  arguments are validated (`Invalid params` on a missing, unknown or over-long one). No new
  tools and no `tools/list` bytes.
- `x_media_upload` now reports upload progress to the client: a `tools/call` that sends
  `_meta.progressToken` receives one `notifications/progress` per accepted APPEND segment
  (`progress` = bytes uploaded, `total` = file size, plus a "segment i of n" message), all
  before the result. Calls without a token are unchanged. No `tools/list` bytes added.
- `x_search_recent`, `x_timeline_home`, `x_timeline_mentions` and `x_timeline_user` take an
  optional `since_id` (post id or status URL) for incremental polling: only posts newer than
  it are returned, so a re-poll pays for new posts only. Pages are newest-first, so the next
  `since_id` is the first item's id. A malformed `since_id`, or one combined with
  `start_time`, is refused at validation and never charged.
- `x_thread_create` takes an optional `reply_to_id` (post id or status URL): the first post
  replies to it, so a stopped thread is resumed in one call instead of by hand, and an
  existing post can be continued as a thread. A mid-thread failure's summary now names the
  `reply_to_id` and the index to resume from.
- `x_usage_get` now reports `session_budget.by_tool`: the local session estimate split by
  tool name (USD, highest first), so you can see which tools spent it. It moves with the
  session total — a local refusal handed back to $0 drops out — and it is omitted until some
  tool has spent. Additive output-schema change.
- `x_thread_create` (roadmap Phase 3): post a thread — `posts: string[]` (2-25) — in one
  call instead of chaining `x_post_create` by hand. Post 1 is standalone and every
  following post replies to the previous id; each post is sent and rate-limit tracked
  exactly like an `x_post_create` call. The whole thread is priced as the sum of its posts
  and charged to the budget upfront — not refunded if the thread stops early. Gated behind
  the same `write:content` cell, so it is callable only from the `publish` preset and
  above. A mid-thread failure is reported, not thrown: the result lists the posts already
  published and where it stopped, so you can resume with `x_post_create`'s `reply_to_id`
  — nothing already posted is auto-deleted.
- `x_post_create` takes an optional `paid_partnership: true` that labels the post as a
  paid promotion (X's ad-disclosure flag, API changelog 2026-06-03). Every post-returning
  tool now requests `tweet.fields=paid_partnership` and surfaces `paid_partnership: true`
  on a disclosed post; the key is omitted otherwise. Costs 416 B of the `tools/list`
  context budget (77,885 / 80,000 B).
- `x-mcp-ai authorize` ends with `Signed in as @handle`, so a sign-in with the wrong browser
  account is seen before anything is posted. It costs one `GET /2/users/me` (about $0.01, not
  in the spend ledger). When the lookup fails the sign-in still succeeds, and
  `x_auth_status` shows the account.

### Changed

- The server runs on the MCP TypeScript SDK v2 (`@modelcontextprotocol/server` ^2.6.0) instead
  of `@modelcontextprotocol/sdk` v1. The protocol versions and `tools/list` are unchanged, and
  the install is about 80 transitive packages smaller (express, hono, cors and jose are gone).
  Two error replies changed: a `tools/call` with malformed params answers `-32602` (invalid
  params) instead of `-32603`, and the message of a prompt error no longer starts with
  `MCP error -32602:`.
- `x_media_upload` measures a file against the size cap of the `media_category` it is sent
  with. Before, an explicit category was checked against the cap of the sniffed type, so a
  10 MiB GIF sent as `tweet_image` was uploaded although X caps images at 5 MB; it is now
  refused before INIT with the 5 MiB image cap stated.
- `x_media_upload` refuses a `media_category` the file cannot be sent as, such as a PNG as
  `tweet_video`, before anything is sent. X can accept such an upload and then refuse the post
  that attaches it. A GIF as an image and a video as a GIF are documented by X and still work.
- Errors carry more of what X now sends in structured form (X API changelog 2026-12-01 and
  2026-12-02), each field only when it is well-formed: `missing_scopes` on a scope error (all
  of them are named in the message), `provided_auth_type` / `supported_auth_types` on an
  unsupported-credential error, `billing_url` on a credit error (https on `x.com` or
  `console.x.com` only), `used` / `cap` when the monthly usage cap is hit, and
  `request_id` — X's `x-request-id`, the value X support asks for — on every error derived
  from a response. `tools/list` +0 B.
- `x_user_search` refuses a `query` longer than 50 characters in its input schema, before
  anything is charged; X's OpenAPI 2.175 sets that limit. `tools/list` +15 B, to 77,030 of
  80,000 B (model-visible +15 B, to 40,120 of 44,000 B).
- **Declared output schema change, for programmatic consumers:** no tool's `outputSchema`
  declares `meta` any more, and the envelope's `required` is now `["data"]` instead of
  `["data", "meta"]` (review 13 c1). The data is unchanged: every successful result still
  carries `meta` (`cost_usd`, `session_total_usd`, optional `budget_warning`) in both the text
  block and `structuredContent`, and still conforms, because the schema root stays open. The
  block is now documented once, in docs/03 "Result shape", instead of 42 times. Clients that
  generated types from `outputSchema` should take `meta`'s shape from there. `tools/list` is
  8,106 B smaller (74,863 → 66,757 B worst case).
- **Declared output schema change, for programmatic consumers:** no tool's `outputSchema`
  declares `summary` any more, and the `raw: true` branch no longer has a description (review
  13 c2 and c3). The data is unchanged: `summary` is still an optional string next to `data` in
  both the text block and `structuredContent`, and results still conform, because the schema
  root stays open. docs/03 "Result shape" describes both once. `tools/list` is 2,604 B smaller
  and now stands at 75,236 of 80,000 B; what a model sees of it is unchanged.
- `tools/list` is 3,022 B smaller (77,885 → 74,863 B worst case, review 13 H1 + H2). Every
  `inputSchema` drops the converter's `"$schema": "http://json-schema.org/draft-07/schema#"`
  stamp, which MCP makes optional (the outputSchemas never had it). The annotations drop
  `openWorldHint: true`, the spec default. `x_auth_status` and `x_rate_limit_status`, which
  read local state, now advertise their declared `openWorldHint: false` instead of the
  previous blanket `true`. Read-only tools keep `destructiveHint: false`, for clients that
  read it without checking `readOnlyHint`. The input contract and tool behaviour are
  unchanged.
- A call whose endpoint cannot accept the process credential is now refused locally, before
  anything is sent or charged: `x_post_counts_archive` and `x_usage_get` (app-only bearer
  only) under `oauth2`, and every `user-only` tool under `app-only`. The refusal is the same
  typed `auth` error as X's own `unsupported-authentication` answer (AUTH-17) and names the
  mode to run. Previously the request went out, X refused it, and the session estimate kept
  the charge. The tools stay registered; `tools/list` bytes are unchanged (OD-1).
- The parameter descriptions that recur across tools (`page_token`, `raw`, `max_results`,
  `start_time`/`end_time`, `list_id`) now come from one shared, shorter wording. Parameters,
  constraints, and behaviour are unchanged. The `tools/list` payload drops from 78,434 B to
  76,816 B, so the context-budget headroom grows from 2.0% to 4.0%.
- A `forbidden` refusal from `x_like_set`, `x_follow_set`, or an `x_post_create` call
  with `quote_id` now ends with one sentence naming the likely cause. X's 2026-04-16
  changelog says likes, follows, and quote-posts via the API were removed from all
  self-serve tiers, so on pay-per-use that refusal will not clear on retry. The error
  class, `retryable`, `fix`, and platform data are unchanged. A quote refusal that
  another rule already explains, such as a duplicate post, is left as it was.
- A refused DM send now reports why. X's typed DM refusals (problem types under
  `https://api.x.com/2/problems/dm-…`, API changelog 2026-10-26) map to the matching
  error class: a missing recipient or conversation is `not-found`, DM throttling is
  `rate-limit`, a refusal on the sender's side is `forbidden` with `fix: operator`, and
  content, safety and recipient-side refusals are `forbidden` with specific guidance. The
  refusal slug (for example `dm-recipient-not-accepting`) is exposed as `data.refusal`.
  An unexplained refusal (`about:blank`) is reported as before.
- A call that uses a credential type the endpoint does not accept is now reported as an
  `auth` error (`fix: operator`, not retryable) that names the mode to run, instead of the
  generic `forbidden` "the target is suspended, protected or blocked" refusal. Per X's
  OpenAPI 2.174, `x_post_counts_archive` and `x_usage_get` accept only an app-only bearer
  (`X_MCP_AUTH_MODE=app-only`), and `x_user_search` accepts only a user-context token. The
  docs now say so, and `x_user_search` is classed `user-only` instead of `app+user`.
  Registration and `tools/list` bytes are unchanged.
- A `@handle` is now looked up once per server process instead of on every call.
  The timeline, follower/following, follow/mute/block, list and DM tools share one
  handle-to-id cache, so a second call with the same handle (in any letter case) makes
  no `GET /2/users/by/username/:username` request and spends nothing on it. The cache
  holds handle↔id pairs only. It never holds the signed-in account's own id, which
  still comes from `GET /2/users/me`.

- `x_timeline_mentions` and `x_timeline_user` now price by target. Reading your own
  mentions or your own posts (`user: "me"`, or no `user` on mentions) reserves the Owned
  Reads rate ($0.001 per post); reading anyone else's reserves the post read rate ($0.005
  per post). Mentions of another user used to be under-priced at the Owned Reads rate,
  and your own `x_timeline_user` was over-priced at the post read rate. A handle or id
  that happens to be your own still prices at the post read rate, because the price is
  fixed before the call.

- `x_auth_status` now reserves the User read rate ($0.010) when it has to look up the
  account's handle with `GET /2/users/me`, which is not an Owned Read. The handle is then
  cached for the rest of the process, so later calls make no X request and are free, like
  every other call. It used to reserve $0.001 on every call.

- `x_post_create` now explains two post-create refusals instead of returning the generic
  `forbidden` text: a reply X refuses because the original author did not summon the
  replying account (self-serve accounts may reply only after an @mention or a quote), and a
  post whose attached video is longer than the account may post.

- `x_search_recent`, `x_search_archive`, `x_post_counts_recent` and
  `x_post_counts_archive` accept the `min_likes:`, `min_replies:` and `min_reposts:`
  operators again. X removed them on 2026-01-19 and restored them on 2026-05-04, but
  the tools still refused them locally. The check now refuses the X web-search spellings
  `min_faves:` and `min_retweets:` instead, which the X API rejects with a 400; the
  error names the valid operator to use, and nothing is sent or charged.

- `x_media_upload` no longer charges the session budget for an upload with `alt_text`
  that is refused locally before any request reaches X — a path outside the media
  directory, a symlink, an unsupported, empty, oversized or mislabelled file, or a
  cancellation before INIT. The $0.005 Media Metadata price is still reserved while the
  call runs (so a hard-mode budget never under-counts) and handed back on such a refusal;
  once the upload has sent its first request, a failure stays charged as before. The
  same release applies to any tool whose handler refuses before sending a request —
  notably the priced writes `x_like_set`, `x_repost_set`, `x_bookmark_set`,
  `x_follow_set`, `x_mute_set`, `x_block_set`, `x_post_delete`, `x_post_hide_reply`,
  `x_list_update`, `x_list_delete`, `x_list_member_set`, `x_list_follow_set` and
  `x_list_pin_set`, which no longer charge for a malformed post or list id or handle, a
  `"me"` target, or an empty `x_list_update`. An unknown handle stays charged, since its
  lookup reached X.

- Engagement, social-graph, list, moderation and media-metadata writes
  (`x_like_set`, `x_repost_set`, `x_bookmark_set`, `x_follow_set`, `x_mute_set`,
  `x_block_set`, `x_post_delete`, `x_post_hide_reply`, `x_list_update`,
  `x_list_delete`, `x_list_member_set`, `x_list_follow_set`, `x_list_pin_set`,
  `x_media_upload` with `alt_text`) and `x_post_counts_archive` now charge the
  session budget at the platform's published per-operation rates ($0.005-$0.015)
  instead of $0. Each call still reports its own `cost_usd`; a hard-mode budget may
  now refuse sooner than before. See `docs/01-api-landscape.md` Appendix B for the
  full per-tool price table, including which mappings are inferred conservatively
  where the pricing page has no exact match (mute create, block/unblock, post
  delete).

- README no longer calls MCP resources "planned". They are not a committed roadmap item —
  the server declares no `resources` capability (see `docs/13-compatibility.md` §2) — and
  remain at most an unordered, post-1.0 exploratory candidate
  (`docs/08-implementation-roadmap.md` Phase 4) that enters only with a real use case.
  (Prompts have since shipped; see the MCP prompts entry above.)

- `tools/list` is about 1.5 KB smaller. Redundant wording in tool and parameter
  descriptions — restatements of limits the schema already carries, and of what a
  parameter's own description already says — was tightened. No tool, parameter,
  constraint or behaviour changed.

- `x_search_recent`, `x_search_archive`, `x_post_counts_recent`, `x_post_counts_archive`,
  `x_post_get`, `x_list_get`, `x_list_members`, and `x_list_timeline` no longer charge the
  session budget for a call they refuse locally. A query using an invalid engagement
  operator (DRIFT-3), a malformed post reference in `x_post_get`'s `ids`, and a malformed
  `list_id` are now rejected at input validation, before the budget check, instead of
  after it. The refusal is still a `validation` error and still sends nothing; its
  message keeps naming the offending field.

- `x_dm_send` no longer charges the session budget for a DM it refuses locally. Passing
  both `conversation_id` and `participant` (or neither), a malformed `conversation_id`,
  and a `participant` of `"me"` are now rejected at input validation, before the budget
  check, instead of after it. The refusal is still a `validation` error and still sends
  nothing; its message still names the offending field.

- `x_post_create` no longer charges the session budget for a post it refuses locally.
  Whitespace-only text, a poll combined with `media_ids`, and a malformed `reply_to_id`
  or `quote_id` are now rejected at input validation, before the budget check, instead
  of after it. The refusal is still a `validation` error and still sends nothing; its
  message now names the offending field.

- Fixed two follow-ups to warnings introduced earlier in this release. A too-wide
  POSIX token file no longer prints its `chmod 600` startup warning twice (once from
  the startup check, once from the store's first load); on Windows, where mode bits
  are not checked, startup now prints a single warning that securing the token file's
  ACL is the operator's responsibility, matching what `doctor` already reported
  (AUTH-12). Separately, `X_MCP_ALLOW_PROXY` is now listed in `server.json`'s
  environment variables, and the proxy startup warning is now suppressed — with
  `doctor` noting it instead — when `NO_PROXY`/`no_proxy` already exempts both
  `api.x.com` and `upload.x.com` from the proxy (AUTH-14).

- `authorize` no longer tries to launch a browser over an SSH session on macOS. Previously
  only the `xdg-open` (Linux/other) path skipped the browser under SSH; on darwin `open`
  was always spawned, which would open a browser on the *remote* Mac's own screen — a
  session the SSH user cannot reach — and the loopback redirect it produced could never
  reach the local listener either. An SSH session on macOS now gets the same immediate
  "open the URL manually, or re-run with `--manual`" fallback that an SSH session on Linux
  already got. A local (non-SSH) macOS session, and Windows over SSH, are unaffected.

- `x_post_get`, `x_user_get` and `x_list_get` now carry the untrusted-content note in
  `summary` (REND-6) whenever a result actually returned third-party text — matching
  every other tool that renders posts, users, DMs, or lists. Previously these three
  were the only readers that returned third-party text without the warning.

- Non-fatal stderr notices (startup permission warnings, the O_NOFOLLOW degradation
  notice, the keychain single-process-lock notice) are now single-line JSON,
  `{"ts", "level", "msg"}`, instead of a plain-text `x-mcp-ai: warning: <text>` line.
  The fatal-startup line (`x-mcp-ai: fatal: <reason>`) is unchanged.

- `x_search_recent`, `x_search_archive`, `x_post_counts_recent` and
  `x_post_counts_archive` now handle `start_time`/`end_time` the way the timeline tools
  do. An `end_time` inside the last 10 seconds, which X rejects with a 400, is moved to
  10 seconds in the past and the result's `note` says so. A value that is not a
  recognizable timestamp is refused with a `validation` error before anything is sent,
  and other forms (such as a `+02:00` offset) are sent as ISO 8601 UTC. Count buckets
  always report their `start`/`end` in ISO 8601 UTC.

- Paginated reads (search, timelines, followers/following, user search, owned lists,
  list members and timelines, bookmarks, DMs) now report the per-item `errors[]` X
  returns alongside an HTTP 200 as a `missing[]` list of `{id, reason}`, the same shape
  batch lookups already use. A page that came back with only errors no longer reads "No
  results matched this query."; its note says X reported the requested resource as
  unavailable and points at `missing[]`. X's own error prose is still never echoed.

- If Node's own env proxying is switched on (`NODE_USE_ENV_PROXY=1`, or `--use-env-proxy`
  in `NODE_OPTIONS`) and `HTTPS_PROXY`/`HTTP_PROXY` is set, the server now prints a
  one-line startup warning that API requests, including their `Authorization` header, go
  through that proxy; `doctor` reports the same. It still starts. Set
  `X_MCP_ALLOW_PROXY=1` to mark the proxy as trusted and silence the warning.

- A token file readable by group or other now triggers a one-line `chmod 600` warning
  on stderr as soon as the server starts, not only on its first X call. On Windows the
  warning and `doctor` now say that securing the file is your responsibility and print
  the `icacls "<tokenFile>"` command to inspect it.

- A startup failure is now always a single `x-mcp-ai: fatal:` line on stderr, even when
  the reason contains line breaks (a profiles-file path with a newline, or a multi-line
  module-load error from the `npx` launcher). Hosts that read the first stderr line now
  get the whole reason.

- `authorize` now opens the authorization URL in your default browser (`open` on macOS,
  `xdg-open` on Linux, `rundll32` on Windows). When no browser can be launched — no opener
  installed, no graphical session, or an SSH session — it says so right away and points
  at the printed URL and `--manual`, instead of silently waiting out the 5-minute
  callback timeout.

- When `X_MCP_CREDIT_BUDGET_MODE=hard` refuses an `x_post_create` whose text contains a
  URL, the refusal now says the post is priced at $0.20 instead of the $0.015 base. URL
  detection also covers internationalized and punycode domains (for example `xn--p1ai`)
  and a domain glued to a word by `_`, so those posts are no longer under-quoted.

- In a batch lookup's `missing[]`, a suspended account is now reported as `suspended`
  rather than `not-found`, and a "Not Authorized" item as `protected` rather than
  `unavailable`. X sends a suspended user with a generic not-found type, and only the
  error detail names the suspension. The detail is read to classify the item but is still
  never echoed.

- `x_list_get` on a list X cannot return (missing, or private to someone else) now fails
  with a `not-found` error naming the reason. X answers such a lookup with a 200 that
  carries only `errors[]`, and the tool used to render that as an empty list.

- A call refused locally because the rate-limit window is known to be exhausted no longer
  counts against `X_MCP_CREDIT_BUDGET`. Nothing is sent to X for such a call, but it was
  charged, so retries inside an exhausted window could use up a `hard`-mode budget.

- A paginated `raw: true` read called without `max_results` now sends `max_results=10`
  instead of none. X's own default is 100 on the follower/following, liker, bookmark and
  list endpoints, so the raw payload could exceed its documented 25-item cap (REND-10).

- Hitting X's monthly usage cap now returns a `billing` error that says the cap will not
  lift until the monthly period renews, instead of a `rate-limit` error that suggested
  waiting a few minutes and retrying.

- When X issues or refreshes a token without saying how long it lives, the server no
  longer breaks. Previously the refreshed token was saved in a form the next start
  rejected as a corrupt token file, forcing a fresh `authorize`; `authorize` itself
  silently assumed a 2-hour lifetime. The lifetime is now recorded as unknown: the token
  is refreshed on the first 401 after it expires instead of ahead of time.
- A write that fails with a 5xx or a network error — sending a DM, liking, following,
  managing a list, and so on, not only post tools — now returns a non-retryable error
  that says X may have applied the write anyway and that the effect should be verified
  before re-issuing it. Previously these errors were marked retryable, inviting a blind
  retry that could duplicate the write.
- A `page_token` that X rejects as stale or invalid now returns a `validation` error
  ("pagination token invalid or expired — restart from the first page") instead of an
  opaque `api` error, so the agent knows to drop the cursor and page again from the start.
- A read that hits a rate limit whose window renews within 5 seconds now waits for the
  reset and retries once instead of failing: the 429 is absorbed and the call returns
  normally, a few seconds later. A reset further away still returns the `rate-limit`
  error immediately, and writes are never retried on any status.

- Rate-limit tracking now learns from every response, not only from failures: a successful
  call whose headers report an exhausted window trains the table, so the next call in that
  bucket is refused locally before the platform answers 429, and `x_rate_limit_status`
  shows a bucket after its first successful call instead of after its first failure.
- `cost_usd` now reflects how many resources a call returned. X bills reads per resource and
  writes per request, but every read was previously charged a single unit price — a search
  returning 100 posts reported $0.005 instead of $0.50. Multi-resource reads are now priced
  `unit price × resources returned`, an empty page costs nothing, and single-resource
  lookups and writes are unchanged. Expect the session total to be substantially higher
  than before for the same workload; it is closer to the real invoice, and a
  `X_MCP_CREDIT_BUDGET` tuned against the old numbers will now be reached much sooner.

### Fixed

- X's renamed response fields are read next to the older ones: `repost_count`, `post_count`,
  `total_post_count`, `referenced_posts`, `note_post` and `includes.posts`. X's OpenAPI
  document 2.175 declares only these names, so counts, long-form text and reply/quote links
  keep working when X switches. Tool output keeps its field names.
- `x_usage_get` failed when X sent the daily usage as the documented `{project_id, usage[]}`
  object. Both that and a bare array are read.
- A reached X spending cap (`spend-cap-reached`) is reported as a billing error that points at
  the Developer Console, not as a rate limit to wait out.
- A token refresh that X rate-limits or refuses for a temporary reason no longer counts as a
  rejected grant, and a new `authorize` run clears a session that had failed closed.
- Two processes can no longer both reclaim the same stale token-file lock.
- A refresh that starts before the token expires and fails for a temporary reason no longer
  fails the call: the current token is used until it expires.
- A new grant from `authorize` or the in-session sign-in can no longer be overwritten by a
  refresh of the old one that is still running, and a slow re-read of the token file cannot
  undo a newer state.
- A container that restarts with the same PID reclaims the lock file of its previous run.
- A paged read whose first attempt got no answer keeps its reservation when the retry fails.
- `x_lists_owned` for another user is priced at the list rate, not at the Owned Reads rate.
- Every paged read sends its page size explicitly and reserves its full cost before the call,
  so one call cannot pass a hard cap.
- `X_MCP_BUDGET_MODE=hard` without any cap warns at startup that nothing is limited.
- The spend ledger and the write counter notice a file that was emptied in place and grew
  back, and an invalid UTF-8 byte no longer makes them skip lines.
- The launcher refuses Node 20 and 21 with a clear message, matching the `engines` floor.

### Security

- `authorize` ignores a callback without this run's `state`. Before, any web page or local
  process could end a sign-in with a forged callback.
- Every invisible code point, tag characters included, is stripped from text that comes
  from X.
- The confirmation prompt names every argument it does not show in full, and writes out
  variation selectors, fillers and other characters that draw as nothing.
- `x_media_upload` tests again, on the opened file, that it lies inside `X_MCP_MEDIA_DIR`, so
  a directory swapped for a symlink in between is refused.
- Release bundles are built without a write token, and are published with a SHA-256 checksum
  and a build attestation.

### Internal

- The full gate also runs weekly in CI. The live harness has offline tests and declares what
  each run spends. Success fixtures are checked against X's OpenAPI document
  (`test/fixtures-schema.test.ts`).

- The context gate (`scripts/context-gate.mjs`) now checks three things. The 80,000 B
  wire cap on `tools/list` is unchanged. A new model-visible sub-measure covers per tool
  `name`, `description`, `inputSchema` and `annotations.title`, worst case across all
  policy configurations; it is gated at 44,000 B with its own baseline (39,802 B today).
  A new tool-count guard requires every configuration to list exactly the recorded
  baseline (49 tools). A listed count above a recorded client tool limit prints a warning
  and never fails: VS Code / Copilot 128 (documented) and Cursor 40 (historic community
  figure, unconfirmed). `--quiet` prints all three totals. The judging logic lives in
  `scripts/lib/context-budget.mjs` and is unit-tested. Review 13 §6 Q3 (e1 + e3) is
  answered. `tools/list` +0 B.

### Platform changes absorbed

- (2026-12-22) Platform fact-check against OpenAPI 2.175 and the X API changelog. Credit
  exhaustion is now documented as `402` with problem type `credits-depleted`; scope,
  credential-type and usage-cap problems carry structured fields; every v2 response has an
  `x-request-id`; `GET /2/users/search` caps `query` at 50 characters (see Changed).

- (2026-11-15) Platform fact-check pre-run
  ([docs/reviews/12](docs/reviews/12-platform-fact-check-2026-11-15.md)). X's typed DM
  refusals (2026-10-26) are mapped (see Changed). Three endpoints accept only one
  credential type: full-archive counts and usage take only an app-only bearer, and user
  search takes only a user-context token (see Changed). New credit incentives (2026-10-02:
  $20 after the first card and purchase, the first auto-recharge matched up to $50) change
  what an operator pays, not any per-call rate. The per-user Livestream routes deprecated on
  2026-11-05 are not used by any tool. All pay-per-use rates, the 3,000,000 monthly post-read
  cap, the media limits and every endpoint the tools call (OpenAPI 2.174) are unchanged
  since 2026-10-01.

- (2026-10-01) Release-week platform fact-check pre-run
  ([docs/reviews/11](docs/reviews/11-platform-fact-check-2026-10-01.md)). X restored
  the `min_likes:`/`min_replies:`/`min_reposts:` search operators on 2026-05-04 (see
  Changed). Since 2026-09-01 X accepts Post videos up to 8 GB / 20 min (16 GB / 125 min
  with X Premium); `x_media_upload` keeps its 512 MiB local video cap for now. Encrypted
  DMs (XChat) use a separate Chat API; the DM tools reach only the legacy, unencrypted
  DM endpoints, which are unchanged. All pay-per-use rates and the 3,000,000 monthly
  post-read cap verified on 2026-09-28 are unchanged.

- (2026-09-28) X's pricing page now prices engagement, social-graph, list-management,
  bookmark, delete and media-metadata writes individually (User Interaction: Create
  $0.015, Interaction: Delete $0.010, Content: Manage $0.005, List: Manage $0.005,
  Bookmark $0.005, Media Metadata $0.005, Counts: All $0.010), closing the gap noted
  under 0.8.0. The monthly post-read cap rose from 2,000,000 to 3,000,000.

## [0.8.0] - 2026-08-25

First published release on npm as `x-mcp-ai`.

### Added

- Infrastructure layer for the MCP server: configuration contract (20 `X_MCP_*` environment
  variables with defaults and validation, including a named-profiles file), two-axis policy engine (12 `operation:domain` cells,
  five presets, deny > allow > preset), session credit budget (`warn`/`hard`), the
  registry-as-data tool contract (`ToolDef`), the host-scoped HTTP client with rate-limit
  tracking, the error taxonomy, and the render/resolve/paginate helpers.
- Packaging and presentation layer: `README`, `SECURITY`, `CONTRIBUTING`, this changelog,
  the MCP Registry manifest (`server.json`), and repository metadata in `package.json`
  (`mcpName`, `repository`, `homepage`, `bugs`, `keywords`, `trademark`).
- Continuous integration (build/lint/format/test on Node 22 and 24), CodeQL scanning, and
  Dependabot for npm and GitHub Actions.
- OAuth 2.0 user-context authentication: PKCE `authorize` flow (CSRF `state`, one-shot
  loopback listener, `--manual` headless mode), single-flight token refresh with
  persist-before-use, an atomic `0600` file token store with fail-closed locking, and a
  `doctor` diagnostics subcommand.
- OS-keychain token storage (`X_MCP_TOKEN_KEYCHAIN=1`) as an alternative backend to the
  token file, on macOS (`security`) and Linux (`secret-tool`). The secret always travels
  on the child process's stdin, never in argv, and never appears in an error, cause, or
  warning. It fails closed — an unsupported platform or a missing secret tool is a typed
  error at startup, with no in-memory fallback — and the two backends are mutually
  exclusive by construction. One selector answers "which backend does this configuration
  call for?" for both `serve` and `authorize`, so an operator cannot authorize into one
  store and serve from the other. Documented limitation: the keychain backend has no
  cross-process refresh lock (single-flight holds within a process, and it warns once);
  operators running several processes against one account should use `X_MCP_TOKEN_FILE`.
- Eight write/timeline tools — `x_post_create`, `x_post_delete`, `x_like_set`,
  `x_repost_set`, `x_bookmark_set`, `x_timeline_home`, `x_timeline_mentions`,
  `x_timeline_user` — joining the six Phase-1 read tools (14 registered in total).
- Final policy presets (`read-only` / `engage` / `publish` / `manage` / `full`) with a
  strict escalation chain; DM cells are excluded from every preset and require an
  explicit allow.
- Twenty-five Phase-3 tools across six packages (39 registered in total): social graph
  (`x_follow_set`, `x_mute_set`, `x_block_set`, `x_followers_list`, `x_following_list`,
  `x_user_search`), lists (ten merged tools incl. standalone `x_list_delete`), media
  (`x_media_upload` chunked INIT→APPEND→FINALIZE with optional alt text,
  `x_media_status`), DMs (three event lookups + `x_dm_send`, reachable only via an
  explicit `write:dm`/`read:dm` allow), and full-archive search/counts
  (`x_search_archive`, `x_post_counts_archive`, budget-guarded), and usage reporting
  (`x_usage_get`).
- `x_usage_get` reports the current billing cycle's post-READ COUNTS against the monthly
  project cap — with an optional per-day and per-app breakdown — alongside this process's
  local credit-spend estimate. The two halves are deliberately never reconciled: X
  publishes no spend API, so the platform figures are counts and never money, and the
  local estimate is never seeded or corrected from them (COST-2). The tool reads the
  budget and cannot change it (COST-1).
- Structured tool output: every tool advertises a JSON-Schema `outputSchema` in
  `tools/list` and returns `structuredContent` alongside the text block, both built from
  the same render object. The composition root refuses to start if a registered tool has
  no published schema.
- Availability class-gating at registration time (`X_MCP_AVAILABILITY`): tools declaring
  a specially-provisioned class (`pilot`/`premium-user`/`enterprise`) are excluded from
  registration unless the operator opts in; the pay-per-use base classes always register.
- Generated tool reference (`docs/reference/tools.md`) built from the registry, plus a
  drift gate (`npm run docs:check`) that fails when the checked-in reference no longer
  matches the code. Regenerate with `npm run docs:gen`.
- Context-budget gate: the bytes a client spends on `tools/list` (schemas, descriptions,
  annotations) are measured and capped at 80 kB — currently 78.4 kB — so a new tool
  cannot silently crowd out the model's working context.
- `x_bookmarks_list` — reads the authenticated user's own bookmarks as a compact page.
  Completes the pair against `x_bookmark_set`, which could add a bookmark with no way to
  read one back. Resolves `me` before the read, so a failure to identify the account is
  reported as "the bookmarks endpoint cannot be addressed; nothing was read" rather than
  as an empty page.
- `x_post_hide_reply` — hides or unhides a reply in a conversation the authenticated user
  started, opening the previously empty `write:moderation` policy cell. The action is
  absolute (`hide` / `unhide` set a state rather than toggling one), so re-issuing it
  after an ambiguous network failure is safe; the 403 for "you are not the conversation
  author" is decorated to say exactly that instead of surfacing a bare platform refusal.
- Manifest lockstep guard: `server.json` is checked against the configuration contract,
  so an environment variable cannot be added to the code without being advertised (or
  deliberately excluded).
- CI job `gates` running the three checks above.

### Changed

- `npm run check` now also runs `npm run gates` (docs drift, context budget, manifest
  lockstep) in addition to verify, coverage, and the production-dependency audit.

### Fixed

- Truncated responses on stdin EOF: the server now flushes buffered stdout before exit,
  bounded by a 1 s timeout, instead of racing process teardown. A large final response is
  delivered whole rather than cut mid-frame.

### Security

- Credential egress is now governed by a hardcoded allowlist (`*.x.com`, HTTPS only) that
  is independent of `X_MCP_BASE_URL`. Previously the auth-attachment predicate scoped the
  credential to the *configured* origin, which an operator-supplied base URL controls —
  so `X_MCP_BASE_URL=https://…` together with `X_MCP_ALLOW_INSECURE_BASE_URL=1` would
  have sent the bearer token, the refresh token, and the `authorize` code plus PKCE
  verifier to that host. Two independent layers now enforce the split: the request-time
  header decision withholds the credential from any non-allowlisted host (such a session
  still runs, unauthenticated), and startup refuses an OAuth 2.0 session whose token
  endpoint would fall outside the list, because there is no unauthenticated mode to
  degrade to. `X_MCP_ALLOW_INSECURE_BASE_URL` relaxes where requests go, never where
  credentials go. See `docs/04-security.md` T10 §4.4.
- Policy denials no longer name the environment variable that would unlock the blocked
  cell — for *any* cell, not just the sensitive ones. The message still names the cell (and
  still carries it in `data.cell`), so it stays actionable; the syntax now lives only in
  `docs/10-operator-guide.md` §6.3, where a human reads it. The previous split leaked the
  half an attacker was missing: `x_auth_status` already returns the full policy matrix, so a
  prompt-injected planner could read the blocked cell's name there, trigger any
  low-sensitivity denial to learn the variable and its exact syntax, and relay a complete
  escalation recipe. Withholding only works if it is total.
- Third-party platform text is sanitized on **every** path into the model's context, not
  just the error path. `x_usage_get`'s degraded-200 branch quoted `errors[].title`/`.detail`
  into its report note verbatim on the theory that X's own text is trusted; it now goes
  through the same C0/C1, bidi and invisible-code-point strip and the same length cap as
  every other untrusted string. Origin is not a property of the bytes.
- The keychain helper is spawned with an explicit environment allowlist, so no `X_MCP_*`
  variable — and no loader-injection variable (`DYLD_INSERT_LIBRARIES`, `LD_PRELOAD`,
  `NODE_OPTIONS`) — is inherited by the child. A variable added in future is excluded by
  default rather than by someone remembering to exclude it.
- Dependency advisories: a lockfile-only `npm audit fix` closes two **high** advisories in
  the MCP SDK's transitive tree (`fast-uri` host confusion, `ip-address` SSRF /
  trust-boundary bypass) plus `js-yaml`, `hono` and `undici`. Declared runtime dependencies
  are unchanged (`@modelcontextprotocol/sdk` `^1.12.0` + `zod` `^3.23.8`); the installed SDK
  moves 1.29.0 → 1.30.0. Neither high advisory is reachable from this server — both sit
  under the SDK's HTTP/SSE transport and JSON-Schema validator, and this server is
  stdio-only — but the audit gate does not grade reachability on purpose.

### Decided

- OAuth 1.0a request signing is dropped (go/no-go resolved NO-GO 2026-07-31); v1 media
  upload uses the OAuth 2.0 `/2/media/upload` path instead. See
  `docs/decisions/0001-oauth1-go-no-go.md`.
- The eleven catalogued-but-unregistered tools are resolved 2026-08-09: `x_bookmarks_list`
  and `x_post_hide_reply` ship, the other nine are cut from the v1 catalogue. Four were
  audience reads that `x_search_recent` already answers with `conversation_id:` /
  `quotes_of:`; two listed blocks/mutes, which an agent never needs because the
  corresponding writes are absolute; three were Spaces (live audio) and WOEID trends,
  both out of shape for this server. This also closes WP-3.5's spaces/trends go/no-go as
  NO-GO. See `docs/decisions/0002-remaining-catalogued-tools.md`.

### Platform changes absorbed

- X retired the Free/Basic/Pro subscription tiers for new developers (2026-02-06);
  pay-per-use credit pricing is the only model available to the target audience. Cost
  handling is a per-call dollar estimate against a session credit budget, not a monthly
  read count (rates verified 2026-07-22).
- Post creation is priced per request: $0.015 base, raised to $0.20 (13×) when the text
  contains a URL (platform change effective 2026-04-16). `x_post_create` resolves its
  cost dynamically and warns distinctly on URL-bearing text.
- Engagement writes (like/repost/bookmark, deletes, hide-reply) are not separately
  priced on the platform's pricing page as of 2026-07-22; the `w:action` cost class is
  carried at $0 locally until a Phase-1 live capture confirms the real price.
- Rate limits are enforced per endpoint per 15-minute window, separately for user and
  app context; `POST /2/tweets` additionally carries a per-user window and a 24-hour
  app-level cap surfaced via `x-app-limit-24hour-*` headers, which the rate-limit
  tracker parses alongside the standard headers.
- The duplicate-content 403 on `POST /2/tweets` is mapped to a typed error and doubles
  as the safe-probe signal after an ambiguous create failure; `DELETE /2/tweets/:id` on
  an already-deleted post is reported as idempotent success (`already_deleted`) rather
  than an error.
- Timeline endpoints reject an `end_time` inside roughly the last 10 seconds with a
  400; the timeline tools clamp `end_time` to now−10 s and surface the adjustment as a
  page note.

### Notes

- Pre-1.0. The user-facing tool surface is **41 tools across 12 packages**; the catalogue
  in `docs/03-tool-catalog.md` and the registry are the same set, and a CI gate fails if
  they diverge. The original 50-row design catalogue was cut to 41 on 2026-08-09: nine rows
  were dropped rather than shipped, because the measured `tools/list` payload leaves 1,555 B
  of an 80,000 B budget and the nine cost roughly 17 kB between them. Each cut is recorded
  with its rationale under "Deliberate omissions" in the catalogue and in
  `docs/decisions/0002-remaining-catalogued-tools.md`. The public API is unstable until
  `1.0.0` — pin an exact version.
