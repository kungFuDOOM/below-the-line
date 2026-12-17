     1|BELOW THE LINE — Third-Person Three.js Master Specification (Agent Handoff)
     2|Concept: A third-person, 100% diegetic cave-diving survival horror simulator built in Three.js + TypeScript, grounded in real fatal cave-diving incidents documented by @ScaryInteresting.
     3|Why Third-Person Amplifies Thalassophobia: Unlike first-person games where the void is just a black screen, third-person framing puts your tiny, isolated human silhouette in the middle of an impossibly vast, bottomless black cavern. Seeing your diver's small dive light cutting into infinite darkness—with nothing beneath their dangling fins—triggers visceral scale dread, while pulling the camera tight over the shoulder in claustrophobic tunnels creates suffocating pressure.
     4|Reference Incidents:
     5| * Level 1 (The Shaft): [http://www.youtube.com/watch?v=ZgowoQxDKEA](http://www.youtube.com/watch?v=ZgowoQxDKEA)
     6| * Level 2 (Jiudan North): [http://www.youtube.com/watch?v=nIJ_LoMJjSQ](http://www.youtube.com/watch?v=nIJ_LoMJjSQ)
     7| * Level 3 (Zacatón): [http://www.youtube.com/watch?v=5jnbwJCVu44](http://www.youtube.com/watch?v=5jnbwJCVu44)
     8|Target Stack: Vite, TypeScript, Three.js (three), three-mesh-bvh (concave cave collision, camera collision & raycasting), three/addons/postprocessing, and native Web Audio API (100% procedural audio—zero external asset dependencies required to prototype).
     9|1. Design Pillars & Hard Anti-Patterns
    10|Core Pillars
    11| * Scale Dread Over Jump Scares: Terror comes from seeing one fragile diver suspended over bottomless black water, blinding volumetric silt clouds, failing hardware, and physiological breakdown.
    12| * Dead Space-Style Diegetic Telemetry: Zero floating DOM HUD during gameplay (no health bars, minimaps, or quest markers). All survival data lives directly on the diver's physical gear (tank LED strips, wrist computer zoom, regulator hoses, bubble streams, and body posture).
    13| * Calm Precision vs. Lethal Panic: Rushing triggers frantic flutter-kicks that obliterate visibility with silt, spike CO₂, burn gas twice as fast, and cause decompression sickness.
    14|Strict Anti-Patterns (DO NOT IMPLEMENT)
    15| * No sea monsters, ghosts, or jump-scare creatures. Distant shadows are rock formations, AI teammates, or subtle nitrogen-narcosis hallucinations that dissolve under direct light.
    16| * No orchestral horror stings.
    17| * No illuminated floors beneath deep drop-offs. Deep water must clamp cleanly to matte black (#000000).
    18| * No camera clipping through cave geometry. Camera must continuously resolve against the cave BVH.
    19|2. Repository & Module Architecture
    20|/src
    21|  main.ts                        // WebGLRenderer, fixed 60Hz physics loop, state router
    22|  types.ts                       // DiverPhysiology, TankState, CameraMode, LevelConfig
    23|  /core
    24|    DiveController.ts            // 6-DOF third-person diver thrust, inertia, Boyle's Law BCD
    25|    ThirdPersonCamera.ts         // Dynamic spring-arm orbit, BVH pull-in, Abyss Pull-Back, Wrist Inspect zoom
    26|    CaveCollider.ts              // three-mesh-bvh capsule collision + fin/body wall-scrape raycasts
    27|    PhysiologySim.ts             // Gas burn, Narcosis, OxTox, HPNS, Hypercapnia, Decompression model
    28|    TankManager.ts               // Multi-gas switching, regulator swap, free-flow valve-feathering
    29|  /character
    30|    DiverRig.ts                  // Procedural articulated 3D diver (torso, twin tanks, fins, limbs, torch, hoses)
    31|    DiverAnimator.ts             // Procedural frog-kick vs panic flutter-kick, IK rope grip, HPNS jitter, valve twist
    32|    DiegeticGearDisplay.ts       // Back-tank PSI LED bar + CanvasTexture wrist computer + physical bubble emitter
    33|  /rendering
    34|    AbyssSceneRig.ts             // FogExp2 void clamping, hand-mounted SpotLight + beam cone, MarineSnow InstancedMesh
    35|    SiltSystem.ts                // Fin-tip raycasts -> expanding soft billboard clouds with torch backscatter GLSL
    36|    PostProcessPipeline.ts       // EffectComposer: underwater lens, narcosis warp, HPNS scotoma, blackout vignette
    37|  /audio
    38|    ProceduralDiveAudio.ts       // Web Audio graph: BPM regulator hiss/bubbles, low-PSI wheeze, 38Hz void drone
    39|  /mechanics
    40|    GuideLineSystem.ts           // CatmullRomCurve3 rope, left-hand IK tether, exit arrows, verlet snap event
    41|    BuddyAI.ts                   // Articulated AI diver rigs + scripted horror states
    42|  /levels
    43|    CaveMeshBuilder.ts           // Procedural noise-displaced limestone shafts, tunnels, overhangs, domes
    44|    Level1_TheShaft.ts           // 1973 Australia: 1m hole, noon sunbeam, cloud blackout, mirror ceiling
    45|    Level2_JiudanNorth.ts        // 2014 China: 2m murk, snapped line at 538ft, neck-signal rescue & drift
    46|    Level3_Zacaton.ts            // 1994 Mexico: 600ft throat, 1000ft pit, HPNS, blown regulator, slack rope
    47|  /ui
    48|    ClinicalDebrief.ts           // Minimalist black-screen monospace fatality/survival telemetry log
    49|
    50|3. Third-Person Camera System (ThirdPersonCamera.ts)
    51|The camera is the primary engine of both thalassophobia (pulling wide to emphasize emptiness) and claustrophobia (crushing in tight in tunnels).
    52|Four Dynamic Camera Modes (Smoothly Damped Transitions)
    53| * Standard Exploration (Explore):
    54|   * Over-the-shoulder action camera (Dead Space / Mass Effect / GTA on-foot framing). The spring arm hangs from a pivot on the diver's upper back between the shoulder blades (0.3m forward of the root along the flat heading, +0.18m up), not from the hip-level root. Since the diver swims prone, "shoulder height" means level with the body axis. Camera offset from that pivot in the yaw/pitch orbit basis = (0.64 right, 0.42 up, 1.8 back), FOV 58°.
   * The camera looks FORWARD along the aim direction with a slight 13° downward pitch (look target = camera point + 8m along that ray). It never aims at the diver's back. Because the view ray runs parallel to the aim line, the right-shoulder offset alone places the diver in the left third (head ~34% across, ~40% down) and leaves the right two thirds for the cave ahead and the torch beam.
   * The diver is big in frame (head top to the bottom edge ≈ 60% of frame height at 1280×720). Head, hood, valves, the long twin tank barrels (three-quarter rear view) and the right torch arm dominate; the legs run back toward the lens and are cropped near the knee by the bottom edge, as in an on-foot OTS crop.
   * Mouse orbit is unchanged (yaw/pitch drive the arm basis). Pose follows with exponential damping (position 16/s, look 14/s); the arm length uses a fast pull-in (14/s) and a gentle recovery (4.2/s) from the shoulder sphere-cast, plus a final hard wall guard on the damped position.
    55| * Claustrophobic Squeeze (TightTunnel):
    56|   * Automatically triggered via BVH sphere-cast (radius = 0.25m) from diver shoulder to ideal camera position. In tight passages (Level 2 murk, Level 3's 600 ft feeder tunnel), the camera slides smoothly forward to an ultra-tight over-the-shoulder distance (0.85m–1.2m), tucking its offset in to (0.36 right, 0.20 up) from the shoulder pivot while still looking forward along the aim ray.
    57| * Abyssal Scale Pull-Back (VoidDread):
    58|   * Every 0.25s, cast a downward ray beneath the diver (dir = (0, -1, 0)). When distToFloor > 20m (or no hit) AND the player pitches the camera downward (pitch < -25°), smoothly pull the camera back (distance: 1.8m → 5.2m from the shoulder pivot), shift higher and further right (y: +0.42 → +1.1, x: 0.64 → 0.92) while widening FOV (58° → 78°); the forward look target blends toward a point 4m ahead and 4.9m below the diver.
    59|   * Effect: Your diver visibly shrinks into a tiny fragile silhouette dangling over a massive black pit.
    60| * Diegetic Wrist Inspect (WristZoom):
    61|   * Triggered while holding Tab or Q. The diver raises their left forearm, and the camera swings smoothly into a tight over-the-left-shoulder close-up (0.45m from the wrist computer), dimming peripheral darkness and pointing the right-hand torch slightly away—forcing you to lose sight of the surrounding void to read exact PSI/deco numbers.
    62|Aiming & Light Control
    63| * Mouse/Right-Stick orbits the camera and smoothly rotates the diver's upper torso, head, and right-hand torch IK toward the camera's forward ray—so wherever you look, the diver aims their dive beam with realistic underwater lag (slerp at 6 * dt).
    64|4. Procedural Articulated Diver Rig (DiverRig.ts & DiverAnimator.ts)
    65|Build the player and AI buddies from clean, modular Three.js primitives (CapsuleGeometry, CylinderGeometry, BoxGeometry, SphereGeometry) wrapped in matte neoprene, brushed steel tank, and emissive glass materials—so the prototype looks cohesive and atmospheric immediately without external .glb files.
    66|Rig Hierarchy
    67| * Root (physics position & pitch/yaw body alignment)
    68|   * Torso (neoprene wetsuit + BCD harness + Twin Steel Tanks + Diegetic Back-Tank PSI Strip + Regulator First Stage)
    69|   * Head (hood + glass dive mask + Mouthpiece Bubble Emitter + faint dim helmet backup LED)
    70|   * RightArm → RightForearm → DiveTorch (carries primary SpotLight + volumetric light cone mesh)
    71|   * LeftArm → LeftForearm → WristConsole (carries dynamic CanvasTexture gauge/computer + IK target for grabbing ropes/walls/valves)
    72|   * LeftLeg / RightLeg → Fins (each fin tip has a Vector3 world tracker used by SiltSystem.ts to raycast floor proximity!)
    73|Procedural Animation States (DiverAnimator.ts)
    74|| State | Trigger | Visual & Gameplay Behavior |
    75||---|---|---|
    76|| Trim Hover | Neutral / slow movement | Horizontal scuba trim posture, slow rhythmic chest/BCD breathing swell, subtle drift sway. |
    77|| Controlled Frog-Kick | Steady W press (panic < 0.5) | Knees bend outward, fins sweep horizontally behind torso—minimizes downward water thrust, preventing silt-outs. |
    78|| Panic Flutter-Kick | Rapid tapping / high panic / sprint | Vertical scissors kick pitching fins downward toward the cave floor—faster speed, +120% gas burn, and triggers violent volumetric silt clouds whenever fin tips come within 2.0m of a silt floor. |
    79|| Rope / Wall Tactile Grip | Holding E near guide line or wall | Left arm IK reaches out and physically clamps onto the Catmull-Rom rope (or drags palm along rock wall during Level 2's blind search). |
    80|| HPNS Tremor | hpns > 0.2 (Level 3 > 700 ft) | High-frequency procedural jitter applied directly to forearms, hands, and torch aim—visibly shaking your dive beam across the dark shaft. |
    81|| Blown-Regulator Valve Feather | Level 3 free-flow failure | Free-flowing regulator hose physically whips outward from the diver's harness in a roaring bubble plume; diver's left arm tucks the loose cylinder under their ribcage and visibly twists the top valve open/closed on RMB hold/release. |
    82|| One-Handed Buddy Tow | Level 2 rescue (Tao) | Right arm reaches back to grip Tao's harness, long yellow secondary hose curves (CatmullRomCurve3) between your tank and his mouth, left hand stays locked on guide rope. |
    83|5. Controls & 6-DOF Underwater Physics (DiveController.ts)
    84|Control Mapping (KB/M & Gamepad)
    85|| Action | Keyboard / Mouse | Gamepad | Behavior |
    86||---|---|---|---|
    87|| Orbit Camera & Aim Torch | Mouse | Right Stick | Orbits 3rd-person camera; diver torso & right-hand torch track aim with water lag. |
    88|| Swim Thrust (Frog / Panic) | W / A / S / D | Left Stick | Smooth press = controlled horizontal frog-kick. Hold Shift + move or rapid tap = frantic flutter-kick (kicks up silt, spikes BPM). |
    89|| BCD Inflate / Deflate | Space / Ctrl | RB / LB | Adjusts BCD air volume to rise, hover, or sink. |
    90|| Wrist Computer Zoom | Hold Tab or Q | Hold Y / Triangle | Camera zooms over left shoulder onto illuminated wrist gauge/computer. |
    91|| Torch Mode / Backup | F (Cycle) / B (Backup) | D-Pad Up / Down | High beam, Low beam (cuts silt glare), Off, or switch to dim backup light. |
    92|| Grab Rope / Interact / Pry | E (Hold/Tap) | X / Square | Tether left hand to guide rope, clip exit arrow, swap staged tank, free buddy. |
    93|| Gas Valve Switch (Lvl 2–3) | 1 / 2 / 3 | D-Pad Left / Right | Switch between Air, Heliair, Trimix, and Deco regulators. |
    94|| Manual Valve Feather (Lvl 3) | Hold/Release RMB | Hold/Release RT | Crack faulty tank valve open for a breath, release to shut before gas drains. |
    95|| Calm Breathing (Stationary) | Hold C (while still) | Hold LT | Diver stops kicking and enters trim hover; drops BPM, lowers CO₂, clears panic distortion. |
    96|Boyle's Law Buoyancy & Drag Physics
    97|Use metric world units (1 Three.js unit = 1 meter; convert gauges to feet via depthFt = -pos.y * 3.28084).
    98|// Fixed 60Hz physics step
    99|const depthFt = Math.max(0, -diverPos.y * 3.28084);
   100|const ambientAta = 1.0 + depthFt / 33.0;
   101|const effectiveBcdVol = bcdAirVolume / ambientAta; // Boyle's Law compression
   102|const buoyancyAccel = (effectiveBcdVol - neutralVol) * BUOYANCY_GAIN;
   103|
   104|velocity.y += buoyancyAccel * dt;
   105|const speed = velocity.length();
   106|velocity.addScaledVector(velocity, -DRAG_COEFF * speed * dt);
   107|
   108| * Collision (CaveCollider.ts): Build a MeshBVH (three-mesh-bvh) for all cave geometry at load. Resolve diver capsule (radius = 0.45m, length = 1.6m) via shapecast sliding push-out vectors. Tank-to-rock contacts fire metallic clink audio and dust puffs.
   109|6. Diegetic Body-Mounted Telemetry (DiegeticGearDisplay.ts)
   110|Because the player constantly sees the diver's back and gear, deliver real-time status with zero floating UI:
   111| * Back-Tank Pressure LED Strip (Always Readable in 3rd Person):
   112|   * A small, rugged waterproof LED bar mounted between the diver's twin cylinders (emissive segmented bar):
   113|     * 100%–50% PSI: Steady soft cyan-green glow.
   114|     * 50%–25% PSI: Amber glow.
   115|     * <25% PSI (or <500 PSI): Slow pulsing red, accelerating to rapid strobe when regulator inhalation resistance begins.
   116| * Diver Computer Strobe (Decompression Violation):
   117|   * When ascending above decoCeilingFt, a tiny red warning LED on the diver's wrist/shoulder flashes bright red against the wetsuit and casts rhythmic crimson glints onto nearby cave walls while beeping audibly.
   118| * Exhaust Bubble Stream (InstancedMesh):
   119|   * Bubbles physically burst from the diver's mouthpiece and rise vertically (+y). Calm breathing = gentle spaced plumes; panic = rapid, violent, noisy torrents. In Level 3, watching your bubbles hit the 250 ft rock overhang and spread horizontally across the stone visually confirms you are cut off from the surface.
   120| * Wrist Console (CanvasTexture 512×512, Inspected via WristZoom):
   121|   * Level 1 (1973): Analog depth dial, SPG pressure needle, and oil compass (needle drifts ±35° * sin(t * 0.4) * narcosis).
   122|   * Levels 2 & 3: Backlit amber/green LCD dive computer (DEPTH FT, GAS MIX, PSI, DECO CEILING, TIME TO CLEAR).
   123|7. Physiological Simulation Engine & TypeScript Contract (types.ts)
   124|export interface GasMix {
   125|  name: 'AIR' | 'HELIAIR' | 'TRIMIX' | 'DECO_50' | 'OXYGEN';
   126|  o2: number;
   127|  n2: number;
   128|  he: number;
   129|}
   130|
   131|export interface TankState {
   132|  id: string;
   133|  gas: GasMix;
   134|  psi: number;
   135|  maxPsi: number;
   136|  isFreeFlowing: boolean;
   137|  valveOpen: boolean;
   138|}
   139|
   140|export interface DiverPhysiology {
   141|  depthFt: number;
   142|  ambientAta: number;
   143|  heartRateBpm: number;     // 60..175
   144|  panic: number;            // 0..1
   145|  co2Load: number;          // 0..1 (hypercapnia -> blackout at 1.0)
   146|  narcosis: number;         // 0..1 (triggers > 3.9 ATA ppN2)
   147|  oxToxLoad: number;        // 0..1 (triggers > 1.6 ATA ppO2)
   148|  hpns: number;             // 0..1 (triggers > 500ft + He + fast descent)
   149|  decoCeilingFt: number;
   150|  decoRemainingSec: number;
   151|  dcsDamage: number;        // 0..1 (accumulates if depthFt < decoCeilingFt)
   152|  alive: boolean;
   153|  causeOfDeath?: string;
   154|}
   155|
   156|Physiological Triggers & 3rd-Person Feedback
   157| * Gas Burn: \Delta \text{PSI} = \text{RMV}_{\text{base}} \cdot (1 + 1.4 \cdot \text{panic}) \cdot P_{\text{atm}} \cdot dt. Below 500 PSI, rhythmic inhalation resistance begins; at 0 PSI, a 35-second blackout fade starts.
   158| * Nitrogen Narcosis (PP_{N_2} > 3.9\text{ atm}): Subtle input inertia lag, dreamy muffled audio, drifting analog compass, wavy post-process distortion, and faint phantom light beams drifting deeper into the abyss (which vanish if you shine your torch directly at them).
   159| * Oxygen Toxicity (PP_{O_2} > 1.6\text{ atm}): Diver rig undergoes violent micro-spasms, harsh metallic ear-ringing, rapid tunnel vision; at 1.0, diver drops regulator (fatal unless swapped/ascended within 6 seconds).
   160| * HPNS (Depth > 500\text{ ft}, high He, fast drop): Violent tremor on diver's hands/torch beam + screen-space Scotoma Shader (hundreds of shimmering translucent circles with sharp black center dots).
   161| * Hypercapnia (CO₂): Triggered by sustained panic kicking or breathing below 500 PSI. Heavy chest-thump audio, tightening dark vignette; at 1.0, diver goes visibly limp in third-person and slowly floats/sinks uncontrolled as the screen fades to silent black.
   162|8. Rendering, Lighting, Volumetric Silt & GLSL Shaders
   163|Scene & Fog Setup (AbyssSceneRig.ts)
   164| * THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' }) with ACESFilmicToneMapping (exposure = 0.85).
   165| * scene.background = new THREE.Color(0x000000);
   166| * Zero Ambient Light Deep Underground: Keep global ambient light at 0.0 below daylight zones. Add one tiny, ultra-low-radius personal rim point-light (intensity = 0.35, distance = 2.2m) attached to the diver's back-tank LED / mask glow solely so the player can faintly read their own diver's silhouette even if their primary torch dies in pitch blackness.
   167| * THREE.FogExp2 Clamping:
   168|   * Level 1 (Clear): color = 0x000000, density = 0.042 (~35m hard black void cutoff).
   169|   * Level 2 (Rain Murk): color = 0x070a08, density = 0.34 (~2m / 6.5 ft visibility bubble; camera stays within 1.2m of diver so you can always see your own body, while everything 2m past your diver disappears into brown-black soup).
   170|   * Level 3 (Zacatón): Lerps from deep teal (0x031114, 0.035) near surface to pure black (0x000000, 0.052) below the 250 ft overhang.
   171| * Marine Snow (InstancedMesh): 2,000 drifting dust motes wrapped in a 16m³ toroidal box around the camera, shaded exclusively inside the diver's volumetric SpotLight cone so sinking speed and empty volume read unmistakably.
   172|Custom Shaders
   173| * Volumetric Torch Cone (AdditiveBlending, depthWrite: false): Open cone parented to the diver's right hand with fresnel edge-softening and quadratic distance falloff—visibly projecting a thin blade of light from your tiny diver into black infinity.
   174| * Fin-Kick Volumetric Silt-Out (SiltSystem.ts):
   175|   * Raycast downward 2.0m from the diver's animated left and right fin tips on every kick cycle (especially panic flutter-kicks).
   176|   * Hits on SiltFloor spawn expanding soft camera-facing cloud billows (0.6m → 5.5m over 6s, lingering 120–180s).
   177|   * Backscatter GLSL: High torch beam (uTorchIntensity = 1.0) intersecting silt multiplies cloud brightness into blinding opaque grey-white (vec3(0.72, 0.74, 0.71)), swallowing the diver and camera until you drop to Low Beam (F) or point the light away.
   178| * Post-Processing Pass (PostProcessPipeline.ts): Single custom ShaderPass (no first-person mask border):
   179|   * uNarcosis: low-frequency UV wave sway + subtle chromatic aberration.
   180|   * uHpns: procedural Voronoi/cell grid rendering shimmering circles with sharp black center dots (smoothstep annulus).
   181|   * uBlackout: smooth radial dark constriction (0..1).
   182|   * uPainPulse: peripheral crimson-white flash during DCS ceiling violations.
   183| * False Mirror Ceiling (Level1_TheShaft.ts): Distorted planar mirror (THREE.Reflector at 256×256 or animated normal-map reflection shader) tucked inside concave ceiling domes at 150–190 ft, bouncing the diver's torch back with silver water ripples identical to a surface exit.
   184|9. Procedural Web Audio Engine (ProceduralDiveAudio.ts)
   185|Unlock AudioContext on first click. All sound synthesized procedurally:
   186| * Regulator Inhale Hiss: White noise → Bandpass (2200 Hz, Q=1.8) → gain envelope paced by heartRateBpm. Below 500 PSI, blend a high-Q (900 Hz, Q=12) choked wheeze layer.
   187| * Exhale Bubble Roar: Pink noise → Bandpass (350–700 Hz) modulated by 4 randomized LFOs (8–18 Hz). When raycast straight up above the diver hits rock within 2.5m, shift bandpass to 1100 Hz for rattling ceiling-trapped bubbles.
   188| * Void-Dread Sub-Bass: Dual detuned sine oscillators (36 Hz + 38.5 Hz) → Lowpass (80 Hz). Smoothly swells (gain 0.0 → 0.45) whenever the VoidDread camera pull-back triggers over a bottomless drop-off.
   189| * Free-Flow Failure (Level 3): Loud continuous wide-bandpass (1400 Hz) jet roar (gain 0.75), snapping abruptly silent (0.03s) whenever the diver closes the tank valve (RMB release).
   190| * Tank Clink: Metallic FM ping (1180 Hz + 2940 Hz, 0.18s decay) triggered on cave BVH collisions.
   191|10. Detailed 3-Level Blueprints (Third-Person Choreography)
   192|Level 1: THE SHAFT — Vastness & The False Exit
   193| * Setting: Mount Gambier, South Australia (May 1973). Loadout: Twin compressed-air tanks (no Trimix, no guide reel), analog wrist gauges, flickering 1970s lantern + dim backup light.
   194| * Geometry: 1m surface hole dropping 7m into a 140m × 80m upside-down-funnel cathedral; conical rock pile peaking at 118 ft (-36m); sheer Drop-Off Ledge at 225 ft (-68m) plunging into a floorless black abyss (-130m+); 3 concave ceiling domes at 150–190 ft fitted with FalseMirrorCeiling meshes.
   195| * Scripted Third-Person Sequence:
   196|   * The Sapphire Beam: Camera pulls wide as your tiny diver descends a blazing noon sunbeam beside 3 AI buddies (Glenn, Christine, John) down to the rock pile.
   197|   * The Drop-Off: Hovering at 225 ft triggers VoidDread camera pull-back—framing your diver floating over black nothingness. Narcosis sets in; John's tiny silhouette and torch beam calmly kick past the ledge and sink straight down into matte black oblivion.
   198|   * Cloud Cut: At turnaround PSI, storm clouds pass above—the sunbeam snaps off (1.8s ramp to 0.0). Panicking AI teammates flutter-kick the floor, erupting massive volumetric silt walls before their lights vanish.
   199|   * The Mirror Trap: Swimming upward toward a rippling silver surface reflection, your diver visibly slams headfirst into solid limestone (trapped exhaust-bubble dome). Primary lantern flickers and dies.
   200|   * Blind Drop & Escape: Switch to dim backup light (B), resist staying high—intentionally sink downward back into black space to clear the dome lip, spot the faint grey-blue glow of the real 1m hole 140 ft diagonally ahead, and swim out on your last 200 PSI.
   201|Level 2: JIUDAN NORTH — Blindness & The Severed Lifeline
   202| * Setting: Guangxi, China (April 2014). Hard 6.5 ft (2m) brown-black rain-runoff visibility; tight camera pull-in (1.0m over-shoulder). Loadout: Multi-gas technical rig, primary reel, exit arrows, long-hose air-share regulator, digital wrist computer.
   203| * Geometry: Steep winding karst shaft descending to 557 ft (-170m) with permanent white TubeGeometry guide rope to 525 ft (-160m) and staged tank depots clipped at 246 ft (-75m) and 187 ft (-57m).
   204| * Scripted Third-Person Sequence:
   205|   * The 2-Meter Bubble: Follow the thin white line downward with AI partner Tao; rock walls loom suddenly out of murk inches past your diver's shoulders.
   206|   * Past the Line & The Snap: Tie off temporary reel at 525 ft and push 13 ft (4m) into uncharted dark (538 ft). Cognitive haze spikes; signal abort and return to the tie-off—the permanent guide rope has snapped and vanished.
   207|   * Tactile Wall-Search: Your diver's left arm IK reaches out to drag along jagged wet rock in 2m visibility while burning reserve air until brushing the dangling frayed rope end.
   208|   * The Neck Signal & One-Handed Tow: Ascending past 393 ft, spot Tao's beam thrashing under a low rock overhang—he isn't prying himself free; he is shining his torch straight at his own throat (Out of Air). Connect your visible yellow long-hose to his mouthpiece, pry him free, and tow him upward one-handed while your other hand clings to the rope—both divers draining one dying tank.
   209|   * The Silent Drift: At 296 ft (50 ft shy of staged tanks), Tao goes limp from hypercapnia, slips out of your diver's grasp, and silently floats straight up past the top of the camera frame into murky darkness.
   210|     * Branch A (Leave Rope Now): Tank hits 0 PSI within 40s → limp third-person blackout drift.
   211|     * Branch B (Grab 246 ft Tank, Search Briefly, Abort): Reach staged gas on final gasps, search vertically through brief 1-second micro-blackouts realizing he's gone, and endure an agonizing DCS-pulsing ascent to the support diver. (Clinical Debrief reveals the real tragedy: Tao still had breathable gas in his second tank, forgotten in the cognitive fog.)
   212|Level 3: ZACATÓN — The 1,000-Foot Pit & Forced Stillness
   213| * Setting: Cenote Zacatón, Mexico (April 1994). Loadout: 200 lbs of strapped tanks (heavy rotational inertia), mid-drop switches (Air → Heliair at 300 ft → Trimix at 600 ft), digital deco computer.
   214| * Geometry: Tight 600 ft (183m) scraping feeder tunnel (TightTunnel camera) opening into a sheer 40m-wide vertical volcanic shaft plunging 1,115 ft (-340m) with no bottom. Massive rock overhang at 250 ft (-76m). Two parallel vertical weighted ropes (x = -3 and x = +3) hung with 30+ staged cylinders at 450 / 300 / 200 / 100 / 60 ft.
   215| * Scripted Third-Person Sequence:
   216|   * The 600-Foot Throat: Claustrophobic over-shoulder squeeze through the dark connector tunnel; tanks clink against limestone before opening into the dizzying vertical cenote.
   217|   * 100 ft/min Freefall: Drop simultaneously down parallel ropes with legendary partner Legend. Pass under the 250 ft overhang—daylight dies and bubbles audibly trap against rock above. Execute manual gas switches (1/2/3) at 300 ft and 600 ft mid-drop.
   218|   * 750 ft HPNS Breakdown: Descending too fast triggers violent HPNS—your diver's hands and torch beam shake uncontrollably across the void while the Scotoma Shader fills the screen with black-dotted circles. Across 20 ft of pitch-black water, Legend's lone beam drops steadily past you into the abyss below 925 ft. Wrist zoom reveals abnormal gas burn (1000 PSI left) → inflate BCD to abort at 925 ft.
   219|   * The Blown Regulator (450 ft → 300 ft): Activating the 450 ft staged tank causes catastrophic free-flow—a roaring hose whips wildly off your diver's rig in third-person. Your diver tucks the cylinder under their left arm; you must rhythmically hold RMB (0.8s) to crack the valve for a breath, then immediately release RMB to shut it, climbing 150 ft to the working 300 ft tank.
   220|   * The Slack Rope Climax (200 ft → 60 ft): Computer locks decompression ceiling (~180s compressed playable endurance). Camera pulls smoothly into wide VoidDread framing: your lone diver hangs completely motionless on the vertical line over 800+ feet of pure black nothing. Across the void, Legend's parallel rope hangs dead slack—no bubbles, no light. A support diver briefly descends to 60 ft displaying a readable dive slate ("HE'S GONE — HOLD DECO"), then ascends. You must remain hanging in empty darkness managing breathing until your computer flashes CLEAR and you surface alone.
   221|11. Phased Build Plan for Coding Agent
   222|Execute sequentially, verifying a clean runnable Vite build after every milestone:
   223| * Milestone 1 — Third-Person Thalassophobia Sandbox: Init Vite + TS + Three.js + three-mesh-bvh. Build a 120m floorless black shaft, DiverRig + DiverAnimator (frog-kick vs panic-kick), DiveController (Boyle's Law), ThirdPersonCamera (BVH pull-in + VoidDread pull-back + WristZoom), AbyssSceneRig (FogExp2, hand torch cone, marine snow), DiegeticGearDisplay (back-tank PSI bar + wrist CanvasTexture), and ProceduralDiveAudio (breathing + 38 Hz sub-bass). Validate that hovering over the black abyss in third-person feels unsettling before building levels.
   224| * Milestone 2 — Fin-Tip Silt & Physiology: Implement SiltSystem (raycasting from animated fin tips + high-beam backscatter GLSL), PhysiologySim, and PostProcessPipeline (narcosis warp, HPNS scotoma, blackout, DCS pulse).
   225| * Milestone 3 — Level 1 (The Shaft): Build CaveMeshBuilder geometry, noon sunbeam + cloud-cut blackout, 3 AI diver rigs, FalseMirrorCeiling domes, and ClinicalDebrief screen.
   226| * Milestone 4 — Level 2 (Jiudan North): Add GuideLineSystem (Catmull-Rom tether, left-hand IK grip, verlet snap event), 2m murk preset, BuddyAI entanglement/neck-signal/one-handed tow/silent drift, and branching ending debrief.
   227| * Milestone 5 — Level 3 (Zacatón): Add 600 ft tunnel + 1,000 ft shaft, multi-gas switch prompts, HPNS rig shake + scotoma, free-flow whipping hose + RMB valve-feathering, slack parallel rope, and forced decompression finale.