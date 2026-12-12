// ICGC photo-textured 3D city models (3D Tiles 1.0/1.1, ContextCapture b3dm meshes in ECEF).
// One TilesRenderer per town, created when the camera comes near and disposed when it leaves.
// Each loaded tile is placed in the sim's UTM frame with its own linearised ECEF → UTM transform,
// so curvature and meridian convergence stay exact across a town (and across Barcelona's blocks).
import * as THREE from 'three';
import { TilesRenderer } from '3d-tiles-renderer';
import { GLTFExtensionsPlugin } from '3d-tiles-renderer/plugins';
import { ecefToGeodetic, toUTM } from './geo';
import { geoidHeight } from './geoid';

const BASE = 'https://geoserveis.icgc.cat/servei/catalunya/ciutats/3dtiles/v1/';
const ROOT = `${BASE}tilesetV1.0.json`;
const ACTIVATE = 12_000; // load a town when the camera is this close to its edge (m)
const DEACTIVATE = 16_000;
/** Concurrent requests to ICGC: about the browser's HTTP/1.1 limit, so the nearest tiles go first. */
const MAX_DOWNLOADS = 8;

const NAMES: Record<string, string> = {
  Rubi: 'Rubí', LloretdeMar: 'Lloret de Mar', Tarrega: 'Tàrrega', StaColomaFarners: 'Santa Coloma de Farners',
  LaBisbal: "La Bisbal d'Empordà", Vendrell: 'El Vendrell', Montornes: 'Montornès del Vallès',
  SantJoanDespi: 'Sant Joan Despí', RodaTer: 'Roda de Ter', Vallbona: 'Vallbona de les Monges',
  PinedaMar: 'Pineda de Mar', BorgesBlanques: 'Les Borges Blanques', StAdria: 'Sant Adrià de Besòs',
};

interface SphereJson {
  boundingVolume: { sphere: [number, number, number, number] };
  content?: { uri: string };
}

export interface City {
  name: string;
  year: string;
  url: string;
  /** Centre in the world frame and horizontal radius (m). */
  x: number;
  y: number;
  radius: number;
  ecef: [number, number, number];
  tiles: TilesRenderer | null;
}

/** ECEF → world frame (UTM relative to origin, Z = height above sea level). */
function ecefToWorld(origin: [number, number], X: number, Y: number, Z: number): [number, number, number] {
  const [lat, lon, h] = ecefToGeodetic(X, Y, Z);
  const [E, N] = toUTM(lat, lon);
  return [E - origin[0], N - origin[1], h - geoidHeight(lat, lon)];
}

/** Affine transform matching ecefToWorld to first order around an ECEF point. */
function placementAt(origin: [number, number], X: number, Y: number, Z: number): THREE.Matrix4 {
  const f0 = ecefToWorld(origin, X, Y, Z);
  const d = 2; // m; central differences, error ~ d²/R ≈ nothing
  const col = (dx: number, dy: number, dz: number) => {
    const a = ecefToWorld(origin, X + dx, Y + dy, Z + dz);
    const b = ecefToWorld(origin, X - dx, Y - dy, Z - dz);
    return [(a[0] - b[0]) / (2 * d), (a[1] - b[1]) / (2 * d), (a[2] - b[2]) / (2 * d)];
  };
  const cx = col(d, 0, 0), cy = col(0, d, 0), cz = col(0, 0, d);
  const m = new THREE.Matrix4().set(
    cx[0], cy[0], cz[0], 0,
    cx[1], cy[1], cz[1], 0,
    cx[2], cy[2], cz[2], 0,
    0, 0, 0, 1,
  );
  // Translation so that the centre maps exactly: t = f(c) − J·c.
  const jc = new THREE.Vector3(X, Y, Z).applyMatrix4(m);
  m.setPosition(f0[0] - jc.x, f0[1] - jc.y, f0[2] - jc.z);
  return m;
}

/**
 * Rotation + uniform scale nearest to placementAt (the tiles library needs a uniform scale on its
 * group to compute screen-space error). Used only for the town's culling/LOD frame.
 */
function groupFrameAt(origin: [number, number], X: number, Y: number, Z: number): THREE.Matrix4 {
  const pos = new THREE.Vector3(), q = new THREE.Quaternion(), sc = new THREE.Vector3();
  placementAt(origin, X, Y, Z).decompose(pos, q, sc);
  q.normalize(); // the Jacobian is only nearly orthogonal (horizontal scale k ≠ vertical 1)
  const k = (sc.x + sc.y + sc.z) / 3;
  const m = new THREE.Matrix4().compose(new THREE.Vector3(), q, new THREE.Vector3(k, k, k));
  const f0 = ecefToWorld(origin, X, Y, Z);
  const c = new THREE.Vector3(X, Y, Z).applyMatrix4(m);
  return m.setPosition(f0[0] - c.x, f0[1] - c.y, f0[2] - c.z);
}

type CityUniforms = {
  uCities: { value: THREE.Vector4[] };
  uCityCount: { value: number };
  uCityMask: { value: THREE.Texture | null };
  uMaskRect: { value: THREE.Vector3 };
};

/** Coverage mask (terrain.ts): a top-down render of the city tiles around the camera. */
const MASK_SIZE = 2048; // texels
const MASK_HALF = 4000; // m; ~3.9 m per texel


/**
 * Neighbouring meshes overlap (Barcelona's blocks, Sant Adrià, Badalona…) with the same ground a
 * metre apart, which z-fights; and a block often has only a coarse edge tile where its neighbour
 * has full detail. So each tile is pushed back in depth by an amount that grows with its geometric
 * error: finer tiles win wherever meshes overlap. Between equally fine tiles, the town whose centre
 * is nearest (relative to its radius) wins. Nothing is cut away, so there are no holes; the terrain
 * is pushed back further than any city tile.
 */
export const CITY_MAX_BIAS = 25; // m; keep below the terrain's bias (terrain.ts)
function patchOwnership(material: THREE.Material, self: THREE.Vector3, shared: CityUniforms, geometricError: number): void {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uCities = shared.uCities;
    shader.uniforms.uCityCount = shared.uCityCount;
    shader.uniforms.uSelf = { value: self };
    shader.uniforms.uLodBias = { value: Math.min(CITY_MAX_BIAS - 3, 2.5 * geometricError) };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vCityPos;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvCityPos = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        '#include <common>\nvarying vec3 vCityPos;\nuniform vec4 uCities[40];\nuniform int uCityCount;\nuniform vec3 uSelf;\nuniform float uLodBias;',
      )
      .replace(
        '#include <logdepthbuf_fragment>',
        `#if defined( USE_LOGARITHMIC_DEPTH_BUFFER )
        float selfScore = distance(vCityPos.xy, uSelf.xy) / uSelf.z;
        float bias = uLodBias + 0.004 * vFragDepth;
        for (int i = 0; i < 40; i++) {
          if (i >= uCityCount) break;
          vec4 c = uCities[i];
          if (distance(vCityPos.xy, c.xy) / c.z < selfScore - 1e-4) { bias += 3.0; break; }
        }
        gl_FragDepth = vIsPerspective == 0.0 ? gl_FragCoord.z : log2( vFragDepth + bias ) * logDepthBufFC * 0.5;
        #endif`,
      );
  };
  material.customProgramCacheKey = () => 'city-owner';
}

/** Re-places each loaded tile with the transform linearised at its own centre. */
class PlacementPlugin {
  name = 'UTM_PLACEMENT';
  private groupInverse: THREE.Matrix4;
  constructor(
    private origin: [number, number],
    group: THREE.Matrix4,
    private self: THREE.Vector3,
    private shared: CityUniforms,
  ) {
    this.groupInverse = group.clone().invert();
  }
  processTileModel(scene: THREE.Object3D, tile: { boundingVolume?: { sphere?: number[] }; geometricError?: number }) {
    const s = tile.boundingVolume?.sphere;
    const e = scene.matrix.elements;
    const [X, Y, Z] = s ? s : [e[12], e[13], e[14]];
    const place = placementAt(this.origin, X, Y, Z);
    scene.matrix.premultiply(this.groupInverse.clone().multiply(place));
    scene.matrixAutoUpdate = false;
    scene.traverse((o) => {
      const m = (o as THREE.Mesh).material as THREE.Material | undefined;
      if (m && 'map' in m) {
        (m as THREE.MeshBasicMaterial).fog = true;
        patchOwnership(m, this.self, this.shared, tile.geometricError ?? 0);
      }
    });
  }
}

export class Cities extends THREE.Group {
  list: City[] = [];
  private _errorTarget = 6;
  /** Screen-space error target in pixels (lower = more detail). */
  get errorTarget() {
    return this._errorTarget;
  }
  set errorTarget(v: number) {
    this._errorTarget = v;
    for (const c of this.list) if (c.tiles) c.tiles.errorTarget = v;
  }
  private raycaster = new THREE.Raycaster();
  private down = new THREE.Vector3(0, 0, -1);
  private mask = new THREE.WebGLRenderTarget(MASK_SIZE, MASK_SIZE, {
    format: THREE.RedFormat,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    generateMipmaps: false,
    depthBuffer: false,
  });
  private maskCam = new THREE.OrthographicCamera(-MASK_HALF, MASK_HALF, MASK_HALF, -MASK_HALF, 1, 20_000);
  private maskScene = new THREE.Scene();
  private maskCentre = new THREE.Vector2(Infinity, Infinity);
  private maskDirty = true;
  private markDirty = () => (this.maskDirty = true);
  constructor(
    private renderer: THREE.WebGLRenderer,
    private camera: THREE.PerspectiveCamera,
    private origin: [number, number],
    /** Shared with the terrain and city shaders: (x, y, radius, fade) of loaded towns. */
    private uniforms: CityUniforms,
  ) {
    super();
    (this.raycaster as THREE.Raycaster & { firstHitOnly: boolean }).firstHitOnly = true;
    this.maskScene.overrideMaterial = new THREE.MeshBasicMaterial({
      color: 0xffffff, side: THREE.DoubleSide, fog: false, depthTest: false, depthWrite: false,
    });
    uniforms.uCityMask.value = this.mask.texture;
  }

  async load(): Promise<void> {
    // Baked index (scripts/build-cities.mjs): one local JSON per town, far fewer requests.
    try {
      const res = await fetch(`${import.meta.env.BASE_URL}cities/index.json`);
      if (res.ok) {
        const index: { file?: string; name?: string; tileset: string; sphere: [number, number, number, number] }[] =
          await res.json();
        for (const t of index) this.addTown(t.sphere, `${import.meta.env.BASE_URL}${t.tileset}`, t.file ?? '', t.name);
        return;
      }
    } catch {
      /* fall back to the live tileset */
    }
    const root = await (await fetch(ROOT)).json();
    const entries: { node: SphereJson; base: string; name?: string }[] = [];
    for (const c of root.root.children as SphereJson[]) {
      if (!c.content) continue;
      if (c.content.uri.endsWith('/tileset.json')) {
        // Barcelona: a nested tileset of blocks, each loaded on its own.
        const sub = `${BASE}${c.content.uri}`;
        const json = await (await fetch(sub)).json();
        const dir = sub.slice(0, sub.lastIndexOf('/') + 1);
        (json.root.children as SphereJson[]).forEach((b, i) =>
          entries.push({ node: b, base: dir, name: `Barcelona · ${i + 1}` }),
        );
      } else entries.push({ node: c, base: BASE });
    }
    for (const { node, base, name } of entries) {
      const uri = node.content!.uri;
      this.addTown(node.boundingVolume.sphere, `${base}${uri}`, uri.split('/').pop()!.replace(/\.json$/, ''), name);
    }
  }

  private addTown(sphere: [number, number, number, number], url: string, file: string, name?: string): void {
    const m = /^(\d{4})?\d*_?([A-Za-z]+)(?:_zona(\d))?/.exec(file);
    const key = m?.[2] ?? file;
    const [X, Y, Z, r] = sphere;
    const [x, y] = ecefToWorld(this.origin, X, Y, Z);
    this.list.push({
      name: name ?? `${NAMES[key] ?? key}${m?.[3] ? ` (${m[3]})` : ''}`,
      year: name ? '' : m?.[1] ?? '',
      url,
      x, y, radius: r,
      ecef: [X, Y, Z],
      tiles: null,
    });
  }

  private activate(c: City): void {
    const t = new TilesRenderer(c.url);
    // Culling and LOD run in a frame linearised at the town centre; tiles are re-placed exactly.
    const [X, Y, Z] = c.ecef;
    const g = groupFrameAt(this.origin, X, Y, Z);
    t.group.matrixAutoUpdate = false;
    t.group.matrix.copy(g);
    t.group.matrixWorldNeedsUpdate = true;
    // Barcelona's blocks are glTF with CESIUM_RTC centres.
    t.registerPlugin(new GLTFExtensionsPlugin({ rtc: true, metadata: false }));
    t.registerPlugin(new PlacementPlugin(this.origin, g, new THREE.Vector3(c.x, c.y, c.radius), this.uniforms));
    // The download queue is shared by all towns.
    (t.downloadQueue as unknown as { maxJobsPerOrigin: number }).maxJobsPerOrigin = MAX_DOWNLOADS;
    t.errorTarget = this.errorTarget;
    t.setCamera(this.camera);
    t.setResolutionFromRenderer(this.camera, this.renderer);
    t.fetchOptions = { mode: 'cors' };
    for (const ev of ['tile-visibility-change', 'load-model', 'dispose-model'] as const) t.addEventListener(ev, this.markDirty);
    c.tiles = t;
    this.add(t.group);
  }

  private deactivate(c: City): void {
    if (!c.tiles) return;
    this.remove(c.tiles.group);
    c.tiles.dispose();
    c.tiles = null;
    this.maskDirty = true;
  }

  /** Loaded and drawn towns. */
  get active(): City[] {
    return this.list.filter((c) => c.tiles);
  }

  update(): void {
    const cam = this.camera.position;
    let n = 0;
    for (const c of this.list) {
      const d = Math.hypot(cam.x - c.x, cam.y - c.y) - c.radius;
      if (!c.tiles && d < ACTIVATE) this.activate(c);
      else if (c.tiles && d > DEACTIVATE) this.deactivate(c);
      if (c.tiles) {
        c.tiles.setResolutionFromRenderer(this.camera, this.renderer);
        c.tiles.update();
        if (n < this.uniforms.uCities.value.length) this.uniforms.uCities.value[n++].set(c.x, c.y, c.radius, 300);
      }
    }
    this.uniforms.uCityCount.value = n;
    this.updateMask(n > 0);
  }

  /** Re-renders the coverage mask when tiles appear or go, or when the camera nears its edge. */
  private updateMask(any: boolean): void {
    const rect = this.uniforms.uMaskRect.value;
    if (!any) {
      rect.z = 0;
      return;
    }
    const cam = this.camera.position;
    if (!this.maskDirty && this.maskCentre.distanceTo(new THREE.Vector2(cam.x, cam.y)) < MASK_HALF / 4) return;
    this.maskDirty = false;
    // Snap to whole texels so a moving camera doesn't make the mask edges shimmer.
    const texel = (2 * MASK_HALF) / MASK_SIZE;
    this.maskCentre.set(Math.round(cam.x / texel) * texel, Math.round(cam.y / texel) * texel);
    // Looking straight down: screen right = +x, up = +y, so texture uv maps directly onto world xy.
    this.maskCam.position.set(this.maskCentre.x, this.maskCentre.y, 10_000);
    this.maskCam.updateMatrixWorld();
    const r = this.renderer;
    const parent = this.parent;
    const clear = r.getClearColor(new THREE.Color());
    const alpha = r.getClearAlpha();
    const target = r.getRenderTarget();
    this.maskScene.add(this); // a Scene is needed for overrideMaterial; moved back below
    r.setClearColor(0x000000, 0);
    r.setRenderTarget(this.mask);
    r.render(this.maskScene, this.maskCam);
    r.setRenderTarget(target);
    r.setClearColor(clear, alpha);
    parent?.add(this);
    rect.set(this.maskCentre.x, this.maskCentre.y, MASK_HALF);
  }

  /** Height of the city mesh under a world position, or null if none is loaded there. */
  heightAt(x: number, y: number): number | null {
    // Same ownership as the shaders: try the owning town first, then the others.
    const towns = this.list
      .filter((c) => c.tiles && Math.hypot(x - c.x, y - c.y) <= c.radius)
      .sort((a, b) => Math.hypot(x - a.x, y - a.y) / a.radius - Math.hypot(x - b.x, y - b.y) / b.radius);
    this.raycaster.set(new THREE.Vector3(x, y, 6000), this.down);
    this.raycaster.far = 8000;
    for (const c of towns) {
      const hit = this.raycaster.intersectObject(c.tiles!.group, true)[0];
      if (hit) return hit.point.z;
    }
    return null;
  }

  get stats() {
    let tiles = 0, loading = 0;
    for (const c of this.list) {
      if (!c.tiles) continue;
      tiles += c.tiles.visibleTiles.size;
      const st = (c.tiles as unknown as { stats: { downloading: number; parsing: number } }).stats;
      loading += st.downloading + st.parsing;
    }
    return { towns: this.active.length, tiles, loading };
  }
}
