#!/usr/bin/env node
// Assemble the benchmark report, dashboard demo and documentation for GitHub Pages.

import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { injectPageData, summarizeReport, type PageData } from './tools/report-data.ts';
import { validatePublicReport, validateReportSource } from './tools/run-evidence.ts';

const historyDir = 'benchmark/history';
const resultsFile = 'benchmark/benchmark-results.json';
const distDir = 'benchmark/dist';
const outDir = 'gh-pages';

// Keep historical Markdown accessible without reinterpreting its varying table layouts.
const archives = ['benchmark/benchmark-results.md'];
if (existsSync(historyDir)) {
  for (const name of readdirSync(historyDir).sort().reverse()) {
    if (name.endsWith('.md')) archives.push(`${historyDir}/${encodeURIComponent(name)}`);
  }
}

const data: PageData = { run: null, archives };
if (existsSync(resultsFile)) {
  const report: unknown = JSON.parse(readFileSync(resultsFile, 'utf8'));
  validatePublicReport(report);
  validateReportSource(report);
  data.run = summarizeReport(report);
}

const reportHtml = readFileSync(join(distDir, 'apps/purity/report.html'), 'utf8');
const injected = injectPageData(reportHtml, data);
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'index.html'), injected);
const download = join(outDir, 'benchmark-results.json');
if (data.run) cpSync(resultsFile, download);
else rmSync(download, { force: true });
cpSync(join(distDir, 'assets'), join(outDir, 'assets'), { recursive: true });
console.log(
  `Generated ${outDir}/index.html (${data.run?.timings.length ?? 0} timing operations, ${data.run?.memory.length ?? 0} memory operations, ${archives.length} archives)`,
);

const demoDist = 'examples/dashboard/dist';
if (existsSync(demoDist)) {
  cpSync(demoDist, join(outDir, 'dashboard'), { recursive: true });
  console.log('Copied examples/dashboard/dist → gh-pages/dashboard/');
}

const docsDist = 'examples/docs-site/dist';
if (existsSync(docsDist)) {
  cpSync(docsDist, join(outDir, 'docs'), { recursive: true });
  console.log('Copied examples/docs-site/dist → gh-pages/docs/');
}
