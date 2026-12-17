import * as THREE from 'three';
import type { CameraMode } from '../types';
import type { CaveCollider } from './CaveCollider';

const DEG2RAD = Math.PI / 180;
const MIN_PITCH = -80 * DEG2RAD;
const MAX_PITCH = 70 * DEG2RAD;
const VOID_PITCH_THRESHOLD = -25 * DEG2RAD;

// Explore framing: over-the-shoulder action camera (Dead Space / Mass Effect style).
// The spring arm hangs off a pivot on the diver's upper back between the shoulder blades (the diver
// is prone, so "shoulder height" means level with the body axis), not off the hip-level root. The
// camera sits a short distance behind that pivot, a little above the tank tops and well out over the
// right shoulder, and looks FORWARD along the aim direction with a small downward pitch (it never
// aims at the diver). Because the view ray is parallel to the aim line, the lateral offset alone puts
// the diver in the left third of the frame and leaves the right two thirds for the cave ahead.
// The legs run back toward the lens and are cropped by the bottom edge, as in an on-foot OTS shot.
// Pivot: forward of the root along the flat heading, and up from the body axis (upper back).
const PIVOT_FORWARD = 0.42;
const PIVOT_UP = 0.24;
// Arm offsets from the pivot in the camera's yaw/pitch basis.
const EXPLORE_OFFSET_X = 0.64;
const EXPLORE_OFFSET_Y = 0.62;
const EXPLORE_DIST = 1.7;
const EXPLORE_FOV = 58;
// Extra downward pitch of the view ray relative to the aim direction (degrees).
const EXPLORE_LOOK_DOWN_DEG = 19;
// Distance along the view ray used to build the look target.
const LOOK_AHEAD = 8.0;

// Abyssal Scale Pull-Back (SPEC values): the arm extends well past Explore and the FOV widens so
// the diver still shrinks into a fragile silhouette over the void. Applied relative to the same
// pivot; the look target is lerped toward the old "4m ahead, 4.9m down" abyss point.
const VOID_OFFSET_X = 0.92;
const VOID_OFFSET_Y = 1.1;
const VOID_DIST = 5.2;
const VOID_FOV = 78;
const VOID_LOOK_AHEAD = 4.0;
const VOID_LOOK_RIGHT = 0.16;
const VOID_LOOK_DOWN = -4.9;

// TightTunnel squeeze targets (camera tucks in low and close over the shoulder)
const TIGHT_OFFSET_X = 0.36;
const TIGHT_OFFSET_Y = 0.2;
const TIGHT_PROFILE_DIST = 1.05;
const TIGHT_PROFILE_FOV = 62;
const TIGHT_PROFILE_LOOK_DOWN_DEG = 13;

// Wide cathedral cinematic framing (e.g. Level 1 Sapphire Beam descent)
const WIDE_OFFSET_X = 1.65;
const WIDE_OFFSET_Y = 1.35;
const WIDE_DIST = 7.2;
const WIDE_FOV = 66;

const WRIST_FOV = 48;
const CAMERA_SPHERE_RADIUS = 0.25;
const WALL_MARGIN = 0.08;
const TIGHT_TUNNEL_THRESHOLD = 1.2;
const TIGHT_TUNNEL_MIN_DESIRED = 0.85;

export class ThirdPersonCamera {
  public readonly camera: THREE.PerspectiveCamera;
  public mode: CameraMode = 'Explore';
  public voidDread = 0; // 0..1 smoothly damped weight

  // Optional level-driven framing hints & HPNS camera micro-shake (all default off -> sandbox untouched)
  public forcedTightTunnel = false;
  public forcedVoidDread = false;
  public microShakeIntensity = 0;
  public customExploreOffsetX: number | null = null;
  private shakeElapsed = 0;

  // Default spawn heading (+0.22 rad ~ 12.5 deg left) rakes the left edge of the beam across wet
  // stratified limestone while letting the right side of the volumetric blade slice into open abyss
  public yaw = 0.22;
  public pitch = -0.05;

  private pointerLocked = false;
  private forcePitch: number | null = null;
  private mouseSensitivity = 0.0022;

  // Level 2 tight murk pull-in profile
  private tightProfileEnabled = false;
  private tightProfileDist = TIGHT_PROFILE_DIST;
  private tightProfileOffsetX = TIGHT_OFFSET_X;
  private tightProfileOffsetY = TIGHT_OFFSET_Y;
  private tightProfileLookDownDeg = TIGHT_PROFILE_LOOK_DOWN_DEG;

  // Damped state variables
  private currentDist = EXPLORE_DIST;
  private currentHeight = EXPLORE_OFFSET_Y;
  private currentRight = EXPLORE_OFFSET_X;
  private currentFov = EXPLORE_FOV;
  private wristBlend = 0;
  private targetWideCinematic = 0;
  private wideCinematic = 0;
  private shakeIntensity = 0;
  private shakeTime = 0;

  // Short-window smoothed touch look accumulator (radians; zero post-lift inertia)
  private pendingTouchYaw = 0;
  private pendingTouchPitch = 0;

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

  private readonly flatForward = new THREE.Vector3(0, 0, -1);
  private readonly lookDir = new THREE.Vector3(0, 0, -1);
  private readonly voidLookAt = new THREE.Vector3();
  private readonly pivotPos = new THREE.Vector3();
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

  public clearForcedPitch(): void {
    this.forcePitch = null;
  }

  public setWideCinematic(weight: number, snap = false): void {
    this.targetWideCinematic = THREE.MathUtils.clamp(weight, 0, 1);
    if (snap) {
      this.wideCinematic = this.targetWideCinematic;
    }
  }

  public addShake(amount: number): void {
    this.shakeIntensity = Math.min(0.45, Math.max(this.shakeIntensity, amount));
  }

  /**
   * Level 2 (Jiudan North) tight over-shoulder pull-in profile (~1.0m, offset 0.36 right, 0.20 up)
   * so the diver always remains cleanly legible inside 2m murk; keeps BVH anti-clipping active.
   */
  public setTightPullInProfile(
    enabled: boolean,
    dist = TIGHT_PROFILE_DIST,
    offsetX = TIGHT_OFFSET_X,
    offsetY = TIGHT_OFFSET_Y,
    lookDownDeg = TIGHT_PROFILE_LOOK_DOWN_DEG
  ): void {
    this.tightProfileEnabled = enabled;
    this.tightProfileDist = THREE.MathUtils.clamp(dist, 0.85, 1.2);
    this.tightProfileOffsetX = offsetX;
    this.tightProfileOffsetY = offsetY;
    this.tightProfileLookDownDeg = lookDownDeg;
    if (enabled) {
      this.voidDread = 0;
      this.currentRight = this.tightProfileOffsetX;
      this.currentHeight = this.tightProfileOffsetY;
      this.currentFov = TIGHT_PROFILE_FOV;
      this.camera.fov = this.currentFov;
      this.camera.updateProjectionMatrix();
    }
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

  public applyLookDelta(
    deltaX: number,
    deltaY: number,
    sensitivity = this.mouseSensitivity
  ): void {
    this.yaw -= deltaX * sensitivity;
    if (this.forcePitch === null) {
      this.pitch = THREE.MathUtils.clamp(
        this.pitch - deltaY * sensitivity,
        MIN_PITCH,
        MAX_PITCH
      );
    }
  }

  /**
   * Queues filtered mobile touch-drag look deltas for short exponential low-pass smoothing
   * inside update(dt), keeping 1:1 total angle response without post-lift inertia.
   */
  public queueTouchLookDelta(
    deltaX: number,
    deltaY: number,
    yawSensitivity: number,
    pitchSensitivity: number
  ): void {
    this.pendingTouchYaw += deltaX * yawSensitivity;
    if (this.forcePitch !== null && Math.abs(deltaY) > 0) {
      this.forcePitch = null;
    }
    if (this.forcePitch === null) {
      const targetPitch = THREE.MathUtils.clamp(
        this.pitch - this.pendingTouchPitch - deltaY * pitchSensitivity,
        MIN_PITCH,
        MAX_PITCH
      );
      this.pendingTouchPitch = this.pitch - targetPitch;
    }
  }

  public clearPendingTouchLook(): void {
    this.pendingTouchYaw = 0;
    this.pendingTouchPitch = 0;
  }

  private handleMouseMove(e: MouseEvent): void {
    if (!this.pointerLocked) return;
    this.applyLookDelta(e.movementX, e.movementY, this.mouseSensitivity);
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
   * Upper-back pivot the spring arm hangs from (between the shoulder blades of the prone diver),
   * plus the sphere-cast origin just inside the right shoulder. Requires camRight to be current.
   */
  private computePivot(diverPos: THREE.Vector3): void {
    this.flatForward.set(-Math.sin(this.yaw), 0, -Math.cos(this.yaw));
    this.pivotPos
      .copy(diverPos)
      .addScaledVector(this.flatForward, PIVOT_FORWARD)
      .addScaledVector(this.worldUp, PIVOT_UP);
    this.shoulderPos.copy(this.pivotPos).addScaledVector(this.camRight, 0.2);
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
    this.overDeepVoid = !this.tightProfileEnabled && (!downHit.hit || downHit.distance > 20);
    const wantVoid =
      !this.tightProfileEnabled &&
      !this.forcedTightTunnel &&
      !wristZoomActive &&
      (this.forcedVoidDread || (this.overDeepVoid && this.pitch < VOID_PITCH_THRESHOLD));

    this.voidDread = wantVoid ? 1 : 0;
    this.wristBlend = wristZoomActive ? 1 : 0;
    this.wideCinematic = this.targetWideCinematic;
    this.pendingTouchYaw = 0;
    this.pendingTouchPitch = 0;

    const exploreRight = this.customExploreOffsetX ?? EXPLORE_OFFSET_X;
    const wideH = THREE.MathUtils.lerp(EXPLORE_OFFSET_Y, WIDE_OFFSET_Y, this.wideCinematic);
    const wideR = THREE.MathUtils.lerp(exploreRight, WIDE_OFFSET_X, this.wideCinematic);
    const wideD = THREE.MathUtils.lerp(EXPLORE_DIST, WIDE_DIST, this.wideCinematic);
    const wideFov = THREE.MathUtils.lerp(EXPLORE_FOV, WIDE_FOV, this.wideCinematic);

    const baseHeight = this.tightProfileEnabled
      ? this.tightProfileOffsetY
      : this.forcedTightTunnel
        ? TIGHT_OFFSET_Y
        : wideH;
    const baseRight = this.tightProfileEnabled
      ? this.tightProfileOffsetX
      : this.forcedTightTunnel
        ? TIGHT_OFFSET_X
        : wideR;
    const baseDist = this.tightProfileEnabled
      ? this.tightProfileDist
      : this.forcedTightTunnel
        ? 1.05
        : wideD;
    const baseModeFov = this.tightProfileEnabled ? TIGHT_PROFILE_FOV : wideFov;

    this.currentHeight = THREE.MathUtils.lerp(baseHeight, VOID_OFFSET_Y, this.voidDread);
    this.currentRight = THREE.MathUtils.lerp(baseRight, VOID_OFFSET_X, this.voidDread);

    // Pre-compute exact unobstructed shoulder-to-ideal arm length so frame 0 lands on exact SPEC offset
    this.euler.set(this.pitch, this.yaw, 0, 'YXZ');
    this.orbitQuat.setFromEuler(this.euler);
    this.aimDir.set(0, 0, -1).applyQuaternion(this.orbitQuat).normalize();
    this.camRight.set(1, 0, 0).applyQuaternion(this.orbitQuat).normalize();

    const desiredDist = THREE.MathUtils.lerp(baseDist, VOID_DIST, this.voidDread);
    this.computePivot(diverPos);
    this.idealPos
      .copy(this.pivotPos)
      .addScaledVector(this.camRight, this.currentRight)
      .addScaledVector(this.worldUp, this.currentHeight)
      .addScaledVector(this.aimDir, -desiredDist);
    this.currentDist = this.idealPos.distanceTo(this.shoulderPos);

    const baseFov = THREE.MathUtils.lerp(baseModeFov, VOID_FOV, this.voidDread);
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
    // 0. Drain short-window smoothed mobile touch look deltas (exact 1:1 total delta, no inertia)
    if (Math.abs(this.pendingTouchYaw) > 1e-6 || Math.abs(this.pendingTouchPitch) > 1e-6) {
      const touchAlpha = 1 - Math.exp(-40.0 * dt);
      const stepYaw = this.pendingTouchYaw * touchAlpha;
      const stepPitch = this.pendingTouchPitch * touchAlpha;
      this.pendingTouchYaw -= stepYaw;
      this.pendingTouchPitch -= stepPitch;

      if (Math.abs(this.pendingTouchYaw) < 1e-5) {
        this.yaw -= stepYaw + this.pendingTouchYaw;
        this.pendingTouchYaw = 0;
      } else {
        this.yaw -= stepYaw;
      }

      if (this.forcePitch === null) {
        let pitchDelta = stepPitch;
        if (Math.abs(this.pendingTouchPitch) < 1e-5) {
          pitchDelta += this.pendingTouchPitch;
          this.pendingTouchPitch = 0;
        }
        this.pitch = THREE.MathUtils.clamp(this.pitch - pitchDelta, MIN_PITCH, MAX_PITCH);
      } else {
        this.pendingTouchPitch = 0;
      }
    }

    if (this.forcePitch !== null) {
      this.pitch = this.forcePitch;
    }

    // 1. Periodic downward raycast every 0.25s for VoidDread abyss detection (disabled in tight murk profile)
    if (this.tightProfileEnabled) {
      this.overDeepVoid = false;
    } else {
      this.voidCheckAccum += dt;
      if (this.voidCheckAccum >= 0.25) {
        this.voidCheckAccum = 0;
        const downHit = collider.raycast(diverPos, this.downDir, 25.0);
        this.overDeepVoid = !downHit.hit || downHit.distance > 20.0;
      }
    }

    this.shakeElapsed += dt;

    const wantVoidDread =
      !this.tightProfileEnabled &&
      !this.forcedTightTunnel &&
      !wristZoomActive &&
      (this.forcedVoidDread || (this.overDeepVoid && this.pitch < VOID_PITCH_THRESHOLD));

    // Frame-rate independent exponential smoothing
    const voidAlpha = 1 - Math.exp(-(wantVoidDread ? 1.8 : 2.6) * dt);
    this.voidDread += ((wantVoidDread ? 1 : 0) - this.voidDread) * voidAlpha;
    if (this.voidDread < 0.001) this.voidDread = 0;
    if (this.voidDread > 0.999) this.voidDread = 1;

    const wristAlpha = 1 - Math.exp(-(wristZoomActive ? 9.5 : 8.0) * dt);
    this.wristBlend += ((wristZoomActive ? 1 : 0) - this.wristBlend) * wristAlpha;
    if (this.wristBlend < 0.001) this.wristBlend = 0;
    if (this.wristBlend > 0.999) this.wristBlend = 1;

    const wideTarget = wristZoomActive ? 0 : this.targetWideCinematic;
    const wideAlpha = 1 - Math.exp(-2.2 * dt);
    this.wideCinematic += (wideTarget - this.wideCinematic) * wideAlpha;
    if (this.wideCinematic < 0.001) this.wideCinematic = 0;
    if (this.wideCinematic > 0.999) this.wideCinematic = 1;

    if (this.shakeIntensity > 0.0005) {
      this.shakeTime += dt;
      this.shakeIntensity *= Math.exp(-6.5 * dt);
      if (this.shakeIntensity < 0.0005) this.shakeIntensity = 0;
    }

    // 2. Compute camera orbit basis
    this.euler.set(this.pitch, this.yaw, 0, 'YXZ');
    this.orbitQuat.setFromEuler(this.euler);
    this.aimDir.set(0, 0, -1).applyQuaternion(this.orbitQuat).normalize();
    this.camRight.set(1, 0, 0).applyQuaternion(this.orbitQuat).normalize();
    this.camUp.crossVectors(this.camRight, this.aimDir).normalize();

    // 3. Target third-person spring-arm dimensions (Explore / Wide / Tight <-> VoidDread)
    const exploreRight = this.customExploreOffsetX ?? EXPLORE_OFFSET_X;
    const wideDist = THREE.MathUtils.lerp(EXPLORE_DIST, WIDE_DIST, this.wideCinematic);
    const wideHeight = THREE.MathUtils.lerp(EXPLORE_OFFSET_Y, WIDE_OFFSET_Y, this.wideCinematic);
    const wideRight = THREE.MathUtils.lerp(exploreRight, WIDE_OFFSET_X, this.wideCinematic);

    const baseDist = this.tightProfileEnabled
      ? this.tightProfileDist
      : this.forcedTightTunnel
        ? 1.08
        : wideDist;
    const baseHeight = this.tightProfileEnabled
      ? this.tightProfileOffsetY
      : this.forcedTightTunnel
        ? TIGHT_OFFSET_Y
        : wideHeight;
    const baseRight = this.tightProfileEnabled
      ? this.tightProfileOffsetX
      : this.forcedTightTunnel
        ? TIGHT_OFFSET_X
        : wideRight;

    const desiredDist = THREE.MathUtils.lerp(baseDist, VOID_DIST, this.voidDread);
    const desiredHeight = THREE.MathUtils.lerp(baseHeight, VOID_OFFSET_Y, this.voidDread);
    const desiredRight = THREE.MathUtils.lerp(baseRight, VOID_OFFSET_X, this.voidDread);

    // Upper-back pivot + shoulder origin for BVH sphere-cast
    this.computePivot(diverPos);

    // Ideal unobstructed camera point
    this.idealPos
      .copy(this.pivotPos)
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
    let inTightTunnel = this.forcedTightTunnel;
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

    const tightRatio = this.forcedTightTunnel
      ? 1.0
      : inTightTunnel
        ? THREE.MathUtils.clamp((TIGHT_TUNNEL_THRESHOLD - this.currentDist) / 0.5, 0, 1)
        : 0;
    const targetH = THREE.MathUtils.lerp(desiredHeight, TIGHT_OFFSET_Y, tightRatio);
    const targetR = THREE.MathUtils.lerp(desiredRight, TIGHT_OFFSET_X, tightRatio);

    const offsetAlpha = 1 - Math.exp(-5.0 * dt);
    this.currentHeight += (targetH - this.currentHeight) * offsetAlpha;
    this.currentRight += (targetR - this.currentRight) * offsetAlpha;

    // Reconstruct third-person resolved position along the sphere-cast arm
    this.resolvedPos
      .copy(this.shoulderPos)
      .addScaledVector(this.armDir, this.currentDist);

    // Look target:
    // - Explore / TightTunnel: straight ahead from the resolved camera point along the aim ray,
    //   pitched down a few degrees.
    // - WideCinematic: opens view into Level 1 cathedral shaft.
    // - VoidDread: blends toward a point 4m ahead and 4.9m below the diver.
    const rawLookDownDeg = this.tightProfileEnabled
      ? this.tightProfileLookDownDeg
      : EXPLORE_LOOK_DOWN_DEG * (1 - this.wideCinematic * 0.65);
    const lookDownTan = Math.tan(rawLookDownDeg * DEG2RAD);
    this.lookDir.copy(this.aimDir).addScaledVector(this.camUp, -lookDownTan).normalize();
    this.idealLookAt.copy(this.resolvedPos).addScaledVector(this.lookDir, LOOK_AHEAD);
    if (this.wideCinematic > 0.001) {
      this.voidLookAt
        .copy(diverPos)
        .addScaledVector(this.aimDir, 4.5)
        .addScaledVector(this.worldUp, -1.6);
      this.idealLookAt.lerp(this.voidLookAt, this.wideCinematic * 0.72);
    }
    if (this.voidDread > 0) {
      this.voidLookAt
        .copy(diverPos)
        .addScaledVector(this.aimDir, VOID_LOOK_AHEAD)
        .addScaledVector(this.camRight, VOID_LOOK_RIGHT)
        .addScaledVector(this.worldUp, VOID_LOOK_DOWN);
      this.idealLookAt.lerp(this.voidLookAt, this.voidDread);
    }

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
          if (safeW < wLen) {
            this.wristCamPos.copy(this.wristLookAt).addScaledVector(this.armDir, safeW);
          }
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

      // As wristBlend approaches 1, progressively lock rigidly onto the wrist anchors so the
      // console stays rock-steady with zero damping lag (smooth ramp prevents enter/exit pop).
      const rigidT = THREE.MathUtils.smoothstep(this.wristBlend, 0.8, 0.95);
      if (rigidT > 0) {
        this.currentPos.lerp(this.blendedPos, rigidT);
        this.currentLookAt.lerp(this.blendedLookAt, rigidT);
      }

      // Final hard wall guard on position relative to shoulder/wrist pivot (consistent margins;
      // only clamps on actual intersection to prevent oscillation in wrist view).
      const isWristGuard = this.wristBlend > 0.5;
      const guardOrigin = isWristGuard ? this.wristLookAt : this.shoulderPos;
      const guardRadius = isWristGuard ? 0.14 : CAMERA_SPHERE_RADIUS;
      const guardMargin = isWristGuard ? 0.04 : WALL_MARGIN;
      const guardHit = collider.sphereCast(guardOrigin, this.currentPos, guardRadius);
      if (guardHit.hit) {
        this.armDir.subVectors(this.currentPos, guardOrigin);
        const gLen = this.armDir.length();
        if (gLen > 1e-4 && guardHit.distance < gLen) {
          this.armDir.multiplyScalar(1 / gLen);
          const clampLen = Math.max(0.24, guardHit.distance - guardMargin);
          if (clampLen < gLen) {
            this.currentPos.copy(guardOrigin).addScaledVector(this.armDir, clampLen);
          }
        }
      }
    }

    // 7. Smooth FOV transition
    const baseExploreFov = this.tightProfileEnabled
      ? TIGHT_PROFILE_FOV
      : THREE.MathUtils.lerp(EXPLORE_FOV, WIDE_FOV, this.wideCinematic);
    const baseFov = THREE.MathUtils.lerp(baseExploreFov, VOID_FOV, this.voidDread);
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
    } else if (inTightTunnel || this.tightProfileEnabled) {
      this.mode = 'TightTunnel';
    } else if (this.voidDread > 0.25) {
      this.mode = 'VoidDread';
    } else {
      this.mode = 'Explore';
    }

    this.camera.position.copy(this.currentPos);
    const shakeScale = 1 - this.wristBlend;
    if (this.shakeIntensity > 0.0005 && shakeScale > 0.001) {
      const sx = Math.sin(this.shakeTime * 47.0) * this.shakeIntensity * shakeScale;
      const sy = Math.cos(this.shakeTime * 59.0) * this.shakeIntensity * shakeScale;
      this.camera.position.addScaledVector(this.camRight, sx);
      this.camera.position.addScaledVector(this.camUp, sy);
    }
    if (this.microShakeIntensity > 0.001 && shakeScale > 0.001) {
      const s = this.microShakeIntensity * shakeScale;
      const sx =
        (Math.sin(this.shakeElapsed * 53.0) * 0.6 + Math.cos(this.shakeElapsed * 89.0) * 0.4) *
        0.022 *
        s;
      const sy =
        (Math.cos(this.shakeElapsed * 61.0) * 0.6 + Math.sin(this.shakeElapsed * 97.0) * 0.4) *
        0.018 *
        s;
      this.camera.position.addScaledVector(this.camRight, sx);
      this.camera.position.addScaledVector(this.camUp, sy);
    }
    this.camera.lookAt(this.currentLookAt);
  }
}
