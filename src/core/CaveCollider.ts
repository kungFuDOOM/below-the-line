import * as THREE from 'three';
import {
  MeshBVH,
  acceleratedRaycast,
  computeBoundsTree,
  disposeBoundsTree,
  type HitPointInfo,
} from 'three-mesh-bvh';

// Patch Three.js prototypes once for BVH-accelerated geometry & raycasting
THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
THREE.BufferGeometry.prototype.disposeBoundsTree = disposeBoundsTree;
THREE.Mesh.prototype.raycast = acceleratedRaycast;

export interface RaycastHit {
  hit: boolean;
  distance: number;
  point: THREE.Vector3;
  normal: THREE.Vector3;
  mesh: THREE.Mesh | null;
  isSiltFloor: boolean;
}

export interface SphereCastHit {
  hit: boolean;
  distance: number;
  point: THREE.Vector3;
}

export type WallContactCallback = (impactSpeed: number, point: THREE.Vector3) => void;
export type SiltContactCallback = (impactSpeed: number, point: THREE.Vector3) => void;

interface ColliderEntry {
  mesh: THREE.Mesh;
  bvh: MeshBVH;
  worldMatrix: THREE.Matrix4;
  invWorldMatrix: THREE.Matrix4;
}

export class CaveCollider {
  private readonly entries: ColliderEntry[] = [];
  public readonly meshes: THREE.Mesh[] = [];

  private readonly capsuleRadius = 0.45;
  private readonly capsuleHalfSegment = 0.35; // total length = 2*0.35 + 2*0.45 = 1.60m

  private onWallContactCallback: WallContactCallback | null = null;
  private onSiltContactCallback: SiltContactCallback | null = null;
  private lastContactTime = -10;
  private lastSiltContactTime = -10;
  private readonly contactCooldownSec = 0.45;
  private readonly siltContactCooldownSec = 0.35;

  // Pre-allocated scratch objects (zero per-frame heap allocations)
  private readonly tempSegment = new THREE.Line3();
  private readonly tempBox = new THREE.Box3();
  private readonly triPoint = new THREE.Vector3();
  private readonly segPoint = new THREE.Vector3();
  private readonly pushDir = new THREE.Vector3();
  private readonly origCenter = new THREE.Vector3();
  private readonly newCenter = new THREE.Vector3();
  private readonly delta = new THREE.Vector3();
  private readonly contactNormal = new THREE.Vector3();
  private readonly contactPointWorld = new THREE.Vector3();
  private readonly localForward = new THREE.Vector3();

  private readonly localRay = new THREE.Ray();
  private readonly rayResult: RaycastHit = {
    hit: false,
    distance: Infinity,
    point: new THREE.Vector3(),
    normal: new THREE.Vector3(),
    mesh: null,
    isSiltFloor: false,
  };

  private readonly sphereFromLocal = new THREE.Vector3();
  private readonly sphereToLocal = new THREE.Vector3();
  private readonly sphereDirLocal = new THREE.Vector3();
  private readonly sphereProbe = new THREE.Vector3();
  private readonly closestTarget: HitPointInfo = {
    point: new THREE.Vector3(),
    distance: Infinity,
    faceIndex: -1,
  };
  private readonly sphereResult: SphereCastHit = {
    hit: false,
    distance: Infinity,
    point: new THREE.Vector3(),
  };

  constructor(caveMeshes: THREE.Mesh | THREE.Mesh[]) {
    const list = Array.isArray(caveMeshes) ? caveMeshes : [caveMeshes];
    for (let i = 0; i < list.length; i++) {
      const mesh = list[i]!;
      mesh.updateMatrixWorld(true);
      const geometry = mesh.geometry;
      if (!geometry.boundsTree) {
        geometry.computeBoundsTree();
      }
      const worldMatrix = new THREE.Matrix4().copy(mesh.matrixWorld);
      const invWorldMatrix = new THREE.Matrix4().copy(mesh.matrixWorld).invert();
      this.entries.push({
        mesh,
        bvh: geometry.boundsTree!,
        worldMatrix,
        invWorldMatrix,
      });
      this.meshes.push(mesh);
    }
  }

  public setOnWallContact(cb: WallContactCallback | null): void {
    this.onWallContactCallback = cb;
  }

  public setOnSiltContact(cb: SiltContactCallback | null): void {
    this.onSiltContactCallback = cb;
  }

  /**
   * Resolve diver capsule (radius 0.45m, length 1.6m) against all cave MeshBVH entries.
   * Mutates position & velocity in-place with sliding push-out and fires tank-clink / silt-scrape callbacks.
   */
  public resolveCapsule(
    position: THREE.Vector3,
    velocity: THREE.Vector3,
    bodyForward: THREE.Vector3,
    elapsedSec: number
  ): boolean {
    const radius = this.capsuleRadius;
    const halfSeg = this.capsuleHalfSegment;
    let anyHit = false;

    for (let eIdx = 0; eIdx < this.entries.length; eIdx++) {
      const entry = this.entries[eIdx]!;
      const bvh = entry.bvh;
      const worldMat = entry.worldMatrix;
      const invWorldMat = entry.invWorldMatrix;

      this.origCenter.copy(position).applyMatrix4(invWorldMat);
      this.localForward.copy(bodyForward).transformDirection(invWorldMat).normalize();

      this.tempSegment.start.copy(this.origCenter).addScaledVector(this.localForward, -halfSeg);
      this.tempSegment.end.copy(this.origCenter).addScaledVector(this.localForward, halfSeg);

      let totalHits = 0;
      this.contactPointWorld.set(0, 0, 0);

      for (let iter = 0; iter < 2; iter++) {
        this.tempBox.makeEmpty();
        this.tempBox.expandByPoint(this.tempSegment.start);
        this.tempBox.expandByPoint(this.tempSegment.end);
        this.tempBox.min.addScalar(-radius);
        this.tempBox.max.addScalar(radius);

        let iterHits = 0;

        bvh.shapecast({
          intersectsBounds: (box) => box.intersectsBox(this.tempBox),
          intersectsTriangle: (tri) => {
            const dist = tri.closestPointToSegment(this.tempSegment, this.triPoint, this.segPoint);
            if (dist < radius) {
              const depth = radius - dist;
              this.pushDir.subVectors(this.segPoint, this.triPoint);
              if (this.pushDir.lengthSq() < 1e-10) {
                tri.getNormal(this.pushDir);
              } else {
                this.pushDir.normalize();
              }

              this.tempSegment.start.addScaledVector(this.pushDir, depth);
              this.tempSegment.end.addScaledVector(this.pushDir, depth);

              this.tempBox.min.addScaledVector(this.pushDir, Math.min(0, depth));
              this.tempBox.max.addScaledVector(this.pushDir, Math.max(0, depth));

              if (totalHits === 0) {
                this.contactPointWorld.copy(this.triPoint);
              }
              iterHits++;
              totalHits++;
            }
          },
        });

        if (iterHits === 0) break;
      }

      if (totalHits === 0) continue;

      this.newCenter.addVectors(this.tempSegment.start, this.tempSegment.end).multiplyScalar(0.5);
      this.delta.subVectors(this.newCenter, this.origCenter);
      const pushLenSq = this.delta.lengthSq();
      if (pushLenSq < 1e-9) continue;

      anyHit = true;

      // Apply resolved position back to world space
      position.copy(this.newCenter).applyMatrix4(worldMat);

      // Slide velocity along surface normal
      this.contactNormal.copy(this.delta).transformDirection(worldMat).normalize();
      const inwardSpeed = -velocity.dot(this.contactNormal);
      if (inwardSpeed > 0) {
        velocity.addScaledVector(this.contactNormal, inwardSpeed * 1.02);
      }

      const isSilt = Boolean(entry.mesh.userData.siltFloor);
      if (isSilt) {
        if (
          this.onSiltContactCallback &&
          elapsedSec - this.lastSiltContactTime >= this.siltContactCooldownSec &&
          (inwardSpeed > 0.08 || velocity.lengthSq() > 0.08 || pushLenSq > 0.0002)
        ) {
          this.lastSiltContactTime = elapsedSec;
          this.contactPointWorld.applyMatrix4(worldMat);
          const intensity = Math.min(1, Math.max(0.2, Math.max(inwardSpeed, velocity.length()) / 1.6));
          this.onSiltContactCallback(intensity, this.contactPointWorld);
        }
      } else if (
        this.onWallContactCallback &&
        elapsedSec - this.lastContactTime >= this.contactCooldownSec &&
        (inwardSpeed > 0.22 || pushLenSq > 0.0004)
      ) {
        this.lastContactTime = elapsedSec;
        this.contactPointWorld.applyMatrix4(worldMat);
        const impactIntensity = Math.min(1, Math.max(0.18, inwardSpeed / 1.8));
        this.onWallContactCallback(impactIntensity, this.contactPointWorld);
      }
    }

    return anyHit;
  }

  /**
   * Fast BVH first-hit raycast across all cave/silt meshes (three-mesh-bvh raycastFirst).
   * Returns a reused result object; do not retain reference across calls.
   */
  public raycast(origin: THREE.Vector3, dir: THREE.Vector3, far: number): RaycastHit {
    let bestDist = far;
    let bestHit = false;
    let bestMesh: THREE.Mesh | null = null;

    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i]!;
      this.localRay.origin.copy(origin).applyMatrix4(entry.invWorldMatrix);
      this.localRay.direction.copy(dir).transformDirection(entry.invWorldMatrix).normalize();

      const hit = entry.bvh.raycastFirst(this.localRay, THREE.DoubleSide, 0, bestDist);
      if (hit && hit.distance < bestDist) {
        bestDist = hit.distance;
        bestHit = true;
        bestMesh = entry.mesh;
        this.rayResult.point.copy(hit.point).applyMatrix4(entry.worldMatrix);
        if (hit.face) {
          this.rayResult.normal
            .copy(hit.face.normal)
            .transformDirection(entry.worldMatrix)
            .normalize();
        } else {
          this.rayResult.normal.copy(dir).negate();
        }
      }
    }

    if (!bestHit || !bestMesh) {
      this.rayResult.hit = false;
      this.rayResult.distance = far;
      this.rayResult.mesh = null;
      this.rayResult.isSiltFloor = false;
      return this.rayResult;
    }

    this.rayResult.hit = true;
    this.rayResult.distance = bestDist;
    this.rayResult.mesh = bestMesh;
    this.rayResult.isSiltFloor = Boolean(bestMesh.userData.siltFloor);
    return this.rayResult;
  }

  /**
   * Conservative sphere-cast from `from` to `to` across all cave/silt BVH entries,
   * guaranteeing the camera never clips through limestone walls or the silt shelf.
   */
  public sphereCast(from: THREE.Vector3, to: THREE.Vector3, radius: number): SphereCastHit {
    let bestHit = false;
    let bestDist = Infinity;

    for (let eIdx = 0; eIdx < this.entries.length; eIdx++) {
      const entry = this.entries[eIdx]!;
      this.sphereFromLocal.copy(from).applyMatrix4(entry.invWorldMatrix);
      this.sphereToLocal.copy(to).applyMatrix4(entry.invWorldMatrix);
      this.sphereDirLocal.subVectors(this.sphereToLocal, this.sphereFromLocal);

      const totalDist = this.sphereDirLocal.length();
      if (totalDist < 1e-5) {
        continue;
      }
      this.sphereDirLocal.multiplyScalar(1 / totalDist);

      const searchLimit = Math.min(totalDist, bestDist);
      this.localRay.origin.copy(this.sphereFromLocal);
      this.localRay.direction.copy(this.sphereDirLocal);
      const rayHit = entry.bvh.raycastFirst(
        this.localRay,
        THREE.DoubleSide,
        0,
        searchLimit + radius
      );

      let maxDist = searchLimit;
      let rayBlocked = false;
      if (rayHit && rayHit.distance < searchLimit) {
        maxDist = Math.max(0, rayHit.distance);
        rayBlocked = true;
      }

      let traveled = 0;
      const maxSteps = 24;
      const searchBound = Math.max(searchLimit, 4.0);
      let entryHitDist = -1;

      for (let i = 0; i < maxSteps; i++) {
        this.sphereProbe.copy(this.sphereFromLocal).addScaledVector(this.sphereDirLocal, traveled);
        const nearest = entry.bvh.closestPointToPoint(
          this.sphereProbe,
          this.closestTarget,
          0,
          searchBound
        );

        if (nearest && nearest.distance <= radius) {
          entryHitDist = Math.max(0, traveled - (radius - nearest.distance));
          break;
        }

        if (traveled >= maxDist) {
          break;
        }

        const safeStep = nearest ? Math.max(0.06, nearest.distance - radius) : maxDist - traveled;
        traveled = Math.min(maxDist, traveled + safeStep);
      }

      if (entryHitDist < 0 && rayBlocked) {
        entryHitDist = Math.max(0, maxDist - radius);
      }

      if (entryHitDist >= 0 && entryHitDist < bestDist) {
        bestDist = entryHitDist;
        bestHit = true;
        this.sphereResult.point
          .copy(this.sphereFromLocal)
          .addScaledVector(this.sphereDirLocal, entryHitDist)
          .applyMatrix4(entry.worldMatrix);
      }
    }

    if (bestHit) {
      this.sphereResult.hit = true;
      this.sphereResult.distance = bestDist;
      return this.sphereResult;
    }

    this.sphereResult.hit = false;
    this.sphereResult.distance = from.distanceTo(to);
    this.sphereResult.point.copy(to);
    return this.sphereResult;
  }
}
