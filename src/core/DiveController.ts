import * as THREE from 'three';
import type { DiverPhysiology, TankState } from '../types';
import type { CaveCollider } from './CaveCollider';

const METERS_TO_FEET = 3.28084;
const NEUTRAL_VOL = 1.0;
const BUOYANCY_GAIN = 2.6;
const DRAG_COEFF = 1.35;
const FROG_THRUST = 3.1;
const PANIC_THRUST = 5.3;
const STRAFE_MULT = 0.72;
const BACK_MULT = 0.65;
const RMV_BASE_PSI_PER_SEC = 0.62;
const MIN_DEPTH_Y = -1.2;

export interface BreathState {
  phase: number;            // 0..1 within current cycle
  cycleDurationSec: number;
  isInhaling: boolean;
  isExhaling: boolean;
  inhaleIntensity: number;  // 0..1 smooth envelope
  exhaleIntensity: number;  // 0..1 smooth envelope
  swell: number;            // 0..1 chest/BCD lung volume
}

export class DiveController {
  public readonly position = new THREE.Vector3(-9.8, -25, 6.0);
  public readonly previousPosition = new THREE.Vector3(-9.8, -25, 6.0);
  public readonly velocity = new THREE.Vector3(0, 0, 0);
  public readonly bodyForward = new THREE.Vector3(0, 0, -1);

  public readonly physiology: DiverPhysiology;
  public readonly tank: TankState;
  public readonly breath: BreathState = {
    phase: 0,
    cycleDurationSec: 5.5,
    isInhaling: true,
    isExhaling: false,
    inhaleIntensity: 0,
    exhaleIntensity: 0,
    swell: 0.3,
  };

  // Input & kinematic flags
  public isMoving = false;
  public isFrogKicking = false;
  public isPanicKicking = false;
  public isCalmBreathing = false;
  public wristZoomHeld = false;
  public inputForward = 0;
  public inputRight = 0;
  public bcdAirVolume: number;

  private forceWristZoom = false;
  private elapsedSec = 0;
  private readonly keysDown = new Set<string>();
  private readonly moveTapTimestamps: number[] = [];
  private rapidTapPanicTimer = 0;

  private onCycleTorchCb: (() => void) | null = null;
  private onToggleBackupCb: (() => void) | null = null;

  // Scratch vectors (zero per-frame heap allocations)
  private readonly aimDir = new THREE.Vector3(0, 0, -1);
  private readonly rightDir = new THREE.Vector3(1, 0, 0);
  private readonly thrustDir = new THREE.Vector3();
  private readonly worldUp = new THREE.Vector3(0, 1, 0);

  private readonly boundKeyDown: (e: KeyboardEvent) => void;
  private readonly boundKeyUp: (e: KeyboardEvent) => void;
  private readonly boundBlur: () => void;

  constructor(startY = -25, startX = -9.8, startZ = 6.0) {
    this.position.set(startX, startY, startZ);
    this.previousPosition.copy(this.position);

    const startDepthFt = Math.max(0, -startY * METERS_TO_FEET);
    const startAta = 1.0 + startDepthFt / 33.0;
    // Start near-neutral at -25m (tiny negative bias for subtle suspended stillness)
    this.bcdAirVolume = NEUTRAL_VOL * startAta * 0.996;

    this.tank = {
      id: 'twin-steel-air',
      gas: { name: 'AIR', o2: 0.21, n2: 0.79, he: 0.0 },
      psi: 3000,
      maxPsi: 3000,
      isFreeFlowing: false,
      valveOpen: true,
    };

    this.physiology = {
      depthFt: startDepthFt,
      ambientAta: startAta,
      heartRateBpm: 64,
      panic: 0,
      co2Load: 0,
      narcosis: 0,
      oxToxLoad: 0,
      hpns: 0,
      decoCeilingFt: 0,
      decoRemainingSec: 0,
      dcsDamage: 0,
      alive: true,
    };

    this.boundKeyDown = this.handleKeyDown.bind(this);
    this.boundKeyUp = this.handleKeyUp.bind(this);
    this.boundBlur = this.handleBlur.bind(this);

    window.addEventListener('keydown', this.boundKeyDown);
    window.addEventListener('keyup', this.boundKeyUp);
    window.addEventListener('blur', this.boundBlur);
  }

  public setForceWristZoom(force: boolean): void {
    this.forceWristZoom = force;
    if (force) {
      this.wristZoomHeld = true;
    }
  }

  public setTorchCallbacks(onCycle: () => void, onToggleBackup: () => void): void {
    this.onCycleTorchCb = onCycle;
    this.onToggleBackupCb = onToggleBackup;
  }

  private handleKeyDown(e: KeyboardEvent): void {
    const code = e.code;

    // Prevent browser default shortcuts on diving controls
    if (
      code === 'ControlLeft' ||
      code === 'ControlRight' ||
      code === 'Tab' ||
      code === 'Space' ||
      e.ctrlKey
    ) {
      e.preventDefault();
    }

    if (!e.repeat) {
      if (code === 'KeyW' || code === 'KeyA' || code === 'KeyS' || code === 'KeyD') {
        const nowSec = performance.now() * 0.001;
        this.moveTapTimestamps.push(nowSec);
        while (this.moveTapTimestamps.length > 0 && nowSec - this.moveTapTimestamps[0]! > 0.6) {
          this.moveTapTimestamps.shift();
        }
        if (this.moveTapTimestamps.length >= 3) {
          this.rapidTapPanicTimer = 1.25;
        }
      } else if (code === 'KeyF') {
        this.onCycleTorchCb?.();
      } else if (code === 'KeyB') {
        this.onToggleBackupCb?.();
      }
    }

    this.keysDown.add(code);
  }

  private handleKeyUp(e: KeyboardEvent): void {
    this.keysDown.delete(e.code);
  }

  private handleBlur(): void {
    this.keysDown.clear();
  }

  public dispose(): void {
    window.removeEventListener('keydown', this.boundKeyDown);
    window.removeEventListener('keyup', this.boundKeyUp);
    window.removeEventListener('blur', this.boundBlur);
  }

  public step(
    dt: number,
    cameraAimDir: THREE.Vector3,
    collider: CaveCollider
  ): void {
    this.elapsedSec += dt;
    this.previousPosition.copy(this.position);

    // Update WristZoom input state
    this.wristZoomHeld =
      this.forceWristZoom || this.keysDown.has('Tab') || this.keysDown.has('KeyQ');

    // Prune rapid-tap panic window
    if (this.rapidTapPanicTimer > 0) {
      this.rapidTapPanicTimer = Math.max(0, this.rapidTapPanicTimer - dt);
    }

    // Current depth & ambient pressure
    const depthFt = Math.max(0, -this.position.y * METERS_TO_FEET);
    const ambientAta = 1.0 + depthFt / 33.0;
    this.physiology.depthFt = depthFt;
    this.physiology.ambientAta = ambientAta;

    // BCD inflate (Space) / deflate (Ctrl)
    const inflateHeld = this.keysDown.has('Space');
    const deflateHeld =
      this.keysDown.has('ControlLeft') || this.keysDown.has('ControlRight');

    if (inflateHeld && !deflateHeld && this.tank.psi > 0) {
      // Scuba power inflator injects ambient-pressure air from the tank
      this.bcdAirVolume += 1.65 * ambientAta * dt;
      this.tank.psi = Math.max(0, this.tank.psi - 1.4 * ambientAta * dt);
    } else if (deflateHeld && !inflateHeld) {
      // Venting releases physical volume proportionally to ambient pressure
      this.bcdAirVolume -= 1.85 * ambientAta * dt;
    }
    this.bcdAirVolume = Math.max(0.0, Math.min(20.0, this.bcdAirVolume));

    // Read directional swim input
    const w = this.keysDown.has('KeyW') ? 1 : 0;
    const s = this.keysDown.has('KeyS') ? 1 : 0;
    const d = this.keysDown.has('KeyD') ? 1 : 0;
    const a = this.keysDown.has('KeyA') ? 1 : 0;

    let fwd = w - s;
    let right = d - a;
    const wantsMove = fwd !== 0 || right !== 0;

    // Hold C while still = calm breathing: stops kicks and speeds panic recovery
    const calmKeyHeld = this.keysDown.has('KeyC');
    const currentSpeed = this.velocity.length();
    this.isCalmBreathing = calmKeyHeld && (!wantsMove || currentSpeed < 0.75);

    if (this.isCalmBreathing) {
      fwd = 0;
      right = 0;
    }

    this.inputForward = fwd;
    this.inputRight = right;
    this.isMoving = fwd !== 0 || right !== 0;

    const shiftHeld =
      this.keysDown.has('ShiftLeft') || this.keysDown.has('ShiftRight');

    // Panic flutter-kick triggered by Shift+move or rapid tapping (>=3 downs in 0.6s)
    this.isPanicKicking =
      !this.isCalmBreathing &&
      ((this.isMoving && shiftHeld) || (this.rapidTapPanicTimer > 0 && (this.isMoving || currentSpeed > 0.2)));
    this.isFrogKicking = !this.isCalmBreathing && this.isMoving && !this.isPanicKicking;

    // Build 6-DOF thrust vector relative to camera aim
    this.aimDir.copy(cameraAimDir).normalize();
    this.rightDir.crossVectors(this.aimDir, this.worldUp);
    if (this.rightDir.lengthSq() < 1e-6) {
      this.rightDir.set(1, 0, 0);
    } else {
      this.rightDir.normalize();
    }

    if (this.isMoving) {
      const fwdScale = fwd < 0 ? BACK_MULT : 1.0;
      this.thrustDir
        .set(0, 0, 0)
        .addScaledVector(this.aimDir, fwd * fwdScale)
        .addScaledVector(this.rightDir, right * STRAFE_MULT);

      if (this.thrustDir.lengthSq() > 1.0) {
        this.thrustDir.normalize();
      }

      const thrustMag = this.isPanicKicking ? PANIC_THRUST : FROG_THRUST;
      this.velocity.addScaledVector(this.thrustDir, thrustMag * dt);
    } else if (this.isCalmBreathing) {
      // Gentle trim hover stabilization when actively calming down
      this.velocity.multiplyScalar(Math.max(0, 1 - 1.4 * dt));
    }

    // --- Boyle's Law Buoyancy & Quadratic Drag (exact SPEC section 5) ---
    const effectiveBcdVol = this.bcdAirVolume / ambientAta; // Boyle's Law compression
    const buoyancyAccel = Math.max(
      -3.2,
      Math.min(3.2, (effectiveBcdVol - NEUTRAL_VOL) * BUOYANCY_GAIN)
    );

    this.velocity.y += buoyancyAccel * dt;
    const speed = this.velocity.length();
    this.velocity.addScaledVector(this.velocity, -DRAG_COEFF * speed * dt);
    // Tiny linear viscous water damping so zero-speed stillness settles cleanly
    this.velocity.multiplyScalar(Math.max(0, 1 - 0.18 * dt));

    // Integrate position
    this.position.addScaledVector(this.velocity, dt);

    // Stay beneath water surface plane
    if (this.position.y > MIN_DEPTH_Y) {
      this.position.y = MIN_DEPTH_Y;
      if (this.velocity.y > 0) {
        this.velocity.y *= 0.2;
      }
    }

    // Update rough body forward axis for oriented capsule collision
    this.bodyForward.lerp(this.aimDir, Math.min(1, 5 * dt)).normalize();

    // Resolve capsule collision against cave BVH
    collider.resolveCapsule(this.position, this.velocity, this.bodyForward, this.elapsedSec);

    // Re-sync depth/ATA after collision push
    const postDepthFt = Math.max(0, -this.position.y * METERS_TO_FEET);
    const postAta = 1.0 + postDepthFt / 33.0;
    this.physiology.depthFt = postDepthFt;
    this.physiology.ambientAta = postAta;

    // --- Panic, Heart Rate & Gas Burn ---
    if (this.isPanicKicking) {
      this.physiology.panic = Math.min(1.0, this.physiology.panic + 0.52 * dt);
    } else if (this.isCalmBreathing) {
      this.physiology.panic = Math.max(0.0, this.physiology.panic - 0.30 * dt);
    } else {
      const passiveDecay = this.isFrogKicking ? 0.045 : 0.085;
      this.physiology.panic = Math.max(0.0, this.physiology.panic - passiveDecay * dt);
    }

    const exertionBpm = this.isPanicKicking ? 18 : this.isFrogKicking ? 8 : 0;
    const calmOffset = this.isCalmBreathing ? -4 : 0;
    const targetBpm = Math.max(
      60,
      Math.min(175, 62 + this.physiology.panic * 113 + exertionBpm + calmOffset)
    );
    this.physiology.heartRateBpm +=
      (targetBpm - this.physiology.heartRateBpm) * Math.min(1, 2.4 * dt);

    // RMV-based gas burn scaled by ambientAta and (1 + 1.4 * panic), x2.2 (+120%) during panic flutter-kick
    if (this.tank.valveOpen && this.tank.psi > 0) {
      const panicFactor = 1.0 + 1.4 * this.physiology.panic;
      const kickFactor = this.isPanicKicking ? Math.max(2.2, panicFactor) : panicFactor;
      const deltaPsi = RMV_BASE_PSI_PER_SEC * kickFactor * postAta * dt;
      this.tank.psi = Math.max(0, this.tank.psi - deltaPsi);
    }

    // --- Unified Respiratory Cycle (drives Animator swell, Bubbles, and Regulator Audio) ---
    const bpmNorm = (this.physiology.heartRateBpm - 60) / 115; // 0..1
    const cycleSec = THREE.MathUtils.lerp(5.6, 1.75, bpmNorm);
    this.breath.cycleDurationSec = cycleSec;
    this.breath.phase = (this.breath.phase + dt / cycleSec) % 1.0;

    const p = this.breath.phase;
    // Phase breakdown: [0.00..0.38] Inhale, [0.38..0.46] Pause, [0.46..0.86] Exhale, [0.86..1.00] Pause
    if (p < 0.38) {
      const u = p / 0.38;
      this.breath.isInhaling = true;
      this.breath.isExhaling = false;
      this.breath.inhaleIntensity = Math.sin(u * Math.PI);
      this.breath.exhaleIntensity = 0;
      this.breath.swell = 0.5 - 0.5 * Math.cos(u * Math.PI);
    } else if (p < 0.46) {
      this.breath.isInhaling = false;
      this.breath.isExhaling = false;
      this.breath.inhaleIntensity = 0;
      this.breath.exhaleIntensity = 0;
      this.breath.swell = 1.0;
    } else if (p < 0.86) {
      const u = (p - 0.46) / 0.40;
      this.breath.isInhaling = false;
      this.breath.isExhaling = true;
      this.breath.inhaleIntensity = 0;
      this.breath.exhaleIntensity = Math.sin(u * Math.PI);
      this.breath.swell = 0.5 + 0.5 * Math.cos(u * Math.PI);
    } else {
      this.breath.isInhaling = false;
      this.breath.isExhaling = false;
      this.breath.inhaleIntensity = 0;
      this.breath.exhaleIntensity = 0;
      this.breath.swell = 0.0;
    }
  }
}
