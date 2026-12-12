import * as THREE from 'three';
import { latToTileY, lonToTileX, toUTM, tileLat, tileLon, fromUTM } from '../geo';
import { ELEV_MAX_Z, tileIndices } from './mesh';
import type { BuiltTile, TerrainWorkerMsg } from './terrain.worker';
import { sampleRegion, type DemRegion } from './dem';
import TerrainWorker from './terrain.worker?worker';

const ORTHO_URL = 'https://geoserveis.icgc.cat/servei/catalunya/mapa-base/wmts/orto/MON3857NW';
const ROOT_Z = 7;
// Catalonia plus a margin into Aragon, Andorra, France and the sea.
const AREA = { west: -0.6, east: 4.2, south: 40.0, north: 43.4 };

/** Uniforms shared by every terrain tile: towns with a 3D city mesh loaded (x, y, radius, fade). */
export const terrainUniforms = {
  uCities: { value: Array.from({ length: 40 }, () => new THREE.Vector4()) },
  uCityCount: { value: 0 },
  /** Top-down coverage of the loaded city meshes (cities.ts); r = 1 where a mesh is drawn. */
  uCityMask: { value: null as THREE.Texture | null },
  /** Mask placement: centre x, y and half-size (m); half-size 0 = no mask. */
  uMaskRect: { value: new THREE.Vector3() },
};

/**
 * Sea in the orthophotos is near-black and differs between zoom levels, which shows tile seams.
 * Where the terrain sits at sea level and the photo is dark, draw a uniform water colour instead.
 *
 * Inside towns that have a 3D city mesh loaded, the terrain's depth is pushed back so the mesh
 * (which has its own, sharper ground) wins wherever the two are within a few tens of metres.
 * That alone fails at grazing angles: a 30 m DEM that is 10 m off on a slope sits 100+ m in front of
 * the mesh along a low view ray. So wherever the coverage mask says a mesh is drawn, the terrain is
 * pushed behind everything. The mask is eroded by a texel or two so the mesh's ragged edge keeps the
 * plain bias and never shows a gap.
 */
function patchTerrain(shader: THREE.WebGLProgramParametersWithUniforms): void {
  shader.uniforms.uCities = terrainUniforms.uCities;
  shader.uniforms.uCityCount = terrainUniforms.uCityCount;
  shader.uniforms.uCityMask = terrainUniforms.uCityMask;
  shader.uniforms.uMaskRect = terrainUniforms.uMaskRect;
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', '#include <common>\nvarying vec3 vWorldPos;')
    .replace('#include <begin_vertex>', '#include <begin_vertex>\nvWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;');
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', '#include <common>\nvarying vec3 vWorldPos;\nuniform vec4 uCities[40];\nuniform int uCityCount;\nuniform sampler2D uCityMask;\nuniform vec3 uMaskRect;')
    .replace(
      '#include <map_fragment>',
      `#include <map_fragment>
      float luma = dot(diffuseColor.rgb, vec3(0.2126, 0.7152, 0.0722)); // linear
      if (vWorldPos.z < 0.6 && luma < 0.06) {
        diffuseColor.rgb = mix(vec3(0.010, 0.050, 0.095), vec3(0.020, 0.085, 0.135), smoothstep(0.0, 0.06, luma));
      }`,
    )
    .replace(
      '#include <logdepthbuf_fragment>',
      `#if defined( USE_LOGARITHMIC_DEPTH_BUFFER )
      float inCity = 0.0;
      for (int i = 0; i < 40; i++) {
        if (i >= uCityCount) break;
        vec4 c = uCities[i];
        inCity = max(inCity, 1.0 - smoothstep(c.z, c.z + c.w, distance(vWorldPos.xy, c.xy)));
      }
      // Depth bias in metres along the view axis: enough to sink 30 m DEM bumps under the mesh,
      // and always more than any city tile's own bias (cities.ts, ≤ 25 m + 0.004 × depth).
      float bias = inCity * (40.0 + 0.01 * vFragDepth);
      if (uMaskRect.z > 0.0 && inCity > 0.0) {
        vec2 uv = (vWorldPos.xy - uMaskRect.xy) / (2.0 * uMaskRect.z) + 0.5;
        if (all(greaterThan(uv, vec2(0.002))) && all(lessThan(uv, vec2(0.998)))) {
          vec2 t = 1.5 / vec2(textureSize(uCityMask, 0));
          float covered = min(
            min(texture(uCityMask, uv).r, min(texture(uCityMask, uv + vec2(t.x, 0.0)).r, texture(uCityMask, uv - vec2(t.x, 0.0)).r)),
            min(texture(uCityMask, uv + vec2(0.0, t.y)).r, texture(uCityMask, uv - vec2(0.0, t.y)).r));
          bias += step(0.5, covered) * (2000.0 + 3.0 * vFragDepth);
        }
      }
      gl_FragDepth = vIsPerspective == 0.0 ? gl_FragCoord.z : log2( vFragDepth + bias ) * logDepthBufFC * 0.5;
      #endif`,
    );
}

interface Tile {
  z: number;
  x: number;
  y: number;
  key: string;
  parent: Tile | null;
  children: Tile[] | null;
  state: 'idle' | 'loading' | 'ready' | 'error';
  mesh?: THREE.Mesh;
  box: THREE.Box3; // world frame
  sizeM: number; // approx. edge length in metres
  lastUsed: number;
  inLidar: boolean;
  lidarRes: number; // finest LiDAR model resolution under the tile (Infinity if none)
  retryAt: number;
}

export interface TerrainStats {
  rendered: number;
  loaded: number;
  loading: number;
  maxZ: number;
}

/**
 * Quadtree terrain over Web Mercator XYZ tiles, rendered in the UTM world frame.
 * Elevation: Terrarium tiles (+ LiDAR DEMs); texture: ICGC orthophoto tiles.
 */
export class Terrain extends THREE.Group {
  lodFactor = 2.4; // split a tile when the camera is closer than lodFactor × its size
  maxZ = 17;
  maxZLidar = 18;
  maxConcurrent = 20;
  maxTiles = 900;

  private roots: Tile[] = [];
  private tiles = new Map<string, Tile>();
  private workers: Worker[] = [];
  private pending = new Map<number, { resolve: (t: BuiltTile) => void; reject: (e: Error) => void }>();
  private nextId = 1;
  private loading = 0;
  private frame = 0;
  private rendered: Tile[] = [];
  private material: THREE.MeshLambertMaterial;
  private fallbackTexture: THREE.Texture;
  private frustum = new THREE.Frustum();
  private projScreen = new THREE.Matrix4();
  private raycaster = new THREE.Raycaster();
  private maxAnisotropy: number;
  private lidarBoxes: THREE.Box2[] = [];
  private regions: DemRegion[] = [];
  onTileLoaded?: () => void;

  constructor(
    renderer: THREE.WebGLRenderer,
    private origin: [number, number],
  ) {
    super();
    this.maxAnisotropy = renderer.capabilities.getMaxAnisotropy();
    this.material = new THREE.MeshLambertMaterial({ color: 0xffffff, side: THREE.DoubleSide });
    const c = document.createElement('canvas');
    c.width = c.height = 1;
    c.getContext('2d')!.fillStyle = '#6f7a5e';
    c.getContext('2d')!.fillRect(0, 0, 1, 1);
    this.fallbackTexture = new THREE.CanvasTexture(c);
    this.fallbackTexture.colorSpace = THREE.SRGBColorSpace;

    const n = Math.max(2, Math.min(6, (navigator.hardwareConcurrency || 4) - 2));
    for (let i = 0; i < n; i++) {
      const w = new TerrainWorker();
      w.onmessage = (ev: MessageEvent<BuiltTile | { id: number; error: string }>) => {
        const p = this.pending.get(ev.data.id);
        this.pending.delete(ev.data.id);
        if (!p) return;
        if ('error' in ev.data) p.reject(new Error(ev.data.error));
        else p.resolve(ev.data);
      };
      this.workers.push(w);
    }

    const x0 = Math.floor(lonToTileX(AREA.west, ROOT_Z)), x1 = Math.floor(lonToTileX(AREA.east, ROOT_Z));
    const y0 = Math.floor(latToTileY(AREA.north, ROOT_Z)), y1 = Math.floor(latToTileY(AREA.south, ROOT_Z));
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) this.roots.push(this.getTile(ROOT_Z, x, y, null));
  }

  /** High-detail LiDAR ground models; tiles over them get extra depth and resolution. */
  setRegions(regions: DemRegion[]): void {
    this.regions = regions;
    this.lidarBoxes = regions.map(
      (r) =>
        new THREE.Box2(
          new THREE.Vector2(r.originE - this.origin[0], r.originN - r.height * r.resolution - this.origin[1]),
          new THREE.Vector2(r.originE + r.width * r.resolution - this.origin[0], r.originN - this.origin[1]),
        ),
    );
    for (const w of this.workers) {
      const msg: TerrainWorkerMsg = { type: 'regions', regions };
      w.postMessage(msg);
    }
    for (const t of this.tiles.values()) {
      t.lidarRes = this.lidarResolution(t.box);
      t.inLidar = t.lidarRes < Infinity;
    }
  }

  get stats(): TerrainStats {
    let loaded = 0, maxZ = 0;
    for (const t of this.tiles.values()) if (t.state === 'ready') loaded++;
    for (const t of this.rendered) maxZ = Math.max(maxZ, t.z);
    return { rendered: this.rendered.length, loaded, loading: this.loading, maxZ };
  }

  /** Finest resolution of the LiDAR models under a footprint, or Infinity. */
  private lidarResolution(box: THREE.Box3): number {
    let res = Infinity;
    this.lidarBoxes.forEach((b, i) => {
      if (box.min.x < b.max.x && box.max.x > b.min.x && box.min.y < b.max.y && box.max.y > b.min.y) {
        res = Math.min(res, this.regions[i].resolution);
      }
    });
    return res;
  }

  private getTile(z: number, x: number, y: number, parent: Tile | null): Tile {
    const key = `${z}/${x}/${y}`;
    let t = this.tiles.get(key);
    if (t) return t;
    // Footprint in the world frame from the four corners.
    const box = new THREE.Box3();
    for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      const [E, N] = toUTM(tileLat(y + dy, z), tileLon(x + dx, z));
      box.expandByPoint(new THREE.Vector3(E - this.origin[0], N - this.origin[1], 0));
    }
    box.min.z = parent ? parent.box.min.z : -50;
    box.max.z = parent ? parent.box.max.z : 3500;
    t = {
      z, x, y, key, parent, children: null, state: 'idle', box,
      sizeM: box.max.x - box.min.x, lastUsed: 0, inLidar: false, lidarRes: Infinity, retryAt: 0,
    };
    t.lidarRes = this.lidarResolution(box);
    t.inLidar = t.lidarRes < Infinity;
    this.tiles.set(key, t);
    return t;
  }

  private childrenOf(t: Tile): Tile[] {
    if (!t.children) {
      t.children = [];
      for (let dy = 0; dy < 2; dy++)
        for (let dx = 0; dx < 2; dx++) t.children.push(this.getTile(t.z + 1, t.x * 2 + dx, t.y * 2 + dy, t));
    }
    return t.children;
  }

  update(camera: THREE.PerspectiveCamera): void {
    this.frame++;
    camera.updateMatrixWorld();
    this.projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.projScreen);
    const cam = camera.position;
    const render: Tile[] = [];
    const want: { t: Tile; d: number }[] = [];
    const now = performance.now();

    const request = (t: Tile, d: number) => {
      if (t.state === 'error' && now > t.retryAt) t.state = 'idle';
      if (t.state === 'idle') want.push({ t, d });
    };

    const visit = (t: Tile) => {
      t.lastUsed = this.frame;
      if (!this.frustum.intersectsBox(t.box)) return;
      const d = t.box.distanceToPoint(cam);
      // 1 m models get one more level so building edges stay sharp.
      const maxZ = !t.inLidar ? this.maxZ : t.lidarRes <= 1 ? this.maxZLidar + 1 : this.maxZLidar;
      if (t.z < maxZ && d < t.sizeM * this.lodFactor) {
        const kids = this.childrenOf(t);
        if (kids.every((k) => k.state === 'ready')) {
          kids.forEach(visit);
          return;
        }
        for (const k of kids) {
          k.lastUsed = this.frame;
          request(k, k.box.distanceToPoint(cam));
        }
      }
      if (t.state === 'ready') render.push(t);
      else request(t, d);
    };
    for (const r of this.roots) {
      r.lastUsed = this.frame;
      if (r.state !== 'ready') request(r, 0);
      else visit(r);
    }

    for (const t of this.rendered) t.mesh!.visible = false;
    for (const t of render) t.mesh!.visible = true;
    this.rendered = render;

    want.sort((a, b) => a.d - b.d);
    for (const { t } of want) {
      if (this.loading >= this.maxConcurrent) break;
      this.load(t);
    }
    if (this.frame % 30 === 0) this.evict();
  }

  private async load(t: Tile): Promise<void> {
    t.state = 'loading';
    this.loading++;
    try {
      const seg = t.inLidar && t.z >= 14 ? 64 : 32;
      const [built, texture] = await Promise.all([this.buildMesh(t, seg), this.loadTexture(t)]);
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(built.position, 3));
      g.setAttribute('normal', new THREE.BufferAttribute(built.normal, 3));
      g.setAttribute('uv', new THREE.BufferAttribute(built.uv, 2));
      g.setIndex(new THREE.BufferAttribute(tileIndices(seg), 1));
      g.computeBoundingSphere();
      const mat = this.material.clone();
      mat.map = texture;
      mat.onBeforeCompile = patchTerrain;
      mat.customProgramCacheKey = () => 'terrain-v3';
      const mesh = new THREE.Mesh(g, mat);
      mesh.position.set(built.center[0], built.center[1], 0);
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      mesh.visible = false;
      t.box.min.z = built.minH - 1;
      t.box.max.z = built.maxH + 1;
      t.mesh = mesh;
      t.state = 'ready';
      this.add(mesh);
    } catch (err) {
      console.warn(`Terrain tile ${t.key} failed:`, err);
      t.state = 'error';
      t.retryAt = performance.now() + 5000;
    } finally {
      this.loading--;
      this.onTileLoaded?.();
    }
  }

  private buildMesh(t: Tile, seg: number): Promise<BuiltTile> {
    // Workers run several builds at once (they mostly wait on the network). Tiles sharing an
    // elevation tile go to the same worker so its cache serves them all.
    const ez = Math.min(t.z, ELEV_MAX_Z), sh = t.z - ez;
    const w = this.workers[(((t.x >> sh) * 7 + (t.y >> sh) * 13) >>> 0) % this.workers.length];
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const msg: TerrainWorkerMsg = { type: 'build', id, z: t.z, x: t.x, y: t.y, seg, origin: this.origin };
      w.postMessage(msg);
    });
  }

  private async loadTexture(t: Tile): Promise<THREE.Texture> {
    try {
      const res = await fetch(`${ORTHO_URL}/${t.z}/${t.x}/${t.y}.png`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bmp = await createImageBitmap(await res.blob(), { imageOrientation: 'none' });
      const tex = new THREE.Texture(bmp);
      tex.flipY = false;
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = this.maxAnisotropy;
      tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
      tex.needsUpdate = true;
      return tex;
    } catch {
      return this.fallbackTexture; // outside orthophoto coverage
    }
  }

  private evict(): void {
    let ready = 0;
    for (const t of this.tiles.values()) if (t.state === 'ready') ready++;
    if (ready <= this.maxTiles) return;
    const old = [...this.tiles.values()]
      .filter((t) => t.state === 'ready' && t.z > ROOT_Z && t.lastUsed < this.frame - 60)
      .sort((a, b) => a.lastUsed - b.lastUsed || b.z - a.z);
    for (const t of old) {
      if (ready <= this.maxTiles * 0.8) break;
      if (t.children?.some((c) => c.state !== 'idle')) continue; // drop leaves first
      this.disposeTile(t);
      ready--;
    }
  }

  private disposeTile(t: Tile): void {
    const m = t.mesh!;
    this.remove(m);
    m.geometry.dispose();
    const mat = m.material as THREE.MeshLambertMaterial;
    if (mat.map && mat.map !== this.fallbackTexture) {
      (mat.map.image as ImageBitmap).close?.();
      mat.map.dispose();
    }
    mat.dispose();
    t.mesh = undefined;
    t.state = 'idle';
    if (t.children?.every((c) => c.state === 'idle' && !c.children)) {
      for (const c of t.children) this.tiles.delete(c.key);
      t.children = null;
    }
  }

  /** Ground height (m above sea level) at a world-frame position, or null if no tile is loaded there. */
  heightAt(wx: number, wy: number): number | null {
    // Exact LiDAR model where available.
    for (const r of this.regions) {
      const h = sampleRegion(r, wx + this.origin[0], wy + this.origin[1]);
      if (h !== null) return h;
    }
    // Otherwise raycast the finest loaded tile under the point.
    const [lat, lon] = fromUTM(wx + this.origin[0], wy + this.origin[1]);
    let best: Tile | null = null;
    for (const root of this.roots) {
      let t: Tile | null = root;
      while (t) {
        const fx = lonToTileX(lon, t.z), fy = latToTileY(lat, t.z);
        if (Math.floor(fx) !== t.x || Math.floor(fy) !== t.y) break;
        if (t.state === 'ready') best = t;
        if (!t.children) break;
        t = t.children[(Math.floor(fy * 2) - t.y * 2) * 2 + (Math.floor(fx * 2) - t.x * 2)] ?? null;
      }
      if (best) break;
    }
    if (!best?.mesh) return null;
    this.raycaster.set(new THREE.Vector3(wx, wy, 10000), new THREE.Vector3(0, 0, -1));
    this.raycaster.far = 20000;
    const hit = this.raycaster.intersectObject(best.mesh, false)[0];
    return hit ? hit.point.z : null;
  }
}
