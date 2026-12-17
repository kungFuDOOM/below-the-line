import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { clone as cloneSkeleton } from 'three/examples/jsm/utils/SkeletonUtils.js';
import type { LevelConfig, M3BeatName, M3DebugApi } from '../types';
import {
  buildCeilingDome,
  buildConicalMound,
  buildDropOffCliff,
  buildLatheChamber,
  createLimestoneMaterial,
  createSiltMaterial,
  mergeCaveGeometries,
  type DomeCutoutSpec,
} from './CaveMeshBuilder';
import { DiverRig } from '../character/DiverRig';
import { getSharedDiverTextures } from '../character/DiverTextures';
import type { DiveController } from '../core/DiveController';
import type { ThirdPersonCamera } from '../core/ThirdPersonCamera';
import type { DiverAnimator } from '../character/DiverAnimator';
import type { AbyssSceneRig } from '../rendering/AbyssSceneRig';
import type { SiltSystem } from '../rendering/SiltSystem';
import type { ProceduralDiveAudio } from '../audio/ProceduralDiveAudio';
import type { CaveCollider } from '../core/CaveCollider';
import {
  ClinicalDebrief,
  type BuddyDebriefEntry,
  type ClinicalDebriefData,
} from '../ui/ClinicalDebrief';

export const LEVEL1_CONFIG: LevelConfig = {
  id: 'level1-the-shaft',
  name: 'THE SHAFT',
  year: 1973,
  location: 'Mount Gambier, South Australia',
  fogColor: 0x000000,
  fogDensity: 0.026,
  startDepthMeters: 18,
  maxDepthMeters: 145,
  wristDisplayStyle: 'analog1973',
};

const FOG_DENSITY = 0.026;
const CLOUD_CUT_DURATION_SEC = 1.8;
const TURNAROUND_PSI = 2100;

const HISTORICAL_NOTE_1973 =
  'In May 1973, a fatal cave-diving incident occurred at The Shaft, a flooded limestone sinkhole ' +
  'near Mount Gambier, South Australia. Divers descending through the narrow surface opening into ' +
  'the vast dark cavern lost natural light and spatial orientation beneath deep drop-offs and ' +
  'deceptive trapped-air ceiling domes. The tragedy prompted the formation of formal Australian ' +
  'cave-diving training standards, mandatory guide lines, and strict gas-management rules.';

interface DomeSpec {
  id: string;
  centerX: number;
  centerZ: number;
  mirrorY: number;
  crownHeight: number;
  lipDrop: number;
  radiusX: number;
  radiusZ: number;
  seedOffset: number;
}

// 3 concave ceiling domes at 150-190 ft (-46m to -58m), fused into the cathedral ceiling
const CEILING_DOMES: DomeSpec[] = [
  {
    id: 'dome-west-151ft',
    centerX: -23.0,
    centerZ: -16.0,
    mirrorY: -46.0, // 151 ft
    crownHeight: 2.2,
    lipDrop: 3.1,
    radiusX: 5.5,
    radiusZ: 5.2,
    seedOffset: 11.4,
  },
  {
    id: 'dome-east-171ft',
    centerX: 26.5,
    centerZ: -24.0,
    mirrorY: -52.2, // 171 ft
    crownHeight: 2.0,
    lipDrop: 3.2,
    radiusX: 5.7,
    radiusZ: 5.3,
    seedOffset: 27.9,
  },
  {
    id: 'dome-south-186ft',
    centerX: -16.0,
    centerZ: 50.0,
    mirrorY: -56.8, // 186 ft
    crownHeight: 2.0,
    lipDrop: 3.3,
    radiusX: 5.8,
    radiusZ: 5.4,
    seedOffset: 43.2,
  },
];

// ============================================================================
// Shaders: FalseMirrorCeiling, Noon Sunbeam, God-Ray Dust, Exit Hole Glow, Buddy Beams
// ============================================================================

const FALSE_MIRROR_VERT = /* glsl */ `
  attribute float aLocalRadial;
  attribute vec3 aDomeCenter;

  varying vec3 vWorldPos;
  varying vec3 vDomeCenter;
  varying float vLocalRadial;

  void main() {
    vLocalRadial = aLocalRadial;
    vDomeCenter = aDomeCenter;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const FALSE_MIRROR_FRAG = /* glsl */ `
  uniform float uTime;
  uniform vec3 uTorchPos;
  uniform vec3 uTorchDir;
  uniform vec3 uTorchColor;
  uniform float uTorchIntensity;
  uniform float uTorchCosOuter;
  uniform float uFogDensity;

  varying vec3 vWorldPos;
  varying vec3 vDomeCenter;
  varying float vLocalRadial;

  // Analytical multi-wave capillary & bubble-impact ripple height/gradient
  vec3 evalWaterRipples(vec2 xz, vec2 centerXZ, float t) {
    vec2 rel = xz - centerXZ;
    float r = length(rel);

    // 4 crossing capillary wave trains across the trapped air-water meniscus
    float w1 = dot(xz, vec2(1.45, 0.85)) * 1.35 + t * 2.15;
    float w2 = dot(xz, vec2(-1.10, 1.65)) * 1.60 - t * 1.85;
    float w3 = dot(xz, vec2(0.55, -2.10)) * 1.95 + t * 2.65;
    float w4 = dot(xz, vec2(-2.25, -0.75)) * 2.35 - t * 2.30;

    float dhdx =
      cos(w1) * 0.085 +
      cos(w2) * -0.068 +
      cos(w3) * 0.036 +
      cos(w4) * -0.044;
    float dhdz =
      cos(w1) * 0.052 +
      cos(w2) * 0.095 +
      cos(w3) * -0.084 +
      cos(w4) * -0.024;

    // Expanding concentric exhaust-bubble rings rippling outward across the pocket
    float ringA = sin(r * 4.2 - t * 3.1) * exp(-r * 0.24);
    float ringB = sin(length(rel - vec2(1.1, -0.8)) * 5.6 - t * 3.9 + 1.7) * exp(-length(rel - vec2(1.1, -0.8)) * 0.34);
    float ringDerivA = cos(r * 4.2 - t * 3.1) * 4.2 * exp(-r * 0.24) * 0.038;
    vec2 radialDir = r > 0.001 ? (rel / r) : vec2(1.0, 0.0);

    dhdx += radialDir.x * ringDerivA + cos(w2 + ringB * 1.5) * 0.025;
    dhdz += radialDir.y * ringDerivA + sin(w3 - ringA * 1.4) * 0.025;

    float crestVal =
      0.5 +
      0.18 * sin(w1) +
      0.16 * sin(w2) +
      0.12 * sin(w3) +
      0.14 * ringA +
      0.10 * ringB;

    return vec3(dhdx, dhdz, clamp(crestVal, 0.0, 1.0));
  }

  void main() {
    vec2 rel = vWorldPos.xz - vDomeCenter.xz;
    vec3 rip = evalWaterRipples(vWorldPos.xz, vDomeCenter.xz, uTime);

    // Organic noise-feathered edge so the liquid-air meniscus hugs irregular karst dome rock cleanly
    float edgeRipple = (rip.z - 0.5) * 0.09;
    float edgeMask = 1.0 - smoothstep(0.84, 1.0, vLocalRadial + edgeRipple);
    if (edgeMask <= 0.004) discard;

    // Downward-facing meniscus normal perturbed by animated capillary ripples
    vec3 N = normalize(vec3(-rip.x * 1.85, -1.0, -rip.y * 1.85));
    vec3 toCam = cameraPosition - vWorldPos;
    float camDist = length(toCam);
    vec3 V = toCam / max(camDist, 0.0001);

    // FogExp2 matching AbyssSceneRig (0x000000, density 0.042)
    float fogArg = uFogDensity * camDist;
    float fogFactor = exp(-(fogArg * fogArg));
    if (fogFactor <= 0.002) discard;

    // Illumination & exact Total Internal Reflection of the diver's torch off the air-water ceiling
    vec3 fromTorch = vWorldPos - uTorchPos;
    float torchDist = length(fromTorch);
    vec3 dirFromTorch = fromTorch / max(torchDist, 0.0001);
    float cosAng = dot(dirFromTorch, normalize(uTorchDir));
    float coneBroad = smoothstep(uTorchCosOuter - 0.24, 0.94, cosAng);
    float coneCore = smoothstep(uTorchCosOuter - 0.04, 0.985, cosAng);
    float torchAtten = 1.0 / (1.0 + 0.016 * torchDist * torchDist);
    // Scattered water light inside the dome bounces softly across the entire silver mercury mirror
    float domeScatter = smoothstep(16.0, 1.8, torchDist) * 0.44;
    float lightPower = (coneBroad * 1.25 + domeScatter) * torchAtten * max(uTorchIntensity, 0.08);

    // Virtual mirror image of the diver's lantern reflected across the horizontal air-water plane
    vec3 R = reflect(-V, N);
    vec3 virtualTorchPos = vec3(uTorchPos.x, 2.0 * vDomeCenter.y - uTorchPos.y, uTorchPos.z);
    vec3 toVirtualTorch = normalize(virtualTorchPos - vWorldPos);
    float reflAlign = max(dot(R, toVirtualTorch), 0.0);

    // Dancing broken-up mirror reflection of the lantern + crisp silver ripple glints
    float mirrorHotspot = pow(reflAlign, 28.0) * (0.65 + 0.35 * coneBroad);
    float mirrorHalo = pow(reflAlign, 5.0) * (0.45 + 0.55 * coneBroad);

    // Direct specular bounce from torch
    vec3 L = -dirFromTorch;
    vec3 H = normalize(L + V);
    float specSharp = pow(max(dot(N, H), 0.0), 64.0) * (0.4 + 0.6 * coneBroad);
    float specBroad = pow(max(dot(N, H), 0.0), 11.0);

    // Total Internal Reflection (Snell's Window) liquid-silver chrome look
    float ndotv = clamp(dot(N, V), 0.0, 1.0);
    float fresnel = pow(1.0 - ndotv, 1.85);
    float causticBands = pow(clamp(rip.z * 1.18, 0.0, 1.0), 2.4);
    float slopeGlint = clamp(length(rip.xy) * 5.2, 0.0, 1.0);

    // Bright silvery meniscus contact ring where air pocket curves down into limestone rim
    float meniscusRim =
      smoothstep(0.62, 0.88, vLocalRadial) *
      smoothstep(1.0, 0.86, vLocalRadial) *
      (0.55 + 0.45 * causticBands);

    // Liquid mercury / silver-blue sky illusion + warm torch mirror bounce
    vec3 silverBase = vec3(0.46, 0.62, 0.72);
    vec3 silverBright = vec3(0.88, 0.96, 1.00);
    vec3 warmBounce = mix(silverBright, uTorchColor, 0.68);

    vec3 mercuryCol =
      silverBase * (0.28 + 0.58 * fresnel + 0.48 * causticBands) +
      silverBright * (slopeGlint * 0.44 + meniscusRim * 0.55 + specBroad * 0.42) +
      warmBounce * (mirrorHalo * 0.78 + mirrorHotspot * 1.95 + specSharp * 1.45 + coneCore * 0.32);

    vec3 finalRgb = mercuryCol * lightPower * fogFactor;
    // Slight silvery mirror opacity that hides the dark rock directly above it like real total internal reflection
    float alpha = clamp(edgeMask * (0.72 + 0.25 * fresnel + 0.12 * causticBands) * fogFactor, 0.0, 0.96);

    gl_FragColor = vec4(finalRgb, alpha);
  }
`;

const SUNBEAM_VERT = /* glsl */ `
  attribute float aShellWeight;
  attribute float aHeightT;

  varying vec3 vWorldPos;
  varying vec3 vNormalView;
  varying vec3 vViewPos;
  varying float vShellWeight;
  varying float vHeightT;

  void main() {
    vShellWeight = aShellWeight;
    vHeightT = aHeightT;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    vec4 mvPos = viewMatrix * wp;
    vViewPos = mvPos.xyz;
    vNormalView = normalize(normalMatrix * normal);
    gl_Position = projectionMatrix * mvPos;
  }
`;

const SUNBEAM_FRAG = /* glsl */ `
  uniform float uIntensity;
  uniform float uTime;

  varying vec3 vWorldPos;
  varying vec3 vNormalView;
  varying vec3 vViewPos;
  varying float vShellWeight;
  varying float vHeightT;

  void main() {
    if (uIntensity <= 0.001) discard;

    vec3 N = normalize(vNormalView);
    vec3 V = normalize(-vViewPos);
    float ndotv = abs(dot(N, V));
    float fresnel = pow(smoothstep(0.0, 0.42, ndotv), 1.35);

    // Animated refracted caustic light curtains descending from surface ripples
    float ang = atan(vWorldPos.z, vWorldPos.x);
    float rayA = 0.5 + 0.5 * sin(ang * 7.0 + uTime * 0.55 + vHeightT * 2.2);
    float rayB = 0.5 + 0.5 * sin(ang * 13.0 - uTime * 0.82 - vHeightT * 3.1);
    float rayC = 0.5 + 0.5 * cos(ang * 4.0 + uTime * 0.34);
    float godRays = 0.62 + 0.38 * (rayA * 0.5 + rayB * 0.3 + rayC * 0.2);

    // Smooth entry near 1m surface hole, blazing sapphire cathedral body, gentle fade into black at -48m
    float topFade = smoothstep(0.0, 0.07, vHeightT);
    float bottomFade = smoothstep(1.0, 0.48, vHeightT);
    float axialAtten = 1.0 / (1.0 + 1.85 * vHeightT * vHeightT);

    // Gentle distance fade (less aggressive than 0.042 dark fog so noon sunbeam reads across the cathedral)
    float camDist = length(vViewPos);
    float nearCamFade = smoothstep(0.4, 2.2, camDist);
    float farFade = exp(-pow(0.022 * camDist, 2.0));

    float alpha = fresnel * topFade * bottomFade * axialAtten * nearCamFade * farFade * godRays * vShellWeight * uIntensity;
    if (alpha <= 0.001) discard;

    // Blazing white-cyan surface throat -> Mount Gambier sapphire-cobalt -> deep indigo tail
    vec3 colTop = vec3(0.86, 0.96, 1.00);
    vec3 colMid = vec3(0.16, 0.60, 0.98);
    vec3 colBot = vec3(0.04, 0.22, 0.55);
    vec3 col = vHeightT < 0.38
      ? mix(colTop, colMid, vHeightT / 0.38)
      : mix(colMid, colBot, (vHeightT - 0.38) / 0.62);

    gl_FragColor = vec4(col, alpha);
  }
`;

const SUN_DUST_VERT = /* glsl */ `
  attribute vec3 aOffset;
  attribute vec3 aSeed;

  uniform float uTime;
  uniform float uIntensity;

  varying float vAlpha;
  varying vec2 vUv;

  void main() {
    vUv = uv;
    if (uIntensity <= 0.001) {
      vAlpha = 0.0;
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }

    // Drifting calcite dust motes suspended inside the sapphire sunbeam column
    float h = mod(aOffset.y - uTime * (0.09 + aSeed.y * 0.08), 36.0);
    float worldY = -6.5 - h;
    float t = h / 36.0;
    float coneRadius = mix(0.85, 11.5, pow(t, 0.85));
    float ang = aOffset.x * 6.2831853 + sin(uTime * 0.22 + aSeed.x * 6.283) * 0.14;
    float rad = sqrt(aOffset.z) * coneRadius;

    vec3 worldCenter = vec3(
      cos(ang) * rad + sin(uTime * 0.31 + aSeed.z * 6.283) * 0.35,
      worldY,
      sin(ang) * rad + cos(uTime * 0.27 + aSeed.x * 6.283) * 0.35
    );

    float twinkle = 0.55 + 0.45 * pow(0.5 + 0.5 * sin(uTime * (1.8 + aSeed.x * 3.0) + aSeed.y * 12.0), 3.0);
    float vertFade = smoothstep(0.0, 0.1, t) * smoothstep(1.0, 0.65, t);
    float camDist = length(worldCenter - cameraPosition);
    float distFade = smoothstep(0.8, 2.5, camDist) * exp(-pow(0.028 * camDist, 2.0));

    vAlpha = vertFade * distFade * twinkle * uIntensity * 0.85;

    vec4 mvCenter = viewMatrix * vec4(worldCenter, 1.0);
    float size = mix(0.045, 0.125, aSeed.z);
    mvCenter.xy += position.xy * (vAlpha > 0.005 ? size : 0.0);
    gl_Position = projectionMatrix * mvCenter;
  }
`;

const SUN_DUST_FRAG = /* glsl */ `
  varying float vAlpha;
  varying vec2 vUv;

  void main() {
    if (vAlpha <= 0.005) discard;
    vec2 p = vUv * 2.0 - 1.0;
    float r2 = dot(p, p);
    if (r2 > 1.0) discard;
    float glow = exp(-r2 * 4.5);
    gl_FragColor = vec4(vec3(0.68, 0.88, 1.0), glow * vAlpha);
  }
`;

const EXIT_GLOW_VERT = /* glsl */ `
  attribute float aGlowRole; // 0 = bright exit skylight core, 1 = soft overcast halo cone

  varying vec2 vUv;
  varying vec3 vWorldPos;
  varying float vGlowRole;

  void main() {
    vUv = uv;
    vGlowRole = aGlowRole;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const EXIT_GLOW_FRAG = /* glsl */ `
  uniform float uSunIntensity;
  uniform float uTime;

  varying vec2 vUv;
  varying vec3 vWorldPos;
  varying float vGlowRole;

  void main() {
    float camDist = length(cameraPosition - vWorldPos);
    // Gentle cloud-overcast shimmer
    float shimmer = 0.92 + 0.08 * sin(uTime * 1.4 + vWorldPos.x * 2.0);

    // Daylight sapphire-white when sunbeam is ON; faint eerie grey-blue skylight after Cloud Cut
    vec3 sunCol = vec3(0.75, 0.93, 1.00);
    vec3 overcastCol = vec3(0.46, 0.62, 0.76);
    vec3 baseCol = mix(overcastCol, sunCol, uSunIntensity);

    if (vGlowRole < 0.5) {
      // 1m surface hole disc (readable diagonally at ~140-180 ft / 43-55m once clear of dome lip!)
      vec2 p = vUv * 2.0 - 1.0;
      float r = length(p);
      if (r > 1.0) discard;
      float core = exp(-r * r * 3.2);
      float farKeep = smoothstep(82.0, 20.0, camDist);
      float intensity = mix(0.88, 2.2, uSunIntensity) * shimmer * farKeep;
      gl_FragColor = vec4(baseCol * intensity, core * mix(0.82, 0.98, uSunIntensity) * farKeep);
    } else {
      // Soft downward diffused water glow just beneath the 1m opening
      float axial = clamp(1.0 - vUv.y, 0.0, 1.0);
      float fade = smoothstep(0.0, 0.12, axial) * smoothstep(1.0, 0.05, axial);
      float farKeep = smoothstep(78.0, 18.0, camDist);
      float alpha = fade * mix(0.24, 0.42, uSunIntensity) * shimmer * farKeep;
      if (alpha < 0.002) discard;
      gl_FragColor = vec4(baseCol, alpha);
    }
  }
`;

const BUDDY_BEAM_VERT = /* glsl */ `
  attribute float aPartRole; // 0 = volumetric cone, 1 = glowing torch lens disc
  attribute float aBeamIntensity;

  varying vec3 vLocalPos;
  varying vec3 vNormalView;
  varying vec3 vViewPos;
  varying float vPartRole;
  varying float vBeamIntensity;

  void main() {
    vLocalPos = position;
    vPartRole = aPartRole;
    vBeamIntensity = aBeamIntensity;
    vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
    vec4 mvPos = viewMatrix * wp;
    vViewPos = mvPos.xyz;
    vNormalView = normalize(normalMatrix * mat3(instanceMatrix) * normal);
    gl_Position = projectionMatrix * mvPos;
  }
`;

const BUDDY_BEAM_FRAG = /* glsl */ `
  uniform float uFogDensity;
  uniform float uTime;

  varying vec3 vLocalPos;
  varying vec3 vNormalView;
  varying vec3 vViewPos;
  varying float vPartRole;
  varying float vBeamIntensity;

  void main() {
    if (vBeamIntensity <= 0.004) discard;

    float camDist = length(vViewPos);
    float fogArg = uFogDensity * camDist;
    float fogFactor = exp(-(fogArg * fogArg));
    if (fogFactor <= 0.002) discard;

    if (vPartRole > 0.5) {
      // Glowing 1970s lantern lens hotspot
      float r = length(vLocalPos.xy) / 0.14;
      if (r > 1.0) discard;
      float core = exp(-r * r * 3.8);
      vec3 lensCol = vec3(1.0, 0.90, 0.72);
      gl_FragColor = vec4(lensCol, core * 0.95 * vBeamIntensity * fogFactor);
      return;
    }

    float axialDist = max(0.0, -vLocalPos.z);
    vec3 N = normalize(vNormalView);
    vec3 V = normalize(-vViewPos);
    float ndotv = abs(dot(N, V));
    float fresnel = pow(smoothstep(0.0, 0.34, ndotv), 1.15);

    float nearRamp = smoothstep(0.0, 0.18, axialDist);
    float farFade = smoothstep(18.0, 4.5, axialDist);
    float quadFalloff = 1.0 / (1.0 + 0.008 * axialDist * axialDist);
    float shimmer = 0.93 + 0.07 * sin(axialDist * 0.7 - uTime * 1.4);

    float alpha = fresnel * nearRamp * farFade * quadFalloff * fogFactor * shimmer * 0.24 * vBeamIntensity;
    if (alpha <= 0.002) discard;

    float t = clamp(axialDist / 18.0, 0.0, 1.0);
    vec3 col = mix(vec3(1.0, 0.90, 0.70), vec3(0.38, 0.66, 0.72), pow(t, 0.75));
    gl_FragColor = vec4(col, alpha);
  }
`;

// ============================================================================
// AI Buddy Diver Rig (Real GLB SkeletonUtils.clone — NEVER primitives)
// ============================================================================

type BuddyName = 'Glenn' | 'Christine' | 'John';
type BuddyMode = 'descend' | 'hover' | 'ledge_watch' | 'abyss_drift' | 'panic_silt' | 'lost';

interface BuddyBones {
  torsoPivot: THREE.Bone;
  headPivot: THREE.Bone;
  rightShoulder: THREE.Bone;
  rightElbow: THREE.Bone;
  leftShoulder: THREE.Bone;
  leftElbow: THREE.Bone;
  leftHip: THREE.Bone;
  leftKnee: THREE.Bone;
  leftAnkle: THREE.Bone;
  rightHip: THREE.Bone;
  rightKnee: THREE.Bone;
  rightAnkle: THREE.Bone;
}

interface BuddyDiver {
  name: BuddyName;
  root: THREE.Group;
  bones: BuddyBones;
  torchAnchor: THREE.Object3D;
  position: THREE.Vector3;
  targetPos: THREE.Vector3;
  yaw: number;
  pitch: number;
  roll: number;
  mode: BuddyMode;
  phaseOffset: number;
  torchIntensity: number;
  siltCooldown: number;
  panicTimer: number;
  lost: boolean;
  lostReason: string;
  torchOnUniform: { value: number };
}

interface BuddyPalette {
  name: BuddyName;
  tankHex: number;
  bodyTintHex: number;
  phaseOffset: number;
}

const BUDDY_PALETTES: BuddyPalette[] = [
  { name: 'Glenn', tankHex: 0x62808e, bodyTintHex: 0xcddbe2, phaseOffset: 0.4 },
  { name: 'Christine', tankHex: 0x9c896a, bodyTintHex: 0xe6dfd0, phaseOffset: 2.3 },
  { name: 'John', tankHex: 0x6a7896, bodyTintHex: 0xcdd4e6, phaseOffset: 4.1 },
];

function applyBuddyVisibilityShader(
  mat: THREE.MeshStandardMaterial,
  sunIntensityUniform: { value: number },
  buddyTorchOnUniform: { value: number },
  rimStrength: number,
  bodyFill: number
): void {
  mat.customProgramCacheKey = () =>
    `btl-buddy-rim-v1-${rimStrength.toFixed(2)}-${bodyFill.toFixed(2)}`;
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uSunIntensity = sunIntensityUniform;
    shader.uniforms.uBuddyTorchOn = buddyTorchOnUniform;
    shader.uniforms.uRimStrength = { value: rimStrength };
    shader.uniforms.uBodyFill = { value: bodyFill };

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vBuddyWorldPos;
varying vec3 vBuddyWorldNormal;`
      )
      .replace(
        '#include <defaultnormal_vertex>',
        `#include <defaultnormal_vertex>
vBuddyWorldNormal = normalize( mat3( modelMatrix ) * objectNormal );`
      )
      .replace(
        '#include <project_vertex>',
        `#include <project_vertex>
vBuddyWorldPos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;`
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vBuddyWorldPos;
varying vec3 vBuddyWorldNormal;
uniform float uSunIntensity;
uniform float uBuddyTorchOn;
uniform float uRimStrength;
uniform float uBodyFill;`
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
vec3 bN = normalize( vBuddyWorldNormal );
vec3 bV = normalize( cameraPosition - vBuddyWorldPos );
float bNdotV = clamp( dot( bN, bV ), 0.0, 1.0 );
float bFresnel = pow( 1.0 - bNdotV, 2.2 );

// Overhead sapphire sunbeam scatter (when sunbeam is active and buddy is near the upper cathedral)
float sunReach = smoothstep( -55.0, -14.0, vBuddyWorldPos.y ) * smoothstep( 26.0, 2.0, length( vBuddyWorldPos.xz ) );
float sunUp = clamp( bN.y * 0.55 + 0.45, 0.0, 1.0 );
vec3 sunFill = ( diffuseColor.rgb * 0.55 + vec3( 0.08, 0.16, 0.24 ) ) * vec3( 0.45, 0.80, 1.0 ) * ( sunUp * uSunIntensity * sunReach * 0.95 );
vec3 sunRim = vec3( 0.58, 0.88, 1.0 ) * ( bFresnel * uSunIntensity * sunReach * 0.72 );

// Own-torch underwater backscatter rim so buddy human silhouettes read clearly over the black abyss
float topBias = 0.55 + 0.45 * clamp( bN.y * 0.5 + 0.5, 0.0, 1.0 );
vec3 torchRim = vec3( 0.78, 0.84, 0.86 ) * ( bFresnel * uRimStrength * topBias * uBuddyTorchOn );
vec3 torchBody = ( diffuseColor.rgb * 0.85 + vec3( 0.018, 0.022, 0.024 ) ) * vec3( 0.72, 0.82, 0.86 ) * ( uBodyFill * topBias * ( 0.45 + 0.55 * bNdotV ) * uBuddyTorchOn );

totalEmissiveRadiance += sunFill + sunRim + torchRim + torchBody;`
      );
  };
}

// ============================================================================
// Level 1: THE SHAFT (Mount Gambier, South Australia, May 1973)
// ============================================================================

export interface Level1BoundSystems {
  controller: DiveController;
  tpCamera: ThirdPersonCamera;
  diverRig: DiverRig;
  animator: DiverAnimator;
  abyssRig: AbyssSceneRig;
  siltSystem: SiltSystem;
  audio: ProceduralDiveAudio;
  collider: CaveCollider;
  snapRigAndCamera: (wristActive: boolean) => void;
  setPaused: (paused: boolean) => void;
  dismissStartOverlay: () => void;
}

export class Level1TheShaft {
  public readonly config: LevelConfig = LEVEL1_CONFIG;
  public readonly group = new THREE.Group();
  public readonly caveRockMesh: THREE.Mesh;
  public readonly siltPileMesh: THREE.Mesh;
  public readonly colliderMeshes: THREE.Mesh[];
  public readonly depthPrePassHideList: THREE.Object3D[] = [];

  public readonly startPosition = new THREE.Vector3(1.6, -20.0, 3.2);
  public readonly startYaw = 0.34;
  public readonly startPitch = -0.22;

  private readonly falseMirrorsMesh: THREE.Mesh;
  private readonly falseMirrorUniforms: {
    uTime: { value: number };
    uTorchPos: { value: THREE.Vector3 };
    uTorchDir: { value: THREE.Vector3 };
    uTorchColor: { value: THREE.Color };
    uTorchIntensity: { value: number };
    uTorchCosOuter: { value: number };
    uFogDensity: { value: number };
  };

  private readonly sunbeamMesh: THREE.Mesh;
  private readonly sunbeamUniforms: {
    uIntensity: { value: number };
    uTime: { value: number };
  };
  private readonly sunDustMesh: THREE.InstancedMesh;
  private readonly sunDustUniforms: {
    uTime: { value: number };
    uIntensity: { value: number };
  };
  private readonly sunSpotLight: THREE.SpotLight;

  private readonly exitGlowMesh: THREE.Mesh;
  private readonly exitGlowUniforms: {
    uSunIntensity: { value: number };
    uTime: { value: number };
  };

  private readonly buddies: BuddyDiver[] = [];
  private readonly buddyBeamsMesh: THREE.InstancedMesh;
  private readonly buddyBeamIntensityAttr: THREE.InstancedBufferAttribute;
  private readonly buddyBeamIntensityArr = new Float32Array(3);
  private readonly buddyBeamUniforms: {
    uFogDensity: { value: number };
    uTime: { value: number };
  };
  private readonly sharedBuddySunUniform = { value: 1.0 };

  private readonly debrief: ClinicalDebrief;
  private systems: Level1BoundSystems | null = null;

  // Level narrative & hardware state
  private sunIntensity = 1.0;
  private cloudCutTriggered = false;
  private cloudCutTimer = 0;
  private lanternDyingTimer = 0;
  private primaryLanternBroken = false;
  private insideDomeIndex = -1;
  private hasDescendedDeep = false;
  private outcome: 'active' | 'survived' | 'dead' = 'active';
  private deathDelaySec = 0;
  private diveElapsedSec = 0;
  private maxDepthFt = 0;
  private activeBeatLabel = 'sunbeam';
  private debugBeatLock = false;

  // Scratch math objects (zero per-frame heap allocations)
  private readonly tmpVecA = new THREE.Vector3();
  private readonly tmpVecB = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpScale = new THREE.Vector3(1, 1, 1);

  public static async create(): Promise<Level1TheShaft> {
    const template = await DiverRig.loadRawTemplate();
    return new Level1TheShaft(template);
  }

  private constructor(diverTemplate: THREE.Group) {
    this.group.name = 'Level1_TheShaft_Root';

    // -------------------------------------------------------------------------
    // 1. CATHEDRAL LIMESTONE SHELL + 3 CONCAVE DOMES + SHEER 225 FT DROP-OFF CLIFF
    //    Merged into 1 single BVH-ready BufferGeometry (1 draw call)
    // -------------------------------------------------------------------------
    const domeCutouts: DomeCutoutSpec[] = CEILING_DOMES.map((d) => ({
      x: d.centerX,
      z: d.centerZ,
      radius: Math.max(d.radiusX, d.radiusZ),
      roofY: d.mirrorY + d.crownHeight,
    }));

    const cathedralShellGeo = buildLatheChamber({
      radialSegments: 104,
      verticalSegments: 96,
      domeClearances: domeCutouts,
      uvTileU: 20,
      uvTileV: 24,
      baseColorHex: 0x646056,
      paleStrataHex: 0x8a8272,
      darkCreviceHex: 0x131616,
      seedOffset: 3.17,
      profile: (v) => {
        if (v <= 0.14) {
          // 1m surface hole dropping 7m through limestone chimney throat
          const t = v / 0.14;
          const flare = t * t * t;
          const r = 0.84 + 0.55 * flare;
          return { y: -7.2 * t, rx: r, rz: r, noiseScale: 0.06 + 0.12 * flare };
        }
        if (v <= 0.72) {
          // 140m x 80m upside-down-funnel cathedral vault (concave dome for clear diagonal sightlines)
          const t = (v - 0.14) / 0.58;
          const uRad = Math.pow(t, 0.76);
          const rx = 1.39 + (40.0 - 1.39) * uRad;
          const rz = 1.39 + (70.0 - 1.39) * uRad;
          const y = -7.2 - 61.0 * Math.pow(uRad, 1.12);
          return {
            y,
            rx,
            rz,
            noiseScale: 0.18 + 0.82 * Math.min(1, t * 2.2),
          };
        }
        // Sheer floorless black abyss walls (-68m to -145m, no bottom!)
        const t = (v - 0.72) / 0.28;
        return {
          y: -68.2 - 76.8 * t,
          rx: 40.0 + 3.8 * t,
          rz: 70.0 + 5.2 * t,
          noiseScale: 1.15,
        };
      },
      ledges: [
        // Sculpted karst ribs around the cathedral perimeter & drop-off flanks
        { y: -26.0, theta: 2.35, yHalfSpan: 4.5, thetaHalfSpan: 0.5, protrusion: 3.2 },
        { y: -34.0, theta: -0.75, yHalfSpan: 5.0, thetaHalfSpan: 0.52, protrusion: 3.6 },
        { y: -64.0, theta: -1.55, yHalfSpan: 4.5, thetaHalfSpan: 0.45, protrusion: 2.8 },
        { y: -88.0, theta: -2.15, yHalfSpan: 7.0, thetaHalfSpan: 0.55, protrusion: 4.0 },
      ],
    });

    const domeGeos = CEILING_DOMES.map((d) =>
      buildCeilingDome({
        centerX: d.centerX,
        centerZ: d.centerZ,
        mirrorY: d.mirrorY,
        crownHeight: d.crownHeight,
        lipDrop: d.lipDrop,
        radiusX: d.radiusX,
        radiusZ: d.radiusZ,
        seedOffset: d.seedOffset,
      })
    );

    const dropOffCliffGeo = buildDropOffCliff({
      spanHalfX: 43.0,
      lipZ: -30.5,
      lipCurveAmp: 4.2,
      topY: -68.2,
      bottomY: -145.0,
    });

    const mergedRockGeo = mergeCaveGeometries([cathedralShellGeo, ...domeGeos, dropOffCliffGeo]);
    const limestoneMat = createLimestoneMaterial({ normalScale: 1.25 });
    this.caveRockMesh = new THREE.Mesh(mergedRockGeo, limestoneMat);
    this.caveRockMesh.name = 'ShaftCathedralLimestone';
    this.caveRockMesh.receiveShadow = true;
    this.caveRockMesh.castShadow = true;
    this.group.add(this.caveRockMesh);

    // -------------------------------------------------------------------------
    // 2. CONICAL ROCK PILE / SILT FLOOR (Peaking at 118 ft / -36m, ending at 225 ft / -68.6m Ledge)
    //    1 draw call, tagged userData.siltFloor = true for SiltSystem fin-tip raycasts
    // -------------------------------------------------------------------------
    const siltPileGeo = buildConicalMound({
      centerX: 0,
      centerZ: 0,
      peakY: -36.0, // 118 ft
      baseY: -68.6, // 225 ft Drop-Off Ledge
      maxRadiusX: 43.0,
      maxRadiusZ: 73.0,
      dropOffZ: -30.5,
      dropOffCurveAmp: 4.2,
    });
    const siltMat = createSiltMaterial({ normalScale: 1.4 });
    this.siltPileMesh = new THREE.Mesh(siltPileGeo, siltMat);
    this.siltPileMesh.name = 'ShaftConicalRockPileSilt';
    this.siltPileMesh.userData.siltFloor = true;
    this.siltPileMesh.receiveShadow = true;
    this.siltPileMesh.castShadow = false;
    this.group.add(this.siltPileMesh);

    this.colliderMeshes = [this.caveRockMesh, this.siltPileMesh];

    // -------------------------------------------------------------------------
    // 3. FALSE MIRROR CEILINGS (All 3 domes merged into 1 single draw call!)
    // -------------------------------------------------------------------------
    const mirrorGeo = this.buildMergedFalseMirrorsGeometry();
    this.falseMirrorUniforms = {
      uTime: { value: 0 },
      uTorchPos: { value: new THREE.Vector3() },
      uTorchDir: { value: new THREE.Vector3(0, 1, 0) },
      uTorchColor: { value: new THREE.Color(0xffdfa8) },
      uTorchIntensity: { value: 1.0 },
      uTorchCosOuter: { value: Math.cos(0.45) },
      uFogDensity: { value: FOG_DENSITY },
    };
    const mirrorMat = new THREE.ShaderMaterial({
      vertexShader: FALSE_MIRROR_VERT,
      fragmentShader: FALSE_MIRROR_FRAG,
      uniforms: this.falseMirrorUniforms,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
    });
    this.falseMirrorsMesh = new THREE.Mesh(mirrorGeo, mirrorMat);
    this.falseMirrorsMesh.name = 'FalseMirrorCeilings';
    this.falseMirrorsMesh.renderOrder = 2;
    this.group.add(this.falseMirrorsMesh);
    this.depthPrePassHideList.push(this.falseMirrorsMesh);

    // -------------------------------------------------------------------------
    // 4. NOON SAPPHIRE SUNBEAM + GOD-RAY DUST + SHADOWLESS SPOTLIGHT + EXIT GLOW
    // -------------------------------------------------------------------------
    const sunbeamGeo = this.buildSunbeamGeometry();
    this.sunbeamUniforms = {
      uIntensity: { value: 1.0 },
      uTime: { value: 0 },
    };
    const sunbeamMat = new THREE.ShaderMaterial({
      vertexShader: SUNBEAM_VERT,
      fragmentShader: SUNBEAM_FRAG,
      uniforms: this.sunbeamUniforms,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.sunbeamMesh = new THREE.Mesh(sunbeamGeo, sunbeamMat);
    this.sunbeamMesh.name = 'NoonSapphireSunbeam';
    this.sunbeamMesh.frustumCulled = false;
    this.sunbeamMesh.renderOrder = 3;
    this.group.add(this.sunbeamMesh);
    this.depthPrePassHideList.push(this.sunbeamMesh);

    // God-ray calcite dust motes inside the sunbeam (1 InstancedMesh)
    this.sunDustUniforms = {
      uTime: { value: 0 },
      uIntensity: { value: 1.0 },
    };
    this.sunDustMesh = this.buildSunDustMesh();
    this.group.add(this.sunDustMesh);
    this.depthPrePassHideList.push(this.sunDustMesh);

    // Single shadowless sapphire SpotLight beaming straight down the 1m hole onto the rock pile
    this.sunSpotLight = new THREE.SpotLight(0x52b6ff, 6800, 62, 0.44, 0.72, 1.48);
    this.sunSpotLight.castShadow = false;
    this.sunSpotLight.position.set(0, -3.0, 0);
    this.sunSpotLight.target.position.set(0, -40.0, 0);
    this.group.add(this.sunSpotLight);
    this.group.add(this.sunSpotLight.target);

    // Real 1m Exit Hole Glow (blazing sapphire at noon -> faint grey-blue skylight after Cloud Cut)
    this.exitGlowUniforms = {
      uSunIntensity: { value: 1.0 },
      uTime: { value: 0 },
    };
    this.exitGlowMesh = this.buildExitGlowMesh();
    this.group.add(this.exitGlowMesh);
    this.depthPrePassHideList.push(this.exitGlowMesh);

    // -------------------------------------------------------------------------
    // 5. 3 AI BUDDY DIVERS (Glenn, Christine, John — real SkeletonUtils.clone of cave_diver.glb)
    //    + 1 shared InstancedMesh for all 3 buddy dive-torch cones & lantern hotspots
    // -------------------------------------------------------------------------
    this.buildBuddies(diverTemplate);

    this.buddyBeamUniforms = {
      uFogDensity: { value: FOG_DENSITY },
      uTime: { value: 0 },
    };
    const beamGeo = this.buildBuddyBeamGeometry();
    this.buddyBeamIntensityAttr = new THREE.InstancedBufferAttribute(this.buddyBeamIntensityArr, 1);
    this.buddyBeamIntensityAttr.setUsage(THREE.DynamicDrawUsage);
    beamGeo.setAttribute('aBeamIntensity', this.buddyBeamIntensityAttr);

    const beamMat = new THREE.ShaderMaterial({
      vertexShader: BUDDY_BEAM_VERT,
      fragmentShader: BUDDY_BEAM_FRAG,
      uniforms: this.buddyBeamUniforms,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.buddyBeamsMesh = new THREE.InstancedMesh(beamGeo, beamMat, 3);
    this.buddyBeamsMesh.name = 'BuddyTorchBeams';
    this.buddyBeamsMesh.frustumCulled = false;
    this.buddyBeamsMesh.renderOrder = 3;
    this.buddyBeamsMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.group.add(this.buddyBeamsMesh);
    this.depthPrePassHideList.push(this.buddyBeamsMesh);

    // Place buddies in initial Sunbeam descent formation
    this.applySunbeamBuddyFormation();
    this.updateBuddies(0, 0);

    // -------------------------------------------------------------------------
    // 6. CLINICAL DEBRIEF OVERLAY (Hidden during gameplay)
    // -------------------------------------------------------------------------
    this.debrief = new ClinicalDebrief(() => {
      window.location.reload();
    });
  }

  public bindSystems(systems: Level1BoundSystems): void {
    this.systems = systems;

    // Warm 1970s incandescent primary lantern palette
    systems.abyssRig.setTorchColor(0xffdfa6, 0xffe4b2, 0x5c807c);

    // Start in wide cathedral framing descending the blazing sapphire sunbeam
    systems.controller.teleportTo(
      this.startPosition.x,
      this.startPosition.y,
      this.startPosition.z
    );
    systems.tpCamera.yaw = this.startYaw;
    systems.tpCamera.pitch = this.startPitch;
    systems.tpCamera.setWideCinematic(1.0, true);
    systems.controller.bodyForward.set(
      -Math.sin(this.startYaw),
      0,
      -Math.cos(this.startYaw)
    );
    systems.snapRigAndCamera(false);
  }

  public onWallContact(impactIntensity: number, point: THREE.Vector3): void {
    if (!this.systems || this.outcome !== 'active') return;
    if (this.primaryLanternBroken || this.lanternDyingTimer > 0) return;

    const pos = this.systems.controller.position;
    const domeIdx = this.findContainingDome(pos);
    if (domeIdx >= 0) {
      const dome = CEILING_DOMES[domeIdx]!;
      // Ascending / pressing headfirst into the limestone roof behind a false mirror ceiling
      if (
        pos.y > dome.mirrorY - 2.2 &&
        (point.y >= dome.mirrorY - 1.0 || this.systems.controller.velocity.y > -0.15 || impactIntensity > 0.25)
      ) {
        this.triggerMirrorBonk();
      }
    }
  }

  public triggerCloudCut(): void {
    if (this.cloudCutTriggered) return;
    this.cloudCutTriggered = true;
    this.cloudCutTimer = 0;
    this.systems?.audio.triggerCloudCutRumble();

    // Glenn & Christine panic flutter-kick near the silt floor
    for (let i = 0; i < this.buddies.length; i++) {
      const b = this.buddies[i]!;
      if (b.name !== 'John' && !b.lost) {
        b.mode = 'panic_silt';
        b.panicTimer = 0;
      }
    }
  }

  public triggerMirrorBonk(): void {
    if (!this.systems) return;
    if (this.primaryLanternBroken && this.lanternDyingTimer <= 0) return;

    this.systems.animator.triggerBonkRecoil();
    this.systems.tpCamera.addShake(0.18);
    this.systems.audio.triggerTankClink(0.95);
    // Visible physical recoil downward from the rock dome roof
    this.systems.controller.velocity.y = Math.min(this.systems.controller.velocity.y, -1.45);
    this.lanternDyingTimer = 1.15;
  }

  public update(dt: number, elapsedSec: number, _camera: THREE.Camera, paused: boolean): void {
    const sys = this.systems;
    if (!sys) return;

    const pos = sys.controller.position;
    const phys = sys.controller.physiology;
    const depthFt = phys.depthFt;

    if (!paused && this.outcome === 'active') {
      this.diveElapsedSec += dt;
      if (depthFt > this.maxDepthFt) {
        this.maxDepthFt = depthFt;
      }
      if (depthFt >= 60) {
        this.hasDescendedDeep = true;
      }
    }

    // 1. Dynamic wide camera during opening Sapphire Beam descent (auto-blends back to Explore as you dive deep)
    if (!this.debugBeatLock) {
      const horizR = Math.hypot(pos.x, pos.z);
      const inSunbeamZone =
        !this.cloudCutTriggered && pos.y > -34.0 && pos.y < -8.0 && horizR < 16.0;
      sys.tpCamera.setWideCinematic(inSunbeamZone ? 0.92 : 0.0, false);
    }

    // 2. Cloud Cut ramp (1.8s smooth blackout with brief cloud-edge flicker)
    if (!paused && !this.debugBeatLock) {
      if (
        !this.cloudCutTriggered &&
        this.hasDescendedDeep &&
        sys.controller.tank.psi <= TURNAROUND_PSI
      ) {
        this.triggerCloudCut();
      }
    }

    if (this.cloudCutTriggered && this.sunIntensity > 0) {
      if (!paused) {
        this.cloudCutTimer += dt;
      }
      const t = Math.min(1, this.cloudCutTimer / CLOUD_CUT_DURATION_SEC);
      const edgeDip = t < 0.35 ? 1.0 - Math.sin(t * 28.0) * 0.14 * (1 - t / 0.35) : 1.0;
      this.sunIntensity = Math.max(0, (1.0 - t * t * (3 - 2 * t)) * edgeDip);
      if (t >= 1) {
        this.sunIntensity = 0;
      }
    }

    this.syncSunVisuals(elapsedSec);

    // 3. 1970s Primary Lantern irregular flicker & post-bonk failure sequence
    let lanternMult = 1.0;
    if (this.primaryLanternBroken) {
      lanternMult = 0.0;
    } else if (this.lanternDyingTimer > 0) {
      if (!paused) {
        this.lanternDyingTimer = Math.max(0, this.lanternDyingTimer - dt);
      }
      const frac = this.lanternDyingTimer / 1.15;
      const sputter =
        Math.sin(elapsedSec * 53.0) * Math.cos(elapsedSec * 31.0) > -0.15 ? 1.0 : 0.08;
      lanternMult = frac * sputter;
      if (this.lanternDyingTimer <= 0) {
        this.primaryLanternBroken = true;
        sys.abyssRig.setPrimaryLanternBroken(true);
        lanternMult = 0.0;
      }
    } else {
      // Subtle authentic 1970s incandescent filament/battery wobble
      const slowWave = Math.sin(elapsedSec * 2.9) * 0.035 + Math.sin(elapsedSec * 7.3) * 0.025;
      const microDip =
        Math.sin(elapsedSec * 19.7) * Math.sin(elapsedSec * 3.1 + 1.4) > 0.86 ? -0.18 : 0.0;
      lanternMult = THREE.MathUtils.clamp(0.96 + slowWave + microDip, 0.72, 1.04);
    }
    sys.abyssRig.setExternalTorchMultiplier(lanternMult);

    // 4. False Mirror Dome proximity & ceiling-trapped bubble acoustics
    this.insideDomeIndex = this.findContainingDome(pos);
    const inDomeRoof =
      this.insideDomeIndex >= 0 &&
      pos.y > CEILING_DOMES[this.insideDomeIndex]!.mirrorY - 2.8;
    sys.audio.setCeilingTrappedBubbles(inDomeRoof);

    // Direct ceiling-mirror collision check if ascending past meniscus without wall-contact firing yet
    if (
      !paused &&
      !this.debugBeatLock &&
      this.insideDomeIndex >= 0 &&
      !this.primaryLanternBroken &&
      this.lanternDyingTimer <= 0
    ) {
      const dome = CEILING_DOMES[this.insideDomeIndex]!;
      if (pos.y >= dome.mirrorY - 0.65 && sys.controller.velocity.y > 0.08) {
        this.triggerMirrorBonk();
      }
    }

    // Update FalseMirrorCeiling shader uniforms from active diver light
    this.falseMirrorUniforms.uTime.value = elapsedSec;
    this.falseMirrorUniforms.uTorchPos.value.copy(sys.abyssRig.activeTorchPos);
    this.falseMirrorUniforms.uTorchDir.value.copy(sys.abyssRig.activeTorchDir);
    this.falseMirrorUniforms.uTorchCosOuter.value = sys.abyssRig.activeTorchCosAngle;
    const mirrorTorchStrength =
      sys.abyssRig.torchMode === 'high'
        ? 1.15 * lanternMult
        : sys.abyssRig.torchMode === 'low'
          ? 0.55 * lanternMult
          : sys.abyssRig.torchMode === 'backup'
            ? 0.36
            : 0.0;
    this.falseMirrorUniforms.uTorchIntensity.value = mirrorTorchStrength;

    // 5. Update 3 AI Buddy Divers (Glenn, Christine, John)
    if (!paused) {
      this.stepBuddyNarrative(dt, pos, depthFt);
      this.updateBuddies(dt, elapsedSec);
    } else {
      this.buddyBeamUniforms.uTime.value = elapsedSec;
    }

    // 6. Win (Surfacing through 1m exit hole) & Lose (Physiology fatality) -> ClinicalDebrief
    if (!paused && !this.debugBeatLock && this.outcome === 'active') {
      const horizExit = Math.hypot(pos.x, pos.z);
      if (this.hasDescendedDeep && pos.y > -5.6 && horizExit < 2.4) {
        this.outcome = 'survived';
        this.showClinicalDebrief(true);
      } else if (!phys.alive) {
        this.deathDelaySec += dt;
        if (this.deathDelaySec >= 1.1) {
          this.outcome = 'dead';
          this.showClinicalDebrief(false);
        }
      }
    }
  }

  public createDebugApi(): M3DebugApi {
    return {
      jump: (beat: M3BeatName) => this.jumpToBeat(beat),
      triggerCloudCut: () => this.triggerCloudCut(),
      triggerMirrorBonk: () => this.triggerMirrorBonk(),
      getState: () => ({
        beat: this.activeBeatLabel,
        sunIntensity: Number(this.sunIntensity.toFixed(3)),
        cloudCutTriggered: this.cloudCutTriggered,
        primaryLanternBroken: this.primaryLanternBroken,
        outcome: this.outcome,
        buddies: this.buddies.map((b) => ({
          name: b.name,
          mode: b.mode,
          visible: b.root.visible,
        })),
      }),
    };
  }

  private jumpToBeat(beat: M3BeatName): void {
    const sys = this.systems;
    if (!sys) return;

    this.activeBeatLabel = beat;
    this.debugBeatLock = true;
    sys.dismissStartOverlay();
    sys.setPaused(false);
    sys.controller.physiologySim.clearOverrides();
    sys.tpCamera.clearForcedPitch();
    sys.siltSystem.clearAll();
    this.debrief.hide();
    this.outcome = 'active';
    this.lanternDyingTimer = 0;

    switch (beat) {
      case 'sunbeam': {
        this.cloudCutTriggered = false;
        this.cloudCutTimer = 0;
        this.sunIntensity = 1.0;
        this.primaryLanternBroken = false;
        sys.abyssRig.setPrimaryLanternBroken(false);
        sys.abyssRig.setTorchMode('high');
        sys.controller.setPsi(2940);

        // Wide cathedral camera framing descending player + all 3 buddies inside the sapphire sunbeam
        sys.controller.teleportTo(2.4, -20.0, 4.4);
        sys.tpCamera.yaw = 0.44;
        sys.tpCamera.pitch = -0.22;
        sys.tpCamera.setWideCinematic(1.0, true);
        sys.controller.bodyForward.set(-Math.sin(0.44), -0.2, -Math.cos(0.44)).normalize();

        this.applySunbeamBuddyFormation();
        this.syncSunVisuals(2.4);
        this.updateBuddies(0.016, 2.4);
        sys.snapRigAndCamera(false);
        break;
      }

      case 'dropoff': {
        this.cloudCutTriggered = false;
        this.sunIntensity = 0.35; // far above out of view (>60m overhead), zero glare on abyss
        this.primaryLanternBroken = false;
        sys.abyssRig.setPrimaryLanternBroken(false);
        sys.abyssRig.setTorchMode('high');
        sys.controller.setPsi(2350);
        sys.controller.physiologySim.setOverrides({ narcosis: 0.32, panic: 0.22 }, Infinity);

        // Player hovering right at the 225 ft (-68m) Drop-Off Ledge lip over floorless black oblivion
        sys.controller.teleportTo(0.2, -67.6, -32.2);
        sys.tpCamera.yaw = 0.08;
        sys.tpCamera.setForcedPitchDeg(-34);
        sys.tpCamera.setWideCinematic(0.0, true);
        sys.controller.bodyForward.set(-Math.sin(0.08), -0.15, -Math.cos(0.08)).normalize();

        // John calmly frog-kicking out past the 225 ft ledge straight down into #000000 oblivion
        // Glenn & Christine hovering at the flanks of the drop-off lip with visible torch beams
        const glenn = this.buddies[0]!;
        glenn.mode = 'ledge_watch';
        glenn.lost = false;
        glenn.root.visible = true;
        glenn.position.set(-6.4, -67.0, -31.8);
        glenn.targetPos.copy(glenn.position);
        glenn.yaw = -0.45;
        glenn.pitch = -0.42;
        glenn.torchIntensity = 1.0;

        const christine = this.buddies[1]!;
        christine.mode = 'ledge_watch';
        christine.lost = false;
        christine.root.visible = true;
        christine.position.set(5.4, -67.2, -32.4);
        christine.targetPos.copy(christine.position);
        christine.yaw = 0.52;
        christine.pitch = -0.38;
        christine.torchIntensity = 1.0;

        const john = this.buddies[2]!;
        john.mode = 'abyss_drift';
        john.lost = false;
        john.root.visible = true;
        john.position.set(-1.6, -74.0, -39.2);
        john.targetPos.set(-2.2, -110.0, -45.0);
        john.yaw = 0.14;
        john.pitch = -0.72;
        john.torchIntensity = 0.95;

        this.syncSunVisuals(5.0);
        this.updateBuddies(0.016, 5.0);
        sys.snapRigAndCamera(false);
        break;
      }

      case 'mirror': {
        this.cloudCutTriggered = true;
        this.sunIntensity = 0.0;
        this.primaryLanternBroken = false;
        sys.abyssRig.setPrimaryLanternBroken(false);
        sys.abyssRig.setTorchMode('high');
        sys.controller.setPsi(1280);
        sys.controller.physiologySim.setOverrides({ narcosis: 0.18, panic: 0.35 }, Infinity);

        // Diver just below False Mirror Ceiling Dome #1 (-23, -46.0, -16), aiming lantern UP at silver mirror
        const dome = CEILING_DOMES[0]!;
        sys.controller.teleportTo(dome.centerX + 0.6, dome.mirrorY - 3.0, dome.centerZ + 2.4);
        sys.tpCamera.yaw = 0.24;
        sys.tpCamera.setForcedPitchDeg(47);
        sys.tpCamera.setWideCinematic(0.0, true);
        sys.controller.bodyForward.set(-Math.sin(0.24), 0.35, -Math.cos(0.24)).normalize();

        // Buddies already separated/lost in the vast darkness
        for (let i = 0; i < this.buddies.length; i++) {
          const b = this.buddies[i]!;
          b.mode = 'lost';
          b.lost = true;
          b.torchIntensity = 0;
          b.root.visible = false;
        }

        this.syncSunVisuals(8.2);
        this.updateBuddies(0.016, 8.2);
        sys.snapRigAndCamera(false);
        // Push updated torch pos/dir into false mirror shader immediately
        this.falseMirrorUniforms.uTime.value = 8.2;
        this.falseMirrorUniforms.uTorchPos.value.copy(sys.abyssRig.activeTorchPos);
        this.falseMirrorUniforms.uTorchDir.value.copy(sys.abyssRig.activeTorchDir);
        this.falseMirrorUniforms.uTorchIntensity.value = 1.25;
        break;
      }

      case 'cloudcut': {
        this.cloudCutTriggered = true;
        this.sunIntensity = 0.0;
        this.primaryLanternBroken = true;
        sys.abyssRig.setPrimaryLanternBroken(true);
        sys.abyssRig.setTorchMode('backup');
        sys.controller.setPsi(360);
        sys.controller.physiologySim.setOverrides(
          { panic: 0.55, co2Load: 0.22, narcosis: 0.16, heartRateBpm: 132 },
          Infinity
        );

        // Player has dropped below Dome #1's lip, backup light ON, looking diagonally across
        // billowing silt walls toward the faint grey-blue glow of the real 1m exit hole (0, -6.8, 0)
        const playerPos = new THREE.Vector3(-21.2, -50.6, -15.2);
        sys.controller.teleportTo(playerPos.x, playerPos.y, playerPos.z);

        const toExit = new THREE.Vector3(0, -6.8, 0).sub(playerPos);
        const exitYaw = Math.atan2(-toExit.x, -toExit.z);
        sys.tpCamera.yaw = exitYaw - 0.06;
        // Look diagonally up (~40 deg effective view ray after 19 deg OTS offset -> pitch ~58 deg)
        sys.tpCamera.setForcedPitchDeg(56);
        sys.tpCamera.setWideCinematic(0.0, true);
        sys.controller.bodyForward.set(-Math.sin(exitYaw), 0.3, -Math.cos(exitYaw)).normalize();

        // Hide vanished buddies (lights extinguished in silt-out)
        for (let i = 0; i < this.buddies.length; i++) {
          const b = this.buddies[i]!;
          b.mode = 'lost';
          b.lost = true;
          b.torchIntensity = 0;
          b.root.visible = false;
        }

        this.syncSunVisuals(12.0);
        this.updateBuddies(0.016, 12.0);
        sys.snapRigAndCamera(false);

        // Spawn buddies' churning silt walls directly across the mid/lower sightline ahead of diver
        const aimFwd = new THREE.Vector3();
        sys.tpCamera.getAimDirection(aimFwd);
        const rightAxis = new THREE.Vector3(-aimFwd.z, 0, aimFwd.x).normalize();

        const wallCenterA = playerPos
          .clone()
          .addScaledVector(aimFwd, 4.2)
          .addScaledVector(rightAxis, -1.2);
        wallCenterA.y -= 1.2;
        const wallCenterB = playerPos
          .clone()
          .addScaledVector(aimFwd, 6.2)
          .addScaledVector(rightAxis, 1.6);
        wallCenterB.y -= 0.4;

        sys.siltSystem.spawnWorldBillows(wallCenterA, aimFwd, 36, 1.2, 3.8, 3.2);
        sys.siltSystem.spawnWorldBillows(wallCenterB, aimFwd, 36, 1.15, 4.4, 3.6);
        break;
      }

      case 'debrief': {
        this.cloudCutTriggered = true;
        this.sunIntensity = 0.0;
        this.primaryLanternBroken = true;
        this.outcome = 'survived';
        this.diveElapsedSec = 1122; // 18:42
        this.maxDepthFt = 228;
        sys.controller.setPsi(190);
        this.buddies[0]!.lost = true;
        this.buddies[0]!.lostReason = 'Lost in silt-out after cloud blackout';
        this.buddies[1]!.lost = true;
        this.buddies[1]!.lostReason = 'Lost in silt-out after cloud blackout';
        this.buddies[2]!.lost = true;
        this.buddies[2]!.lostReason = 'Descended past 225 ft drop-off under nitrogen narcosis';

        this.syncSunVisuals(15.0);
        this.showClinicalDebrief(true);
        sys.setPaused(true);
        break;
      }
    }
  }

  private showClinicalDebrief(survived: boolean): void {
    const sys = this.systems;
    const maxPsi = sys ? sys.controller.tank.maxPsi : 3000;
    const remPsi = sys ? Math.max(0, Math.round(sys.controller.tank.psi)) : 190;
    const usedPsi = Math.max(0, maxPsi - remPsi);

    const buddies: BuddyDebriefEntry[] = this.buddies.map((b) => ({
      name: b.name,
      status: b.lost ? 'LOST' : 'UNKNOWN',
      detail: b.lost
        ? b.lostReason
        : b.mode === 'abyss_drift'
          ? 'Last seen descending past 225 ft drop-off'
          : b.mode === 'panic_silt'
            ? 'Last seen in heavy silt cloud near rock pile'
            : 'No surface return logged at time of debrief',
    }));

    const causeOrNotes = survived
      ? this.primaryLanternBroken
        ? 'Primary lantern failed on false ceiling-dome impact; located 1m exit glow on backup light.'
        : 'Cleared cathedral cavern and ascended through 1m surface opening.'
      : (sys?.controller.physiology.causeOfDeath ?? 'Subsurface fatality — lost orientation');

    const data: ClinicalDebriefData = {
      levelCode: 'LEVEL 01',
      levelTitle: 'THE SHAFT',
      locationLine: 'MOUNT GAMBIER, SOUTH AUSTRALIA — MAY 1973',
      survived,
      outcomeHeadline: survived
        ? 'SURFACED — SOLO ESCAPE CONFIRMED'
        : `FATALITY — ${causeOrNotes.toUpperCase()}`,
      causeOrNotes,
      diveTimeSec: Math.max(12, this.diveElapsedSec),
      maxDepthFt: Math.max(this.maxDepthFt, sys?.controller.physiology.depthFt ?? 0),
      gasMixLabel: 'COMPRESSED AIR — TWIN STEEL (21% O2 / 79% N2)',
      gasUsedPsi: usedPsi,
      gasRemainingPsi: remPsi,
      maxPsi,
      buddies,
      historicalNote: HISTORICAL_NOTE_1973,
    };

    this.debrief.show(data);
  }

  // ===========================================================================
  // Geometry & Material Builders
  // ===========================================================================

  private buildMergedFalseMirrorsGeometry(): THREE.BufferGeometry {
    const parts: THREE.BufferGeometry[] = [];
    const radialSegs = 40;
    const ringSegs = 10;

    for (let dIdx = 0; dIdx < CEILING_DOMES.length; dIdx++) {
      const dome = CEILING_DOMES[dIdx]!;
      const cols = radialSegs + 1;
      const rows = ringSegs + 1;
      const vertCount = cols * rows;

      const positions = new Float32Array(vertCount * 3);
      const normals = new Float32Array(vertCount * 3);
      const radialAttr = new Float32Array(vertCount);
      const centerAttr = new Float32Array(vertCount * 3);

      for (let r = 0; r < rows; r++) {
        const frac = r / ringSegs;
        for (let c = 0; c < cols; c++) {
          const theta = c === radialSegs ? 0 : (c / radialSegs) * Math.PI * 2;
          const rx = dome.radiusX * 0.94 * frac;
          const rz = dome.radiusZ * 0.94 * frac;
          const x = dome.centerX + Math.cos(theta) * rx;
          const z = dome.centerZ + Math.sin(theta) * rz;
          // Very subtle meniscus curve hugging the dome perimeter
          const y = dome.mirrorY - frac * frac * 0.12;

          const idx = r * cols + c;
          const p3 = idx * 3;
          positions[p3] = x;
          positions[p3 + 1] = y;
          positions[p3 + 2] = z;

          normals[p3] = 0;
          normals[p3 + 1] = -1;
          normals[p3 + 2] = 0;

          radialAttr[idx] = frac;
          centerAttr[p3] = dome.centerX;
          centerAttr[p3 + 1] = dome.mirrorY;
          centerAttr[p3 + 2] = dome.centerZ;
        }
      }

      const indices = new Uint32Array(radialSegs * ringSegs * 6);
      let ptr = 0;
      for (let r = 0; r < ringSegs; r++) {
        for (let c = 0; c < radialSegs; c++) {
          const a = r * cols + c;
          const b = (r + 1) * cols + c;
          const cIdx = r * cols + (c + 1);
          const d = (r + 1) * cols + (c + 1);
          indices[ptr++] = a;
          indices[ptr++] = b;
          indices[ptr++] = cIdx;
          indices[ptr++] = b;
          indices[ptr++] = d;
          indices[ptr++] = cIdx;
        }
      }

      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      g.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
      g.setAttribute('aLocalRadial', new THREE.BufferAttribute(radialAttr, 1));
      g.setAttribute('aDomeCenter', new THREE.BufferAttribute(centerAttr, 3));
      g.setIndex(new THREE.BufferAttribute(indices, 1));
      const nonIdx = g.toNonIndexed();
      g.dispose();
      parts.push(nonIdx);
    }

    const merged = mergeGeometries(parts, false);
    for (let i = 0; i < parts.length; i++) parts[i]!.dispose();
    if (!merged) {
      throw new Error('Failed to merge FalseMirrorCeilings geometry');
    }
    return merged;
  }

  private buildSunbeamGeometry(): THREE.BufferGeometry {
    const buildShell = (
      topR: number,
      botR: number,
      topY: number,
      botY: number,
      weight: number
    ): THREE.BufferGeometry => {
      const height = topY - botY;
      const g = new THREE.CylinderGeometry(topR, botR, height, 36, 18, true);
      g.translate(0, (topY + botY) * 0.5, 0);
      const nonIdx = g.index ? g.toNonIndexed() : g;
      if (nonIdx !== g) g.dispose();

      const posAttr = nonIdx.getAttribute('position') as THREE.BufferAttribute;
      const count = posAttr.count;
      const weights = new Float32Array(count);
      const heightTs = new Float32Array(count);
      for (let i = 0; i < count; i++) {
        weights[i] = weight;
        heightTs[i] = THREE.MathUtils.clamp((topY - posAttr.getY(i)) / height, 0, 1);
      }
      nonIdx.setAttribute('aShellWeight', new THREE.BufferAttribute(weights, 1));
      nonIdx.setAttribute('aHeightT', new THREE.BufferAttribute(heightTs, 1));
      return nonIdx;
    };

    // 3 nested volumetric sapphire shafts merged into 1 draw call
    const core = buildShell(0.56, 5.2, -1.5, -42.0, 0.34);
    const mid = buildShell(0.76, 9.6, -2.5, -45.5, 0.22);
    const halo = buildShell(1.05, 15.2, -5.5, -48.0, 0.12);
    const merged = mergeGeometries([core, mid, halo], false);
    core.dispose();
    mid.dispose();
    halo.dispose();
    if (!merged) {
      throw new Error('Failed to merge NoonSapphireSunbeam geometry');
    }
    return merged;
  }

  private buildSunDustMesh(): THREE.InstancedMesh {
    const count = 480;
    const quad = new THREE.PlaneGeometry(1, 1);
    const offsets = new Float32Array(count * 3);
    const seeds = new Float32Array(count * 3);

    let rng = 573921;
    const nextRand = (): number => {
      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
      return rng / 4294967295;
    };

    for (let i = 0; i < count; i++) {
      const i3 = i * 3;
      offsets[i3] = nextRand();
      offsets[i3 + 1] = nextRand() * 36.0;
      offsets[i3 + 2] = nextRand();
      seeds[i3] = nextRand();
      seeds[i3 + 1] = nextRand();
      seeds[i3 + 2] = nextRand();
    }

    quad.setAttribute('aOffset', new THREE.InstancedBufferAttribute(offsets, 3));
    quad.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds, 3));

    const mat = new THREE.ShaderMaterial({
      vertexShader: SUN_DUST_VERT,
      fragmentShader: SUN_DUST_FRAG,
      uniforms: this.sunDustUniforms,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
    });

    const mesh = new THREE.InstancedMesh(quad, mat, count);
    mesh.name = 'SunbeamGodRayDust';
    mesh.frustumCulled = false;
    mesh.renderOrder = 4;
    const id = new THREE.Matrix4();
    for (let i = 0; i < count; i++) {
      mesh.setMatrixAt(i, id);
    }
    mesh.instanceMatrix.needsUpdate = true;
    return mesh;
  }

  private buildExitGlowMesh(): THREE.Mesh {
    // 1) Luminous skylight disc right at the cathedral throat lip (0, -6.9, 0)
    const discRaw = new THREE.PlaneGeometry(3.2, 3.2);
    discRaw.rotateX(Math.PI / 2); // Faces downward (-Y)
    discRaw.translate(0, -6.9, 0);
    const disc = discRaw.toNonIndexed();
    discRaw.dispose();
    const discRole = new Float32Array(disc.getAttribute('position').count);
    discRole.fill(0.0);
    disc.setAttribute('aGlowRole', new THREE.BufferAttribute(discRole, 1));

    // 2) Subtle diffused water halo cone hanging 6.5m below the 1m exit throat
    const coneRaw = new THREE.CylinderGeometry(0.9, 3.6, 7.0, 24, 4, true);
    coneRaw.translate(0, -10.3, 0);
    const cone = coneRaw.toNonIndexed();
    coneRaw.dispose();
    const coneRole = new Float32Array(cone.getAttribute('position').count);
    coneRole.fill(1.0);
    cone.setAttribute('aGlowRole', new THREE.BufferAttribute(coneRole, 1));

    const merged = mergeGeometries([disc, cone], false);
    disc.dispose();
    cone.dispose();
    if (!merged) {
      throw new Error('Failed to build ExitGlow geometry');
    }

    const mat = new THREE.ShaderMaterial({
      vertexShader: EXIT_GLOW_VERT,
      fragmentShader: EXIT_GLOW_FRAG,
      uniforms: this.exitGlowUniforms,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      fog: false,
    });

    const mesh = new THREE.Mesh(merged, mat);
    mesh.name = 'RealExitHoleGlow';
    mesh.renderOrder = 4;
    return mesh;
  }

  private buildBuddyBeamGeometry(): THREE.BufferGeometry {
    const buildCone = (apexR: number, farR: number, len: number): THREE.BufferGeometry => {
      const g = new THREE.CylinderGeometry(apexR, farR, len, 18, 6, true);
      g.translate(0, -len * 0.5, 0);
      g.rotateX(Math.PI / 2);
      const nonIdx = g.toNonIndexed();
      g.dispose();
      const role = new Float32Array(nonIdx.getAttribute('position').count);
      role.fill(0.0);
      nonIdx.setAttribute('aPartRole', new THREE.BufferAttribute(role, 1));
      return nonIdx;
    };

    const innerCone = buildCone(0.04, 1.55, 16.5);
    const outerCone = buildCone(0.06, 3.15, 18.0);

    // Small glowing lens disc at torch apex (z = 0)
    const lensRaw = new THREE.PlaneGeometry(0.28, 0.28);
    const lens = lensRaw.toNonIndexed();
    lensRaw.dispose();
    const lensRole = new Float32Array(lens.getAttribute('position').count);
    lensRole.fill(1.0);
    lens.setAttribute('aPartRole', new THREE.BufferAttribute(lensRole, 1));

    const merged = mergeGeometries([innerCone, outerCone, lens], false);
    innerCone.dispose();
    outerCone.dispose();
    lens.dispose();
    if (!merged) {
      throw new Error('Failed to build BuddyBeam geometry');
    }
    return merged;
  }

  private buildBuddies(template: THREE.Group): void {
    const tex = getSharedDiverTextures();

    // Shared materials reused across all 3 buddies to minimize shader switches & memory
    const sharedObjectsMat = new THREE.MeshStandardMaterial({
      color: 0x5c646c,
      roughness: 0.84,
      metalness: 0.14,
    });
    const sharedMaskMat = new THREE.MeshStandardMaterial({
      color: 0x8ea4b0,
      roughness: 0.24,
      metalness: 0.15,
    });
    const sharedHardwareMat = new THREE.MeshStandardMaterial({
      color: 0xa4b0ba,
      roughness: 0.28,
      metalness: 0.86,
      normalMap: tex.steelNormal,
      normalScale: new THREE.Vector2(0.35, 0.35),
    });

    const sharedActiveUniform = { value: 1.0 };
    applyBuddyVisibilityShader(sharedObjectsMat, this.sharedBuddySunUniform, sharedActiveUniform, 0.24, 0.42);
    applyBuddyVisibilityShader(sharedMaskMat, this.sharedBuddySunUniform, sharedActiveUniform, 0.44, 0.56);
    applyBuddyVisibilityShader(sharedHardwareMat, this.sharedBuddySunUniform, sharedActiveUniform, 0.32, 0.38);

    for (let i = 0; i < BUDDY_PALETTES.length; i++) {
      const pal = BUDDY_PALETTES[i]!;
      const cloned = cloneSkeleton(template);
      const torchOnUniform = { value: 1.0 };

      const root = new THREE.Group();
      root.name = `BuddyDiver_${pal.name}`;
      cloned.position.set(0, 0, 0.27);
      root.add(cloned);

      const getBone = (name: string): THREE.Bone => {
        const obj = cloned.getObjectByName(name);
        if (!obj || !(obj as THREE.Bone).isBone) {
          throw new Error(`Buddy clone missing bone "${name}"`);
        }
        const b = obj as THREE.Bone;
        b.quaternion.identity();
        b.scale.set(1, 1, 1);
        return b;
      };

      const bones: BuddyBones = {
        torsoPivot: getBone('TorsoPivot'),
        headPivot: getBone('HeadPivot'),
        rightShoulder: getBone('RightShoulder'),
        rightElbow: getBone('RightElbow'),
        leftShoulder: getBone('LeftShoulder'),
        leftElbow: getBone('LeftElbow'),
        leftHip: getBone('LeftHip'),
        leftKnee: getBone('LeftKnee'),
        leftAnkle: getBone('LeftAnkle'),
        rightHip: getBone('RightHip'),
        rightKnee: getBone('RightKnee'),
        rightAnkle: getBone('RightAnkle'),
      };
      bones.headPivot.position.y += 0.018;
      bones.headPivot.scale.setScalar(1.07);

      // Attach torch tip anchor to buddy's right hand
      const torchAnchor = new THREE.Object3D();
      torchAnchor.position.set(0.04, 0.0, -0.44);
      bones.rightElbow.add(torchAnchor);

      // Subtle per-buddy tint on body/hood and brushed steel tanks; share geometry & hardware mats
      cloned.traverse((obj) => {
        const mesh = obj as THREE.SkinnedMesh;
        if (!mesh.isMesh) return;
        mesh.frustumCulled = false;
        mesh.castShadow = false;
        mesh.receiveShadow = false;

        const srcMat = mesh.material as THREE.MeshStandardMaterial;
        if (!srcMat || !srcMat.isMeshStandardMaterial) return;

        switch (srcMat.name) {
          case 'Eyes':
          case 'plastic':
            // Invisible at buddy distances; hiding saves 6 draw calls & 24k skinned verts
            mesh.visible = false;
            break;
          case 'Diver_Body': {
            const bodyMat = srcMat.clone();
            bodyMat.color.setHex(pal.bodyTintHex);
            applyBuddyVisibilityShader(
              bodyMat,
              this.sharedBuddySunUniform,
              torchOnUniform,
              0.38,
              0.68
            );
            mesh.material = bodyMat;
            break;
          }
          case 'Diver_Tanks': {
            const tankMat = srcMat.clone();
            tankMat.color.setHex(pal.tankHex);
            tankMat.metalness = 0.82;
            tankMat.roughness = 1.0;
            tankMat.roughnessMap = tex.steelRoughness;
            tankMat.normalMap = tex.steelNormal;
            tankMat.normalScale.set(0.75, 0.75);
            applyBuddyVisibilityShader(
              tankMat,
              this.sharedBuddySunUniform,
              torchOnUniform,
              0.42,
              0.52
            );
            mesh.material = tankMat;
            break;
          }
          case 'Diver_TankHardware':
            mesh.material = sharedHardwareMat;
            break;
          case 'Diver_Objects':
            mesh.material = sharedObjectsMat;
            break;
          case 'Diving_Mask':
            mesh.material = sharedMaskMat;
            break;
          default:
            break;
        }
      });

      this.group.add(root);
      this.depthPrePassHideList.push(root);

      this.buddies.push({
        name: pal.name,
        root,
        bones,
        torchAnchor,
        position: new THREE.Vector3(),
        targetPos: new THREE.Vector3(),
        yaw: 0,
        pitch: -0.25,
        roll: 0,
        mode: 'descend',
        phaseOffset: pal.phaseOffset,
        torchIntensity: 1.0,
        siltCooldown: 0,
        panicTimer: 0,
        lost: false,
        lostReason: 'Lost in cavern',
        torchOnUniform,
      });
    }
  }

  private applySunbeamBuddyFormation(): void {
    // All 3 buddies descending gracefully alongside the player inside the sapphire sunbeam column
    const glenn = this.buddies[0]!;
    glenn.mode = 'descend';
    glenn.lost = false;
    glenn.root.visible = true;
    glenn.position.set(-2.6, -21.8, 0.4);
    glenn.targetPos.set(-3.5, -33.5, -3.5);
    glenn.yaw = -0.35;
    glenn.pitch = -0.34;
    glenn.torchIntensity = 1.0;

    const christine = this.buddies[1]!;
    christine.mode = 'descend';
    christine.lost = false;
    christine.root.visible = true;
    christine.position.set(1.2, -23.6, -2.2);
    christine.targetPos.set(3.2, -34.2, -5.0);
    christine.yaw = 0.48;
    christine.pitch = -0.32;
    christine.torchIntensity = 1.0;

    const john = this.buddies[2]!;
    john.mode = 'descend';
    john.lost = false;
    john.root.visible = true;
    john.position.set(-1.1, -26.8, -4.4);
    john.targetPos.set(-1.2, -40.0, -14.0);
    john.yaw = 0.12;
    john.pitch = -0.42;
    john.torchIntensity = 1.0;
  }

  private stepBuddyNarrative(dt: number, playerPos: THREE.Vector3, playerDepthFt: number): void {
    const glenn = this.buddies[0]!;
    const christine = this.buddies[1]!;
    const john = this.buddies[2]!;

    // Trigger Drop-Off choreography once player descends past the rock pile toward the -Z abyss ledge
    if (
      !this.debugBeatLock &&
      (playerDepthFt > 165 || playerPos.z < -18.0) &&
      john.mode === 'descend'
    ) {
      john.mode = 'abyss_drift';
      john.targetPos.set(-2.0, -118.0, -46.0);
      if (!this.cloudCutTriggered) {
        glenn.mode = 'ledge_watch';
        glenn.targetPos.set(-6.5, -66.5, -28.5);
        christine.mode = 'ledge_watch';
        christine.targetPos.set(5.5, -66.8, -29.0);
      }
    }

    for (let i = 0; i < this.buddies.length; i++) {
      const b = this.buddies[i]!;
      if (b.mode === 'lost') {
        b.torchIntensity = Math.max(0, b.torchIntensity - dt * 0.65);
        if (b.torchIntensity <= 0.01) {
          b.root.visible = false;
        }
        continue;
      }

      if (b.mode === 'descend') {
        // Gentle descent alongside the player toward the 118 ft rock pile
        const toTarget = this.tmpVecA.subVectors(b.targetPos, b.position);
        const dist = toTarget.length();
        if (dist > 0.6) {
          toTarget.multiplyScalar(Math.min(dist, 0.72 * dt) / dist);
          b.position.add(toTarget);
        }
      } else if (b.mode === 'ledge_watch') {
        const toTarget = this.tmpVecA.subVectors(b.targetPos, b.position);
        const dist = toTarget.length();
        if (dist > 0.5) {
          toTarget.multiplyScalar(Math.min(dist, 1.35 * dt) / dist);
          b.position.add(toTarget);
        }
      } else if (b.mode === 'abyss_drift') {
        // John calmly frog-kicks past the 225 ft ledge straight down into black oblivion
        if (!this.debugBeatLock) {
          b.position.y -= 1.05 * dt;
          b.position.z -= 0.78 * dt;
          b.pitch = -0.74;
          if (b.position.y < -108.0) {
            b.mode = 'lost';
            b.lost = true;
            b.lostReason = 'Descended past 225 ft drop-off under nitrogen narcosis';
          }
        }
      } else if (b.mode === 'panic_silt') {
        // Glenn & Christine panic flutter-kick near the silt floor, spawning huge silt walls, then vanish
        b.panicTimer += dt;
        const jitterAngle = b.panicTimer * 1.9 + b.phaseOffset;
        b.yaw += Math.sin(jitterAngle * 1.6) * 0.9 * dt;
        b.pitch = -0.15 + Math.cos(jitterAngle * 2.1) * 0.25;
        b.position.x += Math.cos(jitterAngle) * 0.65 * dt;
        b.position.z += Math.sin(jitterAngle) * 0.65 * dt;

        b.siltCooldown -= dt;
        if (b.siltCooldown <= 0 && this.systems) {
          b.siltCooldown = 0.42;
          this.tmpVecA.copy(b.position);
          this.tmpVecA.y -= 0.9;
          this.tmpVecB.set(-Math.sin(b.yaw), 0.15, -Math.cos(b.yaw));
          this.systems.siltSystem.spawnWorldBillows(this.tmpVecA, this.tmpVecB, 10, 1.2, 0.2, 2.2);
        }

        if (b.panicTimer > 7.5) {
          b.mode = 'lost';
          b.lost = true;
          b.lostReason = 'Lost in silt-out following cloud blackout';
        }
      }
    }
  }

  private updateBuddies(dt: number, elapsedSec: number): void {
    this.buddyBeamUniforms.uTime.value = elapsedSec;
    this.sharedBuddySunUniform.value = this.sunIntensity;

    for (let i = 0; i < this.buddies.length; i++) {
      const b = this.buddies[i]!;
      b.torchOnUniform.value = b.torchIntensity;

      if (!b.root.visible) {
        this.buddyBeamIntensityArr[i] = 0;
        this.tmpMat.makeScale(0, 0, 0);
        this.buddyBeamsMesh.setMatrixAt(i, this.tmpMat);
        continue;
      }

      const t = elapsedSec + b.phaseOffset;
      const isPanic = b.mode === 'panic_silt';
      const isSlowFrog = b.mode === 'descend' || b.mode === 'abyss_drift';

      // Subtle buoyancy bob
      const bobY = Math.sin(t * (isPanic ? 1.45 : 0.85)) * (isPanic ? 0.09 : 0.08);
      b.root.position.set(b.position.x, b.position.y + bobY, b.position.z);

      const rollSway = isPanic
        ? Math.cos(t * 1.9) * 0.12
        : Math.sin(t * 0.62) * 0.05;
      this.tmpEuler.set(b.pitch + 0.22, b.yaw, b.roll + rollSway, 'YXZ');
      b.root.quaternion.setFromEuler(this.tmpEuler);

      // Head looks slightly forward along travel direction
      b.bones.headPivot.rotation.set(0.55 + Math.sin(t * 0.7) * 0.05, Math.sin(t * 0.45) * 0.12, 0);

      // Right arm holds dive torch steady ahead (or sweeps urgently during panic)
      const beamSweepY = isPanic ? Math.sin(t * 1.9) * 0.30 : Math.sin(t * 0.55) * 0.14;
      const beamSweepX = isPanic
        ? -0.04 + Math.cos(t * 1.65) * 0.22
        : -0.06 + Math.cos(t * 0.48) * 0.08;
      b.bones.rightShoulder.rotation.set(beamSweepX, beamSweepY, 0);
      b.bones.rightElbow.rotation.set(0.06, 0.05, 0);

      // Left arm in trim (or distressed bracing/reaching during panic)
      if (isPanic) {
        b.bones.leftShoulder.rotation.set(
          -0.1 + Math.sin(t * 2.4) * 0.28,
          0.55 + Math.cos(t * 1.9) * 0.18,
          0
        );
        b.bones.leftElbow.rotation.set(0.45 + Math.sin(t * 2.2) * 0.16, 0.12, 0);
      } else {
        b.bones.leftShoulder.rotation.set(-0.18 + Math.cos(t * 0.8) * 0.04, 0.16, 0);
        b.bones.leftElbow.rotation.set(0.24, -0.32, 0);
      }

      // Legs: controlled frog-kick vs distressed (~1.1 Hz) flutter-kick
      if (isPanic) {
        const fl = Math.sin(t * 6.9);
        const flCos = Math.cos(t * 6.9);
        b.bones.leftHip.rotation.set(0.54 + fl * 0.24, -0.04, 0);
        b.bones.leftKnee.rotation.set(-0.08 - Math.max(0, -fl) * 0.24, 0, 0);
        b.bones.leftAnkle.rotation.set(0.42 + flCos * 0.22, 0, 0);

        b.bones.rightHip.rotation.set(0.54 - fl * 0.24, 0.04, 0);
        b.bones.rightKnee.rotation.set(-0.08 - Math.max(0, fl) * 0.24, 0, 0);
        b.bones.rightAnkle.rotation.set(0.42 - flCos * 0.22, 0, 0);
      } else {
        const frogCycle = (t * (isSlowFrog ? 0.52 : 0.38)) % 1.0;
        const spread = frogCycle < 0.45 ? Math.sin((frogCycle / 0.45) * Math.PI) : 0;
        const hipX = 0.38 + spread * 0.12;
        const hipY = 0.04 + spread * 0.48;
        const kneeX = -0.26 - spread * 0.56;
        const ankleX = 0.22 + (frogCycle > 0.32 && frogCycle < 0.55 ? 0.32 : -0.1 * spread);

        b.bones.leftHip.rotation.set(hipX, -hipY, -spread * 0.22);
        b.bones.leftKnee.rotation.set(kneeX, 0, 0);
        b.bones.leftAnkle.rotation.set(ankleX, -spread * 0.42, 0);

        b.bones.rightHip.rotation.set(hipX, hipY, spread * 0.22);
        b.bones.rightKnee.rotation.set(kneeX, 0, 0);
        b.bones.rightAnkle.rotation.set(ankleX, spread * 0.42, 0);
      }

      // Update world matrix & sync this buddy's beam instance transform
      b.root.updateMatrixWorld(true);
      b.torchAnchor.getWorldPosition(this.tmpVecA);
      b.torchAnchor.getWorldQuaternion(this.tmpQuat);
      this.tmpScale.set(1, 1, 1);
      this.tmpMat.compose(this.tmpVecA, this.tmpQuat, this.tmpScale);
      this.buddyBeamsMesh.setMatrixAt(i, this.tmpMat);

      // Subtle 1970s torch flicker on buddy beams
      const flick = b.torchIntensity * (0.94 + 0.06 * Math.sin(t * 9.3 + i * 2.1));
      this.buddyBeamIntensityArr[i] = Math.max(0, flick);
    }

    this.buddyBeamsMesh.instanceMatrix.needsUpdate = true;
    this.buddyBeamIntensityAttr.needsUpdate = true;
    void dt;
  }

  private syncSunVisuals(elapsedSec: number): void {
    const active = this.sunIntensity > 0.002;
    this.sunbeamMesh.visible = active;
    this.sunDustMesh.visible = active;
    this.sunSpotLight.visible = active;
    this.sunSpotLight.intensity = 6800 * this.sunIntensity;

    this.sunbeamUniforms.uIntensity.value = this.sunIntensity;
    this.sunbeamUniforms.uTime.value = elapsedSec;
    this.sunDustUniforms.uIntensity.value = this.sunIntensity;
    this.sunDustUniforms.uTime.value = elapsedSec;
    this.exitGlowUniforms.uSunIntensity.value = this.sunIntensity;
    this.exitGlowUniforms.uTime.value = elapsedSec;
  }

  private findContainingDome(pos: THREE.Vector3): number {
    for (let i = 0; i < CEILING_DOMES.length; i++) {
      const d = CEILING_DOMES[i]!;
      const lipY = d.mirrorY - d.lipDrop;
      if (pos.y < lipY - 0.5 || pos.y > d.mirrorY + d.crownHeight + 0.5) continue;
      const nx = (pos.x - d.centerX) / d.radiusX;
      const nz = (pos.z - d.centerZ) / d.radiusZ;
      if (nx * nx + nz * nz <= 1.0) {
        return i;
      }
    }
    return -1;
  }

  public dispose(): void {
    this.debrief.dispose();
  }
}
