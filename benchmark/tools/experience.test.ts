// @vitest-environment node
import { describe, expect, it } from 'vite-plus/test';
import { actions, profiles, schedule, summarizeJourneys, type Journey } from './experience.ts';
import { ALL_FRAMEWORKS } from './scenarios.ts';

function matrix(rounds = 1): Journey[] {
  return schedule(rounds).map((slot) => {
    const { width, height, touch, network } = profiles.find((p) => p.name === slot.profile)!;
    return {
      ...slot,
      width,
      height,
      touch,
      fcp: 50 + slot.round,
      scripts: 3,
      transferredScripts: 3,
      throttledRequests: network ? 4 : 0,
      interactions: actions.map((action, index) => {
        const startTime = (index + 1) * 300;
        return {
          ...action,
          trusted: true,
          interactionId: index + 1,
          startTime,
          processingStart: startTime + 1 + slot.round,
          processingEnd: startTime + 24,
          duration: 32 + 8 * slot.round,
        };
      }),
    };
  });
}

describe('filter journey evidence', () => {
  it('balances first positions and does not report timings in check mode', () => {
    expect(summarizeJourneys(matrix(), 1)).toEqual([]);
    const plan = schedule(20);
    expect(plan).toHaveLength(200);
    for (const profile of profiles) {
      const slots = plan.filter((s) => s.profile === profile.name);
      for (const fw of ALL_FRAMEWORKS) {
        expect(slots.filter((s, i) => i % 5 === 0 && s.framework === fw)).toHaveLength(4);
      }
    }
    for (const fw of ALL_FRAMEWORKS) {
      const first = plan.filter((s, i) => i % 2 === 0 && s.framework === fw);
      expect(first.filter((s) => s.profile === 'desktop')).toHaveLength(10);
    }
    expect(() => schedule(0)).toThrow();
  });
  it('only summarizes complete matrices and uses raw event timings in milliseconds', () => {
    const check = matrix();
    expect(() => summarizeJourneys(check.slice(1), 1)).toThrow(/Incomplete journey/);
    check[1] = check[0];
    expect(() => summarizeJourneys(check, 1)).toThrow();
    const short = summarizeJourneys(matrix(5), 5);
    expect(short[0].fcp).toEqual({ median: 52 });
    const full = summarizeJourneys(matrix(20), 20);
    expect(full).toHaveLength(10);
    expect(full[9].fcp).toEqual({ median: 59.5, p95: 68 });
    expect(full[0].interactions[1]).toEqual({
      target: 'search',
      event: 'keydown',
      inputDelay: { median: 10.5, p95: 19 },
      duration: { median: 108, p95: 176 },
    });
  });
  const mutations: [string, (sample: Journey) => void][] = [
    ['980px fallback', (s: Journey) => (s.width = 980)],
    ['wrong input mode', (s: Journey) => (s.touch = false)],
    ['missing first paint', (s: Journey) => (s.fcp = 0)],
    ['cached script', (s: Journey) => (s.transferredScripts = 2)],
    ['unthrottled request', (s: Journey) => (s.throttledRequests = 3)],
    ['missing click', (s: Journey) => s.interactions.pop()],
    ['wrong target', (s: Journey) => (s.interactions[1].target = 'populate')],
    ['synthetic event', (s: Journey) => (s.interactions[2].trusted = false)],
    ['reused input', (s: Journey) => (s.interactions[1].interactionId = 1)],
    ['stale first frame', (s: Journey) => (s.interactions[1].ninth = '9')],
    ['unchanged query', (s: Journey) => (s.interactions[2].query = 'e')],
    ['missing matches', (s: Journey) => (s.interactions[1].rows = 9047)],
    ['non-finite time', (s: Journey) => (s.interactions[1].duration = NaN)],
    ['impossible interval', (s: Journey) => (s.interactions[1].processingEnd = 1000)],
    ['missing event time', (s: Journey) => (s.interactions[0].duration = 0)],
  ];
  it.each(mutations)('rejects %s', (_, mutate) => {
    const samples = matrix();
    mutate(samples[1]);
    expect(() => summarizeJourneys(samples, 1)).toThrow();
  });
});
