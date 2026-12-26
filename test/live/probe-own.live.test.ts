// One-off questions about the account's own numbers and what reading them costs. GATED (`probe-write`
// tier). The one post it creates is deleted before the test ends (harness/cleanup.ts).

import { LIVE, runOwnProbes, liveTest, withProbeSession } from './harness/index.js';

liveTest(
  'live own-data probes: private metrics, analytics, followers, articles',
  'probe-write',
  async () => {
    await withProbeSession((prober) => runOwnProbes(prober, { account: LIVE.account }));
  },
);
