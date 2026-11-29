/**
 * Property tests for the Ladder_Renderer pure helpers (src/ui/ladderRenderer.ts).
 *
 * Property 36 (task 27.2): selected cycle reads the correct trace step.
 * Property 37 (task 27.3): energization color mapping.
 * Property 38 (task 27.4): blame highlighting.
 * Property 39 (task 27.5): accessible ladder summary.
 * Later properties append below, reusing the shared arbitraries.
 */

import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInitialState, stepScanCycle } from '../../src/plc/index';
import type {
  ContactTrace,
  OutputTrace,
  PlcState,
  Program,
  RungTraceEntry,
  RungTraceSnapshot,
} from '../../src/plc/index';
import { PRESET_REGISTRY } from '../../src/presets/index';
import { verifyProgramBFS } from '../../src/verifier/index';
import type { BlameEntry, BlameReport, TraceStep } from '../../src/verifier/index';
import {
  LADDER_FALLBACK_MESSAGE,
  accessibleSummary,
  contactColor,
  drawLadder,
  isBlamedContact,
  isBlamedRung,
  outputColor,
  prepareLadderCanvas,
  railColor,
  snapshotForCycle,
  wireIsPowered,
  wireLadderHover,
} from '../../src/ui/ladderRenderer';
import type { LadderHoverContext } from '../../src/ui/ladderRenderer';
import { computeLadderLayout, estimateTextWidth } from '../../src/ui/ladderLayout';
import type { LadderLayout, SymbolBox } from '../../src/ui/ladderLayout';
import { plantMappingFor } from '../../src/ui/plantMapping';
import type { PlantMapping } from '../../src/ui/plantMapping';
import { PALETTE } from '../../src/ui/palette';
import type { ActiveTimeline } from '../../src/ui/session';

/** Fixed seed so a failure is reproducible. */
const SEED = 3627;
const NUM_RUNS = 200;

// ---------------------------------------------------------------------------
// Shared arbitraries
// ---------------------------------------------------------------------------

const rungEntryArb = (index: number): fc.Arbitrary<RungTraceEntry> =>
  fc.record({
    index: fc.constant(index),
    id: fc.constant(`rung${index}`),
    condition: fc.boolean(),
    contacts: fc.constant([]),
    outputs: fc.constant([]),
  });

const snapshotArb: fc.Arbitrary<RungTraceSnapshot> = fc
  .integer({ min: 0, max: 4 })
  .chain((rungCount) =>
    fc.record({
      scan: fc.integer({ min: 1, max: 1_000_000 }),
      rungs: fc.tuple(...Array.from({ length: rungCount }, (_, i) => rungEntryArb(i))),
    }),
  );

function stateAt(scan: number): PlcState {
  return { inputImage: {}, bits: {}, timers: {}, scan };
}

const traceStepArb: fc.Arbitrary<TraceStep> = snapshotArb.map((snapshot) => ({
  input: {},
  state: stateAt(snapshot.scan),
  snapshot,
}));

/** Active_Timelines of length N in 0..12, any source and variant. */
const timelineArb: fc.Arbitrary<ActiveTimeline> = fc.record({
  source: fc.constantFrom('NONE', 'BFS', 'FUZZ', 'FIXED_REPLAY'),
  variant: fc.constantFrom('FAULTY', 'FIXED'),
  steps: fc.array(traceStepArb, { minLength: 0, maxLength: 12 }),
});

// ---------------------------------------------------------------------------
// Property 36
// ---------------------------------------------------------------------------

describe('Property 36: Selected cycle reads the correct trace step', () => {
  /**
   * **Validates: Requirements 7.1**
   */
  it('for every k in 1..N, snapshotForCycle returns steps[k-1].snapshot', () => {
    const timelineWithCycleArb = timelineArb
      .filter((t) => t.steps.length >= 1)
      .chain((timeline) =>
        fc.record({
          timeline: fc.constant(timeline),
          k: fc.integer({ min: 1, max: timeline.steps.length }),
        }),
      );

    fc.assert(
      fc.property(timelineWithCycleArb, ({ timeline, k }) => {
        const step = timeline.steps[k - 1];
        expect(step).toBeDefined();
        expect(snapshotForCycle(timeline, k)).toBe(step?.snapshot);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 7.1**
   */
  it('T=0 and out-of-range or non-integer cycles have no snapshot', () => {
    fc.assert(
      fc.property(
        timelineArb,
        fc.oneof(
          fc.integer({ min: -50, max: 0 }),
          fc.integer({ min: 13, max: 100 }),
          fc.double({ noInteger: true, noNaN: false, noDefaultInfinity: false }),
        ),
        (timeline, k) => {
          fc.pre(!(Number.isInteger(k) && k >= 1 && k <= timeline.steps.length));
          expect(snapshotForCycle(timeline, k)).toBeUndefined();
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 37
// ---------------------------------------------------------------------------

const bitArb: fc.Arbitrary<0 | 1> = fc.constantFrom(0, 1);

const contactTraceArb: fc.Arbitrary<ContactTrace> = fc.record({
  kind: fc.constantFrom('XIC', 'XIO'),
  ref: fc.constant({ sort: 'tag', name: 'X' } as const),
  bitValue: bitArb,
  energized: fc.boolean(),
});

const timerSnapshotArb = fc.record({
  EN: bitArb,
  TT: bitArb,
  DN: bitArb,
  acc: fc.integer({ min: 0, max: 100 }),
});

const outputTraceArb: fc.Arbitrary<OutputTrace> = fc.oneof(
  fc.record({
    op: fc.constantFrom('OTE', 'OTL', 'OTU'),
    target: fc.constant('Y'),
    before: fc.record({ bit: bitArb }),
    after: fc.record({ bit: bitArb }),
  }),
  fc.record({
    op: fc.constant('TON' as const),
    target: fc.constant('T1'),
    before: timerSnapshotArb,
    after: timerSnapshotArb,
  }),
);

/** Contact lists of 0..6 entries; wire indices reach past the end to cover out-of-range. */
const contactsArb = fc.array(contactTraceArb, { minLength: 0, maxLength: 6 });
const indexListArb = fc.array(fc.integer({ min: 0, max: 8 }), { maxLength: 5 });
const anyOfArb = fc.option(fc.array(indexListArb, { maxLength: 4 }), { nil: undefined });

/** Independent reference: a contact index is energized only if it names an energized contact. */
function refWirePowered(
  contacts: readonly ContactTrace[],
  deps: readonly number[],
  anyOf: readonly (readonly number[])[] | undefined,
): boolean {
  const on = (i: number): boolean => i >= 0 && i < contacts.length && contacts[i]!.energized;
  let allDeps = true;
  for (const d of deps) allDeps = allDeps && on(d);
  if (!allDeps) return false;
  if (anyOf === undefined) return true;
  let anyAlt = false;
  for (const alt of anyOf) {
    let all = true;
    for (const i of alt) all = all && on(i);
    anyAlt = anyAlt || all;
  }
  return anyAlt;
}

describe('Property 37: Energization color mapping', () => {
  /**
   * **Validates: Requirements 7.3**
   */
  it('contactColor is phosphor green exactly when energized, dim green otherwise', () => {
    fc.assert(
      fc.property(contactTraceArb, (trace) => {
        const color = contactColor(trace.energized);
        expect(color === PALETTE.phosphor).toBe(trace.energized);
        expect(color).toBe(trace.energized ? '#39ff14' : '#1f8f3a');
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 7.4**
   */
  it('wireIsPowered matches the reference for any contacts, dependencies, and optional dependsOnAnyOf', () => {
    fc.assert(
      fc.property(contactsArb, indexListArb, anyOfArb, (contacts, deps, anyOf) => {
        expect(wireIsPowered(contacts, deps, anyOf)).toBe(refWirePowered(contacts, deps, anyOf));
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 7.4**
   */
  it('without dependsOnAnyOf, a wire is powered exactly when every listed contact is energized', () => {
    fc.assert(
      fc.property(
        contactsArb.filter((c) => c.length > 0),
        fc.array(fc.nat(), { maxLength: 5 }),
        (contacts, rawDeps) => {
          const deps = rawDeps.map((d) => d % contacts.length);
          const expected = deps.every((d) => contacts[d]?.energized === true);
          expect(wireIsPowered(contacts, deps)).toBe(expected);
          expect(wireIsPowered(contacts, deps, undefined)).toBe(expected);
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 7.4**
   */
  it('dependsOnAnyOf edge cases: empty list never powers, empty alternative always satisfied, absent contact is not energized', () => {
    fc.assert(
      fc.property(contactsArb, (contacts) => {
        const allOn = contacts.map((c) => ({ ...c, energized: true }));
        // No dependencies and no alternatives: an empty OR is false.
        expect(wireIsPowered(allOn, [], [])).toBe(false);
        // An empty alternative is vacuously satisfied.
        expect(wireIsPowered(contacts, [], [[]])).toBe(true);
        // No dependencies and absent dependsOnAnyOf: vacuously powered.
        expect(wireIsPowered(contacts, [])).toBe(true);
        // An index past the end never counts as energized.
        expect(wireIsPowered(allOn, [allOn.length])).toBe(false);
        expect(wireIsPowered(allOn, [], [[allOn.length]])).toBe(false);
        // Everything energized satisfies any in-range dependency set.
        const inRange = allOn.map((_, i) => i);
        expect(wireIsPowered(allOn, inRange, [inRange])).toBe(true);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 7.4**
   */
  it('de-energizing one required contact unpowers the wire, and one alternative suffices', () => {
    fc.assert(
      fc.property(
        fc.array(fc.constant(true), { minLength: 1, maxLength: 6 }),
        fc.nat(),
        fc.nat(),
        (flags, a, b) => {
          const n = flags.length;
          const make = (energized: readonly boolean[]): ContactTrace[] =>
            energized.map((e) => ({
              kind: 'XIC',
              ref: { sort: 'tag', name: 'X' },
              bitValue: e ? 1 : 0,
              energized: e,
            }));
          const off = a % n;
          const altOn = b % n;
          const mask = flags.map((_, i) => i !== off);
          // Required dependency de-energized: never powered, even if an alternative is satisfied.
          expect(wireIsPowered(make(mask), [off], undefined)).toBe(false);
          expect(wireIsPowered(make(mask), [off], [[]])).toBe(false);
          // Only one alternative has to be fully energized.
          const only = flags.map((_, i) => i === altOn);
          const alts = flags.map((_, i) => [i]);
          expect(wireIsPowered(make(only), [], alts)).toBe(true);
          expect(wireIsPowered(make(flags.map(() => false)), [], alts)).toBe(false);
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 7.5**
   */
  it('railColor is phosphor green exactly when the rung condition is true', () => {
    fc.assert(
      fc.property(rungEntryArb(0), (entry) => {
        const color = railColor(entry.condition);
        expect(color === PALETTE.phosphor).toBe(entry.condition);
        expect(color === PALETTE.dimPhosphor).toBe(!entry.condition);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 7.6**
   */
  it('outputColor: OTE follows after.bit, OTL/OTU follow the rung condition, TON follows after.EN', () => {
    fc.assert(
      fc.property(outputTraceArb, fc.boolean(), (output, condition) => {
        let expectedOn: boolean;
        if (output.op === 'TON') {
          expectedOn = output.after.EN === 1;
        } else if (output.op === 'OTE') {
          expectedOn = output.after.bit === 1;
        } else {
          expectedOn = condition;
        }
        const color = outputColor(output, condition);
        expect(color === PALETTE.phosphor).toBe(expectedOn);
        expect(color === PALETTE.phosphor || color === PALETTE.dimPhosphor).toBe(true);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 7.6**
   */
  it('outputColor ignores fields it does not own (before-snapshots, DN/TT/acc, and the condition for OTE/TON)', () => {
    fc.assert(
      fc.property(outputTraceArb, outputTraceArb, fc.boolean(), fc.boolean(), (a, b, c1, c2) => {
        if (a.op === 'OTE' && b.op === 'OTE' && a.after.bit === b.after.bit) {
          expect(outputColor(a, c1)).toBe(outputColor(b, c2));
        }
        if (a.op === 'TON' && b.op === 'TON' && a.after.EN === b.after.EN) {
          expect(outputColor(a, c1)).toBe(outputColor(b, c2));
        }
        if ((a.op === 'OTL' || a.op === 'OTU') && (b.op === 'OTL' || b.op === 'OTU')) {
          expect(outputColor(a, c1)).toBe(outputColor(b, c1));
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 7.3, 7.4, 7.5, 7.6**
   */
  it('helpers are pure: repeated calls agree and inputs are not mutated', () => {
    fc.assert(
      fc.property(contactsArb, indexListArb, anyOfArb, outputTraceArb, fc.boolean(), (contacts, deps, anyOf, output, cond) => {
        const snapshot = JSON.stringify([contacts, deps, anyOf ?? null, output]);
        expect(wireIsPowered(contacts, deps, anyOf)).toBe(wireIsPowered(contacts, deps, anyOf));
        expect(outputColor(output, cond)).toBe(outputColor(output, cond));
        expect(railColor(cond)).toBe(railColor(cond));
        expect(contactColor(cond)).toBe(contactColor(cond));
        expect(JSON.stringify([contacts, deps, anyOf ?? null, output])).toBe(snapshot);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 38
// ---------------------------------------------------------------------------

/** Rung indices reach -1 (INPUT entries) and past the largest generated index. */
const MAX_BLAME_RUNG = 5;

const blameEntryArb: fc.Arbitrary<BlameEntry> = fc
  .record({
    scan: fc.integer({ min: 1, max: 20 }),
    rungIndex: fc.integer({ min: -1, max: MAX_BLAME_RUNG }),
    op: fc.constantFrom('INPUT', 'OTE', 'OTL', 'OTU', 'TON'),
    tag: fc.constantFrom('A', 'B', 'Motor'),
    value: bitArb,
    contacts: fc.array(contactTraceArb, { minLength: 0, maxLength: 4 }),
  })
  .map(
    ({ scan, rungIndex, op, tag, value, contacts }): BlameEntry => ({
      scan,
      rungIndex,
      rungId: rungIndex >= 0 ? `rung${rungIndex}` : '',
      op,
      tag,
      value,
      // INPUT entries carry no contact telemetry.
      contacts: rungIndex >= 0 ? contacts : [],
      sentence: `${tag} is ${value}`,
    }),
  );

const blameReportArb: fc.Arbitrary<BlameReport> = fc.record({
  entries: fc.array(blameEntryArb, { minLength: 0, maxLength: 6 }),
  summary: fc.constant('summary'),
});

/** Query indices that include negatives and values past every generated rung/contact. */
const rungQueryArb = fc.integer({ min: -2, max: MAX_BLAME_RUNG + 2 });
const contactQueryArb = fc.integer({ min: -2, max: 6 });

describe('Property 38: Blame highlighting marks exactly the named rungs and contacts', () => {
  /**
   * **Validates: Requirements 7.8**
   */
  it('isBlamedRung is true exactly when some entry names that rung index (>= 0)', () => {
    fc.assert(
      fc.property(blameReportArb, rungQueryArb, (blame, rung) => {
        let named = false;
        for (const e of blame.entries) {
          if (e.rungIndex >= 0 && e.rungIndex === rung) named = true;
        }
        expect(isBlamedRung(rung, blame)).toBe(named);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 7.8**
   */
  it('every rung named by an entry is blamed; INPUT (-1) entries and negative indices never are', () => {
    fc.assert(
      fc.property(blameReportArb, (blame) => {
        for (const e of blame.entries) {
          if (e.rungIndex >= 0) expect(isBlamedRung(e.rungIndex, blame)).toBe(true);
        }
        expect(isBlamedRung(-1, blame)).toBe(false);
        expect(isBlamedRung(-2, blame)).toBe(false);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 7.9**
   */
  it('isBlamedContact is true exactly when an entry for that rung lists that contact index', () => {
    fc.assert(
      fc.property(blameReportArb, rungQueryArb, contactQueryArb, (blame, rung, contact) => {
        let listed = false;
        for (const e of blame.entries) {
          if (e.rungIndex === rung && e.rungIndex >= 0 && contact >= 0 && contact < e.contacts.length) {
            listed = true;
          }
        }
        expect(isBlamedContact(rung, contact, blame)).toBe(listed);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 7.8, 7.9**
   */
  it('a blamed contact implies a blamed rung, and entries for other rungs never blame a contact', () => {
    fc.assert(
      fc.property(blameReportArb, rungQueryArb, contactQueryArb, (blame, rung, contact) => {
        if (isBlamedContact(rung, contact, blame)) {
          expect(isBlamedRung(rung, blame)).toBe(true);
        }
        // Dropping every entry that names `rung` must clear both answers for it.
        const others: BlameReport = {
          ...blame,
          entries: blame.entries.filter((e) => e.rungIndex !== rung),
        };
        expect(isBlamedRung(rung, others)).toBe(false);
        expect(isBlamedContact(rung, contact, others)).toBe(false);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 7.8, 7.9**
   */
  it('without a Blame_Report nothing is highlighted', () => {
    fc.assert(
      fc.property(rungQueryArb, contactQueryArb, (rung, contact) => {
        expect(isBlamedRung(rung, undefined)).toBe(false);
        expect(isBlamedContact(rung, contact, undefined)).toBe(false);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 7.8, 7.9**
   */
  it('helpers are pure: repeated calls agree and the report is not mutated', () => {
    fc.assert(
      fc.property(blameReportArb, rungQueryArb, contactQueryArb, (blame, rung, contact) => {
        const before = JSON.stringify(blame);
        expect(isBlamedRung(rung, blame)).toBe(isBlamedRung(rung, blame));
        expect(isBlamedContact(rung, contact, blame)).toBe(isBlamedContact(rung, contact, blame));
        expect(JSON.stringify(blame)).toBe(before);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 7.8, 7.9**
   */
  it('on the real engine Blame_Report of each faulty Preset, highlights match the report entries', () => {
    for (const preset of PRESET_REGISTRY) {
      const result = verifyProgramBFS(preset.faulty, preset.invariant);
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.blame).toBeDefined();
      const blame = result.blame;
      if (blame === undefined) continue;
      expect(blame.entries.length).toBeGreaterThan(0);

      const rungCount = preset.faulty.rungs.length;
      for (let r = -1; r <= rungCount; r++) {
        const expected = blame.entries.some((e) => e.rungIndex >= 0 && e.rungIndex === r);
        expect(isBlamedRung(r, blame)).toBe(expected);
        for (let c = 0; c <= 6; c++) {
          const listed = blame.entries.some(
            (e) => e.rungIndex >= 0 && e.rungIndex === r && c < e.contacts.length,
          );
          expect(isBlamedContact(r, c, blame)).toBe(listed);
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Property 39
// ---------------------------------------------------------------------------

/** Rung ids that are unique within a program, drawn from a small identifier alphabet. */
const rungIdsArb = fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9_]{0,7}$/), {
  minLength: 0,
  maxLength: 6,
});

/** Timelines whose rungs have unique ids and independently random conditions at every step. */
const summaryTimelineArb: fc.Arbitrary<ActiveTimeline> = rungIdsArb.chain((ids) =>
  fc.record({
    source: fc.constantFrom('NONE', 'BFS', 'FUZZ', 'FIXED_REPLAY'),
    variant: fc.constantFrom('FAULTY', 'FIXED'),
    steps: fc.array(
      fc
        .array(fc.boolean(), { minLength: ids.length, maxLength: ids.length })
        .map((conditions): TraceStep => {
          const snapshot: RungTraceSnapshot = {
            scan: 1,
            rungs: ids.map((id, index) => ({
              index,
              id,
              condition: conditions[index] === true,
              contacts: [],
              outputs: [],
            })),
          };
          return { input: {}, state: stateAt(1), snapshot };
        }),
      { minLength: 0, maxLength: 12 },
    ),
  }),
);

/** Selected_Cycle in 0..N, plus a few values past N that a stale UI could still pass in. */
const summaryCaseArb = summaryTimelineArb.chain((timeline) =>
  fc.record({
    timeline: fc.constant(timeline),
    k: fc.integer({ min: 0, max: timeline.steps.length + 2 }),
  }),
);

/** The ids listed after "Energized rungs:" (empty when the text says "none"). */
function listedEnergizedIds(summary: string): string[] {
  const match = /Energized rungs: (.*)\.$/.exec(summary);
  expect(match).not.toBeNull();
  const body = match?.[1] ?? '';
  return body === 'none' ? [] : body.split(', ');
}

describe('Property 39: Accessible ladder summary content', () => {
  /**
   * **Validates: Requirements 7.11**
   */
  it('names the Selected_Cycle, the total cycle count N, and the ids of every energized rung', () => {
    fc.assert(
      fc.property(summaryCaseArb, ({ timeline, k }) => {
        const summary = accessibleSummary(timeline, k);
        expect(summary).toContain(`T=${k}`);
        expect(summary).toContain(`of ${timeline.steps.length} cycles`);

        const snapshot = snapshotForCycle(timeline, k);
        const expected = (snapshot?.rungs ?? []).filter((r) => r.condition).map((r) => r.id);
        for (const id of expected) {
          expect(summary).toContain(id);
        }
        // The listed ids are exactly the energized rungs, in rung order (no extras).
        expect(listedEnergizedIds(summary)).toEqual(expected);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 7.11**
   */
  it('T=0 and cycles outside 1..N report no energized rungs but still name T and N', () => {
    fc.assert(
      fc.property(summaryTimelineArb, fc.integer({ min: -5, max: 20 }), (timeline, k) => {
        fc.pre(k < 1 || k > timeline.steps.length);
        const summary = accessibleSummary(timeline, k);
        expect(summary).toContain(`T=${k}`);
        expect(summary).toContain(`of ${timeline.steps.length} cycles`);
        expect(listedEnergizedIds(summary)).toEqual([]);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  /**
   * **Validates: Requirements 7.11**
   */
  it('is deterministic and does not mutate the timeline', () => {
    fc.assert(
      fc.property(summaryCaseArb, ({ timeline, k }) => {
        const before = JSON.stringify(timeline);
        expect(accessibleSummary(timeline, k)).toBe(accessibleSummary(timeline, k));
        expect(JSON.stringify(timeline)).toBe(before);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Task 27.6: unit tests for drawLadder, prepareLadderCanvas, and hover wiring
// ---------------------------------------------------------------------------

/**
 * Three rungs: a coil on two contacts, a TON enabled by that coil, and a latch on the timer's DN.
 * Driven with the real engine, so every snapshot below is genuine `stepScanCycle` telemetry.
 */
const DRAW_PROGRAM: Program = {
  inputs: ['Start', 'Guard'],
  bits: ['Motor', 'Lamp'],
  timers: [{ name: 'T1', preset: 3 }],
  rungs: [
    {
      id: 'run',
      network: {
        path: {
          elements: [
            { type: 'contact', contact: { kind: 'XIC', ref: { sort: 'tag', name: 'Start' } } },
            { type: 'contact', contact: { kind: 'XIO', ref: { sort: 'tag', name: 'Guard' } } },
          ],
        },
      },
      outputs: [{ op: 'OTE', target: 'Motor' }],
    },
    {
      id: 'delay',
      network: {
        path: {
          elements: [
            { type: 'contact', contact: { kind: 'XIC', ref: { sort: 'tag', name: 'Motor' } } },
          ],
        },
      },
      outputs: [{ op: 'TON', timer: 'T1' }],
    },
    {
      id: 'lamp',
      network: {
        path: {
          elements: [
            {
              type: 'contact',
              contact: { kind: 'XIC', ref: { sort: 'timer', name: 'T1', status: 'DN' } },
            },
          ],
        },
      },
      outputs: [{ op: 'OTL', target: 'Lamp' }],
    },
  ],
};

const DRAW_LAYOUT: LadderLayout = computeLadderLayout(DRAW_PROGRAM);
const INITIAL_STATE: PlcState = createInitialState(DRAW_PROGRAM);
/** Start=1, Guard=0: rungs 0 and 1 energize, T1 has ACC=1 of 3, rung 2 stays dark. */
const CYCLE_1 = stepScanCycle(DRAW_PROGRAM, INITIAL_STATE, { Start: 1, Guard: 0 });

interface RecordedRect {
  readonly x: number;
  readonly y: number;
  readonly color: string;
}

interface RecordedText {
  readonly text: string;
  readonly color: string;
  readonly x: number;
  readonly y: number;
}

/** A 2D context that records what was drawn and with which color; no pixels are produced. */
class RecordingContext {
  fillStyle = '';
  strokeStyle = '';
  lineWidth = 1;
  font = '';
  textAlign = '';
  textBaseline = '';
  shadowColor = '';
  shadowBlur = 0;
  readonly transforms: number[][] = [];
  readonly strokeRects: RecordedRect[] = [];
  readonly texts: RecordedText[] = [];
  /** One entry per stroked path: color, line width, and endpoints. */
  readonly lines: { color: string; width: number; x1: number; y1: number; x2: number; y2: number }[] =
    [];
  private pen = { x: 0, y: 0 };
  private target = { x: 0, y: 0 };

  setTransform(...args: number[]): void {
    this.transforms.push(args);
  }
  fillRect(): void {}
  strokeRect(x: number, y: number): void {
    this.strokeRects.push({ x, y, color: this.strokeStyle });
  }
  beginPath(): void {}
  moveTo(x: number, y: number): void {
    this.pen = { x, y };
  }
  lineTo(x: number, y: number): void {
    this.target = { x, y };
  }
  stroke(): void {
    this.lines.push({
      color: this.strokeStyle,
      width: this.lineWidth,
      x1: this.pen.x,
      y1: this.pen.y,
      x2: this.target.x,
      y2: this.target.y,
    });
  }
  measureText(text: string): { width: number } {
    return { width: text.length * 4 };
  }
  fillText(text: string, x: number, y: number): void {
    this.texts.push({ text, color: this.fillStyle, x, y });
  }
}

function draw(
  snapshot: RungTraceSnapshot | undefined,
  blame?: BlameReport,
  dpr?: number,
): RecordingContext {
  const rec = new RecordingContext();
  drawLadder(
    rec as unknown as CanvasRenderingContext2D,
    DRAW_LAYOUT,
    DRAW_PROGRAM,
    snapshot,
    blame,
    dpr === undefined ? {} : { dpr },
  );
  return rec;
}

function allBoxes(): SymbolBox[] {
  return DRAW_LAYOUT.rungs.flatMap((r) => [...r.symbolBoxes]);
}

function boxOutlineColor(rec: RecordingContext, box: SymbolBox): string | undefined {
  return rec.strokeRects.find((r) => r.x === box.x && r.y === box.y)?.color;
}

function rungBox(rung: number, kind: 'contact' | 'output', index: number): SymbolBox {
  const box = DRAW_LAYOUT.rungs[rung]?.symbolBoxes.filter((b) => b.kind === kind)[index];
  if (box === undefined) throw new Error(`no ${kind} ${index} on rung ${rung}`);
  return box;
}

function rightRailColors(rec: RecordingContext): string[] {
  return DRAW_LAYOUT.rungs.map(
    (rung) =>
      rec.lines.find((l) => l.x1 === DRAW_LAYOUT.rightRailX && l.y1 === rung.y)?.color ?? 'missing',
  );
}

function textColor(rec: RecordingContext, text: string): string | undefined {
  return rec.texts.find((t) => t.text === text)?.color;
}

describe('drawLadder', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('scales the context by the device pixel ratio before drawing (Req 6.12)', () => {
    expect(draw(undefined, undefined, 2).transforms[0]).toEqual([2, 0, 0, 2, 0, 0]);
    expect(draw(undefined).transforms[0]).toEqual([1, 0, 0, 1, 0, 0]);
  });

  it('T=0 draws every box, wire, right rail, and label de-energized, with the left rail lit (Req 7.2)', () => {
    const rec = draw(undefined);

    for (const box of allBoxes()) {
      expect(boxOutlineColor(rec, box)).toBe(PALETTE.dimPhosphor);
    }
    expect(rightRailColors(rec)).toEqual(DRAW_LAYOUT.rungs.map(() => PALETTE.dimPhosphor));
    for (const rung of DRAW_LAYOUT.rungs) {
      for (const wire of rung.wires) {
        const stroked = rec.lines.find(
          (l) => l.x1 === wire.x1 && l.y1 === wire.y1 && l.x2 === wire.x2 && l.y2 === wire.y2,
        );
        expect(stroked?.color).toBe(PALETTE.dimPhosphor);
      }
    }
    // The only phosphor-green strokes are the left rail.
    const lit = rec.lines.filter((l) => l.color === PALETTE.phosphor);
    expect(lit).toHaveLength(1);
    expect(lit[0]?.x1).toBe(DRAW_LAYOUT.leftRailX);
    expect(lit[0]?.x2).toBe(DRAW_LAYOUT.leftRailX);
    // No text is drawn in phosphor green, and the timer reads ACC 0.
    expect(rec.texts.every((t) => t.color === PALETTE.dimPhosphor)).toBe(true);
    expect(rec.texts.map((t) => t.text)).toContain('ACC 0 PRE 3');
  });

  it('colors boxes, rails, and labels from the selected cycle trace (Req 7.3, 7.5, 7.6)', () => {
    const snapshot = CYCLE_1.snapshot;
    // Sanity-check the engine facts this test relies on.
    expect(snapshot.rungs.map((r) => r.condition)).toEqual([true, true, false]);

    const rec = draw(snapshot);

    expect(boxOutlineColor(rec, rungBox(0, 'contact', 0))).toBe(PALETTE.phosphor);
    expect(boxOutlineColor(rec, rungBox(0, 'contact', 1))).toBe(PALETTE.phosphor);
    expect(boxOutlineColor(rec, rungBox(0, 'output', 0))).toBe(PALETTE.phosphor);
    expect(boxOutlineColor(rec, rungBox(1, 'output', 0))).toBe(PALETTE.phosphor); // TON, EN=1
    expect(boxOutlineColor(rec, rungBox(2, 'contact', 0))).toBe(PALETTE.dimPhosphor);
    expect(boxOutlineColor(rec, rungBox(2, 'output', 0))).toBe(PALETTE.dimPhosphor);

    expect(rightRailColors(rec)).toEqual([PALETTE.phosphor, PALETTE.phosphor, PALETTE.dimPhosphor]);
    expect(textColor(rec, 'R0')).toBe(PALETTE.phosphor);
    expect(textColor(rec, 'R2')).toBe(PALETTE.dimPhosphor);
  });

  it('draws a de-energized contact dim even when its rung is energized (Req 7.3)', () => {
    // Guard=1 opens the XIO, so rung 0 is dark while its XIC contact (Start=1) stays lit.
    const result = stepScanCycle(DRAW_PROGRAM, INITIAL_STATE, { Start: 1, Guard: 1 });
    const rec = draw(result.snapshot);
    expect(boxOutlineColor(rec, rungBox(0, 'contact', 0))).toBe(PALETTE.phosphor);
    expect(boxOutlineColor(rec, rungBox(0, 'contact', 1))).toBe(PALETTE.dimPhosphor);
    expect(boxOutlineColor(rec, rungBox(0, 'output', 0))).toBe(PALETTE.dimPhosphor);
  });

  it('draws blamed rung labels, output coils, and listed contacts in fault red (Req 7.8, 7.9)', () => {
    const rung0 = CYCLE_1.snapshot.rungs[0];
    if (rung0 === undefined) throw new Error('missing rung 0');
    const blame: BlameReport = {
      entries: [
        {
          scan: 1,
          rungIndex: 0,
          rungId: 'run',
          op: 'OTE',
          tag: 'Motor',
          value: 1,
          // Only the first contact is listed, so the second one stays green.
          contacts: rung0.contacts.slice(0, 1),
          sentence: 'Motor is 1',
        },
      ],
      summary: 'Motor energized by rung 0',
    };

    const rec = draw(CYCLE_1.snapshot, blame);

    expect(textColor(rec, 'R0')).toBe(PALETTE.fault);
    expect(boxOutlineColor(rec, rungBox(0, 'output', 0))).toBe(PALETTE.fault);
    expect(boxOutlineColor(rec, rungBox(0, 'contact', 0))).toBe(PALETTE.fault);
    expect(boxOutlineColor(rec, rungBox(0, 'contact', 1))).toBe(PALETTE.phosphor);
    // Unnamed rungs keep their energization colors.
    expect(textColor(rec, 'R1')).toBe(PALETTE.phosphor);
    expect(boxOutlineColor(rec, rungBox(1, 'output', 0))).toBe(PALETTE.phosphor);
    expect(boxOutlineColor(rec, rungBox(2, 'contact', 0))).toBe(PALETTE.dimPhosphor);
  });

  it('does not use fault red when no Blame_Report is passed', () => {
    const rec = draw(CYCLE_1.snapshot);
    expect(rec.strokeRects.every((r) => r.color !== PALETTE.fault)).toBe(true);
    expect(rec.texts.every((t) => t.color !== PALETTE.fault)).toBe(true);
  });

  it('writes mnemonics, tag labels, rung ids, plain-English sub-labels, and TON ACC/PRE text (Req 6.4-6.7)', () => {
    const texts = draw(CYCLE_1.snapshot).texts.map((t) => t.text);

    for (const expected of [
      '][', // XIC
      ']/[', // XIO
      '( )', // OTE
      '(L)', // OTL
      'TON T1',
      'ACC 1 PRE 3',
      'R0',
      'run',
      'delay',
      'lamp',
      'if Start ON',
      'if Guard OFF',
    ]) {
      expect(texts).toContain(expected);
    }
  });

  it('shows ACC from the selected cycle trace and PRE from the timer declaration (Req 7.7)', () => {
    const second = stepScanCycle(DRAW_PROGRAM, CYCLE_1.nextState, { Start: 1, Guard: 0 });
    expect(draw(CYCLE_1.snapshot).texts.map((t) => t.text)).toContain('ACC 1 PRE 3');
    expect(draw(second.snapshot).texts.map((t) => t.text)).toContain('ACC 2 PRE 3');
  });

  it('completes the whole redraw synchronously without scheduling an animation frame (Req 7.10)', () => {
    const raf = vi.fn();
    vi.stubGlobal('requestAnimationFrame', raf);
    const rec = draw(CYCLE_1.snapshot);
    // Everything for the new cycle is already recorded when drawLadder returns.
    expect(rec.strokeRects).toHaveLength(allBoxes().length);
    expect(raf).not.toHaveBeenCalled();
  });

  it('draws the same calls for the same inputs (deterministic)', () => {
    const a = draw(CYCLE_1.snapshot, undefined, 2);
    const b = draw(CYCLE_1.snapshot, undefined, 2);
    expect(b.texts).toEqual(a.texts);
    expect(b.strokeRects).toEqual(a.strokeRects);
    expect(b.lines).toEqual(a.lines);
  });
});

describe('prepareLadderCanvas', () => {
  interface FakeCanvas {
    width: number;
    height: number;
    style: { width: string; height: string };
    getContext: (id: string) => unknown;
  }

  function fakeCanvas(context: unknown): FakeCanvas {
    return { width: 0, height: 0, style: { width: '', height: '' }, getContext: () => context };
  }

  it('sizes the backing store by dpr, fixes the CSS size, and returns the 2D context (Req 6.12)', () => {
    const context = new RecordingContext();
    const canvas = fakeCanvas(context);
    const result = prepareLadderCanvas(
      canvas as unknown as HTMLCanvasElement,
      DRAW_LAYOUT,
      1.5,
    );
    expect(result).toBe(context);
    expect(canvas.width).toBe(Math.round(DRAW_LAYOUT.width * 1.5));
    expect(canvas.height).toBe(Math.round(DRAW_LAYOUT.height * 1.5));
    expect(canvas.style.width).toBe(`${DRAW_LAYOUT.width}px`);
    expect(canvas.style.height).toBe(`${DRAW_LAYOUT.height}px`);
  });

  it('returns undefined when the browser gives no 2D context, so the caller can show the fallback (Req 1.9)', () => {
    const canvas = fakeCanvas(null);
    expect(
      prepareLadderCanvas(canvas as unknown as HTMLCanvasElement, DRAW_LAYOUT, 1),
    ).toBeUndefined();
    expect(LADDER_FALLBACK_MESSAGE).toMatch(/ladder/i);
    expect(LADDER_FALLBACK_MESSAGE).toMatch(/2D canvas/);
  });
});

// --- hover wiring -----------------------------------------------------------

/** A canvas stand-in: a real EventTarget plus a configurable bounding rect. */
class FakeCanvas extends EventTarget {
  rect = { left: 0, top: 0, width: DRAW_LAYOUT.width, height: DRAW_LAYOUT.height };
  getBoundingClientRect(): { left: number; top: number; width: number; height: number } {
    return this.rect;
  }
  pointer(type: 'pointermove' | 'pointerleave', clientX = 0, clientY = 0): void {
    this.dispatchEvent(Object.assign(new Event(type), { clientX, clientY }));
  }
}

interface FakeTooltip {
  hidden: boolean;
  textContent: string;
  style: { left: string; top: string };
}

function setupHover(context: () => LadderHoverContext | undefined): {
  canvas: FakeCanvas;
  tooltip: FakeTooltip;
  dispose: () => void;
} {
  const canvas = new FakeCanvas();
  const tooltip: FakeTooltip = { hidden: true, textContent: '', style: { left: '', top: '' } };
  const dispose = wireLadderHover(
    canvas as unknown as HTMLCanvasElement,
    tooltip as unknown as HTMLElement,
    context,
  );
  return { canvas, tooltip, dispose };
}

function hoverContext(state: PlcState): LadderHoverContext {
  return { layout: DRAW_LAYOUT, program: DRAW_PROGRAM, mapping: [], state };
}

function centerOf(box: SymbolBox): { x: number; y: number } {
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** A point on the canvas that lies inside no symbol box. */
function emptyPoint(): { x: number; y: number } {
  return { x: 1, y: 1 };
}

describe('wireLadderHover', () => {
  it('shows the mnemonic, plain-English description, and current tag value over a contact (Req 8.4)', () => {
    const { canvas, tooltip } = setupHover(() => hoverContext(CYCLE_1.nextState));
    const { x, y } = centerOf(rungBox(0, 'contact', 0));

    canvas.pointer('pointermove', x, y);

    expect(tooltip.hidden).toBe(false);
    expect(tooltip.textContent).toContain('][');
    expect(tooltip.textContent).toContain('Start');
    expect(tooltip.textContent).toContain('Current value: ON (1)');
  });

  it('shows the timer description and ACC/PRE value over a TON box (Req 8.4)', () => {
    const { canvas, tooltip } = setupHover(() => hoverContext(CYCLE_1.nextState));
    const { x, y } = centerOf(rungBox(1, 'output', 0));

    canvas.pointer('pointermove', x, y);

    expect(tooltip.hidden).toBe(false);
    expect(tooltip.textContent).toContain('TON');
    expect(tooltip.textContent).toContain('ACC=1/PRE=3');
  });

  it('positions the tooltip next to the pointer in canvas coordinates', () => {
    const { canvas, tooltip } = setupHover(() => hoverContext(CYCLE_1.nextState));
    canvas.rect = { ...canvas.rect, left: 40, top: 30 };
    const { x, y } = centerOf(rungBox(0, 'contact', 0));

    canvas.pointer('pointermove', 40 + x, 30 + y);

    expect(tooltip.style.left).toBe(`${x + 12}px`);
    expect(tooltip.style.top).toBe(`${y + 12}px`);
  });

  it('hides the tooltip when the pointer moves off every symbol box (Req 8.5)', () => {
    const { canvas, tooltip } = setupHover(() => hoverContext(CYCLE_1.nextState));
    const on = centerOf(rungBox(0, 'contact', 0));
    const off = emptyPoint();
    expect(hitTestFree(off.x, off.y)).toBe(true);

    canvas.pointer('pointermove', on.x, on.y);
    expect(tooltip.hidden).toBe(false);
    canvas.pointer('pointermove', off.x, off.y);

    expect(tooltip.hidden).toBe(true);
    expect(tooltip.textContent).toBe('');
  });

  it('hides the tooltip when the pointer leaves the canvas (Req 8.5)', () => {
    const { canvas, tooltip } = setupHover(() => hoverContext(CYCLE_1.nextState));
    const { x, y } = centerOf(rungBox(2, 'output', 0));

    canvas.pointer('pointermove', x, y);
    expect(tooltip.hidden).toBe(false);
    canvas.pointer('pointerleave');

    expect(tooltip.hidden).toBe(true);
    expect(tooltip.textContent).toBe('');
  });

  it('reads the context on every move, so a Selected_Cycle change updates the tooltip value', () => {
    let state = INITIAL_STATE;
    const { canvas, tooltip } = setupHover(() => hoverContext(state));
    const { x, y } = centerOf(rungBox(0, 'contact', 0));

    canvas.pointer('pointermove', x, y);
    expect(tooltip.textContent).toContain('Current value: OFF (0)');

    state = CYCLE_1.nextState;
    canvas.pointer('pointermove', x, y);
    expect(tooltip.textContent).toContain('Current value: ON (1)');
  });

  it('maps pointer coordinates through the displayed canvas size', () => {
    const { canvas, tooltip } = setupHover(() => hoverContext(CYCLE_1.nextState));
    // Displayed at half size and offset on the page.
    canvas.rect = { left: 200, top: 100, width: DRAW_LAYOUT.width / 2, height: DRAW_LAYOUT.height / 2 };
    const { x, y } = centerOf(rungBox(1, 'output', 0));

    canvas.pointer('pointermove', 200 + x / 2, 100 + y / 2);

    expect(tooltip.hidden).toBe(false);
    expect(tooltip.textContent).toContain('TON');
  });

  it('hides the tooltip when there is no hover context (no active program)', () => {
    let context: LadderHoverContext | undefined = hoverContext(CYCLE_1.nextState);
    const { canvas, tooltip } = setupHover(() => context);
    const { x, y } = centerOf(rungBox(0, 'contact', 0));

    canvas.pointer('pointermove', x, y);
    expect(tooltip.hidden).toBe(false);
    context = undefined;
    canvas.pointer('pointermove', x, y);

    expect(tooltip.hidden).toBe(true);
  });

  it('removes its listeners and hides the tooltip when disposed', () => {
    const { canvas, tooltip, dispose } = setupHover(() => hoverContext(CYCLE_1.nextState));
    const { x, y } = centerOf(rungBox(0, 'contact', 0));
    canvas.pointer('pointermove', x, y);
    expect(tooltip.hidden).toBe(false);

    dispose();
    expect(tooltip.hidden).toBe(true);

    canvas.pointer('pointermove', x, y);
    expect(tooltip.hidden).toBe(true);
  });
});

/** True when (x, y) lies inside no symbol box, so a test point really is empty canvas. */
function hitTestFree(x: number, y: number): boolean {
  return !allBoxes().some(
    (b) => x >= b.x && x <= b.x + b.width && y >= b.y && y <= b.y + b.height,
  );
}

// ---------------------------------------------------------------------------
// Task 43: drawLadder never truncates or squashes labels
// ---------------------------------------------------------------------------

interface DrawnText {
  readonly text: string;
  readonly fontPx: number;
  readonly maxWidth: number | undefined;
}

/** Records every fillText call with the font size in force and any maxWidth argument. */
class TextRecorder {
  fillStyle = '';
  strokeStyle = '';
  lineWidth = 1;
  font = '';
  textAlign = '';
  textBaseline = '';
  shadowColor = '';
  shadowBlur = 0;
  readonly drawn: DrawnText[] = [];
  setTransform(): void {}
  fillRect(): void {}
  strokeRect(): void {}
  beginPath(): void {}
  moveTo(): void {}
  lineTo(): void {}
  stroke(): void {}
  fillText(text: string, _x: number, _y: number, maxWidth?: number): void {
    const px = /(\d+)px/.exec(this.font);
    this.drawn.push({ text, fontPx: Number(px?.[1] ?? 0), maxWidth });
  }
}

function drawnTextsFor(
  program: Program,
  layout: LadderLayout,
  mapping: PlantMapping,
): readonly DrawnText[] {
  const zero = Object.fromEntries(program.inputs.map((n) => [n, 0 as const]));
  const { snapshot } = stepScanCycle(program, createInitialState(program), zero);
  const rec = new TextRecorder();
  drawLadder(rec as unknown as CanvasRenderingContext2D, layout, program, snapshot, undefined, {
    mapping,
  });
  return rec.drawn;
}

function expectNoTruncation(drawn: readonly DrawnText[]): void {
  expect(drawn.length).toBeGreaterThan(0);
  for (const t of drawn) {
    expect(t.text.endsWith('\u2026')).toBe(false);
    expect(t.text.endsWith('...')).toBe(false);
    if (t.maxWidth !== undefined) {
      expect(t.maxWidth).toBeGreaterThanOrEqual(estimateTextWidth(t.text, t.fontPx));
    }
  }
}

describe('drawLadder label fit (task 43)', () => {
  it('draws the three Presets (faulty and fixed) with full labels and no ellipsis or narrow maxWidth', () => {
    for (const preset of PRESET_REGISTRY) {
      for (const program of [preset.faulty, preset.fixed]) {
        const layout = computeLadderLayout(program);
        expectNoTruncation(drawnTextsFor(program, layout, []));
        expectNoTruncation(drawnTextsFor(program, layout, plantMappingFor(preset.meta.id)));
      }
    }
  });

  it('draws each TON as its full `TON <timer>` title and `ACC n PRE m` line', () => {
    let seen = 0;
    for (const preset of PRESET_REGISTRY) {
      for (const program of [preset.faulty, preset.fixed]) {
        const texts = drawnTextsFor(program, computeLadderLayout(program), []).map((t) => t.text);
        for (const timer of program.timers) {
          seen += 1;
          expect(texts).toContain(`TON ${timer.name}`);
          expect(texts).toContain(`ACC 0 PRE ${timer.preset}`);
        }
      }
    }
    expect(seen).toBeGreaterThan(0);
  });

  it('wraps or shrinks a mapped sub-label that is longer than the layout assumed, never ellipsizing it', () => {
    const program = PRESET_REGISTRY[0]?.faulty;
    if (program === undefined) throw new Error('no preset');
    const first = program.inputs[0];
    if (first === undefined) throw new Error('no input');
    // Layout is computed without the mapping (as app.ts does), so the mapped label overflows.
    const layout = computeLadderLayout(program);
    const longLabel = 'An extremely long plain English equipment description for testing';
    const drawn = drawnTextsFor(program, layout, [{ tag: first, label: longLabel, kind: 'input' }]);
    expectNoTruncation(drawn);
    const words = longLabel.split(' ');
    for (const word of words) {
      expect(drawn.some((t) => t.text.includes(word))).toBe(true);
    }
  });
});
