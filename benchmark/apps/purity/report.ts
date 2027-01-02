import { mount } from '@purityjs/core';
import { html } from '@purityjs/core/jit';
import type { PageData, ReportRow } from '../../tools/report-data.ts';
import './report.css';

type Run = NonNullable<PageData['run']>;
const repository = 'https://github.com/KoalaFacts/Purity';

// Build the table directly so the HTML parser cannot move template markers outside it.
function table(run: Run, title: string, rows: ReportRow[]) {
  const table = document.createElement('table');
  table.createCaption().textContent = title;
  const heading = table.createTHead().insertRow();
  for (const label of ['Operation', ...run.columns.map((column) => column.name)]) {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = label;
    heading.append(th);
  }
  const body = table.createTBody();
  for (const { operation, values } of rows) {
    const row = body.insertRow();
    const th = document.createElement('th');
    th.scope = 'row';
    th.textContent = operation;
    row.append(th);
    for (const [first, second] of values) {
      row.insertCell().textContent = `${first.toFixed(2)} / ${second.toFixed(2)}`;
    }
  }
  return html`<div class="scroll" role="region" aria-label=${title} tabindex="0">${table}</div>`;
}

function runDetails(run: Run) {
  const { settings, revision, columns, capturedAtUTC } = run;
  const groups = Array.from(Map.groupBy(run.timings, (row) => row.scenario));
  const source = `${repository}/tree/${revision}/benchmark`;
  const versions = columns.map(({ name, version }) => `${name} ${version}`).join(' · ');
  return html`
    <section class="summary">
      <h2>Verified workloads</h2>
      <p>
        <time datetime=${capturedAtUTC}>${new Date(capturedAtUTC).toUTCString()}</time> ·
        <a href=${source}>${revision.slice(0, 10)}</a> ·
        <a href="./benchmark-results.json" download>Download raw samples and metadata</a>
      </p>
      <p>${versions}</p>
      <p>Chromium ${run.chromium} · ${run.host}</p>
    </section>

    <section>
      <h2>Operation time</h2>
      <p>
        Each cell shows median / p95 in milliseconds. Timing covers scripted actions, a microtask
        flush and forced layout. It excludes painting and real input delay.
      </p>
      <p>
        ${settings.warmup} warmups and ${settings.iterations} measurements per operation.
        The median drops ${settings.dropOutliers} from each end. The p95 uses all measurements
        by nearest rank and is sensitive to individual slow samples.
      </p>
      <p>Small differences in a single run can reflect noise.</p>
      <nav aria-label="Workloads">
        ${groups.map(([scenario]) => html`<a href=${`#${scenario}`}>${scenario}</a>`)}
        ${run.memory.length ? html`<a href="#memory">memory</a>` : null}
      </nav>
      ${groups.map(
        ([scenario, rows]) => html`<div id=${scenario}>
        ${table(run, `${scenario} · median / p95 (ms)`, rows)}
      </div>`,
      )}
    </section>

    ${
      run.memory.length
        ? html`<section id="memory">
      <h2>JavaScript heap</h2>
      <p>
        Each cell shows the median change from baseline after create / after teardown in KiB
        across ${settings.memoryIterations} measurements with forced garbage collection.
        Deltas can be negative. Heap changes alone cannot establish a memory leak.
      </p>
      ${table(run, 'Heap change · create / teardown (KiB)', run.memory)}
    </section>`
        : null
    }
  `;
}

function App() {
  const data: PageData = JSON.parse(document.getElementById('bench-data')!.textContent!);
  return html`
    <header>
      <h1>Purity benchmarks</h1>
      <nav aria-label="Project">
        <a href="/Purity/docs/">Docs</a>
        <a href="/Purity/dashboard/">Demo</a>
        <a href="https://github.com/KoalaFacts/Purity/tree/main/benchmark">Source</a>
      </nav>
    </header>
    <main>
      ${
        data.run
          ? runDetails(data.run)
          : html`<section class="summary">
        <h2>No verified run published yet</h2>
        <p>
          This report requires a complete run with verified outcomes for Purity, Solid, Svelte,
          Vue and React. Each published result includes raw samples and the exact source revision.
        </p>
      </section>`
      }
      ${
        data.archives.length
          ? html`<section>
        <h2>Historical reports</h2>
        <p>
          These files predate the current workload checks. Their timings and rankings use older
          methods and cannot be compared with verified results.
        </p>
        <ul>${data.archives.map((path) => {
          const url = `${repository}/blob/main/${path}`;
          return html`<li><a href=${url}>${path.split('/').at(-1)}</a></li>`;
        })}</ul>
      </section>`
          : null
      }
    </main>
    <footer>
      <a href="https://github.com/KoalaFacts/Purity/actions/workflows/benchmark.yml">Benchmark runs on GitHub Actions</a>
    </footer>
  `;
}

mount(App, document.getElementById('app')!);
