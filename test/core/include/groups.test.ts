// The `include` contract (Q48, docs/07 REND-12): rules every group obeys, checked over the
// index so a new group is covered by its line there, and the shared request/render helpers.

import test from 'node:test';
import assert from 'node:assert/strict';

import { renderExtra, widenQuery } from '../../../src/core/include/group.js';
import {
  POST_INCLUDE_GROUPS,
  USER_INCLUDE_GROUPS,
  describeInclude,
  selectGroups,
} from '../../../src/core/include/index.js';

test('REND-12: every group has a unique name, a description and something to request', () => {
  for (const groups of [POST_INCLUDE_GROUPS, USER_INCLUDE_GROUPS]) {
    const names = groups.map((group) => group.name);
    assert.equal(new Set(names).size, names.length);
    for (const group of groups) {
      assert.match(group.name, /^[a-z]+(_[a-z]+)*$/);
      assert.ok(describeInclude(groups).includes(`${group.name} (${group.adds})`));
      assert.ok(Object.values(group.request).flat().length > 0, `${group.name} requests nothing`);
    }
  }
});

test('REND-12: every group leaves a resource that has none of its fields untouched', () => {
  assert.equal(renderExtra(POST_INCLUDE_GROUPS, { id: '1', text: 'hi' }, undefined), undefined);
  assert.equal(renderExtra(USER_INCLUDE_GROUPS, { id: '1', name: 'A' }, undefined), undefined);
});

test('REND-12: widenQuery appends to a list, starts a missing one, and repeats nothing', () => {
  const base = { expansions: 'author_id', 'user.fields': 'name' };
  assert.deepEqual(widenQuery(base, []), base);
  assert.deepEqual(
    widenQuery(base, [
      { request: { expansions: ['author_id', 'x'] } },
      { request: { expansions: ['x', 'y'], 'poll.fields': ['a', 'b'] } },
    ]),
    { expansions: 'author_id,x,y', 'user.fields': 'name', 'poll.fields': 'a,b' },
  );
  assert.equal(base.expansions, 'author_id', 'the input query is not mutated');
});

test('REND-12: each named group is selected once, in list order', () => {
  const groups = [{ name: 'a' }, { name: 'b' }];
  assert.deepEqual(selectGroups(groups, ['b', 'a', 'b']), groups);
  assert.deepEqual(selectGroups(groups, []), []);
  assert.deepEqual(selectGroups(groups, undefined), []);
});
