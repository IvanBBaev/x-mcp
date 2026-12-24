// One-off questions about the names of fields and expansions. GATED (`probe` tier); reads only.

import { liveTest, runNameProbes, withProbeSession } from './harness/index.js';

liveTest('live name probes: older and newer field names', 'probe', async () => {
  await withProbeSession(runNameProbes);
});
