import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { GasMix, LevelConfig, M4BeatId, TaoState } from '../types';
import type { CaveCollider } from '../core/CaveCollider';
import type { DiveController } from '../core/DiveController';
import type { ThirdPersonCamera } from '../core/ThirdPersonCamera';
import type { DiverRig } from '../character/DiverRig';
import type { DiverAnimator } from '../character/DiverAnimator';
import type { DiegeticGearDisplay } from '../character/DiegeticGearDisplay';
import type { AbyssSceneRig } from '../rendering/AbyssSceneRig';
import { getSharedDiverTextures } from '../character/DiverTextures';
import { GuideLineSystem } from '../systems/GuideLineSystem';
import { BuddyAI } from '../ai/BuddyAI';
import { JiudanEnding, type JiudanEndingBranch } from './JiudanEnding';

export const LEVEL2_CONFIG: LevelConfig = {
  id: 'm4-jiudan-north',
  name: 'Jiudan North',
  year: 2014,
  location: 'Guangxi, China',
  fogColor: 0x050807,
  fogDensity: 0.165,
  startDepthMeters: 134.0, // ~440 ft descending beside white guide line
  maxDepthMeters: 170.0,   // 557 ft
  wristDisplayStyle: 'lcd',
};

// Technical cave gas mixes for Jiudan North (safe ppO2 at 538 ft -> staged mixes at 246 ft / 187 ft)
const GAS_DEEP_TRIMIX: GasMix = { name: 'TRIMIX', o2: 0.08, n2: 0.22, he: 0.70 };
const GAS_STAGE_246: GasMix = { name: 'HELIAIR', o2: 0.16, n2: 0.44, he: 0.40 };
const GAS_STAGE_187: GasMix = { name: 'DECO_50', o2: 0.21, n2: 0.44, he: 0.35 };

// Key depths in meters (1m = 3.28084 ft)
const DEPTH_DEPOT_187_M = -57.0;     // 187 ft upper staged depot + support diver handoff
const DEPTH_DEPOT_246_M = -75.0;     // 246 ft lower staged tank depot
const DEPTH_DRIFT_296_M = -90.2;     // 296 ft Tao hypercapnia silent drift
const DEPTH_OVERHANG_393_M = -119.8; // 393 ft low rock overhang & Tao Out-of-Air neck signal
const DEPTH_MURK_START_M = -134.0;   // ~440 ft descent start
const DEPTH_SNAP_ANCHOR_M = -156.6;  // ~514 ft upper anchor where broken Verlet rope hangs
const DEPTH_LINE_END_525_M = -160.0; // 525 ft permanent white line terminus
const DEPTH_REEL_538_M = -164.0;     // 538 ft temporary reel push (+13 ft past line end)

// Deterministic 3D value noise helpers for procedural wet scalloped Guangxi karst rock
function hash3(ix: number, iy: number, iz: number): number {
  let n = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(iz, 2147483647);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function fade(t: number): number {
  return t * t * t * (t * (t * 6 - 15) + 10);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function valueNoise3D(x: number, y: number, z: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  const fx = fade(x - ix);
  const fy = fade(y - iy);
  const fz = fade(z - iz);

  const n000 = hash3(ix, iy, iz);
  const n100 = hash3(ix + 1, iy, iz);
  const n010 = hash3(ix, iy + 1, iz);
  const n110 = hash3(ix + 1, iy + 1, iz);
  const n001 = hash3(ix, iy, iz + 1);
  const n101 = hash3(ix + 1, iy, iz + 1);
  const n011 = hash3(ix, iy + 1, iz + 1);
  const n111 = hash3(ix + 1, iy + 1, iz + 1);

  const nx00 = lerp(n000, n100, fx);
  const nx10 = lerp(n010, n110, fx);
  const nx01 = lerp(n001, n101, fx);
  const nx11 = lerp(n011, n111, fx);

  return lerp(lerp(nx00, nx10, fy), lerp(nx01, nx11, fy), fz) * 2.0 - 1.0;
}

function fbm3D(x: number, y: number, z: number, octaves: number): number {
  let value = 0;
  let amp = 0.5;
  let freq = 1.0;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    value += amp * valueNoise3D(x * freq, y * freq, z * freq);
    norm += amp;
    freq *= 2.05;
    amp *= 0.48;
  }
  return value / norm;
}

function angleDiff(a: number, b: number): number {
  let d = a - b;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

/**
 * Generates seamless 512x512 wet scalloped karst limestone PBR textures:
 * - Albedo: damp dark Guangxi olive-slate limestone with warm wet mineral seams
 * - Normal: phreatic water-carved scallops + horizontal karst strata fractures
 * - Roughness: low roughness (0.24..0.46) on slick wet scalloped faces, higher in dusty seams
 */
function createWetKarstTextures(): {
  map: THREE.CanvasTexture;
  normalMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
} {
  const size = 512;
  const heights = new Float32Array(size * size);

  const albedoCanvas = document.createElement('canvas');
  albedoCanvas.width = size;
  albedoCanvas.height = size;
  const aCtx = albedoCanvas.getContext('2d')!;
  const aImg = aCtx.createImageData(size, size);

  const normalCanvas = document.createElement('canvas');
  normalCanvas.width = size;
  normalCanvas.height = size;
  const nCtx = normalCanvas.getContext('2d')!;
  const nImg = nCtx.createImageData(size, size);

  const roughCanvas = document.createElement('canvas');
  roughCanvas.width = size;
  roughCanvas.height = size;
  const rCtx = roughCanvas.getContext('2d')!;
  const rImg = rCtx.createImageData(size, size);

  const twoPi = Math.PI * 2;
  for (let py = 0; py < size; py++) {
    const v = py / size;
    const ay = v * twoPi;
    const cy = Math.cos(ay);
    const sy = Math.sin(ay);

    for (let px = 0; px < size; px++) {
      const u = px / size;
      const ax = u * twoPi;
      const cx = Math.cos(ax);
      const sx = Math.sin(ax);

      // Phreatic karst scallops: crisp overlapping spoon-shaped water-carved pockets
      const warp = valueNoise3D(cx * 2.1, cy * 2.1 + sy * 1.4, sx * 2.1) * 0.72;
      const scallopA = Math.abs(Math.sin((u * 5.0 + warp * 0.35) * Math.PI) * Math.sin((v * 7.0 + warp * 0.45) * Math.PI));
      const scallopB = Math.abs(Math.sin((u * 8.0 - v * 3.0 + warp * 0.5) * Math.PI) * Math.cos((v * 11.0 + warp * 0.4) * Math.PI));
      // Sharpened scalloped ridges framing smooth hollowed spoon faces
      const scallopRidge = Math.pow(1.0 - scallopA, 2.2) * 0.24 + Math.pow(1.0 - scallopB, 2.6) * 0.14;

      const strata = Math.sin(v * twoPi * 6.0 + warp * 2.1) * 0.14;
      const seam = 1.0 - Math.min(1.0, Math.abs(Math.sin(v * twoPi * 4.0 + warp * 1.8)) * 7.2);
      const grain = valueNoise3D(cx * 9.0 + 3.1, cy * 11.0 - sx * 4.0, sx * 9.0 + sy * 4.0) * 0.11;
      const fine = valueNoise3D(cx * 18.0 - sy * 5.0, cy * 18.0 + sx * 5.0, sx * 18.0) * 0.06;
      const wetRunoff = valueNoise3D(cx * 5.0 + 1.2, cy * 1.4 - 2.3, sx * 5.0 + 3.7) * 0.5 + 0.5;

      const h = Math.max(0, Math.min(1, 0.46 + scallopRidge + strata + grain + fine - seam * 0.18));
      heights[py * size + px] = h;

      const idx = (py * size + px) * 4;
      // Rich wet Guangxi karst tones: damp olive-brown-grey limestone + subtle calcite crest highlight
      const shade = 0.66 + h * 0.52 - seam * 0.22;
      const crest = Math.max(0, scallopRidge - 0.12) * 58;
      const runoffTint = wetRunoff * 14;
      aImg.data[idx] = Math.max(0, Math.min(255, Math.round(168 * shade + crest + runoffTint * 0.8)));
      aImg.data[idx + 1] = Math.max(0, Math.min(255, Math.round(162 * shade + crest * 0.92 + runoffTint * 0.65)));
      aImg.data[idx + 2] = Math.max(0, Math.min(255, Math.round(138 * shade + crest * 0.72 + runoffTint * 0.35)));
      aImg.data[idx + 3] = 255;

      // Wet PBR roughness: low roughness (0.24..0.46) across slick water-polished scallop faces,
      // rougher (0.62..0.76) inside sediment-filled seams & pits
      const roughVal = Math.max(
        0.24,
        Math.min(0.78, 0.44 - wetRunoff * 0.15 - scallopA * 0.08 + seam * 0.28 + (1.0 - h) * 0.08)
      );
      const rByte = Math.round(roughVal * 255);
      rImg.data[idx] = rByte;
      rImg.data[idx + 1] = rByte;
      rImg.data[idx + 2] = rByte;
      rImg.data[idx + 3] = 255;
    }
  }

  const strength = 3.4;
  for (let py = 0; py < size; py++) {
    const ym1 = (py - 1 + size) % size;
    const yp1 = (py + 1) % size;
    for (let px = 0; px < size; px++) {
      const xm1 = (px - 1 + size) % size;
      const xp1 = (px + 1) % size;

      const tl = heights[ym1 * size + xm1]!;
      const t = heights[ym1 * size + px]!;
      const tr = heights[ym1 * size + xp1]!;
      const l = heights[py * size + xm1]!;
      const r = heights[py * size + xp1]!;
      const bl = heights[yp1 * size + xm1]!;
      const b = heights[yp1 * size + px]!;
      const br = heights[yp1 * size + xp1]!;

      const dx = (tr + 2 * r + br - (tl + 2 * l + bl)) * strength;
      const dy = (bl + 2 * b + br - (tl + 2 * t + tr)) * strength;
      const dz = 1.0;
      const invLen = 1.0 / Math.hypot(dx, dy, dz);

      const idx = (py * size + px) * 4;
      nImg.data[idx] = Math.round((-dx * invLen * 0.5 + 0.5) * 255);
      nImg.data[idx + 1] = Math.round((-dy * invLen * 0.5 + 0.5) * 255);
      nImg.data[idx + 2] = Math.round((dz * invLen * 0.5 + 0.5) * 255);
      nImg.data[idx + 3] = 255;
    }
  }

  aCtx.putImageData(aImg, 0, 0);
  nCtx.putImageData(nImg, 0, 0);
  rCtx.putImageData(rImg, 0, 0);

  const map = new THREE.CanvasTexture(albedoCanvas);
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(4, 52);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;

  const normalMap = new THREE.CanvasTexture(normalCanvas);
  normalMap.wrapS = THREE.RepeatWrapping;
  normalMap.wrapT = THREE.RepeatWrapping;
  normalMap.repeat.set(4, 52);
  normalMap.anisotropy = 4;

  const roughnessMap = new THREE.CanvasTexture(roughCanvas);
  roughnessMap.wrapS = THREE.RepeatWrapping;
  roughnessMap.wrapT = THREE.RepeatWrapping;
  roughnessMap.repeat.set(4, 52);
  roughnessMap.anisotropy = 4;

  return { map, normalMap, roughnessMap };
}

function prepForMerge(
  geo: THREE.BufferGeometry,
  matrix?: THREE.Matrix4
): THREE.BufferGeometry {
  const nonIdx = geo.index ? geo.toNonIndexed() : geo.clone();
  if (matrix) nonIdx.applyMatrix4(matrix);
  const keep = new Set(['position', 'normal', 'uv']);
  for (const k of Object.keys(nonIdx.attributes)) {
    if (!keep.has(k)) nonIdx.deleteAttribute(k);
  }
  if (!nonIdx.getAttribute('normal')) nonIdx.computeVertexNormals();
  if (!nonIdx.getAttribute('uv')) {
    const c = nonIdx.getAttribute('position').count;
    nonIdx.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(c * 2), 2));
  }
  geo.dispose();
  return nonIdx;
}

interface SpineFrame {
  t: number;
  pos: THREE.Vector3;
  tangent: THREE.Vector3;
  normal: THREE.Vector3;   // roughly +X (diver right)
  binormal: THREE.Vector3; // roughly +Z (behind diver)
}

/**
 * Computes twist-free parallel-transport (Bishop) frames along the steep winding karst spine.
 */
function buildSpineFrames(curve: THREE.CatmullRomCurve3, segments: number): SpineFrame[] {
  const frames: SpineFrame[] = [];
  const t0 = curve.getTangent(0).normalize();
  // Seed initial normal roughly along +X orthogonalized to t0
  const n0 = new THREE.Vector3(1, 0, 0).addScaledVector(t0, -t0.x).normalize();
  const b0 = new THREE.Vector3().crossVectors(t0, n0).normalize();

  frames.push({
    t: 0,
    pos: curve.getPoint(0),
    tangent: t0,
    normal: n0,
    binormal: b0,
  });

  const rotAxis = new THREE.Vector3();
  const qStep = new THREE.Quaternion();

  for (let i = 1; i <= segments; i++) {
    const t = i / segments;
    const prev = frames[i - 1]!;
    const pos = curve.getPoint(t);
    const tangent = curve.getTangent(t).normalize();

    const normal = prev.normal.clone();
    rotAxis.crossVectors(prev.tangent, tangent);
    const axisLen = rotAxis.length();
    if (axisLen > 1e-6) {
      rotAxis.multiplyScalar(1 / axisLen);
      const angle = Math.acos(THREE.MathUtils.clamp(prev.tangent.dot(tangent), -1, 1));
      qStep.setFromAxisAngle(rotAxis, angle);
      normal.applyQuaternion(qStep);
    }
    // Re-orthonormalize
    normal.addScaledVector(tangent, -normal.dot(tangent)).normalize();
    const binormal = new THREE.Vector3().crossVectors(tangent, normal).normalize();

    frames.push({ t, pos, tangent, normal, binormal });
  }
  return frames;
}

interface BuiltKarstWorld {
  group: THREE.Group;
  shaftMesh: THREE.Mesh;
  stagedTanksMesh: THREE.Mesh;
  stagedHardwareMesh: THREE.Mesh;
  colliderMeshes: THREE.Mesh[];
  spineFrames: SpineFrame[];
  guideControlPoints: THREE.Vector3[];
  reelEndPoint: THREE.Vector3;
  depot246World: THREE.Vector3;
  depot187World: THREE.Vector3;
}

function buildJiudanKarstGeometry(): BuiltKarstWorld {
  // Steep winding karst conduit descending from -2m down to 557 ft (-170m) and fading pitch-black to -176m
  const spineControlPoints = [
    new THREE.Vector3(0.0, -2.0, 0.0),
    new THREE.Vector3(1.6, -24.0, -3.8),
    new THREE.Vector3(3.6, -46.0, -8.2),
    new THREE.Vector3(3.1, DEPTH_DEPOT_187_M, -10.6),     // 187 ft
    new THREE.Vector3(0.7, DEPTH_DEPOT_246_M, -14.2),     // 246 ft
    new THREE.Vector3(-2.1, DEPTH_DRIFT_296_M, -17.0),    // 296 ft
    new THREE.Vector3(-3.6, -105.0, -19.8),
    new THREE.Vector3(-2.4, DEPTH_OVERHANG_393_M, -22.8), // 393 ft overhang
    new THREE.Vector3(0.2, DEPTH_MURK_START_M, -25.8),    // ~440 ft start
    new THREE.Vector3(2.2, -147.0, -28.4),
    new THREE.Vector3(1.5, DEPTH_SNAP_ANCHOR_M, -30.5),   // ~514 ft snap anchor
    new THREE.Vector3(0.8, DEPTH_LINE_END_525_M, -31.8),  // 525 ft tie-off
    new THREE.Vector3(-0.3, DEPTH_REEL_538_M, -33.2),     // 538 ft reel end
    new THREE.Vector3(-1.4, -170.0, -35.0),               // 557 ft max shaft
    new THREE.Vector3(-2.0, -176.0, -36.4),               // bottomless dark fade
  ];

  const spineCurve = new THREE.CatmullRomCurve3(spineControlPoints, false, 'centripetal', 0.45);
  const lengthSegs = 280;
  const radialSegs = 64;
  const frames = buildSpineFrames(spineCurve, lengthSegs);

  const cols = radialSegs + 1;
  const rows = lengthSegs + 1;
  const vertCount = cols * rows;

  const positions = new Float32Array(vertCount * 3);
  const colors = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);

  // Wet dark Guangxi karst limestone palette (tuned for 2m rain-runoff murk & torchlight specular)
  const baseWetRock = new THREE.Color(0x4c483d);
  const paleCalcite = new THREE.Color(0x7c745f);
  const darkFissure = new THREE.Color(0x161814);
  const overhangShade = new THREE.Color(0x3a372e);
  const tmpCol = new THREE.Color();

  for (let r = 0; r < rows; r++) {
    const f = frames[r]!;
    const v = r / lengthSegs;
    const yDepth = f.pos.y;

    // Claustrophobic ~4.8m-5.6m winding karst bore (tight enough for walls to loom in 2m murk,
    // wide enough that the 1.0m tight-profile camera never traps or clips)
    const pinchWave = Math.sin(v * Math.PI * 11.0) * 0.24 + Math.cos(v * Math.PI * 7.0) * 0.18;
    const rxBase = 2.68 + pinchWave;
    const rzBase = 2.48 - pinchWave * 0.5;

    for (let c = 0; c < cols; c++) {
      const u = c / radialSegs;
      const theta = c === radialSegs ? 0 : u * Math.PI * 2;
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);

      // Base unit outward direction in ring plane
      const rx = cosT * rxBase;
      const rz = sinT * rzBase;
      const baseRad = Math.hypot(rx, rz);

      // Seamless 3D sample coords in shaft space
      const sx = f.pos.x + f.normal.x * rx + f.binormal.x * rz;
      const sy = f.pos.y + f.normal.y * rx + f.binormal.y * rz;
      const sz = f.pos.z + f.normal.z * rx + f.binormal.z * rz;

      // 1) Macro karst conduit irregularity
      const macro = fbm3D(sx * 0.22, sy * 0.14, sz * 0.22, 3) * 0.36;
      // 2) Phreatic limestone scallops (spoon-shaped water-carved dimples!)
      const scA = Math.sin(theta * 7.0 + sy * 1.45 + macro * 2.2);
      const scB = Math.cos(theta * 11.0 - sy * 1.95 + macro * 1.6);
      const scallop = (Math.abs(scA * scB) - 0.35) * 0.28;
      // 3) Horizontal sedimentary ledges & bedding fractures
      const strata = Math.sin(sy * 1.35 + macro * 1.9) * 0.18;
      // 4) Sharp fractured karst ribs
      const ribRaw = 1.0 - Math.abs(valueNoise3D(sx * 0.55, sy * 0.42, sz * 0.55));
      const rib = (ribRaw * ribRaw - 0.35) * 0.26;

      let radiusOffset = macro + scallop + strata + rib;

      // Sculpted LOW ROCK OVERHANG LEDGE near 393 ft (y = -119.8m):
      // Protrudes dramatically inward from the forward/top roof (-B / theta ~ -PI/2) right above Tao
      let overhangWeight = 0;
      const dyOver = (yDepth - (DEPTH_OVERHANG_393_M + 1.15)) / 2.2;
      if (Math.abs(dyOver) < 1.35) {
        // Hanging ceiling roof on forward (-B, theta = -PI/2) & slightly right (+N) arc
        const dtOver = angleDiff(theta, -Math.PI * 0.44) / 1.15;
        if (Math.abs(dtOver) < 1.35) {
          const asymY = dyOver < 0 ? dyOver * 1.65 : dyOver * 0.78; // Sharp crisp underside lip!
          const w = Math.exp(-(asymY * asymY * 2.1 + dtOver * dtOver * 1.75));
          const crag = 0.85 + 0.30 * valueNoise3D(sx * 0.7, sy * 0.7, sz * 0.7);
          radiusOffset -= 1.65 * w * crag;
          overhangWeight = w;
        }
      }

      // Tie-off limestone rock horn protrusion on the left wall (-N, theta ~ PI) at 525 ft (-160m)
      const dyTie = (yDepth - DEPTH_LINE_END_525_M) / 1.4;
      if (Math.abs(dyTie) < 1.3) {
        const dtTie = angleDiff(theta, Math.PI) / 0.52;
        if (Math.abs(dtTie) < 1.3) {
          const wTie = Math.exp(-(dyTie * dyTie * 2.2 + dtTie * dtTie * 2.0));
          radiusOffset -= 0.42 * wTie;
        }
      }

      // Guarantee safe navigable inner bore so diver & 1.0m camera never clip or get wedged
      const finalRad = Math.max(1.42, baseRad + radiusOffset);
      const scale = finalRad / Math.max(0.001, baseRad);
      const lx = rx * scale;
      const lz = rz * scale;

      const px = f.pos.x + f.normal.x * lx + f.binormal.x * lz;
      const py = f.pos.y + f.normal.y * lx + f.binormal.y * lz;
      const pz = f.pos.z + f.normal.z * lx + f.binormal.z * lz;

      const idx = r * cols + c;
      const p3 = idx * 3;
      positions[p3] = px;
      positions[p3 + 1] = py;
      positions[p3 + 2] = pz;

      uvs[idx * 2] = u;
      uvs[idx * 2 + 1] = v;

      // Vertex color modulation: warm wet calcite crests, darker wet crevices, dramatic dark underside on overhang
      const band = Math.max(0, Math.min(1, 0.5 + strata * 1.8 + scallop * 1.4));
      const crevice = Math.max(0, Math.min(1, -rib * 1.5 + Math.max(0, radiusOffset * 0.35)));
      tmpCol.copy(baseWetRock).lerp(paleCalcite, band * 0.46);
      tmpCol.lerp(darkFissure, Math.min(0.72, crevice * 0.65));
      if (overhangWeight > 0.05) {
        tmpCol.lerp(overhangShade, overhangWeight * 0.38);
      }
      colors[p3] = tmpCol.r;
      colors[p3 + 1] = tmpCol.g;
      colors[p3 + 2] = tmpCol.b;
    }
  }

  // Inward-facing triangle indices (verified against Bishop frame T=-Y, N=+X, B=+Z)
  const triCount = radialSegs * lengthSegs * 2;
  const indices = new Uint32Array(triCount * 3);
  let ptr = 0;
  for (let r = 0; r < lengthSegs; r++) {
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

  const shaftGeo = new THREE.BufferGeometry();
  shaftGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  shaftGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  shaftGeo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  shaftGeo.setIndex(new THREE.BufferAttribute(indices, 1));
  shaftGeo.computeVertexNormals();

  // Stitch smooth normals along radial seam
  const normAttr = shaftGeo.getAttribute('normal') as THREE.BufferAttribute;
  for (let r = 0; r < rows; r++) {
    const i0 = r * cols;
    const i1 = r * cols + radialSegs;
    const nx = normAttr.getX(i0) + normAttr.getX(i1);
    const ny = normAttr.getY(i0) + normAttr.getY(i1);
    const nz = normAttr.getZ(i0) + normAttr.getZ(i1);
    const len = Math.hypot(nx, ny, nz) || 1;
    normAttr.setXYZ(i0, nx / len, ny / len, nz / len);
    normAttr.setXYZ(i1, nx / len, ny / len, nz / len);
  }
  normAttr.needsUpdate = true;

  const { map, normalMap, roughnessMap } = createWetKarstTextures();
  const shaftMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    map,
    normalMap,
    normalScale: new THREE.Vector2(1.25, 1.25),
    roughnessMap,
    roughness: 1.0, // roughnessMap drives slick wet limestone 0.24..0.46 on scalloped faces
    metalness: 0.06,
    side: THREE.FrontSide,
  });

  const shaftMesh = new THREE.Mesh(shaftGeo, shaftMat);
  shaftMesh.name = 'JiudanKarstShaft';
  shaftMesh.receiveShadow = true;
  shaftMesh.castShadow = true;

  // Build permanent white guide line control points hugging the LEFT (-N) wet wall down to 525 ft (-160m)
  const guideControlPoints: THREE.Vector3[] = [];
  const sampleFrameAtY = (targetY: number): SpineFrame => {
    let best = frames[0]!;
    let bestErr = Infinity;
    for (let i = 0; i < frames.length; i++) {
      const err = Math.abs(frames[i]!.pos.y - targetY);
      if (err < bestErr) {
        bestErr = err;
        best = frames[i]!;
      }
    }
    return best;
  };

  for (let i = 0; i < frames.length; i += 6) {
    const f = frames[i]!;
    if (f.pos.y > -10.0) continue;
    if (f.pos.y < DEPTH_LINE_END_525_M) break;
    // Slight natural tie-off meander hugging ~1.25m left of centerline (~1.0-1.2m clear of left limestone wall)
    const tieWave = Math.sin(f.pos.y * 0.22) * 0.14;
    const pt = f.pos
      .clone()
      .addScaledVector(f.normal, -1.28 + tieWave)
      .addScaledVector(f.binormal, -0.18 + Math.cos(f.pos.y * 0.17) * 0.12);
    guideControlPoints.push(pt);
  }
  // Exact terminus at 525 ft (-160.0 m)
  const tieFrame = sampleFrameAtY(DEPTH_LINE_END_525_M);
  const tiePt = tieFrame.pos
    .clone()
    .addScaledVector(tieFrame.normal, -1.32)
    .addScaledVector(tieFrame.binormal, -0.14);
  guideControlPoints.push(tiePt);

  // Temporary reel push endpoint at 538 ft (-164.0 m)
  const reelFrame = sampleFrameAtY(DEPTH_REEL_538_M);
  const reelEndPoint = reelFrame.pos
    .clone()
    .addScaledVector(reelFrame.normal, -1.10)
    .addScaledVector(reelFrame.binormal, -0.25);

  // Build Staged Tank Depots clipped onto the white guide line at 246 ft (-75m) and 187 ft (-57m)
  // Merged into 2 draw calls total: brushed steel stage cylinders + valves/rigging/clips
  const f246 = sampleFrameAtY(DEPTH_DEPOT_246_M);
  const depot246World = f246.pos
    .clone()
    .addScaledVector(f246.normal, -1.24)
    .addScaledVector(f246.binormal, -0.18);

  const f187 = sampleFrameAtY(DEPTH_DEPOT_187_M);
  const depot187World = f187.pos
    .clone()
    .addScaledVector(f187.normal, -1.24)
    .addScaledVector(f187.binormal, -0.18);

  const tankBodyParts: THREE.BufferGeometry[] = [];
  const tankHwParts: THREE.BufferGeometry[] = [];
  const mTmp = new THREE.Matrix4();
  const qTmp = new THREE.Quaternion();
  const eTmp = new THREE.Euler();
  const sOne = new THREE.Vector3(1, 1, 1);
  const pTmp = new THREE.Vector3();

  const addStagedDepot = (anchor: THREE.Vector3, frame: SpineFrame): void => {
    // Two AL80 technical stage cylinders clipped right beside each other onto the white guide line
    const offsets: [number, number, number, number][] = [
      [0.16, 0.24, 0.08, 0.14],
      [0.24, -0.26, -0.12, -0.10],
    ];
    for (let k = 0; k < offsets.length; k++) {
      const [offRight, offY, offFwd, tiltZ] = offsets[k]!;
      pTmp
        .copy(anchor)
        .addScaledVector(frame.normal, offRight)
        .addScaledVector(frame.binormal, offFwd);
      pTmp.y += offY;

      eTmp.set(0.16, k * 0.45, tiltZ, 'YXZ');
      qTmp.setFromEuler(eTmp);
      mTmp.compose(pTmp, qTmp, sOne);

      // AL80 stage cylinder lathe profile matching DiverRig brushed steel tank aesthetic
      const cylPts = [
        new THREE.Vector2(0.001, -0.34),
        new THREE.Vector2(0.072, -0.34),
        new THREE.Vector2(0.076, -0.31),
        new THREE.Vector2(0.076, 0.22),
        new THREE.Vector2(0.068, 0.27),
        new THREE.Vector2(0.044, 0.31),
        new THREE.Vector2(0.022, 0.335),
        new THREE.Vector2(0.001, 0.335),
      ];
      tankBodyParts.push(prepForMerge(new THREE.LatheGeometry(cylPts, 16), mTmp));

      // Hardware: DIN valve neck + handwheel + rigging hose bands + bolt-snap clip reaching to guide rope
      const valveNeck = new THREE.CylinderGeometry(0.017, 0.020, 0.075, 10);
      valveNeck.translate(0, 0.37, 0);
      tankHwParts.push(prepForMerge(valveNeck, mTmp));

      const knob = new THREE.CylinderGeometry(0.024, 0.024, 0.032, 10);
      knob.rotateZ(Math.PI / 2);
      knob.translate(0.032, 0.39, 0);
      tankHwParts.push(prepForMerge(knob, mTmp));

      const bandTop = new THREE.CylinderGeometry(0.080, 0.080, 0.028, 16);
      bandTop.translate(0, 0.16, 0);
      tankHwParts.push(prepForMerge(bandTop, mTmp));

      const bandBot = new THREE.CylinderGeometry(0.080, 0.080, 0.028, 16);
      bandBot.translate(0, -0.18, 0);
      tankHwParts.push(prepForMerge(bandBot, mTmp));

      // Clip lanyard bar tying cylinder straight to the white guide line
      const clip = new THREE.TorusGeometry(0.036, 0.006, 6, 12);
      clip.translate(-0.085, 0.24, 0);
      tankHwParts.push(prepForMerge(clip, mTmp));
    }
  };

  addStagedDepot(depot246World, f246);
  addStagedDepot(depot187World, f187);

  const diverTex = getSharedDiverTextures();
  const stagedTanksGeo = mergeGeometries(tankBodyParts, false);
  for (let i = 0; i < tankBodyParts.length; i++) tankBodyParts[i]!.dispose();
  if (!stagedTanksGeo) throw new Error('Failed to merge staged stage tanks');

  const stagedTanksMat = new THREE.MeshStandardMaterial({
    color: 0xaab4b8,
    metalness: 0.78,
    roughness: 1.0,
    roughnessMap: diverTex.steelRoughness,
    normalMap: diverTex.steelNormal,
    normalScale: new THREE.Vector2(0.75, 0.75),
    emissive: new THREE.Color(0x131917),
    emissiveIntensity: 0.28,
  });
  const stagedTanksMesh = new THREE.Mesh(stagedTanksGeo, stagedTanksMat);
  stagedTanksMesh.name = 'JiudanStagedTankCylinders';

  const stagedHwGeo = mergeGeometries(tankHwParts, false);
  for (let i = 0; i < tankHwParts.length; i++) tankHwParts[i]!.dispose();
  if (!stagedHwGeo) throw new Error('Failed to merge staged tank hardware');

  const stagedHwMat = new THREE.MeshStandardMaterial({
    color: 0x2a2f32,
    metalness: 0.35,
    roughness: 0.55,
    emissive: new THREE.Color(0x282610),
    emissiveIntensity: 0.22,
  });
  const stagedHardwareMesh = new THREE.Mesh(stagedHwGeo, stagedHwMat);
  stagedHardwareMesh.name = 'JiudanStagedTankHardware';

  const group = new THREE.Group();
  group.name = 'Level2JiudanNorthRoot';
  group.add(shaftMesh);
  group.add(stagedTanksMesh);
  group.add(stagedHardwareMesh);

  return {
    group,
    shaftMesh,
    stagedTanksMesh,
    stagedHardwareMesh,
    colliderMeshes: [shaftMesh],
    spineFrames: frames,
    guideControlPoints,
    reelEndPoint,
    depot246World,
    depot187World,
  };
}

/**
 * Full runtime controller for Milestone 4 — Level 2 (Jiudan North).
 * Manages the winding karst shaft, GuideLineSystem, Tao BuddyAI, scripted horror choreography,
 * branching endings (Branch A blackout / Branch B staged-gas survival + clinical debrief),
 * and headless QA beat hooks (`__btlDebug.m4Beat(...)`).
 */
export class Level2JiudanNorth {
  public readonly world: BuiltKarstWorld;
  public readonly guideLine: GuideLineSystem;
  public readonly ending = new JiudanEnding();
  public buddy!: BuddyAI;

  public readonly startPos = new THREE.Vector3();
  public readonly startYaw = 0.08;
  public readonly startPitch = -0.32;

  public activeBeat: string = 'murk';
  public holdingRope = false;
  public wallSearching = false;
  public towingTao = false;
  public staged246Collected = false;

  // Scripted live gameplay progression flags
  private reached525 = false;
  private reached538 = false;
  private towStarted = false;
  private driftTriggered = false;
  private branchAElapsed = 0;
  private branchBSearchElapsed = 0;
  private microBlackoutOverride = 0;
  private sessionElapsed = 0;
  private maxDepthFtRecorded = 440;

  // Forced beat states so headless screenshot beats hold crisp poses stably
  private forcedLeftMode: 'none' | 'ropeGrip' | 'wallSearch' = 'none';
  private forcedTowPose = false;
  private beatTaoFixedAnchor = new THREE.Vector3();

  // Scratch vectors (zero per-frame heap allocations)
  private readonly tmpA = new THREE.Vector3();
  private readonly tmpB = new THREE.Vector3();
  private readonly tmpC = new THREE.Vector3();
  private readonly tmpLeftShoulder = new THREE.Vector3();
  private readonly tmpHarness = new THREE.Vector3();
  private readonly tmpRight = new THREE.Vector3();
  private readonly tmpUp = new THREE.Vector3(0, 1, 0);

  constructor(scene: THREE.Scene) {
    this.world = buildJiudanKarstGeometry();
    scene.add(this.world.group);

    this.guideLine = new GuideLineSystem(
      this.world.guideControlPoints,
      this.world.reelEndPoint,
      DEPTH_SNAP_ANCHOR_M
    );
    scene.add(this.guideLine.group);

    // Compute clean starting descent position right beside the white guide line at ~440 ft (-134m)
    this.guideLine.getPointAtDepth(DEPTH_MURK_START_M, this.tmpA);
    this.startPos.set(this.tmpA.x + 0.46, this.tmpA.y, this.tmpA.z + 0.14);
  }

  public async initBuddy(scene: THREE.Scene): Promise<void> {
    this.buddy = await BuddyAI.create(scene);
    // Start Tao descending slightly ahead-right of the player in the 2m murk bubble
    this.placeTaoForMurkDescent();
  }

  /**
   * Returns all meshes that should be hidden during the soft-particle silt depth pre-pass.
   */
  public getDepthPrePassHideObjects(): THREE.Object3D[] {
    const list: THREE.Object3D[] = [this.guideLine.group];
    if (this.buddy) {
      list.push(this.buddy.root, this.buddy.longHoseMesh);
    }
    return list;
  }

  public getTaoState(): TaoState {
    return this.buddy ? this.buddy.state : 'descending';
  }

  public getEndingBranch(): JiudanEndingBranch {
    return this.ending.branch;
  }

  public getMicroBlackoutBoost(): number {
    return this.microBlackoutOverride;
  }

  /**
   * Handles 1/2/3 manual technical gas valve switching (SPEC §5).
   */
  public handleGasSwitch(
    slot: 1 | 2 | 3,
    controller: DiveController,
    gearDisplay: DiegeticGearDisplay
  ): void {
    if (slot === 1) {
      controller.setGasMix(GAS_DEEP_TRIMIX);
      gearDisplay.setGasLabel('TX 8/70');
    } else if (slot === 2 && this.staged246Collected) {
      controller.setGasMix(GAS_STAGE_246);
      gearDisplay.setGasLabel('STG 16/40');
    } else if (slot === 3 && controller.position.y > DEPTH_DEPOT_187_M - 4) {
      controller.setGasMix(GAS_STAGE_187);
      gearDisplay.setGasLabel('DECO 21/35');
    }
  }

  /**
   * Handles tap on E for discrete Level 2 interactions (connect long-hose to Tao, clip staged tank).
   */
  public handleInteractPress(
    controller: DiveController,
    gearDisplay: DiegeticGearDisplay
  ): void {
    if (!this.buddy || this.ending.isVisible) return;

    // 1. Connect yellow long-hose to Tao under the 393 ft overhang
    if (this.buddy.state === 'trapped_neck_signal') {
      const dist = controller.position.distanceTo(this.buddy.root.position);
      if (dist < 2.8) {
        this.towStarted = true;
        this.towingTao = true;
        this.activeBeat = 'tow';
        this.buddy.setState('towed');
        controller.gasBurnMultiplier = 2.0;
        return;
      }
    }

    // 2. Grab 246 ft staged tank (Branch B)
    if (this.driftTriggered && !this.staged246Collected) {
      const dist246 = controller.position.distanceTo(this.world.depot246World);
      if (dist246 < 2.6) {
        this.grabStaged246Tank(controller, gearDisplay);
      }
    }
  }

  private grabStaged246Tank(
    controller: DiveController,
    gearDisplay: DiegeticGearDisplay
  ): void {
    this.staged246Collected = true;
    this.ending.branch = 'B';
    this.branchBSearchElapsed = 0;
    controller.gasBurnMultiplier = 1.0;
    controller.setGasMix(GAS_STAGE_246, 1850, 2400);
    gearDisplay.setGasLabel('STG 16/40');
    // Set deco ceiling obligation so the final ascent to 187 ft pulses with DCS violation!
    controller.physiologySim.setOverrides({ decoCeilingFt: 220, decoRemainingSec: 420 }, 120);
  }

  private placeTaoForMurkDescent(): void {
    if (!this.buddy) return;
    this.guideLine.getPointAtDepth(DEPTH_MURK_START_M - 1.35, this.tmpA);
    this.tmpB.set(this.tmpA.x + 1.05, this.tmpA.y, this.tmpA.z - 0.72);
    this.buddy.setState('descending');
    this.buddy.setPose(this.tmpB, 0.12, -0.34, 0.04);
  }

  private placeTaoTrappedAt393(): void {
    if (!this.buddy) return;
    this.guideLine.getPointAtDepth(DEPTH_OVERHANG_393_M, this.tmpA);
    this.tmpB.set(this.tmpA.x + 1.15, DEPTH_OVERHANG_393_M - 0.15, this.tmpA.z - 0.45);
    this.buddy.setState('trapped_neck_signal');
    this.buddy.setPose(this.tmpB, -0.82, 0.14, 0.10);
  }

  public update(
    dt: number,
    controller: DiveController,
    diverRig: DiverRig,
    animator: DiverAnimator,
    collider: CaveCollider,
    abyssRig: AbyssSceneRig,
    gearDisplay: DiegeticGearDisplay
  ): void {
    this.sessionElapsed += dt;
    if (controller.physiology.depthFt > this.maxDepthFtRecorded) {
      this.maxDepthFtRecorded = controller.physiology.depthFt;
    }

    // Step Verlet snapped rope physics
    this.guideLine.update(dt, collider);

    // Pause gameplay progression once debrief is open
    if (this.ending.isVisible) {
      animator.armIk.leftMode = 'normal';
      animator.armIk.rightMode = 'normal';
      this.microBlackoutOverride = 1.0;
      return;
    }

    const pos = controller.position;
    const interactHeld = controller.isInteractHeld();

    // --- 1. Live scripted story progression ---
    if (!this.reached525 && pos.y <= DEPTH_LINE_END_525_M + 1.2) {
      this.reached525 = true;
      this.guideLine.setReelDeployed(true);
    }

    if (this.reached525 && !this.reached538 && pos.y <= DEPTH_REEL_538_M + 0.8) {
      this.reached538 = true;
      // Cognitive haze spikes 13 ft past line end
      controller.physiologySim.setOverrides({ narcosis: 0.48, co2Load: 0.34 }, 14);
    }

    // Returning toward 525 ft after pushing to 538 ft -> permanent line snaps!
    if (this.reached538 && !this.guideLine.ropeSnapped && pos.y >= DEPTH_LINE_END_525_M - 0.6) {
      this.activeBeat = 'snapped';
      this.guideLine.triggerSnap(collider, new THREE.Vector3(0.35, -0.1, 0.12), 25);
      this.placeTaoTrappedAt393();
    }

    // Tao follows downward alongside player during initial descent
    if (this.buddy && this.buddy.state === 'descending') {
      const targetY = Math.max(DEPTH_LINE_END_525_M + 2.0, pos.y - 1.35);
      this.guideLine.getPointAtDepth(targetY, this.tmpA);
      this.tmpB.set(this.tmpA.x + 1.05, targetY, this.tmpA.z - 0.72);
      this.buddy.root.position.lerp(this.tmpB, Math.min(1, 2.2 * dt));
    }

    // Approaching 393 ft after snapped line -> ensure Tao is trapped shining torch at throat
    if (
      this.guideLine.ropeSnapped &&
      !this.towStarted &&
      this.buddy &&
      this.buddy.state === 'descending' &&
      pos.y > DEPTH_OVERHANG_393_M - 12.0
    ) {
      this.placeTaoTrappedAt393();
    }

    // During one-handed tow: Tao glides close beside player's right hand; both drain 1 tank (2x burn)
    if (this.towingTao && this.buddy && this.buddy.state === 'towed') {
      controller.gasBurnMultiplier = 2.0;
      if (!this.forcedTowPose) {
        // Keep Tao aligned slightly ahead-right of player for natural one-handed harness tow
        this.tmpRight.crossVectors(controller.bodyForward, this.tmpUp);
        if (this.tmpRight.lengthSq() < 1e-5) this.tmpRight.set(1, 0, 0);
        else this.tmpRight.normalize();

        this.tmpC
          .copy(pos)
          .addScaledVector(this.tmpRight, 0.56)
          .addScaledVector(controller.bodyForward, 0.34);
        this.tmpC.y += 0.08;
        this.buddy.root.position.lerp(this.tmpC, Math.min(1, 6.0 * dt));
      } else {
        this.buddy.root.position.copy(this.beatTaoFixedAnchor);
      }

      // At 296 ft (-90.2m): Tao goes limp from hypercapnia and silently drifts straight UP!
      if (!this.forcedTowPose && pos.y >= DEPTH_DRIFT_296_M) {
        this.triggerSilentDrift(controller);
      }
    }

    // Once Tao drifts past visibility bubble (> 6m above player), hide him
    if (this.buddy && this.buddy.state === 'drifting_limp') {
      if (this.buddy.root.position.y - pos.y > 6.5) {
        this.buddy.setState('gone');
      }
    }

    // --- 2. Branching Ending Logic (after 296 ft Silent Drift) ---
    this.microBlackoutOverride = 0;
    if (this.driftTriggered && !this.ending.isVisible) {
      const distLine = this.guideLine.findNearestLinePoint(pos, this.tmpA);
      const dist246 = pos.distanceTo(this.world.depot246World);

      // Auto-grab 246 ft staged tank if player swims right up to it along the line
      if (!this.staged246Collected && dist246 < 1.65) {
        this.grabStaged246Tank(controller, gearDisplay);
      }

      if (!this.staged246Collected) {
        // Branch A check: leaving the rope (> 2.3m off line) to chase Tao upward drains remaining PSI to 0
        if (distLine > 2.3 || this.activeBeat === 'blackoutA') {
          this.ending.branch = 'A';
          this.branchAElapsed += dt;
          controller.gasBurnMultiplier = 4.5;
          if (controller.tank.psi > 0 && this.branchAElapsed > 1.5) {
            controller.setPsi(Math.max(0, controller.tank.psi - 65 * dt));
          }
          if (controller.tank.psi <= 0 && controller.physiologySim.blackoutFactor >= 0.96) {
            this.triggerDebrief('A', controller);
          }
        }
      } else {
        // Branch B: brief vertical search with 1-second micro-blackouts -> DCS-pulsing ascent to 187 ft depot
        this.branchBSearchElapsed += dt;
        // Two haunting 1-second micro-blackouts during brief search (at t=2.2..3.2s and t=5.4..6.4s)
        if (
          (this.branchBSearchElapsed >= 2.2 && this.branchBSearchElapsed <= 3.2) ||
          (this.branchBSearchElapsed >= 5.4 && this.branchBSearchElapsed <= 6.4)
        ) {
          const localT =
            this.branchBSearchElapsed < 4.0
              ? this.branchBSearchElapsed - 2.2
              : this.branchBSearchElapsed - 5.4;
          this.microBlackoutOverride = Math.sin(localT * Math.PI) * 0.90;
        }

        // Reaching 187 ft (-57.0 m) support diver depot triggers Branch B clinical debrief
        if (pos.y >= DEPTH_DEPOT_187_M - 1.2) {
          this.triggerDebrief('B', controller);
        }
      }
    }

    // --- 3. Left-Hand IK Rope Grip / Tactile Wall-Search & Right-Hand Buddy Tow IK ---
    diverRig.leftShoulder.getWorldPosition(this.tmpLeftShoulder);
    const forceWall = this.forcedLeftMode === 'wallSearch';
    const effectiveInteract = interactHeld || this.forcedLeftMode !== 'none';
    const tactile = this.guideLine.evaluateLeftHandTactile(
      pos,
      this.tmpLeftShoulder,
      controller.bodyForward,
      collider,
      effectiveInteract,
      forceWall
    );

    animator.armIk.leftMode = tactile.mode;
    animator.armIk.leftTargetWorld.copy(tactile.targetWorld);
    animator.armIk.leftUpHintWorld.copy(tactile.upHintWorld);
    this.holdingRope = tactile.mode === 'ropeGrip';
    this.wallSearching = tactile.mode === 'wallSearch';

    // Gentle lateral tether stabilization when actively holding the white guide rope during live play
    if (this.holdingRope && interactHeld && tactile.distToLine > 0.52) {
      this.tmpA.subVectors(tactile.targetWorld, this.tmpLeftShoulder);
      this.tmpA.y = 0;
      const pullLen = this.tmpA.length();
      if (pullLen > 0.05) {
        controller.velocity.addScaledVector(this.tmpA, (0.55 / pullLen) * dt);
      }
    }

    // Update BuddyAI (Tao) skeleton, throat spotlight & dynamic yellow long-hose
    if (this.buddy) {
      this.buddy.update(
        dt,
        diverRig,
        abyssRig.activeTorchPos,
        abyssRig.activeTorchDir,
        abyssRig.activeSiltTorchIntensity
      );
    }

    // Right-Hand One-Handed Buddy Tow IK onto Tao's left shoulder harness
    if (this.towingTao && this.buddy && this.buddy.state === 'towed') {
      this.buddy.getHarnessGripWorld(this.tmpHarness);
      animator.armIk.rightMode = 'towBuddy';
      animator.armIk.rightTargetWorld.copy(this.tmpHarness);
    } else {
      animator.armIk.rightMode = 'normal';
    }
  }

  /**
   * Re-syncs Tao's dynamic yellow long-hose endpoints & player-torch shader uniforms after
   * DiverAnimator and AbyssSceneRig finish updating current-frame world matrices (zero 1-frame lag).
   */
  public syncPostAnimator(diverRig: DiverRig, abyssRig: AbyssSceneRig): void {
    if (!this.buddy) return;
    this.buddy.update(
      0,
      diverRig,
      abyssRig.activeTorchPos,
      abyssRig.activeTorchDir,
      abyssRig.activeSiltTorchIntensity
    );
  }

  private triggerSilentDrift(controller: DiveController): void {
    this.towingTao = false;
    this.driftTriggered = true;
    this.activeBeat = 'drift';
    controller.gasBurnMultiplier = 1.0;
    if (this.buddy) {
      this.buddy.setState('drifting_limp');
    }
  }

  private triggerDebrief(branch: 'A' | 'B', controller: DiveController): void {
    this.ending.showDebrief(
      {
        branch,
        maxDepthFt: this.maxDepthFtRecorded,
        diveDurationSec: this.sessionElapsed,
        remainingPsi: branch === 'A' ? 0 : controller.tank.psi,
        gasMixName: branch === 'B' ? 'STAGE 16/40 (EX-TRIMIX 8/70)' : 'TRIMIX 8/70',
        dcsViolationRecorded: branch === 'B',
      },
      () => {
        window.location.reload();
      }
    );
  }

  /**
   * Headless / QA beat jump API: `__btlDebug.m4Beat('murk'|'snapped'|'tow'|'drift'|'debriefB'|'blackoutA')`.
   * Places diver, camera, guide line, and Tao cleanly for each scripted horror beat.
   */
  public jumpToBeat(
    beat: M4BeatId,
    controller: DiveController,
    tpCamera: ThirdPersonCamera,
    diverRig: DiverRig,
    animator: DiverAnimator,
    collider: CaveCollider,
    abyssRig: AbyssSceneRig,
    gearDisplay: DiegeticGearDisplay,
    snapRigAndCamera: (wristActive: boolean) => void
  ): void {
    // Dismiss title overlay if still visible
    const overlay = document.getElementById('start-overlay');
    if (overlay) {
      overlay.style.display = 'none';
      overlay.classList.add('hidden');
    }

    this.activeBeat = beat;
    this.ending.hideDebrief();
    this.ending.branch = 'none';
    this.microBlackoutOverride = 0;
    this.forcedLeftMode = 'none';
    this.forcedTowPose = false;
    this.towingTao = false;
    controller.gasBurnMultiplier = 1.0;
    controller.physiologySim.clearOverrides();
    controller.setForceWristZoom(false);
    abyssRig.setTorchMode('high');

    if (beat === 'murk') {
      // Beat 1: Diver descending in 2m rain-runoff murk beside crisp white guide line + exit arrow
      this.guideLine.resetIntact();
      this.guideLine.setReelDeployed(false);
      this.reached525 = false;
      this.reached538 = false;
      this.towStarted = false;
      this.driftTriggered = false;
      this.staged246Collected = false;

      controller.setGasMix(GAS_DEEP_TRIMIX, 2380, 3000);
      gearDisplay.setGasLabel('TX 8/70');

      this.guideLine.getPointAtDepth(DEPTH_MURK_START_M, this.tmpA);
      // Diver hovers right beside the white guide line, angled slightly left-down along rope & wet wall
      controller.teleportTo(this.tmpA.x + 0.44, this.tmpA.y, this.tmpA.z + 0.16);
      tpCamera.yaw = 0.24;
      tpCamera.pitch = -0.26;
      controller.bodyForward.set(-Math.sin(tpCamera.yaw), -0.24, -Math.cos(tpCamera.yaw)).normalize();

      this.forcedLeftMode = 'ropeGrip';
      this.placeTaoForMurkDescent();
    } else if (beat === 'snapped') {
      // Beat 2: Snapped frayed line end dangling off wet rock + left gloved palm wall search
      this.reached525 = true;
      this.reached538 = true;
      this.towStarted = false;
      this.driftTriggered = false;
      this.guideLine.setReelDeployed(true);
      this.guideLine.resetIntact();
      // Pre-settle 90 Verlet frames so the parted tail sags realistically off the wet limestone wall
      this.guideLine.triggerSnap(collider, new THREE.Vector3(0.42, -0.05, 0.24), 90);

      controller.setGasMix(GAS_DEEP_TRIMIX, 1340, 3000);
      controller.physiologySim.setOverrides({ panic: 0.36, co2Load: 0.22, narcosis: 0.18 }, Infinity);
      gearDisplay.setGasLabel('TX 8/70');

      // Frame diver right beside the wet left limestone wall with the dangling frayed tip dead in the torch beam
      this.guideLine.getFrayedTipWorld(this.tmpA);
      controller.teleportTo(this.tmpA.x + 0.28, this.tmpA.y - 0.18, this.tmpA.z + 0.88);
      tpCamera.yaw = 0.26;
      tpCamera.pitch = 0.08;
      controller.bodyForward.set(-Math.sin(tpCamera.yaw), 0.06, -Math.cos(tpCamera.yaw)).normalize();

      this.forcedLeftMode = 'wallSearch';
      this.placeTaoTrappedAt393();
    } else if (beat === 'tow') {
      // Beat 3: Tao trapped under 393 ft overhang shining torch at throat + bright yellow long-hose + one-handed tow on rope
      this.guideLine.resetIntact();
      this.guideLine.setReelDeployed(true);
      this.reached525 = true;
      this.reached538 = true;
      this.towStarted = true;
      this.towingTao = true;
      this.driftTriggered = false;
      this.forcedTowPose = true;

      controller.setGasMix(GAS_DEEP_TRIMIX, 920, 3000);
      controller.gasBurnMultiplier = 2.0;
      controller.physiologySim.setOverrides({ panic: 0.44, co2Load: 0.26, heartRateBpm: 136 }, Infinity);
      gearDisplay.setGasLabel('TX 8/70');

      this.guideLine.getPointAtDepth(DEPTH_OVERHANG_393_M - 0.25, this.tmpA);
      // Player right next to the white guide line ascending under the 393 ft rock overhang
      controller.teleportTo(this.tmpA.x + 0.44, this.tmpA.y, this.tmpA.z + 0.22);
      tpCamera.yaw = -0.10;
      tpCamera.pitch = 0.10;
      controller.bodyForward.set(-Math.sin(tpCamera.yaw), 0.10, -Math.cos(tpCamera.yaw)).normalize();

      this.forcedLeftMode = 'ropeGrip';

      // Position Tao slightly ahead-right of player, angled 3/4 toward player/camera so his real diver
      // body, petrol-blue hood, throat torch spot, and bright yellow long-hose all read unmistakably!
      if (this.buddy) {
        this.beatTaoFixedAnchor.set(this.tmpA.x + 1.06, this.tmpA.y + 0.14, this.tmpA.z - 0.42);
        this.buddy.setState('towed');
        this.buddy.setPose(this.beatTaoFixedAnchor, -2.05, 0.08, 0.06);
      }
    } else if (beat === 'drift') {
      // Beat 4: 296 ft Silent Drift — Tao goes limp from hypercapnia and floats silently straight up out of frame
      this.guideLine.resetIntact();
      this.reached525 = true;
      this.reached538 = true;
      this.towStarted = true;
      this.driftTriggered = true;
      this.staged246Collected = false;

      controller.setGasMix(GAS_DEEP_TRIMIX, 410, 3000);
      controller.physiologySim.setOverrides({ panic: 0.56, co2Load: 0.36, heartRateBpm: 148 }, Infinity);
      gearDisplay.setGasLabel('TX 8/70');

      this.guideLine.getPointAtDepth(DEPTH_DRIFT_296_M, this.tmpA);
      controller.teleportTo(this.tmpA.x + 0.48, this.tmpA.y, this.tmpA.z + 0.15);
      // Diver looks steeply upward shining torch toward limp Tao drifting into the upper murk
      tpCamera.yaw = -0.12;
      tpCamera.pitch = 0.42;
      controller.bodyForward.set(-Math.sin(tpCamera.yaw), 0.36, -Math.cos(tpCamera.yaw)).normalize();

      this.forcedLeftMode = 'ropeGrip';

      if (this.buddy) {
        // Place limp Tao ~1.25m above & ~0.95m forward-right so he's rising through the upper half of frame
        this.tmpB.set(this.tmpA.x + 0.88, this.tmpA.y + 1.02, this.tmpA.z - 0.88);
        this.buddy.setState('drifting_limp');
        this.buddy.setPose(this.tmpB, -1.35, -0.35, 0.28);
      }
    } else if (beat === 'debriefB') {
      // Beat 5: Branch B clinical incident debrief screen after reaching 187 ft depot
      this.guideLine.resetIntact();
      this.staged246Collected = true;
      this.driftTriggered = true;
      this.maxDepthFtRecorded = 538;
      controller.setGasMix(GAS_STAGE_246, 310, 2400);
      controller.physiologySim.setOverrides({ blackout: 1.0, decoCeilingFt: 195, dcsDamage: 0.42 }, Infinity);
      this.guideLine.getPointAtDepth(DEPTH_DEPOT_187_M, this.tmpA);
      controller.teleportTo(this.tmpA.x + 0.48, this.tmpA.y, this.tmpA.z + 0.15);
      if (this.buddy) this.buddy.setState('gone');
      this.triggerDebrief('B', controller);
    } else if (beat === 'blackoutA') {
      // Beat 6: Branch A — left the guide rope to chase Tao -> 0 PSI limp blackout fade
      this.guideLine.resetIntact();
      this.driftTriggered = true;
      this.staged246Collected = false;
      this.ending.branch = 'A';
      this.guideLine.getPointAtDepth(DEPTH_DRIFT_296_M + 4.0, this.tmpA);
      // Positioned far off the rope in open murky water
      controller.teleportTo(this.tmpA.x + 2.35, this.tmpA.y, this.tmpA.z - 0.3);
      controller.setGasMix(GAS_DEEP_TRIMIX, 0, 3000);
      controller.physiologySim.setOverrides(
        { co2Load: 0.99, panic: 0.85, blackout: 0.86, alive: false },
        Infinity
      );
      tpCamera.yaw = 0.05;
      tpCamera.pitch = 0.22;
      controller.bodyForward.set(0, 0.2, -1).normalize();
      if (this.buddy) this.buddy.setState('gone');
    }

    // Snap diver, IK, Tao, lighting & camera immediately so frame 0 after m4Beat is 100% settled!
    diverRig.root.position.copy(controller.position);
    diverRig.root.updateMatrixWorld(true);
    // Run one update to resolve IK targets + Tao pose + yellow hose before snapping rig & camera
    this.update(0.016, controller, diverRig, animator, collider, abyssRig, gearDisplay);
    snapRigAndCamera(false);
    // Re-sync Tao & yellow long-hose after final rig snap so hose endpoints match snapped bone world positions
    this.update(0.0, controller, diverRig, animator, collider, abyssRig, gearDisplay);
    // Apply snapped IK once more on top of final world transforms
    animator.snapToPose(tpCamera.yaw, tpCamera.pitch, false);
    diverRig.root.updateMatrixWorld(true);
    if (this.buddy) {
      this.buddy.update(
        0.0,
        diverRig,
        abyssRig.activeTorchPos,
        abyssRig.activeTorchDir,
        abyssRig.activeSiltTorchIntensity
      );
    }
  }

  public dispose(): void {
    this.guideLine.dispose();
    this.buddy?.dispose();
    this.ending.dispose();
    this.world.shaftMesh.geometry.dispose();
    this.world.stagedTanksMesh.geometry.dispose();
    this.world.stagedHardwareMesh.geometry.dispose();
  }
}
