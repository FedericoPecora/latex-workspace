// Builds the editor into a site folder (default: site/). The TeX engine and
// TeX Live tree go in the same folder, laid out by tools/build_texlive.py.
//   node build.mjs [site-folder]
import { build } from 'esbuild';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const out = process.argv[2] || 'site';
mkdirSync(out, { recursive: true });

await build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  minify: true,
  sourcemap: true,
  outfile: join(out, 'app.js'),
  logLevel: 'warning',
});
copyFileSync('index.html', join(out, 'index.html'));
copyFileSync('app.css', join(out, 'app.css'));
copyFileSync('node_modules/pdfjs-dist/build/pdf.worker.min.mjs', join(out, 'pdf.worker.min.mjs'));

// The service worker's cache follows the engine and tree: a new deploy of either
// starts a new cache, and the old one is dropped.
const h = createHash('sha256');
for (const f of ['tl/version.txt', 'engine/busytex.js', 'engine/busytex_pipeline.js']) {
  if (existsSync(join(out, f))) h.update(readFileSync(join(out, f)));
}
writeFileSync(join(out, 'sw.js'), readFileSync('sw.js', 'utf8').replace('__VERSION__', h.digest('hex').slice(0, 16)));
writeFileSync(join(out, '.nojekyll'), '');
console.log(`built ${out}/`);
