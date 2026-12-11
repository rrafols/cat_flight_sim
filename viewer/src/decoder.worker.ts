/// <reference lib="webworker" />
// Fetches one COPC node (a LAZ chunk) with a Range request, decompresses it with
// laz-perf (WASM) and converts the LAS point records to GPU-ready typed arrays.

import createLazPerf, { type LazPerf } from 'laz-perf/lib/worker/laz-perf.js';
import wasmUrl from 'laz-perf/lib/worker/laz-perf.wasm?url';

export interface DecodeRequest {
  id: number;
  url: string;
  offset: number;
  byteSize: number;
  pointCount: number;
  pointFormat: number;
  recordLength: number;
  scale: [number, number, number];
  lasOffset: [number, number, number];
  origin: [number, number, number];
}

export interface DecodedNode {
  id: number;
  pointCount: number;
  position: Float32Array; // xyz relative to origin
  color: Uint8Array; // rgb, 8-bit
  nir: Uint8Array; // near infrared, 8-bit
  intensity: Uint16Array;
  classification: Uint8Array;
  returns: Uint8Array; // [returnNumber, numberOfReturns] per point
  classCounts: Uint32Array; // histogram over 256 classes
}

// laz-perf's Emscripten loader checks for importScripts, which module workers lack.
const g = self as unknown as { importScripts?: unknown };
if (typeof g.importScripts !== 'function') g.importScripts = () => {};

let lazPerf: Promise<LazPerf> | null = null;
const getLazPerf = () => (lazPerf ??= createLazPerf({ locateFile: () => wasmUrl }));

self.onmessage = async (ev: MessageEvent<DecodeRequest>) => {
  const req = ev.data;
  try {
    // no-store: Chrome locks its cache entry per URL, which serialises parallel Range
    // requests to one big file (and can serve stale pieces if the file is replaced).
    const res = await fetch(req.url, {
      headers: { Range: `bytes=${req.offset}-${req.offset + req.byteSize - 1}` },
      cache: 'no-store',
    });
    if (res.status !== 206) throw new Error(`HTTP ${res.status}: Range request not honoured`);
    const compressed = new Uint8Array(await res.arrayBuffer());
    const out = decode(await getLazPerf(), compressed, req);
    self.postMessage(out, [
      out.position.buffer,
      out.color.buffer,
      out.nir.buffer,
      out.intensity.buffer,
      out.classification.buffer,
      out.returns.buffer,
      out.classCounts.buffer,
    ]);
  } catch (err) {
    self.postMessage({ id: req.id, error: String(err) });
  }
};

function decode(lp: LazPerf, compressed: Uint8Array, req: DecodeRequest): DecodedNode {
  const { pointCount: n, pointFormat, recordLength: rl, scale, lasOffset, origin } = req;
  if (pointFormat < 6 || pointFormat > 8) throw new Error(`Unsupported point format ${pointFormat}`);

  const inPtr = lp._malloc(compressed.byteLength);
  const outPtr = lp._malloc(n * rl);
  const decoder = new lp.ChunkDecoder();
  try {
    lp.HEAPU8.set(compressed, inPtr);
    decoder.open(pointFormat, rl, inPtr);
    for (let i = 0; i < n; i++) decoder.getPoint(outPtr + i * rl);

    const dv = new DataView(lp.HEAPU8.buffer, outPtr, n * rl);
    const position = new Float32Array(n * 3);
    const color = new Uint8Array(n * 3);
    const nir = new Uint8Array(n);
    const intensity = new Uint16Array(n);
    const classification = new Uint8Array(n);
    const returns = new Uint8Array(n * 2);
    const classCounts = new Uint32Array(256);
    const hasRgb = pointFormat >= 7;
    const hasNir = pointFormat === 8;
    // Fold the LAS offset and our render origin together so float32 keeps sub-mm precision.
    const ox = lasOffset[0] - origin[0], oy = lasOffset[1] - origin[1], oz = lasOffset[2] - origin[2];

    for (let i = 0, o = 0; i < n; i++, o += rl) {
      position[i * 3] = dv.getInt32(o, true) * scale[0] + ox;
      position[i * 3 + 1] = dv.getInt32(o + 4, true) * scale[1] + oy;
      position[i * 3 + 2] = dv.getInt32(o + 8, true) * scale[2] + oz;
      intensity[i] = dv.getUint16(o + 12, true);
      const r = dv.getUint8(o + 14);
      returns[i * 2] = r & 0x0f;
      returns[i * 2 + 1] = r >> 4;
      const c = dv.getUint8(o + 16);
      classification[i] = c;
      classCounts[c]++;
      if (hasRgb) {
        color[i * 3] = dv.getUint16(o + 30, true) >> 8;
        color[i * 3 + 1] = dv.getUint16(o + 32, true) >> 8;
        color[i * 3 + 2] = dv.getUint16(o + 34, true) >> 8;
      } else {
        color[i * 3] = color[i * 3 + 1] = color[i * 3 + 2] = 200;
      }
      if (hasNir) nir[i] = dv.getUint16(o + 36, true) >> 8;
    }
    return { id: req.id, pointCount: n, position, color, nir, intensity, classification, returns, classCounts };
  } finally {
    decoder.delete();
    lp._free(inPtr);
    lp._free(outPtr);
  }
}
