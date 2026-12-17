# BELOW THE LINE — Milestone 1

Third-person, 100% diegetic cave-diving survival horror sandbox built with Vite, TypeScript, Three.js, `three-mesh-bvh`, and procedural Web Audio.

## Running Locally

```bash
npm install
npm run dev
```

Build for production:

```bash
npm run build
npm run preview
```

## Controls

| Action | Input |
|---|---|
| Dive / Lock Pointer & Unlock Audio | Click screen |
| Orbit Camera & Aim Dive Torch | Mouse |
| Controlled Frog-Kick Swim | `W` / `A` / `S` / `D` |
| Panic Flutter-Kick (faster, +120% gas burn) | `Shift` + Move, or rapid-tap movement keys |
| Inflate BCD (rise / counter depth compression) | `Space` |
| Deflate BCD (vent / descend) | `Ctrl` |
| Calm Breathing (hover still, reduce panic & BPM) | Hold `C` while stationary |
| Inspect Analog Wrist Console (WristZoom) | Hold `Tab` or `Q` |
| Cycle Primary Torch (High / Low / Off) | `F` |
| Toggle Dim Mask Backup Light | `B` |

## Debug Query Parameters

- `?wrist=1` — holds WristZoom on the 1973 analog wrist console.
- `?look=down` — pitches the camera to `-45°` to trigger `VoidDread` framing over the floorless shaft.
- Runtime telemetry is exposed on `window.__btl` with no visible DOM HUD.
