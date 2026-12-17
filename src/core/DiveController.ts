import * as THREE from 'three';
import type {
  BreathState,
  DiveInertiaProfile,
  DiverPhysiology,
  GasMix,
  TankState,
} from '../types';
import type { CaveCollider } from './CaveCollider';
import { PhysiologySim, type PhysiologyStepInput } from './PhysiologySim';

export type { BreathState };

const METERS_TO_FEET = 3.28084;
const NEUTRAL_VOL = 1.0;
const BUOYANCY_GAIN = 2.6;
const DRAG_COEFF = 1.35;
const FROG_THRUST = 4.2;
const PANIC_THRUST = 5.3;
const STRAFE_MULT = 0.86;
const BACK_MULT = 0.78;
const MIN_DEPTH_Y = -1.2;

export class DiveController {
  public readonly position = new THREE.Vector3(-9.8, -25, 6.0);
  public readonly previousPosition = new THREE.Vector3(-9.8, -25, 6.0);
  public readonly velocity = new THREE.Vector3(0, 0, 0);
  public readonly bodyForward = new THREE.Vector3(0, 0, -1);

  public readonly physiologySim: PhysiologySim;
  public readonly physiology: DiverPhysiology;
  public readonly breath: BreathState;
  public readonly tank: TankState;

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

  // Narcosis input inertia lag state (zero allocations)
  private laggedForward = 0;
  private laggedRight = 0;

  // Optional inertia profile (default = 1.0 across the board, preserving sandbox feel;
  // Level 3 raises linear/rotational inertia for 200 lb strapped technical tanks)
  private inertiaLinearDragMult = 1.0;
  private inertiaThrustMult = 1.0;
  private inertiaRotRateMult = 1.0;
  private inertiaInputLagRate = Infinity;
  public isInflatingBcd = false;

  // Optional gas burn multiplier (e.g. 2.0 during Level 2 buddy air-share tow)
  public gasBurnMultiplier = 1.0;

  // Touch input state (zero per-frame allocations; inert on desktop)
  private touchMoveForward = 0;
  private touchMoveRight = 0;
  private touchSprint = false;
  private touchBcdInflate = false;
  private touchBcdDeflate = false;
  private touchCalmHeld = false;
  private touchWristZoom = false;
  private touchInteractHeld = false;

  private onCycleTorchCb: (() => void) | null = null;
  private onToggleBackupCb: (() => void) | null = null;
  private onGasSlotCb: ((slot: 1 | 2 | 3) => void) | null = null;
  private onInteractCb: (() => void) | null = null;

  // Pre-allocated physiology step input (zero per-frame heap allocations)
  private readonly physInput: PhysiologyStepInput = {
    posY: -25,
    isFrogKicking: false,
    isPanicKicking: false,
    isCalmBreathing: false,
    voidDread: 0,
    gasBurnMultiplier: 1.0,
  };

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

    this.physiologySim = new PhysiologySim(startY);
    this.physiology = this.physiologySim.state;
    this.breath = this.physiologySim.breath;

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

    this.boundKeyDown = this.handleKeyDown.bind(this);
    this.boundKeyUp = this.handleKeyUp.bind(this);
    this.boundBlur = this.handleBlur.bind(this);

    window.addEventListener('keydown', this.boundKeyDown);
    window.addEventListener('keyup', this.boundKeyUp);
    window.addEventListener('blur', this.boundBlur);
  }

  public setForceWristZoom(force: boolean): void {
    this.forceWristZoom = force;
    this.wristZoomHeld =
      force || this.touchWristZoom || this.keysDown.has('Tab') || this.keysDown.has('KeyQ');
  }

  public setPsi(psi: number): void {
    const clamped = Math.max(0, Math.min(this.tank.maxPsi, psi));
    this.tank.psi = clamped;
    this.physiologySim.onPsiMutated(clamped);
  }

  public teleportTo(x: number, y: number, z: number): void {
    this.position.set(x, y, z);
    this.previousPosition.set(x, y, z);
    this.velocity.set(0, 0, 0);
    const depthFt = Math.max(0, -y * METERS_TO_FEET);
    const ata = 1.0 + depthFt / 33.0;
    this.bcdAirVolume = NEUTRAL_VOL * ata * 0.998;
    this.physiology.depthFt = depthFt;
    this.physiology.ambientAta = ata;
  }

  public setTorchCallbacks(onCycle: () => void, onToggleBackup: () => void): void {
    this.onCycleTorchCb = onCycle;
    this.onToggleBackupCb = onToggleBackup;
  }

  public setLevelCallbacks(
    onGasSlot: ((slot: 1 | 2 | 3) => void) | null,
    onInteract: (() => void) | null
  ): void {
    this.onGasSlotCb = onGasSlot;
    this.onInteractCb = onInteract;
  }

  public setInertiaProfile(profile: Partial<DiveInertiaProfile>): void {
    if (profile.linearDragMult !== undefined) this.inertiaLinearDragMult = profile.linearDragMult;
    if (profile.thrustMult !== undefined) this.inertiaThrustMult = profile.thrustMult;
    if (profile.rotationalRateMult !== undefined) this.inertiaRotRateMult = profile.rotationalRateMult;
    if (profile.inputLagRate !== undefined) this.inertiaInputLagRate = profile.inputLagRate;
  }

  public setGasMix(gas: GasMix, psi?: number, maxPsi?: number): void {
    this.tank.gas = { ...gas };
    if (maxPsi !== undefined) this.tank.maxPsi = maxPsi;
    if (psi !== undefined) {
      this.setPsi(psi);
    }
  }

  public isInteractHeld(): boolean {
    return this.keysDown.has('KeyE') || this.touchInteractHeld;
  }

  public isTouchInteractHeld(): boolean {
    return this.touchInteractHeld;
  }

  public setTouchMove(forward: number, right: number, sprint: boolean): void {
    this.touchMoveForward = THREE.MathUtils.clamp(forward, -1, 1);
    this.touchMoveRight = THREE.MathUtils.clamp(right, -1, 1);
    this.touchSprint = sprint;
  }

  public triggerTouchPanicFlick(): void {
    this.rapidTapPanicTimer = Math.max(this.rapidTapPanicTimer, 1.25);
  }

  public setTouchBcd(inflate: boolean, deflate: boolean): void {
    this.touchBcdInflate = inflate;
    this.touchBcdDeflate = deflate;
  }

  public setTouchCalm(held: boolean): void {
    this.touchCalmHeld = held;
  }

  public setTouchWristZoom(active: boolean): void {
    this.touchWristZoom = active;
    this.wristZoomHeld =
      this.forceWristZoom ||
      this.touchWristZoom ||
      this.keysDown.has('Tab') ||
      this.keysDown.has('KeyQ');
  }

  public setTouchInteractHeld(held: boolean): void {
    if (held && !this.touchInteractHeld) {
      this.onInteractCb?.();
    }
    this.touchInteractHeld = held;
  }

  public triggerCycleTorch(): void {
    this.onCycleTorchCb?.();
  }

  public triggerToggleBackup(): void {
    this.onToggleBackupCb?.();
  }

  public triggerGasSlot(slot: 1 | 2 | 3): void {
    this.onGasSlotCb?.(slot);
  }

  public clearTouchInputs(): void {
    this.touchMoveForward = 0;
    this.touchMoveRight = 0;
    this.touchSprint = false;
    this.touchBcdInflate = false;
    this.touchBcdDeflate = false;
    this.touchCalmHeld = false;
    this.touchInteractHeld = false;
  }

  public isKeyDown(code: string): boolean {
    return this.keysDown.has(code);
  }

  public isKeyHeld(code: string): boolean {
    return this.keysDown.has(code);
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
      } else if (code === 'Digit1') {
        this.onGasSlotCb?.(1);
      } else if (code === 'Digit2') {
        this.onGasSlotCb?.(2);
      } else if (code === 'Digit3') {
        this.onGasSlotCb?.(3);
      } else if (code === 'KeyE') {
        this.onInteractCb?.();
      }
    }

    this.keysDown.add(code);
  }

  private handleKeyUp(e: KeyboardEvent): void {
    this.keysDown.delete(e.code);
  }

  private handleBlur(): void {
    this.keysDown.clear();
    this.clearTouchInputs();
  }

  public dispose(): void {
    window.removeEventListener('keydown', this.boundKeyDown);
    window.removeEventListener('keyup', this.boundKeyUp);
    window.removeEventListener('blur', this.boundBlur);
  }

  public step(
    dt: number,
    cameraAimDir: THREE.Vector3,
    collider: CaveCollider,
    voidDread = 0
  ): void {
    this.elapsedSec += dt;
    this.previousPosition.copy(this.position);

    // Update WristZoom input state
    this.wristZoomHeld =
      this.forceWristZoom ||
      this.touchWristZoom ||
      this.keysDown.has('Tab') ||
      this.keysDown.has('KeyQ');

    // Prune rapid-tap panic window
    if (this.rapidTapPanicTimer > 0) {
      this.rapidTapPanicTimer = Math.max(0, this.rapidTapPanicTimer - dt);
    }

    // Current depth & ambient pressure for buoyancy
    const depthFt = Math.max(0, -this.position.y * METERS_TO_FEET);
    const ambientAta = 1.0 + depthFt / 33.0;
    const isLimp = this.physiologySim.isLimp;

    // BCD inflate (Space / touch UP) / deflate (Ctrl / touch DN) — disabled when limp/unconscious
    this.isInflatingBcd = false;
    let manualBcdHeld = false;
    if (!isLimp) {
      const inflateHeld = this.keysDown.has('Space') || this.touchBcdInflate;
      const deflateHeld =
        this.keysDown.has('ControlLeft') ||
        this.keysDown.has('ControlRight') ||
        this.touchBcdDeflate;
      manualBcdHeld = inflateHeld || deflateHeld;

      if (inflateHeld && !deflateHeld && this.tank.psi > 0) {
        // Scuba power inflator injects ambient-pressure air from the tank
        this.isInflatingBcd = true;
        this.bcdAirVolume += 1.65 * ambientAta * dt;
        this.tank.psi = Math.max(0, this.tank.psi - 1.4 * ambientAta * dt);
      } else if (deflateHeld && !inflateHeld) {
        // Venting releases physical volume proportionally to ambient pressure
        this.bcdAirVolume -= 1.85 * ambientAta * dt;
      }
    }
    this.bcdAirVolume = Math.max(0.0, Math.min(60.0, this.bcdAirVolume));

    // Read directional swim input (keyboard digital + optional analog touch stick)
    let rawFwd = 0;
    let rawRight = 0;
    if (!isLimp) {
      const w = this.keysDown.has('KeyW') ? 1 : 0;
      const s = this.keysDown.has('KeyS') ? 1 : 0;
      const d = this.keysDown.has('KeyD') ? 1 : 0;
      const a = this.keysDown.has('KeyA') ? 1 : 0;
      rawFwd = THREE.MathUtils.clamp(w - s + this.touchMoveForward, -1, 1);
      rawRight = THREE.MathUtils.clamp(d - a + this.touchMoveRight, -1, 1);
    }

    const wantsMove = Math.abs(rawFwd) > 1e-4 || Math.abs(rawRight) > 1e-4;

    // Hold C (or touch CALM) while still = calm breathing: stops kicks and lowers BPM, CO2 & panic
    const calmKeyHeld = !isLimp && (this.keysDown.has('KeyC') || this.touchCalmHeld);
    const currentSpeed = this.velocity.length();
    this.isCalmBreathing = calmKeyHeld && (!wantsMove || currentSpeed < 0.75);

    if (this.isCalmBreathing) {
      rawFwd = 0;
      rawRight = 0;
    }

    // Nitrogen Narcosis + heavy-gear input inertia lag
    const narcosis = this.physiology.narcosis;
    const narcLagRate = narcosis > 0.02 ? THREE.MathUtils.lerp(16.0, 2.0, narcosis) : Infinity;
    const effLagRate = Math.min(narcLagRate, this.inertiaInputLagRate);
    if (Number.isFinite(effLagRate)) {
      const alpha = 1 - Math.exp(-effLagRate * dt);
      this.laggedForward += (rawFwd - this.laggedForward) * alpha;
      this.laggedRight += (rawRight - this.laggedRight) * alpha;
      if (Math.abs(this.laggedForward) < 0.01 && rawFwd === 0) this.laggedForward = 0;
      if (Math.abs(this.laggedRight) < 0.01 && rawRight === 0) this.laggedRight = 0;
    } else {
      this.laggedForward = rawFwd;
      this.laggedRight = rawRight;
    }

    const fwd = this.laggedForward;
    const right = this.laggedRight;
    this.inputForward = fwd;
    this.inputRight = right;
    this.isMoving = Math.abs(fwd) > 0.04 || Math.abs(right) > 0.04;

    const shiftHeld =
      this.keysDown.has('ShiftLeft') ||
      this.keysDown.has('ShiftRight') ||
      this.touchSprint;

    // Panic flutter-kick triggered by Shift/full-push sprint + move or rapid tapping/flicks
    this.isPanicKicking =
      !isLimp &&
      !this.isCalmBreathing &&
      ((this.isMoving && shiftHeld) ||
        (this.rapidTapPanicTimer > 0 && (this.isMoving || currentSpeed > 0.2)));
    this.isFrogKicking = !isLimp && !this.isCalmBreathing && this.isMoving && !this.isPanicKicking;

    // Build 6-DOF thrust vector relative to camera aim
    this.aimDir.copy(cameraAimDir).normalize();
    this.rightDir.crossVectors(this.aimDir, this.worldUp);
    if (this.rightDir.lengthSq() < 1e-6) {
      this.rightDir.set(1, 0, 0);
    } else {
      this.rightDir.normalize();
    }

    if (this.isMoving && !isLimp) {
      const fwdScale = fwd < 0 ? BACK_MULT : 1.0;
      this.thrustDir
        .set(0, 0, 0)
        .addScaledVector(this.aimDir, fwd * fwdScale)
        .addScaledVector(this.rightDir, right * STRAFE_MULT);

      const tLenSq = this.thrustDir.lengthSq();
      if (tLenSq > 1.0) {
        this.thrustDir.multiplyScalar(1 / Math.sqrt(tLenSq));
      }

      const thrustMag = (this.isPanicKicking ? PANIC_THRUST : FROG_THRUST) * this.inertiaThrustMult;
      this.velocity.addScaledVector(this.thrustDir, thrustMag * dt);
    } else if (this.isCalmBreathing) {
      // Gentle trim hover stabilization when actively calming down
      this.velocity.multiplyScalar(Math.max(0, 1 - 1.4 * dt));
    }

    // Gently auto-equalize BCD toward neutral when swimming vertically via 3D camera pitch
    // without manual UP/DN (Space/Ctrl) input so Boyle's Law depth changes don't fight 3D steering
    if (this.isMoving && !isLimp && !manualBcdHeld && Math.abs(this.aimDir.y * fwd) > 0.04) {
      const targetNeutralVol = NEUTRAL_VOL * ambientAta;
      const eqAlpha = 1 - Math.exp(-1.8 * dt);
      this.bcdAirVolume += (targetNeutralVol - this.bcdAirVolume) * eqAlpha;
      this.bcdAirVolume = Math.max(0.0, Math.min(60.0, this.bcdAirVolume));
    }

    // --- Boyle's Law Buoyancy & Quadratic Drag (exact SPEC section 5) ---
    const effectiveBcdVol = this.bcdAirVolume / ambientAta; // Boyle's Law compression
    let buoyancyAccel = Math.max(
      -3.2,
      Math.min(3.2, (effectiveBcdVol - NEUTRAL_VOL) * BUOYANCY_GAIN)
    );
    // When limp/blacked out, subtle slow uncontrolled drift
    if (isLimp && Math.abs(buoyancyAccel) < 0.08) {
      buoyancyAccel = -0.14;
    }

    this.velocity.y += buoyancyAccel * dt;
    const speed = this.velocity.length();
    this.velocity.addScaledVector(
      this.velocity,
      -DRAG_COEFF * this.inertiaLinearDragMult * speed * dt
    );
    // Firmer viscous water stop damping when releasing movement input so diver stops cleanly without wall drift
    const stopDamp = !this.isMoving && !isLimp ? 1.65 : 0.18;
    this.velocity.multiplyScalar(Math.max(0, 1 - stopDamp * this.inertiaLinearDragMult * dt));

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
    const bodyTurnRate = THREE.MathUtils.lerp(5.0, 2.0, narcosis) * this.inertiaRotRateMult;
    this.bodyForward.lerp(this.aimDir, Math.min(1, bodyTurnRate * dt)).normalize();

    // Resolve capsule collision against cave BVH (shaft + silt ledge)
    collider.resolveCapsule(this.position, this.velocity, this.bodyForward, this.elapsedSec);

    // Single source of truth: step PhysiologySim at fixed 60 Hz
    this.physInput.posY = this.position.y;
    this.physInput.isFrogKicking = this.isFrogKicking;
    this.physInput.isPanicKicking = this.isPanicKicking;
    this.physInput.isCalmBreathing = this.isCalmBreathing;
    this.physInput.voidDread = voidDread;
    this.physInput.gasBurnMultiplier = this.gasBurnMultiplier;
    this.physiologySim.step(dt, this.tank, this.physInput);
  }
}
