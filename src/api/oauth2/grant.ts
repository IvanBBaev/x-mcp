// Storing a pair that a sign-in has just minted (`authorize` and the in-session sign-in).

import type { TokenPair, TokenStore } from '../../core/ports.js';

/**
 * Persist a new grant under the refresh lock, so a refresh of the previous pair that is
 * running in this or another process finishes first and cannot overwrite the new one
 * (AUTH-19). When the lock cannot be taken the pair is stored without it: its authorization
 * code is spent, so refusing here would lose the grant.
 */
export async function persistNewGrant(store: TokenStore, pair: TokenPair): Promise<void> {
  let locked = false;
  try {
    await store.withLock(async () => {
      locked = true;
      await store.persist(pair);
    });
  } catch (err) {
    if (locked) throw err;
    await store.persist(pair);
  }
}
