import * as THREE from 'three';
import type { DiverRig } from './DiverRig';
import type { BreathState } from '../core/DiveController';

const LED_SEGMENTS = 10;
const BUBBLE_COUNT = 420;
const WRIST_REDRAW_INTERVAL = 0.1; // ~10 Hz (never redraw every frame)

export class DiegeticGearDisplay {
  // 1. Back-tank PSI LED bar (1 InstancedMesh = 1 draw call)
  private readonly ledMesh: THREE.InstancedMesh;
  public readonly activeLedColor = new THREE.Color(0x22e6b0);
  public activeLedPulse = 1.0;

  private readonly colorCyan = new THREE.Color(0x28f2b8);
  private readonly colorAmber = new THREE.Color(0xf59d1a);
  private readonly colorRed = new THREE.Color(0xff2020);
  private readonly colorOff = new THREE.Color(0x0c1010);
  private readonly tempLedColor = new THREE.Color();

  // 2. 1973 Analog Wrist Console (512x512 CanvasTexture redrawn at ~10 Hz)
  private readonly wristCanvas: HTMLCanvasElement;
  private readonly wristCtx: CanvasRenderingContext2D;
  public readonly wristTexture: THREE.CanvasTexture;
  private wristRedrawAccum = WRIST_REDRAW_INTERVAL;
  private maxDepthFtRecorded = 0;

  // 3. Exhaust Bubble Stream (InstancedMesh, ~200 bubbles, 1 draw call)
  public readonly bubbleMesh: THREE.InstancedMesh;
  private readonly bubbleActive = new Uint8Array(BUBBLE_COUNT);
  private readonly bubbleAge = new Float32Array(BUBBLE_COUNT);
  private readonly bubbleLife = new Float32Array(BUBBLE_COUNT);
  private readonly bubblePos = new Float32Array(BUBBLE_COUNT * 3);
  private readonly bubbleVel = new Float32Array(BUBBLE_COUNT * 3);
  private readonly bubbleBaseRadius = new Float32Array(BUBBLE_COUNT);
  private readonly bubblePhase = new Float32Array(BUBBLE_COUNT);
  private bubbleCursor = 0;
  private bubbleSpawnAccum = 0;

  // Reusable scratch objects (zero per-frame allocations)
  private readonly emitterPos = new THREE.Vector3();
  private readonly dummyMatrix = new THREE.Matrix4();
  private readonly dummyPos = new THREE.Vector3();
  private readonly dummyQuat = new THREE.Quaternion();
  private readonly dummyScale = new THREE.Vector3();

  private elapsed = 0;

  constructor(rig: DiverRig, scene: THREE.Scene) {
    // --- Build Back-Tank PSI LED Bar (10 segments inside 1 InstancedMesh) ---
    const segGeo = new THREE.BoxGeometry(0.050, 0.017, 0.022);
    const segMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      toneMapped: false,
    });
    this.ledMesh = new THREE.InstancedMesh(segGeo, segMat, LED_SEGMENTS);
    this.ledMesh.name = 'BackTankPsiLedBar';
    this.ledMesh.frustumCulled = false;

    const spacing = 0.031;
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
    this.drawAnalogWristConsole(82.0, 3000, 3000, 0.22);

    // --- Build Exhaust Bubble InstancedMesh (420 bubbles, 1 draw call) ---
    const bubbleGeo = new THREE.IcosahedronGeometry(1.0, 1);
    const bubbleMat = new THREE.MeshStandardMaterial({
      color: 0xf2fcff,
      emissive: new THREE.Color(0x88b8c8),
      emissiveIntensity: 0.78,
      roughness: 0.12,
      metalness: 0.10,
      transparent: true,
      opacity: 0.78,
      depthWrite: false,
    });
    this.bubbleMesh = new THREE.InstancedMesh(bubbleGeo, bubbleMat, BUBBLE_COUNT);
    this.bubbleMesh.name = 'ExhaustBubbleStream';
    this.bubbleMesh.frustumCulled = false;

    // Hide all unused bubble instances initially (scale 0)
    this.dummyPos.set(0, -9999, 0);
    this.dummyScale.set(0, 0, 0);
    this.dummyMatrix.compose(this.dummyPos, this.dummyQuat, this.dummyScale);
    for (let i = 0; i < BUBBLE_COUNT; i++) {
      this.bubbleMesh.setMatrixAt(i, this.dummyMatrix);
    }
    this.bubbleMesh.instanceMatrix.needsUpdate = true;
    scene.add(this.bubbleMesh);
  }

  public update(
    dt: number,
    rig: DiverRig,
    psi: number,
    maxPsi: number,
    depthFt: number,
    headingRad: number,
    panic: number,
    breath: BreathState,
    isPanicKicking = false
  ): void {
    this.elapsed += dt;
    if (depthFt > this.maxDepthFtRecorded) {
      this.maxDepthFtRecorded = depthFt;
    }

    // 1. Update Back-Tank PSI LED Bar
    this.updatePsiLedBar(psi, maxPsi);

    // 2. Redraw 1973 Analog Wrist Console at ~10 Hz
    this.wristRedrawAccum += dt;
    if (this.wristRedrawAccum >= WRIST_REDRAW_INTERVAL) {
      this.wristRedrawAccum = 0;
      this.drawAnalogWristConsole(depthFt, psi, maxPsi, headingRad);
    }

    // 3. Update & Spawn Mouthpiece Exhaust Bubbles
    this.updateBubbles(dt, rig, panic, breath, isPanicKicking);
  }

  private updatePsiLedBar(psi: number, maxPsi: number): void {
    const ratio = Math.max(0, Math.min(1, psi / maxPsi));
    const litCount = psi <= 0 ? 0 : Math.max(1, Math.ceil(ratio * LED_SEGMENTS));

    let pulse = 1.0;
    if (ratio >= 0.5) {
      this.activeLedColor.copy(this.colorCyan);
    } else if (ratio >= 0.25) {
      this.activeLedColor.copy(this.colorAmber);
    } else {
      this.activeLedColor.copy(this.colorRed);
      // Below 25% pulsing red, accelerating to rapid strobe below 500 PSI
      if (psi <= 500) {
        const strobeHz = THREE.MathUtils.lerp(8.5, 4.0, Math.max(0, psi / 500));
        pulse = Math.sin(this.elapsed * strobeHz * Math.PI * 2) > -0.15 ? 1.35 : 0.1;
      } else {
        pulse = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(this.elapsed * 2.4 * Math.PI * 2));
      }
    }
    this.activeLedPulse = pulse;

    for (let i = 0; i < LED_SEGMENTS; i++) {
      if (i < litCount) {
        this.tempLedColor.copy(this.activeLedColor).multiplyScalar(pulse);
      } else {
        this.tempLedColor.copy(this.colorOff);
      }
      this.ledMesh.setColorAt(i, this.tempLedColor);
    }
    if (this.ledMesh.instanceColor) {
      this.ledMesh.instanceColor.needsUpdate = true;
    }
  }

  private updateBubbles(
    dt: number,
    rig: DiverRig,
    panic: number,
    breath: BreathState,
    isPanicKicking: boolean
  ): void {
    rig.mouthpieceEmitter.getWorldPosition(this.emitterPos);

    // Calm = spaced exhale plumes (~22/s); Panic = violent churning bubble torrent (~260/s + agitated puffs)
    const effectivePanic = isPanicKicking ? Math.max(panic, 0.85) : panic;
    let rate = 0;
    if (breath.isExhaling && breath.exhaleIntensity > 0.06) {
      rate = THREE.MathUtils.lerp(22, 260, effectivePanic) * breath.exhaleIntensity;
    }
    if (effectivePanic > 0.15) {
      // Dense agitated regulator bubble torrent surging continuously during panic swim
      rate += effectivePanic * 135;
    }

    if (rate > 0.1) {
      this.bubbleSpawnAccum += rate * dt;
      while (this.bubbleSpawnAccum >= 1.0) {
        this.bubbleSpawnAccum -= 1.0;
        this.spawnBubble(effectivePanic);
      }
    } else {
      this.bubbleSpawnAccum = Math.min(this.bubbleSpawnAccum, 0.25);
    }

    let anyChanged = false;
    for (let i = 0; i < BUBBLE_COUNT; i++) {
      if (this.bubbleActive[i] === 0) continue;
      anyChanged = true;

      const age = this.bubbleAge[i]! + dt;
      const life = this.bubbleLife[i]!;

      if (age >= life) {
        this.bubbleActive[i] = 0;
        this.dummyPos.set(0, -9999, 0);
        this.dummyScale.set(0, 0, 0);
        this.dummyMatrix.compose(this.dummyPos, this.dummyQuat, this.dummyScale);
        this.bubbleMesh.setMatrixAt(i, this.dummyMatrix);
        continue;
      }

      this.bubbleAge[i] = age;
      const i3 = i * 3;
      const phase = this.bubblePhase[i]!;

      // Drag lateral velocity & apply buoyant rise (+Y) with sinusoidal wobble
      this.bubbleVel[i3] = this.bubbleVel[i3]! * Math.max(0, 1 - 2.6 * dt);
      this.bubbleVel[i3 + 2] = this.bubbleVel[i3 + 2]! * Math.max(0, 1 - 2.6 * dt);

      const wobbleX = Math.sin(age * 5.2 + phase) * 0.22;
      const wobbleZ = Math.cos(age * 4.6 + phase * 1.3) * 0.22;

      const px = this.bubblePos[i3]! + (this.bubbleVel[i3]! + wobbleX) * dt;
      const py = this.bubblePos[i3 + 1]! + this.bubbleVel[i3 + 1]! * dt;
      const pz = this.bubblePos[i3 + 2]! + (this.bubbleVel[i3 + 2]! + wobbleZ) * dt;

      this.bubblePos[i3] = px;
      this.bubblePos[i3 + 1] = py;
      this.bubblePos[i3 + 2] = pz;

      // Expand slightly as they rise, then taper smoothly near end of life
      const t = age / life;
      const fadeIn = Math.min(1, t * 8);
      const fadeOut = Math.min(1, (1 - t) * 4);
      const expand = 1.0 + t * 0.55;
      const r = this.bubbleBaseRadius[i]! * expand * fadeIn * fadeOut;

      this.dummyPos.set(px, py, pz);
      // Slight oblate flattening for rising underwater bubbles
      this.dummyScale.set(r * 1.15, r * 0.85, r * 1.15);
      this.dummyMatrix.compose(this.dummyPos, this.dummyQuat, this.dummyScale);
      this.bubbleMesh.setMatrixAt(i, this.dummyMatrix);
    }

    if (anyChanged) {
      this.bubbleMesh.instanceMatrix.needsUpdate = true;
    }
  }

  private spawnBubble(panic: number): void {
    const i = this.bubbleCursor;
    this.bubbleCursor = (this.bubbleCursor + 1) % BUBBLE_COUNT;

    const i3 = i * 3;
    const spread = 0.04 + panic * 0.045;
    const side = Math.random() < 0.5 ? -1 : 1; // exhaust exits left/right regulator tee

    this.bubbleActive[i] = 1;
    this.bubbleAge[i] = 0;
    this.bubbleLife[i] = 2.0 + Math.random() * 2.2;
    this.bubblePos[i3] = this.emitterPos.x + side * (0.04 + Math.random() * 0.03);
    this.bubblePos[i3 + 1] = this.emitterPos.y + (Math.random() - 0.5) * 0.03;
    this.bubblePos[i3 + 2] = this.emitterPos.z + (Math.random() - 0.5) * 0.03;

    this.bubbleVel[i3] = side * (0.20 + Math.random() * 0.45) + (Math.random() - 0.5) * spread * 7;
    this.bubbleVel[i3 + 1] = 0.78 + Math.random() * 0.72 + panic * 0.42;
    this.bubbleVel[i3 + 2] = (Math.random() - 0.5) * (0.38 + panic * 0.48);

    // Varied realistic bubble sizes: mostly fine shimmering bubbles + occasional larger pockets
    const sizeRand = Math.random();
    this.bubbleBaseRadius[i] = 0.008 + sizeRand * sizeRand * (0.028 + panic * 0.014);
    this.bubblePhase[i] = Math.random() * Math.PI * 2;
  }

  private drawAnalogWristConsole(
    depthFt: number,
    psi: number,
    maxPsi: number,
    headingRad: number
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
      [w - 32, 32],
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

    // Engraved 1973 console legend
    ctx.fillStyle = '#62766b';
    ctx.font = 'bold 14px monospace';
    ctx.textAlign = 'center';
    ctx.fillText('DEPTH / SPG / COMPASS — MK-73', w * 0.5, 36);

    // 2. Top-Left Dial: Analog Depth Gauge (0 - 400 FT)
    this.drawDepthDial(ctx, 142, 166, 104, depthFt, this.maxDepthFtRecorded);

    // 3. Top-Right Dial: SPG Pressure Gauge (0 - 3000 PSI)
    this.drawSpgDial(ctx, 370, 166, 104, psi, maxPsi);

    // 4. Bottom Center Dial: Oil-Filled Compass
    this.drawCompassDial(ctx, 256, 382, 98, headingRad);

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
    headingRad: number
  ): void {
    this.drawDialBezel(ctx, cx, cy, r);

    // Rotating oil-filled compass card
    ctx.save();
    ctx.translate(cx, cy);
    // yaw = 0 faces North (-Z), positive yaw turns left (West), so card rotates by -headingRad
    ctx.rotate(-headingRad);

    for (let deg = 0; deg < 360; deg += 15) {
      const ang = (deg - 90) * (Math.PI / 180);
      const isCard = deg % 90 === 0;
      const isMed = deg % 45 === 0;
      const inner = isCard ? r - 22 : isMed ? r - 16 : r - 11;

      ctx.beginPath();
      ctx.moveTo(Math.cos(ang) * inner, Math.sin(ang) * inner);
      ctx.lineTo(Math.cos(ang) * (r - 5), Math.sin(ang) * (r - 5));
      ctx.strokeStyle = deg === 0 ? '#ff5544' : isCard ? '#d5f5da' : '#65806c';
      ctx.lineWidth = isCard ? 2.8 : 1.3;
      ctx.stroke();
    }

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = 'bold 22px monospace';
    ctx.fillStyle = '#ff5a4a';
    ctx.fillText('N', 0, -(r - 36));
    ctx.fillStyle = '#c4e6c9';
    ctx.fillText('S', 0, r - 36);
    ctx.fillText('E', r - 36, 0);
    ctx.fillText('W', -(r - 36), 0);

    // North-pointing phosphor compass needle
    ctx.beginPath();
    ctx.moveTo(0, -r + 50);
    ctx.lineTo(8, 0);
    ctx.lineTo(0, r - 52);
    ctx.lineTo(-8, 0);
    ctx.closePath();
    ctx.fillStyle = 'rgba(180, 230, 195, 0.25)';
    ctx.fill();

    ctx.beginPath();
    ctx.moveTo(0, -r + 50);
    ctx.lineTo(7, 0);
    ctx.lineTo(-7, 0);
    ctx.closePath();
    ctx.fillStyle = '#ff5040';
    ctx.fill();

    ctx.restore();

    // Fixed amber lubber line at top of compass glass
    ctx.strokeStyle = '#f2a43b';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(cx, cy - r - 2);
    ctx.lineTo(cx, cy - r + 18);
    ctx.stroke();

    // Oil bubble highlight ring
    ctx.beginPath();
    ctx.arc(cx - 24, cy - 26, 7, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(210, 240, 225, 0.22)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // Center heading degrees
    let headingDeg = Math.round((((-headingRad * 180) / Math.PI) % 360 + 360) % 360);
    if (headingDeg === 360) headingDeg = 0;
    ctx.fillStyle = '#9ac2a5';
    ctx.font = 'bold 14px monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`${String(headingDeg).padStart(3, '0')}°`, cx, cy + 20);
  }
}
