import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

// ============================================================================
// Deterministic 3D Karst Noise Utilities
// ============================================================================

export function hash3(ix: number, iy: number, iz: number): number {
  let n =
    Math.imul(ix, 374761393) +
    Math.imul(iy, 668265263) +
    Math.imul(iz, 2147483647);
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

export function valueNoise3D(x: number, y: number, z: number): number {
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

  const nxy0 = lerp(nx00, nx10, fy);
  const nxy1 = lerp(nx01, nx11, fy);

  return lerp(nxy0, nxy1, fz) * 2.0 - 1.0;
}

export function fbm3D(x: number, y: number, z: number, octaves: number): number {
  let value = 0.0;
  let amp = 0.5;
  let freq = 1.0;
  let norm = 0.0;
  for (let i = 0; i < octaves; i++) {
    value += amp * valueNoise3D(x * freq, y * freq, z * freq);
    norm += amp;
    freq *= 2.07;
    amp *= 0.48;
  }
  return value / norm;
}

export function ridgeNoise3D(x: number, y: number, z: number): number {
  const raw = 1.0 - Math.abs(valueNoise3D(x, y, z));
  return raw * raw - 0.36;
}

export function angleDiff(a: number, b: number): number {
  let d = a - b;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

// ============================================================================
// Shared Procedural PBR Cave Materials (Limestone & Wet Cave Silt)
// ============================================================================

interface PbrTextureSet {
  map: THREE.CanvasTexture;
  normalMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
}

let cachedLimestoneTex: PbrTextureSet | null = null;
let cachedSiltTex: PbrTextureSet | null = null;

function createSobelNormalMap(heights: Float32Array, size: number, strength: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(size, size);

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
      img.data[idx] = Math.round((-dx * invLen * 0.5 + 0.5) * 255);
      img.data[idx + 1] = Math.round((-dy * invLen * 0.5 + 0.5) * 255);
      img.data[idx + 2] = Math.round((dz * invLen * 0.5 + 0.5) * 255);
      img.data[idx + 3] = 255;
    }
  }

  ctx.putImageData(img, 0, 0);
  return canvas;
}

function getLimestoneTextureSet(): PbrTextureSet {
  if (cachedLimestoneTex) return cachedLimestoneTex;

  const size = 512;
  const heights = new Float32Array(size * size);

  const albedoCanvas = document.createElement('canvas');
  albedoCanvas.width = size;
  albedoCanvas.height = size;
  const aCtx = albedoCanvas.getContext('2d')!;
  const aImg = aCtx.createImageData(size, size);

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

      // Mount Gambier karst limestone: porous horizontal bedding, chert bands, mineral staining
      const warp = valueNoise3D(cx * 1.6, cy * 1.6 + sy * 1.2, sx * 1.6) * 0.65;
      const strataWave = Math.sin(v * twoPi * 7.0 + warp * 2.4);
      const strataStep = Math.sin(v * twoPi * 14.0 + warp * 3.1) * 0.5 + 0.5;
      const seamRaw = Math.abs(Math.sin(v * twoPi * 5.0 + warp * 1.7));
      const crack = 1.0 - Math.min(1.0, seamRaw * 6.5);

      const macro = valueNoise3D(cx * 2.2 + 1.7, cy * 4.5 + sy * 3.5, sx * 2.2 - 0.9);
      const mid = valueNoise3D(cx * 5.5 + 4.1, cy * 8.2 + 1.3, sx * 5.5 + sy * 4.2);
      const fine = valueNoise3D(cx * 14.0 + sy * 6.0, cy * 14.0 - sx * 6.0, sx * 14.0 + cy * 6.0);
      const pit = Math.abs(valueNoise3D(cx * 9.5 - 2.3, sy * 11.5 + 6.1, sx * 9.5 + cy * 8.0));
      const verticalDrip = valueNoise3D(cx * 6.0 - 3.0, cy * 1.3 + 2.0, sx * 6.0 + 4.0);

      const h = Math.max(
        0,
        Math.min(
          1,
          0.5 +
            strataWave * 0.18 +
            (strataStep - 0.5) * 0.12 +
            macro * 0.15 +
            mid * 0.11 +
            fine * 0.06 -
            (1.0 - pit) * 0.12 -
            crack * 0.16
        )
      );
      heights[py * size + px] = h;

      const idx = (py * size + px) * 4;
      const bandShade = 0.72 + h * 0.48 - crack * 0.18;
      const warmShift = strataWave * 12 + (strataStep - 0.5) * 8;
      const calcite = Math.max(0, verticalDrip - 0.25) * 26;
      aImg.data[idx] = Math.max(0, Math.min(255, Math.round(206 * bandShade + warmShift + calcite)));
      aImg.data[idx + 1] = Math.max(0, Math.min(255, Math.round(202 * bandShade + warmShift * 0.6 + calcite)));
      aImg.data[idx + 2] = Math.max(0, Math.min(255, Math.round(190 * bandShade - warmShift * 0.25 + calcite * 0.95)));
      aImg.data[idx + 3] = 255;

      // Wet limestone roughness ~0.56..0.78
      const wetFilm = 0.5 + 0.5 * verticalDrip;
      const roughVal = 0.74 - h * 0.11 - wetFilm * 0.07 + crack * 0.08;
      const rByte = Math.max(140, Math.min(204, Math.round(roughVal * 255)));
      rImg.data[idx] = rByte;
      rImg.data[idx + 1] = rByte;
      rImg.data[idx + 2] = rByte;
      rImg.data[idx + 3] = 255;
    }
  }

  aCtx.putImageData(aImg, 0, 0);
  rCtx.putImageData(rImg, 0, 0);
  const normalCanvas = createSobelNormalMap(heights, size, 3.2);

  const map = new THREE.CanvasTexture(albedoCanvas);
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;

  const normalMap = new THREE.CanvasTexture(normalCanvas);
  normalMap.wrapS = THREE.RepeatWrapping;
  normalMap.wrapT = THREE.RepeatWrapping;
  normalMap.anisotropy = 4;

  const roughnessMap = new THREE.CanvasTexture(roughCanvas);
  roughnessMap.wrapS = THREE.RepeatWrapping;
  roughnessMap.wrapT = THREE.RepeatWrapping;
  roughnessMap.anisotropy = 4;

  cachedLimestoneTex = { map, normalMap, roughnessMap };
  return cachedLimestoneTex;
}

function getSiltTextureSet(): PbrTextureSet {
  if (cachedSiltTex) return cachedSiltTex;

  const size = 512;
  const heights = new Float32Array(size * size);

  const albedoCanvas = document.createElement('canvas');
  albedoCanvas.width = size;
  albedoCanvas.height = size;
  const aCtx = albedoCanvas.getContext('2d')!;
  const aImg = aCtx.createImageData(size, size);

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

      const warp = valueNoise3D(cx * 1.9, cy * 1.9 + sy * 1.3, sx * 1.9) * 0.85;
      const rippleWave = Math.sin((u * 3.0 + v * 5.0) * twoPi + warp * 2.8);
      const rippleCrest = Math.pow(rippleWave * 0.5 + 0.5, 1.35);
      const macroMound = valueNoise3D(cx * 2.4 + 4.1, cy * 2.4 - 1.7, sx * 2.4 + sy * 1.8);
      const mudPit = valueNoise3D(cx * 5.8 - 2.3, cy * 5.8 + sx * 2.1, sx * 5.8 + 3.4);
      const floc = valueNoise3D(cx * 11.0 + 3.1, cy * 11.0 - sx * 3.4, sx * 11.0 + sy * 3.1);
      const fineGrain = valueNoise3D(cx * 24.0 - sy * 8.0, cy * 24.0 + sx * 8.0, sx * 24.0);
      const clodRaw = Math.max(0, valueNoise3D(cx * 9.0 + 7.2, cy * 9.0 - 4.5, sx * 9.0 + 1.9) - 0.48) * 2.1;
      const clod = clodRaw * clodRaw;

      const h = Math.max(
        0,
        Math.min(
          1,
          0.46 +
            (rippleCrest - 0.45) * 0.28 +
            macroMound * 0.16 +
            mudPit * 0.12 +
            floc * 0.08 +
            fineGrain * 0.04 +
            clod * 0.24
        )
      );
      heights[py * size + px] = h;

      const idx = (py * size + px) * 4;
      const troughAO = 0.48 + h * 0.54;
      const crestDust = Math.max(0, rippleCrest - 0.52) * 18;
      const clodDarken = 1.0 - Math.min(0.40, clod * 0.56);
      aImg.data[idx] = Math.max(0, Math.min(255, Math.round((96 * troughAO + crestDust + floc * 8) * clodDarken)));
      aImg.data[idx + 1] = Math.max(0, Math.min(255, Math.round((88 * troughAO + crestDust * 0.90 + floc * 7) * clodDarken)));
      aImg.data[idx + 2] = Math.max(0, Math.min(255, Math.round((74 * troughAO + crestDust * 0.78 + floc * 5) * clodDarken)));
      aImg.data[idx + 3] = 255;

      const roughVal = Math.max(0.76, Math.min(0.98, 0.95 - clod * 0.16 - (1.0 - h) * 0.04));
      const rByte = Math.round(roughVal * 255);
      rImg.data[idx] = rByte;
      rImg.data[idx + 1] = rByte;
      rImg.data[idx + 2] = rByte;
      rImg.data[idx + 3] = 255;
    }
  }

  aCtx.putImageData(aImg, 0, 0);
  rCtx.putImageData(rImg, 0, 0);
  const normalCanvas = createSobelNormalMap(heights, size, 3.6);

  const map = new THREE.CanvasTexture(albedoCanvas);
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;

  const normalMap = new THREE.CanvasTexture(normalCanvas);
  normalMap.wrapS = THREE.RepeatWrapping;
  normalMap.wrapT = THREE.RepeatWrapping;
  normalMap.anisotropy = 4;

  const roughnessMap = new THREE.CanvasTexture(roughCanvas);
  roughnessMap.wrapS = THREE.RepeatWrapping;
  roughnessMap.wrapT = THREE.RepeatWrapping;
  roughnessMap.anisotropy = 4;

  cachedSiltTex = { map, normalMap, roughnessMap };
  return cachedSiltTex;
}

export interface CaveMaterialOptions {
  color?: number;
  normalScale?: number;
  roughness?: number;
  metalness?: number;
  side?: THREE.Side;
}

export function createLimestoneMaterial(opts: CaveMaterialOptions = {}): THREE.MeshStandardMaterial {
  const { map, normalMap, roughnessMap } = getLimestoneTextureSet();
  return new THREE.MeshStandardMaterial({
    color: opts.color ?? 0xffffff,
    vertexColors: true,
    map,
    normalMap,
    normalScale: new THREE.Vector2(opts.normalScale ?? 1.2, opts.normalScale ?? 1.2),
    roughnessMap,
    roughness: opts.roughness ?? 0.86,
    metalness: opts.metalness ?? 0.06,
    side: opts.side ?? THREE.FrontSide,
  });
}

export function createSiltMaterial(opts: CaveMaterialOptions = {}): THREE.MeshStandardMaterial {
  const { map, normalMap, roughnessMap } = getSiltTextureSet();
  return new THREE.MeshStandardMaterial({
    color: opts.color ?? 0xffffff,
    vertexColors: true,
    map,
    normalMap,
    normalScale: new THREE.Vector2(opts.normalScale ?? 1.4, opts.normalScale ?? 1.4),
    roughnessMap,
    roughness: opts.roughness ?? 1.0,
    metalness: opts.metalness ?? 0.0,
    side: opts.side ?? THREE.FrontSide,
  });
}

// ============================================================================
// Reusable Procedural Cave Geometry Builders
// ============================================================================

export interface CaveLedgeSpec {
  y: number;
  theta: number;
  yHalfSpan: number;
  thetaHalfSpan: number;
  protrusion: number;
}

export interface DomeCutoutSpec {
  x: number;
  z: number;
  radius: number;
  roofY: number;
}

export interface LatheProfileSample {
  y: number;
  rx: number;
  rz: number;
  centerX?: number;
  centerZ?: number;
  noiseScale?: number;
}

export interface LatheChamberOptions {
  radialSegments: number;
  verticalSegments: number;
  profile: (v: number, theta: number) => LatheProfileSample;
  ledges?: CaveLedgeSpec[];
  domeClearances?: DomeCutoutSpec[];
  uvTileU?: number;
  uvTileV?: number;
  baseColorHex?: number;
  paleStrataHex?: number;
  darkCreviceHex?: number;
  seedOffset?: number;
}

/**
 * Builds an inward-facing, karst-displaced limestone chamber/funnel/throat shell
 * with sedimentary strata, fractured ridges, optional overhanging ledges, and
 * seamless normal stitching across the radial seam.
 */
export function buildLatheChamber(opts: LatheChamberOptions): THREE.BufferGeometry {
  const radialSegs = opts.radialSegments;
  const verticalSegs = opts.verticalSegments;
  const cols = radialSegs + 1;
  const rows = verticalSegs + 1;
  const vertCount = cols * rows;

  const positions = new Float32Array(vertCount * 3);
  const colors = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);

  const baseColor = new THREE.Color(opts.baseColorHex ?? 0x646056);
  const paleStrata = new THREE.Color(opts.paleStrataHex ?? 0x878070);
  const darkCrevice = new THREE.Color(opts.darkCreviceHex ?? 0x141717);
  const tempColor = new THREE.Color();

  const uvTileU = opts.uvTileU ?? 18.0;
  const uvTileV = opts.uvTileV ?? 22.0;
  const seed = opts.seedOffset ?? 0;
  const ledges = opts.ledges ?? [];
  const domeClearances = opts.domeClearances ?? [];

  for (let r = 0; r < rows; r++) {
    const v = r / verticalSegs;

    for (let c = 0; c < cols; c++) {
      const u = c / radialSegs;
      const theta = c === radialSegs ? 0 : u * Math.PI * 2;
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);

      const sample = opts.profile(v, theta);
      const cx = sample.centerX ?? 0;
      const cz = sample.centerZ ?? 0;
      const rx = Math.max(0.25, sample.rx);
      const rz = Math.max(0.25, sample.rz);
      const yBase = sample.y;
      const noiseScale = sample.noiseScale ?? 1.0;

      const relX = cosT * rx;
      const relZ = sinT * rz;
      const baseR = Math.hypot(relX, relZ);
      const nxOut = baseR > 1e-5 ? relX / baseR : cosT;
      const nzOut = baseR > 1e-5 ? relZ / baseR : sinT;

      // World-scale 3D karst coordinates (seamless across theta = 0 / 2PI)
      const wx = cx + relX;
      const wz = cz + relZ;
      const sx = wx * 0.085 + seed;
      const sy = yBase * 0.075;
      const sz = wz * 0.085 - seed * 0.7;

      const macro = fbm3D(sx * 0.75, sy * 0.65, sz * 0.75, 4);
      const strataWarp = fbm3D(sx * 1.1 + 5.1, sy * 0.8, sz * 1.1 - 3.7, 2) * 1.5;
      const strataBand =
        Math.sin(yBase * 0.75 + strataWarp) * 0.65 +
        Math.sin(yBase * 1.85 + strataWarp * 1.3) * 0.35;
      const strataNoise = fbm3D(sx * 1.4 + 13.7, sy * 2.8, sz * 1.4 - 5.2, 3);
      const ridge = ridgeNoise3D(sx * 2.1 - 3.1, sy * 1.6 + 7.4, sz * 2.1 + 9.2) * 1.6;
      const fine = valueNoise3D(sx * 4.2 + 2.3, sy * 4.4 - 4.1, sz * 4.2 + 1.8) * 0.38;

      let radialDisp =
        (macro * 2.6 + strataBand * 0.78 + strataNoise * 1.15 + ridge * 1.05 + fine) * noiseScale;

      let ledgeStrength = 0;
      for (let i = 0; i < ledges.length; i++) {
        const ledge = ledges[i]!;
        const dy = (yBase - ledge.y) / ledge.yHalfSpan;
        if (Math.abs(dy) >= 1.4) continue;
        const dt = angleDiff(theta, ledge.theta) / ledge.thetaHalfSpan;
        if (Math.abs(dt) >= 1.4) continue;
        const distSq = dy * dy + dt * dt;
        if (distSq < 1.9) {
          const asymY = dy < 0 ? dy * 1.35 : dy * 0.85;
          const weight = Math.exp(-(asymY * asymY * 1.8 + dt * dt * 1.7));
          const crag = 0.84 + 0.32 * valueNoise3D(wx * 0.3, yBase * 0.35, wz * 0.3);
          radialDisp -= ledge.protrusion * weight * crag;
          ledgeStrength = Math.max(ledgeStrength, weight);
        }
      }

      const finalX = wx + nxOut * radialDisp;
      const finalZ = wz + nzOut * radialDisp;
      let finalY =
        r === 0
          ? yBase
          : yBase +
            Math.max(-0.85, Math.min(0.85, (macro * 0.65 + strataBand * 0.25 - ledgeStrength * 0.2) * noiseScale));

      // Push outer cathedral shell upward behind recessed ceiling domes so dome entrances stay open
      for (let i = 0; i < domeClearances.length; i++) {
        const dc = domeClearances[i]!;
        const dx = finalX - dc.x;
        const dz = finalZ - dc.z;
        const dist = Math.hypot(dx, dz);
        if (dist < dc.radius * 1.45 && finalY < dc.roofY + 2.0 && finalY > dc.roofY - 18.0) {
          const t = Math.max(0, Math.min(1, 1.0 - dist / (dc.radius * 1.45)));
          const smooth = t * t * (3 - 2 * t);
          const targetY = dc.roofY + 1.4;
          if (finalY < targetY) {
            finalY = lerp(finalY, targetY, smooth);
          }
        }
      }

      const idx = r * cols + c;
      const p3 = idx * 3;
      positions[p3] = finalX;
      positions[p3 + 1] = finalY;
      positions[p3 + 2] = finalZ;

      uvs[idx * 2] = u * uvTileU;
      uvs[idx * 2 + 1] = v * uvTileV;

      const band = Math.max(0, Math.min(1, 0.5 + strataBand * 0.45 + strataNoise * 0.38));
      const crevice = Math.max(0, Math.min(1, -ridge * 0.35 + Math.max(0, radialDisp * 0.08)));
      tempColor.copy(baseColor).lerp(paleStrata, band * 0.52);
      tempColor.lerp(darkCrevice, Math.max(0, Math.min(0.72, crevice * 0.65)));
      const depthDark = 1.0 - v * 0.24;
      colors[p3] = tempColor.r * depthDark;
      colors[p3 + 1] = tempColor.g * depthDark;
      colors[p3 + 2] = tempColor.b * depthDark;
    }
  }

  const triCount = radialSegs * verticalSegs * 2;
  const indices = new Uint32Array(triCount * 3);
  let ptr = 0;
  for (let r = 0; r < verticalSegs; r++) {
    for (let c = 0; c < radialSegs; c++) {
      const a = r * cols + c;
      const b = (r + 1) * cols + c;
      const cIdx = r * cols + (c + 1);
      const d = (r + 1) * cols + (c + 1);

      // Inward-facing winding
      indices[ptr++] = a;
      indices[ptr++] = b;
      indices[ptr++] = cIdx;

      indices[ptr++] = b;
      indices[ptr++] = d;
      indices[ptr++] = cIdx;
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeVertexNormals();

  stitchRadialSeamNormals(geometry, rows, cols, radialSegs);
  return geometry;
}

export interface CeilingDomeOptions {
  centerX: number;
  centerZ: number;
  mirrorY: number;
  crownHeight: number;  // solid rock crown height above mirrorY (e.g. 1.2..2.2m)
  lipDrop: number;      // overhanging rock rim drop below mirrorY (e.g. 3.0..4.0m)
  radiusX: number;
  radiusZ: number;
  radialSegments?: number;
  ringSegments?: number;
  seedOffset?: number;
}

/**
 * Builds an inward-facing concave karst limestone ceiling dome pocket with a craggy
 * overhanging lip and an outer collar that embeds cleanly into the cathedral ceiling.
 * Solid BVH collision rock sits directly behind the FalseMirrorCeiling plane.
 */
export function buildCeilingDome(opts: CeilingDomeOptions): THREE.BufferGeometry {
  const radialSegs = opts.radialSegments ?? 44;
  const ringSegs = opts.ringSegments ?? 18;
  const cols = radialSegs + 1;
  const rows = ringSegs + 1;
  const vertCount = cols * rows;

  const positions = new Float32Array(vertCount * 3);
  const colors = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);

  const baseColor = new THREE.Color(0x66635a);
  const paleCalcite = new THREE.Color(0x888476);
  const darkRecess = new THREE.Color(0x16191a);
  const tmpCol = new THREE.Color();

  const seed = opts.seedOffset ?? 0;
  const crownY = opts.mirrorY + opts.crownHeight;
  const lipY = opts.mirrorY - opts.lipDrop;

  for (let r = 0; r < rows; r++) {
    const v = r / ringSegs; // 0 = crown apex, 0.78 = overhanging dome lip, 1.0 = outer ceiling embed collar
    for (let c = 0; c < cols; c++) {
      const u = c / radialSegs;
      const theta = c === radialSegs ? 0 : u * Math.PI * 2;
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);

      let radNorm: number;
      let yNorm: number;
      let isOuterFlange = false;

      if (v <= 0.78) {
        // Concave vault from crown (v=0) curving down to slightly pinched overhanging lip (v=0.78)
        const t = v / 0.78;
        const archAng = t * Math.PI * 0.56;
        radNorm = Math.sin(archAng) * (1.0 - 0.06 * Math.max(0, t - 0.75) / 0.25);
        yNorm = Math.cos(Math.min(Math.PI * 0.5, t * Math.PI * 0.5));
        const baseY = lerp(lipY, crownY, Math.pow(yNorm, 0.82));
        const px0 = opts.centerX + cosT * opts.radiusX * radNorm;
        const pz0 = opts.centerZ + sinT * opts.radiusZ * radNorm;

        // Organic karst roughness (smoother near crown apex so rock sits cleanly behind mirror,
        // craggier along the overhanging dome rim lip so torchlight catches rock framing the mirror!)
        const edgeWeight = Math.pow(t, 1.1);
        const rockN = fbm3D(px0 * 0.34 + seed, baseY * 0.34, pz0 * 0.34 - seed, 3);
        const ridgeN = ridgeNoise3D(px0 * 0.55 - seed, baseY * 0.45, pz0 * 0.55 + seed);

        const radialJag = (rockN * 0.55 + ridgeN * 0.38) * edgeWeight;
        const yJag = (rockN * 0.32 + ridgeN * 0.24) * (0.25 + 0.75 * edgeWeight);

        const finalX = opts.centerX + cosT * Math.max(0.02, opts.radiusX * radNorm + radialJag);
        const finalZ = opts.centerZ + sinT * Math.max(0.02, opts.radiusZ * radNorm + radialJag);
        // Keep solid rock strictly above mirrorY inside the inner 70% so it never pokes below the meniscus
        const minRockY = t < 0.58 ? opts.mirrorY + 0.32 : lipY - 1.2;
        const finalY = Math.max(minRockY, baseY + yJag);

        const idx = r * cols + c;
        const p3 = idx * 3;
        positions[p3] = finalX;
        positions[p3 + 1] = finalY;
        positions[p3 + 2] = finalZ;
        uvs[idx * 2] = u * 4.5;
        uvs[idx * 2 + 1] = v * 3.5;

        const strata = Math.max(0, Math.min(1, 0.5 + rockN * 0.48 + Math.sin(finalY * 1.4) * 0.25));
        tmpCol.copy(baseColor).lerp(paleCalcite, strata * 0.5);
        tmpCol.lerp(darkRecess, Math.max(0, Math.min(0.6, -ridgeN * 0.45)));
        colors[p3] = tmpCol.r;
        colors[p3 + 1] = tmpCol.g;
        colors[p3 + 2] = tmpCol.b;
      } else {
        // Outer flange flaring outward and upward to embed cleanly into the cathedral ceiling
        isOuterFlange = true;
        const ft = (v - 0.78) / 0.22;
        radNorm = lerp(0.96, 1.55, ft);
        const baseY = lerp(lipY, opts.mirrorY + 1.8, Math.pow(ft, 0.9));
        const px0 = opts.centerX + cosT * opts.radiusX * radNorm;
        const pz0 = opts.centerZ + sinT * opts.radiusZ * radNorm;
        const rockN = fbm3D(px0 * 0.28 + seed, baseY * 0.28, pz0 * 0.28, 3);

        const idx = r * cols + c;
        const p3 = idx * 3;
        positions[p3] = px0 + cosT * rockN * 0.65;
        positions[p3 + 1] = baseY + rockN * 0.45;
        positions[p3 + 2] = pz0 + sinT * rockN * 0.65;
        uvs[idx * 2] = u * 4.5;
        uvs[idx * 2 + 1] = v * 3.5;

        tmpCol.copy(baseColor).lerp(darkRecess, isOuterFlange ? 0.35 : 0.2);
        colors[p3] = tmpCol.r;
        colors[p3 + 1] = tmpCol.g;
        colors[p3 + 2] = tmpCol.b;
      }
    }
  }

  const triCount = radialSegs * ringSegs * 2;
  const indices = new Uint32Array(triCount * 3);
  let ptr = 0;
  for (let r = 0; r < ringSegs; r++) {
    for (let c = 0; c < radialSegs; c++) {
      const a = r * cols + c;
      const b = (r + 1) * cols + c;
      const cIdx = r * cols + (c + 1);
      const d = (r + 1) * cols + (c + 1);

      // Inward/downward facing
      indices[ptr++] = a;
      indices[ptr++] = b;
      indices[ptr++] = cIdx;

      indices[ptr++] = b;
      indices[ptr++] = d;
      indices[ptr++] = cIdx;
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeVertexNormals();
  stitchRadialSeamNormals(geometry, rows, cols, radialSegs);
  return geometry;
}

export interface ConicalMoundOptions {
  centerX: number;
  centerZ: number;
  peakY: number;          // e.g. -36.0m (118 ft)
  baseY: number;          // e.g. -68.6m (225 ft)
  maxRadiusX: number;     // e.g. 42m
  maxRadiusZ: number;     // e.g. 72m
  /** Z coordinate where the cone terminates at a sheer drop-off ledge (e.g. -30m); null = full cone */
  dropOffZ?: number;
  dropOffCurveAmp?: number;
  radialSegments?: number;
  ringSegments?: number;
  uvScale?: number;
}

/**
 * Builds an upward-facing conical limestone talus & silt mound (e.g. The Shaft's 118 ft rock pile)
 * sloping down to the cavern floor and optionally terminating cleanly at a curved sheer Drop-Off Ledge.
 */
export function buildConicalMound(opts: ConicalMoundOptions): THREE.BufferGeometry {
  const radialSegs = opts.radialSegments ?? 96;
  const ringSegs = opts.ringSegments ?? 44;
  const cols = radialSegs + 1;
  const rows = ringSegs + 1;
  const vertCount = cols * rows;

  const positions = new Float32Array(vertCount * 3);
  const colors = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);

  const peakStone = new THREE.Color(0x6e6859);
  const siltMid = new THREE.Color(0x473f33);
  const siltHollow = new THREE.Color(0x1f1c16);
  const ledgeRock = new THREE.Color(0x2a2925);
  const tmpCol = new THREE.Color();

  const uvScale = opts.uvScale ?? 0.085;
  const dropOffZ = opts.dropOffZ ?? -9999;
  const dropOffCurveAmp = opts.dropOffCurveAmp ?? 4.5;

  for (let r = 0; r < rows; r++) {
    const v = r / ringSegs; // 0 = peak center, 1 = outer skirt / drop-off lip
    for (let c = 0; c < cols; c++) {
      const u = c / radialSegs;
      const theta = c === radialSegs ? 0 : u * Math.PI * 2;
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);

      // Compute directional maximum radius along this ray so the cone stops cleanly at the curved Drop-Off Ledge
      let rayRx = opts.maxRadiusX;
      let rayRz = opts.maxRadiusZ;
      let targetX = opts.centerX + cosT * rayRx;
      let targetZ = opts.centerZ + sinT * rayRz;

      let hitsDropOff = false;
      if (sinT < -0.05 && dropOffZ > -9000) {
        // Curved organic crescent ledge lip around z = dropOffZ
        const xNorm = cosT;
        const lipZ =
          dropOffZ +
          xNorm * xNorm * dropOffCurveAmp +
          valueNoise3D(cosT * 3.2, 1.4, -2.1) * 1.6;
        if (targetZ < lipZ) {
          const tHit = (lipZ - opts.centerZ) / (targetZ - opts.centerZ);
          targetX = opts.centerX + (targetX - opts.centerX) * tHit;
          targetZ = lipZ;
          hitsDropOff = true;
        }
      }

      const x = lerp(opts.centerX, targetX, v);
      const z = lerp(opts.centerZ, targetZ, v);

      // Conical talus slope profile: rounded boulder peak at -36m sloping smoothly to -68.6m
      const coneSlope = Math.pow(v, 0.92);
      let y = lerp(opts.peakY, opts.baseY, coneSlope);

      // If this sector meets the Drop-Off Ledge, flatten slightly into a dramatic 225 ft hover lip
      // then roll sharply down over the final 8% so there is zero thin floating paper edge!
      let lipMask = 0;
      if (hitsDropOff) {
        const shelfBlend = Math.max(0, Math.min(1, (v - 0.72) / 0.20));
        y = lerp(y, opts.baseY + 0.4, shelfBlend * 0.45);
        if (v > 0.92) {
          const dropT = (v - 0.92) / 0.08;
          y -= dropT * dropT * 6.5;
          lipMask = dropT;
        }
      }

      // Multi-scale karst boulders, rubble ridges, and fine silt dunes draped over the talus cone
      const boulderMacro = fbm3D(x * 0.09 + 2.3, y * 0.08, z * 0.09 - 4.1, 3);
      const talusRib = Math.max(0, ridgeNoise3D(x * 0.22 - 1.5, 0.5, z * 0.22 + 3.2));
      const siltRipple = Math.sin(x * 0.48 + z * 0.62 + boulderMacro * 2.2) * 0.16;
      const peakRubble = (1.0 - v) * (1.0 - v) * 1.1;

      const dispY =
        boulderMacro * 1.55 +
        talusRib * (1.15 + peakRubble) +
        siltRipple * (0.4 + 0.6 * v);

      // Keep the very apex cleanly centered at peakY (+/- small natural boulders)
      const apexFade = Math.min(1, v * 5.0);
      y += dispY * (0.25 + 0.75 * apexFade);

      const idx = r * cols + c;
      const p3 = idx * 3;
      positions[p3] = x;
      positions[p3 + 1] = y;
      positions[p3 + 2] = z;

      uvs[idx * 2] = x * uvScale;
      uvs[idx * 2 + 1] = z * uvScale;

      // Pale sunlit limestone talus on the peak, darker dusty ochre silt on the slopes, dark karst on cliff lip
      const peakWeight = Math.pow(Math.max(0, 1.0 - v * 1.45), 1.6);
      const siltTone = Math.max(0, Math.min(1, 0.5 + boulderMacro * 0.55));
      tmpCol.copy(siltHollow).lerp(siltMid, siltTone);
      tmpCol.lerp(peakStone, Math.min(1, peakWeight * 0.85 + talusRib * 0.42));
      tmpCol.lerp(ledgeRock, lipMask * 0.8);
      colors[p3] = tmpCol.r;
      colors[p3 + 1] = tmpCol.g;
      colors[p3 + 2] = tmpCol.b;
    }
  }

  const triCount = radialSegs * ringSegs * 2;
  const indices = new Uint32Array(triCount * 3);
  let ptr = 0;
  for (let r = 0; r < ringSegs; r++) {
    for (let c = 0; c < radialSegs; c++) {
      const a = r * cols + c;
      const b = (r + 1) * cols + c;
      const cIdx = r * cols + (c + 1);
      const d = (r + 1) * cols + (c + 1);

      // Upward-facing (+Y) winding
      indices[ptr++] = a;
      indices[ptr++] = cIdx;
      indices[ptr++] = b;

      indices[ptr++] = b;
      indices[ptr++] = cIdx;
      indices[ptr++] = d;
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeVertexNormals();
  stitchRadialSeamNormals(geometry, rows, cols, radialSegs);
  return geometry;
}

export interface DropOffCliffOptions {
  spanHalfX: number;       // e.g. 42m
  lipZ: number;            // e.g. -30m
  lipCurveAmp: number;     // matches ConicalMound dropOffCurveAmp
  topY: number;            // e.g. -68.2m (224 ft)
  bottomY: number;         // e.g. -145.0m (floorless abyss)
  segX?: number;
  segY?: number;
}

/**
 * Builds the sheer vertical limestone cliff wall descending beneath the 225 ft Drop-Off Ledge
 * straight down into the floorless #000000 abyss (facing -Z toward the open pit).
 */
export function buildDropOffCliff(opts: DropOffCliffOptions): THREE.BufferGeometry {
  const segX = opts.segX ?? 56;
  const segY = opts.segY ?? 48;
  const cols = segX + 1;
  const rows = segY + 1;
  const vertCount = cols * rows;

  const positions = new Float32Array(vertCount * 3);
  const colors = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);

  const baseColor = new THREE.Color(0x5d594f);
  const paleStrata = new THREE.Color(0x7c7666);
  const abyssDark = new THREE.Color(0x0c0e0e);
  const tmpCol = new THREE.Color();

  for (let ry = 0; ry < rows; ry++) {
    const v = ry / segY; // 0 = top lip, 1 = deep abyss -145m
    const y = lerp(opts.topY, opts.bottomY, v);

    for (let cx = 0; cx < cols; cx++) {
      const u = cx / segX; // 0..1 across -spanHalfX..+spanHalfX
      const xNorm = u * 2.0 - 1.0;
      const x = xNorm * opts.spanHalfX;

      // Match the curved drop-off lip contour at top, then undercut slightly as it plunges into the abyss
      const lipZ =
        opts.lipZ +
        xNorm * xNorm * opts.lipCurveAmp +
        valueNoise3D(xNorm * 3.2, 1.4, -2.1) * 1.6;
      const undercut = Math.sin(Math.min(1, v * 2.2) * Math.PI * 0.5) * 2.4;

      const macro = fbm3D(x * 0.09, y * 0.07, lipZ * 0.09, 3);
      const strata = Math.sin(y * 0.9 + macro * 1.8) * 0.6;
      const ridge = ridgeNoise3D(x * 0.21 + 4.1, y * 0.16, 2.7) * 1.3;

      const z = lipZ + undercut + macro * 1.8 + strata * 0.55 + ridge * 0.75;

      const idx = ry * cols + cx;
      const p3 = idx * 3;
      positions[p3] = x;
      positions[p3 + 1] = y;
      positions[p3 + 2] = z;

      uvs[idx * 2] = u * 10.0;
      uvs[idx * 2 + 1] = v * 9.0;

      const band = Math.max(0, Math.min(1, 0.5 + strata * 0.5));
      tmpCol.copy(baseColor).lerp(paleStrata, band * 0.45);
      tmpCol.lerp(abyssDark, Math.min(0.85, v * 0.95));
      colors[p3] = tmpCol.r;
      colors[p3 + 1] = tmpCol.g;
      colors[p3 + 2] = tmpCol.b;
    }
  }

  const triCount = segX * segY * 2;
  const indices = new Uint32Array(triCount * 3);
  let ptr = 0;
  for (let ry = 0; ry < segY; ry++) {
    for (let cx = 0; cx < segX; cx++) {
      const a = ry * cols + cx;
      const b = (ry + 1) * cols + cx;
      const cIdx = ry * cols + (cx + 1);
      const d = (ry + 1) * cols + (cx + 1);

      // Facing -Z (into the open abyss): (cIdx - a) = (+X), (b - a) = (-Y) => (+X) x (-Y) = (-Z)
      indices[ptr++] = a;
      indices[ptr++] = cIdx;
      indices[ptr++] = b;

      indices[ptr++] = b;
      indices[ptr++] = cIdx;
      indices[ptr++] = d;
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeVertexNormals();
  return geometry;
}

/**
 * Normalizes attributes (position, normal, uv, color) and merges multiple cave
 * BufferGeometries into a single BVH-ready indexed BufferGeometry (1 draw call).
 */
export function mergeCaveGeometries(geometries: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const normalized: THREE.BufferGeometry[] = [];
  for (let i = 0; i < geometries.length; i++) {
    const src = geometries[i]!;
    const g = src.index ? src.toNonIndexed() : src.clone();
    if (!g.getAttribute('normal')) {
      g.computeVertexNormals();
    }
    const count = g.getAttribute('position').count;
    if (!g.getAttribute('uv')) {
      g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(count * 2), 2));
    }
    if (!g.getAttribute('color')) {
      const cols = new Float32Array(count * 3);
      cols.fill(0.32);
      g.setAttribute('color', new THREE.BufferAttribute(cols, 3));
    }
    const keep = new Set(['position', 'normal', 'uv', 'color']);
    for (const key of Object.keys(g.attributes)) {
      if (!keep.has(key)) {
        g.deleteAttribute(key);
      }
    }
    normalized.push(g);
    src.dispose();
  }

  const merged = mergeGeometries(normalized, false);
  for (let i = 0; i < normalized.length; i++) {
    normalized[i]!.dispose();
  }
  if (!merged) {
    throw new Error('CaveMeshBuilder: failed to merge cave geometries');
  }
  merged.computeBoundingSphere();
  merged.computeBoundingBox();
  return merged;
}

function stitchRadialSeamNormals(
  geometry: THREE.BufferGeometry,
  rows: number,
  cols: number,
  radialSegs: number
): void {
  const normalAttr = geometry.getAttribute('normal') as THREE.BufferAttribute;
  for (let r = 0; r < rows; r++) {
    const i0 = r * cols;
    const i1 = r * cols + radialSegs;
    const nx = normalAttr.getX(i0) + normalAttr.getX(i1);
    const ny = normalAttr.getY(i0) + normalAttr.getY(i1);
    const nz = normalAttr.getZ(i0) + normalAttr.getZ(i1);
    const len = Math.hypot(nx, ny, nz) || 1;
    normalAttr.setXYZ(i0, nx / len, ny / len, nz / len);
    normalAttr.setXYZ(i1, nx / len, ny / len, nz / len);
  }
  normalAttr.needsUpdate = true;
}
