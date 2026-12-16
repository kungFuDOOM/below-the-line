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
  // Strip unused attributes if any differ across primitives, keeping position + normal + uv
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

  // Fin tip world trackers (for Milestone 2 SiltSystem compatibility)
  private readonly leftFinTipNode = new THREE.Object3D();
  private readonly rightFinTipNode = new THREE.Object3D();
  public readonly leftFinTipWorld = new THREE.Vector3();
  public readonly rightFinTipWorld = new THREE.Vector3();

  constructor() {
    this.root.name = 'DiverRoot';

    // Shared PBR materials
    const neopreneMat = new THREE.MeshStandardMaterial({
      color: 0x20262c,
      roughness: 0.82,
      metalness: 0.05,
    });

    const harnessMat = new THREE.MeshStandardMaterial({
      color: 0x2a3037,
      roughness: 0.84,
      metalness: 0.1,
    });

    const steelMat = new THREE.MeshStandardMaterial({
      color: 0xbac3ca,
      roughness: 0.35,
      metalness: 0.9,
    });

    const darkMetalMat = new THREE.MeshStandardMaterial({
      color: 0x262a2e,
      roughness: 0.45,
      metalness: 0.72,
    });

    const maskGlassMat = new THREE.MeshStandardMaterial({
      color: 0x3b5866,
      roughness: 0.14,
      metalness: 0.2,
      emissive: new THREE.Color(0x234452),
      emissiveIntensity: 0.32,
    });

    this.torchLensMaterial = new THREE.MeshStandardMaterial({
      color: 0xfff3d8,
      roughness: 0.15,
      metalness: 0.0,
      emissive: new THREE.Color(0xfff0cc),
      emissiveIntensity: 3.2,
    });

    this.backupLensMaterial = new THREE.MeshStandardMaterial({
      color: 0xd8e4f0,
      roughness: 0.2,
      metalness: 0.0,
      emissive: new THREE.Color(0xb8d4f0),
      emissiveIntensity: 0.12,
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
      bakeGeo(new THREE.SphereGeometry(0.092, 10, 8), [-0.20, -0.01, -0.28], undefined, [1.0, 0.86, 1.05]),
      bakeGeo(new THREE.SphereGeometry(0.092, 10, 8), [0.20, -0.01, -0.28], undefined, [1.0, 0.86, 1.05]),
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
      // Left & right brushed steel cylinders
      bakeGeo(new THREE.CylinderGeometry(0.088, 0.088, 0.50, 18), [-0.106, 0.215, 0.03], [Math.PI / 2, 0, 0]),
      bakeGeo(new THREE.CylinderGeometry(0.088, 0.088, 0.50, 18), [0.106, 0.215, 0.03], [Math.PI / 2, 0, 0]),
      // Rounded cylinder crown domes
      bakeGeo(new THREE.SphereGeometry(0.088, 14, 10), [-0.106, 0.215, -0.22], undefined, [1, 1, 0.68]),
      bakeGeo(new THREE.SphereGeometry(0.088, 14, 10), [0.106, 0.215, -0.22], undefined, [1, 1, 0.68]),
      // Tank isolation bands
      bakeGeo(new THREE.BoxGeometry(0.39, 0.035, 0.038), [0, 0.215, -0.10]),
      bakeGeo(new THREE.BoxGeometry(0.39, 0.035, 0.038), [0, 0.215, 0.15]),
      // Twin valve pillars + center isolation manifold crossbar
      bakeGeo(new THREE.CylinderGeometry(0.022, 0.026, 0.09, 10), [-0.106, 0.215, -0.295], [Math.PI / 2, 0, 0]),
      bakeGeo(new THREE.CylinderGeometry(0.022, 0.026, 0.09, 10), [0.106, 0.215, -0.295], [Math.PI / 2, 0, 0]),
      bakeGeo(new THREE.CylinderGeometry(0.015, 0.015, 0.22, 8), [0, 0.215, -0.315], [0, 0, Math.PI / 2]),
      // Valve handwheels & center isolator knob
      bakeGeo(new THREE.CylinderGeometry(0.026, 0.026, 0.025, 10), [-0.16, 0.215, -0.315], [0, 0, Math.PI / 2]),
      bakeGeo(new THREE.CylinderGeometry(0.026, 0.026, 0.025, 10), [0.16, 0.215, -0.315], [0, 0, Math.PI / 2]),
      bakeGeo(new THREE.CylinderGeometry(0.022, 0.022, 0.032, 10), [0, 0.255, -0.315]),
      // First-stage regulator turret
      bakeGeo(new THREE.CylinderGeometry(0.028, 0.028, 0.065, 10), [0.06, 0.23, -0.33], [Math.PI / 2, 0, 0]),
      // Chest D-rings
      bakeGeo(new THREE.TorusGeometry(0.022, 0.0045, 6, 12), [-0.13, -0.115, -0.22], [Math.PI / 2, 0, 0]),
      bakeGeo(new THREE.TorusGeometry(0.022, 0.0045, 6, 12), [0.13, -0.115, -0.22], [Math.PI / 2, 0, 0]),
    ]);
    const twinTankMesh = new THREE.Mesh(twinTankGeo, steelMat);
    twinTankMesh.castShadow = true;
    twinTankMesh.receiveShadow = true;
    this.torsoPivot.add(twinTankMesh);

    // Back-tank PSI LED bar housing + mount between cylinders
    const psiHousing = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.03, 0.34), darkMetalMat);
    psiHousing.position.set(0, 0.285, 0.02);
    psiHousing.rotation.x = -0.24; // angled toward third-person camera behind diver
    this.torsoPivot.add(psiHousing);

    this.psiStripMount.position.set(0, 0.303, 0.024);
    this.psiStripMount.rotation.x = -0.24;
    this.torsoPivot.add(this.psiStripMount);

    // Personal rim light mount near back-tank LED (rims tanks, hood, torso & legs within 2.2m)
    this.rimLightMount.position.set(0.08, 0.44, 0.34);
    this.torsoPivot.add(this.rimLightMount);

    // --- 2. HEAD (Hood + Mask + Regulator Mouthpiece + Dim Backup Light) ---
    this.headPivot.name = 'HeadPivot';
    this.headPivot.position.set(0, 0.045, -0.45);
    this.torsoPivot.add(this.headPivot);

    const hoodGeo = mergeParts([
      bakeGeo(new THREE.SphereGeometry(0.115, 14, 12), [0, 0.015, -0.105], undefined, [0.95, 1.0, 1.12]),
      // Chin/jaw contour under hood
      bakeGeo(new THREE.SphereGeometry(0.075, 10, 8), [0, -0.05, -0.145], undefined, [0.95, 0.85, 1.0]),
    ]);
    const hoodMesh = new THREE.Mesh(hoodGeo, neopreneMat);
    hoodMesh.castShadow = true;
    hoodMesh.receiveShadow = true;
    this.headPivot.add(hoodMesh);

    // Mask frame + regulator second-stage housing + backup light casing
    const headGearGeo = mergeParts([
      // Mask silicone frame & side strap
      bakeGeo(new THREE.BoxGeometry(0.155, 0.088, 0.042), [0, 0.02, -0.205], [-0.12, 0, 0]),
      bakeGeo(new THREE.TorusGeometry(0.112, 0.012, 6, 16), [0, 0.025, -0.10], [Math.PI / 2, 0, 0]),
      // Regulator mouthpiece body
      bakeGeo(new THREE.CylinderGeometry(0.036, 0.036, 0.048, 12), [0, -0.055, -0.22], [Math.PI / 2, 0, 0]),
      // Exhaust tee wings on regulator
      bakeGeo(new THREE.BoxGeometry(0.11, 0.022, 0.024), [0, -0.068, -0.215]),
      // Left temple backup torch body
      bakeGeo(new THREE.CylinderGeometry(0.016, 0.016, 0.095, 8), [-0.112, 0.048, -0.13], [Math.PI / 2, 0, 0]),
    ]);
    const headGearMesh = new THREE.Mesh(headGearGeo, darkMetalMat);
    headGearMesh.castShadow = true;
    this.headPivot.add(headGearMesh);

    // Glass dive mask lens
    const maskGlassMesh = new THREE.Mesh(new THREE.BoxGeometry(0.136, 0.066, 0.014), maskGlassMat);
    maskGlassMesh.position.set(0, 0.02, -0.224);
    maskGlassMesh.rotation.x = -0.12;
    this.headPivot.add(maskGlassMesh);

    // Dim backup LED lens on left temple
    const backupLensMesh = new THREE.Mesh(
      new THREE.CylinderGeometry(0.014, 0.014, 0.008, 10),
      this.backupLensMaterial
    );
    backupLensMesh.rotation.x = Math.PI / 2;
    backupLensMesh.position.set(-0.112, 0.048, -0.18);
    this.headPivot.add(backupLensMesh);

    this.backupLightMount.position.set(-0.112, 0.048, -0.195);
    this.headPivot.add(this.backupLightMount);

    // Mouthpiece exhaust bubble emitter anchor
    this.mouthpieceEmitter.position.set(0, -0.075, -0.235);
    this.headPivot.add(this.mouthpieceEmitter);

    // --- 3. RIGHT ARM -> FOREARM -> DIVE TORCH ---
    this.rightShoulder.name = 'RightShoulder';
    this.rightShoulder.position.set(0.22, -0.02, -0.29);
    this.torsoPivot.add(this.rightShoulder);

    const upperArmGeo = bakeGeo(
      new THREE.CapsuleGeometry(0.052, 0.20, 5, 10),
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
      bakeGeo(new THREE.CapsuleGeometry(0.044, 0.19, 5, 10), [0, 0, -0.13], [Math.PI / 2, 0, 0]),
      // Neoprene glove
      bakeGeo(new THREE.BoxGeometry(0.068, 0.048, 0.095), [0, -0.005, -0.285]),
    ]);
    const rightForearmMesh = new THREE.Mesh(rightForearmGeo, neopreneMat);
    rightForearmMesh.castShadow = true;
    this.rightElbow.add(rightForearmMesh);

    // Heavy 1970s cylindrical dive torch held in right hand
    const torchGeo = mergeParts([
      bakeGeo(new THREE.CylinderGeometry(0.032, 0.030, 0.18, 12), [0, -0.01, -0.34], [Math.PI / 2, 0, 0]),
      // Flared bezel head
      bakeGeo(new THREE.CylinderGeometry(0.046, 0.034, 0.065, 14), [0, -0.01, -0.45], [Math.PI / 2, 0, 0]),
      // Goodman/carry handle grip
      bakeGeo(new THREE.BoxGeometry(0.024, 0.042, 0.08), [0, 0.032, -0.33]),
    ]);
    const torchBodyMesh = new THREE.Mesh(torchGeo, darkMetalMat);
    torchBodyMesh.castShadow = true;
    this.rightElbow.add(torchBodyMesh);

    const torchLensMesh = new THREE.Mesh(
      new THREE.CylinderGeometry(0.041, 0.041, 0.01, 14),
      this.torchLensMaterial
    );
    torchLensMesh.rotation.x = Math.PI / 2;
    torchLensMesh.position.set(0, -0.01, -0.482);
    this.rightElbow.add(torchLensMesh);

    this.torchMount.position.set(0, -0.01, -0.495);
    this.rightElbow.add(this.torchMount);

    // --- 4. LEFT ARM -> FOREARM -> WRIST CONSOLE ---
    this.leftShoulder.name = 'LeftShoulder';
    this.leftShoulder.position.set(-0.22, -0.02, -0.29);
    this.torsoPivot.add(this.leftShoulder);

    const leftUpperMesh = new THREE.Mesh(upperArmGeo, neopreneMat);
    leftUpperMesh.castShadow = true;
    this.leftShoulder.add(leftUpperMesh);

    this.leftElbow.name = 'LeftElbow';
    this.leftElbow.position.set(0, 0, -0.28);
    this.leftShoulder.add(this.leftElbow);

    const leftForearmGeo = mergeParts([
      bakeGeo(new THREE.CapsuleGeometry(0.044, 0.19, 5, 10), [0, 0, -0.13], [Math.PI / 2, 0, 0]),
      // Neoprene glove
      bakeGeo(new THREE.BoxGeometry(0.068, 0.048, 0.095), [0, -0.005, -0.285]),
    ]);
    const leftForearmMesh = new THREE.Mesh(leftForearmGeo, neopreneMat);
    leftForearmMesh.castShadow = true;
    this.leftElbow.add(leftForearmMesh);

    // Rugged 1973 analog wrist console mounted on dorsal wrist (+Y face)
    this.wristConsoleGroup.name = 'WristConsole';
    this.wristConsoleGroup.position.set(0.0, 0.048, -0.205);
    this.leftElbow.add(this.wristConsoleGroup);

    const consoleHousingGeo = mergeParts([
      bakeGeo(new THREE.BoxGeometry(0.138, 0.024, 0.138), [0, 0, 0]),
      // Wrist straps wrapping around forearm
      bakeGeo(new THREE.BoxGeometry(0.105, 0.092, 0.022), [0, -0.046, -0.04]),
      bakeGeo(new THREE.BoxGeometry(0.105, 0.092, 0.022), [0, -0.046, 0.04]),
    ]);
    const consoleHousingMesh = new THREE.Mesh(consoleHousingGeo, darkMetalMat);
    consoleHousingMesh.castShadow = true;
    this.wristConsoleGroup.add(consoleHousingMesh);

    // 1:1 planar display face pointing along +Y (top = -Z, right = +X)
    const displayGeo = new THREE.PlaneGeometry(0.124, 0.124);
    displayGeo.rotateX(-Math.PI / 2);
    this.wristDisplayMesh = new THREE.Mesh(displayGeo, this.wristDisplayMaterial);
    this.wristDisplayMesh.position.y = 0.013;
    this.wristConsoleGroup.add(this.wristDisplayMesh);

    // WristZoom camera target exactly 0.45m along console face normal (+Y)
    this.wristCameraAnchor.position.set(0, 0.45, 0);
    this.wristConsoleGroup.add(this.wristCameraAnchor);
    this.wristLookAnchor.position.set(0, 0.01, 0);
    this.wristConsoleGroup.add(this.wristLookAnchor);

    // --- 5. LEGS -> SHINS -> TECHNICAL JET FINS ---
    const thighGeo = bakeGeo(
      new THREE.CapsuleGeometry(0.072, 0.28, 6, 12),
      [0, 0, 0.20],
      [Math.PI / 2, 0, 0]
    );
    const shinGeo = mergeParts([
      bakeGeo(new THREE.CapsuleGeometry(0.056, 0.27, 6, 10), [0, 0, 0.19], [Math.PI / 2, 0, 0]),
      // Neoprene dive boot ankle
      bakeGeo(new THREE.BoxGeometry(0.092, 0.105, 0.14), [0, -0.015, 0.39]),
    ]);
    // Tapered technical scuba jet-fin with side ribs
    const finGeo = mergeParts([
      // Foot pocket
      bakeGeo(new THREE.BoxGeometry(0.108, 0.068, 0.15), [0, -0.005, 0.06]),
      // Wide flexible rubber blade
      bakeGeo(new THREE.BoxGeometry(0.205, 0.012, 0.36), [0, 0.0, 0.30]),
      // Stiffened side rails
      bakeGeo(new THREE.BoxGeometry(0.02, 0.026, 0.38), [-0.098, 0.004, 0.29]),
      bakeGeo(new THREE.BoxGeometry(0.02, 0.026, 0.38), [0.098, 0.004, 0.29]),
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

    this.leftFinTipNode.position.set(0, 0, 0.48);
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

    this.rightFinTipNode.position.set(0, 0, 0.48);
    this.rightAnkle.add(this.rightFinTipNode);
  }

  public updateWorldTrackers(): void {
    this.leftFinTipNode.getWorldPosition(this.leftFinTipWorld);
    this.rightFinTipNode.getWorldPosition(this.rightFinTipWorld);
  }

  public getWristCameraTargets(
    outCamPos: THREE.Vector3,
    outLookAt: THREE.Vector3
  ): void {
    this.wristCameraAnchor.getWorldPosition(outCamPos);
    this.wristLookAnchor.getWorldPosition(outLookAt);
  }
}
