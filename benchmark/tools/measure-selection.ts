import type { Page } from 'playwright';
import type {} from './fixtures/targeted-execution.ts';

// Medians of paired trials on the same page. Never sample allocations or
// force collection while timing. Heap deltas are V8 bytes, excluding native DOM.
export async function measureSelection(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  async function heap() {
    await cdp.send('HeapProfiler.collectGarbage');
    await cdp.send('HeapProfiler.collectGarbage');
    return (await cdp.send('Runtime.getHeapUsage')).usedSize;
  }
  for (const size of [1000, 10000]) {
    const shared = await page.evaluateHandle(
      (n) => window.rowsProbe.selectionCost(n, 'shared'),
      size,
    );
    const owned = await page.evaluateHandle(
      (n) => window.rowsProbe.selectionCost(n, 'owned'),
      size,
    );
    const modes = [shared, owned];
    const runs = [];
    for (let i = 0; i < 8; i++) {
      for (const handle of modes) {
        const times = await handle.evaluate((table) => table.cycle());
        if (i > 0) runs.push({ handle, ...times });
      }
      modes.reverse();
    }
    const memory = [];
    for (let i = 0; i < 3; i++) {
      for (const handle of modes) {
        const baseline = await heap();
        await cdp.send('HeapProfiler.startSampling', {
          samplingInterval: 4096,
          includeObjectsCollectedByMajorGC: true,
          includeObjectsCollectedByMinorGC: true,
        });
        await handle.evaluate((table) => table.fill());
        const { profile } = await cdp.send('HeapProfiler.stopSampling');
        const allocated = profile.samples.reduce((sum, sample) => sum + sample.size, 0);
        const mounted = (await heap()) - baseline;
        await handle.evaluate((table) => table.clear());
        memory.push({ handle, allocated, mounted, cleared: (await heap()) - baseline });
      }
      modes.reverse();
    }
    const median = (values: number[]) => values.sort((a, b) => a - b)[values.length >> 1];
    for (const handle of modes) {
      const timing = runs.filter((r) => r.handle === handle);
      const delta = memory.filter((r) => r.handle === handle);
      console.log({
        size,
        mode: handle === owned ? 'owned' : 'shared',
        mountMs: median(timing.map((r) => r.mountMs)),
        switchUs: median(timing.map((r) => r.switchUs)),
        swapMs: median(timing.map((r) => r.swapMs)),
        clearMs: median(timing.map((r) => r.clearMs)),
        sampledMountBytes: median(delta.map((r) => r.allocated)),
        mountedHeapBytes: median(delta.map((r) => r.mounted)),
        clearedHeapBytes: median(delta.map((r) => r.cleared)),
      });
      await handle.evaluate((table) => table.dispose());
      await handle.dispose();
    }
  }
  await cdp.detach();
}
