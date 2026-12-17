import * as THREE from 'three';
import type { CaveCollider } from '../core/CaveCollider';
import type { DiverRig } from '../character/DiverRig';

const MAX_SILT_INSTANCES = 256;
const FIN_RAYCAST_DIST_M = 2.0;
const EXPAND_DURATION_SEC = 5.4;
const MIN_BILLOW_SIZE_M = 0.85;
const MAX_BILLOW_SIZE_M = 5.5;
const FOG_DENSITY = 0.042;

const SILT_VERT = /* glsl */ `
  attribute float aSiltAge;
  attribute vec3 aSiltSeed;    // (seedX, seedY, densityWeight)
  attribute vec4 aSiltParams;  // (rotAngle, quadSize, lifeAlpha, softRange)

  varying vec2 vUv;
  varying vec3 vWorldPos;
  varying vec3 vViewPos;
  varying float vAge;
  varying vec3 vSeed;
  varying float vLifeAlpha;
  varying float vSoftRange;

  void main() {
    vUv = uv;
    vAge = aSiltAge;
    vSeed = aSiltSeed;
    vLifeAlpha = aSiltParams.z;
    vSoftRange = aSiltParams.w;

    vec3 worldCenter = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
    float rot = aSiltParams.x;
    float quadSize = aSiltParams.y;

    float c = cos(rot);
    float s = sin(rot);
    vec2 rotPos = vec2(
      position.x * c - position.y * s,
      position.x * s + position.y * c
    ) * quadSize;

    // Camera-facing billboard vectors from view matrix
    vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 camUp    = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
    vec3 worldPos = worldCenter + camRight * rotPos.x + camUp * rotPos.y;

    vWorldPos = worldPos;
    vec4 mvPos = viewMatrix * vec4(worldPos, 1.0);
    vViewPos = mvPos.xyz;
    gl_Position = projectionMatrix * mvPos;
  }
`;

const SILT_FRAG = /* glsl */ `
  #include <packing>

  uniform float uTime;
  uniform vec3 uTorchPos;
  uniform vec3 uTorchDir;
  uniform float uTorchCosAngle;
  uniform float uTorchIntensity;
  uniform float uFogDensity;

  uniform sampler2D uDepthTex;
  uniform float uHasDepthTex;
  uniform vec2 uResolution;
  uniform float uCameraNear;
  uniform float uCameraFar;

  varying vec2 vUv;
  varying vec3 vWorldPos;
  varying vec3 vViewPos;
  varying float vAge;
  varying vec3 vSeed;
  varying float vLifeAlpha;
  varying float vSoftRange;

  // Fast trig-free 2D hash (stable on mobile/Metal GPUs)
  float hash21(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }

  float vnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    float a = hash21(i);
    float b = hash21(i + vec2(1.0, 0.0));
    float c = hash21(i + vec2(0.0, 1.0));
    float d = hash21(i + vec2(1.0, 1.0));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
  }

  // 4 total noise evaluations (exact <= 4 octaves budget):
  // returns vec2(macroCloud, fineWispDetail) for curling, turbulent volumetric cave silt
  vec2 turbidSiltNoise(vec2 p, vec2 seedOffset, float t) {
    vec2 q = p * 2.75 + seedOffset;
    // Octave 1: low-frequency domain warp creates swirling vortex eddies (breaks up any circularity)
    float o1 = vnoise(q * 0.85 + vec2(t * 0.05, -t * 0.07));
    vec2 warped = q + vec2(o1 - 0.5, 0.5 - o1) * 1.45;

    // Octaves 2..4: rotated multi-scale FBM for rich wispy clay tendrils & billowing cloud folds
    mat2 rot = mat2(0.80, -0.60, 0.60, 0.80);
    float o2 = vnoise(warped * 1.15);
    vec2 st = rot * warped * 2.35 + vec2(7.3, -4.1);
    float o3 = vnoise(st + vec2(0.0, -t * 0.04));
    st = rot * st * 2.15 + vec2(-3.9, 6.4);
    float o4 = vnoise(st);

    float fbm = 0.46 * o2 + 0.34 * o3 + 0.20 * o4;
    float fine = 0.55 * o3 + 0.45 * o4;
    return vec2(fbm, fine);
  }

  void main() {
    if (vLifeAlpha <= 0.002) discard;

    vec2 p = vUv * 2.0 - 1.0;
    float r = length(p);
    if (r >= 1.0) discard;

    // Domain-warped wispy turbid silt density (irregular billowing filaments, never discs/balls/squares)
    vec2 seedOff = vSeed.xy * 31.7;
    vec2 siltN = turbidSiltNoise(p, seedOff, uTime + vAge * 0.14);
    float f = siltN.x;
    float fine = siltN.y;

    // Warp radial mask with noise so even the silhouette is deeply ragged & curling
    float rWarped = r + (f - 0.5) * 0.38 + (fine - 0.5) * 0.16;
    float radialEnv = pow(smoothstep(1.0, 0.05, rWarped), 1.30);
    float edgeGuard = smoothstep(1.0, 0.52, r);

    // Keep internal wispy contrast alive even at center (never clamp flat to 1.0)
    float wispShape = smoothstep(0.14, 0.82, f * 1.12 + radialEnv * 0.42 - r * 0.44);
    float internalWisps = 0.36 + 0.64 * smoothstep(0.15, 0.85, f * 0.64 + fine * 0.36);
    float cloudDensity = wispShape * internalWisps * edgeGuard * vLifeAlpha * vSeed.z;
    if (cloudDensity <= 0.004) discard;

    // Soft particles: smooth depth fade against cave rock and silt floor (zero hard intersections)
    float softFade = 1.0;
    if (uHasDepthTex > 0.5) {
      vec2 screenUv = clamp(gl_FragCoord.xy / max(uResolution, vec2(1.0)), vec2(0.001), vec2(0.999));
      float sceneDepthNdc = texture2D(uDepthTex, screenUv).r;
      if (sceneDepthNdc < 0.9999) {
        float sceneViewZ = perspectiveDepthToViewZ(sceneDepthNdc, uCameraNear, uCameraFar);
        float fragViewZ = perspectiveDepthToViewZ(gl_FragCoord.z, uCameraNear, uCameraFar);
        float depthDiff = fragViewZ - sceneViewZ;
        softFade = smoothstep(0.0, max(0.24, vSoftRange), depthDiff);
        if (softFade <= 0.004) discard;
      }
    }

    // Gentle camera near-plane fade so clouds can engulf camera smoothly without harsh popping
    float camViewDist = max(0.0, -vViewPos.z);
    float nearCamFade = smoothstep(0.16, 0.72, camViewDist);

    // --- Torch SpotLight Cone & Feathered Mie Backscatter GLSL ---
    vec3 toFrag = vWorldPos - uTorchPos;
    float torchDist = length(toFrag);
    vec3 lightDir = toFrag / max(torchDist, 0.0001);
    float cosAng = dot(lightDir, normalize(uTorchDir));

    // Broad smoothstep penumbra in angular cosine space perturbed by silt wisps
    // so the beam-cone boundary feathers organically with ZERO hard oval spotlight rim
    // while strictly clamping to 0 outside the beam (never lifting #000000 abyss corners)
    float beamSpan = max(0.045, 1.0 - uTorchCosAngle);
    float nearBroaden = smoothstep(2.4, 0.35, torchDist) * beamSpan * 1.05;
    float wispPenumbra = (f - 0.5) * beamSpan * 1.45 + (fine - 0.5) * beamSpan * 0.55;
    float outerEdge = uTorchCosAngle - beamSpan * 0.70 - nearBroaden;
    float innerCore = 1.0 - beamSpan * 0.14;
    float penumbra = smoothstep(outerEdge, innerCore, cosAng + wispPenumbra);
    float coneMask = penumbra * pow(penumbra, 0.60);
    coneMask *= smoothstep(0.18, 0.85, torchDist);

    // Quadratic distance attenuation from dive torch
    float distAtten = 1.0 / (1.0 + 0.024 * torchDist * torchDist);

    // Mie forward/backscatter phase function (strong blinding glare when torch aligns with camera view)
    vec3 viewToFrag = normalize(vWorldPos - cameraPosition);
    float cosPhase = dot(lightDir, -viewToFrag);
    float miePhase = 0.70 + 0.72 * pow(clamp(cosPhase * 0.5 + 0.5, 0.0, 1.0), 2.0);

    float beamGeom = coneMask * distAtten * miePhase;

    // Tight localized scatter skirt right along the cone rim & diver's lower legs/hips
    // (strictly decays to 0 beyond ~2.2m per-fragment so outer #000000 abyss corners stay pitch black!)
    float spillCone = smoothstep(outerEdge - beamSpan * 0.65, outerEdge + beamSpan * 0.28, cosAng + wispPenumbra * 0.48);
    float spillGeom = spillCone * (1.0 / (1.0 + 0.18 * torchDist * torchDist)) * 0.14;
    float nearLegBounce =
      smoothstep(2.25, 0.35, torchDist) *
      smoothstep(-0.70, 0.45, cosAng) *
      0.28;

    float totalLight = (beamGeom + spillGeom + nearLegBounce) * uTorchIntensity;

    // Scene FogExp2(0x000000, uFogDensity)
    float camDist = length(vWorldPos - cameraPosition);
    float fogArg = uFogDensity * camDist;
    float fogFactor = exp(-(fogArg * fogArg));

    // --- Volumetric Depth & Soft Self-Shadowing (darker dense cores -> brighter lit crests/edges) ---
    vec2 lightHint = vec2(
      dot(lightDir, vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0])),
      dot(lightDir, vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]))
    );
    float hintLen = length(lightHint);
    vec2 normHint = hintLen > 0.001 ? (lightHint / hintLen) : vec2(0.0, -1.0);
    float sideLight = clamp(-dot(p, normHint) * 0.55 + 0.55, 0.0, 1.0);
    float topLight = clamp(p.y * 0.45 + 0.58, 0.22, 1.0);

    // Optical thickness peaks in the dense inner body of heavy billows and thins at wispy curls:
    // Beer-Lambert self-shadowing carves darker muddy cores while torch-facing folds & lacy edges scatter brightly
    float coreDepth = clamp(radialEnv * (0.35 + 0.75 * f) * vSeed.z, 0.0, 1.25);
    float selfShadow = mix(0.28, 1.0, exp(-coreDepth * mix(1.08, 0.24, sideLight * topLight)));
    float crestLift = smoothstep(0.24, 0.78, fine * 0.56 + f * 0.44) * (0.48 + 0.52 * sideLight);
    float instTone = 0.80 + 0.34 * vSeed.x;
    float volumetricShade = clamp(selfShadow * 0.64 + crestLift * 0.56, 0.14, 1.15) * instTone;

    // Color & luminance response (calibrated so Low beam reads ~25-35% of High-beam luminance):
    // - Outside beam / Off: strictly 0.0 (never lifts #000000 abyss!)
    // - Low beam (uTorchIntensity ~0.42): dim murky brown-grey turbid volume (~30% of High), floor faintly visible through
    // - High beam (uTorchIntensity = 1.0): rich 3D shadowed mud cores + blinding Mie grey-white crests vec3(0.72, 0.74, 0.71)
    vec3 coreMudColor   = vec3(0.13, 0.11, 0.088);
    vec3 turbidLowColor = vec3(0.48, 0.41, 0.32);
    vec3 glareHighColor = vec3(0.76, 0.78, 0.74);

    float highGlareMix = smoothstep(0.46, 0.86, totalLight * (0.84 + 0.32 * f));
    vec3 litScatterColor = mix(turbidLowColor, glareHighColor, highGlareMix);
    vec3 shadedAlbedo = mix(coreMudColor, litScatterColor, clamp(volumetricShade, 0.0, 1.0));

    float beamGate = smoothstep(0.004, 0.028, totalLight);
    float scatterGain = pow(clamp(totalLight, 0.0, 1.50), 0.72) * 1.46;
    vec3 siltRgb = shadedAlbedo * scatterGain * beamGate * fogFactor;

    // Opacity: strictly faint when unlit (so billows outside beam never paint black ink over rock!),
    // translucent-yet-visible murky volume on Low beam (~0.56), thick blinding curtain on High beam (~0.90)
    float highOpacity = mix(0.04, 0.90, smoothstep(0.03, 0.68, totalLight));
    float lowOpacity = smoothstep(0.025, 0.24, totalLight) * 0.58;
    float litOpacityBoost = max(highOpacity, lowOpacity);
    float finalAlpha = clamp(cloudDensity * litOpacityBoost * softFade * nearCamFade * fogFactor, 0.0, 0.92);
    if (finalAlpha <= 0.003) discard;

    // Normal premultiplied-alpha blending (One, OneMinusSrcAlpha) — NOT additive
    gl_FragColor = vec4(siltRgb * finalAlpha, finalAlpha);
  }
`;

export interface KickStrokeEvents {
  leftPanicStroke: boolean;
  rightPanicStroke: boolean;
  frogPowerStroke: boolean;
}

export class SiltSystem {
  public readonly mesh: THREE.InstancedMesh;
  public activeCount = 0;

  private readonly uniforms: {
    uTime: { value: number };
    uTorchPos: { value: THREE.Vector3 };
    uTorchDir: { value: THREE.Vector3 };
    uTorchCosAngle: { value: number };
    uTorchIntensity: { value: number };
    uFogDensity: { value: number };
    uDepthTex: { value: THREE.Texture | null };
    uHasDepthTex: { value: number };
    uResolution: { value: THREE.Vector2 };
    uCameraNear: { value: number };
    uCameraFar: { value: number };
  };

  // Pooled simulation arrays (zero per-frame heap allocations)
  private readonly active = new Uint8Array(MAX_SILT_INSTANCES);
  private readonly age = new Float32Array(MAX_SILT_INSTANCES);
  private readonly lifetime = new Float32Array(MAX_SILT_INSTANCES);
  private readonly pos = new Float32Array(MAX_SILT_INSTANCES * 3);
  private readonly vel = new Float32Array(MAX_SILT_INSTANCES * 3);
  private readonly seedX = new Float32Array(MAX_SILT_INSTANCES);
  private readonly seedY = new Float32Array(MAX_SILT_INSTANCES);
  private readonly densityWeight = new Float32Array(MAX_SILT_INSTANCES);
  private readonly rotAngle = new Float32Array(MAX_SILT_INSTANCES);
  private readonly rotSpeed = new Float32Array(MAX_SILT_INSTANCES);
  private readonly scaleMult = new Float32Array(MAX_SILT_INSTANCES);
  private readonly curSize = new Float32Array(MAX_SILT_INSTANCES);
  private readonly curLifeAlpha = new Float32Array(MAX_SILT_INSTANCES);

  // Per-instance GPU attributes (written in back-to-front sorted order)
  private readonly instAgeArr = new Float32Array(MAX_SILT_INSTANCES);
  private readonly instSeedArr = new Float32Array(MAX_SILT_INSTANCES * 3);
  private readonly instParamsArr = new Float32Array(MAX_SILT_INSTANCES * 4);
  private readonly instAgeAttr: THREE.InstancedBufferAttribute;
  private readonly instSeedAttr: THREE.InstancedBufferAttribute;
  private readonly instParamsAttr: THREE.InstancedBufferAttribute;

  // Back-to-front sorting buffers (zero GC)
  private readonly sortIndices = new Int16Array(MAX_SILT_INSTANCES);
  private readonly sortDistSq = new Float32Array(MAX_SILT_INSTANCES);

  // Scratch vectors & matrices (zero per-frame heap allocations)
  private readonly downDir = new THREE.Vector3(0, -1, 0);
  private readonly dummyMatrix = new THREE.Matrix4();
  private readonly dummyPos = new THREE.Vector3();
  private readonly dummyQuat = new THREE.Quaternion();
  private readonly dummyScale = new THREE.Vector3(1, 1, 1);
  private readonly camPosScratch = new THREE.Vector3();
  private readonly spawnScratch = new THREE.Vector3();
  private readonly forwardScratch = new THREE.Vector3();

  private elapsed = 0;
  private rngState = 918273645;

  constructor(scene: THREE.Scene) {
    const geo = new THREE.PlaneGeometry(1, 1);
    this.instAgeAttr = new THREE.InstancedBufferAttribute(this.instAgeArr, 1);
    this.instSeedAttr = new THREE.InstancedBufferAttribute(this.instSeedArr, 3);
    this.instParamsAttr = new THREE.InstancedBufferAttribute(this.instParamsArr, 4);
    this.instAgeAttr.setUsage(THREE.DynamicDrawUsage);
    this.instSeedAttr.setUsage(THREE.DynamicDrawUsage);
    this.instParamsAttr.setUsage(THREE.DynamicDrawUsage);

    geo.setAttribute('aSiltAge', this.instAgeAttr);
    geo.setAttribute('aSiltSeed', this.instSeedAttr);
    geo.setAttribute('aSiltParams', this.instParamsAttr);

    this.uniforms = {
      uTime: { value: 0 },
      uTorchPos: { value: new THREE.Vector3() },
      uTorchDir: { value: new THREE.Vector3(0, 0, -1) },
      uTorchCosAngle: { value: Math.cos(0.42) },
      uTorchIntensity: { value: 1.0 },
      uFogDensity: { value: FOG_DENSITY },
      uDepthTex: { value: null },
      uHasDepthTex: { value: 0.0 },
      uResolution: { value: new THREE.Vector2(1280, 720) },
      uCameraNear: { value: 0.08 },
      uCameraFar: { value: 180.0 },
    };

    const mat = new THREE.ShaderMaterial({
      vertexShader: SILT_VERT,
      fragmentShader: SILT_FRAG,
      uniforms: this.uniforms,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      // Normal premultiplied-alpha blending (NOT additive)
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      side: THREE.DoubleSide,
    });

    this.mesh = new THREE.InstancedMesh(geo, mat, MAX_SILT_INSTANCES);
    this.mesh.name = 'SiltCloudSystem';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 5;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.count = 0;

    scene.add(this.mesh);
  }

  private rand(): number {
    this.rngState = (Math.imul(this.rngState, 1664525) + 1013904223) >>> 0;
    return this.rngState / 4294967295;
  }

  public setFogDensity(density: number): void {
    this.uniforms.uFogDensity.value = density;
  }

  public setSceneDepthTexture(
    depthTex: THREE.DepthTexture | null,
    widthPx: number,
    heightPx: number,
    cameraNear: number,
    cameraFar: number
  ): void {
    this.uniforms.uDepthTex.value = depthTex;
    this.uniforms.uHasDepthTex.value = depthTex ? 1.0 : 0.0;
    this.uniforms.uResolution.value.set(Math.max(1, widthPx), Math.max(1, heightPx));
    this.uniforms.uCameraNear.value = cameraNear;
    this.uniforms.uCameraFar.value = cameraFar;
  }

  public setTorchState(
    torchPos: THREE.Vector3,
    torchDir: THREE.Vector3,
    cosAngle: number,
    intensity: number
  ): void {
    this.uniforms.uTorchPos.value.copy(torchPos);
    this.uniforms.uTorchDir.value.copy(torchDir).normalize();
    this.uniforms.uTorchCosAngle.value = cosAngle;
    this.uniforms.uTorchIntensity.value = intensity;
  }

  /**
   * Raycast 2.0m downward from animated fin tips on kick strokes;
   * panic flutter-kicks violently disturb silt floors, frog-kicks disturb rarely/minimally.
   */
  public processFinKicks(
    rig: DiverRig,
    collider: CaveCollider,
    events: KickStrokeEvents,
    diverForward: THREE.Vector3
  ): void {
    if (events.leftPanicStroke) {
      this.castFinTip(rig.leftFinTipWorld, collider, true, diverForward);
    }
    if (events.rightPanicStroke) {
      this.castFinTip(rig.rightFinTipWorld, collider, true, diverForward);
    }
    if (events.frogPowerStroke) {
      // Controlled frog-kick keeps thrust horizontal: rarely/minimally kicks silt, and only very close to floor
      if (this.rand() < 0.35) {
        const useLeft = this.rand() < 0.5;
        this.castFinTip(
          useLeft ? rig.leftFinTipWorld : rig.rightFinTipWorld,
          collider,
          false,
          diverForward
        );
      }
    }
  }

  private castFinTip(
    finWorldPos: THREE.Vector3,
    collider: CaveCollider,
    isPanic: boolean,
    diverForward: THREE.Vector3
  ): void {
    // Lift ray origin slightly above the fin tip so fins physically grazing/dipping into soft mud
    // still register the silt surface hit instead of passing below the upward-facing floor mesh.
    const lift = 0.55;
    this.spawnScratch.set(finWorldPos.x, finWorldPos.y + lift, finWorldPos.z);
    const maxDist = (isPanic ? FIN_RAYCAST_DIST_M : 1.05) + lift;
    const hit = collider.raycast(this.spawnScratch, this.downDir, maxDist);
    if (!hit.hit || !hit.isSiltFloor) return;

    const clearance = Math.max(0, hit.distance - lift);
    const proximity = Math.max(0.25, 1.0 - clearance / FIN_RAYCAST_DIST_M);
    if (isPanic) {
      // Violent billowing plumes that roll off the floor, curl around the diver and billow into the torch beam
      const count = 6 + Math.floor(proximity * 4);
      this.spawnBillowsAt(hit.point, count, 0.95 + proximity * 0.45, diverForward, true);
    } else {
      // Minimal subtle wisp on accidental close frog-kick
      this.spawnBillowsAt(hit.point, 1, 0.34 * proximity, diverForward, false);
    }
  }

  /**
   * Small silt puff when tank/body scrapes a silt floor surface.
   */
  public spawnScrapePuff(point: THREE.Vector3, intensity: number, diverForward: THREE.Vector3): void {
    const count = Math.max(1, Math.min(3, Math.round(1 + intensity * 2)));
    this.spawnBillowsAt(point, count, 0.45 + intensity * 0.35, diverForward, false);
  }

  /**
   * Debug/test helper: spawns a realistic expanding silt cloud cluster around/ahead of the diver.
   */
  public spawnAtDiver(
    diverPos: THREE.Vector3,
    torchDir: THREE.Vector3,
    count = 24
  ): void {
    const clamped = Math.max(1, Math.min(120, Math.round(count)));
    this.forwardScratch.copy(torchDir).normalize();
    for (let i = 0; i < clamped; i++) {
      // Distribute organically around the floor/mid-column and forward into the torch beam
      const fwdDist = 0.2 + this.rand() * 3.6;
      const sideSpread = (this.rand() - 0.5) * 3.2;
      const vertOff = -1.1 + this.rand() * 2.1;

      const rightX = -this.forwardScratch.z;
      const rightZ = this.forwardScratch.x;
      this.spawnScratch.set(
        diverPos.x + this.forwardScratch.x * fwdDist + rightX * sideSpread,
        diverPos.y + this.forwardScratch.y * fwdDist + vertOff,
        diverPos.z + this.forwardScratch.z * fwdDist + rightZ * sideSpread
      );

      const slot = this.allocateSlot();
      const s3 = slot * 3;
      this.active[slot] = 1;
      // Pre-age slightly (1.2..4.8s) so debug-spawned clouds immediately read as lush expanding billows
      this.age[slot] = 1.2 + this.rand() * 3.6;
      this.lifetime[slot] = 120.0 + this.rand() * 60.0;
      this.pos[s3] = this.spawnScratch.x;
      this.pos[s3 + 1] = this.spawnScratch.y;
      this.pos[s3 + 2] = this.spawnScratch.z;

      this.vel[s3] = (this.rand() - 0.5) * 0.24;
      this.vel[s3 + 1] = 0.08 + this.rand() * 0.22;
      this.vel[s3 + 2] = (this.rand() - 0.5) * 0.24;

      this.seedX[slot] = this.rand();
      this.seedY[slot] = this.rand();
      this.densityWeight[slot] = 0.72 + this.rand() * 0.45;
      this.rotAngle[slot] = this.rand() * Math.PI * 2;
      this.rotSpeed[slot] = (this.rand() - 0.5) * 0.14;
      this.scaleMult[slot] = 0.78 + this.rand() * 0.36;
    }
  }

  public clearAll(): void {
    this.active.fill(0);
    this.activeCount = 0;
    this.mesh.count = 0;
  }

  /**
   * Spawns billowing silt plumes from external sources such as panicking AI teammates.
   */
  public spawnWorldBillows(
    origin: THREE.Vector3,
    direction: THREE.Vector3,
    count: number,
    intensity = 1.15,
    preAgeSec = 0,
    spreadRadius = 2.4
  ): void {
    const clamped = Math.max(1, Math.min(80, Math.round(count)));
    this.forwardScratch.copy(direction);
    if (this.forwardScratch.lengthSq() < 1e-5) {
      this.forwardScratch.set(0, 0, -1);
    } else {
      this.forwardScratch.normalize();
    }

    for (let k = 0; k < clamped; k++) {
      const slot = this.allocateSlot();
      const s3 = slot * 3;
      const angle = this.rand() * Math.PI * 2;
      const radius = 0.25 + this.rand() * spreadRadius;
      const vert = (this.rand() - 0.35) * 2.2;
      const fwd = (this.rand() - 0.2) * spreadRadius * 0.9;

      this.active[slot] = 1;
      this.age[slot] = preAgeSec > 0 ? preAgeSec * (0.55 + this.rand() * 0.7) : 0.0;
      this.lifetime[slot] = 135.0 + this.rand() * 55.0;

      this.pos[s3] = origin.x + Math.cos(angle) * radius + this.forwardScratch.x * fwd;
      this.pos[s3 + 1] = origin.y + vert;
      this.pos[s3 + 2] = origin.z + Math.sin(angle) * radius + this.forwardScratch.z * fwd;

      this.vel[s3] = (Math.cos(angle) * 0.28 + this.forwardScratch.x * 0.22) * intensity;
      this.vel[s3 + 1] = (0.14 + this.rand() * 0.24) * intensity;
      this.vel[s3 + 2] = (Math.sin(angle) * 0.28 + this.forwardScratch.z * 0.22) * intensity;

      this.seedX[slot] = this.rand();
      this.seedY[slot] = this.rand();
      this.densityWeight[slot] = (0.78 + this.rand() * 0.45) * Math.min(1.25, intensity);
      this.rotAngle[slot] = this.rand() * Math.PI * 2;
      this.rotSpeed[slot] = (this.rand() - 0.5) * 0.18;
      this.scaleMult[slot] = 0.85 + this.rand() * 0.42;
    }
  }

  private spawnBillowsAt(
    origin: THREE.Vector3,
    count: number,
    intensity: number,
    diverForward: THREE.Vector3,
    isViolent: boolean
  ): void {
    for (let k = 0; k < count; k++) {
      const slot = this.allocateSlot();
      const s3 = slot * 3;

      // Split violent panic kicks into:
      // - ~38% rising directly off the fin strike to engulf the diver's kicking fins/legs
      // - ~62% rolling forward & upward clearly above sloped mud banks into the mid-beam for layered 3D silt walls
      const engulfLegs = isViolent && this.rand() < 0.38;
      const angle = this.rand() * Math.PI * 2;
      const radius = engulfLegs
        ? 0.14 + this.rand() * 0.78
        : 0.20 + this.rand() * (isViolent ? 1.45 : 0.45);
      const fwdBias = isViolent
        ? engulfLegs
          ? 0.05 + this.rand() * 1.35
          : 1.45 + this.rand() * 2.85
        : (this.rand() - 0.5) * 0.4;

      this.active[slot] = 1;
      this.age[slot] = 0.0;
      this.lifetime[slot] = 120.0 + this.rand() * 60.0; // Lingers 120-180s per SPEC

      // Lift forward billows cleanly above sloped floor banks while keeping heavy sediment
      // suspended right in the floor-to-torch-beam & diver-legs height band (never rocketing into ceiling)
      const slopeLift = Math.max(0, fwdBias) * 0.08;
      this.pos[s3] = origin.x + Math.cos(angle) * radius + diverForward.x * fwdBias;
      this.pos[s3 + 1] =
        origin.y +
        slopeLift +
        (engulfLegs ? 0.20 + this.rand() * 0.44 : 0.24 + this.rand() * (isViolent ? 0.56 : 0.18));
      this.pos[s3 + 2] = origin.z + Math.sin(angle) * radius + diverForward.z * fwdBias;

      // Dense heavy mud boil: rises ~0.35-0.85m into the legs & beam then suspends in eerie murk
      const horizSpeed = (isViolent ? (engulfLegs ? 0.20 : 0.30) : 0.14) * intensity;
      const fwdRoll = isViolent
        ? (engulfLegs ? 0.14 + this.rand() * 0.24 : 0.36 + this.rand() * 0.48) * intensity
        : 0.0;
      this.vel[s3] = Math.cos(angle) * horizSpeed + diverForward.x * fwdRoll;
      this.vel[s3 + 1] =
        (isViolent
          ? engulfLegs
            ? 0.26 + this.rand() * 0.30
            : 0.20 + this.rand() * 0.32
          : 0.12 + this.rand() * 0.14) * intensity;
      this.vel[s3 + 2] = Math.sin(angle) * horizSpeed + diverForward.z * fwdRoll;

      this.seedX[slot] = this.rand();
      this.seedY[slot] = this.rand();

      // Varied per-instance density tiers (heavy shadowed mud cores, medium billows, lacy outer wisps)
      const tier = this.rand();
      let baseDensity: number;
      let baseScale: number;
      if (isViolent) {
        if (tier < 0.40) {
          // Dense shadowed core plume
          baseDensity = 1.05 + this.rand() * 0.42;
          baseScale = 0.78 + this.rand() * 0.40;
        } else if (tier < 0.78) {
          // Medium turbulent billow
          baseDensity = 0.62 + this.rand() * 0.38;
          baseScale = 0.66 + this.rand() * 0.44;
        } else {
          // Thin curling wisp / trailing tendril
          baseDensity = 0.30 + this.rand() * 0.26;
          baseScale = 0.88 + this.rand() * 0.48;
        }
      } else {
        baseDensity = 0.34 + this.rand() * 0.28;
        baseScale = 0.46 + this.rand() * 0.28;
      }

      this.densityWeight[slot] = baseDensity * Math.min(1.2, intensity);
      this.rotAngle[slot] = this.rand() * Math.PI * 2;
      this.rotSpeed[slot] = (this.rand() - 0.5) * (isViolent ? 0.26 : 0.10);
      this.scaleMult[slot] = baseScale;
    }
  }

  private allocateSlot(): number {
    // Prefer an inactive slot; otherwise recycle the oldest active billow
    let oldestIdx = 0;
    let oldestAge = -1;
    for (let i = 0; i < MAX_SILT_INSTANCES; i++) {
      if (this.active[i] === 0) {
        return i;
      }
      const a = this.age[i]!;
      if (a > oldestAge) {
        oldestAge = a;
        oldestIdx = i;
      }
    }
    return oldestIdx;
  }

  public update(dt: number, camera: THREE.Camera): void {
    this.elapsed += dt;
    this.uniforms.uTime.value = this.elapsed;

    camera.getWorldPosition(this.camPosScratch);
    const camX = this.camPosScratch.x;
    const camY = this.camPosScratch.y;
    const camZ = this.camPosScratch.z;

    // Exponential fluid drag slows turbulent kick jets into eerie near-motionless suspension
    const drag = Math.exp(-1.22 * dt);
    let count = 0;

    for (let i = 0; i < MAX_SILT_INSTANCES; i++) {
      if (this.active[i] === 0) continue;

      const nextAge = this.age[i]! + dt;
      const life = this.lifetime[i]!;
      if (nextAge >= life) {
        this.active[i] = 0;
        continue;
      }
      this.age[i] = nextAge;

      const i3 = i * 3;
      const vx = this.vel[i3]! * drag;
      const vy = this.vel[i3 + 1]! * drag;
      const vz = this.vel[i3 + 2]! * drag;
      this.vel[i3] = vx;
      this.vel[i3 + 1] = vy;
      this.vel[i3 + 2] = vz;

      // Subtle turbulent stagnant-water eddy drift once suspended
      const sx = this.seedX[i]!;
      const sy = this.seedY[i]!;
      const eddyX = Math.sin(this.elapsed * 0.24 + sx * 6.28318) * 0.035;
      const eddyY = Math.cos(this.elapsed * 0.18 + sy * 6.28318) * 0.015;
      const eddyZ = Math.cos(this.elapsed * 0.21 + (sx + sy) * 6.28318) * 0.035;

      const px = this.pos[i3]! + (vx + eddyX) * dt;
      const py = this.pos[i3 + 1]! + (vy + eddyY) * dt;
      const pz = this.pos[i3 + 2]! + (vz + eddyZ) * dt;
      this.pos[i3] = px;
      this.pos[i3 + 1] = py;
      this.pos[i3 + 2] = pz;

      this.rotAngle[i] = this.rotAngle[i]! + this.rotSpeed[i]! * dt;

      // Expand 0.6m -> 5.5m over 6.0s (smooth ease-out), then slow subtle diffusion over remaining 120-180s
      const tExpand = Math.min(1.0, nextAge / EXPAND_DURATION_SEC);
      const easeExpand = 1.0 - Math.pow(1.0 - tExpand, 2.2);
      const lateDiffusion = Math.max(0.0, (nextAge - EXPAND_DURATION_SEC) / life) * 0.55;
      this.curSize[i] =
        (MIN_BILLOW_SIZE_M + (MAX_BILLOW_SIZE_M - MIN_BILLOW_SIZE_M) * easeExpand + lateDiffusion) *
        this.scaleMult[i]!;

      // Smooth bloom-in (0..0.45s), thick suspended plateau, gentle settling fade in final 28s
      const fadeIn = Math.min(1.0, nextAge / 0.45);
      const rem = life - nextAge;
      const fadeOut = rem < 28.0 ? Math.max(0.0, rem / 28.0) : 1.0;
      this.curLifeAlpha[i] = fadeIn * fadeIn * fadeOut;

      const dx = px - camX;
      const dy = py - camY;
      const dz = pz - camZ;
      this.sortIndices[count] = i;
      this.sortDistSq[count] = dx * dx + dy * dy + dz * dz;
      count++;
    }

    this.activeCount = count;
    this.mesh.count = count;
    if (count === 0) return;

    // Back-to-front insertion sort for accurate premultiplied-alpha compositing (zero allocations)
    for (let k = 1; k < count; k++) {
      const idxKey = this.sortIndices[k]!;
      const distKey = this.sortDistSq[k]!;
      let j = k - 1;
      while (j >= 0 && this.sortDistSq[j]! < distKey) {
        this.sortIndices[j + 1] = this.sortIndices[j]!;
        this.sortDistSq[j + 1] = this.sortDistSq[j]!;
        j--;
      }
      this.sortIndices[j + 1] = idxKey;
      this.sortDistSq[j + 1] = distKey;
    }

    // Write sorted matrices and per-instance attributes
    for (let k = 0; k < count; k++) {
      const slot = this.sortIndices[k]!;
      const s3 = slot * 3;
      const k3 = k * 3;
      const k4 = k * 4;

      this.dummyPos.set(this.pos[s3]!, this.pos[s3 + 1]!, this.pos[s3 + 2]!);
      this.dummyMatrix.compose(this.dummyPos, this.dummyQuat, this.dummyScale);
      this.mesh.setMatrixAt(k, this.dummyMatrix);

      const sz = this.curSize[slot]!;
      this.instAgeArr[k] = this.age[slot]!;
      this.instSeedArr[k3] = this.seedX[slot]!;
      this.instSeedArr[k3 + 1] = this.seedY[slot]!;
      this.instSeedArr[k3 + 2] = this.densityWeight[slot]!;

      this.instParamsArr[k4] = this.rotAngle[slot]!;
      this.instParamsArr[k4 + 1] = sz;
      this.instParamsArr[k4 + 2] = this.curLifeAlpha[slot]!;
      // Proportional soft-particle intersection range so small nascent puffs don't vanish near floor
      this.instParamsArr[k4 + 3] = Math.max(0.28, Math.min(1.45, sz * 0.34));
    }

    this.mesh.instanceMatrix.needsUpdate = true;
    this.instAgeAttr.needsUpdate = true;
    this.instSeedAttr.needsUpdate = true;
    this.instParamsAttr.needsUpdate = true;
  }
}
