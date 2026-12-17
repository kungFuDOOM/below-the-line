import * as THREE from 'three';
import type { BtlDebugState, LevelConfig } from './types';
import { buildSandboxShaft } from './levels/SandboxShaft';
import { CaveCollider } from './core/CaveCollider';
import { DiveController } from './core/DiveController';
import { ThirdPersonCamera } from './core/ThirdPersonCamera';
import { DiverRig } from './character/DiverRig';
import { DiverAnimator } from './character/DiverAnimator';
import { DiegeticGearDisplay } from './character/DiegeticGearDisplay';
import { AbyssSceneRig } from './rendering/AbyssSceneRig';
import { ProceduralDiveAudio } from './audio/ProceduralDiveAudio';

declare global {
  interface Window {
    __btl?: BtlDebugState;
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

  // --- Scene & Camera ---
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(
    70,
    window.innerWidth / Math.max(1, window.innerHeight),
    0.08,
    180
  );

  // --- World Geometry & BVH Collider ---
  const shaft = buildSandboxShaft();
  scene.add(shaft.group);
  const collider = new CaveCollider(shaft.shaftMesh);

  // --- Physics Controller, Camera & Audio (independent of the diver model) ---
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
      // Remove start overlay immediately (no fade ghost) for automated screenshot params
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

  // --- Sculpted rigged diver model: awaited before the first frame renders (no broken state) ---
  const diverRig = await rigPromise;
  scene.add(diverRig.root);

  // --- Animator, Diegetic Gear & Abyss Lighting (bound to the loaded diver rig) ---
  const animator = new DiverAnimator(diverRig);
  const gearDisplay = new DiegeticGearDisplay(diverRig, scene);
  const abyssRig = new AbyssSceneRig(scene, diverRig);

  // Bind torch controls & wall collision clink audio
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
  diverRig.root.position.copy(controller.position);
  animator.snapToPose(tpCamera.yaw, tpCamera.pitch, forceWrist);
  diverRig.getWristCameraTargets(wristCamPos, wristLookAt);
  tpCamera.snapToState(
    controller.position,
    collider,
    forceWrist,
    wristCamPos,
    wristLookAt
  );
  // Second pass aligns the right-hand torch directly onto the settled camera's forward ray
  const initialRayRange = tpCamera.voidDread > 0.5 ? 13.0 : 18.0;
  tpCamera.getCameraRayTarget(camRayTarget, initialRayRange);
  animator.snapToPose(tpCamera.yaw, tpCamera.pitch, forceWrist, camRayTarget);
  abyssRig.update(
    0,
    camera,
    gearDisplay.activeLedColor,
    gearDisplay.activeLedPulse,
    tpCamera.getWristBlend()
  );

  // --- Resize Handling ---
  const handleResize = (): void => {
    const w = window.innerWidth;
    const h = Math.max(1, window.innerHeight);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(w, h, false);
  };
  window.addEventListener('resize', handleResize);

  // --- Debug Telemetry Object (no visible DOM HUD) ---
  const debugState: BtlDebugState = {
    position: {
      x: controller.position.x,
      y: controller.position.y,
      z: controller.position.z,
    },
    cameraMode: tpCamera.mode,
    psi: controller.tank.psi,
    fps: 60,
    depthFt: controller.physiology.depthFt,
    voidDread: tpCamera.voidDread,
    panic: controller.physiology.panic,
    heartRateBpm: controller.physiology.heartRateBpm,
    torchMode: abyssRig.torchMode,
  };
  window.__btl = debugState;

  // --- Fixed 60 Hz Physics Accumulator Loop + Render Interpolation ---
  const aimDir = new THREE.Vector3(0, 0, -1);
  const interpPos = new THREE.Vector3().copy(controller.position);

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
    elapsedSec += frameDt;
    accumulator += frameDt;

    // 1. Fixed 60 Hz simulation substeps (max 5)
    tpCamera.getAimDirection(aimDir);
    let substeps = 0;
    while (accumulator >= FIXED_DT && substeps < MAX_SUBSTEPS) {
      controller.step(FIXED_DT, aimDir, collider);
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

    // 3. Update articulated diver procedural animation & world transforms (torch tracks camera forward ray)
    const rayRange = THREE.MathUtils.lerp(18.0, 13.0, tpCamera.voidDread);
    tpCamera.getCameraRayTarget(camRayTarget, rayRange);
    animator.update(frameDt, controller, tpCamera.yaw, tpCamera.pitch, camRayTarget);

    // 4. Update dynamic third-person camera (Explore / TightTunnel / VoidDread / WristZoom)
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

    // 5. Update diegetic telemetry (back-tank PSI LEDs, 10Hz analog wrist dials, exhaust bubbles)
    gearDisplay.update(
      frameDt,
      diverRig,
      controller.tank.psi,
      controller.tank.maxPsi,
      controller.physiology.depthFt,
      tpCamera.yaw,
      controller.physiology.panic,
      controller.breath,
      controller.isPanicKicking,
      camera
    );

    // 6. Update abyss lighting, volumetric beam cone & torch-lit marine snow
    abyssRig.update(
      elapsedSec,
      camera,
      gearDisplay.activeLedColor,
      gearDisplay.activeLedPulse,
      tpCamera.getWristBlend()
    );

    // 7. Update procedural Web Audio (regulator breathing, bubbles, 36/38.5Hz void drone)
    audio.update(
      controller.breath,
      controller.physiology.panic,
      controller.tank.psi,
      tpCamera.voidDread
    );

    // 8. Render frame
    renderer.render(scene, camera);

    // 9. Update window.__btl without heap allocations
    debugState.position.x = Number(controller.position.x.toFixed(3));
    debugState.position.y = Number(controller.position.y.toFixed(3));
    debugState.position.z = Number(controller.position.z.toFixed(3));
    debugState.cameraMode = tpCamera.mode;
    debugState.psi = Math.round(controller.tank.psi);
    debugState.fps = Math.round(fpsSmoothed);
    debugState.depthFt = Number(controller.physiology.depthFt.toFixed(1));
    debugState.voidDread = Number(tpCamera.voidDread.toFixed(3));
    debugState.panic = Number(controller.physiology.panic.toFixed(3));
    debugState.heartRateBpm = Math.round(controller.physiology.heartRateBpm);
    debugState.torchMode = abyssRig.torchMode;
    debugState.drawCalls = renderer.info.render.calls;
  };

  requestAnimationFrame(tick);
}

bootstrap().catch((err: unknown) => {
  console.error('BELOW THE LINE failed to start', err);
});
