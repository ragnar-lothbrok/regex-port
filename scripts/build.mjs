import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { build } from 'esbuild';

for (const d of ['dist', 'site']) rmSync(d, { recursive: true, force: true });
const common = { bundle: true, format: 'esm', target: 'es2022', splitting: true, chunkNames: 'chunks/[name]-[hash]', legalComments: 'none' };

await build({ ...common, entryPoints: ['src/index.ts', 'src/backtracking.ts'], outdir: 'dist', platform: 'neutral' });
await build({ ...common, entryPoints: ['src/cli.ts'], outdir: 'dist', platform: 'node', banner: { js: '#!/usr/bin/env node' } });
await build({ ...common, entryPoints: ['web/app.ts', 'web/worker.ts'], outdir: 'site', platform: 'browser', minify: true });
for (const f of ['index.html', 'style.css', 'icon.svg', 'preview.png', 'robots.txt', 'sitemap.xml']) cpSync(`web/${f}`, `site/${f}`);
// The documentation pages are plain files and are served next to the converter, under docs/.
cpSync('docs', 'site/docs', { recursive: true });

// recheck is bundled, so its licence travels with the output.
const licence = `This software includes recheck (https://github.com/makenowjust-labs/recheck).\n\n${readFileSync('node_modules/recheck/LICENSE', 'utf8')}`;
mkdirSync('dist', { recursive: true });
for (const d of ['dist', 'site']) writeFileSync(`${d}/THIRD_PARTY_LICENSES.txt`, licence);
