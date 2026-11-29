/**
 * Unit tests for `src/crt/renderer.ts` (CRT_Renderer): backing-store sizing, redraw on resize,
 * requestAnimationFrame scheduling, and the drawn primitives (graticule, polylines, scanlines,
 * Playhead, sweep head, Fault_Cursor).
 *
 * The renderer is driven entirely through its injected seams: a fake canvas with a recording 2D
 * context, a manual frame scheduler, a mutable devicePixelRatio, and a manual resize notifier.
 * No DOM, wall clock, or randomness is involved, so every run is deterministic.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  CrtRenderer,
  GRATICULE_COLUMNS,
  GRATICULE_ROWS,
  SCANLINE_ALPHA,
  SCANLINE_SPACING,
  computePlotRect,
} from '../../src/crt/renderer';
import type { CrtCanvasLike, CrtContext2D, CrtView } from '../../src/crt/renderer';
import { columnWidthFor, computeWaveformLayout } from '../../src/crt/waveformLayout';
import { replayTrace } from '../../src/verifier/index';
import type { Invariant } from '../../src/verifier/index';
import type { Bit, Program } from '../../src/plc/index';
import { PALETTE } from '../../src/ui/palette';
import type { ActiveTimeline } from '../../src/ui/session';

const SEED = 2802;

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

interface Style {
  readonly fillStyle: string;
  readonly strokeStyle: string;
  readonly lineWidth: number;
  readonly globalAlpha: number;
  readonly shadowBlur: number;
  readonly shadowColor: string;
}

type Matrix = readonly [number, number, number, number, number, number];

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

interface Call {
  readonly name: string;
  readonly args: readonly number[];
  readonly style: Style;
  readonly transform: Matrix;
}

interface Point {
  readonly x: number;
  readonly y: number;
}

interface Stroke {
  readonly style: Style;
  readonly points: readonly Point[];
  readonly transform: Matrix;
}

/** Recording 2D context. Emulates `save`/`restore` of style state and `reset` on canvas resize. */
class FakeContext implements CrtContext2D {
  fillStyle: string | CanvasGradient | CanvasPattern = '#000000';
  strokeStyle: string | CanvasGradient | CanvasPattern = '#000000';
  lineWidth = 1;
  lineJoin: CanvasLineJoin = 'miter';
  globalAlpha = 1;
  shadowColor = 'rgba(0, 0, 0, 0)';
  shadowBlur = 0;
  font = '10px sans-serif';
  textAlign: CanvasTextAlign = 'start';
  textBaseline: CanvasTextBaseline = 'alphabetic';

  readonly calls: Call[] = [];
  readonly strokes: Stroke[] = [];
  private transform: Matrix = IDENTITY;
  private path: Point[] = [];
  private readonly stack: Style[] = [];

  private style(): Style {
    return {
      fillStyle: String(this.fillStyle),
      strokeStyle: String(this.strokeStyle),
      lineWidth: this.lineWidth,
      globalAlpha: this.globalAlpha,
      shadowBlur: this.shadowBlur,
      shadowColor: this.shadowColor,
    };
  }

  private record(name: string, args: readonly number[]): void {
    this.calls.push({ name, args, style: this.style(), transform: this.transform });
  }

  /** Real canvases reset all context state when `width` or `height` is assigned. */
  reset(): void {
    this.transform = IDENTITY;
    this.fillStyle = '#000000';
    this.strokeStyle = '#000000';
    this.lineWidth = 1;
    this.globalAlpha = 1;
    this.shadowBlur = 0;
    this.shadowColor = 'rgba(0, 0, 0, 0)';
    this.stack.length = 0;
  }

  clearLog(): void {
    this.calls.length = 0;
    this.strokes.length = 0;
  }

  save(): void {
    this.stack.push(this.style());
  }

  restore(): void {
    const s = this.stack.pop();
    if (s === undefined) return;
    this.fillStyle = s.fillStyle;
    this.strokeStyle = s.strokeStyle;
    this.lineWidth = s.lineWidth;
    this.globalAlpha = s.globalAlpha;
    this.shadowBlur = s.shadowBlur;
    this.shadowColor = s.shadowColor;
  }

  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  setTransform(transform?: DOMMatrix2DInit): void;
  setTransform(a?: number | DOMMatrix2DInit, b = 0, c = 0, d = 1, e = 0, f = 0): void {
    if (typeof a !== 'number') throw new Error('FakeContext only supports the six-number form');
    this.transform = [a, b, c, d, e, f];
    this.record('setTransform', [a, b, c, d, e, f]);
  }

  fillRect(x: number, y: number, w: number, h: number): void {
    this.record('fillRect', [x, y, w, h]);
  }

  beginPath(): void {
    this.path = [];
  }

  moveTo(x: number, y: number): void {
    this.path.push({ x, y });
  }

  lineTo(x: number, y: number): void {
    this.path.push({ x, y });
  }

  stroke(): void {
    this.strokes.push({ style: this.style(), points: [...this.path], transform: this.transform });
  }

  fillText(_text: string, x: number, y: number): void {
    this.record('fillText', [x, y]);
  }

  fillRects(): Call[] {
    return this.calls.filter((c) => c.name === 'fillRect');
  }

  /** Number of frames drawn since the last `clearLog`: one `setTransform` per frame. */
  frames(): number {
    return this.calls.filter((c) => c.name === 'setTransform').length;
  }
}

class FakeCanvas implements CrtCanvasLike {
  clientWidth: number;
  clientHeight: number;
  contextAvailable = true;
  widthWrites = 0;
  heightWrites = 0;
  readonly ctx = new FakeContext();
  private w = 300;
  private h = 150;

  constructor(cssWidth: number, cssHeight: number) {
    this.clientWidth = cssWidth;
    this.clientHeight = cssHeight;
  }

  get width(): number {
    return this.w;
  }

  set width(value: number) {
    this.w = value;
    this.widthWrites += 1;
    this.ctx.reset();
  }

  get height(): number {
    return this.h;
  }

  set height(value: number) {
    this.h = value;
    this.heightWrites += 1;
    this.ctx.reset();
  }

  getContext(_contextId: '2d'): CrtContext2D | null {
    return this.contextAvailable ? this.ctx : null;
  }
}

class FakeScheduler {
  requested = 0;
  readonly cancelled: number[] = [];
  private nextHandle = 1;
  private readonly pending = new Map<number, (timestampMs: number) => void>();

  readonly requestFrame = (callback: (timestampMs: number) => void): number => {
    const handle = this.nextHandle;
    this.nextHandle += 1;
    this.pending.set(handle, callback);
    this.requested += 1;
    return handle;
  };

  readonly cancelFrame = (handle: number): void => {
    this.cancelled.push(handle);
    this.pending.delete(handle);
  };

  get pendingCount(): number {
    return this.pending.size;
  }

  /** Runs every currently queued frame callback (frames they schedule wait for the next flush). */
  flush(timestampMs = 0): void {
    const queued = [...this.pending.values()];
    this.pending.clear();
    for (const callback of queued) callback(timestampMs);
  }
}

interface Rig {
  readonly canvas: FakeCanvas;
  readonly ctx: FakeContext;
  readonly scheduler: FakeScheduler;
  readonly renderer: CrtRenderer;
  dpr: number;
  observeCalls: number;
  unsubscribed: number;
  /** Simulates a ResizeObserver / window resize notification. */
  fireResize(): void;
}

function makeRig(cssWidth: number, cssHeight: number, dpr = 1): Rig {
  const canvas = new FakeCanvas(cssWidth, cssHeight);
  const scheduler = new FakeScheduler();
  const listeners = new Set<() => void>();
  const rig: Rig = {
    canvas,
    ctx: canvas.ctx,
    scheduler,
    dpr,
    observeCalls: 0,
    unsubscribed: 0,
    fireResize: () => {
      for (const listener of [...listeners]) listener();
    },
    renderer: new CrtRenderer(canvas, {
      requestFrame: scheduler.requestFrame,
      cancelFrame: scheduler.cancelFrame,
      getDevicePixelRatio: () => rig.dpr,
      observeResize: (_canvas, onChange) => {
        rig.observeCalls += 1;
        listeners.add(onChange);
        return () => {
          rig.unsubscribed += 1;
          listeners.delete(onChange);
        };
      },
    }),
  };
  return rig;
}

// ---------------------------------------------------------------------------
// Scene fixtures
// ---------------------------------------------------------------------------

/** One input A drives one bit Y through a single XIC/OTE rung: two Channels. */
const PROGRAM: Program = {
  inputs: ['A'],
  bits: ['Y'],
  timers: [],
  rungs: [
    {
      id: 'R1',
      network: {
        path: {
          elements: [{ type: 'contact', contact: { kind: 'XIC', ref: { sort: 'tag', name: 'A' } } }],
        },
      },
      outputs: [{ op: 'OTE', target: 'Y' }],
    },
  ],
};

/** Violated whenever Y is 1. */
const NOT_Y: Invariant = {
  node: 'not',
  operand: { node: 'ref', ref: { sort: 'tag', name: 'Y' } },
};

function timelineOf(a: readonly Bit[]): ActiveTimeline {
  return {
    source: 'BFS',
    variant: 'FAULTY',
    steps: replayTrace(
      PROGRAM,
      a.map((bit) => ({ A: bit })),
    ),
  };
}

function viewOf(overrides: Partial<CrtView> = {}): CrtView {
  return {
    program: PROGRAM,
    timeline: timelineOf([0, 0, 1, 0]),
    mapping: [],
    selectedCycle: 0,
    playing: false,
    fuzzRunning: false,
    ...overrides,
  };
}

/** Draws exactly one frame of `view` on a fresh rig and returns the rig with its recorded log. */
function drawOnce(view: CrtView, cssWidth = 640, cssHeight = 360, dpr = 1, timestampMs = 0): Rig {
  const rig = makeRig(cssWidth, cssHeight, dpr);
  rig.renderer.update(view);
  rig.scheduler.flush(timestampMs);
  return rig;
}

function polylineStrokes(ctx: FakeContext): Stroke[] {
  return ctx.strokes.filter(
    (s) =>
      s.style.strokeStyle === PALETTE.phosphor &&
      s.style.lineWidth === 1.5 &&
      s.style.shadowColor === PALETTE.phosphor &&
      s.style.shadowBlur > 0,
  );
}

function verticalLineX(stroke: Stroke): number {
  const [a, b] = stroke.points;
  if (a === undefined || b === undefined) throw new Error('expected a two-point line');
  expect(a.x).toBe(b.x);
  return a.x;
}

// ---------------------------------------------------------------------------
// Sizing (Req 9.1)
// ---------------------------------------------------------------------------

describe('CrtRenderer backing-store sizing', () => {
  it('sizes the backing store to round(css * dpr) and scales the context to CSS pixel units', () => {
    const rig = drawOnce(viewOf(), 640, 360, 2);
    expect(rig.canvas.width).toBe(1280);
    expect(rig.canvas.height).toBe(720);
    const setTransforms = rig.ctx.calls.filter((c) => c.name === 'setTransform');
    expect(setTransforms).toHaveLength(1);
    expect(setTransforms[0]?.args).toEqual([2, 0, 0, 2, 0, 0]);
    // Background fill covers the whole CSS-sized canvas in CSS pixel units.
    const background = rig.ctx.fillRects()[0];
    expect(background?.style.fillStyle).toBe(PALETTE.crtGlass);
    expect(background?.args).toEqual([0, 0, 640, 360]);
  });

  it('rounds fractional products to whole pixels', () => {
    const rig = drawOnce(viewOf(), 333.3, 100.5, 1.5);
    expect(rig.canvas.width).toBe(500); // 499.95
    expect(rig.canvas.height).toBe(151); // 150.75
  });

  it('property: backing store equals Math.round(css * dpr) on both axes', () => {
    // **Validates: Requirements 9.1**
    fc.assert(
      fc.property(
        fc.double({ min: 1, max: 2000, noNaN: true }),
        fc.double({ min: 1, max: 600, noNaN: true }),
        fc.double({ min: 0.5, max: 4, noNaN: true }),
        (cssW, cssH, dpr) => {
          const rig = makeRig(cssW, cssH, dpr);
          rig.renderer.draw();
          expect(rig.canvas.width).toBe(Math.round(cssW * dpr));
          expect(rig.canvas.height).toBe(Math.round(cssH * dpr));
        },
      ),
      { seed: SEED, numRuns: 50 },
    );
  });

  it('falls back to a ratio of 1 for a non-positive or non-finite devicePixelRatio', () => {
    for (const bad of [0, -2, Number.NaN, Number.POSITIVE_INFINITY]) {
      const rig = makeRig(200, 100, bad);
      rig.renderer.draw();
      expect(rig.canvas.width).toBe(200);
      expect(rig.canvas.height).toBe(100);
    }
  });

  it('skips drawing and leaves the backing store alone when the canvas has no CSS area', () => {
    const rig = makeRig(0, 100, 2);
    rig.renderer.draw();
    expect(rig.canvas.widthWrites).toBe(0);
    expect(rig.canvas.heightWrites).toBe(0);
    expect(rig.ctx.calls).toHaveLength(0);
  });

  it('sets the context transform on every frame, including after a resize resets the context', () => {
    const rig = makeRig(400, 300, 2);
    rig.renderer.update(viewOf());
    rig.scheduler.flush();
    rig.canvas.clientWidth = 500;
    rig.renderer.requestRedraw();
    rig.scheduler.flush();
    expect(rig.ctx.frames()).toBe(2);
    const drawn = rig.ctx.calls.filter((c) => c.name === 'fillRect');
    expect(drawn.length).toBeGreaterThan(0);
    for (const call of drawn) expect(call.transform).toEqual([2, 0, 0, 2, 0, 0]);
    for (const stroke of rig.ctx.strokes) expect(stroke.transform).toEqual([2, 0, 0, 2, 0, 0]);
  });
});

// ---------------------------------------------------------------------------
// Redraw on resize (Req 9.2)
// ---------------------------------------------------------------------------

describe('CrtRenderer redraw on resize', () => {
  it('resizes the backing store and redraws when the CSS size changes', () => {
    const rig = makeRig(400, 300, 1);
    rig.renderer.start();
    rig.scheduler.flush();
    expect([rig.canvas.width, rig.canvas.height]).toEqual([400, 300]);
    rig.ctx.clearLog();

    rig.canvas.clientWidth = 500;
    rig.canvas.clientHeight = 250;
    rig.fireResize();
    expect(rig.scheduler.pendingCount).toBe(1);
    rig.scheduler.flush();

    expect([rig.canvas.width, rig.canvas.height]).toEqual([500, 250]);
    expect(rig.ctx.frames()).toBe(1);
    expect(rig.ctx.fillRects()[0]?.args).toEqual([0, 0, 500, 250]);
  });

  it('resizes the backing store and redraws when devicePixelRatio changes', () => {
    const rig = makeRig(400, 300, 1);
    rig.renderer.start();
    rig.scheduler.flush();
    rig.ctx.clearLog();

    rig.dpr = 2;
    rig.fireResize();
    rig.scheduler.flush();

    expect([rig.canvas.width, rig.canvas.height]).toEqual([800, 600]);
    expect(rig.ctx.frames()).toBe(1);
    expect(rig.ctx.calls.find((c) => c.name === 'setTransform')?.args).toEqual([2, 0, 0, 2, 0, 0]);
    // Drawing stays in CSS units: the background still spans 400 x 300.
    expect(rig.ctx.fillRects()[0]?.args).toEqual([0, 0, 400, 300]);
  });

  it('does not reassign the backing store when the size is unchanged', () => {
    const rig = makeRig(400, 300, 1);
    rig.renderer.start();
    rig.scheduler.flush();
    const widthWrites = rig.canvas.widthWrites;
    const heightWrites = rig.canvas.heightWrites;

    rig.fireResize();
    rig.scheduler.flush();
    expect(rig.canvas.widthWrites).toBe(widthWrites);
    expect(rig.canvas.heightWrites).toBe(heightWrites);
  });

  it('does not redraw by itself when nothing notifies a change', () => {
    const rig = makeRig(400, 300, 1);
    rig.renderer.start();
    rig.scheduler.flush();
    rig.canvas.clientWidth = 900;
    expect(rig.scheduler.pendingCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Scheduling (Req 9.12)
// ---------------------------------------------------------------------------

describe('CrtRenderer frame scheduling', () => {
  it('start() observes resizes once and schedules the first frame', () => {
    const rig = makeRig(400, 300);
    rig.renderer.start();
    rig.renderer.start();
    expect(rig.observeCalls).toBe(1);
    expect(rig.scheduler.requested).toBe(1);
    expect(rig.scheduler.pendingCount).toBe(1);
  });

  it('coalesces repeated redraw requests into one pending frame', () => {
    const rig = makeRig(400, 300);
    rig.renderer.update(viewOf());
    rig.renderer.update(viewOf({ selectedCycle: 1 }));
    rig.renderer.requestRedraw();
    expect(rig.scheduler.requested).toBe(1);
    rig.scheduler.flush();
    expect(rig.ctx.frames()).toBe(1);
  });

  it('stops after one frame when neither playing nor fuzzing', () => {
    const rig = makeRig(400, 300);
    rig.renderer.start();
    rig.renderer.update(viewOf());
    expect(rig.renderer.isAnimating()).toBe(false);
    rig.scheduler.flush();
    expect(rig.ctx.frames()).toBe(1);
    expect(rig.scheduler.pendingCount).toBe(0);
  });

  it('stops after one frame when no view was supplied', () => {
    const rig = makeRig(400, 300);
    rig.renderer.start();
    rig.scheduler.flush();
    expect(rig.ctx.frames()).toBe(1);
    expect(rig.scheduler.pendingCount).toBe(0);
  });

  it('keeps scheduling frames while playing', () => {
    const rig = makeRig(400, 300);
    rig.renderer.update(viewOf({ playing: true }));
    expect(rig.renderer.isAnimating()).toBe(true);
    for (let i = 1; i <= 5; i += 1) {
      rig.scheduler.flush(i * 16);
      expect(rig.scheduler.pendingCount).toBe(1);
    }
    expect(rig.ctx.frames()).toBe(5);
  });

  it('keeps scheduling frames while the fuzz run is RUNNING, even when not playing', () => {
    const rig = makeRig(400, 300);
    rig.renderer.update(viewOf({ fuzzRunning: true, playing: false }));
    expect(rig.renderer.isAnimating()).toBe(true);
    for (let i = 1; i <= 5; i += 1) {
      rig.scheduler.flush(i * 16);
      expect(rig.scheduler.pendingCount).toBe(1);
    }
    expect(rig.ctx.frames()).toBe(5);
  });

  it('stops the loop after the frame following the end of playback and fuzzing', () => {
    const rig = makeRig(400, 300);
    rig.renderer.update(viewOf({ playing: true, fuzzRunning: true }));
    rig.scheduler.flush();
    expect(rig.scheduler.pendingCount).toBe(1);

    rig.renderer.update(viewOf({ playing: false, fuzzRunning: true }));
    rig.scheduler.flush();
    expect(rig.scheduler.pendingCount).toBe(1); // fuzz still running

    rig.renderer.update(viewOf({ playing: false, fuzzRunning: false }));
    rig.scheduler.flush();
    expect(rig.scheduler.pendingCount).toBe(0);
    expect(rig.renderer.isAnimating()).toBe(false);
  });

  it('dispose() cancels the pending frame, unsubscribes, and blocks further scheduling', () => {
    const rig = makeRig(400, 300);
    rig.renderer.start();
    rig.renderer.update(viewOf({ playing: true }));
    expect(rig.scheduler.pendingCount).toBe(1);

    rig.renderer.dispose();
    expect(rig.scheduler.cancelled).toHaveLength(1);
    expect(rig.scheduler.pendingCount).toBe(0);
    expect(rig.unsubscribed).toBe(1);

    const requested = rig.scheduler.requested;
    rig.fireResize();
    rig.renderer.update(viewOf());
    rig.renderer.requestRedraw();
    rig.renderer.start();
    expect(rig.scheduler.requested).toBe(requested);
    expect(rig.observeCalls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Drawn primitives (Req 9.3, 9.7, 9.8, 9.9, 9.10, 9.11)
// ---------------------------------------------------------------------------

describe('CrtRenderer drawing', () => {
  const CSS_W = 640;
  const CSS_H = 360;
  const plot = computePlotRect(CSS_W, CSS_H);

  it('fills the background with the CRT glass color', () => {
    const rig = drawOnce(viewOf());
    expect(PALETTE.crtGlass).toBe('#06110a');
    const first = rig.ctx.fillRects()[0];
    expect(first?.style.fillStyle).toBe('#06110a');
    expect(first?.style.globalAlpha).toBe(1);
  });

  it('draws the graticule in #1f8f3a with 10 columns and 8 rows of divisions', () => {
    const rig = drawOnce(viewOf());
    expect(PALETTE.dimPhosphor).toBe('#1f8f3a');
    expect(GRATICULE_COLUMNS).toBe(10);
    expect(GRATICULE_ROWS).toBe(8);

    const graticule = rig.ctx.strokes.filter((s) => s.style.strokeStyle === '#1f8f3a');
    expect(graticule).toHaveLength(1);
    const points = graticule[0]?.points ?? [];
    const segments: Array<[Point, Point]> = [];
    for (let i = 0; i + 1 < points.length; i += 2) {
      const a = points[i];
      const b = points[i + 1];
      if (a !== undefined && b !== undefined) segments.push([a, b]);
    }
    const vertical = segments.filter(([a, b]) => a.x === b.x);
    const horizontal = segments.filter(([a, b]) => a.y === b.y);
    // N divisions need N + 1 lines including both edges.
    expect(vertical).toHaveLength(GRATICULE_COLUMNS + 1);
    expect(horizontal).toHaveLength(GRATICULE_ROWS + 1);
    expect(vertical.length + horizontal.length).toBe(segments.length);
    // Lines span the plot area exactly.
    expect(Math.min(...vertical.map(([a]) => a.x))).toBeCloseTo(plot.left);
    expect(Math.max(...vertical.map(([a]) => a.x))).toBeCloseTo(plot.left + plot.width);
    expect(Math.min(...horizontal.map(([a]) => a.y))).toBeCloseTo(plot.top);
    expect(Math.max(...horizontal.map(([a]) => a.y))).toBeCloseTo(plot.top + plot.height);
  });

  it('draws one #39ff14 polyline with a phosphor glow per Channel', () => {
    const view = viewOf();
    const rig = drawOnce(view);
    const layout = computeWaveformLayout(view.program, view.timeline, view.mapping);
    const lines = polylineStrokes(rig.ctx);
    expect(PALETTE.phosphor).toBe('#39ff14');
    expect(lines).toHaveLength(layout.channels.length);
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line.style.strokeStyle).toBe('#39ff14');
      expect(line.style.shadowColor).toBe('#39ff14');
      expect(line.style.shadowBlur).toBeGreaterThan(0);
    }
    // Each polyline starts at the plot's left edge and has one vertex per layout point.
    layout.channels.forEach((channel, i) => {
      expect(lines[i]?.points).toHaveLength(channel.points.length);
      expect(lines[i]?.points[0]?.x).toBeCloseTo(plot.left);
    });
  });

  it('draws scanlines at alpha <= 0.15 across the whole canvas', () => {
    const rig = drawOnce(viewOf());
    expect(SCANLINE_ALPHA).toBeGreaterThan(0);
    expect(SCANLINE_ALPHA).toBeLessThanOrEqual(0.15);
    const scanlines = rig.ctx.fillRects().filter((c) => c.style.fillStyle === '#000000');
    expect(scanlines).toHaveLength(Math.ceil(CSS_H / SCANLINE_SPACING));
    for (const line of scanlines) {
      expect(line.style.globalAlpha).toBeGreaterThan(0);
      expect(line.style.globalAlpha).toBeLessThanOrEqual(0.15);
      expect(line.args[0]).toBe(0);
      expect(line.args[2]).toBe(CSS_W);
    }
    expect(scanlines[0]?.args[1]).toBe(0);
    expect(scanlines[1]?.args[1]).toBe(SCANLINE_SPACING);
    // Scanlines are painted last so they overlay every other element.
    const lastNonScanline = rig.ctx.calls.map((c) => c.style.fillStyle !== '#000000').lastIndexOf(true);
    const firstScanline = rig.ctx.calls.findIndex(
      (c) => c.name === 'fillRect' && c.style.fillStyle === '#000000' && c.style.globalAlpha <= 0.15,
    );
    expect(firstScanline).toBeGreaterThan(lastNonScanline);
  });

  it('draws the Playhead at the left edge of the Selected_Cycle column', () => {
    const view = viewOf({ selectedCycle: 2 });
    const rig = drawOnce(view);
    const layout = computeWaveformLayout(view.program, view.timeline, view.mapping);
    const colWidth = columnWidthFor(layout.columns, plot.width);
    const playheads = rig.ctx.strokes.filter(
      (s) => s.style.strokeStyle === PALETTE.phosphor && s.style.lineWidth === 1,
    );
    expect(playheads).toHaveLength(1);
    const stroke = playheads[0];
    if (stroke === undefined) throw new Error('missing playhead');
    expect(verticalLineX(stroke)).toBeCloseTo(plot.left + 2 * colWidth);
    expect(stroke.points[0]?.y).toBeCloseTo(plot.top);
    expect(stroke.points[1]?.y).toBeCloseTo(plot.top + plot.height);
  });

  it('draws a brighter sweep head with a fading trail only while playing', () => {
    const view = viewOf({ selectedCycle: 2 });
    const idle = drawOnce(view);
    const playing = drawOnce({ ...view, playing: true }, CSS_W, CSS_H, 1, 480);

    const isSweepHead = (s: Stroke): boolean =>
      s.style.strokeStyle === PALETTE.phosphor && s.style.lineWidth === 2.5;
    expect(idle.ctx.strokes.filter(isSweepHead)).toHaveLength(0);

    const heads = playing.ctx.strokes.filter(isSweepHead);
    expect(heads).toHaveLength(1);
    const head = heads[0];
    if (head === undefined) throw new Error('missing sweep head');
    const playhead = playing.ctx.strokes.find(
      (s) => s.style.strokeStyle === PALETTE.phosphor && s.style.lineWidth === 1,
    );
    const channelLine = polylineStrokes(playing.ctx)[0];
    // Thicker and more glowing than both the Playhead and the Channel traces.
    expect(head.style.lineWidth).toBeGreaterThan(playhead?.style.lineWidth ?? Infinity);
    expect(head.style.shadowBlur).toBeGreaterThan(channelLine?.style.shadowBlur ?? Infinity);
    expect(head.style.shadowColor).toBe(PALETTE.phosphor);
    // Sits on the Playhead.
    expect(verticalLineX(head)).toBeCloseTo(verticalLineX(playhead as Stroke));

    // Trail: 8 extra phosphor slices with strictly fading alpha toward earlier cycles.
    const phosphorFills = (rig: Rig): Call[] =>
      rig.ctx.fillRects().filter((c) => c.style.fillStyle === PALETTE.phosphor);
    const extra = phosphorFills(playing).length - phosphorFills(idle).length;
    expect(extra).toBe(8);
    // The Playhead band is drawn first; the trail slices follow it.
    const alphas = phosphorFills(playing)
      .slice(1)
      .map((c) => c.style.globalAlpha);
    expect(alphas).toHaveLength(8);
    for (let i = 1; i < alphas.length; i += 1) {
      expect(alphas[i] as number).toBeLessThan(alphas[i - 1] as number);
    }
  });

  it('draws the Fault_Cursor in #ff3b30 at the first violating cycle regardless of Selected_Cycle', () => {
    const timeline = timelineOf([0, 0, 1, 1]); // Y first becomes 1 at Cycle 3
    const columns = timeline.steps.length + 1;
    const colWidth = columnWidthFor(columns, plot.width);
    expect(PALETTE.fault).toBe('#ff3b30');
    for (const selectedCycle of [0, 3, 4]) {
      const rig = drawOnce(viewOf({ timeline, invariant: NOT_Y, selectedCycle }));
      const cursors = rig.ctx.strokes.filter((s) => s.style.strokeStyle === '#ff3b30');
      expect(cursors).toHaveLength(1);
      const cursor = cursors[0];
      if (cursor === undefined) throw new Error('missing fault cursor');
      expect(verticalLineX(cursor)).toBeCloseTo(plot.left + 3 * colWidth);
    }
  });

  it('draws no Fault_Cursor without an Invariant or without a violating cycle', () => {
    const noInvariant = drawOnce(viewOf({ timeline: timelineOf([0, 1, 1]) }));
    expect(noInvariant.ctx.strokes.filter((s) => s.style.strokeStyle === PALETTE.fault)).toHaveLength(0);

    const safe = drawOnce(viewOf({ timeline: timelineOf([0, 0, 0]), invariant: NOT_Y }));
    expect(safe.ctx.strokes.filter((s) => s.style.strokeStyle === PALETTE.fault)).toHaveLength(0);
  });

  it('is deterministic: identical views and timestamps produce identical draw logs', () => {
    const view = viewOf({ selectedCycle: 1, playing: true, invariant: NOT_Y });
    const a = drawOnce(view, CSS_W, CSS_H, 2, 1234);
    const b = drawOnce(view, CSS_W, CSS_H, 2, 1234);
    expect(b.ctx.calls).toEqual(a.ctx.calls);
    expect(b.ctx.strokes).toEqual(a.ctx.strokes);
  });
});

// ---------------------------------------------------------------------------
// Fit without horizontal scrolling (Req 9.15)
// ---------------------------------------------------------------------------

describe('CrtRenderer column fit', () => {
  const lengths = Array.from({ length: 16 }, (_, n) => n);

  it.each(lengths)('fits all N+1 columns inside the plot for N = %i', (n) => {
    for (const cssWidth of [320, 640, 1280]) {
      const bits: Bit[] = Array.from({ length: n }, (_, i) => (i % 2 === 0 ? 1 : 0));
      const rig = drawOnce(viewOf({ timeline: timelineOf(bits), selectedCycle: n }), cssWidth, 300);
      const plot = computePlotRect(cssWidth, 300);

      // The canvas never grows with N, so the panel cannot need a horizontal scrollbar.
      expect(rig.canvas.width).toBe(cssWidth);

      const lines = polylineStrokes(rig.ctx);
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        const xs = line.points.map((p) => p.x);
        expect(Math.min(...xs)).toBeGreaterThanOrEqual(plot.left - 1e-9);
        expect(Math.max(...xs)).toBeLessThanOrEqual(plot.left + plot.width + 1e-9);
        // The polyline spans exactly N + 1 columns, i.e. the whole plot width.
        expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(plot.width, 6);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Missing 2D context (Req 1.9)
// ---------------------------------------------------------------------------

describe('CrtRenderer without a 2D context', () => {
  it('does not throw, draws nothing, and does not keep the frame loop alive', () => {
    const rig = makeRig(400, 300);
    rig.canvas.contextAvailable = false;
    rig.renderer.start();
    expect(() => rig.renderer.update(viewOf())).not.toThrow();
    expect(() => rig.scheduler.flush()).not.toThrow();
    expect(rig.ctx.calls).toHaveLength(0);
    expect(rig.scheduler.pendingCount).toBe(0);
  });
});
