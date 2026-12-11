import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import GUI, { type Controller } from 'lil-gui';
import { PointCloud, type PickResult } from './pointcloud';
import { EDLPass } from './edl';
import { Measure } from './measure';
import { CLASS_INFO, ColorMode, SizeMode, classColor } from './material';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const container = $('app');
const statsEl = $('stats');
const pickEl = $('pick');
const statusEl = $('status');

const params = new URLSearchParams(location.search);
const url = params.get('url') ?? `${import.meta.env.BASE_URL}data/cloud.copc.laz`;

const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
renderer.autoClear = false;
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
container.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(55, window.innerWidth / window.innerHeight, 0.5, 20000);
camera.up.set(0, 0, 1); // LAS data is Z-up

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.12;
controls.screenSpacePanning = false; // pan along the ground plane
controls.zoomToCursor = true;
controls.listenToKeyEvents(window);
controls.keyPanSpeed = 25;

const drawSize = new THREE.Vector2();
renderer.getDrawingBufferSize(drawSize);
const edl = new EDLPass(drawSize.x, drawSize.y);
const measure = new Measure(document.body);

const settings = {
  pointBudgetM: 5,
  sizeMode: SizeMode.Adaptive,
  pointSize: 2,
  adaptiveScale: 1.0,
  minSize: 1.5,
  maxSize: 30,
  round: true,
  colorMode: ColorMode.RGB,
  brightness: 1.15,
  gamma: 1.1,
  zMin: 0,
  zMax: 1,
  clipMin: 0,
  clipMax: 1,
  intensityMin: 0,
  intensityMax: 20000,
  edl: true,
  edlStrength: 0.6,
  edlRadius: 1.4,
  measureMode: false,
};

let cloud: PointCloud | null = null;
let needsRender = true;

async function init() {
  try {
    cloud = await PointCloud.load(url);
  } catch (err) {
    statusEl.textContent = `Failed to open ${url}: ${err instanceof Error ? err.message : err}`;
    console.error(err);
    return;
  }
  statusEl.hidden = true;
  statsEl.hidden = false;
  scene.add(cloud);

  const { min, max } = cloud.copc.header;
  settings.zMin = settings.clipMin = Math.floor(min[2]);
  settings.zMax = settings.clipMax = Math.ceil(max[2]);
  // This dataset has no RGB: start in elevation colouring.
  if (cloud.copc.header.pointFormat === 6) settings.colorMode = ColorMode.Elevation;
  let autoRanged = false;
  cloud.onNodeLoaded = () => {
    needsRender = true;
    // Header extents include noise outliers: set the colour ramps from the real data once it arrives.
    if (!autoRanged && cloud) {
      const r = cloud.sampleRanges();
      if (r) {
        autoRanged = true;
        settings.zMin = Math.floor(r.z[0]);
        settings.zMax = Math.ceil(r.z[1]);
        settings.intensityMin = r.intensity[0];
        settings.intensityMax = Math.max(r.intensity[1], r.intensity[0] + 1);
        applySettings();
        gui.controllersRecursive().forEach((c) => c.updateDisplay());
      }
    }
  };
  cloud.onClassesChanged = () => buildClassFolder();

  resetView();
  buildGui();
  console.info('COPC', cloud.copc.header, cloud.copc.info, 'origin', cloud.origin);
}

function resetView() {
  if (!cloud) return;
  const box = cloud.dataBox;
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const r = Math.max(size.x, size.y);
  controls.target.copy(center);
  camera.position.set(center.x, center.y - r * 1.1, center.z + r * 0.75);
  controls.update();
  needsRender = true;
}

// ---------- GUI ----------
const gui = new GUI({ title: 'Viewer' });
let classFolder: GUI | null = null;

function applySettings() {
  if (!cloud) return;
  const u = cloud.uniforms;
  const pr = renderer.getPixelRatio();
  cloud.pointBudget = settings.pointBudgetM * 1e6;
  cloud.cacheBudget = Math.max(cloud.pointBudget * 2, 8e6);
  u.uSizeMode.value = settings.sizeMode;
  u.uPointSize.value = settings.sizeMode === SizeMode.Fixed ? settings.pointSize * pr : settings.adaptiveScale;
  u.uMinSize.value = settings.minSize * pr;
  u.uMaxSize.value = settings.maxSize * pr;
  u.uRound.value = settings.round;
  u.uColorMode.value = settings.colorMode;
  u.uBrightness.value = settings.brightness;
  u.uGamma.value = settings.gamma;
  u.uZRange.value.set(settings.zMin, Math.max(settings.zMax, settings.zMin + 1));
  u.uZClip.value.set(settings.clipMin, settings.clipMax);
  u.uIntensityRange.value.set(settings.intensityMin, Math.max(settings.intensityMax, settings.intensityMin + 1));
  edl.enabled = settings.edl;
  edl.strength = settings.edlStrength;
  edl.radius = settings.edlRadius;
  needsRender = true;
}

function buildGui() {
  const { min, max } = cloud!.copc.header;
  const z0 = Math.floor(min[2]), z1 = Math.ceil(max[2]);
  const onChange = (c: Controller) => c.onChange(applySettings);

  const pts = gui.addFolder('Points');
  onChange(pts.add(settings, 'pointBudgetM', 0.5, 20, 0.5).name('Point budget (M)'));
  onChange(pts.add(settings, 'sizeMode', { Adaptive: SizeMode.Adaptive, Fixed: SizeMode.Fixed }).name('Size mode'));
  onChange(pts.add(settings, 'adaptiveScale', 0.2, 3, 0.05).name('Adaptive scale'));
  onChange(pts.add(settings, 'pointSize', 1, 12, 0.5).name('Fixed size (px)'));
  onChange(pts.add(settings, 'minSize', 0.5, 6, 0.5).name('Min size (px)'));
  onChange(pts.add(settings, 'maxSize', 2, 60, 1).name('Max size (px)'));
  onChange(pts.add(settings, 'round').name('Round points'));

  const col = gui.addFolder('Colour');
  onChange(
    col.add(settings, 'colorMode', {
      'True colour (RGB)': ColorMode.RGB,
      Elevation: ColorMode.Elevation,
      Classification: ColorMode.Classification,
      Intensity: ColorMode.Intensity,
      'Return number': ColorMode.ReturnNumber,
      'False colour IR': ColorMode.FalseColorIR,
      NDVI: ColorMode.NDVI,
    }).name('Mode'),
  );
  onChange(col.add(settings, 'brightness', 0.3, 3, 0.05).name('Brightness'));
  onChange(col.add(settings, 'gamma', 0.4, 3, 0.05).name('Gamma'));
  onChange(col.add(settings, 'zMin', z0, z1, 1).name('Ramp min (m)'));
  onChange(col.add(settings, 'zMax', z0, z1, 1).name('Ramp max (m)'));
  onChange(col.add(settings, 'intensityMin', 0, 65535, 100).name('Intensity min'));
  onChange(col.add(settings, 'intensityMax', 0, 65535, 100).name('Intensity max'));

  const filt = gui.addFolder('Elevation filter');
  onChange(filt.add(settings, 'clipMin', z0, z1, 1).name('Min (m)'));
  onChange(filt.add(settings, 'clipMax', z0, z1, 1).name('Max (m)'));

  const shading = gui.addFolder('Eye-dome lighting');
  onChange(shading.add(settings, 'edl').name('Enabled'));
  onChange(shading.add(settings, 'edlStrength', 0, 2, 0.05).name('Strength'));
  onChange(shading.add(settings, 'edlRadius', 0.5, 4, 0.1).name('Radius (px)'));

  const tools = gui.addFolder('Tools');
  tools.add(settings, 'measureMode').name('Measure mode (M)').listen();
  tools.add({ clear: () => { measure.clear(); needsRender = true; } }, 'clear').name('Clear measurement');
  tools.add({ reset: resetView }, 'reset').name('Reset view');

  buildClassFolder();
  applySettings();
}

function buildClassFolder() {
  if (!cloud) return;
  classFolder?.destroy();
  classFolder = gui.addFolder('Classes');
  const lut = cloud.classLUT;
  const data = lut.image.data as Uint8Array;
  const total = cloud.classCounts.reduce((a, b) => a + b, 0);
  for (let c = 0; c < 256; c++) {
    if (cloud.classCounts[c] === 0) continue;
    const state = { on: data[c * 4 + 3] > 0 };
    const name = CLASS_INFO[c]?.name ?? 'Non-standard';
    const pct = ((cloud.classCounts[c] / total) * 100).toFixed(1);
    const ctrl = classFolder.add(state, 'on').name(`${c} · ${name} (~${pct}%)`);
    const swatch = document.createElement('span');
    swatch.className = 'swatch';
    swatch.style.background = `#${classColor(c).getHexString()}`;
    ctrl.domElement.querySelector('.lil-name, .name')?.prepend(swatch);
    ctrl.onChange((v: boolean) => {
      data[c * 4 + 3] = v ? 255 : 0;
      lut.needsUpdate = true;
      needsRender = true;
    });
  }
}

// ---------- Interaction ----------
const raycaster = new THREE.Raycaster();
const ndc = new THREE.Vector2();
let downAt: { x: number; y: number } | null = null;

function pickAt(clientX: number, clientY: number): PickResult | null {
  if (!cloud) return null;
  const rect = renderer.domElement.getBoundingClientRect();
  ndc.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
  return cloud.pick(raycaster.ray, camera, rect.height, 5);
}

function showPick(p: PickResult) {
  const name = CLASS_INFO[p.classification]?.name ?? 'Non-standard';
  pickEl.hidden = false;
  pickEl.textContent =
    `E ${p.absolute[0].toFixed(3)}  N ${p.absolute[1].toFixed(3)}  (EPSG:25831)\n` +
    `Elevation  ${p.absolute[2].toFixed(3)} m\n` +
    `Class      ${p.classification} · ${name}\n` +
    `Intensity  ${p.intensity}\n` +
    `Return     ${p.returnNumber} of ${p.numberOfReturns}\n` +
    `RGB        ${p.rgb.join(', ')}`;
}

renderer.domElement.addEventListener('pointerdown', (e) => (downAt = { x: e.clientX, y: e.clientY }));
renderer.domElement.addEventListener('pointerup', (e) => {
  if (!downAt || e.button !== 0) return;
  const moved = Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y);
  downAt = null;
  if (moved > 4) return;
  const p = pickAt(e.clientX, e.clientY);
  if (!p) return;
  showPick(p);
  if (settings.measureMode) {
    measure.add(p.position);
    needsRender = true;
  }
});

let flyAnim: { from: THREE.Vector3; to: THREE.Vector3; t0: number } | null = null;
renderer.domElement.addEventListener('dblclick', (e) => {
  const p = pickAt(e.clientX, e.clientY);
  if (p) flyAnim = { from: controls.target.clone(), to: p.position.clone(), t0: performance.now() };
});

window.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement) return;
  if (e.key === 'm' || e.key === 'M') settings.measureMode = !settings.measureMode;
  if (e.key === 'Escape') { measure.clear(); needsRender = true; }
});

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.getDrawingBufferSize(drawSize);
  edl.setSize(drawSize.x, drawSize.y);
  needsRender = true;
});
controls.addEventListener('change', () => (needsRender = true));

// ---------- Loop ----------
let frames = 0;
let fps = 0;
let fpsT0 = performance.now();
let lastLodUpdate = 0;
const lastCam = new THREE.Matrix4();

function tick(now: number) {
  requestAnimationFrame(tick);

  if (flyAnim) {
    const t = Math.min(1, (now - flyAnim.t0) / 450);
    const k = t * t * (3 - 2 * t);
    const next = flyAnim.from.clone().lerp(flyAnim.to, k);
    const delta = next.clone().sub(controls.target);
    controls.target.add(delta);
    camera.position.add(delta);
    if (t >= 1) flyAnim = null;
    needsRender = true;
  }
  controls.update();

  // Keep depth precision tight around what we're looking at.
  const dist = camera.position.distanceTo(controls.target);
  const near = THREE.MathUtils.clamp(dist * 0.002, 0.05, 10);
  const far = Math.max(dist * 6, 10000);
  if (near !== camera.near || far !== camera.far) {
    camera.near = near;
    camera.far = far;
    camera.updateProjectionMatrix();
  }

  if (cloud) {
    camera.updateMatrixWorld();
    if (!lastCam.equals(camera.matrixWorld)) {
      lastCam.copy(camera.matrixWorld);
      needsRender = true;
    }
    // Also re-run LOD now and then while idle, so failed nodes get their retry.
    if (needsRender || cloud.stats.loading > 0 || now - lastLodUpdate > 1000) {
      cloud.update(camera, drawSize.y);
      lastLodUpdate = now;
    }
  }

  if (needsRender) {
    needsRender = false;
    edl.render(renderer, scene, camera);
    renderer.render(measure.scene, camera);
    measure.updateLabel(camera, window.innerWidth, window.innerHeight);
    frames++;
  }

  if (now - fpsT0 > 500) {
    fps = (frames * 1000) / (now - fpsT0);
    frames = 0;
    fpsT0 = now;
    if (cloud) {
      const s = cloud.stats;
      const m = (n: number) => (n / 1e6).toFixed(2) + ' M';
      statsEl.textContent =
        `FPS            ${fps > 0 ? fps.toFixed(0) : 'idle (renders on change)'}\n` +
        `Visible        ${m(s.visiblePoints)} pts · ${s.visibleNodes} nodes\n` +
        `In memory      ${m(s.loadedPoints)} pts · ${s.loadedNodes} nodes\n` +
        `Total          ${m(cloud.copc.header.pointCount)} pts\n` +
        (s.loading ? `Streaming      ${s.loading} nodes…\n` : '') +
        (settings.measureMode ? 'MEASURE MODE: click two points' : '');
    }
  }
}

requestAnimationFrame(tick);
void init();

if (import.meta.env.DEV) {
  // Handle for debugging from the console / automated checks.
  Object.assign(window, { viewer: { camera, controls, settings, applySettings, get cloud() { return cloud; } } });
}
