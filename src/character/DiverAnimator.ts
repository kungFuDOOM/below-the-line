import * as THREE from 'three';
import type { DiveController } from '../core/DiveController';
import type { DiverRig } from './DiverRig';

// VISUAL trim only: the rendered body rides slightly head-up around the root (hips), like a real
// cave diver in trim, so the head/shoulders lift clear of the tanks and the hips/legs hang a bit
// lower and fall below the chase camera instead of pointing at the lens. The physics body, the
// collider, the camera pivot and the aim/torch ray are all unaffected (they never read the rig's
// orientation; the torch aims at a world-space target and head/torso aim is body-relative).
const VISUAL_TRIM_PITCH = 0.22; // ~12.6 deg head-up
// Extra downward hang of the thighs at the hip in hover / frog (knees stay softly bent).
const LEG_HANG = 0.34;
// Rest head lift for the sculpted model (its neutral head faces forward-down): in trim a cave diver
// looks ahead, so the masked face lifts toward the line of travel without the hood touching the valves.
const HEAD_REST_LIFT = 0.55;

export class DiverAnimator {
  private readonly rig: DiverRig;

  // Smoothly blended state weights (no snapping)
  private frogWeight = 0;
  private panicWeight = 0;
  private wristWeight = 0;
  private moveWeight = 0;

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
  private readonly invTorsoWorldQuat = new THREE.Quaternion();
  private readonly camAimEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly camAimQuat = new THREE.Quaternion();
  private readonly localAimDelta = new THREE.Quaternion();
  private readonly localAimEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly scratchQuat = new THREE.Quaternion();
  private readonly scratchEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly shoulderWorldPos = new THREE.Vector3();
  private readonly desiredTorchDirWorld = new THREE.Vector3();
  private readonly desiredTorchDirLocal = new THREE.Vector3();
  private readonly localNegZ = new THREE.Vector3(0, 0, -1);
  private readonly elbowBaseQuat = new THREE.Quaternion();
  private readonly wristDeflectQuat = new THREE.Quaternion();

  constructor(rig: DiverRig) {
    this.rig = rig;
  }

  public snapToPose(
    cameraYaw: number,
    cameraPitch: number,
    wristZoomActive: boolean,
    aimTargetWorld?: THREE.Vector3
  ): void {
    this.wristWeight = wristZoomActive ? 1 : 0;
    this.frogWeight = 0;
    this.panicWeight = 0;
    this.moveWeight = 0;

    // Horizontal prone trim when hovering: body pitches only modestly even when looking down
    const rawPitch = THREE.MathUtils.clamp(cameraPitch * 0.24, -0.36, 0.34);
    const clampedPitch = wristZoomActive
      ? THREE.MathUtils.clamp(rawPitch, -0.28, 0.28)
      : rawPitch;
    this.targetBodyEuler.set(clampedPitch + VISUAL_TRIM_PITCH, cameraYaw, 0, 'YXZ');
    this.bodyQuat.setFromEuler(this.targetBodyEuler);
    this.rig.root.quaternion.copy(this.bodyQuat);
    this.rig.root.updateMatrixWorld(true);

    this.applyJointPoses(1.0, cameraYaw, cameraPitch, 0.35, 0, aimTargetWorld);
    this.rig.root.updateMatrixWorld(true);
    this.rig.updateWorldTrackers();
  }

  public update(
    dt: number,
    controller: DiveController,
    cameraYaw: number,
    cameraPitch: number,
    aimTargetWorld?: THREE.Vector3
  ): void {
    this.elapsed += dt;

    // 1. Blend animation state weights smoothly (frame-rate independent)
    const targetFrog = controller.isFrogKicking ? 1 : 0;
    const targetPanic = controller.isPanicKicking ? 1 : 0;
    const targetWrist = controller.wristZoomHeld ? 1 : 0;
    const targetMove = controller.isMoving ? 1 : 0;

    const frogAlpha = 1 - Math.exp(-5.5 * dt);
    const panicAlpha = 1 - Math.exp(-8.0 * dt);
    const wristAlpha = 1 - Math.exp(-8.5 * dt);
    const moveAlpha = 1 - Math.exp(-3.5 * dt);

    this.frogWeight += (targetFrog - this.frogWeight) * frogAlpha;
    this.panicWeight += (targetPanic - this.panicWeight) * panicAlpha;
    this.wristWeight += (targetWrist - this.wristWeight) * wristAlpha;
    this.moveWeight += (targetMove - this.moveWeight) * moveAlpha;

    // Advance kick oscillators
    // Controlled Frog-Kick: ~0.75 Hz deliberate sweep + glide
    this.frogPhase = (this.frogPhase + dt * 0.75 * Math.PI * 2) % (Math.PI * 2);
    // Panic Flutter-Kick: ~3.6 Hz rapid frantic scissor kick
    this.panicPhase = (this.panicPhase + dt * 3.6 * Math.PI * 2) % (Math.PI * 2);

    // 2. Smoothly rotate whole diver body in horizontal prone trim toward camera yaw
    // Panic introduces noticeable pitch/roll instability and slight nose-up/fins-down trim loss
    const panicRoll = Math.cos(this.panicPhase * 0.72) * 0.18 * this.panicWeight;
    const panicPitch = (0.08 + Math.sin(this.panicPhase * 0.85) * 0.12) * this.panicWeight;
    const strafeRoll = -controller.inputRight * 0.18;

    const hoverWeight = Math.max(0, 1 - this.frogWeight - this.panicWeight);
    const hoverPitchSway = Math.sin(this.elapsed * 0.65) * 0.028 * hoverWeight;
    const hoverRollSway = Math.cos(this.elapsed * 0.48) * 0.032 * hoverWeight;

    // Stay in horizontal prone trim when hovering (even in VoidDread looking straight down),
    // tilting along travel pitch only when actively swimming forward/downward.
    const pitchFollow = THREE.MathUtils.lerp(0.24, 0.64, this.moveWeight);
    const maxDownPitch = THREE.MathUtils.lerp(-0.36, -0.95, this.moveWeight);
    const rawBodyPitch = THREE.MathUtils.clamp(
      cameraPitch * pitchFollow + panicPitch + hoverPitchSway,
      maxDownPitch,
      0.78
    );
    const bodyPitch = THREE.MathUtils.lerp(
      rawBodyPitch,
      THREE.MathUtils.clamp(rawBodyPitch, -0.28, 0.28),
      this.wristWeight
    );
    this.targetBodyEuler.set(
      bodyPitch + VISUAL_TRIM_PITCH,
      cameraYaw,
      panicRoll + strafeRoll + hoverRollSway,
      'YXZ'
    );
    this.targetBodyQuat.setFromEuler(this.targetBodyEuler);

    const bodySlerp = 1 - Math.exp(-3.6 * dt);
    this.bodyQuat.slerp(this.targetBodyQuat, bodySlerp);
    this.rig.root.quaternion.copy(this.bodyQuat);

    // 3. Apply torso/head/torch aim slerp (6 * dt) & procedural limb kinematics
    this.applyJointPoses(
      dt,
      cameraYaw,
      cameraPitch,
      controller.breath.swell,
      controller.physiology.panic,
      aimTargetWorld
    );

    this.rig.root.updateMatrixWorld(true);
    this.rig.updateWorldTrackers();
  }

  private applyJointPoses(
    dt: number,
    cameraYaw: number,
    cameraPitch: number,
    breathSwell: number,
    panic: number,
    aimTargetWorld?: THREE.Vector3
  ): void {
    const hoverWeight = Math.max(0, 1 - this.frogWeight - this.panicWeight);

    // --- Upper Torso & Head Aim Slerp at 6 * dt toward camera forward ray ---
    this.camAimEuler.set(cameraPitch, cameraYaw, 0, 'YXZ');
    this.camAimQuat.setFromEuler(this.camAimEuler);
    this.invBodyQuat.copy(this.bodyQuat).invert();
    this.localAimDelta.copy(this.invBodyQuat).multiply(this.camAimQuat);
    this.localAimEuler.setFromQuaternion(this.localAimDelta, 'YXZ');

    const aimYaw = THREE.MathUtils.clamp(this.localAimEuler.y, -0.78, 0.78);
    const aimPitch = THREE.MathUtils.clamp(this.localAimEuler.x, -0.95, 0.65);
    const aimSlerp = Math.min(1, 6.0 * dt);

    // Torso leads gently into aim without breaking horizontal trim
    this.scratchEuler.set(
      THREE.MathUtils.clamp(aimPitch * 0.22, -0.28, 0.25),
      aimYaw * 0.25,
      0,
      'YXZ'
    );
    this.scratchQuat.setFromEuler(this.scratchEuler);
    this.torsoAimQuat.slerp(this.scratchQuat, aimSlerp);
    this.rig.torsoPivot.quaternion.copy(this.torsoAimQuat);

    // Head looks directly toward aim (or pitches down into abyss in VoidDread; glances left at console in WristZoom)
    const headPitch = THREE.MathUtils.lerp(
      THREE.MathUtils.clamp(aimPitch * 0.65 + 0.08 + HEAD_REST_LIFT, -0.40, 0.72),
      0.04 + HEAD_REST_LIFT,
      this.wristWeight
    );
    const headYaw = THREE.MathUtils.lerp(aimYaw * 0.55, 0.2, this.wristWeight);
    this.scratchEuler.set(headPitch, headYaw, 0, 'YXZ');
    this.scratchQuat.setFromEuler(this.scratchEuler);
    this.headAimQuat.slerp(this.scratchQuat, aimSlerp);
    this.rig.headPivot.quaternion.copy(this.headAimQuat);

    // Chest / BCD rhythmic breathing swell synced to breath cycle
    const swellScale = 1.0 + (breathSwell - 0.5) * (0.048 + panic * 0.025);
    this.rig.bcdSwellGroup.scale.set(
      1.0 + (swellScale - 1.0) * 0.5,
      swellScale,
      1.0
    );

    // --- Right Arm (Dive Torch aims cleanly along the camera's forward ray with 6 * dt lag) ---
    this.rig.root.updateMatrixWorld(true);
    this.rig.torsoPivot.getWorldQuaternion(this.invTorsoWorldQuat).invert();

    const panicArmShakeX = Math.sin(this.panicPhase * 1.15) * 0.22 * this.panicWeight;
    const panicArmShakeY = Math.cos(this.panicPhase * 0.92) * 0.18 * this.panicWeight;
    const hoverArmFloat = Math.sin(this.elapsed * 0.9) * 0.022 * hoverWeight;

    // Slight natural elbow bend kept minimal so torchMount -Z aligns directly with camera ray
    const rightElbowBendX = THREE.MathUtils.lerp(0.04, -0.10, this.wristWeight);
    const rightElbowBendY = THREE.MathUtils.lerp(0.05, 0.08, this.wristWeight);
    this.rig.rightElbow.rotation.set(rightElbowBendX, rightElbowBendY, 0);

    if (aimTargetWorld && this.wristWeight < 0.99) {
      this.rig.rightShoulder.getWorldPosition(this.shoulderWorldPos);
      this.desiredTorchDirWorld
        .subVectors(aimTargetWorld, this.shoulderWorldPos)
        .normalize();
      this.desiredTorchDirLocal
        .copy(this.desiredTorchDirWorld)
        .applyQuaternion(this.invTorsoWorldQuat)
        .normalize();

      // Build shoulder orientation aiming -Z toward desiredTorchDirLocal (compensating elbow offset)
      this.elbowBaseQuat.setFromUnitVectors(this.localNegZ, this.desiredTorchDirLocal);
      this.scratchEuler.set(
        -rightElbowBendX + hoverArmFloat + panicArmShakeX,
        -rightElbowBendY + panicArmShakeY,
        0,
        'YXZ'
      );
      this.scratchQuat.setFromEuler(this.scratchEuler);
      this.elbowBaseQuat.multiply(this.scratchQuat);
    } else {
      this.scratchEuler.set(
        aimPitch * 0.8 + hoverArmFloat + panicArmShakeX,
        aimYaw * 0.8 + panicArmShakeY,
        0,
        'YXZ'
      );
      this.elbowBaseQuat.setFromEuler(this.scratchEuler);
    }

    // During WristZoom, deflect right-hand torch slightly down & away so surroundings dim without going black
    if (this.wristWeight > 0.001) {
      this.scratchEuler.set(-0.18, -0.18, 0, 'YXZ');
      this.wristDeflectQuat.setFromEuler(this.scratchEuler);
      this.elbowBaseQuat.slerp(this.wristDeflectQuat, this.wristWeight);
    }

    this.rightArmAimQuat.slerp(this.elbowBaseQuat, aimSlerp);
    this.rig.rightShoulder.quaternion.copy(this.rightArmAimQuat);

    // --- Left Arm (Relaxed trim -> Panic flail -> WristZoom raised close-up) ---
    const leftHoverPitch = -0.16 + Math.cos(this.elapsed * 0.85) * 0.035;
    const leftHoverYaw = 0.14;
    const leftHoverElbowPitch = 0.22;
    const leftHoverElbowYaw = -0.35;

    // Pronounced frantic counter-flailing outward to the left (+Y yaw swings -Z arm toward -X)
    const leftPanicPitch = -0.10 + Math.sin(this.panicPhase + 1.0) * 0.68;
    const leftPanicYaw = 0.82 + Math.cos(this.panicPhase * 0.85) * 0.48;
    const leftPanicElbowPitch = 0.42 + Math.sin(this.panicPhase * 1.1) * 0.45;
    const leftPanicElbowYaw = 0.25 + Math.cos(this.panicPhase * 0.9) * 0.35;

    const baseLeftShoulderX = THREE.MathUtils.lerp(leftHoverPitch, leftPanicPitch, this.panicWeight);
    const baseLeftShoulderY = THREE.MathUtils.lerp(leftHoverYaw, leftPanicYaw, this.panicWeight);
    const baseLeftElbowX = THREE.MathUtils.lerp(leftHoverElbowPitch, leftPanicElbowPitch, this.panicWeight);
    const baseLeftElbowY = THREE.MathUtils.lerp(leftHoverElbowYaw, leftPanicElbowYaw, this.panicWeight);

    // WristZoom pose: swing left arm clearly outward (-X) and forward so camera has a completely
    // unobstructed over-the-left-shoulder view of console, rubber straps, buckles, forearm & dive glove.
    const wzShoulderX = 0.16;
    const wzShoulderY = 0.98;
    const wzShoulderZ = -0.10;
    const wzElbowX = 1.04;
    const wzElbowY = -0.32;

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

    // 1) Trim Hover: crisp horizontal cave-diving trim (legs streamlined, knees slightly lifted, fins flat)
    const hoverHipX = 0.06 + LEG_HANG + Math.sin(this.elapsed * 0.7) * 0.022;
    const hoverHipY = 0.04;
    const hoverKneeX = -0.30 + Math.cos(this.elapsed * 0.7) * 0.025;
    const hoverAnkleX = 0.24;

    // 2) Controlled Frog-Kick (~0.75 Hz): clear horizontal outward knee-spread + power sweep + flat glide
    const frogCycle = this.frogPhase / (Math.PI * 2);
    let frogSpread = 0;
    let frogKneeFlex = 0;
    let frogAnkleFlare = 0;
    if (frogCycle < 0.34) {
      // Recovery: knees bend upward & spread wide horizontally (zero downward thrust)
      const u = frogCycle / 0.34;
      const ease = 0.5 - 0.5 * Math.cos(u * Math.PI);
      frogSpread = ease;
      frogKneeFlex = ease;
      frogAnkleFlare = -0.24 * ease;
    } else if (frogCycle < 0.58) {
      // Power stroke: strong horizontal outward-to-inward fin sweep behind torso
      const u = (frogCycle - 0.34) / 0.24;
      const ease = 0.5 - 0.5 * Math.cos(u * Math.PI);
      frogSpread = 1.0 - ease;
      frogKneeFlex = 1.0 - ease * 0.92;
      frogAnkleFlare = Math.sin(u * Math.PI) * 0.45;
    } else {
      // Streamlined horizontal glide
      const u = (frogCycle - 0.58) / 0.42;
      frogSpread = 0;
      frogKneeFlex = 0.08 * (1 - u);
      frogAnkleFlare = 0;
    }

    // Thighs hang just below the body line and dip a little further as they open, so the spread
    // knees pass below the chase camera rather than sweeping across the lens
    const frogHipX = 0.06 + LEG_HANG + frogKneeFlex * 0.04 + frogSpread * 0.10;
    const frogHipY = 0.03 + frogSpread * 0.56;     // clear outward sweep (~32 deg), narrower toward the lens
    const frogHipZ = frogSpread * 0.26;            // external hip roll for flat frog sweep
    const frogKneeX = -0.20 - frogKneeFlex * 0.66; // knees fold so the fins carry the frog "V"
    const frogAnkleX = 0.20 + frogAnkleFlare;
    const frogAnkleY = frogSpread * 0.52;

    // 3) Panic Flutter-Kick (~3.6 Hz): unmistakable fast vertical scissor legs pitching fins sharply DOWNWARD
    const flutterL = Math.sin(this.panicPhase);
    const flutterR = -flutterL;
    // Loss of trim: legs drop ~30 deg downward. The up-stroke stops just below the body line so a
    // thigh never sweeps up across the chase-camera lens; the scissor stays fast and wide downward.
    const panicHipXBase = 0.52;
    const panicHipXL = panicHipXBase + flutterL * 0.42; // swings [+0.10 .. +0.94 rad] vertically
    const panicHipXR = panicHipXBase + flutterR * 0.42;
    const panicKneeXL = -0.06 - Math.max(0, -flutterL) * 0.42;
    const panicKneeXR = -0.06 - Math.max(0, -flutterR) * 0.42;
    const panicAnkleXL = 0.42 + Math.cos(this.panicPhase) * 0.42; // fins whip steeply downward
    const panicAnkleXR = 0.42 - Math.cos(this.panicPhase) * 0.42;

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
      -(nH * hoverHipY + nF * frogHipY + nP * 0.03),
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
      nH * hoverHipY + nF * frogHipY + nP * 0.03,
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

    // --- Hydrodynamic Split-Fin Blade Flex (vertex shader bend + subtle twist driven by kick phase) ---
    const hoverFinBend = Math.sin(this.elapsed * 0.7 - 0.6) * 0.12;

    let frogFinBend = 0;
    let frogFinTwist = 0;
    if (frogCycle < 0.34) {
      const u = frogCycle / 0.34;
      frogFinBend = -Math.sin(u * Math.PI) * 0.22;
      frogFinTwist = -Math.sin(u * Math.PI) * 0.16;
    } else if (frogCycle < 0.58) {
      // Strong hydrodynamic flex during frog power stroke sweep
      const u = (frogCycle - 0.34) / 0.24;
      const stroke = Math.sin(u * Math.PI);
      frogFinBend = stroke * 0.68;
      frogFinTwist = stroke * 0.40;
    } else {
      const u = (frogCycle - 0.58) / 0.42;
      frogFinBend = Math.sin((1 - u) * Math.PI * 0.5) * 0.08;
    }

    // Panic flutter-kick: fast out-of-phase whipping flex opposing each leg's kick velocity
    const panicFinBendL = -Math.cos(this.panicPhase) * 0.86;
    const panicFinBendR = Math.cos(this.panicPhase) * 0.86;
    const panicFinTwistL = Math.sin(this.panicPhase) * 0.20;
    const panicFinTwistR = -Math.sin(this.panicPhase) * 0.20;

    const leftBend = nH * hoverFinBend + nF * frogFinBend + nP * panicFinBendL;
    const rightBend = nH * hoverFinBend + nF * frogFinBend + nP * panicFinBendR;
    const leftTwist = -(nF * frogFinTwist + nP * panicFinTwistL);
    const rightTwist = nF * frogFinTwist + nP * panicFinTwistR;
    this.rig.setFinFlex(leftBend, rightBend, leftTwist, rightTwist);
  }
}
