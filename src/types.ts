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
}
