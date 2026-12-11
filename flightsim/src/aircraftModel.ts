// Procedural model of a generic high-wing, four-seat light aircraft (original design).
// Body frame: +X forward, +Y left wing, +Z up; metres; ≈10.4 m span, ≈8 m long.
import * as THREE from 'three';

// ---------- Geometry helpers ----------

/**
 * Builds a surface through rings of points (all the same length, each a closed loop), with
 * optional end caps. Faces are oriented outwards by majority vote, so ring direction doesn't matter.
 */
function loft(rings: THREE.Vector3[][], opts: { capStart?: boolean; capEnd?: boolean; uv?: (i: number, j: number) => [number, number] } = {}) {
  const m = rings[0].length;
  const pos: number[] = [], uv: number[] = [], idx: number[] = [];
  rings.forEach((ring, i) =>
    ring.forEach((p, j) => {
      pos.push(p.x, p.y, p.z);
      uv.push(...(opts.uv ? opts.uv(i, j) : [i / (rings.length - 1), j / m]));
    }),
  );
  const v = (k: number) => new THREE.Vector3(pos[k * 3], pos[k * 3 + 1], pos[k * 3 + 2]);
  const centroid = (ring: THREE.Vector3[]) => ring.reduce((a, p) => a.add(p), new THREE.Vector3()).divideScalar(ring.length);
  const centres = rings.map(centroid);

  // Adds triangles, flipped as a group if most of them face towards `inside(tri)`.
  const group = (tris: [number, number, number][], inside: (t: [number, number, number]) => THREE.Vector3) => {
    let vote = 0;
    for (const t of tris) {
      const [a, b, c] = t.map(v);
      const n = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a));
      const mid = a.clone().add(b).add(c).divideScalar(3);
      vote += Math.sign(n.dot(mid.sub(inside(t))));
    }
    for (const t of tris) idx.push(...(vote >= 0 ? t : [t[0], t[2], t[1]]));
  };

  const sides: [number, number, number][] = [];
  for (let i = 0; i < rings.length - 1; i++) {
    for (let j = 0; j < m; j++) {
      const a = i * m + j, b = (i + 1) * m + j, c = (i + 1) * m + ((j + 1) % m), d = i * m + ((j + 1) % m);
      sides.push([a, b, c], [a, c, d]);
    }
  }
  group(sides, (t) => centres[Math.floor(t[0] / m)].clone().lerp(centres[Math.min(rings.length - 1, Math.floor(t[0] / m) + 1)], 0.5));

  const cap = (i: number, towards: number) => {
    const c = pos.length / 3;
    const ctr = centres[i];
    pos.push(ctr.x, ctr.y, ctr.z);
    uv.push(...(opts.uv ? opts.uv(i, 0) : [i / (rings.length - 1), 0]));
    const tris: [number, number, number][] = [];
    for (let j = 0; j < m; j++) tris.push([c, i * m + j, i * m + ((j + 1) % m)]);
    // "Inside" is a point towards the neighbouring ring.
    const inner = ctr.clone().lerp(centres[towards], 0.5);
    group(tris, () => inner);
  };
  if (opts.capStart) cap(0, 1);
  if (opts.capEnd) cap(rings.length - 1, rings.length - 2);

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/** NACA 4-digit airfoil loop between chord stations a…b (0 = leading edge): [u, z/chord][]. */
function airfoil(camber: number, camberPos: number, thick: number, a = 0, b = 1, n = 14): [number, number][] {
  const yt = (x: number) =>
    5 * thick * (0.2969 * Math.sqrt(x) - 0.126 * x - 0.3516 * x * x + 0.2843 * x ** 3 - 0.1036 * x ** 4);
  const yc = (x: number) =>
    camber === 0
      ? 0
      : x < camberPos
        ? (camber / camberPos ** 2) * (2 * camberPos * x - x * x)
        : (camber / (1 - camberPos) ** 2) * (1 - 2 * camberPos + 2 * camberPos * x - x * x);
  // Cosine spacing clusters points at the leading edge.
  const us = Array.from({ length: n }, (_, i) => a + (b - a) * (a === 0 ? (1 - Math.cos((i / (n - 1)) * Math.PI)) / 2 : i / (n - 1)));
  const upper = us.map((u) => [u, yc(u) + yt(u)] as [number, number]).reverse(); // b → a
  const lower = us.slice(a === 0 ? 1 : 0).map((u) => [u, yc(u) - yt(u)] as [number, number]); // a → b
  // At a sharp trailing edge the two surfaces meet: drop the duplicate.
  if (b === 1) lower.pop();
  return [...upper, ...lower];
}

interface Station {
  s: number; // span position
  le: number; // leading edge x
  chord: number;
  off: number; // offset across the span plane (dihedral height for wings, 0 for fins)
  tScale?: number; // thickness multiplier (rounded tips)
}

/**
 * A lifting surface from airfoil stations. `place(x, s, t)` maps chordwise x, span s and
 * thickness offset t (metres) into the body frame. Coordinates may be made relative to a hinge.
 */
function surface(
  stations: Station[],
  foil: [number, number][],
  place: (x: number, s: number, t: number) => THREE.Vector3,
) {
  const rings = stations.map((st) =>
    foil.map(([u, z]) => place(st.le - u * st.chord, st.s, st.off + z * st.chord * (st.tScale ?? 1))),
  );
  return loft(rings, { capStart: true, capEnd: true });
}

// ---------- Textures ----------

const FUS_X0 = -4.75, FUS_X1 = 3.3;

/** Fuselage paint: white, red and navy cheat lines, cabin windows, windshield. u = x, v = angle. */
function fuselageTexture(): THREE.CanvasTexture {
  const W = 2048, H = 512;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const g = c.getContext('2d')!;
  const X = (x: number) => ((x - FUS_X0) / (FUS_X1 - FUS_X0)) * W;
  const V = (theta: number) => (theta / (Math.PI * 2)) * H; // θ: 0 = left side, π/2 = top, π = right
  g.fillStyle = '#f3f3ef';
  g.fillRect(0, 0, W, H);
  // Lower half light grey, as on many light aircraft.
  g.fillStyle = '#d9dcdf';
  g.fillRect(0, V(Math.PI * 1.1), W, V(Math.PI * 0.8));
  // Cheat lines along both sides (θ ≈ 0 and ≈ π), sweeping up at the tail.
  for (const side of [0, Math.PI]) {
    const dir = side === 0 ? -1 : 1; // "up" in θ on each side is towards π/2
    for (const [col, a0, a1] of [['#c8372b', -0.32, -0.12], ['#1f2f4a', -0.1, -0.03]] as const) {
      g.fillStyle = col;
      g.beginPath();
      g.moveTo(X(FUS_X1), V(side - dir * a0 + (side === 0 ? Math.PI * 2 : 0)) % H);
      const pts: [number, number][] = [];
      for (let x = FUS_X1; x >= FUS_X0; x -= 0.1) {
        const rise = x < -2 ? ((-2 - x) / 2.75) * 0.6 : 0;
        pts.push([x, rise]);
      }
      const yv = (a: number, rise: number) => {
        let th = side + dir * -(a + rise);
        th = ((th % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
        return V(th);
      };
      g.beginPath();
      pts.forEach(([x, r], k) => (k ? g.lineTo(X(x), yv(a0, r)) : g.moveTo(X(x), yv(a0, r))));
      [...pts].reverse().forEach(([x, r]) => g.lineTo(X(x), yv(a1, r)));
      g.closePath();
      g.fill();
    }
  }
  // Cabin side windows (two per side) and the windshield over the top.
  g.fillStyle = '#1c2836';
  const win = (x0: number, x1: number, t0: number, t1: number) => {
    g.beginPath();
    g.roundRect(X(x0), V(t0), X(x1) - X(x0), V(t1) - V(t0), 18);
    g.fill();
  };
  win(0.75, 1.55, 0.3, 0.98);
  win(-0.35, 0.6, 0.3, 0.98);
  win(-1.25, -0.5, 0.35, 0.92);
  win(0.75, 1.55, Math.PI - 0.98, Math.PI - 0.3);
  win(-0.35, 0.6, Math.PI - 0.98, Math.PI - 0.3);
  win(-1.25, -0.5, Math.PI - 0.92, Math.PI - 0.35);
  // Windshield: slanted front panel.
  g.beginPath();
  g.moveTo(X(1.6), V(0.25));
  g.lineTo(X(2.15), V(0.55));
  g.lineTo(X(2.15), V(Math.PI - 0.55));
  g.lineTo(X(1.6), V(Math.PI - 0.25));
  g.closePath();
  g.fill();
  // Cowling.
  g.fillStyle = '#c8372b';
  g.fillRect(X(2.95), 0, W - X(2.95), H);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

// ---------- Model ----------

export interface AircraftParts {
  group: THREE.Group;
  propeller: THREE.Object3D;
  propDisc: THREE.Mesh;
  aileronL: THREE.Object3D;
  aileronR: THREE.Object3D;
  elevator: THREE.Object3D;
  rudder: THREE.Object3D;
  strobes: THREE.Object3D[];
  beacon: THREE.Mesh;
}

export function buildAircraft(): AircraftParts {
  const group = new THREE.Group();
  const paint = new THREE.MeshPhongMaterial({ color: 0xf3f3ef, shininess: 70, specular: 0x555555 });
  const red = new THREE.MeshPhongMaterial({ color: 0xc8372b, shininess: 70, specular: 0x555555 });
  const metal = new THREE.MeshPhongMaterial({ color: 0x9aa3ab, shininess: 90, specular: 0x888888 });
  const dark = new THREE.MeshPhongMaterial({ color: 0x1b1f24, shininess: 20 });
  const tyre = new THREE.MeshLambertMaterial({ color: 0x151515 });
  const fusMat = new THREE.MeshPhongMaterial({ map: fuselageTexture(), shininess: 80, specular: 0x666666 });

  // --- Fuselage: superellipse sections from tail to cowling.
  const N = 40;
  const stations: [x: number, w: number, top: number, bottom: number, zc: number][] = [
    [-4.75, 0.05, 0.1, 0.06, 0.42],
    [-4.3, 0.12, 0.2, 0.14, 0.38],
    [-3.4, 0.24, 0.3, 0.26, 0.3],
    [-2.3, 0.38, 0.45, 0.4, 0.2],
    [-1.2, 0.52, 0.6, 0.52, 0.12],
    [-0.3, 0.58, 0.7, 0.58, 0.08],
    [0.8, 0.6, 0.72, 0.6, 0.06],
    [1.6, 0.6, 0.66, 0.6, 0.04],
    [2.15, 0.56, 0.48, 0.58, 0.0],
    [2.6, 0.52, 0.42, 0.55, -0.02],
    [3.0, 0.46, 0.38, 0.5, -0.04],
    [3.3, 0.34, 0.3, 0.36, -0.03],
  ];
  const se = 2.6; // superellipse exponent: boxier than an ellipse
  const ss = (v: number) => Math.sign(v) * Math.abs(v) ** (2 / se);
  const fusRings = stations.map(([x, w, top, bot, zc]) =>
    Array.from({ length: N }, (_, j) => {
      const th = (j / N) * Math.PI * 2; // 0 = +Y (left), π/2 = top
      const c = Math.cos(th), s = Math.sin(th);
      return new THREE.Vector3(x, w * ss(c), zc + (s >= 0 ? top : bot) * ss(s));
    }),
  );
  const fusGeom = loft(fusRings, {
    capStart: true,
    capEnd: true,
    uv: (i, j) => [(stations[i][0] - FUS_X0) / (FUS_X1 - FUS_X0), 1 - j / N],
  });
  fusMat.map!.flipY = false;
  group.add(new THREE.Mesh(fusGeom, fusMat));

  // --- Spinner and propeller.
  const spinner = new THREE.Mesh(
    new THREE.LatheGeometry(
      Array.from({ length: 12 }, (_, i) => {
        const t = i / 11;
        return new THREE.Vector2(0.3 * Math.sqrt(1 - t * t) + 0.001, t * 0.55);
      }),
      24,
    ),
    red,
  );
  spinner.rotation.z = -Math.PI / 2; // lathe axis Y → +X
  spinner.position.x = 3.3;
  group.add(spinner);

  const propeller = new THREE.Group();
  propeller.position.x = 3.42;
  const bladeFoil = airfoil(0.03, 0.4, 0.1);
  for (const sgn of [1, -1]) {
    // Each blade: span along ±Y, chord in the YZ-rotation plane, twisted towards the tip.
    const st = Array.from({ length: 8 }, (_, i) => {
      const r = 0.12 + (i / 7) * 0.84;
      return { r, chord: 0.16 - 0.07 * (i / 7) ** 1.5, twist: THREE.MathUtils.degToRad(38 - 24 * (i / 7)) };
    });
    const rings = st.map(({ r, chord, twist }, i) =>
      bladeFoil.map(([u, z]) => {
        const cx = (0.35 - u) * chord, cz = z * chord * (i === st.length - 1 ? 0.5 : 1);
        // Chord lies in the blade's rotation plane, pitched by `twist` towards +X.
        const along = cx * Math.cos(twist) - cz * Math.sin(twist);
        const axial = cx * Math.sin(twist) + cz * Math.cos(twist);
        return new THREE.Vector3(axial, sgn * r, sgn * along);
      }),
    );
    propeller.add(new THREE.Mesh(loft(rings, { capStart: true, capEnd: true }), dark));
  }
  group.add(propeller);
  const propDisc = new THREE.Mesh(
    new THREE.CircleGeometry(0.97, 48),
    new THREE.MeshBasicMaterial({ color: 0x222222, transparent: true, opacity: 0.12, depthWrite: false, side: THREE.DoubleSide }),
  );
  propDisc.rotation.y = Math.PI / 2;
  propDisc.position.x = 3.45;
  group.add(propDisc);

  // --- Wing: NACA 2412, constant chord inboard, tapered outboard, 1.7° dihedral.
  const wingZ = 0.8;
  const dihedral = Math.tan(THREE.MathUtils.degToRad(1.7));
  const wingStations = (side: number): Station[] => {
    const raw: [number, number, number, number?][] = [
      // span, leading edge x, chord, tScale
      [0, 1.55, 1.6],
      [2.6, 1.55, 1.6],
      [4.9, 1.38, 1.15],
      [5.15, 1.34, 1.06, 0.7],
      [5.25, 1.3, 0.96, 0.3],
    ];
    return raw.map(([s, le, chord, tScale]) => ({ s: side * s, le, chord, off: wingZ + s * dihedral, tScale }));
  };
  const placeWing = (x: number, s: number, t: number) => new THREE.Vector3(x, s, t);
  const HINGE = 0.76; // control surfaces behind 76 % chord
  const wingFoilMain = airfoil(0.02, 0.4, 0.12, 0, HINGE);
  const wingFoilCtl = airfoil(0.02, 0.4, 0.12, HINGE, 1, 6);
  const ailerons: THREE.Object3D[] = [];
  for (const side of [1, -1]) {
    const st = wingStations(side);
    group.add(new THREE.Mesh(surface(st, wingFoilMain, placeWing), paint));
    // Red wing tip.
    group.add(new THREE.Mesh(surface(st.slice(2).map((x, i) => (i === 0 ? { ...x, s: side * 4.95 } : x)), airfoil(0.02, 0.4, 0.12), placeWing), red));
    // Flap (fixed) and aileron (moving), hinged at 76 % chord; geometry relative to the pivot.
    const ctl = (from: Station[], mat: THREE.Material) => {
      const h = from[0];
      const px = h.le - HINGE * h.chord;
      const pivot = new THREE.Group();
      pivot.position.set(px, 0, h.off);
      pivot.add(new THREE.Mesh(surface(from, wingFoilCtl, (x, s, t) => new THREE.Vector3(x - px, s, t - h.off)), mat));
      group.add(pivot);
      return pivot;
    };
    const span = (a: number, b: number): Station[] => {
      const base = wingStations(side);
      const at = (s: number): Station => {
        // Linear interpolation between raw stations 1 (2.6) and 2 (4.9) outboard, constant inboard.
        const k = THREE.MathUtils.clamp((s - 2.6) / 2.3, 0, 1);
        return {
          s: side * s,
          le: THREE.MathUtils.lerp(base[1].le, base[2].le, k),
          chord: THREE.MathUtils.lerp(base[1].chord, base[2].chord, k),
          off: wingZ + s * dihedral,
        };
      };
      return [at(a), at(b)];
    };
    ctl(span(0.62, 2.6), paint); // flap
    ailerons.push(ctl(span(2.62, 4.9), paint));
  }

  // --- Wing struts (streamlined) from the lower fuselage to the wing.
  for (const side of [1, -1]) {
    const a = new THREE.Vector3(0.95, side * 0.55, -0.3);
    const b = new THREE.Vector3(1.0, side * 2.75, wingZ + 2.75 * dihedral - 0.07);
    const len = a.distanceTo(b);
    const strut = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, len, 10), metal);
    strut.scale.set(2.4, 1, 1); // elliptical section, long axis along X
    strut.position.copy(a).add(b).multiplyScalar(0.5);
    strut.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), b.clone().sub(a).normalize());
    // Keep the long axis of the ellipse along X after the rotation.
    strut.rotateOnAxis(new THREE.Vector3(0, 1, 0), side > 0 ? 0 : Math.PI);
    group.add(strut);
  }

  // --- Tail: horizontal stabiliser + elevator, fin + rudder (NACA 0010).
  const tailFoil = airfoil(0, 0.3, 0.1, 0, 0.6);
  const tailCtl = airfoil(0, 0.3, 0.1, 0.6, 1, 6);
  const tailZ = 0.34;
  const hStations = (side: number): Station[] => [
    { s: 0, le: -3.55, chord: 1.15, off: tailZ },
    { s: side * 1.55, le: -3.65, chord: 0.92, off: tailZ },
    { s: side * 1.72, le: -3.69, chord: 0.8, off: tailZ, tScale: 0.4 },
  ];
  const elevator = new THREE.Group();
  const elevHingeX = -3.55 - 0.6 * 1.15;
  elevator.position.set(elevHingeX, 0, tailZ);
  for (const side of [1, -1]) {
    group.add(new THREE.Mesh(surface(hStations(side), tailFoil, placeWing), paint));
    const g = surface(hStations(side).slice(0, 2), tailCtl, (x, s, t) => new THREE.Vector3(x - elevHingeX, s, t - tailZ));
    elevator.add(new THREE.Mesh(g, red));
  }
  group.add(elevator);

  const finStations: Station[] = [
    { s: 0.35, le: -2.75, chord: 1.95, off: 0 },
    { s: 0.75, le: -3.45, chord: 1.35, off: 0 },
    { s: 1.95, le: -3.95, chord: 0.9, off: 0 },
    { s: 2.05, le: -4.0, chord: 0.82, off: 0, tScale: 0.4 },
  ];
  const placeFin = (x: number, s: number, t: number) => new THREE.Vector3(x, t, s);
  group.add(new THREE.Mesh(surface(finStations, tailFoil, placeFin), paint));
  const rudder = new THREE.Group();
  const rudHingeX = -3.45 - 0.6 * 1.35;
  rudder.position.set(rudHingeX, 0, 0);
  rudder.add(
    new THREE.Mesh(
      surface(finStations.slice(1, 3), tailCtl, (x, s, t) => new THREE.Vector3(x - rudHingeX, t, s)),
      red,
    ),
  );
  group.add(rudder);

  // --- Landing gear: tricycle, spring legs, wheel fairings.
  const wheel = (x: number, y: number, z: number, r: number) => {
    const w = new THREE.Group();
    const t = new THREE.Mesh(new THREE.TorusGeometry(r * 0.72, r * 0.3, 10, 20), tyre);
    t.rotation.x = Math.PI / 2;
    const hub = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.45, r * 0.45, r * 0.5, 14), metal);
    w.add(t, hub);
    const spat = new THREE.Mesh(new THREE.SphereGeometry(1, 20, 12), paint);
    spat.scale.set(r * 1.9, r * 0.55, r * 1.05);
    spat.position.set(-r * 0.15, 0, r * 0.15);
    w.add(spat);
    w.position.set(x, y, z);
    group.add(w);
  };
  const leg = (a: THREE.Vector3, b: THREE.Vector3, rad: number) => {
    const m = new THREE.Mesh(new THREE.CylinderGeometry(rad, rad, a.distanceTo(b), 8), metal);
    m.position.copy(a).add(b).multiplyScalar(0.5);
    m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), b.clone().sub(a).normalize());
    group.add(m);
  };
  for (const side of [1, -1]) {
    leg(new THREE.Vector3(0.2, side * 0.45, -0.45), new THREE.Vector3(0.05, side * 1.25, -1.1), 0.05);
    wheel(0.05, side * 1.28, -1.15, 0.3);
  }
  leg(new THREE.Vector3(2.55, 0, -0.45), new THREE.Vector3(2.6, 0, -1.05), 0.045);
  wheel(2.6, 0, -1.1, 0.25);

  // --- Lights: red left (+Y), green right, white tail; strobes; red beacon on the fin.
  const lamp = (color: number, x: number, y: number, z: number, r = 0.06) => {
    const m = new THREE.Mesh(new THREE.SphereGeometry(r, 10, 8), new THREE.MeshBasicMaterial({ color }));
    m.position.set(x, y, z);
    group.add(m);
    return m;
  };
  lamp(0xff2a2a, 1.0, 5.28, wingZ + 5.28 * dihedral);
  lamp(0x2aff5a, 1.0, -5.28, wingZ + 5.28 * dihedral);
  lamp(0xffffff, -4.78, 0, 0.42, 0.05);
  const strobes = [
    lamp(0xffffff, 0.7, 5.3, wingZ + 5.3 * dihedral, 0.07),
    lamp(0xffffff, 0.7, -5.3, wingZ + 5.3 * dihedral, 0.07),
  ];
  const beacon = lamp(0xff2020, -4.3, 0, 2.1, 0.07);

  // Small details: antenna, step, exhaust.
  leg(new THREE.Vector3(-1.4, 0, 0.75), new THREE.Vector3(-1.7, 0, 1.25), 0.012);
  const exhaust = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 0.3, 10), metal);
  exhaust.position.set(2.55, -0.3, -0.55);
  exhaust.rotation.z = Math.PI / 2;
  group.add(exhaust);

  group.traverse((o) => {
    o.castShadow = false;
    o.receiveShadow = false;
  });
  return { group, propeller, propDisc, aileronL: ailerons[0], aileronR: ailerons[1], elevator, rudder, strobes, beacon };
}
