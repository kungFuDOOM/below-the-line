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
  uvScale?: [number, number],
  rimBoostFn?: (x: number, y: number, z: number) => number
): THREE.BufferGeometry {
  const baked = bakeGeo(geo, pos, rot, scale, uvScale);
  const posAttr = baked.getAttribute('position') as THREE.BufferAttribute;
  const count = posAttr.count;

  const skinIndices = new Uint16Array(count * 4);
  const skinWeights = new Float32Array(count * 4);
  const rimBoost = new Float32Array(count);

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
    rimBoost[i] = rimBoostFn ? rimBoostFn(x, y, z) : 0;
  }

  baked.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(skinIndices, 4));
  baked.setAttribute('skinWeight', new THREE.Float32BufferAttribute(skinWeights, 4));
  baked.setAttribute('aRimBoost', new THREE.Float32BufferAttribute(rimBoost, 1));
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

/** Uniform scale of the hooded head bone (hood, mask, strap, regulator, backup light). */
const HEAD_SCALE = 1.3;

/** Twin-set cylinder radius (~11cm diameter slim steel cylinder at this rig's body scale). */
const TANK_R = 0.056;
/** Lathe-local end of the straight barrel / start of the shallow bottom dome (toward the hips). */
const TANK_BARREL_END = 0.390;
/** Height of the rounded bottom dome (~0.8R: reads as a rounded steel end, not a flat cap). */
const TANK_DOME_H = 0.046;
/** Lathe-local tip of the threaded valve neck (toward the head, just past the shoulders). */
const TANK_NECK_TOP = -0.352;

/**
 * Builds one complete long, slim steel scuba cylinder via LatheGeometry
 * (lathe -Y -> head/valve -Z above the shoulders; lathe +Y -> bottom over the hips, +Z):
 * threaded neck boss -> short tapered shoulder -> long straight barrel -> shallow domed bottom.
 * ~0.78m long x 0.112m diameter (~7:1) so it reads as a long cylinder even when foreshortened
 * by the chase camera, not a canister.
 */
function buildSteelTankLathe(): THREE.BufferGeometry {
  const R = TANK_R;
  const pts: THREE.Vector2[] = [];

  // Narrow threaded valve neck boss (-0.352..-0.320)
  pts.push(new THREE.Vector2(0.001, TANK_NECK_TOP));
  pts.push(new THREE.Vector2(0.0160, TANK_NECK_TOP));
  pts.push(new THREE.Vector2(0.0170, -0.326));
  pts.push(new THREE.Vector2(0.0190, -0.320));

  // Short tapered steel scuba shoulder (-0.320..-0.250)
  const shoulderSteps = 10;
  for (let i = 1; i <= shoulderSteps; i++) {
    const u = i / shoulderSteps;
    const ang = u * Math.PI * 0.5;
    const r = 0.0190 + (R - 0.0190) * Math.sin(ang);
    const y = -0.320 + 0.070 * (1.0 - Math.cos(ang));
    pts.push(new THREE.Vector2(r, y));
  }

  // Long straight cylindrical barrel (-0.250..+0.390): shoulders down onto the hips
  pts.push(new THREE.Vector2(R, -0.160));
  pts.push(new THREE.Vector2(R, -0.060));
  pts.push(new THREE.Vector2(R, 0.040));
  pts.push(new THREE.Vector2(R, 0.140));
  pts.push(new THREE.Vector2(R, 0.240));
  pts.push(new THREE.Vector2(R, 0.320));
  pts.push(new THREE.Vector2(R, TANK_BARREL_END));

  // Shallow elliptical bottom dome: gives the end a soft top-lit gradient (reads as a rounded
  // steel end, not a flat black disc) while staying low so it doesn't dominate the silhouette
  const domeSteps = 7;
  for (let i = 1; i <= domeSteps; i++) {
    const ang = (i / domeSteps) * Math.PI * 0.5;
    const r = i === domeSteps ? 0.001 : R * Math.cos(ang);
    pts.push(new THREE.Vector2(r, TANK_BARREL_END + TANK_DOME_H * Math.sin(ang)));
  }

  const lathe = new THREE.LatheGeometry(pts, 32);
  lathe.computeVertexNormals();
  return lathe;
}

/**
 * Builds a flat-profile beveled stainless tank band encircling a cylinder (R = TANK_R).
 */
function buildTankBandLathe(): THREE.BufferGeometry {
  const rIn = TANK_R - 0.0010;
  const rOut = TANK_R + 0.0062;
  const halfW = 0.017;
  const bev = 0.0028;
  const pts: THREE.Vector2[] = [
    new THREE.Vector2(rIn, -halfW),
    new THREE.Vector2(rOut - bev * 0.7, -halfW),
    new THREE.Vector2(rOut, -halfW + bev),
    new THREE.Vector2(rOut, halfW - bev),
    new THREE.Vector2(rOut - bev * 0.7, halfW),
    new THREE.Vector2(rIn, halfW),
  ];
  const lathe = new THREE.LatheGeometry(pts, 32);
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
  /** Virtual source for torch-beam backscatter (lit water/particles ahead of & above the diver) */
  uBeamScatterPos: { value: THREE.Vector3 };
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
  /** Soft warm torch-beam backscatter fill on the diver only (scaled by torch-mode spill strength) */
  bounceWeight?: number;
  /** 0..1: weight Fresnel rim toward upward-facing silhouettes (suppresses lower arcs) */
  rimUpBias?: number;
  /**
   * Object-space long axis for cylinders (twin tanks). Enables lengthwise anisotropic barrel
   * highlight streaks and forces the rounded ends rough so they never pick up point glints.
   */
  barrelAxis?: THREE.Vector3;
  streakWeight?: number;
  streakPower?: number;
  endRoughness?: number;
  /** Soft mid-tone fill on the cylinder ends so they shade like the barrel, not black discs */
  endFill?: number;
  hasRimBoost?: boolean;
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
  const hasBoost = Boolean(opts.hasRimBoost);
  const hasAxis = Boolean(opts.barrelAxis);
  const matTag = mat instanceof THREE.MeshPhysicalMaterial ? 'phys' : 'std';
  mat.customProgramCacheKey = () =>
    `btl-diver-rim-v6-${matTag}-${hasFlex ? 'flex' : 'rigid'}${hasBoost ? '-boost' : ''}${hasAxis ? '-axis' : ''}`;

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uBounceWeight = { value: opts.bounceWeight ?? 0 };
    shader.uniforms.uRimUpBias = { value: opts.rimUpBias ?? 0 };
    shader.uniforms.uBeamScatterPos = shared.uBeamScatterPos;
    if (opts.barrelAxis) {
      shader.uniforms.uBtlAxisObj = { value: opts.barrelAxis.clone().normalize() };
      shader.uniforms.uStreakWeight = { value: opts.streakWeight ?? 0.2 };
      shader.uniforms.uStreakPower = { value: opts.streakPower ?? 28.0 };
      shader.uniforms.uEndRoughness = { value: opts.endRoughness ?? 0.95 };
      shader.uniforms.uEndFill = { value: opts.endFill ?? 0 };
    }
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
${hasBoost ? 'attribute float aRimBoost;\nvarying float vBtlRimBoost;' : ''}
${hasAxis ? 'uniform vec3 uBtlAxisObj;\nvarying vec3 vBtlAxis;' : ''}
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
vBtlWorldNormal = normalize( mat3( modelMatrix ) * objectNormal );
${hasBoost ? 'vBtlRimBoost = aRimBoost;' : ''}
${hasAxis ? 'vBtlAxis = normalize( mat3( modelMatrix ) * uBtlAxisObj );' : ''}`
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
${hasBoost ? 'varying float vBtlRimBoost;' : ''}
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
uniform vec3 uRimLightPos;
uniform float uBounceWeight;
uniform float uRimUpBias;
uniform vec3 uBeamScatterPos;
${
  hasAxis
    ? `varying vec3 vBtlAxis;
uniform float uStreakWeight;
uniform float uStreakPower;
uniform float uEndRoughness;
uniform float uEndFill;`
    : ''
}`
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
${
  hasAxis
    ? `// Rounded cylinder ends/shoulders stay rough so the physical rim light never paints glints on them
roughnessFactor = mix( roughnessFactor, uEndRoughness,
  smoothstep( 0.35, 0.80, abs( dot( normalize( vBtlWorldNormal ), normalize( vBtlAxis ) ) ) ) );`
    : ''
}`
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
float btlWrapRim = clamp( dot( btlWN, btlRimL ) * 0.54 + 0.46, 0.0, 1.0 );
if ( uBodyFill > 0.001 ) {
  float btlRimFillAtten = 1.0 / ( 1.0 + 0.14 * btlRimDist * btlRimDist );
  float btlVolumeCurve = 0.44 + 0.56 * btlNdotV;
  vec3 btlBodyTint = mix( vec3( 0.64, 0.78, 0.86 ), uTorchSpillColor, clamp( uTorchSpillStrength * 0.14, 0.0, 0.18 ) );
  float btlFillBoost = ${hasBoost ? '1.0 + 0.48 * vBtlRimBoost' : '1.0'};
  totalEmissiveRadiance += diffuseColor.rgb * btlBodyTint * ( btlWrapRim * btlTopBias * btlRimFillAtten * btlVolumeCurve * uBodyFill * btlFillBoost );
}

// Soft underwater grazing Fresnel rim separating the silhouette from abyssal black
// (optionally weighted toward upward-facing edges so cylinder ends don't get bright lower arcs)
float btlRimUp = mix( 1.0, smoothstep( -0.35, 0.45, btlWN.y ), uRimUpBias );
totalEmissiveRadiance += btlRimTint * ( btlFresnel * uRimStrength * btlTopBias * btlRoughMod * btlRimUp );

// Torch-beam backscatter: the lit water column & marine snow ahead of the diver act as a broad,
// faint warm fill on the diver only (emissive term, no scene light; scales with torch mode)
if ( uBounceWeight > 0.001 && uTorchSpillStrength > 0.001 ) {
  vec3 btlScVec = uBeamScatterPos - vBtlWorldPos;
  float btlScDist = length( btlScVec );
  vec3 btlScL = btlScVec / max( btlScDist, 0.001 );
  float btlScWrap = clamp( dot( btlWN, btlScL ) * 0.5 + 0.5, 0.0, 1.0 );
  float btlScAtten = 1.0 / ( 1.0 + 0.10 * btlScDist * btlScDist );
  totalEmissiveRadiance += ( diffuseColor.rgb * 1.6 + vec3( 0.006 ) ) * uTorchSpillColor
    * ( btlScWrap * btlScWrap * btlScAtten * uBounceWeight * uTorchSpillStrength * 1.4 );
}
${
  hasAxis
    ? `// Lengthwise barrel highlights: half-vectors projected perpendicular to the cylinder axis give a
// continuous specular streak running down each tank (reads as a long curved steel barrel), masked
// off the domed ends & shoulders so the cylinder ends never get point glints.
{
  vec3 btlAx = normalize( vBtlAxis );
  float btlBarrelMask = 1.0 - smoothstep( 0.25, 0.70, abs( dot( btlWN, btlAx ) ) );
  vec3 btlHr = btlRimL + btlWorldView;
  btlHr -= btlAx * dot( btlHr, btlAx );
  float btlStreakR = pow( max( dot( btlWN, normalize( btlHr + vec3( 0.0, 1e-4, 0.0 ) ) ), 0.0 ), uStreakPower );
  vec3 btlHb = normalize( uBeamScatterPos - vBtlWorldPos ) + btlWorldView;
  btlHb -= btlAx * dot( btlHb, btlAx );
  float btlStreakB = pow( max( dot( btlWN, normalize( btlHb + vec3( 0.0, 1e-4, 0.0 ) ) ), 0.0 ), uStreakPower * 0.7 );
  totalEmissiveRadiance += ( vec3( 0.30, 0.36, 0.40 ) * btlStreakR
    + uTorchSpillColor * ( 0.22 * btlStreakB * uTorchSpillStrength ) )
    * ( uStreakWeight * btlBarrelMask * btlRoughMod );
  // Cylinder ends: soft top-weighted mid-tone fill (no ring, no glint) so each end blends into
  // its barrel as a rounded steel end instead of a dark disc
  float btlEndMask = smoothstep( 0.45, 0.85, abs( dot( btlWN, btlAx ) ) );
  float btlEndGrad = 0.55 + 0.45 * clamp( btlWN.y * 2.2 + 0.55, 0.0, 1.0 );
  totalEmissiveRadiance += diffuseColor.rgb * ( uEndFill * btlEndMask * btlEndGrad );
}`
    : ''
}
${
  hasBoost
    ? `// Subtle hood & neck silhouette separation against #000000 void (keeps dark neoprene value)
if ( vBtlRimBoost > 0.001 ) {
  float btlHeadFresnel = pow( 1.0 - btlNdotV, 2.05 );
  float btlHeadBias = 0.74 + 0.26 * clamp( btlWN.y * 0.55 + 0.45, 0.0, 1.0 );
  totalEmissiveRadiance += btlRimTint * ( btlHeadFresnel * 0.46 * btlHeadBias * ( 0.78 + 0.22 * btlWrapRim ) * vBtlRimBoost );
}`
    : ''
}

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
    uBeamScatterPos: { value: new THREE.Vector3() },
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

    // 1. Opaque dark charcoal wet neoprene (slight wet sheen + solid body fill + soft rim + beam backscatter)
    const neopreneMat = new THREE.MeshStandardMaterial({
      color: 0x29323a,
      roughness: 0.70,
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
      rimStrength: 0.32,
      rimPower: 2.50,
      bodyFill: 1.05,
      spillWeight: 0.92,
      specWeight: 0.18,
      specPower: 18.0,
      torchRimTint: 0.45,
      bounceWeight: 0.55,
      rimUpBias: 0.30,
      hasRimBoost: true,
    });

    // 2. Heavy woven nylon BCD harness & wing
    const webbingMat = new THREE.MeshStandardMaterial({
      color: 0x2a3239,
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
      rimStrength: 0.28,
      rimPower: 2.40,
      bodyFill: 1.05,
      spillWeight: 0.92,
      specWeight: 0.09,
      specPower: 18.0,
      torchRimTint: 0.45,
      bounceWeight: 0.50,
      rimUpBias: 0.30,
    });

    // 3. Opaque matte black vulcanized rubber (hoses, mask skirt, valve knobs, backplate, console boot)
    const rubberMat = new THREE.MeshStandardMaterial({
      color: 0x1f262c,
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
      rimStrength: 0.26,
      rimPower: 2.40,
      bodyFill: 1.02,
      spillWeight: 0.88,
      specWeight: 0.18,
      specPower: 22.0,
      torchRimTint: 0.48,
      bounceWeight: 0.45,
      rimUpBias: 0.30,
    });

    // 4. Brushed steel PBR (wrist buckles, harness D-rings)
    const steelMat = new THREE.MeshStandardMaterial({
      color: 0x8d9ca6,
      roughness: 1.0,
      roughnessMap: tex.steelRoughness,
      normalMap: tex.steelNormal,
      normalScale: new THREE.Vector2(0.40, 0.40),
      metalness: 0.84,
      transparent: false,
      opacity: 1.0,
      depthWrite: true,
      depthTest: true,
      side: THREE.FrontSide,
    });
    applyDiverRimShader(steelMat, this.sharedLightUniforms, {
      rimHex: 0x6e98ac,
      rimStrength: 0.28,
      rimPower: 2.50,
      bodyFill: 0.24,
      spillWeight: 0.85,
      specWeight: 0.42,
      specPower: 30.0,
      torchRimTint: 0.60,
    });

    // 4a. Subdued brushed gunmetal/stainless hardware (tank bands, backplate edge trim, manifold,
    //     valve pillars, mask rim/buckles, harness triglides) — readable metal without glare
    const tankHardwareMat = new THREE.MeshStandardMaterial({
      color: 0x6a7884,
      roughness: 0.60,
      roughnessMap: tex.neopreneRoughness,
      normalMap: tex.steelNormal,
      normalScale: new THREE.Vector2(0.36, 0.36),
      metalness: 0.62,
      transparent: false,
      opacity: 1.0,
      depthWrite: true,
      depthTest: true,
      side: THREE.FrontSide,
    });
    applyDiverRimShader(tankHardwareMat, this.sharedLightUniforms, {
      rimHex: 0x58798a,
      rimStrength: 0.16,
      rimPower: 2.80,
      bodyFill: 0.55,
      spillWeight: 0.65,
      specWeight: 0.26,
      specPower: 26.0,
      torchRimTint: 0.48,
      bounceWeight: 0.40,
      rimUpBias: 0.50,
    });

    // 4b. Wet galvanized/painted steel twin cylinders (barrels, shoulders, domed ends, first stages).
    //     Lighter steel albedo than the neoprene so the tanks separate from the suit and the void;
    //     lengthwise shader streaks + top-biased rim trace each long barrel, while the domed ends
    //     stay rough & streak-free (no pale rings or point glints -> they never read as eyes).
    const tankBarrelMat = new THREE.MeshStandardMaterial({
      color: 0x48545f,
      roughness: 0.55,
      roughnessMap: tex.neopreneRoughness,
      normalMap: tex.steelNormal,
      normalScale: new THREE.Vector2(0.22, 0.22),
      metalness: 0.30,
      transparent: false,
      opacity: 1.0,
      depthWrite: true,
      depthTest: true,
      side: THREE.FrontSide,
    });

    // Tank long axis in torso space (lathe +Y after the tank's X rotation); see tankRotX below
    // Near-flat: the twinset lies parallel to the spine on the backplate, as on a real diver.
    const tankPitch = 0.04;
    const tankAxisObj = new THREE.Vector3(0, -Math.sin(tankPitch), Math.cos(tankPitch));
    applyDiverRimShader(tankBarrelMat, this.sharedLightUniforms, {
      rimHex: 0x52707f,
      rimStrength: 0.20,
      rimPower: 2.60,
      bodyFill: 0.80,
      spillWeight: 0.40,
      specWeight: 0.06,
      specPower: 18.0,
      torchRimTint: 0.30,
      bounceWeight: 0.50,
      rimUpBias: 1.0,
      barrelAxis: tankAxisObj,
      // Crisp lengthwise crest highlight (~1/6 of the barrel width) running valve -> bottom
      streakWeight: 1.35,
      streakPower: 44.0,
      endRoughness: 0.95,
      endFill: 0.40,
    });

    // 4b'. Stainless tank bands: lighter brushed steel with a top-biased edge rim so the two bands
    //      per cylinder pop as bright rings that mark out the barrel length.
    const tankBandMat = new THREE.MeshStandardMaterial({
      color: 0x8494a0,
      roughness: 0.50,
      roughnessMap: tex.neopreneRoughness,
      normalMap: tex.steelNormal,
      normalScale: new THREE.Vector2(0.30, 0.30),
      metalness: 0.45,
      transparent: false,
      opacity: 1.0,
      depthWrite: true,
      depthTest: true,
      side: THREE.FrontSide,
    });
    applyDiverRimShader(tankBandMat, this.sharedLightUniforms, {
      rimHex: 0x7ea4b6,
      rimStrength: 0.34,
      rimPower: 2.20,
      bodyFill: 0.95,
      spillWeight: 0.60,
      specWeight: 0.40,
      specPower: 14.0,
      torchRimTint: 0.40,
      bounceWeight: 0.45,
      rimUpBias: 0.70,
    });

    // 4c. Ultra-matte shadowed dark steel (recessed center twinset spine bridge, PSI bar housing)
    //     — near-zero rim/spec keeps the valley between the twin barrels dark so they read separately
    const tankBottomMat = new THREE.MeshStandardMaterial({
      color: 0x36414b,
      roughness: 0.98,
      roughnessMap: tex.neopreneRoughness,
      normalMap: tex.steelNormal,
      normalScale: new THREE.Vector2(0.18, 0.18),
      metalness: 0.12,
      transparent: false,
      opacity: 1.0,
      depthWrite: true,
      depthTest: true,
      side: THREE.FrontSide,
    });
    applyDiverRimShader(tankBottomMat, this.sharedLightUniforms, {
      rimHex: 0x354852,
      rimStrength: 0.010,
      rimPower: 4.20,
      bodyFill: 1.45,
      spillWeight: 0.24,
      specWeight: 0.010,
      specPower: 14.0,
      torchRimTint: 0.15,
    });

    // 4d. Dark vulcanized silicone mask strap (sleek dark rubber band — subtle sheen, not pale stripes)
    const maskStrapMat = new THREE.MeshStandardMaterial({
      color: 0x34424e,
      roughness: 0.64,
      roughnessMap: tex.neopreneRoughness,
      normalMap: tex.neopreneNormal,
      normalScale: new THREE.Vector2(0.16, 0.16),
      metalness: 0.06,
      transparent: false,
      opacity: 1.0,
      depthWrite: true,
      depthTest: true,
      side: THREE.FrontSide,
    });
    applyDiverRimShader(maskStrapMat, this.sharedLightUniforms, {
      rimHex: 0x5a8496,
      rimStrength: 0.38,
      rimPower: 2.1,
      bodyFill: 0.92,
      spillWeight: 0.80,
      specWeight: 0.22,
      specPower: 26.0,
      torchRimTint: 0.45,
      bounceWeight: 0.40,
    });

    // 5. Opaque heavy vulcanized split jet-fin rubber (independent vertex-shader bend uniforms)
    const makeFinMaterial = (flexUniforms: { uFinBend: { value: number }; uFinTwist: { value: number } }) => {
      const m = new THREE.MeshStandardMaterial({
        color: 0x232b32,
        roughness: 0.62,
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
        bounceWeight: 0.40,
        rimUpBias: 0.30,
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
    this.headPivot.position.set(0, 0.164, -0.454);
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

    // 1a. Sculpted torso & pelvis (natural lifted athletic hooded neck rising cleanly out of broad
    //     trapezius/shoulders into the hooded head above the twin tanks)
    const torsoRings: LoftRing[] = [
      // Upper hooded neck tucked seamlessly into hood skull base at headPivot (0, 0.164, -0.454)
      { z: -0.482, rx: 0.068, ry: 0.066, cy: 0.178 },
      { z: -0.454, rx: 0.074, ry: 0.072, cy: 0.158 },
      { z: -0.418, rx: 0.084, ry: 0.077, cy: 0.126 },
      { z: -0.380, rx: 0.106, ry: 0.082, cy: 0.084 },
      { z: -0.340, rx: 0.156, ry: 0.090, cy: 0.042, topScale: 1.04, botScale: 0.96 },
      // Broad muscular shoulders & trapezius yoke
      { z: -0.295, rx: 0.212, ry: 0.102, cy: 0.004, topScale: 0.98, botScale: 0.98 },
      { z: -0.215, rx: 0.214, ry: 0.112, cy: -0.006, topScale: 0.92, botScale: 1.07 },
      // Ribcage / lats tapering cleanly toward waist (low-profile backplate seat)
      { z: -0.110, rx: 0.186, ry: 0.105, cy: -0.009, topScale: 0.90, botScale: 1.06 },
      { z: -0.010, rx: 0.158, ry: 0.096, cy: -0.009, topScale: 0.90, botScale: 1.03 },
      // Anatomical waist taper
      { z: 0.075, rx: 0.148, ry: 0.093, cy: -0.008, topScale: 0.92, botScale: 0.98 },
      // Iliac crest & sculpted dorsal glute fullness bridging cleanly to upper thighs
      { z: 0.165, rx: 0.174, ry: 0.104, cy: -0.006, topScale: 1.04, botScale: 0.96 },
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
          if (z < -0.375) {
            const wHead = smoothstep(-0.375, -0.455, z);
            return [B_TORSO, B_HEAD, 0, 0, 1 - wHead, wHead, 0, 0];
          }
          const wPelvis = smoothstep(0.04, 0.21, z);
          return [B_TORSO, B_ROOT, 0, 0, 1 - wPelvis, wPelvis, 0, 0];
        },
        undefined,
        undefined,
        undefined,
        undefined,
        (_x, y, z) => smoothstep(-0.340, -0.430, z) * smoothstep(0.04, 0.12, y) * 0.85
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

    // 1b. Sculpted anatomical neoprene dive hood lofted along the cranial vertical axis
    //     (hooded nape/jaw -> rounded occiput & temples -> full human cranium -> smooth domed crown)
    //     pitched gently forward-down (-0.12 rad) in natural horizontal swim trim at headPivot (0, 0.164, -0.454).
    //     Under rotX = -PI/2 - 0.12: loft +Z -> cranial +Y (crown), loft +Y -> face (-Z), loft -Y -> occiput (+Z).
    const hoodCranialRings: LoftRing[] = [
      { z: -0.078, rx: 0.001, ry: 0.001, cy: -0.012 },
      { z: -0.058, rx: 0.062, ry: 0.070, cy: 0.000, topScale: 1.10, botScale: 0.86 },
      { z: -0.025, rx: 0.074, ry: 0.084, cy: 0.008, topScale: 1.14, botScale: 0.88 },
      { z: 0.012, rx: 0.084, ry: 0.094, cy: 0.005, topScale: 1.09, botScale: 0.96 },
      { z: 0.055, rx: 0.094, ry: 0.106, cy: -0.003, topScale: 1.03, botScale: 1.05 },
      { z: 0.096, rx: 0.098, ry: 0.111, cy: -0.006, topScale: 0.99, botScale: 1.08 },
      { z: 0.132, rx: 0.090, ry: 0.102, cy: -0.004, topScale: 0.97, botScale: 1.04 },
      { z: 0.160, rx: 0.071, ry: 0.081, cy: -0.002 },
      { z: 0.175, rx: 0.043, ry: 0.049, cy: 0.000 },
      { z: 0.183, rx: 0.018, ry: 0.021, cy: 0.000 },
      { z: 0.186, rx: 0.001, ry: 0.001, cy: 0.000 },
    ];
    wetsuitParts.push(
      bakeSkinnedPart(
        buildLoftedTube(hoodCranialRings, 22, 1.0, 1.0),
        () => [B_HEAD, 0, 0, 0, 1, 0, 0, 0],
        [0, 0.164 + 0.014, -0.454 - 0.072],
        [-Math.PI / 2 - 0.12, 0, 0],
        undefined,
        undefined,
        () => 1.0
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
        bakeSkinnedPart(
          buildLoftedTube(legRings, 18, 0.9, 2.2),
          legWeight,
          [side * 0.115, -0.02, 0.29],
          undefined,
          undefined,
          undefined,
          // Subtle rim/fill lift on the legs so the near thighs read as rounded neoprene volume,
          // not flat dark tubes (strongest on the upper/dorsal surface, fading toward the booties)
          (_x, y, z) => 0.42 * smoothstep(-0.06, 0.06, y) * (1 - 0.5 * smoothstep(0.6, 1.2, z))
        )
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

    // Realistic head proportion: the hooded head (skinned hood + all head hardware parented to
    // headPivot) is scaled up AFTER binding so the bind inverses stay unscaled and the bone scale
    // carries through skinning. Hood width ~0.25m vs the twinset's ~0.27m across both barrels.
    this.headPivot.scale.setScalar(HEAD_SCALE);

    // =========================================================================
    // 2. BCD WING + HARNESS, TWIN ROUNDED STEEL TANKS & REGULATOR HOSES
    // =========================================================================
    this.bcdSwellGroup.name = 'BcdSwellGroup';
    this.torsoPivot.add(this.bcdSwellGroup);

    const bcdParts: THREE.BufferGeometry[] = [];
    for (const side of [-1, 1] as const) {
      // Sleek, low-profile technical wing tucked flatly beneath the beveled steel backplate edges
      // so the crisp angular backplate (not a puffy curved roll) frames the twin cylinder ends
      const wingRings: LoftRing[] = [
        { z: -0.215, rx: 0.002, ry: 0.002, cx: side * 0.122, cy: 0.094 },
        { z: -0.160, rx: 0.032, ry: 0.018, cx: side * 0.138, cy: 0.090 },
        { z: -0.050, rx: 0.040, ry: 0.021, cx: side * 0.150, cy: 0.086 },
        { z: 0.070, rx: 0.042, ry: 0.022, cx: side * 0.150, cy: 0.084 },
        { z: 0.155, rx: 0.032, ry: 0.018, cx: side * 0.134, cy: 0.083 },
        { z: 0.195, rx: 0.018, ry: 0.012, cx: side * 0.104, cy: 0.082 },
        { z: 0.212, rx: 0.002, ry: 0.002, cx: side * 0.072, cy: 0.082 },
      ];
      bcdParts.push(bakeGeo(buildLoftedTube(wingRings, 14, 0.8, 1.2)));

      // Backplate-to-chest continuous technical harness shoulder straps (visible over broad shoulders)
      bcdParts.push(
        bakeGeo(
          buildWebbingStrap(
            [
              new THREE.Vector3(side * 0.114, 0.108, -0.182),
              new THREE.Vector3(side * 0.152, 0.108, -0.286),
              new THREE.Vector3(side * 0.166, 0.028, -0.348),
              new THREE.Vector3(side * 0.148, -0.092, -0.268),
              new THREE.Vector3(side * 0.124, -0.108, -0.130),
              new THREE.Vector3(side * 0.102, -0.100, 0.010),
              new THREE.Vector3(side * 0.088, -0.096, 0.102),
            ],
            0.050,
            0.012,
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

    // Rear lower wing bridge tucked cleanly underneath backplate rear edge
    bcdParts.push(
      bakeGeo(
        buildBeveledBlock(0.18, 0.016, 0.055, 0.014, 0.004),
        [0, 0.080, 0.185],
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
          -0.008 + Math.sin(ang) * 0.101,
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

    // Technical cave-diving crotch strap (tucked cleanly under rear backplate edge, no gap glint)
    bcdParts.push(
      bakeGeo(
        buildWebbingStrap(
          [
            new THREE.Vector3(0, 0.082, 0.215),
            new THREE.Vector3(0, 0.076, 0.315),
            new THREE.Vector3(0, 0.008, 0.386),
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

    // Twin long steel scuba cylinders lying flat on the backplate parallel to the spine, running
    // from the valve necks just past the shoulders (z ~ -0.35) down onto the hips (z ~ +0.42), with
    // a clear ~4.4cm valley between the barrels so they read as two separate cylinders rather than
    // one backpack block. (tankPitch is declared with the tank material above so the shader axis
    // matches the geometry.) tankY is the axis height at z = 0: barrel undersides rest on the
    // backplate and the bottoms clear the glutes/thighs.
    const tankX = 0.078;
    const tankY = 0.168;
    const tankZ = 0.000;
    const cosP = Math.cos(tankPitch);
    const sinP = Math.sin(tankPitch);
    const tankPt = (x: number, dy: number, dz: number): [number, number, number] => [
      x,
      tankY + dy * cosP - dz * sinP,
      tankZ + dy * sinP + dz * cosP,
    ];
    const tankRotX = Math.PI / 2 + tankPitch;
    // Valve bodies sit just beyond the neck tip (TANK_NECK_TOP) above the shoulders, behind the hood
    const valveDz = TANK_NECK_TOP - 0.022;
    // Isolation manifold crossbar rides slightly dorsal of the valve axis so it shows over the
    // tank shoulders from the chase camera
    const manifoldDy = 0.008;
    // First stages: DIN turrets mounted on top of each valve body (pointing dorsally & outboard)
    const firstStageDy = 0.034;

    // 2a. Wet steel cylinders (neck, shoulder, long barrel, domed bottom in one lathe each)
    //     + DIN first stages
    const tankLathe = buildSteelTankLathe();
    const tankBarrelParts: THREE.BufferGeometry[] = [
      bakeGeo(tankLathe.clone(), [-tankX, tankY, tankZ], [tankRotX, 0, 0], undefined, [1.2, 2.0]),
      bakeGeo(tankLathe, [tankX, tankY, tankZ], [tankRotX, 0, 0], undefined, [1.2, 2.0]),
      // Left & right DIN first-stage regulator turrets & hose port swivels
      bakeGeo(new THREE.CylinderGeometry(0.0170, 0.0180, 0.034, 12), tankPt(tankX + 0.006, firstStageDy, valveDz - 0.004), [tankPitch, 0, -0.38]),
      bakeGeo(new THREE.CylinderGeometry(0.0170, 0.0180, 0.034, 12), tankPt(-(tankX + 0.006), firstStageDy, valveDz - 0.004), [tankPitch, 0, 0.38]),
      bakeGeo(new THREE.CylinderGeometry(0.0085, 0.0085, 0.024, 8), tankPt(tankX + 0.022, firstStageDy + 0.004, valveDz - 0.004), [0, 0, Math.PI / 2]),
      bakeGeo(new THREE.CylinderGeometry(0.0085, 0.0085, 0.024, 8), tankPt(-(tankX + 0.022), firstStageDy + 0.004, valveDz - 0.004), [0, 0, Math.PI / 2]),
    ];

    const tankBarrelsMesh = new THREE.Mesh(mergeParts(tankBarrelParts), tankBarrelMat);
    tankBarrelsMesh.castShadow = true;
    tankBarrelsMesh.receiveShadow = true;
    this.torsoPivot.add(tankBarrelsMesh);

    // 2b. Dead-matte twinset center spine bridge + narrow PSI bar housing sunk deep into the valley
    //     between the barrels (barrel crowns stand ~3.5cm proud of it so the two cylinders read as
    //     separate round barrels, not one block bridged across the top)
    const tankBottomParts: THREE.BufferGeometry[] = [
      bakeGeo(buildBeveledBlock(0.022, 0.070, 0.360, 0.004, 0.002), tankPt(0, -0.016, 0.030), [tankPitch, 0, 0]),
      bakeGeo(buildBeveledBlock(0.044, 0.016, 0.330, 0.005, 0.003), tankPt(0, 0.008, 0.020), [tankPitch, 0, 0]),
    ];

    const tankBottomsMesh = new THREE.Mesh(mergeParts(tankBottomParts), tankBottomMat);
    tankBottomsMesh.castShadow = true;
    tankBottomsMesh.receiveShadow = true;
    this.torsoPivot.add(tankBottomsMesh);

    // 2c. Subdued brushed gunmetal/stainless scuba hardware:
    //     wide flat twin tank bands, beveled backplate side/rear edge frame, manifold crossbar,
    //     valve pillars, shoulder strap triglides, harness buckles & D-rings
    // Two stainless bands per cylinder at ~1/4 and ~2/3 of the barrel (own lighter material), kept
    // well clear of the bottom end so they never frame the end like an eyepiece ring
    const tankBandLathe = buildTankBandLathe();
    const bandParts: THREE.BufferGeometry[] = [];
    for (const bandDz of [-0.100, 0.215]) {
      bandParts.push(
        bakeGeo(tankBandLathe.clone(), tankPt(-tankX, 0, bandDz), [tankRotX, 0, 0], undefined, [1.0, 0.6]),
        bakeGeo(tankBandLathe.clone(), tankPt(tankX, 0, bandDz), [tankRotX, 0, 0], undefined, [1.0, 0.6])
      );
    }
    tankBandLathe.dispose();
    // Polished chrome valve bodies, isolation manifold crossbar & isolator hub (same bright
    // stainless material as the bands, zero extra draw calls): the bright cross-shape just above
    // the shoulders marks the far end of the long twinset against the dark hood.
    for (const side of [-1, 1] as const) {
      bandParts.push(
        // DIN neck hex nut & tapered valve pillar rising out of each cylinder neck
        bakeGeo(new THREE.CylinderGeometry(0.0215, 0.0215, 0.012, 6), tankPt(side * tankX, 0, TANK_NECK_TOP + 0.004), [tankRotX, 0, 0]),
        bakeGeo(new THREE.CylinderGeometry(0.0135, 0.0160, 0.020, 12), tankPt(side * tankX, 0, valveDz + 0.010), [tankRotX, 0, 0]),
        // Transverse valve body (runs along X, outlet toward the manifold, handwheel stem outboard)
        bakeGeo(new THREE.CylinderGeometry(0.0165, 0.0165, 0.044, 14), tankPt(side * tankX, 0.002, valveDz), [0, 0, Math.PI / 2]),
        // Outboard handwheel stem
        bakeGeo(new THREE.CylinderGeometry(0.0072, 0.0072, 0.036, 10), tankPt(side * (tankX + 0.036), 0.002, valveDz), [0, 0, Math.PI / 2])
      );
    }
    bandParts.push(
      // Isolation manifold crossbar bridging the two valve bodies
      bakeGeo(new THREE.CylinderGeometry(0.0110, 0.0110, tankX * 2.0, 14), tankPt(0, manifoldDy, valveDz), [0, 0, Math.PI / 2]),
      // Center isolator valve hub on the crossbar + dorsal isolator stem
      bakeGeo(new THREE.CylinderGeometry(0.0165, 0.0165, 0.034, 14), tankPt(0, manifoldDy, valveDz), [0, 0, Math.PI / 2]),
      bakeGeo(new THREE.CylinderGeometry(0.0072, 0.0090, 0.030, 10), tankPt(0, manifoldDy + 0.028, valveDz), [tankPitch, 0, 0]),
      // Knurled metal valve handwheels outboard of each tank shoulder + center isolator handwheel
      // (bright stainless so they catch a metallic glint above the shoulders in the chase view)
      bakeGeo(new THREE.CylinderGeometry(0.0240, 0.0240, 0.020, 16), tankPt(-(tankX + 0.062), 0.002, valveDz), [0, 0, Math.PI / 2]),
      bakeGeo(new THREE.CylinderGeometry(0.0240, 0.0240, 0.020, 16), tankPt(tankX + 0.062, 0.002, valveDz), [0, 0, Math.PI / 2]),
      bakeGeo(new THREE.CylinderGeometry(0.0200, 0.0200, 0.014, 16), tankPt(0, manifoldDy + 0.050, valveDz), [tankPitch, 0, 0])
    );
    const tankBandsMesh = new THREE.Mesh(mergeParts(bandParts), tankBandMat);
    tankBandsMesh.castShadow = true;
    tankBandsMesh.receiveShadow = true;
    this.torsoPivot.add(tankBandsMesh);

    const hardwareParts: THREE.BufferGeometry[] = [];
    hardwareParts.push(
      // Contoured stainless backplate beveled edge plate (protrudes cleanly past outer & rear tank edges)
      bakeGeo(buildBeveledBlock(0.286, 0.015, 0.420, 0.022, 0.005), [0, 0.092, 0.015], [0.035, 0, 0]),
      // Upper backplate shoulder strap slot flanges framing the neck/shoulders
      bakeGeo(buildBeveledBlock(0.066, 0.013, 0.070, 0.010, 0.004), [-0.108, 0.100, -0.195], [0.05, 0, 0]),
      bakeGeo(buildBeveledBlock(0.066, 0.013, 0.070, 0.010, 0.004), [0.108, 0.100, -0.195], [0.05, 0, 0]),
      // Upper shoulder harness triglides (visible from behind on the shoulder webbing straps)
      bakeGeo(buildBeveledBlock(0.058, 0.014, 0.026, 0.004, 0.003), [-0.150, 0.111, -0.280], [0.15, 0, 0.14]),
      bakeGeo(buildBeveledBlock(0.058, 0.014, 0.026, 0.004, 0.003), [0.150, 0.111, -0.280], [0.15, 0, -0.14]),
      // Waist & chest harness buckles + D-rings
      bakeGeo(buildBeveledBlock(0.066, 0.016, 0.056, 0.008, 0.004), [0, -0.118, 0.104]),
      bakeGeo(new THREE.TorusGeometry(0.020, 0.0042, 8, 14), [-0.136, -0.124, -0.232], [Math.PI / 2, 0, 0]),
      bakeGeo(new THREE.TorusGeometry(0.020, 0.0042, 8, 14), [0.136, -0.124, -0.232], [Math.PI / 2, 0, 0]),
      bakeGeo(new THREE.TorusGeometry(0.018, 0.0040, 8, 14), [-0.165, -0.055, 0.095], [0, Math.PI / 2, 0]),
      bakeGeo(new THREE.TorusGeometry(0.018, 0.0040, 8, 14), [0.165, -0.055, 0.095], [0, Math.PI / 2, 0]),
      bakeGeo(buildBeveledBlock(0.040, 0.014, 0.034, 0.005, 0.003), [0, -0.136, -0.209])
    );

    const twinTankHardwareMesh = new THREE.Mesh(mergeParts(hardwareParts), tankHardwareMat);
    twinTankHardwareMesh.castShadow = true;
    twinTankHardwareMesh.receiveShadow = true;
    this.torsoPivot.add(twinTankHardwareMesh);

    // 2d. Torso vulcanized rubber hardware: backplate pad, regulator/inflator/SPG hoses
    const rFirstPos = tankPt(tankX + 0.014, firstStageDy + 0.010, valveDz - 0.004);
    const lFirstPos = tankPt(-(tankX + 0.014), firstStageDy + 0.010, valveDz - 0.004);
    const torsoRubberParts: THREE.BufferGeometry[] = [
      // Recessed matte rubber spine pad inside backplate
      bakeGeo(buildBeveledBlock(0.220, 0.016, 0.360, 0.020, 0.004), [0, 0.094, 0.010], [0.03, 0, 0]),
      // Primary regulator LP hose sweeping clearly outward over right shoulder to raised mouth demand valve
      bakeGeo(
        new THREE.TubeGeometry(
          new THREE.CatmullRomCurve3([
            new THREE.Vector3(rFirstPos[0], rFirstPos[1], rFirstPos[2]),
            new THREE.Vector3(0.150, 0.196, -0.392),
            new THREE.Vector3(0.182, 0.140, -0.430),
            new THREE.Vector3(0.142, 0.136, -0.525),
            new THREE.Vector3(0.036, 0.146, -0.650),
          ]),
          22,
          0.0105,
          8,
          false
        )
      ),
      // Secondary / octopus LP hose curving clearly over left shoulder & tucked across chest
      bakeGeo(
        new THREE.TubeGeometry(
          new THREE.CatmullRomCurve3([
            new THREE.Vector3(lFirstPos[0], lFirstPos[1], lFirstPos[2]),
            new THREE.Vector3(-0.160, 0.190, -0.390),
            new THREE.Vector3(-0.198, 0.100, -0.384),
            new THREE.Vector3(-0.162, -0.070, -0.312),
            new THREE.Vector3(-0.065, -0.134, -0.205),
            new THREE.Vector3(0.058, -0.128, -0.230),
            new THREE.Vector3(0.076, -0.126, -0.268),
          ]),
          22,
          0.0105,
          8,
          false
        )
      ),
      bakeGeo(new THREE.CylinderGeometry(0.026, 0.026, 0.026, 12), [0.078, -0.128, -0.280]),
      // Corrugated BCD wing inflator hose arching cleanly over left shoulder (readable scuba ribs)
      bakeGeo(
        buildCorrugatedHose(
          [
            new THREE.Vector3(-0.158, 0.112, -0.180),
            new THREE.Vector3(-0.184, 0.144, -0.292),
            new THREE.Vector3(-0.186, 0.066, -0.368),
            new THREE.Vector3(-0.154, -0.092, -0.302),
            new THREE.Vector3(-0.138, -0.126, -0.205),
          ],
          28,
          0.0180,
          8,
          0.17,
          14
        )
      ),
      bakeGeo(new THREE.CylinderGeometry(0.014, 0.016, 0.054, 10), [-0.138, -0.128, -0.172], [Math.PI / 2, 0, 0]),
      // LP quick-disconnect feed hose from left first stage over left shoulder to BCD inflator
      bakeGeo(
        new THREE.TubeGeometry(
          new THREE.CatmullRomCurve3([
            new THREE.Vector3(lFirstPos[0] + 0.008, lFirstPos[1] - 0.004, lFirstPos[2] - 0.004),
            new THREE.Vector3(-0.150, 0.172, -0.384),
            new THREE.Vector3(-0.178, 0.090, -0.366),
            new THREE.Vector3(-0.150, -0.086, -0.298),
            new THREE.Vector3(-0.138, -0.124, -0.198),
          ]),
          16,
          0.0072,
          6,
          false
        )
      ),
      // SPG high-pressure hose routed cleanly down left flank of wing to left hip D-ring
      bakeGeo(
        new THREE.TubeGeometry(
          new THREE.CatmullRomCurve3([
            new THREE.Vector3(lFirstPos[0], lFirstPos[1] - 0.008, lFirstPos[2] + 0.008),
            new THREE.Vector3(-0.152, 0.168, -0.330),
            new THREE.Vector3(-0.160, 0.122, -0.228),
            new THREE.Vector3(-0.174, 0.040, -0.055),
            new THREE.Vector3(-0.165, -0.042, 0.082),
          ]),
          16,
          0.0070,
          6,
          false
        )
      ),
    ];

    const torsoRubberMesh = new THREE.Mesh(mergeParts(torsoRubberParts), rubberMat);
    torsoRubberMesh.castShadow = true;
    torsoRubberMesh.receiveShadow = true;
    this.torsoPivot.add(torsoRubberMesh);

    // Back-tank PSI LED bar mount sunk into the valley between the twin cylinders (narrowed to fit
    // between the barrels so it no longer bridges their crowns into one block)
    const psiPos = tankPt(0, 0.022, 0.020);
    this.psiStripMount.position.set(psiPos[0], psiPos[1], psiPos[2]);
    this.psiStripMount.rotation.x = tankPitch;
    this.psiStripMount.scale.set(0.84, 1, 1);
    this.torsoPivot.add(this.psiStripMount);

    // Personal rim light mount preserved cleanly above back/shoulders
    this.rimLightMount.position.set(0.06, 0.56, 0.06);
    this.torsoPivot.add(this.rimLightMount);

    // =========================================================================
    // 3. HEAD HARDWARE (Mask Skirt, 1973 Steel Rim/Buckles, Split Strap, Visor, Regulator, Backup Light)
    // =========================================================================
    const maskSkirtRings: LoftRing[] = [
      { z: 0.028, rx: 0.095, ry: 0.050 },
      { z: 0.004, rx: 0.092, ry: 0.046 },
      { z: -0.016, rx: 0.085, ry: 0.040 },
      { z: -0.024, rx: 0.076, ry: 0.035 },
    ];
    const headRubberGeo = mergeParts([
      // Molded black rubber dive mask skirt extending slightly wider at temples so mask sides read cleanly
      bakeGeo(buildLoftedTube(maskSkirtRings, 18, 0.6, 0.5), [0, 0.069, -0.184], [-0.12, 0, 0]),
      // Nose pocket
      bakeGeo(new THREE.SphereGeometry(0.020, 10, 8), [0, 0.042, -0.210], [-0.12, 0, 0], [0.95, 1.15, 1.25]),
      // Regulator second-stage demand valve body in mouth
      bakeGeo(new THREE.CylinderGeometry(0.033, 0.036, 0.042, 14), [0, -0.018, -0.200], [Math.PI / 2 - 0.12, 0, 0]),
      // Regulator exhaust T-tees sweeping cleanly back along cheeks (subtle silhouette cue on profile)
      bakeGeo(
        new THREE.TubeGeometry(
          new THREE.CatmullRomCurve3([
            new THREE.Vector3(-0.072, -0.024, -0.174),
            new THREE.Vector3(-0.036, -0.028, -0.198),
            new THREE.Vector3(0.0, -0.028, -0.204),
            new THREE.Vector3(0.036, -0.028, -0.198),
            new THREE.Vector3(0.072, -0.024, -0.174),
          ]),
          14,
          0.0115,
          8,
          false
        )
      ),
      // Compact backup mask light housing clipped snugly to left temple strap
      bakeGeo(new THREE.CylinderGeometry(0.0135, 0.0125, 0.082, 12), [-0.108, 0.094, -0.112], [Math.PI / 2, 0, 0]),
    ]);
    const headRubberMesh = new THREE.Mesh(headRubberGeo, rubberMat);
    headRubberMesh.castShadow = true;
    this.headPivot.add(headRubberMesh);

    // Subtle 1973 oval stainless dive-mask perimeter frame & temple strap buckles (hint of mask sides!)
    const maskBezelPts: THREE.Vector3[] = [];
    const bezelSegs = 20;
    for (let i = 0; i <= bezelSegs; i++) {
      const ang = (i / bezelSegs) * Math.PI * 2;
      maskBezelPts.push(new THREE.Vector3(Math.cos(ang) * 0.091, Math.sin(ang) * 0.044, 0));
    }
    const headHardwareGeo = mergeParts([
      bakeGeo(
        new THREE.TubeGeometry(new THREE.CatmullRomCurve3(maskBezelPts, true), 22, 0.0052, 6, true),
        [0, 0.068, -0.196],
        [-0.12, 0, 0]
      ),
      // Left & right temple strap pivot buckles tucked cleanly into the dive mask sides
      bakeGeo(buildBeveledBlock(0.013, 0.022, 0.024, 0.004, 0.0025), [-0.095, 0.068, -0.158], [-0.12, 0.18, 0]),
      bakeGeo(buildBeveledBlock(0.013, 0.022, 0.024, 0.004, 0.0025), [0.095, 0.068, -0.158], [-0.12, -0.18, 0]),
    ]);
    const headHardwareMesh = new THREE.Mesh(headHardwareGeo, tankHardwareMat);
    headHardwareMesh.castShadow = true;
    this.headPivot.add(headHardwareMesh);

    // Contoured oval-split dark silicone dive mask strap (joined at temples, gracefully bowed
    // above and below the occiput — reads unmistakably as a scuba mask strap, not beanie stripes)
    const headStrapGeo = mergeParts([
      // Upper bow of split strap hugging upper occiput tightly
      bakeGeo(
        buildWebbingStrap(
          [
            new THREE.Vector3(-0.096, 0.072, -0.154),
            new THREE.Vector3(-0.099, 0.088, -0.078),
            new THREE.Vector3(-0.072, 0.122, 0.003),
            new THREE.Vector3(0.0, 0.136, 0.039),
            new THREE.Vector3(0.072, 0.122, 0.003),
            new THREE.Vector3(0.099, 0.088, -0.078),
            new THREE.Vector3(0.096, 0.072, -0.154),
          ],
          0.0062,
          0.0150,
          24,
          new THREE.Vector3(0, 1, 0)
        )
      ),
      // Lower bow of split strap cupping lower occiput cleanly
      bakeGeo(
        buildWebbingStrap(
          [
            new THREE.Vector3(-0.096, 0.066, -0.154),
            new THREE.Vector3(-0.100, 0.076, -0.078),
            new THREE.Vector3(-0.071, 0.088, 0.002),
            new THREE.Vector3(0.0, 0.092, 0.036),
            new THREE.Vector3(0.071, 0.088, 0.002),
            new THREE.Vector3(0.100, 0.076, -0.078),
            new THREE.Vector3(0.096, 0.066, -0.154),
          ],
          0.0062,
          0.0150,
          24,
          new THREE.Vector3(0, 1, 0)
        )
      ),
    ]);
    const headStrapMesh = new THREE.Mesh(headStrapGeo, maskStrapMat);
    headStrapMesh.castShadow = true;
    this.headPivot.add(headStrapMesh);

    const maskGlassGeo = mergeParts([
      bakeGeo(
        new THREE.SphereGeometry(0.086, 16, 12, 0, Math.PI * 2, 0, Math.PI * 0.42),
        [0, 0.070, -0.184],
        [-Math.PI / 2 - 0.12, 0, 0],
        [0.94, 0.54, 0.46]
      ),
    ]);
    const maskGlassMesh = new THREE.Mesh(maskGlassGeo, maskGlassMat);
    this.headPivot.add(maskGlassMesh);

    const backupLensMesh = new THREE.Mesh(
      new THREE.CylinderGeometry(0.0115, 0.0115, 0.008, 12),
      this.backupLensMaterial
    );
    backupLensMesh.rotation.x = Math.PI / 2;
    backupLensMesh.position.set(-0.108, 0.094, -0.154);
    this.headPivot.add(backupLensMesh);

    this.backupLightMount.position.set(-0.108, 0.094, -0.166);
    this.headPivot.add(this.backupLightMount);

    this.mouthpieceEmitter.position.set(0, -0.032, -0.214);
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
    // Beam backscatter source: lit water column ~1.4m down the beam, lifted slightly above it
    this.sharedLightUniforms.uBeamScatterPos.value
      .copy(this.sharedLightUniforms.uTorchSpillPos.value)
      .addScaledVector(this.sharedLightUniforms.uTorchDir.value, 1.4);
    this.sharedLightUniforms.uBeamScatterPos.value.y += 0.45;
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
