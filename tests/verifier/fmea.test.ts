/**
 * FMEA sweep tests: cardinality/order and faulted-rewrite properties, plus fault matrix accuracy.
 *
 * Requirements: 5.1-5.9
 */

import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { stepScanCycle } from '../../src/plc/scan';
import type { ContactElement, InputVector, Program } from '../../src/plc/types';
import { PRESET_REGISTRY } from '../../src/presets/registry';
import { verifyProgramBFS, type BfsBounds } from '../../src/verifier/bfs';
import {
  buildFaultedProgram,
  faultCases,
  runFmeaSweep,
  type FaultCase,
  type FaultMatrixRow,
} from '../../src/verifier/fmea';
import type { Invariant } from '../../src/verifier/invariant';
import {
  inputSequenceArbitrary,
  inputVectorArbitrary,
  invariantArbitrary,
  validProgramArbitrary,
  zeroState,
} from '../arbitraries';

const SMALL_BOUNDS: BfsBounds = { maxDepth: 3, maxStates: 200 };

function rowsOf(program: Program, invariant: Invariant, bounds: Partial<BfsBounds> = SMALL_BOUNDS): readonly FaultMatrixRow[] {
  const result = runFmeaSweep(program, invariant, bounds);
  if (!result.ok) throw new Error('sweep rejected a valid circuit');
  return result.rows;
}

/** Row content without the wall-clock field. */
function stable(rows: readonly FaultMatrixRow[]): unknown {
  return rows.map(({ elapsedMs: _elapsedMs, ...rest }) => rest);
}

const contact = (kind: 'XIC' | 'XIO', name: string): ContactElement => ({
  type: 'contact',
  contact: { kind, ref: { sort: 'tag', name } },
});

const HAND: Program = {
  inputs: ['A', 'B'],
  bits: ['M'],
  timers: [],
  rungs: [
    {
      id: 'r1',
      network: {
        path: {
          elements: [
            contact('XIC', 'A'),
            { type: 'branch', branch: { paths: [{ elements: [contact('XIO', 'A')] }, { elements: [contact('XIC', 'B')] }] } },
          ],
        },
      },
      outputs: [{ op: 'OTE', target: 'M' }],
    },
    { id: 'r2', network: { path: { elements: [contact('XIO', 'A')] } }, outputs: [{ op: 'OTE', target: 'M' }] },
  ],
};

const ZERO_BRANCH: ContactElement = { type: 'branch', branch: { paths: [] } };

describe('FMEA properties', () => {
  // Feature: live-editor-fmea, Property 3: Fault case cardinality and order
  it('Property 3: 2n rows, each input stuck-at-0 then stuck-at-1, in declaration order', () => {
    fc.assert(
      fc.property(
        validProgramArbitrary({ maxInputs: 4, maxRungs: 4 }).chain((program) =>
          invariantArbitrary(program).map((invariant) => ({ program, invariant })),
        ),
        ({ program, invariant }) => {
          const rows = rowsOf(program, invariant);
          expect(rows.map((r) => `${r.input}/${String(r.stuck)}`)).toEqual(
            program.inputs.flatMap((name) => [`${name}/0`, `${name}/1`]),
          );
        },
      ),
      { numRuns: 100 },
    );
  });

  // Feature: live-editor-fmea, Property 4: Faulted program is a safe, local rewrite
  it('Property 4: the rewrite keeps declarations and behaves like a forced input', () => {
    const arbitrary = validProgramArbitrary({ maxRungs: 5 }).chain((program) =>
      fc
        .tuple(
          fc.constantFrom(...program.inputs),
          fc.constantFrom<0 | 1>(0, 1),
          inputSequenceArbitrary(program, 0, 5),
          inputVectorArbitrary(program),
        )
        .map(([input, stuck, history, vector]) => ({ program, fault: { input, stuck } as FaultCase, history, vector })),
    );
    fc.assert(
      fc.property(arbitrary, ({ program, fault, history, vector }) => {
        const snapshot = structuredClone(program);
        const faulted = buildFaultedProgram(program, fault);
        expect(program).toEqual(snapshot);
        expect(faulted.inputs).toEqual(program.inputs);
        expect(faulted.bits).toEqual(program.bits);
        expect(faulted.timers).toEqual(program.timers);
        expect(faulted.rungs.map((r) => r.id)).toEqual(program.rungs.map((r) => r.id));
        expect(faulted.rungs.map((r) => r.outputs)).toEqual(program.rungs.map((r) => r.outputs));

        let state = zeroState(program);
        for (const input of history) state = stepScanCycle(program, state, input).nextState;
        const forced: InputVector = { ...vector, [fault.input]: fault.stuck };
        const expected = stepScanCycle(program, state, forced);
        const actual = stepScanCycle(faulted, state, vector);
        expect(actual.nextState.bits).toEqual(expected.nextState.bits);
        expect(actual.nextState.timers).toEqual(expected.nextState.timers);
        expect(actual.snapshot.rungs.map((r) => r.condition)).toEqual(
          expected.snapshot.rungs.map((r) => r.condition),
        );
      }),
      { numRuns: 100 },
    );
  });
});

describe('fault matrix accuracy', () => {
  it('removes TRUE contacts and replaces FALSE contacts with a zero-path branch', () => {
    const a1 = buildFaultedProgram(HAND, { input: 'A', stuck: 1 });
    // Stuck-at-1: XIC A is TRUE (dropped), XIO A is FALSE (zero-path branch), inside branches too.
    expect(a1.rungs[0]?.network.path.elements).toEqual([
      { type: 'branch', branch: { paths: [{ elements: [ZERO_BRANCH] }, { elements: [contact('XIC', 'B')] }] } },
    ]);
    expect(a1.rungs[1]?.network.path.elements).toEqual([ZERO_BRANCH]);

    const a0 = buildFaultedProgram(HAND, { input: 'A', stuck: 0 });
    // Stuck-at-0: XIC A is FALSE, XIO A is TRUE (dropped; the path becomes empty, i.e. TRUE).
    expect(a0.rungs[0]?.network.path.elements).toEqual([
      ZERO_BRANCH,
      { type: 'branch', branch: { paths: [{ elements: [] }, { elements: [contact('XIC', 'B')] }] } },
    ]);
    expect(a0.rungs[1]?.network.path.elements).toEqual([]);
  });

  it('reduces a rung to an empty path when its only contact drops out', () => {
    const faulted = buildFaultedProgram(HAND, { input: 'A', stuck: 0 });
    expect(faulted.rungs[1]?.network.path).toEqual({ elements: [] });
  });

  it('leaves contacts on other tags untouched', () => {
    const faulted = buildFaultedProgram(HAND, { input: 'B', stuck: 1 });
    expect(faulted.rungs[1]).toEqual(HAND.rungs[1]);
  });

  it('matches a direct BFS of each faulted program for every preset circuit', () => {
    for (const preset of PRESET_REGISTRY) {
      for (const program of [preset.faulty, preset.fixed]) {
        const result = runFmeaSweep(program, preset.invariant);
        expect(result.ok).toBe(true);
        if (!result.ok) continue;
        expect(result.rows).toHaveLength(program.inputs.length * 2);
        for (const row of result.rows) {
          const faulted = buildFaultedProgram(program, { input: row.input, stuck: row.stuck });
          const direct = verifyProgramBFS(faulted, preset.invariant);
          expect(direct.ok).toBe(true);
          if (!direct.ok) continue;
          const r = direct.receipt;
          expect(row.verdict).toBe(r.verdict);
          expect(row.depthReached).toBe(r.depthReached);
          expect(row.exploredStates).toBe(r.exploredStates);
          expect(row.boundHit).toBe(r.boundHit);
          expect(row.truncated).toBe(r.truncated);
          expect(row.counterexample !== undefined).toBe(row.verdict === 'VIOLATION');
          expect(row.faultedProgram !== undefined).toBe(row.verdict === 'VIOLATION');
        }
      }
    }
  });

  it('reports a stuck sensor that defeats a simple interlock, with exact guidance', () => {
    const program: Program = {
      inputs: ['Guard'],
      bits: ['Motor'],
      timers: [],
      rungs: [{ id: 'run', network: { path: { elements: [contact('XIC', 'Guard')] } }, outputs: [{ op: 'OTE', target: 'Motor' }] }],
    };
    const invariant: Invariant = {
      node: 'implies',
      left: { node: 'not', operand: { node: 'ref', ref: { sort: 'tag', name: 'Guard' } } },
      right: { node: 'not', operand: { node: 'ref', ref: { sort: 'tag', name: 'Motor' } } },
    };
    const [stuck0, stuck1] = rowsOf(program, invariant, { maxDepth: 5, maxStates: 100 });
    expect(stuck0?.verdict).not.toBe('VIOLATION');
    expect(stuck0?.wiringGuidance).toBe('No wiring change required: the invariant holds under this fault.');
    expect(stuck1?.verdict).toBe('VIOLATION');
    expect(stuck1?.wiringGuidance).toBe(
      'Stuck-at-1 on "Guard" defeats the invariant. Wire Guard as a normally-open contact ' +
        '(so a broken wire reads the safe value) or add a redundant, diversely-wired sensor.',
    );
  });

  it('uses the stuck-at-0 wording for open-wire violations', () => {
    const program: Program = {
      inputs: ['Fault_OK'],
      bits: ['Alarm'],
      timers: [],
      rungs: [{ id: 'alarm', network: { path: { elements: [contact('XIC', 'Fault_OK')] } }, outputs: [{ op: 'OTE', target: 'Alarm' }] }],
    };
    // Invariant demands the alarm stays off, so the stuck-at-1 fault is the violating one.
    const invariant: Invariant = { node: 'not', operand: { node: 'ref', ref: { sort: 'tag', name: 'Alarm' } } };
    const rows = rowsOf(program, invariant, { maxDepth: 4, maxStates: 100 });
    expect(rows.find((r) => r.stuck === 0)?.verdict).toBe('SAFE');
    expect(rows.find((r) => r.stuck === 1)?.verdict).toBe('VIOLATION');
    expect(faultCases(program)).toEqual([
      { input: 'Fault_OK', stuck: 0 },
      { input: 'Fault_OK', stuck: 1 },
    ]);
  });

  it('is deterministic apart from elapsed time', () => {
    const preset = PRESET_REGISTRY[0];
    if (preset === undefined) throw new Error('no presets');
    const first = rowsOf(preset.faulty, preset.invariant, { maxDepth: 15, maxStates: 10000 });
    const second = rowsOf(preset.faulty, preset.invariant, { maxDepth: 15, maxStates: 10000 });
    expect(stable(second)).toEqual(stable(first));
  });

  it('returns validation errors instead of rows for an invalid circuit', () => {
    const broken: Program = { ...HAND, rungs: [{ id: 'x', network: { path: { elements: [contact('XIC', 'Nope')] } }, outputs: [{ op: 'OTE', target: 'M' }] }] };
    const result = runFmeaSweep(broken, { node: 'ref', ref: { sort: 'tag', name: 'M' } }, SMALL_BOUNDS);
    expect(result.ok).toBe(false);
  });
});
