// Structured-output tests (T-310; docs/08 WP-3.8). The headline contract is REND-11:
// `structuredContent` and the text block are generated from the SAME render object, the
// per-tool `outputSchema` map covers every registered tool, and the schemas are PUBLIC
// API pinned by the contract fixture (test/fixtures/structured/output-schemas.json).
// Truthfulness is proven against REAL renderer output (core/render, api/ratelimit) using
// a minimal in-test JSON-Schema validator, and against the schemas the server actually
// SERVES over tools/list using the SDK's own Ajv validator (the one SDK clients use).

import test from 'node:test';
import assert from 'node:assert/strict';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';

import { createRateLimitTracker } from '../../src/api/ratelimit.js';
import { parseConfig } from '../../src/core/config.js';
import { ZERO_RESULTS_NOTE } from '../../src/core/render-shapes.js';
import { POST_INCLUDE_GROUPS, USER_INCLUDE_GROUPS } from '../../src/core/include/index.js';
import {
  buildPage,
  renderDmPage,
  renderList,
  renderListPage,
  renderPostPage,
  renderPosts,
  renderUserPage,
  renderUsers,
} from '../../src/core/render.js';
import type {
  RawDmEvent,
  RawList,
  RawListResponse,
  RawSingleResponse,
  RawTweet,
  RawUser,
} from '../../src/core/render.js';
import type { ResultMeta } from '../../src/core/tooldef.js';
import {
  TOOL_OUTPUT_SCHEMAS,
  assertOutputSchemaCoverage,
  renderStructuredResult,
  toolOutputSchema,
} from '../../src/mcp/structured.js';
import { renderCommunity } from '../../src/tools/communities.js';
import type { UsageReport } from '../../src/tools/usage.js';

import { composeServer } from '../helpers/compose.js';
import { loadFixture } from '../helpers/index.js';

const META: ResultMeta = { cost_usd: 0.005, session_total_usd: 0.015 };
/** The same block at the warn threshold: the optional field rides along undeclared too. */
const META_WARN: ResultMeta = { ...META, budget_warning: 'session credit 90% consumed' };

// --- The SERVED contract (Q09) -----------------------------------------------------
// `meta` is not declared in any outputSchema (review 13 c1); conformance of a result that
// carries it rests on the open schema root. Prove that against what tools/list really
// serves, with the validator SDK clients run on every structured result. Every opt-in package
// is on (Q84), so the opt-in tools are served and checked too.

async function servedOutputSchemas(): Promise<ReadonlyMap<string, Record<string, unknown>>> {
  const config = parseConfig({
    X_MCP_AUTH_MODE: 'app-only',
    X_MCP_BEARER_TOKEN: 'AAAA',
    X_MCP_PACKAGES: 'all',
  });
  const composition = composeServer(config);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'structured-test', version: '0.0.0' });
  await Promise.all([
    client.connect(clientTransport),
    composition.createServer().connect(serverTransport),
  ]);
  const { tools } = await client.listTools();
  await client.close();
  const served = new Map<string, Record<string, unknown>>();
  for (const tool of tools) {
    assert.ok(tool.outputSchema !== undefined, `${tool.name} serves no outputSchema`);
    served.set(tool.name, tool.outputSchema);
  }
  return served;
}

const SERVED = await servedOutputSchemas();
const AJV = new AjvJsonSchemaValidator();
/** Tools whose served schema accepted a real render carrying `meta` (coverage check below). */
const VALIDATED_WITH_META = new Set<string>();

// --- Minimal JSON-Schema validator ------------------------------------------------
// Supports exactly the subset the T-310 schemas use: type, enum, properties, required,
// items, additionalProperties (schema form), anyOf, and `#/$defs/...` refs resolved
// against the root schema. Returns a list of human-readable violations (empty = valid).

type Schema = Record<string, unknown>;

function hasType(value: unknown, type: string): boolean {
  switch (type) {
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    default:
      return false;
  }
}

function resolveRef(root: Schema, ref: string): Schema {
  assert.ok(ref.startsWith('#/$defs/'), `unsupported $ref form: ${ref}`);
  const defs = root['$defs'] as Record<string, Schema> | undefined;
  const target = defs?.[ref.slice('#/$defs/'.length)];
  assert.ok(target !== undefined, `unresolved $ref: ${ref}`);
  return target;
}

function validate(schema: Schema, value: unknown, root: Schema, path: string): string[] {
  if (typeof schema['$ref'] === 'string') {
    return validate(resolveRef(root, schema['$ref']), value, root, path);
  }
  if (Array.isArray(schema['anyOf'])) {
    const branches = schema['anyOf'].map((b) => validate(b as Schema, value, root, path));
    return branches.some((errs) => errs.length === 0) ? [] : [`${path}: no anyOf branch matched`];
  }

  const type = schema['type'];
  if (typeof type === 'string' && !hasType(value, type)) {
    return [`${path}: expected ${type}, got ${Array.isArray(value) ? 'array' : typeof value}`];
  }
  const errors: string[] = [];
  if (Array.isArray(schema['enum']) && !schema['enum'].includes(value)) {
    errors.push(`${path}: value ${JSON.stringify(value)} not in enum`);
  }

  if (type === 'object' && hasType(value, 'object')) {
    const obj = value as Record<string, unknown>;
    for (const key of (schema['required'] as readonly string[] | undefined) ?? []) {
      if (!(key in obj)) errors.push(`${path}.${key}: required property missing`);
    }
    const props = schema['properties'] as Record<string, Schema> | undefined;
    const additional = schema['additionalProperties'];
    for (const [key, child] of Object.entries(obj)) {
      const prop = props?.[key];
      if (prop !== undefined) {
        errors.push(...validate(prop, child, root, `${path}.${key}`));
      } else if (typeof additional === 'object' && additional !== null) {
        errors.push(...validate(additional as Schema, child, root, `${path}.${key}`));
      }
    }
  }
  if (type === 'array' && Array.isArray(value)) {
    const items = schema['items'];
    if (typeof items === 'object' && items !== null) {
      value.forEach((child, i) =>
        errors.push(...validate(items as Schema, child, root, `${path}[${i}]`)),
      );
    }
  }
  return errors;
}

/**
 * Render `{ data, summary?, meta }` through the REAL renderer and validate it — with the
 * in-test validator against the source schema, and with the SDK's Ajv validator against the
 * schema tools/list serves, once per `meta` variant (with and without `budget_warning`). The
 * second pass always carries a `summary`: the schemas declare neither (Q09, Q43).
 */
function assertConforms(toolName: string, data: unknown, summary?: string): void {
  const schema = toolOutputSchema(toolName);
  assert.ok(schema !== undefined, `no outputSchema for ${toolName}`);
  const served = SERVED.get(toolName);
  assert.ok(served !== undefined, `${toolName} is not served by tools/list`);
  const check = AJV.getValidator(served);
  for (const meta of [META, META_WARN]) {
    const digest = summary ?? (meta === META_WARN ? 'A digest.' : undefined);
    const rendered = renderStructuredResult(
      digest !== undefined ? { data, summary: digest, meta } : { data, meta },
    );
    const content = rendered.structuredContent as Record<string, unknown>;
    assert.equal(content['meta'], meta, `${toolName}: structuredContent must carry meta`);
    const root = schema as unknown as Schema;
    assert.deepEqual(validate(root, content, root, '$'), [], toolName);
    const verdict = check(content);
    assert.ok(verdict.valid, `${toolName} (served, Ajv): ${verdict.errorMessage ?? ''}`);
  }
  VALIDATED_WITH_META.add(toolName);
}

// --- REND-11: one render object, two views ----------------------------------------

test('REND-11: text block and structuredContent are built from the same render object', () => {
  const data = { items: [{ id: '1', author: '@a', text: 'hi' }] };
  const result = renderStructuredResult({ data, summary: '1 post(s)', meta: META });

  assert.equal(result.content.length, 1);
  const block = result.content[0];
  assert.ok(block !== undefined && block.type === 'text');
  // Verbatim parity: parsing the text yields exactly the structured payload.
  assert.deepEqual(JSON.parse(block.text), result.structuredContent);
  // Stronger than equality — IDENTITY: the structured view carries the very objects that
  // were serialized, so the two representations cannot diverge by construction (REND-11).
  const structured = result.structuredContent as Record<string, unknown>;
  assert.equal(structured['data'], data);
  assert.equal(structured['meta'], META);
  assert.equal(structured['summary'], '1 post(s)');
});

test('REND-11: optional summary is omitted (never null) in both views', () => {
  const result = renderStructuredResult({ data: { ok: true }, meta: META });
  const structured = result.structuredContent as Record<string, unknown>;
  assert.deepEqual(Object.keys(structured), ['data', 'meta']);
  const block = result.content[0];
  assert.ok(block !== undefined && block.type === 'text');
  assert.deepEqual(Object.keys(JSON.parse(block.text) as object), ['data', 'meta']);
});

test('REND-11: budget_warning in meta flows through the shared payload unchanged', () => {
  const result = renderStructuredResult({ data: {}, meta: META_WARN });
  const structured = result.structuredContent as { meta: ResultMeta };
  assert.equal(structured.meta.budget_warning, 'session credit 90% consumed');
  const block = result.content[0];
  assert.ok(block !== undefined && block.type === 'text');
  assert.deepEqual((JSON.parse(block.text) as { meta: ResultMeta }).meta, META_WARN);
});

// --- Coverage: every registered tool advertises a schema (fail-at-startup) --------

test('REND-11/T-310: every tool the real composition registers has an outputSchema', () => {
  const base = { X_MCP_AUTH_MODE: 'app-only', X_MCP_BEARER_TOKEN: 'AAAA' };
  const standard = composeServer(parseConfig(base)).registry.listForMcp();
  assert.equal(standard.length, 49, 'the standard packages register 49 tools');
  const names = composeServer(parseConfig({ ...base, X_MCP_PACKAGES: 'all' }))
    .registry.listForMcp()
    .map((tool) => tool.name);
  assert.equal(names.length, 54, 'every package, opt-in ones included, registers 54 tools');
  assertOutputSchemaCoverage(names); // must not throw
  for (const name of names) {
    const schema = toolOutputSchema(name);
    assert.ok(schema !== undefined, name);
    assert.equal(schema.type, 'object', `${name}: structuredContent must be an object`);
    assert.deepEqual(schema.required, ['data'], name);
    // Q09 (review 13 c1): `meta` is documented once (docs/03), not declared per tool, and the
    // root stays open so the `meta` every result carries still conforms.
    // Q43 (c2, c3): the same holds for `summary` and for what the raw branch is.
    assert.deepEqual(Object.keys(schema.properties ?? {}), ['data'], name);
    assert.ok(!JSON.stringify(schema).includes('raw: true'), `${name} describes the raw branch`);
    assert.ok(!('additionalProperties' in schema), `${name}: the envelope root must stay open`);
  }
});

test('T-310: assertOutputSchemaCoverage fails structurally for an unmapped tool', () => {
  assert.throws(
    () => assertOutputSchemaCoverage(['x_post_get', 'x_never_registered']),
    /no outputSchema for tool "x_never_registered" \(REND-11, T-310\)/,
  );
});

// --- Contract pin: the schemas are public API (semver) ----------------------------

test('T-310 contract pin: TOOL_OUTPUT_SCHEMAS matches the fixture baseline exactly', () => {
  const fixture = loadFixture<{ schemas: Record<string, unknown> }>(
    'structured/output-schemas.json',
  );
  const sorted = Object.fromEntries(
    Object.keys(TOOL_OUTPUT_SCHEMAS)
      .sort()
      .map((name) => [name, TOOL_OUTPUT_SCHEMAS[name]]),
  );
  // Output schemas are PUBLIC API (REND-11): any diff below is a semver-visible contract
  // change and must be intentional — update the fixture only in a reviewed change.
  assert.deepEqual(JSON.parse(JSON.stringify(sorted)), fixture.schemas);
});

test('T-310/T-313: schemas are deterministic, JSON-pure, deeply frozen, and budget-sized', () => {
  const first = JSON.stringify(TOOL_OUTPUT_SCHEMAS);
  assert.equal(JSON.stringify(TOOL_OUTPUT_SCHEMAS), first, 'serialization is deterministic');
  // JSON-pure: a stringify/parse round-trip loses nothing (no undefined/functions/dates).
  assert.deepEqual(JSON.parse(first), TOOL_OUTPUT_SCHEMAS);
  // Deep-frozen: the advertised contract cannot be mutated at runtime.
  const postGet = TOOL_OUTPUT_SCHEMAS['x_post_get'];
  assert.ok(postGet !== undefined);
  assert.ok(Object.isFrozen(TOOL_OUTPUT_SCHEMAS));
  assert.ok(Object.isFrozen(postGet));
  assert.ok(Object.isFrozen((postGet.properties as Record<string, unknown> | undefined)?.['data']));
  assert.throws(() => {
    (postGet as { type: string }).type = 'array';
  }, TypeError);
  // T-313 tripwire: the full schema payload lands in every tools/list response; keep the
  // serialized total under a hard ceiling so schema growth is a conscious decision. The
  // 41-tool Wave-3 map measures ~36 kB, so the ceiling is 49,152 (3 x 16,384);
  // shrinking it back down (listing pagination / schema slimming) is owned by T-313.
  assert.ok(first.length < 49152, `serialized schemas too large: ${first.length} bytes`);
});

// --- Truthfulness: REAL renderer output conforms to the advertised schemas --------

test('REND-11/REND-2/REND-7: a real partial batch render conforms to x_post_get', () => {
  const batch = renderPosts(loadFixture<RawListResponse<RawTweet>>('posts/partial-missing.json'));
  assert.ok(
    batch.missing !== undefined && batch.missing.length > 0,
    'fixture must exercise missing[]',
  );
  assertConforms('x_post_get', batch, '1 post(s)');
});

test('REND-11/REND-12: a batch render with every include group conforms to x_post_get', () => {
  const batch = renderPosts(
    loadFixture<RawListResponse<RawTweet>>('posts/poll.json'),
    POST_INCLUDE_GROUPS,
  );
  assert.ok(batch.items[0]?.extra !== undefined, 'fixture must exercise extra');
  assertConforms('x_post_get', batch, '2 post(s)');
});

test('REND-11: a real batch user render conforms to x_user_get', () => {
  assertConforms(
    'x_user_get',
    renderUsers(loadFixture<RawListResponse<RawUser>>('users/two-by-id.json')),
    '2 user(s)',
  );
});

test('REND-11/REND-12: a user render with every include group conforms to x_user_get', () => {
  const batch = renderUsers(
    loadFixture<RawListResponse<RawUser>>('users/relationship.json'),
    USER_INCLUDE_GROUPS,
  );
  assert.ok(batch.items[0]?.extra !== undefined, 'fixture must exercise extra');
  assertConforms('x_user_get', batch, '2 user(s)');
});

test('REND-11/REND-5: real search pages (full and zero-result) conform to x_search_recent', () => {
  const page = renderPostPage(loadFixture<RawListResponse<RawTweet>>('search/recent-page.json'));
  assert.equal(page.next_token, 'abc');
  assertConforms('x_search_recent', page, '3 result(s), more available.');

  const empty = renderPostPage(loadFixture<RawListResponse<RawTweet>>('search/recent-empty.json'));
  assert.equal(empty.note, ZERO_RESULTS_NOTE);
  assertConforms('x_search_recent', empty);
});

test('REND-11/REND-2: a paged render carrying missing[] still conforms to the page schemas', () => {
  const errorsOnly = {
    errors: [{ title: 'Not Found Error', resource_id: '7', detail: 'gone' }],
  };
  const posts = renderPostPage(errorsOnly);
  assert.equal(posts.missing?.length, 1, 'fixture must exercise missing[] on a page');
  assertConforms('x_timeline_user', posts, '0 result(s).');
  assertConforms('x_followers_list', renderUserPage(errorsOnly));
  assertConforms('x_lists_owned', renderListPage(errorsOnly));
  assertConforms('x_dm_events_list', renderDmPage(errorsOnly));
});

test('REND-11: the same page shape conforms to all three timeline schemas', () => {
  const page = renderPostPage(loadFixture<RawListResponse<RawTweet>>('search/recent-page.json'));
  for (const name of ['x_timeline_home', 'x_timeline_mentions', 'x_timeline_user']) {
    assertConforms(name, page);
  }
});

test('REND-9/REND-10: the raw-mode envelope conforms via the anyOf raw branch', () => {
  const raw = loadFixture<object>('search/recent-page.json');
  assertConforms('x_search_recent', raw, '3 raw result(s).');
  assertConforms('x_post_get', raw);
  assertConforms('x_post_counts_recent', raw);
});

test('REND-11: a real rate-limit tracker snapshot conforms to x_rate_limit_status', () => {
  const tracker = createRateLimitTracker({ now: () => 0 });
  tracker.record(
    'tweets#app',
    { 'x-rate-limit-limit': '15', 'x-rate-limit-remaining': '0', 'x-rate-limit-reset': '900' },
    429,
  );
  const status = tracker.status();
  assert.equal(status.buckets.length, 1);
  assertConforms('x_rate_limit_status', status, 'rate-limit: 1 bucket(s) tracked');
  // WRATE-11: the operator's caps ride along undeclared.
  assertConforms('x_rate_limit_status', { ...status, write_limits: [{ remaining: 1 }], note: '' });
});

test('REND-11/AUTH-15: the degraded app-only auth report conforms to x_auth_status', () => {
  assertConforms(
    'x_auth_status',
    {
      auth_mode: 'app-only',
      scopes: [],
      availability: ['app+user', 'app-only'],
      policy: { preset: 'read-only', cells: { 'read:content': true, 'write:content': false } },
      api_version: '2.175',
      note: 'app-only: user-context tools are unavailable',
    },
    'auth: app-only',
  );
});

test('REND-11/POST-5/COST-4: write-tool result shapes conform to their schemas', () => {
  assertConforms('x_post_create', {
    id: '111',
    url: 'https://x.com/i/status/111',
    note: 'URL post priced higher (COST-4).',
  });
  // POST-5: idempotent delete reports success with already_deleted.
  assertConforms('x_post_delete', {
    id: '111',
    deleted: true,
    already_deleted: true,
    note: 'The post was already gone.',
  });
  assertConforms('x_like_set', {
    post_id: '1',
    url: 'https://x.com/i/status/1',
    action: 'like',
    liked: true,
  });
  assertConforms('x_repost_set', {
    post_id: '1',
    url: 'https://x.com/i/status/1',
    action: 'unrepost',
    reposted: false,
  });
  assertConforms('x_bookmark_set', {
    post_id: '1',
    url: 'https://x.com/i/status/1',
    action: 'add',
    bookmarked: true,
  });
  // Q46: a bulk add answers per post, with the failed ones in the undeclared `missing`.
  assertConforms('x_bookmark_set', {
    action: 'add',
    items: [{ post_id: '1', url: 'https://x.com/i/status/1', bookmarked: true }],
    missing: [{ id: '2', reason: 'not-found' }],
  });
});

// --- Truthfulness: Wave-3 tools (graph, lists, media, dm, archive) ----------------

test('REND-11: a real user page conforms to every user-page tool schema', () => {
  const page = renderUserPage(loadFixture<RawListResponse<RawUser>>('graph/followers-page.json'));
  for (const name of [
    'x_followers_list',
    'x_following_list',
    'x_user_search',
    'x_list_members',
    'x_list_followers', // Q90, the opt-in lists-extras package
  ]) {
    assertConforms(name, page);
    // REND-9/REND-10: the raw envelope conforms via the anyOf raw branch.
    assertConforms(name, loadFixture<object>('graph/followers-page.json'));
  }
  // REND-5 degraded page: a follower carrying only an id still renders and conforms.
  assertConforms(
    'x_followers_list',
    renderUserPage(loadFixture<RawListResponse<RawUser>>('graph/followers-degraded.json')),
  );
});

test('REND-11: real list renders conform to x_list_get and x_lists_owned', () => {
  const single = loadFixture<RawSingleResponse<RawList>>('lists/single.json');
  assertConforms('x_list_get', renderList(single.data ?? {}, single.includes), 'List.');
  assertConforms('x_list_get', single); // raw mode: the exact envelope
  const owned = renderListPage(loadFixture<RawListResponse<RawList>>('lists/owned-page.json'));
  assertConforms('x_lists_owned', owned, '2 result(s).');
});

test('REND-11/DM-3: real DM pages (full and minimized) conform, and NO raw branch exists', () => {
  const res = loadFixture<RawListResponse<RawDmEvent>>('dm/events-page.json');
  const full = renderDmPage(res, ['X returns at most the last 30 days of DM events.']);
  assert.ok(full.items.length > 0 && full.items[0]?.text !== undefined);
  // DM-3 default mode strips bodies/media down to ids, timestamps, and participants.
  const minimized = {
    ...full,
    items: full.items.map(({ id, sender, created_at, conversation_id }) => ({
      id,
      sender,
      ...(created_at !== undefined ? { created_at } : {}),
      ...(conversation_id !== undefined ? { conversation_id } : {}),
    })),
  };
  for (const name of [
    'x_dm_events_list',
    'x_dm_conversation_events_list',
    'x_dm_participant_events_list',
  ]) {
    assertConforms(name, full, '2 DM event(s), more available.');
    assertConforms(name, minimized);
    // DM-3: the DM reads have no raw option, so the schema advertises NO anyOf raw branch.
    const schema = toolOutputSchema(name) as unknown as Schema;
    const dataSchema = (schema['properties'] as Record<string, Schema>)['data'];
    assert.ok(dataSchema !== undefined && !('anyOf' in dataSchema), `${name}: no raw branch`);
  }
});

test('REND-11: real archive renders conform to x_search_archive and x_post_counts_archive', () => {
  const page = renderPostPage(loadFixture<RawListResponse<RawTweet>>('archive/archive-page.json'));
  assertConforms('x_search_archive', page);
  assertConforms('x_search_archive', loadFixture<object>('archive/archive-page.json')); // raw
  assertConforms('x_post_counts_archive', {
    counts: [{ start: '2014-06-20T00:00:00.000Z', end: '2014-06-21T00:00:00.000Z', count: 17 }],
    total: 17,
    next_token: '1dr8',
  });
  assertConforms('x_post_counts_archive', loadFixture<object>('archive/counts-archive.json'));
});

test('REND-11: Wave-3 write confirmations conform to their schemas', () => {
  // pending_follow appears only for protected targets; both variants must conform.
  assertConforms('x_follow_set', { user_id: '34', action: 'follow', following: true });
  assertConforms('x_follow_set', {
    user_id: '34',
    action: 'follow',
    following: false,
    pending_follow: true,
  });
  assertConforms('x_mute_set', { user_id: '12', action: 'unmute', muting: false });
  assertConforms('x_block_set', { user_id: '12', action: 'block', blocking: true });
  assertConforms('x_list_create', { list_id: '190', name: 'AI builders', private: false });
  assertConforms('x_list_update', { list_id: '190', updated: true });
  assertConforms('x_list_delete', { list_id: '190', deleted: true });
  assertConforms('x_list_member_set', {
    list_id: '190',
    user_id: '101',
    action: 'add',
    is_member: true,
  });
  assertConforms('x_list_follow_set', { list_id: '190', action: 'follow', following: true });
  assertConforms('x_list_pin_set', { list_id: '190', action: 'unpin', pinned: false });
  // DRIFT-1: a bare 2xx send confirmation carries no ids — both variants must conform.
  assertConforms('x_dm_send', { sent: true, conversation_id: '9-777', event_id: '19' });
  assertConforms('x_dm_send', { sent: true });
});

test('MEDIA-8: upload receipts accept post and direct message media but reject unsupported categories', () => {
  const receipt = {
    media_id: '7100',
    processing_state: 'succeeded',
    size_bytes: 12_345,
    segments: 1,
  };
  for (const prefix of ['tweet', 'dm']) {
    for (const [kind, media_type] of Object.entries({
      image: 'image/png',
      gif: 'image/gif',
      video: 'video/mp4',
    })) {
      assertConforms('x_media_upload', {
        ...receipt,
        media_type,
        media_category: prefix + '_' + kind,
      });
    }
  }

  const schema = SERVED.get('x_media_upload');
  assert.ok(schema !== undefined);
  const data = { ...receipt, media_type: 'video/mp4', media_category: 'amplify_video' };
  assert.equal(AJV.getValidator(schema)({ data, meta: META }).valid, false);
});

test('REND-11/MEDIA-3: media upload and status result shapes conform', () => {
  assertConforms('x_media_upload', {
    media_id: '7100',
    media_key: '3_7100',
    processing_state: 'pending',
    media_type: 'video/mp4',
    media_category: 'tweet_video',
    size_bytes: 9_500_000,
    segments: 2,
    expires_after_secs: 86_400,
    alt_text_set: true,
  });
  // Image FINALIZE without processing_info: only the always-present fields.
  assertConforms('x_media_upload', {
    media_id: '7100',
    processing_state: 'succeeded',
    media_type: 'image/png',
    media_category: 'tweet_image',
    size_bytes: 12_345,
    segments: 1,
  });
  assertConforms('x_media_status', {
    media_id: '7100',
    processing_state: 'in_progress',
    progress_percent: 45,
    check_after_secs: 10,
  });
  assertConforms('x_media_status', { media_id: '7100', processing_state: 'succeeded' });
});

test('REND-11/Q09: the remaining reads and writes conform with meta attached', () => {
  // Post pages: bookmarks and list timelines share the timeline page shape (and raw branch).
  const page = renderPostPage(loadFixture<RawListResponse<RawTweet>>('search/recent-page.json'));
  for (const name of ['x_bookmarks_list', 'x_list_timeline']) {
    assertConforms(name, page);
    assertConforms(name, loadFixture<object>('search/recent-page.json'));
  }
  assertConforms('x_post_hide_reply', {
    post_id: '1',
    url: 'https://x.com/i/status/1',
    action: 'hide',
    hidden: true,
  });
  // A full thread, and a mid-thread failure (`ok: false` + `failed_at`).
  assertConforms('x_thread_create', {
    ok: true,
    posts: [
      { id: '1', url: 'https://x.com/i/status/1' },
      { id: '2', url: 'https://x.com/i/status/2' },
    ],
  });
  assertConforms('x_thread_create', {
    ok: false,
    posts: [{ id: '1', url: 'https://x.com/i/status/1' }],
    failed_at: 1,
  });
  // Q14: the three send tools also return the dry-run preview shape.
  const preview = {
    dry_run: true,
    requests: [{ method: 'POST', path: '/2/tweets', body: { text: 'hi' } }],
    cost_usd: 0.015,
    session_total_usd: 0.015,
  };
  for (const name of ['x_post_create', 'x_thread_create', 'x_dm_send']) {
    assertConforms(name, preview, 'Dry run: 1 request previewed.');
    assertConforms(name, {
      ...preview,
      requests: [
        { method: 'GET', path: '/2/x', query: { a: '1' } },
        { method: 'POST', path: '/2/y' },
      ],
      budget_warning: 'near cap',
      note: 'placeholder ids',
    });
  }
  const usage: UsageReport = {
    platform: { project_id: '1', posts_read: 125_000, cap: 2_000_000, percent_used: 6.3 },
    session_budget: { spent_usd: 0.02, mode: 'warn', by_tool: { x_post_get: 0.02 } },
    note: 'platform = X read counts; session_budget = local estimate.',
  };
  assertConforms('x_usage_get', usage, 'usage report');
  // Q15: the persisted ledger block, with and without operator caps.
  assertConforms(
    'x_usage_get',
    {
      ...usage,
      spend_ledger: {
        mode: 'hard',
        day: {
          period: '2026-11-26',
          spent_usd: 0.75,
          limit_usd: 1,
          remaining_usd: 0.25,
          percent_used: 75,
        },
        month: { period: '2026-11', spent_usd: 4.5 },
        note: 'The persisted spend ledger is unavailable (EACCES).',
      },
    },
    'usage report with spend_ledger',
  );
  // Q19: the write-rate block (undeclared field of an open root, like spend_ledger).
  const limit = {
    scope: 'write:dm',
    window: 'day',
    period: '2026-11-29',
    limit: 5,
    used: 1,
    remaining: 4,
    resets_at: '2026-11-30T00:00:00.000Z',
  };
  assertConforms(
    'x_usage_get',
    {
      ...usage,
      write_limits: {
        hour: { period: '2026-11-29T12', total: 1, by_cell: { 'write:dm': 1 }, resets_at: 'x' },
        day: { period: '2026-11-29', total: 1, by_cell: {}, resets_at: 'y' },
        limits: [limit],
        note: 'The write-rate counter is unavailable (EIO).',
      },
    },
    'usage report with write_limits',
  );
  for (const name of ['x_post_create', 'x_thread_create', 'x_dm_send']) {
    assertConforms(name, { ...preview, write_limits: [limit] }, 'Dry run with write_limits.');
  }
  assertConforms('x_usage_get', loadFixture<object>('usage/usage-tweets.json')); // raw
});

// --- The validator has teeth (guards the truthfulness tests above) ----------------

test('T-310: the in-test validator rejects non-conforming payloads', () => {
  const like = TOOL_OUTPUT_SCHEMAS['x_like_set'] as unknown as Schema;
  const bad = renderStructuredResult({
    data: { post_id: '1', url: 'u', action: 'smash', liked: 'yes' },
    meta: META,
  }).structuredContent;
  const errors = validate(like, bad, like, '$');
  assert.ok(
    errors.some((e) => e.includes('not in enum')),
    'enum violation must be caught',
  );
  assert.ok(
    errors.some((e) => e.includes('expected boolean')),
    'type violation must be caught',
  );

  // A payload missing the required `data` envelope field must fail for every tool.
  const create = TOOL_OUTPUT_SCHEMAS['x_post_create'] as unknown as Schema;
  assert.ok(
    validate(create, { meta: META }, create, '$').some((e) =>
      e.includes('$.data: required property missing'),
    ),
  );
  // The SDK's Ajv validator on the SERVED schema has teeth too: the bad payload above fails.
  const servedLike = SERVED.get('x_like_set');
  assert.ok(servedLike !== undefined);
  assert.equal(AJV.getValidator(servedLike)(bad).valid, false);
  // Non-object data fails BOTH anyOf branches (compact and raw) of a raw-capable tool.
  const postGet = TOOL_OUTPUT_SCHEMAS['x_post_get'] as unknown as Schema;
  const scalarData = renderStructuredResult({ data: 42, meta: META }).structuredContent;
  assert.ok(
    validate(postGet, scalarData, postGet, '$').some((e) => e.includes('no anyOf branch')),
    'scalar data must fail every anyOf branch',
  );
  // The batch schema's $ref chain resolves and enforces item shapes: validate the COMPACT
  // branch alone (the raw branch deliberately accepts any object — REND-9/REND-10).
  const dataSchema = (postGet['properties'] as Record<string, Schema>)['data'];
  assert.ok(dataSchema !== undefined);
  const compactBranch = (dataSchema['anyOf'] as Schema[])[0];
  assert.ok(compactBranch !== undefined);
  assert.ok(
    validate(compactBranch, { items: [{ id: '1', author: '@a' }] }, postGet, '$.data').some((e) =>
      e.includes('.text: required property missing'),
    ),
    'a compact post without text must not conform to the compact branch',
  );
});

// --- Q10: bookmark folders (docs/07 BKF) ------------------------------------------

test('REND-11/Q10: bookmark folder pages, raw envelopes and the create result conform', () => {
  // Folder pages: the user-named folders carry the untrusted note; a mid-stream page has a
  // cursor. Folder posts are ids only, with no note (BKF-1).
  assertConforms(
    'x_bookmark_folders_list',
    buildPage([{ id: '1', name: 'Reading list' }], { untrusted: true, nextToken: 'n' }),
  );
  assertConforms('x_bookmark_folders_list', buildPage([], { untrusted: true }));
  assertConforms('x_bookmark_folders_list', loadFixture<object>('bookmarks/folders.json'));
  assertConforms(
    'x_bookmark_folder_posts',
    buildPage([{ id: '1460323737035677698', url: 'https://x.com/i/status/1460323737035677698' }], {
      untrusted: false,
    }),
  );
  assertConforms('x_bookmark_folder_posts', loadFixture<object>('bookmarks/folder-posts.json'));
  assertConforms(
    'x_bookmark_folder_create',
    { folder_id: '1146654567674912771', name: 'Reading list' },
    'Created bookmark folder "Reading list" (id 1146654567674912771).',
  );
  // DRIFT-1 fallback (BKF-5): the 201 lacked data, so the id is unknown.
  assertConforms('x_bookmark_folder_create', { folder_id: '', name: 'Later' });
});

// --- Q11: news (docs/07 §18 NEWS) ----------------------------------------------------

test('REND-11/Q11: news pages, single stories and their raw envelopes conform', () => {
  const story = {
    id: '1989418137272422538',
    name: 'Open-source model release draws developer attention',
    summary: 'Developers on X are discussing a newly released open-weight model.',
    category: 'Technology',
    updated_at: '2026-11-20T09:15:00.000Z',
    post_ids: ['1989400000000000001'],
  };
  // NEWS-1: an unpaginated page of stories, always with the untrusted note.
  assertConforms('x_news_search', buildPage([story], { untrusted: true }));
  assertConforms('x_news_search', buildPage([], { untrusted: true }));
  assertConforms('x_news_search', loadFixture<object>('search/news-search.json'));
  // A sparse story (DRIFT-1) keeps only its id.
  assertConforms('x_news_get', { id: '1989418137272422539' });
  assertConforms('x_news_get', story);
  assertConforms('x_news_get', loadFixture<object>('search/news-get.json'));
});

// --- Q88: communities (docs/07 §44 COMM) ---------------------------------------------

test('REND-11/Q88: community pages, single communities and their raw envelopes conform', () => {
  const community = renderCommunity({
    id: '1497665467432206336',
    name: 'Open Source Builders',
    member_count: 48211,
    access: 'Public',
    join_policy: 'Open',
    is_private: false,
    created_at: '2022-02-26T20:31:07.000Z',
  });
  assertConforms(
    'x_community_search',
    buildPage([community], { untrusted: true, nextToken: 'next-page' }),
  );
  assertConforms('x_community_search', buildPage([], { untrusted: true }));
  assertConforms('x_community_search', loadFixture<object>('communities/search-page.json'));
  // A drifted record (DRIFT-1) keeps only its id.
  assertConforms('x_community_get', renderCommunity({}));
  assertConforms('x_community_get', community);
  assertConforms('x_community_get', loadFixture<object>('communities/get.json'));
});

// --- Q89: dm-extras (docs/07 §45 DMX) -----------------------------------------------

test('REND-11/Q89: group-create receipts, their dry runs and delete answers conform', () => {
  const group = loadFixture<{ data: { dm_conversation_id: string; dm_event_id: string } }>(
    'dm/group-created.json',
  );
  assertConforms('x_dm_group_create', {
    created: true,
    conversation_id: group.data.dm_conversation_id,
    event_id: group.data.dm_event_id,
  });
  // DRIFT-1: a 2xx without the ids still reports the create.
  assertConforms('x_dm_group_create', { created: true });
  assertConforms('x_dm_group_create', {
    dry_run: true,
    requests: [
      { method: 'POST', path: '/2/dm_conversations', body: { conversation_type: 'Group' } },
    ],
    cost_usd: 0.015,
    session_total_usd: 0.015,
  });
  assertConforms('x_dm_event_delete', { event_id: '1900000000000000104', deleted: true });
  assertConforms('x_dm_event_delete', { event_id: '1900000000000000104', deleted: false });
});

// --- Q12: articles (docs/07 §19 ART) -------------------------------------------------

test('REND-11/Q12: article draft and publish results conform', () => {
  const draft = loadFixture<{ data: { id: string; title: string } }>('posts/article-draft.json');
  assertConforms('x_article_draft_create', {
    article_id: draft.data.id,
    title: draft.data.title,
    note: 'The draft is private.',
  });
  // DRIFT-1: a degraded 201 without a body still renders the required keys.
  assertConforms('x_article_draft_create', { article_id: '', title: 'Untitled' });
  const published = loadFixture<{ data: { post_id: string } }>('posts/article-publish.json');
  assertConforms('x_article_publish', {
    article_id: draft.data.id,
    post_id: published.data.post_id,
    url: `https://x.com/i/status/${published.data.post_id}`,
  });
});

// --- Q09: every served schema accepted a real render that carries meta ------------
// Runs last (node:test runs a file's top-level tests in order): every tool the server
// serves must have gone through `assertConforms` above at least once.

test('Q09/REND-11: real structuredContent with meta conforms to EVERY served outputSchema', () => {
  assert.equal(SERVED.size, 54);
  const unchecked = [...SERVED.keys()].filter((name) => !VALIDATED_WITH_META.has(name)).sort();
  assert.deepEqual(unchecked, [], 'tools with no real-render conformance check');
});
