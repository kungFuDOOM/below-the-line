import * as THREE from 'three';
import type { TaoState } from '../types';
import {
  BONE_NAMES,
  DiverRig,
  HEAD_RAISE_Y,
  HEAD_SCALE,
  MODEL_HIP_Z,
  applyDiverRimShader,
  type DiverBoneName,
  type SharedDiverLightUniforms,
} from '../character/DiverRig';
import { getSharedDiverTextures } from '../character/DiverTextures';

const HOSE_LENGTH_SEGS = 28;
const HOSE_RADIAL_SEGS = 8;
const HOSE_RADIUS = 0.0155;

const TAO_CONE_VERT = /* glsl */ `
  varying vec3 vLocalPos;
  varying vec3 vNormalView;
  varying vec3 vViewPos;

  void main() {
    vLocalPos = position;
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    vViewPos = mvPos.xyz;
    vNormalView = normalize(normalMatrix * normal);
    gl_Position = projectionMatrix * mvPos;
  }
`;

const TAO_CONE_FRAG = /* glsl */ `
  uniform float uIntensity;
  uniform float uBeamLength;
  uniform float uFogDensity;
  uniform vec3 uColorNear;
  uniform vec3 uColorFar;

  varying vec3 vLocalPos;
  varying vec3 vNormalView;
  varying vec3 vViewPos;

  void main() {
    if (uIntensity <= 0.001) discard;
    float axialDist = max(0.0, -vLocalPos.z);
    vec3 N = normalize(vNormalView);
    vec3 V = normalize(-vViewPos);
    float ndotv = abs(dot(N, V));
    float fresnel = pow(smoothstep(0.0, 0.34, ndotv), 1.1);

    float nearRamp = smoothstep(0.0, 0.04, axialDist);
    float farFade = smoothstep(uBeamLength, uBeamLength * 0.25, axialDist);
    float camDist = length(vViewPos);
    float fogArg = uFogDensity * camDist;
    float fogFactor = exp(-(fogArg * fogArg));

    float alpha = fresnel * nearRamp * farFade * fogFactor * uIntensity;
    if (alpha <= 0.002) discard;

    float t = clamp(axialDist / max(0.05, uBeamLength), 0.0, 1.0);
    vec3 col = mix(uColorNear, uColorFar, t);
    gl_FragColor = vec4(col, alpha);
  }
`;

interface TaoCustomUniforms {
  uTaoNeckPos: { value: THREE.Vector3 };
  uTaoNeckSpotStrength: { value: number };
  uPlayerTorchPos: { value: THREE.Vector3 };
  uPlayerTorchDir: { value: THREE.Vector3 };
  uPlayerTorchStrength: { value: number };
}

/**
 * Chains Tao's distinct hood/fin tinting, Out-of-Air throat torch spotlight (zero scene lights!),
 * and extra player-torch directional fill onto Tao's cloned Diver_Body material.
 */
function applyTaoBodyShader(
  mat: THREE.MeshStandardMaterial,
  taoUniforms: TaoCustomUniforms
): void {
  const prevCompile = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey();
  mat.customProgramCacheKey = () => `${prevKey}-tao-v2`;
  mat.onBeforeCompile = (shader, renderer) => {
    prevCompile.call(mat, shader, renderer);
    shader.uniforms.uTaoNeckPos = taoUniforms.uTaoNeckPos;
    shader.uniforms.uTaoNeckSpotStrength = taoUniforms.uTaoNeckSpotStrength;
    shader.uniforms.uPlayerTorchPos = taoUniforms.uPlayerTorchPos;
    shader.uniforms.uPlayerTorchDir = taoUniforms.uPlayerTorchDir;
    shader.uniforms.uPlayerTorchStrength = taoUniforms.uPlayerTorchStrength;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vTaoBindPos;`
      )
      .replace(
        '#include <beginnormal_vertex>',
        `#include <beginnormal_vertex>
vTaoBindPos = position;`
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vTaoBindPos;
uniform vec3 uTaoNeckPos;
uniform float uTaoNeckSpotStrength;
uniform vec3 uPlayerTorchPos;
uniform vec3 uPlayerTorchDir;
uniform float uPlayerTorchStrength;`
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
// Distinct Tao tint: muted petrol-cobalt hood & warm rescue-amber fins
float taoHoodMask = smoothstep( -0.44, -0.58, vTaoBindPos.z );
float taoFinMask = smoothstep( 0.78, 0.96, vTaoBindPos.z );
diffuseColor.rgb = mix( diffuseColor.rgb, diffuseColor.rgb * vec3( 0.78, 1.12, 1.52 ) + vec3( 0.018, 0.048, 0.075 ), taoHoodMask * 0.85 );
diffuseColor.rgb = mix( diffuseColor.rgb, diffuseColor.rgb * vec3( 1.48, 1.20, 0.44 ) + vec3( 0.085, 0.058, 0.012 ), taoFinMask * 0.90 );`
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
// Analytical Out-of-Air neck torch spotlight pool directly on Tao's throat/collar (zero extra lights)
if ( uTaoNeckSpotStrength > 0.001 ) {
  float dNeck = length( vBtlWorldPos - uTaoNeckPos );
  float spotCore = exp( -dNeck * dNeck * 95.0 );
  float spotHalo = exp( -dNeck * dNeck * 18.0 );
  vec3 neckGlow = vec3( 1.0, 0.91, 0.68 ) * ( spotCore * 2.65 + spotHalo * 0.72 ) * uTaoNeckSpotStrength;
  totalEmissiveRadiance += neckGlow;
}
// Subtle player-torch bounce clarity so Tao's silhouette reads unmistakably inside 2m murk
if ( uPlayerTorchStrength > 0.001 ) {
  vec3 pToFrag = vBtlWorldPos - uPlayerTorchPos;
  float pDist = length( pToFrag );
  vec3 pDir = pToFrag / max( pDist, 0.001 );
  float pCone = smoothstep( 0.55, 0.94, dot( pDir, normalize( uPlayerTorchDir ) ) );
  float pAtten = 1.0 / ( 1.0 + 0.35 * pDist * pDist );
  float pFacing = clamp( dot( normalize( vBtlWorldNormal ), -pDir ) * 0.65 + 0.35, 0.0, 1.0 );
  totalEmissiveRadiance += ( diffuseColor.rgb + vec3( 0.03, 0.036, 0.04 ) ) * vec3( 0.98, 0.88, 0.70 )
    * ( pCone * pAtten * pFacing * uPlayerTorchStrength * 0.45 );
}`
      );
  };
}

/**
 * Tao — AI dive partner in Level 2 (Jiudan North).
 * Built as a genuine skinned clone of src/assets/models/cave_diver.glb via SkeletonUtils.clone.
 */
export class BuddyAI {
  public static async create(scene: THREE.Scene): Promise<BuddyAI> {
    const clonedModel = await DiverRig.cloneModel();
    return new BuddyAI(clonedModel, scene);
  }

  public readonly root = new THREE.Group();
  public state: TaoState = 'descending';

  // Articulated skeleton bones from cloned cave_diver.glb
  private readonly torsoPivot: THREE.Bone;
  private readonly headPivot: THREE.Bone;
  private readonly rightShoulder: THREE.Bone;
  private readonly rightElbow: THREE.Bone;
  private readonly leftShoulder: THREE.Bone;
  private readonly leftElbow: THREE.Bone;
  private readonly leftHip: THREE.Bone;
  private readonly leftKnee: THREE.Bone;
  private readonly leftAnkle: THREE.Bone;
  private readonly rightHip: THREE.Bone;
  private readonly rightKnee: THREE.Bone;
  private readonly rightAnkle: THREE.Bone;

  // Anchors on Tao's skeleton
  public readonly harnessGripAnchor = new THREE.Object3D();
  public readonly mouthpieceAnchor = new THREE.Object3D();
  private readonly neckSpotAnchor = new THREE.Object3D();
  private readonly rimLightAnchor = new THREE.Object3D();
  private readonly torchMount = new THREE.Object3D();

  // Tao's torch visuals (no Three.js Light — purely canister + emissive lens + volumetric cone)
  private readonly torchLensMat: THREE.MeshStandardMaterial;
  private readonly torchConeMesh: THREE.Mesh;
  private readonly torchConeUniforms: {
    uIntensity: { value: number };
    uBeamLength: { value: number };
    uFogDensity: { value: number };
    uColorNear: { value: THREE.Color };
    uColorFar: { value: THREE.Color };
  };

  // Bright yellow long-hose connecting player's tank to Tao's mouthpiece (1 draw call)
  public readonly longHoseMesh: THREE.Mesh;
  private readonly hoseGeo: THREE.BufferGeometry;
  private readonly hosePosArr: Float32Array;
  private readonly hoseNormArr: Float32Array;
  private readonly hoseControlPts = [
    new THREE.Vector3(),
    new THREE.Vector3(),
    new THREE.Vector3(),
    new THREE.Vector3(),
    new THREE.Vector3(),
  ];
  private readonly hoseCurve: THREE.CatmullRomCurve3;
  public longHoseConnected = false;

  // Shared diver rim/light uniforms for Tao's own cloned materials
  private readonly sharedLightUniforms: SharedDiverLightUniforms = {
    uTorchSpillPos: { value: new THREE.Vector3() },
    uTorchDir: { value: new THREE.Vector3(0, 0, -1) },
    uTorchSpillColor: { value: new THREE.Color(0xffe2b2) },
    uTorchSpillStrength: { value: 0.9 },
    uConsoleSpillPos: { value: new THREE.Vector3() },
    uConsoleSpillStrength: { value: 0.0 },
    uRimLightPos: { value: new THREE.Vector3() },
    uBeamScatterPos: { value: new THREE.Vector3() },
  };

  private readonly taoCustomUniforms: TaoCustomUniforms = {
    uTaoNeckPos: { value: new THREE.Vector3() },
    uTaoNeckSpotStrength: { value: 0.0 },
    uPlayerTorchPos: { value: new THREE.Vector3() },
    uPlayerTorchDir: { value: new THREE.Vector3(0, 0, -1) },
    uPlayerTorchStrength: { value: 1.0 },
  };

  private elapsed = 0;
  private driftElapsed = 0;
  private kickPhase = 0.8;

  // Scratch vectors (zero per-frame heap allocations)
  private readonly tmpA = new THREE.Vector3();
  private readonly tmpB = new THREE.Vector3();
  private readonly tmpC = new THREE.Vector3();
  private readonly tmpTan = new THREE.Vector3();
  private readonly tmpNorm = new THREE.Vector3();
  private readonly tmpBinorm = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpEuler = new THREE.Euler(0, 0, 0, 'YXZ');

  private constructor(model: THREE.Object3D, scene: THREE.Scene) {
    this.root.name = 'BuddyTaoRoot';

    // Bind cloned GLB skin bones
    const bones = {} as Record<DiverBoneName, THREE.Bone>;
    for (const name of BONE_NAMES) {
      const obj = model.getObjectByName(name);
      if (!obj || !(obj as THREE.Bone).isBone) {
        throw new Error(`Cloned cave_diver.glb for Tao is missing bone "${name}"`);
      }
      const b = obj as THREE.Bone;
      b.quaternion.identity();
      b.scale.set(1, 1, 1);
      bones[name] = b;
    }

    this.torsoPivot = bones.TorsoPivot;
    this.headPivot = bones.HeadPivot;
    this.headPivot.position.y += HEAD_RAISE_Y;
    this.headPivot.scale.setScalar(HEAD_SCALE);
    this.rightShoulder = bones.RightShoulder;
    this.rightElbow = bones.RightElbow;
    this.leftShoulder = bones.LeftShoulder;
    this.leftElbow = bones.LeftElbow;
    this.leftHip = bones.LeftHip;
    this.leftKnee = bones.LeftKnee;
    this.leftAnkle = bones.LeftAnkle;
    this.rightHip = bones.RightHip;
    this.rightKnee = bones.RightKnee;
    this.rightAnkle = bones.RightAnkle;

    model.position.set(0, 0, MODEL_HIP_Z);
    this.root.add(model);

    // Apply PBR diver rim shader + subtle Tao visual differentiation (slate-cobalt hood, amber fins, warm steel tanks)
    const tex = getSharedDiverTextures();
    model.traverse((obj) => {
      const mesh = obj as THREE.SkinnedMesh;
      if (!mesh.isMesh) return;
      mesh.frustumCulled = false;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      const mat = mesh.material as THREE.MeshStandardMaterial;
      if (!mat || !mat.isMeshStandardMaterial) return;

      switch (mat.name) {
        case 'Diver_Body':
          applyDiverRimShader(mat, this.sharedLightUniforms, {
            rimHex: 0x628ea0,
            rimStrength: 0.36,
            rimPower: 2.35,
            bodyFill: 0.92,
            spillWeight: 0.45,
            torchSpillWeight: 0.20,
            torchSpecWeight: 0.08,
            warmTintWeight: 0.25,
            spillFloor: 0.0024,
            specWeight: 0.28,
            specPower: 20.0,
            torchRimTint: 0.28,
            bounceWeight: 0.16,
            rimUpBias: 0.15,
          });
          applyTaoBodyShader(mat, this.taoCustomUniforms);
          break;
        case 'Diver_Tanks':
          // Slightly warmer titanium-bronze steel tanks so Tao contrasts with player's silver twinset
          mat.color.set(0x888474);
          mat.metalness = 0.82;
          mat.roughness = 1.0;
          mat.roughnessMap = tex.steelRoughness;
          mat.normalMap = tex.steelNormal;
          mat.normalScale.set(0.85, 0.85);
          mat.needsUpdate = true;
          applyDiverRimShader(mat, this.sharedLightUniforms, {
            rimHex: 0x8da49e,
            rimStrength: 0.22,
            rimPower: 2.9,
            bodyFill: 0.14,
            spillWeight: 0.36,
            torchSpillWeight: 0.32,
            torchSpecWeight: 0.36,
            warmTintWeight: 0.65,
            spillFloor: 0.002,
            specWeight: 0.44,
            specPower: 42.0,
            torchRimTint: 0.45,
            bounceWeight: 0.26,
            rimUpBias: 0.45,
            barrelAxis: new THREE.Vector3(0, 0, 1),
            streakWeight: 0.82,
            streakPower: 38.0,
            metalRefl: 0.50,
          });
          break;
        case 'Diver_TankHardware':
          mat.color.set(0xb0b6b4);
          mat.metalness = 0.86;
          mat.roughness = 0.28;
          mat.normalMap = tex.steelNormal;
          mat.normalScale.set(0.35, 0.35);
          mat.needsUpdate = true;
          applyDiverRimShader(mat, this.sharedLightUniforms, {
            rimHex: 0x8ab0be,
            rimStrength: 0.26,
            rimPower: 2.6,
            bodyFill: 0.18,
            spillWeight: 0.42,
            torchSpillWeight: 0.30,
            torchSpecWeight: 0.40,
            warmTintWeight: 0.60,
            spillFloor: 0.002,
            specWeight: 0.56,
            specPower: 50.0,
            torchRimTint: 0.42,
            bounceWeight: 0.28,
            rimUpBias: 0.35,
            metalRefl: 0.62,
          });
          break;
        case 'Diver_Objects':
          mat.color.set(0x5e6c78);
          mat.metalness = 0.16;
          mat.roughness = 0.80;
          mat.needsUpdate = true;
          applyDiverRimShader(mat, this.sharedLightUniforms, {
            rimHex: 0x5c8090,
            rimStrength: 0.26,
            rimPower: 2.4,
            bodyFill: 0.68,
            spillWeight: 0.42,
            torchSpillWeight: 0.18,
            torchSpecWeight: 0.05,
            warmTintWeight: 0.15,
            spillFloor: 0.0022,
            specWeight: 0.22,
            specPower: 20.0,
            torchRimTint: 0.15,
            bounceWeight: 0.16,
            rimUpBias: 0.30,
          });
          break;
        case 'Diving_Mask':
          mat.color.set(0x7cb6cc);
          applyDiverRimShader(mat, this.sharedLightUniforms, {
            rimHex: 0x8ad0e4,
            rimStrength: 0.45,
            rimPower: 2.2,
            bodyFill: 0.72,
            spillWeight: 0.55,
            torchSpillWeight: 0.32,
            torchSpecWeight: 0.35,
            warmTintWeight: 0.25,
            spillFloor: 0.005,
            specWeight: 0.62,
            specPower: 44.0,
            torchRimTint: 0.25,
          });
          break;
        case 'plastic':
          mat.color.set(0x303840);
          mat.roughness = 0.66;
          applyDiverRimShader(mat, this.sharedLightUniforms, {
            rimHex: 0x567c8e,
            rimStrength: 0.18,
            rimPower: 2.6,
            bodyFill: 0.38,
            spillWeight: 0.35,
            torchSpillWeight: 0.12,
            torchSpecWeight: 0.0,
            warmTintWeight: 0.0,
            spillFloor: 0.0016,
            specWeight: 0.18,
            specPower: 24.0,
            torchRimTint: 0.0,
            bounceWeight: 0.12,
          });
          break;
        default:
          break;
      }
    });

    // Anchors on Tao's skeleton
    this.rimLightAnchor.position.set(0.0, 0.56, -0.34);
    this.torsoPivot.add(this.rimLightAnchor);

    // Left shoulder BCD harness strap where the player's right hand grips Tao during one-handed tow
    this.harnessGripAnchor.position.set(-0.18, 0.14, -0.36);
    this.torsoPivot.add(this.harnessGripAnchor);

    // Mouthpiece & throat/neck spotlight anchor
    this.mouthpieceAnchor.position.set(0.0, -0.24, -0.17);
    this.headPivot.add(this.mouthpieceAnchor);

    this.neckSpotAnchor.position.set(0.0, -0.15, -0.07);
    this.headPivot.add(this.neckSpotAnchor);

    // Tao's right-hand dive torch canister + glowing lens (1 small mesh + 1 volumetric cone = 2 draw calls, 0 lights)
    const taoTorchGroup = new THREE.Group();
    taoTorchGroup.position.set(0.036, -0.006, -0.04);
    taoTorchGroup.scale.setScalar(0.8);
    this.rightElbow.add(taoTorchGroup);

    this.torchLensMat = new THREE.MeshStandardMaterial({
      color: 0xfff4dc,
      roughness: 0.15,
      metalness: 0.0,
      emissive: new THREE.Color(0xfff1c4),
      emissiveIntensity: 4.5,
    });
    const lensGeo = new THREE.CylinderGeometry(0.036, 0.032, 0.14, 12);
    lensGeo.rotateX(Math.PI / 2);
    lensGeo.translate(0, 0, -0.38);
    const torchLensMesh = new THREE.Mesh(lensGeo, this.torchLensMat);
    torchLensMesh.name = 'TaoTorchHead';
    taoTorchGroup.add(torchLensMesh);

    this.torchMount.position.set(0, 0, -0.45);
    taoTorchGroup.add(this.torchMount);

    // Tao's volumetric torch beam cone (scales down tightly when pointing at his own throat!)
    const coneLen = 1.0;
    const coneGeo = new THREE.CylinderGeometry(0.026, 0.24, coneLen, 20, 8, true);
    coneGeo.translate(0, -coneLen * 0.5, 0);
    coneGeo.rotateX(Math.PI / 2);

    this.torchConeUniforms = {
      uIntensity: { value: 0.30 },
      uBeamLength: { value: 1.0 },
      uFogDensity: { value: 0.30 },
      uColorNear: { value: new THREE.Color(0xfff3cc) },
      uColorFar: { value: new THREE.Color(0x887246) },
    };
    const coneMat = new THREE.ShaderMaterial({
      vertexShader: TAO_CONE_VERT,
      fragmentShader: TAO_CONE_FRAG,
      uniforms: this.torchConeUniforms,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.torchConeMesh = new THREE.Mesh(coneGeo, coneMat);
    this.torchConeMesh.name = 'TaoVolumetricTorchCone';
    this.torchConeMesh.frustumCulled = false;
    this.torchConeMesh.renderOrder = 2;
    this.torchMount.add(this.torchConeMesh);

    // Bright yellow long-hose (CatmullRomCurve3 dynamic TubeGeometry updated every frame, 1 draw call)
    this.hoseCurve = new THREE.CatmullRomCurve3(this.hoseControlPts, false, 'centripetal', 0.5);
    const ringVerts = HOSE_RADIAL_SEGS + 1;
    const vertCount = (HOSE_LENGTH_SEGS + 1) * ringVerts;
    this.hosePosArr = new Float32Array(vertCount * 3);
    this.hoseNormArr = new Float32Array(vertCount * 3);
    const hoseIndices: number[] = [];
    for (let r = 0; r < HOSE_LENGTH_SEGS; r++) {
      for (let c = 0; c < HOSE_RADIAL_SEGS; c++) {
        const a = r * ringVerts + c;
        const b = (r + 1) * ringVerts + c;
        const cIdx = r * ringVerts + (c + 1);
        const d = (r + 1) * ringVerts + (c + 1);
        hoseIndices.push(a, b, cIdx, b, d, cIdx);
      }
    }
    this.hoseGeo = new THREE.BufferGeometry();
    this.hoseGeo.setAttribute('position', new THREE.BufferAttribute(this.hosePosArr, 3));
    this.hoseGeo.setAttribute('normal', new THREE.BufferAttribute(this.hoseNormArr, 3));
    this.hoseGeo.setIndex(hoseIndices);

    const hoseMat = new THREE.MeshStandardMaterial({
      color: 0xffd61a,
      roughness: 0.36,
      metalness: 0.04,
      emissive: new THREE.Color(0x6e5400),
      emissiveIntensity: 0.65,
    });
    this.longHoseMesh = new THREE.Mesh(this.hoseGeo, hoseMat);
    this.longHoseMesh.name = 'YellowLongHose';
    this.longHoseMesh.visible = false;
    this.longHoseMesh.frustumCulled = false;

    scene.add(this.root);
    scene.add(this.longHoseMesh);
  }

  public setState(next: TaoState): void {
    this.state = next;
    if (next === 'drifting_limp') {
      this.driftElapsed = 0;
      this.longHoseConnected = false;
      this.longHoseMesh.visible = false;
    } else if (next === 'towed') {
      this.longHoseConnected = true;
      this.longHoseMesh.visible = true;
    } else if (next === 'gone') {
      this.longHoseConnected = false;
      this.longHoseMesh.visible = false;
      this.root.visible = false;
      return;
    } else {
      this.longHoseConnected = false;
      this.longHoseMesh.visible = false;
    }
    this.root.visible = true;
  }

  public setPose(pos: THREE.Vector3, yaw: number, pitch = 0.15, roll = 0): void {
    this.root.position.copy(pos);
    this.tmpEuler.set(pitch, yaw, roll, 'YXZ');
    this.root.quaternion.setFromEuler(this.tmpEuler);
  }

  public getHarnessGripWorld(out: THREE.Vector3): THREE.Vector3 {
    this.root.updateMatrixWorld(true);
    return this.harnessGripAnchor.getWorldPosition(out);
  }

  public getMouthpieceWorld(out: THREE.Vector3): THREE.Vector3 {
    this.root.updateMatrixWorld(true);
    return this.mouthpieceAnchor.getWorldPosition(out);
  }

  public update(
    dt: number,
    playerRig: DiverRig,
    playerTorchPos: THREE.Vector3,
    playerTorchDir: THREE.Vector3,
    playerTorchStrength: number
  ): void {
    this.elapsed += dt;

    if (this.state === 'gone') {
      this.root.visible = false;
      this.longHoseMesh.visible = false;
      return;
    }
    this.root.visible = true;

    // 1. Animate Tao's skeleton based on scripted state
    if (this.state === 'descending') {
      this.animateDescending(dt);
    } else if (this.state === 'trapped_neck_signal') {
      this.animateTrappedNeckSignal(dt);
    } else if (this.state === 'towed') {
      this.animateTowed(dt);
    } else if (this.state === 'drifting_limp') {
      this.animateDriftingLimp(dt);
    }

    this.root.updateMatrixWorld(true);

    // 2. Sync Tao's shader lighting uniforms (zero new scene lights!)
    this.rimLightAnchor.getWorldPosition(this.sharedLightUniforms.uRimLightPos.value);
    this.sharedLightUniforms.uTorchSpillPos.value.copy(playerTorchPos);
    this.sharedLightUniforms.uTorchDir.value.copy(playerTorchDir).normalize();
    this.sharedLightUniforms.uTorchSpillStrength.value = Math.max(0.45, playerTorchStrength);
    this.sharedLightUniforms.uBeamScatterPos.value
      .copy(playerTorchPos)
      .addScaledVector(playerTorchDir, 1.3);
    this.sharedLightUniforms.uBeamScatterPos.value.y += 0.35;

    this.neckSpotAnchor.getWorldPosition(this.taoCustomUniforms.uTaoNeckPos.value);
    this.taoCustomUniforms.uPlayerTorchPos.value.copy(playerTorchPos);
    this.taoCustomUniforms.uPlayerTorchDir.value.copy(playerTorchDir).normalize();
    this.taoCustomUniforms.uPlayerTorchStrength.value = playerTorchStrength;

    // 3. Update bright yellow long-hose geometry every frame when connected
    if (this.longHoseConnected) {
      this.longHoseMesh.visible = true;
      this.updateLongHoseGeometry(playerRig);
    } else {
      this.longHoseMesh.visible = false;
    }
  }

  private animateDescending(dt: number): void {
    this.kickPhase = (this.kickPhase + dt * 0.55 * Math.PI * 2) % (Math.PI * 2);
    const frog = Math.sin(this.kickPhase);

    this.torsoPivot.rotation.set(0.05, 0, Math.sin(this.elapsed * 0.7) * 0.04);
    this.headPivot.rotation.set(0.55, 0.06, 0);

    // Right arm extends forward holding dive torch down the shaft
    this.rightShoulder.rotation.set(-0.14 + Math.sin(this.elapsed * 0.8) * 0.04, 0.06, 0);
    this.rightElbow.rotation.set(0.06, 0.05, 0);

    // Left arm relaxed near guide line
    this.leftShoulder.rotation.set(-0.18, 0.24, 0);
    this.leftElbow.rotation.set(0.28, -0.22, 0);

    // Calm frog-kick
    const spread = Math.max(0, frog) * 0.45;
    this.leftHip.rotation.set(0.32 + spread * 0.1, -0.05 - spread, -spread * 0.2);
    this.rightHip.rotation.set(0.32 + spread * 0.1, 0.05 + spread, spread * 0.2);
    this.leftKnee.rotation.set(-0.26 - spread * 0.5, 0, 0);
    this.rightKnee.rotation.set(-0.26 - spread * 0.5, 0, 0);
    this.leftAnkle.rotation.set(0.22, -spread * 0.35, 0);
    this.rightAnkle.rotation.set(0.22, spread * 0.35, 0);

    this.taoCustomUniforms.uTaoNeckSpotStrength.value = 0.0;
    this.torchLensMat.emissiveIntensity = 4.2;
    this.torchConeMesh.visible = true;
    this.torchConeMesh.scale.set(1.0, 1.0, 2.8);
    this.torchConeUniforms.uIntensity.value = 0.24;
  }

  /**
   * Out-of-Air Neck Signal under the 393 ft overhang:
   * Right arm bends sharply inward so Tao's torch shines directly across his own throat,
   * illuminating a blazing warm spotlight pool right on his neck/collar while his left arm braces.
   */
  private animateTrappedNeckSignal(dt: number): void {
    this.kickPhase = (this.kickPhase + dt * 1.15 * Math.PI * 2) % (Math.PI * 2);
    const thrash = Math.sin(this.kickPhase);
    const tremor = Math.sin(this.elapsed * 5.2) * 0.02;

    this.torsoPivot.rotation.set(0.08, -0.18 + Math.sin(this.elapsed * 1.5) * 0.04, 0.12);
    // Head lifts slightly back/sideways exposing throat cleanly toward camera & torch
    this.headPivot.rotation.set(0.68, -0.26, -0.10);

    // Right arm bent sharply across front of chest aiming torch canister straight back at his own throat!
    // RightShoulder extends forward-down-out slightly, then RightElbow folds steeply inward toward neck
    this.rightShoulder.rotation.set(-0.42 + tremor, 0.48 + Math.sin(this.elapsed * 2.4) * 0.035, -0.25);
    this.rightElbow.rotation.set(0.72 + tremor, 2.02, 0.18);

    // Left arm bracing/clutching desperately near throat / rock overhang
    this.leftShoulder.rotation.set(0.28 + Math.sin(this.elapsed * 1.6) * 0.05, 0.65, -0.15);
    this.leftElbow.rotation.set(0.55, -0.45, 0);

    // Distressed flutter-kick (~1.15 Hz) trying to stay clear under overhang
    this.leftHip.rotation.set(0.45 + thrash * 0.20, -0.08, 0);
    this.rightHip.rotation.set(0.45 - thrash * 0.20, 0.08, 0);
    this.leftKnee.rotation.set(-0.18 - Math.max(0, -thrash) * 0.22, 0, 0);
    this.rightKnee.rotation.set(-0.18 - Math.max(0, thrash) * 0.22, 0, 0);
    this.leftAnkle.rotation.set(0.36 + thrash * 0.17, 0, 0);
    this.rightAnkle.rotation.set(0.36 - thrash * 0.17, 0, 0);

    // Strong blazing throat spotlight + tight short beam cone striking right onto Tao's neck
    const pulse = 0.88 + 0.12 * Math.sin(this.elapsed * 8.5);
    this.taoCustomUniforms.uTaoNeckSpotStrength.value = 1.15 * pulse;
    this.torchLensMat.emissiveIntensity = 5.2;
    this.torchConeMesh.visible = true;
    this.torchConeMesh.scale.set(0.55, 0.55, 0.42);
    this.torchConeUniforms.uIntensity.value = 0.42;
  }

  /**
   * One-handed buddy tow pose: Tao glides close beside the player breathing off the bright yellow
   * long-hose, his own torch still angled across his throat/collar (Out-of-Air posture) while weak
   * labored kicks assist the ascent.
   */
  private animateTowed(dt: number): void {
    this.kickPhase = (this.kickPhase + dt * 0.82 * Math.PI * 2) % (Math.PI * 2);
    const weakKick = Math.sin(this.kickPhase) * 0.16;
    const breathSway = Math.sin(this.elapsed * 1.8) * 0.025;

    this.torsoPivot.rotation.set(0.06 + breathSway, -0.22, 0.08);
    // Head turned slightly toward player & camera so mouthpiece + yellow hose + throat torch spot all read clearly!
    this.headPivot.rotation.set(0.62, -0.34, -0.06);

    // Right arm still angled inward shining his torch across his own throat/collar
    this.rightShoulder.rotation.set(-0.38, 0.46 + Math.sin(this.elapsed * 2.0) * 0.025, -0.22);
    this.rightElbow.rotation.set(0.68, 1.98, 0.16);

    // Left arm tucked forward near his chest/regulator hose
    this.leftShoulder.rotation.set(-0.22, -0.35, 0.12);
    this.leftElbow.rotation.set(0.64, -0.68, 0);

    // Weak sluggish fin flutter
    this.leftHip.rotation.set(0.46 + weakKick, -0.08, 0);
    this.rightHip.rotation.set(0.46 - weakKick, 0.08, 0);
    this.leftKnee.rotation.set(-0.22, 0, 0);
    this.rightKnee.rotation.set(-0.26, 0, 0);
    this.leftAnkle.rotation.set(0.34, 0, 0);
    this.rightAnkle.rotation.set(0.34, 0, 0);

    this.taoCustomUniforms.uTaoNeckSpotStrength.value = 0.95;
    this.torchLensMat.emissiveIntensity = 4.6;
    this.torchConeMesh.visible = true;
    this.torchConeMesh.scale.set(0.55, 0.55, 0.40);
    this.torchConeUniforms.uIntensity.value = 0.36;
  }

  /**
   * 296 ft Silent Drift: hypercapnia knocks Tao unconscious.
   * Arms drop completely slack, head droops, fins stop kicking, and he silently floats
   * straight up (+Y) out of frame into murky darkness. No sound sting.
   */
  private animateDriftingLimp(dt: number): void {
    this.driftElapsed += dt;

    // Silent upward buoyant drift (+Y) with slow eerie unconscious roll
    this.root.position.y += 0.38 * dt;
    this.root.rotation.z += 0.09 * dt;

    // Completely limp, lifeless posture: head hangs slack, arms droop loosely downward, fins motionless
    this.torsoPivot.rotation.set(-0.18, 0.08, 0.12);
    this.headPivot.rotation.set(-0.28, 0.18, 0.14);

    // Both arms hanging dead slack downward
    this.rightShoulder.rotation.set(-0.92 + Math.sin(this.elapsed * 0.5) * 0.04, -0.24, 0.18);
    this.rightElbow.rotation.set(0.32, -0.10, 0);
    this.leftShoulder.rotation.set(-0.88 + Math.cos(this.elapsed * 0.45) * 0.04, 0.28, -0.18);
    this.leftElbow.rotation.set(0.30, 0.12, 0);

    // Fins completely stopped & dangling
    this.leftHip.rotation.set(0.72, -0.14, 0);
    this.rightHip.rotation.set(0.78, 0.16, 0);
    this.leftKnee.rotation.set(-0.20, 0, 0);
    this.rightKnee.rotation.set(-0.26, 0, 0);
    this.leftAnkle.rotation.set(0.48, 0, 0);
    this.rightAnkle.rotation.set(0.50, 0, 0);

    // Dim dangling torch pointing loosely downward — no more neck signal
    this.taoCustomUniforms.uTaoNeckSpotStrength.value = 0.0;
    this.torchLensMat.emissiveIntensity = 1.6;
    this.torchConeMesh.visible = true;
    this.torchConeMesh.scale.set(0.7, 0.7, 1.35);
    this.torchConeUniforms.uIntensity.value = 0.14;
  }

  /**
   * Rebuilds the bright yellow long-hose TubeGeometry in-place every frame
   * along a smooth 5-point CatmullRomCurve3 from player's tank/regulator to Tao's mouthpiece.
   */
  private updateLongHoseGeometry(playerRig: DiverRig): void {
    playerRig.longHoseOriginAnchor.getWorldPosition(this.hoseControlPts[0]!);
    this.mouthpieceAnchor.getWorldPosition(this.hoseControlPts[4]!);

    // Player right-shoulder vector for natural hose routing off the right first-stage turret
    playerRig.root.getWorldQuaternion(this.tmpQuat);
    this.tmpA.set(1, 0, 0).applyQuaternion(this.tmpQuat);  // player right
    this.tmpB.set(0, 1, 0).applyQuaternion(this.tmpQuat);  // player up
    this.tmpC.set(0, 0, -1).applyQuaternion(this.tmpQuat); // player forward

    // P1: exits player's right first-stage turret sweeping cleanly over right shoulder/chest
    this.hoseControlPts[1]!
      .copy(this.hoseControlPts[0]!)
      .addScaledVector(this.tmpA, 0.22)
      .addScaledVector(this.tmpB, 0.06)
      .addScaledVector(this.tmpC, 0.22);

    // P2: visible mid-span catenary loop curving gracefully between both divers (slight water sway)
    const sway = Math.sin(this.elapsed * 2.1) * 0.025;
    this.hoseControlPts[2]!
      .lerpVectors(this.hoseControlPts[0]!, this.hoseControlPts[4]!, 0.52)
      .addScaledVector(this.tmpA, 0.14)
      .addScaledVector(this.tmpB, -0.14 + sway);

    // P3: approaches Tao's mouthpiece from his right side
    this.hoseControlPts[3]!
      .lerpVectors(this.hoseControlPts[2]!, this.hoseControlPts[4]!, 0.62)
      .addScaledVector(this.tmpB, -0.05);

    const ringVerts = HOSE_RADIAL_SEGS + 1;
    for (let i = 0; i <= HOSE_LENGTH_SEGS; i++) {
      const t = i / HOSE_LENGTH_SEGS;
      this.hoseCurve.getPoint(t, this.tmpA);
      this.hoseCurve.getTangent(t, this.tmpTan).normalize();

      this.tmpB.set(0, 1, 0);
      if (Math.abs(this.tmpTan.dot(this.tmpB)) > 0.9) {
        this.tmpB.set(1, 0, 0);
      }
      this.tmpNorm.crossVectors(this.tmpTan, this.tmpB).normalize();
      this.tmpBinorm.crossVectors(this.tmpTan, this.tmpNorm).normalize();

      for (let c = 0; c <= HOSE_RADIAL_SEGS; c++) {
        const ang = (c / HOSE_RADIAL_SEGS) * Math.PI * 2;
        const cosA = Math.cos(ang);
        const sinA = Math.sin(ang);

        const nx = this.tmpNorm.x * cosA + this.tmpBinorm.x * sinA;
        const ny = this.tmpNorm.y * cosA + this.tmpBinorm.y * sinA;
        const nz = this.tmpNorm.z * cosA + this.tmpBinorm.z * sinA;

        const vIdx = (i * ringVerts + c) * 3;
        this.hosePosArr[vIdx] = this.tmpA.x + nx * HOSE_RADIUS;
        this.hosePosArr[vIdx + 1] = this.tmpA.y + ny * HOSE_RADIUS;
        this.hosePosArr[vIdx + 2] = this.tmpA.z + nz * HOSE_RADIUS;

        this.hoseNormArr[vIdx] = nx;
        this.hoseNormArr[vIdx + 1] = ny;
        this.hoseNormArr[vIdx + 2] = nz;
      }
    }

    (this.hoseGeo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
    (this.hoseGeo.getAttribute('normal') as THREE.BufferAttribute).needsUpdate = true;
  }

  public dispose(): void {
    this.hoseGeo.dispose();
    (this.longHoseMesh.material as THREE.Material).dispose();
    this.torchConeMesh.geometry.dispose();
    (this.torchConeMesh.material as THREE.Material).dispose();
    this.torchLensMat.dispose();
  }
}
