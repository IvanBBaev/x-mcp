// One-off questions that need a public post on the dedicated account. GATED (`probe-write` tier:
// everything the write e2e needs, X_MCP_LIVE_PROBE=1, and a policy that allows likes).
// Everything created is deleted before the test ends (harness/cleanup.ts).

import { LIVE, liveTest, runWriteProbes, withProbeSession } from './harness/index.js';

liveTest('live write probes: upload, AI label, reply, like, quote', 'probe-write', async () => {
  await withProbeSession((prober) => runWriteProbes(prober, { account: LIVE.account }));
});
