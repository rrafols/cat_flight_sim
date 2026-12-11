// Guided routes: a 3D arrow in front of the camera points to the next waypoint, a light pillar
// marks it on the ground, and reaching it (flying within `radius`) moves on to the next one.
import * as THREE from 'three';
import { toUTM } from './geo';

export interface Waypoint {
  name: string;
  lat: number;
  lon: number;
  /** Suggested altitude (m above sea level) over this waypoint; the arrow tilts towards it. */
  alt: number;
  /** Horizontal distance (m) that counts as reached. */
  radius?: number;
}

export interface Route {
  name: string;
  waypoints: Waypoint[];
}

export const ROUTES: Route[] = [
  {
    name: 'Route 1 · Catalonia tour',
    waypoints: [
      { name: 'Lleida · La Seu Vella', lat: 41.6185, lon: 0.6265, alt: 450 },
      { name: 'Balaguer', lat: 41.7905, lon: 0.8104, alt: 500 },
      { name: 'Pedraforca', lat: 42.2392, lon: 1.7019, alt: 2800, radius: 2500 },
      { name: 'Figueres · Dalí museum', lat: 42.2681, lon: 2.9594, alt: 400 },
      { name: 'Girona · cathedral', lat: 41.9874, lon: 2.8263, alt: 350 },
      { name: 'Barcelona · Sagrada Família', lat: 41.4036, lon: 2.1744, alt: 400 },
      { name: 'Vilanova i la Geltrú', lat: 41.2241, lon: 1.7253, alt: 250 },
      { name: 'Reus', lat: 41.1556, lon: 1.1069, alt: 400 },
      { name: 'Tarragona · cathedral', lat: 41.1189, lon: 1.2445, alt: 300 },
    ],
  },
];

const DEFAULT_RADIUS = 1500;

export interface RouteStatus {
  route: Route;
  index: number; // next waypoint
  target: Waypoint;
  distance: number; // m, horizontal
  bearing: number; // degrees from north
  turn: number; // degrees, + = right
  climb: number; // m to the suggested altitude (+ = climb)
  elapsed: number; // s since the start
  done: boolean;
}

function buildArrow(): THREE.Group {
  // Points along +Y in its own frame; thickness along Z (faces the camera).
  const shape = new THREE.Shape();
  shape.moveTo(0, 1.3);
  shape.lineTo(0.75, 0.25);
  shape.lineTo(0.28, 0.25);
  shape.lineTo(0.28, -1.0);
  shape.lineTo(-0.28, -1.0);
  shape.lineTo(-0.28, 0.25);
  shape.lineTo(-0.75, 0.25);
  shape.closePath();
  const geom = new THREE.ExtrudeGeometry(shape, { depth: 0.3, bevelEnabled: true, bevelSize: 0.06, bevelThickness: 0.06, bevelSegments: 2 });
  geom.translate(0, 0, -0.3);
  const mat = new THREE.MeshLambertMaterial({ color: 0xffb020, emissive: 0x6a3a00, depthTest: false, depthWrite: false, transparent: true, opacity: 0.92, fog: false });
  const mesh = new THREE.Mesh(geom, mat);
  mesh.renderOrder = 999;
  const g = new THREE.Group();
  g.add(mesh);
  return g;
}

export class RouteGuide extends THREE.Group {
  route: Route | null = null;
  index = 0;
  onReach?: (wp: Waypoint, next: Waypoint | null) => void;
  private arrow = buildArrow();
  private pillar: THREE.Mesh;
  private targets: THREE.Vector3[] = [];
  private startTime = 0;
  private endTime = 0;
  private status: RouteStatus | null = null;
  private tilt = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -1.0);
  private spin = new THREE.Quaternion();

  constructor(private origin: [number, number]) {
    super();
    const pillarMat = new THREE.MeshBasicMaterial({
      color: 0xffa020, transparent: true, opacity: 0.35, blending: THREE.AdditiveBlending,
      depthWrite: false, side: THREE.DoubleSide, fog: false,
    });
    this.pillar = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 1, 24, 1, true), pillarMat);
    this.pillar.rotation.x = Math.PI / 2; // cylinder axis Y → world Z
    this.add(this.arrow, this.pillar);
    this.visible = false;
  }

  /** World-frame positions of the active route's waypoints. */
  get points(): THREE.Vector3[] {
    return this.targets;
  }

  start(route: Route, from = 0): void {
    this.route = route;
    this.index = from;
    this.targets = route.waypoints.map((w) => {
      const [E, N] = toUTM(w.lat, w.lon);
      return new THREE.Vector3(E - this.origin[0], N - this.origin[1], w.alt);
    });
    this.startTime = performance.now();
    this.endTime = 0;
    this.visible = true;
  }

  stop(): void {
    this.route = null;
    this.status = null;
    this.visible = false;
  }

  skip(): void {
    if (this.route && this.index < this.targets.length) this.advance();
  }

  private advance(): void {
    const wps = this.route!.waypoints;
    const reached = wps[this.index];
    this.index++;
    if (this.index >= wps.length) this.endTime = performance.now();
    this.onReach?.(reached, wps[this.index] ?? null);
  }

  get current(): RouteStatus | null {
    return this.status;
  }

  update(aircraftPos: THREE.Vector3, aircraftHeading: number, camera: THREE.PerspectiveCamera): void {
    if (!this.route) return;
    const wps = this.route.waypoints;
    const done = this.index >= wps.length;
    const i = Math.min(this.index, wps.length - 1);
    const wp = wps[i], t = this.targets[i];
    const dx = t.x - aircraftPos.x, dy = t.y - aircraftPos.y;
    const dist = Math.hypot(dx, dy);
    if (!done && dist < (wp.radius ?? DEFAULT_RADIUS)) {
      this.advance();
      return this.update(aircraftPos, aircraftHeading, camera);
    }
    const bearing = (THREE.MathUtils.radToDeg(Math.atan2(dx, dy)) + 360) % 360;
    const turn = ((bearing - aircraftHeading + 540) % 360) - 180;
    const now = done ? this.endTime : performance.now();
    const climb = t.z - aircraftPos.z;
    this.status = { route: this.route, index: this.index, target: wp, distance: dist, bearing, turn, climb, elapsed: (now - this.startTime) / 1000, done };

    // Arrow: navigation style, at a fixed spot in the upper part of the view. It lies on a plane
    // tilted away from the viewer and turns within it: up = ahead, right = to the right, down = behind.
    this.arrow.visible = !done;
    const fwd = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion);
    camera.getWorldDirection(fwd);
    this.arrow.position.copy(camera.position).addScaledVector(fwd, 14).addScaledVector(up, 3.4);
    const camHeading = Math.hypot(fwd.x, fwd.y) < 1e-3 ? aircraftHeading : THREE.MathUtils.radToDeg(Math.atan2(fwd.x, fwd.y));
    const rel = THREE.MathUtils.degToRad(bearing - camHeading);
    this.arrow.quaternion
      .copy(camera.quaternion)
      .multiply(this.tilt)
      .multiply(this.spin.setFromAxisAngle(new THREE.Vector3(0, 0, 1), -rel));
    // Gentle pulse so it reads as UI.
    this.arrow.scale.setScalar(1 + 0.06 * Math.sin(performance.now() / 180));

    // Pillar on the waypoint, widened with distance so it stays visible from far away.
    this.pillar.visible = !done;
    const camDist = camera.position.distanceTo(t);
    const r = Math.max(30, camDist / 180);
    const h = 5000;
    this.pillar.scale.set(r, h, r);
    this.pillar.position.set(t.x, t.y, h / 2 - 200);
  }
}
