import * as THREE from 'three';
import type { DiveController } from '../core/DiveController';
import type { KickStrokeEvents } from '../rendering/SiltSystem';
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

  // Per-frame kick stroke triggers read by SiltSystem (zero allocations)
  public readonly kickEvents: KickStrokeEvents = {
    leftPanicStroke: false,
    rightPanicStroke: false,
    frogPowerStroke: false,
  };

  // Smoothly blended state weights (no snapping)
  private frogWeight = 0;
  private panicWeight = 0;
  private wristWeight = 0;
  private moveWeight = 0;
  private limpWeight = 0;

  // Cycle phases & edge-crossing trackers
  private elapsed = 0;
  private frogPhase = 0;
  private panicPhase = 0;
  private prevFrogCycle = 0;
  private prevFlutterL = 0;
  private prevFlutterR = 0;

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
  private readonly limpQuat = new THREE.Quaternion();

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
    this.limpWeight = 0;
    this.kickEvents.leftPanicStroke = false;
    this.kickEvents.rightPanicStroke = false;
    this.kickEvents.frogPowerStroke = false;

    // Horizontal prone trim when hovering: body pitches only modestly even when looking down
    const rawPitch = THREE.MathUtils.clamp(cameraPitch * 0.24, -0.36, 0.34);
    const clampedPitch = wristZoomActive
      ? THREE.MathUtils.clamp(rawPitch, -0.28, 0.28)
      : rawPitch;
    this.targetBodyEuler.set(clampedPitch + VISUAL_TRIM_PITCH, cameraYaw, 0, 'YXZ');
    this.bodyQuat.setFromEuler(this.targetBodyEuler);
    this.rig.root.quaternion.copy(this.bodyQuat);
    this.rig.root.updateMatrixWorld(true);

    this.applyJointPoses(1.0, cameraYaw, cameraPitch, 0.35, 0, 0, 0, 0, aimTargetWorld);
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

    const phys = controller.physiology;
    const isLimp = controller.physiologySim.isLimp;
    const narcosis = phys.narcosis;
    const oxTox = phys.oxToxLoad;
    const hpns = phys.hpns;

    // 1. Blend animation state weights smoothly (frame-rate independent)
    const targetFrog = !isLimp && controller.isFrogKicking ? 1 : 0;
    const targetPanic = !isLimp && controller.isPanicKicking ? 1 : 0;
    const targetWrist = !isLimp && controller.wristZoomHeld ? 1 : 0;
    const targetMove = !isLimp && controller.isMoving ? 1 : 0;
    const targetLimp = isLimp ? 1 : 0;

    const frogAlpha = 1 - Math.exp(-5.5 * dt);
    const panicAlpha = 1 - Math.exp(-8.0 * dt);
    const wristAlpha = 1 - Math.exp(-8.5 * dt);
    const moveAlpha = 1 - Math.exp(-3.5 * dt);
    const limpAlpha = 1 - Math.exp(-2.2 * dt);

    this.frogWeight += (targetFrog - this.frogWeight) * frogAlpha;
    this.panicWeight += (targetPanic - this.panicWeight) * panicAlpha;
    this.wristWeight += (targetWrist - this.wristWeight) * wristAlpha;
    this.moveWeight += (targetMove - this.moveWeight) * moveAlpha;
    this.limpWeight += (targetLimp - this.limpWeight) * limpAlpha;

    // Advance kick oscillators & emit stroke-crossing events for SiltSystem fin-tip raycasts
    // Controlled Frog-Kick: ~0.75 Hz deliberate sweep + glide
    this.frogPhase = (this.frogPhase + dt * 0.75 * Math.PI * 2) % (Math.PI * 2);
    const curFrogCycle = this.frogPhase / (Math.PI * 2);
    // Panic Flutter-Kick: ~3.6 Hz rapid frantic scissor kick
    this.panicPhase = (this.panicPhase + dt * 3.6 * Math.PI * 2) % (Math.PI * 2);
    const curFlutterL = Math.sin(this.panicPhase);
    const curFlutterR = -curFlutterL;

    this.kickEvents.leftPanicStroke =
      !isLimp &&
      this.panicWeight > 0.28 &&
      this.prevFlutterL < 0.68 &&
      curFlutterL >= 0.68;
    this.kickEvents.rightPanicStroke =
      !isLimp &&
      this.panicWeight > 0.28 &&
      this.prevFlutterR < 0.68 &&
      curFlutterR >= 0.68;
    this.kickEvents.frogPowerStroke =
      !isLimp &&
      this.frogWeight > 0.45 &&
      this.panicWeight < 0.25 &&
      this.prevFrogCycle < 0.44 &&
      curFrogCycle >= 0.44;

    this.prevFrogCycle = curFrogCycle;
    this.prevFlutterL = curFlutterL;
    this.prevFlutterR = curFlutterR;

    // 2. Smoothly rotate whole diver body in horizontal prone trim toward camera yaw
    // Panic introduces noticeable pitch/roll instability; Narcosis adds sluggish drift; Limp rolls slackly
    const panicRoll = Math.cos(this.panicPhase * 0.72) * 0.18 * this.panicWeight;
    const panicPitch = (0.08 + Math.sin(this.panicPhase * 0.85) * 0.12) * this.panicWeight;
    const strafeRoll = -controller.inputRight * 0.18;

    const hoverWeight = Math.max(0, 1 - this.frogWeight - this.panicWeight);
    const hoverPitchSway = Math.sin(this.elapsed * 0.65) * 0.028 * hoverWeight;
    const hoverRollSway = Math.cos(this.elapsed * 0.48) * 0.032 * hoverWeight;
    const narcosisRollSway = Math.sin(this.elapsed * 0.52) * 0.085 * narcosis;
    const limpRoll = Math.sin(this.elapsed * 0.35) * 0.38 * this.limpWeight;
    const limpPitch = -0.26 * this.limpWeight;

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
      THREE.MathUtils.lerp(bodyPitch + VISUAL_TRIM_PITCH, limpPitch, this.limpWeight),
      cameraYaw,
      THREE.MathUtils.lerp(
        panicRoll + strafeRoll + hoverRollSway + narcosisRollSway,
        limpRoll,
        this.limpWeight
      ),
      'YXZ'
    );
    this.targetBodyQuat.setFromEuler(this.targetBodyEuler);

    // Narcosis slows body tracking responsiveness (inertia lag); Limp drifts very slowly
    const baseBodyRate = THREE.MathUtils.lerp(3.6, 1.35, narcosis);
    const bodyRate = THREE.MathUtils.lerp(baseBodyRate, 0.45, this.limpWeight);
    const bodySlerp = 1 - Math.exp(-bodyRate * dt);
    this.bodyQuat.slerp(this.targetBodyQuat, bodySlerp);
    this.rig.root.quaternion.copy(this.bodyQuat);

    // 3. Apply torso/head/torch aim slerp & procedural limb kinematics + physiological tremors/spasms/limp
    this.applyJointPoses(
      dt,
      cameraYaw,
      cameraPitch,
      controller.breath.swell,
      phys.panic,
      narcosis,
      oxTox,
      hpns,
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
    narcosis: number,
    oxTox: number,
    hpns: number,
    aimTargetWorld?: THREE.Vector3
  ): void {
    const hoverWeight = Math.max(0, 1 - this.frogWeight - this.panicWeight);
    const activeControl = 1.0 - this.limpWeight;

    // OxTox CNS micro-spasms (sharp intermittent involuntary muscle jolts)
    let spasmX = 0;
    let spasmY = 0;
    let spasmZ = 0;
    if (oxTox > 0.08 && activeControl > 0.05) {
      const gateA = Math.max(0, Math.sin(this.elapsed * 17.3) * Math.sin(this.elapsed * 6.7 + 0.9));
      const gateB = Math.max(0, Math.cos(this.elapsed * 23.1) * Math.sin(this.elapsed * 5.3 - 1.2));
      const burst = (Math.pow(gateA, 3.0) - Math.pow(gateB, 3.0)) * oxTox * activeControl;
      spasmX = burst * 0.22;
      spasmY = Math.sin(this.elapsed * 31.7) * Math.abs(burst) * 0.20;
      spasmZ = Math.cos(this.elapsed * 27.4) * Math.abs(burst) * 0.16;
    }

    // HPNS high-frequency tremor (11-19 Hz procedural jitter on hands, forearms, and torch beam)
    let hpnsHandX = 0;
    let hpnsHandY = 0;
    let hpnsForearmX = 0;
    let hpnsForearmY = 0;
    let hpnsHeadX = 0;
    let hpnsHeadY = 0;
    if (hpns > 0.04 && activeControl > 0.05) {
      const h = hpns * activeControl;
      hpnsHandX =
        (Math.sin(this.elapsed * 74.0) * 0.55 + Math.sin(this.elapsed * 108.0 + 1.3) * 0.45) *
        0.075 *
        h;
      hpnsHandY =
        (Math.cos(this.elapsed * 68.0 + 0.7) * 0.55 + Math.sin(this.elapsed * 116.0) * 0.45) *
        0.085 *
        h;
      hpnsForearmX =
        (Math.sin(this.elapsed * 86.0 + 2.1) * 0.6 + Math.cos(this.elapsed * 124.0) * 0.4) *
        0.095 *
        h;
      hpnsForearmY =
        (Math.cos(this.elapsed * 79.0 - 0.5) * 0.6 + Math.sin(this.elapsed * 112.0) * 0.4) *
        0.095 *
        h;
      hpnsHeadX = Math.sin(this.elapsed * 62.0) * 0.032 * h;
      hpnsHeadY = Math.cos(this.elapsed * 58.0 + 1.1) * 0.036 * h;
    }

    // --- Upper Torso & Head Aim Slerp toward camera forward ray (lagged by narcosis) ---
    this.camAimEuler.set(cameraPitch, cameraYaw, 0, 'YXZ');
    this.camAimQuat.setFromEuler(this.camAimEuler);
    this.invBodyQuat.copy(this.bodyQuat).invert();
    this.localAimDelta.copy(this.invBodyQuat).multiply(this.camAimQuat);
    this.localAimEuler.setFromQuaternion(this.localAimDelta, 'YXZ');

    const aimYaw = THREE.MathUtils.clamp(this.localAimEuler.y, -0.78, 0.78);
    const aimPitch = THREE.MathUtils.clamp(this.localAimEuler.x, -0.95, 0.65);
    const aimSlerpRate = THREE.MathUtils.lerp(6.0, 2.2, narcosis);
    const aimSlerp = Math.min(1, aimSlerpRate * dt);

    // Torso leads gently into aim without breaking horizontal trim
    this.scratchEuler.set(
      THREE.MathUtils.lerp(
        THREE.MathUtils.clamp(aimPitch * 0.22, -0.28, 0.25) + spasmX * 0.45,
        -0.14,
        this.limpWeight
      ),
      THREE.MathUtils.lerp(aimYaw * 0.25 + spasmY * 0.35, 0.06, this.limpWeight),
      spasmZ * 0.35,
      'YXZ'
    );
    this.scratchQuat.setFromEuler(this.scratchEuler);
    this.torsoAimQuat.slerp(this.scratchQuat, aimSlerp);
    this.rig.torsoPivot.quaternion.copy(this.torsoAimQuat);

    // Head looks directly toward aim (or droops forward when limp)
    const activeHeadPitch = THREE.MathUtils.lerp(
      THREE.MathUtils.clamp(aimPitch * 0.65 + 0.08 + HEAD_REST_LIFT, -0.40, 0.72),
      0.04 + HEAD_REST_LIFT,
      this.wristWeight
    );
    const activeHeadYaw = THREE.MathUtils.lerp(aimYaw * 0.55, 0.2, this.wristWeight);
    const headPitch = THREE.MathUtils.lerp(
      activeHeadPitch + spasmX * 0.65 + hpnsHeadX,
      -0.25,
      this.limpWeight
    );
    const headYaw = THREE.MathUtils.lerp(
      activeHeadYaw + spasmY * 0.65 + hpnsHeadY,
      0.14,
      this.limpWeight
    );
    this.scratchEuler.set(headPitch, headYaw, spasmZ * 0.5, 'YXZ');
    this.scratchQuat.setFromEuler(this.scratchEuler);
    this.headAimQuat.slerp(this.scratchQuat, aimSlerp);
    this.rig.headPivot.quaternion.copy(this.headAimQuat);

    // Chest / BCD rhythmic breathing swell synced to breath cycle
    const swellScale = 1.0 + (breathSwell - 0.5) * (0.048 + panic * 0.025) * activeControl;
    this.rig.bcdSwellGroup.scale.set(
      1.0 + (swellScale - 1.0) * 0.5,
      swellScale,
      1.0
    );

    // --- Right Arm (Dive Torch aims cleanly along the camera's forward ray + HPNS tremor + OxTox spasms) ---
    this.rig.root.updateMatrixWorld(true);
    this.rig.torsoPivot.getWorldQuaternion(this.invTorsoWorldQuat).invert();

    const panicArmShakeX = Math.sin(this.panicPhase * 1.15) * 0.22 * this.panicWeight;
    const panicArmShakeY = Math.cos(this.panicPhase * 0.92) * 0.18 * this.panicWeight;
    const hoverArmFloat = Math.sin(this.elapsed * 0.9) * 0.022 * hoverWeight;

    // Slight natural elbow bend kept minimal so torchMount -Z aligns directly with camera ray
    const baseRightElbowX = THREE.MathUtils.lerp(0.04, -0.10, this.wristWeight);
    const baseRightElbowY = THREE.MathUtils.lerp(0.05, 0.08, this.wristWeight);
    this.rig.rightElbow.rotation.set(
      THREE.MathUtils.lerp(baseRightElbowX + hpnsForearmX + spasmX * 0.8, 0.35, this.limpWeight),
      THREE.MathUtils.lerp(baseRightElbowY + hpnsForearmY + spasmY * 0.7, -0.12, this.limpWeight),
      spasmZ * 0.5
    );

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
        -baseRightElbowX + hoverArmFloat + panicArmShakeX + hpnsHandX + spasmX * 0.6,
        -baseRightElbowY + panicArmShakeY + hpnsHandY + spasmY * 0.6,
        0,
        'YXZ'
      );
      this.scratchQuat.setFromEuler(this.scratchEuler);
      this.elbowBaseQuat.multiply(this.scratchQuat);
    } else {
      this.scratchEuler.set(
        aimPitch * 0.8 + hoverArmFloat + panicArmShakeX + hpnsHandX + spasmX * 0.6,
        aimYaw * 0.8 + panicArmShakeY + hpnsHandY + spasmY * 0.6,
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

    // When limp (hypercapnia / out-of-air blackout), right arm droops loose downward
    if (this.limpWeight > 0.001) {
      this.scratchEuler.set(-0.78 + Math.sin(this.elapsed * 0.6) * 0.06, -0.22, 0.14, 'YXZ');
      this.limpQuat.setFromEuler(this.scratchEuler);
      this.elbowBaseQuat.slerp(this.limpQuat, this.limpWeight);
    }

    this.rightArmAimQuat.slerp(this.elbowBaseQuat, aimSlerp);
    this.rig.rightShoulder.quaternion.copy(this.rightArmAimQuat);

    // --- Left Arm (Relaxed trim -> Panic flail -> WristZoom raised close-up -> Limp droop) ---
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

    // WristZoom pose: swing left arm clearly outward (-X) and forward so camera has an unobstructed
    // over-the-left-shoulder view of console, straps, buckles, forearm & dive glove.
    const wzShoulderX = 0.16;
    const wzShoulderY = 0.98;
    const wzShoulderZ = -0.10;
    const wzElbowX = 1.04;
    const wzElbowY = -0.32;

    const lShX = THREE.MathUtils.lerp(baseLeftShoulderX, wzShoulderX, this.wristWeight) - hpnsHandX * 0.7 + spasmX * 0.7;
    const lShY = THREE.MathUtils.lerp(baseLeftShoulderY, wzShoulderY, this.wristWeight) + hpnsHandY * 0.7 - spasmY * 0.6;
    const lShZ = THREE.MathUtils.lerp(0, wzShoulderZ, this.wristWeight);
    const lElX = THREE.MathUtils.lerp(baseLeftElbowX, wzElbowX, this.wristWeight) - hpnsForearmX * 0.6 + spasmX * 0.7;
    const lElY = THREE.MathUtils.lerp(baseLeftElbowY, wzElbowY, this.wristWeight) - hpnsForearmY * 0.6;

    this.rig.leftShoulder.rotation.set(
      THREE.MathUtils.lerp(lShX, -0.74 + Math.cos(this.elapsed * 0.55) * 0.06, this.limpWeight),
      THREE.MathUtils.lerp(lShY, 0.26, this.limpWeight),
      THREE.MathUtils.lerp(lShZ, -0.12, this.limpWeight)
    );
    this.rig.leftElbow.rotation.set(
      THREE.MathUtils.lerp(lElX, 0.32, this.limpWeight),
      THREE.MathUtils.lerp(lElY, 0.10, this.limpWeight),
      0
    );

    // --- LEGS & FINS (Trim Hover vs Controlled Frog-Kick vs Panic Flutter-Kick vs Limp) ---
    // Note: legs extend along +Z, so +X rotation pitches legs DOWNWARD (-Y) and -X bends UPWARD (+Y).

    // 1) Trim Hover: crisp horizontal cave-diving trim
    const hoverHipX = 0.06 + LEG_HANG + Math.sin(this.elapsed * 0.7) * 0.022;
    const hoverHipY = 0.04;
    const hoverKneeX = -0.30 + Math.cos(this.elapsed * 0.7) * 0.025;
    const hoverAnkleX = 0.24;

    // 2) Controlled Frog-Kick (~0.75 Hz): horizontal outward knee-spread + power sweep + flat glide
    const frogCycle = this.frogPhase / (Math.PI * 2);
    let frogSpread = 0;
    let frogKneeFlex = 0;
    let frogAnkleFlare = 0;
    if (frogCycle < 0.34) {
      const u = frogCycle / 0.34;
      const ease = 0.5 - 0.5 * Math.cos(u * Math.PI);
      frogSpread = ease;
      frogKneeFlex = ease;
      frogAnkleFlare = -0.24 * ease;
    } else if (frogCycle < 0.58) {
      const u = (frogCycle - 0.34) / 0.24;
      const ease = 0.5 - 0.5 * Math.cos(u * Math.PI);
      frogSpread = 1.0 - ease;
      frogKneeFlex = 1.0 - ease * 0.92;
      frogAnkleFlare = Math.sin(u * Math.PI) * 0.45;
    } else {
      const u = (frogCycle - 0.58) / 0.42;
      frogSpread = 0;
      frogKneeFlex = 0.08 * (1 - u);
      frogAnkleFlare = 0;
    }

    const frogHipX = 0.06 + LEG_HANG + frogKneeFlex * 0.04 + frogSpread * 0.10;
    const frogHipY = 0.03 + frogSpread * 0.56;
    const frogHipZ = frogSpread * 0.26;
    const frogKneeX = -0.20 - frogKneeFlex * 0.66;
    const frogAnkleX = 0.20 + frogAnkleFlare;
    const frogAnkleY = frogSpread * 0.52;

    // 3) Panic Flutter-Kick (~3.6 Hz): fast vertical scissor legs pitching fins sharply DOWNWARD
    const flutterL = Math.sin(this.panicPhase);
    const flutterR = -flutterL;
    const panicHipXBase = 0.52;
    const panicHipXL = panicHipXBase + flutterL * 0.42;
    const panicHipXR = panicHipXBase + flutterR * 0.42;
    const panicKneeXL = -0.06 - Math.max(0, -flutterL) * 0.42;
    const panicKneeXR = -0.06 - Math.max(0, -flutterR) * 0.42;
    const panicAnkleXL = 0.42 + Math.cos(this.panicPhase) * 0.42;
    const panicAnkleXR = 0.42 - Math.cos(this.panicPhase) * 0.42;

    // Normalize blend weights across the three active leg states
    const wHover = hoverWeight;
    const wFrog = this.frogWeight;
    const wPanic = this.panicWeight;
    const wSum = wHover + wFrog + wPanic || 1;
    const nH = wHover / wSum;
    const nF = wFrog / wSum;
    const nP = wPanic / wSum;

    // Limp legs dangle slackly downward & slightly splayed
    const limpHipX = 0.68 + Math.sin(this.elapsed * 0.5) * 0.04;
    const limpKneeX = -0.18;
    const limpAnkleX = 0.46;

    // Apply blended Left Leg
    this.rig.leftHip.rotation.set(
      THREE.MathUtils.lerp(nH * hoverHipX + nF * frogHipX + nP * panicHipXL + spasmX * 0.35, limpHipX, this.limpWeight),
      THREE.MathUtils.lerp(-(nH * hoverHipY + nF * frogHipY + nP * 0.03), -0.12, this.limpWeight),
      THREE.MathUtils.lerp(-(nF * frogHipZ), 0, this.limpWeight)
    );
    this.rig.leftKnee.rotation.set(
      THREE.MathUtils.lerp(nH * hoverKneeX + nF * frogKneeX + nP * panicKneeXL, limpKneeX, this.limpWeight),
      0,
      0
    );
    this.rig.leftAnkle.rotation.set(
      THREE.MathUtils.lerp(nH * hoverAnkleX + nF * frogAnkleX + nP * panicAnkleXL, limpAnkleX, this.limpWeight),
      THREE.MathUtils.lerp(-(nF * frogAnkleY), 0, this.limpWeight),
      0
    );

    // Apply blended Right Leg
    this.rig.rightHip.rotation.set(
      THREE.MathUtils.lerp(nH * hoverHipX + nF * frogHipX + nP * panicHipXR - spasmX * 0.35, limpHipX + 0.06, this.limpWeight),
      THREE.MathUtils.lerp(nH * hoverHipY + nF * frogHipY + nP * 0.03, 0.14, this.limpWeight),
      THREE.MathUtils.lerp(nF * frogHipZ, 0, this.limpWeight)
    );
    this.rig.rightKnee.rotation.set(
      THREE.MathUtils.lerp(nH * hoverKneeX + nF * frogKneeX + nP * panicKneeXR, limpKneeX - 0.06, this.limpWeight),
      0,
      0
    );
    this.rig.rightAnkle.rotation.set(
      THREE.MathUtils.lerp(nH * hoverAnkleX + nF * frogAnkleX + nP * panicAnkleXR, limpAnkleX, this.limpWeight),
      THREE.MathUtils.lerp(nF * frogAnkleY, 0, this.limpWeight),
      0
    );

    // Keep setFinFlex hook for rig API compatibility
    this.rig.setFinFlex(0, 0, 0, 0);
  }
}
