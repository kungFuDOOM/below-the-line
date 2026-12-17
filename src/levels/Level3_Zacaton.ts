import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { LevelConfig, ZacatonBeat } from '../types';
import type { CaveCollider } from '../core/CaveCollider';
import type { DiveController } from '../core/DiveController';
import type { ThirdPersonCamera } from '../core/ThirdPersonCamera';
import { TankManager } from '../core/TankManager';
import { DiverRig, type ClonedAiDiver } from '../character/DiverRig';
import type { DiverAnimator } from '../character/DiverAnimator';
import type { DiegeticGearDisplay } from '../character/DiegeticGearDisplay';
import {
  createTorchBeamCone,
  type AbyssSceneRig,
  type TorchBeamConeHandle,
} from '../rendering/AbyssSceneRig';
import type { SiltSystem } from '../rendering/SiltSystem';
import type { ProceduralDiveAudio } from '../audio/ProceduralDiveAudio';
import { getSharedDiverTextures } from '../character/DiverTextures';
import { ClinicalDebrief } from '../ui/ClinicalDebrief';

const METERS_TO_FEET = 3.28084;
const FEET_TO_METERS = 1 / METERS_TO_FEET;

export const LEVEL3_CONFIG: LevelConfig = {
  id: 'm5-level3-zacaton',
  name: 'Cenote Zacatón',
  year: 1994,
  location: 'Tamaulipas, Mexico',
  fogColor: 0x031114,
  fogDensity: 0.022,
  startDepthMeters: 10.4,
  maxDepthMeters: 340,
  wristDisplayStyle: 'lcd',
};

// Key spatial landmarks (meters; y = -depthFt * FEET_TO_METERS)
const SHAFT_RADIUS = 20.0; // 40m-wide vertical volcanic shaft
const SHAFT_DEPTH_M = 345.0; // 1,132 ft, open-ended with no bottom
const OVERHANG_DEPTH_M = 76.2; // 250 ft rock overhang
const TUNNEL_START_Z = 202.0; // 183m (600 ft) feeder tunnel length
const TUNNEL_END_Z = 18.8; // Opens seamlessly through +Z shaft portal at z = +20m
const LEFT_ROPE_X = -3.0;
const RIGHT_ROPE_X = 3.0;
const ROPE_Z = 0.0;

// Staged cylinder stops (ft) and count per rope (total = 36 > 30)
const STAGE_STOPS: { depthFt: number; perRope: number; colorHex: number }[] = [
  { depthFt: 60, perRope: 4, colorHex: 0x9ab0a4 },
  { depthFt: 100, perRope: 4, colorHex: 0xaab8b2 },
  { depthFt: 200, perRope: 4, colorHex: 0xb6b09a },
  { depthFt: 300, perRope: 3, colorHex: 0x9aa8b4 },
  { depthFt: 450, perRope: 3, colorHex: 0xb8a088 },
];

// --- Deterministic noise helpers (matching SandboxShaft quality, zero external deps) ---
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

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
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
  let freq = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    value += amp * valueNoise3D(x * freq, y * freq, z * freq);
    norm += amp;
    freq *= 2.06;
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
 * Centerline of the 600 ft (183m) scraping feeder tunnel, running s = 0 (entry) -> s = 1 (cenote shaft mouth).
 */
function sampleTunnelCenter(s: number, out: THREE.Vector3): THREE.Vector3 {
  const z = lerp(TUNNEL_START_Z, TUNNEL_END_Z, s);
  const mouthBlend = 1.0 - smoothstep(0.84, 0.99, s);
  const x =
    (Math.sin(s * Math.PI * 4.5) * 1.4 + Math.sin(s * Math.PI * 9.5 + 0.6) * 0.42) * mouthBlend;
  const y =
    lerp(-9.2, -18.3, s) + Math.sin(s * Math.PI * 5.0 + 0.4) * 0.45 * mouthBlend;
  return out.set(x, y, z);
}

function sampleTunnelTangent(s: number, out: THREE.Vector3): THREE.Vector3 {
  const eps = 0.002;
  const p0 = sampleTunnelCenter(Math.max(0, s - eps), new THREE.Vector3());
  const p1 = sampleTunnelCenter(Math.min(1, s + eps), new THREE.Vector3());
  return out.subVectors(p1, p0).normalize();
}

interface RockPbrMaps {
  map: THREE.CanvasTexture;
  normalMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
}

function createVolcanicKarstTextures(repeatX: number, repeatY: number): RockPbrMaps {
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

      const warp = valueNoise3D(cx * 1.8, cy * 1.8 + sy * 1.1, sx * 1.8) * 0.6;
      const strata = Math.sin(v * twoPi * 6.0 + warp * 2.3);
      const travertine = Math.sin(v * twoPi * 13.0 + warp * 3.0) * 0.5 + 0.5;
      const seam = 1.0 - Math.min(1.0, Math.abs(Math.sin(v * twoPi * 4.0 + warp * 1.6)) * 6.2);
      const macro = valueNoise3D(cx * 2.4 + 2.1, cy * 4.2 + sy * 3.2, sx * 2.4 - 1.4);
      const mid = valueNoise3D(cx * 6.2 - 3.3, cy * 7.8 + 1.1, sx * 6.2 + sy * 3.8);
      const pit = Math.abs(valueNoise3D(cx * 11.0 + 1.5, sy * 11.0 - 4.2, sx * 11.0));
      const verticalFlow = valueNoise3D(cx * 7.5 - 2.0, cy * 1.4 + 3.0, sx * 7.5 + 2.2);

      const h = Math.max(
        0,
        Math.min(
          1,
          0.5 +
            strata * 0.17 +
            (travertine - 0.5) * 0.13 +
            macro * 0.16 +
            mid * 0.11 -
            (1.0 - pit) * 0.12 -
            seam * 0.16
        )
      );
      heights[py * size + px] = h;

      const idx = (py * size + px) * 4;
      const shade = 0.72 + h * 0.46 - seam * 0.2;
      const mineral = Math.max(0, verticalFlow - 0.2) * 26;
      aImg.data[idx] = Math.max(0, Math.min(255, Math.round(196 * shade + strata * 10 + mineral)));
      aImg.data[idx + 1] = Math.max(0, Math.min(255, Math.round(198 * shade + strata * 6 + mineral)));
      aImg.data[idx + 2] = Math.max(0, Math.min(255, Math.round(188 * shade - strata * 4 + mineral * 0.9)));
      aImg.data[idx + 3] = 255;

      const roughVal = 0.76 - h * 0.12 - (0.5 + 0.5 * verticalFlow) * 0.08 + seam * 0.09;
      const rByte = Math.max(142, Math.min(216, Math.round(roughVal * 255)));
      rImg.data[idx] = rByte;
      rImg.data[idx + 1] = rByte;
      rImg.data[idx + 2] = rByte;
      rImg.data[idx + 3] = 255;
    }
  }

  const strength = 3.2;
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
  map.repeat.set(repeatX, repeatY);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;

  const normalMap = new THREE.CanvasTexture(normalCanvas);
  normalMap.wrapS = THREE.RepeatWrapping;
  normalMap.wrapT = THREE.RepeatWrapping;
  normalMap.repeat.set(repeatX, repeatY);
  normalMap.anisotropy = 4;

  const roughnessMap = new THREE.CanvasTexture(roughCanvas);
  roughnessMap.wrapS = THREE.RepeatWrapping;
  roughnessMap.wrapT = THREE.RepeatWrapping;
  roughnessMap.repeat.set(repeatX, repeatY);
  roughnessMap.anisotropy = 4;

  return { map, normalMap, roughnessMap };
}

/**
 * Builds the 600 ft (183m) tight scraping limestone feeder tunnel with noisy displaced walls,
 * vertex-color variation, rear end-cap plug, and flared opening into the cenote shaft.
 */
function buildFeederTunnelMesh(): THREE.Mesh {
  const lengthSegs = 132;
  const radialSegs = 22;
  const cols = radialSegs + 1;
  const rows = lengthSegs + 1;
  const vertCount = cols * rows;

  const positions = new Float32Array(vertCount * 3);
  const colors = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);

  const center = new THREE.Vector3();
  const nextCenter = new THREE.Vector3();
  const tangent = new THREE.Vector3();
  const right = new THREE.Vector3();
  const up = new THREE.Vector3();
  const worldUp = new THREE.Vector3(0, 1, 0);

  const warmLimestone = new THREE.Color(0x5d5747);
  const paleCalcite = new THREE.Color(0x8f8872);
  const tealAlgae = new THREE.Color(0x284745);
  const darkFissure = new THREE.Color(0x161918);
  const tmpCol = new THREE.Color();

  for (let r = 0; r < rows; r++) {
    const s = r / lengthSegs;
    sampleTunnelCenter(s, center);
    if (r < lengthSegs) {
      sampleTunnelCenter(Math.min(1, s + 1 / lengthSegs), nextCenter);
      tangent.subVectors(nextCenter, center).normalize();
    } else {
      sampleTunnelCenter(Math.max(0, s - 1 / lengthSegs), nextCenter);
      tangent.subVectors(center, nextCenter).normalize();
    }
    right.crossVectors(tangent, worldUp).normalize();
    up.crossVectors(right, tangent).normalize();

    // Base radius ~1.06m (diameter ~2.12m, squeezing organically down to ~1.65m in rocky ribs)
    // Back cap closes at s = 0; exit flares cleanly into the 40m vertical shaft at s = 0.96..1.0
    const backCapScale = r === 0 ? 0.02 : r === 1 ? 0.65 : 1.0;
    const exitFlare = smoothstep(0.955, 1.0, s);
    const baseRadius = (1.06 + exitFlare * 2.55) * backCapScale;

    for (let c = 0; c < cols; c++) {
      const u = c / radialSegs;
      const phi = c === radialSegs ? 0 : u * Math.PI * 2;
      const cosP = Math.cos(phi);
      const sinP = Math.sin(phi);

      const dirX = right.x * cosP + up.x * sinP;
      const dirY = right.y * cosP + up.y * sinP;
      const dirZ = right.z * cosP + up.z * sinP;

      // Multi-octave noisy limestone wall displacement (gentle oval flattening + rocky ribs)
      const nCoordX = center.x + dirX * 1.4;
      const nCoordY = center.y + dirY * 1.4;
      const nCoordZ = center.z + dirZ * 1.4;
      const macro = fbm3D(nCoordX * 0.42, nCoordY * 0.42, nCoordZ * 0.24, 3);
      const rib = Math.sin(s * Math.PI * 26.0 + macro * 2.8) * 0.08;
      const crag = valueNoise3D(nCoordX * 1.15, nCoordY * 1.15, nCoordZ * 0.85) * 0.11;
      const oval = 1.0 + 0.08 * Math.cos(phi * 2.0); // slightly wider horizontally than tall

      let rad = baseRadius * oval + (macro * 0.18 + rib + crag) * backCapScale * (1.0 - exitFlare * 0.35);
      if (r > 1) {
        // Keep interior passage safely navigable for 0.45m diver capsule while feeling tight (~1.64..2.3m)
        rad = Math.max(0.84, rad);
      }

      const idx = r * cols + c;
      const p3 = idx * 3;
      positions[p3] = center.x + dirX * rad;
      positions[p3 + 1] = center.y + dirY * rad;
      positions[p3 + 2] = center.z + dirZ * rad;

      uvs[idx * 2] = u;
      uvs[idx * 2 + 1] = s;

      // Vertex-color limestone variation (calcite veins, crevices, subtle teal near shallow entry/mouth)
      const band = Math.max(0, Math.min(1, 0.5 + macro * 0.65 + sinP * 0.15));
      const crevice = Math.max(0, Math.min(1, -crag * 3.5 + (0.95 - rad) * 0.6));
      tmpCol.copy(warmLimestone).lerp(paleCalcite, band * 0.48);
      tmpCol.lerp(darkFissure, crevice * 0.58);
      const shallowTint = Math.max(1.0 - smoothstep(0.0, 0.22, s), smoothstep(0.82, 1.0, s)) * 0.28;
      tmpCol.lerp(tealAlgae, shallowTint);
      colors[p3] = tmpCol.r;
      colors[p3 + 1] = tmpCol.g;
      colors[p3 + 2] = tmpCol.b;
    }
  }

  // Inward-facing triangles (verified winding: (a, cIdx, b) and (cIdx, d, b))
  const triCount = lengthSegs * radialSegs * 2;
  const indices = new Uint32Array(triCount * 3);
  let ptr = 0;
  for (let r = 0; r < lengthSegs; r++) {
    for (let c = 0; c < radialSegs; c++) {
      const a = r * cols + c;
      const b = (r + 1) * cols + c;
      const cIdx = r * cols + (c + 1);
      const d = (r + 1) * cols + (c + 1);

      indices[ptr++] = a;
      indices[ptr++] = cIdx;
      indices[ptr++] = b;

      indices[ptr++] = cIdx;
      indices[ptr++] = d;
      indices[ptr++] = b;
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  geo.computeVertexNormals();

  // Stitch radial seam normals
  const nAttr = geo.getAttribute('normal') as THREE.BufferAttribute;
  for (let r = 0; r < rows; r++) {
    const i0 = r * cols;
    const i1 = r * cols + radialSegs;
    const nx = nAttr.getX(i0) + nAttr.getX(i1);
    const ny = nAttr.getY(i0) + nAttr.getY(i1);
    const nz = nAttr.getZ(i0) + nAttr.getZ(i1);
    const len = Math.hypot(nx, ny, nz) || 1;
    nAttr.setXYZ(i0, nx / len, ny / len, nz / len);
    nAttr.setXYZ(i1, nx / len, ny / len, nz / len);
  }
  nAttr.needsUpdate = true;

  const maps = createVolcanicKarstTextures(2, 46);
  const mat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    map: maps.map,
    normalMap: maps.normalMap,
    normalScale: new THREE.Vector2(1.22, 1.22),
    roughnessMap: maps.roughnessMap,
    roughness: 1.0,
    metalness: 0.05,
    side: THREE.FrontSide,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'ZacatonFeederTunnel';
  mesh.receiveShadow = true;
  mesh.castShadow = false;
  return mesh;
}

/**
 * Builds the sheer 40m-wide vertical volcanic cenote shaft plunging to -345m (1,132 ft)
 * with NO bottom, massive 250 ft (-76.2m) rock overhang, carved feeder tunnel portal,
 * and matte black #000000 volcanic walls below the overhang.
 */
function buildVolcanicShaftMesh(): THREE.Mesh {
  const radialSegs = 68;
  const verticalSegs = 152;
  const cols = radialSegs + 1;
  const rows = verticalSegs + 1;
  const vertCount = cols * rows;

  const positions = new Float32Array(vertCount * 3);
  const colors = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);

  const upperTravertine = new THREE.Color(0x4b4c42);
  const upperMossTeal = new THREE.Color(0x1f3c3e);
  const paleStrata = new THREE.Color(0x73705e);
  const matteAbyssBlack = new THREE.Color(0x040505);
  const pureBlack = new THREE.Color(0x000000);
  const tmpCol = new THREE.Color();

  // Helper mapping row fraction v -> world Y (denser resolution near surface, tunnel portal, and 250 ft overhang)
  const yFromV = (v: number): number => {
    if (v <= 0.45) {
      // Top 110m (0..360 ft) gets 45% of vertical rows for crisp portal + 250 ft overhang detail
      return lerp(3.0, -110.0, v / 0.45);
    }
    return lerp(-110.0, -SHAFT_DEPTH_M, (v - 0.45) / 0.55);
  };

  for (let r = 0; r < rows; r++) {
    const v = r / verticalSegs;
    const yBase = yFromV(v);

    // Below 250 ft (-76.2m), walls transition to matte black volcanic basalt
    const belowOverhangMask = smoothstep(-66.0, -82.0, yBase);

    for (let c = 0; c < cols; c++) {
      const u = c / radialSegs;
      const theta = c === radialSegs ? 0 : u * Math.PI * 2;
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);

      const sx = cosT * SHAFT_RADIUS;
      const sz = sinT * SHAFT_RADIUS;

      const macro = fbm3D(sx * 0.065, yBase * 0.036, sz * 0.065, 3);
      const strata = Math.sin(yBase * 0.55 + macro * 2.2) * 0.65;
      const columns = Math.sin(theta * 14.0 + macro * 1.4) * 0.45;
      const crag = valueNoise3D(sx * 0.22, yBase * 0.18, sz * 0.22) * 0.9;

      let rad = SHAFT_RADIUS + macro * 2.1 + strata + columns + crag;

      // Massive rock overhang at 250 ft (-76.2m): juts dramatically inward across the -Z / -X / +X arc
      // creating a towering volcanic roof lip while leaving the parallel ropes (x = -3, +3; z = 0) unobstructed.
      const dyOver = (yBase - -OVERHANG_DEPTH_M) / 9.5;
      if (Math.abs(dyOver) < 1.6) {
        // Asymmetric profile: steep rocky brow on top, flat/undercut ceiling roof below
        const asymY = dyOver < 0 ? dyOver * 1.45 : dyOver * 0.85;
        const vertProfile = Math.exp(-(asymY * asymY * 1.9));
        // Strongest overhang projection on -Z (theta = -PI/2) wrapping around east & west walls
        const dThetaNorth = Math.abs(angleDiff(theta, -Math.PI * 0.5));
        const arcMask = 1.0 - smoothstep(0.65, 2.15, dThetaNorth);
        const overhangCrag = 0.86 + 0.28 * valueNoise3D(sx * 0.16, yBase * 0.24, sz * 0.16);
        const protrusion = 14.2 * vertProfile * arcMask * overhangCrag;
        rad -= protrusion;
      }

      // Guarantee vertical drop corridor around both parallel weighted ropes (x = -3..+3, z = -1..+5) stays clear
      let finalX = cosT * rad;
      let finalZ = sinT * rad;
      const ropeDistLeft = Math.hypot(finalX - LEFT_ROPE_X, finalZ - ROPE_Z);
      const ropeDistRight = Math.hypot(finalX - RIGHT_ROPE_X, finalZ - ROPE_Z);
      const minRopeClear = 3.2;
      if (ropeDistLeft < minRopeClear || ropeDistRight < minRopeClear) {
        const curR = Math.hypot(finalX, finalZ) || 1;
        const safeR = Math.max(curR, 7.6);
        finalX = (finalX / curR) * safeR;
        finalZ = (finalZ / curR) * safeR;
      }

      const idx = r * cols + c;
      const p3 = idx * 3;
      positions[p3] = finalX;
      positions[p3 + 1] = yBase;
      positions[p3 + 2] = finalZ;

      uvs[idx * 2] = u;
      uvs[idx * 2 + 1] = v;

      // Upper cenote travertine/teal -> matte black #000000 volcanic rock below 250 ft overhang
      const band = Math.max(0, Math.min(1, 0.5 + strata * 0.5 + macro * 0.4));
      tmpCol.copy(upperTravertine).lerp(paleStrata, band * 0.42);
      const surfaceAlgae = 1.0 - smoothstep(0.0, -34.0, yBase);
      tmpCol.lerp(upperMossTeal, surfaceAlgae * 0.45);
      // Below 250 ft overhang: dark matte basalt fading cleanly to pure #000000 in the deep abyss
      const abyssFade = smoothstep(-76.0, -145.0, yBase);
      tmpCol.lerp(matteAbyssBlack, belowOverhangMask * 0.92);
      tmpCol.lerp(pureBlack, abyssFade * 0.85);

      colors[p3] = tmpCol.r;
      colors[p3 + 1] = tmpCol.g;
      colors[p3 + 2] = tmpCol.b;
    }
  }

  // Build inward-facing index buffer, skipping the carved portal window where the 600 ft feeder tunnel enters
  const rawIndices: number[] = [];
  for (let r = 0; r < verticalSegs; r++) {
    const yMid = (yFromV(r / verticalSegs) + yFromV((r + 1) / verticalSegs)) * 0.5;
    for (let c = 0; c < radialSegs; c++) {
      const thetaMid = ((c + 0.5) / radialSegs) * Math.PI * 2;
      // Carve feeder tunnel portal at theta = PI/2 (+Z wall, x = 0) around y = -18.3m
      if (
        Math.abs(angleDiff(thetaMid, Math.PI * 0.5)) < 0.16 &&
        Math.abs(yMid - -18.3) < 2.9
      ) {
        continue;
      }

      const a = r * cols + c;
      const b = (r + 1) * cols + c;
      const cIdx = r * cols + (c + 1);
      const d = (r + 1) * cols + (c + 1);

      rawIndices.push(a, b, cIdx, b, d, cIdx);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(rawIndices);
  geo.computeVertexNormals();

  // Stitch radial seam normals
  const nAttr = geo.getAttribute('normal') as THREE.BufferAttribute;
  for (let r = 0; r < rows; r++) {
    const i0 = r * cols;
    const i1 = r * cols + radialSegs;
    const nx = nAttr.getX(i0) + nAttr.getX(i1);
    const ny = nAttr.getY(i0) + nAttr.getY(i1);
    const nz = nAttr.getZ(i0) + nAttr.getZ(i1);
    const len = Math.hypot(nx, ny, nz) || 1;
    nAttr.setXYZ(i0, nx / len, ny / len, nz / len);
    nAttr.setXYZ(i1, nx / len, ny / len, nz / len);
  }
  nAttr.needsUpdate = true;

  const maps = createVolcanicKarstTextures(14, 34);
  const mat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    map: maps.map,
    normalMap: maps.normalMap,
    normalScale: new THREE.Vector2(1.15, 1.15),
    roughnessMap: maps.roughnessMap,
    roughness: 1.0,
    metalness: 0.03,
    side: THREE.FrontSide,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'ZacatonVolcanicShaft';
  mesh.receiveShadow = true;
  mesh.castShadow = true;
  return mesh;
}

/**
 * Dynamic tubular rope mesh (1 draw call, zero per-frame allocations) that supports smooth
 * transition from taut vertical weighted line to dead-slack sagging catenary swaying in drift.
 */
class DynamicVerticalRope {
  public readonly mesh: THREE.Mesh;
  private readonly posAttr: THREE.BufferAttribute;
  private readonly radialSegs = 6;
  private readonly heightSegs = 88;
  private readonly radius = 0.030;
  private readonly baseX: number;
  private readonly baseZ: number;
  private readonly topY = -0.5;
  private readonly bottomY = -335.0;

  constructor(x: number, z: number, name: string) {
    this.baseX = x;
    this.baseZ = z;

    const cols = this.radialSegs + 1;
    const rows = this.heightSegs + 1;
    const positions = new Float32Array(cols * rows * 3);
    const uvs = new Float32Array(cols * rows * 2);
    const indices: number[] = [];

    for (let r = 0; r < rows; r++) {
      const v = r / this.heightSegs;
      for (let c = 0; c < cols; c++) {
        const u = c / this.radialSegs;
        const idx = r * cols + c;
        uvs[idx * 2] = u;
        uvs[idx * 2 + 1] = v * 90;
      }
    }
    for (let r = 0; r < this.heightSegs; r++) {
      for (let c = 0; c < this.radialSegs; c++) {
        const a = r * cols + c;
        const b = (r + 1) * cols + c;
        const cIdx = r * cols + (c + 1);
        const d = (r + 1) * cols + (c + 1);
        indices.push(a, cIdx, b, cIdx, d, b);
      }
    }

    const geo = new THREE.BufferGeometry();
    this.posAttr = new THREE.BufferAttribute(positions, 3);
    this.posAttr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', this.posAttr);
    geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geo.setIndex(indices);

    const mat = new THREE.MeshStandardMaterial({
      color: 0xd9dfd2,
      roughness: 0.72,
      metalness: 0.04,
      emissive: new THREE.Color(0x091214),
      emissiveIntensity: 0.25,
    });

    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.name = name;
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;

    this.update(0, 0);
  }

  public setShallowSheen(sheen: number): void {
    const mat = this.mesh.material as THREE.MeshStandardMaterial;
    // Slight upper-water visibility bounce; clamps strictly to 0.0 below 250 ft overhang
    mat.emissiveIntensity = Math.max(0, Math.min(0.45, sheen));
  }

  public update(elapsedSec: number, slackAmount: number): void {
    const arr = this.posAttr.array as Float32Array;
    const cols = this.radialSegs + 1;
    const rows = this.heightSegs + 1;

    for (let r = 0; r < rows; r++) {
      const v = r / this.heightSegs;
      // Denser spacing in top 80m so slack catenary curve at 60 ft looks ultra-smooth
      const y =
        v <= 0.45
          ? lerp(this.topY, -85.0, v / 0.45)
          : lerp(-85.0, this.bottomY, (v - 0.45) / 0.55);
      const depthM = Math.max(0, -y);

      let cx = this.baseX;
      let cz = this.baseZ;

      if (slackAmount > 0.001) {
        // Dead-slack unweighted catenary bow + gentle drifting S-wave sway
        const anchorPin = smoothstep(0.0, 6.0, depthM);
        const catenaryArch = Math.sin(Math.min(Math.PI, (depthM / 46.0) * Math.PI)) * 1.85;
        const deepDrift = smoothstep(14.0, 95.0, depthM) * 1.45;
        const swayA = Math.sin(elapsedSec * 0.55 + depthM * 0.11) * 0.36;
        const swayB = Math.cos(elapsedSec * 0.42 + depthM * 0.085) * 0.32;
        const looseLoop = Math.sin(depthM * 0.22 - 0.7) * 0.48 * anchorPin;

        cx += (catenaryArch + deepDrift * 0.65 + looseLoop + swayA) * slackAmount * anchorPin;
        cz += (-catenaryArch * 0.48 + swayB - deepDrift * 0.55) * slackAmount * anchorPin;
      } else {
        // Subtle taut underwater vibration
        const pin = smoothstep(0.0, 4.0, depthM);
        cx += Math.sin(elapsedSec * 0.65 + depthM * 0.07) * 0.025 * pin;
      }

      for (let c = 0; c < cols; c++) {
        const ang = (c / this.radialSegs) * Math.PI * 2;
        const idx3 = (r * cols + c) * 3;
        arr[idx3] = cx + Math.cos(ang) * this.radius;
        arr[idx3 + 1] = y;
        arr[idx3 + 2] = cz + Math.sin(ang) * this.radius;
      }
    }

    this.posAttr.needsUpdate = true;
    this.mesh.geometry.computeVertexNormals();
  }
}

/**
 * Builds 36 staged cylinders clipped along both parallel weighted ropes at 60/100/200/300/450 ft
 * using 1 InstancedMesh for brushed-metal cylinder bodies + 1 InstancedMesh for valves/clips (2 draw calls total).
 */
function buildStagedTanksInstanced(): {
  tankBodies: THREE.InstancedMesh;
  tankValves: THREE.InstancedMesh;
  totalCount: number;
} {
  const totalCount = STAGE_STOPS.reduce((sum, s) => sum + s.perRope * 2, 0);
  const tex = getSharedDiverTextures();

  // Single lathed aluminum/steel stage bottle (r = 0.096m, h = 0.74m, domed top & neck)
  const lathePts = [
    new THREE.Vector2(0.001, -0.37),
    new THREE.Vector2(0.094, -0.37),
    new THREE.Vector2(0.096, -0.34),
    new THREE.Vector2(0.096, 0.20),
    new THREE.Vector2(0.088, 0.27),
    new THREE.Vector2(0.062, 0.32),
    new THREE.Vector2(0.026, 0.35),
    new THREE.Vector2(0.026, 0.38),
    new THREE.Vector2(0.001, 0.38),
  ];
  const bodyGeo = new THREE.LatheGeometry(lathePts, 16);

  // Brushed metal PBR material (metalness ~0.82, roughness ~0.35 via brushed steel map)
  // Includes a light-gated dark-water brushed sheen so metalness 0.82 gleams cleanly under torchlight
  // without ever glowing in unlit abyssal black.
  const bodyMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    metalness: 0.80,
    roughness: 1.0,
    roughnessMap: tex.steelRoughness,
    normalMap: tex.steelNormal,
    normalScale: new THREE.Vector2(0.65, 0.65),
  });

  // Valve + DIN turret + rigging band + carabiner clip merged into 1 geometry
  const neck = new THREE.CylinderGeometry(0.024, 0.028, 0.09, 10);
  neck.translate(0, 0.42, 0);
  const knob = new THREE.CylinderGeometry(0.024, 0.024, 0.055, 10);
  knob.rotateZ(Math.PI / 2);
  knob.translate(0.036, 0.44, 0);
  const upperBand = new THREE.TorusGeometry(0.098, 0.011, 8, 16);
  upperBand.rotateX(Math.PI / 2);
  upperBand.translate(0, 0.14, 0);
  const lowerBand = new THREE.TorusGeometry(0.098, 0.011, 8, 16);
  lowerBand.rotateX(Math.PI / 2);
  lowerBand.translate(0, -0.22, 0);
  const clip = new THREE.TorusGeometry(0.035, 0.008, 6, 12);
  clip.translate(-0.11, 0.42, 0);

  const nonIdx = [neck, knob, upperBand, lowerBand, clip].map((g) => {
    const ni = g.index ? g.toNonIndexed() : g;
    if (ni !== g) g.dispose();
    if (!ni.getAttribute('normal')) ni.computeVertexNormals();
    if (!ni.getAttribute('uv')) {
      const cnt = ni.getAttribute('position').count;
      ni.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(cnt * 2), 2));
    }
    return ni;
  });
  const valveGeo = mergeGeometries(nonIdx, false);
  for (const g of nonIdx) g.dispose();
  if (!valveGeo) {
    throw new Error('Failed to merge staged tank valve geometry');
  }

  const valveMat = new THREE.MeshStandardMaterial({
    color: 0x353b40,
    metalness: 0.72,
    roughness: 0.38,
  });

  const tankBodies = new THREE.InstancedMesh(bodyGeo, bodyMat, totalCount);
  tankBodies.name = 'ZacatonStagedTanks';
  tankBodies.castShadow = false;
  tankBodies.receiveShadow = false;
  tankBodies.frustumCulled = false;

  const tankValves = new THREE.InstancedMesh(valveGeo, valveMat, totalCount);
  tankValves.name = 'ZacatonStagedTankValves';
  tankValves.castShadow = false;
  tankValves.receiveShadow = false;
  tankValves.frustumCulled = false;

  const dummy = new THREE.Object3D();
  const col = new THREE.Color();
  let instIdx = 0;

  for (let sIdx = 0; sIdx < STAGE_STOPS.length; sIdx++) {
    const stop = STAGE_STOPS[sIdx]!;
    const baseY = -stop.depthFt * FEET_TO_METERS;

    for (let side = 0; side < 2; side++) {
      const ropeX = side === 0 ? LEFT_ROPE_X : RIGHT_ROPE_X;
      for (let k = 0; k < stop.perRope; k++) {
        // Fan clustered bottles radially around the weighted rope at slight vertical staggers
        const ang = (k / stop.perRope) * Math.PI * 2 + side * 0.8 + sIdx * 0.55;
        const radialOffset = 0.24 + (k % 2) * 0.05;
        const yStagger = (k - (stop.perRope - 1) * 0.5) * 0.34;

        dummy.position.set(
          ropeX + Math.cos(ang) * radialOffset,
          baseY + yStagger,
          ROPE_Z + Math.sin(ang) * radialOffset
        );
        // Natural hanging tilt off carabiner clip
        dummy.rotation.set(
          Math.sin(ang) * 0.14,
          -ang,
          -Math.cos(ang) * 0.14
        );
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();

        tankBodies.setMatrixAt(instIdx, dummy.matrix);
        tankValves.setMatrixAt(instIdx, dummy.matrix);

        // Subtle per-cylinder metallic patina variation
        col.setHex(stop.colorHex);
        const lumShift = 0.88 + ((instIdx * 37) % 11) * 0.025;
        col.multiplyScalar(lumShift);
        tankBodies.setColorAt(instIdx, col);

        instIdx++;
      }
    }
  }

  tankBodies.instanceMatrix.needsUpdate = true;
  if (tankBodies.instanceColor) tankBodies.instanceColor.needsUpdate = true;
  tankValves.instanceMatrix.needsUpdate = true;

  return { tankBodies, tankValves, totalCount };
}

/**
 * Builds the 450 ft tucked cylinder (1 draw call) and dynamic whipping regulator hose (1 draw call)
 * attached to the diver's left-ribcage mount during Beat 4 (freeflow).
 */
class FreeFlowRigProps {
  public readonly group = new THREE.Group();
  private readonly hoseMesh: THREE.Mesh;
  private readonly hosePosAttr: THREE.BufferAttribute;
  private readonly hoseSegs = 26;
  private readonly hoseRadSegs = 8;
  private readonly hoseRadius = 0.017;
  private readonly hoseTipLocal = new THREE.Vector3();
  private readonly hoseDirLocal = new THREE.Vector3(-1, 0.4, -0.3);
  private readonly tipWorld = new THREE.Vector3();
  private readonly dirWorld = new THREE.Vector3();
  private readonly quatScratch = new THREE.Quaternion();
  private readonly pts: THREE.Vector3[] = [];
  private readonly prevTangent = new THREE.Vector3();
  private readonly normalVec = new THREE.Vector3();
  private readonly binormalVec = new THREE.Vector3();
  private readonly worldUp = new THREE.Vector3(0, 1, 0);

  constructor() {
    this.group.name = 'FreeFlowRigProps';
    this.group.visible = false;

    const tex = getSharedDiverTextures();

    // 1. Tucked brushed-metal 450 ft staged cylinder + top valve + yellow tape collar (1 merged draw call)
    const lathePts = [
      new THREE.Vector2(0.001, -0.32),
      new THREE.Vector2(0.084, -0.32),
      new THREE.Vector2(0.086, -0.29),
      new THREE.Vector2(0.086, 0.16),
      new THREE.Vector2(0.078, 0.23),
      new THREE.Vector2(0.052, 0.27),
      new THREE.Vector2(0.022, 0.30),
      new THREE.Vector2(0.022, 0.33),
      new THREE.Vector2(0.001, 0.33),
    ];
    const cylGeo = new THREE.LatheGeometry(lathePts, 16);
    // Align cylinder along diver's torso (-Z forward toward left hand, +Z back toward hip)
    cylGeo.rotateX(-Math.PI / 2);

    const valveStem = new THREE.CylinderGeometry(0.022, 0.026, 0.09, 10);
    valveStem.rotateX(-Math.PI / 2);
    valveStem.translate(0, 0, -0.35);

    const valveKnob = new THREE.CylinderGeometry(0.028, 0.028, 0.05, 10);
    valveKnob.rotateZ(Math.PI / 2);
    valveKnob.translate(-0.04, 0.01, -0.37);

    const regFirstStage = new THREE.CylinderGeometry(0.032, 0.032, 0.07, 10);
    regFirstStage.rotateZ(Math.PI / 2);
    regFirstStage.translate(0.03, 0.02, -0.36);

    const parts = [cylGeo, valveStem, valveKnob, regFirstStage].map((g) => {
      const ni = g.index ? g.toNonIndexed() : g;
      if (ni !== g) g.dispose();
      if (!ni.getAttribute('normal')) ni.computeVertexNormals();
      if (!ni.getAttribute('uv')) {
        const cnt = ni.getAttribute('position').count;
        ni.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(cnt * 2), 2));
      }
      return ni;
    });
    const tankGeo = mergeGeometries(parts, false);
    for (const p of parts) p.dispose();
    if (!tankGeo) throw new Error('Failed to build tucked free-flow cylinder');

    const tankMat = new THREE.MeshStandardMaterial({
      color: 0xaab8c2,
      metalness: 0.80,
      roughness: 1.0,
      roughnessMap: tex.steelRoughness,
      normalMap: tex.steelNormal,
      normalScale: new THREE.Vector2(0.65, 0.65),
      emissive: new THREE.Color(0x1e282e),
      emissiveIntensity: 0.42,
    });
    const tankMesh = new THREE.Mesh(tankGeo, tankMat);
    tankMesh.name = 'TuckedStage450Tank';
    this.group.add(tankMesh);

    // 2. Dynamic whipping regulator hose (high-vis technical yellow-amber jacket, 1 draw call)
    const cols = this.hoseRadSegs + 1;
    const rows = this.hoseSegs + 1;
    for (let i = 0; i < rows; i++) {
      this.pts.push(new THREE.Vector3());
    }
    const positions = new Float32Array(cols * rows * 3);
    const uvs = new Float32Array(cols * rows * 2);
    const indices: number[] = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const idx = r * cols + c;
        uvs[idx * 2] = c / this.hoseRadSegs;
        uvs[idx * 2 + 1] = r / this.hoseSegs;
      }
    }
    for (let r = 0; r < this.hoseSegs; r++) {
      for (let c = 0; c < this.hoseRadSegs; c++) {
        const a = r * cols + c;
        const b = (r + 1) * cols + c;
        const cIdx = r * cols + (c + 1);
        const d = (r + 1) * cols + (c + 1);
        indices.push(a, cIdx, b, cIdx, d, b);
      }
    }

    const hoseGeo = new THREE.BufferGeometry();
    this.hosePosAttr = new THREE.BufferAttribute(positions, 3);
    this.hosePosAttr.setUsage(THREE.DynamicDrawUsage);
    hoseGeo.setAttribute('position', this.hosePosAttr);
    hoseGeo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    hoseGeo.setIndex(indices);

    const hoseMat = new THREE.MeshStandardMaterial({
      color: 0xe6be32,
      roughness: 0.46,
      metalness: 0.08,
      emissive: new THREE.Color(0x3a2d08),
      emissiveIntensity: 0.55,
    });
    this.hoseMesh = new THREE.Mesh(hoseGeo, hoseMat);
    this.hoseMesh.name = 'WhippingFreeFlowHose';
    this.hoseMesh.frustumCulled = false;
    this.group.add(this.hoseMesh);

    this.updateHose(0, true);
  }

  public updateHose(elapsedSec: number, valveOpen: boolean): void {
    const rows = this.hoseSegs + 1;
    const cols = this.hoseRadSegs + 1;
    const whipAmp = valveOpen ? 1.0 : 0.14;
    const freq = valveOpen ? 17.5 : 2.8;

    // Origin at the top first-stage turret of the tucked cylinder
    const ox = -0.02;
    const oy = 0.04;
    const oz = -0.36;

    for (let r = 0; r < rows; r++) {
      const t = r / this.hoseSegs;
      const env = t * t; // Fixed at turret, wild whipping free end
      const len = 1.18;

      // Sweeps prominently outward to diver's left (-X) and upward (+Y) so it reads unmistakably in 3rd person
      const baseX = ox - t * len * 0.78;
      const baseY = oy + Math.sin(t * Math.PI * 0.82) * 0.34 + t * 0.24;
      const baseZ = oz - t * 0.26 + Math.sin(t * Math.PI) * 0.16;

      const waveX = Math.sin(elapsedSec * freq - t * 6.8) * 0.22 * env * whipAmp;
      const waveY =
        (Math.cos(elapsedSec * (freq * 1.17) - t * 7.6) * 0.28 +
          Math.sin(elapsedSec * (freq * 1.83) - t * 10.5) * 0.10) *
        env *
        whipAmp;
      const waveZ =
        Math.sin(elapsedSec * (freq * 0.91) - t * 5.9 + 1.2) * 0.24 * env * whipAmp;

      this.pts[r]!.set(baseX + waveX, baseY + waveY, baseZ + waveZ);
    }

    this.hoseTipLocal.copy(this.pts[rows - 1]!);
    this.hoseDirLocal.subVectors(this.pts[rows - 1]!, this.pts[rows - 2]!).normalize();

    const arr = this.hosePosAttr.array as Float32Array;
    for (let r = 0; r < rows; r++) {
      const p = this.pts[r]!;
      if (r < rows - 1) {
        this.prevTangent.subVectors(this.pts[r + 1]!, p).normalize();
      } else {
        this.prevTangent.subVectors(p, this.pts[r - 1]!).normalize();
      }
      this.normalVec.crossVectors(this.prevTangent, this.worldUp);
      if (this.normalVec.lengthSq() < 1e-4) {
        this.normalVec.set(1, 0, 0);
      } else {
        this.normalVec.normalize();
      }
      this.binormalVec.crossVectors(this.prevTangent, this.normalVec).normalize();

      // Slight flare at the very free tip representing the blown second-stage regulator body
      const rad = r >= rows - 2 ? this.hoseRadius * 2.15 : this.hoseRadius;
      for (let c = 0; c < cols; c++) {
        const ang = (c / this.hoseRadSegs) * Math.PI * 2;
        const cosA = Math.cos(ang);
        const sinA = Math.sin(ang);
        const idx3 = (r * cols + c) * 3;
        arr[idx3] = p.x + (this.normalVec.x * cosA + this.binormalVec.x * sinA) * rad;
        arr[idx3 + 1] = p.y + (this.normalVec.y * cosA + this.binormalVec.y * sinA) * rad;
        arr[idx3 + 2] = p.z + (this.normalVec.z * cosA + this.binormalVec.z * sinA) * rad;
      }
    }

    this.hosePosAttr.needsUpdate = true;
    this.hoseMesh.geometry.computeVertexNormals();
  }

  public getTipWorld(outPos: THREE.Vector3, outDir: THREE.Vector3): void {
    this.group.updateMatrixWorld(true);
    outPos.copy(this.hoseTipLocal).applyMatrix4(this.group.matrixWorld);
    this.group.getWorldQuaternion(this.quatScratch);
    outDir.copy(this.hoseDirLocal).applyQuaternion(this.quatScratch).normalize();
  }

  public getScratchTip(outPos: THREE.Vector3, outDir: THREE.Vector3): void {
    this.getTipWorld(this.tipWorld, this.dirWorld);
    outPos.copy(this.tipWorld);
    outDir.copy(this.dirWorld);
  }
}

/**
 * Builds the Support Diver's readable 3D underwater dive slate ("HE'S GONE — HOLD DECO")
 * as a single 1-draw-call CanvasTexture board with high-contrast grease-pencil marker lettering.
 */
function buildDiveSlateMesh(): THREE.Mesh {
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 640;
  const ctx = canvas.getContext('2d')!;

  // Matte off-white underwater PVC dive slate background with subtle wet patina
  ctx.fillStyle = '#e7ece8';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Dark recessed edge bevel & corner lanyard hole
  ctx.strokeStyle = '#252c2a';
  ctx.lineWidth = 22;
  ctx.strokeRect(11, 11, canvas.width - 22, canvas.height - 22);

  ctx.strokeStyle = '#9aa8a2';
  ctx.lineWidth = 4;
  ctx.strokeRect(32, 32, canvas.width - 64, canvas.height - 64);

  // Subtle horizontal ruled slate lines (classic scuba underwater notepad)
  ctx.strokeStyle = 'rgba(95, 115, 110, 0.22)';
  ctx.lineWidth = 3;
  for (let y = 130; y < 560; y += 92) {
    ctx.beginPath();
    ctx.moveTo(56, y);
    ctx.lineTo(canvas.width - 56, y);
    ctx.stroke();
  }

  // Lanyard clip hole at top-left
  ctx.beginPath();
  ctx.arc(76, 76, 18, 0, Math.PI * 2);
  ctx.fillStyle = '#181e1c';
  ctx.fill();
  ctx.strokeStyle = '#5a6863';
  ctx.lineWidth = 4;
  ctx.stroke();

  // Top small depth/note stamp
  ctx.fillStyle = '#485852';
  ctx.font = 'bold 30px monospace';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillText('60 FT SUPPORT', canvas.width - 60, 76);

  // Subtle wet grease-pencil smudges for tactile realism
  ctx.fillStyle = 'rgba(20, 28, 26, 0.05)';
  ctx.fillRect(90, 210, 840, 14);
  ctx.fillRect(140, 440, 740, 16);

  // Bold, unmistakable hand-printed waterproof marker message: "HE'S GONE — HOLD DECO"
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#090c0b';

  ctx.font = '900 132px sans-serif';
  ctx.fillText("HE'S GONE", canvas.width * 0.5, 232);

  // Heavy hand-drawn em-dash divider
  ctx.fillStyle = '#141918';
  ctx.fillRect(canvas.width * 0.5 - 125, 326, 250, 18);

  ctx.fillStyle = '#090c0b';
  ctx.font = '900 128px sans-serif';
  ctx.fillText('HOLD DECO', canvas.width * 0.5, 452);

  // Crisp double underline under HOLD DECO
  ctx.strokeStyle = '#141918';
  ctx.lineWidth = 12;
  ctx.beginPath();
  ctx.moveTo(155, 534);
  ctx.lineTo(canvas.width - 155, 530);
  ctx.stroke();

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;

  // Generous expedition communication slate (0.94m x 0.59m) so lettering stays razor-sharp in wide VoidDread framing
  const geo = new THREE.PlaneGeometry(0.94, 0.59);
  const mat = new THREE.MeshStandardMaterial({
    map: tex,
    roughness: 0.62,
    metalness: 0.02,
    emissive: new THREE.Color(0xdce8e4),
    emissiveMap: tex,
    emissiveIntensity: 0.62, // Torch-lit wet white slate reflectance without blowing out black marker strokes
    side: THREE.DoubleSide,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'SupportDiverDiveSlate';
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  return mesh;
}

export interface Level3RuntimeDeps {
  scene: THREE.Scene;
  renderer: THREE.WebGLRenderer;
  camera: THREE.PerspectiveCamera;
  controller: DiveController;
  tpCamera: ThirdPersonCamera;
  diverRig: DiverRig;
  animator: DiverAnimator;
  gearDisplay: DiegeticGearDisplay;
  abyssRig: AbyssSceneRig;
  siltSystem: SiltSystem;
  audio: ProceduralDiveAudio;
  snapRigAndCamera: (wristActive: boolean) => void;
}

export class Level3Zacaton {
  public readonly group = new THREE.Group();
  public readonly feederTunnelMesh: THREE.Mesh;
  public readonly shaftMesh: THREE.Mesh;
  public readonly surfaceMesh: THREE.Mesh;
  public readonly colliderMeshes: THREE.Mesh[];
  public readonly depthPrePassHideListExtras: THREE.Object3D[] = [];

  public readonly leftRope: DynamicVerticalRope;
  public readonly rightRope: DynamicVerticalRope;
  public readonly stagedTankBodies: THREE.InstancedMesh;
  public readonly stagedTankValves: THREE.InstancedMesh;
  public readonly stagedTankCount: number;

  // Shallow cenote teal surface ambient (clamps strictly to 0.0 below 250 ft overhang)
  private readonly surfaceHemiLight: THREE.HemisphereLight;
  // Single non-shadow-casting AI torch SpotLight (reused between Legend and Support Diver)
  private readonly aiTorchLight: THREE.SpotLight;

  // Real cave_diver.glb clones (SkeletonUtils.clone — zero primitive characters)
  private legendDiver: ClonedAiDiver | null = null;
  private legendTorchCone: TorchBeamConeHandle | null = null;
  private legendLensMesh: THREE.Mesh | null = null;

  private supportDiver: ClonedAiDiver | null = null;
  private supportTorchCone: TorchBeamConeHandle | null = null;
  private readonly diveSlateMesh: THREE.Mesh;

  private readonly freeFlowProps = new FreeFlowRigProps();
  private readonly debrief = new ClinicalDebrief();
  private tankManager: TankManager | null = null;
  private deps: Level3RuntimeDeps | null = null;

  // Beat state machine
  public beat: ZacatonBeat = 'feeder';
  public decoClear = false;
  private elapsedSec = 0;
  private beatElapsedSec = 0;
  private maxDepthFt = 0;
  private peakHpns = 0;
  private decoHeldSec = 0;
  private decoRemainingSec = 180.0;
  private freeFlowSurvived = false;
  private hpnsAborted = false;
  private legendDepthM = 28.0;
  private supportPhaseSec = 0;
  private supportPinnedForShot = false;
  private rmbHeld = false;
  private ceilingCheckAccum = 0;
  private ceilingTrapped = false;
  private freeFlowBubbleAccum = 0;

  // Dynamic fog colors (0x031114 near surface -> exact 0x000000 below 250 ft)
  private readonly fogTeal = new THREE.Color(0x031114);
  private readonly fogBlack = new THREE.Color(0x000000);
  private readonly activeFogColor = new THREE.Color(0x031114);

  // Scratch vectors (zero per-frame heap allocations)
  private readonly upDir = new THREE.Vector3(0, 1, 0);
  private readonly hoseTipWorld = new THREE.Vector3();
  private readonly hoseDirWorld = new THREE.Vector3();
  private readonly slateLookTarget = new THREE.Vector3();
  private readonly tunnelSpawnPos = new THREE.Vector3();
  private readonly tunnelSpawnDir = new THREE.Vector3();

  private readonly boundMouseDown: (e: MouseEvent) => void;
  private readonly boundMouseUp: (e: MouseEvent) => void;
  private readonly boundContextMenu: (e: MouseEvent) => void;
  private readonly boundBlur: () => void;

  constructor() {
    this.group.name = 'Level3ZacatonRoot';

    // 1. Cave geometry: 600 ft limestone feeder tunnel + 40m floorless volcanic shaft w/ 250 ft overhang
    this.feederTunnelMesh = buildFeederTunnelMesh();
    this.shaftMesh = buildVolcanicShaftMesh();
    this.group.add(this.feederTunnelMesh);
    this.group.add(this.shaftMesh);
    this.colliderMeshes = [this.feederTunnelMesh, this.shaftMesh];

    // 2. Cenote sunlit teal surface disk at y = 0 (dies cleanly into fog below 250 ft)
    const surfGeo = new THREE.CircleGeometry(SHAFT_RADIUS + 1.5, 48);
    surfGeo.rotateX(Math.PI / 2);
    const surfMat = new THREE.MeshBasicMaterial({
      color: 0x0e4c56,
      transparent: true,
      opacity: 0.72,
      fog: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.surfaceMesh = new THREE.Mesh(surfGeo, surfMat);
    this.surfaceMesh.name = 'ZacatonSurfaceDisk';
    this.surfaceMesh.position.y = -0.05;
    this.group.add(this.surfaceMesh);

    // 3. Two parallel vertical weighted ropes at x = -3 and x = +3
    this.leftRope = new DynamicVerticalRope(LEFT_ROPE_X, ROPE_Z, 'PlayerWeightedRope');
    this.rightRope = new DynamicVerticalRope(RIGHT_ROPE_X, ROPE_Z, 'LegendWeightedRope');
    this.group.add(this.leftRope.mesh);
    this.group.add(this.rightRope.mesh);

    // 4. 36 staged cylinders at 60 / 100 / 200 / 300 / 450 ft (1 InstancedMesh + 1 Valve InstancedMesh)
    const staged = buildStagedTanksInstanced();
    this.stagedTankBodies = staged.tankBodies;
    this.stagedTankValves = staged.tankValves;
    this.stagedTankCount = staged.totalCount;
    this.group.add(this.stagedTankBodies);
    this.group.add(this.stagedTankValves);

    // 5. Shallow daylight teal ambient (sky teal from above, #000000 from below; dies to 0.0 below 250 ft)
    this.surfaceHemiLight = new THREE.HemisphereLight(0x2a8896, 0x000000, 0.55);
    this.group.add(this.surfaceHemiLight);

    // 6. Single non-shadow-casting AI torch SpotLight (Legend during descent/HPNS, Support Diver during deco)
    this.aiTorchLight = new THREE.SpotLight(0xfff1d4, 1500, 44, 0.42, 0.74, 1.55);
    this.aiTorchLight.castShadow = false;
    this.aiTorchLight.visible = false;
    this.group.add(this.aiTorchLight);
    this.group.add(this.aiTorchLight.target);

    // 7. Readable 3D dive slate (mounted onto Support Diver once cloned)
    this.diveSlateMesh = buildDiveSlateMesh();
    this.diveSlateMesh.visible = false;
    this.group.add(this.diveSlateMesh);

    // Compute default feeder tunnel spawn pose (s = 0.72 inside the 600 ft throat heading toward cenote)
    sampleTunnelCenter(0.72, this.tunnelSpawnPos);
    sampleTunnelTangent(0.72, this.tunnelSpawnDir);

    this.depthPrePassHideListExtras.push(
      this.surfaceMesh,
      this.leftRope.mesh,
      this.rightRope.mesh,
      this.diveSlateMesh
    );

    // RMB valve-feathering listeners (ONLY act when beat === 'freeflow')
    this.boundMouseDown = (e: MouseEvent) => {
      if (e.button === 2 && this.beat === 'freeflow') {
        this.rmbHeld = true;
      }
    };
    this.boundMouseUp = (e: MouseEvent) => {
      if (e.button === 2) {
        this.rmbHeld = false;
      }
    };
    this.boundContextMenu = (e: MouseEvent) => {
      e.preventDefault();
    };
    this.boundBlur = () => {
      this.rmbHeld = false;
    };
    window.addEventListener('mousedown', this.boundMouseDown);
    window.addEventListener('mouseup', this.boundMouseUp);
    window.addEventListener('contextmenu', this.boundContextMenu);
    window.addEventListener('blur', this.boundBlur);
  }

  public getSpawnPosition(): THREE.Vector3 {
    return this.tunnelSpawnPos.clone();
  }

  public getSpawnYaw(): number {
    return Math.atan2(-this.tunnelSpawnDir.x, -this.tunnelSpawnDir.z);
  }

  /**
   * Async attachment after player DiverRig is loaded: clones Legend & Support Diver from
   * the cached cave_diver.glb (SkeletonUtils.clone), attaches free-flow props & TankManager.
   */
  public async initRuntime(deps: Level3RuntimeDeps): Promise<void> {
    this.deps = deps;

    // Configure diegetic LCD wrist computer for Level 3
    deps.gearDisplay.setDisplayStyle('lcd');

    // Attach tucked 450 ft tank + whipping hose directly to player rig's left-ribcage mount
    deps.diverRig.freeFlowTankMount.add(this.freeFlowProps.group);

    // Build TankManager (applies 200 lb heavy inertia + Air/Heliair/Trimix)
    this.tankManager = new TankManager(deps.controller, deps.animator);
    deps.gearDisplay.setLcdTelemetry(this.tankManager.lcdTelemetry);

    // Bind 1/2/3 gas switching & E interact (stage swap) via clean DiveController callbacks
    deps.controller.setLevelCallbacks(
      (slot) => this.handleGasSwitch(slot),
      () => this.handleInteract()
    );

    // Clone real cave_diver.glb for Legend & Support Diver (zero primitive characters!)
    const [legend, support] = await Promise.all([
      DiverRig.createAiClone('LegendDiver'),
      DiverRig.createAiClone('SupportDiver'),
    ]);

    this.legendDiver = legend;
    this.legendTorchCone = createTorchBeamCone(32.0, 0xfff5dc, 0x5c969e);
    this.legendTorchCone.uniforms.uIntensity.value = 0.28;
    legend.torchMount.add(this.legendTorchCone.mesh);

    const lensGeo = new THREE.CylinderGeometry(0.036, 0.036, 0.012, 12);
    lensGeo.rotateX(Math.PI / 2);
    const lensMat = new THREE.MeshBasicMaterial({ color: 0xfff8e4 });
    this.legendLensMesh = new THREE.Mesh(lensGeo, lensMat);
    legend.torchMount.add(this.legendLensMesh);

    legend.root.visible = false;
    this.group.add(legend.root);
    this.depthPrePassHideListExtras.push(legend.root);

    this.supportDiver = support;
    this.supportTorchCone = createTorchBeamCone(12.0, 0xeef8ff, 0x4b8792);
    this.supportTorchCone.uniforms.uIntensity.value = 0.14;
    support.torchMount.add(this.supportTorchCone.mesh);

    support.root.visible = false;
    this.group.add(support.root);
    this.depthPrePassHideListExtras.push(support.root);

    // Initialize in Beat 1 (Feeder Tunnel)
    this.jumpToBeat('feeder', false);
  }

  public getTankManager(): TankManager | null {
    return this.tankManager;
  }

  public isCeilingTrapped(): boolean {
    return this.ceilingTrapped;
  }

  public syncPostCamera(): void {
    if (!this.deps || !this.diveSlateMesh.visible) return;
    this.deps.camera.getWorldPosition(this.slateLookTarget);
    this.diveSlateMesh.lookAt(this.slateLookTarget);
  }

  public handleGasSwitch(slot: 1 | 2 | 3): void {
    if (!this.tankManager) return;
    this.tankManager.switchSlot(slot);
  }

  public handleInteract(): void {
    if (!this.deps || !this.tankManager) return;
    const depthFt = this.deps.controller.physiology.depthFt;
    const distToLeftRope = Math.hypot(
      this.deps.controller.position.x - LEFT_ROPE_X,
      this.deps.controller.position.z - ROPE_Z
    );
    if (distToLeftRope > 5.5) return;

    // Activate 450 ft blown staged cylinder when ascending from HPNS/deep drop
    if (
      (this.beat === 'hpns' || (this.beat === 'ropes' && this.maxDepthFt > 600)) &&
      depthFt >= 390 &&
      depthFt <= 510
    ) {
      this.enterFreeFlowBeat();
      return;
    }

    // Clip into working 300 ft stage tank to recover from blown 450 ft free-flow
    if (this.beat === 'freeflow' && depthFt <= 345) {
      this.freeFlowSurvived = true;
      this.tankManager.activateStage300Working();
      this.deps.audio.setFreeFlowRoar(false, 0);
      this.freeFlowProps.group.visible = false;
      this.deps.animator.setFreeFlowPose(false, false);
      this.deps.tpCamera.customExploreOffsetX = null;
      this.enterDecoBeat();
      return;
    }

    // Clip into 60 ft / 100 ft deco stage mix during deco beat
    if (this.beat === 'deco' && depthFt <= 115) {
      this.tankManager.activateDecoStage();
    }
  }

  private enterFreeFlowBeat(): void {
    if (!this.deps || !this.tankManager) return;
    this.beat = 'freeflow';
    this.beatElapsedSec = 0;
    this.rmbHeld = false;
    this.supportPinnedForShot = false;
    this.deps.controller.physiologySim.clearOverrides();
    this.tankManager.activateStage450FreeFlow(1550);
    this.freeFlowProps.group.visible = true;
    this.deps.animator.setFreeFlowPose(true, false);
    this.deps.animator.setDecoHangPose(false);
    this.deps.tpCamera.forcedTightTunnel = false;
    this.deps.tpCamera.forcedVoidDread = false;
    this.deps.tpCamera.microShakeIntensity = 0;
    this.deps.tpCamera.customExploreOffsetX = -0.58;
    if (this.legendDiver) this.legendDiver.root.visible = false;
    if (this.supportDiver) this.supportDiver.root.visible = false;
    this.diveSlateMesh.visible = false;
    this.aiTorchLight.visible = false;
  }

  private enterDecoBeat(): void {
    if (!this.deps || !this.tankManager) return;
    this.beat = 'deco';
    this.beatElapsedSec = 0;
    this.decoClear = false;
    this.decoRemainingSec = 180.0;
    this.decoHeldSec = 0;
    this.supportPhaseSec = 0;
    this.supportPinnedForShot = false;
    this.deps.audio.setFreeFlowRoar(false, 0);
    this.freeFlowProps.group.visible = false;
    this.deps.animator.setFreeFlowPose(false, false);
    this.deps.animator.setDecoHangPose(true);
    this.deps.tpCamera.forcedTightTunnel = false;
    this.deps.tpCamera.forcedVoidDread = true;
    this.deps.tpCamera.microShakeIntensity = 0;
    this.deps.tpCamera.customExploreOffsetX = null;
    if (this.legendDiver) this.legendDiver.root.visible = false;
    if (this.supportDiver) this.supportDiver.root.visible = true;
    this.diveSlateMesh.visible = true;
    this.aiTorchLight.visible = true;
  }

  /**
   * Deterministic state & camera jump hook exposed via window.__btlDebug.m5.jump(...)
   * Places diver, camera, AI actors, ropes, tanks, fog, and beat state cleanly for QA & screenshots.
   */
  public jumpToBeat(beat: ZacatonBeat, forDeterministicShot = true): void {
    if (!this.deps || !this.tankManager) return;
    const { controller, tpCamera, animator, gearDisplay, abyssRig, audio, snapRigAndCamera } =
      this.deps;

    // Reset transient beat flags
    this.beat = beat;
    this.beatElapsedSec = 0;
    this.rmbHeld = false;
    this.supportPinnedForShot = false;
    this.debrief.hide();
    controller.physiologySim.clearOverrides();
    audio.setFreeFlowRoar(false, 0);
    this.freeFlowProps.group.visible = false;
    animator.setFreeFlowPose(false, false);
    animator.setDecoHangPose(false);
    tpCamera.forcedTightTunnel = false;
    tpCamera.forcedVoidDread = false;
    tpCamera.microShakeIntensity = 0;
    tpCamera.customExploreOffsetX = null;
    abyssRig.setTorchMode('high');

    if (this.legendDiver) this.legendDiver.root.visible = false;
    if (this.supportDiver) this.supportDiver.root.visible = false;
    this.diveSlateMesh.visible = false;
    this.aiTorchLight.visible = false;

    if (beat === 'feeder') {
      // Beat 1: Tight 600 ft scraping feeder tunnel (TightTunnel framing)
      const s = 0.72;
      const pos = sampleTunnelCenter(s, new THREE.Vector3());
      const dir = sampleTunnelTangent(s, new THREE.Vector3());
      const yaw = Math.atan2(-dir.x, -dir.z);

      this.tankManager.freeFlowActive = false;
      this.tankManager.setDebugValveOpen(null);
      this.tankManager.switchSlot(1);
      this.tankManager.setTankPsi('air', 2940);

      controller.teleportTo(pos.x, pos.y, pos.z);
      controller.bodyForward.copy(dir);
      tpCamera.forcedTightTunnel = true;
      tpCamera.yaw = yaw;
      tpCamera.pitch = -0.05;
      this.rightRope.update(this.elapsedSec, 0);
      this.leftRope.update(this.elapsedSec, 0);
      this.updateEnvironmentAndFog(pos.y, 0);
      snapRigAndCamera(false);
    } else if (beat === 'ropes') {
      // Beat 2: Sheer 40m vertical volcanic shaft, parallel weighted ropes at x=-3 & x=+3,
      // 30+ brushed-metal staged cylinders visible, Legend descending on right rope
      this.tankManager.freeFlowActive = false;
      this.tankManager.setDebugValveOpen(null);
      this.tankManager.switchSlot(1);
      this.tankManager.setTankPsi('air', 2650);

      const startPos = new THREE.Vector3(-4.15, -29.6, 5.4);
      controller.teleportTo(startPos.x, startPos.y, startPos.z);
      tpCamera.yaw = -0.62;
      tpCamera.pitch = -0.22;
      controller.bodyForward
        .set(-Math.sin(tpCamera.yaw), -0.18, -Math.cos(tpCamera.yaw))
        .normalize();

      this.legendDepthM = 31.8;
      if (this.legendDiver) {
        this.legendDiver.root.visible = true;
        this.positionLegendDiver(this.legendDepthM, 0);
      }
      this.rightRope.update(this.elapsedSec, 0);
      this.leftRope.update(this.elapsedSec, 0);
      this.updateEnvironmentAndFog(startPos.y, 0);
      snapRigAndCamera(false);
    } else if (beat === 'hpns') {
      // Beat 3: 750 ft HPNS breakdown in #000000 abyss, scotoma rings, tremor, abnormal ~1000 PSI,
      // Legend dropping below toward 925+ ft with lone torch beam slicing into black void
      this.tankManager.freeFlowActive = false;
      this.tankManager.setDebugValveOpen(null);
      this.tankManager.switchSlot(3);
      this.tankManager.setTankPsi('trimix', 1000);
      this.maxDepthFt = Math.max(this.maxDepthFt, 750);

      const y750 = -750 * FEET_TO_METERS; // -228.6m
      controller.teleportTo(-3.4, y750, 2.2);
      tpCamera.yaw = -0.64;
      tpCamera.pitch = -0.52;
      tpCamera.forcedVoidDread = false;
      tpCamera.microShakeIntensity = 0.85;
      controller.bodyForward
        .set(-Math.sin(tpCamera.yaw), -0.35, -Math.cos(tpCamera.yaw))
        .normalize();

      controller.physiologySim.setOverrides(
        {
          hpns: 0.82,
          panic: 0.65,
          heartRateBpm: 150,
          co2Load: 0.22,
          narcosis: 0.14,
        },
        forDeterministicShot ? 60 : 8
      );

      this.legendDepthM = 236.2; // ~775 ft descending rapidly past 925 ft into pure black
      if (this.legendDiver) {
        this.legendDiver.root.visible = true;
        this.positionLegendDiver(this.legendDepthM, 0);
      }
      this.rightRope.update(this.elapsedSec, 0);
      this.leftRope.update(this.elapsedSec, 0);
      this.updateEnvironmentAndFog(y750, 0.35);
      snapRigAndCamera(false);
    } else if (beat === 'freeflow') {
      // Beat 4: 450 ft blown regulator free-flow, tucked staged tank under left arm, whipping yellow hose,
      // roaring bubble jet, RMB valve-feathering
      const y450 = -450 * FEET_TO_METERS; // -137.16m
      this.maxDepthFt = Math.max(this.maxDepthFt, 925);
      this.tankManager.activateStage450FreeFlow(1380);
      this.freeFlowProps.group.visible = true;

      if (forDeterministicShot) {
        this.tankManager.setDebugValveOpen(true);
        animator.setFreeFlowPose(true, true);
      } else {
        this.tankManager.setDebugValveOpen(null);
        animator.setFreeFlowPose(true, false);
      }

      // Position diver near left rope's 450 ft staged cylinder cluster with left-shoulder camera framing
      // so the tucked cylinder, left-hand valve twist, whipping yellow hose, & roaring bubbles fill frame
      controller.teleportTo(-2.1, y450, 2.5);
      tpCamera.customExploreOffsetX = -0.66;
      tpCamera.yaw = 0.34;
      tpCamera.pitch = -0.06;
      controller.bodyForward
        .set(-Math.sin(tpCamera.yaw), 0, -Math.cos(tpCamera.yaw))
        .normalize();

      controller.physiologySim.setOverrides(
        {
          panic: 0.56,
          heartRateBpm: 142,
          co2Load: 0.28,
          hpns: 0.12,
        },
        forDeterministicShot ? 60 : 4
      );

      this.rightRope.update(this.elapsedSec, 0);
      this.leftRope.update(this.elapsedSec, 0);
      this.updateEnvironmentAndFog(y450, 0);
      snapRigAndCamera(false);
      this.freeFlowProps.updateHose(1.4, forDeterministicShot);

      if (forDeterministicShot) {
        // Pre-seed roaring illuminated bubble torrent blasting off the whipping hose tip
        this.freeFlowProps.getScratchTip(this.hoseTipWorld, this.hoseDirWorld);
        for (let i = 0; i < 6; i++) {
          gearDisplay.spawnFreeFlowBurst(this.hoseTipWorld, this.hoseDirWorld, 18, 1.85);
        }
      }
    } else if (beat === 'deco') {
      // Beat 5: 60 ft slack-rope forced decompression climax:
      // wide VoidDread over 800+ ft of pure black, Legend's parallel rope dead slack & swaying,
      // Support Diver (real cave_diver.glb) hovering at 60 ft holding readable 3D dive slate
      const y60 = -60 * FEET_TO_METERS; // -18.29m
      this.maxDepthFt = Math.max(this.maxDepthFt, 925);
      this.freeFlowSurvived = true;
      this.decoClear = false;
      this.decoRemainingSec = 180.0;
      this.decoHeldSec = 0;
      this.supportPhaseSec = 5.5;
      this.supportPinnedForShot = forDeterministicShot;

      this.tankManager.activateDecoStage();
      this.tankManager.setTankPsi('stageDeco', 2350);

      controller.teleportTo(-3.25, y60, 0.55);
      tpCamera.forcedVoidDread = true;
      tpCamera.yaw = -0.48;
      tpCamera.pitch = -0.42;
      controller.bodyForward
        .set(-Math.sin(tpCamera.yaw), 0, -Math.cos(tpCamera.yaw))
        .normalize();

      animator.setDecoHangPose(true);
      controller.physiologySim.setOverrides(
        {
          decoCeilingFt: 60,
          decoRemainingSec: 180,
          panic: 0.14,
          heartRateBpm: 78,
          co2Load: 0.08,
          hpns: 0.0,
          narcosis: 0.0,
        },
        forDeterministicShot ? 60 : 0.2
      );

      if (this.supportDiver) {
        this.supportDiver.root.visible = true;
      }
      this.diveSlateMesh.visible = true;
      this.aiTorchLight.visible = true;

      this.leftRope.update(this.elapsedSec, 0);
      this.rightRope.update(this.elapsedSec, 1.0);
      this.updateEnvironmentAndFog(y60, 1.0);
      snapRigAndCamera(false);
      this.positionSupportDiverAndSlate(0);
    }
  }

  public triggerDebrief(survived = true): void {
    if (!this.deps || !this.tankManager) return;
    const phys = this.deps.controller.physiology;
    const switches =
      this.tankManager.switchedHeliairAt300 && this.tankManager.switchedTrimixAt600
        ? 'AIR -> HELIAIR (300FT) -> TRIMIX (600FT)'
        : this.tankManager.switchedTrimixAt600
          ? 'TRIMIX ENGAGED'
          : 'PARTIAL GAS PROTOCOL';

    this.debrief.show({
      incidentTitle: 'CENOTE ZACATÓN — 1,000 FT DEEP ATTEMPT',
      dateLocation: 'APRIL 6, 1994 // TAMAULIPAS, MEXICO',
      survived,
      outcomeLine: survived ? 'SURVIVED — SOLO DECOMPRESSION COMPLETE' : 'FATALITY',
      causeOfDeath: survived ? undefined : phys.causeOfDeath ?? 'Abyssal Incident',
      maxDepthFt: Math.max(this.maxDepthFt, phys.depthFt),
      finalPsi: this.deps.controller.tank.psi,
      gasSwitchesSummary: switches,
      peakHpnsPct: this.peakHpns * 100,
      freeFlowStatus: this.freeFlowSurvived
        ? 'RECOVERED — VALVE FEATHERED TO 300 FT'
        : this.beat === 'freeflow'
          ? 'ACTIVE FREE-FLOW FAILURE'
          : 'NOT REACHED',
      decoHeldSec: this.decoHeldSec,
      clinicalNote: survived
        ? 'After aborting at 925 ft under severe HPNS and feathering a blown 450 ft regulator valve up to 300 ft, you completed mandatory decompression alone while the parallel descent line hung slack over the bottomless volcanic pit. In the April 1994 incident, Jim Bowden surfaced solo after setting a 925 ft record; pioneer Sheck Exley did not return from the abyss.'
        : 'Extreme hydrostatic pressure, helium-induced HPNS tremors, and hardware failure leave zero margin below the 250 ft volcanic overhang. Deep water remains dark and indifferent.',
    });
  }

  public update(dt: number, collider: CaveCollider): void {
    if (!this.deps || !this.tankManager) return;
    const {
      controller,
      tpCamera,
      animator,
      gearDisplay,
      audio,
    } = this.deps;

    this.elapsedSec += dt;
    this.beatElapsedSec += dt;

    const pos = controller.position;
    const phys = controller.physiology;
    const depthFt = phys.depthFt;
    if (depthFt > this.maxDepthFt) this.maxDepthFt = depthFt;
    if (phys.hpns > this.peakHpns) this.peakHpns = phys.hpns;

    // Show clinical debrief if diver dies
    if (!phys.alive && !this.debrief.visible) {
      audio.setFreeFlowRoar(false, 0);
      this.triggerDebrief(false);
    }

    // 1. Check whether diver is physically inside the 600 ft feeder tunnel -> TightTunnel camera
    const insideTunnel = pos.z > TUNNEL_END_Z + 1.5;
    tpCamera.forcedTightTunnel = insideTunnel;

    // 2. Natural beat progression during organic gameplay
    if (this.beat === 'feeder' && !insideTunnel) {
      this.beat = 'ropes';
      this.beatElapsedSec = 0;
      this.legendDepthM = Math.max(22, -pos.y + 4.0);
      if (this.legendDiver) this.legendDiver.root.visible = true;
      this.aiTorchLight.visible = true;
    } else if (this.beat === 'ropes' && depthFt >= 690) {
      this.beat = 'hpns';
      this.beatElapsedSec = 0;
      // Abnormal high-pressure gas burn at 750+ ft drops bottom mix toward ~1000 PSI
      if (controller.tank.psi > 1180) {
        controller.setPsi(1080);
      }
    } else if (this.beat === 'hpns') {
      // Fast drop past 750 ft triggers violent HPNS; BCD inflate [Space] at 925 ft aborts
      if (depthFt >= 720 && phys.hpns < 0.72) {
        controller.physiologySim.applyExternalPenalty(0, 0.24 * dt, 0, 0, 0.08 * dt);
      }
      if ((depthFt >= 880 && controller.isInflatingBcd) || depthFt >= 925) {
        this.hpnsAborted = true;
      }
      // Ascending back to 450 ft stage after deep drop triggers blown regulator free-flow
      if ((this.hpnsAborted || this.maxDepthFt >= 780) && depthFt <= 475) {
        this.enterFreeFlowBeat();
      }
    } else if (this.beat === 'freeflow') {
      // Climbing 150 ft from 450 ft to 300 ft stage automatically/interactively swaps to working tank
      if (depthFt <= 305) {
        this.freeFlowSurvived = true;
        this.tankManager.activateStage300Working();
        audio.setFreeFlowRoar(false, 0);
        this.freeFlowProps.group.visible = false;
        animator.setFreeFlowPose(false, false);
        tpCamera.customExploreOffsetX = null;
        this.enterDecoBeat();
      }
    } else if (this.beat === 'deco') {
      // Lock 60 ft forced decompression ceiling & count down ~180s playable endurance
      if (!this.decoClear) {
        if (depthFt >= 56.0) {
          this.decoRemainingSec = Math.max(0, this.decoRemainingSec - dt);
          this.decoHeldSec += dt;
        }
        if (this.decoRemainingSec <= 0.1) {
          this.decoClear = true;
          controller.physiologySim.clearOverrides();
          controller.physiologySim.setOverrides(
            { decoCeilingFt: 0, decoRemainingSec: 0 },
            2.0
          );
        } else {
          // Maintain 60 ft ceiling lock on wrist LCD & physiology sim
          controller.physiologySim.setOverrides(
            {
              decoCeilingFt: 60,
              decoRemainingSec: Math.ceil(this.decoRemainingSec),
            },
            0.25
          );
        }
      } else if (depthFt <= 18.0 && !this.debrief.visible) {
        // Surfaced solo after CLEAR -> clinical debrief!
        this.triggerDebrief(true);
      }
    }

    // 3. Step TankManager (gas switches, wrong-gas penalties, RMB free-flow feathering, wrist LCD)
    const valveHeld =
      this.rmbHeld || (this.beat === 'freeflow' && this.deps.controller.isTouchInteractHeld());
    const tankResult = this.tankManager.update(dt, this.beat, valveHeld, this.decoClear);

    // 4. HPNS camera micro-shake
    tpCamera.microShakeIntensity = phys.hpns > 0.12 ? phys.hpns : 0;

    // 5. Blown 450 ft Free-Flow hose physics, audio jet roar, diver tuck pose & bubble blast
    if (this.beat === 'freeflow') {
      const open = tankResult.freeFlowJetActive;
      this.freeFlowProps.group.visible = true;
      this.freeFlowProps.updateHose(this.elapsedSec, open);
      animator.setFreeFlowPose(true, open);
      audio.setFreeFlowRoar(open, 1.0);

      if (open) {
        this.freeFlowProps.getScratchTip(this.hoseTipWorld, this.hoseDirWorld);
        this.freeFlowBubbleAccum += dt;
        if (tankResult.breathBurstEdge) {
          gearDisplay.spawnFreeFlowBurst(this.hoseTipWorld, this.hoseDirWorld, 24, 2.1);
        }
        if (this.freeFlowBubbleAccum >= 0.045) {
          this.freeFlowBubbleAccum = 0;
          gearDisplay.spawnFreeFlowBurst(this.hoseTipWorld, this.hoseDirWorld, 12, 1.85);
        }
      }
    } else {
      audio.setFreeFlowRoar(false, 0);
    }

    // 6. Ceiling-trapped bubble detection (upward BVH raycast within 2.5m: feeder tunnel roof or 250 ft overhang!)
    this.ceilingCheckAccum += dt;
    if (this.ceilingCheckAccum >= 0.14) {
      this.ceilingCheckAccum = 0;
      const ceilHit = collider.raycast(pos, this.upDir, 2.8);
      if (ceilHit.hit && ceilHit.distance <= 2.65) {
        this.ceilingTrapped = true;
        gearDisplay.setBubbleCeilingY(ceilHit.point.y - 0.08);
      } else if (!insideTunnel && pos.y <= -OVERHANG_DEPTH_M - 0.5 && pos.y >= -OVERHANG_DEPTH_M - 9.5) {
        // Under the 250 ft overhang shadow zone: trap rising bubbles visually against the overhang ceiling plane
        this.ceilingTrapped = true;
        gearDisplay.setBubbleCeilingY(-OVERHANG_DEPTH_M - 0.3);
      } else {
        this.ceilingTrapped = false;
        gearDisplay.setBubbleCeilingY(null);
      }
    }

    // 7. Update vertical weighted ropes (Legend's rope hangs dead slack & swaying in Beat 5!)
    this.leftRope.update(this.elapsedSec, 0);
    const slackTarget = this.beat === 'deco' ? 1.0 : 0.0;
    this.rightRope.update(this.elapsedSec, slackTarget);

    // 8. Update active AI diver (NEVER both visible at once -> keeps draw calls < 38!)
    if ((this.beat === 'ropes' || this.beat === 'hpns') && this.legendDiver) {
      this.legendDiver.root.visible = true;
      // Legend drops steadily down the parallel rope (~100 ft/min = 0.51 m/s), continuing past 925 ft into the abyss
      const dropSpeed = this.beat === 'hpns' ? 0.62 : 0.42;
      if (this.legendDepthM < 328.0) {
        this.legendDepthM += dropSpeed * dt;
      }
      this.positionLegendDiver(this.legendDepthM, dt);
    } else if (this.beat === 'deco' && this.supportDiver) {
      this.supportDiver.root.visible = true;
      if (!this.supportPinnedForShot) {
        this.supportPhaseSec += dt;
      }
      this.positionSupportDiverAndSlate(dt);
    }

    // 9. Dynamic Cenote Zacatón fog & surface light lerp (0x031114 @ 0.035 -> pure #000000 @ 0.052 below 250 ft)
    this.updateEnvironmentAndFog(pos.y, tpCamera.voidDread);
  }

  private positionLegendDiver(depthM: number, _dt: number): void {
    const leg = this.legendDiver;
    if (!leg) return;

    const swayX = Math.sin(this.elapsedSec * 0.8) * 0.08;
    const swayZ = Math.cos(this.elapsedSec * 0.65) * 0.08;
    leg.root.position.set(RIGHT_ROPE_X + 0.32 + swayX, -depthM, ROPE_Z + 0.15 + swayZ);

    // Streamlined head-down / diagonal descent posture alongside the parallel rope
    leg.root.rotation.set(-0.92, 0.35, 0.04, 'YXZ');

    const kick = Math.sin(this.elapsedSec * 2.6);
    const b = leg.bones;
    b.TorsoPivot.rotation.set(0.08, -0.05, 0);
    b.HeadPivot.rotation.set(0.45, -0.08, 0);
    // Right arm aims lone dive torch straight down into the abyss
    b.RightShoulder.rotation.set(-0.22, -0.10, 0);
    b.RightElbow.rotation.set(0.10, 0.05, 0);
    // Left arm extended near the weighted descent rope
    b.LeftShoulder.rotation.set(0.18, 0.48, -0.1);
    b.LeftElbow.rotation.set(0.35, -0.25, 0);
    // Calm slow frog/streamline fins
    b.LeftHip.rotation.set(0.28 + kick * 0.12, -0.10, 0);
    b.LeftKnee.rotation.set(-0.24, 0, 0);
    b.LeftAnkle.rotation.set(0.22, 0, 0);
    b.RightHip.rotation.set(0.28 - kick * 0.12, 0.10, 0);
    b.RightKnee.rotation.set(-0.24, 0, 0);
    b.RightAnkle.rotation.set(0.22, 0, 0);

    leg.root.updateMatrixWorld(true);
    leg.updateLightUniforms(1.0);

    // Aim the single non-shadow AI SpotLight from Legend's hand torch straight down into the black void
    this.aiTorchLight.visible = true;
    this.aiTorchLight.color.setHex(0xfff1d2);
    this.aiTorchLight.intensity = 1650;
    this.aiTorchLight.distance = 44;
    this.aiTorchLight.angle = 0.40;
    leg.torchMount.getWorldPosition(this.aiTorchLight.position);
    this.aiTorchLight.target.position
      .copy(this.aiTorchLight.position)
      .addScaledVector(leg.lightUniforms.uTorchDir.value, 14.0);
    this.aiTorchLight.target.updateMatrixWorld(true);

    if (this.legendTorchCone) {
      this.legendTorchCone.uniforms.uTime.value = this.elapsedSec;
    }
  }

  private positionSupportDiverAndSlate(_dt: number): void {
    const sup = this.supportDiver;
    if (!sup || !this.deps) return;

    const y60 = -60 * FEET_TO_METERS;
    // Scripted timeline: 0..4s descend from upper shaft -> 4..18s hold steady at 60 ft showing slate -> 18s+ ascend away
    let yOff = 0;
    let ascending = false;
    if (this.supportPhaseSec < 4.0) {
      const t = smoothstep(0, 4.0, this.supportPhaseSec);
      yOff = lerp(11.5, 0.0, t);
    } else if (this.supportPhaseSec > 18.0) {
      ascending = true;
      const t = Math.min(1, (this.supportPhaseSec - 18.0) / 14.0);
      yOff = lerp(0.0, 18.0, t * t);
      if (t >= 0.99) {
        sup.root.visible = false;
        this.diveSlateMesh.visible = false;
        this.aiTorchLight.visible = false;
        return;
      }
    }

    const hoverBob = Math.sin(this.elapsedSec * 1.1) * 0.07;
    // Hover at 60 ft in the mid-right foreground between player's rope (x=-3) and Legend's slack rope (x=+3)
    const sx = -0.35;
    const sy = y60 - 0.65 + yOff + hoverBob;
    const sz = -2.35;
    sup.root.position.set(sx, sy, sz);

    // Face back toward the player diver (or pitch upward when ascending away)
    if (ascending) {
      sup.root.rotation.set(0.88, 2.35, 0, 'YXZ');
    } else {
      sup.root.rotation.set(0.28, 2.52, 0.04, 'YXZ');
    }

    const b = sup.bones;
    const finSway = Math.sin(this.elapsedSec * 1.8) * 0.08;
    b.TorsoPivot.rotation.set(0.06, 0, 0);
    b.HeadPivot.rotation.set(0.50, 0.08, 0);
    // Left arm holds dive slate steadily forward; right arm shines torch onto the slate & slack rope
    b.LeftShoulder.rotation.set(-0.12, 0.32, 0);
    b.LeftElbow.rotation.set(0.45, -0.25, 0);
    b.RightShoulder.rotation.set(-0.08, -0.24, 0);
    b.RightElbow.rotation.set(0.25, 0.20, 0);
    b.LeftHip.rotation.set(0.40 + finSway, -0.06, 0);
    b.LeftKnee.rotation.set(-0.34, 0, 0);
    b.LeftAnkle.rotation.set(0.26, 0, 0);
    b.RightHip.rotation.set(0.40 - finSway, 0.06, 0);
    b.RightKnee.rotation.set(-0.34, 0, 0);
    b.RightAnkle.rotation.set(0.26, 0, 0);

    sup.root.updateMatrixWorld(true);
    sup.updateLightUniforms(0.95);

    // Place the 3D dive slate clearly right in front of the Support Diver's hands, angled squarely
    // toward the camera so "HE'S GONE — HOLD DECO" reads crisply even in wide VoidDread framing
    this.diveSlateMesh.visible = !ascending;
    this.diveSlateMesh.position.set(sx - 0.36, sy - 0.08, sz + 0.72);
    this.deps.camera.getWorldPosition(this.slateLookTarget);
    this.diveSlateMesh.lookAt(this.slateLookTarget);

    // Reuse the single non-shadow AI SpotLight to illuminate the dive slate & Legend's nearby slack rope
    this.aiTorchLight.visible = true;
    this.aiTorchLight.color.setHex(0xeef7ff);
    this.aiTorchLight.intensity = 950;
    this.aiTorchLight.distance = 24;
    this.aiTorchLight.angle = 0.68;
    sup.torchMount.getWorldPosition(this.aiTorchLight.position);
    this.aiTorchLight.target.position.copy(this.diveSlateMesh.position);
    this.aiTorchLight.target.position.x += 0.9; // Spill softly across slate toward Legend's dead slack rope
    this.aiTorchLight.target.updateMatrixWorld(true);

    if (this.supportTorchCone) {
      this.supportTorchCone.uniforms.uTime.value = this.elapsedSec;
    }
  }

  private updateEnvironmentAndFog(posY: number, voidDreadWeight: number): void {
    if (!this.deps) return;
    const { scene, renderer, abyssRig, gearDisplay, siltSystem } = this.deps;

    const depthM = Math.max(0, -posY);
    // Lerp 0 -> 1 from shallow surface (0m) to 250 ft overhang (76.2m); strictly clamped to 1.0 below 250 ft
    const depthFrac = THREE.MathUtils.clamp(depthM / OVERHANG_DEPTH_M, 0, 1);

    // Fog density: 0.022 near surface -> 0.031 below 250 ft
    const fogDensity = lerp(0.022, 0.031, depthFrac);

    // Fog color: deep teal 0x031114 near surface -> exact #000000 below 250 ft
    // In wide VoidDread looking down over 800+ ft of bottomless water (Beat 5), also clamp abyss toward #000000
    const colorBlackT = THREE.MathUtils.clamp(
      Math.max(Math.pow(depthFrac, 0.85), voidDreadWeight * 0.95),
      0,
      1
    );
    this.activeFogColor.copy(this.fogTeal).lerp(this.fogBlack, colorBlackT);
    if (depthM >= OVERHANG_DEPTH_M - 0.1 || colorBlackT >= 0.995) {
      this.activeFogColor.setHex(0x000000);
    }

    if (scene.fog instanceof THREE.FogExp2) {
      scene.fog.color.copy(this.activeFogColor);
      scene.fog.density = fogDensity;
    } else {
      scene.fog = new THREE.FogExp2(this.activeFogColor.getHex(), fogDensity);
    }

    if (scene.background instanceof THREE.Color) {
      scene.background.copy(this.activeFogColor);
    } else {
      scene.background = this.activeFogColor.clone();
    }
    renderer.setClearColor(this.activeFogColor, 1);

    // Daylight/sun-ish teal ambient at the surface end dies strictly to 0.0 below 250 ft overhang
    const daylightT = Math.max(0, 1.0 - smoothstep(10.0, OVERHANG_DEPTH_M - 2.0, depthM));
    const hemiIntensity = daylightT * (this.beat === 'deco' ? 0.34 : 0.62);
    this.surfaceHemiLight.intensity = hemiIntensity;
    this.surfaceHemiLight.visible = hemiIntensity > 0.002;

    // Slight shallow sheen on ropes above 250 ft, zero below 250 ft so deep void stays pure #000000
    const ropeSheen = daylightT * 0.35;
    this.leftRope.setShallowSheen(ropeSheen);
    this.rightRope.setShallowSheen(ropeSheen);

    // Sync shader fog densities across volumetric beams, bubbles, marine snow, and silt
    abyssRig.setFogDensity(fogDensity);
    gearDisplay.setFogDensity(fogDensity);
    siltSystem.setFogDensity(fogDensity);
    if (this.legendTorchCone) {
      this.legendTorchCone.uniforms.uFogDensity.value = fogDensity;
    }
    if (this.supportTorchCone) {
      this.supportTorchCone.uniforms.uFogDensity.value = fogDensity;
    }
  }

  public dispose(): void {
    window.removeEventListener('mousedown', this.boundMouseDown);
    window.removeEventListener('mouseup', this.boundMouseUp);
    window.removeEventListener('contextmenu', this.boundContextMenu);
    window.removeEventListener('blur', this.boundBlur);
    this.debrief.dispose();
  }
}
