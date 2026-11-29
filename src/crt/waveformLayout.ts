/**
 * Waveform_Layout: pure conversion of a Program and an Active_Timeline into oscilloscope Channels.
 *
 * Coordinates are unit coordinates: `x` runs over 0..columns (columns = N + 1, one column per
 * Cycle T = 0..N) and `y` lies in `[row, row + 1]` for the Channel's own row (`row` for value 0,
 * `row + 1` for value 1). The CRT_Renderer is the only place unit coordinates become pixels.
 *
 * Cycle T = 0 is the initial PLC_State; Cycle T = k (k >= 1) is `timeline.steps[k - 1].state`.
 *
 * Pure module: no DOM access, no clocks, no randomness.
 *
 * Requirements: 9.4, 9.5, 9.6, 9.9, 9.10, 9.13, 9.14, 9.15
 */

import { createInitialState } from "../plc/index";
import type { Bit, PlcState, Program } from "../plc/index";
import { evaluateInvariant } from "../verifier/index";
import type { Invariant } from "../verifier/index";
import { plantLabelFor } from "../ui/plantMapping";
import type { PlantMapping } from "../ui/plantMapping";
import type { ActiveTimeline } from "../ui/session";

export type ChannelKind = "input" | "bit" | "timerDone";

export interface WaveformVertex {
  readonly x: number;
  /** In `[row, row + 1]`. */
  readonly y: number;
}

export interface Channel {
  readonly kind: ChannelKind;
  /** The input tag, bit tag, or Timer name. */
  readonly tag: string;
  /** The Plant_Mapping label for `tag`, or `tag` itself when the mapping has none. */
  readonly label: string;
  /** Zero-based row index; equals the Channel's position in `WaveformLayout.channels`. */
  readonly row: number;
  readonly points: readonly WaveformVertex[];
}

export interface WaveformLayout {
  readonly channels: readonly Channel[];
  /** N + 1 for an Active_Timeline of length N. */
  readonly columns: number;
}

interface ChannelSpec {
  readonly kind: ChannelKind;
  readonly tag: string;
  readonly read: (state: PlcState) => Bit;
}

function readInput(tag: string): (state: PlcState) => Bit {
  return (state) => state.inputImage[tag] ?? 0;
}

function readBit(tag: string): (state: PlcState) => Bit {
  return (state) => state.bits[tag] ?? 0;
}

function readTimerDone(name: string): (state: PlcState) => Bit {
  return (state) => state.timers[name]?.DN ?? 0;
}

/**
 * Square-wave polyline over `values` (one value per column): each column holds its value across
 * its full width, with a vertical edge at each column boundary where the value changes. The
 * polyline spans x = 0..values.length.
 */
function squareWave(row: number, values: readonly Bit[]): readonly WaveformVertex[] {
  const points: WaveformVertex[] = [];
  const first = values[0] ?? 0;
  points.push({ x: 0, y: row + first });
  for (let t = 1; t < values.length; t += 1) {
    const prev = values[t - 1] ?? 0;
    const cur = values[t] ?? 0;
    if (cur !== prev) {
      points.push({ x: t, y: row + prev });
      points.push({ x: t, y: row + cur });
    }
  }
  const last = values[values.length - 1] ?? 0;
  points.push({ x: values.length, y: row + last });
  return points;
}

/**
 * One Channel per input tag, then per bit tag, then per Timer `DN` bit, in Program declaration
 * order (Req 9.4), each read from the PLC_State of every Cycle (Req 9.6). Deterministic: the
 * result depends only on the arguments (Req 9.14).
 */
export function computeWaveformLayout(
  program: Program,
  timeline: ActiveTimeline,
  mapping: PlantMapping,
): WaveformLayout {
  const states: PlcState[] = [createInitialState(program)];
  for (const step of timeline.steps) states.push(step.state);

  const specs: ChannelSpec[] = [];
  for (const tag of program.inputs) specs.push({ kind: "input", tag, read: readInput(tag) });
  for (const tag of program.bits) specs.push({ kind: "bit", tag, read: readBit(tag) });
  for (const timer of program.timers) {
    specs.push({ kind: "timerDone", tag: timer.name, read: readTimerDone(timer.name) });
  }

  const channels = specs.map((spec, row): Channel => ({
    kind: spec.kind,
    tag: spec.tag,
    label: plantLabelFor(spec.tag, mapping) ?? spec.tag,
    row,
    points: squareWave(row, states.map(spec.read)),
  }));

  return { channels, columns: states.length };
}

/** Unit-x of the Playhead: the left edge of the Selected_Cycle's column (Req 9.9). */
export function playheadX(selectedCycle: number, columnWidth: number): number {
  return selectedCycle * columnWidth;
}

/**
 * The first Cycle T in 1..N whose PLC_State violates the Invariant, or `undefined` when none does.
 * Cycle T is `timeline.steps[T - 1].state`. Cycle 0 (the initial PLC_State) needs the Program and
 * is not examined here, since this function receives only the Invariant and the timeline.
 */
export function firstViolatingCycle(
  invariant: Invariant,
  timeline: ActiveTimeline,
): number | undefined {
  for (let k = 0; k < timeline.steps.length; k += 1) {
    const step = timeline.steps[k];
    if (step !== undefined && !evaluateInvariant(invariant, step.state)) return k + 1;
  }
  return undefined;
}

/** Unit-x of the Fault_Cursor: the left edge of the given Cycle's column (Req 9.10). */
export function faultCursorX(cycle: number, columnWidth: number): number {
  return cycle * columnWidth;
}

/**
 * Largest column width (in the plot's units) such that `columns` columns fit within `plotWidth`
 * without horizontal scrolling (Req 9.15). Returns 0 for a non-positive `columns`, or for a
 * non-positive or non-finite `plotWidth`.
 */
export function columnWidthFor(columns: number, plotWidth: number): number {
  if (!(columns > 0) || !Number.isFinite(plotWidth) || plotWidth <= 0) return 0;
  let width = plotWidth / columns;
  // Guard against floating-point rounding pushing the product above plotWidth.
  for (let i = 0; i < 4 && width * columns > plotWidth; i += 1) {
    width *= 1 - Number.EPSILON;
  }
  return width;
}
