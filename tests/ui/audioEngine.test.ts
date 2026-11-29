import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { AudioCue } from '../../src/ui/audioCue';
import {
  AudioEngine,
  type AudioContextConstructor,
  type AudioContextLike,
  type AudioParamLike,
  type GainNodeLike,
  type OscillatorNodeLike,
} from '../../src/ui/audioEngine';

/** Fixed seed so any failure reproduces identically (rerun with the printed path to shrink). */
const SEED = 53;

/** Tolerance for floating-point error in `(t0 + d) - t0` at large `t0`. */
const EPS = 1e-9;

// ---- Fake Web Audio graph: records everything the engine does ----

interface ParamEvent {
  readonly kind: 'set' | 'ramp' | 'value';
  readonly value: number;
  /** Absolute time for `set` and `ramp` events; `undefined` for direct `.value` writes. */
  readonly time: number | undefined;
}

class FakeParam implements AudioParamLike {
  readonly events: ParamEvent[] = [];
  private current = 0;

  get value(): number {
    return this.current;
  }

  set value(next: number) {
    this.current = next;
    this.events.push({ kind: 'value', value: next, time: undefined });
  }

  setValueAtTime(value: number, startTime: number): void {
    this.events.push({ kind: 'set', value, time: startTime });
  }

  linearRampToValueAtTime(value: number, endTime: number): void {
    this.events.push({ kind: 'ramp', value, time: endTime });
  }
}

class FakeOscillator implements OscillatorNodeLike {
  type = 'sine';
  readonly frequency = new FakeParam();
  readonly connections: unknown[] = [];
  readonly startCalls: Array<number | undefined> = [];
  readonly stopCalls: Array<number | undefined> = [];

  connect(destination: unknown): unknown {
    this.connections.push(destination);
    return destination;
  }

  start(when?: number): void {
    this.startCalls.push(when);
  }

  stop(when?: number): void {
    this.stopCalls.push(when);
  }
}

class FakeGain implements GainNodeLike {
  readonly gain = new FakeParam();
  readonly connections: unknown[] = [];

  connect(destination: unknown): unknown {
    this.connections.push(destination);
    return destination;
  }
}

/** Only oscillator and gain factories exist, so any other node kind cannot be created. */
class FakeContext implements AudioContextLike {
  readonly destination = { kind: 'destination' };
  readonly oscillators: FakeOscillator[] = [];
  readonly gains: FakeGain[] = [];

  constructor(readonly currentTime: number) {}

  createOscillator(): FakeOscillator {
    const osc = new FakeOscillator();
    this.oscillators.push(osc);
    return osc;
  }

  createGain(): FakeGain {
    const gain = new FakeGain();
    this.gains.push(gain);
    return gain;
  }
}

/** Builds an injectable constructor whose single created context starts at `startTime`. */
function fakeAudio(startTime: number): { ctor: AudioContextConstructor; contexts: FakeContext[] } {
  const contexts: FakeContext[] = [];
  const ctor = class extends FakeContext {
    constructor() {
      super(startTime);
      contexts.push(this);
    }
  };
  return { ctor, contexts };
}

// ---- Property 53 ----

const startTimes = fc.double({ min: 0, max: 100_000, noNaN: true });
const sounding = fc.constantFrom<AudioCue>('RELAY_CLICK', 'ALARM');
const cueSequences = fc.array(sounding, { minLength: 1, maxLength: 6 });

interface CueBounds {
  readonly maxDurationSec: number;
  readonly maxGain: number;
  readonly frequencyRange: readonly [number, number] | null;
}

const BOUNDS: Readonly<Record<'RELAY_CLICK' | 'ALARM', CueBounds>> = {
  RELAY_CLICK: { maxDurationSec: 0.04, maxGain: 0.1, frequencyRange: null },
  ALARM: { maxDurationSec: 0.6, maxGain: 0.15, frequencyRange: [80, 240] },
};

describe('AudioEngine synthesis against a fake Web Audio graph', () => {
  // Feature: instrument-ui, Property 53: Audio cue synthesis parameter bounds
  it('Property 53: click <= 40 ms / gain <= 0.1; alarm <= 600 ms / gain <= 0.15 / 80-240 Hz; oscillator and gain nodes only', () => {
    // **Validates: Requirements 16.8, 16.9**
    fc.assert(
      fc.property(startTimes, cueSequences, (t0, cues) => {
        const { ctor, contexts } = fakeAudio(t0);
        const engine = new AudioEngine(ctor);
        expect(engine.unmute()).toBe(true);
        expect(contexts).toHaveLength(1);
        const ctx = contexts[0] as FakeContext;

        cues.forEach((cue, index) => {
          engine.playCue(cue);
          const bounds = BOUNDS[cue as 'RELAY_CLICK' | 'ALARM'];

          // Exactly one oscillator and one gain node per cue, and nothing else was creatable.
          expect(ctx.oscillators).toHaveLength(index + 1);
          expect(ctx.gains).toHaveLength(index + 1);
          const osc = ctx.oscillators[index] as FakeOscillator;
          const gain = ctx.gains[index] as FakeGain;

          // Signal chain: oscillator -> gain -> destination.
          expect(osc.connections).toEqual([gain]);
          expect(gain.connections).toEqual([ctx.destination]);

          // One start and one stop; the oscillator stops within the duration bound.
          expect(osc.startCalls).toHaveLength(1);
          expect(osc.stopCalls).toHaveLength(1);
          const start = osc.startCalls[0] ?? ctx.currentTime;
          const stop = osc.stopCalls[0];
          expect(stop).toBeDefined();
          const duration = (stop as number) - start;
          expect(duration).toBeGreaterThan(0);
          expect(duration).toBeLessThanOrEqual(bounds.maxDurationSec + EPS);

          // Gain never exceeds the cap, never goes negative, and is audible at its peak.
          const gainValues = gain.gain.events.map((event) => event.value);
          expect(gainValues.length).toBeGreaterThan(0);
          for (const value of gainValues) {
            expect(Number.isFinite(value)).toBe(true);
            expect(value).toBeGreaterThanOrEqual(0);
            expect(value).toBeLessThanOrEqual(bounds.maxGain);
          }
          expect(Math.max(...gainValues)).toBeGreaterThan(0);

          // Gain automation stays inside the oscillator's sounding window.
          for (const event of gain.gain.events) {
            if (event.time !== undefined) {
              expect(event.time).toBeGreaterThanOrEqual(start - EPS);
              expect(event.time).toBeLessThanOrEqual((stop as number) + EPS);
            }
          }

          // Oscillator frequency: always positive and finite; inside 80..240 Hz for the alarm.
          const frequencies = osc.frequency.events.map((event) => event.value);
          expect(frequencies.length).toBeGreaterThan(0);
          for (const hz of frequencies) {
            expect(Number.isFinite(hz)).toBe(true);
            expect(hz).toBeGreaterThan(0);
            if (bounds.frequencyRange !== null) {
              expect(hz).toBeGreaterThanOrEqual(bounds.frequencyRange[0]);
              expect(hz).toBeLessThanOrEqual(bounds.frequencyRange[1]);
            }
          }
        });
      }),
      { seed: SEED, numRuns: 100 },
    );
  });
});

// ---- Muted startup and unavailable constructor (Req 16.1, 16.3, 16.11) ----

describe('AudioEngine muted startup and availability', () => {
  it('starts muted and creates no AudioContext until unmute() is called', () => {
    const { ctor, contexts } = fakeAudio(0);
    const engine = new AudioEngine(ctor);

    expect(engine.muted).toBe(true);
    expect(engine.available).toBe(true);
    expect(contexts).toHaveLength(0);

    // Neither playing cues nor muting creates a context.
    engine.playCue('RELAY_CLICK');
    engine.playCue('ALARM');
    engine.mute();
    expect(contexts).toHaveLength(0);
    expect(engine.muted).toBe(true);

    expect(engine.unmute()).toBe(true);
    expect(contexts).toHaveLength(1);
    expect(engine.muted).toBe(false);
  });

  it('reports available=false, unmute()=false and stays muted when the constructor is null', () => {
    const engine = new AudioEngine(null);

    expect(engine.available).toBe(false);
    expect(engine.muted).toBe(true);
    expect(engine.unmute()).toBe(false);
    expect(engine.muted).toBe(true);
    expect(() => engine.playCue('ALARM')).not.toThrow();
    expect(() => engine.mute()).not.toThrow();
    expect(engine.muted).toBe(true);
  });

  it('playCue is a no-op while muted: before the first unmute and after mute()', () => {
    const { ctor, contexts } = fakeAudio(5);
    const engine = new AudioEngine(ctor);

    engine.playCue('RELAY_CLICK');
    expect(contexts).toHaveLength(0);

    engine.unmute();
    const ctx = contexts[0] as FakeContext;
    engine.mute();
    engine.playCue('RELAY_CLICK');
    engine.playCue('ALARM');
    expect(ctx.oscillators).toHaveLength(0);
    expect(ctx.gains).toHaveLength(0);
  });

  it('playCue(NONE) creates no nodes even when unmuted', () => {
    const { ctor, contexts } = fakeAudio(0);
    const engine = new AudioEngine(ctor);
    engine.unmute();
    engine.playCue('NONE');
    const ctx = contexts[0] as FakeContext;
    expect(ctx.oscillators).toHaveLength(0);
    expect(ctx.gains).toHaveLength(0);
  });

  it('supports a mute/unmute cycle, reusing one context and sounding only while unmuted', () => {
    const { ctor, contexts } = fakeAudio(1);
    const engine = new AudioEngine(ctor);

    expect(engine.unmute()).toBe(true);
    engine.playCue('RELAY_CLICK');
    const ctx = contexts[0] as FakeContext;
    expect(ctx.oscillators).toHaveLength(1);

    engine.mute();
    expect(engine.muted).toBe(true);
    engine.playCue('RELAY_CLICK');
    expect(ctx.oscillators).toHaveLength(1);

    expect(engine.unmute()).toBe(true);
    expect(engine.muted).toBe(false);
    engine.playCue('ALARM');
    expect(ctx.oscillators).toHaveLength(2);
    expect(contexts).toHaveLength(1);
  });

  it('stays muted and does not throw when the constructor throws', () => {
    const throwing = class {
      constructor() {
        throw new Error('AudioContext blocked');
      }
    } as unknown as AudioContextConstructor;
    const engine = new AudioEngine(throwing);

    expect(engine.available).toBe(true);
    expect(() => engine.unmute()).not.toThrow();
    expect(engine.unmute()).toBe(false);
    expect(engine.muted).toBe(true);
    expect(() => engine.playCue('ALARM')).not.toThrow();
  });

  it('can unmute on a later attempt after a constructor failure', () => {
    const { ctor, contexts } = fakeAudio(0);
    let attempts = 0;
    const flaky = class extends (ctor as new () => FakeContext) {
      constructor() {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('first attempt blocked');
        }
        super();
      }
    } as unknown as AudioContextConstructor;
    const engine = new AudioEngine(flaky);

    expect(engine.unmute()).toBe(false);
    expect(engine.muted).toBe(true);
    expect(engine.unmute()).toBe(true);
    expect(engine.muted).toBe(false);
    expect(contexts).toHaveLength(1);
  });
});
