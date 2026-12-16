import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { getSharedDiverTextures } from './DiverTextures';

type SkinWeightFn = (
  x: number,
  y: number,
  z: number
) => [number, number, number, number, number, number, number, number];

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function bakeGeo(
  geo: THREE.BufferGeometry,
  pos?: [number, number, number],
  rot?: [number, number, number],
  scale?: [number, number, number],
  uvScale?: [number, number]
): THREE.BufferGeometry {
  const nonIndexed = geo.index ? geo.toNonIndexed() : geo.clone();
  const mat = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const p = new THREE.Vector3(pos ? pos[0] : 0, pos ? pos[1] : 0, pos ? pos[2] : 0);
  const s = new THREE.Vector3(scale ? scale[0] : 1, scale ? scale[1] : 1, scale ? scale[2] : 1);
  if (rot) {
    q.setFromEuler(new THREE.Euler(rot[0], rot[1], rot[2], 'XYZ'));
  }
  mat.compose(p, q, s);
  nonIndexed.applyMatrix4(mat);

  // Strip any extra non-shared attributes before merging
  const keep = new Set(['position', 'normal', 'uv']);
  for (const name of Object.keys(nonIndexed.attributes)) {
    if (!keep.has(name)) {
      nonIndexed.deleteAttribute(name);
    }
  }

  if (!nonIndexed.getAttribute('normal')) {
    nonIndexed.computeVertexNormals();
  }
  let uvAttr = nonIndexed.getAttribute('uv') as THREE.BufferAttribute | undefined;
  if (!uvAttr) {
    const count = nonIndexed.getAttribute('position').count;
    uvAttr = new THREE.BufferAttribute(new Float32Array(count * 2), 2);
    nonIndexed.setAttribute('uv', uvAttr);
  } else if (uvScale) {
    const arr = uvAttr.array as Float32Array;
    for (let i = 0; i < arr.length; i += 2) {
      arr[i] = arr[i]! * uvScale[0];
      arr[i + 1] = arr[i + 1]! * uvScale[1];
    }
    uvAttr.needsUpdate = true;
  }

  geo.dispose();
  return nonIndexed;
}

/**
 * Bakes geometry into DiverRoot bind-pose space and populates normalized
 * skinIndex/skinWeight attributes for continuous joint-blended SkinnedMesh deformation.
 */
function bakeSkinnedPart(
  geo: THREE.BufferGeometry,
  weightFn: SkinWeightFn,
  pos?: [number, number, number],
  rot?: [number, number, number],
  scale?: [number, number, number],
  uvScale?: [number, number]
): THREE.BufferGeometry {
  const baked = bakeGeo(geo, pos, rot, scale, uvScale);
  const posAttr = baked.getAttribute('position') as THREE.BufferAttribute;
  const count = posAttr.count;

  const skinIndices = new Uint16Array(count * 4);
  const skinWeights = new Float32Array(count * 4);

  for (let i = 0; i < count; i++) {
    const x = posAttr.getX(i);
    const y = posAttr.getY(i);
    const z = posAttr.getZ(i);
    const [i0, i1, i2, i3, w0, w1, w2, w3] = weightFn(x, y, z);
    const wSum = w0 + w1 + w2 + w3 || 1;
    const o = i * 4;
    skinIndices[o] = i0;
    skinIndices[o + 1] = i1;
    skinIndices[o + 2] = i2;
    skinIndices[o + 3] = i3;
    skinWeights[o] = w0 / wSum;
    skinWeights[o + 1] = w1 / wSum;
    skinWeights[o + 2] = w2 / wSum;
    skinWeights[o + 3] = w3 / wSum;
  }

  baked.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(skinIndices, 4));
  baked.setAttribute('skinWeight', new THREE.Float32BufferAttribute(skinWeights, 4));
  return baked;
}

function mergeParts(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const merged = mergeGeometries(parts, false);
  for (let i = 0; i < parts.length; i++) {
    parts[i]!.dispose();
  }
  if (!merged) {
    throw new Error('Failed to merge diver geometry parts');
  }
  return merged;
}

interface LoftRing {
  z: number;
  rx: number;
  ry: number;
  cx?: number;
  cy?: number;
  /** Optional dorsal (+Y) scale factor for sculpting chest/back/calf/palm profiles */
  topScale?: number;
  /** Optional ventral (-Y) scale factor */
  botScale?: number;
}

/**
 * Builds a smooth watertight anatomical lofted tube along the Z axis with
 * elliptical/sculpted cross-sections, verified outward winding, stitched seam normals,
 * and continuous arc-length UVs.
 */
function buildLoftedTube(
  rings: LoftRing[],
  radialSegs = 16,
  uvTileU = 1.0,
  uvTileV = 1.0
): THREE.BufferGeometry {
  const ringCount = rings.length;
  const cols = radialSegs + 1;
  const vertCount = ringCount * cols;

  const positions = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);

  // Compute cumulative arc length along center spine for distortion-free V coords
  const arcLens = new Float32Array(ringCount);
  let totalLen = 0;
  for (let i = 1; i < ringCount; i++) {
    const a = rings[i - 1]!;
    const b = rings[i]!;
    const dz = b.z - a.z;
    const dx = (b.cx ?? 0) - (a.cx ?? 0);
    const dy = (b.cy ?? 0) - (a.cy ?? 0);
    totalLen += Math.hypot(dx, dy, dz);
    arcLens[i] = totalLen;
  }
  const invLen = totalLen > 1e-5 ? 1 / totalLen : 1;

  for (let r = 0; r < ringCount; r++) {
    const ring = rings[r]!;
    const cx = ring.cx ?? 0;
    const cy = ring.cy ?? 0;
    const topS = ring.topScale ?? 1.0;
    const botS = ring.botScale ?? 1.0;
    const v = arcLens[r]! * invLen * uvTileV;

    for (let c = 0; c < cols; c++) {
      const frac = c / radialSegs;
      const theta = c === radialSegs ? 0 : frac * Math.PI * 2;
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);

      const yMult = sinT >= 0 ? topS : botS;
      const px = cx + cosT * ring.rx;
      const py = cy + sinT * ring.ry * yMult;
      const pz = ring.z;

      const idx = r * cols + c;
      positions[idx * 3] = px;
      positions[idx * 3 + 1] = py;
      positions[idx * 3 + 2] = pz;
      uvs[idx * 2] = frac * uvTileU;
      uvs[idx * 2 + 1] = v;
    }
  }

  // Ensure outward-facing triangle winding regardless of whether Z increases or decreases
  const zIncreasing = rings[ringCount - 1]!.z >= rings[0]!.z;
  const indices: number[] = [];
  for (let r = 0; r < ringCount - 1; r++) {
    for (let c = 0; c < radialSegs; c++) {
      const a = r * cols + c;
      const b = (r + 1) * cols + c;
      const cIdx = r * cols + (c + 1);
      const d = (r + 1) * cols + (c + 1);
      if (zIncreasing) {
        indices.push(a, cIdx, b, b, cIdx, d);
      } else {
        indices.push(a, b, cIdx, b, d, cIdx);
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();

  // Stitch normals smoothly across the radial seam
  const normalAttr = geo.getAttribute('normal') as THREE.BufferAttribute;
  for (let r = 0; r < ringCount; r++) {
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

  return geo;
}

/**
 * Builds a rounded beveled rectangular solid centered at origin.
 */
function buildBeveledBlock(
  width: number,
  height: number,
  depth: number,
  cornerRadius: number,
  bevelSize: number,
  bevelSegments = 2,
  curveSegments = 6
): THREE.BufferGeometry {
  const innerW = Math.max(0.002, width - bevelSize * 2);
  const innerD = Math.max(0.002, depth - bevelSize * 2);
  const innerH = Math.max(0.002, height - bevelSize * 2);
  const r = Math.min(cornerRadius, innerW * 0.45, innerD * 0.45);
  const hw = innerW * 0.5;
  const hd = innerD * 0.5;

  const shape = new THREE.Shape();
  shape.moveTo(-hw + r, -hd);
  shape.lineTo(hw - r, -hd);
  shape.quadraticCurveTo(hw, -hd, hw, -hd + r);
  shape.lineTo(hw, hd - r);
  shape.quadraticCurveTo(hw, hd, hw - r, hd);
  shape.lineTo(-hw + r, hd);
  shape.quadraticCurveTo(-hw, hd, -hw, hd - r);
  shape.lineTo(-hw, -hd + r);
  shape.quadraticCurveTo(-hw, -hd, -hw + r, -hd);

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: innerH,
    bevelEnabled: true,
    bevelThickness: bevelSize,
    bevelSize,
    bevelSegments,
    curveSegments,
  });
  // Extrude runs along +Z; rotate so extrusion thickness maps to +Y and center at origin
  geo.rotateX(-Math.PI / 2);
  geo.translate(0, -innerH * 0.5, 0);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Builds a flat curved webbing strap along a 3D CatmullRomCurve3.
 */
function buildWebbingStrap(
  points: THREE.Vector3[],
  width: number,
  thickness: number,
  segs = 18,
  upHint?: THREE.Vector3
): THREE.BufferGeometry {
  const curve = new THREE.CatmullRomCurve3(points);
  const frames = curve.computeFrenetFrames(segs, false);
  const halfW = width * 0.5;
  const halfT = thickness * 0.5;

  const profile: [number, number][] = [
    [-halfW, -halfT * 0.65],
    [-halfW * 0.85, -halfT],
    [halfW * 0.85, -halfT],
    [halfW, -halfT * 0.65],
    [halfW, halfT * 0.65],
    [halfW * 0.85, halfT],
    [-halfW * 0.85, halfT],
    [-halfW, halfT * 0.65],
  ];
  const pCount = profile.length;
  const cols = pCount + 1;
  const rows = segs + 1;

  const positions = new Float32Array(rows * cols * 3);
  const uvs = new Float32Array(rows * cols * 2);

  const p = new THREE.Vector3();
  const tang = new THREE.Vector3();
  const side = new THREE.Vector3();
  const norm = new THREE.Vector3();
  const fallbackUp = upHint ? upHint.clone().normalize() : new THREE.Vector3(0, 1, 0);

  for (let r = 0; r < rows; r++) {
    const t = r / segs;
    curve.getPointAt(t, p);
    tang.copy(frames.tangents[r]!);

    side.crossVectors(fallbackUp, tang);
    if (side.lengthSq() < 1e-4) {
      side.set(1, 0, 0).cross(tang);
    }
    side.normalize();
    norm.crossVectors(tang, side).normalize();

    for (let c = 0; c < cols; c++) {
      const [sx, sy] = profile[c % pCount]!;
      const idx = r * cols + c;
      positions[idx * 3] = p.x + side.x * sx + norm.x * sy;
      positions[idx * 3 + 1] = p.y + side.y * sx + norm.y * sy;
      positions[idx * 3 + 2] = p.z + side.z * sx + norm.z * sy;
      uvs[idx * 2] = (c / pCount) * 0.6;
      uvs[idx * 2 + 1] = t * 4.5;
    }
  }

  // With (side, norm, tang) right-handed (tang x side = norm -> side x norm = tang):
  // c advances CCW in (side, norm) plane, r advances along +tang, so outward winding is (a, cIdx, b)
  const indices: number[] = [];
  for (let r = 0; r < segs; r++) {
    for (let c = 0; c < pCount; c++) {
      const a = r * cols + c;
      const b = (r + 1) * cols + c;
      const cIdx = r * cols + (c + 1);
      const d = (r + 1) * cols + (c + 1);
      indices.push(a, cIdx, b, b, cIdx, d);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Builds a corrugated BCD inflator hose along a CatmullRomCurve3.
 */
function buildCorrugatedHose(
  points: THREE.Vector3[],
  tubularSegs: number,
  radius: number,
  radialSegs: number,
  corrugationAmp: number,
  corrugationCycles: number
): THREE.BufferGeometry {
  const curve = new THREE.CatmullRomCurve3(points);
  const tube = new THREE.TubeGeometry(curve, tubularSegs, radius, radialSegs, false);
  const pos = tube.getAttribute('position') as THREE.BufferAttribute;
  const uv = tube.getAttribute('uv') as THREE.BufferAttribute;
  const center = new THREE.Vector3();
  const v = new THREE.Vector3();

  for (let i = 0; i < pos.count; i++) {
    const t = uv.getX(i);
    curve.getPointAt(Math.max(0, Math.min(1, t)), center);
    v.fromBufferAttribute(pos, i).sub(center);
    const endFade = Math.min(1, t * 8) * Math.min(1, (1 - t) * 8);
    const rib = 1.0 + Math.sin(t * Math.PI * 2 * corrugationCycles) * corrugationAmp * endFade;
    v.multiplyScalar(rib).add(center);
    pos.setXYZ(i, v.x, v.y, v.z);
  }
  pos.needsUpdate = true;
  tube.computeVertexNormals();
  return tube;
}

/**
 * Builds a realistic high-pressure steel scuba tank via LatheGeometry
 * with smooth rounded domed top shoulder, threaded neck boss, and rounded convex bottom dome.
 */
function buildSteelTankLathe(): THREE.BufferGeometry {
  const R = 0.085;
  const pts: THREE.Vector2[] = [];

  // Front threaded neck boss
  pts.push(new THREE.Vector2(0.001, -0.295));
  pts.push(new THREE.Vector2(0.021, -0.295));
  pts.push(new THREE.Vector2(0.023, -0.262));

  // Smooth hemispherical-elliptical shoulder dome (-0.262..-0.175)
  const shoulderSteps = 8;
  for (let i = 0; i <= shoulderSteps; i++) {
    const u = i / shoulderSteps;
    const ang = u * Math.PI * 0.5;
    const r = 0.023 + (R - 0.023) * Math.sin(ang);
    const y = -0.262 + 0.087 * (1.0 - Math.cos(ang));
    pts.push(new THREE.Vector2(r, y));
  }

  // Straight brushed-steel cylinder barrel
  pts.push(new THREE.Vector2(R, -0.05));
  pts.push(new THREE.Vector2(R, 0.08));
  pts.push(new THREE.Vector2(R, 0.205));

  // Smooth rounded convex bottom dome (+0.205..+0.290)
  const bottomSteps = 8;
  for (let i = 1; i <= bottomSteps; i++) {
    const u = i / bottomSteps;
    const ang = u * Math.PI * 0.5;
    const r = Math.max(0.001, R * Math.cos(ang));
    const y = 0.205 + 0.085 * Math.sin(ang);
    pts.push(new THREE.Vector2(r, y));
  }

  const lathe = new THREE.LatheGeometry(pts, 22);
  lathe.computeVertexNormals();
  return lathe;
}

/**
 * Builds one smooth anatomical neoprene-gloved finger/thumb along -Z with subtle knuckle
 * contour, gentle underwater curl, and a true multi-ring hemispherical rounded fingertip
 * (no sharp conical points or flat facets).
 */
function buildRoundedDigit(
  basePos: [number, number, number],
  length: number,
  baseRadius: number,
  tipRadius: number,
  yawRad: number,
  curlPitchRad: number,
  radialSegs = 14
): THREE.BufferGeometry {
  const shaftSegs = 7;
  const domeSteps = 4;
  const shaftLen = Math.max(0.012, length - tipRadius * 1.05);
  const rings: LoftRing[] = [];

  // Root anchor tucked slightly inside the palm so finger emerges seamlessly
  rings.push({
    z: 0.010,
    rx: baseRadius * 1.12,
    ry: baseRadius * 1.04,
    cx: -Math.sin(yawRad) * 0.008,
    cy: 0.001,
  });

  for (let i = 0; i <= shaftSegs; i++) {
    const u = i / shaftSegs;
    const z = -u * shaftLen;
    // Subtle anatomical MCP & PIP knuckle fullness in plush 5mm neoprene
    const knuckle = Math.exp(-Math.pow((u - 0.08) * 4.5, 2)) * 0.06
      + Math.exp(-Math.pow((u - 0.48) * 5.2, 2)) * 0.04;
    const r = THREE.MathUtils.lerp(baseRadius, tipRadius, Math.pow(u, 0.82)) * (1.0 + knuckle);
    const fracLen = (u * shaftLen) / length;
    const cy = -Math.pow(fracLen, 1.75) * Math.sin(curlPitchRad) * length * 0.65;
    const cx = Math.sin(yawRad) * u * shaftLen;
    rings.push({ z, rx: r, ry: r * 0.94, cx, cy });
  }

  // Smooth 4-ring hemispherical dome cap for plush rounded gloved fingertips
  const tipStartCx = Math.sin(yawRad) * shaftLen;
  const tipStartFrac = shaftLen / length;
  const tipStartCy = -Math.pow(tipStartFrac, 1.75) * Math.sin(curlPitchRad) * length * 0.65;
  const tipSlopeY = -1.75 * Math.pow(tipStartFrac, 0.75) * Math.sin(curlPitchRad) * 0.65;

  for (let k = 1; k <= domeSteps; k++) {
    const ang = (k / domeSteps) * Math.PI * 0.5;
    const cosA = Math.cos(ang);
    const sinA = Math.sin(ang);
    const dz = sinA * tipRadius * 1.05;
    const r = k === domeSteps ? 0.0007 : tipRadius * cosA;
    rings.push({
      z: -shaftLen - dz,
      rx: r,
      ry: r * 0.94,
      cx: tipStartCx + Math.sin(yawRad) * dz,
      cy: tipStartCy + tipSlopeY * dz,
    });
  }

  const geo = buildLoftedTube(rings, radialSegs, 0.45, 0.45);
  return bakeGeo(geo, basePos);
}

/**
 * Shared outer-edge blade contour for long, sleek, tapered split jet fins (z = 0.22..0.72).
 */
function finBladeOuterX(u: number): number {
  // Sleek gentle swell peaking at ~42% blade length, tapering gracefully into a smooth rounded hydrofoil tip
  const swell = Math.sin(Math.pow(u, 0.74) * Math.PI * 0.88);
  const midTaper = Math.pow(Math.max(0, (u - 0.50) / 0.50), 1.55);
  const baseOuter = 0.072 + swell * 0.027 - midTaper * 0.024;
  if (u <= 0.88) return baseOuter;
  const k = (u - 0.88) / 0.12;
  const tipArc = Math.sqrt(Math.max(0, 1.0 - k * k));
  const tipCenter = 0.049;
  return THREE.MathUtils.lerp(tipCenter + 0.004, baseOuter, tipArc);
}

/**
 * Shared inner split-channel contour (clearly visible ~4.5cm center split running ~75% of blade).
 */
function finBladeInnerX(u: number): number {
  const splitOpen = Math.sin(Math.min(1, u * 2.1) * Math.PI * 0.5);
  const baseInner = 0.004 + splitOpen * 0.020 + u * 0.005;
  if (u <= 0.88) return baseInner;
  const k = (u - 0.88) / 0.12;
  const tipArc = Math.sqrt(Math.max(0, 1.0 - k * k));
  const tipCenter = 0.049;
  return THREE.MathUtils.lerp(tipCenter - 0.004, baseInner, tipArc);
}

/**
 * Subtle longitudinal hydrodynamic camber arch along blade (+Z).
 */
function finBladeCamberY(u: number): number {
  return -0.004 - 0.012 * Math.sin(u * Math.PI * 0.86) + 0.008 * Math.pow(u, 2.2);
}

/**
 * Builds one sleek 3D hydrofoil split jet-fin half (side = -1 left half, +1 right half)
 * with sculpted dorsal spine ridge, concave scoop underside, visible center split channel,
 * tapered thickness, and verified outward winding (including closed rounded tip).
 */
function buildSplitBladeHalf(side: -1 | 1): THREE.BufferGeometry {
  const segsZ = 16;
  const zStart = 0.22;
  const zEnd = 0.72;

  // 8-point sculpted airfoil cross-section around blade half (clockwise in XY when viewed from -Z,
  // giving verified outward +Y top normals and -Y bottom normals when extruded along +Z):
  // 0: left edge, 1: left-top, 2: center-ridge-top, 3: right-top,
  // 4: right edge, 5: right-bot, 6: center-bot, 7: left-bot
  const profPts = 8;
  const cols = profPts + 1;
  const rows = segsZ + 1;
  const positions = new Float32Array(rows * cols * 3);
  const uvs = new Float32Array(rows * cols * 2);

  for (let r = 0; r < rows; r++) {
    const u = r / segsZ;
    const z = THREE.MathUtils.lerp(zStart, zEnd, u);

    const xInnerAbs = finBladeInnerX(u);
    const xOuterAbs = Math.max(xInnerAbs + 0.007, finBladeOuterX(u));

    const xLeft = side > 0 ? xInnerAbs : -xOuterAbs;
    const xRight = side > 0 ? xOuterAbs : -xInnerAbs;
    const xL1 = THREE.MathUtils.lerp(xLeft, xRight, 0.20);
    const xMid = THREE.MathUtils.lerp(xLeft, xRight, 0.50);
    const xR1 = THREE.MathUtils.lerp(xLeft, xRight, 0.80);

    // Solid sculpted 3D blade thickness tapering cleanly toward trailing hydrofoil tip
    const tipFade = Math.pow(Math.max(0, (u - 0.84) / 0.16), 1.6);
    const halfThick = THREE.MathUtils.lerp(0.0092, 0.0038, Math.pow(u, 0.82)) * (1.0 - tipFade * 0.55);
    const ridgeBoost = THREE.MathUtils.lerp(0.0038, 0.0012, u) * (1.0 - tipFade * 0.6);
    const yBase = finBladeCamberY(u);

    const ringPts: [number, number][] = [
      [xLeft, yBase],
      [xL1, yBase + halfThick * 0.96],
      [xMid, yBase + halfThick + ridgeBoost],
      [xR1, yBase + halfThick * 0.96],
      [xRight, yBase],
      [xR1, yBase - halfThick * 0.88],
      [xMid, yBase - halfThick * 0.72],
      [xL1, yBase - halfThick * 0.88],
    ];

    for (let c = 0; c < cols; c++) {
      const [px, py] = ringPts[c % profPts]!;
      const idx = r * cols + c;
      positions[idx * 3] = px;
      positions[idx * 3 + 1] = py;
      positions[idx * 3 + 2] = z;
      uvs[idx * 2] = c / profPts;
      uvs[idx * 2 + 1] = u * 1.8;
    }
  }

  const indices: number[] = [];
  for (let r = 0; r < segsZ; r++) {
    for (let c = 0; c < profPts; c++) {
      const a = r * cols + c;
      const b = (r + 1) * cols + c;
      const cIdx = r * cols + (c + 1);
      const d = (r + 1) * cols + (c + 1);
      indices.push(a, b, cIdx, b, d, cIdx);
    }
  }

  // Close trailing blade tip with verified outward (+Z) winding
  const lastRow = segsZ * cols;
  indices.push(
    lastRow + 0, lastRow + 7, lastRow + 1,
    lastRow + 1, lastRow + 7, lastRow + 6,
    lastRow + 1, lastRow + 6, lastRow + 2,
    lastRow + 2, lastRow + 6, lastRow + 5,
    lastRow + 2, lastRow + 5, lastRow + 3,
    lastRow + 3, lastRow + 5, lastRow + 4
  );

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Builds a complete sculpted, long tapered split jet fin (foot pocket, spring heel strap,
 * jet-vent scoops, twin curved split blades, tapered outer side rails, and inner split ribs).
 */
function buildSplitJetFinGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];

  // 1. Contoured ergonomic rubber foot pocket hugging the diver's bootie seamlessly (z = -0.025..0.235)
  const pocketRings: LoftRing[] = [
    { z: -0.025, rx: 0.049, ry: 0.048, cy: -0.001 },
    { z: 0.015, rx: 0.056, ry: 0.051, cy: -0.003, topScale: 1.07, botScale: 0.92 },
    { z: 0.068, rx: 0.061, ry: 0.048, cy: -0.005, topScale: 1.08, botScale: 0.88 },
    { z: 0.125, rx: 0.063, ry: 0.036, cy: -0.006, topScale: 1.02, botScale: 0.80 },
    { z: 0.172, rx: 0.066, ry: 0.020, cy: -0.005, topScale: 0.96, botScale: 0.78 },
    { z: 0.208, rx: 0.070, ry: 0.013, cy: -0.004 },
    { z: 0.236, rx: 0.073, ry: 0.009, cy: -0.004 },
  ];
  parts.push(bakeGeo(buildLoftedTube(pocketRings, 16, 1.0, 0.9)));

  // 2. Curved heavy-duty spring/rubber heel strap wrapping cleanly behind ankle
  const heelStrapCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-0.056, -0.001, 0.026),
    new THREE.Vector3(-0.059, -0.003, -0.018),
    new THREE.Vector3(0.0, -0.007, -0.048),
    new THREE.Vector3(0.059, -0.003, -0.018),
    new THREE.Vector3(0.056, -0.001, 0.026),
  ]);
  parts.push(
    bakeGeo(new THREE.TubeGeometry(heelStrapCurve, 16, 0.010, 8, false), undefined, undefined, undefined, [0.4, 0.4])
  );

  // 3. Sculpted jet-fin vent scoops & dorsal bridge ribs flanking the split root (z = 0.14..0.27)
  for (const side of [-1, 1] as const) {
    const ventRings: LoftRing[] = [
      { z: 0.135, rx: 0.015, ry: 0.014, cx: side * 0.032, cy: 0.015 },
      { z: 0.185, rx: 0.020, ry: 0.012, cx: side * 0.038, cy: 0.011 },
      { z: 0.235, rx: 0.018, ry: 0.008, cx: side * 0.042, cy: 0.006 },
      { z: 0.275, rx: 0.012, ry: 0.004, cx: side * 0.044, cy: 0.001 },
    ];
    parts.push(bakeGeo(buildLoftedTube(ventRings, 10, 0.5, 0.5)));
  }

  // 4. Twin long tapered curved split hydrofoil blades
  parts.push(bakeGeo(buildSplitBladeHalf(-1)));
  parts.push(bakeGeo(buildSplitBladeHalf(1)));

  // 5. Prominent tapered outer stiffening side rails tracing foot pocket -> smooth blade tip curve
  for (const side of [-1, 1] as const) {
    const railRings: LoftRing[] = [];
    const railSegs = 18;
    for (let i = 0; i <= railSegs; i++) {
      const t = i / railSegs;
      const z = THREE.MathUtils.lerp(0.045, 0.692, t);
      let xOuterAbs: number;
      let yCamber: number;
      if (z < 0.22) {
        const k = (z - 0.045) / (0.22 - 0.045);
        xOuterAbs = THREE.MathUtils.lerp(0.059, 0.072, k);
        yCamber = -0.004;
      } else {
        const u = Math.min(1, (z - 0.22) / (0.72 - 0.22));
        xOuterAbs = finBladeOuterX(u);
        yCamber = finBladeCamberY(u);
      }
      const rx = THREE.MathUtils.lerp(0.013, 0.0042, Math.pow(t, 0.85));
      const ry = THREE.MathUtils.lerp(0.020, 0.0055, Math.pow(t, 0.85));
      railRings.push({
        z,
        rx: i === railSegs ? 0.001 : rx,
        ry: i === railSegs ? 0.001 : ry,
        cx: side * (xOuterAbs + rx * 0.10),
        cy: yCamber + 0.0015,
      });
    }
    parts.push(bakeGeo(buildLoftedTube(railRings, 10, 0.5, 1.8)));

    // 6. Slender molded inner split-edge ribs so the center split catches subtle rim highlights
    const innerRibRings: LoftRing[] = [];
    const ribSegs = 14;
    for (let i = 0; i <= ribSegs; i++) {
      const t = i / ribSegs;
      const z = THREE.MathUtils.lerp(0.225, 0.684, t);
      const u = Math.min(1, (z - 0.22) / (0.72 - 0.22));
      const xInAbs = finBladeInnerX(u);
      const yCamber = finBladeCamberY(u);
      const rx = THREE.MathUtils.lerp(0.0058, 0.0024, Math.pow(t, 0.8));
      const ry = THREE.MathUtils.lerp(0.0098, 0.0036, Math.pow(t, 0.8));
      innerRibRings.push({
        z,
        rx: i === ribSegs ? 0.001 : rx,
        ry: i === ribSegs ? 0.001 : ry,
        cx: side * (xInAbs + rx * 0.20),
        cy: yCamber + 0.001,
      });
    }
    parts.push(bakeGeo(buildLoftedTube(innerRibRings, 8, 0.4, 1.4)));
  }

  return mergeParts(parts);
}

interface SharedDiverLightUniforms {
  uTorchSpillPos: { value: THREE.Vector3 };
  uTorchDir: { value: THREE.Vector3 };
  uTorchSpillColor: { value: THREE.Color };
  uTorchSpillStrength: { value: number };
  uConsoleSpillPos: { value: THREE.Vector3 };
  uConsoleSpillStrength: { value: number };
  uRimLightPos: { value: THREE.Vector3 };
}

interface RimShaderOptions {
  rimHex: number;
  rimStrength: number;
  rimPower: number;
  bodyFill: number;
  spillWeight: number;
  specWeight: number;
  specPower: number;
  torchRimTint: number;
  finFlexUniforms?: {
    uFinBend: { value: number };
    uFinTwist: { value: number };
  };
}

/**
 * Adds a zero-extra-light underwater directional rim-fill + soft fresnel silhouette rim +
 * local torch/console bounce spill + optional hydrodynamic blade flex directly into opaque
 * MeshStandardMaterial / MeshPhysicalMaterial (leaves abyss #000000 void untouched).
 */
function applyDiverRimShader(
  mat: THREE.MeshStandardMaterial | THREE.MeshPhysicalMaterial,
  shared: SharedDiverLightUniforms,
  opts: RimShaderOptions
): void {
  const rimColor = new THREE.Color(opts.rimHex);
  const hasFlex = Boolean(opts.finFlexUniforms);
  const matTag = mat instanceof THREE.MeshPhysicalMaterial ? 'phys' : 'std';
  mat.customProgramCacheKey = () => `btl-diver-rim-v4-${matTag}-${hasFlex ? 'flex' : 'rigid'}`;

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uRimColor = { value: rimColor };
    shader.uniforms.uRimStrength = { value: opts.rimStrength };
    shader.uniforms.uRimPower = { value: opts.rimPower };
    shader.uniforms.uBodyFill = { value: opts.bodyFill };
    shader.uniforms.uSpillWeight = { value: opts.spillWeight };
    shader.uniforms.uSpecWeight = { value: opts.specWeight };
    shader.uniforms.uSpecPower = { value: opts.specPower };
    shader.uniforms.uTorchRimTint = { value: opts.torchRimTint };
    shader.uniforms.uTorchSpillPos = shared.uTorchSpillPos;
    shader.uniforms.uTorchDir = shared.uTorchDir;
    shader.uniforms.uTorchSpillColor = shared.uTorchSpillColor;
    shader.uniforms.uTorchSpillStrength = shared.uTorchSpillStrength;
    shader.uniforms.uConsoleSpillPos = shared.uConsoleSpillPos;
    shader.uniforms.uConsoleSpillStrength = shared.uConsoleSpillStrength;
    shader.uniforms.uRimLightPos = shared.uRimLightPos;

    if (opts.finFlexUniforms) {
      shader.uniforms.uFinBend = opts.finFlexUniforms.uFinBend;
      shader.uniforms.uFinTwist = opts.finFlexUniforms.uFinTwist;
    }

    let vert = shader.vertexShader.replace(
      '#include <common>',
      `#include <common>
varying vec3 vBtlWorldPos;
varying vec3 vBtlWorldNormal;
${hasFlex ? 'uniform float uFinBend;\nuniform float uFinTwist;' : ''}`
    );

    if (hasFlex) {
      // Smooth cantilever hydrofoil bend along blade (+Z = 0.18..0.72) with exact analytical normal tilt
      vert = vert
        .replace(
          '#include <beginnormal_vertex>',
          `#include <beginnormal_vertex>
float btlFlexT = clamp( ( position.z - 0.18 ) / 0.54, 0.0, 1.0 );
float btlSlopeY = uFinBend * 0.96 * btlFlexT;
float btlTiltAng = atan( btlSlopeY );
float btlCosA = cos( btlTiltAng );
float btlSinA = sin( btlTiltAng );
objectNormal = normalize( vec3(
  objectNormal.x - uFinTwist * btlFlexT * objectNormal.y * 0.45,
  objectNormal.y * btlCosA + objectNormal.z * btlSinA,
  -objectNormal.y * btlSinA + objectNormal.z * btlCosA
) );`
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
float btlFlexT2 = btlFlexT * btlFlexT;
transformed.y += uFinBend * 0.26 * btlFlexT2 + uFinTwist * transformed.x * btlFlexT * 0.45;
transformed.z -= abs( uFinBend ) * 0.052 * btlFlexT2;`
        );
    }

    // Note: #include <defaultnormal_vertex> runs AFTER <skinnormal_vertex>, and
    // #include <project_vertex> runs AFTER <skinning_vertex>, so both rigid and
    // SkinnedMesh geometries automatically emit exact skinned world pos & normal.
    vert = vert
      .replace(
        '#include <defaultnormal_vertex>',
        `#include <defaultnormal_vertex>
vBtlWorldNormal = normalize( mat3( modelMatrix ) * objectNormal );`
      )
      .replace(
        '#include <project_vertex>',
        `#include <project_vertex>
vBtlWorldPos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;`
      );
    shader.vertexShader = vert;

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vBtlWorldPos;
varying vec3 vBtlWorldNormal;
uniform vec3 uRimColor;
uniform float uRimStrength;
uniform float uRimPower;
uniform float uBodyFill;
uniform float uSpillWeight;
uniform float uSpecWeight;
uniform float uSpecPower;
uniform float uTorchRimTint;
uniform vec3 uTorchSpillPos;
uniform vec3 uTorchDir;
uniform vec3 uTorchSpillColor;
uniform float uTorchSpillStrength;
uniform vec3 uConsoleSpillPos;
uniform float uConsoleSpillStrength;
uniform vec3 uRimLightPos;`
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
vec3 btlViewDir = normalize( vViewPosition );
vec3 btlNormView = normalize( normal );
float btlNdotV = clamp( dot( btlNormView, btlViewDir ), 0.0, 1.0 );
float btlFresnel = pow( 1.0 - btlNdotV, uRimPower );
vec3 btlWN = normalize( vBtlWorldNormal );
vec3 btlWorldView = normalize( cameraPosition - vBtlWorldPos );

vec3 btlRimVec = uRimLightPos - vBtlWorldPos;
float btlRimDist = length( btlRimVec );
vec3 btlRimL = btlRimVec / max( btlRimDist, 0.001 );

// Subtle roughness modulation preserving material texture without crushing neoprene silhouette
float btlRoughMod = clamp( 1.12 - roughnessFactor * 0.24, 0.84, 1.08 );
float btlTopBias = 0.60 + 0.40 * clamp( btlWN.y * 0.60 + 0.40, 0.0, 1.0 );

// Torch direction & color tint for subtle cohesive underwater rim
vec3 btlToTorch = uTorchSpillPos - vBtlWorldPos;
float btlTorchDist = length( btlToTorch );
vec3 btlTorchL = btlToTorch / max( btlTorchDist, 0.001 );
float btlTorchAlign = clamp( dot( btlWN, btlTorchL ) * 0.5 + 0.5, 0.0, 1.0 );
float btlBeamAlign = clamp( dot( btlWN, normalize( uTorchDir ) ) * 0.4 + 0.6, 0.0, 1.0 );
float btlWarmMix = clamp( ( btlTorchAlign * 0.65 + btlBeamAlign * 0.35 ) * uTorchRimTint * uTorchSpillStrength, 0.0, 0.72 );
vec3 btlRimTint = mix( uRimColor, mix( uRimColor, uTorchSpillColor, 0.62 ), btlWarmMix );

// Directional wrapped solid-body shading driven by the existing shoulder rim light position
// so dark neoprene legs, torso, gloves, and fins read as opaque 3D solid volume against #000000
if ( uBodyFill > 0.001 ) {
  float btlWrapRim = clamp( dot( btlWN, btlRimL ) * 0.54 + 0.46, 0.0, 1.0 );
  float btlRimFillAtten = 1.0 / ( 1.0 + 0.14 * btlRimDist * btlRimDist );
  float btlVolumeCurve = 0.44 + 0.56 * btlNdotV;
  vec3 btlBodyTint = mix( vec3( 0.64, 0.78, 0.86 ), uTorchSpillColor, clamp( uTorchSpillStrength * 0.14, 0.0, 0.18 ) );
  totalEmissiveRadiance += diffuseColor.rgb * btlBodyTint * ( btlWrapRim * btlTopBias * btlRimFillAtten * btlVolumeCurve * uBodyFill );
}

// Soft underwater grazing Fresnel rim outlining silhouette crisply against abyssal black
totalEmissiveRadiance += btlRimTint * ( btlFresnel * uRimStrength * btlTopBias * btlRoughMod );

// Wet-rubber / brushed-steel / glass specular glint from existing rim light & torch spill
if ( uSpecWeight > 0.001 ) {
  vec3 btlRimH = normalize( btlRimL + btlWorldView );
  float btlSpecRim = pow( max( dot( btlWN, btlRimH ), 0.0 ), uSpecPower );
  float btlBrushedFill = pow( clamp( dot( btlWN, btlRimL ) * 0.55 + 0.45, 0.0, 1.0 ), 2.2 ) * ( 1.0 - roughnessFactor ) * 0.16;
  totalEmissiveRadiance += btlRimTint * ( ( btlSpecRim * 0.45 + btlBrushedFill ) * uSpecWeight * btlRoughMod );

  if ( uTorchSpillStrength > 0.001 ) {
    vec3 btlTorchH = normalize( btlTorchL + btlWorldView );
    float btlSpecTorch = pow( max( dot( btlWN, btlTorchH ), 0.0 ), uSpecPower * 0.85 );
    float btlTorchAtten = 1.0 / ( 1.0 + 1.8 * btlTorchDist * btlTorchDist );
    totalEmissiveRadiance += uTorchSpillColor * ( btlSpecTorch * uSpecWeight * btlTorchAtten * uTorchSpillStrength * 0.82 * btlRoughMod );
  }
}

if ( uTorchSpillStrength > 0.001 ) {
  float ndotlTorch = clamp( dot( btlWN, btlTorchL ) * 0.72 + 0.28, 0.0, 1.0 );
  float attenTorch = 1.0 / ( 1.0 + 2.6 * btlTorchDist * btlTorchDist );
  float rangeTorch = smoothstep( 2.15, 0.18, btlTorchDist );
  totalEmissiveRadiance += ( diffuseColor.rgb + vec3( 0.025 ) ) * uTorchSpillColor * ( ndotlTorch * attenTorch * rangeTorch * uTorchSpillStrength * uSpillWeight * 1.28 );
}

if ( uConsoleSpillStrength > 0.001 ) {
  vec3 toCon = uConsoleSpillPos - vBtlWorldPos;
  float dCon = length( toCon );
  vec3 lCon = toCon / max( dCon, 0.001 );
  float ndotlCon = clamp( dot( btlWN, lCon ) * 0.62 + 0.38, 0.0, 1.0 );
  float attenCon = 1.0 / ( 1.0 + 8.5 * dCon * dCon );
  float rangeCon = smoothstep( 0.72, 0.04, dCon );
  totalEmissiveRadiance += ( diffuseColor.rgb + vec3( 0.030 ) ) * vec3( 0.60, 0.88, 0.74 ) * ( ndotlCon * attenCon * rangeCon * uConsoleSpillStrength * uSpillWeight * 1.02 );
}`
      );
  };
}

export class DiverRig {
  public readonly root = new THREE.Group();
  private readonly rootBone = new THREE.Bone();
  public readonly torsoPivot = new THREE.Bone();
  public readonly bcdSwellGroup = new THREE.Group();
  public readonly headPivot = new THREE.Bone();

  // Articulated arm bones
  public readonly rightShoulder = new THREE.Bone();
  public readonly rightElbow = new THREE.Bone();
  public readonly leftShoulder = new THREE.Bone();
  public readonly leftElbow = new THREE.Bone();

  // Articulated leg bones
  public readonly leftHip = new THREE.Bone();
  public readonly leftKnee = new THREE.Bone();
  public readonly leftAnkle = new THREE.Bone();
  public readonly rightHip = new THREE.Bone();
  public readonly rightKnee = new THREE.Bone();
  public readonly rightAnkle = new THREE.Bone();

  // Diegetic & lighting mount anchors
  public readonly psiStripMount = new THREE.Object3D();
  public readonly rimLightMount = new THREE.Object3D();
  public readonly mouthpieceEmitter = new THREE.Object3D();
  public readonly backupLightMount = new THREE.Object3D();
  public readonly torchMount = new THREE.Object3D();
  public readonly wristConsoleGroup = new THREE.Group();
  public readonly wristCameraAnchor = new THREE.Object3D();
  public readonly wristLookAnchor = new THREE.Object3D();

  // Display meshes / materials exposed to DiegeticGearDisplay & AbyssSceneRig
  public readonly wristDisplayMesh: THREE.Mesh;
  public readonly wristDisplayMaterial: THREE.MeshStandardMaterial;
  public readonly torchLensMaterial: THREE.MeshStandardMaterial;
  public readonly backupLensMaterial: THREE.MeshStandardMaterial;

  // Shared shader uniforms for cheap analytical torch/console bounce spill & torch-tinted rim
  private readonly sharedLightUniforms: SharedDiverLightUniforms = {
    uTorchSpillPos: { value: new THREE.Vector3() },
    uTorchDir: { value: new THREE.Vector3(0, 0, -1) },
    uTorchSpillColor: { value: new THREE.Color(0xffe2b2) },
    uTorchSpillStrength: { value: 1.0 },
    uConsoleSpillPos: { value: new THREE.Vector3() },
    uConsoleSpillStrength: { value: 0.35 },
    uRimLightPos: { value: new THREE.Vector3() },
  };

  // Independent per-fin vertex-shader flex uniforms driven by DiverAnimator kick phases
  private readonly leftFinUniforms = {
    uFinBend: { value: 0 },
    uFinTwist: { value: 0 },
  };
  private readonly rightFinUniforms = {
    uFinBend: { value: 0 },
    uFinTwist: { value: 0 },
  };

  // Local spill source anchors & scratch quaternion (zero per-frame allocations)
  private readonly torchSpillAnchor = new THREE.Object3D();
  private readonly consoleSpillAnchor = new THREE.Object3D();
  private readonly scratchQuat = new THREE.Quaternion();

  // Fin tip world trackers (for Milestone 2 SiltSystem compatibility)
  private readonly leftFinTipNode = new THREE.Object3D();
  private readonly rightFinTipNode = new THREE.Object3D();
  public readonly leftFinTipWorld = new THREE.Vector3();
  public readonly rightFinTipWorld = new THREE.Vector3();

  constructor() {
    this.root.name = 'DiverRoot';

    // Shared procedural PBR textures (256x256, generated once at load)
    const tex = getSharedDiverTextures();

    // 1. Opaque dark charcoal wet neoprene (low-sheen matte wetsuit + solid body fill + soft rim)
    const neopreneMat = new THREE.MeshStandardMaterial({
      color: 0x1c2228,
      roughness: 1.0,
      roughnessMap: tex.neopreneRoughness,
      normalMap: tex.neopreneNormal,
      normalScale: new THREE.Vector2(0.24, 0.24),
      metalness: 0.04,
      transparent: false,
      opacity: 1.0,
      depthWrite: true,
      depthTest: true,
      side: THREE.FrontSide,
    });
    applyDiverRimShader(neopreneMat, this.sharedLightUniforms, {
      rimHex: 0x456a7a,
      rimStrength: 0.25,
      rimPower: 2.30,
      bodyFill: 1.05,
      spillWeight: 0.92,
      specWeight: 0.10,
      specPower: 16.0,
      torchRimTint: 0.45,
    });

    // 2. Heavy woven nylon BCD harness & wing
    const webbingMat = new THREE.MeshStandardMaterial({
      color: 0x222930,
      roughness: 1.0,
      roughnessMap: tex.webbingRoughness,
      normalMap: tex.webbingNormal,
      normalScale: new THREE.Vector2(0.55, 0.55),
      metalness: 0.05,
      transparent: false,
      opacity: 1.0,
      depthWrite: true,
      depthTest: true,
      side: THREE.FrontSide,
    });
    applyDiverRimShader(webbingMat, this.sharedLightUniforms, {
      rimHex: 0x4d7382,
      rimStrength: 0.26,
      rimPower: 2.30,
      bodyFill: 1.05,
      spillWeight: 0.92,
      specWeight: 0.09,
      specPower: 18.0,
      torchRimTint: 0.45,
    });

    // 3. Opaque matte black vulcanized rubber (hoses, mask skirt, valve knobs, backplate, console boot)
    const rubberMat = new THREE.MeshStandardMaterial({
      color: 0x181d22,
      roughness: 0.74,
      roughnessMap: tex.neopreneRoughness,
      normalMap: tex.neopreneNormal,
      normalScale: new THREE.Vector2(0.18, 0.18),
      metalness: 0.08,
      transparent: false,
      opacity: 1.0,
      depthWrite: true,
      depthTest: true,
      side: THREE.FrontSide,
    });
    applyDiverRimShader(rubberMat, this.sharedLightUniforms, {
      rimHex: 0x476b7a,
      rimStrength: 0.24,
      rimPower: 2.30,
      bodyFill: 1.02,
      spillWeight: 0.88,
      specWeight: 0.15,
      specPower: 22.0,
      torchRimTint: 0.48,
    });

    // 4. Brushed steel PBR (twin tanks, manifold, bands, valves, first stages, buckles, D-rings)
    const steelMat = new THREE.MeshStandardMaterial({
      color: 0xc2cdd4,
      roughness: 1.0,
      roughnessMap: tex.steelRoughness,
      normalMap: tex.steelNormal,
      normalScale: new THREE.Vector2(0.42, 0.42),
      metalness: 0.88,
      transparent: false,
      opacity: 1.0,
      depthWrite: true,
      depthTest: true,
      side: THREE.FrontSide,
    });
    applyDiverRimShader(steelMat, this.sharedLightUniforms, {
      rimHex: 0x82b0c4,
      rimStrength: 0.44,
      rimPower: 2.10,
      bodyFill: 0.25,
      spillWeight: 0.95,
      specWeight: 0.68,
      specPower: 26.0,
      torchRimTint: 0.65,
    });

    // 5. Opaque heavy vulcanized split jet-fin rubber (independent vertex-shader bend uniforms)
    const makeFinMaterial = (flexUniforms: { uFinBend: { value: number }; uFinTwist: { value: number } }) => {
      const m = new THREE.MeshStandardMaterial({
        color: 0x1c2228,
        roughness: 0.72,
        roughnessMap: tex.neopreneRoughness,
        normalMap: tex.neopreneNormal,
        normalScale: new THREE.Vector2(0.16, 0.16),
        metalness: 0.07,
        transparent: false,
        opacity: 1.0,
        depthWrite: true,
        depthTest: true,
        side: THREE.FrontSide,
      });
      applyDiverRimShader(m, this.sharedLightUniforms, {
        rimHex: 0x487080,
        rimStrength: 0.26,
        rimPower: 2.25,
        bodyFill: 1.28,
        spillWeight: 0.86,
        specWeight: 0.16,
        specPower: 20.0,
        torchRimTint: 0.42,
        finFlexUniforms: flexUniforms,
      });
      return m;
    };
    const leftFinMat = makeFinMaterial(this.leftFinUniforms);
    const rightFinMat = makeFinMaterial(this.rightFinUniforms);

    // 6. Tempered dive mask glass (MeshPhysicalMaterial clearcoat)
    const maskGlassMat = new THREE.MeshPhysicalMaterial({
      color: 0x162a34,
      roughness: 0.07,
      metalness: 0.10,
      clearcoat: 1.0,
      clearcoatRoughness: 0.05,
      reflectivity: 0.92,
      emissive: new THREE.Color(0x1f4554),
      emissiveIntensity: 0.28,
      transparent: false,
      opacity: 1.0,
      depthWrite: true,
      depthTest: true,
    });
    applyDiverRimShader(maskGlassMat, this.sharedLightUniforms, {
      rimHex: 0x7cc0d4,
      rimStrength: 0.50,
      rimPower: 2.30,
      bodyFill: 0.40,
      spillWeight: 1.15,
      specWeight: 0.78,
      specPower: 64.0,
      torchRimTint: 0.72,
    });

    this.torchLensMaterial = new THREE.MeshStandardMaterial({
      color: 0xfff3d8,
      roughness: 0.15,
      metalness: 0.0,
      emissive: new THREE.Color(0xfff0cc),
      emissiveIntensity: 3.4,
    });

    this.backupLensMaterial = new THREE.MeshStandardMaterial({
      color: 0xd8e4f0,
      roughness: 0.2,
      metalness: 0.0,
      emissive: new THREE.Color(0xb8d4f0),
      emissiveIntensity: 0.14,
    });

    this.wristDisplayMaterial = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.32,
      metalness: 0.04,
      emissive: new THREE.Color(0xd2ead6),
      emissiveIntensity: 0.65,
    });

    // =========================================================================
    // 0. SKELETON HIERARCHY (exact same pivot positions & parenting as Animator)
    // =========================================================================
    const B_ROOT = 0;
    const B_TORSO = 1;
    const B_HEAD = 2;
    const B_R_SHOULDER = 3;
    const B_R_ELBOW = 4;
    const B_L_SHOULDER = 5;
    const B_L_ELBOW = 6;
    const B_L_HIP = 7;
    const B_L_KNEE = 8;
    const B_L_ANKLE = 9;
    const B_R_HIP = 10;
    const B_R_KNEE = 11;
    const B_R_ANKLE = 12;

    this.rootBone.name = 'RootBone';
    this.root.add(this.rootBone);

    this.torsoPivot.name = 'TorsoPivot';
    this.root.add(this.torsoPivot);

    this.headPivot.name = 'HeadPivot';
    this.headPivot.position.set(0, 0.045, -0.45);
    this.torsoPivot.add(this.headPivot);

    this.rightShoulder.name = 'RightShoulder';
    this.rightShoulder.position.set(0.22, -0.02, -0.29);
    this.torsoPivot.add(this.rightShoulder);

    this.rightElbow.name = 'RightElbow';
    this.rightElbow.position.set(0, 0, -0.28);
    this.rightShoulder.add(this.rightElbow);

    this.leftShoulder.name = 'LeftShoulder';
    this.leftShoulder.position.set(-0.22, -0.02, -0.29);
    this.torsoPivot.add(this.leftShoulder);

    this.leftElbow.name = 'LeftElbow';
    this.leftElbow.position.set(0, 0, -0.28);
    this.leftShoulder.add(this.leftElbow);

    this.leftHip.name = 'LeftHip';
    this.leftHip.position.set(-0.115, -0.02, 0.29);
    this.root.add(this.leftHip);

    this.leftKnee.name = 'LeftKnee';
    this.leftKnee.position.set(0, 0, 0.41);
    this.leftHip.add(this.leftKnee);

    this.leftAnkle.name = 'LeftAnkle';
    this.leftAnkle.position.set(0, -0.01, 0.41);
    this.leftKnee.add(this.leftAnkle);

    this.rightHip.name = 'RightHip';
    this.rightHip.position.set(0.115, -0.02, 0.29);
    this.root.add(this.rightHip);

    this.rightKnee.name = 'RightKnee';
    this.rightKnee.position.set(0, 0, 0.41);
    this.rightHip.add(this.rightKnee);

    this.rightAnkle.name = 'RightAnkle';
    this.rightAnkle.position.set(0, -0.01, 0.41);
    this.rightKnee.add(this.rightAnkle);

    const bones: THREE.Bone[] = [
      this.rootBone,
      this.torsoPivot,
      this.headPivot,
      this.rightShoulder,
      this.rightElbow,
      this.leftShoulder,
      this.leftElbow,
      this.leftHip,
      this.leftKnee,
      this.leftAnkle,
      this.rightHip,
      this.rightKnee,
      this.rightAnkle,
    ];

    // =========================================================================
    // 1. UNIFIED SKINNED ANATOMICAL WETSUIT (1 draw call, zero joint ring seams!)
    //    Torso + Neck + Hood + Continuous Arms/Gloves + Continuous Legs/Booties
    // =========================================================================
    const wetsuitParts: THREE.BufferGeometry[] = [];

    // 1a. Sculpted torso & pelvis (blends smoothly from upper torso -> waist -> pelvis)
    const torsoRings: LoftRing[] = [
      // Neck collar tucked into hood base
      { z: -0.468, rx: 0.068, ry: 0.064, cy: 0.038 },
      { z: -0.420, rx: 0.074, ry: 0.070, cy: 0.028 },
      { z: -0.362, rx: 0.118, ry: 0.084, cy: 0.012 },
      // Broad muscular shoulders & trapezius yoke
      { z: -0.300, rx: 0.208, ry: 0.104, cy: 0.002, topScale: 1.04, botScale: 0.96 },
      { z: -0.220, rx: 0.214, ry: 0.115, cy: -0.004, topScale: 0.97, botScale: 1.07 },
      // Ribcage / lats tapering cleanly toward waist
      { z: -0.110, rx: 0.186, ry: 0.108, cy: -0.008, topScale: 0.95, botScale: 1.05 },
      { z: -0.010, rx: 0.158, ry: 0.098, cy: -0.008, topScale: 0.95, botScale: 1.02 },
      // Anatomical waist taper
      { z: 0.075, rx: 0.148, ry: 0.094, cy: -0.008, topScale: 0.96, botScale: 0.98 },
      // Iliac crest & sculpted dorsal glute fullness bridging cleanly to upper thighs
      { z: 0.165, rx: 0.174, ry: 0.104, cy: -0.006, topScale: 1.06, botScale: 0.96 },
      { z: 0.245, rx: 0.184, ry: 0.107, cy: -0.009, topScale: 1.09, botScale: 0.95 },
      { z: 0.295, rx: 0.174, ry: 0.100, cy: -0.014, topScale: 1.06, botScale: 0.94 },
      { z: 0.340, rx: 0.128, ry: 0.078, cy: -0.018 },
      { z: 0.370, rx: 0.058, ry: 0.042, cy: -0.022 },
      { z: 0.384, rx: 0.001, ry: 0.001, cy: -0.022 },
    ];
    wetsuitParts.push(
      bakeSkinnedPart(
        buildLoftedTube(torsoRings, 20, 1.5, 1.6),
        (_x, _y, z) => {
          if (z < -0.39) {
            const wHead = smoothstep(-0.39, -0.465, z);
            return [B_TORSO, B_HEAD, 0, 0, 1 - wHead, wHead, 0, 0];
          }
          const wPelvis = smoothstep(0.04, 0.21, z);
          return [B_TORSO, B_ROOT, 0, 0, 1 - wPelvis, wPelvis, 0, 0];
        }
      )
    );

    // Smooth deltoid shoulder caps bridging torso to both arms seamlessly
    for (const side of [-1, 1] as const) {
      const shoulderBone = side < 0 ? B_L_SHOULDER : B_R_SHOULDER;
      wetsuitParts.push(
        bakeSkinnedPart(
          new THREE.SphereGeometry(0.084, 16, 12),
          (x, _y, _z) => {
            const wArm = smoothstep(0.145, 0.245, Math.abs(x));
            return [B_TORSO, shoulderBone, 0, 0, 1 - wArm, wArm, 0, 0];
          },
          [side * 0.204, -0.014, -0.286],
          undefined,
          [1.04, 0.93, 1.12],
          [0.6, 0.6]
        )
      );
    }

    // 1b. Sculpted anatomical neoprene hood (root bind offset = headPivot (0, 0.045, -0.45))
    const hoodRings: LoftRing[] = [
      { z: 0.032, rx: 0.076, ry: 0.070, cy: -0.022 },
      { z: -0.018, rx: 0.088, ry: 0.085, cy: 0.002 },
      { z: -0.068, rx: 0.106, ry: 0.110, cy: 0.018, topScale: 1.06, botScale: 0.94 },
      { z: -0.122, rx: 0.104, ry: 0.114, cy: 0.012, topScale: 1.04, botScale: 0.98 },
      { z: -0.172, rx: 0.088, ry: 0.100, cy: -0.002, topScale: 0.96, botScale: 1.02 },
      { z: -0.205, rx: 0.056, ry: 0.068, cy: -0.012 },
      { z: -0.218, rx: 0.001, ry: 0.001, cy: -0.012 },
    ];
    wetsuitParts.push(
      bakeSkinnedPart(
        buildLoftedTube(hoodRings, 18, 1.0, 1.0),
        (_x, _y, z) => {
          // z in root space: neck transition -0.41..-0.47
          const wHead = smoothstep(-0.405, -0.470, z);
          return [B_TORSO, B_HEAD, 0, 0, 1 - wHead, wHead, 0, 0];
        },
        [0, 0.045, -0.45]
      ),
      bakeSkinnedPart(
        new THREE.SphereGeometry(0.062, 14, 10),
        () => [B_HEAD, 0, 0, 0, 1, 0, 0, 0],
        [0, 0.045 - 0.055, -0.45 - 0.165],
        undefined,
        [1.05, 0.85, 0.95]
      )
    );

    // 1c. Continuous Skinned Right Arm (shoulder -> bicep -> smooth elbow -> tapered forearm -> glove)
    // Built in rightShoulder-local Z (0 at shoulder, -0.28 at elbow, -0.64 at fingertips),
    // then baked to root bind position (0.22, -0.02, -0.29).
    const rightArmRings: LoftRing[] = [
      { z: 0.050, rx: 0.001, ry: 0.001 },
      { z: 0.032, rx: 0.052, ry: 0.050 },
      { z: -0.005, rx: 0.067, ry: 0.064 },
      { z: -0.075, rx: 0.063, ry: 0.065, cy: -0.003 },
      { z: -0.155, rx: 0.056, ry: 0.056 },
      // Smooth continuous elbow transition (centered at z = -0.28)
      { z: -0.220, rx: 0.052, ry: 0.051 },
      { z: -0.255, rx: 0.050, ry: 0.049 },
      { z: -0.285, rx: 0.051, ry: 0.050 },
      { z: -0.315, rx: 0.054, ry: 0.052 },
      // Tapered forearm
      { z: -0.375, rx: 0.050, ry: 0.047 },
      { z: -0.445, rx: 0.043, ry: 0.039 },
      { z: -0.505, rx: 0.039, ry: 0.034 },
      // Soft glove cuff flare
      { z: -0.522, rx: 0.044, ry: 0.038 },
      { z: -0.542, rx: 0.042, ry: 0.035 },
      // Contoured grip palm around torch handle
      { z: -0.585, rx: 0.048, ry: 0.035, cy: -0.006 },
      { z: -0.625, rx: 0.044, ry: 0.031, cy: -0.010 },
      { z: -0.648, rx: 0.028, ry: 0.020, cy: -0.012 },
      { z: -0.656, rx: 0.001, ry: 0.001, cy: -0.012 },
    ];
    const rightArmWeight: SkinWeightFn = (_x, _y, z) => {
      // Convert root z back to shoulder-local z (shoulder is at z = -0.29)
      const zl = z - -0.29;
      if (zl > -0.05) {
        const wSh = smoothstep(0.045, -0.045, zl);
        return [B_TORSO, B_R_SHOULDER, 0, 0, 1 - wSh, wSh, 0, 0];
      }
      const wEl = smoothstep(-0.215, -0.345, zl);
      return [B_R_SHOULDER, B_R_ELBOW, 0, 0, 1 - wEl, wEl, 0, 0];
    };
    wetsuitParts.push(
      bakeSkinnedPart(buildLoftedTube(rightArmRings, 16, 0.85, 1.5), rightArmWeight, [0.22, -0.02, -0.29]),
      // Rounded gloved fingers gripping torch barrel (root bind offset = rightElbow (0.22, -0.02, -0.57))
      bakeSkinnedPart(
        buildRoundedDigit([-0.024, -0.018, -0.330], 0.056, 0.013, 0.010, 0.04, 0.70, 10),
        () => [B_R_ELBOW, 0, 0, 0, 1, 0, 0, 0],
        [0.22, -0.02, -0.57]
      ),
      bakeSkinnedPart(
        buildRoundedDigit([-0.006, -0.020, -0.334], 0.060, 0.0135, 0.0105, 0.01, 0.72, 10),
        () => [B_R_ELBOW, 0, 0, 0, 1, 0, 0, 0],
        [0.22, -0.02, -0.57]
      ),
      bakeSkinnedPart(
        buildRoundedDigit([0.012, -0.020, -0.332], 0.058, 0.013, 0.010, -0.02, 0.72, 10),
        () => [B_R_ELBOW, 0, 0, 0, 1, 0, 0, 0],
        [0.22, -0.02, -0.57]
      ),
      bakeSkinnedPart(
        buildRoundedDigit([0.028, -0.018, -0.324], 0.049, 0.0115, 0.009, -0.05, 0.70, 10),
        () => [B_R_ELBOW, 0, 0, 0, 1, 0, 0, 0],
        [0.22, -0.02, -0.57]
      ),
      bakeSkinnedPart(
        buildRoundedDigit([-0.040, 0.004, -0.292], 0.060, 0.015, 0.0115, 0.36, 0.24, 10),
        () => [B_R_ELBOW, 0, 0, 0, 1, 0, 0, 0],
        [0.22, -0.02, -0.57]
      )
    );

    // 1d. Continuous Skinned Left Arm + Hero Close-Up Wrist-Zoom Glove & Rounded Fingers
    //     (22 radial segments along arm/palm + 14-seg rounded dome fingertips for crisp ?wrist=1!)
    const leftArmRings: LoftRing[] = [
      { z: 0.050, rx: 0.001, ry: 0.001 },
      { z: 0.032, rx: 0.052, ry: 0.050 },
      { z: -0.005, rx: 0.067, ry: 0.064 },
      { z: -0.075, rx: 0.063, ry: 0.065, cy: -0.003 },
      { z: -0.155, rx: 0.056, ry: 0.056 },
      // Smooth dense elbow bend transition (centered at z = -0.28)
      { z: -0.215, rx: 0.053, ry: 0.052, cy: -0.002 },
      { z: -0.248, rx: 0.052, ry: 0.050, cy: -0.002 },
      { z: -0.280, rx: 0.053, ry: 0.051, cy: -0.002 },
      { z: -0.312, rx: 0.056, ry: 0.053, cy: -0.002 },
      // Tapered anatomical forearm beneath wrist console (console center = z -0.455)
      { z: -0.355, rx: 0.054, ry: 0.050, cy: -0.002 },
      { z: -0.415, rx: 0.049, ry: 0.044, cy: -0.002 },
      { z: -0.465, rx: 0.045, ry: 0.040, cy: -0.002 },
      { z: -0.500, rx: 0.042, ry: 0.035, cy: -0.002 },
      // Soft beveled neoprene glove cuff transition (no hard step)
      { z: -0.512, rx: 0.046, ry: 0.038, cy: -0.002 },
      { z: -0.530, rx: 0.046, ry: 0.037, cy: -0.002 },
      { z: -0.546, rx: 0.044, ry: 0.032, cy: -0.002 },
      // Smooth anatomical gloved metacarpal palm flowing seamlessly into finger knuckles
      { z: -0.572, rx: 0.049, ry: 0.025, cx: 0.004, cy: -0.002, topScale: 1.04, botScale: 0.96 },
      { z: -0.600, rx: 0.051, ry: 0.021, cx: 0.002, cy: -0.003, topScale: 1.02, botScale: 0.96 },
      { z: -0.620, rx: 0.047, ry: 0.017, cx: 0.000, cy: -0.003, topScale: 1.00, botScale: 0.98 },
      { z: -0.634, rx: 0.039, ry: 0.013, cx: 0.000, cy: -0.004 },
      { z: -0.642, rx: 0.001, ry: 0.001, cx: 0.000, cy: -0.005 },
    ];
    const leftArmWeight: SkinWeightFn = (_x, _y, z) => {
      const zl = z - -0.29;
      if (zl > -0.05) {
        const wSh = smoothstep(0.045, -0.045, zl);
        return [B_TORSO, B_L_SHOULDER, 0, 0, 1 - wSh, wSh, 0, 0];
      }
      const wEl = smoothstep(-0.210, -0.350, zl);
      return [B_L_SHOULDER, B_L_ELBOW, 0, 0, 1 - wEl, wEl, 0, 0];
    };
    const leftHandBind: [number, number, number] = [-0.22, -0.02, -0.57];
    const leftElbowOnly: SkinWeightFn = () => [B_L_ELBOW, 0, 0, 0, 1, 0, 0, 0];
    wetsuitParts.push(
      bakeSkinnedPart(buildLoftedTube(leftArmRings, 22, 0.9, 1.8), leftArmWeight, [-0.22, -0.02, -0.29]),
      // Smooth sculpted thenar thumb-web pad blending palm seamlessly into opposed thumb (+X)
      bakeSkinnedPart(
        new THREE.SphereGeometry(0.024, 14, 12),
        leftElbowOnly,
        [-0.22 + 0.036, -0.02 - 0.006, -0.57 - 0.290],
        undefined,
        [1.06, 0.82, 1.35]
      ),
      // Opposed left thumb (+X inner side) with smooth hemispherical rounded tip
      bakeSkinnedPart(
        buildRoundedDigit([0.042, -0.005, -0.292], 0.070, 0.0160, 0.0124, 0.40, 0.16, 14),
        leftElbowOnly,
        leftHandBind
      ),
      // Index finger (+X side, next to thumb)
      bakeSkinnedPart(
        buildRoundedDigit([0.031, -0.003, -0.334], 0.082, 0.0138, 0.0108, 0.042, 0.14, 14),
        leftElbowOnly,
        leftHandBind
      ),
      // Middle finger (longest)
      bakeSkinnedPart(
        buildRoundedDigit([0.010, -0.002, -0.338], 0.090, 0.0142, 0.0112, 0.006, 0.16, 14),
        leftElbowOnly,
        leftHandBind
      ),
      // Ring finger
      bakeSkinnedPart(
        buildRoundedDigit([-0.011, -0.003, -0.336], 0.084, 0.0136, 0.0106, -0.020, 0.18, 14),
        leftElbowOnly,
        leftHandBind
      ),
      // Pinky finger (-X outer side)
      bakeSkinnedPart(
        buildRoundedDigit([-0.031, -0.004, -0.330], 0.068, 0.0120, 0.0094, -0.062, 0.20, 14),
        leftElbowOnly,
        leftHandBind
      )
    );

    // 1e. Continuous Skinned Anatomical Legs (hip -> thigh -> blended knee -> calf bulge -> blended ankle -> bootie)
    //     ONE unbroken loft per leg (18 radial segments): ZERO knee/ankle/hip ring seams!
    for (const side of [-1, 1] as const) {
      const hipBone = side < 0 ? B_L_HIP : B_R_HIP;
      const kneeBone = side < 0 ? B_L_KNEE : B_R_KNEE;
      const ankleBone = side < 0 ? B_L_ANKLE : B_R_ANKLE;

      // Coordinates in hip-local space (hip = 0, knee = 0.41, ankle = 0.82, y = -0.01)
      const legRings: LoftRing[] = [
        // Upper hip / glute transition nestled seamlessly inside pelvis
        { z: -0.072, rx: 0.001, ry: 0.001, cx: -side * 0.032, cy: 0.004 },
        { z: -0.048, rx: 0.066, ry: 0.068, cx: -side * 0.024, cy: 0.006 },
        { z: -0.010, rx: 0.086, ry: 0.085, cx: -side * 0.010, cy: 0.008, topScale: 1.08, botScale: 0.96 },
        // Muscular upper thigh (quads & hamstrings)
        { z: 0.045, rx: 0.090, ry: 0.089, cx: 0.0, cy: 0.006, topScale: 1.07, botScale: 0.98 },
        { z: 0.135, rx: 0.083, ry: 0.082, cx: -side * 0.002, cy: 0.003, topScale: 1.04, botScale: 1.02 },
        { z: 0.235, rx: 0.073, ry: 0.072, cx: -side * 0.004, cy: 0.001 },
        // Smooth anatomical taper into rounded knee joint (pivot at z = 0.41)
        { z: 0.325, rx: 0.064, ry: 0.063, cx: -side * 0.004, cy: 0.000 },
        { z: 0.368, rx: 0.060, ry: 0.060, cx: -side * 0.003, cy: -0.001, topScale: 0.98, botScale: 1.05 },
        { z: 0.405, rx: 0.058, ry: 0.059, cx: -side * 0.002, cy: -0.002, topScale: 0.96, botScale: 1.07 },
        { z: 0.440, rx: 0.058, ry: 0.059, cx: -side * 0.001, cy: -0.001, topScale: 0.98, botScale: 1.04 },
        { z: 0.480, rx: 0.062, ry: 0.064, cx: 0.0, cy: 0.004, topScale: 1.07, botScale: 0.96 },
        // Sculpted gastrocnemius calf muscle bulge (pronounced dorsal +Y contour, straighter ventral shin)
        { z: 0.535, rx: 0.066, ry: 0.072, cx: 0.0, cy: 0.011, topScale: 1.15, botScale: 0.88 },
        { z: 0.595, rx: 0.062, ry: 0.067, cx: 0.0, cy: 0.009, topScale: 1.13, botScale: 0.90 },
        // Graceful soleus & Achilles tendon taper toward slender ankle
        { z: 0.660, rx: 0.051, ry: 0.054, cx: 0.0, cy: 0.003, topScale: 1.04, botScale: 0.96 },
        { z: 0.720, rx: 0.043, ry: 0.046, cx: 0.0, cy: -0.002 },
        // Smooth rounded ankle transition (pivot at z = 0.82, y = -0.01)
        { z: 0.768, rx: 0.040, ry: 0.043, cx: 0.0, cy: -0.006 },
        { z: 0.805, rx: 0.042, ry: 0.044, cx: 0.0, cy: -0.009 },
        { z: 0.840, rx: 0.046, ry: 0.046, cx: 0.0, cy: -0.011 },
        // Neoprene dive bootie seating smoothly inside the fin's foot pocket
        { z: 0.890, rx: 0.048, ry: 0.042, cx: 0.0, cy: -0.012 },
        { z: 0.935, rx: 0.039, ry: 0.030, cx: 0.0, cy: -0.012 },
        { z: 0.955, rx: 0.001, ry: 0.001, cx: 0.0, cy: -0.012 },
      ];

      const legWeight: SkinWeightFn = (_x, _y, z) => {
        // Convert root z back to hip-local z (hip is at z = 0.29)
        const zl = z - 0.29;
        if (zl < 0.07) {
          const wHip = smoothstep(-0.055, 0.065, zl);
          return [B_ROOT, hipBone, 0, 0, 1 - wHip, wHip, 0, 0];
        }
        if (zl < 0.50) {
          const wKnee = smoothstep(0.335, 0.485, zl);
          return [hipBone, kneeBone, 0, 0, 1 - wKnee, wKnee, 0, 0];
        }
        const wAnkle = smoothstep(0.755, 0.865, zl);
        return [kneeBone, ankleBone, 0, 0, 1 - wAnkle, wAnkle, 0, 0];
      };

      wetsuitParts.push(
        bakeSkinnedPart(buildLoftedTube(legRings, 18, 0.9, 2.2), legWeight, [side * 0.115, -0.02, 0.29])
      );
    }

    const wetsuitGeo = mergeParts(wetsuitParts);
    const wetsuitSkinnedMesh = new THREE.SkinnedMesh(wetsuitGeo, neopreneMat);
    wetsuitSkinnedMesh.name = 'DiverWetsuitSkinned';
    wetsuitSkinnedMesh.castShadow = true;
    wetsuitSkinnedMesh.receiveShadow = true;
    wetsuitSkinnedMesh.frustumCulled = false;
    this.root.add(wetsuitSkinnedMesh);

    this.root.updateMatrixWorld(true);
    const skeleton = new THREE.Skeleton(bones);
    wetsuitSkinnedMesh.bind(skeleton);

    // =========================================================================
    // 2. BCD WING + HARNESS, TWIN ROUNDED STEEL TANKS & REGULATOR HOSES
    // =========================================================================
    this.bcdSwellGroup.name = 'BcdSwellGroup';
    this.torsoPivot.add(this.bcdSwellGroup);

    const bcdParts: THREE.BufferGeometry[] = [];
    for (const side of [-1, 1] as const) {
      const wingRings: LoftRing[] = [
        { z: -0.255, rx: 0.002, ry: 0.002, cx: side * 0.125, cy: 0.132 },
        { z: -0.210, rx: 0.046, ry: 0.032, cx: side * 0.140, cy: 0.130 },
        { z: -0.100, rx: 0.066, ry: 0.044, cx: side * 0.158, cy: 0.124 },
        { z: 0.050, rx: 0.070, ry: 0.046, cx: side * 0.162, cy: 0.120 },
        { z: 0.195, rx: 0.062, ry: 0.040, cx: side * 0.145, cy: 0.118 },
        { z: 0.275, rx: 0.034, ry: 0.024, cx: side * 0.105, cy: 0.114 },
        { z: 0.305, rx: 0.002, ry: 0.002, cx: side * 0.070, cy: 0.112 },
      ];
      bcdParts.push(bakeGeo(buildLoftedTube(wingRings, 14, 0.8, 1.2)));

      bcdParts.push(
        bakeGeo(
          buildWebbingStrap(
            [
              new THREE.Vector3(side * 0.095, 0.108, -0.235),
              new THREE.Vector3(side * 0.132, 0.092, -0.322),
              new THREE.Vector3(side * 0.148, 0.005, -0.352),
              new THREE.Vector3(side * 0.142, -0.098, -0.270),
              new THREE.Vector3(side * 0.122, -0.108, -0.130),
              new THREE.Vector3(side * 0.102, -0.100, 0.010),
              new THREE.Vector3(side * 0.088, -0.096, 0.102),
            ],
            0.046,
            0.011,
            20,
            new THREE.Vector3(0, 1, 0)
          )
        )
      );

      bcdParts.push(
        bakeGeo(
          buildBeveledBlock(0.052, 0.088, 0.122, 0.012, 0.006),
          [side * 0.172, -0.016, 0.105],
          [0, 0, side * 0.14],
          undefined,
          [2.0, 2.0]
        )
      );
    }

    // Rear lower wing bridge connecting left & right bladders smoothly
    bcdParts.push(
      bakeGeo(
        buildBeveledBlock(0.24, 0.036, 0.11, 0.025, 0.010),
        [0, 0.114, 0.245],
        undefined,
        undefined,
        [1.5, 1.5]
      )
    );

    // Waist webbing belt wrapping around anatomical waist
    const waistPts: THREE.Vector3[] = [];
    const waistSegs = 22;
    for (let i = 0; i <= waistSegs; i++) {
      const ang = (i / waistSegs) * Math.PI * 2;
      waistPts.push(
        new THREE.Vector3(
          Math.cos(ang) * 0.160,
          -0.008 + Math.sin(ang) * 0.103,
          0.102
        )
      );
    }
    bcdParts.push(
      bakeGeo(buildWebbingStrap(waistPts, 0.052, 0.012, 24, new THREE.Vector3(0, 0, 1)))
    );

    // Chest sternum webbing strap
    bcdParts.push(
      bakeGeo(
        buildWebbingStrap(
          [
            new THREE.Vector3(-0.140, -0.112, -0.205),
            new THREE.Vector3(-0.070, -0.128, -0.208),
            new THREE.Vector3(0.0, -0.132, -0.209),
            new THREE.Vector3(0.070, -0.128, -0.208),
            new THREE.Vector3(0.140, -0.112, -0.205),
          ],
          0.028,
          0.009,
          10,
          new THREE.Vector3(0, -1, 0)
        )
      )
    );

    // Technical cave-diving crotch strap
    bcdParts.push(
      bakeGeo(
        buildWebbingStrap(
          [
            new THREE.Vector3(0, 0.106, 0.240),
            new THREE.Vector3(0, 0.090, 0.325),
            new THREE.Vector3(0, 0.012, 0.388),
            new THREE.Vector3(0, -0.074, 0.362),
            new THREE.Vector3(0, -0.112, 0.250),
            new THREE.Vector3(0, -0.114, 0.112),
          ],
          0.044,
          0.010,
          18,
          new THREE.Vector3(1, 0, 0)
        )
      )
    );

    const bcdMesh = new THREE.Mesh(mergeParts(bcdParts), webbingMat);
    bcdMesh.castShadow = true;
    bcdMesh.receiveShadow = true;
    this.bcdSwellGroup.add(bcdMesh);

    // Twin lathed brushed-steel scuba tanks + bands + manifold + valve bodies + first stages + hardware
    const tankLathe = buildSteelTankLathe();
    const steelParts: THREE.BufferGeometry[] = [
      bakeGeo(tankLathe.clone(), [-0.102, 0.216, 0.005], [Math.PI / 2, 0, 0], undefined, [1.2, 1.4]),
      bakeGeo(tankLathe, [0.102, 0.216, 0.005], [Math.PI / 2, 0, 0], undefined, [1.2, 1.4]),
    ];

    for (const bandZ of [-0.115, 0.125]) {
      steelParts.push(
        bakeGeo(new THREE.TorusGeometry(0.0875, 0.0065, 8, 22), [-0.102, 0.216, bandZ], undefined, [1, 1, 1.8]),
        bakeGeo(new THREE.TorusGeometry(0.0875, 0.0065, 8, 22), [0.102, 0.216, bandZ], undefined, [1, 1, 1.8]),
        bakeGeo(buildBeveledBlock(0.056, 0.018, 0.030, 0.004, 0.003), [0, 0.216, bandZ])
      );
    }

    steelParts.push(
      bakeGeo(new THREE.CylinderGeometry(0.019, 0.023, 0.068, 12), [-0.102, 0.216, -0.305], [Math.PI / 2, 0, 0]),
      bakeGeo(new THREE.CylinderGeometry(0.019, 0.023, 0.068, 12), [0.102, 0.216, -0.305], [Math.PI / 2, 0, 0]),
      bakeGeo(new THREE.CylinderGeometry(0.022, 0.022, 0.044, 12), [-0.102, 0.216, -0.326], [0, 0, Math.PI / 2]),
      bakeGeo(new THREE.CylinderGeometry(0.022, 0.022, 0.044, 12), [0.102, 0.216, -0.326], [0, 0, Math.PI / 2]),
      bakeGeo(new THREE.CylinderGeometry(0.010, 0.010, 0.046, 10), [-0.132, 0.216, -0.326], [0, 0, Math.PI / 2]),
      bakeGeo(new THREE.CylinderGeometry(0.010, 0.010, 0.046, 10), [0.132, 0.216, -0.326], [0, 0, Math.PI / 2]),
      bakeGeo(new THREE.CylinderGeometry(0.0125, 0.0125, 0.210, 12), [0, 0.216, -0.326], [0, 0, Math.PI / 2]),
      bakeGeo(new THREE.CylinderGeometry(0.018, 0.018, 0.046, 12), [0, 0.216, -0.326], [0, 0, Math.PI / 2]),
      bakeGeo(new THREE.CylinderGeometry(0.012, 0.015, 0.042, 10), [0, 0.242, -0.326]),
      bakeGeo(new THREE.CylinderGeometry(0.024, 0.024, 0.068, 12), [0.072, 0.224, -0.354], [Math.PI / 2, 0, -0.25]),
      bakeGeo(new THREE.CylinderGeometry(0.018, 0.018, 0.036, 10), [0.088, 0.216, -0.340], [0, 0, Math.PI / 2]),
      bakeGeo(new THREE.CylinderGeometry(0.023, 0.023, 0.064, 12), [-0.072, 0.224, -0.354], [Math.PI / 2, 0, 0.25]),
      bakeGeo(new THREE.CylinderGeometry(0.017, 0.017, 0.036, 10), [-0.088, 0.216, -0.340], [0, 0, Math.PI / 2]),
      bakeGeo(buildBeveledBlock(0.066, 0.016, 0.056, 0.008, 0.004), [0, -0.118, 0.104]),
      bakeGeo(new THREE.TorusGeometry(0.020, 0.0042, 8, 14), [-0.136, -0.124, -0.232], [Math.PI / 2, 0, 0]),
      bakeGeo(new THREE.TorusGeometry(0.020, 0.0042, 8, 14), [0.136, -0.124, -0.232], [Math.PI / 2, 0, 0]),
      bakeGeo(new THREE.TorusGeometry(0.018, 0.0040, 8, 14), [-0.165, -0.055, 0.095], [0, Math.PI / 2, 0]),
      bakeGeo(new THREE.TorusGeometry(0.018, 0.0040, 8, 14), [0.165, -0.055, 0.095], [0, Math.PI / 2, 0]),
      bakeGeo(buildBeveledBlock(0.040, 0.014, 0.034, 0.005, 0.003), [0, -0.136, -0.209])
    );

    const twinTankMesh = new THREE.Mesh(mergeParts(steelParts), steelMat);
    twinTankMesh.castShadow = true;
    twinTankMesh.receiveShadow = true;
    this.torsoPivot.add(twinTankMesh);

    // Torso vulcanized rubber hardware: backplate, valve knobs, PSI bar housing, hoses
    const torsoRubberParts: THREE.BufferGeometry[] = [
      bakeGeo(buildBeveledBlock(0.245, 0.024, 0.435, 0.026, 0.008), [0, 0.114, 0.005]),
      bakeGeo(new THREE.CylinderGeometry(0.025, 0.025, 0.028, 14), [-0.156, 0.216, -0.326], [0, 0, Math.PI / 2]),
      bakeGeo(new THREE.CylinderGeometry(0.025, 0.025, 0.028, 14), [0.156, 0.216, -0.326], [0, 0, Math.PI / 2]),
      bakeGeo(new THREE.CylinderGeometry(0.023, 0.023, 0.026, 14), [0, 0.268, -0.326]),
      bakeGeo(buildBeveledBlock(0.072, 0.030, 0.340, 0.010, 0.005), [0, 0.320, 0.04], [0.34, 0, 0]),
      // Primary regulator hose
      bakeGeo(
        new THREE.TubeGeometry(
          new THREE.CatmullRomCurve3([
            new THREE.Vector3(0.082, 0.228, -0.362),
            new THREE.Vector3(0.188, 0.175, -0.368),
            new THREE.Vector3(0.225, 0.055, -0.435),
            new THREE.Vector3(0.158, -0.024, -0.555),
            new THREE.Vector3(0.040, -0.014, -0.652),
          ]),
          20,
          0.0105,
          8,
          false
        )
      ),
      // Spare / octopus hose looped on chest
      bakeGeo(
        new THREE.TubeGeometry(
          new THREE.CatmullRomCurve3([
            new THREE.Vector3(-0.082, 0.228, -0.362),
            new THREE.Vector3(-0.185, 0.165, -0.355),
            new THREE.Vector3(-0.215, 0.015, -0.320),
            new THREE.Vector3(-0.165, -0.118, -0.240),
            new THREE.Vector3(-0.050, -0.150, -0.145),
            new THREE.Vector3(0.068, -0.140, -0.195),
            new THREE.Vector3(0.082, -0.132, -0.260),
          ]),
          22,
          0.0098,
          8,
          false
        )
      ),
      bakeGeo(new THREE.CylinderGeometry(0.028, 0.028, 0.028, 12), [0.082, -0.135, -0.275]),
      // Corrugated BCD inflator hose
      bakeGeo(
        buildCorrugatedHose(
          [
            new THREE.Vector3(-0.125, 0.148, -0.225),
            new THREE.Vector3(-0.164, 0.118, -0.335),
            new THREE.Vector3(-0.172, 0.010, -0.372),
            new THREE.Vector3(-0.156, -0.105, -0.310),
            new THREE.Vector3(-0.142, -0.134, -0.205),
          ],
          28,
          0.0175,
          8,
          0.16,
          14
        )
      ),
      bakeGeo(new THREE.CylinderGeometry(0.014, 0.016, 0.056, 10), [-0.140, -0.136, -0.172], [Math.PI / 2, 0, 0]),
      // LP quick-disconnect feed hose
      bakeGeo(
        new THREE.TubeGeometry(
          new THREE.CatmullRomCurve3([
            new THREE.Vector3(-0.072, 0.224, -0.370),
            new THREE.Vector3(-0.145, 0.190, -0.365),
            new THREE.Vector3(-0.170, 0.115, -0.345),
            new THREE.Vector3(-0.152, -0.095, -0.305),
            new THREE.Vector3(-0.142, -0.132, -0.195),
          ]),
          16,
          0.0068,
          6,
          false
        )
      ),
    ];

    const torsoRubberMesh = new THREE.Mesh(mergeParts(torsoRubberParts), rubberMat);
    torsoRubberMesh.castShadow = true;
    torsoRubberMesh.receiveShadow = true;
    this.torsoPivot.add(torsoRubberMesh);

    // Back-tank PSI LED bar mount & personal rim light mount (exact positions preserved)
    this.psiStripMount.position.set(0, 0.338, 0.046);
    this.psiStripMount.rotation.x = 0.34;
    this.torsoPivot.add(this.psiStripMount);

    this.rimLightMount.position.set(0.06, 0.56, 0.06);
    this.torsoPivot.add(this.rimLightMount);

    // =========================================================================
    // 3. HEAD HARDWARE (Mask Skirt, Curved Tempered Visor, Regulator, Backup Light)
    // =========================================================================
    const maskSkirtRings: LoftRing[] = [
      { z: -0.184, rx: 0.085, ry: 0.050, cy: 0.018 },
      { z: -0.206, rx: 0.082, ry: 0.046, cy: 0.018 },
      { z: -0.224, rx: 0.075, ry: 0.039, cy: 0.018 },
      { z: -0.228, rx: 0.068, ry: 0.034, cy: 0.018 },
    ];
    const headRubberGeo = mergeParts([
      bakeGeo(buildLoftedTube(maskSkirtRings, 16, 0.6, 0.5)),
      bakeGeo(new THREE.SphereGeometry(0.020, 10, 8), [0, -0.004, -0.226], undefined, [0.95, 1.15, 1.25]),
      bakeGeo(new THREE.TorusGeometry(0.107, 0.0095, 6, 18), [0, 0.028, -0.105], [Math.PI / 2 + 0.08, 0, 0]),
      bakeGeo(new THREE.TorusGeometry(0.106, 0.0085, 6, 18), [0, 0.006, -0.105], [Math.PI / 2 - 0.12, 0, 0]),
      bakeGeo(new THREE.CylinderGeometry(0.034, 0.037, 0.042, 14), [0, -0.056, -0.214], [Math.PI / 2, 0, 0]),
      bakeGeo(
        new THREE.TubeGeometry(
          new THREE.CatmullRomCurve3([
            new THREE.Vector3(-0.066, -0.066, -0.194),
            new THREE.Vector3(-0.034, -0.070, -0.216),
            new THREE.Vector3(0.0, -0.070, -0.220),
            new THREE.Vector3(0.034, -0.070, -0.216),
            new THREE.Vector3(0.066, -0.066, -0.194),
          ]),
          14,
          0.0115,
          8,
          false
        )
      ),
      bakeGeo(new THREE.CylinderGeometry(0.0155, 0.014, 0.092, 12), [-0.112, 0.048, -0.130], [Math.PI / 2, 0, 0]),
    ]);
    const headRubberMesh = new THREE.Mesh(headRubberGeo, rubberMat);
    headRubberMesh.castShadow = true;
    this.headPivot.add(headRubberMesh);

    const maskGlassGeo = mergeParts([
      bakeGeo(
        new THREE.SphereGeometry(0.082, 16, 12, 0, Math.PI * 2, 0, Math.PI * 0.42),
        [0, 0.020, -0.196],
        [-Math.PI / 2 - 0.10, 0, 0],
        [0.92, 0.56, 0.46]
      ),
    ]);
    const maskGlassMesh = new THREE.Mesh(maskGlassGeo, maskGlassMat);
    this.headPivot.add(maskGlassMesh);

    const backupLensMesh = new THREE.Mesh(
      new THREE.CylinderGeometry(0.0135, 0.0135, 0.008, 12),
      this.backupLensMaterial
    );
    backupLensMesh.rotation.x = Math.PI / 2;
    backupLensMesh.position.set(-0.112, 0.048, -0.180);
    this.headPivot.add(backupLensMesh);

    this.backupLightMount.position.set(-0.112, 0.048, -0.195);
    this.headPivot.add(this.backupLightMount);

    this.mouthpieceEmitter.position.set(0, -0.075, -0.235);
    this.headPivot.add(this.mouthpieceEmitter);

    // =========================================================================
    // 4. RIGHT HAND DIVE TORCH & GOODMAN HANDLE
    // =========================================================================
    const torchLathePts = [
      new THREE.Vector2(0.001, -0.486),
      new THREE.Vector2(0.046, -0.486),
      new THREE.Vector2(0.049, -0.478),
      new THREE.Vector2(0.048, -0.440),
      new THREE.Vector2(0.036, -0.415),
      new THREE.Vector2(0.031, -0.405),
      new THREE.Vector2(0.031, -0.265),
      new THREE.Vector2(0.028, -0.252),
      new THREE.Vector2(0.001, -0.250),
    ];
    const torchGeo = mergeParts([
      bakeGeo(new THREE.LatheGeometry(torchLathePts, 16), [0, -0.01, 0], [Math.PI / 2, 0, 0]),
      bakeGeo(
        new THREE.TubeGeometry(
          new THREE.CatmullRomCurve3([
            new THREE.Vector3(-0.026, -0.010, -0.375),
            new THREE.Vector3(-0.042, 0.026, -0.355),
            new THREE.Vector3(0.0, 0.038, -0.338),
            new THREE.Vector3(0.042, 0.026, -0.355),
            new THREE.Vector3(0.026, -0.010, -0.375),
          ]),
          14,
          0.0075,
          6,
          false
        )
      ),
    ]);
    const torchBodyMesh = new THREE.Mesh(torchGeo, rubberMat);
    torchBodyMesh.castShadow = true;
    this.rightElbow.add(torchBodyMesh);

    const torchLensMesh = new THREE.Mesh(
      new THREE.CylinderGeometry(0.042, 0.042, 0.01, 16),
      this.torchLensMaterial
    );
    torchLensMesh.rotation.x = Math.PI / 2;
    torchLensMesh.position.set(0, -0.01, -0.484);
    this.rightElbow.add(torchLensMesh);

    this.torchMount.position.set(0, -0.01, -0.498);
    this.rightElbow.add(this.torchMount);

    this.torchSpillAnchor.position.set(0.02, 0.03, -0.54);
    this.rightElbow.add(this.torchSpillAnchor);

    // =========================================================================
    // 5. LEFT WRIST 1973 ANALOG CONSOLE (smooth beveled boot, straps & buckles)
    // =========================================================================
    this.wristConsoleGroup.name = 'WristConsole';
    this.wristConsoleGroup.position.set(0.0, 0.050, -0.175);
    this.leftElbow.add(this.wristConsoleGroup);

    const consoleHousingGeo = mergeParts([
      bakeGeo(buildBeveledBlock(0.138, 0.028, 0.138, 0.015, 0.005, 3, 8), [0, 0, 0], undefined, undefined, [2.0, 2.0]),
      bakeGeo(buildBeveledBlock(0.142, 0.014, 0.012, 0.004, 0.003, 3, 6), [0, 0.011, -0.066]),
      bakeGeo(buildBeveledBlock(0.142, 0.014, 0.012, 0.004, 0.003, 3, 6), [0, 0.011, 0.066]),
      bakeGeo(buildBeveledBlock(0.012, 0.014, 0.142, 0.004, 0.003, 3, 6), [-0.066, 0.011, 0]),
      bakeGeo(buildBeveledBlock(0.012, 0.014, 0.142, 0.004, 0.003, 3, 6), [0.066, 0.011, 0]),
      bakeGeo(new THREE.TorusGeometry(0.050, 0.0105, 12, 24), [0, -0.051, -0.043], undefined, [1.04, 0.90, 0.88]),
      bakeGeo(new THREE.TorusGeometry(0.052, 0.0105, 12, 24), [0, -0.051, 0.043], undefined, [1.06, 0.94, 0.88]),
      bakeGeo(buildBeveledBlock(0.118, 0.020, 0.022, 0.005, 0.003, 3, 6), [0, -0.016, -0.043]),
      bakeGeo(buildBeveledBlock(0.122, 0.020, 0.022, 0.005, 0.003, 3, 6), [0, -0.016, 0.043]),
      bakeGeo(buildBeveledBlock(0.016, 0.036, 0.022, 0.004, 0.003, 2, 6), [0.056, -0.042, -0.043]),
      bakeGeo(buildBeveledBlock(0.016, 0.036, 0.022, 0.004, 0.003, 2, 6), [0.058, -0.042, 0.043]),
    ]);
    const consoleHousingMesh = new THREE.Mesh(consoleHousingGeo, rubberMat);
    consoleHousingMesh.castShadow = true;
    consoleHousingMesh.receiveShadow = true;
    this.wristConsoleGroup.add(consoleHousingMesh);

    const wristBucklesGeo = mergeParts([
      bakeGeo(buildBeveledBlock(0.014, 0.026, 0.024, 0.004, 0.003, 3, 6), [0.062, -0.028, -0.043]),
      bakeGeo(buildBeveledBlock(0.014, 0.026, 0.024, 0.004, 0.003, 3, 6), [0.064, -0.028, 0.043]),
      bakeGeo(buildBeveledBlock(0.014, 0.026, 0.024, 0.004, 0.003, 3, 6), [-0.062, -0.028, -0.043]),
      bakeGeo(buildBeveledBlock(0.014, 0.026, 0.024, 0.004, 0.003, 3, 6), [-0.064, -0.028, 0.043]),
      bakeGeo(new THREE.CylinderGeometry(0.0065, 0.0065, 0.011, 14), [0.071, 0.001, -0.010], [0, 0, Math.PI / 2]),
    ]);
    const wristBucklesMesh = new THREE.Mesh(wristBucklesGeo, steelMat);
    this.wristConsoleGroup.add(wristBucklesMesh);

    // 1:1 planar display face pointing along +Y (top = -Z toward glove, bottom = +Z toward elbow)
    const displayGeo = new THREE.PlaneGeometry(0.122, 0.122);
    displayGeo.rotateX(-Math.PI / 2);
    this.wristDisplayMesh = new THREE.Mesh(displayGeo, this.wristDisplayMaterial);
    this.wristDisplayMesh.position.y = 0.015;
    this.wristConsoleGroup.add(this.wristDisplayMesh);

    this.consoleSpillAnchor.position.set(0, 0.068, -0.04);
    this.wristConsoleGroup.add(this.consoleSpillAnchor);

    // Preserve exact WristZoom camera & look targets (?wrist=1 framing)
    this.wristCameraAnchor.position.set(-0.115, 0.388, 0.182);
    this.wristConsoleGroup.add(this.wristCameraAnchor);
    this.wristLookAnchor.position.set(0.012, -0.024, -0.020);
    this.wristConsoleGroup.add(this.wristLookAnchor);

    // =========================================================================
    // 6. LONG TAPERED FLEXING SPLIT JET-FINS (mounted on left & right ankles)
    // =========================================================================
    const splitFinGeo = buildSplitJetFinGeometry();

    const leftFinMesh = new THREE.Mesh(splitFinGeo, leftFinMat);
    leftFinMesh.name = 'LeftSplitJetFin';
    leftFinMesh.castShadow = true;
    leftFinMesh.receiveShadow = true;
    this.leftAnkle.add(leftFinMesh);

    this.leftFinTipNode.position.set(0, 0, 0.72);
    this.leftAnkle.add(this.leftFinTipNode);

    const rightFinMesh = new THREE.Mesh(splitFinGeo, rightFinMat);
    rightFinMesh.name = 'RightSplitJetFin';
    rightFinMesh.castShadow = true;
    rightFinMesh.receiveShadow = true;
    this.rightAnkle.add(rightFinMesh);

    this.rightFinTipNode.position.set(0, 0, 0.72);
    this.rightAnkle.add(this.rightFinTipNode);
  }

  public updateWorldTrackers(): void {
    this.leftFinTipNode.getWorldPosition(this.leftFinTipWorld);
    this.rightFinTipNode.getWorldPosition(this.rightFinTipWorld);
    this.torchSpillAnchor.getWorldPosition(this.sharedLightUniforms.uTorchSpillPos.value);
    this.consoleSpillAnchor.getWorldPosition(this.sharedLightUniforms.uConsoleSpillPos.value);
    this.rimLightMount.getWorldPosition(this.sharedLightUniforms.uRimLightPos.value);
    this.torchMount.getWorldQuaternion(this.scratchQuat);
    this.sharedLightUniforms.uTorchDir.value.set(0, 0, -1).applyQuaternion(this.scratchQuat).normalize();
  }

  public setLocalSpillStrengths(torchSpill: number, consoleSpill: number): void {
    this.sharedLightUniforms.uTorchSpillStrength.value = torchSpill;
    this.sharedLightUniforms.uConsoleSpillStrength.value = consoleSpill;
  }

  public getTorchSpillStrength(): number {
    return this.sharedLightUniforms.uTorchSpillStrength.value;
  }

  public setFinFlex(
    leftBend: number,
    rightBend: number,
    leftTwist = 0,
    rightTwist = 0
  ): void {
    this.leftFinUniforms.uFinBend.value = leftBend;
    this.rightFinUniforms.uFinBend.value = rightBend;
    this.leftFinUniforms.uFinTwist.value = leftTwist;
    this.rightFinUniforms.uFinTwist.value = rightTwist;
  }

  public getWristCameraTargets(
    outCamPos: THREE.Vector3,
    outLookAt: THREE.Vector3
  ): void {
    this.wristCameraAnchor.getWorldPosition(outCamPos);
    this.wristLookAnchor.getWorldPosition(outLookAt);
  }
}
