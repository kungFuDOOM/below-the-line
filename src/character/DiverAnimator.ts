import * as THREE from 'three';
import type { DiveController } from '../core/DiveController';
import type { DiverRig } from './DiverRig';

export class DiverAnimator {
  private readonly rig: DiverRig;

  // Smoothly blended state weights (no snapping)
  private frogWeight = 0;
  private panicWeight = 0;
  private wristWeight = 0;

  // Cycle phases
  private elapsed = 0;
  private frogPhase = 0;
  private panicPhase = 0;

  // Body & upper-torso aim slerp quaternions
  public readonly bodyQuat = new THREE.Quaternion();
  private readonly torsoAimQuat = new THREE.Quaternion();
  private readonly headAimQuat = new THREE.Quaternion();
  private readonly rightArmAimQuat = new THREE.Quaternion();

  // Scratch math objects (zero per-frame heap allocations)
  private readonly targetBodyEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly targetBodyQuat = new THREE.Quaternion();
  private readonly invBodyQuat = new THREE.Quaternion();
  private readonly camAimEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly camAimQuat = new THREE.Quaternion();
  private readonly localAimDelta = new THREE.Quaternion();
  private readonly localAimEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly scratchQuat = new THREE.Quaternion();
  private readonly scratchEuler = new THREE.Euler(0, 0, 0, 'YXZ');

  constructor(rig: DiverRig) {
    this.rig = rig;
  }

  public snapToPose(
    cameraYaw: number,
    cameraPitch: number,
    wristZoomActive: boolean
  ): void {
    this.wristWeight = wristZoomActive ? 1 : 0;
    this.frogWeight = 0;
    this.panicWeight = 0;

    const rawPitch = THREE.MathUtils.clamp(cameraPitch * 0.78, -1.15, 1.0);
    const clampedPitch = wristZoomActive
      ? THREE.MathUtils.clamp(rawPitch, -0.5, 0.5)
      : rawPitch;
    this.targetBodyEuler.set(clampedPitch, cameraYaw, 0, 'YXZ');
    this.bodyQuat.setFromEuler(this.targetBodyEuler);
    this.rig.root.quaternion.copy(this.bodyQuat);

    this.applyJointPoses(1.0, cameraYaw, cameraPitch, 0.35, 0);
    this.rig.root.updateMatrixWorld(true);
    this.rig.updateWorldTrackers();
  }

  public update(
    dt: number,
    controller: DiveController,
    cameraYaw: number,
    cameraPitch: number
  ): void {
    this.elapsed += dt;

    // 1. Blend animation state weights smoothly (frame-rate independent)
    const targetFrog = controller.isFrogKicking ? 1 : 0;
    const targetPanic = controller.isPanicKicking ? 1 : 0;
    const targetWrist = controller.wristZoomHeld ? 1 : 0;

    const frogAlpha = 1 - Math.exp(-5.5 * dt);
    const panicAlpha = 1 - Math.exp(-7.5 * dt);
    const wristAlpha = 1 - Math.exp(-8.5 * dt);

    this.frogWeight += (targetFrog - this.frogWeight) * frogAlpha;
    this.panicWeight += (targetPanic - this.panicWeight) * panicAlpha;
    this.wristWeight += (targetWrist - this.wristWeight) * wristAlpha;

    // Advance kick oscillators
    // Controlled Frog-Kick: ~0.8 Hz
    this.frogPhase = (this.frogPhase + dt * 0.8 * Math.PI * 2) % (Math.PI * 2);
    // Panic Flutter-Kick: ~3.0 Hz
    this.panicPhase = (this.panicPhase + dt * 3.0 * Math.PI * 2) % (Math.PI * 2);

    // 2. Smoothly rotate whole diver body toward camera aim with underwater inertia
    const panicInstability = this.panicWeight * 0.14;
    const pitchWobble = Math.sin(this.panicPhase * 0.5) * panicInstability;
    const rollWobble =
      Math.cos(this.panicPhase * 0.65) * panicInstability * 1.4 -
      controller.inputRight * 0.16;

    // Subtle hover drift sway when calm
    const hoverWeight = Math.max(0, 1 - this.frogWeight - this.panicWeight);
    const hoverPitchSway = Math.sin(this.elapsed * 0.65) * 0.035 * hoverWeight;
    const hoverRollSway = Math.cos(this.elapsed * 0.48) * 0.04 * hoverWeight;

    const rawBodyPitch = THREE.MathUtils.clamp(
      cameraPitch * 0.78 + pitchWobble + hoverPitchSway,
      -1.22,
      1.05
    );
    const bodyPitch = THREE.MathUtils.lerp(
      rawBodyPitch,
      THREE.MathUtils.clamp(rawBodyPitch, -0.5, 0.5),
      this.wristWeight
    );
    this.targetBodyEuler.set(bodyPitch, cameraYaw, rollWobble + hoverRollSway, 'YXZ');
    this.targetBodyQuat.setFromEuler(this.targetBodyEuler);

    const bodySlerp = 1 - Math.exp(-3.4 * dt);
    this.bodyQuat.slerp(this.targetBodyQuat, bodySlerp);
    this.rig.root.quaternion.copy(this.bodyQuat);

    // 3. Apply torso/head/torch aim slerp (6 * dt) & procedural limb kinematics
    this.applyJointPoses(
      dt,
      cameraYaw,
      cameraPitch,
      controller.breath.swell,
      controller.physiology.panic
    );

    this.rig.root.updateMatrixWorld(true);
    this.rig.updateWorldTrackers();
  }

  private applyJointPoses(
    dt: number,
    cameraYaw: number,
    cameraPitch: number,
    breathSwell: number,
    panic: number
  ): void {
    const hoverWeight = Math.max(0, 1 - this.frogWeight - this.panicWeight);

    // --- Upper Torso / Head / Torch Aim Slerp at 6 * dt toward camera forward ray ---
    this.camAimEuler.set(cameraPitch, cameraYaw, 0, 'YXZ');
    this.camAimQuat.setFromEuler(this.camAimEuler);
    this.invBodyQuat.copy(this.bodyQuat).invert();
    this.localAimDelta.copy(this.invBodyQuat).multiply(this.camAimQuat);
    this.localAimEuler.setFromQuaternion(this.localAimDelta, 'YXZ');

    const aimYaw = THREE.MathUtils.clamp(this.localAimEuler.y, -0.75, 0.75);
    const aimPitch = THREE.MathUtils.clamp(this.localAimEuler.x, -0.6, 0.6);
    const aimSlerp = Math.min(1, 6.0 * dt);

    // Torso leads ~25% of remaining camera lag
    this.scratchEuler.set(aimPitch * 0.25, aimYaw * 0.25, 0, 'YXZ');
    this.scratchQuat.setFromEuler(this.scratchEuler);
    this.torsoAimQuat.slerp(this.scratchQuat, aimSlerp);
    this.rig.torsoPivot.quaternion.copy(this.torsoAimQuat);

    // Head tracks ~55% of remaining lag (plus looks down-left toward console during WristZoom)
    const headPitch = THREE.MathUtils.lerp(aimPitch * 0.55 + 0.14, 0.05, this.wristWeight);
    const headYaw = THREE.MathUtils.lerp(aimYaw * 0.55, 0.34, this.wristWeight);
    this.scratchEuler.set(headPitch, headYaw, 0, 'YXZ');
    this.scratchQuat.setFromEuler(this.scratchEuler);
    this.headAimQuat.slerp(this.scratchQuat, aimSlerp);
    this.rig.headPivot.quaternion.copy(this.headAimQuat);

    // Chest / BCD rhythmic breathing swell synced to breath cycle
    const swellScale = 1.0 + (breathSwell - 0.5) * (0.045 + panic * 0.02);
    this.rig.bcdSwellGroup.scale.set(
      1.0 + (swellScale - 1.0) * 0.5,
      swellScale,
      1.0
    );

    // --- Right Arm (Dive Torch aiming toward camera ray; deflected away on WristZoom) ---
    // Base aim tracks remaining camera delta so torch beam slices smoothly toward aim
    const panicArmShakeX = Math.sin(this.panicPhase * 1.15) * 0.18 * this.panicWeight;
    const panicArmShakeY = Math.cos(this.panicPhase * 0.95) * 0.14 * this.panicWeight;
    const hoverArmFloat = Math.sin(this.elapsed * 0.9) * 0.03 * hoverWeight;

    // During WristZoom, point right-hand torch slightly down & away right
    const rightShoulderPitch = THREE.MathUtils.lerp(
      aimPitch * 0.72 + hoverArmFloat + panicArmShakeX - 0.06,
      -0.42,
      this.wristWeight
    );
    const rightShoulderYaw = THREE.MathUtils.lerp(
      aimYaw * 0.72 - 0.12 + panicArmShakeY,
      -0.55,
      this.wristWeight
    );
    this.scratchEuler.set(rightShoulderPitch, rightShoulderYaw, 0, 'YXZ');
    this.scratchQuat.setFromEuler(this.scratchEuler);
    this.rightArmAimQuat.slerp(this.scratchQuat, aimSlerp);
    this.rig.rightShoulder.quaternion.copy(this.rightArmAimQuat);

    // Slight natural elbow bend for holding lantern comfortably
    const rightElbowBendY = THREE.MathUtils.lerp(0.18, 0.12, this.wristWeight);
    const rightElbowBendX = THREE.MathUtils.lerp(0.08, -0.15, this.wristWeight);
    this.rig.rightElbow.rotation.set(rightElbowBendX, rightElbowBendY, 0);

    // --- Left Arm (Relaxed trim -> Panic counter-flail -> WristZoom raised close-up) ---
    const leftHoverPitch = -0.18 + Math.cos(this.elapsed * 0.85) * 0.04;
    const leftHoverYaw = -0.26;
    const leftHoverElbowPitch = 0.24;
    const leftHoverElbowYaw = -0.52;

    const leftPanicPitch = -0.12 + Math.sin(this.panicPhase + 1.2) * 0.36;
    const leftPanicYaw = -0.35 + Math.cos(this.panicPhase * 0.8) * 0.28;
    const leftPanicElbowPitch = 0.35 + Math.sin(this.panicPhase) * 0.25;
    const leftPanicElbowYaw = -0.35;

    // Non-wrist base pose (hover/frog vs panic)
    const baseLeftShoulderX = THREE.MathUtils.lerp(leftHoverPitch, leftPanicPitch, this.panicWeight);
    const baseLeftShoulderY = THREE.MathUtils.lerp(leftHoverYaw, leftPanicYaw, this.panicWeight);
    const baseLeftElbowX = THREE.MathUtils.lerp(leftHoverElbowPitch, leftPanicElbowPitch, this.panicWeight);
    const baseLeftElbowY = THREE.MathUtils.lerp(leftHoverElbowYaw, leftPanicElbowYaw, this.panicWeight);

    // WristZoom pose: raise left forearm up/out over left shoulder so console faces camera upright
    // (+X rotation lifts -Z forearm toward +Y world up, rotating +Y console normal toward +Z camera)
    const wzShoulderX = 0.58;
    const wzShoulderY = 0.34;
    const wzShoulderZ = 0.0;
    const wzElbowX = 0.92;
    const wzElbowY = -0.18;

    this.rig.leftShoulder.rotation.set(
      THREE.MathUtils.lerp(baseLeftShoulderX, wzShoulderX, this.wristWeight),
      THREE.MathUtils.lerp(baseLeftShoulderY, wzShoulderY, this.wristWeight),
      THREE.MathUtils.lerp(0, wzShoulderZ, this.wristWeight)
    );
    this.rig.leftElbow.rotation.set(
      THREE.MathUtils.lerp(baseLeftElbowX, wzElbowX, this.wristWeight),
      THREE.MathUtils.lerp(baseLeftElbowY, wzElbowY, this.wristWeight),
      0
    );

    // --- LEGS & FINS (Trim Hover vs Controlled Frog-Kick vs Panic Flutter-Kick) ---
    // Note: legs extend along +Z, so +X rotation pitches legs DOWNWARD (-Y) and -X bends UPWARD (+Y).

    // 1) Trim Hover: relaxed horizontal scuba trim (thighs gently angled back, slight dorsal knee bend)
    const hoverHipX = 0.14 + Math.sin(this.elapsed * 0.7) * 0.025;
    const hoverHipY = 0.08;
    const hoverKneeX = -0.22 + Math.cos(this.elapsed * 0.7) * 0.03;
    const hoverAnkleX = 0.18;

    // 2) Controlled Frog-Kick (~0.8 Hz): asymmetric power sweep + long glide
    // Map phase [0..2PI] into recovery (spread/bend knees outward) -> power snap inward -> glide
    const frogCycle = this.frogPhase / (Math.PI * 2);
    let frogSpread = 0;
    let frogKneeFlex = 0;
    let frogAnkleFlare = 0;
    if (frogCycle < 0.36) {
      // Recovery: draw heels gently back and spread knees outward horizontally
      const u = frogCycle / 0.36;
      const ease = 0.5 - 0.5 * Math.cos(u * Math.PI);
      frogSpread = ease;
      frogKneeFlex = ease;
      frogAnkleFlare = -0.18 * ease;
    } else if (frogCycle < 0.62) {
      // Power stroke: sweep fins outward & snap smoothly together behind torso
      const u = (frogCycle - 0.36) / 0.26;
      const ease = 0.5 - 0.5 * Math.cos(u * Math.PI);
      frogSpread = 1.0 - ease;
      frogKneeFlex = 1.0 - ease * 0.85;
      frogAnkleFlare = Math.sin(u * Math.PI) * 0.35;
    } else {
      // Glide: streamlined horizontal trim
      const u = (frogCycle - 0.62) / 0.38;
      frogSpread = 0;
      frogKneeFlex = 0.15 * (1 - u);
      frogAnkleFlare = 0;
    }

    const frogHipX = 0.22 + frogKneeFlex * 0.16;  // knees stay slightly below spine plane
    const frogHipY = 0.08 + frogSpread * 0.58;    // knees flare outward horizontally
    const frogHipZ = frogSpread * 0.26;           // external hip rotation
    const frogKneeX = -0.24 - frogKneeFlex * 0.56;
    const frogAnkleX = 0.22 + frogAnkleFlare;
    const frogAnkleY = frogSpread * 0.24;

    // 3) Panic Flutter-Kick (~3 Hz): frantic vertical scissor kicks pitching fins DOWNWARD toward abyss
    const flutterL = Math.sin(this.panicPhase);
    const flutterR = -flutterL;
    const panicHipXBase = 0.36; // thighs pitched downward (+X -> -Y)
    const panicHipXL = panicHipXBase + flutterL * 0.26; // stays in [+0.10, +0.62]
    const panicHipXR = panicHipXBase + flutterR * 0.26;
    const panicKneeXL = -0.14 - Math.max(0, -flutterL) * 0.22; // gentle bend, never flips upward
    const panicKneeXR = -0.14 - Math.max(0, -flutterR) * 0.22;
    const panicAnkleXL = 0.26 + Math.cos(this.panicPhase) * 0.24;
    const panicAnkleXR = 0.26 - Math.cos(this.panicPhase) * 0.24;

    // Normalize blend weights across the three leg states
    const wHover = hoverWeight;
    const wFrog = this.frogWeight;
    const wPanic = this.panicWeight;
    const wSum = wHover + wFrog + wPanic || 1;
    const nH = wHover / wSum;
    const nF = wFrog / wSum;
    const nP = wPanic / wSum;

    // Apply blended Left Leg
    this.rig.leftHip.rotation.set(
      nH * hoverHipX + nF * frogHipX + nP * panicHipXL,
      -(nH * hoverHipY + nF * frogHipY + nP * 0.06),
      -(nF * frogHipZ)
    );
    this.rig.leftKnee.rotation.set(
      nH * hoverKneeX + nF * frogKneeX + nP * panicKneeXL,
      0,
      0
    );
    this.rig.leftAnkle.rotation.set(
      nH * hoverAnkleX + nF * frogAnkleX + nP * panicAnkleXL,
      -(nF * frogAnkleY),
      0
    );

    // Apply blended Right Leg
    this.rig.rightHip.rotation.set(
      nH * hoverHipX + nF * frogHipX + nP * panicHipXR,
      nH * hoverHipY + nF * frogHipY + nP * 0.06,
      nF * frogHipZ
    );
    this.rig.rightKnee.rotation.set(
      nH * hoverKneeX + nF * frogKneeX + nP * panicKneeXR,
      0,
      0
    );
    this.rig.rightAnkle.rotation.set(
      nH * hoverAnkleX + nF * frogAnkleX + nP * panicAnkleXR,
      nF * frogAnkleY,
      0
    );
  }
}
