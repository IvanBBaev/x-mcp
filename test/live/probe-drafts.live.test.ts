// One-off questions about the draft endpoints and what they cost. GATED (`probe-write`
// tier). The drafts it creates are deleted before the test ends (harness/cleanup.ts).

import { LIVE, runDraftProbes, liveTest, withProbeSession } from './harness/index.js';

liveTest('live draft probes: create, list, refuse, delete', 'probe-write', async () => {
  await withProbeSession((prober) => runDraftProbes(prober, { account: LIVE.account }));
});
