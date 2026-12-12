import * as THREE from 'three';
import { Aircraft, BOOST } from './aircraft';
import { Input } from './input';
import { Terrain, terrainUniforms } from './terrain/terrain';
import { Cities } from './cities';
import { ROUTES, RouteGuide } from './route';
import type { DemRegion } from './terrain/dem';
import { PointCloud } from './lidar/pointcloud';
import { SizeMode } from './lidar/material';
import { PLACES } from './places';
import { createSky, HORIZON } from './sky';
import { Minimap } from './minimap';
import { WORLD_ORIGIN, fromUTM, toUTM } from './geo';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// ---------- Renderer & scene ----------
const renderer = new THREE.WebGLRenderer({ antialias: true, logarithmicDepthBuffer: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
$('app').appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.fog = new THREE.Fog(HORIZON, 25_000, 160_000);
const camera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 0.5, 250_000);
camera.up.set(0, 0, 1);

const sky = createSky();
scene.add(sky);
scene.add(new THREE.HemisphereLight(0xdfe9f3, 0x8a8170, Math.PI * 0.8));
const sun = new THREE.DirectionalLight(0xfff4e0, Math.PI * 0.55);
sun.position.set(-0.4, -0.6, 0.7); // from the south-south-west, mid-day
scene.add(sun, sun.target);

const terrain = new Terrain(renderer, WORLD_ORIGIN);
scene.add(terrain);

const aircraft = new Aircraft();
scene.add(aircraft.model);

const cities = new Cities(renderer, camera, WORLD_ORIGIN, terrainUniforms);
scene.add(cities);
void cities.load().then(
  () => (minimap.cities = cities.list),
  (err) => console.warn('3D city models unavailable', err),
);

/** Visible ground: the 3D city mesh where one is loaded, otherwise the terrain. */
function groundAt(x: number, y: number): number | null {
  return cities.visible ? cities.heightAt(x, y) ?? terrain.heightAt(x, y) : terrain.heightAt(x, y);
}

const guide = new RouteGuide(WORLD_ORIGIN);
scene.add(guide);

const input = new Input(renderer.domElement);
const clouds: PointCloud[] = [];
let showPoints = true;
const minimap = new Minimap($('minimap'), WORLD_ORIGIN);

// ---------- LiDAR regions ----------
interface RegionManifest {
  name: string;
  bounds: [number, number, number, number];
  dem: { url: string; width: number; height: number; resolution: number; originE: number; originN: number };
  copc?: string; // absent in the GitHub Pages build (too large to host)
}

async function loadRegions() {
  let manifest: RegionManifest[] = [];
  try {
    const res = await fetch(`${import.meta.env.BASE_URL}regions/regions.json`);
    if (res.ok) manifest = await res.json();
  } catch {
    /* no regions: global terrain only */
  }
  const dems: DemRegion[] = [];
  for (const r of manifest) {
    const buf = await (await fetch(`${import.meta.env.BASE_URL}${r.dem.url}`)).arrayBuffer();
    dems.push({ name: r.name, ...r.dem, data: new Float32Array(buf) });
    if (!r.copc) continue;
    try {
      const pc = await PointCloud.load(`${import.meta.env.BASE_URL}${r.copc}`);
      pc.position.set(pc.origin[0] - WORLD_ORIGIN[0], pc.origin[1] - WORLD_ORIGIN[1], pc.origin[2]);
      const u = pc.uniforms, pr = renderer.getPixelRatio();
      pc.pointBudget = 3_000_000;
      pc.cacheBudget = 6_000_000;
      u.uSizeMode.value = SizeMode.Adaptive;
      u.uPointSize.value = 0.9;
      u.uMinSize.value = 1.5 * pr;
      u.uMaxSize.value = 14 * pr;
      u.uBrightness.value = 1.35;
      u.uGamma.value = 1.15;
      pc.visible = showPoints;
      clouds.push(pc);
      scene.add(pc);
    } catch (err) {
      console.warn(`Region ${r.name}: point cloud unavailable`, err);
    }
  }
  terrain.setRegions(dems);
  regionNames = manifest.map((r) => ({ name: r.name, b: r.bounds }));
  minimap.regions = regionNames;
}
let regionNames: { name: string; b: [number, number, number, number] }[] = [];

// ---------- Places & menu ----------
const placeSel = $<HTMLSelectElement>('place');
PLACES.forEach((p, i) => placeSel.add(new Option(p.name, String(i))));
placeSel.addEventListener('change', () => {
  goTo(Number(placeSel.value));
  placeSel.blur();
});
$<HTMLInputElement>('quality').addEventListener('input', (e) => {
  terrain.lodFactor = Number((e.target as HTMLInputElement).value);
  cities.errorTarget = (6 * 2.4) / terrain.lodFactor;
});
$<HTMLInputElement>('points').addEventListener('change', (e) => {
  showPoints = (e.target as HTMLInputElement).checked;
  clouds.forEach((c) => (c.visible = showPoints));
});
$<HTMLInputElement>('cities').addEventListener('change', (e) => {
  cities.visible = (e.target as HTMLInputElement).checked;
  if (!cities.visible) {
    terrainUniforms.uCityCount.value = 0;
    terrainUniforms.uMaskRect.value.z = 0;
  }
});
$<HTMLInputElement>('invert').addEventListener('change', (e) => {
  input.invertPitch = (e.target as HTMLInputElement).checked;
});

// ---------- Routes ----------
const routeSel = $<HTMLSelectElement>('route');
ROUTES.forEach((r, i) => routeSel.add(new Option(r.name, String(i))));
routeSel.addEventListener('change', () => {
  if (routeSel.value === '') stopRoute();
  else startRoute(Number(routeSel.value));
  routeSel.blur();
});
const toastEl = $('toast'), routeEl = $('routehud');
let toastTimer = 0;
function toast(html: string, ms = 3500) {
  toastEl.innerHTML = html;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (toastEl.hidden = true), ms);
}
const fmtTime = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

/** Starts a route over its first waypoint, heading for the second. */
function startRoute(i: number) {
  const r = ROUTES[i];
  guide.start(r, 1);
  const [a, b] = guide.points;
  const heading = (THREE.MathUtils.radToDeg(Math.atan2(b.x - a.x, b.y - a.y)) + 360) % 360;
  aircraft.reset(new THREE.Vector3(a.x, a.y, a.z), heading, 60);
  camInit = false;
  routeSel.value = String(i);
  minimap.route = guide.points;
  toast(`<b>${r.name}</b><br>${r.waypoints[0].name} → <b>${r.waypoints[1].name}</b><br><small>Follow the arrow · N skips a waypoint · Space = turbo ×32</small>`, 5000);
}
function stopRoute() {
  guide.stop();
  routeSel.value = '';
  minimap.route = [];
  routeEl.hidden = true;
}
guide.onReach = (wp, next) => {
  const st = guide.current;
  if (next) toast(`✓ <b>${wp.name}</b><br>Next: <b>${next.name}</b>`);
  else toast(`🏁 <b>${guide.route!.name}</b> complete<br>${wp.name} · ${st ? fmtTime(st.elapsed) : ''}`, 8000);
};

function goTo(i: number) {
  const p = PLACES[i];
  const [E, N] = toUTM(p.lat, p.lon);
  aircraft.reset(new THREE.Vector3(E - WORLD_ORIGIN[0], N - WORLD_ORIGIN[1], p.alt), p.heading, 60);
  camInit = false;
}

// ---------- Cameras ----------
type CamMode = 'chase' | 'cockpit' | 'cinematic';
const camModes: CamMode[] = ['chase', 'cockpit', 'cinematic'];
let camMode: CamMode = 'chase';
let chaseDist = 28;
let camInit = false;
const camPos = new THREE.Vector3();
const camLook = new THREE.Vector3();
// Camera looks down its -Z with +Y up; the body frame has +X forward and +Z up.
const cockpitRot = new THREE.Quaternion().setFromRotationMatrix(
  new THREE.Matrix4().makeBasis(new THREE.Vector3(0, -1, 0), new THREE.Vector3(0, 0, 1), new THREE.Vector3(-1, 0, 0)),
);

renderer.domElement.addEventListener('wheel', (e) => {
  chaseDist = THREE.MathUtils.clamp(chaseDist * (e.deltaY > 0 ? 1.12 : 0.89), 12, 400);
}, { passive: true });

function updateCamera(dt: number) {
  const fwd = aircraft.forward;
  const up = aircraft.up;
  aircraft.model.visible = camMode !== 'cockpit';
  if (camMode === 'cockpit') {
    camera.position.copy(aircraft.position).addScaledVector(fwd, 1.4).addScaledVector(up, 0.9);
    camera.quaternion.copy(aircraft.quaternion).multiply(cockpitRot);
    camera.near = 0.3;
  } else {
    // Follow behind, using a level version of the heading so rolls don't swing the view.
    const flat = new THREE.Vector3(fwd.x, fwd.y, 0).normalize();
    const dist = camMode === 'chase' ? chaseDist : chaseDist * 3.5;
    const side = camMode === 'cinematic' ? new THREE.Vector3(-flat.y, flat.x, 0).multiplyScalar(dist * 0.6) : new THREE.Vector3();
    const target = aircraft.position.clone().addScaledVector(flat, -dist).add(side);
    target.z += dist * (camMode === 'chase' ? 0.28 : 0.15) + fwd.z * dist * -0.3;
    const ground = groundAt(target.x, target.y);
    if (ground !== null) target.z = Math.max(target.z, ground + 3);
    const look = aircraft.position.clone().addScaledVector(fwd, 20);
    const k = camInit ? 1 - Math.exp(-dt * 5) : 1;
    camPos.lerp(target, k);
    camLook.lerp(look, k);
    if (!camInit) {
      camPos.copy(target);
      camLook.copy(look);
    }
    camera.position.copy(camPos);
    camera.up.set(0, 0, 1);
    camera.lookAt(camLook);
    camera.near = 1;
  }
  camInit = true;
  camera.updateProjectionMatrix();
  sky.position.copy(camera.position);
}

// ---------- Keys ----------
let paused = false;
const help = $('help');
input.onKey = (code) => {
  if (code === 'KeyC') {
    camMode = camModes[(camModes.indexOf(camMode) + 1) % camModes.length];
    camInit = false;
  } else if (code === 'KeyP') paused = !paused;
  else if (code === 'KeyH') help.hidden = !help.hidden;
  else if (code === 'KeyM') minimap.visible = !minimap.visible;
  else if (code === 'KeyR') (guide.route ? stopRoute() : startRoute(0));
  else if (code === 'KeyN') guide.skip();
  else if (code === 'KeyF') screenshot();
  else if (code === 'KeyL') {
    const w = where();
    console.log(w.place, w);
    void navigator.clipboard?.writeText(w.place).catch(() => {});
    toast(`Position copied<br><small class="mono">${w.place}</small>`);
  }
  else if (/^Digit[1-9]$/.test(code)) goTo(Number(code.slice(5)) - 1);
  if (!help.hidden && code !== 'KeyH') help.hidden = true;
};

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

// ---------- HUD ----------
const flightEl = $('flight'), whereEl = $('where'), perfEl = $('perf'), compassEl = $('compass');
let fps = 0, frames = 0, fpsT0 = performance.now();
let agl: number | null = null;

/** Compass strip; `turn` (degrees, + = right) marks the route target with ◆, or ◀/▶ off-scale. */
function compass(h: number, turn: number | null = null): string {
  const names = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const mark = turn === null || Math.abs(turn) > 44 ? null : Math.round(turn / 10) * 10;
  let s = turn !== null && turn < -44 ? '◀' : ' ';
  for (let d = -40; d <= 40; d += 10) {
    const v = Math.round((h + d) / 10) * 10;
    const deg = ((v % 360) + 360) % 360;
    s += d === mark ? (d === 0 ? ' ▼◆ ' : ' ◆  ') : deg % 45 === 0 ? ` ${names[deg / 45].padEnd(2)} ` : d === 0 ? ' ▼  ' : ' ·  ';
  }
  s += turn !== null && turn > 44 ? '▶' : ' ';
  return `${s}\n             ${String(Math.round(h)).padStart(3, '0')}°`;
}

function updateHud(now: number) {
  frames++;
  if (now - fpsT0 < 250) return;
  fps = (frames * 1000) / (now - fpsT0);
  frames = 0;
  fpsT0 = now;

  const p = aircraft.position;
  const E = p.x + WORLD_ORIGIN[0], N = p.y + WORLD_ORIGIN[1];
  const [lat, lon] = fromUTM(E, N);
  const kmh = aircraft.speed * 3.6;
  flightEl.innerHTML =
    `SPD  <b>${kmh.toFixed(0).padStart(5)}</b> km/h${aircraft.boost ? `  TURBO ×${BOOST[aircraft.boost]}` : ''}\n` +
    `THR  ${'█'.repeat(Math.round(aircraft.throttle * 10)).padEnd(10, '░')} ${(aircraft.throttle * 100).toFixed(0)}%\n` +
    `ALT  <b>${p.z.toFixed(0).padStart(5)}</b> m\n` +
    `AGL  ${agl === null ? '    …' : agl.toFixed(0).padStart(5)} m\n` +
    `V/S  ${aircraft.verticalSpeed >= 0 ? '+' : ''}${aircraft.verticalSpeed.toFixed(1).padStart(5)} m/s\n` +
    `PIT  ${aircraft.pitch.toFixed(0).padStart(4)}°   BNK ${THREE.MathUtils.radToDeg(aircraft.bank).toFixed(0).padStart(4)}°`;
  const rs = guide.current;
  compassEl.textContent = compass(aircraft.heading, rs && !rs.done ? rs.turn : null);
  routeEl.hidden = !rs;
  if (rs) {
    const n = rs.route.waypoints.length;
    routeEl.innerHTML = rs.done
      ? `🏁 ${rs.route.name} · complete in <b>${fmtTime(rs.elapsed)}</b>   (R to close)`
      : `${rs.route.name} · ${rs.index + 1}/${n}  ▸ <b>${rs.target.name}</b>\n` +
        `${(rs.distance / 1000).toFixed(1).padStart(5)} km · ${String(Math.round(rs.bearing)).padStart(3, '0')}° · ` +
        `${Math.abs(rs.turn) < 5 ? 'ahead' : `turn ${rs.turn > 0 ? 'right' : 'left'} ${Math.abs(rs.turn).toFixed(0)}°`}` +
        `   ⏱ ${fmtTime(rs.elapsed)}` +
        (rs.climb > 300 && rs.distance < 25_000 ? `\n▲ climb to ~${rs.target.alt} m` : '');
  }
  const region = regionNames.find((r) => E >= r.b[0] && E <= r.b[2] && N >= r.b[1] && N <= r.b[3]);
  const town = cities.visible ? cities.list.find((c) => c.tiles && Math.hypot(p.x - c.x, p.y - c.y) < c.radius) : undefined;
  whereEl.innerHTML =
    `${lat.toFixed(5)}°N  ${lon.toFixed(5)}°E\n` +
    `UTM 31N  E ${E.toFixed(0)}  N ${N.toFixed(0)}\n` +
    (town
      ? `<span id="city">■ 3D city: ${town.name}${town.year ? ` (${town.year})` : ''}</span>`
      : region
        ? `<span id="lidar">● LiDAR detail: ${region.name}</span>`
        : '○ global terrain (~30 m)') +
    `   cam: ${camMode}${input.mouseFlying ? ' · mouse flight' : ''}${paused ? ' · PAUSED' : ''}`;
  const ts = terrain.stats;
  const cs = cities.stats;
  let pts = 0;
  for (const c of clouds) if (c.visible) pts += c.stats.visiblePoints;
  perfEl.textContent =
    `${fps.toFixed(0)} fps\n` +
    `tiles ${ts.rendered} drawn · ${ts.loaded} cached${ts.loading ? ` · ${ts.loading} loading` : ''} · z≤${ts.maxZ}\n` +
    `LiDAR points ${(pts / 1e6).toFixed(2)} M` +
    (cs.towns ? `\n3D city tiles ${cs.tiles}${cs.loading ? ` · ${cs.loading} loading` : ''} · ${cs.towns} town${cs.towns > 1 ? 's' : ''}` : '');
}

// ---------- Minimap ----------
const camDir = new THREE.Vector3();
function updateMinimap() {
  camera.getWorldDirection(camDir);
  const hfov = 2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * camera.aspect);
  minimap.routeIndex = guide.index;
  minimap.update({
    x: aircraft.position.x,
    y: aircraft.position.y,
    heading: aircraft.heading,
    camX: camera.position.x,
    camY: camera.position.y,
    // Looking straight down has no heading: fall back to the aircraft's.
    camHeading: Math.hypot(camDir.x, camDir.y) < 1e-3 ? aircraft.heading : THREE.MathUtils.radToDeg(Math.atan2(camDir.x, camDir.y)),
    camFov: THREE.MathUtils.radToDeg(hfov),
  });
}

// ---------- Loop ----------
let last = performance.now();
function tick(now: number) {
  requestAnimationFrame(tick);
  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;

  const controls = input.read(dt);
  const ground = groundAt(aircraft.position.x, aircraft.position.y);
  if (!paused) aircraft.update(dt, controls, ground);
  agl = ground === null ? null : aircraft.position.z - ground;

  updateCamera(dt);
  guide.update(aircraft.position, aircraft.heading, camera);
  terrain.update(camera);
  if (cities.visible) cities.update();
  for (const c of clouds) if (c.visible) c.update(camera, renderer.domElement.height);
  renderer.render(scene, camera);
  updateHud(now);
  updateMinimap();
}

goTo(0);
requestAnimationFrame(tick);
void loadRegions();

// ---------- Screenshot (key F): the 3D view only ----------
/** Saves a PNG of the scene without the aircraft, the route arrow and pillar, or any panel. */
function screenshot() {
  const hidden = [aircraft.model, guide].filter((o) => o.visible);
  hidden.forEach((o) => (o.visible = false));
  renderer.render(scene, camera);
  // Read the canvas in the same task as the render (the drawing buffer is not preserved).
  const canvas = renderer.domElement;
  const w = where();
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  const name = `catalonia-${w.lat}N-${w.lon}E-hdg${w.heading}-${stamp}.png`;
  canvas.toBlob((blob) => {
    if (!blob) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30_000);
    toast(`📷 Saved ${canvas.width}×${canvas.height}<br><small>${name}</small>`, 2500);
  }, 'image/png');
  hidden.forEach((o) => (o.visible = true));
}

// ---------- Position export (console: where(), key L) ----------
/** Current aircraft position and heading, plus a line ready to paste into src/places.ts. */
function where() {
  const p = aircraft.position;
  const [lat, lon] = fromUTM(p.x + WORLD_ORIGIN[0], p.y + WORLD_ORIGIN[1]);
  const camDir = camera.getWorldDirection(new THREE.Vector3());
  const info = {
    lat: Number(lat.toFixed(5)),
    lon: Number(lon.toFixed(5)),
    alt: Math.round(p.z), // m above sea level
    heading: Math.round(aircraft.heading), // degrees clockwise from north, where the nose points
    pitch: Math.round(aircraft.pitch),
    cameraHeading: Math.round((THREE.MathUtils.radToDeg(Math.atan2(camDir.x, camDir.y)) + 360) % 360),
    utm: [Math.round(p.x + WORLD_ORIGIN[0]), Math.round(p.y + WORLD_ORIGIN[1])],
  };
  const place = `{ name: 'New place', lat: ${info.lat}, lon: ${info.lon}, heading: ${info.heading}, alt: ${info.alt} },`;
  return { ...info, place };
}
Object.assign(window, { where });

if (import.meta.env.DEV) {
  Object.assign(window, { sim: { aircraft, terrain, cities, guide, startRoute, camera, clouds, goTo, where, screenshot, input, minimap, setCam: (m: CamMode) => { camMode = m; camInit = false; } } });
}
