/**
 * Audio_Engine: opt-in Web Audio synthesis of the relay click and alarm buzz
 * (Requirement 16).
 *
 * - Starts muted and never creates an `AudioContext` until `unmute()` is
 *   called, which the Mute_Toggle click handler does inside the user gesture
 *   (Req 16.1, 16.3).
 * - Both cues are synthesized from oscillator and gain nodes. No audio asset
 *   files and no network requests (Req 16.10).
 * - The `AudioContext` constructor is injectable so tests can substitute a
 *   fake Web Audio graph. When no constructor exists, `available` is `false`
 *   and the engine stays muted (Req 16.11).
 *
 * The cue to play is chosen by `decideAudioCue` in `audioCue.ts`; this module
 * only turns a cue into sound.
 */

import type { AudioCue } from './audioCue.ts';

// ---- Minimal structural Web Audio surface (what the engine actually uses) ----

export interface AudioParamLike {
  value: number;
  setValueAtTime(value: number, startTime: number): unknown;
  linearRampToValueAtTime(value: number, endTime: number): unknown;
}

export interface AudioNodeLike {
  connect(destination: unknown): unknown;
}

export interface OscillatorNodeLike extends AudioNodeLike {
  type: string;
  readonly frequency: AudioParamLike;
  start(when?: number): void;
  stop(when?: number): void;
}

export interface GainNodeLike extends AudioNodeLike {
  readonly gain: AudioParamLike;
}

export interface AudioContextLike {
  readonly currentTime: number;
  readonly destination: unknown;
  readonly state?: string;
  createOscillator(): OscillatorNodeLike;
  createGain(): GainNodeLike;
  resume?(): Promise<void>;
}

export type AudioContextConstructor = new () => AudioContextLike;

// ---- Cue synthesis parameters (Req 16.8, 16.9) ----

export interface ToneSpec {
  readonly waveform: string;
  /** Fundamental frequency in Hz. */
  readonly frequencyHz: number;
  /** Total sounding duration in seconds (oscillator start to stop). */
  readonly durationSec: number;
  /** Peak gain reached by the envelope. */
  readonly peakGain: number;
  /** Seconds for the gain to rise from 0 to `peakGain`. */
  readonly attackSec: number;
}

/** Relay click: <= 40 ms, peak gain <= 0.1. */
export const RELAY_CLICK_SPEC: ToneSpec = {
  waveform: 'square',
  frequencyHz: 1400,
  durationSec: 0.03,
  peakGain: 0.06,
  attackSec: 0.002,
};

/** Alarm buzz: <= 600 ms, fundamental 80..240 Hz, peak gain <= 0.15. */
export const ALARM_SPEC: ToneSpec = {
  waveform: 'sawtooth',
  frequencyHz: 120,
  durationSec: 0.5,
  peakGain: 0.12,
  attackSec: 0.02,
};

function specForCue(cue: AudioCue): ToneSpec | null {
  switch (cue) {
    case 'RELAY_CLICK':
      return RELAY_CLICK_SPEC;
    case 'ALARM':
      return ALARM_SPEC;
    case 'NONE':
      return null;
  }
}

interface GlobalAudioScope {
  AudioContext?: AudioContextConstructor;
  webkitAudioContext?: AudioContextConstructor;
}

function lookupGlobalConstructor(): AudioContextConstructor | null {
  const scope = globalThis as unknown as GlobalAudioScope;
  return scope.AudioContext ?? scope.webkitAudioContext ?? null;
}

export class AudioEngine {
  private readonly ctor: AudioContextConstructor | null;
  private ctx: AudioContextLike | null = null;
  private mutedFlag = true;

  /**
   * @param ctor Injectable `AudioContext` constructor. `undefined` looks up
   *   the browser's global constructor; `null` means "none available".
   */
  constructor(ctor?: AudioContextConstructor | null) {
    this.ctor = ctor === undefined ? lookupGlobalConstructor() : ctor;
  }

  /** `true` when an `AudioContext` constructor exists (Req 16.11). */
  get available(): boolean {
    return this.ctor !== null;
  }

  /** `true` until a successful `unmute()`; starts `true` (Req 16.1). */
  get muted(): boolean {
    return this.mutedFlag;
  }

  /**
   * Unmutes, creating the `AudioContext` on first use or resuming a suspended
   * one. Call synchronously from the Mute_Toggle click handler (Req 16.3).
   * Returns `true` when output is enabled; `false` (and stays muted) when
   * audio is unavailable or the context could not be created.
   */
  unmute(): boolean {
    if (this.ctor === null) {
      return false;
    }
    try {
      if (this.ctx === null) {
        this.ctx = new this.ctor();
      }
      if (this.ctx.state === 'suspended' && this.ctx.resume !== undefined) {
        this.ctx.resume().catch(() => undefined);
      }
    } catch {
      this.ctx = null;
      return false;
    }
    this.mutedFlag = false;
    return true;
  }

  /** Mutes output. The context, if any, is kept for a later `unmute()`. */
  mute(): void {
    this.mutedFlag = true;
  }

  /**
   * Plays one cue. No-op while muted, for `NONE`, or when no context exists.
   * Never throws: a failing audio graph must not break the instrument.
   */
  playCue(cue: AudioCue): void {
    if (this.mutedFlag || this.ctx === null) {
      return;
    }
    const spec = specForCue(cue);
    if (spec === null) {
      return;
    }
    try {
      this.synthesize(this.ctx, spec);
    } catch {
      // Swallow: audio is a non-essential enhancement.
    }
  }

  private synthesize(ctx: AudioContextLike, spec: ToneSpec): void {
    const t0 = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = spec.waveform;
    osc.frequency.setValueAtTime(spec.frequencyHz, t0);

    gain.gain.setValueAtTime(0, t0);
    gain.gain.linearRampToValueAtTime(spec.peakGain, t0 + spec.attackSec);
    gain.gain.linearRampToValueAtTime(0, t0 + spec.durationSec);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + spec.durationSec);
  }
}
