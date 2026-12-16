import * as THREE from 'three';
import type { TorchMode } from '../types';
import type { DiverRig } from '../character/DiverRig';

const FOG_DENSITY = 0.042;
const SNOW_COUNT = 2000;
const BEAM_LENGTH = 22.0;
const BEAM_ANGLE = 0.32;

const TORCH_CONE_VERT = /* glsl */ `
  varying vec3 vNormalView;
  varying vec3 vViewPos;
  varying float vAxialDist;

  void main() {
    vAxialDist = max(0.0, -position.z);
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    vViewPos = mvPosition.xyz;
    vNormalView = normalize(normalMatrix * normal);
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const TORCH_CONE_FRAG = /* glsl */ `
  uniform float uIntensity;
  uniform float uBeamLength;
  uniform float uFogDensity;
  uniform vec3 uColorNear;
  uniform vec3 uColorFar;

  varying vec3 vNormalView;
  varying vec3 vViewPos;
  varying float vAxialDist;

  void main() {
    if (uIntensity <= 0.0001) discard;

    vec3 viewDir = normalize(-vViewPos);
    float ndotv = abs(dot(normalize(vNormalView), viewDir));
    // Soft fresnel edge-softening calibrated for narrow spotlight cone viewed from behind
    float fresnel = pow(smoothstep(0.0, 0.24, ndotv), 1.45);

    // Quadratic axial falloff along beam + smooth lens ramp-in + far fade
    float nearRamp = smoothstep(0.0, 0.45, vAxialDist);
    float farFade = smoothstep(uBeamLength, uBeamLength * 0.16, vAxialDist);
    float quadFalloff = 1.0 / (1.0 + 0.022 * vAxialDist * vAxialDist);

    // Fade softly if camera gets very close to cone surface
    float camDist = length(vViewPos);
    float nearCamFade = smoothstep(0.25, 1.0, camDist);

    // Match scene FogExp2(0x000000, 0.042)
    float fogArg = uFogDensity * camDist;
    float fogFactor = exp(-(fogArg * fogArg));

    float alpha = fresnel * nearRamp * farFade * quadFalloff * nearCamFade * fogFactor * uIntensity;
    if (alpha < 0.001) discard;

    float depthMix = clamp(vAxialDist / uBeamLength, 0.0, 1.0);
    vec3 col = mix(uColorNear, uColorFar, depthMix);
    // AdditiveBlending in Three.js uses SRC_ALPHA, ONE (do not pre-multiply col by alpha)
    gl_FragColor = vec4(col, alpha);
  }
`;

const MARINE_SNOW_VERT = /* glsl */ `
  attribute vec3 aOffset;
  attribute vec3 aSeed;

  uniform vec3 uCameraPos;
  uniform vec3 uBoxCenter;
  uniform float uTime;
  uniform vec3 uTorchPos;
  uniform vec3 uTorchDir;
  uniform float uTorchCosOuter;
  uniform float uTorchCosInner;
  uniform float uTorchIntensity;
  uniform float uTorchRange;
  uniform float uFogDensity;

  varying float vAlpha;
  varying vec2 vUv;

  void main() {
    vUv = uv;

    // Slow sinking and lazy underwater current drift wrapped in a 16m toroidal box ahead of camera
    vec3 drift = vec3(
      sin(uTime * 0.24 + aSeed.x * 6.2831853) * 0.42,
      -uTime * (0.075 + aSeed.y * 0.085),
      cos(uTime * 0.19 + aSeed.z * 6.2831853) * 0.42
    );

    vec3 boxSize = vec3(16.0);
    vec3 halfBox = vec3(8.0);
    vec3 rel = mod(aOffset + drift - (uBoxCenter - halfBox), boxSize) - halfBox;
    vec3 worldCenter = uBoxCenter + rel;

    // Shade exclusively inside the active torch / backup spotlight cone
    vec3 toParticle = worldCenter - uTorchPos;
    float distToLight = length(toParticle);
    vec3 dirToParticle = toParticle / max(distToLight, 0.0001);
    float cosAng = dot(dirToParticle, normalize(uTorchDir));
    float coneMask = smoothstep(uTorchCosOuter, uTorchCosInner, cosAng);

    float lightAtten = 1.0 / (1.0 + 0.018 * distToLight * distToLight);
    float rangeFade = smoothstep(uTorchRange, uTorchRange * 0.38, distToLight);

    // Distance to camera, FogExp2 attenuation, and smooth toroidal box boundary fade
    float camDist = length(worldCenter - uCameraPos);
    float fogArg = uFogDensity * camDist;
    float fogFactor = exp(-(fogArg * fogArg));
    float nearFade = smoothstep(0.45, 1.35, camDist);
    vec3 edgeDist = halfBox - abs(rel);
    float boxEdgeFade = smoothstep(0.0, 0.9, min(edgeDist.x, min(edgeDist.y, edgeDist.z)));

    vAlpha = coneMask * lightAtten * rangeFade * fogFactor * nearFade * boxEdgeFade * uTorchIntensity;

    // Camera-facing billboard quad in view space
    vec4 mvCenter = viewMatrix * vec4(worldCenter, 1.0);
    float size = mix(0.022, 0.050, aSeed.z);
    // Collapse unlit particles off-screen to avoid fragment work
    float activeScale = vAlpha > 0.004 ? size : 0.0;
    mvCenter.xy += position.xy * activeScale;

    gl_Position = projectionMatrix * mvCenter;
  }
`;

const MARINE_SNOW_FRAG = /* glsl */ `
  uniform vec3 uSnowColor;
  varying float vAlpha;
  varying vec2 vUv;

  void main() {
    if (vAlpha <= 0.004) discard;
    vec2 centered = vUv * 2.0 - 1.0;
    float r2 = dot(centered, centered);
    if (r2 > 1.0) discard;
    float softDisc = exp(-r2 * 2.8);
    float a = softDisc * vAlpha;
    // AdditiveBlending uses SRC_ALPHA, ONE (avoid double alpha premultiply)
    gl_FragColor = vec4(uSnowColor, a);
  }
`;

export class AbyssSceneRig {
  public readonly rimLight: THREE.PointLight;
  public readonly torchLight: THREE.SpotLight;
  public readonly backupLight: THREE.SpotLight;
  public readonly torchConeMesh: THREE.Mesh;
  public readonly marineSnowMesh: THREE.InstancedMesh;

  private readonly rig: DiverRig;
  private readonly torchConeUniforms: {
    uIntensity: { value: number };
    uBeamLength: { value: number };
    uFogDensity: { value: number };
    uColorNear: { value: THREE.Color };
    uColorFar: { value: THREE.Color };
  };
  private readonly snowUniforms: {
    uCameraPos: { value: THREE.Vector3 };
    uBoxCenter: { value: THREE.Vector3 };
    uTime: { value: number };
    uTorchPos: { value: THREE.Vector3 };
    uTorchDir: { value: THREE.Vector3 };
    uTorchCosOuter: { value: number };
    uTorchCosInner: { value: number };
    uTorchIntensity: { value: number };
    uTorchRange: { value: number };
    uFogDensity: { value: number };
    uSnowColor: { value: THREE.Color };
  };

  public torchMode: TorchMode = 'high';
  private lastPrimaryMode: 'high' | 'low' | 'off' = 'high';

  // Reusable scratch objects
  private readonly lightWorldPos = new THREE.Vector3();
  private readonly lightWorldQuat = new THREE.Quaternion();
  private readonly lightWorldDir = new THREE.Vector3();
  private readonly camForward = new THREE.Vector3();
  private readonly baseRimColor = new THREE.Color(0x88b4c0);

  constructor(scene: THREE.Scene, rig: DiverRig) {
    this.rig = rig;

    // Pure matte black abyss background & FogExp2 void clamping (zero ambient light)
    scene.background = new THREE.Color(0x000000);
    scene.fog = new THREE.FogExp2(0x000000, FOG_DENSITY);

    // 1. Personal rim PointLight (intensity 0.35, distance 2.2m) at back-tank LED
    this.rimLight = new THREE.PointLight(0x88b4c0, 0.35, 2.2, 2.0);
    this.rimLight.castShadow = false;
    rig.rimLightMount.add(this.rimLight);

    // 2. Primary Hand Torch SpotLight (sole shadow-casting light in the scene)
    this.torchLight = new THREE.SpotLight(0xfff1d6, 680, 40, BEAM_ANGLE, 0.45, 2.0);
    this.torchLight.castShadow = true;
    this.torchLight.shadow.mapSize.set(1024, 1024);
    this.torchLight.shadow.camera.near = 0.25;
    this.torchLight.shadow.camera.far = 42.0;
    this.torchLight.shadow.bias = -0.0005;
    this.torchLight.shadow.normalBias = 0.04;
    this.torchLight.shadow.focus = 1.0;

    this.torchLight.position.set(0, 0, 0);
    this.torchLight.target.position.set(0, 0, -10);
    rig.torchMount.add(this.torchLight);
    rig.torchMount.add(this.torchLight.target);

    // 3. Dim Backup Mask SpotLight (non-shadow-casting)
    this.backupLight = new THREE.SpotLight(0xffe0b5, 0, 14, 0.52, 0.85, 2.0);
    this.backupLight.castShadow = false;
    this.backupLight.position.set(0, 0, 0);
    this.backupLight.target.position.set(0, 0, -8);
    rig.backupLightMount.add(this.backupLight);
    rig.backupLightMount.add(this.backupLight.target);

    // 4. Volumetric Torch Cone (open-ended cylinder/cone with fresnel & quadratic falloff)
    const farRadius = Math.tan(BEAM_ANGLE * 0.92) * BEAM_LENGTH;
    const coneGeo = new THREE.CylinderGeometry(0.044, farRadius, BEAM_LENGTH, 32, 16, true);
    // Align apex (y = +h/2) at z = 0 and base (y = -h/2) at z = -BEAM_LENGTH
    coneGeo.translate(0, -BEAM_LENGTH * 0.5, 0);
    coneGeo.rotateX(Math.PI / 2);

    this.torchConeUniforms = {
      uIntensity: { value: 0.24 },
      uBeamLength: { value: BEAM_LENGTH },
      uFogDensity: { value: FOG_DENSITY },
      uColorNear: { value: new THREE.Color(0xfff0d0) },
      uColorFar: { value: new THREE.Color(0x5c8b88) },
    };

    const coneMat = new THREE.ShaderMaterial({
      vertexShader: TORCH_CONE_VERT,
      fragmentShader: TORCH_CONE_FRAG,
      uniforms: this.torchConeUniforms,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });

    this.torchConeMesh = new THREE.Mesh(coneGeo, coneMat);
    this.torchConeMesh.name = 'VolumetricTorchCone';
    this.torchConeMesh.frustumCulled = false;
    rig.torchMount.add(this.torchConeMesh);

    // 5. Marine Snow InstancedMesh (2000 particles in a 16m toroidal box around camera)
    const quadGeo = new THREE.PlaneGeometry(1, 1);
    const offsets = new Float32Array(SNOW_COUNT * 3);
    const seeds = new Float32Array(SNOW_COUNT * 3);

    // Deterministic seeded PRNG so visual density is uniform and reproducible
    let rng = 1337421;
    const nextRand = (): number => {
      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
      return rng / 4294967295;
    };

    for (let i = 0; i < SNOW_COUNT; i++) {
      const i3 = i * 3;
      offsets[i3] = nextRand() * 16.0;
      offsets[i3 + 1] = nextRand() * 16.0;
      offsets[i3 + 2] = nextRand() * 16.0;

      seeds[i3] = nextRand();
      seeds[i3 + 1] = nextRand();
      seeds[i3 + 2] = nextRand();
    }

    quadGeo.setAttribute('aOffset', new THREE.InstancedBufferAttribute(offsets, 3));
    quadGeo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds, 3));

    this.snowUniforms = {
      uCameraPos: { value: new THREE.Vector3() },
      uBoxCenter: { value: new THREE.Vector3() },
      uTime: { value: 0 },
      uTorchPos: { value: new THREE.Vector3() },
      uTorchDir: { value: new THREE.Vector3(0, 0, -1) },
      uTorchCosOuter: { value: Math.cos(BEAM_ANGLE + 0.04) },
      uTorchCosInner: { value: Math.cos(BEAM_ANGLE * 0.55) },
      uTorchIntensity: { value: 1.0 },
      uTorchRange: { value: 36.0 },
      uFogDensity: { value: FOG_DENSITY },
      uSnowColor: { value: new THREE.Color(0xdce6df) },
    };

    const snowMat = new THREE.ShaderMaterial({
      vertexShader: MARINE_SNOW_VERT,
      fragmentShader: MARINE_SNOW_FRAG,
      uniforms: this.snowUniforms,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });

    this.marineSnowMesh = new THREE.InstancedMesh(quadGeo, snowMat, SNOW_COUNT);
    this.marineSnowMesh.name = 'MarineSnowField';
    this.marineSnowMesh.frustumCulled = false;

    const identity = new THREE.Matrix4();
    for (let i = 0; i < SNOW_COUNT; i++) {
      this.marineSnowMesh.setMatrixAt(i, identity);
    }
    this.marineSnowMesh.instanceMatrix.needsUpdate = true;
    scene.add(this.marineSnowMesh);

    this.setTorchMode('high');
  }

  public setTorchMode(mode: TorchMode): void {
    this.torchMode = mode;
    if (mode !== 'backup') {
      this.lastPrimaryMode = mode;
    }

    switch (mode) {
      case 'high':
        this.torchLight.intensity = 760;
        this.torchLight.distance = 40;
        this.torchLight.angle = BEAM_ANGLE;
        this.torchLight.penumbra = 0.45;
        this.backupLight.intensity = 0;

        // Subtle gossamer volumetric blade (thin light in murky water, never solid)
        this.torchConeUniforms.uIntensity.value = 0.24;
        this.torchConeMesh.visible = true;

        this.rig.torchLensMaterial.emissiveIntensity = 3.2;
        this.rig.backupLensMaterial.emissiveIntensity = 0.08;

        this.snowUniforms.uTorchCosOuter.value = Math.cos(BEAM_ANGLE + 0.05);
        this.snowUniforms.uTorchCosInner.value = Math.cos(BEAM_ANGLE * 0.45);
        this.snowUniforms.uTorchIntensity.value = 0.85;
        this.snowUniforms.uTorchRange.value = 34.0;
        break;

      case 'low':
        this.torchLight.intensity = 185;
        this.torchLight.distance = 25;
        this.torchLight.angle = BEAM_ANGLE + 0.02;
        this.torchLight.penumbra = 0.55;
        this.backupLight.intensity = 0;

        this.torchConeUniforms.uIntensity.value = 0.08;
        this.torchConeMesh.visible = true;

        this.rig.torchLensMaterial.emissiveIntensity = 1.1;
        this.rig.backupLensMaterial.emissiveIntensity = 0.08;

        this.snowUniforms.uTorchCosOuter.value = Math.cos(BEAM_ANGLE + 0.05);
        this.snowUniforms.uTorchCosInner.value = Math.cos(BEAM_ANGLE * 0.55);
        this.snowUniforms.uTorchIntensity.value = 0.34;
        this.snowUniforms.uTorchRange.value = 22.0;
        break;

      case 'off':
        this.torchLight.intensity = 0;
        this.backupLight.intensity = 0;

        this.torchConeUniforms.uIntensity.value = 0;
        this.torchConeMesh.visible = false;

        this.rig.torchLensMaterial.emissiveIntensity = 0.0;
        this.rig.backupLensMaterial.emissiveIntensity = 0.05;

        this.snowUniforms.uTorchIntensity.value = 0.0;
        break;

      case 'backup':
        this.torchLight.intensity = 0;
        this.backupLight.intensity = 32;

        this.torchConeUniforms.uIntensity.value = 0;
        this.torchConeMesh.visible = false;

        this.rig.torchLensMaterial.emissiveIntensity = 0.0;
        this.rig.backupLensMaterial.emissiveIntensity = 1.8;

        this.snowUniforms.uTorchCosOuter.value = Math.cos(0.55);
        this.snowUniforms.uTorchCosInner.value = Math.cos(0.24);
        this.snowUniforms.uTorchIntensity.value = 0.28;
        this.snowUniforms.uTorchRange.value = 13.0;
        break;
    }
  }

  public cycleTorchMode(): void {
    if (this.torchMode === 'high') {
      this.setTorchMode('low');
    } else if (this.torchMode === 'low') {
      this.setTorchMode('off');
    } else {
      this.setTorchMode('high');
    }
  }

  public toggleBackupLight(): void {
    if (this.torchMode === 'backup') {
      this.setTorchMode(this.lastPrimaryMode);
    } else {
      this.setTorchMode('backup');
    }
  }

  public update(
    elapsedSec: number,
    camera: THREE.Camera,
    ledColor: THREE.Color,
    ledPulse: number
  ): void {
    // Subtly tint the personal rim light toward the back-tank PSI LED bar
    this.rimLight.color.copy(this.baseRimColor).lerp(ledColor, 0.36);
    this.rimLight.intensity = 0.35 * THREE.MathUtils.clamp(ledPulse, 0.45, 1.15);

    // Sync marine snow shader uniforms with camera and active light cone
    this.snowUniforms.uTime.value = elapsedSec;
    this.snowUniforms.uCameraPos.value.copy(camera.position);
    camera.getWorldDirection(this.camForward);
    this.snowUniforms.uBoxCenter.value
      .copy(camera.position)
      .addScaledVector(this.camForward, 5.5);

    const activeMount =
      this.torchMode === 'backup' ? this.rig.backupLightMount : this.rig.torchMount;

    activeMount.getWorldPosition(this.lightWorldPos);
    activeMount.getWorldQuaternion(this.lightWorldQuat);
    this.lightWorldDir.set(0, 0, -1).applyQuaternion(this.lightWorldQuat).normalize();

    this.snowUniforms.uTorchPos.value.copy(this.lightWorldPos);
    this.snowUniforms.uTorchDir.value.copy(this.lightWorldDir);
  }
}
