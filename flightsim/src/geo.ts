// Coordinate helpers. The sim's world frame is ETRS89 / UTM zone 31N (EPSG:25831) in metres,
// relative to WORLD_ORIGIN, Z up = height above sea level. UTM 31N covers all of Catalonia
// with < 0.04 % scale error, and it is the native CRS of the ICGC LiDAR.

const a = 6378137.0;
const f = 1 / 298.257222101; // GRS80 (ETRS89); differs from WGS84 by < 1 mm here
const k0 = 0.9996;
const E0 = 500000;
const lon0 = (3 * Math.PI) / 180; // zone 31 central meridian

const n = f / (2 - f);
const n2 = n * n, n3 = n2 * n;
const A = (a / (1 + n)) * (1 + n2 / 4 + (n2 * n2) / 64);
const alpha = [n / 2 - (2 * n2) / 3 + (5 * n3) / 16, (13 * n2) / 48 - (3 * n3) / 5, (61 * n3) / 240];
const beta = [n / 2 - (2 * n2) / 3 + (37 * n3) / 96, n2 / 48 + n3 / 15, (17 * n3) / 480];
const delta = [2 * n - (2 * n2) / 3 - 2 * n3, (7 * n2) / 3 - (8 * n3) / 5, (56 * n3) / 15];
const c = (2 * Math.sqrt(n)) / (1 + n);

/** Geographic (degrees) to UTM 31N easting/northing (Krüger series, mm accuracy). */
export function toUTM(latDeg: number, lonDeg: number): [number, number] {
  const phi = (latDeg * Math.PI) / 180;
  const dl = (lonDeg * Math.PI) / 180 - lon0;
  const sp = Math.sin(phi);
  const t = Math.sinh(Math.atanh(sp) - c * Math.atanh(c * sp));
  const xi = Math.atan(t / Math.cos(dl));
  const eta = Math.atanh(Math.sin(dl) / Math.sqrt(1 + t * t));
  let E = eta, N = xi;
  for (let j = 1; j <= 3; j++) {
    E += alpha[j - 1] * Math.cos(2 * j * xi) * Math.sinh(2 * j * eta);
    N += alpha[j - 1] * Math.sin(2 * j * xi) * Math.cosh(2 * j * eta);
  }
  return [E0 + k0 * A * E, k0 * A * N];
}

/** UTM 31N easting/northing to geographic degrees [lat, lon]. */
export function fromUTM(E: number, N: number): [number, number] {
  const xi = N / (k0 * A);
  const eta = (E - E0) / (k0 * A);
  let xp = xi, ep = eta;
  for (let j = 1; j <= 3; j++) {
    xp -= beta[j - 1] * Math.sin(2 * j * xi) * Math.cosh(2 * j * eta);
    ep -= beta[j - 1] * Math.cos(2 * j * xi) * Math.sinh(2 * j * eta);
  }
  const chi = Math.asin(Math.sin(xp) / Math.cosh(ep));
  let phi = chi;
  for (let j = 1; j <= 3; j++) phi += delta[j - 1] * Math.sin(2 * j * chi);
  const lon = lon0 + Math.atan(Math.sinh(ep) / Math.cos(xp));
  return [(phi * 180) / Math.PI, (lon * 180) / Math.PI];
}

// ---- Web Mercator XYZ tiles ----
export const tileLon = (x: number, z: number) => (x / 2 ** z) * 360 - 180;
export const tileLat = (y: number, z: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) * 180) / Math.PI;
export const lonToTileX = (lon: number, z: number) => ((lon + 180) / 360) * 2 ** z;
export const latToTileY = (lat: number, z: number) => {
  const r = (lat * Math.PI) / 180;
  return ((1 - Math.asinh(Math.tan(r)) / Math.PI) / 2) * 2 ** z;
};

/** World origin (UTM): Pedraforca. Keeps float32 vertex/camera maths small near the start. */
export const WORLD_ORIGIN: [number, number] = [393000, 4676500];

// ---- Earth-centred, earth-fixed (WGS84; 3D Tiles use it) ----
const WA = 6378137.0, WF = 1 / 298.257223563, WE2 = WF * (2 - WF);

/** ECEF metres to geodetic [lat°, lon°, ellipsoidal height m]. */
export function ecefToGeodetic(X: number, Y: number, Z: number): [number, number, number] {
  const lon = Math.atan2(Y, X);
  const p = Math.hypot(X, Y);
  let lat = Math.atan2(Z, p * (1 - WE2));
  let h = 0;
  for (let i = 0; i < 5; i++) {
    const s = Math.sin(lat);
    const Nr = WA / Math.sqrt(1 - WE2 * s * s);
    h = p / Math.cos(lat) - Nr;
    lat = Math.atan2(Z, p * (1 - (WE2 * Nr) / (Nr + h)));
  }
  return [(lat * 180) / Math.PI, (lon * 180) / Math.PI, h];
}
