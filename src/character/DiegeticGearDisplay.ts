import * as THREE from 'three';
import type { DiverRig } from './DiverRig';
import type { BreathState, WristLcdTelemetry } from '../types';
import type { PhysiologySim } from '../core/PhysiologySim';

const LED_SEGMENTS = 10;
const BUBBLE_COUNT = 256;
const WRIST_REDRAW_INTERVAL = 0.1; // ~10 Hz (never redraw every frame)
const METERS_TO_FEET = 3.28084;
const FOG_DENSITY = 0.042;

const BUBBLE_VERT = /* glsl */ `
  attribute float aBubblePhase;
  attribute float aBubbleSize;
  attribute float aBubbleLife;

  uniform float uTime;

  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  varying float vLife;
  varying float vSize;

  void main() {
    vLife = aBubbleLife;
    vSize = aBubbleSize;

    // Subtle realistic oblate spheroid deformation: small bubbles stay nearly spherical,
    // larger bubbles show gentle oblate wobble (never flat pancakes/donuts).
    float sizeNorm = clamp((aBubbleSize - 0.016) / 0.046, 0.0, 1.0);
    float oblate = mix(0.05, 0.22, sizeNorm);

    // Gentle organic squash/stretch & liquid-surface shimmer
    float wSquash = sin(uTime * 5.6 + aBubblePhase);
    float wSideX = cos(uTime * 4.4 + aBubblePhase * 1.63);
    float wSideZ = sin(uTime * 4.1 + aBubblePhase * 2.17);
    float wRipple = sin(uTime * 8.2 + aBubblePhase * 2.71 + position.x * 2.8 - position.z * 2.5);

    float scaleY = (1.0 - oblate * 0.34) * (1.0 + wSquash * (0.035 + oblate * 0.09));
    float scaleXZ = (1.0 + oblate * 0.22) * (1.0 - wSquash * (0.02 + oblate * 0.05));

    vec3 p = position;
    p.y *= scaleY;
    p.x *= scaleXZ;
    p.z *= scaleXZ;

    // Gentle hydro-pressure underside rounding on larger rising bubbles
    float under = clamp(-position.y, 0.0, 1.0);
    p.y += under * under * oblate * 0.14;

    float wobbleAmp = 0.02 + oblate * 0.06;
    p.x += wSideX * wobbleAmp * (0.4 + 0.6 * position.y) + wRipple * 0.018 * oblate;
    p.z += wSideZ * wobbleAmp * (0.4 + 0.6 * position.y) - wRipple * 0.018 * oblate;

    // Analytical deformed normal for clean spherical specular & fresnel response
    vec3 n = vec3(normal.x / scaleXZ, normal.y / scaleY, normal.z / scaleXZ);
    n.y -= under * oblate * 0.14;
    n.x += wRipple * 0.05 * oblate;
    n.z -= wRipple * 0.05 * oblate;
    n = normalize(n);

    // instanceMatrix holds pure translation + uniform scale (no rotation)
    vec4 instWorld = modelMatrix * instanceMatrix * vec4(p, 1.0);
    vWorldPos = instWorld.xyz;
    vWorldNormal = normalize(mat3(modelMatrix) * n);

    gl_Position = projectionMatrix * viewMatrix * instWorld;
  }
`;

const BUBBLE_FRAG = /* glsl */ `
  uniform vec3 uTorchPos;
  uniform vec3 uTorchDir;
  uniform vec3 uTorchColor;
  uniform float uTorchIntensity;
  uniform vec3 uRimLightPos;
  uniform float uFogDensity;

  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  varying float vLife;
  varying float vSize;

  void main() {
    float fadeIn = smoothstep(0.0, 0.07, vLife);
    float fadeOutRaw = 1.0 - smoothstep(0.56, 1.0, vLife);
    float fadeOut = fadeOutRaw * fadeOutRaw;
    float lifeAlpha = fadeIn * fadeOut;
    if (lifeAlpha <= 0.002) discard;

    vec3 N = normalize(vWorldNormal);
    vec3 toCam = cameraPosition - vWorldPos;
    float camDist = length(toCam);
    vec3 V = toCam / max(camDist, 0.0001);

    // FogExp2 matching AbyssSceneRig (clamps cleanly to #000000 at abyss distance)
    float fogArg = uFogDensity * camDist;
    float fogFactor = exp(-(fogArg * fogArg));
    float nearFade = smoothstep(0.14, 0.36, camDist);
    float vis = lifeAlpha * fogFactor * nearFade;
    if (vis <= 0.002) discard;

    // Smooth spherical grazing angle + soft 1px anti-aliased edge feather (no harsh white wire ring!)
    float ndotv = clamp(dot(N, V), 0.0, 1.0);
    float edgeFeather = smoothstep(0.0, 0.13, ndotv);
    float fresnelSoft = pow(1.0 - ndotv, 2.20);
    float fresnelRim = pow(1.0 - ndotv, 4.10) * edgeFeather;

    // Torch illumination: direct beam cone + generous underwater local scatter around diver
    vec3 fromTorch = vWorldPos - uTorchPos;
    float torchDist = length(fromTorch);
    vec3 dirFromTorch = fromTorch / max(torchDist, 0.0001);
    vec3 L_torch = -dirFromTorch;
    float cosAng = dot(dirFromTorch, normalize(uTorchDir));
    float inCone = smoothstep(0.35, 0.86, cosAng);
    float localScatter = smoothstep(7.5, 0.35, torchDist) * 0.78;
    float torchAtten = 1.0 / (1.0 + 0.055 * torchDist * torchDist);
    float torchFactor = clamp((inCone * 1.10 + localScatter) * torchAtten, 0.0, 1.35) * uTorchIntensity;

    // Personal rim light fallback so calm bubbles softly glint even outside the direct torch cone
    vec3 toRim = uRimLightPos - vWorldPos;
    float rimDist = length(toRim);
    vec3 L_rim = toRim / max(rimDist, 0.0001);
    float rimAtten = 1.0 / (1.0 + 0.14 * rimDist * rimDist);

    // Offset key light direction biased toward torch + slightly upward for unmistakable glass-sphere glint
    vec3 L_key = normalize(
      mix(
        L_rim + vec3(0.16, 0.42, 0.08),
        L_torch + vec3(0.22, 0.46, -0.06),
        clamp(torchFactor * 0.76, 0.25, 0.88)
      )
    );

    // 1) Faint translucent glassy interior volume (reads as 3D transparent orb, never an empty flat ring)
    float sphereCenter = pow(ndotv, 1.10);
    float internalLight = clamp(dot(N, L_key) * 0.5 + 0.5, 0.0, 1.0);
    float bodyGrad = mix(0.32, 1.0, internalLight) * (0.48 + 0.52 * sphereCenter);

    // 2) Directional soft grazing Fresnel rim (brighter on light-facing arc, softer cool-aqua on shadow side)
    float rimDirMod = 0.48 + 0.52 * clamp(dot(N, L_key) * 0.62 + 0.38, 0.0, 1.0);
    float rimTopMod = 0.74 + 0.26 * clamp(N.y * 0.5 + 0.5, 0.0, 1.0);

    // 3) Small crisp bright specular pinpoint offset toward the light + delicate soft sheen
    vec3 H_key = normalize(L_key + V);
    float specPinpoint = pow(max(dot(N, H_key), 0.0), 120.0);
    float specSheen = pow(max(dot(N, H_key), 0.0), 26.0) * 0.18;

    // 4) Subtle opposite-rim internal meniscus caustic crescent
    vec3 H_caustic = normalize(-L_key + V * 0.82);
    float caustic = pow(max(dot(N, H_caustic), 0.0), 14.0) * fresnelSoft * 0.34;

    // Subtle personal rim light secondary glint
    vec3 H_rim = normalize(L_rim + V);
    float specRim = pow(max(dot(N, H_rim), 0.0), 64.0) * rimAtten * 0.48;

    // Cool underwater glass palette softly warmed by dive torch
    vec3 coolGlass = vec3(0.60, 0.86, 0.96);
    vec3 interiorTint = mix(vec3(0.34, 0.62, 0.76), uTorchColor * 0.78, clamp(torchFactor * 0.36, 0.0, 0.44));
    vec3 rimTint = mix(coolGlass, uTorchColor, clamp(torchFactor * 0.46, 0.0, 0.56));
    vec3 specTint = mix(vec3(0.94, 0.99, 1.0), uTorchColor, 0.52);

    float lightGain = 0.68 + 0.64 * torchFactor + 0.34 * rimAtten;

    vec3 interiorRgb = interiorTint * (0.14 * bodyGrad * lightGain);
    vec3 rimRgb = rimTint * (fresnelSoft * 0.40 + fresnelRim * 0.56) * rimDirMod * rimTopMod * lightGain;
    vec3 specRgb =
      specTint * (specPinpoint * 2.45 + specSheen * 0.55) * (0.58 + 0.78 * torchFactor) +
      rimTint * (caustic * lightGain + specRim);

    // Premultiplied transparent glass output (CustomBlending: One, OneMinusSrcAlpha)
    float glassAlpha = clamp(
      (0.10 * bodyGrad + (fresnelSoft * 0.34 + fresnelRim * 0.42) * rimDirMod + specPinpoint * 0.55) *
        lightGain *
        vis,
      0.0,
      0.76
    );
    vec3 outRgb = (interiorRgb + rimRgb + specRgb) * vis;
    gl_FragColor = vec4(outRgb, glassAlpha);
  }
`;

export class DiegeticGearDisplay {
  // 1. Back-tank PSI LED bar (1 InstancedMesh = 1 draw call)
  private readonly ledMesh: THREE.InstancedMesh;
  public readonly activeLedColor = new THREE.Color(0x189674);
  public activeLedPulse = 1.0;
  public isRedStrobeOn = false;
  public isWristDecoLedOn = false;

  private readonly colorCyan = new THREE.Color(0x189674);
  private readonly colorAmber = new THREE.Color(0xc87e16);
  private readonly colorRed = new THREE.Color(0xff221a);
  private readonly colorRedAlarmBg = new THREE.Color(1.55, 0.055, 0.030);
  private readonly colorOff = new THREE.Color(0x090e0d);
  private readonly tempLedColor = new THREE.Color();

  // 2. Wrist Console (512x512 CanvasTexture redrawn at ~10 Hz: 1973 analog OR technical backlit LCD)
  private readonly wristCanvas: HTMLCanvasElement;
  private readonly wristCtx: CanvasRenderingContext2D;
  public readonly wristTexture: THREE.CanvasTexture;
  private wristRedrawAccum = WRIST_REDRAW_INTERVAL;
  private maxDepthFtRecorded = 0;
  private displayStyle: 'analog1973' | 'lcd' = 'analog1973';
  private activeGasLabel = 'AIR';
  private lcdTelemetry: WristLcdTelemetry | null = null;
  private bubbleCeilingY: number | null = null;

  // 3. Exhaust Bubble Stream (InstancedMesh, 256 cap, 1 draw call, back-to-front sorted)
  public readonly bubbleMesh: THREE.InstancedMesh;
  private readonly bubbleUniforms: {
    uTime: { value: number };
    uTorchPos: { value: THREE.Vector3 };
    uTorchDir: { value: THREE.Vector3 };
    uTorchColor: { value: THREE.Color };
    uTorchIntensity: { value: number };
    uRimLightPos: { value: THREE.Vector3 };
    uFogDensity: { value: number };
  };

  // Simulation pools (zero per-frame heap allocations)
  private readonly bubbleActive = new Uint8Array(BUBBLE_COUNT);
  private readonly bubbleAge = new Float32Array(BUBBLE_COUNT);
  private readonly bubbleLife = new Float32Array(BUBBLE_COUNT);
  private readonly bubblePos = new Float32Array(BUBBLE_COUNT * 3);
  private readonly bubbleVel = new Float32Array(BUBBLE_COUNT * 3);
  private readonly bubbleBaseRadius = new Float32Array(BUBBLE_COUNT);
  private readonly bubbleSpawnAta = new Float32Array(BUBBLE_COUNT);
  private readonly bubblePhase = new Float32Array(BUBBLE_COUNT);
  private readonly bubbleWobbleAmp = new Float32Array(BUBBLE_COUNT);
  private readonly bubbleWobbleFreq = new Float32Array(BUBBLE_COUNT);
  private readonly bubbleCurrentRadius = new Float32Array(BUBBLE_COUNT);

  // Per-instance GPU attributes (phase / size / life) written in back-to-front sorted order
  private readonly instPhaseAttr: THREE.InstancedBufferAttribute;
  private readonly instSizeAttr: THREE.InstancedBufferAttribute;
  private readonly instLifeAttr: THREE.InstancedBufferAttribute;
  private readonly instPhaseArr = new Float32Array(BUBBLE_COUNT);
  private readonly instSizeArr = new Float32Array(BUBBLE_COUNT);
  private readonly instLifeArr = new Float32Array(BUBBLE_COUNT);

  // Pre-allocated back-to-front sort buffers (zero GC)
  private readonly sortIndices = new Int16Array(BUBBLE_COUNT);
  private readonly sortDistSq = new Float32Array(BUBBLE_COUNT);

  // Burst emission state synced strictly to respiratory exhale cycle
  private bubbleCursor = 0;
  private wasExhaling = false;
  private burstCooldown = 0;

  // Reusable scratch objects (zero per-frame allocations)
  private readonly emitterPos = new THREE.Vector3();
  private readonly emitterQuat = new THREE.Quaternion();
  private readonly headRight = new THREE.Vector3(1, 0, 0);
  private readonly headUp = new THREE.Vector3(0, 1, 0);
  private readonly headBack = new THREE.Vector3(0, 0, 1);
  private readonly torchQuat = new THREE.Quaternion();
  private readonly camPosScratch = new THREE.Vector3();
  private readonly dummyMatrix = new THREE.Matrix4();
  private readonly dummyPos = new THREE.Vector3();
  private readonly dummyQuat = new THREE.Quaternion();
  private readonly dummyScale = new THREE.Vector3();

  private elapsed = 0;

  constructor(rig: DiverRig, scene: THREE.Scene) {
    // --- Build Back-Tank PSI LED Bar (10 slim segments inside 1 InstancedMesh) ---
    const segGeo = new THREE.BoxGeometry(0.0094, 0.0040, 0.0074);
    const segMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      toneMapped: true,
    });
    this.ledMesh = new THREE.InstancedMesh(segGeo, segMat, LED_SEGMENTS);
    this.ledMesh.name = 'BackTankPsiLedBar';
    this.ledMesh.frustumCulled = false;

    const spacing = 0.0126;
    const startZ = ((LED_SEGMENTS - 1) * spacing) * 0.5;
    for (let i = 0; i < LED_SEGMENTS; i++) {
      // Bottom segment (i=0) is toward rear (+Z), top segment (i=9) toward head (-Z)
      this.dummyPos.set(0, 0, startZ - i * spacing);
      this.dummyScale.set(1, 1, 1);
      this.dummyMatrix.compose(this.dummyPos, this.dummyQuat, this.dummyScale);
      this.ledMesh.setMatrixAt(i, this.dummyMatrix);
      this.ledMesh.setColorAt(i, this.colorCyan);
    }
    this.ledMesh.instanceMatrix.needsUpdate = true;
    if (this.ledMesh.instanceColor) {
      this.ledMesh.instanceColor.needsUpdate = true;
    }
    rig.psiStripMount.add(this.ledMesh);

    // --- Build 512x512 1973 Analog Wrist Console CanvasTexture ---
    this.wristCanvas = document.createElement('canvas');
    this.wristCanvas.width = 512;
    this.wristCanvas.height = 512;
    this.wristCtx = this.wristCanvas.getContext('2d')!;

    this.wristTexture = new THREE.CanvasTexture(this.wristCanvas);
    this.wristTexture.colorSpace = THREE.SRGBColorSpace;
    this.wristTexture.anisotropy = 4;

    rig.wristDisplayMaterial.map = this.wristTexture;
    rig.wristDisplayMaterial.emissiveMap = this.wristTexture;
    rig.wristDisplayMaterial.needsUpdate = true;

    // Initial draw so frame 0 (?wrist=1) immediately has crisp analog dials (at -25m = 82 ft)
    this.drawAnalogWristConsole(82.0, 3000, 3000, 0.22, 64, 0, 0, 1680, false, 0, 0);

    // --- Build Transparent Fresnel Glass/Air Bubble InstancedMesh (256 cap, 1 draw call) ---
    const bubbleGeo = new THREE.SphereGeometry(1.0, 18, 14);
    this.instPhaseAttr = new THREE.InstancedBufferAttribute(this.instPhaseArr, 1);
    this.instSizeAttr = new THREE.InstancedBufferAttribute(this.instSizeArr, 1);
    this.instLifeAttr = new THREE.InstancedBufferAttribute(this.instLifeArr, 1);
    this.instPhaseAttr.setUsage(THREE.DynamicDrawUsage);
    this.instSizeAttr.setUsage(THREE.DynamicDrawUsage);
    this.instLifeAttr.setUsage(THREE.DynamicDrawUsage);

    bubbleGeo.setAttribute('aBubblePhase', this.instPhaseAttr);
    bubbleGeo.setAttribute('aBubbleSize', this.instSizeAttr);
    bubbleGeo.setAttribute('aBubbleLife', this.instLifeAttr);

    this.bubbleUniforms = {
      uTime: { value: 0 },
      uTorchPos: { value: new THREE.Vector3() },
      uTorchDir: { value: new THREE.Vector3(0, 0, -1) },
      uTorchColor: { value: new THREE.Color(0xfff0d0) },
      uTorchIntensity: { value: 1.0 },
      uRimLightPos: { value: new THREE.Vector3() },
      uFogDensity: { value: FOG_DENSITY },
    };

    const bubbleMat = new THREE.ShaderMaterial({
      vertexShader: BUBBLE_VERT,
      fragmentShader: BUBBLE_FRAG,
      uniforms: this.bubbleUniforms,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      side: THREE.FrontSide,
    });

    this.bubbleMesh = new THREE.InstancedMesh(bubbleGeo, bubbleMat, BUBBLE_COUNT);
    this.bubbleMesh.name = 'ExhaustBubbleStream';
    this.bubbleMesh.frustumCulled = false;
    this.bubbleMesh.renderOrder = 4;
    this.bubbleMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.bubbleMesh.count = 0;

    scene.add(this.bubbleMesh);
  }

  public setFogDensity(density: number): void {
    this.bubbleUniforms.uFogDensity.value = density;
  }

  public setDisplayStyle(style: 'analog1973' | 'lcd', gasLabel?: string): void {
    this.displayStyle = style;
    if (gasLabel !== undefined) {
      this.activeGasLabel = gasLabel;
    }
    this.wristRedrawAccum = WRIST_REDRAW_INTERVAL;
  }

  public setGasLabel(gasLabel: string): void {
    this.activeGasLabel = gasLabel;
  }

  public setLcdTelemetry(telemetry: WristLcdTelemetry | null): void {
    this.lcdTelemetry = telemetry;
  }

  public setBubbleCeilingY(ceilingY: number | null): void {
    this.bubbleCeilingY = ceilingY;
  }

  /**
   * Emits a roaring turbulent bubble torrent from a world-space point (Level 3 450 ft free-flow hose).
   * Reuses the existing single bubble InstancedMesh (0 extra draw calls).
   */
  public spawnFreeFlowBurst(
    worldPos: THREE.Vector3,
    jetDir: THREE.Vector3,
    count = 14,
    speed = 1.65
  ): void {
    const spawnDepthFt = Math.max(0, -worldPos.y * METERS_TO_FEET);
    const spawnAta = 1.0 + spawnDepthFt / 33.0;

    for (let b = 0; b < count; b++) {
      const i = this.bubbleCursor;
      this.bubbleCursor = (this.bubbleCursor + 1) % BUBBLE_COUNT;
      const i3 = i * 3;

      const u = Math.random();
      const radius =
        u < 0.35
          ? 0.020 + Math.random() * 0.014
          : u < 0.78
            ? 0.034 + Math.random() * 0.022
            : 0.052 + Math.random() * 0.024;

      this.bubbleActive[i] = 1;
      this.bubbleAge[i] = 0;
      this.bubbleLife[i] = 2.4 + Math.random() * 1.8;
      this.bubbleBaseRadius[i] = radius;
      this.bubbleSpawnAta[i] = spawnAta;
      this.bubblePhase[i] = Math.random() * Math.PI * 2;
      this.bubbleWobbleAmp[i] = 0.14 + Math.random() * 0.14;
      this.bubbleWobbleFreq[i] = 3.2 + Math.random() * 2.2;

      const spread = 0.055;
      this.bubblePos[i3] = worldPos.x + (Math.random() - 0.5) * spread;
      this.bubblePos[i3 + 1] = worldPos.y + (Math.random() - 0.5) * spread;
      this.bubblePos[i3 + 2] = worldPos.z + (Math.random() - 0.5) * spread;

      const jetSpeed = speed * (0.65 + Math.random() * 0.75);
      this.bubbleVel[i3] = jetDir.x * jetSpeed + (Math.random() - 0.5) * 0.75;
      this.bubbleVel[i3 + 1] =
        Math.max(0.45, jetDir.y * jetSpeed * 0.5 + 0.65) + Math.random() * 0.55;
      this.bubbleVel[i3 + 2] = jetDir.z * jetSpeed + (Math.random() - 0.5) * 0.75;
    }
  }

  public update(
    dt: number,
    rig: DiverRig,
    psi: number,
    maxPsi: number,
    physiologySim: PhysiologySim,
    headingRad: number,
    isPanicKicking = false,
    camera?: THREE.Camera
  ): void {
    this.elapsed += dt;
    const phys = physiologySim.state;
    const depthFt = phys.depthFt;
    if (depthFt > this.maxDepthFtRecorded) {
      this.maxDepthFtRecorded = depthFt;
    }

    // 1. Update Back-Tank PSI LED Bar
    this.updatePsiLedBar(psi, maxPsi, physiologySim.inhalationResistance);

    // 2. Update Physical Wrist Deco-Violation Warning LED (zero extra scene lights)
    this.updateWristDecoLed(rig, physiologySim.isDecoViolation);

    // 3. Redraw Wrist Console at ~10 Hz (analog1973 for L1/Sandbox, backlit LCD for L2/L3)
    this.wristRedrawAccum += dt;
    if (this.wristRedrawAccum >= WRIST_REDRAW_INTERVAL) {
      this.wristRedrawAccum = 0;
      if (this.displayStyle === 'lcd') {
        if (this.lcdTelemetry !== null) {
          this.drawZacatonLcdConsole(
            depthFt,
            psi,
            maxPsi,
            phys.heartRateBpm,
            phys.decoCeilingFt,
            phys.decoRemainingSec,
            physiologySim.ndlSec,
            physiologySim.isDecoViolation,
            phys.co2Load,
            phys.hpns,
            this.lcdTelemetry
          );
        } else {
          this.drawJiudanLcdComputer(
            depthFt,
            psi,
            maxPsi,
            phys.heartRateBpm,
            phys.decoCeilingFt,
            phys.decoRemainingSec,
            physiologySim.ndlSec,
            physiologySim.isDecoViolation,
            phys.co2Load
          );
        }
      } else {
        this.drawAnalogWristConsole(
          depthFt,
          psi,
          maxPsi,
          headingRad,
          phys.heartRateBpm,
          phys.decoCeilingFt,
          phys.decoRemainingSec,
          physiologySim.ndlSec,
          physiologySim.isDecoViolation,
          phys.narcosis,
          phys.co2Load
        );
      }
    }

    // 4. Update & Spawn Exhale-Synced Glass/Air Bubbles (scaled by heartRateBpm & panic)
    const bpmNorm = THREE.MathUtils.clamp((phys.heartRateBpm - 60) / 115, 0, 1);
    const bubbleStress = Math.max(phys.panic, bpmNorm * 0.9);
    this.updateBubbles(dt, rig, bubbleStress, physiologySim.breath, isPanicKicking, camera);
  }

  private updatePsiLedBar(psi: number, maxPsi: number, inhalationResistance: number): void {
    const ratio = Math.max(0, Math.min(1, psi / maxPsi));
    const litCount = psi <= 0 ? 0 : Math.max(1, Math.ceil(ratio * LED_SEGMENTS));

    let pulse = 1.0;
    let isCriticalStrobe = false;
    this.isRedStrobeOn = false;

    if (ratio >= 0.5 && psi >= 500) {
      this.activeLedColor.copy(this.colorCyan);
    } else if (ratio >= 0.25 && psi >= 500) {
      this.activeLedColor.copy(this.colorAmber);
      pulse = 1.15;
    } else {
      this.activeLedColor.copy(this.colorRed);
      // Below 25% slow pulsing red; below 500 PSI (inhalation resistance) accelerates to rapid HDR red strobe
      if (psi < 500 || inhalationResistance > 0) {
        isCriticalStrobe = true;
        const strobeHz = THREE.MathUtils.lerp(4.2, 9.2, Math.max(0, Math.min(1, inhalationResistance)));
        const wave = Math.sin(this.elapsed * strobeHz * Math.PI * 2);
        const on = wave > -0.20;
        this.isRedStrobeOn = on;
        pulse = on ? 6.2 : 0.28;
      } else {
        const wave = 0.5 + 0.5 * Math.sin(this.elapsed * 2.2 * Math.PI * 2);
        this.isRedStrobeOn = wave > 0.65;
        pulse = 0.45 + 2.15 * wave;
      }
    }
    this.activeLedPulse = isCriticalStrobe ? (this.isRedStrobeOn ? 1.35 : 0.45) : pulse;

    for (let i = 0; i < LED_SEGMENTS; i++) {
      if (i < litCount) {
        if (isCriticalStrobe && this.isRedStrobeOn) {
          // Bright HDR emissive red core so low-PSI reserve segments stay vividly legible even under CO2 tunnel vignette
          this.tempLedColor.setRGB(13.5, 0.56, 0.22);
        } else {
          this.tempLedColor.copy(this.activeLedColor).multiplyScalar(pulse);
        }
      } else if (isCriticalStrobe && this.isRedStrobeOn) {
        // Subtle crimson warning flash along depleted strip slots so the entire bar reads as an active red strobe alarm
        // while keeping the actual remaining reserve segments unmistakably brighter
        this.tempLedColor.copy(this.colorRedAlarmBg);
      } else {
        this.tempLedColor.copy(this.colorOff);
      }
      this.ledMesh.setColorAt(i, this.tempLedColor);
    }
    if (this.ledMesh.instanceColor) {
      this.ledMesh.instanceColor.needsUpdate = true;
    }
  }

  private updateWristDecoLed(rig: DiverRig, isDecoViolation: boolean): void {
    if (isDecoViolation) {
      const on = Math.sin(this.elapsed * 4.5 * Math.PI * 2) > -0.35;
      this.isWristDecoLedOn = on;
      const flash = on ? 1.0 : 0.25;
      rig.wristDecoLedMaterial.color.setRGB(2.4 * flash, 0.05 * flash, 0.03 * flash);
    } else {
      this.isWristDecoLedOn = false;
      rig.wristDecoLedMaterial.color.setHex(0x220808);
    }
  }

  private updateBubbles(
    dt: number,
    rig: DiverRig,
    panic: number,
    breath: BreathState,
    isPanicKicking: boolean,
    camera?: THREE.Camera
  ): void {
    // Sync bubble shader uniforms with torch & rim light (zero allocations)
    this.bubbleUniforms.uTime.value = this.elapsed;
    rig.torchMount.getWorldPosition(this.bubbleUniforms.uTorchPos.value);
    rig.torchMount.getWorldQuaternion(this.torchQuat);
    this.bubbleUniforms.uTorchDir.value.set(0, 0, -1).applyQuaternion(this.torchQuat).normalize();
    this.bubbleUniforms.uTorchIntensity.value = rig.getTorchSpillStrength();
    rig.rimLightMount.getWorldPosition(this.bubbleUniforms.uRimLightPos.value);

    // Get mouthpiece emitter world position & orientation for left/right exhaust whiskers
    rig.mouthpieceEmitter.getWorldPosition(this.emitterPos);
    rig.mouthpieceEmitter.getWorldQuaternion(this.emitterQuat);
    this.headRight.set(1, 0, 0).applyQuaternion(this.emitterQuat).normalize();
    this.headUp.set(0, 1, 0).applyQuaternion(this.emitterQuat).normalize();
    this.headBack.set(0, 0, 1).applyQuaternion(this.emitterQuat).normalize();

    // Exhale-synchronized cluster burst emission (strictly synced to the respiratory cycle driving audio & chest swell)
    const effectivePanic = isPanicKicking ? Math.max(panic, 0.85) : panic;
    const exhalingNow = breath.isExhaling && breath.exhaleIntensity > 0.05;

    if (exhalingNow) {
      if (!this.wasExhaling) {
        // Trigger first glassy cluster immediately as each exhale begins
        this.burstCooldown = 0;
      }
      this.burstCooldown -= dt;
      if (this.burstCooldown <= 0) {
        this.spawnExhaleCluster(effectivePanic, breath.exhaleIntensity);
        // Calm = steady small rhythmic puffs (~0.24s apart across the 2.2s exhale);
        // Panic = rapid heavy bursts (~0.10s apart during frantic panic exhales)
        const baseInterval = THREE.MathUtils.lerp(0.24, 0.10, effectivePanic);
        this.burstCooldown = baseInterval * (0.82 + Math.random() * 0.36);
      }
    } else {
      this.burstCooldown = 0;
    }
    this.wasExhaling = exhalingNow;

    // Camera position for back-to-front transparent instance sorting
    if (camera) {
      camera.getWorldPosition(this.camPosScratch);
    } else {
      this.camPosScratch.copy(this.emitterPos).addScaledVector(this.headBack, 2.8);
    }
    const camX = this.camPosScratch.x;
    const camY = this.camPosScratch.y;
    const camZ = this.camPosScratch.z;

    // Step physics, compute Boyle's Law expansion, and collect active slots for back-to-front sorting
    const dragFactor = Math.exp(-2.8 * dt);
    let activeCount = 0;

    for (let i = 0; i < BUBBLE_COUNT; i++) {
      if (this.bubbleActive[i] === 0) continue;

      const age = this.bubbleAge[i]! + dt;
      const life = this.bubbleLife[i]!;
      if (age >= life) {
        this.bubbleActive[i] = 0;
        continue;
      }
      this.bubbleAge[i] = age;

      const i3 = i * 3;
      const phase = this.bubblePhase[i]!;
      const wobAmp = this.bubbleWobbleAmp[i]!;
      const wobFreq = this.bubbleWobbleFreq[i]!;

      // Horizontal exhaust ejection velocity decays in water drag; buoyancy rises steadily along +Y
      const vx = this.bubbleVel[i3]! * dragFactor;
      const vy = this.bubbleVel[i3 + 1]!;
      const vz = this.bubbleVel[i3 + 2]! * dragFactor;
      this.bubbleVel[i3] = vx;
      this.bubbleVel[i3 + 2] = vz;

      const driftX = Math.sin(age * wobFreq + phase) * wobAmp;
      const driftZ = Math.cos(age * (wobFreq * 0.87) + phase * 1.41) * wobAmp;

      let px = this.bubblePos[i3]! + (vx + driftX) * dt;
      let py = this.bubblePos[i3 + 1]! + vy * dt;
      let pz = this.bubblePos[i3 + 2]! + (vz + driftZ) * dt;

      // Ceiling-trapped bubbles (e.g., Level 3 250 ft volcanic overhang or feeder tunnel roof):
      // clamp vertically against rock and spread horizontally across the stone ceiling
      if (this.bubbleCeilingY !== null && py >= this.bubbleCeilingY) {
        py = this.bubbleCeilingY;
        const spreadAngle = phase * 3.17;
        const spreadSpeed = 0.42;
        px += Math.cos(spreadAngle) * spreadSpeed * dt;
        pz += Math.sin(spreadAngle) * spreadSpeed * dt;
        this.bubbleVel[i3 + 1] = 0.0;
      }

      // Stop bubbles at the water surface (y = 0)
      if (py >= -0.05) {
        this.bubbleActive[i] = 0;
        continue;
      }

      this.bubblePos[i3] = px;
      this.bubblePos[i3 + 1] = py;
      this.bubblePos[i3 + 2] = pz;

      // Exact Boyle's Law expansion: radius scales with (ambientAta_spawn / ambientAta_curr)^(1/3)
      const currDepthFt = Math.max(0, -py * METERS_TO_FEET);
      const currAta = 1.0 + currDepthFt / 33.0;
      const boyleScale = Math.cbrt(this.bubbleSpawnAta[i]! / currAta);

      // Gentle emerge pop-in over the first 0.08s from the regulator exhaust tee
      const emerge = Math.min(1.0, 0.35 + (age / 0.08) * 0.65);
      this.bubbleCurrentRadius[i] = this.bubbleBaseRadius[i]! * boyleScale * emerge;

      // Record active slot and squared distance to camera for back-to-front sorting
      const dx = px - camX;
      const dy = py - camY;
      const dz = pz - camZ;
      this.sortIndices[activeCount] = i;
      this.sortDistSq[activeCount] = dx * dx + dy * dy + dz * dz;
      activeCount++;
    }

    // Back-to-front insertion sort (descending distance to camera; O(n) for nearly sorted pools, 0 allocs)
    for (let k = 1; k < activeCount; k++) {
      const idxKey = this.sortIndices[k]!;
      const distKey = this.sortDistSq[k]!;
      let j = k - 1;
      while (j >= 0 && this.sortDistSq[j]! < distKey) {
        this.sortIndices[j + 1] = this.sortIndices[j]!;
        this.sortDistSq[j + 1] = this.sortDistSq[j]!;
        j--;
      }
      this.sortIndices[j + 1] = idxKey;
      this.sortDistSq[j + 1] = distKey;
    }

    // Upload sorted active instances to GPU (matrices + per-instance phase/size/life attributes)
    for (let k = 0; k < activeCount; k++) {
      const slot = this.sortIndices[k]!;
      const s3 = slot * 3;
      const r = this.bubbleCurrentRadius[slot]!;

      this.dummyPos.set(
        this.bubblePos[s3]!,
        this.bubblePos[s3 + 1]!,
        this.bubblePos[s3 + 2]!
      );
      this.dummyScale.set(r, r, r);
      this.dummyMatrix.compose(this.dummyPos, this.dummyQuat, this.dummyScale);
      this.bubbleMesh.setMatrixAt(k, this.dummyMatrix);

      this.instPhaseArr[k] = this.bubblePhase[slot]!;
      this.instSizeArr[k] = r;
      this.instLifeArr[k] = this.bubbleAge[slot]! / this.bubbleLife[slot]!;
    }

    this.bubbleMesh.count = activeCount;
    if (activeCount > 0) {
      this.bubbleMesh.instanceMatrix.needsUpdate = true;
      this.instPhaseAttr.needsUpdate = true;
      this.instSizeAttr.needsUpdate = true;
      this.instLifeAttr.needsUpdate = true;
    }
  }

  private spawnExhaleCluster(panic: number, exhaleIntensity: number): void {
    // Calm = clearly readable small exhale clusters (6-10 bubbles per puff);
    // Panic = dense rapid bursts (14-22 bubbles per puff)
    const intensityScale = 0.65 + 0.35 * exhaleIntensity;
    const baseCount = THREE.MathUtils.lerp(8.5, 20.0, panic) * intensityScale;
    const count = Math.max(4, Math.round(baseCount + (Math.random() - 0.5) * 3));

    const spawnDepthFt = Math.max(0, -this.emitterPos.y * METERS_TO_FEET);
    const spawnAta = 1.0 + spawnDepthFt / 33.0;

    for (let b = 0; b < count; b++) {
      const i = this.bubbleCursor;
      this.bubbleCursor = (this.bubbleCursor + 1) % BUBBLE_COUNT;
      const i3 = i * 3;

      // Alternate left/right regulator exhaust tee whiskers
      const side = (b & 1) === 0 ? -1 : 1;

      // Varied physical bubble radii readable at normal third-person distance:
      // fine satellites (1.7-2.8cm), crisp medium spheres (2.8-4.4cm), hero oblate bubbles (4.4-5.9cm)
      const u = Math.random();
      let radius: number;
      if (u < 0.42) {
        radius = 0.017 + Math.random() * 0.011;
      } else if (u < 0.82) {
        radius = 0.028 + Math.random() * 0.016;
      } else {
        radius = 0.044 + Math.random() * (0.014 + panic * 0.008);
      }

      // Emerge cleanly out of left/right exhaust whiskers so plumes merge organically above the hood/tanks
      const sideDist = side * (0.056 + Math.random() * 0.028);
      const jitterUp = 0.022 + Math.random() * 0.036;
      const jitterBack = (Math.random() - 0.30) * 0.045;

      this.bubbleActive[i] = 1;
      this.bubbleAge[i] = 0;
      this.bubbleLife[i] = 4.2 + Math.random() * 2.0;
      this.bubbleBaseRadius[i] = radius;
      this.bubbleSpawnAta[i] = spawnAta;
      this.bubblePhase[i] = Math.random() * Math.PI * 2;

      // Natural lateral drift wobble scaling gently with bubble diameter
      const sizeNorm = Math.max(0, Math.min(1, (radius - 0.017) / 0.044));
      this.bubbleWobbleAmp[i] = 0.09 + sizeNorm * 0.14 + Math.random() * 0.06;
      this.bubbleWobbleFreq[i] = 2.6 + (1.0 - sizeNorm) * 2.0 + Math.random() * 0.9;

      this.bubblePos[i3] =
        this.emitterPos.x +
        this.headRight.x * sideDist +
        this.headUp.x * jitterUp +
        this.headBack.x * jitterBack;
      this.bubblePos[i3 + 1] =
        this.emitterPos.y +
        this.headRight.y * sideDist +
        this.headUp.y * jitterUp +
        this.headBack.y * jitterBack;
      this.bubblePos[i3 + 2] =
        this.emitterPos.z +
        this.headRight.z * sideDist +
        this.headUp.z * jitterUp +
        this.headBack.z * jitterBack;

      // Natural outward exhaust ejection that blends organically into a cohesive rising bubble plume
      const puffOut = side * (0.16 + Math.random() * 0.24 + panic * 0.16);
      const puffBack = 0.06 + Math.random() * 0.16 + panic * 0.12;
      const puffRandX = (Math.random() - 0.5) * (0.28 + panic * 0.24);
      const puffRandZ = (Math.random() - 0.5) * (0.26 + panic * 0.24);

      this.bubbleVel[i3] =
        this.headRight.x * puffOut + this.headBack.x * puffBack + puffRandX;
      // Realistic buoyant rise speed (~0.40-0.88 m/s calm) so exhale clusters stay visible above diver
      this.bubbleVel[i3 + 1] =
        0.38 + sizeNorm * 0.42 + Math.random() * 0.14 + panic * 0.24;
      this.bubbleVel[i3 + 2] =
        this.headRight.z * puffOut + this.headBack.z * puffBack + puffRandZ;
    }
  }

  private drawAnalogWristConsole(
    depthFt: number,
    psi: number,
    maxPsi: number,
    headingRad: number,
    heartRateBpm: number,
    decoCeilingFt: number,
    decoRemainingSec: number,
    ndlSec: number,
    isDecoViolation: boolean,
    narcosis: number,
    co2Load: number
  ): void {
    const ctx = this.wristCtx;
    const w = 512;
    const h = 512;

    // 1. Worn 1973 rubber/bakelite console faceplate
    ctx.fillStyle = '#121514';
    ctx.fillRect(0, 0, w, h);

    // Subtle brushed housing bezel + corner screws
    ctx.strokeStyle = '#2b322e';
    ctx.lineWidth = 10;
    ctx.strokeRect(10, 10, w - 20, h - 20);

    const screws: [number, number][] = [
      [32, 32],
      [32, h - 32],
      [w - 32, h - 32],
    ];
    for (let i = 0; i < screws.length; i++) {
      const [sx, sy] = screws[i]!;
      ctx.beginPath();
      ctx.arc(sx, sy, 9, 0, Math.PI * 2);
      ctx.fillStyle = '#252a28';
      ctx.fill();
      ctx.strokeStyle = '#111413';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(sx - 5, sy - 3);
      ctx.lineTo(sx + 5, sy + 3);
      ctx.stroke();
    }

    // Engraved console legend
    ctx.fillStyle = '#62766b';
    ctx.font = 'bold 13px monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText('DEPTH / SPG / BIOMETRIC — MK-73', w * 0.47, 36);

    // Top-right recessed red Deco-Violation Warning LED lamp (flashes when shallower than decoCeilingFt)
    const ledX = 468;
    const ledY = 36;
    const ledFlash = isDecoViolation && Math.sin(this.elapsed * 4.5 * Math.PI * 2) > -0.35;
    ctx.beginPath();
    ctx.arc(ledX, ledY, 13, 0, Math.PI * 2);
    ctx.fillStyle = '#242927';
    ctx.fill();
    if (ledFlash) {
      const glow = ctx.createRadialGradient(ledX, ledY, 2, ledX, ledY, 24);
      glow.addColorStop(0, 'rgba(255, 65, 50, 0.95)');
      glow.addColorStop(0.5, 'rgba(235, 30, 22, 0.45)');
      glow.addColorStop(1, 'rgba(220, 20, 15, 0.0)');
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(ledX, ledY, 24, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.beginPath();
    ctx.arc(ledX, ledY, 9, 0, Math.PI * 2);
    ctx.fillStyle = ledFlash ? '#ff3a2e' : isDecoViolation ? '#7a1612' : '#2a1010';
    ctx.fill();
    ctx.strokeStyle = '#424d47';
    ctx.lineWidth = 2;
    ctx.stroke();

    // 2. Top-Left Dial: Analog Depth Gauge (0 - 400 FT)
    this.drawDepthDial(ctx, 142, 166, 102, depthFt, this.maxDepthFtRecorded);

    // 3. Top-Right Dial: SPG Pressure Gauge (0 - 3000 PSI)
    this.drawSpgDial(ctx, 370, 166, 102, psi, maxPsi);

    // 4. Bottom-Center Dial: Oil-Filled Compass with narcosis needle drift (+/-35 deg * sin(t*0.4) * narcosis)
    const narcosisDriftRad = (35 * Math.PI / 180) * Math.sin(this.elapsed * 0.4) * narcosis;
    this.drawCompassDial(ctx, 256, 384, 84, headingRad, narcosisDriftRad);

    // 5. Bottom-Left Recessed Panel: Heart Rate BPM & CO2 stress strip
    this.drawBpmPanel(ctx, 26, 308, 126, 152, heartRateBpm, co2Load);

    // 6. Bottom-Right Recessed Panel: Deco Ceiling / NDL
    this.drawDecoPanel(
      ctx,
      360,
      308,
      126,
      152,
      decoCeilingFt,
      decoRemainingSec,
      ndlSec,
      isDecoViolation,
      ledFlash
    );

    // Subtle glass scratches / aged wear across dials
    ctx.strokeStyle = 'rgba(200, 220, 210, 0.06)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(68, 120);
    ctx.lineTo(190, 210);
    ctx.moveTo(310, 145);
    ctx.lineTo(435, 195);
    ctx.moveTo(190, 345);
    ctx.lineTo(315, 420);
    ctx.stroke();

    this.wristTexture.needsUpdate = true;
  }

  private drawBpmPanel(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    heartRateBpm: number,
    co2Load: number
  ): void {
    ctx.fillStyle = '#0d1411';
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = '#334039';
    ctx.lineWidth = 3;
    ctx.strokeRect(x, y, w, h);

    const bpm = Math.round(heartRateBpm);
    const isCritical = bpm >= 145 || co2Load >= 0.65;
    const isElevated = bpm >= 110 || co2Load >= 0.35;
    const accent = isCritical ? '#ff5447' : isElevated ? '#f0a838' : '#b7ebc0';

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#7ea388';
    ctx.font = 'bold 13px monospace';
    ctx.fillText('HEART BPM', x + w * 0.5, y + 22);

    // Pulsing heartbeat indicator dot paced by actual heartRateBpm
    const beatHz = Math.max(1.0, heartRateBpm / 60.0);
    const beatPulse = Math.pow(0.5 + 0.5 * Math.sin(this.elapsed * beatHz * Math.PI * 2), 4.0);
    ctx.beginPath();
    ctx.arc(x + 22, y + 22, 4.5 + beatPulse * 2.0, 0, Math.PI * 2);
    ctx.fillStyle = isCritical ? '#ff3a2e' : isElevated ? '#f0a838' : '#40d680';
    ctx.fill();

    // Large legible BPM value
    ctx.fillStyle = accent;
    ctx.font = 'bold 40px monospace';
    ctx.fillText(String(bpm), x + w * 0.5, y + 66);

    // Rate intensity bar (60..175 BPM)
    const barX = x + 12;
    const barW = w - 24;
    const bpmNorm = THREE.MathUtils.clamp((heartRateBpm - 60) / 115, 0, 1);
    ctx.fillStyle = '#1b2620';
    ctx.fillRect(barX, y + 96, barW, 10);
    ctx.fillStyle = accent;
    ctx.fillRect(barX, y + 96, Math.max(4, Math.round(barW * bpmNorm)), 10);

    // Hypercapnia CO2 buildup gauge
    ctx.fillStyle = co2Load >= 0.55 ? '#ff6454' : '#789882';
    ctx.font = 'bold 12px monospace';
    ctx.fillText(`CO2 ${Math.round(co2Load * 100)}%`, x + w * 0.5, y + 123);

    ctx.fillStyle = '#1b2620';
    ctx.fillRect(barX, y + 134, barW, 8);
    ctx.fillStyle = co2Load >= 0.55 ? '#ff4638' : co2Load >= 0.25 ? '#e69b28' : '#4aa873';
    ctx.fillRect(barX, y + 134, Math.round(barW * THREE.MathUtils.clamp(co2Load, 0, 1)), 8);
  }

  private drawDecoPanel(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    decoCeilingFt: number,
    decoRemainingSec: number,
    ndlSec: number,
    isDecoViolation: boolean,
    ledFlash: boolean
  ): void {
    ctx.fillStyle = isDecoViolation && ledFlash ? '#2b0d0c' : '#0d1411';
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = isDecoViolation ? (ledFlash ? '#ff3a2e' : '#8a221c') : '#334039';
    ctx.lineWidth = isDecoViolation ? 4 : 3;
    ctx.strokeRect(x, y, w, h);

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    if (decoCeilingFt > 0.5) {
      ctx.fillStyle = isDecoViolation ? '#ff594a' : '#f0b044';
      ctx.font = 'bold 13px monospace';
      ctx.fillText(isDecoViolation ? 'DECO VIOL!' : 'DECO CEIL', x + w * 0.5, y + 22);

      ctx.fillStyle = isDecoViolation ? '#ff4234' : '#ffd27a';
      ctx.font = 'bold 34px monospace';
      ctx.fillText(`${Math.round(decoCeilingFt)}`, x + w * 0.5, y + 60);

      ctx.fillStyle = isDecoViolation ? '#ff8478' : '#b89b62';
      ctx.font = 'bold 13px monospace';
      ctx.fillText('FEET STOP', x + w * 0.5, y + 86);

      const mins = Math.floor(decoRemainingSec / 60);
      const secs = Math.floor(decoRemainingSec % 60);
      const timeStr = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
      ctx.fillStyle = isDecoViolation ? '#ff594a' : '#e6c57a';
      ctx.font = 'bold 20px monospace';
      ctx.fillText(timeStr, x + w * 0.5, y + 116);

      ctx.fillStyle = isDecoViolation ? '#ff3a2e' : '#859c8b';
      ctx.font = 'bold 12px monospace';
      ctx.fillText(isDecoViolation ? 'DESCEND NOW' : 'HOLD STOP', x + w * 0.5, y + 139);
    } else {
      ctx.fillStyle = '#7ea388';
      ctx.font = 'bold 13px monospace';
      ctx.fillText('NDL LIMIT', x + w * 0.5, y + 22);

      const ndlMin = Math.max(1, Math.min(99, Math.round(ndlSec / 60)));
      ctx.fillStyle = ndlMin <= 5 ? '#f0a838' : '#c4f2cc';
      ctx.font = 'bold 36px monospace';
      ctx.fillText(`${ndlMin}m`, x + w * 0.5, y + 66);

      ctx.fillStyle = '#7ea388';
      ctx.font = 'bold 13px monospace';
      ctx.fillText('CEIL 0 FT', x + w * 0.5, y + 106);

      ctx.fillStyle = '#53bd7e';
      ctx.font = 'bold 14px monospace';
      ctx.fillText('CLEAR', x + w * 0.5, y + 134);
    }
  }

  private drawDialBezel(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    r: number
  ): void {
    // Outer steel bezel ring
    ctx.beginPath();
    ctx.arc(cx, cy, r + 6, 0, Math.PI * 2);
    ctx.fillStyle = '#2a302d';
    ctx.fill();

    // Inner recessed dial face (aged tritium dark face)
    const grad = ctx.createRadialGradient(cx, cy, r * 0.1, cx, cy, r);
    grad.addColorStop(0, '#16211c');
    grad.addColorStop(1, '#0b100e');
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.strokeStyle = '#3f4a44';
    ctx.lineWidth = 3;
    ctx.stroke();
  }

  private drawDepthDial(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    r: number,
    depthFt: number,
    maxDepthFt: number
  ): void {
    this.drawDialBezel(ctx, cx, cy, r);

    const startAng = Math.PI * 0.75; // 135 deg
    const sweep = Math.PI * 1.5;     // 270 deg clockwise
    const maxScale = 400;

    // Deep danger arc (200 - 400 FT)
    ctx.beginPath();
    ctx.arc(cx, cy, r - 12, startAng + sweep * 0.5, startAng + sweep);
    ctx.strokeStyle = 'rgba(200, 62, 42, 0.55)';
    ctx.lineWidth = 6;
    ctx.stroke();

    // Tick marks & phosphor numerals every 50 FT
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let ft = 0; ft <= maxScale; ft += 10) {
      const frac = ft / maxScale;
      const ang = startAng + frac * sweep;
      const isMajor = ft % 50 === 0;
      const inner = isMajor ? r - 22 : r - 13;

      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(ang) * inner, cy + Math.sin(ang) * inner);
      ctx.lineTo(cx + Math.cos(ang) * (r - 5), cy + Math.sin(ang) * (r - 5));
      ctx.strokeStyle = isMajor ? '#c4e6c9' : '#65806c';
      ctx.lineWidth = isMajor ? 2.6 : 1.2;
      ctx.stroke();

      if (isMajor && ft % 100 === 0) {
        const tx = cx + Math.cos(ang) * (r - 36);
        const ty = cy + Math.sin(ang) * (r - 36);
        ctx.fillStyle = '#c9ebd0';
        ctx.font = 'bold 16px monospace';
        ctx.fillText(String(ft), tx, ty);
      }
    }

    // Labels + numeric readout window
    ctx.fillStyle = '#89ad92';
    ctx.font = 'bold 14px monospace';
    ctx.fillText('DEPTH FT', cx, cy + 44);
    ctx.fillStyle = '#d4f5d9';
    ctx.font = 'bold 20px monospace';
    ctx.fillText(`${Math.round(depthFt)}`, cx, cy + 68);

    // Red max-depth drag indicator needle
    const maxAng = startAng + Math.min(1, maxDepthFt / maxScale) * sweep;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(maxAng) * (r - 18), cy + Math.sin(maxAng) * (r - 18));
    ctx.strokeStyle = 'rgba(215, 65, 45, 0.72)';
    ctx.lineWidth = 2.2;
    ctx.stroke();

    // Active phosphor depth needle
    const needleAng = startAng + Math.min(1, depthFt / maxScale) * sweep;
    ctx.beginPath();
    ctx.moveTo(cx - Math.cos(needleAng) * 14, cy - Math.sin(needleAng) * 14);
    ctx.lineTo(cx + Math.cos(needleAng) * (r - 14), cy + Math.sin(needleAng) * (r - 14));
    ctx.strokeStyle = '#dfffe2';
    ctx.lineWidth = 4.2;
    ctx.lineCap = 'round';
    ctx.stroke();

    // Center hub cap
    ctx.beginPath();
    ctx.arc(cx, cy, 8, 0, Math.PI * 2);
    ctx.fillStyle = '#38423d';
    ctx.fill();
  }

  private drawSpgDial(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    r: number,
    psi: number,
    maxPsi: number
  ): void {
    this.drawDialBezel(ctx, cx, cy, r);

    const startAng = Math.PI * 0.75;
    const sweep = Math.PI * 1.5;

    // Red reserve zone (0 - 500 PSI)
    const reserveFrac = 500 / maxPsi;
    ctx.beginPath();
    ctx.arc(cx, cy, r - 12, startAng, startAng + sweep * reserveFrac);
    ctx.strokeStyle = 'rgba(235, 48, 38, 0.85)';
    ctx.lineWidth = 9;
    ctx.stroke();

    // Amber caution zone (500 - 1000 PSI)
    ctx.beginPath();
    ctx.arc(cx, cy, r - 12, startAng + sweep * reserveFrac, startAng + sweep * (1000 / maxPsi));
    ctx.strokeStyle = 'rgba(230, 155, 36, 0.55)';
    ctx.lineWidth = 6;
    ctx.stroke();

    // Tick marks every 100 PSI, labels every 500/1000 PSI
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let p = 0; p <= maxPsi; p += 100) {
      const frac = p / maxPsi;
      const ang = startAng + frac * sweep;
      const isMajor = p % 500 === 0;
      const inner = isMajor ? r - 22 : r - 13;

      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(ang) * inner, cy + Math.sin(ang) * inner);
      ctx.lineTo(cx + Math.cos(ang) * (r - 5), cy + Math.sin(ang) * (r - 5));
      ctx.strokeStyle = p <= 500 ? '#ff6454' : isMajor ? '#c4e6c9' : '#65806c';
      ctx.lineWidth = isMajor ? 2.6 : 1.2;
      ctx.stroke();

      if (p % 1000 === 0) {
        const tx = cx + Math.cos(ang) * (r - 36);
        const ty = cy + Math.sin(ang) * (r - 36);
        ctx.fillStyle = p === 0 ? '#ff6b5a' : '#c9ebd0';
        ctx.font = 'bold 16px monospace';
        ctx.fillText(String(p / 1000) + 'K', tx, ty);
      }
    }

    // Labels + numeric readout
    ctx.fillStyle = '#89ad92';
    ctx.font = 'bold 14px monospace';
    ctx.fillText('SPG PSI', cx, cy + 44);
    ctx.fillStyle = psi <= 500 ? '#ff594a' : '#d4f5d9';
    ctx.font = 'bold 20px monospace';
    ctx.fillText(`${Math.round(psi)}`, cx, cy + 68);

    // SPG pressure needle
    const needleAng = startAng + Math.max(0, Math.min(1, psi / maxPsi)) * sweep;
    ctx.beginPath();
    ctx.moveTo(cx - Math.cos(needleAng) * 14, cy - Math.sin(needleAng) * 14);
    ctx.lineTo(cx + Math.cos(needleAng) * (r - 14), cy + Math.sin(needleAng) * (r - 14));
    ctx.strokeStyle = psi <= 500 ? '#ff6050' : '#dfffe2';
    ctx.lineWidth = 4.2;
    ctx.lineCap = 'round';
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(cx, cy, 8, 0, Math.PI * 2);
    ctx.fillStyle = '#38423d';
    ctx.fill();
  }

  private drawCompassDial(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    r: number,
    headingRad: number,
    narcosisDriftRad = 0
  ): void {
    this.drawDialBezel(ctx, cx, cy, r);

    const effectiveHeading = headingRad + narcosisDriftRad;

    // Rotating oil-filled compass card
    ctx.save();
    ctx.translate(cx, cy);
    // yaw = 0 faces North (-Z), positive yaw turns left (West), so card rotates by -effectiveHeading
    ctx.rotate(-effectiveHeading);

    for (let deg = 0; deg < 360; deg += 15) {
      const ang = (deg - 90) * (Math.PI / 180);
      const isCard = deg % 90 === 0;
      const isMed = deg % 45 === 0;
      const inner = isCard ? r - 19 : isMed ? r - 14 : r - 10;

      ctx.beginPath();
      ctx.moveTo(Math.cos(ang) * inner, Math.sin(ang) * inner);
      ctx.lineTo(Math.cos(ang) * (r - 5), Math.sin(ang) * (r - 5));
      ctx.strokeStyle = deg === 0 ? '#ff5544' : isCard ? '#d5f5da' : '#65806c';
      ctx.lineWidth = isCard ? 2.6 : 1.2;
      ctx.stroke();
    }

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = 'bold 19px monospace';
    ctx.fillStyle = '#ff5a4a';
    ctx.fillText('N', 0, -(r - 31));
    ctx.fillStyle = '#c4e6c9';
    ctx.fillText('S', 0, r - 31);
    ctx.fillText('E', r - 31, 0);
    ctx.fillText('W', -(r - 31), 0);

    // North-pointing phosphor compass needle
    ctx.beginPath();
    ctx.moveTo(0, -r + 42);
    ctx.lineTo(7, 0);
    ctx.lineTo(0, r - 44);
    ctx.lineTo(-7, 0);
    ctx.closePath();
    ctx.fillStyle = 'rgba(180, 230, 195, 0.25)';
    ctx.fill();

    ctx.beginPath();
    ctx.moveTo(0, -r + 42);
    ctx.lineTo(6, 0);
    ctx.lineTo(-6, 0);
    ctx.closePath();
    ctx.fillStyle = '#ff5040';
    ctx.fill();

    ctx.restore();

    // Fixed amber lubber line at top of compass glass
    ctx.strokeStyle = '#f2a43b';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(cx, cy - r - 2);
    ctx.lineTo(cx, cy - r + 15);
    ctx.stroke();

    // Oil bubble highlight ring
    ctx.beginPath();
    ctx.arc(cx - 20, cy - 22, 6, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(210, 240, 225, 0.22)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // Center heading degrees (reflecting narcosis compass drift)
    let headingDeg = Math.round((((-effectiveHeading * 180) / Math.PI) % 360 + 360) % 360);
    if (headingDeg === 360) headingDeg = 0;
    ctx.fillStyle = '#9ac2a5';
    ctx.font = 'bold 13px monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`${String(headingDeg).padStart(3, '0')}°`, cx, cy + 18);
  }

  /**
   * Backlit amber/green technical LCD dive computer for Level 2 (Jiudan North):
   * DEPTH FT, GAS MIX, PSI, DECO CEILING, TIME TO CLEAR, BPM / CO2.
   */
  private drawJiudanLcdComputer(
    depthFt: number,
    psi: number,
    maxPsi: number,
    heartRateBpm: number,
    decoCeilingFt: number,
    decoRemainingSec: number,
    ndlSec: number,
    isDecoViolation: boolean,
    co2Load: number
  ): void {
    const ctx = this.wristCtx;
    const w = 512;
    const h = 512;

    ctx.fillStyle = '#0c110e';
    ctx.fillRect(0, 0, w, h);

    // Rugged bezel
    ctx.strokeStyle = '#2b342f';
    ctx.lineWidth = 14;
    ctx.strokeRect(12, 12, w - 24, h - 24);

    // Backlit dark-olive OLED/LCD panel
    ctx.fillStyle = isDecoViolation ? '#1a0c0a' : '#0f1c14';
    ctx.fillRect(34, 38, w - 68, h - 76);
    ctx.strokeStyle = isDecoViolation ? '#b53428' : '#3a6648';
    ctx.lineWidth = 3;
    ctx.strokeRect(34, 38, w - 68, h - 76);

    // Header bar
    ctx.fillStyle = '#75b584';
    ctx.font = 'bold 18px monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText('TECH-OC // JIUDAN', 52, 54);
    ctx.textAlign = 'right';
    ctx.fillStyle = '#e8b34a';
    ctx.fillText(`GAS: ${this.activeGasLabel}`, w - 52, 54);

    // Divider
    ctx.strokeStyle = '#294533';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(46, 86);
    ctx.lineTo(w - 46, 86);
    ctx.stroke();

    // Primary Depth & PSI
    ctx.textAlign = 'left';
    ctx.fillStyle = '#7ca888';
    ctx.font = 'bold 16px monospace';
    ctx.fillText('DEPTH (FT)', 54, 102);
    ctx.fillStyle = '#c8f5d2';
    ctx.font = 'bold 72px monospace';
    ctx.fillText(String(Math.round(depthFt)).padStart(3, '0'), 52, 124);

    ctx.textAlign = 'right';
    ctx.fillStyle = '#7ca888';
    ctx.font = 'bold 16px monospace';
    ctx.fillText('TANK PSI', w - 54, 102);
    const lowPsi = psi <= 500;
    ctx.fillStyle = lowPsi ? '#ff4a3a' : psi <= maxPsi * 0.35 ? '#f0a838' : '#d8f5bc';
    ctx.font = 'bold 64px monospace';
    ctx.fillText(String(Math.round(psi)), w - 52, 128);

    // Divider 2
    ctx.beginPath();
    ctx.moveTo(46, 224);
    ctx.lineTo(w - 46, 224);
    ctx.stroke();

    // Deco Ceiling & Time to Clear
    ctx.textAlign = 'left';
    ctx.fillStyle = isDecoViolation ? '#ff5447' : '#d6a442';
    ctx.font = 'bold 16px monospace';
    ctx.fillText(isDecoViolation ? 'CEILING VIOLATION' : 'DECO CEILING', 54, 242);
    ctx.font = 'bold 46px monospace';
    ctx.fillText(decoCeilingFt > 0.5 ? `${Math.round(decoCeilingFt)} FT` : '0 FT', 54, 268);

    ctx.textAlign = 'right';
    ctx.fillStyle = '#7ca888';
    ctx.font = 'bold 16px monospace';
    ctx.fillText(decoCeilingFt > 0.5 ? 'TIME TO CLEAR' : 'NDL', w - 54, 242);
    const secVal = decoCeilingFt > 0.5 ? decoRemainingSec : ndlSec;
    const mins = Math.floor(secVal / 60);
    const secs = Math.floor(secVal % 60);
    ctx.fillStyle = isDecoViolation ? '#ff5447' : '#e8c468';
    ctx.font = 'bold 46px monospace';
    ctx.fillText(`${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`, w - 54, 268);

    // Divider 3
    ctx.beginPath();
    ctx.moveTo(46, 344);
    ctx.lineTo(w - 46, 344);
    ctx.stroke();

    // Bottom biometric strip: BPM + CO2 load
    ctx.textAlign = 'left';
    ctx.fillStyle = '#7ca888';
    ctx.font = 'bold 16px monospace';
    ctx.fillText(`BPM ${Math.round(heartRateBpm)}`, 54, 366);
    ctx.textAlign = 'right';
    ctx.fillStyle = co2Load > 0.5 ? '#ff5a47' : '#d6a442';
    ctx.fillText(`CO2 ${Math.round(co2Load * 100)}%`, w - 54, 366);

    // CO2 bar
    ctx.fillStyle = '#182b20';
    ctx.fillRect(54, 404, w - 108, 26);
    ctx.fillStyle = co2Load > 0.55 ? '#ff4438' : co2Load > 0.25 ? '#e6a02c' : '#4ec47d';
    ctx.fillRect(54, 404, Math.round((w - 108) * THREE.MathUtils.clamp(co2Load, 0, 1)), 26);

    this.wristTexture.needsUpdate = true;
  }

  /**
   * 1994 Technical Backlit Amber/Green LCD Dive Computer (Level 3 Cenote Zacatón).
   * Displays DEPTH FT, GAS MIX + [1/2/3] pills, PSI bar, DECO CEILING / TIME TO CLEAR,
   * BPM/CO2/HPNS, and diegetic switch / valve / abort prompts with zero floating DOM HUD.
   */
  private drawZacatonLcdConsole(
    depthFt: number,
    psi: number,
    maxPsi: number,
    heartRateBpm: number,
    decoCeilingFt: number,
    decoRemainingSec: number,
    ndlSec: number,
    isDecoViolation: boolean,
    co2Load: number,
    hpns: number,
    lcd: WristLcdTelemetry
  ): void {
    const ctx = this.wristCtx;
    const w = 512;
    const h = 512;

    // Rugged matte-polymer technical computer bezel
    ctx.fillStyle = '#0d1310';
    ctx.fillRect(0, 0, w, h);

    // Subtle amber-green backlit LCD inner recess
    const bgGrad = ctx.createLinearGradient(0, 20, 0, h - 20);
    bgGrad.addColorStop(0, '#13211a');
    bgGrad.addColorStop(1, '#0b1611');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(18, 18, w - 36, h - 36);

    ctx.strokeStyle = '#334d3e';
    ctx.lineWidth = 5;
    ctx.strokeRect(18, 18, w - 36, h - 36);

    // Header bar
    ctx.fillStyle = '#1b3025';
    ctx.fillRect(22, 22, w - 44, 38);
    ctx.fillStyle = '#9fd9ae';
    ctx.font = 'bold 16px monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText('MIX-PRO 94 // ZACATON', 34, 41);

    // Top-right recessed red Deco-Violation Warning LED
    const ledFlash = isDecoViolation && Math.sin(this.elapsed * 4.5 * Math.PI * 2) > -0.35;
    ctx.beginPath();
    ctx.arc(466, 41, 10, 0, Math.PI * 2);
    ctx.fillStyle = ledFlash ? '#ff3a2e' : isDecoViolation ? '#7a1612' : '#22382b';
    ctx.fill();
    ctx.strokeStyle = '#5a7865';
    ctx.lineWidth = 2;
    ctx.stroke();

    // --- ROW 1: DEPTH FT (left) & GAS MIX + [1][2][3] PILLS (right) ---
    ctx.fillStyle = '#0f1c16';
    ctx.fillRect(28, 70, 222, 134);
    ctx.strokeStyle = '#2d4739';
    ctx.lineWidth = 2;
    ctx.strokeRect(28, 70, 222, 134);

    ctx.fillStyle = '#7bb88e';
    ctx.font = 'bold 15px monospace';
    ctx.textAlign = 'left';
    ctx.fillText('DEPTH FT', 40, 92);
    ctx.textAlign = 'right';
    ctx.fillStyle = '#629172';
    ctx.fillText(`MAX ${Math.round(this.maxDepthFtRecorded)}`, 238, 92);

    ctx.textAlign = 'center';
    ctx.fillStyle = depthFt > 700 ? '#f5b84c' : '#cbf7d6';
    ctx.font = 'bold 64px monospace';
    ctx.fillText(`${Math.round(depthFt)}`, 139, 152);

    // Right box: GAS MIX
    ctx.fillStyle = '#0f1c16';
    ctx.fillRect(262, 70, 222, 134);
    ctx.strokeStyle = lcd.isFreeFlowing ? '#ff4d3d' : '#2d4739';
    ctx.lineWidth = lcd.isFreeFlowing ? 3 : 2;
    ctx.strokeRect(262, 70, 222, 134);

    ctx.fillStyle = '#7bb88e';
    ctx.font = 'bold 15px monospace';
    ctx.textAlign = 'left';
    ctx.fillText('ACTIVE GAS', 274, 92);

    const gasLabel = lcd.gasMixLabel || 'AIR 21/79';
    ctx.textAlign = 'center';
    ctx.fillStyle = lcd.isFreeFlowing ? '#ff6454' : '#f5c767';
    ctx.font = 'bold 28px monospace';
    ctx.fillText(gasLabel, 373, 134);

    // [1] AIR  [2] HEL  [3] TMX pills
    const pills: [number, string][] = [
      [1, '1:AIR'],
      [2, '2:HEL'],
      [3, '3:TMX'],
    ];
    const activeSlot = lcd.gasSlot;
    for (let i = 0; i < pills.length; i++) {
      const [slot, text] = pills[i]!;
      const px = 272 + i * 68;
      const py = 164;
      const active = activeSlot === slot;
      ctx.fillStyle = active ? '#2b5e42' : '#13241c';
      ctx.fillRect(px, py, 64, 28);
      ctx.strokeStyle = active ? '#7cf0a8' : '#2a4236';
      ctx.lineWidth = active ? 2 : 1;
      ctx.strokeRect(px, py, 64, 28);
      ctx.fillStyle = active ? '#d8ffe4' : '#6c8f78';
      ctx.font = 'bold 13px monospace';
      ctx.textAlign = 'center';
      ctx.fillText(text, px + 32, py + 15);
    }

    // --- ROW 2: TANK PRESSURE PSI BAR ---
    ctx.fillStyle = '#0f1c16';
    ctx.fillRect(28, 214, 456, 84);
    ctx.strokeStyle = psi <= 500 || lcd.isFreeFlowing ? '#ff4638' : '#2d4739';
    ctx.lineWidth = psi <= 500 ? 3 : 2;
    ctx.strokeRect(28, 214, 456, 84);

    const psiLow = psi <= 500;
    const psiWarn = psi <= 1100;
    const psiCol = psiLow ? '#ff4d3d' : psiWarn ? '#f5b84c' : '#8ef0b0';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#7bb88e';
    ctx.font = 'bold 15px monospace';
    ctx.fillText(lcd.isFreeFlowing ? 'STAGE 450 PSI [FREE-FLOW]' : 'TANK PRESSURE', 40, 236);
    ctx.textAlign = 'right';
    ctx.fillStyle = psiCol;
    ctx.font = 'bold 30px monospace';
    ctx.fillText(`${Math.round(psi)} PSI`, 472, 238);

    const barX = 40;
    const barY = 262;
    const barW = 432;
    const barH = 22;
    const psiFrac = THREE.MathUtils.clamp(psi / Math.max(1, maxPsi), 0, 1);
    ctx.fillStyle = '#182b21';
    ctx.fillRect(barX, barY, barW, barH);
    ctx.fillStyle = psiCol;
    ctx.fillRect(barX, barY, Math.round(barW * psiFrac), barH);

    // --- ROW 3: DECO CEILING / TIME TO CLEAR (left) & BIOMETRICS (right) ---
    const decoClear = Boolean(lcd.decoClear);
    const clearBlink = decoClear && Math.sin(this.elapsed * 6.0) > -0.2;
    ctx.fillStyle = isDecoViolation && ledFlash ? '#360d0b' : decoClear ? '#102e1c' : '#0f1c16';
    ctx.fillRect(28, 308, 266, 108);
    ctx.strokeStyle = isDecoViolation ? '#ff3a2e' : decoClear ? '#58f28d' : '#2d4739';
    ctx.lineWidth = isDecoViolation || decoClear ? 3 : 2;
    ctx.strokeRect(28, 308, 266, 108);

    ctx.textAlign = 'left';
    if (decoClear) {
      ctx.fillStyle = '#7cf0a8';
      ctx.font = 'bold 15px monospace';
      ctx.fillText('DECO STATUS', 40, 330);
      ctx.textAlign = 'center';
      ctx.fillStyle = clearBlink ? '#78ffaa' : '#3fb86d';
      ctx.font = 'bold 44px monospace';
      ctx.fillText('CLEAR', 161, 378);
    } else if (decoCeilingFt > 0.5) {
      ctx.fillStyle = isDecoViolation ? '#ff594a' : '#f5b84c';
      ctx.font = 'bold 15px monospace';
      ctx.fillText(isDecoViolation ? 'DECO VIOLATION!' : 'DECO CEILING', 40, 330);
      ctx.fillStyle = isDecoViolation ? '#ff4234' : '#ffd27a';
      ctx.font = 'bold 40px monospace';
      ctx.fillText(`${Math.round(decoCeilingFt)} FT`, 40, 380);

      const mins = Math.floor(decoRemainingSec / 60);
      const secs = Math.floor(decoRemainingSec % 60);
      const timeStr = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
      ctx.textAlign = 'right';
      ctx.fillStyle = '#f5c767';
      ctx.font = 'bold 34px monospace';
      ctx.fillText(timeStr, 282, 380);
    } else {
      ctx.fillStyle = '#7bb88e';
      ctx.font = 'bold 15px monospace';
      ctx.fillText('NDL / CEILING', 40, 330);
      const ndlMin = Math.max(1, Math.min(99, Math.round(ndlSec / 60)));
      ctx.fillStyle = '#b9f5c8';
      ctx.font = 'bold 38px monospace';
      ctx.fillText(`${ndlMin}m`, 40, 380);
      ctx.textAlign = 'right';
      ctx.fillStyle = '#53bd7e';
      ctx.font = 'bold 24px monospace';
      ctx.fillText('0 FT', 282, 380);
    }

    // Right box: BPM / CO2 / HPNS
    ctx.fillStyle = '#0f1c16';
    ctx.fillRect(304, 308, 180, 108);
    ctx.strokeStyle = '#2d4739';
    ctx.lineWidth = 2;
    ctx.strokeRect(304, 308, 180, 108);

    ctx.textAlign = 'left';
    ctx.fillStyle = '#7bb88e';
    ctx.font = 'bold 14px monospace';
    ctx.fillText('BPM', 316, 332);
    ctx.fillText('CO2', 316, 364);
    ctx.fillText('HPNS', 316, 396);

    ctx.textAlign = 'right';
    ctx.fillStyle = heartRateBpm >= 140 ? '#ff594a' : '#cbf7d6';
    ctx.font = 'bold 22px monospace';
    ctx.fillText(`${Math.round(heartRateBpm)}`, 472, 332);

    ctx.fillStyle = co2Load >= 0.55 ? '#ff594a' : '#cbf7d6';
    ctx.fillText(`${Math.round(co2Load * 100)}%`, 472, 364);

    ctx.fillStyle = hpns >= 0.3 ? '#f5b84c' : '#789e84';
    ctx.fillText(`${Math.round(hpns * 100)}%`, 472, 396);

    // --- ROW 4: DIEGETIC PROMPT / ALERT BANNER ---
    const sev = lcd.promptSeverity;
    const bannerFlash =
      (sev === 'danger' || sev === 'warn') && Math.sin(this.elapsed * 5.0) > -0.3;
    const bgCol =
      sev === 'danger'
        ? bannerFlash
          ? '#4a120f'
          : '#240c0a'
        : sev === 'warn'
          ? bannerFlash
            ? '#3b2b0d'
            : '#211909'
          : sev === 'clear'
            ? '#123822'
            : '#14261d';
    const borderCol =
      sev === 'danger'
        ? '#ff4d3d'
        : sev === 'warn'
          ? '#f5b84c'
          : sev === 'clear'
            ? '#58f28d'
            : '#3d634e';
    const textCol =
      sev === 'danger'
        ? '#ff877a'
        : sev === 'warn'
          ? '#ffe08a'
          : sev === 'clear'
            ? '#8effb8'
            : '#b5ebd0';

    ctx.fillStyle = bgCol;
    ctx.fillRect(28, 426, 456, 58);
    ctx.strokeStyle = borderCol;
    ctx.lineWidth = 3;
    ctx.strokeRect(28, 426, 456, 58);

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = textCol;
    ctx.font = 'bold 22px monospace';
    ctx.fillText(lcd.promptText || 'HOLD LINE // MONITOR GAS', w * 0.5, 455);

    this.wristTexture.needsUpdate = true;
  }
}
