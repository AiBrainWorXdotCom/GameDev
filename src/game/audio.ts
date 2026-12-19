import { TrophyTruckPhysics } from './physics';

/**
 * Procedural Web Audio API rally audio engine:
 * - Layered sawtooth + triangle V8 engine harmonics driven by RPM & throttle load
 * - Soft-clipped exhaust waveshaper for raw trophy truck grit
 * - Filtered white-noise tire scrub scaled by wheel slip magnitude
 * - Turbo spool whine & blow-off chirp on upshifts
 * - Low-end thud impacts on suspension bottom-outs & dune landings
 */
export class RallyAudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private oscLow: OscillatorNode | null = null;
  private oscMid: OscillatorNode | null = null;
  private oscSub: OscillatorNode | null = null;
  private engineFilter: BiquadFilterNode | null = null;
  private engineGain: GainNode | null = null;
  private scrubFilter: BiquadFilterNode | null = null;
  private scrubGain: GainNode | null = null;
  private turboOsc: OscillatorNode | null = null;
  private turboGain: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private muted = false;
  private initialized = false;

  public unlock(): void {
    if (this.initialized) {
      if (this.ctx && this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
      return;
    }

    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    try {
      const ctx = new AudioCtx();
      this.ctx = ctx;

      const master = ctx.createGain();
      master.gain.value = this.muted ? 0 : 0.42;
      master.connect(ctx.destination);
      this.masterGain = master;

      // Soft-clipping exhaust saturation curve
      const shaper = ctx.createWaveShaper();
      const curve = new Float32Array(256);
      for (let i = 0; i < 256; i++) {
        const x = (i / 128) - 1;
        curve[i] = Math.tanh(x * 2.4);
      }
      shaper.curve = curve;

      const engFilter = ctx.createBiquadFilter();
      engFilter.type = 'lowpass';
      engFilter.frequency.value = 320;
      engFilter.Q.value = 1.6;
      this.engineFilter = engFilter;

      const engGain = ctx.createGain();
      engGain.gain.value = 0.08;
      this.engineGain = engGain;

      // Layered V8 harmonics
      const oscLow = ctx.createOscillator();
      oscLow.type = 'sawtooth';
      oscLow.frequency.value = 55;

      const oscMid = ctx.createOscillator();
      oscMid.type = 'triangle';
      oscMid.frequency.value = 110;

      const oscSub = ctx.createOscillator();
      oscSub.type = 'sine';
      oscSub.frequency.value = 28;

      const midGain = ctx.createGain();
      midGain.gain.value = 0.55;
      const subGain = ctx.createGain();
      subGain.gain.value = 0.65;

      oscLow.connect(shaper);
      oscMid.connect(midGain);
      midGain.connect(shaper);
      oscSub.connect(subGain);
      subGain.connect(engFilter);
      shaper.connect(engFilter);
      engFilter.connect(engGain);
      engGain.connect(master);

      oscLow.start();
      oscMid.start();
      oscSub.start();

      this.oscLow = oscLow;
      this.oscMid = oscMid;
      this.oscSub = oscSub;

      // Subtle turbo spool whine
      const turboOsc = ctx.createOscillator();
      turboOsc.type = 'sine';
      turboOsc.frequency.value = 1800;
      const turboGain = ctx.createGain();
      turboGain.gain.value = 0.0;
      turboOsc.connect(turboGain);
      turboGain.connect(master);
      turboOsc.start();
      this.turboOsc = turboOsc;
      this.turboGain = turboGain;

      // Reusable 2s white noise buffer for tire scrub, blow-off chirp & impacts
      const bufferSize = ctx.sampleRate * 2;
      const noiseBuf = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
      const data = noiseBuf.getChannelData(0);
      for (let i = 0; i < bufferSize; i++) {
        data[i] = Math.random() * 2 - 1;
      }
      this.noiseBuffer = noiseBuf;

      // Sand / gravel tire scrub loop
      const scrubSrc = ctx.createBufferSource();
      scrubSrc.buffer = noiseBuf;
      scrubSrc.loop = true;

      const scrubFilter = ctx.createBiquadFilter();
      scrubFilter.type = 'bandpass';
      scrubFilter.frequency.value = 920;
      scrubFilter.Q.value = 0.85;
      this.scrubFilter = scrubFilter;

      const scrubGain = ctx.createGain();
      scrubGain.gain.value = 0.0;
      this.scrubGain = scrubGain;

      scrubSrc.connect(scrubFilter);
      scrubFilter.connect(scrubGain);
      scrubGain.connect(master);
      scrubSrc.start();

      this.initialized = true;
    } catch {
      // Ignore if browser blocks audio
    }
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(muted ? 0 : 0.42, this.ctx.currentTime, 0.04);
    }
  }

  public update(physics: TrophyTruckPhysics, active: boolean): void {
    if (!this.initialized || !this.ctx || !this.oscLow || !this.oscMid || !this.oscSub || !this.engineFilter || !this.engineGain || !this.scrubGain || !this.scrubFilter || !this.turboOsc || !this.turboGain) {
      return;
    }
    const now = this.ctx.currentTime;
    const rpmNorm = Math.max(0, Math.min(1, (physics.rpm - physics.idleRpm) / (physics.maxRpm - physics.idleRpm)));

    // V8 fundamental frequency (~4 firing pulses per 2 revs)
    const baseFreq = (physics.rpm / 60) * 2.2;
    this.oscLow.frequency.setTargetAtTime(Math.max(28, baseFreq), now, 0.025);
    this.oscMid.frequency.setTargetAtTime(Math.max(56, baseFreq * 1.995), now, 0.025);
    this.oscSub.frequency.setTargetAtTime(Math.max(18, baseFreq * 0.5), now, 0.03);

    // Filter opens under throttle load
    const cutoff = 210 + rpmNorm * 1150 + physics.smoothThrottle * 520;
    this.engineFilter.frequency.setTargetAtTime(cutoff, now, 0.04);

    const idleScale = active ? 1.0 : 0.28;
    const targetEngGain = (0.14 + physics.smoothThrottle * 0.19 + rpmNorm * 0.12) * idleScale;
    this.engineGain.gain.setTargetAtTime(targetEngGain, now, 0.04);

    // Turbo spool whine proportional to boost
    this.turboOsc.frequency.setTargetAtTime(1600 + physics.turboBoost * 2100, now, 0.06);
    this.turboGain.gain.setTargetAtTime(physics.turboBoost * 0.022 * idleScale, now, 0.05);

    // Tire scrub noise scaled by max wheel slip across grounded tires
    let maxSlip = 0;
    for (const w of physics.wheels) {
      if (w.grounded && w.slipIntensity > maxSlip) {
        maxSlip = w.slipIntensity;
      }
    }
    const speedGate = Math.min(1, physics.speed / 5.0);
    const scrubAmt = active ? Math.min(1, maxSlip * 0.85) * speedGate : 0;
    this.scrubGain.gain.setTargetAtTime(scrubAmt * 0.24, now, 0.04);
    this.scrubFilter.frequency.setTargetAtTime(680 + scrubAmt * 980, now, 0.05);
  }

  public playUpshiftChirp(intensity: number): void {
    if (!this.initialized || !this.ctx || !this.masterGain || !this.noiseBuffer || this.muted) return;
    const now = this.ctx.currentTime;

    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;

    const filter = this.ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(3400, now);
    filter.frequency.exponentialRampToValueAtTime(1550, now + 0.16);
    filter.Q.value = 3.2;

    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.001, now);
    g.gain.linearRampToValueAtTime(0.14 * intensity, now + 0.015);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.19);

    src.connect(filter);
    filter.connect(g);
    g.connect(this.masterGain);
    src.start(now);
    src.stop(now + 0.21);
  }

  public playImpactThud(intensity: number): void {
    if (!this.initialized || !this.ctx || !this.masterGain || this.muted) return;
    const now = this.ctx.currentTime;

    const osc = this.ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(98 + intensity * 40, now);
    osc.frequency.exponentialRampToValueAtTime(34, now + 0.18);

    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.001, now);
    g.gain.linearRampToValueAtTime(0.32 * intensity, now + 0.01);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.22);

    osc.connect(g);
    g.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.25);
  }

  public playCheckpointChime(isLap: boolean, faster: boolean): void {
    if (!this.initialized || !this.ctx || !this.masterGain || this.muted) return;
    const now = this.ctx.currentTime;
    const freqs = isLap ? (faster ? [523.25, 659.25, 783.99] : [440, 554.37]) : [faster ? 698.46 : 587.33];
    freqs.forEach((f, idx) => {
      const osc = this.ctx!.createOscillator();
      osc.type = 'triangle';
      osc.frequency.value = f;
      const g = this.ctx!.createGain();
      const t0 = now + idx * 0.065;
      g.gain.setValueAtTime(0.001, t0);
      g.gain.linearRampToValueAtTime(0.11, t0 + 0.015);
      g.gain.exponentialRampToValueAtTime(0.001, t0 + 0.24);
      osc.connect(g);
      g.connect(this.masterGain!);
      osc.start(t0);
      osc.stop(t0 + 0.26);
    });
  }

  public dispose(): void {
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    this.initialized = false;
  }
}
