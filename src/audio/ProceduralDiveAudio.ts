import type { BreathState } from '../core/DiveController';

export class ProceduralDiveAudio {
  private ctx: AudioContext | null = null;
  private unlocked = false;

  // Master graph
  private compressor: DynamicsCompressorNode | null = null;

  // Regulator inhale hiss (white noise -> bandpass 2200Hz Q1.8) + low-PSI wheeze
  private inhaleGain: GainNode | null = null;
  private wheezeGain: GainNode | null = null;

  // Exhale bubble roar (pink noise -> bandpass 350-700Hz modulated by 4 LFOs 8-18Hz)
  private exhaleFilter: BiquadFilterNode | null = null;
  private exhaleGain: GainNode | null = null;

  // Void-dread sub-bass (36Hz + 38.5Hz -> lowpass 80Hz -> gain 0..0.45)
  private voidGain: GainNode | null = null;

  public unlock(): void {
    if (this.unlocked && this.ctx) {
      if (this.ctx.state === 'suspended') {
        void this.ctx.resume();
      }
      return;
    }

    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    const ctx = new AudioCtx();
    this.ctx = ctx;

    // Master limiter / dynamics compressor (no music, no stings)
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
    inhaleGain.connect(compressor);

    // Subtle low-PSI choked inhalation wheeze (<500 PSI, 900Hz Q12)
    const wheezeBp = ctx.createBiquadFilter();
    wheezeBp.type = 'bandpass';
    wheezeBp.frequency.value = 900;
    wheezeBp.Q.value = 12.0;

    const wheezeGain = ctx.createGain();
    wheezeGain.gain.value = 0.0001;

    whiteSource.connect(wheezeBp);
    wheezeBp.connect(wheezeGain);
    wheezeGain.connect(compressor);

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
    exhaleBp.frequency.value = 525; // centered in 350..700 Hz
    exhaleBp.Q.value = 1.45;

    // Amplitude flutter stage modulated by LFOs so bubbles chug organically
    const bubbleModGain = ctx.createGain();
    bubbleModGain.gain.value = 0.65;

    const exhaleGain = ctx.createGain();
    exhaleGain.gain.value = 0.0001;

    // 4 randomized LFOs in 8..18 Hz range modulating filter cutoff & burst amplitude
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
    exhaleGain.connect(compressor);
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

    this.unlocked = true;
    if (ctx.state === 'suspended') {
      void ctx.resume();
    }
  }

  public update(
    breath: BreathState,
    panic: number,
    psi: number,
    voidDreadWeight: number
  ): void {
    if (!this.unlocked || !this.ctx || this.ctx.state !== 'running') return;

    const now = this.ctx.currentTime;

    // 1. Regulator inhale hiss paced by breath cycle (derived from heartRateBpm)
    if (this.inhaleGain) {
      const targetInhale =
        psi > 0 ? breath.inhaleIntensity * (0.14 + panic * 0.14) : 0;
      this.inhaleGain.gain.setTargetAtTime(targetInhale, now, 0.045);
    }

    // Choked resistance wheeze below 500 PSI
    if (this.wheezeGain) {
      const lowPsiFactor = psi > 0 && psi < 500 ? (500 - psi) / 500 : 0;
      const targetWheeze = breath.inhaleIntensity * lowPsiFactor * 0.16;
      this.wheezeGain.gain.setTargetAtTime(targetWheeze, now, 0.05);
    }

    // 2. Exhale bubble roar (350-700 Hz bandpass + 4 LFOs)
    if (this.exhaleGain && this.exhaleFilter) {
      const targetExhale =
        psi > 0 ? breath.exhaleIntensity * (0.24 + panic * 0.28) : 0;
      this.exhaleGain.gain.setTargetAtTime(targetExhale, now, 0.055);
      // Slight shift upward in bubble agitation pitch during panic
      this.exhaleFilter.frequency.setTargetAtTime(480 + panic * 150, now, 0.12);
    }

    // 3. Void-dread sub-bass swells smoothly 0 -> 0.45
    if (this.voidGain) {
      const targetVoid = Math.max(0, Math.min(1, voidDreadWeight)) * 0.45;
      this.voidGain.gain.setTargetAtTime(targetVoid, now, 0.35);
    }
  }

  /**
   * Metallic FM ping (1180 Hz + 2940 Hz, 0.18s decay) on cave BVH wall contact.
   */
  public triggerTankClink(intensity = 0.6): void {
    if (!this.unlocked || !this.ctx || !this.compressor || this.ctx.state !== 'running') {
      return;
    }

    const ctx = this.ctx;
    const now = ctx.currentTime;
    const amp = Math.max(0.08, Math.min(0.55, intensity * 0.42));

    // Carrier (1180 Hz) frequency-modulated by 2940 Hz overtone for hollow steel tank ring
    const carrier = ctx.createOscillator();
    carrier.type = 'sine';
    carrier.frequency.setValueAtTime(1180, now);

    const mod = ctx.createOscillator();
    mod.type = 'sine';
    mod.frequency.setValueAtTime(2940, now);

    const modGain = ctx.createGain();
    modGain.gain.setValueAtTime(920 * amp, now);
    modGain.gain.exponentialRampToValueAtTime(12, now + 0.18);

    // Direct 2940 Hz metallic ping harmonic
    const overtoneGain = ctx.createGain();
    overtoneGain.gain.setValueAtTime(amp * 0.38, now);
    overtoneGain.gain.exponentialRampToValueAtTime(0.0005, now + 0.14);

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.001, now);
    env.gain.linearRampToValueAtTime(amp, now + 0.003);
    env.gain.exponentialRampToValueAtTime(0.0005, now + 0.18);

    mod.connect(modGain);
    modGain.connect(carrier.frequency);

    carrier.connect(env);
    mod.connect(overtoneGain);
    overtoneGain.connect(this.compressor);
    env.connect(this.compressor);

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

    // Paul Kellet pinking filter approximation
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
  }
}
