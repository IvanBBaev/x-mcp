// One-off questions about clips and bulk bookmarks. GATED (`probe-write`
// tier). The clip and the bookmarks are deleted before the test ends (harness/cleanup.ts).

import { LIVE, runVideoProbes, liveTest, withProbeSession } from './harness/index.js';

liveTest('live video probes: clip and bulk bookmark', 'probe-write', async () => {
  await withProbeSession((prober) => runVideoProbes(prober, { account: LIVE.account }));
});
