// AUTH-19 (docs/07 §2): a pair minted by a sign-in is stored under the refresh lock.

import test from 'node:test';
import assert from 'node:assert/strict';

import { persistNewGrant } from '../../../src/api/oauth2/grant.js';
import type { TokenPair, TokenStore } from '../../../src/core/ports.js';
import { inMemoryTokenStore } from '../../helpers/index.js';

const pair = (tag: string): TokenPair => ({
  access_token: `access-${tag}`,
  refresh_token: `refresh-${tag}`,
  obtained_at: 1,
  expires_in: 7200,
});

test('AUTH-19: a refresh that is running cannot overwrite the new grant', async () => {
  const store = inMemoryTokenStore(pair('old'));
  let finish!: () => void;
  const answered = new Promise<void>((resolve) => (finish = resolve));
  const refresh = store.withLock(async () => {
    await answered;
    await store.persist(pair('refreshed'));
  });
  const grant = persistNewGrant(store, pair('new'));
  finish();
  await Promise.all([refresh, grant]);
  assert.equal((await store.load())?.access_token, 'access-new');
});

test('AUTH-19: a lock that cannot be taken does not lose the grant', async () => {
  const inner = inMemoryTokenStore(null);
  const store: TokenStore = {
    load: () => inner.load(),
    persist: (p) => inner.persist(p),
    withLock: () => Promise.reject(new Error('lock held')),
  };
  await persistNewGrant(store, pair('new'));
  assert.equal((await inner.load())?.access_token, 'access-new');
});

test('AUTH-19: a failed write under the lock is reported, not tried again', async () => {
  let writes = 0;
  const store: TokenStore = {
    load: () => Promise.resolve(null),
    persist: () => {
      writes += 1;
      return Promise.reject(new Error('EROFS'));
    },
    withLock: (fn) => fn(),
  };
  await assert.rejects(persistNewGrant(store, pair('new')), /EROFS/);
  assert.equal(writes, 1);
});
