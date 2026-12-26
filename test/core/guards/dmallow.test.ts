// The DM recipient allowlist (docs/07 DMALLOW-*): the setting's syntax and what the list covers.
// The end-to-end half is test/mcp/dmallow.test.ts.

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseConfig } from '../../../src/core/config.js';
import { DM_ALLOW_MAX, parseDmAllow } from '../../../src/core/guards/dmallow.js';
import { refuseWrite } from '../../../src/core/guards/guard.js';
import { buildWriteGuards } from '../../../src/core/guards/index.js';
import { createResolveCache } from '../../../src/core/resolve.js';
import type { AnyToolDef } from '../../../src/core/tooldef.js';
import { dmTools, xDmSend } from '../../../src/tools/dm.js';
import { xPostCreate } from '../../../src/tools/posts.js';
import { userContextEnv } from '../../helpers/index.js';

const TEXT = 'do-not-repeat-me';

/** The refusal message for one send, or `undefined` when the list lets it through. */
function verdict(
  allow: string,
  target: { participant: string } | { conversation_id: string },
  { pin, known = [] }: { pin?: string; known?: readonly (readonly [string, string])[] } = {},
): string | undefined {
  const config = parseConfig(
    userContextEnv({
      X_MCP_DM_ALLOW: allow,
      ...(pin === undefined ? {} : { X_MCP_EXPECT_USER: pin }),
    }),
  );
  const resolveCache = createResolveCache();
  for (const [handle, id] of known) resolveCache.set({ handle, id });
  const refusal = refuseWrite(
    buildWriteGuards({ config }).filter((guard) => guard.id === 'dm-allow'),
    xDmSend,
    xDmSend.input.parse({ ...target, text: TEXT }),
    { estimate: { class: 'w:dm' }, resolveCache },
  );
  if (refusal === undefined) return undefined;
  assert.equal(refusal.id, 'dm-allow');
  assert.equal(refusal.error.kind, 'policy');
  assert.equal(refusal.error.fix, 'operator');
  assert.ok(!refusal.error.message.includes(TEXT), 'the message text is not repeated');
  assert.ok(!refusal.error.message.includes('X_MCP_'), 'no unlock hint on a DM cell');
  return refusal.error.message;
}

test('DMALLOW-1: the four entry forms, spaces, repeats and empty places', () => {
  const parsed = parseDmAllow(' 42, @Some_User ,77-42,, group:900,42,@some_user,42-77 ');
  assert.ok('list' in parsed);
  assert.deepEqual(parsed.list, {
    ids: new Set(['42']),
    handles: new Set(['some_user']),
    conversations: new Set(['42-77']),
    groups: new Set(['900']),
  });
  // Digits with an @ are a handle: X allows an all-digit one.
  const digits = parseDmAllow('@42');
  assert.ok('list' in digits && digits.list.handles.has('42') && digits.list.ids.size === 0);
});

test('DMALLOW-1: a malformed entry is named by position and not repeated', () => {
  const bad = [
    'some_user',
    '@',
    '@@a',
    '@sixteen_letters_',
    '-1',
    '1-2-3',
    '1'.repeat(21),
    'group:',
    'group:@a',
    'group:1-2',
    'GROUP:1',
    '42 77',
    'https://x.com/some_user',
  ];
  for (const entry of bad) {
    const parsed = parseDmAllow(`42,${entry}`);
    assert.ok('error' in parsed, entry);
    assert.match(parsed.error, /^X_MCP_DM_ALLOW entry 2 is not a numeric account id/);
    if (entry.length > 6) assert.ok(!parsed.error.includes(entry), entry);
  }
  assert.deepEqual(parseDmAllow(' , '), { error: 'X_MCP_DM_ALLOW has no entries' });
});

test('DMALLOW-1: the list holds at most 1000 entries', () => {
  const ids = Array.from({ length: DM_ALLOW_MAX + 1 }, (_, i) => String(i + 1));
  assert.ok('list' in parseDmAllow(ids.slice(1).join(',')));
  assert.deepEqual(parseDmAllow(ids.join(',')), {
    error: 'X_MCP_DM_ALLOW has 1001 entries; the most is 1000',
  });
});

test('DMALLOW-2: an id passes by id, a handle by handle in any case', () => {
  assert.equal(verdict('42', { participant: '42' }), undefined);
  for (const participant of ['some_user', '@SOME_user', 'https://x.com/Some_User']) {
    assert.equal(verdict('@some_USER', { participant }), undefined);
  }
  assert.match(verdict('42', { participant: '43' }) ?? '', /lacks this account's numeric id/);
  assert.match(verdict('@a', { participant: 'b' }) ?? '', /lacks this @handle/);
  // An all-digit handle and the same number as an id are two accounts.
  assert.ok(verdict('@42', { participant: '42' }));
  assert.ok(verdict('42', { participant: '@42' }));
});

test('DMALLOW-3: the other form passes only when this process already knows the pair', () => {
  const known = [['Some_User', '42']] as const;
  assert.ok(verdict('42', { participant: 'some_user' }));
  assert.equal(verdict('42', { participant: 'some_user' }, { known }), undefined);
  assert.ok(verdict('43', { participant: 'some_user' }, { known }));
  // A handle can move to another account, so a listed one never vouches for an id.
  assert.match(
    verdict('@some_user', { participant: '42' }, { known }) ?? '',
    /lacks this account's numeric id/,
  );
});

test('DMALLOW-4: a 1:1 conversation passes by its own id, in either order', () => {
  for (const conversation_id of ['42-77', '77-42']) {
    assert.equal(verdict('77-42', { conversation_id }), undefined);
  }
  assert.match(verdict('42-78', { conversation_id: '42-77' }) ?? '', /lacks this conversation id/);
  // A listed conversation covers a send that names it, not one that names the account.
  assert.ok(verdict('42-77', { participant: '77' }));
});

test('DMALLOW-4: a listed account opens its 1:1 conversation only under the account pin', () => {
  const to = (conversation_id: string) => ({ conversation_id });
  assert.ok(verdict('77', to('42-77')), 'no pin: the signed-in account is not known');
  assert.equal(verdict('77', to('42-77'), { pin: '42' }), undefined);
  assert.equal(verdict('77', to('77-42'), { pin: '42' }), undefined);
  assert.ok(verdict('42', to('42-77'), { pin: '42' }), 'only the own account is listed');
  assert.ok(verdict('77', to('77-88'), { pin: '42' }), 'the own account is not in it');
  assert.ok(verdict('77', to('42-77'), { pin: '@me_myself' }), 'the pinned id is not known');
  assert.equal(
    verdict('77', to('42-77'), { pin: '@me_myself', known: [['me_myself', '42']] }),
    undefined,
  );
});

test('DMALLOW-5: a group passes only as group:<id>', () => {
  assert.equal(verdict('group:900', { conversation_id: '900' }), undefined);
  assert.match(
    verdict('900', { conversation_id: '900' }, { pin: '42' }) ?? '',
    /lacks this group conversation, as group:<conversation id>/,
  );
  assert.ok(verdict('group:900', { participant: '900' }), 'a group entry is not an account');
});

test('DMALLOW-6: every write:dm tool is covered, one that names no recipient is refused', () => {
  const guard = buildWriteGuards({
    config: parseConfig(userContextEnv({ X_MCP_DM_ALLOW: '42' })),
  }).find(({ id }) => id === 'dm-allow');
  assert.ok(guard);
  assert.deepEqual(
    dmTools.filter((tool) => guard.applies(tool)).map((tool) => tool.name),
    ['x_dm_send'],
  );
  assert.equal(guard.applies(xPostCreate), false);
  const facts = { estimate: { class: 'w:dm' }, resolveCache: undefined } as const;
  for (const tool of [
    { ...xDmSend, outbound: undefined } as unknown as AnyToolDef,
    { ...xDmSend, outbound: () => ({ texts: [TEXT], urls: [], recipients: [] }) } as AnyToolDef,
  ]) {
    const refusal = refuseWrite([guard], tool, {}, facts);
    assert.match(refusal?.error.message ?? '', /does not say who would get the message/);
  }
  // Every recipient must be on the list, not just one of them.
  const both = {
    ...xDmSend,
    outbound: () => ({
      texts: [],
      urls: [],
      recipients: [
        { kind: 'id', id: '42' },
        { kind: 'id', id: '43' },
      ],
    }),
  } as unknown as AnyToolDef;
  assert.equal(refuseWrite([guard], both, {}, facts)?.id, 'dm-allow');
});
