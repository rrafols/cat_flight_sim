import * as THREE from 'three';

export const HORIZON = new THREE.Color('#c3d3e2');
export const ZENITH = new THREE.Color('#3f74ad');

/** Gradient sky dome that follows the camera; drawn first, behind everything. */
export function createSky(): THREE.Mesh {
  const mat = new THREE.ShaderMaterial({
    uniforms: { uHorizon: { value: HORIZON }, uZenith: { value: ZENITH } },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        gl_Position.z = gl_Position.w * 0.999999; // at the far plane
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uHorizon, uZenith;
      varying vec3 vDir;
      void main() {
        float h = max(vDir.z, 0.0);
        vec3 c = mix(uHorizon, uZenith, pow(h, 0.55));
        if (vDir.z < 0.0) c = uHorizon * 0.92;
        gl_FragColor = vec4(c, 1.0);
        #include <colorspace_fragment>
      }`,
    side: THREE.BackSide,
    depthWrite: false,
    depthTest: false,
  });
  const sky = new THREE.Mesh(new THREE.SphereGeometry(1000, 32, 16), mat);
  sky.renderOrder = -1;
  sky.frustumCulled = false;
  return sky;
}
