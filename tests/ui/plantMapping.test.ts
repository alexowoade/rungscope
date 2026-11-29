/**
 * Plant_Mapping (`src/ui/plantMapping.ts`): required indicator names and Invariant tag coverage
 * for every Preset.
 */

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createInitialState } from '../../src/plc/index';
import type { Bit, PlcState } from '../../src/plc/index';
import { PRESET_REGISTRY } from '../../src/presets/index';
import {
  evaluateInvariant,
  formatTagRef,
  invariantTagRefs,
  replayTrace,
  verifyProgramBFS,
} from '../../src/verifier/index';
import type { Invariant } from '../../src/verifier/index';
import { PALETTE } from '../../src/ui/palette';
import {
  HAZARD_CLEAR_TEXT,
  HAZARD_DANGER_TEXT,
  PLANT_MAPPINGS,
  dangerTagsFor,
  hazardBannerContent,
  isViolatingCycle,
  plantIndicatorStates,
  plantIndicatorText,
  plantLabelFor,
  plantMappingFor,
  plantStateWord,
} from '../../src/ui/plantMapping';
import type { PlantIndicatorSpec } from '../../src/ui/plantMapping';
import { inputSequenceArbitrary, invariantArbitrary, validProgramArbitrary } from '../arbitraries';

/** Equipment names Requirement 5.2 requires per Preset id; the motor indicator is checked apart. */
const REQUIRED_LABELS: Readonly<Record<string, readonly string[]>> = {
  'dual-coil-conveyor-hazard': ['Safety Gate', 'Conveyor Motor'],
  'thermal-interlock-race': ['Over-Temp Sensor', 'Heater', 'Flow Valve'],
  'estop-timer-trap': ['E-Stop'],
};

describe('Plant_Mapping Preset coverage', () => {
  it('has exactly one mapping per Preset in the registry', () => {
    const presetIds = PRESET_REGISTRY.map((p) => p.meta.id).sort();
    expect(Object.keys(PLANT_MAPPINGS).sort()).toEqual(presetIds);
  });

  for (const preset of PRESET_REGISTRY) {
    const id = preset.meta.id;

    describe(id, () => {
      const mapping = plantMappingFor(id);
      const labels = mapping.map((spec) => spec.label);

      it('names the required plain-English indicators (Req 5.2)', () => {
        const required = REQUIRED_LABELS[id];
        expect(required, `no required labels declared for ${id}`).toBeDefined();
        for (const label of required ?? []) {
          expect(labels).toContain(label);
        }
      });

      it('has an indicator for every tag of invariantTagRefs (Req 5.3)', () => {
        const refs = invariantTagRefs(preset.invariant);
        expect(refs.length).toBeGreaterThan(0);
        for (const ref of refs) {
          const tag = formatTagRef(ref);
          const label = plantLabelFor(tag, mapping);
          expect(label, `no Plant_Indicator for tag ${tag}`).toBeDefined();
          expect(label).not.toBe('');
        }
      });

      it('has unique tags and non-empty labels', () => {
        const tags = mapping.map((spec) => spec.tag);
        expect(new Set(tags).size).toBe(tags.length);
        for (const label of labels) expect(label.trim()).not.toBe('');
      });
    });
  }

  it('the E-stop Preset has a motor indicator in addition to E-Stop (Req 5.2)', () => {
    const labels = plantMappingFor('estop-timer-trap').map((spec) => spec.label);
    expect(labels.some((label) => /motor/i.test(label))).toBe(true);
  });

  it('returns an empty mapping for an unknown Preset id', () => {
    expect(plantMappingFor('no-such-preset')).toEqual([]);
    expect(plantMappingFor('constructor')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Property 27: Plant indicator formatter reflects state and conveys it as text
// ---------------------------------------------------------------------------

const SEED_P27 = 27;
const NUM_RUNS_P27 = 200;

/** Tag pool; includes names that collide with Object.prototype members. */
const TAG_POOL = ['A', 'B', 'C', 'Guard', 'Motor', 'Timer.DN', 'constructor', 'toString'] as const;

/** Lowercase words cannot contain the uppercase marker "DANGER". */
const wordArb = fc.stringMatching(/^[a-z][a-z ]{0,9}$/);

function specArb(tag: string): fc.Arbitrary<PlantIndicatorSpec> {
  return fc
    .record({
      label: wordArb,
      kind: fc.constantFrom<'input' | 'bit'>('input', 'bit'),
      onWord: fc.option(wordArb, { nil: undefined }),
      offWord: fc.option(wordArb, { nil: undefined }),
    })
    .map(({ label, kind, onWord, offWord }): PlantIndicatorSpec => {
      const base = { tag, label, kind };
      return {
        ...base,
        ...(onWord === undefined ? {} : { onWord }),
        ...(offWord === undefined ? {} : { offWord }),
      };
    })
    .filter((spec) => plantStateWord(spec, 1) !== plantStateWord(spec, 0));
}

/** A Plant_Mapping with unique tags drawn from the pool, in arbitrary order. */
const mappingArb: fc.Arbitrary<readonly PlantIndicatorSpec[]> = fc
  .uniqueArray(fc.constantFrom(...TAG_POOL), { maxLength: TAG_POOL.length })
  .chain((tags) => fc.tuple(...tags.map(specArb)).map((specs) => specs as readonly PlantIndicatorSpec[]));

type Slot = 'input' | 'bit' | 'absent';

interface StateCase {
  readonly state: PlcState;
  /** The value the state holds for each pool tag; 0 for tags the state does not hold. */
  readonly expected: Readonly<Record<string, Bit>>;
}

/** A PlcState holding each pool tag in the input image, in the bits, or nowhere. */
const stateCaseArb: fc.Arbitrary<StateCase> = fc
  .tuple(
    ...TAG_POOL.map(() =>
      fc.tuple(fc.constantFrom<Slot>('input', 'bit', 'absent'), fc.constantFrom<Bit>(0, 1)),
    ),
  )
  .chain((slots) =>
    fc.nat(1000).map((scan): StateCase => {
      const inputImage: Record<string, Bit> = {};
      const bits: Record<string, Bit> = {};
      const expected: Record<string, Bit> = {};
      TAG_POOL.forEach((tag, i) => {
        const [slot, value] = slots[i] ?? ['absent', 0];
        expected[tag] = slot === 'absent' ? 0 : value;
        if (slot === 'input') inputImage[tag] = value;
        if (slot === 'bit') bits[tag] = value;
      });
      return { state: { inputImage, bits, timers: {}, scan }, expected };
    }),
  );

const dangerTagsArb: fc.Arbitrary<ReadonlySet<string>> = fc
  .subarray([...TAG_POOL, 'Unmapped_Tag'])
  .map((tags) => new Set(tags));

describe('Property 27: Plant indicator formatter reflects state and conveys it as text', () => {
  /**
   * **Validates: Requirements 5.1, 5.4, 5.6, 5.9**
   */
  it('returns one state per mapping entry with the state value and danger membership', () => {
    fc.assert(
      fc.property(mappingArb, stateCaseArb, dangerTagsArb, (mapping, { state, expected }, danger) => {
        const states = plantIndicatorStates(mapping, state, danger);
        expect(states).toHaveLength(mapping.length);
        mapping.forEach((spec, i) => {
          const entry = states[i];
          expect(entry?.spec).toBe(spec);
          expect(entry?.value).toBe(expected[spec.tag]);
          expect(entry?.danger).toBe(danger.has(spec.tag));
        });
      }),
      { seed: SEED_P27, numRuns: NUM_RUNS_P27 },
    );
  });

  /**
   * **Validates: Requirements 5.1, 5.9**
   */
  it('text carries the state word, and differs between value 1 and value 0', () => {
    fc.assert(
      fc.property(mappingArb, (mapping) => {
        for (const spec of mapping) {
          const on = plantIndicatorText({ spec, value: 1, danger: false });
          const off = plantIndicatorText({ spec, value: 0, danger: false });
          expect(on).toBe(plantStateWord(spec, 1));
          expect(off).toBe(plantStateWord(spec, 0));
          expect(on).not.toBe(off);
        }
      }),
      { seed: SEED_P27, numRuns: NUM_RUNS_P27 },
    );
  });

  /**
   * **Validates: Requirements 5.6, 5.9**
   */
  it('danger text differs from non-danger text and contains "DANGER" without relying on color', () => {
    fc.assert(
      fc.property(mappingArb, stateCaseArb, dangerTagsArb, (mapping, { state }, danger) => {
        for (const entry of plantIndicatorStates(mapping, state, danger)) {
          const text = plantIndicatorText(entry);
          const safeText = plantIndicatorText({ ...entry, danger: false });
          const dangerText = plantIndicatorText({ ...entry, danger: true });

          expect(dangerText).toContain(HAZARD_DANGER_TEXT);
          expect(dangerText).toContain(plantStateWord(entry.spec, entry.value));
          expect(safeText).not.toContain(HAZARD_DANGER_TEXT);
          expect(dangerText).not.toBe(safeText);
          expect(text).toBe(entry.danger ? dangerText : safeText);
        }
      }),
      { seed: SEED_P27, numRuns: NUM_RUNS_P27 },
    );
  });

  it('uses the default state words when a spec supplies none', () => {
    const input: PlantIndicatorSpec = { tag: 'A', label: 'Sensor', kind: 'input' };
    const bit: PlantIndicatorSpec = { tag: 'B', label: 'Lamp', kind: 'bit' };
    expect([plantStateWord(input, 1), plantStateWord(input, 0)]).toEqual(['ACTIVE', 'INACTIVE']);
    expect([plantStateWord(bit, 1), plantStateWord(bit, 0)]).toEqual(['ON', 'OFF']);
  });
});

// ---------------------------------------------------------------------------
// Property 28: Danger-iff-violation
// ---------------------------------------------------------------------------

const SEED_P28 = 28;
const NUM_RUNS_P28 = 150;

/** Every Cycle state of a timeline: the initial state (T=0), then one state per replayed step. */
function timelineStates(
  program: Parameters<typeof createInitialState>[0],
  inputs: Parameters<typeof replayTrace>[1],
): readonly PlcState[] {
  return [createInitialState(program), ...replayTrace(program, inputs).map((step) => step.state)];
}

/**
 * Asserts the banner and danger-tag contract for one state, comparing against a violation verdict
 * taken straight from `evaluateInvariant`.
 */
function expectDangerIffViolation(invariant: Invariant, state: PlcState, consequence: string): boolean {
  const violated = !evaluateInvariant(invariant, state);
  const banner = hazardBannerContent(invariant, state, consequence);
  const danger = dangerTagsFor(invariant, state);

  expect(isViolatingCycle(invariant, state)).toBe(violated);
  expect(banner.violating).toBe(violated);
  expect(banner.heading === HAZARD_DANGER_TEXT).toBe(violated);
  expect(banner.heading === HAZARD_CLEAR_TEXT).toBe(!violated);

  if (violated) {
    expect(banner.heading).toBe('DANGER');
    expect(banner.detail).toBe(consequence);
    expect(banner.color).toBe(PALETTE.fault);
    expect(banner.color.toLowerCase()).toBe('#ff3b30');
    const expectedTags = new Set(invariantTagRefs(invariant).map(formatTagRef));
    expect(danger).toEqual(expectedTags);
    expect(danger.size).toBeGreaterThan(0);
  } else {
    expect(banner.heading).toBe('NO HAZARD AT THIS CYCLE');
    expect(banner.detail).toBe('');
    expect(banner.color).toBe(PALETTE.phosphor);
    expect(danger.size).toBe(0);
  }
  return violated;
}

describe('Property 28: Danger-iff-violation', () => {
  /**
   * **Validates: Requirements 5.5, 5.6, 5.7, 5.8**
   */
  it('over random Programs, Invariants, and timelines the banner reads DANGER exactly when the Invariant fails', () => {
    let violatingCycles = 0;
    let safeCycles = 0;
    fc.assert(
      fc.property(
        validProgramArbitrary({ maxRungs: 4, maxInputs: 4, maxBits: 4 }).chain((program) =>
          fc.tuple(
            fc.constant(program),
            invariantArbitrary(program),
            inputSequenceArbitrary(program, 0, 8),
            fc.stringMatching(/^[A-Za-z][A-Za-z ]{0,19}$/),
          ),
        ),
        ([program, invariant, inputs, consequence]) => {
          for (const state of timelineStates(program, inputs)) {
            if (expectDangerIffViolation(invariant, state, consequence)) violatingCycles += 1;
            else safeCycles += 1;
          }
        },
      ),
      { seed: SEED_P28, numRuns: NUM_RUNS_P28 },
    );
    // Guard against a vacuous run: both branches of the iff must have been exercised.
    expect(violatingCycles).toBeGreaterThan(0);
    expect(safeCycles).toBeGreaterThan(0);
  });

  for (const preset of PRESET_REGISTRY) {
    for (const variant of ['faulty', 'fixed'] as const) {
      const program = preset[variant];

      /**
       * **Validates: Requirements 5.5, 5.6, 5.7, 5.8**
       */
      it(`${preset.meta.id} (${variant}): holds at every Cycle of random timelines`, () => {
        fc.assert(
          fc.property(inputSequenceArbitrary(program, 0, 12), (inputs) => {
            for (const state of timelineStates(program, inputs)) {
              expectDangerIffViolation(preset.invariant, state, preset.meta.consequence);
            }
          }),
          { seed: SEED_P28, numRuns: NUM_RUNS_P28 },
        );
      });

      it(`${preset.meta.id} (${variant}): holds at every Cycle of the model checker's trace`, () => {
        const result = verifyProgramBFS(program, preset.invariant);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const states = [createInitialState(program), ...result.trace.map((step) => step.state)];
        const violations = states.map((state) =>
          expectDangerIffViolation(preset.invariant, state, preset.meta.consequence),
        );
        if (result.receipt.verdict === 'VIOLATION') {
          // The counterexample ends in the violating cycle, so DANGER must show there.
          expect(violations[violations.length - 1]).toBe(true);
        } else {
          expect(violations.some(Boolean)).toBe(false);
        }
      });
    }
  }
});
