import * as THREE from 'three';

/**
 * Eye-Dome Lighting: renders the scene into a target with a depth texture, then darkens
 * each pixel by how much its neighbours (in log depth) are in front of it. Gives point
 * clouds a strong sense of shape without normals. Also draws the background gradient.
 */
export class EDLPass {
  readonly target: THREE.WebGLRenderTarget;
  readonly material: THREE.ShaderMaterial;
  private scene = new THREE.Scene();
  private camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  enabled = true;
  strength = 0.6;
  radius = 1.4;

  constructor(width: number, height: number) {
    this.target = new THREE.WebGLRenderTarget(width, height, {
      depthTexture: new THREE.DepthTexture(width, height, THREE.FloatType),
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
    });
    this.material = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        tColor: { value: this.target.texture },
        tDepth: { value: this.target.depthTexture },
        uNear: { value: 0.1 },
        uFar: { value: 1000 },
        uTexel: { value: new THREE.Vector2(1 / width, 1 / height) },
        uStrength: { value: this.strength },
        uRadius: { value: this.radius },
        uEnabled: { value: true },
        // Raw sRGB triplets: this pass writes straight to the canvas without colour management.
        uBgTop: { value: new THREE.Vector3(0x0d, 0x11, 0x17).divideScalar(255) },
        uBgBottom: { value: new THREE.Vector3(0x33, 0x3b, 0x4a).divideScalar(255) },
      },
      vertexShader: /* glsl */ `
        out vec2 vUv;
        void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
      `,
      fragmentShader: /* glsl */ `
        precision highp float;
        uniform sampler2D tColor;
        uniform sampler2D tDepth;
        uniform float uNear, uFar, uStrength, uRadius;
        uniform vec2 uTexel;
        uniform bool uEnabled;
        uniform vec3 uBgTop, uBgBottom;
        in vec2 vUv;
        out vec4 fragColor;

        float logDepth(vec2 uv) {
          float d = texture(tDepth, uv).r;
          if (d >= 1.0) return -1.0; // background
          float z = d * 2.0 - 1.0;
          float linear = 2.0 * uNear * uFar / (uFar + uNear - z * (uFar - uNear));
          return log2(linear);
        }

        void main() {
          float d = logDepth(vUv);
          if (d < 0.0) {
            fragColor = vec4(mix(uBgBottom, uBgTop, smoothstep(0.0, 1.0, vUv.y)), 1.0);
            return;
          }
          vec3 color = texture(tColor, vUv).rgb;
          if (uEnabled) {
            const vec2 dirs[8] = vec2[8](vec2(1,0), vec2(0.7071,0.7071), vec2(0,1), vec2(-0.7071,0.7071),
                                         vec2(-1,0), vec2(-0.7071,-0.7071), vec2(0,-1), vec2(0.7071,-0.7071));
            float sum = 0.0;
            for (int i = 0; i < 8; i++) {
              float nd = logDepth(vUv + dirs[i] * uRadius * uTexel);
              // Background neighbours count as far away so silhouettes get an outline.
              sum += nd < 0.0 ? 0.0 : max(0.0, d - nd);
            }
            float shade = exp(-sum / 8.0 * 300.0 * uStrength);
            color *= shade;
          }
          fragColor = vec4(color, 1.0);
        }
      `,
    });
    this.scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.material));
  }

  setSize(width: number, height: number): void {
    this.target.setSize(width, height);
    this.material.uniforms.uTexel.value.set(1 / width, 1 / height);
  }

  render(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera): void {
    const u = this.material.uniforms;
    u.uNear.value = camera.near;
    u.uFar.value = camera.far;
    u.uStrength.value = this.strength;
    u.uRadius.value = this.radius;
    u.uEnabled.value = this.enabled;
    renderer.setRenderTarget(this.target);
    renderer.setClearColor(0x000000, 1);
    renderer.clear();
    renderer.render(scene, camera);
    renderer.setRenderTarget(null);
    renderer.render(this.scene, this.camera);
  }
}
