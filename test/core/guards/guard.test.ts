// The write check contract (docs/07 GUARD-*): the runner, the index builder and `outbound` of
// the tools that declare it; for lists, folders and media see secrets.test.ts. The end-to-end half
// is test/mcp/guards.test.ts.

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseConfig } from '../../../src/core/config.js';
import { budgetError, policyError, XError } from '../../../src/core/errors.js';
import { refuseWrite } from '../../../src/core/guards/guard.js';
import type { WriteFacts, WriteGuard } from '../../../src/core/guards/guard.js';
import { WRITE_GUARDS, buildWriteGuards } from '../../../src/core/guards/index.js';
import { createResolveCache } from '../../../src/core/resolve.js';
import type { AnyToolDef } from '../../../src/core/tooldef.js';
import { xDmSend } from '../../../src/tools/dm.js';
import { xArticleDraftCreate, xPostCreate, xThreadCreate } from '../../../src/tools/posts.js';
import { userContextEnv } from '../../helpers/index.js';

const SECRET = 'do-not-repeat-me';
const KNOWN = { estimate: { class: 'w:post' }, resolveCache: undefined } as const;

function guard(id: string, check: WriteGuard['check'], applies = true): WriteGuard {
  return { id, applies: () => applies, check };
}

function outboundOf(tool: AnyToolDef, raw: unknown): unknown {
  return tool.outbound?.(tool.input.parse(raw));
}

test('GUARD-1: checks run in list order, only where they apply, and the first refusal wins', () => {
  const ran: string[] = [];
  const passing = (id: string, applies = true): WriteGuard =>
    guard(id, () => void ran.push(id), applies);
  const refusing = (id: string): WriteGuard =>
    guard(id, () => {
      ran.push(id);
      return policyError('Not today.');
    });
  assert.equal(refuseWrite([passing('a')], xPostCreate, {}, KNOWN), undefined);
  ran.length = 0;
  const refusal = refuseWrite(
    [passing('skipped', false), passing('a'), refusing('b'), refusing('c')],
    xPostCreate,
    {},
    KNOWN,
  );
  assert.equal(refusal?.id, 'b');
  assert.deepEqual(ran, ['a', 'b']);
});

test('GUARD-2: the refusal keeps the kind and data of the check and gains its id', () => {
  const error = budgetError('Too dear.', { retryable: true, fix: 'agent', data: { cap: 3 } });
  const refusal = refuseWrite([guard('max-cost', () => error)], xPostCreate, {}, KNOWN);
  assert.equal(refusal?.error.kind, 'budget');
  assert.equal(refusal.error.retryable, true);
  assert.equal(refusal.error.fix, 'agent');
  assert.deepEqual(refusal.error.data, { cap: 3, check: 'max-cost' });
  assert.equal(
    refusal.error.message,
    'Refused by the local write check "max-cost": Too dear. Nothing was sent or charged.',
  );
});

test('GUARD-3: a check that throws or answers nonsense refuses the call and drops the text', () => {
  const boom = (): never => {
    throw new Error(SECRET);
  };
  const broken: readonly WriteGuard[] = [
    guard('broken', boom),
    { id: 'broken', applies: boom, check: () => undefined },
    guard('broken', () => Promise.resolve(undefined) as unknown as undefined),
    guard('broken', () => null as unknown as undefined),
    guard('broken', (_tool, _input, facts) => void facts.outbound),
  ];
  const tool: AnyToolDef = { ...xPostCreate, outbound: boom };
  for (const check of broken) {
    const refusal = refuseWrite([check], tool, {}, KNOWN);
    assert.ok(XError.is(refusal?.error));
    assert.equal(refusal.error.kind, 'policy');
    assert.equal(refusal.error.data.check, 'broken');
    assert.match(refusal.error.message, /"broken": The check failed to run/);
    assert.ok(!refusal.error.message.includes(SECRET));
    assert.equal(refusal.error.cause, undefined);
  }
});

test('GUARD-4: outbound is computed once, on first use, and is absent when not declared', () => {
  let computed = 0;
  const value = { texts: ['a'], urls: [], recipients: [] };
  const tool: AnyToolDef = {
    ...xPostCreate,
    outbound: () => {
      computed += 1;
      return value;
    },
  };
  const seen: WriteFacts['outbound'][] = [];
  const reads = guard('reads', (_tool, _input, facts) => void seen.push(facts.outbound));
  refuseWrite([guard('blind', () => undefined)], tool, {}, KNOWN);
  assert.equal(computed, 0);
  refuseWrite([reads, { ...reads, id: 'again' }], tool, {}, KNOWN);
  assert.equal(computed, 1);
  assert.deepEqual(seen, [value, value]);

  const without: { outbound?: unknown } & typeof xPostCreate = { ...xPostCreate };
  delete without.outbound;
  refuseWrite([reads], without, {}, KNOWN);
  assert.equal(seen[2], undefined);
  assert.equal(seen.length, 3);
});

test('GUARD-4: a check gets the price and the handles already resolved', () => {
  const resolveCache = createResolveCache();
  const estimate = { class: 'w:post', usd: 0.2 } as const;
  const checks = [
    guard('facts', (_tool, input, facts) => {
      assert.deepEqual(input, { text: 'x' });
      assert.equal(facts.estimate, estimate);
      assert.equal(facts.resolveCache, resolveCache);
      return undefined;
    }),
  ];
  assert.equal(
    refuseWrite(checks, xPostCreate, { text: 'x' }, { estimate, resolveCache }),
    undefined,
  );
});

test('GUARD-5: the builder keeps the order, drops guards that are off and refuses a bad id', () => {
  const deps = { config: parseConfig(userContextEnv({})) };
  assert.deepEqual(buildWriteGuards(deps), [], 'nothing configured, nothing runs');
  const make = (id: string) => () => guard(id, () => undefined);
  const built = buildWriteGuards(deps, [make('b-2'), () => undefined, make('a')]);
  assert.deepEqual(
    built.map((g) => g.id),
    ['b-2', 'a'],
  );
  assert.throws(() => buildWriteGuards(deps, [make('a'), make('a')]), /duplicate write guard/);
  for (const id of ['', 'Has Space', '-a', 'a-', '1a']) {
    assert.throws(() => buildWriteGuards(deps, [make(id)]), /malformed write guard/);
  }
  assert.ok(Array.isArray(WRITE_GUARDS));
});

test('GUARD-6: outbound carries every text, the priced URLs and the recipient', () => {
  assert.deepEqual(
    outboundOf(xPostCreate, {
      text: 'see https://a.example/x and b.example',
      poll: { options: ['c.example', 'no'], duration_minutes: 60 },
    }),
    {
      texts: ['see https://a.example/x and b.example', 'c.example', 'no'],
      urls: ['https://a.example/x', 'b.example'],
      recipients: [],
    },
  );
  assert.deepEqual(outboundOf(xThreadCreate, { posts: ['one', { text: 'two a.example' }] }), {
    texts: ['one', 'two a.example'],
    urls: ['a.example'],
    recipients: [],
  });
  assert.deepEqual(
    outboundOf(xArticleDraftCreate, { title: 'T a.example', blocks: [{ text: 'B b.example' }] }),
    {
      texts: ['T a.example', 'B b.example'],
      urls: ['a.example', 'b.example'],
      recipients: [],
    },
  );
});

test('GUARD-6: a DM names its one recipient in the form the caller used', () => {
  const recipients = (target: object): unknown =>
    (outboundOf(xDmSend, { text: 'hi a.example', ...target }) as { recipients: unknown })
      .recipients;
  assert.deepEqual(recipients({ participant: '777' }), [{ kind: 'id', id: '777' }]);
  assert.deepEqual(recipients({ participant: '@Bob' }), [{ kind: 'handle', handle: 'Bob' }]);
  assert.deepEqual(recipients({ conversation_id: ' 1-2 ' }), [{ kind: 'conversation', id: '1-2' }]);
  assert.deepEqual(outboundOf(xDmSend, { media_id: '9', participant: '777' }), {
    texts: [],
    urls: [],
    recipients: [{ kind: 'id', id: '777' }],
  });
  // Past the schema, an unnameable target must not read as "no recipient".
  assert.throws(() => xDmSend.outbound?.({ text: 'hi', participant: 'me' }));
});
