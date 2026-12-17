import * as THREE from 'three';
import type { DiveController } from '../core/DiveController';
import type { KickStrokeEvents } from '../rendering/SiltSystem';
import type { DiverRig } from './DiverRig';

// ---------------------------------------------------------------------------------------------
// Rig conventions (cave_diver.glb, authored PRONE): +Y = diver's back, -Y = belly, -Z = head,
// +Z = feet. Legs extend along +Z: +X on a hip/knee/ankle swings the limb DOWN toward the belly,
// -X swings it UP toward the back, so anatomical knee flexion (heel toward the butt) is NEGATIVE
// knee X. Arms extend along -Z: +X raises an arm toward the back, -X lowers it toward the floor.
// Elbow flexion folds the forearm toward the upper arm's local +Y side (+X elbow), which, once the
// upper arm is lowered, brings the forearm forward under the chest (the elbow crease faces ahead).
// ---------------------------------------------------------------------------------------------

const TAU = Math.PI * 2;

// Body trim. The body pitch comes from actual travel (vertical velocity), not from the camera, so
// looking down a shaft no longer tips the diver nose-down into a "hanging" silhouette.
const VISUAL_TRIM_PITCH = 0.06; // ~3.4 deg head-up neutral trim
const BODY_PITCH_LIMIT = 0.45; // max nose-down / nose-up while actively ascending / descending
const CAMERA_PITCH_INFLUENCE = 0.12;
const MAX_BANK = 0.35;

// Rest head lift for the sculpted model (its neutral head faces forward-down): in trim a cave diver
// looks ahead, so the masked face lifts toward the line of travel without the hood touching the valves.
const HEAD_REST_LIFT = 0.55;

// Anatomical joint limits (radians)
const KNEE_X_MIN = -1.9;
const KNEE_X_MAX = 0;
const HIP_X_MIN = -0.45;
const HIP_X_MAX = 0.6;
const ANKLE_X_MIN = -0.6;
const ANKLE_X_MAX = 0.7;

// Hover / cave trim legs: thighs in line with the torso, knees bent so the fins ride up behind,
// ankles dorsiflexed so the blades sit roughly horizontal.
const HOVER_HIP_X = -0.04;
const HOVER_HIP_Y = 0.06; // abduction (mirrored for the left leg)
const HOVER_KNEE_X = -0.55;
const HOVER_ANKLE_X = 0.4;

// Relaxed left-arm trim: upper arm hanging down along the ribs, elbow bent ~69 deg so the forearm and
// hand come forward / in under the chest. Identical in hover, swim and sprint (no flailing).
const LEFT_TRIM_SH_X = -1.45;
const LEFT_TRIM_SH_Y = -0.12; // slight medial swing keeps the elbow close to the ribs
const LEFT_TRIM_EL_X = 1.2;
const LEFT_TRIM_EL_Y = -0.18; // forearm angled in toward the midline

// WristZoom: left forearm raised ahead of the mask, slightly across the midline, console on the
// dorsal forearm tilted back toward the eyes (the WristZoom camera anchor sits above-left of the head).
const LEFT_WRIST_SH_X = -0.25;
const LEFT_WRIST_SH_Y = -0.15;
const LEFT_WRIST_EL_X = 0.5;
const LEFT_WRIST_EL_Y = -0.15;

// Right arm holds the torch forward with a ~45 deg elbow bend (elbow low, forearm on the aim line)
const RIGHT_TORCH_EL_X = 0.78;
const RIGHT_TORCH_EL_Y = 0.12;
// Torch aim limits relative to the torso (+yaw = toward the diver's left, across the head)
const TORCH_AIM_YAW_LEFT = 0.6;
const TORCH_AIM_YAW_RIGHT = -0.9;
const TORCH_AIM_PITCH_MIN = -0.95;
const TORCH_AIM_PITCH_MAX = 0.7;

// Joint target low-pass rates (1/s)
const LEG_SMOOTH_RATE = 12.0;
const ARM_SMOOTH_RATE = 9.0;

// Pose channels (Euler XYZ triplets) driven through exponential smoothing
const LSH = 0;
const LEL = 3;
const REL = 6;
const LHIP = 9;
const LKNEE = 12;
const LANK = 15;
const RHIP = 18;
const RKNEE = 21;
const RANK = 24;
const POSE_CHANNELS = 27;

export type LeftArmIkMode = 'normal' | 'ropeGrip' | 'wallSearch';
export type RightArmIkMode = 'normal' | 'towBuddy';

export interface ArmIkOverrides {
  leftMode: LeftArmIkMode;
  leftTargetWorld: THREE.Vector3;
  leftUpHintWorld: THREE.Vector3;
  rightMode: RightArmIkMode;
  rightTargetWorld: THREE.Vector3;
}

const UPPER_ARM_LEN = 0.28;
const FOREARM_PALM_LEN = 0.33;
const IK_REACH_FRACTION = 0.95;
const IK_BLEND_TIME = 0.3; // seconds for a full smoothstep blend in/out
const IK_SMOOTH_RATE = 12.0;
// IK anatomical clamps (Euler XYZ). Y ranges are for the LEFT arm (+Y = lateral); mirrored for right.
const IK_SH_X_MIN = -1.3;
const IK_SH_X_MAX = 1.2;
const IK_SH_Y_LATERAL = 1.0;
const IK_SH_Y_MEDIAL = 0.7;
const IK_SH_Z_LIMIT = 0.35;
const IK_EL_X_MIN = -0.1;
const IK_EL_X_MAX = 2.1;
const IK_EL_Y_LIMIT = 0.6;
const IK_EL_TWIST_LIMIT = 0.3;

const clamp = THREE.MathUtils.clamp;
const lerp = THREE.MathUtils.lerp;

function smooth01(t: number): number {
  const x = t < 0 ? 0 : t > 1 ? 1 : t;
  return x * x * (3 - 2 * x);
}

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
  private leftIkRamp = 0;
  private rightIkRamp = 0;
  private leftIkWeight = 0;
  private rightIkWeight = 0;
  private freeFlowWeight = 0;
  private valveOpenWeight = 0;
  private decoHangWeight = 0;
  private speedFactor = 0;

  // Optional Level 2 IK overrides (left hand rope grip / wall search, right hand buddy tow)
  public readonly armIk: ArmIkOverrides = {
    leftMode: 'normal',
    leftTargetWorld: new THREE.Vector3(),
    leftUpHintWorld: new THREE.Vector3(0, 1, 0),
    rightMode: 'normal',
    rightTargetWorld: new THREE.Vector3(),
  };

  // Level-driven pose & inertia hooks (defaults keep sandbox identical)
  private targetFreeFlow = false;
  private targetValveOpen = false;
  private targetDecoHang = false;
  private rotationalInertiaMult = 1.0;

  // Cycle phases & edge-crossing trackers
  private elapsed = 0;
  private frogPhase = 0;
  private panicPhase = 0;
  private prevFrogCycle = 0;
  private prevFlutterL = 0;
  private prevFlutterR = 0;
  private bonkTimer = 0;

  // Turn / travel trackers (bank, spine follow-through, velocity pitch)
  private prevCameraYaw = 0;
  private hasPrevYaw = false;
  private yawRateSmoothed = 0;
  private bankSmoothed = 0;
  private velPitchSmoothed = 0;
  private legTrail = 0;

  // Frog-kick shape scratch outputs (written by frogShape)
  private shSpread = 0;
  private shFlex = 0;
  private shExt = 0;
  private shFlare = 0;

  // Smoothed joint pose channels (current) and per-frame targets
  private readonly pose = new Float32Array(POSE_CHANNELS);
  private readonly poseTarget = new Float32Array(POSE_CHANNELS);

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
  private readonly desiredTorchDirLocal = new THREE.Vector3();
  private readonly localNegZ = new THREE.Vector3(0, 0, -1);
  private readonly rightElbowInvQuat = new THREE.Quaternion();
  private readonly rightShoulderTargetQuat = new THREE.Quaternion();
  private readonly wristDeflectQuat = new THREE.Quaternion();
  private readonly limpQuat = new THREE.Quaternion();

  // Analytical 2-bone arm IK scratch buffers (zero per-frame allocations)
  private readonly invTorsoMat = new THREE.Matrix4();
  private readonly ikTargetLocal = new THREE.Vector3();
  private readonly ikShoulderLocal = new THREE.Vector3();
  private readonly ikToTarget = new THREE.Vector3();
  private readonly ikDirU = new THREE.Vector3();
  private readonly ikPole = new THREE.Vector3();
  private readonly ikBendAxis = new THREE.Vector3();
  private readonly ikUpperDir = new THREE.Vector3();
  private readonly ikForeDir = new THREE.Vector3();
  private readonly ikUpHintLocal = new THREE.Vector3();
  private readonly ikCurUp = new THREE.Vector3();
  private readonly ikTwistAxis = new THREE.Vector3();
  private readonly ikCross = new THREE.Vector3();
  private readonly ikEuler = new THREE.Euler(0, 0, 0, 'XYZ');
  private readonly ikShoulderQuat = new THREE.Quaternion();
  private readonly ikForeQuat = new THREE.Quaternion();
  private readonly ikElbowQuat = new THREE.Quaternion();
  private readonly ikInvShoulderQuat = new THREE.Quaternion();
  private readonly leftIkShoulderSm = new THREE.Quaternion();
  private readonly leftIkElbowSm = new THREE.Quaternion();
  private readonly rightIkShoulderSm = new THREE.Quaternion();
  private readonly rightIkElbowSm = new THREE.Quaternion();
  private readonly leftShoulderBaseQuat = new THREE.Quaternion();
  private readonly leftElbowBaseQuat = new THREE.Quaternion();
  private readonly rightElbowBaseQuat = new THREE.Quaternion();

  constructor(rig: DiverRig) {
    this.rig = rig;
  }

  public triggerBonkRecoil(): void {
    this.bonkTimer = 0.65;
  }

  public setRotationalInertiaMult(mult: number): void {
    this.rotationalInertiaMult = Math.max(0.25, Math.min(2.0, mult));
  }

  public setFreeFlowPose(active: boolean, valveOpen: boolean): void {
    this.targetFreeFlow = active;
    this.targetValveOpen = active && valveOpen;
  }

  public setDecoHangPose(active: boolean): void {
    this.targetDecoHang = active;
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
    this.speedFactor = 0;
    // IK never snaps: it blends in from the relaxed pose over IK_BLEND_TIME during update()
    this.leftIkRamp = 0;
    this.rightIkRamp = 0;
    this.leftIkWeight = 0;
    this.rightIkWeight = 0;
    this.freeFlowWeight = this.targetFreeFlow ? 1 : 0;
    this.valveOpenWeight = this.targetValveOpen ? 1 : 0;
    this.decoHangWeight = this.targetDecoHang ? 1 : 0;
    this.kickEvents.leftPanicStroke = false;
    this.kickEvents.rightPanicStroke = false;
    this.kickEvents.frogPowerStroke = false;

    this.prevCameraYaw = cameraYaw;
    this.hasPrevYaw = true;
    this.yawRateSmoothed = 0;
    this.bankSmoothed = 0;
    this.velPitchSmoothed = 0;
    this.legTrail = 0;

    // Horizontal prone trim: only a small camera-pitch influence (suppressed in WristZoom)
    const wristCalm = wristZoomActive ? 0 : 1;
    const rawPitch = clamp(
      VISUAL_TRIM_PITCH + clamp(cameraPitch * CAMERA_PITCH_INFLUENCE * wristCalm, -0.12, 0.1),
      -BODY_PITCH_LIMIT,
      BODY_PITCH_LIMIT
    );
    const pitch = wristZoomActive ? clamp(rawPitch, -0.28, 0.28) : rawPitch;
    this.targetBodyEuler.set(pitch, cameraYaw, 0, 'YXZ');
    this.bodyQuat.setFromEuler(this.targetBodyEuler);
    this.rig.root.quaternion.copy(this.bodyQuat);
    this.rig.root.updateMatrixWorld(true);

    this.applyJointPoses(1 / 60, cameraYaw, cameraPitch, 0.35, 0, 0, 0, 0, aimTargetWorld, true);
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
    if (this.bonkTimer > 0) {
      this.bonkTimer = Math.max(0, this.bonkTimer - dt);
    }

    const phys = controller.physiology;
    const isLimp = controller.physiologySim.isLimp;
    const narcosis = phys.narcosis;
    const oxTox = phys.oxToxLoad;
    const hpns = phys.hpns;

    // 1. Blend animation state weights smoothly (frame-rate independent)
    const targetFrog = !isLimp && controller.isFrogKicking ? 1 : 0;
    // NOTE: isPanicKicking is also set by plain sprinting (Shift / touch stick at the edge). It only
    // selects a faster, stronger but calm flutter kick here - never an arm/leg flail.
    const targetPanic = !isLimp && controller.isPanicKicking ? 1 : 0;
    const targetWrist = !isLimp && controller.wristZoomHeld ? 1 : 0;
    const targetMove = !isLimp && controller.isMoving ? 1 : 0;
    const targetLimp = isLimp ? 1 : 0;
    const leftIkActive = !isLimp && !controller.wristZoomHeld && this.armIk.leftMode !== 'normal';
    const rightIkActive = !isLimp && !controller.wristZoomHeld && this.armIk.rightMode !== 'normal';

    const frogAlpha = 1 - Math.exp(-4.0 * dt);
    const panicAlpha = 1 - Math.exp(-3.5 * dt);
    const wristAlpha = 1 - Math.exp(-8.5 * dt);
    const moveAlpha = 1 - Math.exp(-3.0 * dt);
    const limpAlpha = 1 - Math.exp(-2.2 * dt);
    const ffAlpha = 1 - Math.exp(-6.0 * dt);
    const valveAlpha = 1 - Math.exp(-10.0 * dt);
    const decoAlpha = 1 - Math.exp(-3.5 * dt);

    this.frogWeight += (targetFrog - this.frogWeight) * frogAlpha;
    this.panicWeight += (targetPanic - this.panicWeight) * panicAlpha;
    this.wristWeight += (targetWrist - this.wristWeight) * wristAlpha;
    if (this.wristWeight < 0.001) this.wristWeight = 0;
    if (this.wristWeight > 0.999) this.wristWeight = 1;
    this.moveWeight += (targetMove - this.moveWeight) * moveAlpha;
    this.limpWeight += (targetLimp - this.limpWeight) * limpAlpha;
    this.freeFlowWeight += ((this.targetFreeFlow ? 1 : 0) - this.freeFlowWeight) * ffAlpha;
    this.valveOpenWeight += ((this.targetValveOpen ? 1 : 0) - this.valveOpenWeight) * valveAlpha;
    this.decoHangWeight += ((this.targetDecoHang ? 1 : 0) - this.decoHangWeight) * decoAlpha;

    // IK weights: linear ramp shaped by smoothstep (~0.3 s, no instant snaps in or out)
    const ikStep = dt / IK_BLEND_TIME;
    this.leftIkRamp = clamp(this.leftIkRamp + (leftIkActive ? ikStep : -ikStep), 0, 1);
    this.rightIkRamp = clamp(this.rightIkRamp + (rightIkActive ? ikStep : -ikStep), 0, 1);
    this.leftIkWeight = smooth01(this.leftIkRamp);
    this.rightIkWeight = smooth01(this.rightIkRamp);

    // Travel speed (smoothed) drives kick frequency / amplitude
    const vel = controller.velocity;
    const hSpeed = Math.sqrt(vel.x * vel.x + vel.z * vel.z);
    const speed = Math.sqrt(hSpeed * hSpeed + vel.y * vel.y);
    const speedAlpha = 1 - Math.exp(-2.5 * dt);
    this.speedFactor += (clamp(speed / 1.7, 0, 1) - this.speedFactor) * speedAlpha;

    // Advance kick oscillators & emit stroke-crossing events for SiltSystem fin-tip raycasts
    // Calm cave frog kick: ~0.45-0.58 Hz deliberate sweep + glide
    const frogFreq = lerp(0.45, 0.58, this.speedFactor);
    this.frogPhase = (this.frogPhase + dt * frogFreq * TAU) % TAU;
    const curFrogCycle = this.frogPhase / TAU;
    // Sprint flutter: ~0.95-1.12 Hz, smooth and controlled
    const sprintFreq = lerp(0.95, 1.12, this.speedFactor);
    this.panicPhase = (this.panicPhase + dt * sprintFreq * TAU) % TAU;
    const curFlutterL = Math.sin(this.panicPhase);
    const curFlutterR = -curFlutterL;

    this.kickEvents.leftPanicStroke =
      !isLimp && this.panicWeight > 0.28 && this.prevFlutterL < 0.68 && curFlutterL >= 0.68;
    this.kickEvents.rightPanicStroke =
      !isLimp && this.panicWeight > 0.28 && this.prevFlutterR < 0.68 && curFlutterR >= 0.68;
    this.kickEvents.frogPowerStroke =
      !isLimp &&
      this.frogWeight > 0.45 &&
      this.panicWeight < 0.25 &&
      this.prevFrogCycle < 0.44 &&
      curFrogCycle >= 0.44;

    this.prevFrogCycle = curFrogCycle;
    this.prevFlutterL = curFlutterL;
    this.prevFlutterR = curFlutterR;

    // 2. Turn rate (wrap-aware) -> bank, spine follow-through & leg trail
    let yawDelta = this.hasPrevYaw ? cameraYaw - this.prevCameraYaw : 0;
    yawDelta = Math.atan2(Math.sin(yawDelta), Math.cos(yawDelta));
    this.prevCameraYaw = cameraYaw;
    this.hasPrevYaw = true;
    const yawRate = dt > 1e-4 ? clamp(yawDelta / dt, -4, 4) : 0;
    this.yawRateSmoothed += (yawRate - this.yawRateSmoothed) * (1 - Math.exp(-5.0 * dt));

    const wristCalm = 1 - this.wristWeight;

    const turnScale = lerp(0.35, 1.0, this.moveWeight);
    const bankTarget =
      clamp(
        this.yawRateSmoothed * 0.16 * turnScale - controller.inputRight * 0.2,
        -MAX_BANK,
        MAX_BANK
      ) *
      wristCalm *
      (1 - this.limpWeight);
    this.bankSmoothed += (bankTarget - this.bankSmoothed) * (1 - Math.exp(-3.0 * dt));
    this.legTrail = clamp(this.yawRateSmoothed * 0.05, -0.1, 0.1) * lerp(0.4, 1.0, this.moveWeight);

    // 3. Body pitch from actual vertical travel (plus small camera influence), smoothed
    const travelPitch = Math.atan2(vel.y, Math.max(hSpeed, 0.45));
    const velGain = lerp(0.2, 0.65, this.moveWeight);
    const velPitchTarget = clamp(travelPitch * velGain, -BODY_PITCH_LIMIT, BODY_PITCH_LIMIT);
    this.velPitchSmoothed += (velPitchTarget - this.velPitchSmoothed) * (1 - Math.exp(-2.5 * dt));

    const hoverWeight = Math.max(0, 1 - this.frogWeight - this.panicWeight);
    const narcSway = Math.max(0, (narcosis - 0.15) / 0.85);
    // Sprint wobble & body sway damp out completely during WristZoom for a rock-steady console
    const panicRoll = Math.sin(this.elapsed * 1.3) * 0.035 * this.panicWeight * wristCalm;
    const panicPitch = Math.sin(this.elapsed * 1.05) * 0.025 * this.panicWeight * wristCalm;
    const hoverPitchSway = Math.sin(this.elapsed * 0.55) * 0.012 * hoverWeight * wristCalm;
    const hoverRollSway = Math.cos(this.elapsed * 0.42) * 0.015 * hoverWeight * wristCalm;
    const narcosisRollSway = Math.sin(this.elapsed * 0.52) * 0.085 * narcSway * wristCalm;
    const limpRoll = Math.sin(this.elapsed * 0.35) * 0.38 * this.limpWeight;
    const limpPitch = -0.26 * this.limpWeight;

    const camPitchTerm = clamp(cameraPitch * CAMERA_PITCH_INFLUENCE, -0.12, 0.1) * wristCalm;
    const rawBodyPitch = clamp(
      VISUAL_TRIM_PITCH +
        this.velPitchSmoothed * wristCalm +
        camPitchTerm +
        panicPitch +
        hoverPitchSway,
      -BODY_PITCH_LIMIT,
      BODY_PITCH_LIMIT
    );
    const bodyPitch = lerp(rawBodyPitch, clamp(rawBodyPitch, -0.28, 0.28), this.wristWeight);
    this.targetBodyEuler.set(
      lerp(bodyPitch, limpPitch, this.limpWeight),
      cameraYaw,
      lerp(
        this.bankSmoothed * wristCalm + panicRoll + hoverRollSway + narcosisRollSway,
        limpRoll,
        this.limpWeight
      ),
      'YXZ'
    );
    this.targetBodyQuat.setFromEuler(this.targetBodyEuler);

    // Narcosis slows body tracking responsiveness (inertia lag); Limp drifts very slowly
    const baseBodyRate = lerp(3.6, 1.35, narcosis) * this.rotationalInertiaMult;
    const bodyRate = lerp(baseBodyRate, 0.45, this.limpWeight);
    const bodySlerp = 1 - Math.exp(-bodyRate * dt);
    this.bodyQuat.slerp(this.targetBodyQuat, bodySlerp);
    this.rig.root.quaternion.copy(this.bodyQuat);

    // 4. Torso/head/torch aim + smoothed procedural limb kinematics + physiological effects
    this.applyJointPoses(
      dt,
      cameraYaw,
      cameraPitch,
      controller.breath.swell,
      phys.panic,
      narcosis,
      oxTox,
      hpns,
      aimTargetWorld,
      false
    );

    this.rig.root.updateMatrixWorld(true);
    this.rig.updateWorldTrackers();
  }

  /**
   * Calm cave frog-kick shape for a normalized cycle position (wraps). Writes shSpread / shFlex /
   * shExt / shFlare in [0,1]. Recovery 0..0.36 (knees flex, legs spread, fins turn out), power
   * 0.36..0.6 (legs sweep together and extend), glide 0.6..1 (ease back into trim). C1-continuous.
   */
  private frogShape(cycle: number): void {
    const u = cycle - Math.floor(cycle);
    if (u < 0.36) {
      const e = smooth01(u / 0.36);
      this.shSpread = e;
      this.shFlex = e;
      this.shExt = 0;
      this.shFlare = e;
    } else if (u < 0.6) {
      const e = smooth01((u - 0.36) / 0.24);
      this.shSpread = 1 - e;
      this.shFlex = 1 - e;
      this.shExt = e;
      this.shFlare = 1 - e;
    } else {
      const e = smooth01((u - 0.6) / 0.4);
      this.shSpread = 0;
      this.shFlex = 0;
      this.shExt = 1 - e;
      this.shFlare = 0;
    }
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
    aimTargetWorld: THREE.Vector3 | undefined,
    snap: boolean
  ): void {
    const hoverWeight = Math.max(0, 1 - this.frogWeight - this.panicWeight);
    const activeControl = 1.0 - this.limpWeight;
    const limp = this.limpWeight;
    const e = this.elapsed;

    // OxTox CNS micro-spasms (sharp intermittent involuntary jolts) - exactly 0 unless oxTox active
    let spasmX = 0;
    let spasmY = 0;
    let spasmZ = 0;
    if (oxTox > 0.08 && activeControl > 0.05) {
      const gateA = Math.max(0, Math.sin(e * 17.3) * Math.sin(e * 6.7 + 0.9));
      const gateB = Math.max(0, Math.cos(e * 23.1) * Math.sin(e * 5.3 - 1.2));
      const burst = (Math.pow(gateA, 3.0) - Math.pow(gateB, 3.0)) * oxTox * activeControl;
      spasmX = burst * 0.22;
      spasmY = Math.sin(e * 31.7) * Math.abs(burst) * 0.2;
      spasmZ = Math.cos(e * 27.4) * Math.abs(burst) * 0.16;
    }

    // HPNS high-frequency tremor on hands, forearms, head & torch - exactly 0 unless HPNS active
    let hpnsHandX = 0;
    let hpnsHandY = 0;
    let hpnsForearmX = 0;
    let hpnsForearmY = 0;
    let hpnsHeadX = 0;
    let hpnsHeadY = 0;
    if (hpns > 0.04 && activeControl > 0.05) {
      const h = hpns * activeControl;
      hpnsHandX = (Math.sin(e * 74.0) * 0.55 + Math.sin(e * 108.0 + 1.3) * 0.45) * 0.075 * h;
      hpnsHandY = (Math.cos(e * 68.0 + 0.7) * 0.55 + Math.sin(e * 116.0) * 0.45) * 0.085 * h;
      hpnsForearmX = (Math.sin(e * 86.0 + 2.1) * 0.6 + Math.cos(e * 124.0) * 0.4) * 0.095 * h;
      hpnsForearmY = (Math.cos(e * 79.0 - 0.5) * 0.6 + Math.sin(e * 112.0) * 0.4) * 0.095 * h;
      hpnsHeadX = Math.sin(e * 62.0) * 0.032 * h;
      hpnsHeadY = Math.cos(e * 58.0 + 1.1) * 0.036 * h;
    }

    // --- Upper torso & head aim toward the camera forward ray (lagged by narcosis) ---
    this.camAimEuler.set(cameraPitch, cameraYaw, 0, 'YXZ');
    this.camAimQuat.setFromEuler(this.camAimEuler);
    this.invBodyQuat.copy(this.bodyQuat).invert();
    this.localAimDelta.copy(this.invBodyQuat).multiply(this.camAimQuat);
    this.localAimEuler.setFromQuaternion(this.localAimDelta, 'YXZ');

    const aimYaw = clamp(this.localAimEuler.y, -0.78, 0.78);
    const aimPitch = clamp(this.localAimEuler.x, -0.95, 0.65);
    const aimSlerpRate = lerp(6.0, 2.2, narcosis);
    const aimSlerp = snap ? 1 : 1 - Math.exp(-aimSlerpRate * dt);

    // Spine follow-through on turns: the head leads the yaw, the torso lags a touch
    const wristCalm = 1 - this.wristWeight;
    const torsoLag = clamp(-this.yawRateSmoothed * 0.03, -0.08, 0.08) * wristCalm;
    const headLead = clamp(this.yawRateSmoothed * 0.08, -0.18, 0.18) * wristCalm;

    // Torso leads gently into aim without breaking horizontal trim (steadied during WristZoom
    // because the console arm is parented under torsoPivot)
    this.scratchEuler.set(
      lerp((clamp(aimPitch * 0.22, -0.28, 0.25) + spasmX * 0.45) * wristCalm, -0.14, limp),
      lerp((aimYaw * 0.25 + torsoLag + spasmY * 0.35) * wristCalm, 0.06, limp),
      spasmZ * 0.35 * wristCalm,
      'YXZ'
    );
    this.scratchQuat.setFromEuler(this.scratchEuler);
    if (snap) this.torsoAimQuat.copy(this.scratchQuat);
    else this.torsoAimQuat.slerp(this.scratchQuat, aimSlerp);
    this.rig.torsoPivot.quaternion.copy(this.torsoAimQuat);

    // Head looks toward aim (or droops forward when limp); bonk recoil only while bonkTimer > 0
    const bonkT = this.bonkTimer / 0.65;
    const bonkPitch = this.bonkTimer > 0 ? Math.sin(Math.min(1, bonkT) * Math.PI) * 0.45 : 0;
    const bonkYaw = this.bonkTimer > 0 ? Math.sin(this.bonkTimer * 14.0) * bonkT * 0.14 : 0;
    const activeHeadPitch = lerp(
      clamp(aimPitch * 0.65 + 0.08 + HEAD_REST_LIFT, -0.4, 0.72),
      0.0 + HEAD_REST_LIFT,
      this.wristWeight
    );
    const activeHeadYaw = lerp(aimYaw * 0.55 + headLead, 0.1, this.wristWeight);
    const headPitch = lerp(activeHeadPitch + spasmX * 0.65 + hpnsHeadX - bonkPitch, -0.25, limp);
    const headYaw = lerp(activeHeadYaw + spasmY * 0.65 + hpnsHeadY + bonkYaw, 0.14, limp);
    this.scratchEuler.set(headPitch, headYaw, spasmZ * 0.5, 'YXZ');
    this.scratchQuat.setFromEuler(this.scratchEuler);
    if (snap) this.headAimQuat.copy(this.scratchQuat);
    else this.headAimQuat.slerp(this.scratchQuat, aimSlerp);
    this.rig.headPivot.quaternion.copy(this.headAimQuat);

    // Chest / BCD rhythmic breathing swell synced to breath cycle
    const swellScale = 1.0 + (breathSwell - 0.5) * (0.048 + panic * 0.025) * activeControl;
    this.rig.bcdSwellGroup.scale.set(1.0 + (swellScale - 1.0) * 0.5, swellScale, 1.0);

    // =====================================================================================
    // Joint TARGETS (all low-pass smoothed below so state changes never jump)
    // =====================================================================================
    const t = this.poseTarget;

    // --- Left arm: relaxed trim (hover / swim / sprint identical) -> WristZoom -> deco/ff -> limp ---
    const armBreath = Math.sin(e * 0.6);
    const trimShX = LEFT_TRIM_SH_X + armBreath * 0.02;
    const trimElX = LEFT_TRIM_EL_X + Math.sin(e * 0.6 + 1.1) * 0.015;

    const w = this.wristWeight;
    const lShXBase = lerp(trimShX, LEFT_WRIST_SH_X, w);
    const lShYBase = lerp(LEFT_TRIM_SH_Y, LEFT_WRIST_SH_Y, w);
    const lElXBase = lerp(trimElX, LEFT_WRIST_EL_X, w);
    const lElYBase = lerp(LEFT_TRIM_EL_Y, LEFT_WRIST_EL_Y, w);

    // Level 3 450 ft Blown-Regulator pose: left arm tucks the loose staged cylinder under the left
    // ribcage and the gloved hand reaches onto the top valve knob, twisting when RMB opens the valve.
    const ffBlend = this.freeFlowWeight * (1.0 - w * 0.85);
    const valveCrank = this.valveOpenWeight * (0.28 + Math.sin(e * 6.0) * 0.03);
    const ffShX = -0.34 + valveCrank * 0.18;
    const ffShY = 0.48 - valveCrank * 0.14;
    const ffShZ = -0.34;
    const ffElX = 0.76 + valveCrank * 0.22;
    const ffElY = -0.62 - valveCrank * 0.3;
    const ffElZ = -0.35 + this.valveOpenWeight * 0.65;

    // Level 3 60 ft Deco hang: left hand lightly extended forward holding the taut vertical deco rope
    const decoBlend = this.decoHangWeight * (1.0 - w) * (1.0 - ffBlend);
    const decoShX = -0.06;
    const decoShY = 0.42;
    const decoElX = 0.34;
    const decoElY = -0.22;

    const lShX = lerp(lerp(lShXBase, decoShX, decoBlend), ffShX, ffBlend);
    const lShY = lerp(lerp(lShYBase, decoShY, decoBlend), ffShY, ffBlend);
    const lShZ = lerp(0, ffShZ, ffBlend);
    const lElX = lerp(lerp(lElXBase, decoElX, decoBlend), ffElX, ffBlend);
    const lElY = lerp(lerp(lElYBase, decoElY, decoBlend), ffElY, ffBlend);
    const lElZ = lerp(0, ffElZ, ffBlend);

    t[LSH] = lerp(lShX, -0.74 + Math.cos(e * 0.55) * 0.04, limp);
    t[LSH + 1] = lerp(lShY, 0.26, limp);
    t[LSH + 2] = lerp(lShZ, -0.12, limp);
    t[LEL] = lerp(lElX, 0.32, limp);
    t[LEL + 1] = lerp(lElY, 0.1, limp);
    t[LEL + 2] = lerp(lElZ, 0, limp);

    // --- Right elbow (torch hand): steady ~45 deg bend ---
    t[REL] = lerp(lerp(RIGHT_TORCH_EL_X, 0.6, w), 0.35, limp);
    t[REL + 1] = lerp(RIGHT_TORCH_EL_Y, -0.12, limp);
    t[REL + 2] = 0;

    // --- Legs & fins ---
    const sf = this.speedFactor;

    // 1) Hover / idle trim: almost still, breathing drift only (<= 0.015 rad)
    const hb = e * 0.55;
    const hovHipX = HOVER_HIP_X + Math.sin(hb) * 0.012;
    const hovKneeX = HOVER_KNEE_X + Math.sin(hb + 0.8) * 0.015;
    const hovAnkleX = HOVER_ANKLE_X + Math.sin(hb + 1.6) * 0.012;

    // 2) Calm cave frog kick with hip -> knee -> ankle phase lag (whip)
    const amp = lerp(0.47, 0.85, sf);
    const cyc = this.frogPhase / TAU;
    this.frogShape(cyc);
    const spreadH = this.shSpread;
    const extH = this.shExt;
    this.frogShape(cyc - 0.05);
    const flexK = this.shFlex;
    const extK = this.shExt;
    this.frogShape(cyc - 0.1);
    const flareA = this.shFlare;
    const extA = this.shExt;
    const frogHipX = HOVER_HIP_X + (0.07 * spreadH - 0.04 * extH) * amp;
    const frogHipY = HOVER_HIP_Y + 0.34 * spreadH * amp;
    const frogHipZ = -0.16 * spreadH * amp; // knees/shins rotate outward (right leg sign)
    const frogKneeX = HOVER_KNEE_X + (-0.5 * flexK + 0.36 * extK) * amp; // -0.98 .. -0.24
    const frogAnkleX = HOVER_ANKLE_X + (0.22 * flareA - 0.18 * extA) * amp;
    const frogAnkleY = 0.3 * flareA * amp;

    // 3) Sprint / "panic" flutter: smooth alternating kick, knee lags hip ~75 deg, ankle lags more
    const ampS = lerp(0.8, 1.0, sf);
    const phL = this.panicPhase;
    const phR = phL + Math.PI;
    const flHipXL = 0.05 + 0.14 * ampS * Math.sin(phL);
    const flHipXR = 0.05 + 0.14 * ampS * Math.sin(phR);
    const flKneeXL = -0.45 + 0.18 * ampS * Math.sin(phL - 1.3);
    const flKneeXR = -0.45 + 0.18 * ampS * Math.sin(phR - 1.3);
    const flAnkleXL = 0.3 + 0.17 * ampS * Math.sin(phL - 2.4);
    const flAnkleXR = 0.3 + 0.17 * ampS * Math.sin(phR - 2.4);

    // Normalize blend weights across the three active leg states
    const wSum = hoverWeight + this.frogWeight + this.panicWeight || 1;
    const nH = hoverWeight / wSum;
    const nF = this.frogWeight / wSum;
    const nP = this.panicWeight / wSum;

    // Limp legs dangle slackly & slightly splayed
    const limpHipX = 0.55 + Math.sin(e * 0.5) * 0.03;
    const limpKneeX = -0.22;
    const limpAnkleX = 0.45;
    const trail = this.legTrail;

    const hipYAbd = nH * HOVER_HIP_Y + nF * frogHipY + nP * 0.05;
    const hipZRot = nF * frogHipZ;
    const ankleYFlare = nF * frogAnkleY;

    // Left leg (Y/Z mirrored)
    t[LHIP] = lerp(nH * hovHipX + nF * frogHipX + nP * flHipXL, limpHipX, limp);
    t[LHIP + 1] = lerp(-hipYAbd, -0.12, limp) + trail;
    t[LHIP + 2] = lerp(-hipZRot, 0, limp);
    t[LKNEE] = lerp(nH * hovKneeX + nF * frogKneeX + nP * flKneeXL, limpKneeX, limp);
    t[LKNEE + 1] = 0;
    t[LKNEE + 2] = 0;
    t[LANK] = lerp(nH * hovAnkleX + nF * frogAnkleX + nP * flAnkleXL, limpAnkleX, limp);
    t[LANK + 1] = lerp(-ankleYFlare, 0, limp);
    t[LANK + 2] = 0;

    // Right leg
    t[RHIP] = lerp(nH * hovHipX + nF * frogHipX + nP * flHipXR, limpHipX + 0.05, limp);
    t[RHIP + 1] = lerp(hipYAbd, 0.14, limp) + trail;
    t[RHIP + 2] = lerp(hipZRot, 0, limp);
    t[RKNEE] = lerp(nH * hovKneeX + nF * frogKneeX + nP * flKneeXR, limpKneeX - 0.05, limp);
    t[RKNEE + 1] = 0;
    t[RKNEE + 2] = 0;
    t[RANK] = lerp(nH * hovAnkleX + nF * frogAnkleX + nP * flAnkleXR, limpAnkleX, limp);
    t[RANK + 1] = lerp(ankleYFlare, 0, limp);
    t[RANK + 2] = 0;

    // --- Exponential smoothing of every joint channel ---
    const p = this.pose;
    const armA = snap ? 1 : 1 - Math.exp(-ARM_SMOOTH_RATE * dt);
    const legA = snap ? 1 : 1 - Math.exp(-LEG_SMOOTH_RATE * dt);
    for (let i = 0; i < POSE_CHANNELS; i++) {
      const a = i >= LHIP ? legA : armA;
      p[i] = p[i]! + (t[i]! - p[i]!) * a;
    }

    // =====================================================================================
    // Write joints (physiological offsets are added AFTER smoothing; they are 0 when inactive)
    // =====================================================================================
    this.rig.root.updateMatrixWorld(true);
    this.rig.torsoPivot.getWorldQuaternion(this.invTorsoWorldQuat).invert();

    // --- Right arm: torch aims along the camera ray with an anatomically clamped shoulder ---
    this.rig.rightElbow.rotation.set(
      p[REL]! + hpnsForearmX + spasmX * 0.6,
      p[REL + 1]! + hpnsForearmY + spasmY * 0.5,
      p[REL + 2]! + spasmZ * 0.4
    );
    this.rightElbowInvQuat.copy(this.rig.rightElbow.quaternion).invert();

    const hoverArmFloat = Math.sin(e * 0.7) * 0.012 * hoverWeight;
    let torchYaw: number;
    let torchPitch: number;
    if (aimTargetWorld && this.wristWeight < 0.99) {
      this.rig.rightShoulder.getWorldPosition(this.shoulderWorldPos);
      this.desiredTorchDirLocal
        .subVectors(aimTargetWorld, this.shoulderWorldPos)
        .applyQuaternion(this.invTorsoWorldQuat);
      if (this.desiredTorchDirLocal.lengthSq() < 1e-8) this.desiredTorchDirLocal.set(0, 0, -1);
      this.desiredTorchDirLocal.normalize();
      torchYaw = Math.atan2(-this.desiredTorchDirLocal.x, -this.desiredTorchDirLocal.z);
      torchPitch = Math.asin(clamp(this.desiredTorchDirLocal.y, -1, 1));
    } else {
      torchYaw = aimYaw * 0.8;
      torchPitch = aimPitch * 0.8;
    }
    torchYaw = clamp(torchYaw, TORCH_AIM_YAW_RIGHT, TORCH_AIM_YAW_LEFT);
    torchPitch = clamp(torchPitch, TORCH_AIM_PITCH_MIN, TORCH_AIM_PITCH_MAX);
    // Aim the FOREARM (torch) exactly: shoulder = aim * inverse(elbow)
    this.scratchEuler.set(
      torchPitch + hoverArmFloat + hpnsHandX + spasmX * 0.6,
      torchYaw + hpnsHandY + spasmY * 0.6,
      0,
      'YXZ'
    );
    this.rightShoulderTargetQuat.setFromEuler(this.scratchEuler).multiply(this.rightElbowInvQuat);

    // During WristZoom, deflect the torch slightly down & away so surroundings dim without going black
    if (this.wristWeight > 0.001) {
      this.scratchEuler.set(-0.35, -0.25, 0, 'YXZ');
      this.wristDeflectQuat.setFromEuler(this.scratchEuler).multiply(this.rightElbowInvQuat);
      this.rightShoulderTargetQuat.slerp(this.wristDeflectQuat, this.wristWeight);
    }

    // When limp (hypercapnia / out-of-air blackout), right arm droops loose downward
    if (limp > 0.001) {
      this.scratchEuler.set(-1.2 + Math.sin(e * 0.6) * 0.04, -0.15, 0.1, 'YXZ');
      this.limpQuat.setFromEuler(this.scratchEuler);
      this.rightShoulderTargetQuat.slerp(this.limpQuat, limp);
    }

    if (snap) this.rightArmAimQuat.copy(this.rightShoulderTargetQuat);
    else this.rightArmAimQuat.slerp(this.rightShoulderTargetQuat, aimSlerp);
    this.rig.rightShoulder.quaternion.copy(this.rightArmAimQuat);

    // Optional Level 2 Right-Arm 2-Bone IK (one-handed buddy tow gripping Tao's harness)
    if (this.rightIkWeight > 0.002) {
      if (this.armIk.rightMode === 'towBuddy' && this.rightIkRamp > 0) {
        this.solveTwoBoneArmIk(this.rig.rightShoulder, this.armIk.rightTargetWorld, null, 1);
        this.smoothIkResult(this.rightIkShoulderSm, this.rightIkElbowSm, this.rightIkWeight, dt, snap);
      }
      this.rightElbowBaseQuat.copy(this.rig.rightElbow.quaternion);
      this.rig.rightShoulder.quaternion.slerp(this.rightIkShoulderSm, this.rightIkWeight);
      this.rig.rightElbow.quaternion
        .copy(this.rightElbowBaseQuat)
        .slerp(this.rightIkElbowSm, this.rightIkWeight);
    }

    // --- Left arm (suppress HPNS tremor & oxtox spasms on the console arm during WristZoom) ---
    this.rig.leftShoulder.rotation.set(
      p[LSH]! + (-hpnsHandX * 0.7 + spasmX * 0.7) * wristCalm,
      p[LSH + 1]! + (hpnsHandY * 0.7 - spasmY * 0.6) * wristCalm,
      p[LSH + 2]!
    );
    this.rig.leftElbow.rotation.set(
      p[LEL]! + (-hpnsForearmX * 0.6 + spasmX * 0.7) * wristCalm,
      p[LEL + 1]! - hpnsForearmY * 0.6 * wristCalm,
      p[LEL + 2]!
    );

    // Optional Level 2 Left-Arm 2-Bone IK (rope grip or tactile wall-search palm drag)
    if (this.leftIkWeight > 0.002) {
      if (this.armIk.leftMode !== 'normal' && this.leftIkRamp > 0) {
        const upHintWorld = this.armIk.leftMode === 'wallSearch' ? this.armIk.leftUpHintWorld : null;
        this.solveTwoBoneArmIk(this.rig.leftShoulder, this.armIk.leftTargetWorld, upHintWorld, -1);
        this.smoothIkResult(this.leftIkShoulderSm, this.leftIkElbowSm, this.leftIkWeight, dt, snap);
      }
      this.leftShoulderBaseQuat.copy(this.rig.leftShoulder.quaternion);
      this.leftElbowBaseQuat.copy(this.rig.leftElbow.quaternion);
      this.rig.leftShoulder.quaternion
        .copy(this.leftShoulderBaseQuat)
        .slerp(this.leftIkShoulderSm, this.leftIkWeight);
      this.rig.leftElbow.quaternion
        .copy(this.leftElbowBaseQuat)
        .slerp(this.leftIkElbowSm, this.leftIkWeight);
    }

    // --- Legs (clamped to anatomical ranges) ---
    this.rig.leftHip.rotation.set(
      clamp(p[LHIP]! + spasmX * 0.35, HIP_X_MIN, HIP_X_MAX),
      p[LHIP + 1]!,
      p[LHIP + 2]!
    );
    this.rig.leftKnee.rotation.set(clamp(p[LKNEE]!, KNEE_X_MIN, KNEE_X_MAX), 0, 0);
    this.rig.leftAnkle.rotation.set(clamp(p[LANK]!, ANKLE_X_MIN, ANKLE_X_MAX), p[LANK + 1]!, 0);

    this.rig.rightHip.rotation.set(
      clamp(p[RHIP]! - spasmX * 0.35, HIP_X_MIN, HIP_X_MAX),
      p[RHIP + 1]!,
      p[RHIP + 2]!
    );
    this.rig.rightKnee.rotation.set(clamp(p[RKNEE]!, KNEE_X_MIN, KNEE_X_MAX), 0, 0);
    this.rig.rightAnkle.rotation.set(clamp(p[RANK]!, ANKLE_X_MIN, ANKLE_X_MAX), p[RANK + 1]!, 0);

    // Fin blades are rigid skinned geometry on this model (setFinFlex is a no-op); keep the hook.
    this.rig.setFinFlex(0, 0, 0, 0);
  }

  /** Low-pass the freshly solved IK quaternions (snap on first activation to avoid a swoop). */
  private smoothIkResult(
    shoulderSm: THREE.Quaternion,
    elbowSm: THREE.Quaternion,
    weight: number,
    dt: number,
    snap: boolean
  ): void {
    if (snap || weight < 0.01) {
      shoulderSm.copy(this.ikShoulderQuat);
      elbowSm.copy(this.ikElbowQuat);
      return;
    }
    const a = 1 - Math.exp(-IK_SMOOTH_RATE * dt);
    shoulderSm.slerp(this.ikShoulderQuat, a);
    elbowSm.slerp(this.ikElbowQuat, a);
  }

  /**
   * Analytical 2-bone arm IK in torsoPivot local space (zero allocations), anatomically clamped.
   * - Reach limited to 95% of arm length (target pulled in along the shoulder->target line).
   * - Shoulder = swing-only (no twist) then Euler-clamped; elbow = swing toward the forearm
   *   direction in the clamped shoulder frame, clamped to a hinge-like range with <= 0.3 twist.
   * Writes `this.ikShoulderQuat` and `this.ikElbowQuat`. side = -1 left arm, +1 right arm.
   */
  private solveTwoBoneArmIk(
    shoulderBone: THREE.Bone,
    targetWorld: THREE.Vector3,
    upHintWorld: THREE.Vector3 | null,
    side: -1 | 1
  ): void {
    this.invTorsoMat.copy(this.rig.torsoPivot.matrixWorld).invert();
    this.ikTargetLocal.copy(targetWorld).applyMatrix4(this.invTorsoMat);
    this.ikShoulderLocal.copy(shoulderBone.position);
    this.ikToTarget.subVectors(this.ikTargetLocal, this.ikShoulderLocal);

    const rawDist = this.ikToTarget.length();
    if (rawDist < 1e-4) {
      this.ikShoulderQuat.identity();
      this.ikElbowQuat.identity();
      return;
    }

    const maxReach = (UPPER_ARM_LEN + FOREARM_PALM_LEN) * IK_REACH_FRACTION;
    const minReach = 0.14;
    const dist = clamp(rawDist, minReach, maxReach);
    this.ikDirU.copy(this.ikToTarget).multiplyScalar(1 / rawDist);

    // Law of cosines for the shoulder angle alpha
    const cosAlpha = clamp(
      (UPPER_ARM_LEN * UPPER_ARM_LEN + dist * dist - FOREARM_PALM_LEN * FOREARM_PALM_LEN) /
        (2 * UPPER_ARM_LEN * dist),
      -1,
      1
    );
    const alpha = Math.acos(cosAlpha);

    // Natural outward-downward elbow pole direction in torsoPivot local space
    this.ikPole.set(side * 0.78, -0.52, 0.34).normalize();
    const poleDot = this.ikPole.dot(this.ikDirU);
    this.ikBendAxis.copy(this.ikPole).addScaledVector(this.ikDirU, -poleDot);
    if (this.ikBendAxis.lengthSq() < 1e-5) {
      this.ikBendAxis.set(side, -0.3, 0).normalize();
    } else {
      this.ikBendAxis.normalize();
    }

    this.ikUpperDir
      .copy(this.ikDirU)
      .multiplyScalar(Math.cos(alpha))
      .addScaledVector(this.ikBendAxis, Math.sin(alpha))
      .normalize();
    this.ikForeDir
      .copy(this.ikDirU)
      .multiplyScalar(dist)
      .addScaledVector(this.ikUpperDir, -UPPER_ARM_LEN)
      .normalize();

    // Shoulder: swing-only (never twists), then clamp to anatomical Euler ranges
    this.ikShoulderQuat.setFromUnitVectors(this.localNegZ, this.ikUpperDir);
    this.ikEuler.setFromQuaternion(this.ikShoulderQuat, 'XYZ');
    const yMin = side < 0 ? -IK_SH_Y_MEDIAL : -IK_SH_Y_LATERAL;
    const yMax = side < 0 ? IK_SH_Y_LATERAL : IK_SH_Y_MEDIAL;
    this.ikEuler.set(
      clamp(this.ikEuler.x, IK_SH_X_MIN, IK_SH_X_MAX),
      clamp(this.ikEuler.y, yMin, yMax),
      clamp(this.ikEuler.z, -IK_SH_Z_LIMIT, IK_SH_Z_LIMIT),
      'XYZ'
    );
    this.ikShoulderQuat.setFromEuler(this.ikEuler);

    // Elbow: swing from the clamped upper-arm frame toward the forearm direction
    this.ikInvShoulderQuat.copy(this.ikShoulderQuat).invert();
    this.ikCross.copy(this.ikForeDir).applyQuaternion(this.ikInvShoulderQuat).normalize();
    this.ikElbowQuat.setFromUnitVectors(this.localNegZ, this.ikCross);
    this.ikEuler.setFromQuaternion(this.ikElbowQuat, 'XYZ');
    let twist = this.ikEuler.z;

    // Optional palm orientation from the up hint, as a small clamped forearm twist
    if (upHintWorld) {
      this.ikUpHintLocal.copy(upHintWorld).transformDirection(this.invTorsoMat);
      this.ikForeQuat.copy(this.ikShoulderQuat).multiply(this.ikElbowQuat);
      this.ikCurUp.set(0, 1, 0).applyQuaternion(this.ikForeQuat);
      this.ikTwistAxis.set(0, 0, 1).applyQuaternion(this.ikForeQuat);
      this.ikUpHintLocal.addScaledVector(this.ikTwistAxis, -this.ikUpHintLocal.dot(this.ikTwistAxis));
      if (this.ikUpHintLocal.lengthSq() > 1e-6) {
        this.ikUpHintLocal.normalize();
        this.ikCross.crossVectors(this.ikCurUp, this.ikUpHintLocal);
        twist += Math.atan2(this.ikCross.dot(this.ikTwistAxis), this.ikCurUp.dot(this.ikUpHintLocal));
      }
    }

    this.ikEuler.set(
      clamp(this.ikEuler.x, IK_EL_X_MIN, IK_EL_X_MAX),
      clamp(this.ikEuler.y, -IK_EL_Y_LIMIT, IK_EL_Y_LIMIT),
      clamp(twist, -IK_EL_TWIST_LIMIT, IK_EL_TWIST_LIMIT),
      'XYZ'
    );
    this.ikElbowQuat.setFromEuler(this.ikEuler);
  }
}
