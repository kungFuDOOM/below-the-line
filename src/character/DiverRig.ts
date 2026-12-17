import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone as cloneSkinnedObject } from 'three/addons/utils/SkeletonUtils.js';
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

export interface SharedDiverLightUniforms {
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

export interface RimShaderOptions {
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
   * highlight streaks blending smoothly across the curved domed ends.
   */
  barrelAxis?: THREE.Vector3;
  streakWeight?: number;
  streakPower?: number;
  /** Procedural dark-water metallic reflection weight (for metalness ~0.8+ without an env map) */
  metalRefl?: number;
  /** Additive linear floor for local torch/console spill (keep very low on near-black neoprene) */
  spillFloor?: number;
  /** Weight for warm torch specular glint (0 on matte black neoprene so torch never paints peach-tan skin) */
  torchSpecWeight?: number;
  /** Weight for direct torch spill (separate from console spill; keep low on black neoprene) */
  torchSpillWeight?: number;
  /** 0..1: how much warm peach uTorchSpillColor tints body fill & torch bounce (0 = neutral cool water) */
  warmTintWeight?: number;
  hasRimBoost?: boolean;
  finFlexUniforms?: {
    uFinBend: { value: number };
    uFinTwist: { value: number };
  };
}

/**
 * Adds a zero-extra-light underwater directional rim-fill + soft fresnel silhouette rim +
 * local torch/console bounce spill + procedural brushed-metal reflection/anisotropic streaks
 * directly into opaque MeshStandardMaterial / MeshPhysicalMaterial (leaves abyss #000000 untouched).
 */
export function applyDiverRimShader(
  mat: THREE.MeshStandardMaterial | THREE.MeshPhysicalMaterial,
  shared: SharedDiverLightUniforms,
  opts: RimShaderOptions
): void {
  const rimColor = new THREE.Color(opts.rimHex);
  const hasFlex = Boolean(opts.finFlexUniforms);
  const hasBoost = Boolean(opts.hasRimBoost);
  const hasAxis = Boolean(opts.barrelAxis);
  const hasMetal = (opts.metalRefl ?? 0) > 0.001;
  const matTag = mat instanceof THREE.MeshPhysicalMaterial ? 'phys' : 'std';
  mat.customProgramCacheKey = () =>
    `btl-diver-rim-v8-${matTag}-${hasFlex ? 'flex' : 'rigid'}${hasBoost ? '-boost' : ''}${hasAxis ? '-axis' : ''}${hasMetal ? '-metal' : ''}`;

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uBounceWeight = { value: opts.bounceWeight ?? 0 };
    shader.uniforms.uRimUpBias = { value: opts.rimUpBias ?? 0 };
    shader.uniforms.uSpillFloor = { value: opts.spillFloor ?? 0.004 };
    shader.uniforms.uTorchSpecWeight = { value: opts.torchSpecWeight ?? 0 };
    shader.uniforms.uTorchSpillWeight = { value: opts.torchSpillWeight ?? opts.spillWeight };
    shader.uniforms.uWarmTintWeight = { value: opts.warmTintWeight ?? 0 };
    shader.uniforms.uBeamScatterPos = shared.uBeamScatterPos;
    if (opts.barrelAxis) {
      shader.uniforms.uBtlAxisObj = { value: opts.barrelAxis.clone().normalize() };
      shader.uniforms.uStreakWeight = { value: opts.streakWeight ?? 0.65 };
      shader.uniforms.uStreakPower = { value: opts.streakPower ?? 26.0 };
    }
    if (hasMetal) {
      shader.uniforms.uMetalRefl = { value: opts.metalRefl ?? 0.45 };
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
    // SkinnedMesh geometries automatically emit exact skinned world pos, normal & cylinder axis.
    vert = vert
      .replace(
        '#include <defaultnormal_vertex>',
        `#include <defaultnormal_vertex>
vBtlWorldNormal = normalize( mat3( modelMatrix ) * objectNormal );
${hasBoost ? 'vBtlRimBoost = aRimBoost;' : ''}
${
  hasAxis
    ? `#ifdef USE_SKINNING
vBtlAxis = normalize( mat3( modelMatrix ) * ( skinMatrix * vec4( uBtlAxisObj, 0.0 ) ).xyz );
#else
vBtlAxis = normalize( mat3( modelMatrix ) * uBtlAxisObj );
#endif`
    : ''
}`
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
uniform float uSpillFloor;
uniform float uTorchSpecWeight;
uniform float uTorchSpillWeight;
uniform float uWarmTintWeight;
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
uniform float uStreakPower;`
    : ''
}
${hasMetal ? 'uniform float uMetalRefl;' : ''}`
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

// Subtle roughness modulation preserving material texture (brushed steel grain / neoprene weave)
float btlRoughMod = clamp( 1.18 - roughnessFactor * 0.42, 0.72, 1.12 );
float btlTopBias = 0.56 + 0.44 * clamp( btlWN.y * 0.60 + 0.40, 0.0, 1.0 );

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
vec3 btlCoolScatter = mix( vec3( 0.62, 0.78, 0.86 ), uTorchSpillColor, uWarmTintWeight );
if ( uBodyFill > 0.001 ) {
  float btlRimFillAtten = 1.0 / ( 1.0 + 0.14 * btlRimDist * btlRimDist );
  float btlVolumeCurve = 0.44 + 0.56 * btlNdotV;
  vec3 btlBodyTint = mix( vec3( 0.64, 0.78, 0.86 ), uTorchSpillColor, clamp( uTorchSpillStrength * 0.14 * uWarmTintWeight, 0.0, 0.18 ) );
  float btlFillBoost = ${hasBoost ? '1.0 + 0.48 * vBtlRimBoost' : '1.0'};
  totalEmissiveRadiance += diffuseColor.rgb * btlBodyTint * ( btlWrapRim * btlTopBias * btlRimFillAtten * btlVolumeCurve * uBodyFill * btlFillBoost );
}

// Soft underwater grazing Fresnel rim separating the silhouette from abyssal black
float btlRimUp = mix( 1.0, smoothstep( -0.35, 0.45, btlWN.y ), uRimUpBias );
totalEmissiveRadiance += btlRimTint * ( btlFresnel * uRimStrength * btlTopBias * btlRoughMod * btlRimUp );

// Torch-beam backscatter: the lit water column & marine snow ahead of the diver act as a broad,
// faint fill on the diver only (emissive term, no scene light; scales with torch mode)
vec3 btlScVec = uBeamScatterPos - vBtlWorldPos;
float btlScDist = length( btlScVec );
vec3 btlScL = btlScVec / max( btlScDist, 0.001 );
if ( uBounceWeight > 0.001 && uTorchSpillStrength > 0.001 ) {
  float btlScWrap = clamp( dot( btlWN, btlScL ) * 0.5 + 0.5, 0.0, 1.0 );
  float btlScAtten = 1.0 / ( 1.0 + 0.10 * btlScDist * btlScDist );
  totalEmissiveRadiance += ( diffuseColor.rgb * 1.45 + vec3( uSpillFloor * 0.6 ) ) * btlCoolScatter
    * ( btlScWrap * btlScWrap * btlScAtten * uBounceWeight * uTorchSpillStrength * 1.25 );
}
${
  hasMetal
    ? `// Procedural dark-cavern metallic reflection (zero env map, zero extra scene light):
// reflects V across N (perturbed by brushed normal map via view-space normal delta) so metalness ~0.8+
// steel tanks, bands, and manifold read unmistakably as brushed metal with deep dark flanks & crisp glints.
{
  vec3 btlRefl = reflect( -btlWorldView, btlWN );
  float btlMetalFres = pow( 1.0 - btlNdotV, 4.0 );
  vec3 btlF0 = mix( diffuseColor.rgb, vec3( 0.88, 0.94, 0.98 ), btlMetalFres * 0.60 );
  // High-contrast dark-cavern metallic reflection: deep abyssal shadow flanks + focused overhead glint band
  float btlSkyBand = smoothstep( 0.05, 0.92, btlRefl.y );
  float btlHorizonRidge = exp( -pow( ( btlRefl.y - 0.34 ) * 3.8, 2.0 ) );
  // Directional metallic reflection lobes toward personal rim light and warm torch water backscatter
  float btlReflRim = pow( max( dot( btlRefl, btlRimL ), 0.0 ), mix( 26.0, 6.0, roughnessFactor ) );
  float btlReflBeam = pow( max( dot( btlRefl, btlScL ), 0.0 ), mix( 18.0, 5.0, roughnessFactor ) );
  vec3 btlEnvCol =
    vec3( 0.010, 0.016, 0.022 ) * ( 0.12 + 0.88 * btlSkyBand ) +
    vec3( 0.055, 0.074, 0.088 ) * btlHorizonRidge * ( 0.25 + 0.75 * btlWrapRim ) +
    vec3( 0.30, 0.38, 0.44 ) * btlReflRim * 0.75 +
    uTorchSpillColor * ( btlReflBeam * 0.24 * uTorchSpillStrength );
  totalEmissiveRadiance += btlF0 * btlEnvCol * ( uMetalRefl * btlRoughMod );
}`
    : ''
}
${
  hasAxis
    ? `// Lengthwise brushed-steel anisotropic barrel streaks: half-vectors projected perpendicular to the
// skinned cylinder axis create a continuous metallic specular streak along each brushed steel cylinder,
// blending smoothly across the curved domed ends with zero abrupt ring or seam.
{
  vec3 btlAx = normalize( vBtlAxis );
  float btlAxDot = abs( dot( btlWN, btlAx ) );
  float btlBarrelMask = 1.0 - smoothstep( 0.20, 0.82, btlAxDot );
  vec3 btlHr = btlRimL + btlWorldView;
  btlHr -= btlAx * dot( btlHr, btlAx );
  float btlNdotHr = max( dot( btlWN, normalize( btlHr + vec3( 0.0, 1e-4, 0.0 ) ) ), 0.0 );
  float btlStreakSharp = pow( btlNdotHr, uStreakPower );
  float btlStreakBroad = pow( btlNdotHr, uStreakPower * 0.22 );
  vec3 btlHb = btlScL + btlWorldView;
  btlHb -= btlAx * dot( btlHb, btlAx );
  float btlNdotHb = max( dot( btlWN, normalize( btlHb + vec3( 0.0, 1e-4, 0.0 ) ) ), 0.0 );
  float btlStreakWarm = pow( btlNdotHb, uStreakPower * 0.55 );
  // Metallic specular tinted by steel albedo (sharp anisotropic brushed ridge, dark steel flanks)
  vec3 btlMetalTint = mix( diffuseColor.rgb, vec3( 0.86, 0.92, 0.96 ), 0.30 );
  vec3 btlAniso = btlMetalTint * ( vec3( 0.72, 0.82, 0.90 ) * btlStreakSharp + vec3( 0.075, 0.095, 0.115 ) * btlStreakBroad )
    + btlMetalTint * uTorchSpillColor * ( 0.34 * btlStreakWarm * uTorchSpillStrength );
  totalEmissiveRadiance += btlAniso * ( uStreakWeight * btlBarrelMask * btlRoughMod );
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

// Wet-rubber / brushed-steel / glass specular glint from existing rim light & optional torch glint
if ( uSpecWeight > 0.001 ) {
  vec3 btlRimH = normalize( btlRimL + btlWorldView );
  float btlSpecRim = pow( max( dot( btlWN, btlRimH ), 0.0 ), uSpecPower );
  float btlBrushedFill = pow( clamp( dot( btlWN, btlRimL ) * 0.55 + 0.45, 0.0, 1.0 ), 2.2 ) * ( 1.0 - roughnessFactor ) * 0.16;
  totalEmissiveRadiance += btlRimTint * ( ( btlSpecRim * 0.45 + btlBrushedFill ) * uSpecWeight * btlRoughMod );

  if ( uTorchSpecWeight > 0.001 && uTorchSpillStrength > 0.001 ) {
    vec3 btlTorchH = normalize( btlTorchL + btlWorldView );
    float btlSpecTorch = pow( max( dot( btlWN, btlTorchH ), 0.0 ), uSpecPower * 0.85 );
    float btlTorchAtten = 1.0 / ( 1.0 + 1.8 * btlTorchDist * btlTorchDist );
    float btlSmoothScale = clamp( 1.15 - roughnessFactor * 0.75, 0.25, 1.0 );
    totalEmissiveRadiance += uTorchSpillColor * ( btlSpecTorch * uTorchSpecWeight * btlTorchAtten * uTorchSpillStrength * 0.82 * btlRoughMod * btlSmoothScale );
  }
}

if ( uTorchSpillWeight > 0.001 && uTorchSpillStrength > 0.001 ) {
  float ndotlTorch = clamp( dot( btlWN, btlTorchL ) * 0.72 + 0.28, 0.0, 1.0 );
  float attenTorch = 1.0 / ( 1.0 + 2.6 * btlTorchDist * btlTorchDist );
  float rangeTorch = smoothstep( 2.15, 0.18, btlTorchDist );
  totalEmissiveRadiance += ( diffuseColor.rgb + vec3( uSpillFloor ) ) * btlCoolScatter * ( ndotlTorch * attenTorch * rangeTorch * uTorchSpillStrength * uTorchSpillWeight * 1.15 );
}

if ( uConsoleSpillStrength > 0.001 ) {
  vec3 toCon = uConsoleSpillPos - vBtlWorldPos;
  float dCon = length( toCon );
  vec3 lCon = toCon / max( dCon, 0.001 );
  float ndotlCon = clamp( dot( btlWN, lCon ) * 0.62 + 0.38, 0.0, 1.0 );
  float attenCon = 1.0 / ( 1.0 + 8.5 * dCon * dCon );
  float rangeCon = smoothstep( 0.72, 0.04, dCon );
  // Keep near-black neoprene genuinely black under console spill, catching subtle curved specular + gentle phosphor sheen
  vec3 btlConH = normalize( lCon + btlWorldView );
  float btlConSpec = pow( max( dot( btlWN, btlConH ), 0.0 ), max( uSpecPower * 0.75, 14.0 ) ) * 0.065;
  totalEmissiveRadiance += ( ( diffuseColor.rgb * 1.35 + vec3( uSpillFloor ) ) * ndotlCon + vec3( btlConSpec ) ) * vec3( 0.56, 0.86, 0.72 ) * ( attenCon * rangeCon * uConsoleSpillStrength * uSpillWeight );
}`
      );
  };
}

export interface ModelRegionShading {
  /** Output brightness scale reached on the legs/fins behind the hips, so the near legs recede behind the torso. */
  legScale?: number;
}

/**
 * Chains a small bind-space (pre-skinning) region shading pass onto a model material that already
 * carries the diver rim shader. Bind-space masks follow the skinned surface exactly through any pose.
 */
export function applyModelRegionShading(mat: THREE.MeshStandardMaterial, opts: ModelRegionShading): void {
  const prevCompile = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey();
  const tag = `${opts.legScale !== undefined ? 'l' : ''}`;
  mat.customProgramCacheKey = () => `${prevKey}-region-${tag}`;
  mat.onBeforeCompile = (shader, renderer) => {
    prevCompile.call(mat, shader, renderer);
    shader.uniforms.uBtlLegScale = { value: opts.legScale ?? 1.0 };
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vBtlBindPos;`
      )
      .replace(
        '#include <beginnormal_vertex>',
        `#include <beginnormal_vertex>
vBtlBindPos = position;`
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vBtlBindPos;
uniform float uBtlLegScale;`
      )
      .replace(
        '#include <opaque_fragment>',
        `float btlRegionScale = ${opts.legScale !== undefined ? 'mix( 1.0, uBtlLegScale, smoothstep( -0.04, 0.32, vBtlBindPos.z ) )' : '1.0'};
outgoingLight *= btlRegionScale;
#include <opaque_fragment>`
      );
  };
}

/** Skin joint names in the cave_diver.glb armature (identical to the animator's rig joints). */
export const BONE_NAMES = [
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
export type DiverBoneName = (typeof BONE_NAMES)[number];

/** rig.root-space z of the model's hips (its RootBone): centres the torso on the rig origin. */
export const MODEL_HIP_Z = 0.27;
/** Subtle head lift / scale on HeadPivot so the hooded head reads cleanly above the twinset manifold. */
export const HEAD_RAISE_Y = 0.018;
export const HEAD_SCALE = 1.07;

export interface ClonedAiDiver {
  root: THREE.Group;
  bones: Record<DiverBoneName, THREE.Bone>;
  torchMount: THREE.Object3D;
  slateMount: THREE.Object3D;
  lightUniforms: SharedDiverLightUniforms;
  updateLightUniforms: (torchStrength: number) => void;
}

export class DiverRig {
  private static templatePromise: Promise<THREE.Group> | null = null;

  /**
   * Loads and caches the raw cave_diver.glb scene once so player & AI buddies share parsed geometry/textures.
   */
  public static loadRawTemplate(): Promise<THREE.Group> {
    if (!DiverRig.templatePromise) {
      DiverRig.templatePromise = new GLTFLoader()
        .loadAsync(diverModelUrl)
        .then((gltf) => gltf.scene);
    }
    return DiverRig.templatePromise;
  }

  /**
   * Loads cave_diver.glb once and returns a fresh SkeletonUtils.clone with cloned materials
   * so player and AI buddies share the single asset fetch with independent skeletons and materials.
   */
  public static async cloneModel(): Promise<THREE.Object3D> {
    const template = await DiverRig.loadRawTemplate();
    const cloned = cloneSkinnedObject(template);
    cloned.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      if (Array.isArray(mesh.material)) {
        mesh.material = mesh.material.map((m) => m.clone());
      } else if (mesh.material) {
        mesh.material = mesh.material.clone();
      }
    });
    return cloned;
  }

  /**
   * Loads the sculpted, rigged cave-diver GLB (CC-BY-4.0 "Scuba Diver" by turelljc, adapted) and
   * builds the rig around its own skeleton. Resolve this before the first rendered frame.
   */
  public static async load(): Promise<DiverRig> {
    const model = await DiverRig.cloneModel();
    return new DiverRig(model);
  }

  /**
   * Creates an articulated AI diver clone (Legend / Support Diver) from the exact same cached
   * cave_diver.glb via SkeletonUtils.clone — zero extra network fetches, zero shadow draws, zero primitives.
   */
  public static async createAiClone(name = 'AiDiver'): Promise<ClonedAiDiver> {
    const template = await DiverRig.loadRawTemplate();
    const model = cloneSkinnedObject(template);
    const root = new THREE.Group();
    root.name = name;

    const bones = {} as Record<DiverBoneName, THREE.Bone>;
    for (const bName of BONE_NAMES) {
      const obj = model.getObjectByName(bName);
      if (!obj || !(obj as THREE.Bone).isBone) {
        throw new Error(`cave_diver.glb clone is missing skin joint "${bName}"`);
      }
      const bone = obj as THREE.Bone;
      bone.quaternion.identity();
      bone.scale.set(1, 1, 1);
      bones[bName] = bone;
    }
    bones.HeadPivot.position.y += HEAD_RAISE_Y;
    bones.HeadPivot.scale.setScalar(HEAD_SCALE);

    model.position.set(0, 0, MODEL_HIP_Z);
    root.add(model);

    const lightUniforms: SharedDiverLightUniforms = {
      uTorchSpillPos: { value: new THREE.Vector3() },
      uTorchDir: { value: new THREE.Vector3(0, 0, -1) },
      uTorchSpillColor: { value: new THREE.Color(0xffe4b8) },
      uTorchSpillStrength: { value: 1.0 },
      uConsoleSpillPos: { value: new THREE.Vector3() },
      uConsoleSpillStrength: { value: 0.0 },
      uRimLightPos: { value: new THREE.Vector3() },
      uBeamScatterPos: { value: new THREE.Vector3() },
    };

    const tex = getSharedDiverTextures();
    model.traverse((obj) => {
      const mesh = obj as THREE.SkinnedMesh;
      if (!mesh.isMesh) return;
      mesh.frustumCulled = false;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      const origMat = mesh.material as THREE.MeshStandardMaterial;
      if (!origMat || !origMat.isMeshStandardMaterial) return;
      const mat = origMat.clone();
      mesh.material = mat;

      switch (mat.name) {
        case 'Diver_Body':
          applyDiverRimShader(mat, lightUniforms, {
            rimHex: 0x5c8ca0,
            rimStrength: 0.36,
            rimPower: 2.35,
            bodyFill: 0.92,
            spillWeight: 0.44,
            torchSpillWeight: 0.22,
            torchSpecWeight: 0.04,
            warmTintWeight: 0.18,
            spillFloor: 0.0024,
            specWeight: 0.28,
            specPower: 22.0,
            torchRimTint: 0.25,
            bounceWeight: 0.24,
            rimUpBias: 0.20,
          });
          break;
        case 'Diver_Tanks':
          mat.color.set(0x74808a);
          mat.metalness = 0.84;
          mat.roughness = 1.0;
          mat.roughnessMap = tex.steelRoughness;
          mat.normalMap = tex.steelNormal;
          mat.normalScale.set(0.85, 0.85);
          mat.needsUpdate = true;
          applyDiverRimShader(mat, lightUniforms, {
            rimHex: 0x628ba0,
            rimStrength: 0.22,
            rimPower: 2.8,
            bodyFill: 0.12,
            spillWeight: 0.34,
            torchSpillWeight: 0.28,
            torchSpecWeight: 0.36,
            warmTintWeight: 0.65,
            spillFloor: 0.002,
            specWeight: 0.46,
            specPower: 42.0,
            torchRimTint: 0.45,
            bounceWeight: 0.30,
            rimUpBias: 0.45,
            barrelAxis: new THREE.Vector3(0, 0, 1),
            streakWeight: 0.85,
            streakPower: 38.0,
            metalRefl: 0.56,
          });
          break;
        case 'Diver_TankHardware':
          mat.color.set(0xa8b6c0);
          mat.metalness = 0.88;
          mat.roughness = 0.26;
          mat.normalMap = tex.steelNormal;
          mat.normalScale.set(0.35, 0.35);
          mat.needsUpdate = true;
          applyDiverRimShader(mat, lightUniforms, {
            rimHex: 0x7aa6bc,
            rimStrength: 0.26,
            rimPower: 2.6,
            bodyFill: 0.16,
            spillWeight: 0.38,
            torchSpillWeight: 0.28,
            torchSpecWeight: 0.42,
            warmTintWeight: 0.65,
            spillFloor: 0.002,
            specWeight: 0.58,
            specPower: 50.0,
            torchRimTint: 0.45,
            bounceWeight: 0.30,
            rimUpBias: 0.40,
            metalRefl: 0.68,
          });
          break;
        case 'Diver_Objects':
          mat.color.set(0x6c757d);
          mat.metalness = 0.14;
          mat.roughness = 0.84;
          mat.needsUpdate = true;
          applyDiverRimShader(mat, lightUniforms, {
            rimHex: 0x527888,
            rimStrength: 0.26,
            rimPower: 2.4,
            bodyFill: 0.64,
            spillWeight: 0.42,
            torchSpillWeight: 0.16,
            torchSpecWeight: 0.0,
            warmTintWeight: 0.1,
            spillFloor: 0.002,
            specWeight: 0.22,
            specPower: 20.0,
            torchRimTint: 0.12,
            bounceWeight: 0.18,
            rimUpBias: 0.35,
          });
          break;
        case 'Diving_Mask':
          applyDiverRimShader(mat, lightUniforms, {
            rimHex: 0x86ccdf,
            rimStrength: 0.45,
            rimPower: 2.2,
            bodyFill: 0.65,
            spillWeight: 0.55,
            torchSpillWeight: 0.28,
            torchSpecWeight: 0.35,
            warmTintWeight: 0.20,
            spillFloor: 0.004,
            specWeight: 0.60,
            specPower: 46.0,
            torchRimTint: 0.20,
          });
          break;
        case 'plastic':
          mat.color.set(0x2c3238);
          mat.roughness = 0.66;
          applyDiverRimShader(mat, lightUniforms, {
            rimHex: 0x4e7486,
            rimStrength: 0.18,
            rimPower: 2.6,
            bodyFill: 0.38,
            spillWeight: 0.35,
            torchSpillWeight: 0.12,
            torchSpecWeight: 0.0,
            warmTintWeight: 0.0,
            spillFloor: 0.0014,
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

    const torchMount = new THREE.Object3D();
    torchMount.position.set(0.044, -0.004, -0.438);
    bones.RightElbow.add(torchMount);

    const slateMount = new THREE.Object3D();
    slateMount.position.set(-0.02, 0.02, -0.34);
    bones.LeftElbow.add(slateMount);

    const rimAnchor = new THREE.Object3D();
    rimAnchor.position.set(0.06, 0.58, -0.36);
    bones.TorsoPivot.add(rimAnchor);

    const tmpQuat = new THREE.Quaternion();
    const updateLightUniforms = (torchStrength: number): void => {
      lightUniforms.uTorchSpillStrength.value = torchStrength;
      torchMount.getWorldPosition(lightUniforms.uTorchSpillPos.value);
      torchMount.getWorldQuaternion(tmpQuat);
      lightUniforms.uTorchDir.value.set(0, 0, -1).applyQuaternion(tmpQuat).normalize();
      rimAnchor.getWorldPosition(lightUniforms.uRimLightPos.value);
      lightUniforms.uBeamScatterPos.value
        .copy(lightUniforms.uTorchSpillPos.value)
        .addScaledVector(lightUniforms.uTorchDir.value, 1.3);
      lightUniforms.uBeamScatterPos.value.y += 0.35;
    };

    root.updateMatrixWorld(true);
    updateLightUniforms(1.0);

    return {
      root,
      bones,
      torchMount,
      slateMount,
      lightUniforms,
      updateLightUniforms,
    };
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
  public readonly leftPalmAnchor = new THREE.Object3D();
  public readonly rightPalmAnchor = new THREE.Object3D();
  public readonly longHoseOriginAnchor = new THREE.Object3D();
  /** Left-ribcage mount for Level 3 tucked 450 ft free-flowing cylinder + whipping hose. */
  public readonly freeFlowTankMount = new THREE.Object3D();

  // Display meshes / materials exposed to DiegeticGearDisplay & AbyssSceneRig
  public readonly wristDisplayMesh: THREE.Mesh;
  public readonly wristDisplayMaterial: THREE.MeshStandardMaterial;
  public readonly wristDecoLedMesh: THREE.Mesh;
  public readonly wristDecoLedMaterial: THREE.MeshBasicMaterial;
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
    //    rim / torch-bounce / beam-backscatter & brushed-metal reflection treatment so the
    //    near-black wet neoprene and brushed steel twinset read cleanly against #000000 abyss.
    //    No environment map and no new lights.
    // =========================================================================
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
          // Near-black wet neoprene suit, hood, balaclava, dive gloves, regulator & white/gold fins
          // Keep warm torch tint/spec at 0 on matte black neoprene so cheek/neck/arm never glow peach-tan
          applyDiverRimShader(mat, this.sharedLightUniforms, {
            rimHex: 0x527a8b,
            rimStrength: 0.30,
            rimPower: 2.55,
            bodyFill: 0.80,
            spillWeight: 0.38,
            torchSpillWeight: 0.10,
            torchSpecWeight: 0.0,
            warmTintWeight: 0.0,
            spillFloor: 0.0016,
            specWeight: 0.26,
            specPower: 22.0,
            torchRimTint: 0.0,
            bounceWeight: 0.12,
            rimUpBias: 0.22,
          });
          applyModelRegionShading(mat, { legScale: 0.52 });
          // Arms cast the only diver shadows that can land in the beam
          mesh.castShadow = true;
          break;
        case 'Diver_Tanks':
          // Sleek brushed-steel twin scuba cylinders (high-contrast raw brushed steel: dark metallic flanks + sharp lengthwise streak)
          mat.color.set(0x6c767e);
          mat.metalness = 0.84;
          mat.roughness = 1.0;
          mat.roughnessMap = tex.steelRoughness; // ~0.29..0.43 (avg ~0.35 brushed steel)
          mat.normalMap = tex.steelNormal;
          mat.normalScale.set(0.85, 0.85);
          mat.needsUpdate = true;
          applyDiverRimShader(mat, this.sharedLightUniforms, {
            rimHex: 0x5a7f92,
            rimStrength: 0.16,
            rimPower: 3.1,
            bodyFill: 0.06,
            spillWeight: 0.30,
            torchSpillWeight: 0.24,
            torchSpecWeight: 0.32,
            warmTintWeight: 0.65,
            spillFloor: 0.0012,
            specWeight: 0.42,
            specPower: 46.0,
            torchRimTint: 0.40,
            bounceWeight: 0.24,
            rimUpBias: 0.55,
            barrelAxis: new THREE.Vector3(0, 0, 1),
            streakWeight: 0.85,
            streakPower: 42.0,
            metalRefl: 0.52,
          });
          break;
        case 'Diver_TankHardware':
          // Two satin stainless steel twinset tank bands, bolts, isolation manifold & twin valves
          mat.color.set(0xa4b0ba);
          mat.metalness = 0.88;
          mat.roughness = 0.26;
          mat.normalMap = tex.steelNormal;
          mat.normalScale.set(0.35, 0.35);
          mat.needsUpdate = true;
          applyDiverRimShader(mat, this.sharedLightUniforms, {
            rimHex: 0x7aa6bc,
            rimStrength: 0.24,
            rimPower: 2.7,
            bodyFill: 0.12,
            spillWeight: 0.38,
            torchSpillWeight: 0.28,
            torchSpecWeight: 0.42,
            warmTintWeight: 0.65,
            spillFloor: 0.0018,
            specWeight: 0.58,
            specPower: 54.0,
            torchRimTint: 0.42,
            bounceWeight: 0.28,
            rimUpBias: 0.42,
            metalRefl: 0.68,
          });
          break;
        case 'Diver_Objects':
          // Black ballistic-nylon BCD wing/backplate, harness straps, chest gauges, rubber valve knobs & LED bezel
          mat.color.set(0x687078);
          mat.metalness = 0.14;
          mat.roughness = 0.84;
          mat.needsUpdate = true;
          applyDiverRimShader(mat, this.sharedLightUniforms, {
            rimHex: 0x4b6c7b,
            rimStrength: 0.22,
            rimPower: 2.5,
            bodyFill: 0.58,
            spillWeight: 0.40,
            torchSpillWeight: 0.12,
            torchSpecWeight: 0.0,
            warmTintWeight: 0.0,
            spillFloor: 0.0016,
            specWeight: 0.20,
            specPower: 20.0,
            torchRimTint: 0.0,
            bounceWeight: 0.12,
            rimUpBias: 0.40,
          });
          break;
        case 'Diving_Mask':
          applyDiverRimShader(mat, this.sharedLightUniforms, {
            rimHex: 0x7cc0d4,
            rimStrength: 0.40,
            rimPower: 2.3,
            bodyFill: 0.60,
            spillWeight: 0.50,
            torchSpillWeight: 0.25,
            torchSpecWeight: 0.35,
            warmTintWeight: 0.20,
            spillFloor: 0.004,
            specWeight: 0.60,
            specPower: 48.0,
            torchRimTint: 0.20,
          });
          break;
        case 'plastic':
          // Dark matte rubber scuba hoses (seated onto the twin first-stage turrets in Blender)
          mat.color.set(0x2c3238);
          mat.roughness = 0.66;
          applyDiverRimShader(mat, this.sharedLightUniforms, {
            rimHex: 0x4e7486,
            rimStrength: 0.16,
            rimPower: 2.6,
            bodyFill: 0.34,
            spillWeight: 0.35,
            torchSpillWeight: 0.10,
            torchSpecWeight: 0.0,
            warmTintWeight: 0.0,
            spillFloor: 0.0014,
            specWeight: 0.18,
            specPower: 24.0,
            torchRimTint: 0.0,
            bounceWeight: 0.10,
          });
          break;
        default:
          break;
      }
    });

    // Opaque near-black matte rubber for the separate equipment props (torch canister, console boot)
    const rubberMat = new THREE.MeshStandardMaterial({
      color: 0x161b20,
      roughness: 0.72,
      roughnessMap: tex.neopreneRoughness,
      normalMap: tex.neopreneNormal,
      normalScale: new THREE.Vector2(0.18, 0.18),
      metalness: 0.08,
    });
    applyDiverRimShader(rubberMat, this.sharedLightUniforms, {
      rimHex: 0x476b7a,
      rimStrength: 0.24,
      rimPower: 2.55,
      bodyFill: 0.64,
      spillWeight: 0.42,
      torchSpillWeight: 0.16,
      torchSpecWeight: 0.06,
      warmTintWeight: 0.15,
      spillFloor: 0.0022,
      specWeight: 0.24,
      specPower: 22.0,
      torchRimTint: 0.10,
      bounceWeight: 0.14,
      rimUpBias: 0.25,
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

    this.wristDecoLedMaterial = new THREE.MeshBasicMaterial({
      color: 0x220808,
      toneMapped: true,
    });

    // =========================================================================
    // 2. TORSO MOUNTS: BCD swell target, back-tank PSI LED bar in the twinset valley, rim light
    // =========================================================================
    this.bcdSwellGroup.name = 'BcdSwellGroup';
    this.torsoPivot.add(this.bcdSwellGroup);

    // Twin cylinders (Blender asset): axes at x = +/-0.064, y = 0.210 (r = 0.056, dorsal crown 0.266),
    // waterproof matte-black LED housing seated in the twinset valley at y = 0.256, z = -0.286 (between
    // the upper band at z = -0.382 and lower band at z = -0.190). Seat the slim segmented LED bar flush.
    this.psiStripMount.position.set(0, 0.2572, -0.286);
    this.psiStripMount.scale.set(1, 1, 1);
    this.torsoPivot.add(this.psiStripMount);

    // Personal rim light above the shoulders/neck of this model (shoulders z -0.5, head z ~-0.65)
    this.rimLightMount.position.set(0.06, 0.60, -0.40);
    this.torsoPivot.add(this.rimLightMount);

    // Long-hose regulator origin on the right-side first-stage turret & palm IK anchors (Level 2)
    this.longHoseOriginAnchor.position.set(0.095, 0.215, -0.455);
    this.torsoPivot.add(this.longHoseOriginAnchor);

    this.leftPalmAnchor.position.set(0.0, -0.015, -0.33);
    this.leftElbow.add(this.leftPalmAnchor);

    this.rightPalmAnchor.position.set(0.0, -0.015, -0.33);
    this.rightElbow.add(this.rightPalmAnchor);

    // Left-ribcage stage tank mount (visible only during Level 3 450 ft blown regulator beat)
    this.freeFlowTankMount.position.set(-0.24, -0.02, -0.32);
    this.torsoPivot.add(this.freeFlowTankMount);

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

    // Tiny physical red deco-violation LED dome on the upper-right wrist console bezel (zero extra scene lights)
    const decoLedGeo = new THREE.SphereGeometry(0.0052, 10, 8);
    decoLedGeo.scale(1.0, 0.55, 1.0);
    this.wristDecoLedMesh = new THREE.Mesh(decoLedGeo, this.wristDecoLedMaterial);
    this.wristDecoLedMesh.name = 'WristDecoViolationLed';
    this.wristDecoLedMesh.position.set(0.057, 0.0175, -0.058);
    this.wristConsoleGroup.add(this.wristDecoLedMesh);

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
