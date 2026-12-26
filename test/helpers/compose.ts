// The composed server every test starts from. The production default reads the pause flag from
// the user's config directory, so a test that used it would fail while the person at this
// machine has writes paused. Here writes are not paused unless a test passes `readPause`.
// ESLint keeps the direct import of `composeServer` out of the other tests.
//
// Not in the barrel: most tests need no composition, and this import loads the whole server.

import { composeServer as composeProduction } from '../../src/mcp/compose.js';
import type { ComposeOverrides, Composition } from '../../src/mcp/compose.js';
import type { Config } from '../../src/core/config.js';

export function composeServer(config: Config, overrides: ComposeOverrides = {}): Composition {
  return composeProduction(config, {
    ...overrides,
    readPause: overrides.readPause ?? (() => undefined),
  });
}
