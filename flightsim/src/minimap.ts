// Small moving map: ICGC map or orthophoto tiles around the aircraft, the aircraft's
// position and heading, the camera's field of view, and the outlines of the LiDAR regions.
import { fromUTM, latToTileY, lonToTileX } from './geo';

type Layer = 'map' | 'ortho';
const LAYER_URL: Record<Layer, string> = {
  map: 'https://geoserveis.icgc.cat/servei/catalunya/mapa-base/wmts/estandard/MON3857NW/{z}/{x}/{y}.png',
  ortho: 'https://geoserveis.icgc.cat/servei/catalunya/mapa-base/wmts/orto/MON3857NW/{z}/{x}/{y}.png',
};
const MIN_Z = 7, MAX_Z = 17;
const MAX_TILES = 160;

export interface MinimapState {
  /** World position (UTM relative to `origin`). */
  x: number;
  y: number;
  /** Aircraft heading, degrees clockwise from north. */
  heading: number;
  /** Camera position and look heading (degrees) and horizontal field of view (degrees). */
  camX: number;
  camY: number;
  camHeading: number;
  camFov: number;
}

interface Tile {
  img: HTMLImageElement;
  ready: boolean;
  used: number;
}

export class Minimap {
  zoom = 13;
  layer: Layer = 'map';
  headingUp = false;
  regions: { name: string; b: [number, number, number, number] }[] = [];
  /** 3D city coverage: centre (world frame) and radius in metres. */
  cities: { x: number; y: number; radius: number }[] = [];
  /** Active route (world frame) and the index of the next waypoint. */
  route: { x: number; y: number }[] = [];
  routeIndex = 0;

  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private tiles = new Map<string, Tile>();
  private size = 0;
  private frame = 0;

  constructor(private root: HTMLElement, private origin: [number, number]) {
    this.canvas = root.querySelector('canvas')!;
    this.ctx = this.canvas.getContext('2d')!;
    root.querySelector<HTMLButtonElement>('[data-mm=in]')!.onclick = () => this.setZoom(this.zoom + 1);
    root.querySelector<HTMLButtonElement>('[data-mm=out]')!.onclick = () => this.setZoom(this.zoom - 1);
    const layerBtn = root.querySelector<HTMLButtonElement>('[data-mm=layer]')!;
    layerBtn.onclick = () => {
      this.layer = this.layer === 'map' ? 'ortho' : 'map';
      layerBtn.textContent = this.layer === 'map' ? 'Photo' : 'Map';
    };
    const upBtn = root.querySelector<HTMLButtonElement>('[data-mm=up]')!;
    upBtn.onclick = () => {
      this.headingUp = !this.headingUp;
      upBtn.textContent = this.headingUp ? 'Track ↑' : 'North ↑';
    };
    // Keep buttons from stealing keyboard focus from the flight controls.
    root.querySelectorAll('button').forEach((b) => b.addEventListener('mouseup', () => b.blur()));
    this.canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.setZoom(this.zoom + (e.deltaY < 0 ? 1 : -1));
    }, { passive: false });
  }

  get visible() {
    return !this.root.hidden;
  }
  set visible(v: boolean) {
    this.root.hidden = !v;
  }

  setZoom(z: number) {
    this.zoom = Math.max(MIN_Z, Math.min(MAX_Z, z));
  }

  /** Global Web Mercator pixel coordinates at the current zoom for a world position. */
  private toPx(x: number, y: number): [number, number] {
    const [lat, lon] = fromUTM(x + this.origin[0], y + this.origin[1]);
    return [lonToTileX(lon, this.zoom) * 256, latToTileY(lat, this.zoom) * 256];
  }

  private tile(z: number, x: number, y: number): Tile {
    const key = `${this.layer}/${z}/${x}/${y}`;
    let t = this.tiles.get(key);
    if (!t) {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      t = { img, ready: false, used: this.frame };
      const tt = t;
      img.onload = () => (tt.ready = true);
      img.src = LAYER_URL[this.layer].replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));
      this.tiles.set(key, t);
      if (this.tiles.size > MAX_TILES) this.evict();
    }
    t.used = this.frame;
    return t;
  }

  private evict() {
    const old = [...this.tiles.entries()].sort((a, b) => a[1].used - b[1].used);
    for (const [key, t] of old.slice(0, this.tiles.size - MAX_TILES)) {
      t.img.src = '';
      this.tiles.delete(key);
    }
  }

  /** Draws the best available tile for (z, x, y), falling back to a cropped parent while it loads. */
  private drawTile(z: number, x: number, y: number, dx: number, dy: number) {
    const n = 2 ** z;
    if (y < 0 || y >= n) return;
    const wx = ((x % n) + n) % n;
    const t = this.tile(z, wx, y);
    const c = this.ctx;
    if (t.ready) {
      c.drawImage(t.img, dx, dy, 256, 256);
      return;
    }
    for (let up = 1; up <= 4 && z - up >= 0; up++) {
      const key = `${this.layer}/${z - up}/${wx >> up}/${y >> up}`;
      const p = this.tiles.get(key);
      if (p?.ready) {
        const s = 256 >> up;
        c.drawImage(p.img, (wx % (1 << up)) * s, (y % (1 << up)) * s, s, s, dx, dy, 256, 256);
        return;
      }
    }
  }

  update(s: MinimapState) {
    if (this.root.hidden) return;
    this.frame++;
    const dpr = Math.min(window.devicePixelRatio, 2);
    const css = this.canvas.clientWidth;
    if (this.size !== css * dpr) {
      this.size = css * dpr;
      this.canvas.width = this.canvas.height = this.size;
    }
    const c = this.ctx;
    const half = css / 2;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.fillStyle = '#c9d3dc';
    c.fillRect(0, 0, css, css);

    const [cx, cy] = this.toPx(s.x, s.y);
    // Web Mercator is conformal: local north is up on the map, so headings map directly.
    const rot = this.headingUp ? (-s.heading * Math.PI) / 180 : 0;
    c.save();
    c.translate(half, half);
    c.rotate(rot);

    // Tiles covering the (possibly rotated) view.
    const r = half * Math.SQRT2 + 2;
    const z = this.zoom;
    const tx0 = Math.floor((cx - r) / 256), tx1 = Math.floor((cx + r) / 256);
    const ty0 = Math.floor((cy - r) / 256), ty1 = Math.floor((cy + r) / 256);
    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) this.drawTile(z, tx, ty, tx * 256 - cx, ty * 256 - cy);
    }

    // LiDAR regions.
    c.lineWidth = 1.5;
    c.strokeStyle = '#2ea043';
    c.fillStyle = 'rgba(46, 160, 67, 0.12)';
    for (const reg of this.regions) {
      const [e0, n0, e1, n1] = reg.b;
      c.beginPath();
      for (const [e, n] of [[e0, n0], [e1, n0], [e1, n1], [e0, n1]]) {
        const [px, py] = this.toPx(e - this.origin[0], n - this.origin[1]);
        c.lineTo(px - cx, py - cy);
      }
      c.closePath();
      c.fill();
      c.stroke();
    }

    // 3D city models (approximate coverage circles).
    c.strokeStyle = '#1f6feb';
    c.fillStyle = 'rgba(31, 111, 235, 0.10)';
    for (const city of this.cities) {
      const [px, py] = this.toPx(city.x, city.y);
      const [ex] = this.toPx(city.x + city.radius, city.y);
      c.beginPath();
      c.arc(px - cx, py - cy, Math.abs(ex - px), 0, Math.PI * 2);
      c.fill();
      c.stroke();
    }

    // Route: dashed line through the waypoints, next one highlighted.
    if (this.route.length) {
      const pts = this.route.map((p) => this.toPx(p.x, p.y)).map(([px, py]) => [px - cx, py - cy]);
      c.save();
      c.setLineDash([6, 4]);
      c.lineWidth = 2.5;
      c.strokeStyle = 'rgba(255, 160, 32, 0.95)';
      c.beginPath();
      pts.forEach(([px, py], k) => (k ? c.lineTo(px, py) : c.moveTo(px, py)));
      c.stroke();
      c.restore();
      pts.forEach(([px, py], k) => {
        c.beginPath();
        c.arc(px, py, k === this.routeIndex ? 6 : 3.5, 0, Math.PI * 2);
        c.fillStyle = k < this.routeIndex ? '#7ee787' : k === this.routeIndex ? '#ffa020' : '#fff';
        c.strokeStyle = '#3a2200';
        c.lineWidth = 1.5;
        c.fill();
        c.stroke();
      });
    }

    // Camera field of view.
    const [kx, ky] = this.toPx(s.camX, s.camY);
    const len = half * 1.6;
    const a = ((s.camHeading - 90) * Math.PI) / 180; // canvas angle: 0 = east, clockwise
    const hf = ((s.camFov / 2) * Math.PI) / 180;
    const ox = kx - cx, oy = ky - cy;
    const grad = c.createRadialGradient(ox, oy, 0, ox, oy, len);
    grad.addColorStop(0, 'rgba(255, 190, 40, 0.65)');
    grad.addColorStop(1, 'rgba(255, 190, 40, 0.08)');
    c.fillStyle = grad;
    c.beginPath();
    c.moveTo(ox, oy);
    c.arc(ox, oy, len, a - hf, a + hf);
    c.closePath();
    c.fill();
    c.strokeStyle = 'rgba(200, 120, 0, 0.9)';
    c.lineWidth = 1.5;
    c.beginPath();
    c.moveTo(ox + Math.cos(a - hf) * len, oy + Math.sin(a - hf) * len);
    c.lineTo(ox, oy);
    c.lineTo(ox + Math.cos(a + hf) * len, oy + Math.sin(a + hf) * len);
    c.stroke();
    c.fillStyle = '#c87800';
    c.beginPath();
    c.arc(ox, oy, 3, 0, Math.PI * 2);
    c.fill();

    // Aircraft.
    c.save();
    c.rotate((s.heading * Math.PI) / 180);
    c.beginPath();
    c.moveTo(0, -9);
    c.lineTo(6, 7);
    c.lineTo(0, 3.5);
    c.lineTo(-6, 7);
    c.closePath();
    c.fillStyle = '#e63946';
    c.strokeStyle = '#fff';
    c.lineWidth = 1.5;
    c.fill();
    c.stroke();
    c.restore();
    c.restore();

    // North marker and scale bar.
    c.save();
    c.translate(css - 14, 14);
    c.rotate(rot);
    c.fillStyle = 'rgba(12, 18, 26, 0.7)';
    c.beginPath();
    c.arc(0, 0, 10, 0, Math.PI * 2);
    c.fill();
    c.fillStyle = '#fff';
    c.font = 'bold 10px system-ui, sans-serif';
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText('N', 0, 0.5);
    c.restore();

    const [lat] = fromUTM(s.x + this.origin[0], s.y + this.origin[1]);
    const mPerPx = (156543.034 * Math.cos((lat * Math.PI) / 180)) / 2 ** z;
    const target = mPerPx * css * 0.3;
    const pow = 10 ** Math.floor(Math.log10(target));
    const nice = [1, 2, 5, 10].map((m) => m * pow).filter((v) => v <= target).pop() ?? pow;
    const w = nice / mPerPx;
    c.fillStyle = 'rgba(12, 18, 26, 0.7)';
    c.fillRect(6, css - 20, w + 8, 14);
    c.fillStyle = '#fff';
    c.fillRect(10, css - 10, w, 2);
    c.font = '10px system-ui, sans-serif';
    c.textAlign = 'left';
    c.textBaseline = 'alphabetic';
    c.fillText(nice >= 1000 ? `${nice / 1000} km` : `${nice} m`, 10, css - 12);
    c.textAlign = 'right';
    c.fillText('© ICGC', css - 5, css - 6);
  }
}
