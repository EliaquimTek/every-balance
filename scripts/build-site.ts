/** Bundles the demo page into `public/`, next to the directories. */
import { cp, mkdir } from 'node:fs/promises';
import { build } from 'esbuild';

await mkdir('public', { recursive: true });
await build({
  entryPoints: ['site/main.ts', 'site/main.css'],
  bundle: true,
  minify: true,
  sourcemap: true,
  target: 'es2023',
  format: 'esm',
  loader: { '.woff2': 'file' },
  outdir: 'public',
  logLevel: 'warning',
});
for (const file of ['index.html', 'icon.svg']) await cp(`site/${file}`, `public/${file}`);
