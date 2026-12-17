import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { CaveCollider } from '../core/CaveCollider';
import type { LeftArmIkMode } from '../character/DiverAnimator';

const ROPE_RADIUS = 0.0115;
const VERLET_NODES = 22;
const VERLET_RADIAL_SEGS = 6;
const VERLET_CONSTRAINT_ITERS = 6;
const ROPE_GRIP_MAX_DIST = 1.55;
const WALL_SEARCH_MAX_DIST = 1.85;
const FRAY_DISCOVER_DIST = 1.25;

export interface TactileGripResult {
  mode: LeftArmIkMode;
  targetWorld: THREE.Vector3;
  upHintWorld: THREE.Vector3;
  distToLine: number;
  nearFrayedEnd: boolean;
}

/**
 * Builds a single triangular cave-diving directional exit arrow (line marker)
 * pointing along +Y (reoriented per-instance to point along the exit tangent).
 */
function buildExitArrowGeometry(): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(0, 0.056);       // Sharp exit-pointing tip (+Y)
  shape.lineTo(0.025, -0.044);  // Right barb
  shape.lineTo(0.008, -0.030);  // Right notch
  shape.lineTo(0.008, -0.046);  // Tail right
  shape.lineTo(-0.008, -0.046); // Tail left
  shape.lineTo(-0.008, -0.030); // Left notch
  shape.lineTo(-0.025, -0.044); // Left barb
  shape.closePath();

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: 0.012,
    bevelEnabled: true,
    bevelThickness: 0.0022,
    bevelSize: 0.0018,
    bevelSegments: 2,
  });
  geo.translate(0, 0, -0.006);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Builds a splayed cluster of unraveled nylon rope strands at the snapped tip
 * (local +Z = rope tail direction pointing outward from the severed knot).
 */
function buildFrayedFibersGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];

  const toClean = (g: THREE.BufferGeometry): THREE.BufferGeometry => {
    const nonIdx = g.index ? g.toNonIndexed() : g;
    if (nonIdx !== g) g.dispose();
    if (!nonIdx.getAttribute('normal')) nonIdx.computeVertexNormals();
    if (!nonIdx.getAttribute('uv')) {
      const c = nonIdx.getAttribute('position').count;
      nonIdx.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(c * 2), 2));
    }
    return nonIdx;
  };

  // Swollen frayed collar right at the sever point
  const collar = new THREE.CylinderGeometry(0.016, 0.012, 0.038, 8);
  collar.rotateX(Math.PI / 2);
  collar.translate(0, 0, 0.012);
  parts.push(toClean(collar));

  // 14 curved splaying frayed strands fanning outward in 3D
  const strandCount = 14;
  for (let i = 0; i < strandCount; i++) {
    const ring = i < 6 ? 0 : 1;
    const angle = (i / (ring === 0 ? 6 : 8)) * Math.PI * 2 + ring * 0.42;
    const spread = ring === 0 ? 0.045 + (i % 3) * 0.014 : 0.095 + (i % 4) * 0.020;
    const len = ring === 0 ? 0.145 + (i % 3) * 0.022 : 0.115 + (i % 3) * 0.024;
    const curl = ((i % 2) * 2 - 1) * 0.026;

    const dx = Math.cos(angle);
    const dy = Math.sin(angle);
    const tx = -dy;
    const ty = dx;

    const p0 = new THREE.Vector3(dx * 0.006, dy * 0.006, 0.015);
    const p1 = new THREE.Vector3(dx * spread * 0.45 + tx * curl * 0.4, dy * spread * 0.45 + ty * curl * 0.4, len * 0.42);
    const p2 = new THREE.Vector3(dx * spread + tx * curl, dy * spread + ty * curl, len * 0.78);
    const p3 = new THREE.Vector3(
      dx * (spread * 1.32) - tx * curl * 0.5,
      dy * (spread * 1.32) - ty * curl * 0.5,
      len
    );
    const curve = new THREE.CatmullRomCurve3([p0, p1, p2, p3]);
    const strandRadius = ring === 0 ? 0.0036 : 0.0028;
    const tube = new THREE.TubeGeometry(curve, 7, strandRadius, 5, false);
    parts.push(toClean(tube));
  }

  const merged = mergeGeometries(parts, false);
  for (let i = 0; i < parts.length; i++) parts[i]!.dispose();
  if (!merged) throw new Error('Failed to merge frayed rope fibers');
  return merged;
}

/**
 * Level 2 (Jiudan North) GuideLineSystem:
 * - Permanent white braided TubeGeometry along CatmullRomCurve3 down to 525 ft (-160 m)
 * - Instanced directional exit arrows pointing UP toward exit (1 draw call)
 * - Temporary reel tie-off pushing 13 ft past 525 ft to 538 ft (-164 m)
 * - Verlet-simulated rope snap event with dynamic tubular geometry & splayed frayed fibers
 * - Left-hand IK rope grip & tactile wall-search palm-drag queries
 */
export class GuideLineSystem {
  public readonly group = new THREE.Group();
  public readonly permanentCurve: THREE.CatmullRomCurve3;
  public readonly snapPointWorld = new THREE.Vector3();
  public readonly tieOffPointWorld = new THREE.Vector3();
  public readonly reelEndPointWorld = new THREE.Vector3();

  public ropeSnapped = false;
  public frayedEndFound = false;
  public reelDeployed = false;

  // Meshes (minimal draw calls: 1 intact rope + 1 dynamic verlet tail + 1 instanced arrows + 1 frayed tip + 1 reel)
  private readonly intactRopeMesh: THREE.Mesh;
  private readonly dynamicTailMesh: THREE.Mesh;
  private readonly frayedEndMesh: THREE.Mesh;
  private readonly exitArrowsMesh: THREE.InstancedMesh;
  private readonly reelMesh: THREE.Mesh;

  // Dense lookup table along intact permanent curve for fast zero-GC nearest-point queries
  private readonly sampleCount = 320;
  private readonly samplePoints: THREE.Vector3[] = [];
  private readonly sampleTangents: THREE.Vector3[] = [];
  private readonly sampleTs: Float32Array;
  private readonly snapT: number;

  // Verlet chain for the snapped dangling tail (pinned at node 0, free dangling tip at node N-1)
  private readonly vPos: THREE.Vector3[] = [];
  private readonly vPrev: THREE.Vector3[] = [];
  private readonly vRestPos: THREE.Vector3[] = [];
  private readonly vSegLen: number;
  private readonly dynamicPosArr: Float32Array;
  private readonly dynamicNormArr: Float32Array;
  private readonly dynamicGeo: THREE.BufferGeometry;

  private elapsed = 0;

  // Scratch math (zero per-frame heap allocations)
  private readonly tmpVecA = new THREE.Vector3();
  private readonly tmpVecB = new THREE.Vector3();
  private readonly tmpVecC = new THREE.Vector3();
  private readonly tmpTan = new THREE.Vector3();
  private readonly tmpNorm = new THREE.Vector3();
  private readonly tmpBinorm = new THREE.Vector3();
  private readonly tmpUp = new THREE.Vector3(0, 1, 0);
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpUnitZ = new THREE.Vector3(0, 0, 1);
  private readonly rayOrigin = new THREE.Vector3();
  private readonly rayDir = new THREE.Vector3();

  public readonly tactileResult: TactileGripResult = {
    mode: 'normal',
    targetWorld: new THREE.Vector3(),
    upHintWorld: new THREE.Vector3(0, 1, 0),
    distToLine: Infinity,
    nearFrayedEnd: false,
  };

  constructor(
    guideControlPoints: THREE.Vector3[],
    reelEndPoint: THREE.Vector3,
    snapDepthMeters = -156.6
  ) {
    this.group.name = 'JiudanGuideLineSystem';
    this.permanentCurve = new THREE.CatmullRomCurve3(guideControlPoints, false, 'centripetal', 0.4);
    this.tieOffPointWorld.copy(this.permanentCurve.getPoint(1.0));
    this.reelEndPointWorld.copy(reelEndPoint);

    // Pre-sample curve for fast nearest-point & depth lookup
    this.sampleTs = new Float32Array(this.sampleCount);
    let foundSnapT = 0.965;
    for (let i = 0; i < this.sampleCount; i++) {
      const t = i / (this.sampleCount - 1);
      this.sampleTs[i] = t;
      const pt = this.permanentCurve.getPoint(t);
      const tan = this.permanentCurve.getTangent(t).normalize();
      this.samplePoints.push(pt);
      this.sampleTangents.push(tan);
      if (pt.y <= snapDepthMeters && foundSnapT === 0.965) {
        foundSnapT = t;
      }
    }
    this.snapT = THREE.MathUtils.clamp(foundSnapT, 0.90, 0.982);
    this.permanentCurve.getPoint(this.snapT, this.snapPointWorld);

    // Shared crisp white braided nylon rope material (bright under torchlight, fades cleanly into 2m murk fog)
    const ropeMat = new THREE.MeshStandardMaterial({
      color: 0xf4f6f0,
      roughness: 0.72,
      metalness: 0.02,
      emissive: new THREE.Color(0x1e221d),
      emissiveIntensity: 0.32,
    });

    // 1. Intact upper permanent line (t = 0 .. snapT) — 1 draw call
    const intactPts: THREE.Vector3[] = [];
    const intactSteps = 180;
    for (let i = 0; i <= intactSteps; i++) {
      intactPts.push(this.permanentCurve.getPoint((i / intactSteps) * this.snapT));
    }
    const intactCurve = new THREE.CatmullRomCurve3(intactPts);
    const intactGeo = new THREE.TubeGeometry(intactCurve, 220, ROPE_RADIUS, 7, false);
    this.intactRopeMesh = new THREE.Mesh(intactGeo, ropeMat);
    this.intactRopeMesh.name = 'PermanentWhiteGuideLine';
    this.intactRopeMesh.castShadow = false;
    this.intactRopeMesh.receiveShadow = false;
    this.group.add(this.intactRopeMesh);

    // 2. Dynamic lower tail (t = snapT .. 1.0, ~3.4m) — turns into live Verlet chain on snap! (1 draw call)
    let totalTailLen = 0;
    for (let i = 0; i < VERLET_NODES; i++) {
      const u = i / (VERLET_NODES - 1);
      const t = THREE.MathUtils.lerp(this.snapT, 1.0, u);
      const p = this.permanentCurve.getPoint(t);
      this.vRestPos.push(p.clone());
      this.vPos.push(p.clone());
      this.vPrev.push(p.clone());
      if (i > 0) {
        totalTailLen += p.distanceTo(this.vRestPos[i - 1]!);
      }
    }
    this.vSegLen = Math.max(0.06, totalTailLen / (VERLET_NODES - 1));

    const ringVerts = VERLET_RADIAL_SEGS + 1;
    const vertCount = VERLET_NODES * ringVerts;
    this.dynamicPosArr = new Float32Array(vertCount * 3);
    this.dynamicNormArr = new Float32Array(vertCount * 3);
    const indices: number[] = [];
    for (let r = 0; r < VERLET_NODES - 1; r++) {
      for (let c = 0; c < VERLET_RADIAL_SEGS; c++) {
        const a = r * ringVerts + c;
        const b = (r + 1) * ringVerts + c;
        const cIdx = r * ringVerts + (c + 1);
        const d = (r + 1) * ringVerts + (c + 1);
        indices.push(a, b, cIdx, b, d, cIdx);
      }
    }
    this.dynamicGeo = new THREE.BufferGeometry();
    this.dynamicGeo.setAttribute('position', new THREE.BufferAttribute(this.dynamicPosArr, 3));
    this.dynamicGeo.setAttribute('normal', new THREE.BufferAttribute(this.dynamicNormArr, 3));
    this.dynamicGeo.setIndex(indices);
    this.rebuildDynamicTubeGeometry();

    this.dynamicTailMesh = new THREE.Mesh(this.dynamicGeo, ropeMat);
    this.dynamicTailMesh.name = 'SnappedVerletRopeTail';
    this.dynamicTailMesh.frustumCulled = false;
    this.group.add(this.dynamicTailMesh);

    // 3. Splayed frayed fibers at the snapped tip (1 draw call, visible only after snap)
    const frayGeo = buildFrayedFibersGeometry();
    const frayMat = new THREE.MeshStandardMaterial({
      color: 0xf8faf4,
      roughness: 0.82,
      metalness: 0.0,
      emissive: new THREE.Color(0x2c3028),
      emissiveIntensity: 0.45,
    });
    this.frayedEndMesh = new THREE.Mesh(frayGeo, frayMat);
    this.frayedEndMesh.name = 'SnappedFrayedRopeEnd';
    this.frayedEndMesh.visible = false;
    this.group.add(this.frayedEndMesh);

    // 4. Instanced directional exit arrows pointing UP toward exit (1 draw call)
    const arrowGeo = buildExitArrowGeometry();
    const arrowMat = new THREE.MeshStandardMaterial({
      color: 0xf6f3e2,
      roughness: 0.48,
      metalness: 0.04,
      emissive: new THREE.Color(0x22241a),
      emissiveIntensity: 0.28,
    });
    const arrowDepths = [
      -20, -32, -45, -56.2, -57.8, -66, -74.2, -75.8, -83, -89.5, -96, -104, -112, -118.8, -121.0,
      -127, -133.5, -137.0, -143, -149, -154.5, -156.1,
    ];
    this.exitArrowsMesh = new THREE.InstancedMesh(arrowGeo, arrowMat, arrowDepths.length);
    this.exitArrowsMesh.name = 'GuideLineExitArrows';
    const upAxis = new THREE.Vector3(0, 1, 0);
    const arrowPos = new THREE.Vector3();
    const arrowTan = new THREE.Vector3();
    const exitDir = new THREE.Vector3();
    const arrowMat4 = new THREE.Matrix4();
    const arrowQuat = new THREE.Quaternion();
    const arrowScale = new THREE.Vector3(1, 1, 1);

    for (let i = 0; i < arrowDepths.length; i++) {
      this.getPointAtDepth(arrowDepths[i]!, arrowPos, arrowTan);
      // permanentCurve descends as t increases, so -arrowTan points UP toward the exit
      exitDir.copy(arrowTan).negate().normalize();
      arrowQuat.setFromUnitVectors(upAxis, exitDir);
      arrowMat4.compose(arrowPos, arrowQuat, arrowScale);
      this.exitArrowsMesh.setMatrixAt(i, arrowMat4);
    }
    this.exitArrowsMesh.instanceMatrix.needsUpdate = true;
    this.group.add(this.exitArrowsMesh);

    // 5. Temporary reel tie-off + jump line pushing 13 ft (4m) past 525 ft to 538 ft (1 draw call)
    const reelParts: THREE.BufferGeometry[] = [];
    const toCleanReel = (g: THREE.BufferGeometry): THREE.BufferGeometry => {
      const nonIdx = g.index ? g.toNonIndexed() : g;
      if (nonIdx !== g) g.dispose();
      if (!nonIdx.getAttribute('normal')) nonIdx.computeVertexNormals();
      if (!nonIdx.getAttribute('uv')) {
        const c = nonIdx.getAttribute('position').count;
        nonIdx.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(c * 2), 2));
      }
      return nonIdx;
    };

    const reelMid = new THREE.Vector3().lerpVectors(this.tieOffPointWorld, this.reelEndPointWorld, 0.5);
    reelMid.x += 0.22;
    reelMid.z -= 0.16;
    const reelCurve = new THREE.CatmullRomCurve3([
      this.tieOffPointWorld.clone(),
      reelMid,
      this.reelEndPointWorld.clone(),
    ]);
    reelParts.push(toCleanReel(new THREE.TubeGeometry(reelCurve, 28, 0.008, 6, false)));

    // Small technical cave reel spool clipped at the 538 ft turnaround
    const spool = new THREE.CylinderGeometry(0.068, 0.068, 0.044, 14);
    spool.rotateZ(Math.PI / 2);
    spool.translate(this.reelEndPointWorld.x, this.reelEndPointWorld.y, this.reelEndPointWorld.z);
    reelParts.push(toCleanReel(spool));

    const mergedReel = mergeGeometries(reelParts, false);
    for (let i = 0; i < reelParts.length; i++) reelParts[i]!.dispose();
    if (!mergedReel) throw new Error('Failed to merge temporary reel geometry');
    const reelMat = new THREE.MeshStandardMaterial({
      color: 0xe6e4d5,
      roughness: 0.65,
      metalness: 0.08,
      emissive: new THREE.Color(0x1b1d17),
      emissiveIntensity: 0.25,
    });
    this.reelMesh = new THREE.Mesh(mergedReel, reelMat);
    this.reelMesh.name = 'TemporaryReelTieOff';
    this.reelMesh.visible = false;
    this.group.add(this.reelMesh);
  }

  /**
   * Look up position & downward tangent on the permanent white guide line at a given depth Y (meters).
   */
  public getPointAtDepth(
    targetY: number,
    outPos: THREE.Vector3,
    outDownTangent?: THREE.Vector3
  ): number {
    let bestIdx = 0;
    let bestErr = Infinity;
    for (let i = 0; i < this.sampleCount; i++) {
      const err = Math.abs(this.samplePoints[i]!.y - targetY);
      if (err < bestErr) {
        bestErr = err;
        bestIdx = i;
      }
    }
    outPos.copy(this.samplePoints[bestIdx]!);
    if (outDownTangent) {
      outDownTangent.copy(this.sampleTangents[bestIdx]!);
    }
    return this.sampleTs[bestIdx]!;
  }

  /**
   * Returns world position of the dangling frayed rope tip (for camera framing / search checks).
   */
  public getFrayedTipWorld(out: THREE.Vector3): THREE.Vector3 {
    return out.copy(this.vPos[VERLET_NODES - 1]!);
  }

  public setReelDeployed(deployed: boolean): void {
    this.reelDeployed = deployed;
    this.reelMesh.visible = deployed;
  }

  /**
   * Restores the permanent line to intact state (used when jumping back to 'murk'/'tow'/'drift' beats).
   */
  public resetIntact(): void {
    this.ropeSnapped = false;
    this.frayedEndFound = false;
    this.frayedEndMesh.visible = false;
    for (let i = 0; i < VERLET_NODES; i++) {
      this.vPos[i]!.copy(this.vRestPos[i]!);
      this.vPrev[i]!.copy(this.vRestPos[i]!);
    }
    this.rebuildDynamicTubeGeometry();
  }

  /**
   * Triggers the Verlet-simulated rope snap event near the 525 ft tie-off.
   * Optionally settles N simulation steps immediately so the dangling frayed end is posed naturally on frame 0.
   */
  public triggerSnap(
    collider: CaveCollider,
    driftImpulseDir?: THREE.Vector3,
    preSettleSteps = 0
  ): void {
    if (!this.ropeSnapped) {
      this.ropeSnapped = true;
      this.frayedEndFound = false;
      this.frayedEndMesh.visible = true;
      for (let i = 0; i < VERLET_NODES; i++) {
        this.vPos[i]!.copy(this.vRestPos[i]!);
        this.vPrev[i]!.copy(this.vRestPos[i]!);
        if (i > 0) {
          const frac = i / (VERLET_NODES - 1);
          // Give the newly parted end a realistic whip & outward sag away from the broken tie-off
          const ix = driftImpulseDir ? driftImpulseDir.x : 0.25;
          const iz = driftImpulseDir ? driftImpulseDir.z : 0.18;
          this.vPrev[i]!.x -= ix * 0.032 * frac;
          this.vPrev[i]!.y -= 0.012 * frac;
          this.vPrev[i]!.z -= iz * 0.032 * frac;
        }
      }
    }

    for (let s = 0; s < preSettleSteps; s++) {
      this.stepVerlet(1 / 60, collider);
    }
    this.rebuildDynamicTubeGeometry();
    this.updateFrayedEndTransform();
  }

  public update(dt: number, collider: CaveCollider): void {
    this.elapsed += dt;
    if (!this.ropeSnapped) return;
    this.stepVerlet(Math.min(dt, 1 / 30), collider);
    this.rebuildDynamicTubeGeometry();
    this.updateFrayedEndTransform();
  }

  private stepVerlet(dt: number, collider: CaveCollider): void {
    const dt2 = dt * dt;
    const damping = 0.945; // Heavy underwater fluid drag

    // Node 0 remains pinned to the last intact limestone tie-off above the break
    this.vPos[0]!.copy(this.snapPointWorld);
    this.vPrev[0]!.copy(this.snapPointWorld);

    for (let i = 1; i < VERLET_NODES; i++) {
      const p = this.vPos[i]!;
      const prev = this.vPrev[i]!;
      const vx = (p.x - prev.x) * damping;
      const vy = (p.y - prev.y) * damping;
      const vz = (p.z - prev.z) * damping;

      prev.copy(p);

      // Wet braided nylon slightly negatively buoyant + gentle karst runoff eddy drift
      const frac = i / (VERLET_NODES - 1);
      const ax = Math.sin(this.elapsed * 0.95 + i * 0.34) * 0.28 * frac + 0.14 * frac;
      const ay = -1.65;
      const az = Math.cos(this.elapsed * 0.82 + i * 0.29) * 0.26 * frac + 0.08 * frac;

      p.x += vx + ax * dt2;
      p.y += vy + ay * dt2;
      p.z += vz + az * dt2;
    }

    // Distance constraints + soft wall clearance
    for (let iter = 0; iter < VERLET_CONSTRAINT_ITERS; iter++) {
      this.vPos[0]!.copy(this.snapPointWorld);
      for (let i = 0; i < VERLET_NODES - 1; i++) {
        const a = this.vPos[i]!;
        const b = this.vPos[i + 1]!;
        this.tmpVecA.subVectors(b, a);
        const dist = this.tmpVecA.length();
        if (dist < 1e-5) continue;
        const diff = (dist - this.vSegLen) / dist;
        if (i === 0) {
          b.addScaledVector(this.tmpVecA, -diff);
        } else {
          a.addScaledVector(this.tmpVecA, diff * 0.5);
          b.addScaledVector(this.tmpVecA, -diff * 0.5);
        }
      }
    }

    // Keep dangling tip gently clear of penetrating inside limestone rock (lightweight ray probe on every 3rd node)
    for (let i = 3; i < VERLET_NODES; i += 3) {
      const p = this.vPos[i]!;
      this.rayOrigin.copy(this.vPos[i - 1]!);
      this.rayDir.subVectors(p, this.rayOrigin);
      const segD = this.rayDir.length();
      if (segD > 1e-4) {
        this.rayDir.multiplyScalar(1 / segD);
        const hit = collider.raycast(this.rayOrigin, this.rayDir, segD + 0.06);
        if (hit.hit) {
          p.copy(hit.point).addScaledVector(hit.normal, 0.05);
        }
      }
    }
  }

  private rebuildDynamicTubeGeometry(): void {
    const ringVerts = VERLET_RADIAL_SEGS + 1;

    for (let i = 0; i < VERLET_NODES; i++) {
      const p = this.vPos[i]!;
      if (i === 0) {
        this.tmpTan.subVectors(this.vPos[1]!, p);
      } else if (i === VERLET_NODES - 1) {
        this.tmpTan.subVectors(p, this.vPos[i - 1]!);
      } else {
        this.tmpTan.subVectors(this.vPos[i + 1]!, this.vPos[i - 1]!);
      }
      if (this.tmpTan.lengthSq() < 1e-8) {
        this.tmpTan.set(0, -1, 0);
      } else {
        this.tmpTan.normalize();
      }

      // Parallel-safe orthonormal frame
      this.tmpVecB.set(1, 0, 0);
      if (Math.abs(this.tmpTan.dot(this.tmpVecB)) > 0.9) {
        this.tmpVecB.set(0, 0, 1);
      }
      this.tmpNorm.crossVectors(this.tmpTan, this.tmpVecB).normalize();
      this.tmpBinorm.crossVectors(this.tmpTan, this.tmpNorm).normalize();

      // Slightly swell right at the severed tip when snapped
      const r =
        this.ropeSnapped && i >= VERLET_NODES - 2
          ? ROPE_RADIUS * 1.18
          : ROPE_RADIUS;

      for (let c = 0; c <= VERLET_RADIAL_SEGS; c++) {
        const ang = (c / VERLET_RADIAL_SEGS) * Math.PI * 2;
        const cosA = Math.cos(ang);
        const sinA = Math.sin(ang);

        const nx = this.tmpNorm.x * cosA + this.tmpBinorm.x * sinA;
        const ny = this.tmpNorm.y * cosA + this.tmpBinorm.y * sinA;
        const nz = this.tmpNorm.z * cosA + this.tmpBinorm.z * sinA;

        const vIdx = (i * ringVerts + c) * 3;
        this.dynamicPosArr[vIdx] = p.x + nx * r;
        this.dynamicPosArr[vIdx + 1] = p.y + ny * r;
        this.dynamicPosArr[vIdx + 2] = p.z + nz * r;

        this.dynamicNormArr[vIdx] = nx;
        this.dynamicNormArr[vIdx + 1] = ny;
        this.dynamicNormArr[vIdx + 2] = nz;
      }
    }

    (this.dynamicGeo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
    (this.dynamicGeo.getAttribute('normal') as THREE.BufferAttribute).needsUpdate = true;
  }

  private updateFrayedEndTransform(): void {
    const tip = this.vPos[VERLET_NODES - 1]!;
    const prev = this.vPos[VERLET_NODES - 2]!;
    this.tmpTan.subVectors(tip, prev);
    if (this.tmpTan.lengthSq() < 1e-8) {
      this.tmpTan.set(0, -1, 0);
    } else {
      this.tmpTan.normalize();
    }
    this.frayedEndMesh.position.copy(tip);
    this.tmpQuat.setFromUnitVectors(this.tmpUnitZ, this.tmpTan);
    this.frayedEndMesh.quaternion.copy(this.tmpQuat);
  }

  /**
   * Computes nearest point on the active guide line (intact upper line + snapped Verlet chain if reachable).
   */
  public findNearestLinePoint(pos: THREE.Vector3, outPoint: THREE.Vector3): number {
    let bestDistSq = Infinity;
    let bestX = 0;
    let bestY = 0;
    let bestZ = 0;

    // Search intact samples (up to snapT if snapped, full curve otherwise)
    const maxSampleIdx = this.ropeSnapped
      ? Math.floor(this.snapT * (this.sampleCount - 1))
      : this.sampleCount - 1;

    for (let i = 0; i <= maxSampleIdx; i++) {
      const p = this.samplePoints[i]!;
      const dx = p.x - pos.x;
      const dy = p.y - pos.y;
      const dz = p.z - pos.z;
      const dSq = dx * dx + dy * dy + dz * dz;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestX = p.x;
        bestY = p.y;
        bestZ = p.z;
      }
    }

    // Also include the dangling Verlet tail nodes when snapped
    if (this.ropeSnapped) {
      for (let i = 0; i < VERLET_NODES; i++) {
        const p = this.vPos[i]!;
        const dx = p.x - pos.x;
        const dy = p.y - pos.y;
        const dz = p.z - pos.z;
        const dSq = dx * dx + dy * dy + dz * dz;
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          bestX = p.x;
          bestY = p.y;
          bestZ = p.z;
        }
      }
    }

    outPoint.set(bestX, bestY, bestZ);
    return Math.sqrt(bestDistSq);
  }

  /**
   * Evaluates Left-Hand IK Rope Grip vs Tactile Wall-Search while E is held (or beat-forced).
   * Returns a reused `tactileResult` object (zero allocations).
   */
  public evaluateLeftHandTactile(
    diverPos: THREE.Vector3,
    leftShoulderWorld: THREE.Vector3,
    diverForward: THREE.Vector3,
    collider: CaveCollider,
    interactHeld: boolean,
    forceWallSearch = false
  ): TactileGripResult {
    const res = this.tactileResult;
    const distToLine = this.findNearestLinePoint(leftShoulderWorld, this.tmpVecA);
    res.distToLine = distToLine;

    // Check if the diver brushed the dangling frayed rope end
    const tipDist = this.ropeSnapped
      ? leftShoulderWorld.distanceTo(this.vPos[VERLET_NODES - 1]!)
      : Infinity;
    res.nearFrayedEnd = this.ropeSnapped && tipDist <= FRAY_DISCOVER_DIST;
    if (res.nearFrayedEnd && interactHeld) {
      this.frayedEndFound = true;
    }

    if (!interactHeld && !forceWallSearch) {
      res.mode = 'normal';
      return res;
    }

    // 1. Tactile Wall-Search (when line is out of reach, OR explicitly forced for the snapped-line search beat)
    if (forceWallSearch || distToLine > ROPE_GRIP_MAX_DIST) {
      // Probe wet limestone wall to the diver's left and front-left from left shoulder
      this.tmpVecC.crossVectors(this.tmpUp, diverForward);
      if (this.tmpVecC.lengthSq() < 1e-5) this.tmpVecC.set(-1, 0, 0);
      else this.tmpVecC.normalize(); // diver's LEFT vector

      let bestWallDist = WALL_SEARCH_MAX_DIST;
      let wallFound = false;

      // 4 probe fans on the left / front-left hemisphere
      const probes: [number, number, number][] = [
        [0.85, 0.45, 0.0],   // front-left
        [0.98, 0.15, 0.0],   // left
        [0.65, 0.72, -0.15], // forward-left low
        [0.72, 0.55, 0.25],  // forward-left high
      ];

      for (let i = 0; i < probes.length; i++) {
        const [wLeft, wFwd, wUp] = probes[i]!;
        this.rayDir
          .set(0, 0, 0)
          .addScaledVector(this.tmpVecC, wLeft)
          .addScaledVector(diverForward, wFwd)
          .addScaledVector(this.tmpUp, wUp)
          .normalize();
        const hit = collider.raycast(leftShoulderWorld, this.rayDir, bestWallDist);
        if (hit.hit && hit.distance < bestWallDist) {
          bestWallDist = hit.distance;
          wallFound = true;
          // Offset palm 3cm off the wet limestone face along inward normal
          res.targetWorld.copy(hit.point).addScaledVector(hit.normal, 0.03);
          res.upHintWorld.copy(hit.normal);
        }
      }

      if (wallFound) {
        // Subtle tactile dragging sweep along wall while searching
        res.targetWorld.y += Math.sin(this.elapsed * 2.1) * 0.045;
        res.mode = 'wallSearch';
        return res;
      }

      // Fallback if probing in open space during forced wall search: check straight from diver root
      const fallbackHit = collider.raycast(diverPos, this.tmpVecC, 3.2);
      if (fallbackHit.hit) {
        res.targetWorld.copy(fallbackHit.point).addScaledVector(fallbackHit.normal, 0.03);
        res.upHintWorld.copy(fallbackHit.normal);
        res.mode = 'wallSearch';
        return res;
      }
    }

    // 2. Left-Hand IK Rope Grip (clamps palm directly onto the nearest point on the white line)
    if (distToLine <= ROPE_GRIP_MAX_DIST) {
      res.mode = 'ropeGrip';
      res.targetWorld.copy(this.tmpVecA);
      res.upHintWorld.set(0, 1, 0);
      return res;
    }

    res.mode = 'normal';
    return res;
  }

  public dispose(): void {
    this.intactRopeMesh.geometry.dispose();
    this.dynamicGeo.dispose();
    this.frayedEndMesh.geometry.dispose();
    this.exitArrowsMesh.geometry.dispose();
    this.reelMesh.geometry.dispose();
    (this.intactRopeMesh.material as THREE.Material).dispose();
    (this.frayedEndMesh.material as THREE.Material).dispose();
    (this.exitArrowsMesh.material as THREE.Material).dispose();
    (this.reelMesh.material as THREE.Material).dispose();
  }
}
