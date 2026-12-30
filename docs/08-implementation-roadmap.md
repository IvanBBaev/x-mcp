# 08 — Implementation roadmap

**This document supersedes [06-roadmap.md](06-roadmap.md).** It rebuilds the phased
plan around the outcomes of the six senior reviews
([reviews/README.md](reviews/README.md)): the two BLOCKERs, the consensus
corrections, and the corner-case catalog ([07-corner-cases.md](07-corner-cases.md)),
which is the normative test-scope companion to this plan.

Work packages are labeled `WP-<phase>.<n>` with sizes **S** (≤ half a day),
**M** (1–2 days), **L** (3+ days). Dependencies are stated explicitly; anything not
listed as a dependency can proceed in parallel.

**Execution companion:** [09-parallel-execution-plan.md](09-parallel-execution-plan.md)
decomposes every WP below into small, independently assignable tasks (`T-xxx`)
with exclusive file ownership, frozen shared contracts, and a wave schedule for
parallel multi-agent development. This document stays authoritative for scope and
phase sequencing; 09 is authoritative for who builds what concurrently.

---

## Standing rules (all phases)

1. **Corner-case traceability.** Every `P<n>`-tagged case in
   [07-corner-cases.md](07-corner-cases.md) must have a referencing test (by ID, in
   a test-name or comment) before its phase's exit gate passes. A case consciously
   dropped is edited out of 07 with a dated note — never silently skipped.
2. **Platform re-fact-check at every phase boundary** *(X-platform rec 8)*.
   Re-check pricing, endpoints, and limits against `https://docs.x.com/x-api/llms.txt`
   and the changelog; fold differences into the corpus before the next phase starts.
   The X API changed its entire business model between our design and its review —
   assume it will drift again.
3. **No code before Phase 0R exits.** The corpus is the contract; writing code
   against un-ratified docs re-creates the drift the reviews just caught.
4. **Public API discipline from the first tag** *(DevOps F3)*: tool names, input
   schemas, rendered shapes, error codes, env vars, preset meanings, CLI
   subcommands/exit codes, and the token-file format are the public API. 0.x during
   Phases 1–2, `1.0.0` at Phase 3 exit; contract-fixture tests enforce
   additive-only changes.

---

## Phase 0R — Corpus revision & ratification *(now; docs only)*

Closes the open item from the review synthesis: fold every BLOCKER/MAJOR back into
docs/01–06. Exit requires an explicit disposition (doc change or dated won't-fix)
for **every** finding in the six reviews.

| WP | Size | Work | Sources |
|---|---|---|---|
| WP-0.1 | M | **Pricing rewrite (BLOCKER 1).** Rewrite docs/01 §3 around pay-per-use credits; legacy-tier appendix. Catalog: replace *Tier* column with *availability* (`app+user` / `user-only` / `pilot` / `premium-user` / `enterprise`) + *cost class*. Error taxonomy: `tier` → availability semantics; add `billing` and `budget` classes. Budget → session **credit** budget (`X_MCP_CREDIT_BUDGET` USD + `X_MCP_BUDGET_MODE=warn\|hard`), covering reads **and** writes; static per-endpoint cost table as an appendix. | X-F1/F4, ARCH-F3/F4 |
| WP-0.2 | M | **OAuth2 refresh state-machine spec (BLOCKER 2).** New design section in docs/02: single-flight, reload-under-lock/adopt-on-disk-pair, reload-on-401, persist-before-use, stale-lock protocol (PID+timestamp, HTTP timeout < staleness threshold, fail-closed). States + transitions + the two canonical tests named. Code lands in Phase 2; the *design* is a Phase 0R deliverable. | ARCH-F1, SEC-F1 |
| WP-0.3 | M | **Catalog rework.** Adopt the Agent-DX merge/cut plan verbatim (nine `*_set` merges, unified `user_get`/`post_get` batch lookups, renames, destructive ops never behind enums, `alt_text` folded into `media_upload`) → 50 rows / 50 unconditional / ~28 typical. Adopt the `x_` name prefix and "X (Twitter): …" description openers. Add *phase* and *availability* columns. Redesign the dm package around the three DM-event lookups + 30-day retention. Split `media_upload`/`media_status`. | DX-F1/F2/F5/F14, X-F2/F6, ARCH-F7/F13 |
| WP-0.4 | S | **Policy corrections.** `block_*` → `destructive:social-graph`; `list_delete` → `destructive:content`; `read:dm` out of the `read-only` preset; add `manage` preset (publish + destructive:content); DM decomposed from `full`; explicit override-precedence rule (allow can enable `write:dm`; deny always wins). Ratify the denied-tool resolution: registered + "(disabled by policy)" annotation + no unlock hint for sensitive cells + `X_MCP_HIDE_DENIED=1`. | SEC-F2/F5/F9/F10/F14, QA-F4, DX-F6 |
| WP-0.5 | S | **Config canonicalization.** One env-var table (add `X_MCP_LOG_LEVEL`, `X_MCP_BASE_URL`, `X_MCP_MEDIA_DIR`, `X_MCP_TOKEN_KEYCHAIN`, budget vars); profiles-file+direct-creds conflict rule; token-path defaults incl. Windows; `~` expansion; config dir fixed as `x-mcp`; one dependency statement (SDK + zod; decide dotenv vs Node `--env-file`). | ARCH-F9/F10, OPS-F5/F6 |
| WP-0.6 | M | **Security fold-in.** T10–T17 into docs/04; authorize-flow spec (CSRF `state`, loopback one-shot listener); Authorization host-scoping; media default-deny + realpath/`O_NOFOLLOW`/same-fd; untrusted-content hardening (all third-party text, zero-width/bidi stripping, length caps, honest "does not prevent injection" note); redaction list expansion; kill-chain scenarios as appendix. | SEC-F3/F4/F6/F7/F8/F11 |
| WP-0.7 | S | **Testing doc update.** Injection seams (Clock/Sleep/Random/TokenStore/dispatcher/parseConfig/registry-as-data); MCP-protocol layer (InMemoryTransport + spawn smoke); per-file coverage + coverage-guard port; fixture provenance + monthly refresh; live-suite spend rules under pay-per-use. | QA-F1/F3/F5/F8/F9 |
| WP-0.8 | S | **Release/versioning policy into docs/05 + README.** Public-API definition, 0.x plan, CHANGELOG with "Platform changes absorbed" section, tag-gated publish with provenance, `server.json` lockstep guard, bin subcommand dispatcher (`server` default / `authorize` / `doctor`), "Where are the logs?" table, README pins exact versions during 0.x. Plus: token-file `version` migration rule (file newer than the server understands → refuse with an upgrade instruction, never guess) and the post-1.0 tool **deprecation flow** (deprecation note in the description for ≥ 1 minor, removal only at the next major). | OPS-F2/F3/F4/F8/F9 |
| WP-0.9 | S | **Reserve the npm name — do not wait for Phase 1.** Create the GitHub repo, `git init` (harness files into `.git/info/exclude` first), add the MIT `LICENSE` file (README promises it; npm needs it), minimal CI, publish `x-mcp-ai@0.0.1` placeholder (README-only, "design phase — do not use") **from CI with `--provenance`**. Name verified available 2026-07-21; availability is perishable. **Closed 2026-08-25 by outcome, not execution** — the `0.0.1` placeholder was never published; the name was claimed by the real `v0.8.0` release from `publish.yml` with provenance. | OPS-F13 |
| WP-0.10 | S | **Availability-detection spec.** Pay-per-use killed 403-based tier inference (old docs/01 §3), but WP-3.5 still needs to know what the account can reach. Define the mechanism: explicit `X_MCP_AVAILABILITY` env (conservative default), surfaced in `auth_status`, consumed by the registry to gate `pilot`/`premium-user`/`enterprise` registration (archive & `user_search` are `app+user`, budget-guarded — not gated); `doctor` may probe one gated endpoint on request. Include a fact-check: does `GET /2/usage/tweets` (or a credits/usage endpoint) still exist under pay-per-use → feeds WP-3.11. | X-F1 follow-up |

**Exit gate 0R:** every review finding dispositioned; docs/01–06 internally
consistent (env table, tool count, dep list, budget model all match); npm name
owned; [07](07-corner-cases.md) + this document referenced from README.

---

## Phase 1 — Skeleton + read-only core *(0.1.0)*

Goal unchanged from the old roadmap — a healthy stdio server exposing the app-only
read subset — but re-sequenced so the **registry and error taxonomy exist before any
endpoint**, and every Phase-1 testability seam is in from day one.

| WP | Size | Work | Depends on |
|---|---|---|---|
| WP-1.1 | S | **Scaffold from the family.** Copy servicenow-mcp-ai's `ci.yml` (ubuntu 20/22/24 + macOS + **Windows leg** + launcher-node12 probe), `codeql.yml`, `dependabot.yml`, `.npmrc` (`engine-strict`), `.nvmrc`, `files`/`scripts` blocks, coverage-guard, eslint flat + prettier, bin CJS wrapper with Node guard. `npm audit --omit=dev --audit-level=high` per push. | 0R |
| WP-1.2 | M | **Pure core.** `parseConfig(env, profilesJson?)` (CFG-1…8); Clock/Sleep/Random ports; session credit budget with atomic check-and-reserve (COST-1/2/3/5, CONC-2); policy resolution as pure data (POL-2/3/6). No I/O anywhere in `core/`. | 1.1 |
| WP-1.3 | M | **ToolDef registry + pipeline choke point.** Registry as data (`name, title, description, package, class, availability, scopes, endpointClass, annotations, input, handler`); one wrapper applying validation → policy → budget → rate-limit preflight; MCP annotations + denied-tool description annotations generated from it (POL-1/5/7, MCP-4). *Nothing registers a tool except through this.* | 1.2 |
| WP-1.4 | M | **`api/http`.** undici with injectable dispatcher; host-scoped Authorization + no-redirect-follow + proxy-env ignore (AUTH-14, CFG-7); per-request `X_MCP_TIMEOUT_MS`; GET-retry-once/writes-never (NET-3); non-JSON body tolerance (NET-1/2); rate-limit tracker (RATE-1…7, CONC-3). | 1.2 |
| WP-1.5 | M | **Error taxonomy + fixture corpus.** All classes incl. `forbidden`, `billing`, `budget`; `retryable` + `fix` + per-class remediation texts (DX-F13); partial-failure `missing[]` contract (REND-2); fixtures: 401, every 403 variant, 429, 200-with-`errors[]`, HTML 502 — each with provenance headers (DRIFT-2/4, REND-7 sentinel). | 1.3, 1.4 |
| WP-1.6 | L | **The nine read tools** in final merged shapes: `x_auth_status` (app-only degraded shape, AUTH-15), `x_rate_limit_status`, `x_post_get` (batch, ids/URLs), `x_user_get` (batch, ids/handles, `"me"` stub), `x_search_recent`, `x_post_counts_recent`. Identifier resolution + cache (REND-8); compact renders with `url`/`note_tweet`/`truncated`/`author`/`result_count`/zero-results note (REND-1…5, 9, 10); pagination contract (PAGE-1…5); untrusted-content pipeline (REND-6). | 1.5 |
| WP-1.7 | M | **MCP layer + process hygiene.** Server `instructions` (MCP-5); InMemoryTransport integration suite (MCP-2); spawn smoke via bin CJS asserting stdout purity (MCP-1); stdin-EOF/SIGTERM exit (MCP-3); `x-mcp-ai: fatal:` startup contract (CFG-5); launcher probe green (MCP-6). | 1.6 |
| WP-1.8 | S | **Live capture task.** With a real (cheap) credit account: capture the actual out-of-credits error body → lock the `billing` fixture (COST-6); spot-verify 3–4 read fixtures; ≤ 20 reads total, cleanup in `finally`. | 1.6 |

**Exit gate 1:** all `P1` corner cases referenced by passing tests; coverage gate at
family thresholds; CI green on all four OS legs incl. Windows; spawn smoke +
InMemoryTransport suites green; `billing` fixture is real, not guessed; release
chain exercised end to end — satisfied 2026-08-25 by `v0.8.0`, the first publish
of the name, from the tag-gated pipeline with provenance (OPS-F2).

---

## Phase 2 — User context + writes *(0.2.0 → 0.x)*

The hardest code in the project lands here: the refresh state machine exactly as
specified in WP-0.2.

| WP | Size | Work | Depends on |
|---|---|---|---|
| WP-2.1 | L | **OAuth2 token manager.** Implements the WP-0.2 state machine: single-flight, cross-process lock, reload-under-lock, persist-before-use, stale-lock fail-closed, non-rotating tolerance, eager-refresh boundary (AUTH-1…12, CONC-1/4). TokenStore port with file backend; atomic tmp+rename incl. win32 semantics (PLAT-1/2). | Phase 1 |
| WP-2.2 | M | **`authorize` + `doctor` subcommands** in the bin dispatcher, compiled into `build/` so they ship (OPS-F4). Authorize per the security spec (AUTH-13) plus a `--manual` no-browser mode for headless machines (AUTH-16); doctor validates env/paths/perms, warns on synced-storage token paths (CFG-9), prints resolved auth+policy, optional one connectivity GET, exit 0/1 (OPS-F9). | 2.1 |
| WP-2.3 | L | **Write tools.** `x_post_create` (composite validation, weighted-length advisory, URL-cost warning, duplicate-403 semantics, timeout ambiguity + safe-probe text, thread-resume prose: POST-1…9, COST-4, NET-4); `x_post_delete` (idempotent-404); engagement `*_set` merges (like/repost/bookmark); `x_timeline_home`/`x_timeline_mentions`/`x_timeline_user` with time bounds + end_time clamp (REND-9). | 2.1 |
| WP-2.4 | S | **Policy becomes meaningful.** Presets `read-only`/`engage`/`publish`/`manage`/`full` live; denied-tool UX final (POL-4/7); `X_MCP_HIDE_DENIED`. | 2.3 |
| WP-2.5 | M | **Concurrency & crash test suite.** Two-process interleaved refresh via shared tmp token file (CONC-4); `kill -9` between refresh and persist → clean recovery on restart; fake-clock stale-lock matrix (AUTH-5/7). Rotation suite runs on the Windows CI leg. | 2.1 |

**Exit gate 2:** all `P2` corner cases referenced; e2e demo — authorize → post →
delete from a real MCP client; the two canonical refresh tests (one-refresh-for-N-401s,
waiter-adopts-disk-pair) plus kill-9 recovery green on all OS legs; changelog's
"Platform changes absorbed" section current after the boundary fact-check.

---

## Phase 3 — Full surface + 1.0.0

| WP | Size | Work | Depends on |
|---|---|---|---|
| WP-3.1 | M | Social graph + users: follow/mute/block `_set` (block = destructive), followers/following, `x_user_search` (`app+user`, registers by default, budget-guarded). | Phase 2 |
| WP-3.2 | M | Lists (post-merge: 10 tools incl. `x_list_timeline`, `x_list_members`), `x_list_delete` destructive. | Phase 2 |
| WP-3.3 | L | Media: chunked upload + `x_media_status`, full path-security battery, cancellation + **internal** upload progress (MEDIA-1…7). **Wording corrected 2026-08-07** — this row previously said "progress notifications", which overstated the surface. Cancellation is real and tested end-to-end; progress is a per-segment seam inside `src/tools/media.ts` that deliberately leaves the protocol notification to the composition root, and `src/mcp/` neither reads `progressToken` nor emits `notifications/progress`. Wiring that bridge is a Phase-4 candidate, not shipped behaviour. **Bridge shipped 2026-11-14 (queue Q01):** `src/mcp/progress.ts` binds a `tools/call` signal that carries `_meta.progressToken` and turns each per-segment event into `notifications/progress` (bytes / total), dropped before the response; calls without a token emit nothing. | Phase 2 |
| WP-3.4 | M | DMs as redesigned: three event lookups + `x_dm_send`, minimized renders, opt-in bodies, retention note (DM-1…4); gated per POL-3/4. | Phase 2 |
| WP-3.5 | S | Availability registration mechanism + spaces/trends go/no-go. **Reframe (T-010 fact-check 2026-07-22):** full-archive search/counts, `x_user_search`, and WOEID trends are `app+user`-reachable under pay-per-use, so they **register by default** once Phase 3 ships (guarded by the credit budget), **not** behind an availability gate; the genuinely gated classes are `premium-user` (personalized trends), `pilot` (Community Notes), `enterprise` (>2M/compliance) — none of which has a v1 tool. This WP therefore delivers the class-gating machinery (for future premium/pilot/enterprise tools) plus the spaces/trends registration go/no-go. **The go/no-go half closed 2026-08-09 with NO-GO** — the class-gating machinery shipped, and `x_space_get`, `x_spaces_search` and `x_trends_by_location` are now unregistered *by decision*: [decisions/0002](decisions/0002-remaining-catalogued-tools.md) cut all three from the catalogue (Spaces is audio this server cannot render; trends needs a WOEID table the agent does not have), settling all eleven catalogued-but-unregistered tools in one pass because the context budget made them one question and not eleven. | 3.1 |
| WP-3.6 | M | OAuth1 signer **only if a concrete blocked use-case has appeared** (roadmap Q3: default is *drop*; media/DM v2 coverage has removed most of the old need). If built: OA1-1…4 + property tests. **Resolved NO-GO 2026-07-31 (T-307)** — `docs/decisions/0001-oauth1-go-no-go.md`; signer not built. | Phase 2 |
| WP-3.7 | M | Operator polish: keychain backend (`X_MCP_TOKEN_KEYCHAIN`), profiles file (CFG-3/6), README operator checklist incl. bot-disclosure note (X-F13). | Phase 2 |
| WP-3.8 | M | **Modern MCP surface.** Tool `outputSchema` + `structuredContent` generated from the same render objects as the text content (REND-11) — output schemas join the public API; cancellation generalized to every in-flight HTTP call (MCP-7); parallel-call safety test (MCP-8). | Phase 2 |
| WP-3.9 | M | **Docs generation + drift gates.** User-facing tool reference generated from the registry; CI guard asserting registry ↔ docs/03 ↔ generated reference agreement (names, count, classes, availability) — same pattern as syncrona's docs-drift gate; CI **context-size guard**: serialized `tools/list` stays under a fixed byte budget so the standing context cost can never silently creep (DX-F1 made this a number worth defending). | 3.1–3.5, 3.8 |
| WP-3.10 | M | **Operator docs & repo hygiene.** README rewritten for users, not designers: per-client setup (Claude Desktop, Claude Code, VS Code, Cursor), troubleshooting, an explicit "this server spends real money" pricing section; privacy/data-handling statement (fetched content incl. DM bodies reaches the model host — SEC-F7); `SECURITY.md` vulnerability-disclosure policy; issue templates; client compatibility matrix verified against MCP Inspector + at least two real clients. | 3.9 |
| WP-3.11 | S | **Usage/credits tool go/no-go.** If WP-0.10's fact-check confirms a usage/credits endpoint under pay-per-use, ship `x_usage_get` (real platform spend beside the local session estimate — closes the loop on COST-1); otherwise drop it from the catalog with a dated note. | 0.10, Phase 2 |
| WP-3.12 | M | **Acceptance & hardening.** The three agent-DX walkthroughs (thread+image, mentions triage, most-engaged) scripted as e2e scenario tests over fixtures; scheduled fuzz job on tool inputs (QA-F15) + one informational mutation-testing run over `core/*` (QA-F14); **implementation re-audit against the threat model** — walk T1–T17 and kill-chains A–D against the real code, not the design; ≥ 1 week of dogfooding as a daily driver. | 3.1–3.10 |
| WP-3.13 | S | **1.0.0 release.** Full chain: tag → publish `--provenance` → `publish-mcp.yml` → MCP registry with `isSecret` env markers; `server.json` lockstep guard green; contract-fixture suite frozen as the semver baseline; the whole chain is already proven by `v0.8.0` — npm with provenance 2026-08-25, MCP Registry listing 2026-08-29 (`publish-mcp.yml` backfill) — so 1.0.0 re-runs it at the new tag and drops the README version pins (1.0 floats). | 3.1–3.12 |

**Exit gate 3:** all `P3` corner cases referenced; drift and context-size CI gates
green; compatibility matrix documented; scenario suite and threat-model re-audit
done; 1.0.0 on npm with provenance badge and the registry listing verified (both
pipelines are verified as of `v0.8.0` — provenance on 2026-08-25, registry listing
on 2026-08-29; what remains for the gate is re-running them at the 1.0.0 tag). The
"1.0 acceptance checklist" below is the gate's full definition.

> **Closed against this gate (2026-08-09).** The gate said nothing explicit about
> tool-surface completeness while the phase tables implied the full catalogue ships in P3 —
> and eleven catalogued P3 tools were unregistered. They could not all be added: the
> `tools/list` payload was 74,446 B of an 80,000 B budget and the eleven cost roughly
> 20,000 B. [decisions/0002](decisions/0002-remaining-catalogued-tools.md) settled it:
> **`x_bookmarks_list` and `x_post_hide_reply` ship; the other nine are cut from the
> catalogue**, each with a dated rationale in [03-tool-catalog.md](03-tool-catalog.md)
> ("Deliberate omissions"). "Full surface" therefore means **41 tools in 12 packages** —
> the catalogue and the registry are now the same set, which is exactly what the drift gate
> asserts, so the gate is self-enforcing rather than prose. The remaining budget is 1,555 B;
> a twelfth package is a Phase 4 question with a cap decision attached, not a P3 leftover.
>
> **Update (2026-09-26).** Phase 3's `x_thread_create` (a `posts`-package tool, landed
> 2026-09-24) moved the surface to **42 tools in 12 packages** — the package count is
> unaffected, it joins the existing `posts` package. The `tools/list` payload is now
> 79,987 B of the 80,000 B budget (13 B of headroom left); see
> [13-compatibility.md](13-compatibility.md) §4.5.1 for the re-probe. Tightening redundant
> tool and parameter descriptions (no parameter, constraint or behaviour change) then
> brought it down to **78,434 B** (1,566 B of headroom). Moving the parameter wording that
> recurs across tools into one terse source (`src/tools/params.ts`, 2026-11-13) brought it
> to **76,816 B** (3,184 B of headroom); `x_usage_get`'s per-tool `by_tool` spend map
> (2026-11-13) added 69 B, to **76,885 B**, `x_thread_create`'s resume `reply_to_id`
> 120 B more, to **77,005 B**, and `since_id` on the four search/timeline reads 464 B
> more, to **77,469 B** (2,531 B of headroom).
>
> Headroom analysis (2026-11-19, Q07): at **77,885 B** (2,115 B of headroom), where the bytes go
> and what frees room for the Phase 4 candidates —
> [reviews/13-context-budget-headroom-2026-11-19.md](reviews/13-context-budget-headroom-2026-11-19.md).
>
> Default-field trims (2026-11-20, Q08, 99d1a11, review 13 H1 + H2): dropping the inputSchema
> `$schema` and the spec-default `openWorldHint: true` freed 3,022 B, to **74,863 B** (5,137 B
> of headroom).
>
> meta trim (2026-11-20, Q09, 112f8d5, review 13 c1): no outputSchema declares the `meta`
> cost block any more. The data is unchanged and `meta` is documented once in docs/03 "Result
> shape". This freed 8,106 B, to **66,757 B** (13,243 B of headroom).
>
> Bookmark folders (2026-11-20, Q10, 0f4c1a4, OD-4 / review 13 §6 Q4): the three new tools
> add 3,160 B, to **69,917 B** (10,083 B of headroom).
>
> News (2026-11-20, Q11, fef5278, review 13 §6 Q4): the two news reads add 2,675 B, to
> **72,592 B** (7,408 B of headroom).
>
> Articles (2026-11-20, Q12, 70d3e08, review 13 §6 Q4): the two Article writes add 2,198 B,
> to **74,790 B** (5,210 B of headroom).
>
> Dry run (2026-11-25, Q14, 01af1b3): `dry_run` on the three send tools adds 1,614 B, to
> **76,404 B** (3,596 B of headroom).
>
> Spend ledger (2026-11-26, Q15, 1b175aa): the optional `spend_ledger` block in
> `x_usage_get`'s outputSchema adds 611 B, to **77,015 B** (2,985 B of headroom).
>
> Write audit log (2026-11-28, Q16, 6628435): no tool, parameter or schema change, +0 B
> (**77,015 B**).
>
> Write-rate guard (2026-11-29, Q19, a3f6e6b): no tool, parameter or schema change, +0 B
> (**77,015 B**).
>
> Human write confirmation (2026-11-29, Q18, 097cd4b): no tool, parameter or schema change,
> +0 B (**77,015 B**).
>
> CLI `revoke` and `spend` (2026-12-19, Q17, b0e59cf): CLI only, no tool, parameter or schema
> change, +0 B (**77,015 B**).
>
> `x_user_search` `query` capped at 50 characters (2026-12-22, OpenAPI 2.175 `maxLength`):
> +15 B (**77,030 B**); model-visible +15 B (**40,120 B** of 44,000 B).
>
> Thread-post media and `made_with_ai` (2026-12-23, Q20, 79d072b): no new tool, +429 B
> (**77,459 B**); model-visible +429 B (**40,549 B**).
>
> DM media, `x_dm_send` `media_id` and the `dm_*` upload categories (2026-12-23, Q21, d28ad04):
> no new tool, +253 B (**77,712 B**); model-visible +253 B (**40,802 B** of 44,000 B).
>
> stderr log layer (2026-12-23, Q22, d8930d4): no tool, parameter or schema change, +0 B
> (**77,712 B**).
>
> `paid_partnership` per thread post (2026-12-24, Q39): no new tool, +128 B (**77,840 B**);
> model-visible +128 B (**40,930 B** of 44,000 B).
>
> `summary` and the raw branch documented once (2026-12-25, Q43, review 13 c2 + c3): no tool or
> parameter change, −2,604 B (**75,236 B**); model-visible +0 B.
>
> Bulk and folder bookmarks (2026-12-26, Q46): no new tool, +480 B (**75,716 B**);
> model-visible +264 B (**41,194 B** of 44,000 B).
>
> Exclude flags on `x_timeline_home` (2026-12-26, Q47): no new tool, +123 B (**75,839 B**);
> model-visible +123 B (**41,317 B** of 44,000 B).
>
> `api_version` in `x_auth_status` (2026-12-26, Q50): no tool or parameter change, +32 B
> (**75,871 B**); model-visible +0 B.
>
> `include` on `x_post_get` (2026-12-26, Q48): no new tool, +358 B (**76,229 B**);
> model-visible +150 B (**41,467 B** of 44,000 B).
>
> `include` group `conversation` (2026-12-26, Q57): no new tool, +68 B (**76,297 B**);
> model-visible +68 B (**41,535 B** of 44,000 B).
>
> `include` on `x_user_get` (2026-12-26, Q59): no new tool, +300 B (**76,597 B**);
> model-visible +170 B (**41,705 B** of 44,000 B).

## Phase 4 — Exploratory *(post-1.0, demand-driven)*

Unordered candidates, each entering only with a real use-case: X Activity API
webhooks (replaces the old filtered-stream idea), News endpoints (**shipped**, Q11), Community Notes
API (pilot), bookmark folders (**shipped**, Q10), post/media analytics, Streamable HTTP transport, MCP
prompts (**shipped**, Q02), `.mcpb` Desktop bundle (OPS optional; **shipped**, Q03). Each candidate repeats the
fact-check rule first — this is the fastest-moving part of the platform.

**MCP prompts shipped 2026-11-14 (queue Q02, 1e2ed65):** the server declares `prompts` and
lists four policy-filtered workflow templates over the existing tools (`x_mentions_triage`,
`x_thread_draft`, `x_topic_digest`, `x_account_overview`; `src/mcp/prompts.ts`). No new
tools, +0 B `tools/list`.

**`.mcpb` Desktop bundle shipped 2026-11-14 (queue Q03, 15b4ea3):** `manifest.json` (MCPB
0.3, fact-checked against MANIFEST.md; the 19 `X_MCP_*` variables as `user_config` with empty
defaults, the two credentials `sensitive`), a reproducible `npm run bundle`
(`scripts/bundle.mjs`, deterministic zip of the lockfile's production closure),
`scripts/mcpb-guard.mjs` in `npm run gates` and CI (schema + lockstep with package.json and
server.json), and the bundle attached as a release asset by `publish.yml`. The MCPB toolkit
is a devDependency only; no runtime deps, +0 B `tools/list`. Open for the owner: the Desktop
install walk-through under H3 (OAuth still needs a terminal `authorize`).

**Streamable HTTP transport — design proposed 2026-11-19 (queue Q06, 435e048):**
[decisions/0003](decisions/0003-streamable-http-transport.md). Proposed, awaiting owner. It
recommends deferring the build because no real use-case exists yet, and because the current
MCP spec (2026-07-28) is ahead of both SDK lines (2025-11-25). Candidate stays unbuilt.

**Bookmark folders shipped 2026-11-20 (queue Q10, 0f4c1a4; OD-4):** `x_bookmark_folders_list`
(r:list), `x_bookmark_folder_posts` (r:post) and the user-only write `x_bookmark_folder_create`
(w:action at the bookmark rate). Folder posts are a separate tool, not a `folder_id` on
`x_bookmarks_list`, because that endpoint returns post ids only and takes no fields or
expansions. The create route is documented only in the OpenAPI spec, and X publishes no price
for the folder endpoints, so the cost classes are assumptions. Existing bookmark scopes only;
docs/07 BKF-1..6. Fixtures are hand-written, pending H2 capture. +3,160 B, to **69,917 B**.

**News shipped 2026-11-20 (queue Q11, fef5278):** two read-only tools in the `search`
package, `x_news_search` and `x_news_get` (both `read:content`, `app+user`, existing
`tweet.read users.read` scopes). News search is unpaginated, so the search tool has no
`page_token`. X publishes no news price, so both bill as `r:post` per story (the `news.new`
webhook rate), which is an assumption. The `updated_at` / `last_updated_at_ms` naming drift
is handled; docs/07 NEWS-1..7. Fixtures are hand-written, pending H2 capture. +2,675 B, to
**72,592 B**.

**Articles shipped 2026-11-20 (queue Q12, 70d3e08):** two writes in the `posts` package,
`x_article_draft_create` and `x_article_publish` (both `write:content`, `user-only`, existing
`tweet.read tweet.write users.read` scopes). The Phase 4 fact-check (review 12 addendum,
2026-11-20) found only draft create and publish; there is no draft update, get, list or
delete endpoint. X documents no price, rate limit or account eligibility for Articles, so
both bill as `w:post`, which is an assumption. The 10,000 weighted-character limit is
checked locally as a lower bound; docs/07 ART-1..6. Fixtures are hand-written, pending H2
capture. +2,198 B, to **74,790 B**.

**Context gate re-scoped 2026-11-21 (queue Q13, 9734020; review 13 §6 Q3, e1 + e3):** the
80,000 B wire cap stays. `scripts/context-gate.mjs` also gates a model-visible sub-measure
(name, description, inputSchema and `annotations.title`, worst case) at **40,000 B**,
baseline **39,802 B**, so 198 B of headroom. It also requires an exact tool count, baseline
**49**, and fails on a mismatch. A count above a recorded client tool limit prints a
warning and never fails: VS Code 128 (documented) and Cursor 40 (historic, unconfirmed).
**Owner decision 2026-11-24:** the model-visible cap is raised from 40,000 B to **44,000 B**
(~4,198 B of headroom); 198 B froze every description or schema change.
Cursor's MCP docs publish no numeric cap, so the Cursor warning prints today. `tools/list`
+0 B.

**Dry run for the send tools shipped 2026-11-25 (queue Q14, 01af1b3; owner pick 2026-11-24):**
`x_post_create`, `x_thread_create` and `x_dm_send` take an optional `dry_run: true`. One
registry seam runs every local gate (schema, policy, AUTH-17, rate-limit preflight, COST-4
pricing), quotes the cost through `BudgetGate.quote` with the same hard-mode refusal, and
returns the exact request(s) from the real endpoint builders, with nothing sent, charged or
loaded. Values only X can supply are named placeholders (`<id of post k>`, `<id of @handle>`).
Article tools are out of scope. docs/07 DRY-1..5. `tools/list` +1,614 B, to **76,404 B**;
model-visible +303 B, to **40,105 B** of 44,000 B.

**Persisted spend ledger shipped 2026-11-26 (queue Q15, 1b175aa; owner pick 2026-11-25):**
`X_MCP_DAILY_BUDGET`, `X_MCP_MONTHLY_BUDGET` and `X_MCP_SPEND_LEDGER_FILE` (any of them turns it
on) keep the session budget's estimate in an append-only JSONL file, folded per UTC day and
UTC month, so the totals survive restarts and are shared by every process on that file.
`core/ledger` holds the logic (no I/O), `api/spendledger` the file (`0600`, `O_APPEND`,
`O_NOFOLLOW`). The budget gate charges it in the same synchronous step as the session budget
(session refusal first), settles it by the same difference and releases it to $0; same
`warn`/`hard` semantics, fail-closed in `hard` on I/O errors, and dry runs quote against it.
No tool or parameter was added. docs/07 LEDGER-1..10. `tools/list` +611 B, to **77,015 B**;
model-visible +0 B (**40,105 B** of 44,000 B).

**Write audit log shipped 2026-11-28 (queue Q16, 6628435; owner pick 2026-11-28):**
`X_MCP_AUDIT_FILE` turns on an append-only JSONL audit with one line per call of a write tool
(every cell that is not `read:*`): timestamp, tool, policy cell, outcome (`ok`/`dry_run`/
`refused`/`failed`), target and result ids, error class, cost, profile and process id. It
never records post/DM text, handles, URLs, names or tokens (docs/04 §6). `core/audit` holds
the id-only filter (no I/O), `api/auditlog` the file (`0600` in a `0700` directory,
`O_APPEND`, `O_NOFOLLOW`, one write per line, so concurrent processes interleave whole lines).
Refusals and dry runs are recorded at $0, a failure after a send keeps its charge. A failing
audit write never fails the call; it warns once on stderr by error code. Reads are not
audited. No tool or parameter was added. docs/07 AUDIT-1..7. `tools/list` +0 B
(**77,015 B**); model-visible +0 B (**40,105 B** of 44,000 B).

**Write-rate guard shipped 2026-11-29 (queue Q19, a3f6e6b; owner pick 2026-11-28):**
`X_MCP_WRITE_LIMITS` sets optional caps on write calls (every cell that is not `read:*`) per
fixed UTC hour and UTC day, in total or per policy cell (`total=20/h,write:dm=5/d`), and
`X_MCP_WRITE_COUNTER_FILE` where they are counted (default `write-counter.jsonl` next to the
spend ledger; the file alone counts without a cap). `core/writerate` holds the logic (no
I/O), `api/writecounter` the file, which shares the append-and-fold mechanics with the
ledger through the new `api/jsonltail` (`0600`, `O_APPEND`, `O_NOFOLLOW`, folded per
process, so counts survive restarts and are shared across processes). The registry checks
and counts in step 3b, before cost resolution and the budget: a reached cap is a typed
`rate-limit` refusal (operator fix, `reset_at`, `retry_after_seconds`) with nothing sent or
charged, and a later local refusal releases the slot. With caps set an I/O failure fails
closed. Dry runs report `write_limits` without counting; `x_usage_get` shows the counters.
Documented limits: up to 2× an hourly cap across the top of an hour, an overshoot of at most
one call per other process. No tool or parameter was added. docs/07 WRATE-1..9. `tools/list`
+0 B (**77,015 B**); model-visible +0 B (**40,105 B** of 44,000 B).

**Human write confirmation shipped 2026-11-29 (queue Q18, 097cd4b; owner pick 2026-11-28):**
`X_MCP_CONFIRM_WRITES` (write cells or `all`) makes the chosen write calls wait for the
human's yes over MCP elicitation (form mode, spec 2025-11-25; fact-checked against SDK
1.32 `elicitation/create`). `core/confirm` holds the parsing, the message (tool, cell, quoted
cost, every argument; invisible code points escaped, capped) and the typed refusals; the
registry asks in step 3c, after every local check including the write-rate guard and a hard
budget quote, before the charge and the first request; `mcp/server` builds the per-call
channel only for a client that declared form elicitation (5-minute timeout, tied to the
call's cancellation). Decline / cancel / timeout / client error is a `policy` refusal
(`data.confirmation`) with nothing sent or charged and the write-rate slot released.
`X_MCP_CONFIRM_FALLBACK` covers clients that cannot ask: `refuse` (default) or `proceed`
with one stderr warning. Dry runs never ask. Not verified in any real client yet (H3 adds
the optional step in docs/13 §7.2); a Claude Code `Elicitation` hook can auto-accept, and
headless `claude -p` answers cancel. docs/07 CONFIRM-1..9. `tools/list` +0 B
(**77,015 B**); model-visible +0 B (**40,105 B** of 44,000 B).

**CLI `revoke` and `spend` shipped 2026-12-19 (queue Q17, b0e59cf; owner pick 2026-11-28):**
`x-mcp-ai revoke` revokes the stored refresh token and then the access token at
`POST /2/oauth2/revoke` (fact-checked against docs.x.com: form-encoded `token` + `client_id`,
HTTP Basic for a confidential client; no documented response body) and deletes the pair from
the token file or keychain entry the server reads. The local delete also runs when X cannot be
reached or refuses; any failed step exits 1, and no token is printed. The token stores gained
`clear()` behind a `ClearableTokenStore` port (file store: unlink under the refresh lock).
`x-mcp-ai spend [--json]` prints the Q15 ledger's day and month totals and, with
`X_MCP_AUDIT_FILE`, the Q16 audit summary, read-only and with no X call. Not live-probed: the
revoke response shape and whether one revoke also kills the other token are undocumented (H2
can capture them). docs/07 REVOKE-1..7, SPEND-1..3. `tools/list` +0 B (**77,015 B**);
model-visible +0 B (**40,105 B** of 44,000 B).

**In-session sign-in shipped 2026-12-23 (queue Q23):** `X_MCP_SIGN_IN=1` (opt-in, `oauth2`
mode) lets a call that needs the user token while none is stored show X's authorization link
over MCP elicitation (URL mode, spec 2025-11-25), wait up to 5 minutes for the redirect to
`127.0.0.1:8371`, store the tokens and go on. The loopback core of `authorize` moved to
`api/oauth2/signin` and serves both; `core/signin` holds the single-flight gate, which the
registry runs in step 3b', after every local check and before the write confirmation and the
charge. A sign-in that does not complete is a typed `auth` refusal (`data.sign_in`) with
nothing sent or charged. Clients without URL-mode elicitation keep the "run `authorize`"
error. Not verified against X or in any real client yet (H3 has the optional step in docs/13
§7.2). docs/07 SIGNIN-1..7. `tools/list` +0 B (**77,712 B**); model-visible +0 B
(**40,802 B** of 44,000 B).

**MCP SDK v2 migration shipped 2026-12-24 (queue Q24):** the server moved from
`@modelcontextprotocol/sdk` v1 to `@modelcontextprotocol/server` 2.6.0; tests and the context
gate use `@modelcontextprotocol/client` 2.6.0. The protocol stays at 2025-11-25, and
`tools/list` is byte-identical. Raw stdio traffic was compared between the two builds; two
error replies differ: malformed `tools/call` params answer -32602 instead of -32603, and a
prompt error no longer starts with "MCP error -32602:". express, hono, cors and jose left the
install. Protocol 2026-07-28 was not part of it; Q44 below adds it.

**MCP protocol 2026-07-28 — built 2026-12-26 (queue Q44; design Q25):**
[decisions/0004](decisions/0004-mcp-protocol-2026-07-28.md). The stdio entry serves 2026-07-28
next to 2025-11-25. On the new revision write confirmation and sign-in are asked through
`input_required` results; 2025-11-25 clients are served as before. Cases: docs/07 §28
(MODERN-*). `tools/list` +0 B, 49 tools, no new setting or dependency. Meant for the release
after 0.9.0. Not yet seen: the dialogs in a real client (H3).

**DM results name the X Chat cutover, shipped 2026-12-26 (queue Q45):** the three DM reads,
the `x_dm_send` result and its refused sends say that encrypted X Chat messages are out of
reach. Fact-checked 2026-12-26 against X's
[migration guide](https://docs.x.com/xchat/migrate-from-legacy-dms.md), its
[FAQ](https://docs.x.com/xchat/migrate-from-legacy-dms/faq.md) and the
[X Chat troubleshooting page](https://docs.x.com/xchat/troubleshooting.md). From 2027-01-01
00:00 UTC eligible 1:1 chats between accounts with X Chat keys are upgraded; this can happen
earlier, when an account sets up X Chat. Only new messages leave `/2/dm_*`: the endpoints stay
on, with no sunset scheduled, for older unencrypted messages and for accounts without keys.
Two points are open. The guide and the FAQ name only 1:1 chats, while the troubleshooting page
says "all conversations convert to encrypted", so nothing is promised about groups. The answer
of a legacy send into an encrypted chat is undocumented (H2 can capture it). docs/07 DM-6.
No request changes. `tools/list` +0 B; model-visible +0 B.

**One-click install links shipped 2026-12-26 (queue Q54):** README and docs/10 §4.6 link to the
installers of VS Code, Cursor, LM Studio and Goose. Formats checked on 2026-12-26:
[VS Code](https://code.visualstudio.com/api/extension-guides/ai/mcp) (`vscode:mcp/install?` +
URL-encoded JSON, behind `vscode.dev/redirect?url=`);
[Cursor](https://cursor.com/docs/mcp/install-links), which now redirects to docs.grok.com
(`cursor://anysphere.cursor-deeplink/mcp/install`, `name` + Base64 `config`);
[LM Studio](https://lmstudio.ai/docs/app/mcp/deeplink) (`lmstudio://add_mcp`, `name` + Base64
`config`); [Goose](https://goose-docs.ai/docs/getting-started/using-extensions)
(`goose://extension`, `cmd` + repeated `arg`; `env=NAME=label` was read in Goose's own link
generator and link handler). GitHub does not render links with custom schemes, so the last three
use the vendor's https page that opens the same deep link: `cursor.com/install-mcp` and
`goose-docs.ai/extension` (read in the pages' code) and `lmstudio.ai/install-mcp` (used in LM
Studio's docs). Not yet clicked through in a real client. Cases: docs/07 §29 (INSTALL-*).
`tools/list` +0 B, no new setting or dependency.

**`x-mcp-ai init` shipped 2026-12-26 (queue Q53):** guided setup for one MCP client
([10 §2](10-operator-guide.md#guided-setup)). Cases: docs/07 §30 (INIT-*). `tools/list` +0 B, no
new setting or dependency. Not yet run against a real client (H3). Sources, all read 2026-12-26:

- Claude Code: `mcpServers` in `~/.claude.json`, `${VAR}` in user-scoped entries
  (<https://code.claude.com/docs/en/mcp>); `CLAUDE_CONFIG_DIR` moves the file
  (<https://code.claude.com/docs/en/claude-directory>).
- Claude Desktop: path per platform, no env references documented
  (<https://modelcontextprotocol.io/docs/develop/connect-local-servers>).
- Cursor: `~/.cursor/mcp.json`, `${env:NAME}` (<https://cursor.com/docs/mcp>, which redirects to
  <https://docs.grok.com/build/agents-window/mcp>).
- VS Code: `~/.copilot/mcp-config.json`. `.vscode/mcp.json` belongs to the deprecated Local
  harness, to be removed in February 2027
  (<https://code.visualstudio.com/docs/agents/reference/mcp-configuration>,
  <https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers>).
- X app: a Native App is a public client; the callback URL must match exactly
  (<https://docs.x.com/fundamentals/developer-apps>,
  <https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code>).

**`include` on `x_post_get` shipped 2026-12-26 (queue Q48):** opt-in field groups under `extra`,
first group `poll`. A group is one file in `src/core/include/` and one line in its `index.ts`;
the schema, the description, the request and the rendering follow from that line. Checked
2026-12-26 against X's OpenAPI document (2.175): `GET /2/tweets` declares `poll.fields` and the
`attachments.poll_ids` expansion, and the response carries `includes.polls`. The pricing page
bills per resource returned and has no row for polls, so the read is billed per post as before;
that is not confirmed on a live call. The fixture `posts/poll.json` is hand-written from that
document and waits for the H2 capture. docs/07 REND-12, REND-13. `tools/list` +358 B
(**76,229 B**: 150 B for the parameter, 208 B for `extra` in the 8 tools that return posts);
model-visible +150 B (**41,467 B** of 44,000 B).
*`include` on the list reads: not added.* Their output schemas already carry `extra`, so the
parameter alone would cost 150 B per tool, wire and model-visible: `x_search_recent`,
`x_search_archive`, `x_timeline_user`, `x_timeline_home`, `x_timeline_mentions`,
`x_list_timeline` and `x_bookmarks_list`, 1,050 B for all seven, plus each later group's
text once per tool. All seven would take 41% of the remaining model-visible headroom. The detour
through `x_post_get` is one more call but normally no more money: X does not bill the same post
twice within a UTC day (a soft guarantee), though the session budget here counts it again. So
the list reads should not get `include` by default; if a concrete need appears, start with
`x_search_recent` and `x_timeline_user` (300 B).

**`include` group `conversation` shipped 2026-12-26 (queue Q57):** `conversation_id` and
`in_reply_to_user_id` under `extra.conversation` of `x_post_get`. Checked 2026-12-26 against X's
OpenAPI document (2.175): `conversation_id` is a selectable post field, the root post's id;
`in_reply_to_user_id` is declared only as an expansion, which returns a user object. The pricing
page charges per resource returned and lists a user read at $0.010, and says nothing about
expanded objects, so that expansion is not requested. The account is read from the parent post
the default request already expands (its `author_id`) and is left out when X did not return the
parent. One post field is added to the request, so the read is billed per post as before; not
confirmed on a live call. The fixture `posts/conversation.json` is hand-written and waits for the
H2 capture. docs/07 REND-14. `tools/list` +68 B, wire and model-visible.

**Prompt `x_conversation_summary` shipped 2026-12-26 (queue Q58):** the fifth prompt takes one
post, reads it with `include: ["conversation"]`, reads one page of recent search for
`conversation_id:<id>` and summarises the result. It states the price first: $0.005 for the post
and up to $0.50 for a page of 100. Fact-checked 2026-12-26: `conversation_id:` is a standalone
search operator (<https://docs.x.com/x-api/posts/search/integrate/operators>,
<https://docs.x.com/x-api/fundamentals/conversation-id>) and recent search covers the last 7 days
(OpenAPI document, 2.175), so the prompt says that an older conversation comes back incomplete or
empty. The argument must be a post id or status URL, and only the numeric id reaches the prompt.
Not run live. docs/07 MCP-10. +0 B `tools/list`.

**`include` on `x_user_get` (queue Q59):** group `relationship`, in
`src/core/include/relationship.ts`. Checked 2026-12-26 against X's OpenAPI document (2.175):
`connection_status`, `receives_your_dm` and `subscribes_to_you` are declared `user.fields` values
of `GET /2/users`, `/2/users/by` and `/2/users/me`. The pricing page has no row for them, so the
read is billed per user as before; that is not confirmed on a live call. The group marks itself
`credential: 'user'`, and the tool is built for the credential the process signs with
(`createUsersTools`), so its schema refuses the group under app-only before the charge. The
fixture `users/relationship.json` is hand-written from that document and waits for the H2
capture. docs/07 REND-15. `tools/list` +300 B (**76,597 B**), model-visible +170 B
(**41,705 B** of 44,000 B).

**Bulk and folder bookmarks shipped 2026-12-26 (queue Q46):** `x_bookmark_set` takes
`post_ids` (up to 25 posts, `add` only) next to `post`, and an optional `folder_id` (`add`
only). Fact-checked 2026-12-26 against docs.x.com `create-bookmark`, the pricing page and
OpenAPI 2.175: one request, billed and rate-limited per HTTP request, with per-post results.
Failed posts are listed in `missing`. Bad combinations are refused in the schema, before any
charge. docs/07 BKF-7..9. The bulk fixture is hand-written, pending H2 capture, and the
one-charge billing is not confirmed live. +480 B, to **75,716 B**; model-visible +264 B, to
**41,194 B**.

**Exclude flags on the home timeline shipped 2026-12-26 (queue Q47):** `x_timeline_home` takes
`exclude_replies` and `exclude_reposts`, the names `x_timeline_user` already had; both tools now
share one wording. They map to `exclude=replies,retweets`, which X's OpenAPI document (2.175,
checked 2026-12-26) declares on `GET /2/users/{id}/timelines/reverse_chronological`. Without
them the request is byte-identical to before. Not live-probed. docs/07 PAGE-6. `tools/list`
+123 B, to **75,839 B**; model-visible +123 B, to **41,317 B**.

**API version of the responses shipped 2026-12-26 (queue Q50):** X names the version that
served a response in the `api-version` header (fact-checked 2026-12-26:
<https://docs.x.com/x-api/fundamentals/versioning> and the OpenAPI document, 2.175). It is
`api_version` in `x_auth_status` and on the `debug` request line, and `doctor --connect`
prints it. A version newer than the checked one (`CHECKED_API_VERSION`, held to the committed
OpenAPI extract by a test) is a warning, never a failure. Cases: DRIFT-8, LOG-12. No version is
requested or pinned; that is an owner decision. `tools/list` +32 B, 49 tools.

**Account pin shipped 2026-12-26 (queue Q61):** `X_MCP_EXPECT_USER` names the one account the
server may act as ([10 §3](10-operator-guide.md)). `authorize` records the account beside the
token (token file version 2, which 0.9.0 and older refuse; a token without an account stays
version 1). Another account, or none recorded, is
an `auth` refusal with no request and no charge; `doctor` shows both accounts. Not covered: the
in-session sign-in (`X_MCP_SIGN_IN`) does not record the account, so it is off under the pin.
Cases: docs/07 §32 (PIN-*). `tools/list` +0 B, one new setting. Not yet run against the live API.

**Least-privilege sign-in (queue Q62):** `authorize --scopes policy` requests only the scopes
the tools allowed by the active policy declare, plus what the sign-in needs: 7 instead of 21
under `read-only`. The default set and the in-session sign-in are unchanged. `authorize`
records the granted scopes beside the account, and `doctor` lists those the policy never uses and
those it lacks. Cases: AUTH-22 to AUTH-25. `tools/list` +0 B. Not covered: the in-session sign-in
records no scopes. Not yet run against the live API.

**Write-check seam shipped 2026-12-26 (queue Q64):** the registry runs an ordered list of local
rules on every write before anything is counted, asked or charged, dry runs included; a refusal
names the rule in the result and in the audit ([02 §6](02-architecture.md), `src/core/guards`). No
rule ships yet: each later one is one file, one line in the index and its setting. A refusal uses an
existing error kind. `policy` fits an operator's rule: it is local, a retry does not help, and only
the operator can change it, which is what that kind already tells a client. A rule about price can
answer `budget`. A new kind would have added an exit code and a client case for no new meaning.
Limit: a rule is synchronous and local, so one that must look something up at X or read a file needs
more than this seam. On 2025-11-25 a write is not checked again after a confirmation wait; on
2026-07-28 it is. Cases: docs/07 §33 (GUARD-*). `tools/list` +0 B, no new setting.

**Kill switch shipped 2026-12-26 (queue Q68):** `x-mcp-ai pause [--reason <text>]` refuses every
write of the servers that share a config directory, from their next write and without a restart;
`x-mcp-ai resume` lifts it. It is the first rule on the write-check seam. The state is one flag file
beside the spend ledger, read for each write; a flag that cannot be used counts as paused. Limits:
on 2025-11-25 a write already waiting for a confirmation is still sent if the human accepts it, and
an agent with a shell can run `resume` itself. Cases: docs/07 PAUSE-1 to PAUSE-7. `tools/list` +0 B,
no new setting.

**Limits shown where they are needed, shipped 2026-12-26 (queue Q70):** a result of a call that
reached X carries `meta.rate_limit { remaining, reset_at }` for that call's bucket, so a model can
pace itself without another call. `x_rate_limit_status` reports what is left of each configured
write cap, which under OAuth 2.0 was visible only through a dry run. Both reuse the tracked table
and the write-rate guard. Limits: a failed call carries no `meta`, and the state is what X last
reported to this process, so another process on the same token is not counted. Cases: RATE-8,
WRATE-11. `tools/list` +0 B.

**DM recipient allowlist shipped 2026-12-26 (queue Q66):** `X_MCP_DM_ALLOW` lists who may get a DM
(account ids, `@handles`, 1:1 conversation ids, `group:<id>`), as a write check on every `write:dm`
tool (`src/core/guards/dmallow.ts`). It sends no request, so it cannot tell that an id and a handle
are one account: a recipient passes only in a form the list covers, everything else is refused
before the charge. Limit: a 1:1 conversation passes by the other account's id only under the
account pin, because nothing else local says which of the two ids is the signed-in one. Cases:
docs/07 §35 (DMALLOW-*). `tools/list` +0 B. Not run against the live API.

**Per-call cost ceiling shipped 2026-12-26 (queue Q69):** `X_MCP_MAX_CALL_COST` refuses one call
whose worst-case estimate is above it, reads included, in both budget modes. It lives in the budget
gate, not among the write checks: a read has a price too, and every call already has an estimate
there. It compares that estimate, so there is no second price table, and it applies wherever the
gate quotes or charges, which puts it before a sign-in and a confirmation question without a change
to the registry. Limits: it bounds one call and not the total, and it knows only what the local
price table knows. Cases: COST-10 to COST-13. `tools/list` +0 B, one new setting.

**Outgoing secret scan shipped 2026-12-26 (queue Q67):** the write check `secret-scan`, off unless
`X_MCP_BLOCK_PATTERNS` is set. On by default it would refuse posts that go out today, such as one
quoting a key-shaped example, so the built-in set has its own entry, `@builtin`; the other entries
are plain substrings, because an expression run over outgoing text can hang the process. The token
formats are the ones the log layer redacts, so there is one list. Lists, bookmark folders and media
alt text now declare what they send. Not covered: the stored OAuth access and refresh tokens, since
a check is synchronous and the token store is not. Cases: docs/07 §36 (SCAN-*). `tools/list` +0 B.

**Claude Code plugin built 2026-12-27 (queue Q55), not submitted:** `plugin/` holds the manifest
(`.claude-plugin/plugin.json`), the hook file (`hooks/hooks.json`) and a README. The server starts as
`npx -y x-mcp-ai@<version>` with every setting of the Desktop bundle as a `userConfig` option,
credentials `sensitive`. A `PreToolUse` hook answers `ask` for the 21 tools whose policy cell is not
`read:*`, so Claude Code's own permission prompt comes before every write, also in auto mode
(hooks reference). It is `echo` of a fixed decision, with no script file, so it reads the
same in the POSIX shell and in PowerShell, and `onFailure: "block"` refuses the call when the hook
cannot start. Both JSON files are derived from package.json, `manifest.json` and the registry;
`scripts/plugin-guard.mjs` (in `npm run gates`, `--write` regenerates) fails on drift. Cases: docs/07
§37 (PLUGIN-*). Sources, read 2026-12-27: the plugin reference
(<https://code.claude.com/docs/en/plugins-reference>: `userConfig`, `sensitive`,
`${user_config.KEY}`), the hooks reference (<https://code.claude.com/docs/en/hooks>: `ask`, the
exact-name matcher, `mcp__plugin_<plugin>_<server>__<tool>`, `onFailure`, the shell on Windows) and
the directory's pre-submission checklist
(<https://claude.com/docs/plugins/pre-submission-checklist>: README of 40 words, licence, exact
`npx` pin, credentials only through sensitive options). `claude plugin validate` (2.1.355) passes;
the directory profile warns only that there is no icon. Open for the owner: submission at
claude.ai/directory/manage (a publication), an icon, and whether the repository should carry a
`marketplace.json` for `/plugin install`. The pin works once 0.9.0 is on npm. Not yet run in a real
session (H3). `tools/list` +0 B, no new setting or dependency.

**Agent skills shipped 2026-12-29 (queue Q63):** `plugin/skills/` holds four skills, each one
`SKILL.md`: `mention-triage`, `thread-writing`, `cost-aware-research` and `search-operators`. Each
names the tools it uses, has a price step before the first paid call and a `## Prices` table, carries
the untrusted-content sentence, and the two that can write carry the approval sentence.
`scripts/plugin-guard.mjs` checks them in `npm run gates`: every named tool is registered and priced
in the class the tool reference shows, every dollar amount is a price the build states, and the
frontmatter stays within the MCP skills extension's limits. The SDK's `loadSkills` (strict) loads
the folder without a warning, so Q75 can serve it as is. Cases: docs/07 §37 (PLUGIN-8..11). Sources,
read 2026-12-29: the plugin reference (<https://code.claude.com/docs/en/plugins-reference>: the
`skills/<name>/SKILL.md` layout, found without a manifest field), the skills page
(<https://code.claude.com/docs/en/skills>: `/plugin:skill` names, under 500 lines) and X's search
documentation (<https://docs.x.com/x-api/posts/search/integrate/build-a-query>,
<https://docs.x.com/x-api/posts/search/integrate/operators>: operators, the 512 / 1,024-character
limits, and the precedence change of 2026-12-04, under which `OR` binds before AND). Not yet tried
in a real session (H3). `tools/list` +0 B, no new setting or dependency.

**Resources shipped 2026-12-30 (queue Q74):** the server declares `resources` and lists
`x-mcp://policy`, `x-mcp://spend`, `x-mcp://rate-limits`, `x-mcp://pricing` and
`x-mcp://guide/search-operators` (`src/mcp/resources.ts`). Each reads state the tools already report
(`x_auth_status`, `x_usage_get`, `x_rate_limit_status`) or the price table of `core/budget`; nothing
is sent to X or charged. A resource whose reporting tool the policy denies is not listed, and the
tool lists inside follow `tools/list`. The guide is the text of the `search-operators` skill,
compiled in because the package does not ship `plugin/`. No templates and no `subscribe`. Cases:
docs/07 §40 (RES-*). Sources, read 2026-12-30: the resources pages of revisions 2025-11-25 and
2026-07-28 (<https://modelcontextprotocol.io/specification/2025-11-25/server/resources>,
<https://modelcontextprotocol.io/specification/2026-07-28/server/resources>: the capability shape,
the `audience` and `priority` annotations, `-32602` with `data.uri` for an unknown URI on
2026-07-28, no `resources/subscribe` there) and the installed SDK 2.6.0 (`ResourceNotFoundError`,
the `ttlMs: 0` / `cacheScope: "private"` defaults). Not yet tried in a real client (H3).
`tools/list` +0 B, no new setting or dependency.

**Skills over MCP shipped 2026-12-30 (queue Q75):** owner decision: the npm package ships
`plugin/skills/` (package.json `files`, and the `.mcpb` bundle), and the server serves the folder
as the single source, so no skill text is duplicated in code (`src/mcp/guides.ts` is gone; the
search guide resource reads the skill's body). `src/mcp/skills.ts` reads the folder once at
startup, builds the entries with the SDK's catalog loader (`SkillsExtension.load`, strict) and
answers `skills/list`, `skills/get` and `skill://` reads on the low-level server, which takes no
`extensions` option; the capability is `extensions: {"io.modelcontextprotocol/skills": {}}` beside
`resources`. Policy-aware like the prompts: a skill whose named tools are all denied is not
served. Cases: docs/07 §41 (SKILLS-1..8). Sources, read 2026-12-30: SEP-2640
(<https://modelcontextprotocol.io/seps/2640>, Final, merged 2026-09-13), the extension spec
(<https://github.com/modelcontextprotocol/ext-skills>, `specification/beta/skills.mdx`, Beta:
server-side declaration only, clients call the methods after seeing it, a server that declares it
also declares `resources`, `-32602` for an unknown skill, `ttlMs`/`cacheScope` on 2026-07-28) and
the installed SDK 2.6.0 (`SkillsExtension`, `SkillsClient`). Not yet tried in a real client (H3);
whether Claude Code shows a plugin skill and the same skill over MCP twice is open. `tools/list`
+0 B, no new setting or dependency.

**Client `_meta` hints for Claude Code shipped 2026-12-30 (queue Q76):** `src/core/clienthints.ts`
adds three tool `_meta` keys to `tools/list`. `anthropic/maxResultSizeChars: 100000` goes on the
eight post-page reads, whose full 100-post page passes Claude Code's default 50,000 characters, so
the page stays in the conversation instead of a file. `anthropic/alwaysLoad: true` goes on
`x_auth_status`, the first call the server instructions ask for, so it loads upfront under tool
search. `anthropic/requiresUserInteraction: true` is opt-in through the new `X_MCP_REQUIRE_APPROVAL`
(`all` or write cells) and goes only on the listed, allowed tools of those cells; Claude Code then
prompts on every call, in every permission mode. These are hints only and other clients ignore
them. Cases: docs/07 §42 (HINT-1..5). Source, read 2026-12-30:
<https://code.claude.com/docs/en/mcp> ("Require approval for a specific tool", "Raise the limit
for a specific tool": hard ceiling 500,000; "Mark a tool to load upfront or stay deferred").
`tools/list` +422 B on the wire (76,597 → 77,019 B), model-visible +0 B (`_meta` is not part of
that view). `X_MCP_REQUIRE_APPROVAL=all` adds about 51 B per listed write tool (+1,071 B under
`full` with the DM cells), which is outside the gate's default worst case. Not yet tried in a real
Claude Code session (H3).

**No unlock hint in the newer controls' refusals, 2026-12-31 (queue Q95):** the account pin, the
outgoing secret scan and the per-call ceiling no longer name a setting or a command in a refusal
the model reads (docs/04 §3.5, SEC-F10). The pin has two wordings from one verdict: the model's
(`This server may act only as …`, the operator has to sign in) and `doctor`'s, which keeps
`X_MCP_EXPECT_USER` and `authorize`; the ceiling offers only asking for less. The URL rule, the
kill switch, the DM allowlist and the opt-in packages already complied and are pinned by tests.
`SECURITY.md` lists the newer controls. `PATTERNS` joins the credential head nouns, which closes
the manifest guards' warning and makes the secret marking of `X_MCP_BLOCK_PATTERNS` required.
`tools/list` +0 B. Not covered: the confirmation refusal still names `X_MCP_CONFIRM_WRITES` and,
when the client cannot ask, `X_MCP_CONFIRM_FALLBACK=proceed` (owner decision).

**List followers, the third opt-in package, shipped 2026-12-31 (queue Q90):** `x_list_followers`
(`GET /2/lists/{id}/followers`) in the `lists-extras` package, off unless `X_MCP_PACKAGES` names it.
It takes `x_list_members`'s input and renders the same compact user page; `read:content`,
`app+user`, billed `r:user` per user returned. Fact-check 2026-12-31: X's OpenAPI 2.175
(`getListsFollowers`: user token with `users.read`, `tweet.read`, `list.read`, or an app-only bearer;
`max_results` 1-100, default 100; `pagination_token`), the docs.x.com "Get List Followers"
reference, and the rate-limits page, which has no row for the route (so it has a bucket of its own
that learns from the headers). Built from the documented contract without a live call. Open for H2:
a real response and the route's rate limit. Demo mode has no canned list followers. Cases: docs/07
§46 (LFOL-1..5). `tools/list` +0 B on the standard set; `all` +1,670 B wire, +732 B model-visible
(83,654 B / 45,176 B, 54 tools).

**DM extras, the second opt-in package, shipped 2026-12-30 (queue Q89):** `x_dm_group_create`
(`POST /2/dm_conversations`) and `x_dm_event_delete` (`DELETE /2/dm_events/{event_id}`) in the
`dm-extras` package, off unless `X_MCP_PACKAGES` names it, and `write:dm` like `x_dm_send`.
Fact-check 2026-12-30: X's OpenAPI 2.175 (`createDirectMessagesConversation`,
`deleteDirectMessagesEvents`, `dmConversationsMediaDownload`), the docs.x.com direct-messages/manage
introduction, integration guide and quickstart, pricing ("DM Interaction: Create" $0.015; no row for
a DM delete, priced at "Interaction: Delete" $0.010) and rate limits (group create 15 / 15 min per
user, delete 300 / 15 min per user, each its own bucket). Built from the documented contract
without a live call. Not built: the DM media download, because it answers with raw bytes the
JSON-only http client cannot carry and X does not define its `resource_id` path segment; DM
block/unblock and get-one-event were not in the item. Under `X_MCP_DM_ALLOW` a delete is refused,
since it names no recipient (owner decision whether to exempt it). Open for H2: whether
`participant_ids` may include the signed-in account, what deleting an already-deleted or another
member's event returns, whether a delete hides the message from the other members, and how a new
legacy group behaves after the 2027-01-01 X Chat upgrade. Cases: docs/07 §45 (DMX-1..6).
`tools/list` +0 B on the standard set; `all` +2,481 B wire, +1,529 B model-visible (81,984 B /
44,444 B, 53 tools).

**Communities, the first opt-in package, shipped 2026-12-30 (queue Q88):** `x_community_search`
and `x_community_get` in the `communities` package, off unless `X_MCP_PACKAGES` names it. Fact-check
2026-12-30: X's OpenAPI 2.175 (`searchCommunities`, `getCommunitiesById`), the docs.x.com
Communities introductions, pricing ("Community: Read" $0.005 per resource, billed as `r:list`) and
rate limits (300 / 15 min per app and per user, each endpoint its own bucket). Search lists only
user-token security in the spec, so it is `user-only`; lookup also takes a bearer (`app+user`).
Built from the documented contract without a live call; open for H2: whether search accepts an
app-only bearer (the docs' example sends one), the real `access` / `join_policy` values, and the
`is_private` field the docs list but the spec does not. docs:gen now derives its module list from
`src/core/packages.ts` and counts presets over the standard set. Cases: docs/07 §44 (COMM-1..6).
`tools/list` +0 B on the standard set; `all` +2,453 B wire, +1,210 B model-visible (79,503 B /
42,915 B, 51 tools).

**Opt-in tool packages shipped 2026-12-30 (queue Q84):** the owner accepted
[decisions/0005](decisions/0005-surface-growth-past-49-tools.md) option (a) on 2026-12-30.
`src/core/packages.ts` splits the surface into the twelve standard packages, always registered,
and opt-in packages, registered only when the new `X_MCP_PACKAGES` names them (`all` or names).
The setting only adds; a standard package name stops the start (Q-2). A call to a tool of an off
package is a typed `policy` refusal naming the package, with no unlock hint (Q-5, SEC-F10). The
context gate measures `X_MCP_PACKAGES=all` against caps of its own, 120,000 B wire and 66,000 B
model-visible, plus its own count baseline (Q-3). `x_api_request` is deferred, `GET` only if ever
built (Q-4). "Full surface" in the 1.0 checklist now means "the default set is listed, everything
catalogued is buildable". `doctor` prints the enabled packages; docs:gen builds with `all` and
marks each package standard or opt-in. Cases: docs/07 §43 (PKG-1..4). No opt-in package ships
yet: `tools/list` +0 B on both caps.

**Surface growth past 49 tools — design proposed 2026-12-27 (queue Q52):**
[decisions/0005](decisions/0005-surface-growth-past-49-tools.md). Accepted 2026-12-30, built as Q84 (above). It
measures three ways on: packages off by default (`X_MCP_PACKAGES`, 0 B on the default payload),
one governed `GET`-only passthrough tool built from X's OpenAPI document (about 1.3 kB wire and
1.1 kB model-visible, but a per-call policy cell, price and bucket, a frozen-contract change), and
staying at two more tools (3,403 B wire and 2,295 B model-visible free). It recommends the first
now, and the passthrough only as an opt-in package for a named use case. OpenAPI 2.175 and the
pricing page were read 2026-12-27. No `src/` change, `tools/list` +0 B.

**URL-post rule shipped 2026-12-27 (queue Q65):** `X_MCP_URL_POSTS=refuse` refuses a post, a thread
or an Article draft whose text carries a URL, before anything is counted, asked or charged
([10 §5](10-operator-guide.md)). It reads the detection that sets the $0.20 price (COST-4), so the
rule and the quote agree. The default `allow` changes nothing. DMs are not covered: a URL does not
change their price, and they have their own cell. A value `confirm` is not built. Cases: docs/07 §38
(URLP-*). `tools/list` +0 B, one new setting. The mutation run now covers `src/core/guards`:
all 24 sampled mutants there are killed, the kill switch and the DM allowlist included. The last run
over the whole core, before those two were merged, killed 141 of 152 (92.8 %, seed 1).

**Confirmation after reads, shipped 2026-12-27 (queue Q71):** `X_MCP_CONFIRM_WRITES=after-read`
sends a write without a question until this server process has returned content from X, and asks
the human before every write from then on. The mark is set by a successful call in a `read:*` cell
that sent a request to X, whoever wrote the content, and is never cleared while the process lives.
Listed cells still always ask; `all` stands alone. Limits: it narrows the window and does not make
an agent safe, the policy stays the real control; content from elsewhere is not seen; a restart
starts unmarked, and `x-mcp-ai call` runs one process per call, so the mark never carries over
there. Cases: docs/07 CONFIRM-11, CONFIRM-12. `tools/list` +0 B.

---

**One cashtag per post: closed without code 2026-12-26 (queue Q56).** The plan was to refuse a
second cashtag in the input schema of `x_post_create` and `x_thread_create`, for every caller. X's
rule is narrower. Read 2026-12-26, the
[Manage Posts integration guide](https://docs.x.com/x-api/posts/manage-tweets/integrate) says "Posts
created via the API are limited to a maximum of 1 cashtag (e.g. `$TICKER`) per post. Requests that
include more than 1 cashtag will be rejected.", under a heading that says the restrictions "apply to
self-serve (Pay Per Use) API customers only. Enterprise API customers are not subject to these
limits." The [introduction page](https://docs.x.com/x-api/posts/manage-tweets/introduction) repeats
it for "Self-serve customers". The schema does not know the account's plan, so a refusal there would
block posts that X accepts from Enterprise accounts. X's
[changelog](https://docs.x.com/changelog) has no entry for the limit, so its start date is not
documented; the pages do not define a cashtag or say whether a repeated symbol counts twice. The
live probe `probe-posts` ([docs/14](14-live-testing.md)) already asks whether two cashtags are
refused, and billed when refused. No tool, parameter or `tools/list` change.

## Open work as of 2026-12-24

A gap analysis of `main` (`a6628b5`) on 2026-12-24 compared the code with the checklist
below, the Human checkpoints, the published package, X's OpenAPI document (2.175) and the
repository setup. This section lists what it left open, brought up to `48b84fe`. The
checklist and the Human checkpoints stay authoritative for 1.0.0; the items here are the
work between today and them. None of the queue items changes `tools/list` (+0 B each).

### Releases

- **0.9.0 — interim release from `main`.** The upgrade notes are in the CHANGELOG; the
  version bump is prepared and not yet on `main`. It needs none of H2–H4, which gate 1.0.0
  only. npm serves 0.8.0
  (2026-08-25), which has 41 tools and none of the fixes listed under "Fixed" and
  "Security" in the CHANGELOG. Waits for the owner: the npm trusted-publisher
  configuration for `publish.yml`, then the `v0.9.0` tag. The GitHub description and the
  MCP Registry text ("41 typed tools") change with it.
- **1.0.0** — unchanged: the four open checklist lines and H2–H5.

### Queue items (agent work, no owner input)

None open. Closed since:

- Q49: `authorize` says before the browser opens that X keeps one grant per app and user
  (docs/07 AUTH-21). Source, read 2026-12-26: "X keeps one active OAuth grant per
  `(app, user)`. Signing in from a second client with the same X app revokes the first
  client's tokens." (<https://docs.x.com/x-ads-api/mcp>). X states it on its Ads MCP page, not
  on the OAuth 2.0 pages; it has not been checked against the live API.
- Q51: four more probe files of [14-live-testing.md](14-live-testing.md) §7 ask about drafts,
  private metrics and analytics, `Idempotency-Key`, refused posts, edits, clips and bulk
  bookmarks. Requests checked against X's OpenAPI document 2.175; tested offline, the answers
  come with the live session (H2).
- Q72: `x-mcp-ai call <tool> --json '{…}'` runs one tool call from the shell through the
  composed server, with an exit code by error class (docs/07 §31, docs/10 §7).
- Q40: the startup security warnings are printed at every `X_MCP_LOG_LEVEL`, `silent` included
  (docs/07 LOG-11).
- Q41: the write-rate guard counts each post of a thread (docs/07 WRATE-10).
- Q42: `authorize` prints the handle it signed in (docs/07 AUTH-20). The in-session sign-in
  leaves that to `x_auth_status`.
- Q43: the output schemas no longer declare `summary` or describe the raw branch; docs/03
  "Result shape" does it once (review 13 c2 + c3). 4,764 B of `tools/list` were free after it.
- Q32: the one-off probes of [14-live-testing.md](14-live-testing.md) §7 also ask about the names
  of the DRIFT-7 allowlist, an upload under the `media` scope, and what still works after each
  token is revoked. They are tested offline; the answers come with the live session (H2).
- Q31: an offline test compares every request the server builds with X's OpenAPI document
  (docs/07 DRIFT-7). Only the differences known before were found; they are an allowlist in the
  test, and nothing is renamed before the live answer (Q32, H2).
- Q33: the range `1eae8a5..a6628b5` is reviewed and the findings are fixed with tests
  (docs/07 AUTH-5, AUTH-7, AUTH-18, AUTH-19, COST-3, CONFIRM-8, and the price of
  `x_lists_owned` for another user).
- Q34: the mutation score is 95.5 % (seed 1, 133 mutants, 6 survivors). The six are equivalent
  mutants, which no input can tell from the original code.
- Q35: a Node 26 leg runs `verify`; the macOS leg asks for the pinned image `macos-15`.
- Q36: the code-scanning alerts are fixed in the tests.
- Q37: MCP Inspector 2.20.0 re-probed at 49 tools on SDK v2
  ([13-compatibility.md](13-compatibility.md) §4.5.1).

Order: the Q33 fixes should reach the commit that is tagged 0.9.0.

### Waiting for the owner

| Item | What it unlocks |
|---|---|
| npm trusted publisher, then the `v0.9.0` tag | 0.9.0 on npm and the registry; the `.mcpb` bundle on a release for the first time |
| H2 live session with the one-off probes (docs/14 §7, Q32, Q51), then H3 in Claude Code (interactive), Claude Desktop (`.mcpb`) and one of VS Code or Cursor | Recorded fixtures, the billing fixture, the request names of DRIFT-7, write confirmation and sign-in seen in a client; then H4 can start |
| [decisions/0003](decisions/0003-streamable-http-transport.md) (HTTP transport): accept the recommendation to defer, or name a use case | Closes the open record |
| The `all` caps of the context gate (120,000 B wire, 66,000 B model-visible, Q84): set at 1.5 times the standard caps; confirm or name other figures | How much opt-in surface fits before the next deliberate decision |
| Context budget: what to spend the 4,129 B on that are free after Q50 | A credit balance in `x_usage_get` (`GET /2/usage/credits`), or trends, whose cut in [decisions/0002](decisions/0002-remaining-catalogued-tools.md) rested on a WOEID table that `GET /2/trends/locations` now replaces |
| Repository settings: Dependabot alerts and security updates; a ruleset for `v*` tags and against force-pushes on `main` | Advisories for development dependencies; a publish can start only from an owner's tag |
| Housekeeping: GitHub milestones for Phases 1 and 2 are still open; stale branches of closed pull requests | — |

---

## 1.0 acceptance checklist

Consolidated definition of "done" for `v1.0.0` — everything here is covered by a WP
above; this is the single list to walk before tagging:

- [x] Every corner case in [07-corner-cases.md](07-corner-cases.md) has a
      referencing test or a dated won't-fix edit (standing rule 1).
      *Swept 2026-08-07: 110 numbered cases, 106 named by tests, the remaining four
      (`OA1-1…4`) formally dropped by the T-307 NO-GO. Drift is zero in both
      directions — no test names a case that no longer exists.*
- [x] Docs-drift gate green: registry ↔ docs/03 ↔ generated tool reference agree.
      *`npm run docs:check` (`scripts/docs-gen.mjs`). Verified 2026-08-09: 41 tools
      in 12 packages, zero drift in either direction. The gate is proven non-vacuous
      — corrupting a count and a policy cell each made it fail with a file:line, and
      it caught all 17 stale prose counts left by the decisions/0002 surface change.
      Re-verified 2026-09-26 after `x_thread_create` (Phase 3) landed: 42 tools in
      12 packages, still zero drift in either direction.*
- [x] Context-size gate green: `tools/list` serialization under the fixed cap.
      *`npm run gate:context` (`scripts/context-gate.mjs`). Measured on the wire, not
      on the client's parsed copy: worst case **78,445 B against an 80,000 B cap**
      (1.9% headroom), measured across all six policy configurations rather than
      assumed. That is now **less than one average tool** of room — the surface is
      full, which is precisely why decisions/0002 cut nine catalogued rows instead
      of landing them. The baseline moved 74,422 → 78,445 B when `x_bookmarks_list`
      and `x_post_hide_reply` landed; the gate reports the delta per run so creep is
      visible per commit rather than only at the cap. Anything further needs
      description trimming or an argued cap raise, not a quiet +2 kB.
      Re-measured 2026-09-26 after `x_thread_create` landed: worst case **79,987 B
      against the 80,000 B cap** (0.0% headroom — 13 B left). The surface cannot
      absorb another tool without either a cap raise or cutting description bytes
      elsewhere. Description tightening the same day (redundant restatements of
      what the JSON Schema or a parameter's own description already says) moved
      the baseline 79,987 → **78,434 B** (2.0% headroom). Sharing the recurring
      parameter wording (`src/tools/params.ts`, 2026-11-13) moved it to
      **76,816 B** (4.0% headroom); `x_usage_get`'s `by_tool` map then added 69 B
      (**76,885 B**), `x_thread_create`'s resume `reply_to_id` 120 B more
      (**77,005 B**), and `since_id` on the search/timeline reads 464 B more
      (**77,469 B**, 3.2% headroom). The Q08/Q09 trims and the Q10–Q15
      additions (see the Phase 4 note) put it at **77,015 B** after Q15; Q16–Q19 added +0 B,
      and the `x_user_search` `query` cap (2026-12-22) +15 B (77,030 B); Q20 then
      added 429 B, Q21 253 B and Q39 128 B (77,840 B);
      the Q43 trims took off 2,604 B (75,236 B), Q46 added 480 B (75,716 B)
      and Q47 123 B: 75,839 B.
      Q50 then added 32 B (75,871 B), Q48 358 B (76,229 B), Q57 68 B
      (76,297 B) and Q59 300 B: **76,597 B** (4.3% headroom).
      From Q13 (2026-11-21) the same gate also caps the model-visible sub-measure at
      44,000 B (39,802 B at 49 tools, 40,105 B after Q14 and Q15, 40,120 B after the `x_user_search` cap, 40,930 B after Q20, Q21 and Q39, 41,194 B after Q46, 41,317 B after Q47, 41,467 B after Q48, 41,535 B after Q57, now **41,705 B / 44,000 B** after Q59; raised from 40,000 B by the owner on 2026-11-24) and pins the listed tool count to an exact
      baseline (49); see the Phase 4 note.*
- [x] Security re-audit of the **implementation** against T1–T17 + kill-chains A–D.
      *T-320, 2026-08-07 — [reviews/07-implementation-audit.md](reviews/07-implementation-audit.md).
      Audited the shipped code, not the design: 17 threats and 4 kill-chains walked
      against source and tests, 11 findings (1 HIGH, 3 MEDIUM, 3 MEDIUM-LOW, 4 LOW),
      all dispositioned in that document's §7 — 7 fixed in code, 2 closed as
      documentation corrections (the promise was wrong, not the implementation),
      2 accepted as documented residuals (F6 preemptive-refusal training, F9 budget
      under-accounting; F6 was later closed on 2026-09-19 by the `onResponse` seam —
      audit §7). The blocking HIGH (F1: credentials followed
      `X_MCP_BASE_URL` anywhere, so an operator-set or profile-set base URL could
      exfiltrate the token) is closed by an independent hardcoded egress allowlist in
      `src/core/egress.ts`, plus a startup refusal under `oauth2`. §1–§6 of the audit
      are deliberately left unedited as the point-in-time record. The delta since that
      baseline — the two decisions/0002 tools (39 → 41) and the two later src/ commits —
      was audited 2026-08-30 in
      [reviews/08-delta-audit-2026-08-30.md](reviews/08-delta-audit-2026-08-30.md):
      clean, no new findings at MEDIUM or above. The next delta — the `x_thread_create`
      tool (Phase 3) plus the COST-3/AUTH-11/12/14/16/CFG-5/REND-2/6/9 hardening —
      was audited 2026-09-25 in
      [reviews/09-delta-audit-2026-09-25.md](reviews/09-delta-audit-2026-09-25.md):
      one new MEDIUM finding (`x_thread_create` charges its full aggregate cost
      before validating post text, so a local whitespace rejection still burns the
      charge). Fixed: `37d042d` moved the `x_thread_create` post-text validation into
      the schema (pipeline step 1, ahead of the step-4 budget charge), and `075a35a`
      did the same for `x_post_create` so its own locally-refused posts are never
      charged either — see
      [reviews/09-delta-audit-2026-09-25.md](reviews/09-delta-audit-2026-09-25.md) §6.
      The next delta — the 09 §6 schema moves, the description tightening and the
      per-operation `w:action` pricing (`2613478`) — was audited 2026-09-30 in
      [reviews/10-delta-audit-2026-09-30.md](reviews/10-delta-audit-2026-09-30.md):
      no new finding at MEDIUM or above, one LOW (thirteen newly priced `w:action`
      writes charged for handler-level local refusals). Fixed with the `x_media_upload`
      path-refusal residual by `50b2183`/`594281f`: the registry releases the
      reservation when a handler refuses before sending any request — see
      [reviews/10-delta-audit-2026-09-30.md](reviews/10-delta-audit-2026-09-30.md) §6.*
- [ ] Client compatibility matrix: MCP Inspector, Claude Desktop, Claude Code,
      ≥ 1 third-party client. *Matrix documented in
      [13-compatibility.md](13-compatibility.md). **MCP Inspector is genuinely
      probe-verified** — re-probed 2026-12-24 at the 49-tool surface on SDK v2 (§4.5.1): 49 tools
      all carrying `outputSchema` and `annotations`, 24 marked disabled under `read-only`,
      a `tools/call` denial that names the cell and no environment variable, and a
      serialized payload of the size `gate:context` reports (77,840 B that day). The
      other three rows need a GUI client a human has to drive; every one of them is
      labelled `unverified` on that page rather than assumed working.*
- [ ] Scenario suite (walkthroughs A–C) green; ≥ 1 week dogfood without a P1 issue.
      *Scenario half first verified 2026-08-08; re-run 2026-08-30 as part of the delta
      audit — `node --test "build/test/scenarios/*.test.js"` → **13 tests, 13 pass,
      0 fail, 0 skipped**; re-run 2026-10-10 at the 42-tool surface → **14 tests,
      14 pass, 0 fail, 0 skipped**. The dogfood week is checkpoint H4 and is elapsed
      time, not work.*
- [x] `LICENSE`, `SECURITY.md`, privacy/data-handling statement, per-client setup
      docs, pricing warning — all published.
      *Verified 2026-08-07: MIT `LICENSE`, `SECURITY.md` disclosure policy,
      [12-privacy.md](12-privacy.md), per-client setup + pricing section in the
      README.*
- [x] CHANGELOG complete incl. "Platform changes absorbed"; token-file migration
      and tool-deprecation policies documented.
      *Verified 2026-08-07: the CHANGELOG carries its "Platform changes absorbed"
      section; migration rule at [05](05-testing-and-quality.md) §8.7, deprecation
      flow at §8.8.*
- [ ] Final platform fact-check (`llms.txt` + changelog) dated within release week.
      *By construction cannot be ticked early — it is dated work, part of H5.*
      *Pre-run 2026-10-01 ([reviews/11](reviews/11-platform-fact-check-2026-10-01.md)):
      three drifts fixed, and follows/likes/quote-posts on self-serve (F-5) still
      need a live check; the dated release-week run remains open.*
      *Pre-run 2026-11-15 ([reviews/12](reviews/12-platform-fact-check-2026-11-15.md)):
      rates and the 3M cap unchanged against OpenAPI 2.174 and the changelog to
      2026-11-10; one drift fixed (F-1: counts/all and usage are app-only bearer only,
      user search user-token only, mapped as AUTH-17); owner decisions OD-1–OD-7
      listed; the dated release-week run remains open.*
      *OD-1 resolved 2026-11-19 (Q05): credential-mode mismatches are refused locally
      in the registry, before the rate-limit preflight and the budget charge (AUTH-17
      `auth`, no request, no reservation); tools stay registered, `tools/list` +0 B.*
- [ ] npm provenance badge + MCP registry listing verified; `server.json` lockstep
      guard green. *Guard green: `npm run gate:manifest`
      (`scripts/server-json-guard.mjs`) verifies version lockstep across all three
      places, transport shape, credential marking, and that every advertised env var
      is one `src/core/config.ts` actually reads. Both machine legs are proven —
      `x-mcp-ai@0.8.0` published 2026-08-25 from `publish.yml` with `--provenance`,
      and `io.github.IvanBBaev/x-mcp-ai@0.8.0` listed on the MCP Registry
      2026-08-29 via `publish-mcp.yml` (backfill dispatch; listing verified
      against the registry read API, status `active`). What remains is 1.0.0
      itself: re-run the chain at the 1.0.0 tag, plus human verification that
      the listing renders the `isSecret` markers.*

## Human checkpoints

Five items on the list above cannot be closed by the build, because each needs an
account, a credit balance, a browser consent screen, or calendar time. They are
listed here with the exact steps so that "the rest is human work" is a short,
concrete list rather than an open question. Everything *not* in this section is
machine-verifiable and gated by `npm run check` plus the CI legs.

Order matters: **T-001 unblocks the CI legs**, which unblock everything else.

### H1 — T-001: npm name and provenance publish *(closed 2026-08-25)*

Status as of 2026-08-25: **closed**.

- **The npm name is owned.** `x-mcp-ai@0.8.0` was published 2026-08-25 from CI
  (tag `v0.8.0`) with `--provenance` and the `NPM_TOKEN` repository secret. The
  `0.0.1` placeholder step was skipped as overtaken by events — the name was
  claimed directly by the real release.
- **The full gate set now runs remotely.** The four-way `check` matrix incl.
  Windows, `audit`, `launcher-node12`, `tarball-smoke` and the drift gates are
  green on `main`, and the publish job re-ran the whole `check` gate via
  `prepublishOnly`.

Naming note: the repo is `x-mcp` and the npm package is `x-mcp-ai`. That is a legal
combination, and `server.json` now points `repository.url` at the repo that actually
exists. If the repo is renamed to match the package, `server.json` and the README
badges must be updated in the same change.

Done: 2026-08-25 — `x-mcp-ai@0.8.0` on npm with a provenance attestation, and the
full gate set green on `main`.

### H2 — T-132: live capture and fixture spot-check

Blocks: the COST-6 fixture (`test/fixtures/errors/403-billing-access-level.json`)
is marked `PROVISIONAL` — the real out-of-credits body is not publicly documented,
so it was reconstructed. Until it is captured once, the billing-error path is
tested against a guess.

Needs: the dedicated test account (never a personal one) and a real credit balance.
Spend rules are binding — see [05-testing-and-quality.md](05-testing-and-quality.md)
§6: ≤ 20 read units per run, no archive endpoints, cleanup in a `finally`.

Done when: the fixture's `_provenance` header records a real capture date instead of
`PROVISIONAL`, and the spot-checked read fixtures still match live response shapes.

How: [14-live-testing.md](14-live-testing.md) §6 walks the capture and the promotion
checklist, §5 the read spot-check.

### H3 — T-214 e2e: authorize → post → delete from a real client

Blocks: `test/scenarios/` covers the same call sequences over fixtures. That is a
different claim and must not be read as satisfying this line — it proves the tool
logic, not that a real client can drive a real OAuth 2.0 PKCE consent screen and
round-trip a real post.

1. `npx x-mcp-ai authorize` — complete the browser consent, confirm the token lands
   in the configured store (file or keychain).
2. From a real MCP client, with `X_MCP_POLICY=manage`: create a post, read it back,
   delete it.
3. Confirm the deletion, and that no draft or media artefact is left behind.

Done when: the round-trip succeeds from a client, not from a test harness.

How: [14-live-testing.md](14-live-testing.md) §4 — step 1 is the manual leg above;
the harness verifies its result rather than performing it, and covers steps 2-3.

### H4 — T-321: one dogfood week

Needs: seven days of ordinary use as a daily driver, no P1 issue. This is the one
checkpoint that cannot be compressed — it is calendar time by definition, and its
value is precisely that it is unhurried.

### H5 — T-322: the release itself

Walk the checklist above, bump the version everywhere it is written
(`package.json` + `package-lock.json`, `SERVER_VERSION` in `src/mcp/server.ts`, and
`server.json` — twice, at `version` and `packages[0].version`; the lockstep guard
enforces this), tag, let CI publish with `--provenance` and chain the MCP Registry
listing via `publish-mcp.yml` (both legs proven by `v0.8.0`), then verify the
listing renders the `isSecret` env markers.

### Client verification

The per-client "needs a human to verify" rows live in
[13-compatibility.md](13-compatibility.md) rather than being duplicated here — that
document is the matrix, this section is the sequence.

## Resolved open questions (from the old roadmap)

1. **Budget?** Yes — session-scoped **credit** budget in Phase 1, no API seeding
   (WP-0.1, WP-1.2).
2. **Denied tools?** Registered + annotated + no unlock hint for sensitive cells +
   `X_MCP_HIDE_DENIED=1` (WP-0.4; ratified over the architect's hide-by-default).
3. **OAuth1?** Phase 3, default **drop** unless a blocked use-case materializes
   (WP-3.6). **Resolved NO-GO 2026-07-31 (T-307)** —
   `docs/decisions/0001-oauth1-go-no-go.md`.
4. **npm name?** `x-mcp-ai` — owned and published; first release `0.8.0` on
   2026-08-25.

## Top risks

| Risk | Mitigation |
|---|---|
| Platform pricing/endpoints drift again mid-build | Standing rule 2 (per-boundary fact-check) + fixture provenance + CHANGELOG "Platform changes absorbed" |
| Refresh-rotation bug locks the dev account during Phase 2 | State machine specified before code (WP-0.2); two-process + kill-9 suite (WP-2.5); dedicated dev account, never a personal one |
| Pay-per-use makes live testing expensive | Live suite spend rules (≤ 20 reads, no archive endpoints); everything else on fixtures/MockAgent |
| Windows regressions land late | Windows CI leg + rotation tests on it from WP-1.1/WP-2.5, not a Phase-3 cleanup |
| Scope creep past the pinned 49 tools re-inflates agent context | Registry-as-data makes the count a tested number; new tools require a catalog row + phase tag first |
