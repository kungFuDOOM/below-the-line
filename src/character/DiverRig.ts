import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

function bakeGeo(
  geo: THREE.BufferGeometry,
  pos?: [number, number, number],
  rot?: [number, number, number],
  scale?: [number, number, number]
): THREE.BufferGeometry {
  const nonIndexed = geo.index ? geo.toNonIndexed() : geo.clone();
  const mat = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const p = new THREE.Vector3(pos ? pos[0] : 0, pos ? pos[1] : 0, pos ? pos[2] : 0);
  const s = new THREE.Vector3(scale ? scale[0] : 1, scale ? scale[1] : 1, scale ? scale[2] : 1);
  if (rot) {
    q.setFromEuler(new THREE.Euler(rot[0], rot[1], rot[2], 'XYZ'));
  }
  mat.compose(p, q, s);
  nonIndexed.applyMatrix4(mat);
  if (!nonIndexed.getAttribute('uv')) {
    const count = nonIndexed.getAttribute('position').count;
    nonIndexed.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(count * 2), 2));
  }
  geo.dispose();
  return nonIndexed;
}

function mergeParts(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const merged = mergeGeometries(parts, false);
  for (let i = 0; i < parts.length; i++) {
    parts[i]!.dispose();
  }
  if (!merged) {
    throw new Error('Failed to merge diver geometry parts');
  }
  return merged;
}

interface SharedDiverLightUniforms {
  uTorchSpillPos: { value: THREE.Vector3 };
  uTorchSpillColor: { value: THREE.Color };
  uTorchSpillStrength: { value: number };
  uConsoleSpillPos: { value: THREE.Vector3 };
  uConsoleSpillStrength: { value: number };
}

/**
 * Adds a cheap, zero-extra-light underwater fresnel rim + local torch/console spill
 * directly into MeshStandardMaterial's totalEmissiveRadiance (respects ACES + FogExp2).
 */
function applyDiverRimShader(
  mat: THREE.MeshStandardMaterial,
  shared: SharedDiverLightUniforms,
  rimHex: number,
  rimStrength: number,
  rimPower: number,
  spillWeight: number
): void {
  const rimColor = new THREE.Color(rimHex);
  mat.customProgramCacheKey = () => 'btl-diver-rim-v1';
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uRimColor = { value: rimColor };
    shader.uniforms.uRimStrength = { value: rimStrength };
    shader.uniforms.uRimPower = { value: rimPower };
    shader.uniforms.uSpillWeight = { value: spillWeight };
    shader.uniforms.uTorchSpillPos = shared.uTorchSpillPos;
    shader.uniforms.uTorchSpillColor = shared.uTorchSpillColor;
    shader.uniforms.uTorchSpillStrength = shared.uTorchSpillStrength;
    shader.uniforms.uConsoleSpillPos = shared.uConsoleSpillPos;
    shader.uniforms.uConsoleSpillStrength = shared.uConsoleSpillStrength;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vBtlWorldPos;
varying vec3 vBtlWorldNormal;`
      )
      .replace(
        '#include <defaultnormal_vertex>',
        `#include <defaultnormal_vertex>
vBtlWorldNormal = normalize( mat3( modelMatrix ) * objectNormal );`
      )
      .replace(
        '#include <project_vertex>',
        `#include <project_vertex>
vBtlWorldPos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;`
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vBtlWorldPos;
varying vec3 vBtlWorldNormal;
uniform vec3 uRimColor;
uniform float uRimStrength;
uniform float uRimPower;
uniform float uSpillWeight;
uniform vec3 uTorchSpillPos;
uniform vec3 uTorchSpillColor;
uniform float uTorchSpillStrength;
uniform vec3 uConsoleSpillPos;
uniform float uConsoleSpillStrength;`
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
vec3 btlViewDir = normalize( vViewPosition );
float btlNdotV = clamp( dot( normalize( normal ), btlViewDir ), 0.0, 1.0 );
float btlFresnel = pow( 1.0 - btlNdotV, uRimPower );
vec3 btlWN = normalize( vBtlWorldNormal );
float btlTopBias = 0.58 + 0.42 * clamp( btlWN.y * 0.65 + 0.35, 0.0, 1.0 );
totalEmissiveRadiance += uRimColor * ( btlFresnel * uRimStrength * btlTopBias );

if ( uTorchSpillStrength > 0.001 ) {
  vec3 toTorch = uTorchSpillPos - vBtlWorldPos;
  float dTorch = length( toTorch );
  vec3 lTorch = toTorch / max( dTorch, 0.001 );
  float ndotlTorch = clamp( dot( btlWN, lTorch ) * 0.72 + 0.28, 0.0, 1.0 );
  float attenTorch = 1.0 / ( 1.0 + 2.8 * dTorch * dTorch );
  float rangeTorch = smoothstep( 1.85, 0.18, dTorch );
  totalEmissiveRadiance += ( diffuseColor.rgb + vec3( 0.035 ) ) * uTorchSpillColor * ( ndotlTorch * attenTorch * rangeTorch * uTorchSpillStrength * uSpillWeight * 1.45 );
}

if ( uConsoleSpillStrength > 0.001 ) {
  vec3 toCon = uConsoleSpillPos - vBtlWorldPos;
  float dCon = length( toCon );
  vec3 lCon = toCon / max( dCon, 0.001 );
  float ndotlCon = clamp( dot( btlWN, lCon ) * 0.68 + 0.32, 0.0, 1.0 );
  float attenCon = 1.0 / ( 1.0 + 14.0 * dCon * dCon );
  float rangeCon = smoothstep( 0.52, 0.05, dCon );
  totalEmissiveRadiance += ( diffuseColor.rgb + vec3( 0.07 ) ) * vec3( 0.60, 0.90, 0.74 ) * ( ndotlCon * attenCon * rangeCon * uConsoleSpillStrength * uSpillWeight * 1.45 );
}`
      );
  };
}

export class DiverRig {
  public readonly root = new THREE.Group();
  public readonly torsoPivot = new THREE.Group();
  public readonly bcdSwellGroup = new THREE.Group();
  public readonly headPivot = new THREE.Group();

  // Articulated arm joints
  public readonly rightShoulder = new THREE.Group();
  public readonly rightElbow = new THREE.Group();
  public readonly leftShoulder = new THREE.Group();
  public readonly leftElbow = new THREE.Group();

  // Articulated leg joints
  public readonly leftHip = new THREE.Group();
  public readonly leftKnee = new THREE.Group();
  public readonly leftAnkle = new THREE.Group();
  public readonly rightHip = new THREE.Group();
  public readonly rightKnee = new THREE.Group();
  public readonly rightAnkle = new THREE.Group();

  // Diegetic & lighting mount anchors
  public readonly psiStripMount = new THREE.Object3D();
  public readonly rimLightMount = new THREE.Object3D();
  public readonly mouthpieceEmitter = new THREE.Object3D();
  public readonly backupLightMount = new THREE.Object3D();
  public readonly torchMount = new THREE.Object3D();
  public readonly wristConsoleGroup = new THREE.Group();
  public readonly wristCameraAnchor = new THREE.Object3D();
  public readonly wristLookAnchor = new THREE.Object3D();

  // Display meshes / materials exposed to DiegeticGearDisplay & AbyssSceneRig
  public readonly wristDisplayMesh: THREE.Mesh;
  public readonly wristDisplayMaterial: THREE.MeshStandardMaterial;
  public readonly torchLensMaterial: THREE.MeshStandardMaterial;
  public readonly backupLensMaterial: THREE.MeshStandardMaterial;

  // Shared shader uniforms for cheap analytical torch/console bounce spill
  private readonly sharedLightUniforms: SharedDiverLightUniforms = {
    uTorchSpillPos: { value: new THREE.Vector3() },
    uTorchSpillColor: { value: new THREE.Color(0xffe2b2) },
    uTorchSpillStrength: { value: 1.0 },
    uConsoleSpillPos: { value: new THREE.Vector3() },
    uConsoleSpillStrength: { value: 0.35 },
  };

  // Local spill source anchors
  private readonly torchSpillAnchor = new THREE.Object3D();
  private readonly consoleSpillAnchor = new THREE.Object3D();

  // Fin tip world trackers (for Milestone 2 SiltSystem compatibility)
  private readonly leftFinTipNode = new THREE.Object3D();
  private readonly rightFinTipNode = new THREE.Object3D();
  public readonly leftFinTipWorld = new THREE.Vector3();
  public readonly rightFinTipWorld = new THREE.Vector3();

  constructor() {
    this.root.name = 'DiverRoot';

    // Shared PBR materials with subtle zero-extra-light underwater fresnel rim + torch/console spill
    const neopreneMat = new THREE.MeshStandardMaterial({
      color: 0x262f38,
      roughness: 0.78,
      metalness: 0.05,
    });
    applyDiverRimShader(neopreneMat, this.sharedLightUniforms, 0x4b7988, 0.30, 2.45, 0.92);

    const harnessMat = new THREE.MeshStandardMaterial({
      color: 0x313b44,
      roughness: 0.74,
      metalness: 0.08,
    });
    applyDiverRimShader(harnessMat, this.sharedLightUniforms, 0x578896, 0.34, 2.40, 0.95);

    const steelMat = new THREE.MeshStandardMaterial({
      color: 0xaab7c0,
      roughness: 0.42,
      metalness: 0.58,
    });
    applyDiverRimShader(steelMat, this.sharedLightUniforms, 0x90bccb, 0.56, 1.85, 1.45);

    const darkMetalMat = new THREE.MeshStandardMaterial({
      color: 0x2c3238,
      roughness: 0.48,
      metalness: 0.52,
    });
    applyDiverRimShader(darkMetalMat, this.sharedLightUniforms, 0x5d8594, 0.38, 2.05, 1.2);

    const maskGlassMat = new THREE.MeshStandardMaterial({
      color: 0x466d7d,
      roughness: 0.14,
      metalness: 0.18,
      emissive: new THREE.Color(0x3a7a8e),
      emissiveIntensity: 0.52,
    });

    this.torchLensMaterial = new THREE.MeshStandardMaterial({
      color: 0xfff3d8,
      roughness: 0.15,
      metalness: 0.0,
      emissive: new THREE.Color(0xfff0cc),
      emissiveIntensity: 3.4,
    });

    this.backupLensMaterial = new THREE.MeshStandardMaterial({
      color: 0xd8e4f0,
      roughness: 0.2,
      metalness: 0.0,
      emissive: new THREE.Color(0xb8d4f0),
      emissiveIntensity: 0.14,
    });

    this.wristDisplayMaterial = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.35,
      metalness: 0.05,
      emissive: new THREE.Color(0xd2ead6),
      emissiveIntensity: 0.65,
    });

    // --- 1. TORSO & PELVIS (horizontal prone trim: forward = -Z, back = +Y) ---
    this.torsoPivot.name = 'TorsoPivot';
    this.root.add(this.torsoPivot);

    const torsoGeo = mergeParts([
      // Sculpted upper chest
      bakeGeo(new THREE.CapsuleGeometry(0.14, 0.22, 6, 12), [0, 0.0, -0.17], [Math.PI / 2, 0, 0], [1.28, 0.76, 1.0]),
      // Left & right deltoid/shoulder contours
      bakeGeo(new THREE.SphereGeometry(0.095, 10, 8), [-0.205, -0.005, -0.28], undefined, [1.0, 0.86, 1.05]),
      bakeGeo(new THREE.SphereGeometry(0.095, 10, 8), [0.205, -0.005, -0.28], undefined, [1.0, 0.86, 1.05]),
      // Mid torso / waist
      bakeGeo(new THREE.CapsuleGeometry(0.125, 0.20, 5, 10), [0, -0.01, 0.06], [Math.PI / 2, 0, 0], [1.14, 0.76, 1.0]),
      // Pelvis / hips
      bakeGeo(new THREE.CapsuleGeometry(0.135, 0.12, 5, 10), [0, -0.015, 0.24], [Math.PI / 2, 0, 0], [1.2, 0.78, 1.0]),
      // Neoprene neck collar
      bakeGeo(new THREE.CylinderGeometry(0.068, 0.082, 0.13, 10), [0, 0.025, -0.39], [Math.PI / 2 - 0.22, 0, 0]),
    ]);
    const torsoMesh = new THREE.Mesh(torsoGeo, neopreneMat);
    torsoMesh.castShadow = true;
    torsoMesh.receiveShadow = true;
    this.torsoPivot.add(torsoMesh);

    // BCD wing + harness straps inside bcdSwellGroup (expands smoothly with breathing)
    this.bcdSwellGroup.name = 'BcdSwellGroup';
    this.torsoPivot.add(this.bcdSwellGroup);

    const bcdGeo = mergeParts([
      // Rear buoyancy wing bladders flanking the twin tanks
      bakeGeo(new THREE.CapsuleGeometry(0.08, 0.36, 5, 10), [-0.15, 0.125, 0.02], [Math.PI / 2, 0, 0], [0.95, 0.62, 1.0]),
      bakeGeo(new THREE.CapsuleGeometry(0.08, 0.36, 5, 10), [0.15, 0.125, 0.02], [Math.PI / 2, 0, 0], [0.95, 0.62, 1.0]),
      // Backplate spine
      bakeGeo(new THREE.BoxGeometry(0.24, 0.04, 0.44), [0, 0.115, 0.0]),
      // Shoulder harness webbing straps
      bakeGeo(new THREE.BoxGeometry(0.048, 0.22, 0.025), [-0.13, 0.01, -0.32], [0.35, 0, 0]),
      bakeGeo(new THREE.BoxGeometry(0.048, 0.22, 0.025), [0.13, 0.01, -0.32], [0.35, 0, 0]),
      bakeGeo(new THREE.BoxGeometry(0.045, 0.025, 0.46), [-0.13, -0.105, -0.07]),
      bakeGeo(new THREE.BoxGeometry(0.045, 0.025, 0.46), [0.13, -0.105, -0.07]),
      // Waist cummerbund / weight belt + side pockets
      bakeGeo(new THREE.BoxGeometry(0.35, 0.20, 0.075), [0, -0.01, 0.14]),
      bakeGeo(new THREE.BoxGeometry(0.06, 0.09, 0.12), [-0.19, -0.02, 0.12]),
      bakeGeo(new THREE.BoxGeometry(0.06, 0.09, 0.12), [0.19, -0.02, 0.12]),
      // Rubber tank boots (rear end of twin cylinders)
      bakeGeo(new THREE.CylinderGeometry(0.093, 0.092, 0.09, 14), [-0.106, 0.215, 0.285], [Math.PI / 2, 0, 0]),
      bakeGeo(new THREE.CylinderGeometry(0.093, 0.092, 0.09, 14), [0.106, 0.215, 0.285], [Math.PI / 2, 0, 0]),
      // Regulator hoses sweeping from first stage over right shoulder
      bakeGeo(
        new THREE.TubeGeometry(
          new THREE.CatmullRomCurve3([
            new THREE.Vector3(0.04, 0.23, -0.29),
            new THREE.Vector3(0.18, 0.19, -0.36),
            new THREE.Vector3(0.19, 0.02, -0.46),
            new THREE.Vector3(0.06, -0.02, -0.60),
          ]),
          14,
          0.012,
          6,
          false
        )
      ),
      bakeGeo(
        new THREE.TubeGeometry(
          new THREE.CatmullRomCurve3([
            new THREE.Vector3(-0.04, 0.23, -0.29),
            new THREE.Vector3(-0.18, 0.18, -0.34),
            new THREE.Vector3(-0.20, 0.03, -0.24),
          ]),
          10,
          0.011,
          6,
          false
        )
      ),
    ]);
    const bcdMesh = new THREE.Mesh(bcdGeo, harnessMat);
    bcdMesh.castShadow = true;
    bcdMesh.receiveShadow = true;
    this.bcdSwellGroup.add(bcdMesh);

    // Twin brushed-steel scuba tanks + stainless bands + manifold + valves + first stage
    const twinTankGeo = mergeParts([
      bakeGeo(new THREE.CylinderGeometry(0.088, 0.088, 0.50, 18), [-0.106, 0.215, 0.03], [Math.PI / 2, 0, 0]),
      bakeGeo(new THREE.CylinderGeometry(0.088, 0.088, 0.50, 18), [0.106, 0.215, 0.03], [Math.PI / 2, 0, 0]),
      bakeGeo(new THREE.SphereGeometry(0.088, 14, 10), [-0.106, 0.215, -0.22], undefined, [1, 1, 0.68]),
      bakeGeo(new THREE.SphereGeometry(0.088, 14, 10), [0.106, 0.215, -0.22], undefined, [1, 1, 0.68]),
      bakeGeo(new THREE.BoxGeometry(0.39, 0.035, 0.038), [0, 0.215, -0.10]),
      bakeGeo(new THREE.BoxGeometry(0.39, 0.035, 0.038), [0, 0.215, 0.15]),
      bakeGeo(new THREE.CylinderGeometry(0.022, 0.026, 0.09, 10), [-0.106, 0.215, -0.295], [Math.PI / 2, 0, 0]),
      bakeGeo(new THREE.CylinderGeometry(0.022, 0.026, 0.09, 10), [0.106, 0.215, -0.295], [Math.PI / 2, 0, 0]),
      bakeGeo(new THREE.CylinderGeometry(0.015, 0.015, 0.22, 8), [0, 0.215, -0.315], [0, 0, Math.PI / 2]),
      bakeGeo(new THREE.CylinderGeometry(0.026, 0.026, 0.025, 10), [-0.16, 0.215, -0.315], [0, 0, Math.PI / 2]),
      bakeGeo(new THREE.CylinderGeometry(0.026, 0.026, 0.025, 10), [0.16, 0.215, -0.315], [0, 0, Math.PI / 2]),
      bakeGeo(new THREE.CylinderGeometry(0.022, 0.022, 0.032, 10), [0, 0.255, -0.315]),
      bakeGeo(new THREE.CylinderGeometry(0.028, 0.028, 0.065, 10), [0.06, 0.23, -0.33], [Math.PI / 2, 0, 0]),
      bakeGeo(new THREE.TorusGeometry(0.022, 0.0045, 6, 12), [-0.13, -0.115, -0.22], [Math.PI / 2, 0, 0]),
      bakeGeo(new THREE.TorusGeometry(0.022, 0.0045, 6, 12), [0.13, -0.115, -0.22], [Math.PI / 2, 0, 0]),
    ]);
    const twinTankMesh = new THREE.Mesh(twinTankGeo, steelMat);
    twinTankMesh.castShadow = true;
    twinTankMesh.receiveShadow = true;
    this.torsoPivot.add(twinTankMesh);

    // Back-tank PSI LED bar housing + mount angled (+X) cleanly toward the 3rd-person camera behind diver
    const psiHousing = new THREE.Mesh(new THREE.BoxGeometry(0.072, 0.030, 0.34), darkMetalMat);
    psiHousing.position.set(0, 0.320, 0.04);
    psiHousing.rotation.x = 0.34;
    this.torsoPivot.add(psiHousing);

    this.psiStripMount.position.set(0, 0.338, 0.046);
    this.psiStripMount.rotation.x = 0.34;
    this.torsoPivot.add(this.psiStripMount);

    // Personal 0.35 / 2.2m rim PointLight sits slightly behind and above the shoulders
    // so it rims twin steel tanks, shoulders, hood, and upper torso cleanly.
    this.rimLightMount.position.set(0.06, 0.56, 0.06);
    this.torsoPivot.add(this.rimLightMount);

    // --- 2. HEAD (Hood + Mask + Regulator Mouthpiece + Dim Backup Light) ---
    this.headPivot.name = 'HeadPivot';
    this.headPivot.position.set(0, 0.045, -0.45);
    this.torsoPivot.add(this.headPivot);

    const hoodGeo = mergeParts([
      bakeGeo(new THREE.SphereGeometry(0.115, 14, 12), [0, 0.015, -0.105], undefined, [0.95, 1.0, 1.12]),
      bakeGeo(new THREE.SphereGeometry(0.075, 10, 8), [0, -0.05, -0.145], undefined, [0.95, 0.85, 1.0]),
    ]);
    const hoodMesh = new THREE.Mesh(hoodGeo, neopreneMat);
    hoodMesh.castShadow = true;
    hoodMesh.receiveShadow = true;
    this.headPivot.add(hoodMesh);

    const headGearGeo = mergeParts([
      bakeGeo(new THREE.BoxGeometry(0.162, 0.090, 0.046), [0, 0.02, -0.205], [-0.12, 0, 0]),
      bakeGeo(new THREE.TorusGeometry(0.112, 0.012, 6, 16), [0, 0.025, -0.10], [Math.PI / 2, 0, 0]),
      bakeGeo(new THREE.CylinderGeometry(0.036, 0.036, 0.048, 12), [0, -0.055, -0.22], [Math.PI / 2, 0, 0]),
      bakeGeo(new THREE.BoxGeometry(0.11, 0.022, 0.024), [0, -0.068, -0.215]),
      bakeGeo(new THREE.CylinderGeometry(0.016, 0.016, 0.095, 8), [-0.112, 0.048, -0.13], [Math.PI / 2, 0, 0]),
    ]);
    const headGearMesh = new THREE.Mesh(headGearGeo, darkMetalMat);
    headGearMesh.castShadow = true;
    this.headPivot.add(headGearMesh);

    // Wrap-around glass dive mask visor (faint emissive readable from 3/4 angles)
    const maskGlassGeo = mergeParts([
      bakeGeo(new THREE.BoxGeometry(0.146, 0.068, 0.018), [0, 0.02, -0.225], [-0.12, 0, 0]),
      // Slight side cheek glass bevels so the mask glints subtly in 3/4 profile
      bakeGeo(new THREE.BoxGeometry(0.020, 0.060, 0.045), [0.075, 0.018, -0.205], [-0.12, 0.35, 0]),
      bakeGeo(new THREE.BoxGeometry(0.020, 0.060, 0.045), [-0.075, 0.018, -0.205], [-0.12, -0.35, 0]),
    ]);
    const maskGlassMesh = new THREE.Mesh(maskGlassGeo, maskGlassMat);
    this.headPivot.add(maskGlassMesh);

    const backupLensMesh = new THREE.Mesh(
      new THREE.CylinderGeometry(0.014, 0.014, 0.008, 10),
      this.backupLensMaterial
    );
    backupLensMesh.rotation.x = Math.PI / 2;
    backupLensMesh.position.set(-0.112, 0.048, -0.18);
    this.headPivot.add(backupLensMesh);

    this.backupLightMount.position.set(-0.112, 0.048, -0.195);
    this.headPivot.add(this.backupLightMount);

    this.mouthpieceEmitter.position.set(0, -0.075, -0.235);
    this.headPivot.add(this.mouthpieceEmitter);

    // --- 3. RIGHT ARM -> FOREARM -> DIVE TORCH ---
    this.rightShoulder.name = 'RightShoulder';
    this.rightShoulder.position.set(0.22, -0.02, -0.29);
    this.torsoPivot.add(this.rightShoulder);

    const upperArmGeo = bakeGeo(
      new THREE.CapsuleGeometry(0.054, 0.20, 5, 10),
      [0, 0, -0.14],
      [Math.PI / 2, 0, 0]
    );
    const rightUpperMesh = new THREE.Mesh(upperArmGeo, neopreneMat);
    rightUpperMesh.castShadow = true;
    this.rightShoulder.add(rightUpperMesh);

    this.rightElbow.name = 'RightElbow';
    this.rightElbow.position.set(0, 0, -0.28);
    this.rightShoulder.add(this.rightElbow);

    const rightForearmGeo = mergeParts([
      bakeGeo(new THREE.CapsuleGeometry(0.046, 0.19, 5, 10), [0, 0, -0.13], [Math.PI / 2, 0, 0]),
      bakeGeo(new THREE.BoxGeometry(0.070, 0.050, 0.095), [0, -0.005, -0.285]),
    ]);
    const rightForearmMesh = new THREE.Mesh(rightForearmGeo, neopreneMat);
    rightForearmMesh.castShadow = true;
    this.rightElbow.add(rightForearmMesh);

    const torchGeo = mergeParts([
      bakeGeo(new THREE.CylinderGeometry(0.032, 0.030, 0.18, 12), [0, -0.01, -0.34], [Math.PI / 2, 0, 0]),
      bakeGeo(new THREE.CylinderGeometry(0.048, 0.034, 0.068, 14), [0, -0.01, -0.45], [Math.PI / 2, 0, 0]),
      bakeGeo(new THREE.BoxGeometry(0.024, 0.042, 0.08), [0, 0.032, -0.33]),
    ]);
    const torchBodyMesh = new THREE.Mesh(torchGeo, darkMetalMat);
    torchBodyMesh.castShadow = true;
    this.rightElbow.add(torchBodyMesh);

    const torchLensMesh = new THREE.Mesh(
      new THREE.CylinderGeometry(0.042, 0.042, 0.01, 14),
      this.torchLensMaterial
    );
    torchLensMesh.rotation.x = Math.PI / 2;
    torchLensMesh.position.set(0, -0.01, -0.484);
    this.rightElbow.add(torchLensMesh);

    this.torchMount.position.set(0, -0.01, -0.498);
    this.rightElbow.add(this.torchMount);

    // Analytical torch spill origin just outside the bezel so warm spill wraps back onto arm & tanks
    this.torchSpillAnchor.position.set(0.02, 0.03, -0.54);
    this.rightElbow.add(this.torchSpillAnchor);

    // --- 4. LEFT ARM -> DETAILED FOREARM & DIVE GLOVE -> WRIST CONSOLE ---
    this.leftShoulder.name = 'LeftShoulder';
    this.leftShoulder.position.set(-0.22, -0.02, -0.29);
    this.torsoPivot.add(this.leftShoulder);

    const leftUpperMesh = new THREE.Mesh(upperArmGeo, neopreneMat);
    leftUpperMesh.castShadow = true;
    this.leftShoulder.add(leftUpperMesh);

    this.leftElbow.name = 'LeftElbow';
    this.leftElbow.position.set(0, 0, -0.28);
    this.leftShoulder.add(this.leftElbow);

    // Sculpted neoprene forearm sleeve + ribbed wrist cuff + contoured dive glove with thumb & fingers
    const leftForearmGeo = mergeParts([
      // Forearm sleeve tapering smoothly from elbow (+0.0) to wrist (-0.23)
      bakeGeo(new THREE.CylinderGeometry(0.048, 0.056, 0.24, 14), [0, -0.002, -0.115], [Math.PI / 2, 0, 0]),
      bakeGeo(new THREE.SphereGeometry(0.055, 10, 8), [0, -0.002, 0.005]),
      // Drysuit / wetsuit wrist-seal cuff ring just behind the glove
      bakeGeo(new THREE.CylinderGeometry(0.053, 0.051, 0.036, 14), [0, -0.002, -0.242], [Math.PI / 2, 0, 0]),
      // Neoprene dive glove palm / back-of-hand
      bakeGeo(new THREE.BoxGeometry(0.092, 0.046, 0.096), [0.002, -0.004, -0.302], [0.04, 0, 0]),
      // Rounded knuckle ridge
      bakeGeo(new THREE.CapsuleGeometry(0.023, 0.068, 5, 10), [0.002, 0.002, -0.348], [0, 0, Math.PI / 2]),
      // Articulated neoprene glove fingers slightly curved forward
      bakeGeo(new THREE.CapsuleGeometry(0.013, 0.062, 4, 8), [-0.030, -0.008, -0.388], [Math.PI / 2 + 0.16, 0, 0.05]),
      bakeGeo(new THREE.CapsuleGeometry(0.0135, 0.070, 4, 8), [-0.009, -0.006, -0.396], [Math.PI / 2 + 0.14, 0, 0.01]),
      bakeGeo(new THREE.CapsuleGeometry(0.0135, 0.066, 4, 8), [0.013, -0.007, -0.393], [Math.PI / 2 + 0.15, 0, -0.02]),
      bakeGeo(new THREE.CapsuleGeometry(0.0115, 0.054, 4, 8), [0.033, -0.010, -0.382], [Math.PI / 2 + 0.18, 0, -0.06]),
      // Opposed thumb on inner (+X) edge of left glove
      bakeGeo(new THREE.CapsuleGeometry(0.015, 0.058, 4, 8), [0.056, -0.012, -0.312], [Math.PI / 2 + 0.12, -0.42, -0.25]),
    ]);
    const leftForearmMesh = new THREE.Mesh(leftForearmGeo, neopreneMat);
    leftForearmMesh.castShadow = true;
    leftForearmMesh.receiveShadow = true;
    this.leftElbow.add(leftForearmMesh);

    // Rugged 1973 analog wrist console mounted on dorsal forearm (+Y face)
    this.wristConsoleGroup.name = 'WristConsole';
    this.wristConsoleGroup.position.set(0.0, 0.052, -0.175);
    this.leftElbow.add(this.wristConsoleGroup);

    const consoleHousingGeo = mergeParts([
      // Main molded rubber/bakelite bezel body
      bakeGeo(new THREE.BoxGeometry(0.136, 0.026, 0.136), [0, 0, 0]),
      // Raised protective bezel bumper lip around dials
      bakeGeo(new THREE.BoxGeometry(0.142, 0.014, 0.010), [0, 0.010, -0.066]),
      bakeGeo(new THREE.BoxGeometry(0.142, 0.014, 0.010), [0, 0.010, 0.066]),
      bakeGeo(new THREE.BoxGeometry(0.010, 0.014, 0.142), [-0.066, 0.010, 0]),
      bakeGeo(new THREE.BoxGeometry(0.010, 0.014, 0.142), [0.066, 0.010, 0]),
      // Two wide ribbed rubber wrist straps wrapping tightly around the forearm
      bakeGeo(new THREE.TorusGeometry(0.056, 0.012, 8, 18), [0, -0.052, -0.044], [0, 0, 0], [1.05, 1.0, 0.85]),
      bakeGeo(new THREE.TorusGeometry(0.057, 0.012, 8, 18), [0, -0.052, 0.044], [0, 0, 0], [1.05, 1.0, 0.85]),
      // Strap anchor lugs bridging console sides down to forearm straps
      bakeGeo(new THREE.BoxGeometry(0.124, 0.024, 0.022), [0, -0.018, -0.044]),
      bakeGeo(new THREE.BoxGeometry(0.124, 0.024, 0.022), [0, -0.018, 0.044]),
      // Excess tucked rubber strap keeper loops on side
      bakeGeo(new THREE.BoxGeometry(0.016, 0.040, 0.024), [0.060, -0.044, -0.044]),
      bakeGeo(new THREE.BoxGeometry(0.016, 0.040, 0.024), [0.060, -0.044, 0.044]),
    ]);
    const consoleHousingMesh = new THREE.Mesh(consoleHousingGeo, darkMetalMat);
    consoleHousingMesh.castShadow = true;
    consoleHousingMesh.receiveShadow = true;
    this.wristConsoleGroup.add(consoleHousingMesh);

    // Brushed steel strap buckles & spring-bar pins (adds tactile metallic gleam in WristZoom)
    const wristBucklesGeo = mergeParts([
      bakeGeo(new THREE.BoxGeometry(0.014, 0.028, 0.026), [0.066, -0.030, -0.044]),
      bakeGeo(new THREE.BoxGeometry(0.014, 0.028, 0.026), [0.066, -0.030, 0.044]),
      bakeGeo(new THREE.BoxGeometry(0.014, 0.028, 0.026), [-0.066, -0.030, -0.044]),
      bakeGeo(new THREE.BoxGeometry(0.014, 0.028, 0.026), [-0.066, -0.030, 0.044]),
      // Side crown knob / depth-reset button
      bakeGeo(new THREE.CylinderGeometry(0.008, 0.008, 0.016, 10), [0.075, 0.002, -0.010], [0, 0, Math.PI / 2]),
    ]);
    const wristBucklesMesh = new THREE.Mesh(wristBucklesGeo, steelMat);
    this.wristConsoleGroup.add(wristBucklesMesh);

    // 1:1 planar display face pointing along +Y (top = -Z toward glove, bottom = +Z toward elbow)
    const displayGeo = new THREE.PlaneGeometry(0.122, 0.122);
    displayGeo.rotateX(-Math.PI / 2);
    this.wristDisplayMesh = new THREE.Mesh(displayGeo, this.wristDisplayMaterial);
    this.wristDisplayMesh.position.y = 0.014;
    this.wristConsoleGroup.add(this.wristDisplayMesh);

    // Analytical phosphor glow origin just above the dial face so forearm, glove & straps glow softly
    this.consoleSpillAnchor.position.set(0, 0.065, -0.02);
    this.wristConsoleGroup.add(this.consoleSpillAnchor);

    // WristZoom camera at 0.45m from console on the outer (-X) shoulder side, completely clear
    // of tanks & regulator hoses, showing the console, rubber wrist straps, steel buckles, forearm & glove.
    this.wristCameraAnchor.position.set(-0.115, 0.388, 0.182);
    this.wristConsoleGroup.add(this.wristCameraAnchor);
    this.wristLookAnchor.position.set(0.012, -0.024, -0.020);
    this.wristConsoleGroup.add(this.wristLookAnchor);

    // --- 5. LEGS -> SHINS -> TECHNICAL JET FINS ---
    const thighGeo = bakeGeo(
      new THREE.CapsuleGeometry(0.074, 0.28, 6, 12),
      [0, 0, 0.20],
      [Math.PI / 2, 0, 0]
    );
    const shinGeo = mergeParts([
      bakeGeo(new THREE.CapsuleGeometry(0.058, 0.27, 6, 10), [0, 0, 0.19], [Math.PI / 2, 0, 0]),
      bakeGeo(new THREE.BoxGeometry(0.094, 0.106, 0.14), [0, -0.015, 0.39]),
    ]);
    const finGeo = mergeParts([
      bakeGeo(new THREE.BoxGeometry(0.112, 0.070, 0.15), [0, -0.005, 0.06]),
      bakeGeo(new THREE.BoxGeometry(0.215, 0.014, 0.38), [0, 0.0, 0.31]),
      bakeGeo(new THREE.BoxGeometry(0.022, 0.028, 0.40), [-0.102, 0.004, 0.30]),
      bakeGeo(new THREE.BoxGeometry(0.022, 0.028, 0.40), [0.102, 0.004, 0.30]),
    ]);

    // Left leg chain
    this.leftHip.name = 'LeftHip';
    this.leftHip.position.set(-0.115, -0.02, 0.29);
    this.root.add(this.leftHip);

    const leftThighMesh = new THREE.Mesh(thighGeo, neopreneMat);
    leftThighMesh.castShadow = true;
    this.leftHip.add(leftThighMesh);

    this.leftKnee.name = 'LeftKnee';
    this.leftKnee.position.set(0, 0, 0.41);
    this.leftHip.add(this.leftKnee);

    const leftShinMesh = new THREE.Mesh(shinGeo, neopreneMat);
    leftShinMesh.castShadow = true;
    this.leftKnee.add(leftShinMesh);

    this.leftAnkle.name = 'LeftAnkle';
    this.leftAnkle.position.set(0, -0.01, 0.41);
    this.leftKnee.add(this.leftAnkle);

    const leftFinMesh = new THREE.Mesh(finGeo, harnessMat);
    leftFinMesh.castShadow = true;
    this.leftAnkle.add(leftFinMesh);

    this.leftFinTipNode.position.set(0, 0, 0.50);
    this.leftAnkle.add(this.leftFinTipNode);

    // Right leg chain
    this.rightHip.name = 'RightHip';
    this.rightHip.position.set(0.115, -0.02, 0.29);
    this.root.add(this.rightHip);

    const rightThighMesh = new THREE.Mesh(thighGeo, neopreneMat);
    rightThighMesh.castShadow = true;
    this.rightHip.add(rightThighMesh);

    this.rightKnee.name = 'RightKnee';
    this.rightKnee.position.set(0, 0, 0.41);
    this.rightHip.add(this.rightKnee);

    const rightShinMesh = new THREE.Mesh(shinGeo, neopreneMat);
    rightShinMesh.castShadow = true;
    this.rightKnee.add(rightShinMesh);

    this.rightAnkle.name = 'RightAnkle';
    this.rightAnkle.position.set(0, -0.01, 0.41);
    this.rightKnee.add(this.rightAnkle);

    const rightFinMesh = new THREE.Mesh(finGeo, harnessMat);
    rightFinMesh.castShadow = true;
    this.rightAnkle.add(rightFinMesh);

    this.rightFinTipNode.position.set(0, 0, 0.50);
    this.rightAnkle.add(this.rightFinTipNode);
  }

  public updateWorldTrackers(): void {
    this.leftFinTipNode.getWorldPosition(this.leftFinTipWorld);
    this.rightFinTipNode.getWorldPosition(this.rightFinTipWorld);
    this.torchSpillAnchor.getWorldPosition(this.sharedLightUniforms.uTorchSpillPos.value);
    this.consoleSpillAnchor.getWorldPosition(this.sharedLightUniforms.uConsoleSpillPos.value);
  }

  public setLocalSpillStrengths(torchSpill: number, consoleSpill: number): void {
    this.sharedLightUniforms.uTorchSpillStrength.value = torchSpill;
    this.sharedLightUniforms.uConsoleSpillStrength.value = consoleSpill;
  }

  public getWristCameraTargets(
    outCamPos: THREE.Vector3,
    outLookAt: THREE.Vector3
  ): void {
    this.wristCameraAnchor.getWorldPosition(outCamPos);
    this.wristLookAnchor.getWorldPosition(outLookAt);
  }
}
