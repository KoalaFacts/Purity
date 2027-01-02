#!/usr/bin/env node
// Playwright orchestrator — runs each framework's scenario pages in headless
// Chromium, performs operations via button clicks, and measures framework
// work after microtask flush plus forced layout.
//
// Run after npm run build and npm run preview in the benchmark workspace.

import { readFileSync, copyFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { SCENARIOS, MEMORY_SCENARIOS, ALL_FRAMEWORKS, type Step } from './tools/scenarios.ts';
import {
  hasContract,
  measureWithContract,
  verifyOutcome,
  verifySetup,
} from './tools/workload-contracts.ts';
import { verifySolidPreview } from './tools/solid-target.ts';
import { checkFixtureStyles } from './tools/fixture-parity.ts';
import {
  collectBenchProvenance,
  validateReportSource,
  validatePublicReport,
  persistBenchRun,
  median,
  p95,
  type TimingSample,
  type MemorySample,
  validateBenchRunInput,
  validateBenchSettings,
  type BenchError,
  type BenchRunOrder,
} from './tools/run-evidence.ts';

const checkOnly = process.argv.includes('--check');
const forPublication = process.argv.includes('--publishable');
const rawSettings = {
  PORT: process.env.PORT,
  WARMUP: process.env.WARMUP,
  ITERATIONS: process.env.ITERATIONS,
  MEM_ITERATIONS: process.env.MEM_ITERATIONS,
  FRAMEWORKS: process.env.FRAMEWORKS,
  PAGES: process.env.PAGES,
};
// Only an absent token selects the default; reject partial or fractional tokens.
function integerSetting(token: string | undefined, fallback: number): number {
  return token === undefined ? fallback : /^-?\d+$/.test(token) ? Number(token) : Number.NaN;
}
const PORT = integerSetting(rawSettings.PORT, 4173);
const WARMUP = checkOnly ? 0 : integerSetting(rawSettings.WARMUP, forPublication ? 5 : 3);
const ITERATIONS = checkOnly ? 1 : integerSetting(rawSettings.ITERATIONS, forPublication ? 20 : 7);
const MEM_ITERATIONS = checkOnly ? 1 : integerSetting(rawSettings.MEM_ITERATIONS, 3);
const DROP_OUTLIERS = checkOnly ? 0 : 1; // drop N fastest + N slowest before computing median
type Framework = (typeof ALL_FRAMEWORKS)[number];
let FRAMEWORKS: Framework[] = [];

function selectFrameworks(): Framework[] {
  const requested = new Set(
    (process.env.FRAMEWORKS || '')
      .split(',')
      .map((fw) => fw.trim())
      .filter(Boolean),
  );
  if (requested.size === 0) return [...ALL_FRAMEWORKS];
  const selected = ALL_FRAMEWORKS.filter((fw) => requested.has(fw));
  if (selected.length !== requested.size) {
    throw new Error(`Unknown framework from FRAMEWORKS=${process.env.FRAMEWORKS}`);
  }
  return selected;
}
async function settle(page: Page): Promise<void> {
  await page.evaluate(
    () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
  );
}

async function openFixture(page: Page, url: string) {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  const checkPage = () => {
    if (pageErrors.length) throw new Error('pageerror: ' + pageErrors.join(' | '));
  };
  await page.goto(url, { waitUntil: 'load', timeout: 30000 });
  await settle(page);
  checkPage();
  await checkFixtureStyles(page);
  return checkPage;
}

async function runSetup(page: Page, steps: Step[]): Promise<void> {
  for (const step of steps) {
    if (step.action.startsWith('input#')) {
      await page.fill(step.action.replace('input', ''), step.value || '');
    } else {
      // Use page.evaluate for clicks — works with hidden buttons (display:none)
      await page.evaluate((sel) => {
        const el = document.querySelector(sel) as HTMLElement | null;
        if (!el) throw new Error(`Missing setup element: ${sel}`);
        el.click();
      }, step.action);
    }
    await settle(page);
    if (step.delay) await page.waitForTimeout(step.delay);
  }
}

async function getHeapKB(page: Page): Promise<number> {
  // The heap protocol requires forced GC.
  const kb = await page.evaluate(() => {
    const gc = (globalThis as typeof globalThis & { gc?: () => void }).gc;
    if (!gc) throw new Error('Forced GC unavailable');
    gc();
    const mem = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
    return mem ? mem.usedJSHeapSize / 1024 : -1;
  });
  return kb;
}

// ---------------------------------------------------------------------------
// Benchmark runner
// ---------------------------------------------------------------------------

function selectScenarios<T extends { page: string }>(scenarios: T[], allowEmpty = false): T[] {
  const requested = new Set(
    (process.env.PAGES || '')
      .split(',')
      .map((page) => page.trim())
      .filter(Boolean),
  );
  if (requested.size === 0) return scenarios.filter(({ page }) => hasContract(page));
  const selected = scenarios.filter((scenario) => requested.has(scenario.page));
  if (!allowEmpty && selected.length !== requested.size) {
    throw new Error(`Unknown page from PAGES=${process.env.PAGES}`);
  }
  return selected;
}

async function main(port: number, host: string) {
  const BASE = 'http://' + host + ':' + port + '/Purity';
  let scenarios: typeof SCENARIOS = [];
  let memoryScenarios: typeof MEMORY_SCENARIOS = [];

  const settings = {
    warmup: WARMUP,
    iterations: ITERATIONS,
    memoryIterations: MEM_ITERATIONS,
    dropOutliers: DROP_OUTLIERS,
    port,
  };
  const invalidSettings = validateBenchSettings(settings);
  try {
    FRAMEWORKS = selectFrameworks();
    scenarios = selectScenarios(SCENARIOS);
    if (checkOnly && scenarios.some((s) => !hasContract(s.page)))
      throw new Error('No outcome contract for a selected page');
    memoryScenarios = MEM_ITERATIONS > 0 ? selectScenarios(MEMORY_SCENARIOS, true) : [];
  } catch (error: unknown) {
    invalidSettings.push(error instanceof Error ? error.message : String(error));
  }
  const failBeforeMeasurements = (operation: string, messages: string[]): void => {
    const evidencePath = persistBenchRun({
      browserVersion: 'not-launched',
      frameworks: [...FRAMEWORKS],
      scenarioPages: scenarios.map((scenario) => scenario.page),
      settings,
      rawSettings,
      executionOrder: [],
      timings: [],
      memory: [],
      errors: messages.map((message) => ({
        phase: 'runner' as const,
        scenario: '*',
        operation,
        framework: 'runner',
        message,
      })),
    });
    console.error(`Benchmark ${operation} failed; evidence: ${evidencePath}`);
    process.exitCode = 1;
  };
  if (
    forPublication &&
    (WARMUP < 5 ||
      ITERATIONS < 20 ||
      MEM_ITERATIONS < 3 ||
      rawSettings.PAGES ||
      rawSettings.FRAMEWORKS)
  ) {
    invalidSettings.push(
      'Publication requires the complete inventory, five warmups, twenty samples and three heap rounds',
    );
  }
  const start = collectBenchProvenance();
  if (forPublication && start.sourceDirty)
    invalidSettings.push('Publication requires a clean working tree');
  if (invalidSettings.length > 0) {
    failBeforeMeasurements('settings', invalidSettings);
    return;
  }
  if (checkOnly || forPublication || FRAMEWORKS.includes('solid')) {
    try {
      await verifySolidPreview(BASE);
    } catch (error) {
      failBeforeMeasurements('solid-target', [
        error instanceof Error ? error.message : String(error),
      ]);
      return;
    }
  }

  console.log(checkOnly ? 'Workload check only. Ignore timings.' : 'Purity workload benchmark');
  console.log(`Frameworks: ${FRAMEWORKS.join(', ')}`);
  console.log(
    `Scenarios: ${scenarios.length} pages, ${scenarios.reduce((s, sc) => s + sc.ops.length, 0)} operations`,
  );
  console.log(
    `Warmup: ${WARMUP} | Iterations: ${ITERATIONS} | Drop: fastest ${DROP_OUTLIERS} + slowest ${DROP_OUTLIERS}\n`,
  );
  if (!checkOnly)
    console.log(
      'Wall time through dispatch, microtask flush and forced layout (ms). Excludes paint. No ranking.\n',
    );

  let browser: Browser;
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.CHROMIUM_PATH,
      args: ['--js-flags=--expose-gc', '--enable-precise-memory-info'],
    });
  } catch (error: unknown) {
    failBeforeMeasurements('browser.launch', [
      error instanceof Error ? error.message : String(error),
    ]);
    return;
  }
  const allResults: TimingSample[] = [];
  const memoryResults: MemorySample[] = [];
  const executionOrder: BenchRunOrder[] = [];
  const errors: BenchError[] = [];
  // Rotate first and last positions evenly within each phase. Record the actual order.
  const order = (index: number) =>
    FRAMEWORKS.map((_, i) => FRAMEWORKS[(index + i) % FRAMEWORKS.length]!);
  let timingIndex = 0,
    memoryIndex = 0;

  for (const scenario of scenarios) {
    console.log(`\n=== ${scenario.category}: ${scenario.page} ===`);

    for (const op of scenario.ops) {
      const fwResults: Record<string, number> = {};

      const fws = order(timingIndex++);
      executionOrder.push({
        phase: 'timing',
        scenario: scenario.page,
        operation: op.name,
        frameworks: [...fws],
      });

      for (const fw of fws) {
        const url = `${BASE}/apps/${fw}/${scenario.page}.html`;
        let page: Page | undefined;
        const times: number[] = [];
        let med = -1;
        try {
          page = await browser.newPage();
          const checkPage = await openFixture(page, url);

          for (let i = 0; i < WARMUP + ITERATIONS; i++) {
            if (op.setup?.length) await runSetup(page, op.setup);
            await settle(page);
            checkPage();
            await verifySetup(page, scenario.page, op.setup ?? [], op.steps);
            const t = await measureWithContract(page, scenario.page, op.setup ?? [], op.steps);
            if (!Number.isFinite(t) || t < 0) throw new Error('non-finite timing sample');
            await settle(page);
            checkPage();
            if (i >= WARMUP) times.push(t);
          }

          med = median(times, DROP_OUTLIERS);
          if (!Number.isFinite(med)) throw new Error('non-finite timing median');
          fwResults[fw] = med;
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          fwResults[fw] = -1;
          errors.push({
            phase: 'timing',
            scenario: scenario.page,
            operation: op.name,
            framework: fw,
            message,
          });
          console.error(`  [${fw}] ${op.name}: ERROR — ${message}`);
        } finally {
          if (page) {
            try {
              await page.close();
            } catch (err: unknown) {
              const message = err instanceof Error ? err.message : String(err);
              fwResults[fw] = -1;
              errors.push({
                phase: 'timing',
                scenario: scenario.page,
                operation: op.name,
                framework: fw,
                message: `page.close: ${message}`,
              });
            }
          }
          allResults.push({
            scenario: scenario.page,
            category: scenario.category,
            op: op.name,
            framework: fw,
            verified: hasContract(scenario.page) && fwResults[fw] >= 0,
            p95: p95(times),
            median: med,
            raw: times,
          });
        }
      }

      if (checkOnly) {
        console.log(
          op.name +
            ' | ' +
            allResults.slice(-fws.length).filter((row) => row.verified).length +
            '/' +
            fws.length +
            ' verified',
        );
        continue;
      }
      const line = FRAMEWORKS.map(
        (fw) => `${fw}: ${fwResults[fw] >= 0 ? `${fwResults[fw].toFixed(1)}ms` : 'ERR'}`,
      ).join(' | ');
      console.log(
        `  ${op.name}: ${line} [${hasContract(scenario.page) ? 'contract' : 'diagnostic only'}]`,
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Memory benchmarks
  // ---------------------------------------------------------------------------
  if (MEM_ITERATIONS > 0) {
    console.log('\n\n=== Memory Benchmarks ===');
    console.log(`Iterations: ${MEM_ITERATIONS}\n`);
  }

  for (const scenario of memoryScenarios) {
    for (const op of scenario.ops) {
      const fwResults: Record<string, { createKB: number; retainedKB: number } | undefined> = {};

      const fws = order(memoryIndex++);
      executionOrder.push({
        phase: 'memory',
        scenario: scenario.page,
        operation: op.name,
        frameworks: [...fws],
      });

      for (const fw of fws) {
        const url = `${BASE}/apps/${fw}/${scenario.page}.html`;
        let page: Page | undefined;
        const createSamples: number[] = [];
        const retainedSamples: number[] = [];
        let medCreate = -1;
        let medRetained = -1;
        try {
          page = await browser.newPage();
          const checkPage = await openFixture(page, url);

          for (let i = 0; i < MEM_ITERATIONS; i++) {
            // Ensure clean state
            await runSetup(page, op.destroy);
            await settle(page);
            const baseline = await getHeapKB(page);
            await verifyOutcome(page, scenario.page, [], op.destroy);
            checkPage();

            // Create
            await runSetup(page, op.create);
            await settle(page);
            const afterCreate = await getHeapKB(page);
            await verifyOutcome(page, scenario.page, [], op.create);
            checkPage();

            if (
              !Number.isFinite(baseline) ||
              !Number.isFinite(afterCreate) ||
              baseline < 0 ||
              afterCreate < 0
            ) {
              throw new Error('performance.memory unavailable or non-finite');
            }
            // Preserve the observed creation delta even if the following destroy fails.
            createSamples.push(afterCreate - baseline);

            // Destroy
            await runSetup(page, op.destroy);
            await settle(page);
            const afterDestroy = await getHeapKB(page);
            await verifyOutcome(page, scenario.page, op.create, op.destroy);
            checkPage();

            if (!Number.isFinite(afterDestroy) || afterDestroy < 0) {
              throw new Error('performance.memory unavailable or non-finite');
            }
            retainedSamples.push(afterDestroy - baseline);
          }

          medCreate = median(createSamples, 0);
          medRetained = median(retainedSamples, 0);
          if (!Number.isFinite(medCreate) || !Number.isFinite(medRetained)) {
            throw new Error('non-finite memory median');
          }
          fwResults[fw] = { createKB: medCreate, retainedKB: medRetained };
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          fwResults[fw] = undefined;
          errors.push({
            phase: 'memory',
            scenario: scenario.page,
            operation: op.name,
            framework: fw,
            message,
          });
          console.error(`  [${fw}] ${op.name}: ERROR — ${message}`);
        } finally {
          if (page) {
            try {
              await page.close();
            } catch (err: unknown) {
              const message = err instanceof Error ? err.message : String(err);
              fwResults[fw] = undefined;
              errors.push({
                phase: 'memory',
                scenario: scenario.page,
                operation: op.name,
                framework: fw,
                message: `page.close: ${message}`,
              });
            }
          }
          memoryResults.push({
            scenario: scenario.page,
            category: scenario.category,
            op: op.name,
            framework: fw,
            verified: hasContract(scenario.page) && !!fwResults[fw],
            createKB: medCreate,
            retainedKB: medRetained,
            createSamplesKB: createSamples,
            retainedSamplesKB: retainedSamples,
          });
        }
      }

      if (checkOnly) {
        console.log(
          op.name +
            ' | ' +
            memoryResults.slice(-fws.length).filter((row) => row.verified).length +
            '/' +
            fws.length +
            ' verified',
        );
        continue;
      }
      const line = FRAMEWORKS.map((fw) => {
        const r = fwResults[fw];
        if (!r) return `${fw}: ERR`;
        return `${fw}: ${(r.createKB / 1024).toFixed(1)} MiB / retained ${(r.retainedKB / 1024).toFixed(1)} MiB`;
      }).join(' | ');
      console.log(`  ${op.name}: ${line}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Close the browser before writing evidence so cleanup failures are archived.
  const browserVersion = browser.version();
  try {
    await browser.close();
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    errors.push({
      phase: 'runner',
      scenario: '*',
      operation: 'browser.close',
      framework: 'browser',
      message,
    });
  }

  // Serialize only after ALL timed regions and browser cleanup.
  const evidence = {
    browserVersion,
    frameworks: [...FRAMEWORKS],
    scenarioPages: scenarios.map((scenario) => scenario.page),
    settings,
    rawSettings,
    executionOrder,
    timings: allResults,
    memory: memoryResults,
    errors,
  };
  const finish = collectBenchProvenance();
  try {
    validateReportSource({ provenance: start }, finish);
    if (start.sourceDirty !== finish.sourceDirty)
      throw new Error('Working tree status changed during measurement');
  } catch (error) {
    errors.push({
      phase: 'runner',
      scenario: '*',
      operation: 'source',
      framework: 'runner',
      message: error instanceof Error ? error.message : String(error),
    });
  }
  const validationErrors = validateBenchRunInput(evidence);
  const evidencePath = persistBenchRun(evidence, start);
  console.log(`\nRaw evidence: ${evidencePath}`);
  if (errors.length > 0 || validationErrors.length > 0) {
    console.error(
      `${errors.length} operation errors, ${validationErrors.length} evidence validation errors.`,
    );
    process.exitCode = 1;
  } else {
    if (forPublication) {
      const report: unknown = JSON.parse(readFileSync(evidencePath, 'utf8'));
      validatePublicReport(report);
      validateReportSource(report, finish);
      copyFileSync(evidencePath, resolve(import.meta.dirname, 'dist/benchmark-results.json'));
    }
    console.log(
      checkOnly
        ? 'Workload checks passed. ' +
            allResults.length +
            ' timings, ' +
            memoryResults.length +
            ' heap checks.'
        : 'Benchmark complete.',
    );
  }
}

async function run() {
  if (!checkOnly && !forPublication && !process.argv.includes('--preview'))
    return main(PORT, 'localhost');
  if (checkOnly && forPublication)
    throw new Error('Choose either a workload check or a publishable run');
  const { preview } = await import('vite');
  const server = await preview({
    configFile: false,
    root: import.meta.dirname,
    base: '/Purity/',
    preview: { host: '127.0.0.1', port: 0, open: false },
  });
  try {
    const url = new URL(server.resolvedUrls!.local[0]!);
    await main(Number(url.port), url.hostname);
  } finally {
    await server.close();
  }
}
run().catch((err) => {
  console.error('Benchmark failed:', err);
  process.exit(1);
});
