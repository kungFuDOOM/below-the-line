import type { PhysiologySim } from '../core/PhysiologySim';

export class ProceduralDiveAudio {
  private ctx: AudioContext | null = null;
  private unlocked = false;

  // Master graph
  private compressor: DynamicsCompressorNode | null = null;
  private masterGain: GainNode | null = null;
  // Narcosis muffling lowpass applied to external dive sounds (breathing, bubbles, tank clinks)
  private narcosisFilter: BiquadFilterNode | null = null;

  // Regulator inhale hiss (white noise -> bandpass 2200Hz Q1.8) + low-PSI wheeze (900Hz Q12)
  private inhaleGain: GainNode | null = null;
  private wheezeGain: GainNode | null = null;

  // Exhale bubble roar (pink noise -> bandpass 350-700Hz modulated by 4 LFOs 8-18Hz)
  private exhaleFilter: BiquadFilterNode | null = null;
  private exhaleGain: GainNode | null = null;

  // Void-dread sub-bass (36Hz + 38.5Hz -> lowpass 80Hz -> gain 0..0.45)
  private voidGain: GainNode | null = null;

  // Hypercapnia heavy chest-thump (paced by heartRateBpm, scaled by co2Load)
  private chestOsc: OscillatorNode | null = null;
  private chestGain: GainNode | null = null;
  private beatPhase = 0;

  // OxTox harsh metallic tinnitus ear-ringing (detuned high-freq oscillators)
  private oxToxGain: GainNode | null = null;

  // Deco-violation wrist computer piezo beep
  private decoBeepGain: GainNode | null = null;
  private decoBeepPhase = 0;
  private ceilingTrappedBubbles = false;

  // Level 3: Blown-regulator catastrophic free-flow wide-bandpass jet roar (1400 Hz)
  private freeFlowGain: GainNode | null = null;
  private freeFlowOpen = false;
  private freeFlowIntensity = 0;

  public unlock(): void {
    if (this.unlocked && this.ctx) {
      if (this.ctx.state === 'suspended') {
        void this.ctx.resume();
      }
      return;
    }

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    const ctx = new AudioCtx();
    this.ctx = ctx;

    // Master limiter / dynamics compressor (no music, no orchestral stings)
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -10;
    compressor.knee.value = 12;
    compressor.ratio.value = 8;
    compressor.attack.value = 0.004;
    compressor.release.value = 0.14;

    const masterGain = ctx.createGain();
    masterGain.gain.value = 0.85;

    compressor.connect(masterGain);
    masterGain.connect(ctx.destination);

    this.compressor = compressor;
    this.masterGain = masterGain;

    // Narcosis muffling bus (transparent 18kHz at narcosis=0 -> dreamy 420Hz lowpass at narcosis=1)
    const narcosisFilter = ctx.createBiquadFilter();
    narcosisFilter.type = 'lowpass';
    narcosisFilter.frequency.value = 18000;
    narcosisFilter.Q.value = 0.8;
    narcosisFilter.connect(compressor);
    this.narcosisFilter = narcosisFilter;

    // --- 1. Regulator Inhale Hiss ---
    const whiteBuffer = this.createWhiteNoiseBuffer(ctx, 3.0);
    const whiteSource = ctx.createBufferSource();
    whiteSource.buffer = whiteBuffer;
    whiteSource.loop = true;

    const inhaleBp = ctx.createBiquadFilter();
    inhaleBp.type = 'bandpass';
    inhaleBp.frequency.value = 2200;
    inhaleBp.Q.value = 1.8;

    const inhaleGain = ctx.createGain();
    inhaleGain.gain.value = 0.0001;

    whiteSource.connect(inhaleBp);
    inhaleBp.connect(inhaleGain);
    inhaleGain.connect(narcosisFilter);

    // Choked inhalation resistance wheeze below 500 PSI (900Hz, Q=12 per SPEC)
    const wheezeBp = ctx.createBiquadFilter();
    wheezeBp.type = 'bandpass';
    wheezeBp.frequency.value = 900;
    wheezeBp.Q.value = 12.0;

    const wheezeGain = ctx.createGain();
    wheezeGain.gain.value = 0.0001;

    whiteSource.connect(wheezeBp);
    wheezeBp.connect(wheezeGain);
    wheezeGain.connect(narcosisFilter);

    // Level 3 free-flow roaring gas jet (wide-bandpass 1400 Hz, Q=0.85 -> gain 0..0.75, 0.03s shutoff)
    const freeFlowBp = ctx.createBiquadFilter();
    freeFlowBp.type = 'bandpass';
    freeFlowBp.frequency.value = 1400;
    freeFlowBp.Q.value = 0.85;

    const freeFlowGain = ctx.createGain();
    freeFlowGain.gain.value = 0.0;

    whiteSource.connect(freeFlowBp);
    freeFlowBp.connect(freeFlowGain);
    freeFlowGain.connect(narcosisFilter);
    this.freeFlowGain = freeFlowGain;

    whiteSource.start();
    this.inhaleGain = inhaleGain;
    this.wheezeGain = wheezeGain;

    // --- 2. Exhale Bubble Roar (Pink Noise -> Bandpass 350-700Hz + 4 LFOs 8-18Hz) ---
    const pinkBuffer = this.createPinkNoiseBuffer(ctx, 4.0);
    const pinkSource = ctx.createBufferSource();
    pinkSource.buffer = pinkBuffer;
    pinkSource.loop = true;

    const exhaleBp = ctx.createBiquadFilter();
    exhaleBp.type = 'bandpass';
    exhaleBp.frequency.value = 525;
    exhaleBp.Q.value = 1.45;

    const bubbleModGain = ctx.createGain();
    bubbleModGain.gain.value = 0.65;

    const exhaleGain = ctx.createGain();
    exhaleGain.gain.value = 0.0001;

    const lfoFreqs = [8.4, 11.7, 14.3, 17.6];
    const freqDepths = [65, 52, 40, 32];
    const ampDepths = [0.16, 0.14, 0.11, 0.09];

    for (let i = 0; i < 4; i++) {
      const lfo = ctx.createOscillator();
      lfo.type = i % 2 === 0 ? 'sine' : 'triangle';
      lfo.frequency.value = lfoFreqs[i]! + (Math.random() - 0.5) * 0.8;

      const fDepth = ctx.createGain();
      fDepth.gain.value = freqDepths[i]!;
      lfo.connect(fDepth);
      fDepth.connect(exhaleBp.frequency);

      const aDepth = ctx.createGain();
      aDepth.gain.value = ampDepths[i]!;
      lfo.connect(aDepth);
      aDepth.connect(bubbleModGain.gain);

      lfo.start();
    }

    pinkSource.connect(exhaleBp);
    exhaleBp.connect(bubbleModGain);
    bubbleModGain.connect(exhaleGain);
    exhaleGain.connect(narcosisFilter);
    pinkSource.start();

    this.exhaleFilter = exhaleBp;
    this.exhaleGain = exhaleGain;

    // --- 3. Void-Dread Sub-Bass (36 Hz + 38.5 Hz -> Lowpass 80 Hz -> Gain 0..0.45) ---
    const subOscA = ctx.createOscillator();
    subOscA.type = 'sine';
    subOscA.frequency.value = 36.0;

    const subOscB = ctx.createOscillator();
    subOscB.type = 'sine';
    subOscB.frequency.value = 38.5;

    const subLowpass = ctx.createBiquadFilter();
    subLowpass.type = 'lowpass';
    subLowpass.frequency.value = 80;
    subLowpass.Q.value = 0.7;

    const voidGain = ctx.createGain();
    voidGain.gain.value = 0.0;

    subOscA.connect(subLowpass);
    subOscB.connect(subLowpass);
    subLowpass.connect(voidGain);
    voidGain.connect(compressor);

    subOscA.start();
    subOscB.start();
    this.voidGain = voidGain;

    // --- 4. Hypercapnia Heavy Chest-Thump (always-running low sine envelope, zero per-beat GC) ---
    const chestOsc = ctx.createOscillator();
    chestOsc.type = 'sine';
    chestOsc.frequency.value = 46.0;

    const chestLp = ctx.createBiquadFilter();
    chestLp.type = 'lowpass';
    chestLp.frequency.value = 105;
    chestLp.Q.value = 1.2;

    const chestGain = ctx.createGain();
    chestGain.gain.value = 0.0;

    chestOsc.connect(chestLp);
    chestLp.connect(chestGain);
    chestGain.connect(compressor);
    chestOsc.start();

    this.chestOsc = chestOsc;
    this.chestGain = chestGain;

    // --- 5. OxTox Harsh Metallic Ear-Ringing (detuned 4180 Hz + 4215 Hz tinnitus pair) ---
    const oxOscA = ctx.createOscillator();
    oxOscA.type = 'sine';
    oxOscA.frequency.value = 4180;

    const oxOscB = ctx.createOscillator();
    oxOscB.type = 'triangle';
    oxOscB.frequency.value = 4215;

    const oxBp = ctx.createBiquadFilter();
    oxBp.type = 'bandpass';
    oxBp.frequency.value = 4200;
    oxBp.Q.value = 4.2;

    const oxToxGain = ctx.createGain();
    oxToxGain.gain.value = 0.0;

    oxOscA.connect(oxBp);
    oxOscB.connect(oxBp);
    oxBp.connect(oxToxGain);
    oxToxGain.connect(compressor);
    oxOscA.start();
    oxOscB.start();
    this.oxToxGain = oxToxGain;

    // --- 6. Deco-Violation Wrist Computer Audible Warning Beep ---
    const decoOsc = ctx.createOscillator();
    decoOsc.type = 'square';
    decoOsc.frequency.value = 2850;

    const decoBp = ctx.createBiquadFilter();
    decoBp.type = 'bandpass';
    decoBp.frequency.value = 2850;
    decoBp.Q.value = 6.0;

    const decoBeepGain = ctx.createGain();
    decoBeepGain.gain.value = 0.0;

    decoOsc.connect(decoBp);
    decoBp.connect(decoBeepGain);
    decoBeepGain.connect(narcosisFilter);
    decoOsc.start();
    this.decoBeepGain = decoBeepGain;

    this.unlocked = true;
    if (ctx.state === 'suspended') {
      void ctx.resume();
    }
  }

  /**
   * Level 3: Blown-regulator free-flow wide-bandpass jet roar (1400 Hz).
   * Snaps abruptly silent (0.03s) when the diver releases RMB to close the valve.
   */
  public setFreeFlowRoar(open: boolean, intensity = 1.0): void {
    this.freeFlowOpen = open;
    this.freeFlowIntensity = Math.max(0, Math.min(1, intensity));
    if (!this.unlocked || !this.ctx || !this.freeFlowGain || this.ctx.state !== 'running') {
      return;
    }
    const now = this.ctx.currentTime;
    this.freeFlowGain.gain.cancelScheduledValues(now);
    this.freeFlowGain.gain.setValueAtTime(this.freeFlowGain.gain.value, now);
    if (open) {
      this.freeFlowGain.gain.linearRampToValueAtTime(0.75 * this.freeFlowIntensity, now + 0.025);
    } else {
      // Abrupt 0.03s snap to silence per SPEC sec 9
      this.freeFlowGain.gain.linearRampToValueAtTime(0.0, now + 0.03);
    }
  }

  public update(
    dt: number,
    physiologySim: PhysiologySim,
    psi: number,
    voidDreadWeight: number,
    ceilingTrapped = false
  ): void {
    if (!this.unlocked || !this.ctx || this.ctx.state !== 'running') return;

    const now = this.ctx.currentTime;
    const phys = physiologySim.state;
    const breath = physiologySim.breath;
    const panic = phys.panic;
    const co2 = phys.co2Load;
    const narcosis = phys.narcosis;
    const oxTox = phys.oxToxLoad;
    const blackout = physiologySim.blackoutFactor;

    // 0. Blackout fade to silent black as blackoutFactor -> 1.0
    if (this.masterGain) {
      const silenceFade = blackout > 0.80 ? Math.max(0, 1.0 - (blackout - 0.80) / 0.20) : 1.0;
      this.masterGain.gain.setTargetAtTime(0.85 * silenceFade, now, 0.12);
    }

    // 1. Narcosis muffling lowpass (18000 Hz -> 420 Hz)
    if (this.narcosisFilter) {
      const cutoff = 18000 * Math.pow(420 / 18000, Math.max(0, Math.min(1, narcosis)));
      this.narcosisFilter.frequency.setTargetAtTime(cutoff, now, 0.12);
    }

    // 2. Regulator inhale hiss paced by breath cycle (derived from heartRateBpm)
    if (this.inhaleGain) {
      const targetInhale =
        psi > 0 && phys.alive ? breath.inhaleIntensity * (0.14 + panic * 0.14) : 0;
      this.inhaleGain.gain.setTargetAtTime(targetInhale, now, 0.045);
    }

    // 3. Choked inhalation resistance wheeze below 500 PSI (900 Hz Q=12)
    if (this.wheezeGain) {
      const lowPsiFactor = physiologySim.inhalationResistance;
      const targetWheeze =
        psi > 0 && phys.alive ? breath.inhaleIntensity * lowPsiFactor * 0.22 : 0;
      this.wheezeGain.gain.setTargetAtTime(targetWheeze, now, 0.045);
    }

    // 4. Exhale bubble roar (350-700 Hz bandpass + 4 LFOs; shifts to 1100 Hz under rock ceilings/domes)
    if (this.exhaleGain && this.exhaleFilter) {
      const targetExhale =
        psi > 0 && phys.alive ? breath.exhaleIntensity * (0.24 + panic * 0.28) : 0;
      this.exhaleGain.gain.setTargetAtTime(targetExhale, now, 0.055);
      const isCeilingTrapped = ceilingTrapped || this.ceilingTrappedBubbles;
      const targetFreq = isCeilingTrapped ? 1100 : 480 + panic * 150;
      this.exhaleFilter.frequency.setTargetAtTime(targetFreq, now, 0.09);
    }

    // Keep free-flow roar synced if AudioContext just resumed while active
    if (this.freeFlowGain && this.freeFlowOpen && (!phys.alive || psi <= 0)) {
      this.setFreeFlowRoar(false, 0);
    }

    // 5. Void-dread sub-bass swells smoothly 0 -> 0.45
    if (this.voidGain) {
      const targetVoid = Math.max(0, Math.min(1, voidDreadWeight)) * 0.45;
      this.voidGain.gain.setTargetAtTime(targetVoid, now, 0.35);
    }

    // 6. Hypercapnia heavy chest-thump (lub-dub paced by heartRateBpm when co2Load > 0.2)
    if (this.chestGain && this.chestOsc) {
      const thumpLevel = co2 > 0.2 ? Math.min(1, (co2 - 0.2) / 0.72) : 0;
      if (thumpLevel > 0.005 && phys.alive) {
        const beatHz = Math.max(1.0, phys.heartRateBpm / 60.0);
        this.beatPhase = (this.beatPhase + dt * beatHz) % 1.0;
        // Double lub-dub chest thump peaks at phase 0.0..0.14 and 0.22..0.34
        let env = 0;
        let freq = 44;
        if (this.beatPhase < 0.14) {
          env = Math.sin((this.beatPhase / 0.14) * Math.PI);
          freq = 52 - (this.beatPhase / 0.14) * 14;
        } else if (this.beatPhase >= 0.22 && this.beatPhase < 0.34) {
          env = Math.sin(((this.beatPhase - 0.22) / 0.12) * Math.PI) * 0.68;
          freq = 46 - ((this.beatPhase - 0.22) / 0.12) * 12;
        }
        this.chestOsc.frequency.setTargetAtTime(freq, now, 0.015);
        this.chestGain.gain.setTargetAtTime(env * thumpLevel * 0.44, now, 0.012);
      } else {
        this.chestGain.gain.setTargetAtTime(0, now, 0.06);
      }
    }

    // 7. OxTox harsh metallic ear-ringing (tinnitus)
    if (this.oxToxGain) {
      const ringLevel = oxTox > 0.05 ? Math.pow((oxTox - 0.05) / 0.95, 1.35) * 0.13 : 0;
      this.oxToxGain.gain.setTargetAtTime(ringLevel, now, 0.08);
    }

    // 8. Deco violation wrist computer double-beep
    if (this.decoBeepGain) {
      if (physiologySim.isDecoViolation && phys.alive) {
        this.decoBeepPhase = (this.decoBeepPhase + dt) % 1.0;
        const beepOn =
          (this.decoBeepPhase < 0.075) ||
          (this.decoBeepPhase >= 0.14 && this.decoBeepPhase < 0.215);
        this.decoBeepGain.gain.setTargetAtTime(beepOn ? 0.065 : 0.0, now, 0.006);
      } else {
        this.decoBeepPhase = 0;
        this.decoBeepGain.gain.setTargetAtTime(0.0, now, 0.02);
      }
    }
  }

  public setCeilingTrappedBubbles(trapped: boolean): void {
    this.ceilingTrappedBubbles = trapped;
  }

  /**
   * Soft low-frequency underwater pressure/thunder rumble for Cloud Cut (zero musical stings).
   */
  public triggerCloudCutRumble(): void {
    if (!this.unlocked || !this.ctx || !this.compressor || this.ctx.state !== 'running') {
      return;
    }
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const buf = this.createPinkNoiseBuffer(ctx, 2.8);
    const src = ctx.createBufferSource();
    src.buffer = buf;

    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(68, now);
    lp.Q.value = 1.2;

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(0.32, now + 0.55);
    env.gain.exponentialRampToValueAtTime(0.0008, now + 2.65);

    src.connect(lp);
    lp.connect(env);
    env.connect(this.compressor);
    src.start(now);
    src.stop(now + 2.75);
  }

  /**
   * Procedural metallic scuba-tank clink on limestone collision:
   * inharmonic steel partials (1180, 2714, 4390, 6180 Hz) + FM bite, fast decay, zero music.
   */
  public triggerTankClink(intensity = 0.6): void {
    const dest = this.narcosisFilter ?? this.compressor;
    if (!this.unlocked || !this.ctx || !dest || this.ctx.state !== 'running') {
      return;
    }

    const ctx = this.ctx;
    const now = ctx.currentTime;
    const amp = Math.max(0.08, Math.min(0.55, intensity * 0.42));
    // Slight pitch variance per strike so consecutive wall scrapes sound organic
    const detuneScale = 0.96 + Math.random() * 0.08;

    const carrier = ctx.createOscillator();
    carrier.type = 'sine';
    carrier.frequency.setValueAtTime(1180 * detuneScale, now);

    const mod = ctx.createOscillator();
    mod.type = 'sine';
    mod.frequency.setValueAtTime(2714 * detuneScale, now);

    const modGain = ctx.createGain();
    modGain.gain.setValueAtTime(920 * amp, now);
    modGain.gain.exponentialRampToValueAtTime(10, now + 0.16);

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.001, now);
    env.gain.linearRampToValueAtTime(amp, now + 0.0025);
    env.gain.exponentialRampToValueAtTime(0.0005, now + 0.18);

    mod.connect(modGain);
    modGain.connect(carrier.frequency);
    carrier.connect(env);
    env.connect(dest);

    // Additional inharmonic metallic shell partials (fast decay)
    const partials: [number, number, number][] = [
      [2714 * detuneScale, amp * 0.34, 0.13],
      [4390 * detuneScale, amp * 0.20, 0.09],
      [6180 * detuneScale, amp * 0.11, 0.06],
    ];
    for (let i = 0; i < partials.length; i++) {
      const [freq, gainVal, decaySec] = partials[i]!;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now);
      const pGain = ctx.createGain();
      pGain.gain.setValueAtTime(0.0005, now);
      pGain.gain.linearRampToValueAtTime(gainVal, now + 0.002);
      pGain.gain.exponentialRampToValueAtTime(0.0004, now + decaySec);
      osc.connect(pGain);
      pGain.connect(dest);
      osc.start(now);
      osc.stop(now + decaySec + 0.02);
    }

    carrier.start(now);
    mod.start(now);
    carrier.stop(now + 0.21);
    mod.stop(now + 0.21);
  }

  private createWhiteNoiseBuffer(ctx: AudioContext, durationSec: number): AudioBuffer {
    const length = Math.floor(ctx.sampleRate * durationSec);
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) {
      data[i] = Math.random() * 2 - 1;
    }
    return buffer;
  }

  private createPinkNoiseBuffer(ctx: AudioContext, durationSec: number): AudioBuffer {
    const length = Math.floor(ctx.sampleRate * durationSec);
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);

    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    let b3 = 0;
    let b4 = 0;
    let b5 = 0;
    let b6 = 0;
    for (let i = 0; i < length; i++) {
      const white = Math.random() * 2 - 1;
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.96900 * b2 + white * 0.1538520;
      b3 = 0.86650 * b3 + white * 0.3104856;
      b4 = 0.55000 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.0168980;
      data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
      b6 = white * 0.115926;
    }
    return buffer;
  }

  public dispose(): void {
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }
    this.unlocked = false;
    this.compressor = null;
    this.masterGain = null;
    this.narcosisFilter = null;
  }
}
