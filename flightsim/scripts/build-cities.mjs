#!/usr/bin/env node
// Bakes an index of ICGC's 3D city tilesets into public/cities/ so the sim needs far fewer requests.
//
// The ICGC server is HTTP/1.1 (6 connections per browser) and the older towns split their first
// level into hundreds of tiny external tileset files (Girona: 232). Here each town's tileset gets
// its first level of external tilesets inlined, with every URI made absolute, so the browser
// fetches one local JSON per town and then only the meshes.
//
//   node scripts/build-cities.mjs
import fs from 'node:fs/promises';
import path from 'node:path';

const BASE = 'https://geoserveis.icgc.cat/servei/catalunya/ciutats/3dtiles/v1/';
const OUT = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'public', 'cities');
const CONCURRENCY = 8;

async function getJson(url, tries = 4) {
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      if (i >= tries) throw new Error(`${url}: ${err.message}`);
      await new Promise((r) => setTimeout(r, 500 * 2 ** i));
    }
  }
}

/** Runs async jobs with a concurrency limit. */
async function pool(items, fn) {
  let next = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < items.length) {
        const i = next++;
        await fn(items[i], i);
      }
    }),
  );
}

/** Makes every content URI in a subtree absolute, relative to the JSON it came from. */
function absolutise(node, baseUrl) {
  if (node.content?.uri) node.content.uri = new URL(node.content.uri, baseUrl).href;
  if (node.content?.url) node.content.url = new URL(node.content.url, baseUrl).href; // 3D Tiles 0.0
  for (const c of node.children ?? []) absolutise(c, baseUrl);
}

/** Loads a town tileset and inlines the first external tileset found down each branch. */
async function bakeTown(url) {
  const json = await getJson(url);
  absolutise(json.root, url);
  const external = [];
  const walk = (node) => {
    if (node.content?.uri?.endsWith('.json')) external.push(node);
    else for (const c of node.children ?? []) walk(c);
  };
  walk(json.root);
  let inlined = 0;
  await pool(external, async (node) => {
    const extUrl = node.content.uri;
    const ext = await getJson(extUrl);
    absolutise(ext.root, extUrl);
    // An external tileset's root behaves as the referencing tile's child.
    delete node.content;
    node.children = [...(node.children ?? []), ext.root];
    inlined++;
  });
  return { json, inlined };
}

const root = await getJson(`${BASE}tilesetV1.0.json`);
const towns = [];
for (const c of root.root.children) {
  if (!c.content) continue;
  const url = new URL(c.content.uri, BASE).href;
  if (c.content.uri.endsWith('/tileset.json')) {
    // Barcelona: a tileset of blocks; each block becomes its own town entry.
    const sub = await getJson(url);
    sub.root.children.forEach((b, i) =>
      towns.push({ id: `barcelona-${i + 1}`, name: `Barcelona · ${i + 1}`, url: new URL(b.content.uri, url).href, sphere: b.boundingVolume.sphere }),
    );
  } else {
    const file = c.content.uri.split('/').pop().replace(/\.json$/, '');
    towns.push({ id: file.toLowerCase(), file, url, sphere: c.boundingVolume.sphere });
  }
}

await fs.mkdir(OUT, { recursive: true });
const index = [];
for (const t of towns) {
  const t0 = Date.now();
  const { json, inlined } = await bakeTown(t.url);
  const out = `${t.id}.json`;
  const text = JSON.stringify(json);
  await fs.writeFile(path.join(OUT, out), text);
  index.push({ id: t.id, file: t.file, name: t.name, source: t.url, tileset: `cities/${out}`, sphere: t.sphere });
  console.log(`${t.id.padEnd(40)} ${String(inlined).padStart(4)} inlined  ${(text.length / 1024).toFixed(0).padStart(6)} KB  ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}
await fs.writeFile(path.join(OUT, 'index.json'), JSON.stringify(index, null, 1));
console.log(`${index.length} towns → ${OUT}`);
