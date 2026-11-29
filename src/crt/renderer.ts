/**
 * CRT_Renderer: draws the oscilloscope panel on an HTML5 2D canvas.
 *
 * Draws, back to front: the CRT glass, the graticule, one phosphor square-wave polyline per
 * Channel (from `computeWaveformLayout`), the Playhead, the sweep head with a fading trail
 * (while playing), the Fault_Cursor, and finally the scanlines.
 *
 * Impure shell: all geometry decisions that can be pure live in `waveformLayout.ts`. Everything
 * environmental (canvas, `requestAnimationFrame`, `devicePixelRatio`, resize notifications) is
 * injectable so the renderer can be driven by a fake canvas in tests. Animation timing comes only
 * from the `requestAnimationFrame` timestamp argument; this module never reads a wall clock and
 * never uses randomness.
 *
 * Requirements: 9.1, 9.2, 9.3, 9.7, 9.8, 9.9, 9.10, 9.11, 9.12, 9.15
 */

import type { Program } from "../plc/index";
import type { Invariant } from "../verifier/index";
import type { PlantMapping } from "../ui/plantMapping";
import type { ActiveTimeline } from "../ui/session";
import { backingStoreSize } from "../ui/canvasSizing";
import { PALETTE } from "../ui/palette";
import {
  columnWidthFor,
  computeWaveformLayout,
  faultCursorX,
  firstViolatingCycle,
  playheadX,
} from "./waveformLayout";
import type { WaveformLayout } from "./waveformLayout";

/** Number of major graticule divisions across the plot (x axis). Requirement 9.3. */
export const GRATICULE_COLUMNS = 10;
/** Number of major graticule divisions down the plot (y axis). Requirement 9.3. */
export const GRATICULE_ROWS = 8;
/** Upper bound for scanline alpha. Requirement 9.8. */
export const SCANLINE_ALPHA = 0.12;
/** Vertical distance between scanlines in CSS pixels. */
export const SCANLINE_SPACING = 3;

const GUTTER_LEFT = 112;
const MARGIN_RIGHT = 12;
const MARGIN_TOP = 10;
const MARGIN_BOTTOM = 18;
/** Fraction of a Channel's row left empty above and below the waveform. */
const ROW_PAD = 0.2;
const TRAIL_SLICES = 8;
const TRAIL_MAX_WIDTH = 48;

/** The subset of `CanvasRenderingContext2D` the renderer uses; a fake can implement just this. */
export type CrtContext2D = Pick<
  CanvasRenderingContext2D,
  | "save"
  | "restore"
  | "setTransform"
  | "fillRect"
  | "beginPath"
  | "moveTo"
  | "lineTo"
  | "stroke"
  | "fillText"
  | "fillStyle"
  | "strokeStyle"
  | "lineWidth"
  | "lineJoin"
  | "globalAlpha"
  | "shadowColor"
  | "shadowBlur"
  | "font"
  | "textAlign"
  | "textBaseline"
>;

/** The subset of `HTMLCanvasElement` the renderer uses. */
export interface CrtCanvasLike {
  width: number;
  height: number;
  /** CSS layout size in CSS pixels. */
  readonly clientWidth: number;
  readonly clientHeight: number;
  getContext(contextId: "2d"): CrtContext2D | null;
}

/** Everything the renderer needs to draw one frame; supplied by `app.ts` via `update`. */
export interface CrtView {
  readonly program: Program;
  readonly timeline: ActiveTimeline;
  readonly mapping: PlantMapping;
  /** The Preset's Invariant; when omitted no Fault_Cursor is drawn. */
  readonly invariant?: Invariant;
  /** Selected_Cycle from the Timeline_Controller. */
  readonly selectedCycle: number;
  /** Timeline_Controller `playing` flag; enables the sweep head (Req 9.11). */
  readonly playing: boolean;
  /** True while Fuzz_Telemetry status is `RUNNING`; keeps the frame loop alive (Req 9.12). */
  readonly fuzzRunning: boolean;
  /** Tag of the Channel to outline and glow (blame cross-highlight); none when absent. */
  readonly highlightedChannelTag?: string;
}

export interface CrtRendererOptions {
  /** Defaults to the global `requestAnimationFrame`. */
  readonly requestFrame?: (callback: (timestampMs: number) => void) => number;
  /** Defaults to the global `cancelAnimationFrame`. */
  readonly cancelFrame?: (handle: number) => void;
  /** Defaults to `window.devicePixelRatio`, or 1 when unavailable. */
  readonly getDevicePixelRatio?: () => number;
  /**
   * Subscribes to canvas CSS-size / devicePixelRatio changes; returns an unsubscribe function.
   * Defaults to a `ResizeObserver` on the canvas plus the window `resize` event.
   */
  readonly observeResize?: (canvas: CrtCanvasLike, onChange: () => void) => () => void;
}

export interface PlotRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** The plot area (graticule extent) inside a canvas of the given CSS size. */
export function computePlotRect(cssWidth: number, cssHeight: number): PlotRect {
  const gutter = Math.min(GUTTER_LEFT, cssWidth * 0.25);
  const width = Math.max(1, cssWidth - gutter - MARGIN_RIGHT);
  const height = Math.max(1, cssHeight - MARGIN_TOP - MARGIN_BOTTOM);
  return { left: gutter, top: MARGIN_TOP, width, height };
}

/** Pixel y of a Channel vertex whose unit y is `unitY` in row `row` (value 1 is drawn higher). */
export function channelPixelY(plot: PlotRect, rowCount: number, row: number, unitY: number): number {
  const rowHeight = plot.height / Math.max(rowCount, 1);
  const value = unitY - row;
  return plot.top + rowHeight * (row + 1 - ROW_PAD - value * (1 - 2 * ROW_PAD));
}

function sanitizeDpr(dpr: number): number {
  return Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
}

function defaultRequestFrame(callback: (timestampMs: number) => void): number {
  if (typeof requestAnimationFrame !== "function") {
    throw new Error("requestAnimationFrame is unavailable; inject options.requestFrame");
  }
  return requestAnimationFrame(callback);
}

function defaultCancelFrame(handle: number): void {
  if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(handle);
}

function defaultDevicePixelRatio(): number {
  return typeof window !== "undefined" ? window.devicePixelRatio : 1;
}

function defaultObserveResize(canvas: CrtCanvasLike, onChange: () => void): () => void {
  let observer: ResizeObserver | undefined;
  if (typeof ResizeObserver === "function" && typeof Element !== "undefined" && canvas instanceof Element) {
    observer = new ResizeObserver(onChange);
    observer.observe(canvas);
  }
  const hasWindow = typeof window !== "undefined";
  if (hasWindow) window.addEventListener("resize", onChange);
  return () => {
    observer?.disconnect();
    if (hasWindow) window.removeEventListener("resize", onChange);
  };
}

export class CrtRenderer {
  private readonly canvas: CrtCanvasLike;
  private readonly requestFrame: (callback: (timestampMs: number) => void) => number;
  private readonly cancelFrame: (handle: number) => void;
  private readonly getDpr: () => number;
  private readonly observeResize: (canvas: CrtCanvasLike, onChange: () => void) => () => void;

  private view: CrtView | undefined;
  private layout: WaveformLayout | undefined;
  private layoutKey: { program: Program; timeline: ActiveTimeline; mapping: PlantMapping } | undefined;
  private faultCycle: number | undefined;
  private frameHandle: number | undefined;
  private lastTimestampMs = 0;
  private stopObserving: (() => void) | undefined;
  private started = false;
  private disposed = false;

  constructor(canvas: CrtCanvasLike, options: CrtRendererOptions = {}) {
    this.canvas = canvas;
    this.requestFrame = options.requestFrame ?? defaultRequestFrame;
    this.cancelFrame = options.cancelFrame ?? defaultCancelFrame;
    this.getDpr = options.getDevicePixelRatio ?? defaultDevicePixelRatio;
    this.observeResize = options.observeResize ?? defaultObserveResize;
  }

  /** Begins observing size changes and schedules the first frame. Idempotent. */
  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.stopObserving = this.observeResize(this.canvas, () => this.requestRedraw());
    this.requestRedraw();
  }

  /** Cancels any pending frame and stops observing. The renderer cannot be restarted. */
  dispose(): void {
    this.disposed = true;
    if (this.frameHandle !== undefined) {
      this.cancelFrame(this.frameHandle);
      this.frameHandle = undefined;
    }
    this.stopObserving?.();
    this.stopObserving = undefined;
  }

  /** Replaces the scene and schedules a redraw. Recomputes the layout only when inputs change. */
  update(view: CrtView): void {
    const key = this.layoutKey;
    if (
      this.layout === undefined ||
      key === undefined ||
      key.program !== view.program ||
      key.timeline !== view.timeline ||
      key.mapping !== view.mapping
    ) {
      this.layout = computeWaveformLayout(view.program, view.timeline, view.mapping);
      this.layoutKey = { program: view.program, timeline: view.timeline, mapping: view.mapping };
    }
    this.faultCycle =
      view.invariant === undefined ? undefined : firstViolatingCycle(view.invariant, view.timeline);
    this.view = view;
    this.requestRedraw();
  }

  /** Schedules one frame unless one is already pending. */
  requestRedraw(): void {
    if (this.disposed || this.frameHandle !== undefined) return;
    this.frameHandle = this.requestFrame((timestampMs) => this.onFrame(timestampMs));
  }

  /** True while the frame loop must keep running: playing or a fuzz run in flight (Req 9.12). */
  isAnimating(): boolean {
    return this.view !== undefined && (this.view.playing || this.view.fuzzRunning);
  }

  /**
   * Resizes the backing store if the CSS size or devicePixelRatio changed (Req 9.1, 9.2).
   * Returns the CSS size and ratio to draw with, or undefined when the canvas has no area.
   */
  private syncBackingStore(): { cssWidth: number; cssHeight: number; dpr: number } | undefined {
    const cssWidth = this.canvas.clientWidth;
    const cssHeight = this.canvas.clientHeight;
    if (!(cssWidth > 0) || !(cssHeight > 0)) return undefined;
    const dpr = sanitizeDpr(this.getDpr());
    const { widthPx, heightPx } = backingStoreSize(cssWidth, cssHeight, dpr);
    if (this.canvas.width !== widthPx) this.canvas.width = widthPx;
    if (this.canvas.height !== heightPx) this.canvas.height = heightPx;
    return { cssWidth, cssHeight, dpr };
  }

  private onFrame(timestampMs: number): void {
    this.frameHandle = undefined;
    this.lastTimestampMs = timestampMs;
    this.draw(timestampMs);
    if (this.isAnimating()) this.requestRedraw();
  }

  /** Draws one frame synchronously. Exposed so tests and callers can force a paint. */
  draw(timestampMs: number = this.lastTimestampMs): void {
    const size = this.syncBackingStore();
    if (size === undefined) return;
    const ctx = this.canvas.getContext("2d");
    if (ctx === null) return;
    const { cssWidth, cssHeight, dpr } = size;

    ctx.save();
    // Drawing below uses CSS pixel units (Req 9.1). Setting the transform every frame also
    // restores it after a backing-store resize, which resets the context state.
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.shadowBlur = 0;
    ctx.fillStyle = PALETTE.crtGlass;
    ctx.fillRect(0, 0, cssWidth, cssHeight);

    const plot = computePlotRect(cssWidth, cssHeight);
    this.drawGraticule(ctx, plot);

    const view = this.view;
    const layout = this.layout;
    if (view !== undefined && layout !== undefined) {
      const colWidth = columnWidthFor(layout.columns, plot.width);
      this.drawChannels(ctx, plot, layout, colWidth, view.highlightedChannelTag);
      this.drawPlayhead(ctx, plot, view, colWidth);
      if (view.playing) this.drawSweepHead(ctx, plot, view, colWidth, timestampMs);
      if (this.faultCycle !== undefined) this.drawFaultCursor(ctx, plot, this.faultCycle, colWidth);
    }

    this.drawScanlines(ctx, cssWidth, cssHeight);
    ctx.restore();
  }

  private drawGraticule(ctx: CrtContext2D, plot: PlotRect): void {
    ctx.save();
    ctx.strokeStyle = PALETTE.dimPhosphor;
    ctx.lineWidth = 1;
    ctx.globalAlpha = 0.6;
    ctx.beginPath();
    for (let i = 0; i <= GRATICULE_COLUMNS; i += 1) {
      const x = plot.left + (plot.width * i) / GRATICULE_COLUMNS;
      ctx.moveTo(x, plot.top);
      ctx.lineTo(x, plot.top + plot.height);
    }
    for (let j = 0; j <= GRATICULE_ROWS; j += 1) {
      const y = plot.top + (plot.height * j) / GRATICULE_ROWS;
      ctx.moveTo(plot.left, y);
      ctx.lineTo(plot.left + plot.width, y);
    }
    ctx.stroke();
    ctx.restore();
  }

  private drawChannels(
    ctx: CrtContext2D,
    plot: PlotRect,
    layout: WaveformLayout,
    colWidth: number,
    highlightedTag?: string,
  ): void {
    const rowCount = layout.channels.length;
    ctx.save();
    ctx.font = "10px monospace";
    ctx.textBaseline = "middle";
    ctx.textAlign = "right";
    ctx.fillStyle = PALETTE.phosphor;
    ctx.globalAlpha = 0.85;
    const labelWidth = Math.max(1, plot.left - 8);
    for (const channel of layout.channels) {
      const y = channelPixelY(plot, rowCount, channel.row, channel.row + 0.5);
      if (channel.tag === highlightedTag) {
        // Cross-highlight band behind the row, then its label in the warning color.
        const top = channelPixelY(plot, rowCount, channel.row, channel.row);
        const bottom = channelPixelY(plot, rowCount, channel.row, channel.row + 1);
        ctx.save();
        ctx.fillStyle = PALETTE.warning;
        ctx.globalAlpha = 0.16;
        ctx.fillRect(2, Math.min(top, bottom), plot.left + plot.width - 2, Math.abs(bottom - top));
        ctx.restore();
        ctx.fillStyle = PALETTE.warning;
        ctx.globalAlpha = 1;
        ctx.fillText(channel.label, plot.left - 6, y, labelWidth);
        ctx.fillStyle = PALETTE.phosphor;
        ctx.globalAlpha = 0.85;
        continue;
      }
      ctx.fillText(channel.label, plot.left - 6, y, labelWidth);
    }

    // Cycle index along the bottom edge, only when columns are wide enough to read.
    if (colWidth >= 14) {
      ctx.textAlign = "left";
      ctx.fillStyle = PALETTE.dimPhosphor;
      ctx.globalAlpha = 1;
      for (let t = 0; t < layout.columns; t += 1) {
        ctx.fillText(String(t), plot.left + t * colWidth + 2, plot.top + plot.height + MARGIN_BOTTOM / 2);
      }
    }
    ctx.restore();

    ctx.save();
    ctx.strokeStyle = PALETTE.phosphor;
    ctx.lineWidth = 1.5;
    ctx.lineJoin = "miter";
    ctx.shadowColor = PALETTE.phosphor;
    ctx.shadowBlur = 6;
    for (const channel of layout.channels) {
      const first = channel.points[0];
      if (first === undefined) continue;
      const highlighted = channel.tag === highlightedTag;
      ctx.strokeStyle = highlighted ? PALETTE.warning : PALETTE.phosphor;
      ctx.shadowColor = highlighted ? PALETTE.warning : PALETTE.phosphor;
      ctx.lineWidth = highlighted ? 2.5 : 1.5;
      ctx.beginPath();
      ctx.moveTo(plot.left + first.x * colWidth, channelPixelY(plot, rowCount, channel.row, first.y));
      for (let i = 1; i < channel.points.length; i += 1) {
        const p = channel.points[i];
        if (p === undefined) continue;
        ctx.lineTo(plot.left + p.x * colWidth, channelPixelY(plot, rowCount, channel.row, p.y));
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawPlayhead(ctx: CrtContext2D, plot: PlotRect, view: CrtView, colWidth: number): void {
    const x = plot.left + playheadX(view.selectedCycle, colWidth);
    ctx.save();
    // Faint band over the Selected_Cycle's column.
    ctx.globalAlpha = 0.08;
    ctx.fillStyle = PALETTE.phosphor;
    ctx.fillRect(x, plot.top, colWidth, plot.height);
    ctx.globalAlpha = 0.9;
    ctx.strokeStyle = PALETTE.phosphor;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, plot.top);
    ctx.lineTo(x, plot.top + plot.height);
    ctx.stroke();
    ctx.restore();
  }

  /** Brighter, pulsing head at the Playhead with a trail fading toward earlier cycles (Req 9.11). */
  private drawSweepHead(
    ctx: CrtContext2D,
    plot: PlotRect,
    view: CrtView,
    colWidth: number,
    timestampMs: number,
  ): void {
    const x = plot.left + playheadX(view.selectedCycle, colWidth);
    const trailWidth = Math.min(TRAIL_MAX_WIDTH, colWidth * 2, x - plot.left);
    ctx.save();
    ctx.fillStyle = PALETTE.phosphor;
    if (trailWidth > 0) {
      const sliceWidth = trailWidth / TRAIL_SLICES;
      for (let i = 0; i < TRAIL_SLICES; i += 1) {
        ctx.globalAlpha = 0.3 * (1 - i / TRAIL_SLICES);
        ctx.fillRect(x - sliceWidth * (i + 1), plot.top, sliceWidth, plot.height);
      }
    }
    ctx.globalAlpha = 0.75 + 0.25 * Math.sin(timestampMs / 120);
    ctx.strokeStyle = PALETTE.phosphor;
    ctx.lineWidth = 2.5;
    ctx.shadowColor = PALETTE.phosphor;
    ctx.shadowBlur = 12;
    ctx.beginPath();
    ctx.moveTo(x, plot.top);
    ctx.lineTo(x, plot.top + plot.height);
    ctx.stroke();
    ctx.restore();
  }

  private drawFaultCursor(ctx: CrtContext2D, plot: PlotRect, cycle: number, colWidth: number): void {
    const x = plot.left + faultCursorX(cycle, colWidth);
    ctx.save();
    ctx.strokeStyle = PALETTE.fault;
    ctx.lineWidth = 2;
    ctx.globalAlpha = 1;
    ctx.shadowColor = PALETTE.fault;
    ctx.shadowBlur = 8;
    ctx.beginPath();
    ctx.moveTo(x, plot.top);
    ctx.lineTo(x, plot.top + plot.height);
    ctx.stroke();
    ctx.restore();
  }

  /** Horizontal dark lines at alpha <= 0.15 over the whole canvas (Req 9.8). */
  private drawScanlines(ctx: CrtContext2D, cssWidth: number, cssHeight: number): void {
    ctx.save();
    ctx.globalAlpha = SCANLINE_ALPHA;
    ctx.fillStyle = "#000000";
    for (let y = 0; y < cssHeight; y += SCANLINE_SPACING) {
      ctx.fillRect(0, y, cssWidth, 1);
    }
    ctx.restore();
  }
}
