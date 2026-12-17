import type {
  DiveInertiaProfile,
  GasMix,
  TankState,
  WristLcdTelemetry,
  ZacatonBeat,
} from '../types';
import type { DiveController } from './DiveController';
import type { DiverAnimator } from '../character/DiverAnimator';

export const ZACATON_INERTIA_200LB: DiveInertiaProfile = {
  // 200 lbs of strapped technical cylinders: slower start, longer coasting glide, heavier turns
  linearDragMult: 0.62,
  thrustMult: 0.76,
  rotationalRateMult: 0.52,
  inputLagRate: 4.4,
};

export const GAS_AIR: GasMix = { name: 'AIR', o2: 0.21, n2: 0.79, he: 0.0 };
export const GAS_HELIAIR: GasMix = { name: 'HELIAIR', o2: 0.14, n2: 0.46, he: 0.40 };
export const GAS_TRIMIX: GasMix = { name: 'TRIMIX', o2: 0.08, n2: 0.12, he: 0.80 };
export const GAS_DECO50: GasMix = { name: 'DECO_50', o2: 0.50, n2: 0.50, he: 0.0 };

export type TankKey = 'air' | 'heliair' | 'trimix' | 'stage450' | 'stage300' | 'stageDeco';

function cloneTank(src: TankState): TankState {
  return {
    id: src.id,
    gas: { ...src.gas },
    psi: src.psi,
    maxPsi: src.maxPsi,
    isFreeFlowing: src.isFreeFlowing,
    valveOpen: src.valveOpen,
  };
}

/**
 * Level 3 (Cenote Zacatón) technical multi-gas tank manager:
 * - Applies heavy 200 lb inertia profile to DiveController & DiverAnimator
 * - Manages Air [1] / Heliair [2] / Trimix [3] + staged rope cylinders (450 / 300 / deco)
 * - Evaluates 300 ft & 600 ft switch windows, wrong-gas physiological penalties, and
 *   450 ft blown-regulator manual RMB valve-feathering
 * - Emits 100% diegetic telemetry for the backlit LCD wrist computer (zero floating DOM HUD)
 */
export class TankManager {
  private readonly controller: DiveController;
  private readonly animator: DiverAnimator;

  private readonly tanks: Record<TankKey, TankState>;
  private activeKey: TankKey = 'air';
  private activeSlot: 1 | 2 | 3 = 1;

  // Gas switch tracking for debrief & progression
  public switchedHeliairAt300 = false;
  public switchedTrimixAt600 = false;
  public wrongGasSeconds = 0;

  // 450 ft blown free-flow valve-feathering state
  public freeFlowActive = false;
  public valveOpen = false;
  public valveHoldSec = 0;
  public breathTakenCount = 0;
  private prevValveOpen = false;
  private debugValveOverride: boolean | null = null;

  // Pre-allocated diegetic wrist LCD output (zero per-frame allocations)
  public readonly lcdTelemetry: WristLcdTelemetry = {
    gasMixLabel: 'AIR 21/79',
    gasSlot: 1,
    promptText: '600FT THROAT // SWIM OUT',
    promptSeverity: 'info',
    isFreeFlowing: false,
    valveOpen: true,
    decoClear: false,
    maxDepthScaleFt: 1150,
  };

  constructor(controller: DiveController, animator: DiverAnimator) {
    this.controller = controller;
    this.animator = animator;

    this.tanks = {
      air: {
        id: 'zacaton-air-1',
        gas: { ...GAS_AIR },
        psi: 3000,
        maxPsi: 3000,
        isFreeFlowing: false,
        valveOpen: true,
      },
      heliair: {
        id: 'zacaton-heliair-2',
        gas: { ...GAS_HELIAIR },
        psi: 3000,
        maxPsi: 3000,
        isFreeFlowing: false,
        valveOpen: true,
      },
      trimix: {
        id: 'zacaton-trimix-3',
        gas: { ...GAS_TRIMIX },
        psi: 3000,
        maxPsi: 3000,
        isFreeFlowing: false,
        valveOpen: true,
      },
      stage450: {
        id: 'zacaton-stage-450-ff',
        gas: { ...GAS_HELIAIR },
        psi: 1850,
        maxPsi: 2400,
        isFreeFlowing: true,
        valveOpen: false,
      },
      stage300: {
        id: 'zacaton-stage-300',
        gas: { ...GAS_HELIAIR },
        psi: 2400,
        maxPsi: 2400,
        isFreeFlowing: false,
        valveOpen: true,
      },
      stageDeco: {
        id: 'zacaton-stage-deco',
        gas: { ...GAS_DECO50 },
        psi: 2600,
        maxPsi: 2600,
        isFreeFlowing: false,
        valveOpen: true,
      },
    };

    // Apply 200 lb strapped technical rig inertia via clean hooks
    this.controller.setInertiaProfile(ZACATON_INERTIA_200LB);
    this.animator.setRotationalInertiaMult(ZACATON_INERTIA_200LB.rotationalRateMult);

    this.applyTankToController('air', 1);
  }

  public getActiveGasLabel(): string {
    return this.lcdTelemetry.gasMixLabel;
  }

  public getActiveKey(): TankKey {
    return this.activeKey;
  }

  public switchSlot(slot: 1 | 2 | 3): void {
    // During blown-regulator free-flow, player is feathering the 450 ft cylinder until reaching 300 ft
    if (this.freeFlowActive) return;

    this.syncFromController();
    const depthFt = this.controller.physiology.depthFt;

    if (slot === 1) {
      this.applyTankToController('air', 1);
    } else if (slot === 2) {
      if (depthFt >= 220 && depthFt <= 420) {
        this.switchedHeliairAt300 = true;
      }
      this.applyTankToController('heliair', 2);
    } else if (slot === 3) {
      if (depthFt >= 500) {
        this.switchedTrimixAt600 = true;
      }
      this.applyTankToController('trimix', 3);
    }
  }

  public activateStage450FreeFlow(initialPsi = 1480): void {
    this.syncFromController();
    this.tanks.stage450.psi = initialPsi;
    this.tanks.stage450.isFreeFlowing = true;
    this.tanks.stage450.valveOpen = false;
    this.freeFlowActive = true;
    this.valveOpen = false;
    this.valveHoldSec = 0;
    this.prevValveOpen = false;
    this.debugValveOverride = null;
    this.applyTankToController('stage450', 2);
  }

  public activateStage300Working(): void {
    this.syncFromController();
    this.freeFlowActive = false;
    this.valveOpen = true;
    this.debugValveOverride = null;
    this.tanks.stage300.isFreeFlowing = false;
    this.tanks.stage300.valveOpen = true;
    this.applyTankToController('stage300', 2);
  }

  public activateDecoStage(): void {
    this.syncFromController();
    this.freeFlowActive = false;
    this.valveOpen = true;
    this.debugValveOverride = null;
    this.tanks.stageDeco.isFreeFlowing = false;
    this.tanks.stageDeco.valveOpen = true;
    this.applyTankToController('stageDeco', 1);
  }

  public setDebugValveOpen(open: boolean | null): void {
    this.debugValveOverride = open;
    if (open !== null && this.freeFlowActive) {
      this.valveOpen = open;
      this.controller.tank.valveOpen = open;
    }
  }

  public setTankPsi(key: TankKey, psi: number): void {
    const t = this.tanks[key];
    t.psi = Math.max(0, Math.min(t.maxPsi, psi));
    if (this.activeKey === key) {
      this.controller.setPsi(t.psi);
    }
  }

  private syncFromController(): void {
    const cur = this.tanks[this.activeKey];
    cur.psi = this.controller.tank.psi;
    cur.valveOpen = this.controller.tank.valveOpen;
  }

  private applyTankToController(key: TankKey, slot: 1 | 2 | 3): void {
    this.activeKey = key;
    this.activeSlot = slot;
    const src = cloneTank(this.tanks[key]);
    this.controller.tank.id = src.id;
    this.controller.tank.gas = src.gas;
    this.controller.tank.psi = src.psi;
    this.controller.tank.maxPsi = src.maxPsi;
    this.controller.tank.isFreeFlowing = src.isFreeFlowing;
    this.controller.tank.valveOpen = src.valveOpen;
    this.controller.physiologySim.onPsiMutated(src.psi);
  }

  /**
   * Fixed-step update: evaluates gas appropriateness penalties, free-flow valve feathering,
   * and populates diegetic wrist LCD prompt telemetry.
   * Returns true on the rising edge of a valve-crack breath burst.
   */
  public update(
    dt: number,
    beat: ZacatonBeat,
    rmbHeld: boolean,
    decoClear: boolean
  ): { freeFlowJetActive: boolean; breathBurstEdge: boolean } {
    this.syncFromController();
    const phys = this.controller.physiology;
    const sim = this.controller.physiologySim;
    const depthFt = phys.depthFt;
    const tank = this.controller.tank;

    let freeFlowJetActive = false;
    let breathBurstEdge = false;

    // 1. Blown 450 ft regulator manual RMB valve-feathering (ONLY during freeflow beat)
    if (this.freeFlowActive) {
      const openNow = this.debugValveOverride !== null ? this.debugValveOverride : rmbHeld;
      this.valveOpen = openNow && tank.psi > 0;
      tank.isFreeFlowing = true;
      tank.valveOpen = this.valveOpen;

      if (this.valveOpen) {
        this.valveHoldSec += dt;
        freeFlowJetActive = true;
        // Cracking the blown valve open gives breathable gas while venting PSI violently
        sim.refreshBreathFromValve(dt);
        if (!this.prevValveOpen) {
          this.breathTakenCount++;
          breathBurstEdge = true;
        }
      } else {
        this.valveHoldSec = 0;
        // Holding breath cleanly between ~0.8s feather breaths: slow down out-of-air timer slightly
        // so rhythmic feathering every few seconds is tense but fully survivable while climbing 150 ft
        if (sim.outOfAirSec > 0 && tank.psi > 0) {
          sim.outOfAirSec = Math.max(0, sim.outOfAirSec - dt * 0.45);
        }
      }
      this.prevValveOpen = this.valveOpen;
    } else {
      tank.isFreeFlowing = false;
      tank.valveOpen = true;
      this.valveOpen = true;
      this.prevValveOpen = false;
    }

    // 2. Wrong-gas physiological penalties (narcosis / OxTox / hypoxia via PhysiologySim)
    let wrongGasPrompt = '';
    if (!this.freeFlowActive && phys.alive) {
      const gName = tank.gas.name;
      if (gName === 'AIR' && depthFt > 330) {
        // Breathing air past 330 ft: severe narcosis + OxTox
        this.wrongGasSeconds += dt;
        sim.applyExternalPenalty(0.095 * dt, 0, 0.055 * dt, 0, 0.04 * dt);
        wrongGasPrompt = 'WRONG GAS! PRESS [2] HEL';
      } else if (gName === 'HELIAIR' && depthFt > 640) {
        // Still on Heliair past 640 ft: narcosis + OxTox
        this.wrongGasSeconds += dt;
        sim.applyExternalPenalty(0.075 * dt, 0.03 * dt, 0.055 * dt, 0, 0.035 * dt);
        wrongGasPrompt = 'WRONG GAS! PRESS [3] TMX';
      } else if (gName === 'TRIMIX' && depthFt < 125) {
        // Hypoxic bottom mix (8% O2) too shallow: blackout / CO2 spike
        this.wrongGasSeconds += dt;
        sim.applyExternalPenalty(0, 0, 0, 0.14 * dt, 0.10 * dt);
        wrongGasPrompt = 'HYPOXIC! PRESS [1] AIR';
      } else if (gName === 'DECO_50' && depthFt > 110) {
        // 50% O2 deco mix too deep -> acute OxTox
        this.wrongGasSeconds += dt;
        sim.applyExternalPenalty(0, 0, 0.12 * dt, 0, 0.06 * dt);
        wrongGasPrompt = 'OXTOX! ASCEND OR [2] HEL';
      }
    }

    // 3. Populate diegetic wrist LCD readout (zero floating DOM HUD)
    const lcd = this.lcdTelemetry;
    lcd.gasSlot = this.activeSlot;
    lcd.isFreeFlowing = this.freeFlowActive;
    lcd.valveOpen = this.valveOpen;
    lcd.decoClear = decoClear;

    if (this.activeKey === 'stage450') {
      lcd.gasMixLabel = 'STG 450 FF!';
    } else if (this.activeKey === 'stage300') {
      lcd.gasMixLabel = 'STG 300 HEL';
    } else if (this.activeKey === 'stageDeco') {
      lcd.gasMixLabel = 'DECO 50/50';
    } else if (tank.gas.name === 'AIR') {
      lcd.gasMixLabel = 'AIR 21/79';
    } else if (tank.gas.name === 'HELIAIR') {
      lcd.gasMixLabel = 'HEL 14/40';
    } else if (tank.gas.name === 'TRIMIX') {
      lcd.gasMixLabel = 'TMX 08/80';
    } else {
      lcd.gasMixLabel = tank.gas.name;
    }

    if (wrongGasPrompt) {
      lcd.promptText = wrongGasPrompt;
      lcd.promptSeverity = 'danger';
    } else if (beat === 'feeder') {
      lcd.promptText = '600FT THROAT // TO SHAFT';
      lcd.promptSeverity = 'info';
    } else if (beat === 'ropes') {
      if (depthFt >= 540 && tank.gas.name !== 'TRIMIX') {
        lcd.promptText = 'SWITCH [3] TRIMIX @600FT';
        lcd.promptSeverity = 'warn';
      } else if (depthFt >= 255 && depthFt < 540 && tank.gas.name === 'AIR') {
        lcd.promptText = 'SWITCH [2] HELIAIR @300FT';
        lcd.promptSeverity = 'warn';
      } else if (depthFt < 250) {
        lcd.promptText = 'DROP LINE // SW [2] 300FT';
        lcd.promptSeverity = 'info';
      } else {
        lcd.promptText = 'DESCEND // SW [3] 600FT';
        lcd.promptSeverity = 'info';
      }
    } else if (beat === 'hpns') {
      if (depthFt >= 860 || tank.psi <= 1150) {
        lcd.promptText = 'LOW GAS! [SPACE] ABORT';
        lcd.promptSeverity = 'danger';
      } else {
        lcd.promptText = 'HPNS TREMOR // CHECK PSI';
        lcd.promptSeverity = 'warn';
      }
    } else if (beat === 'freeflow') {
      if (depthFt <= 325) {
        lcd.promptText = '300FT STAGE // PRESS [E]';
        lcd.promptSeverity = 'warn';
      } else if (this.valveOpen) {
        lcd.promptText =
          this.valveHoldSec > 0.95 ? 'RELEASE [RMB] SHUT VALVE!' : 'VALVE OPEN — BREATHE';
        lcd.promptSeverity = 'danger';
      } else {
        lcd.promptText = 'HOLD [RMB] 0.8s // CLIMB';
        lcd.promptSeverity = 'warn';
      }
    } else if (beat === 'deco') {
      if (decoClear) {
        lcd.promptText = 'DECO CLEAR — SURFACE';
        lcd.promptSeverity = 'clear';
      } else if (sim.isDecoViolation) {
        lcd.promptText = 'CEILING VIOL! DESCEND 60FT';
        lcd.promptSeverity = 'danger';
      } else {
        lcd.promptText = 'HOLD 60FT DECO // [C] CALM';
        lcd.promptSeverity = 'warn';
      }
    }

    return { freeFlowJetActive, breathBurstEdge };
  }
}
