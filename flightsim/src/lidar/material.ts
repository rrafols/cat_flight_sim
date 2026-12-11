import * as THREE from 'three';

export enum ColorMode {
  RGB = 0,
  Elevation = 1,
  Classification = 2,
  Intensity = 3,
  ReturnNumber = 4,
  FalseColorIR = 5,
  NDVI = 6,
}

export enum SizeMode {
  Fixed = 0,
  Adaptive = 1,
}

/** ASPRS LAS 1.4 standard classes; anything not listed falls back to a hashed colour. */
export const CLASS_INFO: Record<number, { name: string; color: string }> = {
  0: { name: 'Never classified', color: '#9e9e9e' },
  1: { name: 'Unclassified', color: '#bdbdbd' },
  2: { name: 'Ground', color: '#a67c52' },
  3: { name: 'Low vegetation', color: '#b5e61d' },
  4: { name: 'Medium vegetation', color: '#4caf50' },
  5: { name: 'High vegetation', color: '#1b5e20' },
  6: { name: 'Building', color: '#e53935' },
  7: { name: 'Low noise', color: '#ff00ff' },
  8: { name: 'Key point / reserved', color: '#ffd54f' },
  9: { name: 'Water', color: '#2196f3' },
  10: { name: 'Rail', color: '#795548' },
  11: { name: 'Road surface', color: '#616161' },
  12: { name: 'Overlap (LAS 1.2) / reserved', color: '#80cbc4' },
  13: { name: 'Wire guard', color: '#ffeb3b' },
  14: { name: 'Wire conductor', color: '#ffc107' },
  15: { name: 'Transmission tower', color: '#ff9800' },
  17: { name: 'Bridge deck', color: '#9c27b0' },
  18: { name: 'High noise', color: '#f50057' },
};

export function classColor(c: number): THREE.Color {
  const info = CLASS_INFO[c];
  if (info) return new THREE.Color(info.color);
  return new THREE.Color().setHSL(((c * 0.618034) % 1 + 1) % 1, 0.7, 0.55);
}

const vertexShader = /* glsl */ `
precision highp float;
precision highp int;
#include <common>
#include <logdepthbuf_pars_vertex>

in vec3 rgb;
in float nir;
in float intensity;
in float classification;
in vec2 returns;

uniform int uColorMode;
uniform int uSizeMode;
uniform float uPointSize;
uniform float uMinSize;
uniform float uMaxSize;
uniform float uProjFactor;
uniform float uSpacing;          // root spacing of the octree
uniform float uOctantDepth[8];   // deepest visible depth in each octant of this node
uniform vec3 uNodeCenter;        // node cube center, render space
uniform float uOriginZ;
uniform vec2 uZRange;            // elevation colour ramp (absolute metres)
uniform vec2 uZClip;             // elevation filter (absolute metres)
uniform vec2 uIntensityRange;
uniform float uBrightness;
uniform float uGamma;
uniform vec2 uFade;              // view distance where points start shrinking / are gone
uniform sampler2D uClassLUT;     // 256x1: rgb = colour, a = visible

out vec3 vColor;

vec3 turbo(float t) {
  t = clamp(t, 0.0, 1.0);
  const vec4 kr = vec4(0.13572138, 4.61539260, -42.66032258, 132.13108234);
  const vec4 kg = vec4(0.09140261, 2.19418839, 4.84296658, -14.18503333);
  const vec4 kb = vec4(0.10667330, 12.64194608, -60.58204836, 110.36276771);
  const vec2 kr2 = vec2(-152.94239396, 59.28637943);
  const vec2 kg2 = vec2(4.27729857, 2.82956604);
  const vec2 kb2 = vec2(-89.90310912, 27.34824973);
  vec4 v4 = vec4(1.0, t, t * t, t * t * t);
  vec2 v2 = v4.zw * v4.z;
  return vec3(dot(v4, kr) + dot(v2, kr2), dot(v4, kg) + dot(v2, kg2), dot(v4, kb) + dot(v2, kb2));
}

vec3 ndviRamp(float v) {
  // -0.2 (bare/rock) -> 0.2 (sparse) -> 0.8 (dense vegetation)
  float t = clamp((v + 0.2) / 1.0, 0.0, 1.0);
  vec3 a = vec3(0.55, 0.36, 0.22), b = vec3(0.93, 0.86, 0.45), c = vec3(0.10, 0.50, 0.12);
  return t < 0.4 ? mix(a, b, t / 0.4) : mix(b, c, (t - 0.4) / 0.6);
}

void main() {
  int cls = int(classification + 0.5);
  vec4 lut = texelFetch(uClassLUT, ivec2(cls, 0), 0);
  float absZ = position.z + uOriginZ;
  if (lut.a < 0.5 || absZ < uZClip.x || absZ > uZClip.y) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0); // outside clip space: discarded
    gl_PointSize = 0.0;
    return;
  }

  vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  #include <logdepthbuf_vertex>

  if (uSizeMode == 1) {
    vec3 d = position - uNodeCenter;
    int oct = (d.x > 0.0 ? 1 : 0) + (d.y > 0.0 ? 2 : 0) + (d.z > 0.0 ? 4 : 0);
    float worldSpacing = uSpacing / exp2(uOctantDepth[oct]);
    gl_PointSize = clamp(worldSpacing * uPointSize * uProjFactor / max(-mvPosition.z, 0.01), uMinSize, uMaxSize);
  } else {
    gl_PointSize = uPointSize;
  }
  // Fade out with distance so the cloud blends into the textured terrain.
  float fade = 1.0 - smoothstep(uFade.x, uFade.y, -mvPosition.z);
  if (fade <= 0.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); gl_PointSize = 0.0; return; }
  gl_PointSize *= fade;

  vec3 c;
  if (uColorMode == 0) {
    c = pow(rgb * uBrightness, vec3(1.0 / uGamma));
  } else if (uColorMode == 1) {
    c = turbo((absZ - uZRange.x) / (uZRange.y - uZRange.x));
  } else if (uColorMode == 2) {
    c = lut.rgb;
  } else if (uColorMode == 3) {
    float t = clamp((intensity * 65535.0 - uIntensityRange.x) / (uIntensityRange.y - uIntensityRange.x), 0.0, 1.0);
    c = vec3(pow(t, 1.0 / uGamma));
  } else if (uColorMode == 4) {
    float rn = returns.x, nr = max(returns.y, 1.0);
    if (nr < 1.5) c = vec3(0.95, 0.85, 0.25);         // single return
    else if (rn < 1.5) c = vec3(0.90, 0.25, 0.20);    // first of many
    else if (rn >= nr) c = vec3(0.20, 0.45, 0.95);    // last of many
    else c = vec3(0.30, 0.85, 0.40);                  // intermediate
  } else if (uColorMode == 5) {
    c = pow(vec3(nir, rgb.r, rgb.g) * uBrightness, vec3(1.0 / uGamma));
  } else {
    float ndvi = (nir - rgb.r) / max(nir + rgb.r, 1e-3);
    c = ndviRamp(ndvi);
  }
  vColor = c;
}
`;

const fragmentShader = /* glsl */ `
precision highp float;
uniform bool uRound;
#include <logdepthbuf_pars_fragment>
in vec3 vColor;
out vec4 fragColor;
void main() {
  #include <logdepthbuf_fragment>
  if (uRound) {
    vec2 p = gl_PointCoord * 2.0 - 1.0;
    if (dot(p, p) > 1.0) discard;
  }
  fragColor = vec4(vColor, 1.0);
}
`;

/** Ground-level (2 ground, 8 and 75 ICGC ground-level), noise (7, 18), overlap (12) and water (9). */
export const HIDDEN_CLASSES = [0, 2, 7, 8, 9, 12, 18, 75, 76, 77];

export function createClassLUT(): THREE.DataTexture {
  const data = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    const c = classColor(i);
    data.set([c.r * 255, c.g * 255, c.b * 255, 255], i * 4);
  }
  // The terrain mesh already is the ground: only draw what stands on it.
  for (const c of HIDDEN_CLASSES) data[c * 4 + 3] = 0;
  const tex = new THREE.DataTexture(data, 256, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.needsUpdate = true;
  return tex;
}

export type PointUniforms = ReturnType<typeof createUniforms>;

export function createUniforms(classLUT: THREE.DataTexture) {
  return {
    uColorMode: { value: ColorMode.RGB as number },
    uSizeMode: { value: SizeMode.Adaptive as number },
    uPointSize: { value: 1.0 },
    uMinSize: { value: 1.5 },
    uMaxSize: { value: 30.0 },
    uProjFactor: { value: 1.0 },
    uSpacing: { value: 1.0 },
    uOctantDepth: { value: new Array<number>(8).fill(0) },
    uNodeCenter: { value: new THREE.Vector3() },
    uOriginZ: { value: 0 },
    uZRange: { value: new THREE.Vector2(0, 1) },
    uZClip: { value: new THREE.Vector2(-1e9, 1e9) },
    uIntensityRange: { value: new THREE.Vector2(0, 30000) },
    uBrightness: { value: 1.0 },
    uGamma: { value: 1.0 },
    uClassLUT: { value: classLUT },
    uRound: { value: true },
    uFade: { value: new THREE.Vector2(350, 900) },
  };
}

/**
 * One material shared by every node. Per-node values (octant depths, node centre) are
 * written in onBeforeRender with `uniformsNeedUpdate` so three.js re-uploads them.
 */
export function createPointMaterial(uniforms: PointUniforms): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    uniforms,
    vertexShader,
    fragmentShader,
  });
}
