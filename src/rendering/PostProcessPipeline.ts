import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

export interface PostProcessUniformValues {
  time: number;
  narcosis: number;
  hpns: number;
  blackout: number;
  painPulse: number;
}

const PHYSIOLOGY_POST_SHADER = {
  name: 'BelowTheLinePhysiologyPass',
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uTime: { value: 0.0 },
    uAspect: { value: 16.0 / 9.0 },
    uNarcosis: { value: 0.0 },
    uHpns: { value: 0.0 },
    uBlackout: { value: 0.0 },
    uPainPulse: { value: 0.0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uTime;
    uniform float uAspect;
    uniform float uNarcosis;
    uniform float uHpns;
    uniform float uBlackout;
    uniform float uPainPulse;

    varying vec2 vUv;

    // Trig-free 2D hash -> vec2 in [0, 1] for stable jittered Voronoi feature points
    vec2 hash22(vec2 p) {
      vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
      p3 += dot(p3, p3.yzx + 33.33);
      return fract((p3.xx + p3.yz) * p3.zy);
    }

    // Evaluates one organic jittered-Voronoi neurological scotoma layer:
    // sparse in central fovea, concentrated in periphery, wide radius variety,
    // independent per-cell shimmering opacity, translucent ring + sharp black center dot.
    // Returns vec3(blackDotMask, ringAlpha, shimmerTint).
    vec3 evalScotomaLayer(
      vec2 warpedUv,
      float scale,
      float h,
      float layerSeed,
      float periphDensityScale,
      float minRad,
      float maxRad
    ) {
      vec2 seedShift = vec2(layerSeed * 19.3, layerSeed * -13.7);
      vec2 gPos = (warpedUv + vec2(0.5 * uAspect, 0.5)) * scale + seedShift;
      vec2 iCell = floor(gPos);
      vec2 fCell = fract(gPos);

      float dotMask = 0.0;
      float ringAlpha = 0.0;
      float shimmerTone = 0.5;

      for (int dy = -1; dy <= 1; dy++) {
        for (int dx = -1; dx <= 1; dx++) {
          vec2 neighbor = vec2(float(dx), float(dy));
          vec2 cellId = iCell + neighbor;
          vec2 rndA = hash22(cellId + vec2(layerSeed * 7.1, layerSeed * 3.7));
          vec2 rndB = hash22(cellId * 1.37 + vec2(17.3 + layerSeed * 5.9, -23.1));

          // Jittered Voronoi site with subtle neurological micro-tremor
          vec2 jitter = vec2(
            sin(uTime * (4.2 + rndA.x * 5.0) + rndB.y * 6.2831),
            cos(uTime * (4.7 + rndA.y * 4.6) + rndB.x * 6.2831)
          ) * (0.06 * h);
          vec2 pt = 0.08 + 0.84 * rndA + jitter;

          // Compute this cell site's true eccentricity from screen center so center stays sparse
          // and periphery concentrates into organic shimmering neurological clusters
          vec2 siteUv = (cellId + pt - seedShift) / scale - vec2(0.5 * uAspect, 0.5);
          float siteEcc = length(siteUv * vec2(0.86, 1.0));
          float periphProfile = mix(0.10, 0.96, smoothstep(0.15, 0.64, siteEcc));
          float spawnProb = clamp(periphProfile * periphDensityScale * (0.28 + 0.84 * h), 0.0, 0.94);

          // Skip inactive cells so active rings never form a uniform grid or clip against empty tiles
          if (rndB.x > spawnProb) continue;

          vec2 diff = neighbor + pt - fCell;
          float d = length(diff);

          // Varied biological radii: smaller delicate rings near mid-field, wider varied rings in periphery
          float eccSizeBoost = mix(0.60, 1.18, smoothstep(0.14, 0.76, siteEcc));
          float radius = mix(minRad, maxRad, pow(rndB.y, 1.55)) * eccSizeBoost;
          if (d > radius * 1.10) continue;

          float normD = d / radius;

          // Per-cell independent time-varying shimmer opacity (wide dynamic range across cells)
          float freq = 2.4 + rndA.x * 5.6;
          float phase = rndB.x * 31.7 + rndA.y * 19.3;
          float w1 = 0.5 + 0.5 * sin(uTime * freq + phase);
          float w2 = 0.5 + 0.5 * cos(uTime * (freq * 1.63 + 2.1) - phase * 0.7);
          float cellShimmer = mix(0.08, 1.0, pow(w1, 1.75) * (0.55 + 0.45 * w2));

          // Smooth subtle ophthalmic crescent sheen (single-lobe shimmer, zero gear/spoke artifacts)
          float ang = atan(diff.y, diff.x);
          float angShimmer = 0.84 + 0.16 * sin(ang + uTime * 3.8 + phase);

          // Razor-sharp black center blind-spot dot + crisp delicate translucent ring
          float dotEdge = mix(0.25, 0.34, rndA.x);
          float blackDot = 1.0 - smoothstep(dotEdge * 0.80, dotEdge, normD);
          float ringIn = smoothstep(dotEdge * 0.96, dotEdge + 0.11, normD);
          float ringPeak = 1.0 - smoothstep(dotEdge + 0.22, 0.88, normD);
          float outerHalo = (1.0 - smoothstep(0.50, 1.0, normD)) * 0.42;
          float annulus = ringIn * (ringPeak * 0.82 + outerHalo);

          float periphBoost = 0.52 + 0.48 * smoothstep(0.12, 0.58, siteEcc);
          float strength = cellShimmer * periphBoost * h;

          dotMask = max(dotMask, blackDot * strength);
          float ringContrib = annulus * strength * angShimmer;
          if (ringContrib > ringAlpha) {
            ringAlpha = ringContrib;
            shimmerTone = w1 * 0.65 + angShimmer * 0.35;
          }
        }
      }

      return vec3(dotMask, ringAlpha, shimmerTone);
    }

    void main() {
      // Exact bit-clean passthrough when all physiological shaders are inactive (preserves #000000 & M1 look)
      if (uNarcosis <= 0.0005 && uHpns <= 0.0005 && uBlackout <= 0.0005 && uPainPulse <= 0.0005) {
        gl_FragColor = texture2D(tDiffuse, vUv);
        return;
      }

      // 1. Nitrogen Narcosis: subtle low-frequency dreamlike UV wave sway + gentle chromatic aberration
      vec2 sampleUv = vUv;
      vec3 col;
      if (uNarcosis > 0.0005) {
        float n = clamp(uNarcosis, 0.0, 1.0);
        // Edge taper keeps borders free of clamped streak artifacts
        vec2 edge = smoothstep(0.0, 0.09, vUv) * smoothstep(1.0, 0.91, vUv);
        float edgeTaper = edge.x * edge.y;

        float waveX =
          sin(vUv.y * 4.6 + uTime * 0.88) * 0.0062 +
          sin(vUv.y * 2.1 - uTime * 0.54 + vUv.x * 1.3) * 0.0038;
        float waveY =
          cos(vUv.x * 4.0 + uTime * 0.76) * 0.0050 +
          cos(vUv.x * 1.9 + uTime * 0.45 - vUv.y * 1.1) * 0.0030;

        sampleUv = clamp(vUv + vec2(waveX, waveY) * n * edgeTaper, vec2(0.001), vec2(0.999));

        vec2 cVec = sampleUv - 0.5;
        float cRad = length(cVec);
        vec2 caDir = cRad > 0.0001 ? (cVec / cRad) : vec2(1.0, 0.0);
        vec2 caShift = (caDir * (0.0016 + 0.0040 * cRad) + vec2(0.0008, 0.0)) * n;

        float r = texture2D(tDiffuse, clamp(sampleUv + caShift, vec2(0.001), vec2(0.999))).r;
        float g = texture2D(tDiffuse, sampleUv).g;
        float b = texture2D(tDiffuse, clamp(sampleUv - caShift, vec2(0.001), vec2(0.999))).b;
        col = vec3(r, g, b);
      } else {
        col = texture2D(tDiffuse, sampleUv).rgb;
      }

      // 2. HPNS Scotoma: dual-layer jittered Voronoi cells concentrated in periphery, sparse in center,
      //    varied radii, per-cell shimmering translucent rings with razor-sharp black center dots
      if (uHpns > 0.0005) {
        float h = clamp(uHpns, 0.0, 1.0);
        vec2 aspectUv = vec2((vUv.x - 0.5) * uAspect, vUv.y - 0.5);

        // Gentle retinal domain warp breaks any residual screen-axis alignment
        vec2 warpA = aspectUv + vec2(
          sin(aspectUv.y * 3.8 + uTime * 0.35),
          cos(aspectUv.x * 3.3 - uTime * 0.28)
        ) * 0.032;

        // Layer 1: coarser peripheral neurological scotomas with varied larger rings
        vec3 layerA = evalScotomaLayer(warpA, 8.8, h, 1.0, 0.88, 0.12, 0.34);

        // Layer 2: rotated finer secondary clusters filling organic peripheral arcs
        mat2 rotB = mat2(0.79, -0.61, 0.61, 0.79);
        vec2 warpB = rotB * (aspectUv + vec2(
          cos(aspectUv.y * 4.5 - uTime * 0.42),
          sin(aspectUv.x * 4.1 + uTime * 0.31)
        ) * 0.024);
        vec3 layerB = evalScotomaLayer(warpB, 15.2, h, 2.7, 0.78, 0.13, 0.34);

        float totalDot = clamp(max(layerA.x, layerB.x), 0.0, 1.0);
        float totalRing = clamp(max(layerA.y, layerB.y * 0.94), 0.0, 1.0);
        float shimmerTone = layerA.y >= layerB.y * 0.94 ? layerA.z : layerB.z;

        // Sharp black blind-spot dot punches cleanly to #000000 through lit cave, diver & rings
        col *= 1.0 - totalDot * 0.985;

        // Delicate translucent shimmering ophthalmic ring (never lifts #000000 background between cells)
        vec3 ringTint = mix(vec3(0.38, 0.60, 0.68), vec3(0.78, 0.76, 0.66), shimmerTone);
        float sceneLuma = dot(col, vec3(0.299, 0.587, 0.114));
        float darkVis = 0.28;
        float litVis = 0.86 * min(1.0, sceneLuma * 2.5);
        col += ringTint * (totalRing * 0.64) * (darkVis + litVis) * (1.0 - totalDot);
      }

      // 3. DCS Ceiling Violation: peripheral crimson-white pain flash
      if (uPainPulse > 0.0005) {
        float p = clamp(uPainPulse, 0.0, 1.0);
        vec2 pUv = (vUv - 0.5) * vec2(uAspect, 1.0);
        float pDist = length(pUv);
        float periph = smoothstep(0.32, 0.95, pDist);
        vec3 crimson = vec3(0.72, 0.04, 0.03);
        vec3 flashWhite = vec3(1.10, 0.52, 0.45);
        vec3 painTint = mix(crimson, flashWhite, pow(p, 2.0) * 0.42);
        col += painTint * (periph * p * 0.62);
      }

      // 4. Blackout / Hypercapnia / OxTox: smooth radial dark constriction (no hard ring, no mask border)
      if (uBlackout > 0.0005) {
        float b = clamp(uBlackout, 0.0, 1.0);
        vec2 bUv = (vUv - 0.5) * vec2(uAspect, 1.0);
        // Subtle horizontal binocular ovality so constriction closes naturally across both cave wall & diver
        float dist = length(bUv * vec2(0.76, 1.0));

        // Smooth wide-feathered tunnel constriction (never a hard ring):
        // - co2 0.46 (b ~0.27, wrist zoom): outerR ~0.93, innerR ~0.31 -> wrist gauges stay 100% crisp
        // - co2 0.66 (b ~0.63, stress shot): outerR ~0.48, innerR ~0.0 -> unmistakable smooth radial
        //   dark constriction encroaching onto outer rock rim & diver while bright red LED shines through
        // - b = 1.00: collapses smoothly to pure #000000 blackout
        float outerR = mix(1.26, 0.0, pow(b, 1.02));
        float feather = mix(0.68, 0.44, b);
        float innerR = max(0.0, outerR - feather);

        float t = clamp((dist - innerR) / max(0.001, outerR - innerR), 0.0, 1.0);
        float smoothEdge = t * t * (3.0 - 2.0 * t);
        float vig = pow(1.0 - smoothEdge, mix(1.20, 1.44, b));

        float midDim = 1.0 - smoothstep(0.46, 0.95, b) * 0.24;
        float coreFade = 1.0 - smoothstep(0.86, 1.0, b);
        col *= vig * midDim * coreFade;
      }

      gl_FragColor = vec4(max(col, vec3(0.0)), 1.0);
    }
  `,
};

export class PostProcessPipeline {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly composer: EffectComposer;
  private readonly renderPass: RenderPass;
  private readonly physiologyPass: ShaderPass;
  private readonly outputPass: OutputPass;

  // Lightweight half-res depth target for soft-particle silt intersection fade (only rendered when siltCount > 0)
  private readonly depthTarget: THREE.WebGLRenderTarget;
  private readonly depthOnlyMat: THREE.MeshBasicMaterial;
  private readonly drawingSize = new THREE.Vector2();
  private readonly hiddenPrevVis: boolean[] = [];

  constructor(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera
  ) {
    this.renderer = renderer;

    const cssW = Math.max(1, window.innerWidth);
    const cssH = Math.max(1, window.innerHeight);
    const pr = renderer.getPixelRatio();

    // Multisampled HDR render target (4x MSAA) to preserve clean antialiasing through EffectComposer
    const maxSamples = renderer.capabilities.maxSamples || 0;
    const samples = maxSamples >= 4 ? 4 : maxSamples;
    const msaaTarget = new THREE.WebGLRenderTarget(cssW, cssH, {
      type: THREE.HalfFloatType,
      samples,
    });
    msaaTarget.texture.name = 'BtlComposerMsaaRT';

    this.composer = new EffectComposer(renderer, msaaTarget);
    this.composer.setPixelRatio(pr);
    this.composer.setSize(cssW, cssH);

    // 1) Scene RenderPass -> multisampled linear HDR target
    this.renderPass = new RenderPass(scene, camera);
    this.composer.addPass(this.renderPass);

    // 2) Single combined physiological ShaderPass (narcosis, HPNS scotoma, DCS pulse, blackout)
    this.physiologyPass = new ShaderPass(PHYSIOLOGY_POST_SHADER);
    this.physiologyPass.uniforms['uAspect']!.value = cssW / cssH;
    this.composer.addPass(this.physiologyPass);

    // 3) OutputPass -> applies renderer ACESFilmicToneMapping (exposure 0.85) + sRGB transfer
    this.outputPass = new OutputPass();
    this.composer.addPass(this.outputPass);

    // Half-res non-MSAA depth target for soft silt particles (zero feedback loop with composer MSAA RT)
    renderer.getDrawingBufferSize(this.drawingSize);
    const depthW = Math.max(1, Math.floor(this.drawingSize.x * 0.5));
    const depthH = Math.max(1, Math.floor(this.drawingSize.y * 0.5));
    const depthTexture = new THREE.DepthTexture(depthW, depthH, THREE.UnsignedIntType);
    depthTexture.format = THREE.DepthFormat;
    depthTexture.minFilter = THREE.NearestFilter;
    depthTexture.magFilter = THREE.NearestFilter;

    this.depthTarget = new THREE.WebGLRenderTarget(depthW, depthH, {
      depthBuffer: true,
      stencilBuffer: false,
      depthTexture,
    });
    this.depthTarget.texture.name = 'BtlSoftParticleDepthColorUnused';

    this.depthOnlyMat = new THREE.MeshBasicMaterial({
      colorWrite: false,
      depthWrite: true,
      depthTest: true,
    });
  }

  public getDepthTexture(): THREE.DepthTexture {
    return this.depthTarget.depthTexture!;
  }

  public getDrawingBufferSize(target: THREE.Vector2): THREE.Vector2 {
    return this.renderer.getDrawingBufferSize(target);
  }

  /**
   * Renders opaque scene geometry depth into a half-res DepthTexture for soft-particle silt fading.
   * Call ONLY when siltCount > 0 to avoid unnecessary draw calls in clear water.
   */
  public renderOpaqueDepth(
    scene: THREE.Scene,
    camera: THREE.Camera,
    transparentToHide: THREE.Object3D[]
  ): void {
    const prevOverride = scene.overrideMaterial;
    const prevShadowAuto = this.renderer.shadowMap.autoUpdate;
    const prevBackground = scene.background;

    this.hiddenPrevVis.length = transparentToHide.length;
    for (let i = 0; i < transparentToHide.length; i++) {
      const obj = transparentToHide[i]!;
      this.hiddenPrevVis[i] = obj.visible;
      obj.visible = false;
    }

    // Do not re-render shadow maps during the depth pre-pass
    this.renderer.shadowMap.autoUpdate = false;
    scene.overrideMaterial = this.depthOnlyMat;
    scene.background = null;

    this.renderer.setRenderTarget(this.depthTarget);
    this.renderer.clearDepth();
    this.renderer.render(scene, camera);
    this.renderer.setRenderTarget(null);

    scene.background = prevBackground;
    scene.overrideMaterial = prevOverride;
    this.renderer.shadowMap.autoUpdate = prevShadowAuto;

    for (let i = 0; i < transparentToHide.length; i++) {
      transparentToHide[i]!.visible = this.hiddenPrevVis[i]!;
    }
  }

  public setUniforms(values: PostProcessUniformValues): void {
    const u = this.physiologyPass.uniforms;
    u['uTime']!.value = values.time;
    u['uNarcosis']!.value = values.narcosis;
    u['uHpns']!.value = values.hpns;
    u['uBlackout']!.value = values.blackout;
    u['uPainPulse']!.value = values.painPulse;
  }

  public setSize(cssWidth: number, cssHeight: number, pixelRatio: number): void {
    const w = Math.max(1, cssWidth);
    const h = Math.max(1, cssHeight);
    this.composer.setPixelRatio(pixelRatio);
    this.composer.setSize(w, h);
    this.physiologyPass.uniforms['uAspect']!.value = w / h;

    const depthW = Math.max(1, Math.floor(w * pixelRatio * 0.5));
    const depthH = Math.max(1, Math.floor(h * pixelRatio * 0.5));
    this.depthTarget.setSize(depthW, depthH);
  }

  public render(): void {
    this.composer.render();
  }

  public dispose(): void {
    this.depthTarget.depthTexture?.dispose();
    this.depthTarget.dispose();
    this.depthOnlyMat.dispose();
    this.renderPass.dispose();
    this.physiologyPass.dispose();
    this.outputPass.dispose();
    this.composer.dispose();
  }
}
