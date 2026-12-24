// One-off read questions about the X API. GATED (`probe` tier: X_MCP_LIVE_PROBE=1).
// The probes live in harness/probes.ts, where test/live/probes.test.ts drives them offline.

import { liveTest, runReadProbes, withProbeSession } from './harness/index.js';

liveTest('live read probes', 'probe', async () => {
  await withProbeSession(runReadProbes);
});
