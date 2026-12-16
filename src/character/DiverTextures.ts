import * as THREE from 'three';

export interface DiverPbrTextures {
  neopreneNormal: THREE.CanvasTexture;
  neopreneRoughness: THREE.CanvasTexture;
  webbingNormal: THREE.CanvasTexture;
  webbingRoughness: THREE.CanvasTexture;
  steelNormal: THREE.CanvasTexture;
  steelRoughness: THREE.CanvasTexture;
}

let cachedTextures: DiverPbrTextures | null = null;

function hash2(ix: number, iy: number, seed: number): number {
  let n = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function tileableValueNoise(
  u: number,
  v: number,
  periodX: number,
  periodY: number,
  seed: number
): number {
  const x = u * periodX;
  const y = v * periodY;
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);

  const x0 = ((ix % periodX) + periodX) % periodX;
  const x1 = (x0 + 1) % periodX;
  const y0 = ((iy % periodY) + periodY) % periodY;
  const y1 = (y0 + 1) % periodY;

  const n00 = hash2(x0, y0, seed);
  const n10 = hash2(x1, y0, seed);
  const n01 = hash2(x0, y1, seed);
  const n11 = hash2(x1, y1, seed);

  const nx0 = n00 + (n10 - n00) * sx;
  const nx1 = n01 + (n11 - n01) * sx;
  return nx0 + (nx1 - nx0) * sy;
}

function heightToNormalTexture(
  heights: Float32Array,
  size: number,
  strength: number,
  repeatX: number,
  repeatY: number
): THREE.CanvasTexture {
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
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.anisotropy = 4;
  return tex;
}

function valuesToGrayTexture(
  values: Float32Array,
  size: number,
  repeatX: number,
  repeatY: number
): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(size, size);

  for (let i = 0; i < size * size; i++) {
    const byte = Math.max(0, Math.min(255, Math.round(values[i]! * 255)));
    const idx = i * 4;
    img.data[idx] = byte;
    img.data[idx + 1] = byte;
    img.data[idx + 2] = byte;
    img.data[idx + 3] = 255;
  }

  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.anisotropy = 4;
  return tex;
}

/**
 * Generates shared procedural PBR normal & roughness maps (256x256, <= 512 budget)
 * once at load time for wet neoprene, woven nylon BCD webbing, and brushed steel tanks.
 */
export function getSharedDiverTextures(): DiverPbrTextures {
  if (cachedTextures) return cachedTextures;

  const size = 256;
  const twoPi = Math.PI * 2;

  // 1. Neoprene wetsuit: smooth fine micro-cellular jersey neoprene (no coarse moiré/fishnet in close-up)
  const neoH = new Float32Array(size * size);
  const neoR = new Float32Array(size * size);
  for (let py = 0; py < size; py++) {
    const v = py / size;
    for (let px = 0; px < size; px++) {
      const u = px / size;
      const cellFine = tileableValueNoise(u, v, 96, 96, 11);
      const cellMid = tileableValueNoise(u, v, 40, 40, 23);
      const clothSoft = tileableValueNoise(u, v, 14, 14, 37);
      const subtleFold = tileableValueNoise(u, v, 6, 6, 47);

      const h =
        0.5 +
        (cellFine - 0.5) * 0.24 +
        (cellMid - 0.5) * 0.22 +
        (clothSoft - 0.5) * 0.16 +
        (subtleFold - 0.5) * 0.10;
      const idx = py * size + px;
      neoH[idx] = Math.max(0, Math.min(1, h));
      // Low-sheen wet matte neoprene roughness ~0.78..0.88 (used with material roughness = 1.0)
      neoR[idx] = 0.78 + (1.0 - clothSoft) * 0.055 + (1.0 - cellFine) * 0.045;
    }
  }
  const neopreneNormal = heightToNormalTexture(neoH, size, 0.58, 3, 3);
  const neopreneRoughness = valuesToGrayTexture(neoR, size, 3, 3);

  // 2. Heavy woven nylon BCD harness webbing (diagonal/herringbone rib + rugged grain)
  const webH = new Float32Array(size * size);
  const webR = new Float32Array(size * size);
  for (let py = 0; py < size; py++) {
    const v = py / size;
    for (let px = 0; px < size; px++) {
      const u = px / size;
      const rib = Math.sin(v * twoPi * 24.0) * 0.5 + 0.5;
      const twill = Math.sin((u * 18.0 + v * 18.0) * twoPi) * 0.5 + 0.5;
      const cross = Math.sin(u * twoPi * 12.0) * 0.5 + 0.5;
      const grit = tileableValueNoise(u, v, 48, 48, 53);
      const wear = tileableValueNoise(u, v, 10, 10, 71);

      const h = 0.25 + rib * 0.36 + twill * 0.22 + cross * 0.08 + (grit - 0.5) * 0.14;
      const idx = py * size + px;
      webH[idx] = Math.max(0, Math.min(1, h));
      webR[idx] = 0.72 + (1.0 - rib) * 0.065 + wear * 0.055;
    }
  }
  const webbingNormal = heightToNormalTexture(webH, size, 1.55, 2, 2);
  const webbingRoughness = valuesToGrayTexture(webR, size, 2, 2);

  // 3. Brushed steel cylinders: directional anisotropic streaks + subtle salt/rock scuffs (roughness ~0.29..0.44)
  const stlH = new Float32Array(size * size);
  const stlR = new Float32Array(size * size);
  for (let py = 0; py < size; py++) {
    const v = py / size;
    for (let px = 0; px < size; px++) {
      const u = px / size;
      // Circumferential brushed grain along U (low freq in U, high freq in V)
      const brushFine = tileableValueNoise(u, v, 8, 96, 89);
      const brushMid = tileableValueNoise(u, v, 4, 40, 101);
      const patina = tileableValueNoise(u, v, 8, 8, 131);
      const scuff = tileableValueNoise(u, v, 24, 24, 157);
      const scratchMask = scuff > 0.86 ? (scuff - 0.86) * 5.0 : 0.0;

      const h = 0.5 + (brushFine - 0.5) * 0.28 + (brushMid - 0.5) * 0.24 - scratchMask * 0.16;
      const idx = py * size + px;
      stlH[idx] = Math.max(0, Math.min(1, h));
      // Target brushed steel roughness ~0.30..0.43 (material roughness = 1.0)
      stlR[idx] = 0.29 + brushFine * 0.06 + patina * 0.065 + scratchMask * 0.04;
    }
  }
  const steelNormal = heightToNormalTexture(stlH, size, 0.95, 2, 2);
  const steelRoughness = valuesToGrayTexture(stlR, size, 2, 2);

  cachedTextures = {
    neopreneNormal,
    neopreneRoughness,
    webbingNormal,
    webbingRoughness,
    steelNormal,
    steelRoughness,
  };
  return cachedTextures;
}
