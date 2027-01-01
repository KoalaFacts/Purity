import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { purity } from '@purityjs/vite-plugin';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import react from '@vitejs/plugin-react';
import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vite-plus';
import { workspaceAliases } from '../scripts/workspace-aliases.ts';
import solid from '@solidjs/vite-plugin';
import { verifySolidTarget } from './tools/solid-target.ts';
import { productionConfig } from './bundle-size/production.ts';

// Discover all .html files in each framework's app directory
const frameworks = ['purity', 'solid', 'svelte', 'vue', 'react'];
const inputs: Record<string, string> = {};
for (const fw of frameworks) {
  const dir = resolve(import.meta.dirname, `apps/${fw}`);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.html'))) {
    inputs[`${fw}-${f.replace('.html', '')}`] = resolve(dir, f);
  }
}

const production = productionConfig();
export default defineConfig(({ command }) => {
  let buildSettings: object;
  return {
    base: '/Purity/',
    plugins: [
      {
        name: 'solid-comparator',
        apply: 'build',
        configResolved({ mode, isProduction, build }) {
          const { minify, target, modulePreload } = build;
          buildSettings = { mode, isProduction, minify, target, modulePreload };
        },
        buildStart() {
          this.emitFile({
            type: 'asset',
            fileName: 'solid-target.json',
            source: JSON.stringify({ ...verifySolidTarget(), build: buildSettings }, null, 2),
          });
        },
      },
      purity(),
      svelte({ compilerOptions: { runes: true } }),
      // Solid and React both use .tsx. Each JSX plugin is scoped to its own app
      // directory so the two JSX transforms never see the same file.
      solid({ extensions: ['.tsx'], exclude: ['**/apps/react/**'] }),
      react({ include: /apps[\\/]react[\\/].*\.tsx$/ }),
      vue(),
    ],
    resolve: command === 'serve' ? { alias: workspaceAliases() } : production.resolve,
    build: {
      target: production.build.target,
      modulePreload: production.build.modulePreload,
      outDir: 'dist',
      // Sourcemaps so tools/analyze.ts can map minified frames in the
      // .cpuprofile back to source files. Set PROFILE_MINIFY=0 to also
      // disable minification when you need to read raw identifier names.
      sourcemap: true,
      minify: process.env.PROFILE_MINIFY === '0' ? false : production.build.minify,
      rolldownOptions: { input: inputs },
    },
  };
});
