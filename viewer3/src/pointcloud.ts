import * as THREE from 'three';
import { CopcFile, type HierarchyEntry, type Vec3 } from './copc';
import { WorkerPool } from './workerPool';
import type { DecodedNode } from './decoder.worker';
import { createClassLUT, createPointMaterial, createUniforms, type PointUniforms } from './material';

interface NodeState {
  entry: HierarchyEntry;
  box: THREE.Box3; // render space
  sphere: THREE.Sphere;
  cubeCenter: THREE.Vector3; // render space, unclamped octree cube centre
  state: 'idle' | 'loading' | 'loaded' | 'error';
  points?: THREE.Points;
  lastUsed: number;
  octantDepth: number[];
  failures: number;
  retryAt: number; // performance.now() time after which an errored node may be retried
}

const MAX_RETRIES = 4;

export interface PickResult {
  position: THREE.Vector3; // render space
  absolute: Vec3; // source CRS
  classification: number;
  intensity: number;
  rgb: [number, number, number];
  returnNumber: number;
  numberOfReturns: number;
}

export interface LodStats {
  visibleNodes: number;
  visiblePoints: number;
  loadedNodes: number;
  loadedPoints: number;
  loading: number;
}

/** Streams a COPC file into the scene, choosing octree nodes by screen-space size within a point budget. */
export class PointCloud extends THREE.Group {
  readonly copc: CopcFile;
  readonly origin: Vec3;
  readonly uniforms: PointUniforms;
  readonly material: THREE.ShaderMaterial;
  readonly classLUT: THREE.DataTexture;

  pointBudget = 5_000_000;
  cacheBudget = 12_000_000;
  minNodePixelSize = 80;
  maxConcurrentLoads = 8;

  /** Point count per classification over all nodes loaded so far. */
  readonly classCounts = new Float64Array(256);
  onClassesChanged?: () => void;
  onNodeLoaded?: () => void;

  private nodes = new Map<string, NodeState>();
  private pool = new WorkerPool();
  private loading = 0;
  private frame = 0;
  private visibleNodes: NodeState[] = [];
  private loadedPoints = 0;
  private frustum = new THREE.Frustum();
  private projScreen = new THREE.Matrix4();

  private constructor(copc: CopcFile) {
    super();
    this.copc = copc;
    const { min, max } = copc.header;
    // Render-space origin at the data centre keeps float32 positions small and precise.
    this.origin = [Math.round((min[0] + max[0]) / 2), Math.round((min[1] + max[1]) / 2), Math.round((min[2] + max[2]) / 2)];
    this.classLUT = createClassLUT();
    this.uniforms = createUniforms(this.classLUT);
    this.uniforms.uSpacing.value = copc.info.spacing;
    this.uniforms.uOriginZ.value = this.origin[2];
    this.uniforms.uZRange.value.set(min[2], max[2]);
    this.material = createPointMaterial(this.uniforms);
  }

  static async load(url: string): Promise<PointCloud> {
    const copc = new CopcFile(url);
    await copc.open();
    return new PointCloud(copc);
  }

  get dataBox(): THREE.Box3 {
    const { min, max } = this.copc.header;
    const o = this.origin;
    return new THREE.Box3(
      new THREE.Vector3(min[0] - o[0], min[1] - o[1], min[2] - o[2]),
      new THREE.Vector3(max[0] - o[0], max[1] - o[1], max[2] - o[2]),
    );
  }

  get stats(): LodStats {
    let visiblePoints = 0;
    for (const n of this.visibleNodes) visiblePoints += n.entry.pointCount;
    let loadedNodes = 0;
    for (const n of this.nodes.values()) if (n.state === 'loaded') loadedNodes++;
    return { visibleNodes: this.visibleNodes.length, visiblePoints, loadedNodes, loadedPoints: this.loadedPoints, loading: this.loading };
  }

  private nodeState(key: string): NodeState | null {
    let n = this.nodes.get(key);
    if (n) return n;
    const entry = this.copc.nodes.get(key);
    if (!entry) {
      void this.copc.ensurePage(key)?.then(() => this.onNodeLoaded?.());
      return null;
    }
    const o = this.origin;
    const b = this.copc.nodeBounds(entry);
    const box = new THREE.Box3(
      new THREE.Vector3(b.min[0] - o[0], b.min[1] - o[1], b.min[2] - o[2]),
      new THREE.Vector3(b.max[0] - o[0], b.max[1] - o[1], b.max[2] - o[2]),
    );
    const { center, halfSize } = this.copc.info;
    const size = (2 * halfSize) / 2 ** entry.depth;
    const cubeCenter = new THREE.Vector3(
      center[0] - halfSize + (entry.x + 0.5) * size - o[0],
      center[1] - halfSize + (entry.y + 0.5) * size - o[1],
      center[2] - halfSize + (entry.z + 0.5) * size - o[2],
    );
    n = {
      entry,
      box,
      sphere: box.getBoundingSphere(new THREE.Sphere()),
      cubeCenter,
      // COPC allows empty nodes (no points, offset 0) whose children hold data: nothing to fetch.
      state: entry.pointCount === 0 ? 'loaded' : 'idle',
      lastUsed: 0,
      failures: 0,
      retryAt: 0,
      octantDepth: new Array(8).fill(entry.depth),
    };
    this.nodes.set(key, n);
    return n;
  }

  /** Pick visible nodes for this camera, request missing ones, evict old ones. Call once per frame. */
  update(camera: THREE.PerspectiveCamera, viewportHeight: number): void {
    this.frame++;
    camera.updateMatrixWorld();
    this.projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.projScreen);
    const camPos = camera.position;
    const projFactor = viewportHeight / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
    this.uniforms.uProjFactor.value = projFactor;

    // Best-first traversal: the largest nodes on screen first.
    const heap = new MaxHeap<NodeState>();
    const root = this.nodeState('0-0-0-0');
    if (root) heap.push(root, Infinity);
    const visible: NodeState[] = [];
    const toLoad: { node: NodeState; priority: number }[] = [];
    let budgetLeft = this.pointBudget;
    const now = performance.now();

    while (heap.size) {
      const { item: node, priority } = heap.pop()!;
      if (node.entry.pointCount > budgetLeft) break;
      if (node.state === 'error' && node.failures <= MAX_RETRIES && now >= node.retryAt) node.state = 'idle';
      if (node.state !== 'loaded') {
        if (node.state === 'idle') toLoad.push({ node, priority });
        continue; // refine only below loaded nodes, so coarse levels always arrive first
      }
      budgetLeft -= node.entry.pointCount;
      node.lastUsed = this.frame;
      visible.push(node);

      for (const key of CopcFile.childKeys(node.entry)) {
        const child = this.nodeState(key);
        if (!child || !this.frustum.intersectsBox(child.box)) continue;
        const dist = child.sphere.center.distanceTo(camPos);
        const screenRadius = dist < child.sphere.radius ? Infinity : (child.sphere.radius / dist) * projFactor;
        if (screenRadius < this.minNodePixelSize) continue;
        heap.push(child, screenRadius);
      }
    }

    // Octant depths drive adaptive point size: a point is sized by the deepest level visible around it.
    for (const n of visible) n.octantDepth.fill(n.entry.depth);
    const byKey = new Map(visible.map((n) => [n.entry.key, n]));
    for (const n of [...visible].sort((a, b) => b.entry.depth - a.entry.depth)) {
      const e = n.entry;
      if (e.depth === 0) continue;
      const parent = byKey.get(`${e.depth - 1}-${e.x >> 1}-${e.y >> 1}-${e.z >> 1}`);
      if (!parent) continue;
      const oct = (e.x & 1) | ((e.y & 1) << 1) | ((e.z & 1) << 2);
      parent.octantDepth[oct] = Math.max(parent.octantDepth[oct], ...n.octantDepth);
    }

    for (const n of this.visibleNodes) if (n.points) n.points.visible = false;
    for (const n of visible) if (n.points) n.points.visible = true;
    this.visibleNodes = visible;

    toLoad.sort((a, b) => b.priority - a.priority);
    for (const { node } of toLoad) {
      if (this.loading >= this.maxConcurrentLoads || this.pool.available === 0) break;
      this.loadNode(node);
    }
    this.evict();
  }

  private loadNode(node: NodeState): void {
    node.state = 'loading';
    this.loading++;
    const h = this.copc.header;
    this.pool
      .decode({
        url: new URL(this.copc.url, location.href).href,
        offset: node.entry.offset,
        byteSize: node.entry.byteSize,
        pointCount: node.entry.pointCount,
        pointFormat: h.pointFormat,
        recordLength: h.recordLength,
        scale: h.scale,
        lasOffset: h.offset,
        origin: this.origin,
      })
      .then((data) => this.onDecoded(node, data))
      .catch((err) => {
        node.failures++;
        node.retryAt = performance.now() + 500 * 2 ** node.failures;
        node.state = 'error';
        const final = node.failures > MAX_RETRIES;
        console[final ? 'error' : 'warn'](`Node ${node.entry.key} failed (attempt ${node.failures}${final ? ', giving up' : ''}):`, err);
      })
      .finally(() => {
        this.loading--;
        this.onNodeLoaded?.();
      });
  }

  private onDecoded(node: NodeState, d: DecodedNode): void {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(d.position, 3));
    g.setAttribute('rgb', new THREE.BufferAttribute(d.color, 3, true));
    g.setAttribute('nir', new THREE.BufferAttribute(d.nir, 1, true));
    g.setAttribute('intensity', new THREE.BufferAttribute(d.intensity, 1, true));
    g.setAttribute('classification', new THREE.BufferAttribute(d.classification, 1, false));
    g.setAttribute('returns', new THREE.BufferAttribute(d.returns, 2, false));
    g.boundingBox = node.box.clone();
    g.boundingSphere = node.sphere.clone();

    const pts = new THREE.Points(g, this.material);
    pts.frustumCulled = false; // culling is done per node in update()
    pts.visible = false;
    pts.matrixAutoUpdate = false;
    pts.userData.node = node;
    pts.onBeforeRender = () => {
      this.uniforms.uOctantDepth.value = node.octantDepth;
      this.uniforms.uNodeCenter.value.copy(node.cubeCenter);
      this.material.uniformsNeedUpdate = true;
    };
    node.points = pts;
    node.state = 'loaded';
    this.loadedPoints += d.pointCount;
    this.add(pts);

    let newClass = false;
    for (let c = 0; c < 256; c++) {
      if (d.classCounts[c] === 0) continue;
      if (this.classCounts[c] === 0) newClass = true;
      this.classCounts[c] += d.classCounts[c];
    }
    if (newClass) this.onClassesChanged?.();
  }

  private evict(): void {
    if (this.loadedPoints <= this.cacheBudget) return;
    const candidates = [...this.nodes.values()]
      .filter((n) => n.points && n.lastUsed !== this.frame)
      .sort((a, b) => a.lastUsed - b.lastUsed);
    for (const n of candidates) {
      if (this.loadedPoints <= this.cacheBudget) break;
      this.remove(n.points!);
      n.points!.geometry.dispose();
      n.points = undefined;
      n.state = 'idle';
      this.loadedPoints -= n.entry.pointCount;
    }
  }

  /**
   * Robust ranges from the points loaded so far, ignoring hidden classes (e.g. noise):
   * elevation and intensity at the given low/high percentiles. Null until data has arrived.
   */
  sampleRanges(lo = 0.01, hi = 0.99): { z: [number, number]; intensity: [number, number] } | null {
    const lut = this.classLUT.image.data as Uint8Array;
    const zs: number[] = [], is: number[] = [];
    for (const n of this.nodes.values()) {
      if (!n.points) continue;
      const a = n.points.geometry.attributes;
      const pos = a.position.array as Float32Array, cls = a.classification.array as Uint8Array;
      const inten = a.intensity.array as Uint16Array;
      const step = Math.max(1, Math.floor(cls.length / 20000));
      for (let i = 0; i < cls.length; i += step) {
        if (lut[cls[i] * 4 + 3] === 0) continue;
        zs.push(pos[i * 3 + 2] + this.origin[2]);
        is.push(inten[i]);
      }
    }
    if (zs.length < 100) return null;
    const pct = (v: number[], q: number) => v[Math.min(v.length - 1, Math.floor(q * v.length))];
    zs.sort((x, y) => x - y);
    is.sort((x, y) => x - y);
    return { z: [pct(zs, lo), pct(zs, hi)], intensity: [pct(is, lo), pct(is, hi)] };
  }

  /** Closest visible point to a ray, within `tolerancePx` pixels. */
  pick(ray: THREE.Ray, camera: THREE.PerspectiveCamera, viewportHeight: number, tolerancePx = 4): PickResult | null {
    const radPerPx = (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2)) / viewportHeight;
    const k = radPerPx * tolerancePx;
    const lut = this.classLUT.image.data as Uint8Array;
    const zClip = this.uniforms.uZClip.value;
    const oz = this.origin[2];
    const ox = ray.origin.x, oy = ray.origin.y, ozr = ray.origin.z;
    const dx = ray.direction.x, dy = ray.direction.y, dz = ray.direction.z;
    let bestT = Infinity;
    let best: { node: NodeState; i: number } | null = null;
    const grown = new THREE.Box3();

    for (const node of this.visibleNodes) {
      if (!node.points) continue;
      // Grow the node box by the pick tolerance at its far side before testing the ray.
      const farDist = node.sphere.center.distanceTo(ray.origin) + node.sphere.radius;
      if (!ray.intersectsBox(grown.copy(node.box).expandByScalar(farDist * k))) continue;
      const g = node.points!.geometry;
      const pos = g.attributes.position.array as Float32Array;
      const cls = g.attributes.classification.array as Uint8Array;
      const n = node.entry.pointCount;
      for (let i = 0; i < n; i++) {
        const vx = pos[i * 3] - ox, vy = pos[i * 3 + 1] - oy, vz = pos[i * 3 + 2] - ozr;
        const t = vx * dx + vy * dy + vz * dz;
        if (t <= 0 || t >= bestT) continue;
        const perp2 = vx * vx + vy * vy + vz * vz - t * t;
        const tol = t * k;
        if (perp2 > tol * tol) continue;
        if (lut[cls[i] * 4 + 3] === 0) continue;
        const z = pos[i * 3 + 2] + oz;
        if (z < zClip.x || z > zClip.y) continue;
        bestT = t;
        best = { node, i };
      }
    }
    if (!best) return null;
    const a = best.node.points!.geometry.attributes;
    const i = best.i;
    const p = new THREE.Vector3().fromArray(a.position.array as Float32Array, i * 3);
    const rgb = a.rgb.array as Uint8Array;
    const ret = a.returns.array as Uint8Array;
    return {
      position: p,
      absolute: [p.x + this.origin[0], p.y + this.origin[1], p.z + this.origin[2]],
      classification: (a.classification.array as Uint8Array)[i],
      intensity: (a.intensity.array as Uint16Array)[i],
      rgb: [rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]],
      returnNumber: ret[i * 2],
      numberOfReturns: ret[i * 2 + 1],
    };
  }
}

class MaxHeap<T> {
  private items: { item: T; priority: number }[] = [];
  get size() {
    return this.items.length;
  }
  push(item: T, priority: number) {
    const a = this.items;
    a.push({ item, priority });
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].priority >= a[i].priority) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop() {
    const a = this.items;
    if (!a.length) return undefined;
    const top = a[0];
    const last = a.pop()!;
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < a.length && a[l].priority > a[m].priority) m = l;
        if (r < a.length && a[r].priority > a[m].priority) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
}
