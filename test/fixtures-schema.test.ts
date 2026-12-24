// DRIFT-6 (docs/07-corner-cases.md, docs/05 §5): every success fixture conforms to the response
// schema X's OpenAPI document declares for its operation. Most fixtures are hand-written, so
// this is what keeps a made-up field or type out of the suite.
//
// The schemas come from test/schema/x-openapi-extract.json (scripts/fixtures-schema.mjs).
// Error bodies (`errors/`, `*/403-*.json`) are out of scope: several of
// the problem types they carry are not declared in the document.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { test } from 'node:test';

interface Schema {
  readonly $ref?: string;
  readonly type?: string;
  readonly nullable?: boolean;
  readonly required?: readonly string[];
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly additionalProperties?: boolean;
  readonly items?: Schema;
  readonly oneOf?: readonly Schema[];
  readonly enum?: readonly unknown[];
  readonly pattern?: string;
  readonly minItems?: number;
  readonly maxItems?: number;
}

interface Extract {
  readonly version: string;
  readonly responses: Readonly<Record<string, Schema>>;
  readonly schemas: Readonly<Record<string, Schema>>;
}

const FIXTURES = join(process.cwd(), 'test', 'fixtures');
const SCHEMA_DIR = join(process.cwd(), 'test', 'schema');

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

const operations = readJson(join(SCHEMA_DIR, 'fixture-operations.json')) as Record<string, string>;
const extract = readJson(join(SCHEMA_DIR, 'x-openapi-extract.json')) as Extract;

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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

function hasType(type: string, value: unknown): boolean {
  switch (type) {
    case 'object':
      return isRecord(value);
    case 'array':
      return Array.isArray(value);
    case 'integer':
      return Number.isInteger(value);
    case 'number':
    case 'string':
    case 'boolean':
      return typeof value === type;
    default:
      throw new Error(`unknown schema type "${type}"`);
  }
}

/** Every way `value` departs from `schema`, as `path: reason`. */
function deviations(declared: Schema, value: unknown, path: string): string[] {
  if (declared.$ref !== undefined) {
    const target = extract.schemas[declared.$ref];
    if (target === undefined) throw new Error(`extract lacks schema "${declared.$ref}"`);
    return deviations(target, value, path);
  }
  if (value === null) return declared.nullable === true ? [] : [`${path}: null`];
  if (declared.oneOf !== undefined) {
    const branches = declared.oneOf.map((branch) => deviations(branch, value, path));
    if (branches.some((found) => found.length === 0)) return [];
    return [`${path}: matches no oneOf branch`];
  }
  if (declared.type !== undefined && !hasType(declared.type, value)) {
    return [`${path}: not ${declared.type}`];
  }
  const found: string[] = [];
  if (declared.enum !== undefined && !declared.enum.includes(value)) {
    found.push(`${path}: not in enum`);
  }
  if (typeof value === 'string' && declared.pattern !== undefined) {
    if (!new RegExp(declared.pattern).test(value)) found.push(`${path}: breaks pattern`);
  }
  if (Array.isArray(value)) {
    if (value.length < (declared.minItems ?? 0)) found.push(`${path}: too few items`);
    if (value.length > (declared.maxItems ?? Infinity)) found.push(`${path}: too many items`);
    const { items } = declared;
    if (items !== undefined) {
      value.forEach((item, i) => found.push(...deviations(items, item, `${path}[${i}]`)));
    }
  }
  if (isRecord(value)) {
    // Sparse `public_metrics` are deliberate: the compactors must not assume presence (DRIFT-1).
    if (!path.endsWith('.public_metrics')) {
      for (const name of declared.required ?? []) {
        if (value[name] === undefined) found.push(`${path}.${name}: missing`);
      }
    }
    // An object declared without properties is opaque: the document says nothing about it.
    const { properties } = declared;
    if (properties !== undefined) {
      for (const [name, inner] of Object.entries(value)) {
        const property = properties[name];
        if (property !== undefined) found.push(...deviations(property, inner, `${path}.${name}`));
        else if (declared.additionalProperties !== true) {
          found.push(`${path}.${name}: undeclared`);
        }
      }
    }
  }
  return found;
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
    assert.deepEqual(deviations(schema, modernize(body), '$'), KNOWN_DEVIATIONS[fixture] ?? []);
  });
}

test('DRIFT-6: the checker reports a wrong type, a missing field and an undeclared field', () => {
  const schema = extract.responses['GET /2/users/{id}/bookmarks/folders'];
  assert.ok(schema);
  assert.deepEqual(deviations(schema, { data: [{ id: 7, title: 'A' }] }, '$'), [
    '$.data[0].name: missing',
    '$.data[0].id: not string',
    '$.data[0].title: undeclared',
  ]);
});
