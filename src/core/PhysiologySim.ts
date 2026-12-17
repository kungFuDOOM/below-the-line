import type {
  BreathState,
  DiverPhysiology,
  PhysiologyOverrides,
  TankState,
} from '../types';

const METERS_TO_FEET = 3.28084;
const RMV_BASE_PSI_PER_SEC = 0.62;
const LOW_PSI_RESISTANCE_THRESHOLD = 500;
const OUT_OF_AIR_BLACKOUT_SEC = 35.0;
const OXTOX_DROP_REG_FATAL_SEC = 6.0;
const HYPERCAPNIA_FATAL_HOLD_SEC = 4.5;

// Water vapor pressure in alveoli (~0.0627 ATA) for Bühlmann-lite inspired inert gas pressure
const ALVEOLAR_H2O_ATA = 0.0627;

// 4-compartment ZH-L16A-inspired Bühlmann-lite N2 tissue model (zero allocations)
// Mild 2.5x gameplay time compression so deep excursions accumulate meaningful deco obligations
// while brief 82 ft sandbox hover maintains comfortable NDL (~10-25 min) with 0 ceiling.
const DECO_TIME_SCALE = 2.5;
const COMP_COUNT = 4;
const COMP_HALFTIME_MIN = new Float64Array([5.0, 18.5, 54.3, 146.0]);
// Bühlmann a (ATA) & b (dimensionless) linear M-value coefficients: P_amb_min = (P_t - a) * b
const COMP_A = new Float64Array([1.1696, 0.7222, 0.4410, 0.3040]);
const COMP_B = new Float64Array([0.5578, 0.7825, 0.8693, 0.9183]);
const LN2 = Math.LN2;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export interface PhysiologyStepInput {
  posY: number;
  isFrogKicking: boolean;
  isPanicKicking: boolean;
  isCalmBreathing: boolean;
  voidDread: number;
  /** Optional gas consumption multiplier (e.g. 2.0 when sharing one tank during buddy tow) */
  gasBurnMultiplier?: number;
}

/**
 * Single source of truth for diver physiology, respiratory pacing, gas burn,
 * nitrogen narcosis, CNS oxygen toxicity, HPNS, hypercapnia, and Bühlmann-lite decompression.
 * Designed for fixed 60 Hz stepping with zero per-frame heap allocations.
 */
export class PhysiologySim {
  public readonly state: DiverPhysiology;
  public readonly breath: BreathState = {
    phase: 0,
    cycleDurationSec: 5.5,
    isInhaling: true,
    isExhaling: false,
    inhaleIntensity: 0,
    exhaleIntensity: 0,
    swell: 0.3,
  };

  // Derived physiological telemetry (read-only consumers: PostProcess, GearDisplay, Animator, Audio)
  public ppO2 = 0.21;
  public ppN2 = 0.79;
  public ppHe = 0.0;
  public inhalationResistance = 0; // 0..1 below 500 PSI
  public outOfAirSec = 0;          // 0..35s at 0 PSI
  public outOfAirBlackout = 0;     // 0..1 smooth blackout ramp over 35s
  public blackoutFactor = 0;       // 0..1 unified vignette/blackout driver
  public painPulse = 0;            // 0..1 peripheral DCS flash intensity
  public isDecoViolation = false;
  public isLimp = false;
  public ndlSec = 1800;            // Remaining no-decompression limit seconds (when ceiling == 0)

  // Internal simulation trackers
  private elapsedSec = 0;
  private prevDepthFt = 0;
  private oxToxSeizureSec = 0;
  private hypercapniaBlackoutSec = 0;

  // Bühlmann-lite dissolved inert gas compartment tensions (ATA)
  private readonly tissueN2 = new Float64Array(COMP_COUNT);
  private readonly tissueHe = new Float64Array(COMP_COUNT);

  // Sticky debug overrides (zero allocations after init)
  private hasOverrides = false;
  private overrideRemainingSec = 0;
  private ovPanic = NaN;
  private ovCo2 = NaN;
  private ovNarcosis = NaN;
  private ovOxTox = NaN;
  private ovHpns = NaN;
  private ovDecoCeilingFt = NaN;
  private ovDecoRemainingSec = NaN;
  private ovDcsDamage = NaN;
  private ovHeartRateBpm = NaN;
  private ovPainPulse = NaN;
  private ovBlackout = NaN;
  private ovAlive: boolean | null = null;

  constructor(startPosY = -25) {
    const startDepthFt = Math.max(0, -startPosY * METERS_TO_FEET);
    const startAta = 1.0 + startDepthFt / 33.0;
    this.prevDepthFt = startDepthFt;

    // Initialize tissues at sea-level air equilibrium
    const surfaceEquilN2 = 0.79 * (1.0 - ALVEOLAR_H2O_ATA);
    for (let i = 0; i < COMP_COUNT; i++) {
      this.tissueN2[i] = surfaceEquilN2;
      this.tissueHe[i] = 0.0;
    }

    this.state = {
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
  }

  public setOverrides(overrides: PhysiologyOverrides, durationSec = Infinity): void {
    this.hasOverrides = true;
    this.overrideRemainingSec = durationSec;

    if (overrides.panic !== undefined) this.ovPanic = clamp(overrides.panic, 0, 1);
    if (overrides.co2Load !== undefined) this.ovCo2 = clamp(overrides.co2Load, 0, 1);
    if (overrides.narcosis !== undefined) this.ovNarcosis = clamp(overrides.narcosis, 0, 1);
    if (overrides.oxToxLoad !== undefined) this.ovOxTox = clamp(overrides.oxToxLoad, 0, 1);
    if (overrides.hpns !== undefined) this.ovHpns = clamp(overrides.hpns, 0, 1);
    if (overrides.decoCeilingFt !== undefined) {
      this.ovDecoCeilingFt = Math.max(0, overrides.decoCeilingFt);
    }
    if (overrides.decoRemainingSec !== undefined) {
      this.ovDecoRemainingSec = Math.max(0, overrides.decoRemainingSec);
    }
    if (overrides.dcsDamage !== undefined) this.ovDcsDamage = clamp(overrides.dcsDamage, 0, 1);
    if (overrides.heartRateBpm !== undefined) {
      this.ovHeartRateBpm = clamp(overrides.heartRateBpm, 60, 175);
    }
    if (overrides.painPulse !== undefined) this.ovPainPulse = clamp(overrides.painPulse, 0, 1);
    if (overrides.blackout !== undefined) this.ovBlackout = clamp(overrides.blackout, 0, 1);
    if (overrides.alive !== undefined) this.ovAlive = overrides.alive;

    // Immediately mirror onto live state so same-frame reads observe the override
    this.applyOverrides();
    this.recomputeDerivedFlags();
  }

  public clearOverrides(): void {
    this.hasOverrides = false;
    this.overrideRemainingSec = 0;
    this.ovPanic = NaN;
    this.ovCo2 = NaN;
    this.ovNarcosis = NaN;
    this.ovOxTox = NaN;
    this.ovHpns = NaN;
    this.ovDecoCeilingFt = NaN;
    this.ovDecoRemainingSec = NaN;
    this.ovDcsDamage = NaN;
    this.ovHeartRateBpm = NaN;
    this.ovPainPulse = NaN;
    this.ovBlackout = NaN;
    this.ovAlive = null;
  }

  public onPsiMutated(psi: number): void {
    if (psi > 0) {
      this.outOfAirSec = 0;
      this.outOfAirBlackout = 0;
      if (!this.state.alive && this.state.causeOfDeath === 'Asphyxiation (Out of Air)') {
        this.state.alive = true;
        this.state.causeOfDeath = undefined;
      }
    }
    this.inhalationResistance =
      psi < LOW_PSI_RESISTANCE_THRESHOLD
        ? clamp((LOW_PSI_RESISTANCE_THRESHOLD - psi) / LOW_PSI_RESISTANCE_THRESHOLD, 0, 1)
        : 0;
    this.recomputeDerivedFlags();
  }

  /**
   * Level hook for gas-switch penalties (wrong gas -> extra narcosis/HPNS/hypoxia stress)
   * and manual valve-feathering breath relief in Level 3.
   */
  public applyExternalPenalty(
    narcosisDelta: number,
    hpnsDelta: number,
    oxToxDelta: number,
    co2Delta: number,
    panicDelta: number
  ): void {
    const s = this.state;
    if (!s.alive) return;
    if (narcosisDelta !== 0) s.narcosis = clamp(s.narcosis + narcosisDelta, 0, 1);
    if (hpnsDelta !== 0) s.hpns = clamp(s.hpns + hpnsDelta, 0, 1);
    if (oxToxDelta !== 0) s.oxToxLoad = clamp(s.oxToxLoad + oxToxDelta, 0, 1);
    if (co2Delta !== 0) s.co2Load = clamp(s.co2Load + co2Delta, 0, 1);
    if (panicDelta !== 0) s.panic = clamp(s.panic + panicDelta, 0, 1);
  }

  /**
   * Resets breath relief during Level 3 manual valve-feathering when the diver takes a breath.
   */
  public refreshBreathFromValve(dt: number): void {
    this.outOfAirSec = Math.max(0, this.outOfAirSec - dt * 22.0);
    this.outOfAirBlackout = clamp(this.outOfAirSec / OUT_OF_AIR_BLACKOUT_SEC, 0, 1);
    this.state.co2Load = clamp(this.state.co2Load - dt * 0.22, 0, 1);
  }

  public step(dt: number, tank: TankState, input: PhysiologyStepInput): void {
    this.elapsedSec += dt;

    // Tick down timed debug overrides
    if (this.hasOverrides && Number.isFinite(this.overrideRemainingSec)) {
      this.overrideRemainingSec -= dt;
      if (this.overrideRemainingSec <= 0) {
        this.clearOverrides();
      }
    }

    const s = this.state;

    // 1. Depth, ambient pressure, and inspired partial pressures
    const depthFt = Math.max(0, -input.posY * METERS_TO_FEET);
    const ambientAta = 1.0 + depthFt / 33.0;
    const descentRateFtPerMin = dt > 1e-6 ? Math.max(0, ((depthFt - this.prevDepthFt) / dt) * 60.0) : 0;
    this.prevDepthFt = depthFt;

    s.depthFt = depthFt;
    s.ambientAta = ambientAta;

    const gas = tank.gas;
    this.ppO2 = ambientAta * gas.o2;
    this.ppN2 = ambientAta * gas.n2;
    this.ppHe = ambientAta * gas.he;

    // 2. Inhalation resistance (< 500 PSI) and 35s out-of-air blackout fade (0 PSI)
    const hasBreathableGas = tank.valveOpen && tank.psi > 0;
    if (!hasBreathableGas) {
      this.inhalationResistance = 1.0;
      this.outOfAirSec = Math.min(OUT_OF_AIR_BLACKOUT_SEC, this.outOfAirSec + dt);
      this.outOfAirBlackout = clamp(this.outOfAirSec / OUT_OF_AIR_BLACKOUT_SEC, 0, 1);
      if (this.outOfAirSec >= OUT_OF_AIR_BLACKOUT_SEC && s.alive) {
        s.alive = false;
        s.causeOfDeath = 'Asphyxiation (Out of Air)';
      }
    } else {
      this.inhalationResistance =
        tank.psi < LOW_PSI_RESISTANCE_THRESHOLD
          ? clamp((LOW_PSI_RESISTANCE_THRESHOLD - tank.psi) / LOW_PSI_RESISTANCE_THRESHOLD, 0, 1)
          : 0;
      this.outOfAirSec = Math.max(0, this.outOfAirSec - dt * 4.0);
      this.outOfAirBlackout = clamp(this.outOfAirSec / OUT_OF_AIR_BLACKOUT_SEC, 0, 1);
    }

    // 3. Panic dynamics (panic kicking, low PSI, hypercapnia, deco stress vs Calm Breathing)
    if (s.alive && !this.isLimp) {
      if (input.isPanicKicking) {
        s.panic = clamp(s.panic + 0.50 * dt, 0, 1);
      } else if (input.isCalmBreathing) {
        s.panic = clamp(s.panic - 0.34 * dt, 0, 1);
      } else {
        const passiveDecay = input.isFrogKicking ? 0.045 : 0.085;
        s.panic = clamp(s.panic - passiveDecay * dt, 0, 1);
      }

      if (!hasBreathableGas) {
        s.panic = clamp(s.panic + 0.16 * dt, 0, 1);
      } else if (this.inhalationResistance > 0 && !input.isCalmBreathing) {
        s.panic = clamp(s.panic + 0.045 * this.inhalationResistance * dt, 0, 1);
      }

      if (s.co2Load > 0.6 && !input.isCalmBreathing) {
        s.panic = clamp(s.panic + 0.08 * (s.co2Load - 0.6) * dt, 0, 1);
      }
    }

    // 4. Hypercapnia (CO2 load): builds from sustained panic kicking or breathing <500 PSI;
    //    Calm Breathing (hold C while still) actively flushes CO2.
    if (s.alive) {
      let co2Delta = 0;
      if (input.isPanicKicking) {
        co2Delta += 0.095;
      } else if (input.isCalmBreathing && hasBreathableGas) {
        co2Delta -= 0.24 * (1.0 - this.inhalationResistance * 0.45);
      } else if (hasBreathableGas && this.inhalationResistance <= 0) {
        co2Delta -= input.isFrogKicking ? 0.018 : 0.048;
      }

      if (this.inhalationResistance > 0 && hasBreathableGas) {
        co2Delta += 0.048 * this.inhalationResistance;
      }
      if (!hasBreathableGas) {
        co2Delta += 0.032;
      }
      if (s.panic > 0.65 && !input.isCalmBreathing) {
        co2Delta += 0.03 * (s.panic - 0.65);
      }

      s.co2Load = clamp(s.co2Load + co2Delta * dt, 0, 1);

      if (s.co2Load >= 0.999) {
        this.hypercapniaBlackoutSec += dt;
        if (this.hypercapniaBlackoutSec >= HYPERCAPNIA_FATAL_HOLD_SEC && s.alive) {
          s.alive = false;
          s.causeOfDeath = 'Hypercapnia (CO2 Blackout)';
        }
      } else {
        this.hypercapniaBlackoutSec = Math.max(0, this.hypercapniaBlackoutSec - dt * 2.0);
      }
    }

    // 5. Heart Rate BPM (60..175)
    const exertionBpm = input.isPanicKicking ? 18 : input.isFrogKicking ? 8 : 0;
    const calmOffset = input.isCalmBreathing ? -6 : 0;
    const dreadBump = input.voidDread * 6;
    const rawTargetBpm =
      62 +
      s.panic * 92 +
      s.co2Load * 24 +
      this.inhalationResistance * 12 +
      exertionBpm +
      calmOffset +
      dreadBump;
    const targetBpm = clamp(rawTargetBpm, 60, 175);
    const bpmAlpha = 1 - Math.exp(-2.4 * dt);
    s.heartRateBpm = clamp(s.heartRateBpm + (targetBpm - s.heartRateBpm) * bpmAlpha, 60, 175);

    // 6. Gas burn (SPEC sec 7 + sec 4 table):
    //    dPSI = RMV_base * (1 + 1.4 * panic) * P_atm * dt, +120% (x2.2) when panic flutter-kicking
    if (tank.valveOpen && tank.psi > 0) {
      const panicMult = 1.0 + 1.4 * s.panic;
      const flutterMult = input.isPanicKicking ? 2.2 : 1.0;
      const shareMult = input.gasBurnMultiplier ?? 1.0;
      const freeFlowBonus = tank.isFreeFlowing ? 28.0 : 0.0;
      const deltaPsi =
        (RMV_BASE_PSI_PER_SEC * panicMult * flutterMult * shareMult + freeFlowBonus) *
        ambientAta *
        dt;
      tank.psi = Math.max(0, tank.psi - deltaPsi);
    }

    // 7. Nitrogen Narcosis (triggers ppN2 > 3.9 ATA)
    const targetNarcosis = this.ppN2 > 3.9 ? clamp((this.ppN2 - 3.9) / 3.2, 0, 1) : 0;
    const narcRate = targetNarcosis > s.narcosis ? 0.18 : 0.28;
    s.narcosis = clamp(
      s.narcosis + (targetNarcosis - s.narcosis) * (1 - Math.exp(-narcRate * dt)),
      0,
      1
    );

    // 8. CNS Oxygen Toxicity (triggers ppO2 > 1.6 ATA)
    if (this.ppO2 > 1.6 && hasBreathableGas) {
      const excessO2 = this.ppO2 - 1.6;
      const oxRate = 0.024 + excessO2 * 0.14;
      s.oxToxLoad = clamp(s.oxToxLoad + oxRate * dt, 0, 1);
    } else {
      s.oxToxLoad = clamp(s.oxToxLoad - 0.045 * dt, 0, 1);
    }

    if (s.oxToxLoad >= 0.999) {
      this.oxToxSeizureSec += dt;
      if (this.oxToxSeizureSec >= OXTOX_DROP_REG_FATAL_SEC && s.alive) {
        s.alive = false;
        s.causeOfDeath = 'CNS Oxygen Toxicity (Regulator Loss)';
      }
    } else {
      this.oxToxSeizureSec = Math.max(0, this.oxToxSeizureSec - dt * 1.5);
    }

    // 9. HPNS (> 500 ft + He + fast descent; naturally stays 0 on AIR)
    if (depthFt > 500 && gas.he > 0.05 && descentRateFtPerMin > 45) {
      const depthFactor = clamp((depthFt - 500) / 300, 0.1, 1.5);
      const speedFactor = clamp((descentRateFtPerMin - 45) / 75, 0, 1.5);
      const hpnsGain = gas.he * depthFactor * speedFactor * 0.18;
      s.hpns = clamp(s.hpns + hpnsGain * dt, 0, 1);
    } else {
      s.hpns = clamp(s.hpns - 0.025 * dt, 0, 1);
    }

    // 10. Bühlmann-lite 4-compartment decompression & DCS model
    this.stepDecompression(dt, ambientAta, depthFt, gas.n2, gas.he);

    // 11. Apply any sticky debug overrides BEFORE computing derived flags & breathing cadence
    if (this.hasOverrides) {
      this.applyOverrides();
    }

    // 12. DCS violation & damage accumulation (runs after overrides so overriding decoCeilingFt triggers violation!)
    const ceilingViolationFt = s.decoCeilingFt > 0.5 ? s.decoCeilingFt - depthFt : 0;
    this.isDecoViolation = ceilingViolationFt > 0.2;
    if (this.isDecoViolation && s.alive) {
      if (Number.isNaN(this.ovDcsDamage)) {
        const dcsRate = 0.014 + ceilingViolationFt * 0.0022;
        s.dcsDamage = clamp(s.dcsDamage + dcsRate * dt, 0, 1);
      }
      if (s.dcsDamage >= 0.999 && this.ovAlive === null) {
        s.alive = false;
        s.causeOfDeath = 'Severe Decompression Sickness (DCS)';
      }
    }

    // 13. Derived flags (painPulse, blackoutFactor, isLimp)
    this.recomputeDerivedFlags();

    // 14. Unified respiratory cycle paced by heartRateBpm
    this.stepBreathCycle(dt, hasBreathableGas);
  }

  private stepDecompression(
    dt: number,
    ambientAta: number,
    depthFt: number,
    fN2: number,
    fHe: number
  ): void {
    const inspiredP = Math.max(0, ambientAta - ALVEOLAR_H2O_ATA);
    const inspiredN2 = inspiredP * fN2;
    const inspiredHe = inspiredP * fHe;
    const dtMin = (dt / 60.0) * DECO_TIME_SCALE;

    let maxCeilingAta = 1.0;
    let controllingIdx = 0;
    let minNdlMin = 99.0;

    for (let i = 0; i < COMP_COUNT; i++) {
      const htN2 = COMP_HALFTIME_MIN[i]!;
      const htHe = htN2 / 2.65; // Helium diffuses ~2.65x faster than nitrogen
      const kN2 = LN2 / htN2;
      const kHe = LN2 / htHe;

      const pN2 = this.tissueN2[i]!;
      const pHe = this.tissueHe[i]!;
      const nextN2 = pN2 + (inspiredN2 - pN2) * (1.0 - Math.exp(-kN2 * dtMin));
      const nextHe = pHe + (inspiredHe - pHe) * (1.0 - Math.exp(-kHe * dtMin));
      this.tissueN2[i] = nextN2;
      this.tissueHe[i] = nextHe;

      const pTotal = nextN2 + nextHe;
      const a = COMP_A[i]!;
      const b = COMP_B[i]!;

      // Minimum tolerated ambient pressure (ATA): P_amb = (P_t - a) * b
      const compCeilAta = (pTotal - a) * b;
      if (compCeilAta > maxCeilingAta) {
        maxCeilingAta = compCeilAta;
        controllingIdx = i;
      }

      // Surface M-value M0 = 1.0 / b + a -> analytical NDL at current inspired gas
      const m0 = 1.0 / b + a;
      const inspiredTotal = inspiredN2 + inspiredHe;
      if (inspiredTotal > m0 && pTotal < m0) {
        const ratio = (inspiredTotal - m0) / Math.max(1e-6, inspiredTotal - pTotal);
        if (ratio > 0 && ratio < 1) {
          const tMin = (-Math.log(ratio) / kN2) / DECO_TIME_SCALE;
          if (tMin < minNdlMin) {
            minNdlMin = tMin;
          }
        }
      } else if (pTotal >= m0) {
        minNdlMin = 0;
      }
    }

    const rawCeilingFt = Math.max(0, (maxCeilingAta - 1.0) * 33.0);
    // Snap practical stop ceiling to 5 ft increments when > 3 ft
    const ceilingFt = rawCeilingFt > 3.0 ? Math.ceil(rawCeilingFt / 5.0) * 5.0 : 0;
    this.state.decoCeilingFt = ceilingFt;
    this.ndlSec = ceilingFt > 0 ? 0 : Math.round(clamp(minNdlMin * 60.0, 0, 5940));

    if (ceilingFt > 0) {
      // Estimate remaining off-gassing time at current depth (or stop depth) to clear surface M0
      const a = COMP_A[controllingIdx]!;
      const b = COMP_B[controllingIdx]!;
      const m0 = 1.0 / b + a;
      const pCur = this.tissueN2[controllingIdx]! + this.tissueHe[controllingIdx]!;
      const stopAta = 1.0 + Math.min(depthFt, ceilingFt) / 33.0;
      const stopInspired = Math.max(0, stopAta - ALVEOLAR_H2O_ATA) * (fN2 + fHe);
      const k = LN2 / COMP_HALFTIME_MIN[controllingIdx]!;
      if (pCur > m0 && stopInspired < m0) {
        const denom = Math.max(1e-4, pCur - stopInspired);
        const numer = Math.max(1e-4, m0 - stopInspired);
        const mins = (-Math.log(numer / denom) / k) / DECO_TIME_SCALE;
        this.state.decoRemainingSec = Math.max(10, Math.min(3600, mins * 60.0));
      } else {
        this.state.decoRemainingSec = Math.max(15, ceilingFt * 4.5);
      }
    } else {
      this.state.decoRemainingSec = 0;
    }
  }

  private applyOverrides(): void {
    const s = this.state;
    if (!Number.isNaN(this.ovPanic)) s.panic = this.ovPanic;
    if (!Number.isNaN(this.ovCo2)) s.co2Load = this.ovCo2;
    if (!Number.isNaN(this.ovNarcosis)) s.narcosis = this.ovNarcosis;
    if (!Number.isNaN(this.ovOxTox)) s.oxToxLoad = this.ovOxTox;
    if (!Number.isNaN(this.ovHpns)) s.hpns = this.ovHpns;
    if (!Number.isNaN(this.ovDecoCeilingFt)) {
      s.decoCeilingFt = this.ovDecoCeilingFt;
      if (Number.isNaN(this.ovDecoRemainingSec) && s.decoCeilingFt > 0 && s.decoRemainingSec <= 0) {
        s.decoRemainingSec = Math.round(s.decoCeilingFt * 3.5);
      }
    }
    if (!Number.isNaN(this.ovDecoRemainingSec)) s.decoRemainingSec = this.ovDecoRemainingSec;
    if (!Number.isNaN(this.ovDcsDamage)) s.dcsDamage = this.ovDcsDamage;
    if (!Number.isNaN(this.ovHeartRateBpm)) s.heartRateBpm = this.ovHeartRateBpm;
    if (this.ovAlive !== null) s.alive = this.ovAlive;
  }

  private recomputeDerivedFlags(): void {
    const s = this.state;
    this.isDecoViolation = s.decoCeilingFt > 0.5 && s.depthFt < s.decoCeilingFt - 0.2;

    // Pain pulse during DCS ceiling violation (or explicit debug override)
    if (!Number.isNaN(this.ovPainPulse)) {
      this.painPulse = this.ovPainPulse;
    } else if (this.isDecoViolation) {
      const violationFt = Math.max(0, s.decoCeilingFt - s.depthFt);
      const wave = 0.52 + 0.48 * Math.sin(this.elapsedSec * 7.2);
      const sev = clamp(0.45 + violationFt * 0.035 + s.dcsDamage * 0.4, 0, 1);
      this.painPulse = clamp(wave * sev, 0, 1);
    } else {
      this.painPulse = 0;
    }

    // Unified radial blackout / tunnel vision (0..1)
    if (!Number.isNaN(this.ovBlackout)) {
      this.blackoutFactor = this.ovBlackout;
    } else if (!s.alive) {
      this.blackoutFactor = 1.0;
    } else {
      const co2Vig = smoothstep(0.18, 1.0, s.co2Load);
      const oxVig = smoothstep(0.25, 1.0, s.oxToxLoad) * 0.85;
      const ooaVig = this.outOfAirBlackout;
      this.blackoutFactor = clamp(Math.max(co2Vig, oxVig, ooaVig), 0, 1);
    }

    // Diver goes limp on hypercapnia blackout, out-of-air blackout, or death
    this.isLimp = !s.alive || s.co2Load >= 0.99 || this.outOfAirBlackout >= 0.98;
  }

  private stepBreathCycle(dt: number, hasBreathableGas: boolean): void {
    const s = this.state;
    if (!s.alive || !hasBreathableGas) {
      this.breath.isInhaling = false;
      this.breath.isExhaling = false;
      this.breath.inhaleIntensity = 0;
      this.breath.exhaleIntensity = 0;
      this.breath.swell += (0.15 - this.breath.swell) * Math.min(1, 2.0 * dt);
      return;
    }

    const bpmNorm = clamp((s.heartRateBpm - 60) / 115, 0, 1);
    // Below 500 PSI inhalation resistance slightly lengthens labored inhales
    const resistStretch = 1.0 + this.inhalationResistance * 0.14;
    const cycleSec = lerp(5.6, 1.72, bpmNorm) * resistStretch;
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
