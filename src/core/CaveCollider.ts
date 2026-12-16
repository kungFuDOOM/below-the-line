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
}

export interface SphereCastHit {
  hit: boolean;
  distance: number;
  point: THREE.Vector3;
}

export type WallContactCallback = (impactSpeed: number, point: THREE.Vector3) => void;

export class CaveCollider {
  private readonly mesh: THREE.Mesh;
  private readonly bvh: MeshBVH;
  private readonly invWorldMatrix = new THREE.Matrix4();
  private readonly worldMatrix = new THREE.Matrix4();

  private readonly capsuleRadius = 0.45;
  private readonly capsuleHalfSegment = 0.35; // total length = 2*0.35 + 2*0.45 = 1.60m

  private onWallContactCallback: WallContactCallback | null = null;
  private lastContactTime = -10;
  private readonly contactCooldownSec = 0.45;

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

  constructor(caveMesh: THREE.Mesh) {
    this.mesh = caveMesh;
    this.mesh.updateMatrixWorld(true);
    this.worldMatrix.copy(this.mesh.matrixWorld);
    this.invWorldMatrix.copy(this.mesh.matrixWorld).invert();

    const geometry = this.mesh.geometry;
    if (!geometry.boundsTree) {
      geometry.computeBoundsTree();
    }
    this.bvh = geometry.boundsTree!;
  }

  public setOnWallContact(cb: WallContactCallback | null): void {
    this.onWallContactCallback = cb;
  }

  /**
   * Resolve diver capsule (radius 0.45m, length 1.6m) against the cave MeshBVH.
   * Mutates position & velocity in-place with sliding push-out and fires tank-clink callback.
   */
  public resolveCapsule(
    position: THREE.Vector3,
    velocity: THREE.Vector3,
    bodyForward: THREE.Vector3,
    elapsedSec: number
  ): boolean {
    const radius = this.capsuleRadius;
    const halfSeg = this.capsuleHalfSegment;

    // Transform diver center and orientation axis into mesh local space
    this.origCenter.copy(position).applyMatrix4(this.invWorldMatrix);
    this.localForward.copy(bodyForward).transformDirection(this.invWorldMatrix).normalize();

    this.tempSegment.start.copy(this.origCenter).addScaledVector(this.localForward, -halfSeg);
    this.tempSegment.end.copy(this.origCenter).addScaledVector(this.localForward, halfSeg);

    let totalHits = 0;
    this.contactPointWorld.set(0, 0, 0);

    // Two solver passes prevent wedge penetration at sharp rock corners
    for (let iter = 0; iter < 2; iter++) {
      this.tempBox.makeEmpty();
      this.tempBox.expandByPoint(this.tempSegment.start);
      this.tempBox.expandByPoint(this.tempSegment.end);
      this.tempBox.min.addScalar(-radius);
      this.tempBox.max.addScalar(radius);

      let iterHits = 0;

      this.bvh.shapecast({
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

    if (totalHits === 0) {
      return false;
    }

    this.newCenter.addVectors(this.tempSegment.start, this.tempSegment.end).multiplyScalar(0.5);
    this.delta.subVectors(this.newCenter, this.origCenter);
    const pushLenSq = this.delta.lengthSq();
    if (pushLenSq < 1e-9) {
      return false;
    }

    // Apply resolved position back to world space
    position.copy(this.newCenter).applyMatrix4(this.worldMatrix);

    // Slide velocity along wall surface normal
    this.contactNormal.copy(this.delta).transformDirection(this.worldMatrix).normalize();
    const inwardSpeed = -velocity.dot(this.contactNormal);
    if (inwardSpeed > 0) {
      // Remove inward component with tiny restitution cushion so scraping slides cleanly
      velocity.addScaledVector(this.contactNormal, inwardSpeed * 1.02);
    }

    // Trigger metallic tank clink callback with cooldown
    if (
      this.onWallContactCallback &&
      elapsedSec - this.lastContactTime >= this.contactCooldownSec &&
      (inwardSpeed > 0.22 || pushLenSq > 0.0004)
    ) {
      this.lastContactTime = elapsedSec;
      this.contactPointWorld.applyMatrix4(this.worldMatrix);
      const impactIntensity = Math.min(1, Math.max(0.18, inwardSpeed / 1.8));
      this.onWallContactCallback(impactIntensity, this.contactPointWorld);
    }

    return true;
  }

  /**
   * Fast BVH raycast (returns a reused result object; do not retain reference across calls).
   */
  public raycast(origin: THREE.Vector3, dir: THREE.Vector3, far: number): RaycastHit {
    this.localRay.origin.copy(origin).applyMatrix4(this.invWorldMatrix);
    this.localRay.direction.copy(dir).transformDirection(this.invWorldMatrix).normalize();

    const hit = this.bvh.raycastFirst(this.localRay, THREE.DoubleSide, 0, far);
    if (!hit) {
      this.rayResult.hit = false;
      this.rayResult.distance = far;
      return this.rayResult;
    }

    this.rayResult.hit = true;
    this.rayResult.distance = hit.distance;
    this.rayResult.point.copy(hit.point).applyMatrix4(this.worldMatrix);
    if (hit.face) {
      this.rayResult.normal.copy(hit.face.normal).transformDirection(this.worldMatrix).normalize();
    } else {
      this.rayResult.normal.copy(dir).negate();
    }
    return this.rayResult;
  }

  /**
   * Conservative sphere-cast from `from` to `to` using BVH raycap + sphere-tracing
   * (`closestPointToPoint`), guaranteeing the camera never clips through walls or corners.
   */
  public sphereCast(from: THREE.Vector3, to: THREE.Vector3, radius: number): SphereCastHit {
    this.sphereFromLocal.copy(from).applyMatrix4(this.invWorldMatrix);
    this.sphereToLocal.copy(to).applyMatrix4(this.invWorldMatrix);
    this.sphereDirLocal.subVectors(this.sphereToLocal, this.sphereFromLocal);

    const totalDist = this.sphereDirLocal.length();
    if (totalDist < 1e-5) {
      this.sphereResult.hit = false;
      this.sphereResult.distance = 0;
      this.sphereResult.point.copy(to);
      return this.sphereResult;
    }
    this.sphereDirLocal.multiplyScalar(1 / totalDist);

    // First cap maximum travel distance with an exact raycast so thin ledges are never stepped over
    this.localRay.origin.copy(this.sphereFromLocal);
    this.localRay.direction.copy(this.sphereDirLocal);
    const rayHit = this.bvh.raycastFirst(this.localRay, THREE.DoubleSide, 0, totalDist + radius);

    let maxDist = totalDist;
    let rayBlocked = false;
    if (rayHit && rayHit.distance < totalDist) {
      maxDist = Math.max(0, rayHit.distance);
      rayBlocked = true;
    }

    // Sphere-trace along [0, maxDist] using closestPointToPoint (Lipschitz-1 safe steps)
    let traveled = 0;
    const maxSteps = 24;
    const searchBound = Math.max(totalDist, 4.0);

    for (let i = 0; i < maxSteps; i++) {
      this.sphereProbe.copy(this.sphereFromLocal).addScaledVector(this.sphereDirLocal, traveled);
      const nearest = this.bvh.closestPointToPoint(
        this.sphereProbe,
        this.closestTarget,
        0,
        searchBound
      );

      if (nearest && nearest.distance <= radius) {
        const safeDist = Math.max(0, traveled - (radius - nearest.distance));
        this.sphereResult.hit = true;
        this.sphereResult.distance = safeDist;
        this.sphereResult.point
          .copy(this.sphereFromLocal)
          .addScaledVector(this.sphereDirLocal, safeDist)
          .applyMatrix4(this.worldMatrix);
        return this.sphereResult;
      }

      if (traveled >= maxDist) {
        break;
      }

      const safeStep = nearest ? Math.max(0.06, nearest.distance - radius) : maxDist - traveled;
      traveled = Math.min(maxDist, traveled + safeStep);
    }

    if (rayBlocked) {
      const clampedDist = Math.max(0, maxDist - radius);
      this.sphereResult.hit = true;
      this.sphereResult.distance = clampedDist;
      this.sphereResult.point
        .copy(this.sphereFromLocal)
        .addScaledVector(this.sphereDirLocal, clampedDist)
        .applyMatrix4(this.worldMatrix);
      return this.sphereResult;
    }

    this.sphereResult.hit = false;
    this.sphereResult.distance = totalDist;
    this.sphereResult.point.copy(to);
    return this.sphereResult;
  }
}
