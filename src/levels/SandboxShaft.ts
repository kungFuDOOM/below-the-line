import * as THREE from 'three';

export interface SandboxShaftResult {
  group: THREE.Group;
  shaftMesh: THREE.Mesh;
  siltFloorMesh: THREE.Mesh;
  surfaceMesh: THREE.Mesh;
  colliderMeshes: THREE.Mesh[];
  siltTeleportPos: THREE.Vector3;
  siltTeleportYaw: number;
  siltTeleportPitch: number;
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

// Sculpted overhanging limestone ledges & shelves along the near -X wall (theta ~ PI / -PI)
// and around the cavern so grazing torchlight carves dramatic relief & depth reference.
const LEDGES: RockLedge[] = [
  // Near -X / front-left curving wall ledges visible in Explore & plunging below in VoidDread
  { y: -19.0, theta: 2.95, yHalfSpan: 2.0, thetaHalfSpan: 0.44, protrusion: 2.6 },
  { y: -23.5, theta: -2.85, yHalfSpan: 1.9, thetaHalfSpan: 0.42, protrusion: 2.8 },
  { y: -26.8, theta: -2.55, yHalfSpan: 2.2, thetaHalfSpan: 0.46, protrusion: 3.1 },
  { y: -32.0, theta: -2.88, yHalfSpan: 2.5, thetaHalfSpan: 0.52, protrusion: 3.4 },
  { y: -39.5, theta: -2.65, yHalfSpan: 3.0, thetaHalfSpan: 0.56, protrusion: 3.6 },
  { y: -49.0, theta: -2.92, yHalfSpan: 3.6, thetaHalfSpan: 0.60, protrusion: 3.8 },
  // Distant / side cavern overhangs for exploration & TightTunnel pull-in
  { y: -14.0, theta: 0.75, yHalfSpan: 2.8, thetaHalfSpan: 0.65, protrusion: 3.6 },
  { y: -26.0, theta: 1.35, yHalfSpan: 3.0, thetaHalfSpan: 0.62, protrusion: 3.8 },
  { y: -38.0, theta: -0.95, yHalfSpan: 3.8, thetaHalfSpan: 0.72, protrusion: 3.6 },
  { y: -64.0, theta: 0.60, yHalfSpan: 5.0, thetaHalfSpan: 0.85, protrusion: 3.4 },
];

interface LimestoneMaps {
  map: THREE.CanvasTexture;
  normalMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
}

/**
 * Generates seamless 512x512 procedural limestone albedo, tangent-space normal map,
 * and wet-specular roughness map (0.52..0.74 variation) with strong horizontal strata.
 */
function createLimestoneTextures(): LimestoneMaps {
  const size = 512;
  const heights = new Float32Array(size * size);

  const albedoCanvas = document.createElement('canvas');
  albedoCanvas.width = size;
  albedoCanvas.height = size;
  const aCtx = albedoCanvas.getContext('2d')!;

  const normalCanvas = document.createElement('canvas');
  normalCanvas.width = size;
  normalCanvas.height = size;
  const nCtx = normalCanvas.getContext('2d')!;

  const roughCanvas = document.createElement('canvas');
  roughCanvas.width = size;
  roughCanvas.height = size;
  const rCtx = roughCanvas.getContext('2d')!;

  const aImg = aCtx.createImageData(size, size);
  const nImg = nCtx.createImageData(size, size);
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

      // Sedimentary horizontal bedding planes warped gently by low-freq noise
      const warp = valueNoise3D(cx * 1.6, cy * 1.6 + sy * 1.2, sx * 1.6) * 0.65;
      const strataWave = Math.sin(v * twoPi * 7.0 + warp * 2.4);
      const strataStep = Math.sin(v * twoPi * 14.0 + warp * 3.1) * 0.5 + 0.5;
      // Sharp horizontal fracture seams
      const seamRaw = Math.abs(Math.sin(v * twoPi * 5.0 + warp * 1.7));
      const crack = 1.0 - Math.min(1.0, seamRaw * 6.5);

      // Multi-octave rocky karst pitting & grain
      const macro = valueNoise3D(cx * 2.2 + 1.7, cy * 4.5 + sy * 3.5, sx * 2.2 - 0.9);
      const mid = valueNoise3D(cx * 5.5 + 4.1, cy * 8.2 + 1.3, sx * 5.5 + sy * 4.2);
      const fine = valueNoise3D(cx * 14.0 + sy * 6.0, cy * 14.0 - sx * 6.0, sx * 14.0 + cy * 6.0);
      const pit = Math.abs(valueNoise3D(cx * 9.5 - 2.3, sy * 11.5 + 6.1, sx * 9.5 + cy * 8.0));
      const verticalDrip = valueNoise3D(cx * 6.0 - 3.0, cy * 1.3 + 2.0, sx * 6.0 + 4.0);

      const h =
        0.5 +
        strataWave * 0.18 +
        (strataStep - 0.5) * 0.12 +
        macro * 0.15 +
        mid * 0.11 +
        fine * 0.06 -
        (1.0 - pit) * 0.11 -
        crack * 0.16;
      const hClamped = Math.max(0, Math.min(1, h));
      heights[py * size + px] = hClamped;

      const idx = (py * size + px) * 4;

      // Albedo: layered karst mineral tones (multiplied by dark wet limestone vertex colors)
      const bandShade = 0.72 + hClamped * 0.48 - crack * 0.18;
      const warmShift = strataWave * 12 + (strataStep - 0.5) * 8;
      const calcite = Math.max(0, verticalDrip - 0.25) * 24;
      aImg.data[idx] = Math.max(0, Math.min(255, Math.round(205 * bandShade + warmShift + calcite)));
      aImg.data[idx + 1] = Math.max(0, Math.min(255, Math.round(200 * bandShade + warmShift * 0.6 + calcite)));
      aImg.data[idx + 2] = Math.max(0, Math.min(255, Math.round(188 * bandShade - warmShift * 0.3 + calcite * 0.9)));
      aImg.data[idx + 3] = 255;

      // Wet specular roughness variation in [0.54..0.72]: slick wet mineral faces vs gritty crevices
      const wetFilm = 0.5 + 0.5 * verticalDrip;
      const roughVal = 0.70 - hClamped * 0.10 - wetFilm * 0.08 + crack * 0.08;
      const rByte = Math.max(134, Math.min(194, Math.round(roughVal * 255)));
      rImg.data[idx] = rByte;
      rImg.data[idx + 1] = rByte;
      rImg.data[idx + 2] = rByte;
      rImg.data[idx + 3] = 255;
    }
  }

  // Sobel tangent-space normal map from heightfield (smooth karst relief without noisy black speckles)
  const strength = 3.1;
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
  map.repeat.set(12, 19);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;

  const normalMap = new THREE.CanvasTexture(normalCanvas);
  normalMap.wrapS = THREE.RepeatWrapping;
  normalMap.wrapT = THREE.RepeatWrapping;
  normalMap.repeat.set(12, 19);
  normalMap.anisotropy = 4;

  const roughnessMap = new THREE.CanvasTexture(roughCanvas);
  roughnessMap.wrapS = THREE.RepeatWrapping;
  roughnessMap.wrapT = THREE.RepeatWrapping;
  roughnessMap.repeat.set(12, 19);
  roughnessMap.anisotropy = 4;

  return { map, normalMap, roughnessMap };
}

export function buildSandboxShaft(): SandboxShaftResult {
  const radialSegs = 112;
  const verticalSegs = 260;
  const shaftDepth = 135.0; // y = 0 down to y = -135m, completely floorless

  const cols = radialSegs + 1;
  const rows = verticalSegs + 1;
  const vertCount = cols * rows;

  const positions = new Float32Array(vertCount * 3);
  const colors = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);

  // Wet dark karst limestone palette (tuned for zero-ambient grazing torchlight + FogExp2 black)
  const baseColor = new THREE.Color(0x47433a);
  const paleStrata = new THREE.Color(0x827866);
  const darkCrevice = new THREE.Color(0x141615);
  const tempColor = new THREE.Color();

  for (let r = 0; r < rows; r++) {
    const v = r / verticalSegs; // 0 at surface (y=0), 1 at bottom (y=-135)
    const yBase = -v * shaftDepth;

    // Vast elliptical karst shaft: ~26m x 50m around -25m, flaring into a 38m x 60m bottomless abyss below -34m
    const funnelFlare = 1.0 / (1.0 + Math.exp(-(v - 0.27) * 10.0));
    const rxBase = 13.0 + 6.4 * funnelFlare + Math.sin(v * Math.PI * 4.5) * 0.55;
    const rzBase = 24.5 + 6.0 * funnelFlare + Math.cos(v * Math.PI * 3.5) * 0.7;

    for (let c = 0; c < cols; c++) {
      const u = c / radialSegs;
      const theta = c === radialSegs ? 0 : u * Math.PI * 2;
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);

      // Base elliptical perimeter point before multi-octave karst displacement
      const baseX = cosT * rxBase;
      const baseZ = sinT * rzBase;
      const baseR = Math.hypot(baseX, baseZ);
      const nxOut = baseX / baseR;
      const nzOut = baseZ / baseR;

      // Seamless 3D coordinates for rock displacement
      const sx = nxOut * 14.0;
      const sz = nzOut * 14.0;

      // 1) Large cavernous undulations
      const macroNoise = fbm3D(sx * 0.085, yBase * 0.048, sz * 0.085, 4);
      // 2) Prominent horizontal sedimentary strata shelves (stepped horizontal ledges)
      const strataWarp = fbm3D(sx * 0.12 + 5.1, yBase * 0.07, sz * 0.12 - 3.7, 2) * 1.4;
      const strataBand = Math.sin(yBase * 0.92 + strataWarp) * 0.65 + Math.sin(yBase * 2.15 + strataWarp * 1.4) * 0.35;
      const strataNoise = fbm3D(sx * 0.15 + 13.7, yBase * 0.34, sz * 0.15 - 5.2, 3);
      // 3) Sharp fractured karst ridges & crevices
      const ridgeRaw = 1.0 - Math.abs(valueNoise3D(sx * 0.26 - 3.1, yBase * 0.18 + 7.4, sz * 0.26 + 9.2));
      const ridgeNoise = (ridgeRaw * ridgeRaw - 0.36) * 1.75;
      // 4) Fine craggy relief
      const fineCrag = valueNoise3D(sx * 0.52 + 2.3, yBase * 0.55 - 4.1, sz * 0.52 + 1.8) * 0.42;

      let displacement =
        macroNoise * 2.4 +
        strataBand * 0.85 +
        strataNoise * 1.35 +
        ridgeNoise * 1.15 +
        fineCrag;

      // Sculpted overhanging rock ledges
      let ledgeStrength = 0;
      for (let i = 0; i < LEDGES.length; i++) {
        const ledge = LEDGES[i]!;
        const dy = (yBase - ledge.y) / ledge.yHalfSpan;
        if (Math.abs(dy) >= 1.35) continue;
        const dt = angleDiff(theta, ledge.theta) / ledge.thetaHalfSpan;
        if (Math.abs(dt) >= 1.35) continue;

        const distSq = dy * dy + dt * dt;
        if (distSq < 1.82) {
          const asymY = dy < 0 ? dy * 1.35 : dy * 0.82;
          const weight = Math.exp(-(asymY * asymY * 1.85 + dt * dt * 1.75));
          const edgeCrag = 0.82 + 0.35 * valueNoise3D(sx * 0.38, yBase * 0.42, sz * 0.38);
          displacement -= ledge.protrusion * weight * edgeCrag;
          ledgeStrength = Math.max(ledgeStrength, weight);
        }
      }

      // Keep spawn corridor around (-9.8, -25, +6) cleanly unobstructed (~3.1m-4.0m off the -X wall)
      const pxRaw = baseX + nxOut * displacement;
      const pzRaw = baseZ + nzOut * displacement;
      const dxSpawn = pxRaw - -9.8;
      const dzSpawn = pzRaw - 6.0;
      const dySpawn = (yBase - -25.0) * 0.45;
      const distToSpawn = Math.hypot(dxSpawn, dySpawn, dzSpawn);
      let finalX = pxRaw;
      let finalZ = pzRaw;
      if (distToSpawn < 3.15) {
        const pushOut = 3.15 - distToSpawn;
        finalX += nxOut * pushOut;
        finalZ += nzOut * pushOut;
      }

      // Clamp inner void radius so center chasm always remains wide and bottomless
      const finalR = Math.hypot(finalX, finalZ);
      if (finalR < 9.5) {
        const scale = 9.5 / Math.max(0.001, finalR);
        finalX *= scale;
        finalZ *= scale;
      }

      // Subtle vertical bedding-plane shift (bounded so rings never fold)
      const yOffset = Math.max(-0.20, Math.min(0.20, strataBand * 0.14 - ledgeStrength * 0.14));
      const y = r === 0 ? 0 : yBase + yOffset;

      const idx = r * cols + c;
      const p3 = idx * 3;
      positions[p3] = finalX;
      positions[p3 + 1] = y;
      positions[p3 + 2] = finalZ;

      uvs[idx * 2] = u;
      uvs[idx * 2 + 1] = v;

      // Distinct horizontal sedimentary color banding + dark recessed fissures
      const band = Math.max(0, Math.min(1, 0.5 + strataBand * 0.45 + strataNoise * 0.4));
      const crevice = Math.max(0, Math.min(1, (-ridgeNoise * 0.38) + Math.max(0, displacement * 0.12)));
      tempColor.copy(baseColor).lerp(paleStrata, band * 0.52);
      tempColor.lerp(darkCrevice, Math.max(0, Math.min(0.7, crevice * 0.65)));
      const depthDark = 1.0 - v * 0.18;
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

  // Stitch normals smoothly across radial seam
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

  const { map, normalMap, roughnessMap } = createLimestoneTextures();

  const material = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    map,
    normalMap,
    normalScale: new THREE.Vector2(1.18, 1.18),
    roughnessMap,
    roughness: 1.0, // roughnessMap modulates directly into wet limestone range ~0.54..0.72
    metalness: 0.05,
    side: THREE.FrontSide,
  });

  const shaftMesh = new THREE.Mesh(geometry, material);
  shaftMesh.name = 'SandboxLimestoneShaft';
  shaftMesh.receiveShadow = true;
  shaftMesh.castShadow = true;

  // Faint dark teal water surface disk at y = 0 (far above -25m spawn; fades out via FogExp2)
  const surfaceGeo = new THREE.CircleGeometry(26.0, 48);
  surfaceGeo.rotateX(Math.PI / 2);
  const surfaceMat = new THREE.MeshBasicMaterial({
    color: 0x051c22,
    transparent: true,
    opacity: 0.55,
    fog: true,
    depthWrite: false,
  });
  const surfaceMesh = new THREE.Mesh(surfaceGeo, surfaceMat);
  surfaceMesh.name = 'WaterSurfaceDisk';
  surfaceMesh.position.y = 0;

  const group = new THREE.Group();
  group.name = 'SandboxShaftRoot';
  group.add(shaftMesh);

  // Modest sediment-covered karst ledge tucked against the +X wall (~y = -28.2m, z = -3..+11m)
  // Completely outside initial Explore & VoidDread spawn sightlines so the abyss drop-off stays #000000.
  const siltFloorMesh = buildSiltLedgeMesh();
  group.add(siltFloorMesh);

  group.add(surfaceMesh);

  // Ideal hover pose ~1.30m above the silt terrace, facing +Z slightly toward the +X wall
  // with the camera over the right shoulder (-X, open abyss side) so kicking fins sweep right over mud.
  const siltTeleportPos = new THREE.Vector3(10.25, -26.82, 0.15);
  const siltTeleportYaw = Math.PI + 0.15;
  const siltTeleportPitch = -0.10;

  return {
    group,
    shaftMesh,
    siltFloorMesh,
    surfaceMesh,
    colliderMeshes: [shaftMesh, siltFloorMesh],
    siltTeleportPos,
    siltTeleportYaw,
    siltTeleportPitch,
  };
}

function createSiltTextures(): {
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

      // Undulating cave-floor silt current ripples + muddy depressions + granular clay floc & buried pebbles
      const warp = valueNoise3D(cx * 1.9, cy * 1.9 + sy * 1.3, sx * 1.9) * 0.85;
      const rippleWave = Math.sin((u * 3.0 + v * 5.0) * twoPi + warp * 2.8);
      // Asymmetric sand/silt ripple crest (steeper lee face so torchlight carves unmistakable floor relief)
      const rippleCrest = Math.pow(rippleWave * 0.5 + 0.5, 1.35);
      const macroMound = valueNoise3D(cx * 2.4 + 4.1, cy * 2.4 - 1.7, sx * 2.4 + sy * 1.8);
      const mudPit = valueNoise3D(cx * 5.8 - 2.3, cy * 5.8 + sx * 2.1, sx * 5.8 + 3.4);
      const floc = valueNoise3D(cx * 11.0 + 3.1, cy * 11.0 - sx * 3.4, sx * 11.0 + sy * 3.1);
      const fineGrain = valueNoise3D(cx * 24.0 - sy * 8.0, cy * 24.0 + sx * 8.0, sx * 24.0);
      // Occasional small sunken karst pebbles/clods emerging from settled silt
      const clodRaw = Math.max(0, valueNoise3D(cx * 9.0 + 7.2, cy * 9.0 - 4.5, sx * 9.0 + 1.9) - 0.52) * 2.1;
      const clod = clodRaw * clodRaw;

      const h = Math.max(
        0,
        Math.min(
          1,
          0.46 +
            (rippleCrest - 0.45) * 0.30 +
            macroMound * 0.16 +
            mudPit * 0.12 +
            floc * 0.08 +
            fineGrain * 0.04 +
            clod * 0.22
        )
      );
      heights[py * size + px] = h;

      const idx = (py * size + px) * 4;
      // Rich dark wet cave mud/silt palette: dark humic hollows, muted dusty ochre-brown ripple crests,
      // darker mineral clods — calibrated so close High-beam torchlight reads as dark wet mud without blowing out
      const troughAO = 0.40 + h * 0.58;
      const crestDust = Math.max(0, rippleCrest - 0.55) * 14;
      const clodDarken = 1.0 - Math.min(0.48, clod * 0.68);
      aImg.data[idx] = Math.max(0, Math.min(255, Math.round((62 * troughAO + crestDust + floc * 7) * clodDarken)));
      aImg.data[idx + 1] = Math.max(0, Math.min(255, Math.round((54 * troughAO + crestDust * 0.88 + floc * 5) * clodDarken)));
      aImg.data[idx + 2] = Math.max(0, Math.min(255, Math.round((41 * troughAO + crestDust * 0.70 + floc * 3) * clodDarken)));
      aImg.data[idx + 3] = 255;

      // Matte fine powdery silt (0.91..0.98), slightly less rough on damp embedded pebbles (0.80)
      const roughVal = Math.max(0.78, Math.min(0.98, 0.96 - clod * 0.16 - (1.0 - h) * 0.04));
      const rByte = Math.round(roughVal * 255);
      rImg.data[idx] = rByte;
      rImg.data[idx + 1] = rByte;
      rImg.data[idx + 2] = rByte;
      rImg.data[idx + 3] = 255;
    }
  }

  const strength = 3.8;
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
  map.repeat.set(5, 7);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;

  const normalMap = new THREE.CanvasTexture(normalCanvas);
  normalMap.wrapS = THREE.RepeatWrapping;
  normalMap.wrapT = THREE.RepeatWrapping;
  normalMap.repeat.set(5, 7);
  normalMap.anisotropy = 4;

  const roughnessMap = new THREE.CanvasTexture(roughCanvas);
  roughnessMap.wrapS = THREE.RepeatWrapping;
  roughnessMap.wrapT = THREE.RepeatWrapping;
  roughnessMap.repeat.set(5, 7);
  roughnessMap.anisotropy = 4;

  return { map, normalMap, roughnessMap };
}

/**
 * Sculpted sediment-draped karst shelf embedded cleanly into the +X shaft wall around y = -28.2m.
 * Top surface is thick powdery silt (roughness ~0.95) with organic mud dunes, current ripples,
 * and dark buried karst rock ribs; outer edge drops sharply into the #000000 chasm.
 */
function buildSiltLedgeMesh(): THREE.Mesh {
  const segX = 48;
  const segZ = 56;
  const minX = 6.8;
  const maxX = 18.8; // Extends deep behind the +X shaft wall so there is never an open seam
  const minZ = -4.2;
  const maxZ = 12.2;
  const baseTopY = -28.2;

  const cols = segX + 1;
  const rows = segZ + 1;
  const vertCount = cols * rows;

  const positions = new Float32Array(vertCount * 3);
  const colors = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);

  const siltLight = new THREE.Color(0x3a3227);
  const siltDark = new THREE.Color(0x13100c);
  const rockRib = new THREE.Color(0x151614);
  const edgeRock = new THREE.Color(0x0d0e0d);
  const tmpCol = new THREE.Color();

  for (let rz = 0; rz < rows; rz++) {
    const v = rz / segZ; // 0..1 along Z
    const z = lerp(minZ, maxZ, v);
    const zNorm = (v - 0.5) * 2.0; // -1..1

    // Organic curved drop-off lip along Z (bulges out farthest near z = +4, tucks back into wall at ends)
    const zCurve = Math.max(0, 1.0 - zNorm * zNorm);
    const lipWave = valueNoise3D(z * 0.24, 1.7, 3.1) * 0.85;
    const lipX = lerp(14.5, minX + 0.6, Math.pow(zCurve, 0.55)) + lipWave * zCurve;

    for (let cx = 0; cx < cols; cx++) {
      const u = cx / segX; // 0 = outer chasm lip, 1 = anchored deep in +X wall
      const x = lerp(lipX, maxX, u);

      // Smooth undulating silt floor across the terrace, rolling sharply downward at the outer lip (u -> 0)
      // and at the Z ends (|zNorm| -> 1) to form a natural rock-and-silt shelf with zero sharp floating plane edge
      const lipDrop = u < 0.16 ? Math.pow((0.16 - u) / 0.16, 1.8) * 3.6 : 0;
      const endMargin = Math.max(0, Math.abs(zNorm) - 0.78) / 0.22;
      const endDrop = endMargin * endMargin * 3.2;

      // Macro mud banks, transverse sediment ripples, and low half-buried limestone cobble ribs
      const dune =
        fbm3D(x * 0.30 + 4.2, -28.0 * 0.1, z * 0.26 - 1.9, 3) * 0.42 +
        Math.sin(z * 1.45 + x * 0.55 + valueNoise3D(x * 0.45, 0.7, z * 0.45) * 1.6) * 0.11 +
        valueNoise3D(x * 0.95, 2.3, z * 0.95) * 0.10;
      const rockBumpRaw = Math.max(0, valueNoise3D(x * 0.58 - 2.1, 3.4, z * 0.52 + 1.2) - 0.32) / 0.68;
      const rockBump = rockBumpRaw * rockBumpRaw * 0.38;

      // Slight gentle bank rising up toward the limestone wall
      const wallBank = Math.pow(Math.max(0, u - 0.45) / 0.55, 1.6) * 0.78;
      const y = baseTopY + dune + rockBump + wallBank - lipDrop - endDrop;

      const idx = rz * cols + cx;
      const p3 = idx * 3;
      positions[p3] = x;
      positions[p3 + 1] = y;
      positions[p3 + 2] = z;

      uvs[idx * 2] = (x - minX) / (maxX - minX);
      uvs[idx * 2 + 1] = (z - minZ) / (maxZ - minZ);

      // Powdery ochre-grey silt across banks, darker damp mud in hollows, dark stone on protruding ribs & lip
      const flatMask = Math.max(0, Math.min(1, (u - 0.06) / 0.18)) * (1.0 - endMargin * 0.8);
      const siltVar = Math.max(0, Math.min(1, 0.48 + dune * 1.05));
      tmpCol.copy(siltDark).lerp(siltLight, siltVar);
      tmpCol.lerp(rockRib, Math.min(0.75, rockBumpRaw * 0.9));
      tmpCol.lerp(edgeRock, 1.0 - flatMask);
      colors[p3] = tmpCol.r;
      colors[p3 + 1] = tmpCol.g;
      colors[p3 + 2] = tmpCol.b;
    }
  }

  const triCount = segX * segZ * 2;
  const indices = new Uint32Array(triCount * 3);
  let ptr = 0;
  for (let rz = 0; rz < segZ; rz++) {
    for (let cx = 0; cx < segX; cx++) {
      const a = rz * cols + cx;
      const b = (rz + 1) * cols + cx;
      const c = rz * cols + (cx + 1);
      const d = (rz + 1) * cols + (cx + 1);
      // Upward-facing (+Y) winding
      indices[ptr++] = a;
      indices[ptr++] = b;
      indices[ptr++] = c;
      indices[ptr++] = b;
      indices[ptr++] = d;
      indices[ptr++] = c;
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  geo.computeVertexNormals();

  const { map, normalMap, roughnessMap } = createSiltTextures();
  const mat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    map,
    normalMap,
    normalScale: new THREE.Vector2(1.45, 1.45),
    roughnessMap,
    roughness: 1.0, // roughnessMap modulates into matte cave mud 0.80..0.98
    metalness: 0.0,
    side: THREE.FrontSide,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'SandboxSiltFloorLedge';
  mesh.userData.siltFloor = true;
  mesh.receiveShadow = true;
  mesh.castShadow = false;
  return mesh;
}
