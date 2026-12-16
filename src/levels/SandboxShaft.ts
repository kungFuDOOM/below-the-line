import * as THREE from 'three';

export interface SandboxShaftResult {
  group: THREE.Group;
  shaftMesh: THREE.Mesh;
  surfaceMesh: THREE.Mesh;
}

// Deterministic integer hash -> [0, 1]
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

// Smooth 3D value noise in [-1, 1]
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

  const nxy0 = lerp(nx00, nx10, fy);
  const nxy1 = lerp(nx01, nx11, fy);

  return lerp(nxy0, nxy1, fz) * 2.0 - 1.0;
}

function fbm3D(x: number, y: number, z: number, octaves: number): number {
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

function angleDiff(a: number, b: number): number {
  let d = a - b;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

interface RockLedge {
  y: number;
  theta: number;
  yHalfSpan: number;
  thetaHalfSpan: number;
  protrusion: number;
}

// Sculpted overhanging rock ledges near the upper/mid shaft for camera pull-in and collision
const LEDGES: RockLedge[] = [
  // Upper-shaft squeeze ledges & dramatic framing overhangs
  { y: -11.5, theta: 0.75, yHalfSpan: 2.5, thetaHalfSpan: 0.75, protrusion: 3.4 },
  { y: -18.5, theta: -0.95, yHalfSpan: 2.6, thetaHalfSpan: 0.72, protrusion: 3.9 },
  { y: -23.0, theta: -2.25, yHalfSpan: 2.9, thetaHalfSpan: 0.78, protrusion: 3.6 },
  { y: -27.5, theta: 2.05, yHalfSpan: 3.1, thetaHalfSpan: 0.9, protrusion: 3.5 },
  // Mid-shaft karst overhangs casting shadows into the pit
  { y: -36.0, theta: -1.15, yHalfSpan: 3.8, thetaHalfSpan: 0.85, protrusion: 3.7 },
  { y: -52.0, theta: -2.4, yHalfSpan: 4.5, thetaHalfSpan: 1.0, protrusion: 3.4 },
  { y: -72.0, theta: 0.95, yHalfSpan: 5.5, thetaHalfSpan: 1.1, protrusion: 3.2 },
];

function createLimestoneTextures(): { map: THREE.CanvasTexture; bumpMap: THREE.CanvasTexture } {
  const size = 512;

  const albedoCanvas = document.createElement('canvas');
  albedoCanvas.width = size;
  albedoCanvas.height = size;
  const aCtx = albedoCanvas.getContext('2d')!;

  const bumpCanvas = document.createElement('canvas');
  bumpCanvas.width = size;
  bumpCanvas.height = size;
  const bCtx = bumpCanvas.getContext('2d')!;

  const aImg = aCtx.createImageData(size, size);
  const bImg = bCtx.createImageData(size, size);

  // Tileable periodic noise using 4D-like circular projection into 3D space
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

      // Horizontal sedimentary limestone striations + fine karst pitting
      const strata = valueNoise3D(cx * 1.4, cy * 5.2 + sy * 5.2, sx * 1.4);
      const mid = valueNoise3D(cx * 3.8 + 4.1, cy * 6.5 + 1.3, sx * 3.8 + sy * 3.8);
      const fine = valueNoise3D(cx * 11.0 + sy * 5.0, cy * 11.0 - sx * 5.0, sx * 11.0 + cy * 5.0);
      const pit = Math.abs(valueNoise3D(cx * 7.5 - 2.3, sy * 9.5 + 6.1, sx * 7.5 + cy * 7.5));

      const height = 0.5 + strata * 0.22 + mid * 0.16 + fine * 0.09 - (1.0 - pit) * 0.14;
      const hClamped = Math.max(0, Math.min(1, height));

      // Wet dark limestone grain (multiplied by vertex colors centered around #2a2824)
      const shade = 0.72 + hClamped * 0.52;
      const warmTint = strata * 8;
      const idx = (py * size + px) * 4;

      aImg.data[idx] = Math.max(0, Math.min(255, Math.round(212 * shade + warmTint)));
      aImg.data[idx + 1] = Math.max(0, Math.min(255, Math.round(206 * shade + warmTint * 0.6)));
      aImg.data[idx + 2] = Math.max(0, Math.min(255, Math.round(196 * shade - warmTint * 0.4)));
      aImg.data[idx + 3] = 255;

      const bVal = Math.round(hClamped * 255);
      bImg.data[idx] = bVal;
      bImg.data[idx + 1] = bVal;
      bImg.data[idx + 2] = bVal;
      bImg.data[idx + 3] = 255;
    }
  }

  aCtx.putImageData(aImg, 0, 0);
  bCtx.putImageData(bImg, 0, 0);

  const map = new THREE.CanvasTexture(albedoCanvas);
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(10, 22);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;

  const bumpMap = new THREE.CanvasTexture(bumpCanvas);
  bumpMap.wrapS = THREE.RepeatWrapping;
  bumpMap.wrapT = THREE.RepeatWrapping;
  bumpMap.repeat.set(10, 22);

  return { map, bumpMap };
}

export function buildSandboxShaft(): SandboxShaftResult {
  const radialSegs = 96;
  const verticalSegs = 240;
  const shaftDepth = 120.0; // y = 0 down to y = -120, floorless

  const cols = radialSegs + 1;
  const rows = verticalSegs + 1;
  const vertCount = cols * rows;

  const positions = new Float32Array(vertCount * 3);
  const colors = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);

  // Base dark wet limestone #2a2824 in linear space
  const baseColor = new THREE.Color(0x2a2824);
  const paleCalcite = new THREE.Color(0x4b453b);
  const darkCrevice = new THREE.Color(0x0f100f);
  const tempColor = new THREE.Color();

  for (let r = 0; r < rows; r++) {
    const v = r / verticalSegs; // 0 at top (y=0), 1 at bottom (y=-120)
    const yBase = -v * shaftDepth;

    // Upper throat ~16m wide expanding smoothly below -24m toward a ~22m wide bottomless pit
    const funnelFlare = 1.0 / (1.0 + Math.exp(-(v - 0.22) * 14.0));
    const depthProfile = 8.0 + 3.0 * funnelFlare + Math.sin(v * Math.PI * 5.0) * 0.55;

    for (let c = 0; c < cols; c++) {
      const u = c / radialSegs;
      // Exact seam closure at c === radialSegs
      const theta = c === radialSegs ? 0 : u * Math.PI * 2;
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);

      // Elliptical karst cross-section elongated slightly along Z (~17m x 22m wide)
      const twist = theta + v * 1.4;
      const ellipse = 1.0 - 0.14 * Math.cos(twist * 2.0) + 0.05 * Math.sin(twist * 3.0 + 1.1);
      let radius = depthProfile * ellipse;

      // Sample seamless 3D noise on cylindrical surface coordinates
      const sx = cosT * 9.0;
      const sz = sinT * 9.0;

      // Large cavernous bulges & overhangs
      const macroNoise = fbm3D(sx * 0.09, yBase * 0.055, sz * 0.09, 3);
      // Horizontal limestone strata shelves (compressed vertically)
      const strataNoise = fbm3D(sx * 0.16 + 13.7, yBase * 0.28, sz * 0.16 - 5.2, 3);
      // Craggy fractured karst ridges
      const ridgeRaw = 1.0 - Math.abs(valueNoise3D(sx * 0.30 - 3.1, yBase * 0.20 + 7.4, sz * 0.30 + 9.2));
      const ridgeNoise = (ridgeRaw * ridgeRaw - 0.35) * 1.45;

      radius += macroNoise * 2.25 + strataNoise * 1.35 + ridgeNoise * 1.05;

      // Apply explicit sculpted ledges near top & upper/mid shaft
      let ledgeStrength = 0;
      for (let i = 0; i < LEDGES.length; i++) {
        const ledge = LEDGES[i]!;
        const dy = (yBase - ledge.y) / ledge.yHalfSpan;
        if (Math.abs(dy) >= 1.3) continue;
        const dt = angleDiff(theta, ledge.theta) / ledge.thetaHalfSpan;
        if (Math.abs(dt) >= 1.3) continue;

        const distSq = dy * dy + dt * dt;
        if (distSq < 1.69) {
          // Smooth asymmetric overhang profile (steeper undercut below, broader shelf above)
          const asymY = dy < 0 ? dy * 1.25 : dy * 0.88;
          const weight = Math.exp(-(asymY * asymY * 1.9 + dt * dt * 1.8));
          // Add craggy edge roughness to the ledge lip
          const edgeCrag = 0.85 + 0.3 * valueNoise3D(sx * 0.4, yBase * 0.4, sz * 0.4);
          const push = ledge.protrusion * weight * edgeCrag;
          radius -= push;
          ledgeStrength = Math.max(ledgeStrength, weight);
        }
      }

      // Guarantee open central abyssal drop (never encroach within 4.4m of the center axis)
      // so the diver starts cleanly in open water and looking straight down sees pure void
      radius = Math.max(4.4, Math.min(12.2, radius));

      // Subtle vertical displacement on strata overhangs (bounded so adjacent rings never cross)
      const yOffset = Math.max(-0.18, Math.min(0.18, strataNoise * 0.16 - ledgeStrength * 0.12));
      const y = r === 0 ? 0 : yBase + yOffset;

      const idx = r * cols + c;
      const p3 = idx * 3;
      positions[p3] = cosT * radius;
      positions[p3 + 1] = y;
      positions[p3 + 2] = sinT * radius;

      uvs[idx * 2] = u;
      uvs[idx * 2 + 1] = v;

      // Limestone vertex color variation: pale strata bands + recessed dark crevices
      const band = Math.max(0, Math.min(1, 0.5 + strataNoise * 0.75));
      const cavity = Math.max(0, Math.min(1, (radius - 7.5) * 0.16 - macroNoise * 0.35));
      tempColor.copy(baseColor).lerp(paleCalcite, band * 0.38);
      tempColor.lerp(darkCrevice, Math.max(0, Math.min(0.65, cavity * 0.55)));
      // Slight mineral darkening with extreme depth
      const depthDark = 1.0 - v * 0.22;
      colors[p3] = tempColor.r * depthDark;
      colors[p3 + 1] = tempColor.g * depthDark;
      colors[p3 + 2] = tempColor.b * depthDark;
    }
  }

  // Indexed inward-facing triangles
  const triCount = radialSegs * verticalSegs * 2;
  const indices = new Uint32Array(triCount * 3);
  let ptr = 0;

  for (let r = 0; r < verticalSegs; r++) {
    for (let c = 0; c < radialSegs; c++) {
      const a = r * cols + c;
      const b = (r + 1) * cols + c;
      const cIdx = r * cols + (c + 1);
      const d = (r + 1) * cols + (c + 1);

      // Inward-facing winding: (b - a) x (cIdx - a) points toward central axis (0, y, 0)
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

  // Stitch lighting normals smoothly across the radial seam (col 0 === col radialSegs)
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

  const { map, bumpMap } = createLimestoneTextures();

  const material = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    map,
    bumpMap,
    bumpScale: 0.28,
    roughness: 0.85,
    metalness: 0.0,
    side: THREE.FrontSide,
  });

  const shaftMesh = new THREE.Mesh(geometry, material);
  shaftMesh.name = 'SandboxLimestoneShaft';
  shaftMesh.receiveShadow = true;
  shaftMesh.castShadow = true;

  // Faint dark teal water surface disk at y = 0 (visible only dimly when looking up from upper shaft)
  const surfaceGeo = new THREE.CircleGeometry(10.5, 48);
  surfaceGeo.rotateX(Math.PI / 2); // face downward (-Y)
  const surfaceMat = new THREE.MeshBasicMaterial({
    color: 0x062026,
    transparent: true,
    opacity: 0.65,
    fog: true,
    depthWrite: false,
  });
  const surfaceMesh = new THREE.Mesh(surfaceGeo, surfaceMat);
  surfaceMesh.name = 'WaterSurfaceDisk';
  surfaceMesh.position.y = 0;

  const group = new THREE.Group();
  group.name = 'SandboxShaftRoot';
  group.add(shaftMesh);
  group.add(surfaceMesh);

  return { group, shaftMesh, surfaceMesh };
}
