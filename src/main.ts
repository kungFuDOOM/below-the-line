import * as THREE from 'three';
import type {
  BtlDebugApi,
  BtlDebugState,
  LevelConfig,
  M4BeatId,
  PhysiologyOverrides,
  TorchMode,
  ZacatonBeat,
} from './types';
import { buildSandboxShaft, type SandboxShaftResult } from './levels/SandboxShaft';
import { Level1TheShaft } from './levels/Level1_TheShaft';
import { Level2JiudanNorth } from './levels/Level2_JiudanNorth';
import { LEVEL3_CONFIG, Level3Zacaton } from './levels/Level3_Zacaton';
import { CaveCollider } from './core/CaveCollider';
import { DiveController } from './core/DiveController';
import { ThirdPersonCamera } from './core/ThirdPersonCamera';
import { DiverRig } from './character/DiverRig';
import { DiverAnimator } from './character/DiverAnimator';
import { DiegeticGearDisplay } from './character/DiegeticGearDisplay';
import { AbyssSceneRig } from './rendering/AbyssSceneRig';
import { SiltSystem } from './rendering/SiltSystem';
import {
  PostProcessPipeline,
  type PostProcessUniformValues,
} from './rendering/PostProcessPipeline';
import { ProceduralDiveAudio } from './audio/ProceduralDiveAudio';
import { TouchControls } from './ui/TouchControls';

declare global {
  interface Window {
    __btl?: BtlDebugState;
    __btlDebug?: BtlDebugApi;
  }
}

const FIXED_DT = 1 / 60;
const MAX_SUBSTEPS = 5;

type LevelSelection = 0 | 1 | 2 | 3;

const SANDBOX_CONFIG: LevelConfig = {
  id: 'm1-sandbox-shaft',
  name: 'Thalassophobia Sandbox',
  year: 1973,
  location: 'Floorless Limestone Shaft',
  fogColor: 0x000000,
  fogDensity: 0.026,
  startDepthMeters: 25,
  maxDepthMeters: 135,
  wristDisplayStyle: 'analog1973',
};

const LEVEL_SUBTITLES: Record<LevelSelection, string> = {
  0: 'SANDBOX // THALASSOPHOBIA SHAFT',
  1: '01 // THE SHAFT — MOUNT GAMBIER, 1973',
  2: '02 // JIUDAN NORTH — GUANGXI, 2014',
  3: '03 // CENOTE ZACATÓN — TAMAULIPAS, 1994',
};

function parseRequestedLevel(params: URLSearchParams): LevelSelection | null {
  if (params.get('sandbox') === '1') {
    return 0;
  }
  const raw = params.get('level');
  if (raw === '0') return 0;
  if (raw === '1') return 1;
  if (raw === '2') return 2;
  if (raw === '3') return 3;

  // Preserve M2 headless screenshot query params (?wrist=1, ?look=down) without a level param
  if (params.get('wrist') === '1' || params.get('look') === 'down') {
    return 0;
  }
  return null;
}

function isCoarsePointerDevice(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
}

function requestCanvasPointerLock(canvas: HTMLCanvasElement): void {
  if (document.pointerLockElement !== canvas && typeof canvas.requestPointerLock === 'function') {
    try {
      const res = canvas.requestPointerLock() as unknown as Promise<void> | undefined;
      if (res && typeof res.catch === 'function') {
        res.catch(() => {
          // Ignore pointer lock rejection in headless/mobile browsers
        });
      }
    } catch {
      // Ignore pointer lock errors when unavailable (e.g. iOS Safari)
    }
  }
}

async function launchLevel(
  levelId: LevelSelection,
  canvas: HTMLCanvasElement,
  startOverlay: HTMLDivElement | null,
  directPrompt: HTMLDivElement | null,
  directLevelLabel: HTMLDivElement | null,
  directStartCta: HTMLParagraphElement | null,
  params: URLSearchParams,
  preUnlockedAudio: ProceduralDiveAudio | null,
  launchedFromMenu: boolean,
  initialTouchActive: boolean
): Promise<void> {
  const forceWrist = params.get('wrist') === '1';
  const forceLookDown = params.get('look') === 'down';
  const forceTouchParam = params.get('touch') === '1';

  let touchModeActive = initialTouchActive || forceTouchParam || isCoarsePointerDevice();

  // Start fetching/parsing the rigged diver GLB immediately; the render loop starts once it resolves
  const rigPromise = DiverRig.load();

  // --- Renderer ---
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.15;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  // Manual per-frame info reset so drawCalls accurately reflects all composer & pre-pass draws
  renderer.info.autoReset = false;

  // --- Scene & Camera ---
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(
    70,
    window.innerWidth / Math.max(1, window.innerHeight),
    0.08,
    180
  );

  // --- World Geometry & Multi-Mesh BVH Collider ---
  let sandboxShaft: SandboxShaftResult | null = null;
  let level1: Level1TheShaft | null = null;
  let level2: Level2JiudanNorth | null = null;
  let level3: Level3Zacaton | null = null;
  let collider: CaveCollider;
  let controller: DiveController;

  if (levelId === 1) {
    level1 = await Level1TheShaft.create();
    scene.add(level1.group);
    collider = new CaveCollider(level1.colliderMeshes);
    controller = new DiveController(
      level1.startPosition.y,
      level1.startPosition.x,
      level1.startPosition.z
    );
  } else if (levelId === 2) {
    level2 = new Level2JiudanNorth(scene);
    collider = new CaveCollider(level2.world.colliderMeshes);
    controller = new DiveController(
      level2.startPos.y,
      level2.startPos.x,
      level2.startPos.z
    );
  } else if (levelId === 3) {
    level3 = new Level3Zacaton();
    scene.add(level3.group);
    collider = new CaveCollider(level3.colliderMeshes);
    const spawn = level3.getSpawnPosition();
    controller = new DiveController(spawn.y, spawn.x, spawn.z);
  } else {
    sandboxShaft = buildSandboxShaft();
    scene.add(sandboxShaft.group);
    collider = new CaveCollider(sandboxShaft.colliderMeshes);
    controller = new DiveController(-SANDBOX_CONFIG.startDepthMeters);
  }

  // --- Camera & Audio ---
  const tpCamera = new ThirdPersonCamera(camera, canvas);
  const audio = preUnlockedAudio ?? new ProceduralDiveAudio();

  // --- Touch Controls (mounted ONLY on touch devices, ?touch=1, or first touchstart) ---
  let touchControls: TouchControls | null = null;
  let started = launchedFromMenu;

  const ensureTouchControls = (): TouchControls => {
    touchModeActive = true;
    if (!touchControls) {
      touchControls = new TouchControls({
        canvas,
        controller,
        tpCamera,
        levelId,
        allowMouseSimulation: forceTouchParam,
        onUnlockAudio: () => audio.unlock(),
      });
      touchControls.setVisible(started);
    }
    return touchControls;
  };

  if (touchModeActive) {
    ensureTouchControls();
  } else {
    // Lazy activation on first real touchstart — zero DOM created on pure desktop
    window.addEventListener(
      'touchstart',
      () => {
        ensureTouchControls();
      },
      { passive: true, once: true }
    );
  }

  // --- Overlay Dismissal & Pointer Lock (desktop only) ---
  const dismissStartOverlay = (): void => {
    started = true;
    if (startOverlay) {
      startOverlay.style.display = 'none';
      startOverlay.classList.add('hidden');
    }
    touchControls?.setVisible(true);
  };

  const startDive = (): void => {
    if (started) {
      audio.unlock();
      if (!touchModeActive) {
        requestCanvasPointerLock(canvas);
      }
      return;
    }
    started = true;
    if (startOverlay) {
      startOverlay.classList.add('hidden');
      window.setTimeout(() => {
        if (started && startOverlay) {
          startOverlay.style.display = 'none';
        }
      }, 600);
    }
    audio.unlock();
    touchControls?.setVisible(true);
    if (!touchModeActive) {
      requestCanvasPointerLock(canvas);
    }
  };

  if (startOverlay) {
    if (launchedFromMenu || forceWrist || forceLookDown) {
      dismissStartOverlay();
    } else if (directPrompt) {
      if (directLevelLabel) {
        directLevelLabel.textContent = LEVEL_SUBTITLES[levelId];
      }
      if (directStartCta && touchModeActive) {
        directStartCta.textContent = 'tap to dive';
      }
      directPrompt.classList.add('active');
      directPrompt.addEventListener(
        'touchstart',
        () => {
          ensureTouchControls();
          audio.unlock();
        },
        { passive: true }
      );
      directPrompt.addEventListener('click', startDive);
      directPrompt.addEventListener('keydown', (e) => {
        if (e.code === 'Enter' || e.code === 'Space') {
          e.preventDefault();
          startDive();
        }
      });
    }
  }

  // Allow re-locking pointer when clicking canvas after Escape (desktop only)
  canvas.addEventListener('click', () => {
    if (!started) {
      startDive();
      return;
    }
    audio.unlock();
    if (!touchModeActive) {
      requestCanvasPointerLock(canvas);
    }
  });

  // --- Sculpted rigged diver model: awaited before the first frame renders ---
  const diverRig = await rigPromise;
  scene.add(diverRig.root);

  if (level2) {
    await level2.initBuddy(scene);
  }

  // --- Animator, Diegetic Gear, Abyss Lighting, Volumetric Silt & Post-Processing ---
  const animator = new DiverAnimator(diverRig);
  const gearDisplay = new DiegeticGearDisplay(diverRig, scene);
  const abyssRig = new AbyssSceneRig(scene, diverRig);
  const siltSystem = new SiltSystem(scene);
  const postProcess = new PostProcessPipeline(renderer, scene, camera);

  // Configure Level 2 (Jiudan North) rain-runoff murk, tight ~1.0m over-shoulder pull-in & technical gas
  if (level2) {
    tpCamera.setTightPullInProfile(true);
    tpCamera.yaw = level2.startYaw;
    tpCamera.pitch = level2.startPitch;
    abyssRig.applyRainMurkPreset(scene);
    siltSystem.setFogDensity(0.165);
    gearDisplay.setFogDensity(0.165);
    gearDisplay.setDisplayStyle('lcd', 'TX 8/70');
    controller.setGasMix({ name: 'TRIMIX', o2: 0.08, n2: 0.22, he: 0.70 }, 2400, 3000);
    controller.setLevelCallbacks(
      (slot) => level2!.handleGasSwitch(slot, controller, gearDisplay),
      () => level2!.handleInteractPress(controller, gearDisplay)
    );
  } else if (!level3) {
    siltSystem.setFogDensity(0.026);
    gearDisplay.setFogDensity(0.026);
  }

  // Pre-allocated list of non-cave meshes hidden during the cave depth pre-pass
  const depthPrePassHideList: THREE.Object3D[] = [
    diverRig.root,
    siltSystem.mesh,
    gearDisplay.bubbleMesh,
    abyssRig.torchConeMesh,
    abyssRig.marineSnowMesh,
  ];
  if (sandboxShaft) {
    depthPrePassHideList.push(sandboxShaft.surfaceMesh);
  }
  if (level1) {
    depthPrePassHideList.push(...level1.depthPrePassHideList);
  }
  if (level2) {
    depthPrePassHideList.push(...level2.getDepthPrePassHideObjects());
  }

  // Bind torch controls, wall collision clink audio & silt-floor scrape puffs
  controller.setTorchCallbacks(
    () => {
      abyssRig.cycleTorchMode();
      if (window.__btl) window.__btl.torchMode = abyssRig.torchMode;
    },
    () => {
      abyssRig.toggleBackupLight();
      if (window.__btl) window.__btl.torchMode = abyssRig.torchMode;
    }
  );
  collider.setOnWallContact((impactIntensity, point) => {
    audio.triggerTankClink(impactIntensity);
    level1?.onWallContact(impactIntensity, point);
  });
  collider.setOnSiltContact((impactIntensity, point) => {
    siltSystem.spawnScrapePuff(point, impactIntensity, controller.bodyForward);
  });

  // Apply URL param overrides (?wrist=1 and ?look=down)
  if (forceWrist) {
    controller.setForceWristZoom(true);
  }
  if (forceLookDown) {
    tpCamera.setForcedPitchDeg(-52);
  }

  // Initial pose settlement so frame 0 renders cleanly (including URL-param screenshots)
  const wristCamPos = new THREE.Vector3();
  const wristLookAt = new THREE.Vector3();
  const camRayTarget = new THREE.Vector3();
  const snapRigAndCamera = (wristActive: boolean): void => {
    diverRig.root.position.copy(controller.position);
    animator.snapToPose(tpCamera.yaw, tpCamera.pitch, wristActive);
    diverRig.getWristCameraTargets(wristCamPos, wristLookAt);
    tpCamera.snapToState(
      controller.position,
      collider,
      wristActive,
      wristCamPos,
      wristLookAt
    );
    const rayRange = tpCamera.voidDread > 0.5 ? 13.0 : 18.0;
    tpCamera.getCameraRayTarget(camRayTarget, rayRange);
    animator.snapToPose(tpCamera.yaw, tpCamera.pitch, wristActive, camRayTarget);
    abyssRig.update(
      0,
      camera,
      gearDisplay.activeLedColor,
      gearDisplay.activeLedPulse,
      tpCamera.getWristBlend()
    );
    siltSystem.setTorchState(
      abyssRig.activeTorchPos,
      abyssRig.activeTorchDir,
      abyssRig.activeTorchCosAngle,
      abyssRig.activeSiltTorchIntensity
    );
  };
  snapRigAndCamera(forceWrist);

  if (level2) {
    level2.update(0.016, controller, diverRig, animator, collider, abyssRig, gearDisplay);
    snapRigAndCamera(forceWrist);
    level2.syncPostAnimator(diverRig, abyssRig);
  }

  // --- Level 3 (Cenote Zacatón) runtime attach: AI clones, ropes, tanks, TankManager ---
  if (level3) {
    await level3.initRuntime({
      scene,
      renderer,
      camera,
      controller,
      tpCamera,
      diverRig,
      animator,
      gearDisplay,
      abyssRig,
      siltSystem,
      audio,
      snapRigAndCamera,
    });
    depthPrePassHideList.push(...level3.depthPrePassHideListExtras);
  }

  // --- Resize Handling ---
  const handleResize = (): void => {
    const w = window.innerWidth;
    const h = Math.max(1, window.innerHeight);
    const pr = Math.min(window.devicePixelRatio || 1, 2);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(pr);
    renderer.setSize(w, h, false);
    postProcess.setSize(w, h, pr);
  };
  window.addEventListener('resize', handleResize);

  // --- Debug Telemetry Object (zero DOM HUD) ---
  const phys = controller.physiology;
  const debugState: BtlDebugState = {
    position: {
      x: controller.position.x,
      y: controller.position.y,
      z: controller.position.z,
    },
    cameraMode: tpCamera.mode,
    psi: controller.tank.psi,
    fps: 60,
    depthFt: phys.depthFt,
    voidDread: tpCamera.voidDread,
    panic: phys.panic,
    heartRateBpm: phys.heartRateBpm,
    torchMode: abyssRig.torchMode,
    drawCalls: 0,
    co2Load: phys.co2Load,
    narcosis: phys.narcosis,
    oxToxLoad: phys.oxToxLoad,
    hpns: phys.hpns,
    decoCeilingFt: phys.decoCeilingFt,
    decoRemainingSec: phys.decoRemainingSec,
    dcsDamage: phys.dcsDamage,
    siltCount: siltSystem.activeCount,
    alive: phys.alive,
    level: levelId,
    ...(level2
      ? {
          m4Beat: level2.activeBeat,
          ropeSnapped: level2.guideLine.ropeSnapped,
          taoState: level2.getTaoState(),
          gasMix: controller.tank.gas.name,
          holdingRope: level2.holdingRope,
          wallSearching: level2.wallSearching,
          towingTao: level2.towingTao,
          endingBranch: level2.getEndingBranch(),
          debriefVisible: level2.ending.isVisible,
        }
      : {}),
    ...(level3
      ? {
          levelId: LEVEL3_CONFIG.id,
          beat: level3.beat,
          gasMix: level3.getTankManager()?.getActiveGasLabel() ?? controller.tank.gas.name,
          freeFlowActive: level3.getTankManager()?.freeFlowActive ?? false,
          valveOpen: level3.getTankManager()?.valveOpen ?? true,
        }
      : {}),
  };
  window.__btl = debugState;

  let fpsSmoothed = 60;
  let debugPaused = false;
  let lastTimeMs = performance.now();
  let accumulator = 0;
  let elapsedSec = 0;

  const syncDebugState = (): void => {
    debugState.position.x = Number(controller.position.x.toFixed(3));
    debugState.position.y = Number(controller.position.y.toFixed(3));
    debugState.position.z = Number(controller.position.z.toFixed(3));
    debugState.cameraMode = tpCamera.mode;
    debugState.psi = Math.round(controller.tank.psi);
    debugState.fps = Math.round(fpsSmoothed);
    debugState.depthFt = Number(phys.depthFt.toFixed(1));
    debugState.voidDread = Number(tpCamera.voidDread.toFixed(3));
    debugState.panic = Number(phys.panic.toFixed(3));
    debugState.heartRateBpm = Math.round(phys.heartRateBpm);
    debugState.torchMode = abyssRig.torchMode;
    debugState.drawCalls = renderer.info.render.calls;
    debugState.co2Load = Number(phys.co2Load.toFixed(3));
    debugState.narcosis = Number(phys.narcosis.toFixed(3));
    debugState.oxToxLoad = Number(phys.oxToxLoad.toFixed(3));
    debugState.hpns = Number(phys.hpns.toFixed(3));
    debugState.decoCeilingFt = Number(phys.decoCeilingFt.toFixed(1));
    debugState.decoRemainingSec = Math.round(phys.decoRemainingSec);
    debugState.dcsDamage = Number(phys.dcsDamage.toFixed(3));
    debugState.siltCount = siltSystem.activeCount;
    debugState.alive = phys.alive;
    debugState.level = levelId;

    if (level2) {
      debugState.m4Beat = level2.activeBeat;
      debugState.ropeSnapped = level2.guideLine.ropeSnapped;
      debugState.taoState = level2.getTaoState();
      debugState.gasMix = controller.tank.gas.name;
      debugState.holdingRope = level2.holdingRope;
      debugState.wallSearching = level2.wallSearching;
      debugState.towingTao = level2.towingTao;
      debugState.endingBranch = level2.getEndingBranch();
      debugState.debriefVisible = level2.ending.isVisible;
    }

    if (level3) {
      const tm = level3.getTankManager();
      debugState.levelId = LEVEL3_CONFIG.id;
      debugState.beat = level3.beat;
      debugState.gasMix = tm?.getActiveGasLabel() ?? controller.tank.gas.name;
      debugState.freeFlowActive = tm?.freeFlowActive ?? false;
      debugState.valveOpen = tm?.valveOpen ?? true;
    }
  };

  // --- Headless / QA Debug Hooks (M2 + M3 + M4 + M5) ---
  const debugApi: BtlDebugApi = {
    setPsi(psi: number): void {
      controller.setPsi(psi);
    },
    setPhysiology(overrides: PhysiologyOverrides, durationSec = Infinity): void {
      controller.physiologySim.setOverrides(overrides, durationSec);
    },
    spawnSiltAtDiver(count = 24): void {
      siltSystem.spawnAtDiver(controller.position, abyssRig.activeTorchDir, count);
    },
    teleportToSiltFloor(): void {
      if (sandboxShaft) {
        controller.teleportTo(
          sandboxShaft.siltTeleportPos.x,
          sandboxShaft.siltTeleportPos.y,
          sandboxShaft.siltTeleportPos.z
        );
        tpCamera.yaw = sandboxShaft.siltTeleportYaw;
        tpCamera.pitch = sandboxShaft.siltTeleportPitch;
        controller.bodyForward.set(
          -Math.sin(sandboxShaft.siltTeleportYaw),
          0,
          -Math.cos(sandboxShaft.siltTeleportYaw)
        );
      } else if (level1) {
        controller.teleportTo(0.0, -34.2, 2.5);
        tpCamera.yaw = 0.0;
        tpCamera.pitch = -0.18;
        controller.bodyForward.set(0, 0, -1);
      } else {
        return;
      }
      snapRigAndCamera(controller.wristZoomHeld);
    },
    setTorchMode(mode: TorchMode): void {
      abyssRig.setTorchMode(mode);
      debugState.torchMode = abyssRig.torchMode;
    },
    clearOverrides(): void {
      controller.physiologySim.clearOverrides();
    },
    setCameraAngles(yaw: number, pitch: number): void {
      tpCamera.yaw = yaw;
      tpCamera.pitch = pitch;
    },
    setWristZoom(active: boolean): void {
      controller.setForceWristZoom(active);
    },
    setPaused(paused: boolean): void {
      debugPaused = paused;
      if (!paused) {
        lastTimeMs = performance.now();
        accumulator = 0;
      }
    },
    isRedStrobeOn(): boolean {
      return gearDisplay.isRedStrobeOn;
    },
    isWristDecoLedOn(): boolean {
      return gearDisplay.isWristDecoLedOn;
    },
    getBubbleCount(): number {
      return gearDisplay.bubbleMesh.count;
    },
    m4Beat: level2
      ? (beat: M4BeatId): void => {
          dismissStartOverlay();
          level2!.jumpToBeat(
            beat,
            controller,
            tpCamera,
            diverRig,
            animator,
            collider,
            abyssRig,
            gearDisplay,
            snapRigAndCamera
          );
          syncDebugState();
        }
      : undefined,
    m5: level3
      ? {
          jump(beat: ZacatonBeat): void {
            dismissStartOverlay();
            level3?.jumpToBeat(beat, true);
            syncDebugState();
          },
          setGas(slot: 1 | 2 | 3): void {
            level3?.handleGasSwitch(slot);
            touchControls?.setActiveGasSlot(slot);
            syncDebugState();
          },
          setValveOpen(open: boolean): void {
            level3?.getTankManager()?.setDebugValveOpen(open);
            syncDebugState();
          },
          triggerDebrief(survived = true): void {
            level3?.triggerDebrief(survived);
          },
          getBeat(): ZacatonBeat {
            return level3 ? level3.beat : 'feeder';
          },
        }
      : undefined,
  };

  if (level1) {
    level1.bindSystems({
      controller,
      tpCamera,
      diverRig,
      animator,
      abyssRig,
      siltSystem,
      audio,
      collider,
      snapRigAndCamera,
      setPaused: (p) => debugApi.setPaused?.(p),
      dismissStartOverlay,
    });
    debugApi.m3 = level1.createDebugApi();
  }

  window.__btlDebug = debugApi;

  // --- Fixed 60 Hz Physics Accumulator Loop + Render Interpolation ---
  const aimDir = new THREE.Vector3(0, 0, -1);
  const interpPos = new THREE.Vector3().copy(controller.position);
  const drawBufSize = new THREE.Vector2();
  const postUniforms: PostProcessUniformValues = {
    time: 0,
    narcosis: 0,
    hpns: 0,
    blackout: 0,
    painPulse: 0,
  };

  lastTimeMs = performance.now();

  const tick = (nowMs: number): void => {
    requestAnimationFrame(tick);

    const rawDt = Math.max(0, (nowMs - lastTimeMs) * 0.001);
    lastTimeMs = nowMs;

    if (rawDt > 0.0001) {
      const instFps = 1 / rawDt;
      fpsSmoothed += (instFps - fpsSmoothed) * 0.08;
    }

    const frameDt = Math.min(rawDt, 0.1);

    if (!debugPaused) {
      elapsedSec += frameDt;
      accumulator += frameDt;

      // 1. Fixed 60 Hz simulation substeps (max 5) — DiveController + PhysiologySim
      tpCamera.getAimDirection(aimDir);
      let substeps = 0;
      while (accumulator >= FIXED_DT && substeps < MAX_SUBSTEPS) {
        controller.step(FIXED_DT, aimDir, collider, tpCamera.voidDread);
        accumulator -= FIXED_DT;
        substeps++;
      }
      if (substeps === MAX_SUBSTEPS && accumulator > FIXED_DT) {
        accumulator = 0;
      }

      // 2. Render interpolation for smooth visual motion
      const alpha = accumulator / FIXED_DT;
      interpPos.lerpVectors(controller.previousPosition, controller.position, alpha);
      diverRig.root.position.copy(interpPos);

      // 2b. Step Level 2 (Jiudan North) GuideLineSystem, Tao BuddyAI & IK overrides before animator
      if (level2) {
        diverRig.root.updateMatrixWorld(true);
        level2.update(frameDt, controller, diverRig, animator, collider, abyssRig, gearDisplay);
      }

      // 3. Update articulated diver procedural animation & world fin-tip / torch trackers
      const rayRange = THREE.MathUtils.lerp(18.0, 13.0, tpCamera.voidDread);
      tpCamera.getCameraRayTarget(camRayTarget, rayRange);
      animator.update(frameDt, controller, tpCamera.yaw, tpCamera.pitch, camRayTarget);

      // 4. Raycast 2.0m downward from animated fin tips on kick strokes -> volumetric silt billows
      siltSystem.processFinKicks(diverRig, collider, animator.kickEvents, controller.bodyForward);

      // 4b. Step Level 3 (Cenote Zacatón) beat state machine, AI divers, ropes, free-flow & dynamic fog
      if (level3) {
        level3.update(frameDt, collider);
      }

      // 5. Update dynamic third-person camera (Explore / TightTunnel / VoidDread / WristZoom)
      diverRig.getWristCameraTargets(wristCamPos, wristLookAt);
      tpCamera.update(
        frameDt,
        interpPos,
        collider,
        controller.wristZoomHeld,
        wristCamPos,
        wristLookAt
      );
      if (level3) {
        level3.syncPostCamera();
      }

      // Gently boost wrist analog/LCD phosphor glow when zoomed in so gauges read cleanly in total dark
      const targetConsoleEmissive = controller.wristZoomHeld ? 0.96 : 0.52;
      diverRig.wristDisplayMaterial.emissiveIntensity +=
        (targetConsoleEmissive - diverRig.wristDisplayMaterial.emissiveIntensity) *
        Math.min(1, 8 * frameDt);

      // 6. Update diegetic telemetry (back-tank PSI LEDs, wrist console + deco LED, exhaust bubbles)
      gearDisplay.update(
        frameDt,
        diverRig,
        controller.tank.psi,
        controller.tank.maxPsi,
        controller.physiologySim,
        tpCamera.yaw,
        controller.isPanicKicking,
        camera
      );
    }

    // 7. Update Level 1 choreography (Sunbeam, Cloud Cut, Buddies, False Mirrors)
    level1?.update(frameDt, elapsedSec, camera, debugPaused);

    // 8. Update abyss lighting, volumetric beam cone & torch-lit marine snow
    abyssRig.update(
      elapsedSec,
      camera,
      gearDisplay.activeLedColor,
      gearDisplay.activeLedPulse,
      tpCamera.getWristBlend()
    );

    // 8b. Sync Tao's dynamic yellow long-hose endpoints & torch uniforms on exact current-frame bone poses
    if (level2) {
      level2.syncPostAnimator(diverRig, abyssRig);
    }

    // 9. Sync torch cone & step volumetric silt cloud billows
    siltSystem.setTorchState(
      abyssRig.activeTorchPos,
      abyssRig.activeTorchDir,
      abyssRig.activeTorchCosAngle,
      abyssRig.activeSiltTorchIntensity
    );
    if (!debugPaused) {
      siltSystem.update(frameDt, camera);

      // 10. Update procedural Web Audio (regulator hiss, low-PSI wheeze, CO2 thump, narcosis LP, oxtox ring, void drone)
      audio.update(
        frameDt,
        controller.physiologySim,
        controller.tank.psi,
        tpCamera.voidDread,
        level3 ? level3.isCeilingTrapped() : false
      );
    }

    // 11. Render frame (optional opaque depth pre-pass for soft silt particles + MSAA EffectComposer)
    renderer.info.reset();

    if (siltSystem.activeCount > 0) {
      postProcess.renderOpaqueDepth(scene, camera, depthPrePassHideList);
      postProcess.getDrawingBufferSize(drawBufSize);
      siltSystem.setSceneDepthTexture(
        postProcess.getDepthTexture(),
        drawBufSize.x,
        drawBufSize.y,
        camera.near,
        camera.far
      );
    } else {
      siltSystem.setSceneDepthTexture(null, 1, 1, camera.near, camera.far);
    }

    postUniforms.time = elapsedSec;
    postUniforms.narcosis = phys.narcosis;
    postUniforms.hpns = phys.hpns;
    postUniforms.blackout = level2
      ? Math.max(controller.physiologySim.blackoutFactor, level2.getMicroBlackoutBoost())
      : controller.physiologySim.blackoutFactor;
    postUniforms.painPulse = controller.physiologySim.painPulse;
    postProcess.setUniforms(postUniforms);
    postProcess.render();

    // 12. Update window.__btl without heap allocations
    syncDebugState();
  };

  requestAnimationFrame(tick);
}

async function bootstrap(): Promise<void> {
  const canvas = document.getElementById('app-canvas') as HTMLCanvasElement | null;
  const startOverlay = document.getElementById('start-overlay') as HTMLDivElement | null;
  const directPrompt = document.getElementById('direct-start-prompt') as HTMLDivElement | null;
  const directLevelLabel = document.getElementById('direct-start-level') as HTMLDivElement | null;
  const directStartCta = document.getElementById('direct-start-cta') as HTMLParagraphElement | null;
  const diveSelectMenu = document.getElementById('dive-select-menu') as HTMLDivElement | null;
  const loadingStatus = document.getElementById('dive-loading-status') as HTMLDivElement | null;

  if (!canvas) {
    throw new Error('Missing #app-canvas element');
  }

  const params = new URLSearchParams(window.location.search);
  const forceTouchParam = params.get('touch') === '1';
  let touchDetectedBeforeLaunch = forceTouchParam || isCoarsePointerDevice();

  // Track if a touch event occurs on the dive-select screen before launching
  if (!touchDetectedBeforeLaunch) {
    window.addEventListener(
      'touchstart',
      () => {
        touchDetectedBeforeLaunch = true;
      },
      { passive: true, once: true }
    );
  }

  const requestedLevel = parseRequestedLevel(params);

  // Direct query-param routing (?level=1|2|3|0, ?sandbox=1, ?wrist=1, ?look=down)
  if (requestedLevel !== null) {
    await launchLevel(
      requestedLevel,
      canvas,
      startOverlay,
      directPrompt,
      directLevelLabel,
      directStartCta,
      params,
      null,
      false,
      touchDetectedBeforeLaunch
    );
    return;
  }

  // Default route (no query param): stark atmospheric title & dive-select screen
  // Preload shared cave_diver.glb in background while player chooses a dive
  void DiverRig.loadRawTemplate().catch(() => {
    // Will retry / surface cleanly when launchLevel runs
  });

  if (!diveSelectMenu) {
    await launchLevel(
      1,
      canvas,
      startOverlay,
      directPrompt,
      directLevelLabel,
      directStartCta,
      params,
      null,
      false,
      touchDetectedBeforeLaunch
    );
    return;
  }

  diveSelectMenu.classList.add('active');
  const buttons = Array.from(
    diveSelectMenu.querySelectorAll<HTMLButtonElement>('button[data-level]')
  );

  // Pre-create audio object so touchstart/click on iOS Safari unlocks synchronously inside the gesture
  const menuAudio = new ProceduralDiveAudio();
  let launching = false;

  const onSelectDive = (levelId: LevelSelection): void => {
    if (launching) return;
    launching = true;

    for (const btn of buttons) {
      btn.disabled = true;
    }
    if (loadingStatus) {
      loadingStatus.textContent = 'descending...';
    }

    // Unlock Web Audio synchronously inside the user gesture (safe on iOS Safari)
    menuAudio.unlock();

    // Only request Pointer Lock on non-touch desktop sessions
    if (!touchDetectedBeforeLaunch) {
      requestCanvasPointerLock(canvas);
    }

    // Sync URL query param so [ R ] RESTART DIVE reloads the chosen dive (preserving ?touch=1 if set)
    const querySuffix = forceTouchParam ? '&touch=1' : '';
    const nextUrl =
      levelId === 0
        ? `${window.location.pathname}?sandbox=1${querySuffix}`
        : `${window.location.pathname}?level=${levelId}${querySuffix}`;
    try {
      window.history.replaceState(null, '', nextUrl);
    } catch {
      // Ignore history restrictions in sandboxed iframes
    }

    void launchLevel(
      levelId,
      canvas,
      startOverlay,
      directPrompt,
      directLevelLabel,
      directStartCta,
      params,
      menuAudio,
      true,
      touchDetectedBeforeLaunch
    ).catch((err: unknown) => {
      console.error('BELOW THE LINE failed to launch level', err);
      launching = false;
      for (const btn of buttons) {
        btn.disabled = false;
      }
      if (loadingStatus) {
        loadingStatus.textContent = 'failed to load dive — retry';
      }
    });
  };

  for (const btn of buttons) {
    btn.addEventListener(
      'touchstart',
      () => {
        touchDetectedBeforeLaunch = true;
        menuAudio.unlock();
      },
      { passive: true }
    );
    btn.addEventListener('click', () => {
      const raw = btn.getAttribute('data-level');
      const parsed = raw === '0' ? 0 : raw === '1' ? 1 : raw === '2' ? 2 : raw === '3' ? 3 : 1;
      onSelectDive(parsed);
    });
  }
}

bootstrap().catch((err: unknown) => {
  console.error('BELOW THE LINE failed to start', err);
});
