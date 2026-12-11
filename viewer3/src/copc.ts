// Minimal COPC (Cloud Optimized Point Cloud) reader: LAS 1.4 header, COPC info VLR
// and hierarchy pages, all fetched with HTTP Range requests.

export type Vec3 = [number, number, number];

export interface CopcHeader {
  pointFormat: number;
  recordLength: number;
  pointCount: number;
  scale: Vec3;
  offset: Vec3;
  min: Vec3;
  max: Vec3;
}

export interface CopcInfo {
  center: Vec3;
  halfSize: number;
  spacing: number;
  rootPage: { offset: number; size: number };
}

export interface HierarchyEntry {
  key: string;
  depth: number;
  x: number;
  y: number;
  z: number;
  offset: number;
  byteSize: number;
  pointCount: number; // -1 => entry points to a child hierarchy page
}

export async function fetchRange(url: string, begin: number, size: number, signal?: AbortSignal): Promise<ArrayBuffer> {
  const res = await fetch(url, { headers: { Range: `bytes=${begin}-${begin + size - 1}` }, signal, cache: 'no-store' });
  if (res.status !== 206 && res.status !== 200) throw new Error(`HTTP ${res.status} for ${url}`);
  const buf = await res.arrayBuffer();
  if (res.status === 200 && buf.byteLength !== size) {
    throw new Error('Server ignored the Range header: COPC needs a server with HTTP Range support');
  }
  return buf;
}

const u64 = (dv: DataView, o: number) => Number(dv.getBigUint64(o, true));

export class CopcFile {
  header!: CopcHeader;
  info!: CopcInfo;
  /** Nodes with point data (pointCount >= 0), keyed "d-x-y-z". */
  nodes = new Map<string, HierarchyEntry>();
  /** Hierarchy pages not yet loaded, keyed by the node key they start at. */
  pendingPages = new Map<string, HierarchyEntry>();
  private loadingPages = new Map<string, Promise<void>>();

  constructor(public url: string) {}

  async open(): Promise<void> {
    const buf = await fetchRange(this.url, 0, 375 + 54 + 160);
    const dv = new DataView(buf);
    const sig = String.fromCharCode(...new Uint8Array(buf, 0, 4));
    if (sig !== 'LASF') throw new Error('Not a LAS/LAZ file');
    const userId = new TextDecoder().decode(new Uint8Array(buf, 375 + 2, 16)).replace(/\0.*$/, '');
    const recordId = dv.getUint16(375 + 18, true);
    if (userId !== 'copc' || recordId !== 1) throw new Error('Not a COPC file (first VLR is not copc/1)');

    const v3 = (o: number): Vec3 => [dv.getFloat64(o, true), dv.getFloat64(o + 8, true), dv.getFloat64(o + 16, true)];
    this.header = {
      pointFormat: dv.getUint8(104) & 0x3f,
      recordLength: dv.getUint16(105, true),
      pointCount: u64(dv, 247),
      scale: v3(131),
      offset: v3(155),
      max: [dv.getFloat64(179, true), dv.getFloat64(195, true), dv.getFloat64(211, true)],
      min: [dv.getFloat64(187, true), dv.getFloat64(203, true), dv.getFloat64(219, true)],
    };
    const io = 375 + 54;
    this.info = {
      center: v3(io),
      halfSize: dv.getFloat64(io + 24, true),
      spacing: dv.getFloat64(io + 32, true),
      rootPage: { offset: u64(dv, io + 40), size: u64(dv, io + 48) },
    };
    await this.loadPage(this.info.rootPage.offset, this.info.rootPage.size);
  }

  private async loadPage(offset: number, size: number): Promise<void> {
    const dv = new DataView(await fetchRange(this.url, offset, size));
    for (let o = 0; o < size; o += 32) {
      const e: HierarchyEntry = {
        depth: dv.getInt32(o, true),
        x: dv.getInt32(o + 4, true),
        y: dv.getInt32(o + 8, true),
        z: dv.getInt32(o + 12, true),
        offset: u64(dv, o + 16),
        byteSize: dv.getInt32(o + 24, true),
        pointCount: dv.getInt32(o + 28, true),
        key: '',
      };
      e.key = `${e.depth}-${e.x}-${e.y}-${e.z}`;
      if (e.pointCount === -1) {
        if (!this.nodes.has(e.key)) this.pendingPages.set(e.key, e);
      } else {
        this.nodes.set(e.key, e);
        this.pendingPages.delete(e.key);
      }
    }
  }

  /** Make sure the hierarchy page that describes `key` is loaded. Returns a promise if it is still loading. */
  ensurePage(key: string): Promise<void> | null {
    const page = this.pendingPages.get(key);
    if (!page) return null;
    let p = this.loadingPages.get(key);
    if (!p) {
      p = this.loadPage(page.offset, page.byteSize).finally(() => this.loadingPages.delete(key));
      this.loadingPages.set(key, p);
    }
    return p;
  }

  /** World-space bounds of an octree node (the cube subdivided), clamped to the data extent. */
  nodeBounds(e: { depth: number; x: number; y: number; z: number }): { min: Vec3; max: Vec3 } {
    const { center, halfSize } = this.info;
    const size = (2 * halfSize) / 2 ** e.depth;
    const min: Vec3 = [center[0] - halfSize + e.x * size, center[1] - halfSize + e.y * size, center[2] - halfSize + e.z * size];
    const max: Vec3 = [min[0] + size, min[1] + size, min[2] + size];
    for (let i = 0; i < 3; i++) {
      min[i] = Math.max(min[i], this.header.min[i]);
      max[i] = Math.min(max[i], this.header.max[i]);
    }
    return { min, max };
  }

  static childKeys(e: { depth: number; x: number; y: number; z: number }): string[] {
    const keys: string[] = [];
    for (let i = 0; i < 8; i++) {
      keys.push(`${e.depth + 1}-${e.x * 2 + (i & 1)}-${e.y * 2 + ((i >> 1) & 1)}-${e.z * 2 + ((i >> 2) & 1)}`);
    }
    return keys;
  }
}
