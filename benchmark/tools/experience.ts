import assert from 'node:assert/strict';
import { median, p95 } from './run-evidence.ts';
import { ALL_FRAMEWORKS } from './scenarios.ts';

export const profiles = [
  { name: 'desktop', width: 1280, height: 800, touch: false, cpuRate: 1, network: null },
  {
    name: 'constrained-touch',
    width: 390,
    height: 844,
    touch: true,
    cpuRate: 4,
    network: { latency: 150, downloadThroughput: 200000, uploadThroughput: 93750 },
  },
] as const;

export type Profile = (typeof profiles)[number];
export const actions = [
  { target: 'populate', event: 'click', ninth: '9', rows: 10000, query: '' },
  { target: 'search', event: 'keydown', ninth: '10', rows: 9048, query: 'e' },
  { target: 'clear-search', event: 'click', ninth: '9', rows: 10000, query: '' },
] as const;

export function schedule(rounds: number) {
  assert([1, 5, 20].includes(rounds), 'Use one check, five exploratory or twenty measured rounds');
  const plan = [];
  for (let round = 0; round < rounds; round++) {
    for (let pos = 0; pos < ALL_FRAMEWORKS.length; pos++) {
      const framework = ALL_FRAMEWORKS[(round + pos) % ALL_FRAMEWORKS.length]!;
      for (const i of [0, 1]) {
        const profile = profiles[(round + i) % 2]!.name;
        plan.push({ round, framework, profile });
      }
    }
  }
  return plan;
}

export interface Interaction {
  target: string;
  event: string;
  trusted: boolean;
  interactionId: number;
  startTime: number;
  processingStart: number;
  processingEnd: number;
  duration: number;
  ninth: string;
  query: string;
  rows: number;
}

export type Journey = ReturnType<typeof schedule>[number] & {
  width: number;
  height: number;
  touch: boolean;
  fcp: number;
  scripts: number;
  transferredScripts: number;
  throttledRequests: number;
  interactions: Interaction[];
};

export function validateJourney(sample: Journey, profile: Profile) {
  assert.equal(sample.profile, profile.name);
  assert.equal(sample.width, profile.width, 'Unexpected layout width');
  assert.equal(sample.height, profile.height, 'Unexpected layout height');
  assert.equal(sample.touch, profile.touch, 'Unexpected touch support');
  assert(Number.isFinite(sample.fcp) && sample.fcp > 0, 'Missing first contentful paint');
  assert(
    Number.isSafeInteger(sample.scripts) &&
      sample.scripts > 0 &&
      sample.scripts === sample.transferredScripts,
    'Expected cold scripts',
  );
  assert.equal(
    sample.throttledRequests,
    profile.network ? sample.scripts + 1 : 0,
    'Unexpected network emulation',
  );
  assert.equal(sample.interactions.length, actions.length, 'Incomplete interaction trace');
  let previous = sample.fcp;
  const seen = new Set<number>();
  for (const [i, action] of actions.entries()) {
    const e = sample.interactions[i]!;
    assert.equal(e.target, action.target);
    assert.equal(e.event, action.event);
    assert.equal(e.trusted, true, 'Untrusted input');
    assert(
      Number.isSafeInteger(e.interactionId) && e.interactionId > 0 && !seen.has(e.interactionId),
      'Missing or reused interaction',
    );
    seen.add(e.interactionId);
    // Chromium reports duration to the nearest 8 ms. Allow half a bucket.
    assert(
      [e.startTime, e.processingStart, e.processingEnd, e.duration].every(Number.isFinite) &&
        e.startTime >= previous &&
        e.processingStart >= e.startTime &&
        e.processingEnd >= e.processingStart &&
        e.duration >= 16 &&
        e.processingEnd <= e.startTime + e.duration + 4,
      'Invalid Event Timing interval',
    );
    previous = Math.max(e.processingEnd, e.startTime + e.duration - 4);
    assert.equal(e.ninth, action.ninth, 'Stale row at first animation frame');
    assert.equal(e.query, action.query, 'Stale query at first animation frame');
    assert.equal(e.rows, action.rows, 'Incorrect filter size');
  }
}

export function summarizeJourneys(samples: Journey[], rounds: number) {
  const plan = schedule(rounds);
  assert.equal(samples.length, plan.length, 'Incomplete journey matrix');
  for (const [i, slot] of plan.entries()) {
    const sample = samples[i]!;
    assert.equal(sample.framework, slot.framework, 'Unexpected framework order');
    assert.equal(sample.round, slot.round);
    validateJourney(
      sample,
      profiles.find((p) => p.name === slot.profile)!,
    );
  }
  if (rounds === 1) return [];
  function stats(values: number[]) {
    return { median: median(values), ...(rounds >= 20 ? { p95: p95(values) } : {}) };
  }
  return profiles.flatMap(({ name }) =>
    ALL_FRAMEWORKS.map((framework) => {
      const group = samples.filter((s) => s.profile === name && s.framework === framework);
      return {
        profile: name,
        framework,
        fcp: stats(group.map((s) => s.fcp)),
        interactions: actions.map(({ target, event }, i) => {
          const entries = group.map((s) => s.interactions[i]!);
          return {
            target,
            event,
            inputDelay: stats(entries.map((e) => e.processingStart - e.startTime)),
            duration: stats(entries.map((e) => e.duration)),
          };
        }),
      };
    }),
  );
}
