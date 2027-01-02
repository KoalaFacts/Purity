import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Browser, Page } from 'playwright';
import { chromium } from './playwright-engines.ts';
import { checkFixtureStyles } from './fixture-parity.ts';
import { verifySolidPreview } from './solid-target.ts';
import { withProductionPreview } from './preview.ts';
import {
  benchmarkEnvironment,
  collectBenchProvenance,
  validateReportSource,
} from './run-evidence.ts';
import { verifyOutcome } from './workload-contracts.ts';
import {
  actions,
  profiles,
  schedule,
  summarizeJourneys,
  validateJourney,
  type Journey,
  type Interaction,
} from './experience.ts';
import type { Step } from './scenarios.ts';

// Arm before dispatch. A frame callback only witnesses the changed DOM.
// The browser supplies the latency, including any wait for the next paint.
async function interact(page: Page, action: (typeof actions)[number], touch: boolean) {
  const control = page.locator('#' + action.target);
  if (action.event === 'keydown') await control.focus();
  const handle = await page.evaluateHandle(({ target, event }) => {
    const element = document.getElementById(target)!;
    const search = document.querySelector<HTMLInputElement>('#search')!;
    const body = document.querySelector<HTMLTableSectionElement>('#tbody')!;
    const started = performance.now();
    const frame = new Promise<{ ninth: string; query: string; trusted: boolean }>((resolve) => {
      element.addEventListener(
        event,
        (e) => {
          const trusted = e.isTrusted && (event !== 'keydown' || (e as KeyboardEvent).key === 'e');
          requestAnimationFrame(() =>
            resolve({
              ninth: body.rows[8]?.cells[0]?.textContent?.trim() ?? '',
              query: search.value,
              trusted,
            }),
          );
        },
        { capture: true, once: true },
      );
    });
    const timing = new Promise<Omit<Interaction, 'ninth' | 'query' | 'trusted' | 'rows'>>(
      (resolve) => {
        const observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            const e = entry as PerformanceEventTiming;
            if (e.name !== event || e.target !== element || e.startTime < started) continue;
            observer.disconnect();
            resolve({
              target,
              event,
              interactionId: e.interactionId,
              startTime: e.startTime,
              processingStart: e.processingStart,
              processingEnd: e.processingEnd,
              duration: e.duration,
            });
          }
        });
        const options = { type: 'event', durationThreshold: 16 };
        observer.observe(options);
      },
    );
    return { frame, timing };
  }, action);
  try {
    if (action.event === 'keydown') await page.keyboard.press(action.query);
    else if (touch) await control.tap();
    else await control.click();
    return await handle.evaluate(async ({ frame, timing }) => {
      let timeout = 0;
      try {
        const [witness, entry] = await Promise.race([
          Promise.all([frame, timing]),
          new Promise<never>((_, reject) => {
            timeout = window.setTimeout(
              () => reject(new Error('Missing browser event or frame')),
              10000,
            );
          }),
        ]);
        return {
          ...entry,
          ...witness,
          rows: document.querySelector<HTMLTableSectionElement>('#tbody')!.rows.length,
        };
      } finally {
        clearTimeout(timeout);
      }
    });
  } finally {
    await handle.dispose();
  }
}

async function capture(
  browser: Browser,
  base: string,
  slot: ReturnType<typeof schedule>[number],
): Promise<Journey> {
  const profile = profiles.find((p) => p.name === slot.profile)!;
  const { width, height, touch, cpuRate, network } = profile;
  const context = await browser.newContext({
    viewport: { width, height },
    hasTouch: touch,
    isMobile: touch,
    serviceWorkers: 'block',
  });
  const errors: string[] = [];
  try {
    const page = await context.newPage();
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('requestfailed', (req) => errors.push('Request failed: ' + req.url()));
    page.on('response', (r) => {
      if (r.status() >= 400) errors.push(r.status() + ' ' + r.url());
    });
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate });
    const requests = new Set<string>();
    const throttled = new Set<string>();
    cdp.on('Network.requestWillBeSent', (e) => {
      if (e.type === 'Document' || e.type === 'Script') requests.add(e.requestId);
    });
    if (network) {
      const { ruleIds } = await cdp.send('Network.emulateNetworkConditionsByRule', {
        matchedNetworkConditions: [{ urlPattern: '', ...network }],
      });
      assert(ruleIds[0], 'Missing network rule');
      cdp.on('Network.requestWillBeSentExtraInfo', (e) => {
        if (e.appliedNetworkConditionsId === ruleIds[0]) throttled.add(e.requestId);
      });
    }
    const url = base + '/apps/' + slot.framework + '/filter.html';
    const response = await page.goto(url, { waitUntil: 'load' });
    assert(response?.ok() && response.url() === url, 'Unexpected navigation');
    await page.waitForFunction(
      () => performance.getEntriesByName('first-contentful-paint', 'paint').length > 0,
    );
    await checkFixtureStyles(page);
    const startup = await page.evaluate((framework) => {
      if (
        document.querySelector('h1')?.textContent?.trim().toLowerCase() !==
        framework + ' (filter)'
      )
        throw new Error('Unexpected filter application');
      const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming;
      if (
        nav.type !== 'navigate' ||
        nav.transferSize <= 0 ||
        document.visibilityState !== 'visible'
      )
        throw new Error('Expected visible cold navigation');
      const scripts = (
        performance.getEntriesByType('resource') as PerformanceResourceTiming[]
      ).filter((r) => r.initiatorType === 'script');
      for (const selector of ['button#populate', 'input#search', 'button#clear-search']) {
        const controls = document.querySelectorAll<HTMLElement>(selector);
        const control = controls[0];
        if (
          controls.length !== 1 ||
          !control.checkVisibility({ visibilityProperty: true, opacityProperty: true }) ||
          control.matches(':disabled')
        )
          throw new Error('Missing active ' + selector);
        const box = control.getBoundingClientRect();
        if (
          box.width <= 0 ||
          box.height <= 0 ||
          box.left < 0 ||
          box.top < 0 ||
          box.right > innerWidth ||
          box.bottom > innerHeight
        )
          throw new Error('Control outside viewport: ' + selector);
      }
      if (document.querySelectorAll('tbody#tbody').length !== 1)
        throw new Error('Missing results table');
      return {
        width: innerWidth,
        height: innerHeight,
        touch: navigator.maxTouchPoints > 0,
        fcp: performance.getEntriesByName('first-contentful-paint', 'paint')[0].startTime,
        scripts: scripts.length,
        transferredScripts: scripts.filter((r) => r.transferSize > 0).length,
      };
    }, slot.framework);
    await verifyOutcome(page, 'filter', [], [{ action: '#clear-data' }]);
    const interactions: Interaction[] = [];
    const setup: Step[] = [];
    for (const action of actions) {
      const entry = await interact(page, action, touch);
      const step =
        action.event === 'keydown'
          ? { action: 'input#search', value: action.query }
          : { action: '#' + action.target };
      await verifyOutcome(page, 'filter', setup, [step]);
      const visible = await page.locator('#tbody tr:nth-child(9)').evaluate((row) => {
        const rect = row.getBoundingClientRect();
        return (
          document.visibilityState === 'visible' &&
          row.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
          rect.height > 0 &&
          rect.top >= 0 &&
          rect.bottom <= innerHeight
        );
      });
      assert(visible, 'Changed row outside the viewport');
      interactions.push(entry);
      setup.push(step);
    }
    assert.equal(requests.size, startup.scripts + 1, 'Missing document or script request');
    const throttledRequests = [...requests].filter((id) => throttled.has(id)).length;
    const sample = { ...slot, ...startup, throttledRequests, interactions };
    validateJourney(sample, profile);
    return sample;
  } finally {
    await context.close();
    assert.deepEqual(errors, [], 'Browser errors: ' + errors.join(' | '));
  }
}

async function run(url: URL) {
  const args = process.argv.slice(2);
  assert(
    args.length === 1 && ['--check', '--explore', '--measure'].includes(args[0]),
    'Choose --check, --explore or --measure',
  );
  const rounds = args[0] === '--check' ? 1 : args[0] === '--explore' ? 5 : 20;
  const plan = schedule(rounds);
  const provenance = collectBenchProvenance();
  if (rounds > 1) assert(!provenance.sourceDirty, 'Sampling requires a clean working tree');
  const base = url.href.replace(/\/$/, '');
  const build = await verifySolidPreview(base);
  const browser = await chromium.launch({ headless: true });
  const environment = benchmarkEnvironment(browser.version());
  const samples: Journey[] = [];
  try {
    for (const slot of plan) {
      try {
        samples.push(await capture(browser, base, slot));
      } catch (cause) {
        throw new Error(JSON.stringify(slot), { cause });
      }
      if (samples.length % 10 === 0)
        console.log('Verified journeys: ' + samples.length + '/' + plan.length);
    }
  } finally {
    await browser.close();
  }
  assert.deepEqual(await verifySolidPreview(base), build);
  const finish = collectBenchProvenance();
  validateReportSource({ provenance }, finish);
  assert.equal(provenance.sourceDirty, finish.sourceDirty, 'Working tree changed during run');
  const summary = summarizeJourneys(samples, rounds);
  if (rounds === 1) return;
  const directory = resolve(import.meta.dirname, '../dist/experience-runs');
  mkdirSync(directory, { recursive: true });
  const file = resolve(
    directory,
    provenance.sourceRevision.slice(0, 12) + '-' + randomUUID() + '.json',
  );
  const report = {
    schema: 'filter-journey-v1',
    capturedAtUTC: new Date().toISOString(),
    provenance,
    build,
    environment,
    profiles,
    rounds,
    unit: 'ms',
    notes:
      'Cold browser context on local preview. Trusted automated input. Event durations are rounded browser estimates. Touch and throttling are emulated. No field INP.',
    samples,
    summary,
  };
  writeFileSync(file, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log('Local filter journeys: ' + file);
}
await withProductionPreview(run);
