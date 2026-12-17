export interface GasMix {
  name: 'AIR' | 'HELIAIR' | 'TRIMIX' | 'DECO_50' | 'OXYGEN';
  o2: number;
  n2: number;
  he: number;
}

export interface TankState {
  id: string;
  gas: GasMix;
  psi: number;
  maxPsi: number;
  isFreeFlowing: boolean;
  valveOpen: boolean;
}

export interface DiverPhysiology {
  depthFt: number;
  ambientAta: number;
  heartRateBpm: number;     // 60..175
  panic: number;            // 0..1
  co2Load: number;          // 0..1 (hypercapnia -> blackout at 1.0)
  narcosis: number;         // 0..1 (triggers > 3.9 ATA ppN2)
  oxToxLoad: number;        // 0..1 (triggers > 1.6 ATA ppO2)
  hpns: number;             // 0..1 (triggers > 500ft + He + fast descent)
  decoCeilingFt: number;
  decoRemainingSec: number;
  dcsDamage: number;        // 0..1 (accumulates if depthFt < decoCeilingFt)
  alive: boolean;
  causeOfDeath?: string;
}

export type CameraMode = 'Explore' | 'TightTunnel' | 'VoidDread' | 'WristZoom';

export type TorchMode = 'high' | 'low' | 'off' | 'backup';

export interface LevelConfig {
  id: string;
  name: string;
  year: number;
  location: string;
  fogColor: number;
  fogDensity: number;
  startDepthMeters: number;
  maxDepthMeters: number;
  wristDisplayStyle: 'analog1973' | 'lcd';
}

export interface BreathState {
  phase: number;            // 0..1 within current cycle
  cycleDurationSec: number;
  isInhaling: boolean;
  isExhaling: boolean;
  inhaleIntensity: number;  // 0..1 smooth envelope
  exhaleIntensity: number;  // 0..1 smooth envelope
  swell: number;            // 0..1 chest/BCD lung volume
}

export interface PhysiologyOverrides {
  panic?: number;
  co2Load?: number;
  narcosis?: number;
  oxToxLoad?: number;
  hpns?: number;
  decoCeilingFt?: number;
  decoRemainingSec?: number;
  dcsDamage?: number;
  heartRateBpm?: number;
  painPulse?: number;
  blackout?: number;
  alive?: boolean;
}

export type M3BeatName = 'sunbeam' | 'dropoff' | 'mirror' | 'cloudcut' | 'debrief';

export interface M3DebugApi {
  jump(beat: M3BeatName): void;
  triggerCloudCut(): void;
  triggerMirrorBonk(): void;
  getState(): {
    beat: string;
    sunIntensity: number;
    cloudCutTriggered: boolean;
    primaryLanternBroken: boolean;
    outcome: 'active' | 'survived' | 'dead';
    buddies: { name: string; mode: string; visible: boolean }[];
  };
}

export type M4BeatId =
  | 'murk'
  | 'snapped'
  | 'tow'
  | 'drift'
  | 'debriefB'
  | 'blackoutA';

export type TaoState =
  | 'descending'
  | 'trapped_neck_signal'
  | 'towed'
  | 'drifting_limp'
  | 'gone';

export type ZacatonBeat = 'feeder' | 'ropes' | 'hpns' | 'freeflow' | 'deco';

export interface DiveInertiaProfile {
  linearDragMult: number;
  thrustMult: number;
  rotationalRateMult: number;
  inputLagRate: number;
}

export interface WristLcdTelemetry {
  gasMixLabel: string;
  gasSlot: number;
  promptText: string;
  promptSeverity: 'info' | 'warn' | 'danger' | 'clear';
  isFreeFlowing: boolean;
  valveOpen: boolean;
  decoClear: boolean;
  maxDepthScaleFt: number;
}

export interface BtlM5DebugApi {
  jump(beat: ZacatonBeat): void;
  setGas(slot: 1 | 2 | 3): void;
  setValveOpen(open: boolean): void;
  triggerDebrief(survived?: boolean): void;
  getBeat(): ZacatonBeat;
}

export interface BtlDebugState {
  position: { x: number; y: number; z: number };
  cameraMode: CameraMode;
  psi: number;
  fps: number;
  depthFt: number;
  voidDread: number;
  panic: number;
  heartRateBpm: number;
  torchMode: TorchMode;
  drawCalls?: number;
  co2Load: number;
  narcosis: number;
  oxToxLoad: number;
  hpns: number;
  decoCeilingFt: number;
  decoRemainingSec: number;
  dcsDamage: number;
  siltCount: number;
  alive: boolean;
  // Unified level telemetry (M3 / M4 / M5)
  level?: number;
  levelId?: string;
  gasMix?: string;
  // Milestone 4 — Level 2 (Jiudan North)
  m4Beat?: string;
  ropeSnapped?: boolean;
  taoState?: TaoState;
  holdingRope?: boolean;
  wallSearching?: boolean;
  towingTao?: boolean;
  endingBranch?: 'none' | 'A' | 'B';
  debriefVisible?: boolean;
  // Milestone 5 — Level 3 (Cenote Zacatón)
  beat?: ZacatonBeat;
  freeFlowActive?: boolean;
  valveOpen?: boolean;
}

export interface BtlDebugApi {
  setPsi(psi: number): void;
  setPhysiology(overrides: PhysiologyOverrides, durationSec?: number): void;
  spawnSiltAtDiver(count?: number): void;
  teleportToSiltFloor(): void;
  setTorchMode(mode: TorchMode): void;
  clearOverrides(): void;
  setCameraAngles?(yaw: number, pitch: number): void;
  setWristZoom?(active: boolean): void;
  setPaused?(paused: boolean): void;
  isRedStrobeOn?(): boolean;
  isWristDecoLedOn?(): boolean;
  getBubbleCount?(): number;
  m3?: M3DebugApi;
  m4Beat?(beat: M4BeatId): void;
  m5?: BtlM5DebugApi;
}
