import type { BenchReport } from './run-evidence.ts';

const packages = {
  purity: ['Purity', '@purityjs/core'],
  solid: ['Solid', 'solid-js'],
  svelte: ['Svelte', 'svelte'],
  vue: ['Vue', 'vue'],
  react: ['React', 'react'],
} as const;

type ReportFields = Pick<
  BenchReport,
  'capturedAtUTC' | 'frameworks' | 'provenance' | 'environment' | 'settings' | 'timings' | 'memory'
>;

type Sample = ReportFields['timings'][number] | ReportFields['memory'][number];

export interface ReportRow {
  scenario: string;
  operation: string;
  values: [number, number][];
}

// Join by operation and framework identity. Framework order varies between operations.
function rows<T extends Sample>(
  samples: T[],
  frameworks: string[],
  project: (sample: T) => [number, number],
): ReportRow[] {
  const groups = Map.groupBy(samples, (s) => JSON.stringify([s.scenario, s.op]));
  const result: ReportRow[] = [];
  for (const group of groups.values()) {
    const { scenario, op } = group[0];
    const byFramework = new Map(group.map((sample) => [sample.framework, sample]));
    if (group.length !== frameworks.length || byFramework.size !== frameworks.length) {
      throw new Error(`Incomplete framework data for ${scenario}/${op}`);
    }
    const values = frameworks.map((framework): [number, number] => {
      const sample = byFramework.get(framework);
      if (!sample?.verified)
        throw new Error(`Unverified sample for ${scenario}/${op}/${framework}`);
      return project(sample);
    });
    result.push({ scenario, operation: op, values });
  }
  return result;
}

// Only a validated report can be projected. Raw samples stay in the downloadable evidence.
export function summarizeReport(report: ReportFields) {
  const { frameworks, provenance, environment, settings } = report;
  const columns = frameworks.map((key) => {
    const [name, pkg] = packages[key as keyof typeof packages];
    return { name, version: provenance.lockedVersions[pkg] };
  });
  return {
    capturedAtUTC: report.capturedAtUTC,
    revision: provenance.sourceRevision,
    chromium: environment.chromiumVersion,
    host: `${environment.platform} ${environment.arch} · ${environment.cpuModel}`,
    settings,
    columns,
    timings: rows(report.timings, frameworks, (row) => [row.median, row.p95]),
    memory: rows(report.memory, frameworks, (row) => [row.createKB, row.retainedKB]),
  };
}

export interface PageData {
  run: ReturnType<typeof summarizeReport> | null;
  archives: string[];
}

export function injectPageData(html: string, data: PageData): string {
  const placeholder = /<script id="bench-data" type="application\/json">[\s\S]*?<\/script>/;
  if (!placeholder.test(html)) throw new Error('Missing benchmark report placeholder');
  // Keep JSON inside its data block, including text with HTML or replacement patterns.
  const json = JSON.stringify(data).replaceAll('<', '\\u003c');
  return html.replace(
    placeholder,
    () => `<script id="bench-data" type="application/json">${json}</script>`,
  );
}
