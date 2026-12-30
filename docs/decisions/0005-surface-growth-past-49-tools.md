# 0005 — How the tool surface grows past 49 tools

## Status

**Accepted 2026-12-30** by the owner; built as queue Q84. Proposed 2026-12-27 (queue Q52). Every
byte figure below was measured on 2026-12-27 at `main` fefb951, on the gate's own configuration
(app-only, all availability classes, hide-denied off).

The owner's answers to [Questions for the owner](#questions-for-the-owner):

- **Q-1:** yes, option (a): `X_MCP_PACKAGES`, with new packages off by default. "Full surface"
  in the 1.0 checklist now means "the default set is listed, everything catalogued is
  buildable".
- **Q-2:** the setting only adds opt-in packages; it never narrows the standard set. `auth`
  therefore always stays on, with the other eleven standard packages.
- **Q-3:** `all` gets its own context cap, enforced in the gate.
- **Q-4:** `x_api_request` (option (b)) stays `GET` only, with no way to widen it, and is
  deferred: it is not built now.
- **Q-5:** a call to a tool of a disabled package is refused, saying its package is not
  enabled, with no unlock hint to the model (no setting name, command or syntax; docs/04 §3,
  SEC-F10).

What Q84 built differs from the sketch under (a) in two places, both following the answers: the
setting has no `default` keyword and does not take standard package names (Q-2), and a call to
an off package's tool is refused as not enabled instead of `Unknown tool` (Q-5).

## Context

**Where the budget stands.** `tools/list` lists 49 tools in 12 packages. The worst case is the
`read-only` preset:

| Measure | Now | Cap | Free |
| --- | ---: | ---: | ---: |
| Wire size | 76,597 B | 80,000 B | 3,403 B |
| Model-visible view (name, description, inputSchema, `annotations.title`) | 41,705 B | 44,000 B | 2,295 B |
| Tool count | 49 | baseline 49 | — |

A mean tool costs 1,563 B wire and 851 B model-visible. So about **two more tools** fit, and
then the surface is full again. This is the same position [0002](0002-remaining-catalogued-tools.md)
reached at 41 tools, and [review 13](../reviews/13-context-budget-headroom-2026-11-19.md) reached
at 42. The hygiene trims of review 13 (H1, H2, c1, c2, c3) have all landed. What review 13
kept in reserve is either risky (description trims, review 13 §4.3) or not available in MCP
(cross-tool `$ref`).

**What is outside the surface.** X's OpenAPI document (version 2.175, fetched 2026-12-27) has
284 operations. The server calls 62 of them (`test/schema/request-operations.json`). Of the 222
it does not call, 107 are `GET`:

| OpenAPI tag | `GET` operations not called |
| --- | ---: |
| Broadcasts | 17 |
| Stream (long-lived connections) | 17 |
| Users (blocking, muting, liked posts, list memberships, affiliates, public keys, …) | 13 |
| Chat | 11 |
| Posts (single post, quotes, reposts, liking users, analytics, drafts) | 7 |
| Media (library, analytics, Amplify) | 7 |
| Spaces | 6 |
| Calls | 4 |
| Account and Account Activity | 4 |
| Trends, Compliance, Community Notes | 3 each |
| Webhooks, Direct Messages, Communities | 2 each |
| Usage (`/2/usage/credits`), Lists, General, Connections, Bots, Activity | 1 each |

Several of them were cut by [0002](0002-remaining-catalogued-tools.md) for lack of room, not for
lack of use. The docs/08 owner list already names two candidates (the credit balance and trends).

**What the OpenAPI document does and does not carry.** For each operation it gives the method,
the path, the parameters, the request body, the response schema, the accepted auth schemes and
the OAuth 2.0 scopes. It carries **no price, no rate limit and no availability class**: none
of its 284 operations has an extension for them (the only `x-` key on an operation is
`x-twitter-streaming`, on 15). The pricing page ([docs.x.com, fetched 2026-12-27](https://docs.x.com/x-api/getting-started/pricing.md))
prices reads per resource for posts, users, DM events, follows, lists, Spaces, Communities,
Notes, likes, mutes and blocks, plus a per-request row for trends. It has no row that names
Broadcasts, Calls, Chat reads, media or post analytics, compliance, webhooks, connections or
bots.

**What the clients enforce.** From review 13 §2 (e) and the gate's `CLIENT_TOOL_LIMITS`: VS Code
and Copilot allow 128 tools per request across all servers; Cursor has a historic, unconfirmed
community figure of 40; Claude Code defers tool definitions and loads only names upfront. The
gate already warns that 49 is above 40.

## Options

### (a) Packages off by default: `X_MCP_PACKAGES`

The default set stays today's 12 packages. A new package ships **off by default** and is
registered only when the operator names it. This is review 13 §2 (d1) and its open question 5.

**Measured.**

- The default payload does not move: a new package costs **0 B** on both caps and 0 on the
  count baseline.
- An operator who turns a package on pays its own bytes. Today's packages, for scale (wire /
  model-visible, one separator each):

  | Package | Tools | Wire | Model-visible |
  | --- | ---: | ---: | ---: |
  | `lists` | 10 | 12,080 B | 6,789 B |
  | `posts` | 7 | 11,660 B | 7,353 B |
  | `engagement` | 7 | 8,902 B | 5,059 B |
  | `graph` | 6 | 8,295 B | 4,457 B |
  | `timelines` | 3 | 7,705 B | 3,439 B |
  | `dm` | 4 | 7,625 B | 4,470 B |
  | `search` | 4 | 6,590 B | 3,513 B |
  | `archive` | 2 | 4,215 B | 2,335 B |
  | `media` | 2 | 2,802 B | 1,848 B |
  | `usage` | 1 | 2,580 B | 836 B |
  | `auth` | 2 | 2,233 B | 830 B |
  | `users` | 1 | 1,899 B | 765 B |

- If the setting may also narrow the default, it doubles as a tool-count valve: the default
  without `lists` is 39 tools and 64,517 B, under the Cursor figure.

**What changes.**

- **Config.** One setting through the settings ledger (`core/config.ts`, `.env.example`,
  `server.json`, `manifest.json`, docs/02, docs/10, README). Values: a comma list of package
  names; the keyword `default` for today's 12; `all`. Unset means `default`. An unknown package
  name stops startup with the list of valid names, like an unknown preset.
- **Registry.** No change. The filter runs in `mcp/compose.ts`, next to the availability filter,
  which already drops tools before registration (docs/01 §3.3). A tool in an off package is not
  listed and not callable; a call gets the same `Unknown tool` refusal as an
  availability-gated tool. `ToolDef` does not change: the package is the module that builds the
  tool (docs/02 §3), and compose knows which factory it called.
- **Gates.** `scripts/context-gate.mjs` measures the default set against both caps and the
  count baseline, as today, and prints one more line for `all`. Whether `all` gets a cap of its
  own is question Q-3.
- **docs:gen.** The surface is built with `all`, so the catalogue and `docs/reference/tools.md`
  keep listing every tool, and the drift check "every catalogued tool is registered" keeps
  holding. Each package gets a "default" or "opt-in" mark; the count lines say "N tools in M
  packages, K by default". The `server.json` description quotes the default figures.
- **Presets and `X_MCP_HIDE_DENIED`.** Unchanged and orthogonal. The package filter runs first
  and decides what exists; the preset decides what is allowed; hide-denied decides whether a
  denied tool is listed. A preset never turns a package on.
- **Elsewhere.** A prompt is listed only when its tools are registered. `doctor` prints the
  enabled packages, and its scope check (granted scopes against the policy) counts only the
  registered tools. `x-mcp-ai call` sees the same set as the server.

**Risks.**

- An off-by-default tool is used less. [0002](0002-remaining-catalogued-tools.md) option 4 said
  so, and it holds: the operator has to know the package exists. The README and `init` have to
  name the opt-in packages.
- A second configuration to test. The gate and one composed-server test per opt-in package
  cover it.
- "Full surface" in the 1.0 checklist and [0002](0002-remaining-catalogued-tools.md) changes
  meaning: from "everything listed by default" to "everything catalogued is buildable, the
  default set is listed". That is the owner's call (Q-1).

**Unlocks.** Any number of new curated packages, each hand-written with its own policy cell,
cost class, availability class, compact render and fixtures, as every tool is today. The cost
per package is the work, not the budget.

**Effort.** M: config, one filter, the gate line, docs:gen, docs, tests.

### (b) One governed passthrough tool: `x_api_request`

One tool takes `{method, path, query, body}` and calls any operation in a table built from
X's OpenAPI document. An operation that is not in the table is refused locally. Every string in
the answer goes through the sanitizer.

**Measured.** A modelled definition in the house style (description, a four-value `method`
enum, a `path` pattern, a loose `query` and `body`, `page_token`, a loose output with `data`,
the operation and the price):

| Variant | Wire | Model-visible |
| --- | ---: | ---: |
| `GET` only, under `read-only` | 1,293 B | 1,049 B |
| `GET`, `POST`, `PUT`, `DELETE`, with the `read-only` suffix | 1,348 B | 1,104 B |
| `GET` only, with the 107 paths as an enum instead of a pattern | 4,085 B | 3,841 B |

The path enum does not fit the model-visible headroom. The table therefore has to live in the
server, and the model learns the paths from X's documentation, not from the schema.

**What changes.**

- **Build-time table.** A script reads a pinned copy of the OpenAPI document and writes a
  machine-owned module: method and path template → parameters, body schema, auth schemes,
  scopes. The policy cell, the cost class and unit, the availability class and the rate-limit
  bucket are not in the document; they come from a hand-written overlay per tag or path family.
  An operation without an overlay row is not in the table. The request-contract check
  (docs/07 DRIFT-7) then covers the table by construction.
- **Registry and `ToolDef`.** Today a tool has one static policy cell, one availability class,
  one scope set, one credential mode, one rate-limit bucket (`TOOL_BUCKETS`) and static
  annotations. Only the cost is resolved per call. The passthrough needs all of them per call:
  `GET /2/dm_events/{event_id}` is `read:dm`, which no preset allows, while `GET /2/spaces/search`
  is `read:content`. That is a change to the frozen `ToolDef` contract (docs/02 §5) and to
  the policy, budget, rate-limit, credential, audit and confirmation gates. The static cell
  only decides the listing: the tool is listed as allowed when one of its reachable cells is
  allowed.
- **Refusal before the charge.** The method, the path and every query name and value are checked
  against the table in the zod schema (a refinement over the table), so a wrong path costs
  nothing. The budget reserves the worst case before the call: the page size times the unit
  price, as the whole-page reservation does today.
- **Writes.** The write checks read what leaves the machine through `outbound(input)`. For an
  arbitrary body the server cannot tell which fields are text, URLs or recipients, so the secret
  scan, the URL rule and the DM allowlist cannot hold. Writes through the passthrough would
  bypass them. This design therefore offers `GET` only, with no setting that widens it (Q-4).
- **Output.** A loose `data` object: the API envelope, size-capped and sanitized like the `raw`
  branch (REND-10), with no compact render. Paging names differ by operation (`next_token`,
  `pagination_token`), so the tool returns X's `meta` and the agent pages.
- **Gates and docs.** +1 tool on the count baseline, the measured bytes on both caps. docs:gen
  lists one tool; a generated page lists the table. Presets and hide-denied work per call
  instead of per tool, which docs/04 §3.3 has to say.

**Risks.**

- **Injection reach (docs/04 T4).** A prompt-injected agent can reach every operation the preset
  allows, not only the curated ones. Under `GET` only that is a read, which costs money and
  context but sends nothing.
- **Price.** Operations without a published price have to be refused or priced at an assumed
  rate. Per-resource counting has to work on every response shape. A wrong overlay row
  under-charges silently, which is the failure the budget exists to prevent.
- **Result size.** Uncompacted envelopes are the larger context cost over a session; the curated
  tools exist to avoid them.
- **Quality.** The model has to know the path and the parameter names. A wrong guess is
  refused for free, but the agent needs X's documentation at hand, and the tool cannot say which
  fields are worth requesting.
- **Maintenance.** The overlay has to follow X's pricing and availability pages by hand, outside
  the OpenAPI drift check.

**Unlocks.** About 90 read operations (the 107 minus the 17 streams) in one slot, with the
policy, budget, rate guard and audit of the curated tools, but without their renders.

**Effort.** L: the table and its generator, the overlay, the per-call gates, the frozen-contract
change, a test per gate, the docs.

### (c) Stay at two more tools

Nothing changes. The 3,403 B wire and 2,295 B model-visible fit one or two hand-written tools
(the docs/08 list names the credit balance and trends), and then the surface is closed. Every
later tool needs a trim elsewhere or a raised cap, decided one at a time, as in
[0002](0002-remaining-catalogued-tools.md).

**Effort.** None now.

### Not exclusive

(b) can ship later as one opt-in package under (a). It then costs 0 B on the default payload, and
only operators who ask for the long tail carry its bytes and its risks.

## Recommendation

**(a) now; (b) only as an opt-in package on top of (a), and only for a named use case; (c) not
as the long-term answer.**

- (a) keeps every guarantee a tool has today: a static cell, a price, a compact render, a typed
  output, fixtures. It needs no registry change and no frozen-contract change. It is the
  mechanism review 13 already named, and the availability filter already works this way.
- (b) trades the curated surface for coverage. Its writes cannot meet the write checks, and its
  reads depend on a hand-kept price overlay. As an opt-in package it does no harm to operators
  who do not ask for it.
- (c) only postpones the question by two tools.

## Questions for the owner

- **Q-1 (the decision).** (a), (b), (c), or (a) with (b) as an opt-in package? With (a),
  "full surface" in the 1.0 checklist means "the default set is listed, everything catalogued is
  buildable".
- **Q-2.** May `X_MCP_PACKAGES` also narrow the default set (for example for a client with a
  tool cap), or only add opt-in packages? Should `auth` always stay on, since it reports the
  account and the limits?
- **Q-3.** Does the `all` line of the gate get its own cap, or is it reported only?
- **Q-4.** If (b) is built: `GET` only with no way to widen it, as proposed, or a write path
  later, accepting that the write checks cannot see inside its body?
- **Q-5.** Is "unknown tool" the right answer for a call to an off package, or should the refusal
  name the package? Naming it tells the agent what to ask the human to turn on, which docs/04
  Appendix A scenario C argues against for sensitive cells.

## If accepted

The build is a separate queue item. It states its byte delta (0 B on the default set for (a)),
adds docs/07 cases with tests (unknown package, off package not listed and not callable, prompt
hidden, the gate's `all` line), updates the settings ledger, docs/04 §3, the README and the
CHANGELOG, and adds a docs/08 note.

## Sources

- X's OpenAPI document, version 2.175: <https://api.x.com/2/openapi.json> (fetched 2026-12-27).
- X API pricing: <https://docs.x.com/x-api/getting-started/pricing.md> (fetched 2026-12-27).
- [Review 13](../reviews/13-context-budget-headroom-2026-11-19.md) §1.3, §2 (d) and (e), §6 Q5
  and Q6; [0002](0002-remaining-catalogued-tools.md); docs/01 §3.3; docs/02 §3 and §5; docs/04
  §2 (T4), §3.3 and Appendix A.
- `scripts/context-gate.mjs` for the method: the composed server over an in-memory transport,
  UTF-8 bytes of the `tools/list` result. The modelled tool was measured the same way, as one
  more element of the captured list.
