// DRIFT-6 (docs/07-corner-cases.md, docs/05 §5): every success fixture conforms to the response
// schema X's OpenAPI document declares for its operation. Most fixtures are hand-written, so
// this is what keeps a made-up field or type out of the suite.
//
// The schemas come from test/schema/x-openapi-extract.json (scripts/fixtures-schema.mjs).
// Error bodies (`errors/`, `*/403-*.json`) are out of scope: several of
// the problem types they carry are not declared in the document.

import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join, sep } from 'node:path';
import { test } from 'node:test';

import { deviations, isRecord, readExtract, readJson, readOperations } from './helpers/schema.js';

const FIXTURES = join(process.cwd(), 'test', 'fixtures');

const operations = readOperations('fixture-operations.json');
const extract = readExtract();

/** DRIFT-5: the fixtures keep X's older names, the document declares only the newer ones. */
const RENAMED: Readonly<Record<string, string>> = {
  retweet_count: 'repost_count',
  tweet_count: 'post_count',
  total_tweet_count: 'total_post_count',
  referenced_tweets: 'referenced_posts',
  note_tweet: 'note_post',
  tweets: 'posts',
};

/**
 * Fields X's reference pages show and its OpenAPI document does not declare. An entry that no
 * longer deviates fails the test, so the list cannot outlive its reason.
 */
const KNOWN_DEVIATIONS: Readonly<Record<string, readonly string[]>> = {
  'graph/user-search-page.json': ['$.meta.result_count: undeclared'],
  'search/news-get.json': ['$.data.last_updated_at_ms: undeclared'],
};

/** The fixture as the document would spell it: newer names, current problem-type host. */
function modernize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(modernize);
  if (typeof value === 'string') {
    return value.replace(
      /^https:\/\/api\.twitter\.com\/2\/problems\//,
      'https://api.x.com/2/problems/',
    );
  }
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [RENAMED[key] ?? key, modernize(inner)]),
  );
}

function successFixtures(): string[] {
  return readdirSync(FIXTURES, { recursive: true, encoding: 'utf8' })
    .map((rel) => rel.split(sep).join('/'))
    .filter((rel) => rel.endsWith('.json') && !/^(errors|structured)\/|\/403-/.test(rel))
    .sort();
}

test('DRIFT-6: every success fixture names the operation it answers', () => {
  assert.deepEqual(successFixtures(), Object.keys(operations).sort());
});

for (const [fixture, operation] of Object.entries(operations)) {
  test(`DRIFT-6: ${fixture} conforms to ${operation}`, () => {
    const schema = extract.responses[operation];
    assert.ok(schema, `no schema for ${operation}: run scripts/fixtures-schema.mjs`);
    const body = readJson(join(FIXTURES, fixture)) as Record<string, unknown>;
    delete body['_provenance'];
    assert.deepEqual(
      deviations(extract, schema, modernize(body), '$'),
      KNOWN_DEVIATIONS[fixture] ?? [],
    );
  });
}

test('DRIFT-6: the checker reports a wrong type, a missing field and an undeclared field', () => {
  const schema = extract.responses['GET /2/users/{id}/bookmarks/folders'];
  assert.ok(schema);
  assert.deepEqual(deviations(extract, schema, { data: [{ id: 7, title: 'A' }] }, '$'), [
    '$.data[0].name: missing',
    '$.data[0].id: not string',
    '$.data[0].title: undeclared',
  ]);
});
