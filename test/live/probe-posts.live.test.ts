// One-off questions about how posts are accepted, refused and charged. GATED (`probe-write`
// tier). Every post it creates is deleted before the test ends (harness/cleanup.ts).

import { LIVE, runPostProbes, liveTest, withProbeSession } from './harness/index.js';

liveTest(
  'live posting probes: idempotency key, duplicate, cashtags, edit',
  'probe-write',
  async () => {
    await withProbeSession((prober) => runPostProbes(prober, { account: LIVE.account }));
  },
);
