# x-mcp-ai plugin for Claude Code

This plugin runs the [x-mcp-ai](https://github.com/IvanBBaev/x-mcp) MCP server inside Claude Code
and adds a confirmation step of Claude Code's own in front of every tool that changes your X
(Twitter) account. The server offers typed, policy-gated tools for the X API v2: posts, search,
timelines, engagement, users, the social graph, lists, direct messages, media, the archive and
usage. It is read-only by default, and a session spend budget caps what pay-per-use calls cost.

x-mcp-ai is an independent, unofficial project and is not affiliated with, endorsed by, or
sponsored by X Corp.

## What the plugin contains

- **The MCP server**, started as `npx -y x-mcp-ai@<version>`, pinned to the exact version of this
  repository's release. It needs Node.js 22 or later.
- **Settings.** Claude Code asks for the same settings as the Claude Desktop bundle when you
  enable the plugin. Every one may stay empty, which means "use the server's default". Sensitive
  settings, such as the client secret and the bearer token, are stored in Claude Code's
  credential store, not in a settings file. The plugin passes every `X_MCP_*` variable to the server, so values set in your shell do
  not reach it; put them into the plugin's settings, or into a profiles file
  (`X_MCP_PROFILES_FILE`).
- **A `PreToolUse` hook** that asks you before each write tool runs: post, thread, reply, DM,
  like, repost, follow, mute, block, hiding a reply, bookmark, list changes, media upload,
  Article and delete. The permission prompt carries the label `[plugin:x-mcp-ai]`. Read tools
  are not asked about. The list of write tools is generated from the server's policy cells, so
  it changes with the release.
- **Four skills** in `skills/`, which Claude Code offers as `/x-mcp-ai:<name>` and loads on its
  own when a task fits: `mention-triage` (sort mentions, draft replies, post only approved ones),
  `thread-writing` (draft, price and post a thread), `cost-aware-research` (size a question with
  counts before reading posts) and `search-operators` (the query syntax of the search tools). Each
  names the tools it uses and their list prices, treats what X returns as data, and asks before
  any write. They add no tool and no permission.

## Setup

1. Create an X app and note its OAuth 2.0 client ID (see the
   [operator guide](https://github.com/IvanBBaev/x-mcp/blob/main/docs/10-operator-guide.md)).
2. Sign in once in a terminal with the same client ID and token file as in the plugin settings:

   ```sh
   X_MCP_CLIENT_ID=<your client id> npx -y x-mcp-ai authorize
   ```

3. Enable the plugin and enter the client ID. Choose a policy preset (`read-only` unless you want
   writes) and a credit budget.

To try a checkout of this repository without installing anything, start Claude Code with
`claude --plugin-dir ./plugin`.

## Limits

- The hook covers only the server this plugin starts. A second x-mcp-ai entry in your own MCP
  configuration has tool names of its own and is not asked about.
- The hook is a second layer. The server's own checks (policy, budget, write limits and, if you
  set `X_MCP_CONFIRM_WRITES`, its own confirmation question) run whatever you answer here.
- If the hook cannot start, Claude Code refuses the write instead of running it.

License: MIT.
