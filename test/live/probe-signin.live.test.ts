// One-off questions about scopes and token revocation. GATED (`probe-signin` tier), and it needs
// a human at the browser: it signs in on its own and revokes that sign-in again.

import { LIVE, liveTest, runSignInProbes, withProbeSession } from './harness/index.js';

liveTest('live sign-in probes: the media scope, token revocation', 'probe-signin', async () => {
  await withProbeSession((prober, guard) =>
    runSignInProbes(prober, { account: LIVE.account, guard }),
  );
});
