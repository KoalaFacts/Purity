import { describe, expect, it } from 'vite-plus/test';
import * as signals from '@purityjs/signals';
import * as csrRuntime from '../src/runtime/csr-runtime.ts';

describe('CSR template effect entry', () => {
  it('exposes the same internal effect from the shared signal graph', () => {
    const signalEffect = (signals as unknown as { watchEffectInternal?: unknown })
      .watchEffectInternal;
    const csrEffect = (csrRuntime as unknown as { watchEffectInternal?: unknown })
      .watchEffectInternal;
    expect(typeof signalEffect).toBe('function');
    expect(csrEffect).toBe(signalEffect);
  });
});
