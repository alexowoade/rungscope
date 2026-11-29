/**
 * Property tests for `src/crt/waveformLayout.ts` (Waveform_Layout).
 *
 * Shared arbitraries live at the top of this file; each property has its own `describe`.
 * Tasks 18.3-18.6 append further properties below.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  columnWidthFor,
  computeWaveformLayout,
  faultCursorX,
  firstViolatingCycle,
  playheadX,
} from '../../src/crt/waveformLayout';
import type { Channel, WaveformLayout } from '../../src/crt/waveformLayout';
import { PRESET_REGISTRY } from '../../src/presets/index';
import { createInitialState } from '../../src/plc/index';
import type { Bit, PlcState, Program, TagRef } from '../../src/plc/index';
import { replayTrace } from '../../src/verifier/index';
import type { Invariant } from '../../src/verifier/index';
import { plantMappingFor } from '../../src/ui/plantMapping';
import type { PlantIndicatorSpec, PlantMapping } from '../../src/ui/plantMapping';
import type { ActiveTimeline, TimelineSource, Variant } from '../../src/ui/session';
import { inputSequenceArbitrary, validProgramArbitrary } from '../arbitraries';

const SEED = 4242;
const NUM_RUNS = 100;

// ---------------------------------------------------------------------------
// Shared arbitraries
// ---------------------------------------------------------------------------

const sourceArb: fc.Arbitrary<TimelineSource> = fc.constantFrom<TimelineSource>(
  'NONE',
  'BFS',
  'FUZZ',
  'FIXED_REPLAY',
);
const variantArb: fc.Arbitrary<Variant> = fc.constantFrom<Variant>('FAULTY', 'FIXED');

/** Every tag a Program declares (inputs, bits, timer names), plus one tag no Program declares. */
function declaredTags(program: Program): string[] {
  return [...program.inputs, ...program.bits, ...program.timers.map((t) => t.name), 'ZZ_UNMAPPED'];
}

/** Plant_Mapping over the Program's tags: any subset, any order, possible duplicate tags. */
function mappingArbitrary(program: Program): fc.Arbitrary<PlantMapping> {
  const entry: fc.Arbitrary<PlantIndicatorSpec> = fc
    .record({
      tag: fc.constantFrom(...declaredTags(program)),
      label: fc.string({ minLength: 1, maxLength: 12 }),
      kind: fc.constantFrom<'input' | 'bit'>('input', 'bit'),
    })
    .map((spec): PlantIndicatorSpec => spec);
  return fc.array(entry, { minLength: 0, maxLength: 10 });
}

/** A real-engine Active_Timeline for `program` built from generated Input_Vector sequences. */
function timelineArbitrary(program: Program, maxLength = 8): fc.Arbitrary<ActiveTimeline> {
  return fc
    .tuple(inputSequenceArbitrary(program, 0, maxLength), sourceArb, variantArb)
    .map(([inputs, source, variant]): ActiveTimeline => ({
      source,
      variant,
      steps: replayTrace(program, inputs),
    }));
}

interface LayoutScenario {
  readonly program: Program;
  readonly timeline: ActiveTimeline;
  readonly mapping: PlantMapping;
}

const scenarioArb: fc.Arbitrary<LayoutScenario> = validProgramArbitrary({ maxRungs: 4 }).chain(
  (program) =>
    fc
      .tuple(timelineArbitrary(program), mappingArbitrary(program))
      .map(([timeline, mapping]): LayoutScenario => ({ program, timeline, mapping })),
);

// ---------------------------------------------------------------------------
// Independent oracles
// ---------------------------------------------------------------------------

/** Expected (kind, tag) sequence: inputs, then bits, then Timer names, in declaration order. */
function expectedChannelOrder(program: Program): readonly (readonly [Channel['kind'], string])[] {
  return [
    ...program.inputs.map((tag) => ['input', tag] as const),
    ...program.bits.map((tag) => ['bit', tag] as const),
    ...program.timers.map((timer) => ['timerDone', timer.name] as const),
  ];
}

/** Label of the first mapping entry naming `tag`, otherwise `tag` itself. */
function expectedLabel(tag: string, mapping: PlantMapping): string {
  for (const spec of mapping) {
    if (spec.tag === tag) return spec.label;
  }
  return tag;
}

/** The PLC_State at each Cycle T = 0..N: the initial state, then each step's resulting state. */
function statesOf(program: Program, timeline: ActiveTimeline): readonly PlcState[] {
  return [createInitialState(program), ...timeline.steps.map((step) => step.state)];
}

/** The value a Channel is expected to carry at a Cycle, read straight from the PlcState. */
function expectedValue(channel: Channel, state: PlcState): Bit {
  switch (channel.kind) {
    case 'input':
      return state.inputImage[channel.tag] ?? 0;
    case 'bit':
      return state.bits[channel.tag] ?? 0;
    case 'timerDone':
      return state.timers[channel.tag]?.DN ?? 0;
  }
}

/**
 * The Channel's value at column `t`, decoded from its polyline: the y of the last vertex at or
 * left of x = t, minus the Channel's row. A vertical edge at x = t has its second vertex last,
 * so it gives the new value; with no edge, the previous vertex holds the value through column t.
 */
function decodedValue(channel: Channel, t: number): number {
  let y: number | undefined;
  for (const point of channel.points) {
    if (point.x <= t) y = point.y;
  }
  if (y === undefined) throw new Error(`no vertex at or before column ${t} on ${channel.tag}`);
  return y - channel.row;
}

function checkOrderAndValues(
  program: Program,
  timeline: ActiveTimeline,
  mapping: PlantMapping,
  layout: WaveformLayout,
): void {
  const order = expectedChannelOrder(program);
  const states = statesOf(program, timeline);

  expect(layout.columns).toBe(timeline.steps.length + 1);
  expect(layout.channels.map((c) => [c.kind, c.tag])).toEqual(order);

  layout.channels.forEach((channel, index) => {
    expect(channel.row).toBe(index);
    expect(channel.label).toBe(expectedLabel(channel.tag, mapping));
    states.forEach((state, t) => {
      expect(decodedValue(channel, t)).toBe(expectedValue(channel, state));
    });
  });
}

// ---------------------------------------------------------------------------
// Property 42
// ---------------------------------------------------------------------------

describe('Feature: instrument-ui, Property 42: Waveform channel order and value sourcing', () => {
  /** **Validates: Requirements 9.4, 9.6** */
  it('lists inputs, then bits, then Timer DN channels, labeled and valued from each Cycle PlcState', () => {
    fc.assert(
      fc.property(scenarioArb, ({ program, timeline, mapping }) => {
        const layout = computeWaveformLayout(program, timeline, mapping);
        checkOrderAndValues(program, timeline, mapping, layout);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  describe.each(PRESET_REGISTRY.map((preset) => [preset.meta.id, preset] as const))(
    'preset %s (real Plant_Mapping)',
    (id, preset) => {
      /** **Validates: Requirements 9.4, 9.6** */
      it('holds for both variants with the preset Plant_Mapping', () => {
        const mapping = plantMappingFor(id);
        const variants: readonly (readonly [Variant, Program])[] = [
          ['FAULTY', preset.faulty],
          ['FIXED', preset.fixed],
        ];
        for (const [variant, program] of variants) {
          fc.assert(
            fc.property(inputSequenceArbitrary(program, 0, 10), (inputs) => {
              const timeline: ActiveTimeline = {
                source: 'FUZZ',
                variant,
                steps: replayTrace(program, inputs),
              };
              const layout = computeWaveformLayout(program, timeline, mapping);
              checkOrderAndValues(program, timeline, mapping, layout);
            }),
            { seed: SEED, numRuns: 50 },
          );
        }
      });
    },
  );

  it('keeps a Channel per tag with a single column when the timeline is empty (N = 0)', () => {
    const preset = PRESET_REGISTRY[0];
    if (preset === undefined) throw new Error('no presets registered');
    const timeline: ActiveTimeline = { source: 'NONE', variant: 'FAULTY', steps: [] };
    const layout = computeWaveformLayout(preset.faulty, timeline, plantMappingFor(preset.meta.id));
    expect(layout.columns).toBe(1);
    expect(layout.channels).toHaveLength(
      preset.faulty.inputs.length + preset.faulty.bits.length + preset.faulty.timers.length,
    );
  });
});

// ---------------------------------------------------------------------------
// Property 43
// ---------------------------------------------------------------------------

/**
 * Asserts the polyline shape of one Channel against the per-Cycle values read from the engine
 * states (`values[t]` is the value at Cycle T = t, so `values.length === columns`):
 *  - every vertex lies in x in 0..columns and y in [row, row + 1];
 *  - x never decreases, and the polyline starts at x = 0 and ends at x = columns;
 *  - every segment is horizontal (same y, forward in x) or vertical (same x, y changes by 1);
 *  - each column T is covered end to end by a horizontal segment at y = row + values[T];
 *  - a vertical edge exists at x = t (1..N) exactly when values[t - 1] differs from values[t],
 *    and there is no vertical edge anywhere else.
 */
function checkPolylineShape(channel: Channel, values: readonly Bit[], columns: number): void {
  const { points, row } = channel;
  expect(values).toHaveLength(columns);
  expect(points.length).toBeGreaterThanOrEqual(2);

  for (const point of points) {
    expect(point.x).toBeGreaterThanOrEqual(0);
    expect(point.x).toBeLessThanOrEqual(columns);
    expect(point.y).toBeGreaterThanOrEqual(row);
    expect(point.y).toBeLessThanOrEqual(row + 1);
  }
  expect(points[0]?.x).toBe(0);
  expect(points[points.length - 1]?.x).toBe(columns);

  const horizontals: { x0: number; x1: number; y: number }[] = [];
  const verticalXs: number[] = [];
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1];
    const b = points[i];
    if (a === undefined || b === undefined) throw new Error('missing vertex');
    if (a.y === b.y) {
      expect(b.x).toBeGreaterThan(a.x);
      horizontals.push({ x0: a.x, x1: b.x, y: a.y });
    } else {
      expect(b.x).toBe(a.x);
      expect(Math.abs(b.y - a.y)).toBe(1);
      verticalXs.push(a.x);
    }
  }

  // One value held across each full column.
  for (let t = 0; t < columns; t += 1) {
    const value = values[t] ?? 0;
    const covering = horizontals.filter((h) => h.x0 <= t && h.x1 >= t + 1);
    expect(covering.length).toBeGreaterThanOrEqual(1);
    for (const h of covering) expect(h.y).toBe(row + value);
  }

  // Vertical edges only at column boundaries where the value changes, and at every such one.
  const expectedEdges: number[] = [];
  for (let t = 1; t < columns; t += 1) {
    if (values[t - 1] !== values[t]) expectedEdges.push(t);
  }
  expect(verticalXs).toEqual(expectedEdges);
}

function checkLayoutShape(program: Program, timeline: ActiveTimeline, layout: WaveformLayout): void {
  const states = statesOf(program, timeline);
  expect(layout.columns).toBe(states.length);
  for (const channel of layout.channels) {
    checkPolylineShape(
      channel,
      states.map((state) => expectedValue(channel, state)),
      layout.columns,
    );
  }
}

describe('Feature: instrument-ui, Property 43: Waveform polyline shape and bounds', () => {
  /** **Validates: Requirements 9.5, 9.13** */
  it('holds one value per column, edges only at value changes, vertices within the Channel row', () => {
    fc.assert(
      fc.property(scenarioArb, ({ program, timeline, mapping }) => {
        const layout = computeWaveformLayout(program, timeline, mapping);
        checkLayoutShape(program, timeline, layout);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  describe.each(PRESET_REGISTRY.map((preset) => [preset.meta.id, preset] as const))(
    'preset %s',
    (id, preset) => {
      /** **Validates: Requirements 9.5, 9.13** */
      it('holds for both variants on timelines up to 15 Cycles', () => {
        const mapping = plantMappingFor(id);
        const variants: readonly (readonly [Variant, Program])[] = [
          ['FAULTY', preset.faulty],
          ['FIXED', preset.fixed],
        ];
        for (const [variant, program] of variants) {
          fc.assert(
            fc.property(inputSequenceArbitrary(program, 0, 15), (inputs) => {
              const timeline: ActiveTimeline = {
                source: 'FUZZ',
                variant,
                steps: replayTrace(program, inputs),
              };
              const layout = computeWaveformLayout(program, timeline, mapping);
              checkLayoutShape(program, timeline, layout);
            }),
            { seed: SEED, numRuns: 50 },
          );
        }
      });
    },
  );

  it('draws a single flat segment per Channel when the timeline is empty (N = 0)', () => {
    const preset = PRESET_REGISTRY[0];
    if (preset === undefined) throw new Error('no presets registered');
    const timeline: ActiveTimeline = { source: 'NONE', variant: 'FAULTY', steps: [] };
    const layout = computeWaveformLayout(preset.faulty, timeline, plantMappingFor(preset.meta.id));
    checkLayoutShape(preset.faulty, timeline, layout);
    for (const channel of layout.channels) {
      expect(channel.points).toEqual([
        { x: 0, y: channel.row },
        { x: 1, y: channel.row },
      ]);
    }
  });
});

// ---------------------------------------------------------------------------
// Property 44
// ---------------------------------------------------------------------------

/** Value of a TagRef in a PlcState, read straight from the state (independent of the engine). */
function oracleRefValue(state: PlcState, ref: TagRef): Bit {
  if (ref.sort === 'timer') return state.timers[ref.name]?.[ref.status] ?? 0;
  return state.inputImage[ref.name] ?? state.bits[ref.name] ?? 0;
}

/** Independent boolean evaluation of an Invariant (standard semantics, Req 7.2). */
function oracleHolds(inv: Invariant, state: PlcState): boolean {
  switch (inv.node) {
    case 'ref':
      return oracleRefValue(state, inv.ref) === 1;
    case 'not':
      return !oracleHolds(inv.operand, state);
    case 'implies':
      return !oracleHolds(inv.left, state) || oracleHolds(inv.right, state);
    case 'and':
      return inv.operands.every((op) => oracleHolds(op, state));
    case 'or':
      return inv.operands.some((op) => oracleHolds(op, state));
    case 'mutex':
      return inv.operands.filter((op) => oracleHolds(op, state)).length <= 1;
  }
}

/** Every TagRef a state of `program` can resolve: inputs, bits, and Timer DN bits. */
function programRefs(program: Program): readonly TagRef[] {
  return [
    ...program.inputs.map((name): TagRef => ({ sort: 'tag', name })),
    ...program.bits.map((name): TagRef => ({ sort: 'tag', name })),
    ...program.timers.map((timer): TagRef => ({ sort: 'timer', name: timer.name, status: 'DN' })),
  ];
}

/** Invariants over the Program's own tags: refs, negations, and the n-ary / implies forms. */
function invariantArbitrary(program: Program): fc.Arbitrary<Invariant> {
  const refs = programRefs(program);
  const always: Invariant = { node: 'and', operands: [] };
  const leaf: fc.Arbitrary<Invariant> =
    refs.length === 0
      ? fc.constant(always)
      : fc.constantFrom(...refs).map((ref): Invariant => ({ node: 'ref', ref }));
  return fc.oneof(
    leaf,
    leaf.map((operand): Invariant => ({ node: 'not', operand })),
    fc.array(leaf, { minLength: 0, maxLength: 3 }).map((operands): Invariant => ({ node: 'and', operands })),
    fc.array(leaf, { minLength: 0, maxLength: 3 }).map((operands): Invariant => ({ node: 'or', operands })),
    fc.array(leaf, { minLength: 0, maxLength: 3 }).map((operands): Invariant => ({ node: 'mutex', operands })),
    fc.tuple(leaf, leaf).map(([left, right]): Invariant => ({ node: 'implies', left, right })),
  );
}

interface CursorScenario {
  readonly program: Program;
  readonly timeline: ActiveTimeline;
  readonly invariant: Invariant;
}

const cursorScenarioArb: fc.Arbitrary<CursorScenario> = validProgramArbitrary({ maxRungs: 4 }).chain(
  (program) =>
    fc
      .tuple(timelineArbitrary(program, 10), invariantArbitrary(program))
      .map(([timeline, invariant]): CursorScenario => ({ program, timeline, invariant })),
);

const columnWidthArb = fc.double({ min: 0.001, max: 1000, noNaN: true });

/** Oracle: first T in 1..N whose state violates the Invariant (Cycle 0 is not examined). */
function oracleFirstViolation(invariant: Invariant, timeline: ActiveTimeline): number | undefined {
  for (let t = 1; t <= timeline.steps.length; t += 1) {
    const step = timeline.steps[t - 1];
    if (step !== undefined && !oracleHolds(invariant, step.state)) return t;
  }
  return undefined;
}

describe('Feature: instrument-ui, Property 44: Playhead and fault cursor column positions', () => {
  /** **Validates: Requirements 9.9, 9.10** */
  it('places the Playhead at selectedCycle * columnWidth for every Selected_Cycle and width', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 15 }), columnWidthArb, (selectedCycle, columnWidth) => {
        expect(playheadX(selectedCycle, columnWidth)).toBe(selectedCycle * columnWidth);
        // Unit coordinates: the left edge of column T is x = T.
        expect(playheadX(selectedCycle, 1)).toBe(selectedCycle);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /** **Validates: Requirements 9.10** */
  it('places the Fault_Cursor at the left edge of the first Violating_Cycle column', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 15 }), columnWidthArb, (cycle, columnWidth) => {
        expect(faultCursorX(cycle, columnWidth)).toBe(cycle * columnWidth);
        expect(faultCursorX(cycle, 1)).toBe(cycle);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /** **Validates: Requirements 9.9, 9.10** */
  it('finds the first violating Cycle in 1..N and keeps the Fault_Cursor fixed whatever is selected', () => {
    fc.assert(
      fc.property(cursorScenarioArb, columnWidthArb, ({ program, timeline, invariant }, columnWidth) => {
        const n = timeline.steps.length;
        const states = statesOf(program, timeline);
        const found = firstViolatingCycle(invariant, timeline);
        expect(found).toBe(oracleFirstViolation(invariant, timeline));

        if (found === undefined) {
          // No violation in Cycles 1..N.
          for (let t = 1; t <= n; t += 1) expect(oracleHolds(invariant, states[t] as PlcState)).toBe(true);
          return;
        }

        // Violating Cycle lies in 1..N, violates, and every earlier Cycle in 1..found-1 holds.
        expect(found).toBeGreaterThanOrEqual(1);
        expect(found).toBeLessThanOrEqual(n);
        expect(oracleHolds(invariant, states[found] as PlcState)).toBe(false);
        for (let t = 1; t < found; t += 1) expect(oracleHolds(invariant, states[t] as PlcState)).toBe(true);

        // The cursor is at the first violating column, whichever Cycle is selected.
        const cursorX = faultCursorX(found, columnWidth);
        expect(cursorX).toBe(found * columnWidth);
        const layout = computeWaveformLayout(program, timeline, []);
        expect(cursorX).toBeLessThan(layout.columns * columnWidth);
        for (let selected = 0; selected <= n; selected += 1) {
          expect(faultCursorX(found, columnWidth)).toBe(cursorX);
          if (selected === found) expect(playheadX(selected, columnWidth)).toBe(cursorX);
          else expect(playheadX(selected, columnWidth)).not.toBe(cursorX);
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  describe.each(PRESET_REGISTRY.map((preset) => [preset.meta.id, preset] as const))(
    'preset %s',
    (_id, preset) => {
      /** **Validates: Requirements 9.9, 9.10** */
      it('agrees with the independent oracle for the preset Invariant on both variants', () => {
        const variants: readonly (readonly [Variant, Program])[] = [
          ['FAULTY', preset.faulty],
          ['FIXED', preset.fixed],
        ];
        for (const [variant, program] of variants) {
          fc.assert(
            fc.property(inputSequenceArbitrary(program, 0, 15), (inputs) => {
              const timeline: ActiveTimeline = {
                source: 'FUZZ',
                variant,
                steps: replayTrace(program, inputs),
              };
              expect(firstViolatingCycle(preset.invariant, timeline)).toBe(
                oracleFirstViolation(preset.invariant, timeline),
              );
            }),
            { seed: SEED, numRuns: 50 },
          );
        }
      });
    },
  );

  it('does not examine Cycle 0: an empty timeline has no violating Cycle even if the initial state violates', () => {
    const program: Program = { inputs: ['A'], bits: ['B'], timers: [], rungs: [] };
    const mustBeOn: Invariant = { node: 'ref', ref: { sort: 'tag', name: 'B' } };
    // B is 0 in the initial state, so the Invariant is violated at Cycle 0 only.
    expect(oracleHolds(mustBeOn, createInitialState(program))).toBe(false);
    expect(firstViolatingCycle(mustBeOn, { source: 'NONE', variant: 'FAULTY', steps: [] })).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Property 45
// ---------------------------------------------------------------------------

/**
 * Any positive finite plot width from 1e-300 up to the largest double, so every column width
 * (plotWidth / 16 at the smallest) stays a normal double. Denormal plots are excluded: no layout
 * the instrument can produce is that narrow, and there rounding breaks the fit (for example
 * columnWidthFor(4, 1.5e-323) returns 5e-324, and 4 * 5e-324 = 2e-323 > 1.5e-323).
 */
const anyPlotWidthArb = fc.double({
  min: 1e-300,
  max: Number.MAX_VALUE,
  noNaN: true,
  noDefaultInfinity: true,
});
/** Plot widths of realistic CSS-pixel magnitude, to exercise the fit near the ideal quotient. */
const pixelPlotWidthArb = fc.double({ min: 1, max: 4000, noNaN: true });
const timelineLengthArb = fc.integer({ min: 0, max: 15 });

describe('Feature: instrument-ui, Property 45: Column width fits the plot for every timeline length up to 15', () => {
  /** **Validates: Requirements 9.15** */
  it('keeps (N + 1) columns within plotWidth for every N in 0..15 and any positive plot width', () => {
    fc.assert(
      fc.property(timelineLengthArb, anyPlotWidthArb, (n, plotWidth) => {
        const columns = n + 1;
        const width = columnWidthFor(columns, plotWidth);
        expect(Number.isFinite(width)).toBe(true);
        expect(width * columns).toBeLessThanOrEqual(plotWidth);
      }),
      { seed: SEED, numRuns: 500 },
    );
  });

  /** **Validates: Requirements 9.15** */
  it('uses the plot rather than collapsing: the width is positive and within rounding of plotWidth / columns', () => {
    fc.assert(
      fc.property(timelineLengthArb, pixelPlotWidthArb, (n, plotWidth) => {
        const columns = n + 1;
        const width = columnWidthFor(columns, plotWidth);
        expect(width).toBeGreaterThan(0);
        expect(width * columns).toBeLessThanOrEqual(plotWidth);
        expect(width * columns).toBeGreaterThanOrEqual(plotWidth * (1 - 1e-12));
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('fits every N in 0..15 exhaustively for common canvas widths', () => {
    for (const plotWidth of [1, 2, 3, 7, 100, 320, 640, 800, 1000, 1024, 1366, 1920, 2560, 3840, 0.1, 1 / 3]) {
      for (let n = 0; n <= 15; n += 1) {
        expect(columnWidthFor(n + 1, plotWidth) * (n + 1)).toBeLessThanOrEqual(plotWidth);
      }
    }
  });

  it('gives one full-width column for N = 0 and returns 0 for a degenerate plot', () => {
    expect(columnWidthFor(1, 640)).toBe(640);
    expect(columnWidthFor(16, 0)).toBe(0);
    expect(columnWidthFor(16, -5)).toBe(0);
    expect(columnWidthFor(16, Number.NaN)).toBe(0);
    expect(columnWidthFor(16, Number.POSITIVE_INFINITY)).toBe(0);
    expect(columnWidthFor(0, 640)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Property 34 (Waveform_Layout half)
// ---------------------------------------------------------------------------

describe('Feature: instrument-ui, Property 34: Pure layout determinism (Waveform_Layout half)', () => {
  /** **Validates: Requirements 9.14** */
  it('returns deeply equal layouts for repeated calls and for structurally equal fresh copies of the inputs', () => {
    fc.assert(
      fc.property(scenarioArb, ({ program, timeline, mapping }) => {
        const first = computeWaveformLayout(program, timeline, mapping);
        const second = computeWaveformLayout(program, timeline, mapping);
        expect(second).toEqual(first);
        expect(JSON.stringify(second)).toBe(JSON.stringify(first));

        const copyLayout = computeWaveformLayout(
          structuredClone(program),
          structuredClone(timeline),
          structuredClone(mapping),
        );
        expect(copyLayout).toEqual(first);
        expect(JSON.stringify(copyLayout)).toBe(JSON.stringify(first));
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /** **Validates: Requirements 9.14** */
  it('does not mutate its arguments and does not depend on earlier calls', () => {
    fc.assert(
      fc.property(scenarioArb, scenarioArb, (a, b) => {
        const before = JSON.stringify([a.program, a.timeline, a.mapping]);
        const alone = computeWaveformLayout(a.program, a.timeline, a.mapping);
        // An unrelated call in between must not change the result for `a`.
        computeWaveformLayout(b.program, b.timeline, b.mapping);
        const after = computeWaveformLayout(a.program, a.timeline, a.mapping);
        expect(after).toEqual(alone);
        expect(JSON.stringify([a.program, a.timeline, a.mapping])).toBe(before);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  describe.each(PRESET_REGISTRY.map((preset) => [preset.meta.id, preset] as const))(
    'preset %s',
    (id, preset) => {
      /** **Validates: Requirements 9.14** */
      it('is deterministic for both variants with the preset Plant_Mapping', () => {
        const mapping = plantMappingFor(id);
        const variants: readonly (readonly [Variant, Program])[] = [
          ['FAULTY', preset.faulty],
          ['FIXED', preset.fixed],
        ];
        for (const [variant, program] of variants) {
          fc.assert(
            fc.property(inputSequenceArbitrary(program, 0, 15), (inputs) => {
              const timeline: ActiveTimeline = {
                source: 'FUZZ',
                variant,
                steps: replayTrace(program, inputs),
              };
              const first = computeWaveformLayout(program, timeline, mapping);
              const second = computeWaveformLayout(program, timeline, mapping);
              expect(second).toEqual(first);
              expect(JSON.stringify(second)).toBe(JSON.stringify(first));
            }),
            { seed: SEED, numRuns: 50 },
          );
        }
      });
    },
  );
});
