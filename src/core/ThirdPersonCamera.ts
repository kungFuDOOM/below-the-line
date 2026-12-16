import * as THREE from 'three';
import type { CameraMode } from '../types';
import type { CaveCollider } from './CaveCollider';

const DEG2RAD = Math.PI / 180;
const MIN_PITCH = -80 * DEG2RAD;
const MAX_PITCH = 70 * DEG2RAD;
const VOID_PITCH_THRESHOLD = -25 * DEG2RAD;

// Explore framing (tank readability pass, SPEC baseline (0.45, 0.35, 2.8) @ 70deg).
// A chase camera behind a prone diver sees the twin tanks nearly end-on; their on-screen length
// scales with the sine of the angle between the view ray and the tank axis. That angle comes from
// the camera's elevation over the back (grows as the arm gets SHORTER at a given height) and from
// a sideways offset that shows the barrels three-quarter on. A lower camera would foreshorten them
// further. So: a large right-shoulder offset (three-quarter view of the barrels) with the camera
// height scaled to the arm so the elevation angle over the back is kept.
// The trailing fins (~1.8m behind the root) are the binding constraint: a short arm puts them
// almost at the lens, where perspective blows them up and splays them off the bottom-left corner.
// The arm is therefore kept near 2.9m (fins ~1.1m from the lens) with a 54deg FOV, which holds the
// diver at about p6 size. The look target is lowered and kept near the aim line (not shifted right)
// so the diver sits higher and a little right of where a right-shoulder shift would put it, leaving
// room for the fins at the bottom and left edges (including the fins-down panic kick).
const EXPLORE_OFFSET_X = 0.92;
const EXPLORE_OFFSET_Y = 0.80;
const EXPLORE_DIST = 2.9;
const EXPLORE_FOV = 54;
// Look-ahead target height above the 4m aim point (SPEC 0.68): lowered so the fins stay in frame.
const EXPLORE_LOOK_UP = -2.2;
// Look-ahead sideways shift over the right shoulder (small: keeps left-edge room for the fins)
const EXPLORE_LOOK_RIGHT = 0.05;

// Abyssal Scale Pull-Back (SPEC values): the arm extends well past Explore and the FOV widens so
// the diver still shrinks into a fragile silhouette over the void.
const VOID_OFFSET_Y = 1.1;
const VOID_DIST = 5.2;
const VOID_FOV = 78;

const WRIST_FOV = 48;
const CAMERA_SPHERE_RADIUS = 0.25;
const WALL_MARGIN = 0.08;
const TIGHT_TUNNEL_THRESHOLD = 1.2;
const TIGHT_TUNNEL_MIN_DESIRED = 0.85;

export class ThirdPersonCamera {
  public readonly camera: THREE.PerspectiveCamera;
  public mode: CameraMode = 'Explore';
  public voidDread = 0; // 0..1 smoothly damped weight

  // Default spawn heading (+0.22 rad ~ 12.5 deg left) rakes the left edge of the beam across wet
  // stratified limestone while letting the right side of the volumetric blade slice into open abyss
  public yaw = 0.22;
  public pitch = -0.05;

  private pointerLocked = false;
  private forcePitch: number | null = null;
  private mouseSensitivity = 0.0022;

  // Damped state variables
  private currentDist = EXPLORE_DIST;
  private currentHeight = EXPLORE_OFFSET_Y;
  private currentRight = EXPLORE_OFFSET_X;
  private currentFov = EXPLORE_FOV;
  private wristBlend = 0;

  // Periodic downward raycast for VoidDread (every 0.25s)
  private voidCheckAccum = 0.25;
  private overDeepVoid = false;

  // Smoothed camera pose
  private readonly currentPos = new THREE.Vector3(-9.35, -24.65, 8.8);
  private readonly currentLookAt = new THREE.Vector3(-9.2, -24.6, 2.0);
  private initialized = false;

  // Reusable scratch vectors (zero allocations in update loop)
  private readonly aimDir = new THREE.Vector3(0, 0, -1);
  private readonly camRight = new THREE.Vector3(1, 0, 0);
  private readonly camUp = new THREE.Vector3(0, 1, 0);
  private readonly worldUp = new THREE.Vector3(0, 1, 0);
  private readonly downDir = new THREE.Vector3(0, -1, 0);

  private readonly shoulderPos = new THREE.Vector3();
  private readonly idealPos = new THREE.Vector3();
  private readonly idealLookAt = new THREE.Vector3();
  private readonly armDir = new THREE.Vector3();
  private readonly resolvedPos = new THREE.Vector3();
  private readonly wristCamPos = new THREE.Vector3();
  private readonly wristLookAt = new THREE.Vector3();
  private readonly blendedPos = new THREE.Vector3();
  private readonly blendedLookAt = new THREE.Vector3();
  private readonly camForwardScratch = new THREE.Vector3(0, 0, -1);
  private readonly euler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly orbitQuat = new THREE.Quaternion();

  private readonly boundMouseMove: (e: MouseEvent) => void;
  private readonly boundPointerLockChange: () => void;
  private readonly domElement: HTMLElement;

  constructor(camera: THREE.PerspectiveCamera, domElement: HTMLElement) {
    this.camera = camera;
    this.domElement = domElement;
    this.camera.fov = EXPLORE_FOV;
    this.camera.updateProjectionMatrix();

    this.boundMouseMove = this.handleMouseMove.bind(this);
    this.boundPointerLockChange = this.handlePointerLockChange.bind(this);

    document.addEventListener('mousemove', this.boundMouseMove);
    document.addEventListener('pointerlockchange', this.boundPointerLockChange);
  }

  public setForcedPitchDeg(deg: number): void {
    this.forcePitch = THREE.MathUtils.clamp(deg * DEG2RAD, MIN_PITCH, MAX_PITCH);
    this.pitch = this.forcePitch;
  }

  public isPointerLocked(): boolean {
    return this.pointerLocked;
  }

  public getWristBlend(): number {
    return this.wristBlend;
  }

  private handlePointerLockChange(): void {
    this.pointerLocked = document.pointerLockElement === this.domElement;
  }

  private handleMouseMove(e: MouseEvent): void {
    if (!this.pointerLocked) return;

    this.yaw -= e.movementX * this.mouseSensitivity;
    if (this.forcePitch === null) {
      this.pitch = THREE.MathUtils.clamp(
        this.pitch - e.movementY * this.mouseSensitivity,
        MIN_PITCH,
        MAX_PITCH
      );
    }
  }

  public getAimDirection(target: THREE.Vector3): THREE.Vector3 {
    this.euler.set(this.pitch, this.yaw, 0, 'YXZ');
    return target.set(0, 0, -1).applyEuler(this.euler).normalize();
  }

  /**
   * Computes a world-space aim target along the active camera's forward ray
   * so the diver's right-hand torch points directly where the camera aims.
   */
  public getCameraRayTarget(target: THREE.Vector3, rangeMeters = 18.0): THREE.Vector3 {
    this.camera.getWorldDirection(this.camForwardScratch);
    return target
      .copy(this.camera.position)
      .addScaledVector(this.camForwardScratch, rangeMeters);
  }

  public dispose(): void {
    document.removeEventListener('mousemove', this.boundMouseMove);
    document.removeEventListener('pointerlockchange', this.boundPointerLockChange);
  }

  /**
   * Immediately settle camera weights & position (used on frame 0 or URL param startup).
   */
  public snapToState(
    diverPos: THREE.Vector3,
    collider: CaveCollider,
    wristZoomActive: boolean,
    wristCamTargetPos: THREE.Vector3,
    wristCamLookAt: THREE.Vector3
  ): void {
    const downHit = collider.raycast(diverPos, this.downDir, 25);
    this.overDeepVoid = !downHit.hit || downHit.distance > 20;
    const wantVoid = !wristZoomActive && this.overDeepVoid && this.pitch < VOID_PITCH_THRESHOLD;

    this.voidDread = wantVoid ? 1 : 0;
    this.wristBlend = wristZoomActive ? 1 : 0;
    this.currentHeight = THREE.MathUtils.lerp(EXPLORE_OFFSET_Y, VOID_OFFSET_Y, this.voidDread);
    this.currentRight = EXPLORE_OFFSET_X;

    // Pre-compute exact unobstructed shoulder-to-ideal arm length so frame 0 lands on exact SPEC offset
    this.euler.set(this.pitch, this.yaw, 0, 'YXZ');
    this.orbitQuat.setFromEuler(this.euler);
    this.aimDir.set(0, 0, -1).applyQuaternion(this.orbitQuat).normalize();
    this.camRight.set(1, 0, 0).applyQuaternion(this.orbitQuat).normalize();

    const desiredDist = THREE.MathUtils.lerp(EXPLORE_DIST, VOID_DIST, this.voidDread);
    this.shoulderPos
      .copy(diverPos)
      .addScaledVector(this.camRight, 0.24)
      .addScaledVector(this.worldUp, 0.22);
    this.idealPos
      .copy(diverPos)
      .addScaledVector(this.camRight, this.currentRight)
      .addScaledVector(this.worldUp, this.currentHeight)
      .addScaledVector(this.aimDir, -desiredDist);
    this.currentDist = this.idealPos.distanceTo(this.shoulderPos);

    const baseFov = THREE.MathUtils.lerp(EXPLORE_FOV, VOID_FOV, this.voidDread);
    this.currentFov = THREE.MathUtils.lerp(baseFov, WRIST_FOV, this.wristBlend);
    this.camera.fov = this.currentFov;
    this.camera.updateProjectionMatrix();

    this.initialized = false;
    this.update(1 / 60, diverPos, collider, wristZoomActive, wristCamTargetPos, wristCamLookAt);
  }

  public update(
    dt: number,
    diverPos: THREE.Vector3,
    collider: CaveCollider,
    wristZoomActive: boolean,
    wristCamTargetPos: THREE.Vector3,
    wristCamLookAt: THREE.Vector3
  ): void {
    if (this.forcePitch !== null) {
      this.pitch = this.forcePitch;
    }

    // 1. Periodic downward raycast every 0.25s for VoidDread abyss detection
    this.voidCheckAccum += dt;
    if (this.voidCheckAccum >= 0.25) {
      this.voidCheckAccum = 0;
      const downHit = collider.raycast(diverPos, this.downDir, 25.0);
      this.overDeepVoid = !downHit.hit || downHit.distance > 20.0;
    }

    const wantVoidDread =
      !wristZoomActive && this.overDeepVoid && this.pitch < VOID_PITCH_THRESHOLD;

    // Frame-rate independent exponential smoothing
    const voidAlpha = 1 - Math.exp(-(wantVoidDread ? 1.8 : 2.6) * dt);
    this.voidDread += ((wantVoidDread ? 1 : 0) - this.voidDread) * voidAlpha;
    if (this.voidDread < 0.001) this.voidDread = 0;
    if (this.voidDread > 0.999) this.voidDread = 1;

    const wristAlpha = 1 - Math.exp(-(wristZoomActive ? 9.5 : 8.0) * dt);
    this.wristBlend += ((wristZoomActive ? 1 : 0) - this.wristBlend) * wristAlpha;
    if (this.wristBlend < 0.001) this.wristBlend = 0;
    if (this.wristBlend > 0.999) this.wristBlend = 1;

    // 2. Compute camera orbit basis
    this.euler.set(this.pitch, this.yaw, 0, 'YXZ');
    this.orbitQuat.setFromEuler(this.euler);
    this.aimDir.set(0, 0, -1).applyQuaternion(this.orbitQuat).normalize();
    this.camRight.set(1, 0, 0).applyQuaternion(this.orbitQuat).normalize();
    this.camUp.crossVectors(this.camRight, this.aimDir).normalize();

    // 3. Target third-person spring-arm dimensions (Explore <-> VoidDread)
    // Explore: (0.92 right, 0.80 up, 2.9 back); VoidDread: (0.92 right, 1.1 up, 5.2 back)
    const desiredDist = THREE.MathUtils.lerp(EXPLORE_DIST, VOID_DIST, this.voidDread);
    const desiredHeight = THREE.MathUtils.lerp(EXPLORE_OFFSET_Y, VOID_OFFSET_Y, this.voidDread);

    // Shoulder origin for BVH sphere-cast
    this.shoulderPos
      .copy(diverPos)
      .addScaledVector(this.camRight, 0.24)
      .addScaledVector(this.worldUp, 0.22);

    // Ideal unobstructed camera point
    this.idealPos
      .copy(diverPos)
      .addScaledVector(this.camRight, this.currentRight)
      .addScaledVector(this.worldUp, this.currentHeight)
      .addScaledVector(this.aimDir, -desiredDist);

    // 4. BVH sphere-cast (radius = 0.25m) from shoulder to ideal camera position
    this.armDir.subVectors(this.idealPos, this.shoulderPos);
    const idealArmLen = this.armDir.length();
    if (idealArmLen > 1e-5) {
      this.armDir.multiplyScalar(1 / idealArmLen);
    }

    const sphereHit = collider.sphereCast(
      this.shoulderPos,
      this.idealPos,
      CAMERA_SPHERE_RADIUS
    );

    let maxSafeArmLen = idealArmLen;
    let inTightTunnel = false;
    let targetArmLen = idealArmLen;

    if (sphereHit.hit) {
      maxSafeArmLen = Math.max(0.28, sphereHit.distance - WALL_MARGIN);
      if (maxSafeArmLen < TIGHT_TUNNEL_THRESHOLD) {
        inTightTunnel = true;
        targetArmLen = Math.min(
          maxSafeArmLen,
          THREE.MathUtils.clamp(maxSafeArmLen, TIGHT_TUNNEL_MIN_DESIRED, TIGHT_TUNNEL_THRESHOLD)
        );
      } else {
        targetArmLen = maxSafeArmLen;
      }
    }

    // Smoothly damp arm distance, height, and right offset (fast pull-in, gentle pull-out)
    const distLambda = targetArmLen < this.currentDist ? 14.0 : 4.2;
    const distAlpha = 1 - Math.exp(-distLambda * dt);
    this.currentDist += (targetArmLen - this.currentDist) * distAlpha;
    if (this.currentDist > maxSafeArmLen) {
      this.currentDist = maxSafeArmLen;
    }

    const tightRatio = inTightTunnel
      ? THREE.MathUtils.clamp((TIGHT_TUNNEL_THRESHOLD - this.currentDist) / 0.5, 0, 1)
      : 0;
    const targetH = THREE.MathUtils.lerp(desiredHeight, 0.24, tightRatio);
    const targetR = THREE.MathUtils.lerp(EXPLORE_OFFSET_X, 0.32, tightRatio);

    const offsetAlpha = 1 - Math.exp(-5.0 * dt);
    this.currentHeight += (targetH - this.currentHeight) * offsetAlpha;
    this.currentRight += (targetR - this.currentRight) * offsetAlpha;

    // Reconstruct third-person resolved position along the sphere-cast arm
    this.resolvedPos
      .copy(this.shoulderPos)
      .addScaledVector(this.armDir, this.currentDist);

    // Look 4m ahead along the aim ray:
    // - In Explore: shifted slightly right/up over the diver's right shoulder so the horizontal prone
    //   diver sits cleanly in the lower-left third and never blocks the dive light beam.
    // - In VoidDread: pitched deeper downward below the diver into the bottomless abyss so the small
    //   suspended diver floats in the upper frame while the torch blade plunges down into pure black.
    const lookRightShift = THREE.MathUtils.lerp(
      THREE.MathUtils.lerp(EXPLORE_LOOK_RIGHT, 0.42, tightRatio),
      0.16,
      this.voidDread
    );
    const lookUpShift = THREE.MathUtils.lerp(
      THREE.MathUtils.lerp(EXPLORE_LOOK_UP, 0.25, tightRatio),
      -4.9,
      this.voidDread
    );
    this.idealLookAt
      .copy(diverPos)
      .addScaledVector(this.aimDir, 4.0)
      .addScaledVector(this.camRight, lookRightShift)
      .addScaledVector(this.worldUp, lookUpShift);

    // 5. WristZoom camera pose (BVH-guarded so wrist close-up never clips rock)
    this.wristCamPos.copy(wristCamTargetPos);
    this.wristLookAt.copy(wristCamLookAt);
    if (this.wristBlend > 0.01) {
      const wristHit = collider.sphereCast(
        this.wristLookAt,
        this.wristCamPos,
        0.14
      );
      if (wristHit.hit) {
        this.armDir.subVectors(this.wristCamPos, this.wristLookAt);
        const wLen = this.armDir.length();
        if (wLen > 1e-4) {
          this.armDir.multiplyScalar(1 / wLen);
          const safeW = Math.max(0.24, wristHit.distance - 0.04);
          this.wristCamPos.copy(this.wristLookAt).addScaledVector(this.armDir, safeW);
        }
      }
    }

    // 6. Blend standard/void/tight pose with WristZoom pose
    this.blendedPos.copy(this.resolvedPos).lerp(this.wristCamPos, this.wristBlend);
    this.blendedLookAt.copy(this.idealLookAt).lerp(this.wristLookAt, this.wristBlend);

    if (!this.initialized) {
      this.currentPos.copy(this.blendedPos);
      this.currentLookAt.copy(this.blendedLookAt);
      this.initialized = true;
    } else {
      const posAlpha = 1 - Math.exp(-16.0 * dt);
      const lookAlpha = 1 - Math.exp(-14.0 * dt);
      this.currentPos.lerp(this.blendedPos, posAlpha);
      this.currentLookAt.lerp(this.blendedLookAt, lookAlpha);

      // Final hard wall guard on damped position relative to shoulder/wrist pivot
      const guardOrigin = this.wristBlend > 0.5 ? this.wristLookAt : this.shoulderPos;
      const guardRadius = this.wristBlend > 0.5 ? 0.14 : CAMERA_SPHERE_RADIUS;
      const guardHit = collider.sphereCast(guardOrigin, this.currentPos, guardRadius);
      if (guardHit.hit) {
        this.armDir.subVectors(this.currentPos, guardOrigin);
        const gLen = this.armDir.length();
        if (gLen > 1e-4) {
          this.armDir.multiplyScalar(1 / gLen);
          const clampLen = Math.max(0.24, guardHit.distance - WALL_MARGIN);
          if (clampLen < gLen) {
            this.currentPos.copy(guardOrigin).addScaledVector(this.armDir, clampLen);
          }
        }
      }
    }

    // 7. Smooth FOV transition
    const baseFov = THREE.MathUtils.lerp(EXPLORE_FOV, VOID_FOV, this.voidDread);
    const targetFov = THREE.MathUtils.lerp(baseFov, WRIST_FOV, this.wristBlend);
    const fovAlpha = 1 - Math.exp(-5.5 * dt);
    const nextFov = this.currentFov + (targetFov - this.currentFov) * fovAlpha;
    if (Math.abs(nextFov - this.currentFov) > 0.01) {
      this.currentFov = nextFov;
      this.camera.fov = this.currentFov;
      this.camera.updateProjectionMatrix();
    }

    // 8. Report active CameraMode
    if (this.wristBlend > 0.35 || wristZoomActive) {
      this.mode = 'WristZoom';
    } else if (inTightTunnel) {
      this.mode = 'TightTunnel';
    } else if (this.voidDread > 0.25) {
      this.mode = 'VoidDread';
    } else {
      this.mode = 'Explore';
    }

    this.camera.position.copy(this.currentPos);
    this.camera.lookAt(this.currentLookAt);
  }
}
