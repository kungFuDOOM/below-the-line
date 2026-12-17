import * as THREE from 'three';
import type {
  BtlDebugApi,
  BtlDebugState,
  LevelConfig,
  PhysiologyOverrides,
  TorchMode,
} from './types';
import { buildSandboxShaft } from './levels/SandboxShaft';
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

declare global {
  interface Window {
    __btl?: BtlDebugState;
    __btlDebug?: BtlDebugApi;
  }
}

const FIXED_DT = 1 / 60;
const MAX_SUBSTEPS = 5;

const SANDBOX_CONFIG: LevelConfig = {
  id: 'm1-sandbox-shaft',
  name: 'Thalassophobia Sandbox',
  year: 1973,
  location: 'Floorless Limestone Shaft',
  fogColor: 0x000000,
  fogDensity: 0.042,
  startDepthMeters: 25,
  maxDepthMeters: 135,
  wristDisplayStyle: 'analog1973',
};

async function bootstrap(): Promise<void> {
  const canvas = document.getElementById('app-canvas') as HTMLCanvasElement | null;
  const startOverlay = document.getElementById('start-overlay') as HTMLDivElement | null;
  if (!canvas) {
    throw new Error('Missing #app-canvas element');
  }

  // URL params for headless screenshot inspection (?wrist=1, ?look=down)
  const params = new URLSearchParams(window.location.search);
  const forceWrist = params.get('wrist') === '1';
  const forceLookDown = params.get('look') === 'down';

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
  renderer.toneMappingExposure = 0.85;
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

  // --- World Geometry & Multi-Mesh BVH Collider (limestone shaft + sediment silt terrace) ---
  const shaft = buildSandboxShaft();
  scene.add(shaft.group);
  const collider = new CaveCollider(shaft.colliderMeshes);

  // --- Physics Controller, Camera & Audio ---
  const controller = new DiveController(-SANDBOX_CONFIG.startDepthMeters);
  const tpCamera = new ThirdPersonCamera(camera, canvas);
  const audio = new ProceduralDiveAudio();

  // --- Click-to-start overlay (requests pointer lock + unlocks Web Audio) ---
  let started = false;
  const startDive = (): void => {
    started = true;
    if (startOverlay) {
      startOverlay.classList.add('hidden');
    }
    audio.unlock();
    if (document.pointerLockElement !== canvas && canvas.requestPointerLock) {
      try {
        const res = canvas.requestPointerLock() as unknown as Promise<void> | undefined;
        if (res && typeof res.catch === 'function') {
          res.catch(() => {
            // Ignore pointer lock rejection in headless/automated browsers
          });
        }
      } catch {
        // Ignore pointer lock errors when unavailable
      }
    }
  };

  if (startOverlay) {
    if (forceWrist || forceLookDown) {
      startOverlay.style.display = 'none';
      startOverlay.classList.add('hidden');
      started = true;
    } else {
      startOverlay.addEventListener('click', startDive);
      startOverlay.addEventListener('keydown', (e) => {
        if (e.code === 'Enter' || e.code === 'Space') {
          e.preventDefault();
          startDive();
        }
      });
    }
  }

  // Allow re-locking pointer when clicking canvas after Escape
  canvas.addEventListener('click', () => {
    if (!started) {
      startDive();
      return;
    }
    audio.unlock();
    if (document.pointerLockElement !== canvas && canvas.requestPointerLock) {
      try {
        const res = canvas.requestPointerLock() as unknown as Promise<void> | undefined;
        if (res && typeof res.catch === 'function') {
          res.catch(() => {
            // Ignore rejection
          });
        }
      } catch {
        // Ignore
      }
    }
  });

  // --- Sculpted rigged diver model: awaited before the first frame renders ---
  const diverRig = await rigPromise;
  scene.add(diverRig.root);

  // --- Animator, Diegetic Gear, Abyss Lighting, Volumetric Silt & Post-Processing ---
  const animator = new DiverAnimator(diverRig);
  const gearDisplay = new DiegeticGearDisplay(diverRig, scene);
  const abyssRig = new AbyssSceneRig(scene, diverRig);
  const siltSystem = new SiltSystem(scene);
  const postProcess = new PostProcessPipeline(renderer, scene, camera);

  // Pre-allocated list of non-cave meshes hidden during the cave depth pre-pass
  // (keeps soft-particle depth pre-pass to 2 draw calls: shaftMesh + siltFloorMesh -> total < 30 draw calls)
  const depthPrePassHideList: THREE.Object3D[] = [
    diverRig.root,
    siltSystem.mesh,
    gearDisplay.bubbleMesh,
    abyssRig.torchConeMesh,
    abyssRig.marineSnowMesh,
    shaft.surfaceMesh,
  ];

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
  collider.setOnWallContact((impactIntensity) => {
    audio.triggerTankClink(impactIntensity);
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
  };
  window.__btl = debugState;

  let debugPaused = false;

  // --- Headless / QA Debug Hooks ---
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
      controller.teleportTo(
        shaft.siltTeleportPos.x,
        shaft.siltTeleportPos.y,
        shaft.siltTeleportPos.z
      );
      tpCamera.yaw = shaft.siltTeleportYaw;
      tpCamera.pitch = shaft.siltTeleportPitch;
      controller.bodyForward.set(
        -Math.sin(shaft.siltTeleportYaw),
        0,
        -Math.cos(shaft.siltTeleportYaw)
      );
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
  };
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

  let lastTimeMs = performance.now();
  let accumulator = 0;
  let elapsedSec = 0;
  let fpsSmoothed = 60;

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

      // 3. Update articulated diver procedural animation & world fin-tip / torch trackers
      const rayRange = THREE.MathUtils.lerp(18.0, 13.0, tpCamera.voidDread);
      tpCamera.getCameraRayTarget(camRayTarget, rayRange);
      animator.update(frameDt, controller, tpCamera.yaw, tpCamera.pitch, camRayTarget);

      // 4. Raycast 2.0m downward from animated fin tips on kick strokes -> volumetric silt billows
      siltSystem.processFinKicks(diverRig, collider, animator.kickEvents, controller.bodyForward);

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

      // Gently boost wrist analog phosphor glow when zoomed in so gauges read cleanly in total dark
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

    // 7. Update abyss lighting, volumetric beam cone & torch-lit marine snow
    abyssRig.update(
      elapsedSec,
      camera,
      gearDisplay.activeLedColor,
      gearDisplay.activeLedPulse,
      tpCamera.getWristBlend()
    );

    // 8. Sync torch cone & step volumetric silt cloud billows
    siltSystem.setTorchState(
      abyssRig.activeTorchPos,
      abyssRig.activeTorchDir,
      abyssRig.activeTorchCosAngle,
      abyssRig.activeSiltTorchIntensity
    );
    if (!debugPaused) {
      siltSystem.update(frameDt, camera);

      // 9. Update procedural Web Audio (regulator hiss, low-PSI wheeze, CO2 thump, narcosis LP, oxtox ring, void drone)
      audio.update(
        frameDt,
        controller.physiologySim,
        controller.tank.psi,
        tpCamera.voidDread
      );
    }

    // 10. Render frame (optional opaque depth pre-pass for soft silt particles + MSAA EffectComposer)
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
    postUniforms.blackout = controller.physiologySim.blackoutFactor;
    postUniforms.painPulse = controller.physiologySim.painPulse;
    postProcess.setUniforms(postUniforms);
    postProcess.render();

    // 11. Update window.__btl without heap allocations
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
  };

  requestAnimationFrame(tick);
}

bootstrap().catch((err: unknown) => {
  console.error('BELOW THE LINE failed to start', err);
});
