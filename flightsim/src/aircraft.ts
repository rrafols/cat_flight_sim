import * as THREE from 'three';
import type { ControlState } from './input';
import { buildAircraft, type AircraftParts } from './aircraftModel';

// Body frame: +X forward, +Y left wing, +Z up. World frame: +X east, +Y north, +Z up.
const X = new THREE.Vector3(1, 0, 0);
const Y = new THREE.Vector3(0, 1, 0);
const Z = new THREE.Vector3(0, 0, 1);

export const MIN_AGL = 4; // exploration mode: never closer to the ground than this
export const MAX_ALT = 9000;
export const CRUISE_MAX = 140; // m/s at full throttle (~500 km/h)
/** Fast travel multipliers: off, turbo (Shift), super turbo (Space). */
export const BOOST = [1, 4, 32] as const;
const MAX_BANK = THREE.MathUtils.degToRad(65);
const MAX_PITCH_SIN = Math.sin(THREE.MathUtils.degToRad(75));

/** Arcade flight: the aircraft goes where the nose points; banking turns it. No stalls, no crashes. */
export class Aircraft {
  readonly position = new THREE.Vector3();
  readonly quaternion = new THREE.Quaternion();
  speed = 60; // m/s
  throttle = 0.4; // 0..1
  boost: 0 | 1 | 2 = 0;
  get boosting(): boolean {
    return this.boost > 0;
  }
  verticalSpeed = 0;
  readonly model: THREE.Group;
  private parts: AircraftParts;
  private tmpQ = new THREE.Quaternion();
  private time = 0;
  // Smoothed control-surface deflections (-1..1).
  private surf = { pitch: 0, roll: 0, yaw: 0 };

  constructor() {
    this.parts = buildAircraft();
    this.model = this.parts.group;
  }

  get forward(): THREE.Vector3 {
    return X.clone().applyQuaternion(this.quaternion);
  }
  get up(): THREE.Vector3 {
    return Z.clone().applyQuaternion(this.quaternion);
  }
  /** Heading in degrees clockwise from north. */
  get heading(): number {
    const f = this.forward;
    return (THREE.MathUtils.radToDeg(Math.atan2(f.x, f.y)) + 360) % 360;
  }
  get pitch(): number {
    return THREE.MathUtils.radToDeg(Math.asin(THREE.MathUtils.clamp(this.forward.z, -1, 1)));
  }
  /** Bank angle in radians, positive = right wing down; ±π when upside down. */
  get bank(): number {
    const left = Y.clone().applyQuaternion(this.quaternion);
    return Math.atan2(left.z, this.up.z);
  }

  /** Place the aircraft level at a heading (degrees from north). */
  reset(pos: THREE.Vector3, headingDeg: number, speed = 60): void {
    this.position.copy(pos);
    this.quaternion.setFromAxisAngle(Z, THREE.MathUtils.degToRad(90 - headingDeg));
    this.speed = speed;
    this.throttle = Math.min(1, speed / CRUISE_MAX);
  }

  update(dt: number, c: ControlState, groundHeight: number | null): void {
    this.throttle = THREE.MathUtils.clamp(this.throttle + c.throttleDelta * dt * 0.6, 0, 1);
    this.boost = c.boost;

    // Body-axis rotations (see frame note above for signs).
    // +1 = nose up. Exploration mode stops at ±75° so the wing-levelling always has a clear horizon.
    let pitchRate = 0.9 * c.pitch;
    const fz = this.forward.z;
    if ((fz > MAX_PITCH_SIN && pitchRate > 0) || (fz < -MAX_PITCH_SIN && pitchRate < 0)) pitchRate = 0;
    // Arcade roll: the stick sets a bank angle; centred = wings level (also recovers from inverted).
    const bank = this.bank;
    const targetBank = c.roll * MAX_BANK;
    const rollRate = THREE.MathUtils.clamp((targetBank - bank) * 3, -2.2, 2.2); // +1 = roll right
    const yawRate = 0.55 * c.yaw; // +1 = nose right
    this.rotateBody(Y, -pitchRate * dt);
    this.rotateBody(X, rollRate * dt);
    this.rotateBody(Z, -yawRate * dt);
    // Banked aircraft turn: rotate the heading about world up.
    this.tmpQ.setFromAxisAngle(Z, -Math.sin(bank) * 0.9 * dt);
    this.quaternion.premultiply(this.tmpQ).normalize();

    // Speed follows throttle; climbing costs speed, diving gains it.
    const target = CRUISE_MAX * this.throttle * BOOST[this.boost];
    const fwd = this.forward;
    this.speed += (target - this.speed) * Math.min(1, dt * (this.boost ? 1.5 : 0.7));
    this.speed = Math.max(0, this.speed - 9.81 * fwd.z * dt * 0.5);

    const prevZ = this.position.z;
    this.position.addScaledVector(fwd, this.speed * dt);
    this.position.z = Math.min(this.position.z, MAX_ALT);

    // Exploration mode: skim over the ground instead of crashing.
    if (groundHeight !== null && this.position.z < groundHeight + MIN_AGL) {
      this.position.z = groundHeight + MIN_AGL;
      const f = this.forward;
      if (f.z < 0) this.rotateBody(Y, Math.asin(f.z) * Math.min(1, dt * 8)); // ease the nose up
    }
    this.verticalSpeed = dt > 0 ? (this.position.z - prevZ) / dt : 0;

    this.animate(dt, c);
    this.model.position.copy(this.position);
    this.model.quaternion.copy(this.quaternion);
  }

  /** Propeller, control surfaces and lights. */
  private animate(dt: number, c: ControlState): void {
    const p = this.parts;
    this.time += dt;
    const rpm = 20 + 70 * this.throttle * (this.boosting ? 1.5 : 1); // rad/s, stroboscopic on purpose
    p.propeller.rotation.x += dt * rpm;
    (p.propDisc.material as THREE.MeshBasicMaterial).opacity = 0.05 + 0.1 * this.throttle;
    const k = Math.min(1, dt * 10);
    this.surf.pitch += (c.pitch - this.surf.pitch) * k;
    this.surf.roll += (c.roll - this.surf.roll) * k;
    this.surf.yaw += (c.yaw - this.surf.yaw) * k;
    const d = THREE.MathUtils.degToRad;
    p.elevator.rotation.y = this.surf.pitch * d(20); // stick back: trailing edge up
    p.aileronL.rotation.y = -this.surf.roll * d(18); // roll right: left aileron down
    p.aileronR.rotation.y = this.surf.roll * d(18);
    p.rudder.rotation.z = this.surf.yaw * d(22); // nose right: trailing edge right
    // Strobes: double flash every 1.2 s; beacon: 1 Hz.
    const ts = this.time % 1.2;
    const on = ts < 0.05 || (ts > 0.15 && ts < 0.2);
    for (const s of p.strobes) s.visible = on;
    p.beacon.visible = this.time % 1 < 0.15;
  }

  private rotateBody(axis: THREE.Vector3, angle: number): void {
    this.tmpQ.setFromAxisAngle(axis, angle);
    this.quaternion.multiply(this.tmpQ);
  }
}
