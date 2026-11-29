// @vitest-environment jsdom
/**
 * jsdom unit tests for `mountInstrument` (`src/ui/app.ts`): the five-region shell, its initial
 * state, and the wiring between the bezel, scrubber, keyboard, fuzz client, audio engine and the
 * two canvases.
 *
 * jsdom has no canvas, `Worker`, `AudioContext`, layout, or controllable animation frames, so the
 * tests install in-memory stand-ins for exactly those browser APIs (a recording 2D context, a
 * message-passing Worker, a fake Web Audio graph, a manual `requestAnimationFrame` queue). The
 * session, timeline, engine and every panel are real.
 *
 * Requirements: 1.1, 1.2, 1.9, 2.x, 4.x, 9.2, 10.1, 10.11, 10.12, 10.13, 10.14, 10.15, 13.7,
 * 14.5, 14.6, 14.9, 14.12, 15.x, 16.1, 16.3, 17.2
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PRESET_REGISTRY } from '../../src/presets/index';
import { fuzzProgram } from '../../src/verifier/index';
import { computePlotRect } from '../../src/crt/renderer';
import { columnWidthFor } from '../../src/crt/waveformLayout';
import { muteLabel } from '../../src/ui/audioCue';
import { CRT_FALLBACK_MESSAGE, DEFAULT_PRESET_ID, mountInstrument } from '../../src/ui/app';
import { AUDIO_UNAVAILABLE_TITLE, FIX_LABEL_FAULTY, FIX_LABEL_FIXED } from '../../src/ui/bezel';
import { BFS_IDLE_TEXT, FUZZ_UNAVAILABLE_TEXT } from '../../src/ui/diagnosticStrip';
import { LADDER_FALLBACK_MESSAGE } from '../../src/ui/ladderRenderer';
import { PALETTE } from '../../src/ui/palette';
import { bezelText, diagnosticSummary } from '../../src/ui/session';
import { scrubColumnFromX } from '../../src/ui/timeline';
import type { FuzzRequestMessage, FuzzResponseMessage } from '../../src/workers/protocol';
import { TOGGLE_FIX, VERIFY, selectPreset as selectPresetCommand, sessionAfter } from './domFixtures';

// ---------------------------------------------------------------------------
// Browser stand-ins
// ---------------------------------------------------------------------------

interface RecordingContext {
  /** Names of every method called on the context, in call order. */
  readonly calls: string[];
  /** Every value assigned to `fillStyle` or `strokeStyle`, in assignment order. */
  readonly styles: string[];
  readonly ctx: CanvasRenderingContext2D;
}

/** A 2D context that accepts any property write and records any method call. */
function createRecordingContext(): RecordingContext {
  const calls: string[] = [];
  const styles: string[] = [];
  const props = new Map<PropertyKey, unknown>();
  const handler: ProxyHandler<object> = {
    get(_target, prop) {
      if (props.has(prop)) return props.get(prop);
      if (typeof prop === 'symbol') return undefined;
      if (prop === 'measureText') {
        return (text: string): { width: number } => {
          calls.push('measureText');
          return { width: text.length * 6 };
        };
      }
      return (): void => {
        calls.push(prop);
      };
    },
    set(_target, prop, value) {
      if ((prop === 'fillStyle' || prop === 'strokeStyle') && typeof value === 'string') {
        styles.push(value);
      }
      props.set(prop, value);
      return true;
    },
  };
  return { calls, styles, ctx: new Proxy({}, handler) as unknown as CanvasRenderingContext2D };
}

type ContextBehavior = 'record' | 'null' | 'throw';

let contextBehavior: (canvasId: string) => ContextBehavior;
let recorders: Map<string, RecordingContext>;
const originalGetContext = HTMLCanvasElement.prototype.getContext;

function installCanvasStubs(): void {
  recorders = new Map();
  contextBehavior = () => 'record';
  const perElement = new WeakMap<HTMLCanvasElement, RecordingContext>();
  HTMLCanvasElement.prototype.getContext = function (
    this: HTMLCanvasElement,
    contextId: string,
  ): unknown {
    if (contextId !== '2d') return null;
    const behavior = contextBehavior(this.id);
    if (behavior === 'null') return null;
    if (behavior === 'throw') throw new Error(`getContext exploded for ${this.id}`);
    let recording = perElement.get(this);
    if (recording === undefined) {
      recording = createRecordingContext();
      perElement.set(this, recording);
      recorders.set(this.id, recording);
    }
    return recording.ctx;
  } as unknown as HTMLCanvasElement['getContext'];

  // jsdom does no layout: give every canvas a fixed CSS box so the CRT renderer draws and the
  // click-to-scrub handler can map clientX into the plot.
  Object.defineProperty(HTMLCanvasElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => CANVAS_CSS_WIDTH,
  });
  Object.defineProperty(HTMLCanvasElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => CANVAS_CSS_HEIGHT,
  });
  Object.defineProperty(HTMLCanvasElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: (): DOMRect =>
      ({
        left: 0,
        top: 0,
        right: CANVAS_CSS_WIDTH,
        bottom: CANVAS_CSS_HEIGHT,
        x: 0,
        y: 0,
        width: CANVAS_CSS_WIDTH,
        height: CANVAS_CSS_HEIGHT,
        toJSON: () => ({}),
      }) as DOMRect,
  });
}

function uninstallCanvasStubs(): void {
  HTMLCanvasElement.prototype.getContext = originalGetContext;
  Reflect.deleteProperty(HTMLCanvasElement.prototype, 'clientWidth');
  Reflect.deleteProperty(HTMLCanvasElement.prototype, 'clientHeight');
  Reflect.deleteProperty(HTMLCanvasElement.prototype, 'getBoundingClientRect');
}

const CANVAS_CSS_WIDTH = 800;
const CANVAS_CSS_HEIGHT = 400;

interface QueuedFrame {
  readonly id: number;
  readonly callback: FrameRequestCallback;
}

let frameQueue: QueuedFrame[];
let nextFrameId: number;

function installFrameStubs(): void {
  frameQueue = [];
  nextFrameId = 1;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback): number => {
    const id = nextFrameId;
    nextFrameId += 1;
    frameQueue.push({ id, callback });
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number): void => {
    frameQueue = frameQueue.filter((frame) => frame.id !== id);
  });
}

/** Runs every callback queued right now (callbacks queued while running wait for the next flush). */
function flushFrames(timestampMs: number): void {
  const due = frameQueue;
  frameQueue = [];
  for (const frame of due) frame.callback(timestampMs);
}

class FakeWorker {
  static instances: FakeWorker[] = [];
  onmessage: ((event: MessageEvent<FuzzResponseMessage>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  readonly posted: FuzzRequestMessage[] = [];
  terminated = false;

  constructor(
    readonly url: unknown,
    readonly options?: unknown,
  ) {
    FakeWorker.instances.push(this);
  }

  postMessage(message: FuzzRequestMessage): void {
    this.posted.push(message);
  }

  terminate(): void {
    this.terminated = true;
  }

  /** Delivers a worker response to the client, as the browser would. */
  emit(message: FuzzResponseMessage): void {
    this.onmessage?.({ data: message } as unknown as MessageEvent<FuzzResponseMessage>);
  }
}

function liveWorker(): FakeWorker {
  const worker = FakeWorker.instances.filter((w) => !w.terminated).at(-1);
  if (worker === undefined) throw new Error('no live fake worker');
  return worker;
}

let audioContextsCreated: boolean[];
let oscillatorsCreated: number;
let clickInProgress: boolean;

class FakeAudioContext {
  readonly currentTime = 0;
  readonly destination = {};
  readonly state = 'running';

  constructor() {
    audioContextsCreated.push(clickInProgress);
  }

  createOscillator(): unknown {
    oscillatorsCreated += 1;
    return {
      type: '',
      frequency: { value: 0, setValueAtTime: () => undefined, linearRampToValueAtTime: () => undefined },
      connect: () => undefined,
      start: () => undefined,
      stop: () => undefined,
    };
  }

  createGain(): unknown {
    return {
      gain: { value: 0, setValueAtTime: () => undefined, linearRampToValueAtTime: () => undefined },
      connect: () => undefined,
    };
  }
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const FIRST = PRESET_REGISTRY[0];
const SECOND = PRESET_REGISTRY[1];
if (FIRST === undefined || SECOND === undefined) throw new Error('registry needs two presets');

let keydownSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  installCanvasStubs();
  installFrameStubs();
  FakeWorker.instances = [];
  audioContextsCreated = [];
  oscillatorsCreated = 0;
  clickInProgress = false;
  vi.stubGlobal('Worker', FakeWorker);
  vi.stubGlobal('AudioContext', FakeAudioContext);
  keydownSpy = vi.spyOn(document, 'addEventListener');
});

afterEach(() => {
  // `wireArrowKeys` attaches to `document` and has no teardown: remove it between tests.
  for (const call of keydownSpy.mock.calls) {
    const [type, listener] = call as [string, EventListenerOrEventListenerObject];
    if (type === 'keydown') document.removeEventListener(type, listener);
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  uninstallCanvasStubs();
  document.body.replaceChildren();
});

function mount(): HTMLElement {
  const root = document.createElement('div');
  root.id = 'app';
  document.body.append(root);
  mountInstrument(root);
  return root;
}

/**
 * Mounts, then selects the first preset. Switching presets auto-verifies (like startup), so this
 * lands on the first preset's verified counterexample with the scrubber on its last cycle.
 * Tests that need the scrubber at T=0 click Verify again, which re-installs the timeline at T=0.
 */
function mountFirst(): HTMLElement {
  const root = mount();
  selectPreset(FIRST.meta.id);
  return root;
}

function byId<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (node === null) throw new Error(`missing #${id}`);
  return node as T;
}

function byTestId<T extends HTMLElement>(testId: string): T {
  const node = document.querySelector<T>(`[data-testid="${testId}"]`);
  if (node === null) throw new Error(`missing [data-testid=${testId}]`);
  return node;
}

const readout = (): string => byTestId('cycle-readout').textContent ?? '';
const click = (testId: string): void => byTestId<HTMLButtonElement>(testId).click();
const bfsText = (): string => byId('bfs-summary').textContent ?? '';
const fuzzPanel = (): HTMLElement => byId('fuzz-readout');

function pressKey(key: string, target: EventTarget = document.body): void {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

function selectPreset(presetId: string): void {
  const select = byTestId<HTMLSelectElement>('preset-select');
  select.value = presetId;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

/** The N that Verify on the first preset's faulty circuit produces, from the real engine. */
function verifiedLength(): number {
  return sessionAfter(VERIFY).activeTimeline.steps.length;
}

/**
 * Mounts on the second preset and verifies it. Its faulty counterexample has several cycles
 * (the first preset's has only one), so scrubbing and playback have room to move. Returns N.
 */
function mountVerifiedMultiCycle(): number {
  mount();
  selectPreset(SECOND.meta.id);
  click('verify-button');
  const n = sessionAfter(selectPresetCommand(SECOND.meta.id), VERIFY).activeTimeline.steps.length;
  expect(n).toBeGreaterThanOrEqual(3);
  expect(readout()).toBe(`T = 0 / ${n}`);
  return n;
}

/** Removes the elapsed-time token, the only non-deterministic part of a BFS summary. */
function withoutElapsed(text: string): string {
  return text.replace(/\d+(\.\d+)? ms/, '<elapsed>');
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('mountInstrument: default startup state (auto-verify on load)', () => {
  const THERMAL = PRESET_REGISTRY.find((p) => p.meta.id === 'thermal-interlock-race');
  if (THERMAL === undefined) throw new Error('registry needs thermal-interlock-race');
  const verified = sessionAfter(selectPresetCommand(THERMAL.meta.id), VERIFY);
  const n = verified.activeTimeline.steps.length;

  it('defaults to thermal-interlock-race, FAULTY, with no click', () => {
    expect(DEFAULT_PRESET_ID).toBe('thermal-interlock-race');
    mount();
    expect(byTestId<HTMLSelectElement>('preset-select').value).toBe('thermal-interlock-race');
    expect(byTestId('fix-toggle').textContent).toBe(FIX_LABEL_FAULTY);
    expect(byTestId('fix-toggle').getAttribute('data-variant')).toBe('FAULTY');
    expect(byTestId('hazard-text').textContent).toBe(bezelText(THERMAL, 'FAULTY'));
  });

  it('has a 5-cycle counterexample loaded with the violating cycle (5) selected', () => {
    expect(n).toBe(5);
    mount();
    expect(readout()).toBe('T = 5 / 5');
    expect(byTestId<HTMLInputElement>('cycle-slider').value).toBe('5');
    expect(byTestId<HTMLInputElement>('cycle-slider').max).toBe('5');
  });

  it('shows the VIOLATION verdict and the blamed rung in the diagnostic strip', () => {
    mount();
    expect(bfsText()).toContain('VIOLATION');
    expect(bfsText()).not.toContain(BFS_IDLE_TEXT);
    expect(byId('blame-readout').dataset['active']).toBe('true');
    expect(byId('blame-readout').textContent).toContain('heater_unlatch');
  });

  it('shows the DANGER banner in the plant panel', () => {
    mount();
    const banner = byId('plant-panel').querySelector<HTMLElement>('.rs-plant__banner');
    expect(banner?.dataset['hazard']).toBe('danger');
    expect(banner?.querySelector('.rs-plant__banner-heading')?.textContent).toBe('DANGER');
  });

  it('draws the blamed ladder elements in the fault color on the first render', () => {
    mount();
    const ladder = recorders.get('ladder-canvas');
    expect(ladder?.calls.length).toBeGreaterThan(0);
    expect(ladder?.styles).toContain(PALETTE.fault);
  });

  it('draws the CRT waveforms on the first frame', () => {
    mount();
    flushFrames(0);
    expect(recorders.get('crt-canvas')?.calls).toContain('stroke');
  });

  it('enables both export buttons and shows the FAULTY digest badge', () => {
    mount();
    expect(byTestId<HTMLButtonElement>('export-json').disabled).toBe(false);
    expect(byTestId<HTMLButtonElement>('export-markdown').disabled).toBe(false);
    const badge = byTestId('digest-badge');
    expect(badge.getAttribute('data-variant')).toBe('FAULTY');
    expect(badge.textContent).toContain('FAULTY');
  });

  it('stays muted: no AudioContext, no cue, no pending animation or timers', () => {
    mount();
    flushFrames(0);
    expect(audioContextsCreated).toHaveLength(0);
    expect(oscillatorsCreated).toBe(0);
    expect(byTestId('mute-toggle').textContent).toBe(muteLabel(true));
    expect(byTestId('mute-toggle').getAttribute('aria-pressed')).toBe('false');
    expect(byTestId('play-toggle').textContent).toBe('Play');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('unmuting is silent and later steps from the violating cycle play cues', () => {
    mount();
    clickInProgress = true;
    click('mute-toggle');
    clickInProgress = false;
    expect(audioContextsCreated).toEqual([true]);
    expect(oscillatorsCreated).toBe(0); // unmuting itself is silent
    click('step-back');
    expect(readout()).toBe('T = 4 / 5');
    expect(oscillatorsCreated).toBeGreaterThan(0);
  });
});

describe('mountInstrument: shell and initial state', () => {
  it('mounts the five regions inside the root, in order', () => {
    const root = mount();
    expect(Array.from(root.children).map((c) => c.id)).toEqual([
      'rs-bezel',
      'plant-panel',
      'ladder-panel',
      'crt-panel',
      'diagnostic-strip',
    ]);
    // Each region has content, not just an empty shell.
    for (const child of Array.from(root.children)) expect(child.childElementCount).toBeGreaterThan(0);
  });

  it('selecting the first preset auto-verifies it and lands on the violating cycle', () => {
    mountFirst();
    const n = verifiedLength();
    expect(n).toBeGreaterThan(0);
    expect(byTestId<HTMLSelectElement>('preset-select').value).toBe(FIRST.meta.id);
    expect(byTestId('fix-toggle').textContent).toBe(FIX_LABEL_FAULTY);
    expect(byTestId('fix-toggle').getAttribute('data-variant')).toBe('FAULTY');
    expect(byTestId('digest-badge').getAttribute('data-variant')).toBe('FAULTY');
    expect(byTestId('hazard-text').textContent).toBe(bezelText(FIRST, 'FAULTY'));

    expect(byTestId('mute-toggle').textContent).toBe(muteLabel(true));
    expect(byTestId('mute-toggle').getAttribute('aria-pressed')).toBe('false');
    expect(audioContextsCreated).toHaveLength(0);

    // No empty grid after a switch: Verify has run and the scrubber sits on the last cycle.
    expect(readout()).toBe(`T = ${n} / ${n}`);
    expect(byTestId<HTMLButtonElement>('export-json').disabled).toBe(false);
    expect(byTestId<HTMLButtonElement>('export-markdown').disabled).toBe(false);
    expect(bfsText()).not.toContain(BFS_IDLE_TEXT);
    expect(bfsText()).toContain('VIOLATION');
    expect(byId('proof-delta-banner').hidden).toBe(true);
    expect(byTestId<HTMLButtonElement>('fuzz-button').disabled).toBe(false);
  });

  it('draws both canvases through their 2D contexts at startup', () => {
    mount();
    flushFrames(0);
    expect(recorders.get('ladder-canvas')?.calls.length).toBeGreaterThan(0);
    expect(recorders.get('crt-canvas')?.calls).toContain('fillRect');
    expect(recorders.get('crt-canvas')?.calls).toContain('stroke');
  });
});

describe('mountInstrument: verify, fix, and preset switching', () => {
  it('Verify fills the diagnostic strip and replaces the timeline', () => {
    mountFirst();
    click('verify-button');

    const expected = sessionAfter(VERIFY);
    const stored = [...expected.results.values()][0];
    if (stored === undefined) throw new Error('verify stored no result');
    expect(withoutElapsed(bfsText())).toContain(withoutElapsed(diagnosticSummary(stored.receipt).text));
    expect(bfsText()).toContain('VIOLATION');

    const n = expected.activeTimeline.steps.length;
    expect(n).toBeGreaterThan(0);
    expect(readout()).toBe(`T = 0 / ${n}`);
    expect(byTestId<HTMLInputElement>('cycle-slider').max).toBe(String(n));
    expect(byTestId<HTMLButtonElement>('step-forward').disabled).toBe(false);
    expect(byTestId<HTMLButtonElement>('export-json').disabled).toBe(false);
    expect(byId('blame-readout').querySelector('.rs-diag__blame-summary')).not.toBeNull();
  });

  it('Apply Interlock Fix shows the Proof Delta banner and Restore Faulty hides it', () => {
    mountFirst();
    click('verify-button');
    const n = verifiedLength();

    click('fix-toggle');
    const banner = byId('proof-delta-banner');
    expect(banner.hidden).toBe(false);
    expect(banner.querySelector('.rs-diag__delta-heading')?.textContent).toBe('FIX HOLDS');
    expect(byTestId('fix-toggle').textContent).toBe(FIX_LABEL_FIXED);
    expect(byTestId('digest-badge').getAttribute('data-variant')).toBe('FIXED');
    expect(byTestId('hazard-text').textContent).toBe(bezelText(FIRST, 'FIXED'));
    // The faulty stimulus is replayed against the fixed circuit: same length, back at T = 0.
    expect(readout()).toBe(`T = 0 / ${n}`);

    click('fix-toggle');
    expect(byId('proof-delta-banner').hidden).toBe(true);
    expect(byTestId('fix-toggle').textContent).toBe(FIX_LABEL_FAULTY);
  });

  it('selecting another preset auto-verifies it instead of showing an empty grid', () => {
    mountFirst();
    click('verify-button');
    pressKey('ArrowRight');

    const THIRD = PRESET_REGISTRY[2];
    if (THIRD === undefined) throw new Error('registry needs three presets');
    const n = sessionAfter(selectPresetCommand(THIRD.meta.id), VERIFY).activeTimeline.steps.length;
    expect(n).toBeGreaterThan(0);
    selectPreset(THIRD.meta.id);
    expect(byTestId<HTMLSelectElement>('preset-select').value).toBe(THIRD.meta.id);
    expect(byTestId('hazard-text').textContent).toBe(bezelText(THIRD, 'FAULTY'));
    expect(readout()).toBe(`T = ${n} / ${n}`);
    expect(bfsText()).not.toContain(BFS_IDLE_TEXT);
    expect(bfsText()).toContain('VIOLATION');
    expect(byTestId<HTMLButtonElement>('export-json').disabled).toBe(false);
    // The Plant Status Hazard_Banner shows DANGER on the violating cycle.
    expect(document.querySelector('.rs-plant__banner')?.getAttribute('data-hazard')).toBe('danger');
  });
});

describe('mountInstrument: Cycle_Scrubber', () => {
  it('Step Forward and Step Back move the Selected_Cycle and stay within 0..N', () => {
    mountFirst();
    click('verify-button');
    const n = verifiedLength();

    click('step-back');
    expect(readout()).toBe(`T = 0 / ${n}`);
    click('step-forward');
    expect(readout()).toBe(`T = 1 / ${n}`);
    click('step-back');
    expect(readout()).toBe(`T = 0 / ${n}`);
    for (let i = 0; i < n + 3; i += 1) click('step-forward');
    expect(readout()).toBe(`T = ${n} / ${n}`);
  });

  it('the slider scrubs to the chosen cycle', () => {
    const n = mountVerifiedMultiCycle();

    const slider = byTestId<HTMLInputElement>('cycle-slider');
    slider.value = '2';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    expect(readout()).toBe(`T = 2 / ${n}`);
  });

  it('clicking the CRT canvas scrubs to the clicked column via scrubColumnFromX', () => {
    const n = mountVerifiedMultiCycle();

    const plot = computePlotRect(CANVAS_CSS_WIDTH, CANVAS_CSS_HEIGHT);
    const columnWidth = columnWidthFor(n + 1, plot.width);
    const crt = byId('crt-canvas');
    const clickColumn = (column: number): void => {
      crt.dispatchEvent(
        new MouseEvent('click', { clientX: plot.left + columnWidth * (column + 0.5), bubbles: true }),
      );
    };

    clickColumn(2);
    expect(readout()).toBe(`T = 2 / ${n}`);
    expect(scrubColumnFromX(plot.left + columnWidth * 2.5, plot.left, columnWidth, n)).toBe(2);
    clickColumn(0);
    expect(readout()).toBe(`T = 0 / ${n}`);

    // A click in the label gutter left of the plot does nothing.
    clickColumn(2);
    crt.dispatchEvent(new MouseEvent('click', { clientX: 5, bubbles: true }));
    expect(readout()).toBe(`T = 2 / ${n}`);
  });

  it('Play advances on animation frames, Pause stops it, and playback stops at the end', () => {
    const n = mountVerifiedMultiCycle();

    click('play-toggle');
    expect(byTestId('play-toggle').textContent).toBe('Pause');
    flushFrames(1000); // first frame only establishes the time base
    flushFrames(1300);
    expect(readout()).not.toBe(`T = 0 / ${n}`);

    click('play-toggle');
    expect(byTestId('play-toggle').textContent).toBe('Play');
    const paused = readout();
    flushFrames(2000);
    flushFrames(2300);
    expect(readout()).toBe(paused);

    click('play-toggle');
    let now = 3000;
    for (let i = 0; i < n * 3 + 3; i += 1) {
      now += 300;
      flushFrames(now);
    }
    expect(readout()).toBe(`T = ${n} / ${n}`);
    expect(byTestId('play-toggle').textContent).toBe('Play');
  });

  it('redraws the ladder when the Selected_Cycle changes', () => {
    mountFirst();
    click('verify-button');
    flushFrames(0);
    const ladder = recorders.get('ladder-canvas');
    if (ladder === undefined) throw new Error('no ladder recorder');
    const before = ladder.calls.length;
    click('step-forward');
    expect(ladder.calls.length).toBeGreaterThan(before);
  });
});

describe('mountInstrument: keyboard', () => {
  it('Right and Left Arrow step the timeline and suppress the default', () => {
    mountFirst();
    click('verify-button');
    const n = verifiedLength();

    const right = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true });
    document.body.dispatchEvent(right);
    expect(right.defaultPrevented).toBe(true);
    expect(readout()).toBe(`T = 1 / ${n}`);

    pressKey('ArrowLeft');
    expect(readout()).toBe(`T = 0 / ${n}`);
  });

  it('leaves arrow keys to a focused select', () => {
    mountFirst();
    click('verify-button');
    const n = verifiedLength();
    const event = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true });
    byTestId('preset-select').dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(readout()).toBe(`T = 0 / ${n}`);
  });
});

describe('mountInstrument: adversarial fuzz', () => {
  function startFuzz(): FakeWorker {
    click('fuzz-button');
    return liveWorker();
  }

  it('posts a seeded request to the worker and shows RUNNING telemetry', () => {
    mountFirst();
    const worker = startFuzz();
    expect(worker.posted).toHaveLength(1);
    const request = worker.posted[0];
    if (request === undefined) throw new Error('no request posted');
    expect(request.type).toBe('request');
    expect(request.requestId).toBe('fuzz-1');
    expect(request.config.seed).toBe(42);
    expect(request.program).toBe(FIRST.faulty);

    expect(fuzzPanel().dataset['status']).toBe('RUNNING');
    expect(fuzzPanel().textContent).toContain('FUZZING');
    expect(byTestId<HTMLButtonElement>('fuzz-button').disabled).toBe(true);
    expect(vi.getTimerCount()).toBe(1); // elapsed-time refresh
    vi.advanceTimersByTime(300);
    expect(fuzzPanel().dataset['status']).toBe('RUNNING');
  });

  it('keeps the scrubber and CRT frame loop alive while RUNNING', () => {
    const n = mountVerifiedMultiCycle();
    startFuzz();

    pressKey('ArrowRight');
    expect(readout()).toBe(`T = 1 / ${n}`);
    click('step-forward');
    expect(readout()).toBe(`T = 2 / ${n}`);

    const crtCalls = recorders.get('crt-canvas')?.calls ?? [];
    flushFrames(100);
    const afterFirst = crtCalls.length;
    expect(frameQueue.length).toBeGreaterThan(0); // CRT keeps scheduling frames
    flushFrames(200);
    expect(crtCalls.length).toBeGreaterThan(afterFirst);
  });

  it('applies a worker result: telemetry, timeline replacement, and stops the frame loop', () => {
    mountFirst();
    const worker = startFuzz();
    const request = worker.posted[0];
    if (request === undefined) throw new Error('no request posted');
    const result = fuzzProgram(request.program, request.invariant, request.config);
    expect(result.ok && result.outcome === 'VIOLATION').toBe(true);
    if (!result.ok || result.trace === undefined) throw new Error('expected a fuzz violation');

    worker.emit({ type: 'started', requestId: request.requestId });
    worker.emit({ type: 'result', requestId: request.requestId, result });

    expect(fuzzPanel().dataset['status']).toBe('VIOLATION_FOUND');
    expect(fuzzPanel().textContent).toContain('seed 42');
    expect(byTestId<HTMLButtonElement>('fuzz-button').disabled).toBe(false);
    expect(readout()).toBe(`T = 0 / ${result.trace.length}`);
    expect(vi.getTimerCount()).toBe(0);

    flushFrames(100); // drain what is pending; nothing animates once the run is over
    flushFrames(200);
    expect(frameQueue).toHaveLength(0);
  });

  it('surfaces a worker failure as an ERROR readout', () => {
    mountFirst();
    const worker = startFuzz();
    worker.emit({ type: 'failure', requestId: 'fuzz-1', message: 'worker blew up' });
    expect(fuzzPanel().dataset['status']).toBe('ERROR');
    expect(fuzzPanel().textContent).toContain('worker blew up');
    expect(byTestId<HTMLButtonElement>('fuzz-button').disabled).toBe(false);
  });

  it('discards a response for a stale request id', () => {
    mountFirst();
    const worker = startFuzz();
    worker.emit({ type: 'failure', requestId: 'fuzz-999', message: 'stale' });
    expect(fuzzPanel().dataset['status']).toBe('RUNNING');
    expect(fuzzPanel().textContent).not.toContain('stale');
  });

  it('cancels the worker and resets telemetry when the preset changes mid-run', () => {
    mountFirst();
    const worker = startFuzz();
    selectPreset(SECOND.meta.id);
    expect(worker.terminated).toBe(true);
    expect(fuzzPanel().dataset['status']).toBe('IDLE');
    expect(byTestId<HTMLButtonElement>('fuzz-button').disabled).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    // The next run gets a fresh worker.
    const next = startFuzz();
    expect(next).not.toBe(worker);
    expect(next.posted[0]?.program).toBe(SECOND.faulty);
  });

  it('cancels the worker when the fix is toggled mid-run', () => {
    mountFirst();
    const worker = startFuzz();
    click('fix-toggle');
    expect(worker.terminated).toBe(true);
    expect(fuzzPanel().dataset['status']).toBe('IDLE');
  });

  it('disables fuzzing and says why when module Workers are unsupported', () => {
    vi.stubGlobal('Worker', undefined);
    mountFirst();
    expect(byTestId<HTMLButtonElement>('fuzz-button').disabled).toBe(true);
    expect(byTestId('fuzz-button').title).toBe(FUZZ_UNAVAILABLE_TEXT);
    expect(fuzzPanel().textContent).toContain(FUZZ_UNAVAILABLE_TEXT);
    expect(fuzzPanel().dataset['status']).toBe('UNAVAILABLE');
    // The rest of the instrument still works.
    click('verify-button');
    expect(bfsText()).toContain('VIOLATION');
  });
});

describe('mountInstrument: audio', () => {
  it('creates the AudioContext inside the Mute_Toggle click and mutes again on a second click', () => {
    mountFirst();
    expect(audioContextsCreated).toHaveLength(0);

    clickInProgress = true;
    click('mute-toggle');
    clickInProgress = false;
    expect(audioContextsCreated).toEqual([true]);
    expect(byTestId('mute-toggle').textContent).toBe(muteLabel(false));
    expect(byTestId('mute-toggle').getAttribute('aria-pressed')).toBe('true');

    // Unmuted: stepping the timeline plays a cue.
    click('verify-button');
    const before = oscillatorsCreated;
    click('step-forward');
    expect(oscillatorsCreated).toBeGreaterThan(before);

    click('mute-toggle');
    expect(byTestId('mute-toggle').textContent).toBe(muteLabel(true));
    const muted = oscillatorsCreated;
    click('step-forward');
    expect(oscillatorsCreated).toBe(muted);
    expect(audioContextsCreated).toHaveLength(1);
  });

  it('plays no cue while muted', () => {
    mountFirst();
    click('verify-button');
    click('step-forward');
    expect(oscillatorsCreated).toBe(0);
  });

  it('disables the Mute_Toggle when no AudioContext exists', () => {
    vi.stubGlobal('AudioContext', undefined);
    mountFirst();
    const toggle = byTestId<HTMLButtonElement>('mute-toggle');
    expect(toggle.disabled).toBe(true);
    expect(toggle.title).toBe(AUDIO_UNAVAILABLE_TITLE);
  });
});

describe('mountInstrument: canvas fallbacks and panel isolation', () => {
  it('shows the ladder fallback when the ladder canvas has no 2D context', () => {
    contextBehavior = (id) => (id === 'ladder-canvas' ? 'null' : 'record');
    mountFirst();
    const panel = byId('ladder-panel');
    const fallback = panel.querySelector<HTMLElement>('.rs-ladder__fallback');
    expect(fallback?.hidden).toBe(false);
    expect(fallback?.textContent).toBe(LADDER_FALLBACK_MESSAGE);

    // Other regions keep working.
    click('verify-button');
    click('step-forward');
    expect(readout()).toMatch(/^T = 1 \/ \d+$/);
    expect(bfsText()).toContain('VIOLATION');
    flushFrames(0);
    expect(recorders.get('crt-canvas')?.calls).toContain('stroke');
  });

  it('shows the CRT fallback when the CRT canvas has no 2D context', () => {
    contextBehavior = (id) => (id === 'crt-canvas' ? 'null' : 'record');
    mountFirst();
    expect(byId('crt-panel').textContent).toContain(CRT_FALLBACK_MESSAGE);
    expect(recorders.has('crt-canvas')).toBe(false);

    // The scrubber is still wired and the other regions still update.
    click('verify-button');
    click('step-forward');
    expect(readout()).toMatch(/^T = 1 \/ \d+$/);
    expect(bfsText()).toContain('VIOLATION');
    expect(recorders.get('ladder-canvas')?.calls.length).toBeGreaterThan(0);
  });

  it('shows both fallbacks when no canvas has a 2D context and the instrument still operates', () => {
    contextBehavior = () => 'null';
    mountFirst();
    expect(byId('ladder-panel').textContent).toContain(LADDER_FALLBACK_MESSAGE);
    expect(byId('crt-panel').textContent).toContain(CRT_FALLBACK_MESSAGE);
    click('verify-button');
    expect(bfsText()).toContain('VIOLATION');
    click('fix-toggle');
    expect(byId('proof-delta-banner').hidden).toBe(false);
    expect(byId('plant-panel').textContent).toContain('PLANT STATUS');
  });

  it('contains a CRT panel build failure to that panel', () => {
    contextBehavior = (id) => (id === 'crt-canvas' ? 'throw' : 'record');
    mountFirst();
    expect(byId('crt-panel').textContent).toContain('Panel unavailable: getContext exploded for crt-canvas');
    expect(document.querySelector('[data-testid="cycle-readout"]')).toBeNull();

    click('verify-button');
    expect(bfsText()).toContain('VIOLATION');
    pressKey('ArrowRight'); // no timeline listeners crash with the scrubber gone
    expect(byId('plant-panel').querySelector('.rs-plant__list')?.childElementCount).toBeGreaterThan(0);
  });

  it('contains a ladder render failure to the ladder panel and logs it', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    contextBehavior = (id) => (id === 'ladder-canvas' ? 'throw' : 'record');
    mountFirst();
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('ladder panel failed'));

    click('verify-button');
    click('step-forward');
    expect(readout()).toMatch(/^T = 1 \/ \d+$/);
    expect(bfsText()).toContain('VIOLATION');
    expect(byId('plant-panel').querySelector('.rs-plant__list')?.childElementCount).toBeGreaterThan(0);
  });
});

describe('mountInstrument: determinism of the unfixed circuit', () => {
  it('toggling to FIXED and back leaves the verified faulty timeline length intact', () => {
    mountFirst();
    click('verify-button');
    const n = verifiedLength();
    click('fix-toggle');
    click('fix-toggle');
    expect(readout()).toBe(`T = 0 / ${n}`);
    expect(sessionAfter(VERIFY, TOGGLE_FIX, TOGGLE_FIX).activeTimeline.steps.length).toBe(n);
  });
});
