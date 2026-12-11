import * as THREE from 'three';

/** Two-point distance measurement drawn on top of the cloud, with an HTML label. */
export class Measure {
  readonly scene = new THREE.Scene();
  private points: THREE.Vector3[] = [];
  private markers: THREE.Points;
  private line: THREE.Line;
  private label: HTMLDivElement;

  constructor(container: HTMLElement) {
    this.markers = new THREE.Points(
      new THREE.BufferGeometry(),
      new THREE.PointsMaterial({ color: 0xffeb3b, size: 10, sizeAttenuation: false, depthTest: false }),
    );
    this.line = new THREE.Line(
      new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ color: 0xffeb3b, depthTest: false }),
    );
    this.markers.frustumCulled = this.line.frustumCulled = false;
    this.scene.add(this.line, this.markers);
    this.label = document.createElement('div');
    this.label.className = 'measure-label';
    this.label.hidden = true;
    container.appendChild(this.label);
  }

  add(p: THREE.Vector3): void {
    if (this.points.length >= 2) this.points = [];
    this.points.push(p.clone());
    this.sync();
  }

  clear(): void {
    this.points = [];
    this.sync();
  }

  private sync(): void {
    // Fresh geometries: three.js can't grow an existing buffer in place.
    this.markers.geometry.dispose();
    this.line.geometry.dispose();
    this.markers.geometry = new THREE.BufferGeometry().setFromPoints(this.points);
    this.line.geometry = new THREE.BufferGeometry().setFromPoints(this.points);
    this.line.visible = this.points.length === 2;
    if (this.points.length === 2) {
      const [a, b] = this.points;
      const d3 = a.distanceTo(b);
      const dh = Math.hypot(b.x - a.x, b.y - a.y);
      const dz = b.z - a.z;
      const slope = dh > 0 ? (Math.atan2(Math.abs(dz), dh) * 180) / Math.PI : 90;
      this.label.innerHTML =
        `<b>${d3.toFixed(2)} m</b><br>horizontal ${dh.toFixed(2)} m<br>` +
        `Δz ${dz >= 0 ? '+' : ''}${dz.toFixed(2)} m · slope ${slope.toFixed(1)}°`;
    }
    this.label.hidden = this.points.length !== 2;
  }

  /** Keep the label next to the segment midpoint. */
  updateLabel(camera: THREE.Camera, width: number, height: number): void {
    if (this.points.length !== 2) return;
    const mid = this.points[0].clone().add(this.points[1]).multiplyScalar(0.5).project(camera);
    const behind = mid.z > 1;
    this.label.style.display = behind ? 'none' : '';
    this.label.style.transform = `translate(${((mid.x + 1) / 2) * width + 12}px, ${((1 - mid.y) / 2) * height - 12}px)`;
  }
}
