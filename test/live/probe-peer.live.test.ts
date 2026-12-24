// One-off questions that touch a SECOND account: follow and direct message. GATED (`probe-peer`
// tier: X_MCP_LIVE_PEER names that account, and the policy must allow follows and messages).

import { LIVE, liveTest, runPeerProbes, withProbeSession } from './harness/index.js';

liveTest('live peer probes: follow, direct message with an image', 'probe-peer', async () => {
  await withProbeSession((prober) =>
    runPeerProbes(prober, { account: LIVE.account, peer: LIVE.peer }),
  );
});
