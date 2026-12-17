import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { TorchMode } from '../types';
import type { DiverRig } from '../character/DiverRig';

const FOG_DENSITY = 0.026;
const SNOW_COUNT = 3400;
const BEAM_LENGTH = 36.0;
const BEAM_ANGLE = 0.58;

const TORCH_CONE_VERT = /* glsl */ `
  attribute float aShellWeight;

  varying vec3 vLocalPos;
  varying vec3 vNormalView;
  varying vec3 vViewPos;
  varying float vShellWeight;

  void main() {
    vLocalPos = position;
    vShellWeight = aShellWeight;
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    vViewPos = mvPosition.xyz;
    vNormalView = normalize(normalMatrix * normal);
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const TORCH_CONE_FRAG = /* glsl */ `
  uniform float uIntensity;
  uniform float uBeamLength;
  uniform float uFogDensity;
  uniform float uTime;
  uniform vec3 uColorNear;
  uniform vec3 uColorFar;

  varying vec3 vLocalPos;
  varying vec3 vNormalView;
  varying vec3 vViewPos;
  varying float vShellWeight;

  void main() {
    if (uIntensity <= 0.0001) discard;

    // Per-fragment axial distance along beam (-Z in local torch space)
    float axialDist = max(0.0, -vLocalPos.z);

    // Fresnel edge-softening using abs(dot(normal, viewDir)) for DoubleSide translucent blade
    vec3 N = normalize(vNormalView);
    vec3 V = normalize(-vViewPos);
    float ndotv = abs(dot(N, V));
    float fresnel = pow(smoothstep(0.0, 0.26, ndotv), 1.12);

    // Smooth launch from lens, quadratic axial falloff, and far fade into black over ~16-26m
    float nearRamp = smoothstep(0.0, 0.16, axialDist);
    float farFade = smoothstep(uBeamLength, uBeamLength * 0.34, axialDist);
    float quadFalloff = 1.0 / (1.0 + 0.0022 * axialDist * axialDist);

    // Fade softly if camera gets very close to cone surface
    float camDist = length(vViewPos);
    float nearCamFade = smoothstep(0.20, 0.85, camDist);

    // Match scene FogExp2(0x000000, 0.042)
    float fogArg = uFogDensity * camDist;
    float fogFactor = exp(-(fogArg * fogArg));

    // Gentle turbidity shimmer along beam length
    float shimmer = 0.92 + 0.08 * sin(axialDist * 0.62 - uTime * 1.15 + vLocalPos.x * 2.2);

    float alpha = fresnel * nearRamp * farFade * quadFalloff * nearCamFade * fogFactor * vShellWeight * shimmer * uIntensity;
    if (alpha < 0.001) discard;

    float depthMix = clamp(axialDist / uBeamLength, 0.0, 1.0);
    vec3 col = mix(uColorNear, uColorFar, pow(depthMix, 0.72));
    // AdditiveBlending uses SRC_ALPHA, ONE (do not premultiply col by alpha)
    gl_FragColor = vec4(col, alpha);
  }
`;

const MARINE_SNOW_VERT = /* glsl */ `
  attribute vec3 aOffset;
  attribute vec3 aSeed;

  uniform vec3 uCameraPos;
  uniform vec3 uBoxCenter;
  uniform float uBoxScale;
  uniform float uTime;
  uniform vec3 uTorchPos;
  uniform vec3 uTorchDir;
  uniform float uTorchCosOuter;
  uniform float uTorchCosInner;
  uniform float uTorchIntensity;
  uniform float uTorchRange;
  uniform float uFogDensity;

  varying float vAlpha;
  varying float vWarmth;
  varying vec2 vUv;

  void main() {
    vUv = uv;

    // Visible sinking drift + lazy underwater eddy wrapped in a toroidal box (16m default, tighter in murk)
    vec3 drift = vec3(
      sin(uTime * 0.28 + aSeed.x * 6.2831853) * 0.45,
      -uTime * (0.14 + aSeed.y * 0.14),
      cos(uTime * 0.23 + aSeed.z * 6.2831853) * 0.45
    );

    vec3 boxSize = vec3(16.0) * uBoxScale;
    vec3 halfBox = boxSize * 0.5;
    vec3 rel = mod(aOffset * uBoxScale + drift - (uBoxCenter - halfBox), boxSize) - halfBox;
    vec3 worldCenter = uBoxCenter + rel;

    // Shade EXCLUSIVELY inside the active torch / backup spotlight cone
    vec3 toParticle = worldCenter - uTorchPos;
    float distToLight = length(toParticle);
    vec3 dirToParticle = toParticle / max(distToLight, 0.0001);
    float cosAng = dot(dirToParticle, normalize(uTorchDir));
    float coneMask = smoothstep(uTorchCosOuter, uTorchCosInner, cosAng) * smoothstep(0.12, 0.45, distToLight);

    float lightAtten = 1.0 / (1.0 + 0.0055 * distToLight * distToLight);
    float rangeFade = smoothstep(uTorchRange, uTorchRange * 0.25, distToLight);

    // Distance to camera, FogExp2 attenuation, and toroidal box boundary fade
    float camDist = length(worldCenter - uCameraPos);
    float fogArg = uFogDensity * camDist;
    float fogFactor = exp(-(fogArg * fogArg));
    float nearFade = smoothstep(0.22 * uBoxScale + 0.13, 0.85 * uBoxScale + 0.25, camDist);
    vec3 edgeDist = halfBox - abs(rel);
    float boxEdgeFade = smoothstep(0.0, 1.0 * uBoxScale, min(edgeDist.x, min(edgeDist.y, edgeDist.z)));

    // Subtle organic particulate sparkle/glint as motes tumble through the beam
    float twinkle = pow(0.5 + 0.5 * sin(uTime * (2.2 + aSeed.x * 3.8) + aSeed.y * 6.2831853 + aSeed.z * 3.1), 4.0);
    float glint = 0.68 + 0.68 * twinkle;

    vAlpha = coneMask * lightAtten * rangeFade * fogFactor * nearFade * boxEdgeFade * glint * uTorchIntensity;
    vWarmth = clamp(1.0 - distToLight / 14.0, 0.0, 1.0);

    // Camera-facing billboard quad in view space (natural perspective size attenuation)
    vec4 mvCenter = viewMatrix * vec4(worldCenter, 1.0);
    float size = mix(0.036, 0.092, pow(aSeed.z, 1.35)) * (0.92 + 0.25 * twinkle);
    float activeScale = vAlpha > 0.005 ? size : 0.0;
    mvCenter.xy += position.xy * activeScale;

    gl_Position = projectionMatrix * mvCenter;
  }
`;

const MARINE_SNOW_FRAG = /* glsl */ `
  uniform vec3 uSnowNearColor;
  uniform vec3 uSnowFarColor;
  varying float vAlpha;
  varying float vWarmth;
  varying vec2 vUv;

  void main() {
    if (vAlpha <= 0.005) discard;
    vec2 centered = vUv * 2.0 - 1.0;
    float r2 = dot(centered, centered);
    if (r2 > 1.0) discard;
    // Crisp bright center + soft round bokeh halo
    float core = exp(-r2 * 5.8);
    float halo = exp(-r2 * 1.85) * 0.42;
    float sprite = core + halo;
    float a = min(1.0, sprite * vAlpha);
    vec3 col = mix(uSnowFarColor, uSnowNearColor, vWarmth);
    gl_FragColor = vec4(col, a);
  }
`;

function createVolumetricConeGeometry(beamLength = BEAM_LENGTH): THREE.BufferGeometry {
  const buildShell = (
    apexRadius: number,
    halfAngle: number,
    length: number,
    shellWeight: number
  ): THREE.BufferGeometry => {
    const farRadius = Math.tan(halfAngle) * length;
    const g = new THREE.CylinderGeometry(apexRadius, farRadius, length, 32, 20, true);
    // Align apex (y = +len/2) at z = 0 and far mouth (y = -len/2) at z = -length
    g.translate(0, -length * 0.5, 0);
    g.rotateX(Math.PI / 2);
    const nonIdx = g.index ? g.toNonIndexed() : g;
    if (nonIdx !== g) g.dispose();
    const count = nonIdx.getAttribute('position').count;
    const weights = new Float32Array(count);
    weights.fill(shellWeight);
    nonIdx.setAttribute('aShellWeight', new THREE.BufferAttribute(weights, 1));
    return nonIdx;
  };

  // Nested 3-layer volumetric blade (filament core + main shaft + soft outer halo) in 1 draw call
  const filament = buildShell(0.028, 0.058, beamLength * 0.88, 1.15);
  const innerCore = buildShell(0.038, 0.115, beamLength * 0.95, 0.95);
  const outerHalo = buildShell(0.048, 0.225, beamLength, 0.65);
  const merged = mergeGeometries([filament, innerCore, outerHalo], false);
  filament.dispose();
  innerCore.dispose();
  outerHalo.dispose();
  if (!merged) {
    throw new Error('Failed to build merged volumetric torch cone geometry');
  }
  return merged;
}

export interface TorchBeamConeHandle {
  mesh: THREE.Mesh;
  uniforms: {
    uIntensity: { value: number };
    uBeamLength: { value: number };
    uFogDensity: { value: number };
    uTime: { value: number };
    uColorNear: { value: THREE.Color };
    uColorFar: { value: THREE.Color };
  };
}

/**
 * Reuses the exact AbyssSceneRig volumetric torch-blade shader for AI buddy torches (Legend / Support).
 */
export function createTorchBeamCone(
  beamLength = 30.0,
  nearHex = 0xfff2d2,
  farHex = 0x5d949c
): TorchBeamConeHandle {
  const geo = createVolumetricConeGeometry(beamLength);
  const uniforms = {
    uIntensity: { value: 0.24 },
    uBeamLength: { value: beamLength },
    uFogDensity: { value: FOG_DENSITY },
    uTime: { value: 0 },
    uColorNear: { value: new THREE.Color(nearHex) },
    uColorFar: { value: new THREE.Color(farHex) },
  };
  const mat = new THREE.ShaderMaterial({
    vertexShader: TORCH_CONE_VERT,
    fragmentShader: TORCH_CONE_FRAG,
    uniforms,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 2;
  return { mesh, uniforms };
}

export class AbyssSceneRig {
  public readonly rimLight: THREE.PointLight;
  public readonly scatterLight: THREE.PointLight;
  public readonly torchLight: THREE.SpotLight;
  public readonly backupLight: THREE.SpotLight;
  public readonly torchConeMesh: THREE.Mesh;
  public readonly marineSnowMesh: THREE.InstancedMesh;

  private readonly rig: DiverRig;
  private readonly torchConeUniforms: {
    uIntensity: { value: number };
    uBeamLength: { value: number };
    uFogDensity: { value: number };
    uTime: { value: number };
    uColorNear: { value: THREE.Color };
    uColorFar: { value: THREE.Color };
  };
  private readonly snowUniforms: {
    uCameraPos: { value: THREE.Vector3 };
    uBoxCenter: { value: THREE.Vector3 };
    uBoxScale: { value: number };
    uTime: { value: number };
    uTorchPos: { value: THREE.Vector3 };
    uTorchDir: { value: THREE.Vector3 };
    uTorchCosOuter: { value: number };
    uTorchCosInner: { value: number };
    uTorchIntensity: { value: number };
    uTorchRange: { value: number };
    uFogDensity: { value: number };
    uSnowNearColor: { value: THREE.Color };
    uSnowFarColor: { value: THREE.Color };
  };

  public torchMode: TorchMode = 'high';
  private lastPrimaryMode: 'high' | 'low' | 'off' = 'high';
  private isRainMurkPreset = false;

  // Read-only torch cone telemetry exported to SiltSystem (zero allocations)
  public readonly activeTorchPos = new THREE.Vector3();
  public readonly activeTorchDir = new THREE.Vector3(0, 0, -1);
  public activeTorchCosAngle = Math.cos(BEAM_ANGLE);
  public activeSiltTorchIntensity = 1.0;

  // Base intensities stored per torch mode so WristZoom can smoothly dim surroundings
  private baseTorchIntensity = 3400;
  private baseScatterIntensity = 14.0;
  private baseConeIntensity = 0.18;
  private baseSnowIntensity = 1.65;
  private baseTorchSpill = 1.0;
  private baseSiltIntensity = 1.0;
  private baseLensEmissive = 3.5;

  // Optional level-driven primary lantern modulation (1970s flicker / broken lantern after dome bonk)
  private externalTorchMultiplier = 1.0;
  private primaryLanternBroken = false;

  // Reusable scratch objects
  private readonly lightWorldPos = new THREE.Vector3();
  private readonly lightWorldQuat = new THREE.Quaternion();
  private readonly lightWorldDir = new THREE.Vector3();
  private readonly camForward = new THREE.Vector3();
  private readonly baseRimColor = new THREE.Color(0x9ed0de);

  constructor(scene: THREE.Scene, rig: DiverRig) {
    this.rig = rig;

    // Pure matte black abyss background & FogExp2 void clamping (zero ambient light)
    scene.background = new THREE.Color(0x000000);
    scene.fog = new THREE.FogExp2(0x000000, FOG_DENSITY);

    // 1. Personal rim PointLight behind/above shoulders (non-shadow-casting)
    // Keeps diver body, twin tanks, fins & immediate 2-4m cleanly readable
    this.rimLight = new THREE.PointLight(0x9ed0de, 1.15, 4.5, 1.0);
    this.rimLight.castShadow = false;
    rig.rimLightMount.add(this.rimLight);

    // 1b. Broad underwater flood/backscatter PointLight (non-shadow-casting, 0 extra draw calls)
    this.scatterLight = new THREE.PointLight(0x9ec4cc, 14.0, 18.0, 1.35);
    this.scatterLight.castShadow = false;
    this.scatterLight.position.set(0, 0.15, -0.6);
    rig.torchMount.add(this.scatterLight);

    // 2. Primary Hand Torch SpotLight (sole shadow-casting light in the scene)
    this.torchLight = new THREE.SpotLight(0xfff1d6, 3400, 68, BEAM_ANGLE, 0.82, 1.35);
    this.torchLight.castShadow = true;
    this.torchLight.shadow.mapSize.set(1024, 1024);
    this.torchLight.shadow.camera.near = 0.25;
    this.torchLight.shadow.camera.far = 68.0;
    this.torchLight.shadow.bias = -0.0005;
    this.torchLight.shadow.normalBias = 0.04;
    this.torchLight.shadow.focus = 1.0;

    this.torchLight.position.set(0, 0, 0);
    this.torchLight.target.position.set(0, 0, -10);
    rig.torchMount.add(this.torchLight);
    rig.torchMount.add(this.torchLight.target);

    // 3. Dim Backup Mask SpotLight (non-shadow-casting)
    this.backupLight = new THREE.SpotLight(0xffe0b5, 0, 14, 0.52, 0.85, 2.0);
    this.backupLight.castShadow = false;
    this.backupLight.position.set(0, 0, 0);
    this.backupLight.target.position.set(0, 0, -8);
    rig.backupLightMount.add(this.backupLight);
    rig.backupLightMount.add(this.backupLight.target);

    // 4. Volumetric Torch Cone (nested core + soft halo, 1 draw call, DoubleSide AdditiveBlending)
    const coneGeo = createVolumetricConeGeometry();

    this.torchConeUniforms = {
      uIntensity: { value: 0.18 },
      uBeamLength: { value: BEAM_LENGTH },
      uFogDensity: { value: FOG_DENSITY },
      uTime: { value: 0 },
      uColorNear: { value: new THREE.Color(0xfff2d2) },
      uColorFar: { value: new THREE.Color(0x4f848c) },
    };

    const coneMat = new THREE.ShaderMaterial({
      vertexShader: TORCH_CONE_VERT,
      fragmentShader: TORCH_CONE_FRAG,
      uniforms: this.torchConeUniforms,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });

    this.torchConeMesh = new THREE.Mesh(coneGeo, coneMat);
    this.torchConeMesh.name = 'VolumetricTorchCone';
    this.torchConeMesh.frustumCulled = false;
    this.torchConeMesh.renderOrder = 2;
    rig.torchMount.add(this.torchConeMesh);

    // 5. Marine Snow InstancedMesh (3200 particles in 16m toroidal box, visible ONLY in torch cone)
    const quadGeo = new THREE.PlaneGeometry(1, 1);
    const offsets = new Float32Array(SNOW_COUNT * 3);
    const seeds = new Float32Array(SNOW_COUNT * 3);

    let rng = 1337421;
    const nextRand = (): number => {
      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
      return rng / 4294967295;
    };

    for (let i = 0; i < SNOW_COUNT; i++) {
      const i3 = i * 3;
      offsets[i3] = nextRand() * 16.0;
      offsets[i3 + 1] = nextRand() * 16.0;
      offsets[i3 + 2] = nextRand() * 16.0;

      seeds[i3] = nextRand();
      seeds[i3 + 1] = nextRand();
      seeds[i3 + 2] = nextRand();
    }

    quadGeo.setAttribute('aOffset', new THREE.InstancedBufferAttribute(offsets, 3));
    quadGeo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds, 3));

    this.snowUniforms = {
      uCameraPos: { value: new THREE.Vector3() },
      uBoxCenter: { value: new THREE.Vector3() },
      uBoxScale: { value: 1.0 },
      uTime: { value: 0 },
      uTorchPos: { value: new THREE.Vector3() },
      uTorchDir: { value: new THREE.Vector3(0, 0, -1) },
      uTorchCosOuter: { value: Math.cos(BEAM_ANGLE + 0.02) },
      uTorchCosInner: { value: Math.cos(BEAM_ANGLE * 0.45) },
      uTorchIntensity: { value: 1.65 },
      uTorchRange: { value: 44.0 },
      uFogDensity: { value: FOG_DENSITY },
      uSnowNearColor: { value: new THREE.Color(0xfff4dc) },
      uSnowFarColor: { value: new THREE.Color(0x8ec0c6) },
    };

    const snowMat = new THREE.ShaderMaterial({
      vertexShader: MARINE_SNOW_VERT,
      fragmentShader: MARINE_SNOW_FRAG,
      uniforms: this.snowUniforms,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
    });

    this.marineSnowMesh = new THREE.InstancedMesh(quadGeo, snowMat, SNOW_COUNT);
    this.marineSnowMesh.name = 'MarineSnowField';
    this.marineSnowMesh.frustumCulled = false;
    this.marineSnowMesh.renderOrder = 3;

    const identity = new THREE.Matrix4();
    for (let i = 0; i < SNOW_COUNT; i++) {
      this.marineSnowMesh.setMatrixAt(i, identity);
    }
    this.marineSnowMesh.instanceMatrix.needsUpdate = true;
    scene.add(this.marineSnowMesh);

    this.setTorchMode('high');
  }

  /**
   * Level 2 (Jiudan North) Rain-Runoff Murk preset:
   * FogExp2(0x050807, 0.165) for ~6m readable sightline in murky runoff water, background clamped to 0x000000,
   * brownish runoff silt marine snow, zero extra shadow-casting lights.
   */
  public applyRainMurkPreset(scene: THREE.Scene): void {
    this.isRainMurkPreset = true;
    scene.background = new THREE.Color(0x000000);
    scene.fog = new THREE.FogExp2(0x050807, 0.165);

    // Murky amber-brown turbidity cone & suspended brownish rain-runoff silt motes
    this.torchConeUniforms.uFogDensity.value = 0.155;
    this.torchConeUniforms.uColorNear.value.setHex(0xffe4ad);
    this.torchConeUniforms.uColorFar.value.setHex(0x52452a);

    this.snowUniforms.uFogDensity.value = 0.165;
    this.snowUniforms.uBoxScale.value = 0.72;
    this.snowUniforms.uSnowNearColor.value.setHex(0xcfb17b);
    this.snowUniforms.uSnowFarColor.value.setHex(0x5c4a2e);

    // Slightly warmer murky beam scatter on the existing diver SpotLight (no new shadow lights)
    this.torchLight.color.setHex(0xffebd0);
    this.baseRimColor.setHex(0x8ea69a);
    this.setTorchMode(this.torchMode);
  }

  public setFogDensity(density: number): void {
    this.torchConeUniforms.uFogDensity.value = density;
    this.snowUniforms.uFogDensity.value = density;
  }

  public setTorchMode(mode: TorchMode): void {
    this.torchMode = mode;
    if (mode !== 'backup') {
      this.lastPrimaryMode = mode;
    }

    const murkAngle = this.isRainMurkPreset ? 0.68 : BEAM_ANGLE;

    switch (mode) {
      case 'high':
        this.baseTorchIntensity = this.isRainMurkPreset ? 2200 : 3400;
        this.baseScatterIntensity = this.isRainMurkPreset ? 11.0 : 14.0;
        this.baseConeIntensity = this.isRainMurkPreset ? 0.24 : 0.18;
        this.baseSnowIntensity = this.isRainMurkPreset ? 1.55 : 1.95;
        this.baseTorchSpill = 1.0;
        this.baseSiltIntensity = 1.0;
        this.baseLensEmissive = 3.5;
        this.activeTorchCosAngle = Math.cos(murkAngle);

        this.torchLight.intensity = this.baseTorchIntensity;
        this.torchLight.distance = this.isRainMurkPreset ? 28 : 68;
        this.torchLight.decay = 1.35;
        this.torchLight.angle = murkAngle;
        this.torchLight.penumbra = this.isRainMurkPreset ? 0.88 : 0.82;
        this.torchLight.shadow.camera.far = 68.0;
        this.scatterLight.intensity = this.baseScatterIntensity;
        this.backupLight.intensity = 0;
        this.backupLight.visible = false;

        this.torchConeUniforms.uIntensity.value = this.baseConeIntensity;
        this.torchConeMesh.visible = true;

        this.rig.torchLensMaterial.emissiveIntensity = 3.5;
        this.rig.backupLensMaterial.emissiveIntensity = 0.10;

        this.snowUniforms.uTorchCosOuter.value = Math.cos(murkAngle * (this.isRainMurkPreset ? 0.94 : 0.92));
        this.snowUniforms.uTorchCosInner.value = Math.cos(murkAngle * 0.42);
        this.snowUniforms.uTorchIntensity.value = this.baseSnowIntensity;
        this.snowUniforms.uTorchRange.value = this.isRainMurkPreset ? 20.0 : 44.0;
        break;

      case 'low': {
        const lowAngle = murkAngle * 0.84;
        this.baseTorchIntensity = this.isRainMurkPreset ? 680 : 950;
        this.baseScatterIntensity = 5.5;
        this.baseConeIntensity = this.isRainMurkPreset ? 0.08 : 0.055;
        this.baseSnowIntensity = 0.60;
        this.baseTorchSpill = 0.32;
        this.baseSiltIntensity = 0.42;
        this.baseLensEmissive = 1.25;
        this.activeTorchCosAngle = Math.cos(lowAngle);

        this.torchLight.intensity = this.baseTorchIntensity;
        this.torchLight.distance = this.isRainMurkPreset ? 18 : 38;
        this.torchLight.decay = 1.35;
        this.torchLight.angle = lowAngle;
        this.torchLight.penumbra = 0.88;
        this.scatterLight.intensity = this.baseScatterIntensity;
        this.backupLight.intensity = 0;
        this.backupLight.visible = false;

        this.torchConeUniforms.uIntensity.value = this.baseConeIntensity;
        this.torchConeMesh.visible = true;

        this.rig.torchLensMaterial.emissiveIntensity = 1.25;
        this.rig.backupLensMaterial.emissiveIntensity = 0.10;

        this.snowUniforms.uTorchCosOuter.value = Math.cos(lowAngle);
        this.snowUniforms.uTorchCosInner.value = Math.cos(lowAngle * 0.48);
        this.snowUniforms.uTorchIntensity.value = this.baseSnowIntensity;
        this.snowUniforms.uTorchRange.value = this.isRainMurkPreset ? 14.0 : 28.0;
        break;
      }

      case 'off':
        this.baseTorchIntensity = 0;
        this.baseScatterIntensity = 0.6;
        this.baseConeIntensity = 0;
        this.baseSnowIntensity = 0;
        this.baseTorchSpill = 0;
        this.baseSiltIntensity = 0.0;
        this.baseLensEmissive = 0.0;
        this.activeTorchCosAngle = Math.cos(BEAM_ANGLE);

        this.torchLight.intensity = 0;
        this.scatterLight.intensity = this.baseScatterIntensity;
        this.backupLight.intensity = 0;
        this.backupLight.visible = false;

        this.torchConeUniforms.uIntensity.value = 0;
        this.torchConeMesh.visible = false;

        this.rig.torchLensMaterial.emissiveIntensity = 0.0;
        this.rig.backupLensMaterial.emissiveIntensity = 0.06;

        this.snowUniforms.uTorchIntensity.value = 0.0;
        break;

      case 'backup':
        this.baseTorchIntensity = 0;
        this.baseScatterIntensity = 4.0;
        this.baseConeIntensity = 0;
        this.baseSnowIntensity = 0.55;
        this.baseTorchSpill = 0.16;
        this.baseSiltIntensity = 0.34;
        this.baseLensEmissive = 0.0;
        this.activeTorchCosAngle = Math.cos(0.66);

        this.torchLight.intensity = 0;
        this.scatterLight.intensity = this.baseScatterIntensity;
        this.backupLight.intensity = 260;
        this.backupLight.distance = 28;
        this.backupLight.angle = 0.66;
        this.backupLight.penumbra = 0.88;
        this.backupLight.decay = 1.45;
        this.backupLight.visible = true;

        this.torchConeUniforms.uIntensity.value = 0;
        this.torchConeMesh.visible = false;

        this.rig.torchLensMaterial.emissiveIntensity = 0.0;
        this.rig.backupLensMaterial.emissiveIntensity = 2.0;

        this.snowUniforms.uTorchCosOuter.value = Math.cos(0.62);
        this.snowUniforms.uTorchCosInner.value = Math.cos(0.30);
        this.snowUniforms.uTorchIntensity.value = this.baseSnowIntensity;
        this.snowUniforms.uTorchRange.value = 20.0;
        break;
    }
  }

  public setExternalTorchMultiplier(mult: number): void {
    this.externalTorchMultiplier = Math.max(0, mult);
  }

  public setPrimaryLanternBroken(broken: boolean): void {
    this.primaryLanternBroken = broken;
    if (broken && this.torchMode !== 'backup') {
      this.setTorchMode('off');
    }
  }

  public isPrimaryLanternBroken(): boolean {
    return this.primaryLanternBroken;
  }

  public setTorchColor(lightHex: number, coneNearHex: number, coneFarHex: number): void {
    this.torchLight.color.setHex(lightHex);
    this.torchConeUniforms.uColorNear.value.setHex(coneNearHex);
    this.torchConeUniforms.uColorFar.value.setHex(coneFarHex);
  }

  public cycleTorchMode(): void {
    if (this.primaryLanternBroken) {
      if (this.torchMode !== 'backup') {
        this.setTorchMode('off');
      }
      return;
    }
    if (this.torchMode === 'high') {
      this.setTorchMode('low');
    } else if (this.torchMode === 'low') {
      this.setTorchMode('off');
    } else {
      this.setTorchMode('high');
    }
  }

  public toggleBackupLight(): void {
    if (this.torchMode === 'backup') {
      this.setTorchMode(this.primaryLanternBroken ? 'off' : this.lastPrimaryMode);
    } else {
      this.setTorchMode('backup');
    }
  }

  public update(
    elapsedSec: number,
    camera: THREE.Camera,
    ledColor: THREE.Color,
    ledPulse: number,
    wristBlend = 0
  ): void {
    // Subtly tint the personal rim light toward the back-tank PSI LED bar
    // (on critical low-PSI red strobe, cast a stronger crimson warning glint across the twin tanks)
    const isRedAlarm = ledColor.r > 0.65 && ledColor.g < 0.25;
    const tintMix = isRedAlarm ? THREE.MathUtils.lerp(0.36, 0.74, THREE.MathUtils.clamp((ledPulse - 0.5) / 1.5, 0, 1)) : 0.34;
    this.rimLight.color.copy(this.baseRimColor).lerp(ledColor, tintMix);
    this.rimLight.intensity = 1.15 * THREE.MathUtils.clamp(ledPulse, 0.45, 1.15);

    // During WristZoom, dim (not black out) the surrounding torch & snow while boosting wrist console spill
    const surroundDim = THREE.MathUtils.lerp(1.0, 0.44, wristBlend);
    const primaryMult =
      this.torchMode === 'backup'
        ? 1.0
        : this.primaryLanternBroken
          ? 0.0
          : this.externalTorchMultiplier;
    this.torchLight.intensity = this.baseTorchIntensity * surroundDim * primaryMult;
    const scatterMult = this.torchMode === 'off' ? 1.0 : primaryMult;
    this.scatterLight.intensity = this.baseScatterIntensity * surroundDim * scatterMult;
    this.torchConeUniforms.uIntensity.value = this.baseConeIntensity * surroundDim * primaryMult;
    this.torchConeUniforms.uTime.value = elapsedSec;
    this.rig.torchLensMaterial.emissiveIntensity = this.baseLensEmissive * primaryMult;
    this.snowUniforms.uTorchIntensity.value =
      this.baseSnowIntensity * THREE.MathUtils.lerp(1.0, 0.65, wristBlend) * primaryMult;

    // Update analytical diver local spill uniforms (right-arm torch spill + left-forearm wrist phosphor)
    const consoleSpill = THREE.MathUtils.lerp(0.28, 0.88, wristBlend);
    this.rig.setLocalSpillStrengths(this.baseTorchSpill * surroundDim * primaryMult, consoleSpill);

    // Sync marine snow shader uniforms with camera and active light cone
    this.snowUniforms.uTime.value = elapsedSec;
    this.snowUniforms.uCameraPos.value.copy(camera.position);
    camera.getWorldDirection(this.camForward);
    const snowForwardOffset = this.isRainMurkPreset ? 2.4 : 7.2;
    this.snowUniforms.uBoxCenter.value
      .copy(camera.position)
      .addScaledVector(this.camForward, snowForwardOffset);

    const activeMount =
      this.torchMode === 'backup' ? this.rig.backupLightMount : this.rig.torchMount;

    activeMount.getWorldPosition(this.lightWorldPos);
    activeMount.getWorldQuaternion(this.lightWorldQuat);
    this.lightWorldDir.set(0, 0, -1).applyQuaternion(this.lightWorldQuat).normalize();

    this.snowUniforms.uTorchPos.value.copy(this.lightWorldPos);
    this.snowUniforms.uTorchDir.value.copy(this.lightWorldDir);

    this.activeTorchPos.copy(this.lightWorldPos);
    this.activeTorchDir.copy(this.lightWorldDir);
    this.activeSiltTorchIntensity = this.baseSiltIntensity * surroundDim * primaryMult;
  }
}
