#!/usr/bin/env node
// Builds the flight sim for GitHub Pages into ../docs (served from the main branch's /docs folder).
//
// GitHub Pages limits sites to 1 GB and files to 100 MB, so the LiDAR point clouds (GBs) are left
// out: regions keep only their elevation models, and only those small enough to commit.
//
//   npm run build:pages
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const out = path.resolve(root, '..', 'docs');
const MAX_FILE = 50 * 1024 * 1024; // GitHub warns above 50 MB and rejects above 100 MB

await build({
  root,
  base: './', // relative paths: works at https://<user>.github.io/<repo>/ or anywhere else
  publicDir: false, // public/ holds GBs of LiDAR; copy what fits below
  build: { outDir: out, emptyOutDir: true },
});

// 3D city index.
await fs.cp(path.join(root, 'public', 'cities'), path.join(out, 'cities'), { recursive: true });

// LiDAR regions: elevation models only (no point clouds), if small enough.
const regions = JSON.parse(await fs.readFile(path.join(root, 'public', 'regions', 'regions.json'), 'utf8'));
const kept = [];
for (const r of regions) {
  const src = path.join(root, 'public', r.dem.url);
  const size = (await fs.stat(src).catch(() => null))?.size;
  if (!size) {
    console.log(`region ${r.name}: no elevation model built, skipped`);
    continue;
  }
  if (size > MAX_FILE) {
    console.log(`region ${r.name}: elevation model is ${(size / 1e6).toFixed(0)} MB, too big for Pages, skipped`);
    continue;
  }
  await fs.mkdir(path.dirname(path.join(out, r.dem.url)), { recursive: true });
  await fs.copyFile(src, path.join(out, r.dem.url));
  const { copc: _copc, ...rest } = r;
  kept.push(rest);
  console.log(`region ${r.name}: elevation model ${(size / 1e6).toFixed(1)} MB (point cloud left out)`);
}
await fs.mkdir(path.join(out, 'regions'), { recursive: true });
await fs.writeFile(path.join(out, 'regions', 'regions.json'), JSON.stringify(kept, null, 2));

// Serve files as they are (no Jekyll processing).
await fs.writeFile(path.join(out, '.nojekyll'), '');
console.log(`GitHub Pages build → ${out}`);
