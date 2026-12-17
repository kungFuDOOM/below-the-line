import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import diverModelUrl from '../assets/models/cave_diver.glb?url';
import { getSharedDiverTextures } from './DiverTextures';

function bakeGeo(
  geo: THREE.BufferGeometry,
  pos?: [number, number, number],
  rot?: [number, number, number],
  scale?: [number, number, number],
  uvScale?: [number, number]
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

  // Strip any extra non-shared attributes before merging
  const keep = new Set(['position', 'normal', 'uv']);
  for (const name of Object.keys(nonIndexed.attributes)) {
    if (!keep.has(name)) {
      nonIndexed.deleteAttribute(name);
    }
  }

  if (!nonIndexed.getAttribute('normal')) {
    nonIndexed.computeVertexNormals();
  }
  let uvAttr = nonIndexed.getAttribute('uv') as THREE.BufferAttribute | undefined;
  if (!uvAttr) {
    const count = nonIndexed.getAttribute('position').count;
    uvAttr = new THREE.BufferAttribute(new Float32Array(count * 2), 2);
    nonIndexed.setAttribute('uv', uvAttr);
  } else if (uvScale) {
    const arr = uvAttr.array as Float32Array;
    for (let i = 0; i < arr.length; i += 2) {
      arr[i] = arr[i]! * uvScale[0];
      arr[i + 1] = arr[i + 1]! * uvScale[1];
    }
    uvAttr.needsUpdate = true;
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

/**
 * Builds a rounded beveled rectangular solid centered at origin.
 */
function buildBeveledBlock(
  width: number,
  height: number,
  depth: number,
  cornerRadius: number,
  bevelSize: number,
  bevelSegments = 2,
  curveSegments = 6
): THREE.BufferGeometry {
  const innerW = Math.max(0.002, width - bevelSize * 2);
  const innerD = Math.max(0.002, depth - bevelSize * 2);
  const innerH = Math.max(0.002, height - bevelSize * 2);
  const r = Math.min(cornerRadius, innerW * 0.45, innerD * 0.45);
  const hw = innerW * 0.5;
  const hd = innerD * 0.5;

  const shape = new THREE.Shape();
  shape.moveTo(-hw + r, -hd);
  shape.lineTo(hw - r, -hd);
  shape.quadraticCurveTo(hw, -hd, hw, -hd + r);
  shape.lineTo(hw, hd - r);
  shape.quadraticCurveTo(hw, hd, hw - r, hd);
  shape.lineTo(-hw + r, hd);
  shape.quadraticCurveTo(-hw, hd, -hw, hd - r);
  shape.lineTo(-hw, -hd + r);
  shape.quadraticCurveTo(-hw, -hd, -hw + r, -hd);

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: innerH,
    bevelEnabled: true,
    bevelThickness: bevelSize,
    bevelSize,
    bevelSegments,
    curveSegments,
  });
  // Extrude runs along +Z; rotate so extrusion thickness maps to +Y and center at origin
  geo.rotateX(-Math.PI / 2);
  geo.translate(0, -innerH * 0.5, 0);
  geo.computeVertexNormals();
  return geo;
}

interface SharedDiverLightUniforms {
  uTorchSpillPos: { value: THREE.Vector3 };
  uTorchDir: { value: THREE.Vector3 };
  uTorchSpillColor: { value: THREE.Color };
  uTorchSpillStrength: { value: number };
  uConsoleSpillPos: { value: THREE.Vector3 };
  uConsoleSpillStrength: { value: number };
  uRimLightPos: { value: THREE.Vector3 };
  /** Virtual source for torch-beam backscatter (lit water/particles ahead of & above the diver) */
  uBeamScatterPos: { value: THREE.Vector3 };
}

interface RimShaderOptions {
  rimHex: number;
  rimStrength: number;
  rimPower: number;
  bodyFill: number;
  spillWeight: number;
  specWeight: number;
  specPower: number;
  torchRimTint: number;
  /** Soft warm torch-beam backscatter fill on the diver only (scaled by torch-mode spill strength) */
  bounceWeight?: number;
  /** 0..1: weight Fresnel rim toward upward-facing silhouettes (suppresses lower arcs) */
  rimUpBias?: number;
  /**
   * Object-space long axis for cylinders (twin tanks). Enables lengthwise anisotropic barrel
   * highlight streaks and forces the rounded ends rough so they never pick up point glints.
   */
  barrelAxis?: THREE.Vector3;
  streakWeight?: number;
  streakPower?: number;
  endRoughness?: number;
  /** Soft mid-tone fill on the cylinder ends so they shade like the barrel, not black discs */
  endFill?: number;
  hasRimBoost?: boolean;
  finFlexUniforms?: {
    uFinBend: { value: number };
    uFinTwist: { value: number };
  };
}

/**
 * Adds a zero-extra-light underwater directional rim-fill + soft fresnel silhouette rim +
 * local torch/console bounce spill + optional hydrodynamic blade flex directly into opaque
 * MeshStandardMaterial / MeshPhysicalMaterial (leaves abyss #000000 void untouched).
 */
function applyDiverRimShader(
  mat: THREE.MeshStandardMaterial | THREE.MeshPhysicalMaterial,
  shared: SharedDiverLightUniforms,
  opts: RimShaderOptions
): void {
  const rimColor = new THREE.Color(opts.rimHex);
  const hasFlex = Boolean(opts.finFlexUniforms);
  const hasBoost = Boolean(opts.hasRimBoost);
  const hasAxis = Boolean(opts.barrelAxis);
  const matTag = mat instanceof THREE.MeshPhysicalMaterial ? 'phys' : 'std';
  mat.customProgramCacheKey = () =>
    `btl-diver-rim-v6-${matTag}-${hasFlex ? 'flex' : 'rigid'}${hasBoost ? '-boost' : ''}${hasAxis ? '-axis' : ''}`;

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uBounceWeight = { value: opts.bounceWeight ?? 0 };
    shader.uniforms.uRimUpBias = { value: opts.rimUpBias ?? 0 };
    shader.uniforms.uBeamScatterPos = shared.uBeamScatterPos;
    if (opts.barrelAxis) {
      shader.uniforms.uBtlAxisObj = { value: opts.barrelAxis.clone().normalize() };
      shader.uniforms.uStreakWeight = { value: opts.streakWeight ?? 0.2 };
      shader.uniforms.uStreakPower = { value: opts.streakPower ?? 28.0 };
      shader.uniforms.uEndRoughness = { value: opts.endRoughness ?? 0.95 };
      shader.uniforms.uEndFill = { value: opts.endFill ?? 0 };
    }
    shader.uniforms.uRimColor = { value: rimColor };
    shader.uniforms.uRimStrength = { value: opts.rimStrength };
    shader.uniforms.uRimPower = { value: opts.rimPower };
    shader.uniforms.uBodyFill = { value: opts.bodyFill };
    shader.uniforms.uSpillWeight = { value: opts.spillWeight };
    shader.uniforms.uSpecWeight = { value: opts.specWeight };
    shader.uniforms.uSpecPower = { value: opts.specPower };
    shader.uniforms.uTorchRimTint = { value: opts.torchRimTint };
    shader.uniforms.uTorchSpillPos = shared.uTorchSpillPos;
    shader.uniforms.uTorchDir = shared.uTorchDir;
    shader.uniforms.uTorchSpillColor = shared.uTorchSpillColor;
    shader.uniforms.uTorchSpillStrength = shared.uTorchSpillStrength;
    shader.uniforms.uConsoleSpillPos = shared.uConsoleSpillPos;
    shader.uniforms.uConsoleSpillStrength = shared.uConsoleSpillStrength;
    shader.uniforms.uRimLightPos = shared.uRimLightPos;

    if (opts.finFlexUniforms) {
      shader.uniforms.uFinBend = opts.finFlexUniforms.uFinBend;
      shader.uniforms.uFinTwist = opts.finFlexUniforms.uFinTwist;
    }

    let vert = shader.vertexShader.replace(
      '#include <common>',
      `#include <common>
varying vec3 vBtlWorldPos;
varying vec3 vBtlWorldNormal;
${hasBoost ? 'attribute float aRimBoost;\nvarying float vBtlRimBoost;' : ''}
${hasAxis ? 'uniform vec3 uBtlAxisObj;\nvarying vec3 vBtlAxis;' : ''}
${hasFlex ? 'uniform float uFinBend;\nuniform float uFinTwist;' : ''}`
    );

    if (hasFlex) {
      // Smooth cantilever hydrofoil bend along blade (+Z = 0.18..0.72) with exact analytical normal tilt
      vert = vert
        .replace(
          '#include <beginnormal_vertex>',
          `#include <beginnormal_vertex>
float btlFlexT = clamp( ( position.z - 0.18 ) / 0.54, 0.0, 1.0 );
float btlSlopeY = uFinBend * 0.96 * btlFlexT;
float btlTiltAng = atan( btlSlopeY );
float btlCosA = cos( btlTiltAng );
float btlSinA = sin( btlTiltAng );
objectNormal = normalize( vec3(
  objectNormal.x - uFinTwist * btlFlexT * objectNormal.y * 0.45,
  objectNormal.y * btlCosA + objectNormal.z * btlSinA,
  -objectNormal.y * btlSinA + objectNormal.z * btlCosA
) );`
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
float btlFlexT2 = btlFlexT * btlFlexT;
transformed.y += uFinBend * 0.26 * btlFlexT2 + uFinTwist * transformed.x * btlFlexT * 0.45;
transformed.z -= abs( uFinBend ) * 0.052 * btlFlexT2;`
        );
    }

    // Note: #include <defaultnormal_vertex> runs AFTER <skinnormal_vertex>, and
    // #include <project_vertex> runs AFTER <skinning_vertex>, so both rigid and
    // SkinnedMesh geometries automatically emit exact skinned world pos & normal.
    vert = vert
      .replace(
        '#include <defaultnormal_vertex>',
        `#include <defaultnormal_vertex>
vBtlWorldNormal = normalize( mat3( modelMatrix ) * objectNormal );
${hasBoost ? 'vBtlRimBoost = aRimBoost;' : ''}
${hasAxis ? 'vBtlAxis = normalize( mat3( modelMatrix ) * uBtlAxisObj );' : ''}`
      )
      .replace(
        '#include <project_vertex>',
        `#include <project_vertex>
vBtlWorldPos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;`
      );
    shader.vertexShader = vert;

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vBtlWorldPos;
varying vec3 vBtlWorldNormal;
${hasBoost ? 'varying float vBtlRimBoost;' : ''}
uniform vec3 uRimColor;
uniform float uRimStrength;
uniform float uRimPower;
uniform float uBodyFill;
uniform float uSpillWeight;
uniform float uSpecWeight;
uniform float uSpecPower;
uniform float uTorchRimTint;
uniform vec3 uTorchSpillPos;
uniform vec3 uTorchDir;
uniform vec3 uTorchSpillColor;
uniform float uTorchSpillStrength;
uniform vec3 uConsoleSpillPos;
uniform float uConsoleSpillStrength;
uniform vec3 uRimLightPos;
uniform float uBounceWeight;
uniform float uRimUpBias;
uniform vec3 uBeamScatterPos;
${
  hasAxis
    ? `varying vec3 vBtlAxis;
uniform float uStreakWeight;
uniform float uStreakPower;
uniform float uEndRoughness;
uniform float uEndFill;`
    : ''
}`
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
${
  hasAxis
    ? `// Rounded cylinder ends/shoulders stay rough so the physical rim light never paints glints on them
roughnessFactor = mix( roughnessFactor, uEndRoughness,
  smoothstep( 0.35, 0.80, abs( dot( normalize( vBtlWorldNormal ), normalize( vBtlAxis ) ) ) ) );`
    : ''
}`
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
vec3 btlViewDir = normalize( vViewPosition );
vec3 btlNormView = normalize( normal );
float btlNdotV = clamp( dot( btlNormView, btlViewDir ), 0.0, 1.0 );
float btlFresnel = pow( 1.0 - btlNdotV, uRimPower );
vec3 btlWN = normalize( vBtlWorldNormal );
vec3 btlWorldView = normalize( cameraPosition - vBtlWorldPos );

vec3 btlRimVec = uRimLightPos - vBtlWorldPos;
float btlRimDist = length( btlRimVec );
vec3 btlRimL = btlRimVec / max( btlRimDist, 0.001 );

// Subtle roughness modulation preserving material texture without crushing neoprene silhouette
float btlRoughMod = clamp( 1.12 - roughnessFactor * 0.24, 0.84, 1.08 );
float btlTopBias = 0.60 + 0.40 * clamp( btlWN.y * 0.60 + 0.40, 0.0, 1.0 );

// Torch direction & color tint for subtle cohesive underwater rim
vec3 btlToTorch = uTorchSpillPos - vBtlWorldPos;
float btlTorchDist = length( btlToTorch );
vec3 btlTorchL = btlToTorch / max( btlTorchDist, 0.001 );
float btlTorchAlign = clamp( dot( btlWN, btlTorchL ) * 0.5 + 0.5, 0.0, 1.0 );
float btlBeamAlign = clamp( dot( btlWN, normalize( uTorchDir ) ) * 0.4 + 0.6, 0.0, 1.0 );
float btlWarmMix = clamp( ( btlTorchAlign * 0.65 + btlBeamAlign * 0.35 ) * uTorchRimTint * uTorchSpillStrength, 0.0, 0.72 );
vec3 btlRimTint = mix( uRimColor, mix( uRimColor, uTorchSpillColor, 0.62 ), btlWarmMix );

// Directional wrapped solid-body shading driven by the existing shoulder rim light position
// so dark neoprene legs, torso, gloves, and fins read as opaque 3D solid volume against #000000
float btlWrapRim = clamp( dot( btlWN, btlRimL ) * 0.54 + 0.46, 0.0, 1.0 );
if ( uBodyFill > 0.001 ) {
  float btlRimFillAtten = 1.0 / ( 1.0 + 0.14 * btlRimDist * btlRimDist );
  float btlVolumeCurve = 0.44 + 0.56 * btlNdotV;
  vec3 btlBodyTint = mix( vec3( 0.64, 0.78, 0.86 ), uTorchSpillColor, clamp( uTorchSpillStrength * 0.14, 0.0, 0.18 ) );
  float btlFillBoost = ${hasBoost ? '1.0 + 0.48 * vBtlRimBoost' : '1.0'};
  totalEmissiveRadiance += diffuseColor.rgb * btlBodyTint * ( btlWrapRim * btlTopBias * btlRimFillAtten * btlVolumeCurve * uBodyFill * btlFillBoost );
}

// Soft underwater grazing Fresnel rim separating the silhouette from abyssal black
// (optionally weighted toward upward-facing edges so cylinder ends don't get bright lower arcs)
float btlRimUp = mix( 1.0, smoothstep( -0.35, 0.45, btlWN.y ), uRimUpBias );
totalEmissiveRadiance += btlRimTint * ( btlFresnel * uRimStrength * btlTopBias * btlRoughMod * btlRimUp );

// Torch-beam backscatter: the lit water column & marine snow ahead of the diver act as a broad,
// faint warm fill on the diver only (emissive term, no scene light; scales with torch mode)
if ( uBounceWeight > 0.001 && uTorchSpillStrength > 0.001 ) {
  vec3 btlScVec = uBeamScatterPos - vBtlWorldPos;
  float btlScDist = length( btlScVec );
  vec3 btlScL = btlScVec / max( btlScDist, 0.001 );
  float btlScWrap = clamp( dot( btlWN, btlScL ) * 0.5 + 0.5, 0.0, 1.0 );
  float btlScAtten = 1.0 / ( 1.0 + 0.10 * btlScDist * btlScDist );
  totalEmissiveRadiance += ( diffuseColor.rgb * 1.6 + vec3( 0.006 ) ) * uTorchSpillColor
    * ( btlScWrap * btlScWrap * btlScAtten * uBounceWeight * uTorchSpillStrength * 1.4 );
}
${
  hasAxis
    ? `// Lengthwise barrel highlights: half-vectors projected perpendicular to the cylinder axis give a
// continuous specular streak running down each tank (reads as a long curved steel barrel), masked
// off the domed ends & shoulders so the cylinder ends never get point glints.
{
  vec3 btlAx = normalize( vBtlAxis );
  float btlBarrelMask = 1.0 - smoothstep( 0.25, 0.70, abs( dot( btlWN, btlAx ) ) );
  vec3 btlHr = btlRimL + btlWorldView;
  btlHr -= btlAx * dot( btlHr, btlAx );
  float btlStreakR = pow( max( dot( btlWN, normalize( btlHr + vec3( 0.0, 1e-4, 0.0 ) ) ), 0.0 ), uStreakPower );
  vec3 btlHb = normalize( uBeamScatterPos - vBtlWorldPos ) + btlWorldView;
  btlHb -= btlAx * dot( btlHb, btlAx );
  float btlStreakB = pow( max( dot( btlWN, normalize( btlHb + vec3( 0.0, 1e-4, 0.0 ) ) ), 0.0 ), uStreakPower * 0.7 );
  totalEmissiveRadiance += ( vec3( 0.30, 0.36, 0.40 ) * btlStreakR
    + uTorchSpillColor * ( 0.22 * btlStreakB * uTorchSpillStrength ) )
    * ( uStreakWeight * btlBarrelMask * btlRoughMod );
  // Cylinder ends: soft top-weighted mid-tone fill (no ring, no glint) so each end blends into
  // its barrel as a rounded steel end instead of a dark disc
  float btlEndMask = smoothstep( 0.45, 0.85, abs( dot( btlWN, btlAx ) ) );
  float btlEndGrad = 0.55 + 0.45 * clamp( btlWN.y * 2.2 + 0.55, 0.0, 1.0 );
  totalEmissiveRadiance += diffuseColor.rgb * ( uEndFill * btlEndMask * btlEndGrad );
}`
    : ''
}
${
  hasBoost
    ? `// Subtle hood & neck silhouette separation against #000000 void (keeps dark neoprene value)
if ( vBtlRimBoost > 0.001 ) {
  float btlHeadFresnel = pow( 1.0 - btlNdotV, 2.05 );
  float btlHeadBias = 0.74 + 0.26 * clamp( btlWN.y * 0.55 + 0.45, 0.0, 1.0 );
  totalEmissiveRadiance += btlRimTint * ( btlHeadFresnel * 0.46 * btlHeadBias * ( 0.78 + 0.22 * btlWrapRim ) * vBtlRimBoost );
}`
    : ''
}

// Wet-rubber / brushed-steel / glass specular glint from existing rim light & torch spill
if ( uSpecWeight > 0.001 ) {
  vec3 btlRimH = normalize( btlRimL + btlWorldView );
  float btlSpecRim = pow( max( dot( btlWN, btlRimH ), 0.0 ), uSpecPower );
  float btlBrushedFill = pow( clamp( dot( btlWN, btlRimL ) * 0.55 + 0.45, 0.0, 1.0 ), 2.2 ) * ( 1.0 - roughnessFactor ) * 0.16;
  totalEmissiveRadiance += btlRimTint * ( ( btlSpecRim * 0.45 + btlBrushedFill ) * uSpecWeight * btlRoughMod );

  if ( uTorchSpillStrength > 0.001 ) {
    vec3 btlTorchH = normalize( btlTorchL + btlWorldView );
    float btlSpecTorch = pow( max( dot( btlWN, btlTorchH ), 0.0 ), uSpecPower * 0.85 );
    float btlTorchAtten = 1.0 / ( 1.0 + 1.8 * btlTorchDist * btlTorchDist );
    totalEmissiveRadiance += uTorchSpillColor * ( btlSpecTorch * uSpecWeight * btlTorchAtten * uTorchSpillStrength * 0.82 * btlRoughMod );
  }
}

if ( uTorchSpillStrength > 0.001 ) {
  float ndotlTorch = clamp( dot( btlWN, btlTorchL ) * 0.72 + 0.28, 0.0, 1.0 );
  float attenTorch = 1.0 / ( 1.0 + 2.6 * btlTorchDist * btlTorchDist );
  float rangeTorch = smoothstep( 2.15, 0.18, btlTorchDist );
  totalEmissiveRadiance += ( diffuseColor.rgb + vec3( 0.025 ) ) * uTorchSpillColor * ( ndotlTorch * attenTorch * rangeTorch * uTorchSpillStrength * uSpillWeight * 1.28 );
}

if ( uConsoleSpillStrength > 0.001 ) {
  vec3 toCon = uConsoleSpillPos - vBtlWorldPos;
  float dCon = length( toCon );
  vec3 lCon = toCon / max( dCon, 0.001 );
  float ndotlCon = clamp( dot( btlWN, lCon ) * 0.62 + 0.38, 0.0, 1.0 );
  float attenCon = 1.0 / ( 1.0 + 8.5 * dCon * dCon );
  float rangeCon = smoothstep( 0.72, 0.04, dCon );
  totalEmissiveRadiance += ( diffuseColor.rgb + vec3( 0.030 ) ) * vec3( 0.60, 0.88, 0.74 ) * ( ndotlCon * attenCon * rangeCon * uConsoleSpillStrength * uSpillWeight * 1.02 );
}`
      );
  };
}

interface ModelRegionShading {
  /**
   * Twin tanks: the rebuilt bottom domes (facing +Z toward the chase camera) shade as a dim top-lit
   * rounded steel end instead of a bright lens ("binoculars"), and the barrels get a lengthwise sheen.
   */
  tankEnds?: boolean;
  /**
   * Bare hands (bind-space z < -0.985) get a dark neoprene glove albedo plus this output brightness
   * scale, so pale skin never glows under the console spill.
   */
  handScale?: number;
  /** Output brightness scale reached on the legs/fins behind the hips, so the near legs recede behind the torso. */
  legScale?: number;
}

/**
 * Chains a small bind-space (pre-skinning) region shading pass onto a model material that already
 * carries the diver rim shader. Bind-space masks follow the skinned surface exactly through any pose.
 */
function applyModelRegionShading(mat: THREE.MeshStandardMaterial, opts: ModelRegionShading): void {
  const prevCompile = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey();
  const tag = `${opts.tankEnds ? 't' : ''}${opts.handScale !== undefined ? 'h' : ''}${opts.legScale !== undefined ? 'l' : ''}`;
  mat.customProgramCacheKey = () => `${prevKey}-region-${tag}`;
  mat.onBeforeCompile = (shader, renderer) => {
    prevCompile.call(mat, shader, renderer);
    shader.uniforms.uBtlHandScale = { value: opts.handScale ?? 1.0 };
    shader.uniforms.uBtlLegScale = { value: opts.legScale ?? 1.0 };
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vBtlBindPos;
varying vec3 vBtlBindNormal;`
      )
      .replace(
        '#include <beginnormal_vertex>',
        `#include <beginnormal_vertex>
vBtlBindNormal = objectNormal;
vBtlBindPos = position;`
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vBtlBindPos;
varying vec3 vBtlBindNormal;
uniform float uBtlHandScale;
uniform float uBtlLegScale;`
      )
      .replace(
        '#include <map_fragment>',
        `#include <map_fragment>
${
  opts.tankEnds
    ? `// Twin-tank bottom domes: axes at y 0.2815, r 0.0875 -> soft top-lit gradient, no bright centre
float btlCap = smoothstep( ${(TANK_BOTTOM_Z - 0.05).toFixed(3)}, ${(TANK_BOTTOM_Z - 0.012).toFixed(3)}, vBtlBindPos.z ) * step( ${(0.185 - TANK_DROP).toFixed(3)}, vBtlBindPos.y )
  * smoothstep( 0.30, 0.85, normalize( vBtlBindNormal ).z );
float btlCapY = clamp( ( vBtlBindPos.y - ${(TANK_AXIS_Y - TANK_DROP).toFixed(4)} ) / 0.0875, -1.0, 1.0 ) * 0.5 + 0.5;
diffuseColor.rgb *= mix( 1.0, 0.40 + 0.50 * btlCapY, btlCap );`
    : ''
}
// Final-output brightness scale (albedo, specular sheen and rim alike) for hands / legs
float btlRegionScale = 1.0;
${
  opts.handScale !== undefined
    ? `// Bare hands -> dark 5 mm neoprene dive gloves (albedo swap, so they keep a soft rim / sheen)
float btlGlove = 1.0 - smoothstep( -0.995, -0.975, vBtlBindPos.z );
diffuseColor.rgb = mix( diffuseColor.rgb, vec3( 0.030, 0.034, 0.038 ), btlGlove );
btlRegionScale *= mix( 1.0, uBtlHandScale, btlGlove );`
    : ''
}
${opts.legScale !== undefined ? 'btlRegionScale *= mix( 1.0, uBtlLegScale, smoothstep( -0.04, 0.32, vBtlBindPos.z ) );' : ''}`
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
${opts.tankEnds ? 'roughnessFactor = mix( roughnessFactor, 1.0, btlCap );' : ''}
${opts.handScale !== undefined ? 'roughnessFactor = mix( roughnessFactor, 0.62, btlGlove );' : ''}`
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
${
  opts.tankEnds
    ? `// Domes face away from every diver-local light: soft top-weighted steel fill (no centre hotspot)
totalEmissiveRadiance += diffuseColor.rgb * vec3( 0.72, 0.84, 0.90 ) * ( btlCap * ( 0.08 + 0.42 * btlCapY ) );
// Lengthwise brushed-steel sheen down the upper-outer flank of each barrel (body-space, so it rides
// the tanks through every pose): reads as a long round cylinder instead of a flat dark slab
{
  float btlRa = length( vBtlBindPos.xy - vec2( ${TANK_AXIS_X[0].toFixed(4)}, ${(TANK_AXIS_Y - TANK_DROP).toFixed(4)} ) );
  float btlRb = length( vBtlBindPos.xy - vec2( ${TANK_AXIS_X[1].toFixed(4)}, ${(TANK_AXIS_Y - TANK_DROP).toFixed(4)} ) );
  vec3 btlBN = normalize( vBtlBindNormal );
  float btlBarrel = ( 1.0 - smoothstep( 0.092, 0.099, min( btlRa, btlRb ) ) ) * smoothstep( 0.070, 0.078, min( btlRa, btlRb ) )
    * smoothstep( -0.47, -0.43, vBtlBindPos.z ) * ( 1.0 - smoothstep( ${(TANK_BOTTOM_Z - 0.03).toFixed(3)}, ${(TANK_BOTTOM_Z - 0.005).toFixed(3)}, vBtlBindPos.z ) )
    * ( 1.0 - smoothstep( 0.25, 0.5, abs( btlBN.z ) ) );
  vec2 btlSide = normalize( btlBN.xy + vec2( 1e-4 ) );
  float btlSheenA = max( dot( btlSide, normalize( vec2( 0.50, 1.0 ) ) ), 0.0 );
  float btlSheenB = max( dot( btlSide, normalize( vec2( -0.30, 1.0 ) ) ), 0.0 );
  totalEmissiveRadiance += btlBarrel * ( vec3( 0.20, 0.24, 0.27 ) * ( pow( btlSheenA, 22.0 ) * 0.85 + pow( btlSheenB, 40.0 ) * 0.35 )
    + diffuseColor.rgb * pow( btlSheenA, 3.0 ) * 0.30 );
}`
    : ''
}`
      )
      .replace(
        '#include <opaque_fragment>',
        `outgoingLight *= btlRegionScale;
#include <opaque_fragment>`
      );
  };
}

/** Skin joint names in the cave_diver.glb armature (identical to the animator's rig joints). */
const BONE_NAMES = [
  'RootBone',
  'TorsoPivot',
  'HeadPivot',
  'RightShoulder',
  'RightElbow',
  'LeftShoulder',
  'LeftElbow',
  'LeftHip',
  'LeftKnee',
  'LeftAnkle',
  'RightHip',
  'RightKnee',
  'RightAnkle',
] as const;
type DiverBoneName = (typeof BONE_NAMES)[number];

/** rig.root-space z of the model's hips (its RootBone): centres the torso on the rig origin. */
const MODEL_HIP_Z = 0.27;

/**
 * Collapses every vertex of a skinned mesh matching `select(bindPos, uv, dominantJoint)` onto a
 * single point (zero-area triangles, never rasterized). Used to drop small unwanted model parts
 * without editing the asset.
 */
function collapseSkinnedVertices(
  mesh: THREE.SkinnedMesh,
  select: (p: THREE.Vector3, uv: THREE.Vector2, dominantJoint: number) => boolean
): number {
  const geo = mesh.geometry;
  const pos = geo.getAttribute('position') as THREE.BufferAttribute;
  const uvAttr = geo.getAttribute('uv') as THREE.BufferAttribute | undefined;
  const skinIndex = geo.getAttribute('skinIndex') as THREE.BufferAttribute;
  const skinWeight = geo.getAttribute('skinWeight') as THREE.BufferAttribute;
  const p = new THREE.Vector3();
  const uv = new THREE.Vector2();
  let anchorSet = false;
  const anchor = new THREE.Vector3();
  let collapsed = 0;
  for (let i = 0; i < pos.count; i++) {
    let best = 0;
    let bestW = -1;
    for (let k = 0; k < 4; k++) {
      const w = skinWeight.getComponent(i, k);
      if (w > bestW) {
        bestW = w;
        best = skinIndex.getComponent(i, k);
      }
    }
    p.fromBufferAttribute(pos, i);
    if (uvAttr) uv.fromBufferAttribute(uvAttr, i);
    else uv.set(0, 0);
    if (!select(p, uv, best)) continue;
    if (!anchorSet) {
      anchor.copy(p);
      anchorSet = true;
    }
    pos.setXYZ(i, anchor.x, anchor.y, anchor.z);
    collapsed++;
  }
  if (collapsed > 0) {
    pos.needsUpdate = true;
    geo.computeBoundingBox();
    geo.computeBoundingSphere();
  }
  return collapsed;
}

/**
 * The adapted asset's twin cylinders are open tubes at the hip end: the single original tank's
 * flat bottom cap (a r ~0.077 disc at bind z -0.004, centred at x -0.0045, mapped to the Objects
 * texture corner) was left between them. Move that cap onto the right cylinder and append a copy
 * for the left one, so both barrels are closed (same mesh, same skin weights, no extra draw call).
 */
function closeTwinTankEnds(geo: THREE.BufferGeometry): boolean {
  const pos = geo.getAttribute('position');
  const uvAttr = geo.getAttribute('uv');
  const index = geo.getIndex();
  if (!pos || !uvAttr || !index) return false;

  const CAP_X = -0.0045;
  const CAP_Y = 0.2815;
  const RIGHT_DX = 0.088; // right cylinder axis x 0.0835
  const LEFT_DX = -0.088; // left cylinder axis x -0.0925
  const n = pos.count;
  const remap = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    if (
      pos.getZ(i) > -0.006 &&
      y > 0.19 &&
      uvAttr.getX(i) > 0.94 &&
      uvAttr.getY(i) > 0.94 &&
      Math.hypot(x - CAP_X, y - CAP_Y) < 0.083
    ) {
      remap.set(i, n + remap.size);
    }
  }
  if (remap.size === 0) return false;

  const capTris: number[] = [];
  for (let t = 0; t < index.count; t += 3) {
    const a = index.getX(t);
    const b = index.getX(t + 1);
    const c = index.getX(t + 2);
    if (remap.has(a) && remap.has(b) && remap.has(c)) capTris.push(a, b, c);
  }
  if (capTris.length === 0) return false;

  const total = n + remap.size;
  for (const name of Object.keys(geo.attributes)) {
    const src = geo.getAttribute(name);
    const Ctor = src.array.constructor as new (len: number) => THREE.TypedArray;
    const dst = new THREE.BufferAttribute(new Ctor(total * src.itemSize), src.itemSize, src.normalized);
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < src.itemSize; c++) dst.setComponent(i, c, src.getComponent(i, c));
    }
    for (const [from, to] of remap) {
      for (let c = 0; c < src.itemSize; c++) dst.setComponent(to, c, src.getComponent(from, c));
    }
    if (name === 'position') {
      for (const [from, to] of remap) {
        dst.setX(from, src.getX(from) + RIGHT_DX);
        dst.setX(to, src.getX(from) + LEFT_DX);
      }
    }
    geo.setAttribute(name, dst);
  }

  const IndexCtor = total > 65535 ? Uint32Array : (index.array.constructor as new (len: number) => THREE.TypedArray);
  const newIndex = new IndexCtor(index.count + capTris.length);
  for (let i = 0; i < index.count; i++) newIndex[i] = index.getX(i);
  for (let i = 0; i < capTris.length; i++) newIndex[index.count + i] = remap.get(capTris[i]!)!;
  geo.setIndex(new THREE.BufferAttribute(newIndex, 1));
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return true;
}

/** Twin-tank axes in the model's bind space (asset is slightly asymmetric). */
const TANK_AXIS_X = [0.0835, -0.0925] as const;
const TANK_AXIS_Y = 0.2815;
/** Barrel section below the valve-end dome that gets stretched (bind z, first barrel ring -0.471). */
const TANK_STRETCH_FROM_Z = -0.48;
/** Original flat bottom cap plane (bind z) and the stretched barrel bottom it is moved to. */
const TANK_ORIG_BOTTOM_Z = -0.004;
const TANK_BOTTOM_Z = 0.105;
const TANK_STRETCH = (TANK_BOTTOM_Z - TANK_STRETCH_FROM_Z) / (TANK_ORIG_BOTTOM_Z - TANK_STRETCH_FROM_Z);
/** How far the whole tank cluster is seated down onto the backplate (see seatTwinTanks). */
const TANK_DROP = 0.04;
/** Hooded head lift / scale on the HeadPivot joint, so the hood clears the twin-tank valves. */
const HEAD_RAISE_Y = 0.06;
const HEAD_SCALE = 1.12;
/** Height of the rebuilt convex bottom dome beyond the barrel bottom. */
const TANK_DOME_H = 0.05;
const TANK_MAP_Z = (z: number): number =>
  z > TANK_STRETCH_FROM_Z ? TANK_STRETCH_FROM_Z + (z - TANK_STRETCH_FROM_Z) * TANK_STRETCH : z;

function smoothstep(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

/**
 * Lengthens the GLB's twin cylinders toward the hips (vertex edit of the loaded Objects mesh): every
 * vertex on/around a tank barrel below the valve-end dome is remapped along the body axis, so the
 * valves, manifold and top domes stay put and the barrels (with their cam bands) run on down to the
 * hips like long twin 12 L steel cylinders. A soft radial/height weight keeps the adjoining
 * harness/backplate geometry continuous instead of tearing.
 */
function stretchTwinTanks(geo: THREE.BufferGeometry): void {
  const pos = geo.getAttribute('position') as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    if (z <= TANK_STRETCH_FROM_Z || y < 0.15) continue;
    const r = Math.min(Math.hypot(x - TANK_AXIS_X[0], y - TANK_AXIS_Y), Math.hypot(x - TANK_AXIS_X[1], y - TANK_AXIS_Y));
    const w = smoothstep(0.122, 0.104, r) * smoothstep(0.155, 0.182, y);
    if (w <= 0) continue;
    pos.setZ(i, z + (TANK_MAP_Z(z) - z) * w);
  }
  pos.needsUpdate = true;
}

/**
 * Seats the twin-tank cluster (barrels, valves, manifold, first stages) TANK_DROP lower onto the
 * backplate. The asset carries the twinset ~0.2 m above the back, which hides the hooded head behind
 * the valves from any over-the-shoulder angle. A soft weight (tank radius / height above the back)
 * leaves the harness below untouched and blends the straps between. Run on the Objects and hose meshes.
 */
function seatTwinTanks(geo: THREE.BufferGeometry, hoses: boolean): void {
  const pos = geo.getAttribute('position') as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    let w: number;
    if (hoses) {
      // Hoses leave the first stages on the valves (top of the cluster) and run down to the chest
      w = smoothstep(0.17, 0.24, y);
    } else {
      const r = Math.min(Math.hypot(x - TANK_AXIS_X[0], y - TANK_AXIS_Y), Math.hypot(x - TANK_AXIS_X[1], y - TANK_AXIS_Y));
      w = Math.max(smoothstep(0.128, 0.112, r), smoothstep(0.185, 0.205, y));
    }
    if (w > 0) pos.setY(i, y - TANK_DROP * w);
  }
  pos.needsUpdate = true;
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
}

/**
 * Replaces each tank's flat 32-gon bottom cap (a disc that reads as a lens facing the chase camera)
 * with a convex steel dome built from the cap's own rim vertices: rings of new vertices (attributes
 * cloned from the rim, so same skin weights / UVs / material) with analytic ellipsoid normals.
 */
function domeTwinTankBottoms(geo: THREE.BufferGeometry): boolean {
  const pos = geo.getAttribute('position');
  const uvAttr = geo.getAttribute('uv');
  const index = geo.getIndex();
  if (!pos || !uvAttr || !index) return false;
  const n = pos.count;

  const RINGS = 5; // rim (existing) + 4 new rings + pole
  const rims: number[][] = [[], []];
  for (let i = 0; i < n; i++) {
    if (pos.getZ(i) < TANK_BOTTOM_Z - 0.004 || uvAttr.getX(i) < 0.94 || uvAttr.getY(i) < 0.94) continue;
    for (let t = 0; t < 2; t++) {
      const r = Math.hypot(pos.getX(i) - TANK_AXIS_X[t]!, pos.getY(i) - TANK_AXIS_Y);
      if (r > 0.07 && r < 0.084) rims[t]!.push(i);
    }
  }
  if (rims[0]!.length < 8 || rims[1]!.length < 8) return false;
  const rimSet = new Set([...rims[0]!, ...rims[1]!]);

  // Drop the flat cap triangles
  const keptTris: number[] = [];
  for (let t = 0; t < index.count; t += 3) {
    const a = index.getX(t);
    const b = index.getX(t + 1);
    const c = index.getX(t + 2);
    if (rimSet.has(a) && rimSet.has(b) && rimSet.has(c)) continue;
    keptTris.push(a, b, c);
  }

  interface NewVert { from: number; p: THREE.Vector3; nrm: THREE.Vector3 }
  const newVerts: NewVert[] = [];
  const newTris: number[] = [];
  const rimNormals = new Map<number, THREE.Vector3>();

  for (let t = 0; t < 2; t++) {
    const ax = TANK_AXIS_X[t]!;
    const rim = rims[t]!
      .map((i) => ({ i, th: Math.atan2(pos.getY(i) - TANK_AXIS_Y, pos.getX(i) - ax) }))
      .sort((a, b) => a.th - b.th);
    let R = 0;
    let z0 = 0;
    for (const v of rim) {
      R += Math.hypot(pos.getX(v.i) - ax, pos.getY(v.i) - TANK_AXIS_Y);
      z0 += pos.getZ(v.i);
    }
    R /= rim.length;
    z0 /= rim.length;
    const H = TANK_DOME_H;
    const domePoint = (th: number, phi: number, outP: THREE.Vector3, outN: THREE.Vector3): void => {
      const c = Math.cos(phi);
      const s = Math.sin(phi);
      outP.set(ax + R * c * Math.cos(th), TANK_AXIS_Y + R * c * Math.sin(th), z0 + H * s);
      outN.set((c * Math.cos(th)) / R, (c * Math.sin(th)) / R, s / H).normalize();
    };

    const rings: number[][] = [rim.map((v) => v.i)];
    for (const v of rim) {
      const nrm = new THREE.Vector3();
      domePoint(v.th, 0, new THREE.Vector3(), nrm);
      rimNormals.set(v.i, nrm);
    }
    for (let k = 1; k < RINGS; k++) {
      const phi = (k / RINGS) * Math.PI * 0.5;
      const ring: number[] = [];
      for (const v of rim) {
        const p = new THREE.Vector3();
        const nrm = new THREE.Vector3();
        domePoint(v.th, phi, p, nrm);
        ring.push(n + newVerts.length);
        newVerts.push({ from: v.i, p, nrm });
      }
      rings.push(ring);
    }
    const pole = n + newVerts.length;
    newVerts.push({ from: rim[0]!.i, p: new THREE.Vector3(ax, TANK_AXIS_Y, z0 + H), nrm: new THREE.Vector3(0, 0, 1) });

    const m = rim.length;
    for (let k = 0; k < RINGS; k++) {
      for (let j = 0; j < m; j++) {
        const j2 = (j + 1) % m;
        if (k === RINGS - 1) {
          newTris.push(rings[k]![j]!, rings[k]![j2]!, pole);
        } else {
          newTris.push(rings[k]![j]!, rings[k]![j2]!, rings[k + 1]![j]!);
          newTris.push(rings[k]![j2]!, rings[k + 1]![j2]!, rings[k + 1]![j]!);
        }
      }
    }
  }

  const total = n + newVerts.length;
  const rimUv = new THREE.Vector2();
  for (const i of rimSet) rimUv.x += uvAttr.getX(i) / rimSet.size;
  for (const i of rimSet) rimUv.y += uvAttr.getY(i) / rimSet.size;
  for (const name of Object.keys(geo.attributes)) {
    const src = geo.getAttribute(name);
    const Ctor = src.array.constructor as new (len: number) => THREE.TypedArray;
    const dst = new THREE.BufferAttribute(new Ctor(total * src.itemSize), src.itemSize, src.normalized);
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < src.itemSize; c++) dst.setComponent(i, c, src.getComponent(i, c));
    }
    if (name === 'uv') for (const i of rimSet) dst.setXY(i, rimUv.x, rimUv.y);
    for (let v = 0; v < newVerts.length; v++) {
      const nv = newVerts[v]!;
      for (let c = 0; c < src.itemSize; c++) dst.setComponent(n + v, c, src.getComponent(nv.from, c));
      if (name === 'position') dst.setXYZ(n + v, nv.p.x, nv.p.y, nv.p.z);
      if (name === 'normal') dst.setXYZ(n + v, nv.nrm.x, nv.nrm.y, nv.nrm.z);
      // One flat texel for the whole dome (the cap's texture corner would smear into radial streaks)
      if (name === 'uv') dst.setXY(n + v, rimUv.x, rimUv.y);
    }
    if (name === 'normal') {
      for (const [i, nrm] of rimNormals) dst.setXYZ(i, nrm.x, nrm.y, nrm.z);
    }
    geo.setAttribute(name, dst);
  }

  // Wind every new triangle outward (consistent with its analytic vertex normals)
  const P = geo.getAttribute('position') as THREE.BufferAttribute;
  const N = geo.getAttribute('normal') as THREE.BufferAttribute;
  const va = new THREE.Vector3();
  const vb = new THREE.Vector3();
  const vc = new THREE.Vector3();
  const avgN = new THREE.Vector3();
  for (let t = 0; t < newTris.length; t += 3) {
    const a = newTris[t]!;
    const b = newTris[t + 1]!;
    const c = newTris[t + 2]!;
    va.fromBufferAttribute(P, a);
    vb.fromBufferAttribute(P, b).sub(va);
    vc.fromBufferAttribute(P, c).sub(va);
    vb.cross(vc);
    avgN.fromBufferAttribute(N, a);
    avgN.add(vc.fromBufferAttribute(N, b)).add(vc.fromBufferAttribute(N, c));
    if (vb.dot(avgN) < 0) {
      newTris[t + 1] = c;
      newTris[t + 2] = b;
    }
  }

  const allTris = keptTris.concat(newTris);
  const IndexCtor = total > 65535 ? Uint32Array : Uint16Array;
  geo.setIndex(new THREE.BufferAttribute(new IndexCtor(allTris), 1));
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return true;
}

export class DiverRig {
  /**
   * Loads the sculpted, rigged cave-diver GLB (CC-BY-4.0 "Scuba Diver" by turelljc, adapted) and
   * builds the rig around its own skeleton. Resolve this before the first rendered frame.
   */
  public static async load(): Promise<DiverRig> {
    const gltf = await new GLTFLoader().loadAsync(diverModelUrl);
    return new DiverRig(gltf.scene);
  }

  public readonly root = new THREE.Group();
  public readonly torsoPivot: THREE.Bone;
  /** Breathing swell target kept for animator compatibility (the GLB's BCD is part of its skin). */
  public readonly bcdSwellGroup = new THREE.Group();
  public readonly headPivot: THREE.Bone;

  // Articulated arm bones (the GLB's own skin joints)
  public readonly rightShoulder: THREE.Bone;
  public readonly rightElbow: THREE.Bone;
  public readonly leftShoulder: THREE.Bone;
  public readonly leftElbow: THREE.Bone;

  // Articulated leg bones (the GLB's own skin joints)
  public readonly leftHip: THREE.Bone;
  public readonly leftKnee: THREE.Bone;
  public readonly leftAnkle: THREE.Bone;
  public readonly rightHip: THREE.Bone;
  public readonly rightKnee: THREE.Bone;
  public readonly rightAnkle: THREE.Bone;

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

  // Shared shader uniforms for cheap analytical torch/console bounce spill & torch-tinted rim
  private readonly sharedLightUniforms: SharedDiverLightUniforms = {
    uTorchSpillPos: { value: new THREE.Vector3() },
    uTorchDir: { value: new THREE.Vector3(0, 0, -1) },
    uTorchSpillColor: { value: new THREE.Color(0xffe2b2) },
    uTorchSpillStrength: { value: 1.0 },
    uConsoleSpillPos: { value: new THREE.Vector3() },
    uConsoleSpillStrength: { value: 0.35 },
    uRimLightPos: { value: new THREE.Vector3() },
    uBeamScatterPos: { value: new THREE.Vector3() },
  };

  // Local spill source anchors & scratch quaternion (zero per-frame allocations)
  private readonly torchSpillAnchor = new THREE.Object3D();
  private readonly consoleSpillAnchor = new THREE.Object3D();
  private readonly scratchQuat = new THREE.Quaternion();

  // Fin tip world trackers (for Milestone 2 SiltSystem compatibility)
  private readonly leftFinTipNode = new THREE.Object3D();
  private readonly rightFinTipNode = new THREE.Object3D();
  public readonly leftFinTipWorld = new THREE.Vector3();
  public readonly rightFinTipWorld = new THREE.Vector3();

  private constructor(model: THREE.Object3D) {
    this.root.name = 'DiverRoot';

    // =========================================================================
    // 0. SKELETON: the GLB's own skin joints ARE the rig bones. Rest rotations are identity in the
    //    same axis convention as the animator (head -Z, feet +Z, back +Y, diver's right +X; RootBone
    //    at the hips), so DiverAnimator's absolute joint rotations drive the skinned model directly.
    // =========================================================================
    const bones = {} as Record<DiverBoneName, THREE.Bone>;
    for (const name of BONE_NAMES) {
      const obj = model.getObjectByName(name);
      if (!obj || !(obj as THREE.Bone).isBone) {
        throw new Error(`cave_diver.glb is missing skin joint "${name}"`);
      }
      const bone = obj as THREE.Bone;
      bone.quaternion.identity();
      bone.scale.set(1, 1, 1);
      bones[name] = bone;
    }
    this.torsoPivot = bones.TorsoPivot;
    this.headPivot = bones.HeadPivot;
    // Read-ability cheat (as the old rig's 1.3x head): lift and slightly enlarge the hooded head so it
    // clears the twin-tank valves from the chase camera. Applied to the joint after binding, so the
    // hood, mask and neck follow through the skin weights.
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

    // The GLB's RootBone/TorsoPivot sits at the HIPS (shoulders at z -0.498, head toward -Z), while
    // the camera pivot, animator trim pitch and gameplay anchors were authored around the old rig's
    // mid-torso origin (shoulders z -0.29, hips z +0.29). Shift the whole armature back so the hips
    // sit at z +MODEL_HIP_Z and the torso is centred on rig.root again (the visual trim pitch then
    // pivots about the mid-torso, not the hips). Pure visual offset: physics never reads the rig.
    model.position.set(0, 0, MODEL_HIP_Z);
    this.root.add(model);

    // =========================================================================
    // 1. MODEL MATERIALS: keep the model's own PBR textures; add the subtle zero-extra-light
    //    rim / torch-bounce / beam-backscatter treatment so the dark wetsuit and steel read against
    //    the #000000 abyss. No environment map and no new lights.
    // =========================================================================
    const leftElbowJoint = BONE_NAMES.indexOf('LeftElbow');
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
          // Black neoprene suit, hooded head, bare hands, regulator and white/gold fins
          applyDiverRimShader(mat, this.sharedLightUniforms, {
            rimHex: 0x4f7686,
            rimStrength: 0.36,
            rimPower: 2.4,
            bodyFill: 1.25,
            spillWeight: 0.92,
            specWeight: 0.20,
            specPower: 18.0,
            torchRimTint: 0.45,
            bounceWeight: 0.55,
            rimUpBias: 0.30,
          });
          applyModelRegionShading(mat, { handScale: 0.62, legScale: 0.46 });
          // Arms cast the only diver shadows that can land in the beam
          mesh.castShadow = true;
          break;
        case 'Diver_Objects':
          // Twin steel cylinders, BCD wing & harness, valves, gauges. The steel is fully metallic in
          // the texture; with no environment map that renders near-black, so cap metalness so the
          // grey steel keeps a readable diffuse body under the rim/torch light.
          mat.color.set(0xa8a8a8);
          mat.metalness = 0.55;
          mat.roughness = 0.9;
          applyDiverRimShader(mat, this.sharedLightUniforms, {
            rimHex: 0x52707f,
            rimStrength: 0.24,
            rimPower: 2.5,
            bodyFill: 0.75,
            spillWeight: 0.60,
            specWeight: 0.30,
            specPower: 26.0,
            torchRimTint: 0.40,
            bounceWeight: 0.40,
            rimUpBias: 0.60,
          });
          applyModelRegionShading(mat, { tankEnds: true });
          // Close both open twin-tank bottoms with the asset's own (misplaced) cylinder end cap
          closeTwinTankEnds(mesh.geometry);
          // Lengthen the barrels toward the hips (valve end fixed), then round the bottoms
          stretchTwinTanks(mesh.geometry);
          domeTwinTankBottoms(mesh.geometry);
          seatTwinTanks(mesh.geometry, false);
          // The model's small strap-on wrist computer (all LeftElbow-weighted Objects verts at the
          // left wrist): the diegetic console below replaces it, so there is one device only.
          collapseSkinnedVertices(
            mesh,
            (p, _uv, joint) => joint === leftElbowJoint && p.x < -0.08 && p.z < -0.90 && p.z > -1.08
          );
          break;
        case 'Diving_Mask':
          applyDiverRimShader(mat, this.sharedLightUniforms, {
            rimHex: 0x7cc0d4,
            rimStrength: 0.40,
            rimPower: 2.3,
            bodyFill: 0.60,
            spillWeight: 1.0,
            specWeight: 0.60,
            specPower: 48.0,
            torchRimTint: 0.70,
          });
          break;
        case 'plastic':
          // Regulator / inflator hoses: off-white so they read without glaring in the beam
          mat.color.set(0x9ea4a8);
          mat.roughness = 0.55;
          seatTwinTanks(mesh.geometry, true);
          applyDiverRimShader(mat, this.sharedLightUniforms, {
            rimHex: 0x5a8496,
            rimStrength: 0.20,
            rimPower: 2.4,
            bodyFill: 0.50,
            spillWeight: 0.70,
            specWeight: 0.20,
            specPower: 24.0,
            torchRimTint: 0.45,
            bounceWeight: 0.30,
          });
          break;
        default:
          break;
      }
    });

    // Opaque matte rubber for the separate equipment props (torch canister, console boot)
    const tex = getSharedDiverTextures();
    const rubberMat = new THREE.MeshStandardMaterial({
      color: 0x262d33,
      roughness: 0.72,
      roughnessMap: tex.neopreneRoughness,
      normalMap: tex.neopreneNormal,
      normalScale: new THREE.Vector2(0.18, 0.18),
      metalness: 0.08,
    });
    applyDiverRimShader(rubberMat, this.sharedLightUniforms, {
      rimHex: 0x476b7a,
      rimStrength: 0.30,
      rimPower: 2.40,
      bodyFill: 1.10,
      spillWeight: 0.88,
      specWeight: 0.22,
      specPower: 22.0,
      torchRimTint: 0.48,
      bounceWeight: 0.45,
      rimUpBias: 0.30,
    });

    // Brushed steel (console buckles, torch bezel)
    const steelMat = new THREE.MeshStandardMaterial({
      color: 0x8d9ca6,
      roughness: 1.0,
      roughnessMap: tex.steelRoughness,
      normalMap: tex.steelNormal,
      normalScale: new THREE.Vector2(0.40, 0.40),
      metalness: 0.6,
    });
    applyDiverRimShader(steelMat, this.sharedLightUniforms, {
      rimHex: 0x6e98ac,
      rimStrength: 0.28,
      rimPower: 2.50,
      bodyFill: 0.50,
      spillWeight: 0.85,
      specWeight: 0.42,
      specPower: 30.0,
      torchRimTint: 0.60,
    });

    this.torchLensMaterial = new THREE.MeshStandardMaterial({
      color: 0xfff3d8,
      roughness: 0.15,
      metalness: 0.0,
      emissive: new THREE.Color(0xfff0cc),
      emissiveIntensity: 3.4,
    });

    // The backup light has no separate housing on the model (it rides on the mask strap); its
    // lens material stays exposed for AbyssSceneRig's torch-mode emissive switching.
    this.backupLensMaterial = new THREE.MeshStandardMaterial({
      color: 0xd8e4f0,
      roughness: 0.2,
      metalness: 0.0,
      emissive: new THREE.Color(0xb8d4f0),
      emissiveIntensity: 0.14,
    });

    this.wristDisplayMaterial = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.32,
      metalness: 0.04,
      emissive: new THREE.Color(0xd2ead6),
      emissiveIntensity: 0.65,
    });

    // =========================================================================
    // 2. TORSO MOUNTS: BCD swell target, back-tank PSI LED bar in the twinset valley, rim light
    // =========================================================================
    this.bcdSwellGroup.name = 'BcdSwellGroup';
    this.torsoPivot.add(this.bcdSwellGroup);

    // Twin cylinders (after the load-time edits): axes at x = +/-0.088, y ~0.24 (r ~0.087), valves at
    // z -0.645, barrels down to TANK_BOTTOM_Z + dome. The LED bar sits in
    // the valley where the two barrels meet, narrowed so it never bridges the crowns.
    this.psiStripMount.position.set(0, 0.338 - TANK_DROP, TANK_MAP_Z(-0.30));
    this.psiStripMount.scale.set(0.56, 1, 0.9);
    this.torsoPivot.add(this.psiStripMount);

    // Personal rim light above the shoulders/neck of this model (shoulders z -0.5, head z ~-0.65)
    this.rimLightMount.position.set(0.06, 0.60, -0.40);
    this.torsoPivot.add(this.rimLightMount);

    // =========================================================================
    // 3. HEAD MOUNTS: regulator exhaust (bubbles) & backup light on the left mask strap.
    //    The model's head faces forward-down; its regulator second stage sits under the mask at
    //    about (0, -0.10, -0.62) in body space -> head-local (0, -0.264, -0.166).
    // =========================================================================
    this.mouthpieceEmitter.position.set(0, -0.262, -0.170);
    this.headPivot.add(this.mouthpieceEmitter);

    this.backupLightMount.position.set(-0.088, -0.150, -0.215);
    this.headPivot.add(this.backupLightMount);

    // =========================================================================
    // 4. RIGHT HAND DIVE TORCH (Goodman-style canister on the back of the open right hand)
    //    Right hand (elbow-local): x -0.036..0.027, y -0.06..0.035, wrist z ~-0.22, fingertips -0.425.
    // =========================================================================
    const torchGroup = new THREE.Group();
    torchGroup.name = 'DiveTorch';
    // Canister barrel (r 0.025 after scale) rests against the back of the hand (x ~0.027)
    torchGroup.position.set(0.044, -0.004, -0.04);
    torchGroup.scale.setScalar(0.8);
    this.rightElbow.add(torchGroup);

    const torchLathePts = [
      new THREE.Vector2(0.001, -0.486),
      new THREE.Vector2(0.046, -0.486),
      new THREE.Vector2(0.049, -0.478),
      new THREE.Vector2(0.048, -0.440),
      new THREE.Vector2(0.036, -0.415),
      new THREE.Vector2(0.031, -0.405),
      new THREE.Vector2(0.031, -0.265),
      new THREE.Vector2(0.028, -0.252),
      new THREE.Vector2(0.001, -0.250),
    ];
    const torchGeo = bakeGeo(new THREE.LatheGeometry(torchLathePts, 18), [0, 0, 0], [Math.PI / 2, 0, 0]);
    const torchBodyMesh = new THREE.Mesh(torchGeo, rubberMat);
    torchBodyMesh.castShadow = false;
    torchGroup.add(torchBodyMesh);

    const torchLensMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.042, 0.042, 0.01, 18), this.torchLensMaterial);
    torchLensMesh.rotation.x = Math.PI / 2;
    torchLensMesh.position.set(0, 0, -0.484);
    torchGroup.add(torchLensMesh);

    this.torchMount.position.set(0, 0, -0.498);
    torchGroup.add(this.torchMount);

    this.torchSpillAnchor.position.set(-0.02, 0.04, -0.54);
    torchGroup.add(this.torchSpillAnchor);

    // =========================================================================
    // 5. LEFT WRIST ANALOG CONSOLE (rubber boot + straps strapped on the dorsal forearm just behind
    //    the wrist; the model's own strap computer is collapsed above so there is only one device)
    //    Forearm near the wrist (elbow-local): x -0.013..0.035, y -0.019..0.039 at z ~-0.165.
    // =========================================================================
    this.wristConsoleGroup.name = 'WristConsole';
    this.wristConsoleGroup.position.set(0.011, 0.050, -0.168);
    this.wristConsoleGroup.scale.setScalar(0.66);
    this.leftElbow.add(this.wristConsoleGroup);

    const consoleHousingGeo = mergeParts([
      bakeGeo(buildBeveledBlock(0.138, 0.028, 0.138, 0.015, 0.005, 3, 8), [0, 0, 0], undefined, undefined, [2.0, 2.0]),
      bakeGeo(buildBeveledBlock(0.142, 0.014, 0.012, 0.004, 0.003, 3, 6), [0, 0.011, -0.066]),
      bakeGeo(buildBeveledBlock(0.142, 0.014, 0.012, 0.004, 0.003, 3, 6), [0, 0.011, 0.066]),
      bakeGeo(buildBeveledBlock(0.012, 0.014, 0.142, 0.004, 0.003, 3, 6), [-0.066, 0.011, 0]),
      bakeGeo(buildBeveledBlock(0.012, 0.014, 0.142, 0.004, 0.003, 3, 6), [0.066, 0.011, 0]),
      bakeGeo(new THREE.TorusGeometry(0.050, 0.0105, 12, 24), [0, -0.060, -0.043], undefined, [1.04, 0.98, 0.88]),
      bakeGeo(new THREE.TorusGeometry(0.052, 0.0105, 12, 24), [0, -0.060, 0.043], undefined, [1.06, 1.0, 0.88]),
      bakeGeo(buildBeveledBlock(0.118, 0.020, 0.022, 0.005, 0.003, 3, 6), [0, -0.016, -0.043]),
      bakeGeo(buildBeveledBlock(0.122, 0.020, 0.022, 0.005, 0.003, 3, 6), [0, -0.016, 0.043]),
    ]);
    const consoleHousingMesh = new THREE.Mesh(consoleHousingGeo, rubberMat);
    this.wristConsoleGroup.add(consoleHousingMesh);

    const wristBucklesGeo = mergeParts([
      bakeGeo(buildBeveledBlock(0.014, 0.026, 0.024, 0.004, 0.003, 3, 6), [0.062, -0.028, -0.043]),
      bakeGeo(buildBeveledBlock(0.014, 0.026, 0.024, 0.004, 0.003, 3, 6), [0.064, -0.028, 0.043]),
      bakeGeo(new THREE.CylinderGeometry(0.0065, 0.0065, 0.011, 14), [0.071, 0.001, -0.010], [0, 0, Math.PI / 2]),
    ]);
    const wristBucklesMesh = new THREE.Mesh(wristBucklesGeo, steelMat);
    this.wristConsoleGroup.add(wristBucklesMesh);

    // 1:1 planar display face pointing along +Y (top = -Z toward the hand, bottom = +Z toward elbow)
    const displayGeo = new THREE.PlaneGeometry(0.122, 0.122);
    displayGeo.rotateX(-Math.PI / 2);
    this.wristDisplayMesh = new THREE.Mesh(displayGeo, this.wristDisplayMaterial);
    this.wristDisplayMesh.position.y = 0.015;
    this.wristConsoleGroup.add(this.wristDisplayMesh);

    this.consoleSpillAnchor.position.set(0, 0.068, -0.04);
    this.wristConsoleGroup.add(this.consoleSpillAnchor);

    // WristZoom camera & look targets (console-group space, so they scale with the console)
    this.wristCameraAnchor.position.set(-0.115, 0.388, 0.182);
    this.wristConsoleGroup.add(this.wristCameraAnchor);
    this.wristLookAnchor.position.set(0.012, -0.024, -0.020);
    this.wristConsoleGroup.add(this.wristLookAnchor);

    // =========================================================================
    // 6. FIN TIP TRACKERS (model fins run from the ankles to z ~1.28, blade tips at y ~0.13)
    // =========================================================================
    this.leftFinTipNode.position.set(0, 0.11, 0.46);
    this.leftAnkle.add(this.leftFinTipNode);
    this.rightFinTipNode.position.set(0, 0.11, 0.46);
    this.rightAnkle.add(this.rightFinTipNode);

    this.root.updateMatrixWorld(true);
  }

  public updateWorldTrackers(): void {
    this.leftFinTipNode.getWorldPosition(this.leftFinTipWorld);
    this.rightFinTipNode.getWorldPosition(this.rightFinTipWorld);
    this.torchSpillAnchor.getWorldPosition(this.sharedLightUniforms.uTorchSpillPos.value);
    this.consoleSpillAnchor.getWorldPosition(this.sharedLightUniforms.uConsoleSpillPos.value);
    this.rimLightMount.getWorldPosition(this.sharedLightUniforms.uRimLightPos.value);
    this.torchMount.getWorldQuaternion(this.scratchQuat);
    this.sharedLightUniforms.uTorchDir.value.set(0, 0, -1).applyQuaternion(this.scratchQuat).normalize();
    // Beam backscatter source: lit water column ~1.4m down the beam, lifted slightly above it
    this.sharedLightUniforms.uBeamScatterPos.value
      .copy(this.sharedLightUniforms.uTorchSpillPos.value)
      .addScaledVector(this.sharedLightUniforms.uTorchDir.value, 1.4);
    this.sharedLightUniforms.uBeamScatterPos.value.y += 0.45;
  }

  public setLocalSpillStrengths(torchSpill: number, consoleSpill: number): void {
    this.sharedLightUniforms.uTorchSpillStrength.value = torchSpill;
    this.sharedLightUniforms.uConsoleSpillStrength.value = consoleSpill;
  }

  public getTorchSpillStrength(): number {
    return this.sharedLightUniforms.uTorchSpillStrength.value;
  }

  /**
   * Fin blade flex drove the old procedural fin shader only. The sculpted model's fins are rigid
   * skinned blades carried by the ankle joints, so this is intentionally a no-op.
   */
  public setFinFlex(
    _leftBend: number,
    _rightBend: number,
    _leftTwist = 0,
    _rightTwist = 0
  ): void {
    // no-op
  }

  public getWristCameraTargets(
    outCamPos: THREE.Vector3,
    outLookAt: THREE.Vector3
  ): void {
    this.wristCameraAnchor.getWorldPosition(outCamPos);
    this.wristLookAnchor.getWorldPosition(outLookAt);
  }
}
