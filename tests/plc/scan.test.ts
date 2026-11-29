import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { stepScanCycle } from '../../src/plc/scan';
import { createInitialState } from '../../src/plc/state';
import type {
  Bit,
  CoilOp,
  ContactElement,
  ContactKind,
  InputVector,
  OutputInstruction,
  Program,
  Rung,
  RungTraceSnapshot,
  SeriesPath,
  TagRef,
  TimerState,
} from '../../src/plc/types';
import {
  inputVectorArbitrary,
  networkArbitrary,
  programStateArbitrary,
  reachableStateArbitrary,
  validProgramArbitrary,
  type ProgramState,
  type StepFn,
} from '../arbitraries';

/** One input, one bit, and a single rung with an empty Contact_Network driving an OTE. */
const emptyNetworkProgram: Program = {
  inputs: ['Start'],
  bits: ['Motor'],
  timers: [],
  rungs: [{ id: 'always_on', network: { path: { elements: [] } }, outputs: [{ op: 'OTE', target: 'Motor' }] }],
};

describe('stepScanCycle edge cases (examples)', () => {
  it('evaluates an empty Contact_Network as TRUE (Req 2.6)', () => {
    const state = createInitialState(emptyNetworkProgram);
    for (const start of [0, 1] as const) {
      const result = stepScanCycle(emptyNetworkProgram, state, { Start: start });
      const entry = result.snapshot.rungs[0];
      expect(entry?.condition).toBe(true);
      expect(entry?.contacts).toEqual([]);
      expect(result.nextState.bits['Motor']).toBe(1);
    }
  });

  it('throws with the validator error codes when the Program is invalid (Req 2.12)', () => {
    const invalid: Program = {
      inputs: ['Start'],
      bits: ['Motor'],
      timers: [],
      rungs: [
        {
          id: 'r0',
          network: {
            path: { elements: [{ type: 'contact', contact: { kind: 'XIC', ref: { sort: 'tag', name: 'Ghost' } } }] },
          },
          outputs: [{ op: 'OTE', target: 'Motor' }],
        },
        { id: 'r0', network: { path: { elements: [] } }, outputs: [] },
      ],
    };
    const state = createInitialState(invalid);
    let message = '';
    try {
      stepScanCycle(invalid, state, { Start: 0 });
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
    expect(message).toContain('UNKNOWN_TAG');
    expect(message).toContain('DUPLICATE_RUNG_ID');
    expect(message).toContain('EMPTY_OUTPUT');
  });

  it('throws naming the tag when the Input_Vector omits a declared input (Req 2.11)', () => {
    const state = createInitialState(emptyNetworkProgram);
    expect(() => stepScanCycle(emptyNetworkProgram, state, {})).toThrow(/"Start"/);
  });

  it('throws naming the tag when the Input_Vector contains an undeclared input (Req 2.11)', () => {
    const state = createInitialState(emptyNetworkProgram);
    expect(() => stepScanCycle(emptyNetworkProgram, state, { Start: 0, Stop: 1 })).toThrow(/"Stop"/);
  });
});

// Property tests for tasks 5.7-5.13 (Properties 4, 5, 6, 8, 10, 11, 12) are appended below.

const step: StepFn = (p, s, i) => stepScanCycle(p, s, i).nextState;

interface ScanCase extends ProgramState {
  readonly input: InputVector;
}

/** A valid Program, a reachable PLC_State, and an Input_Vector for the next scan. */
const scanCaseArbitrary: fc.Arbitrary<ScanCase> = programStateArbitrary(step).chain((ps) =>
  inputVectorArbitrary(ps.program).map((input): ScanCase => ({ ...ps, input })),
);

describe('stepScanCycle properties', () => {
  // Feature: plc-verifier, Property 4: For all valid Programs, PLC_States, and Input_Vectors,
  // stepScanCycle returns a value with nextState, snapshot, and a digest that is a
  // 64-character lowercase hexadecimal string.
  // **Validates: Requirements 2.2**
  it('Property 4: Scan result shape and digest', () => {
    fc.assert(
      fc.property(scanCaseArbitrary, ({ program, state, input }) => {
        const result = stepScanCycle(program, state, input);
        expect(result.nextState).toBeTypeOf('object');
        expect(result.nextState).not.toBeNull();
        expect(result.snapshot).toBeTypeOf('object');
        expect(result.snapshot).not.toBeNull();
        expect(Array.isArray(result.snapshot.rungs)).toBe(true);
        expect(result.digest).toMatch(/^[0-9a-f]{64}$/);
      }),
      { numRuns: 100, seed: 20240504 },
    );
  });

  // Feature: plc-verifier, Property 5: For all valid Programs, PLC_States, and Input_Vectors,
  // the inputImage of nextState equals the supplied Input_Vector.
  // **Validates: Requirements 2.3**
  it('Property 5: Input image is latched to the supplied vector', () => {
    fc.assert(
      fc.property(scanCaseArbitrary, ({ program, state, input }) => {
        const result = stepScanCycle(program, state, input);
        expect(result.nextState.inputImage).toEqual(input);
      }),
      { numRuns: 100, seed: 20240505 },
    );
  });

  // Feature: plc-verifier, Property 6: For all Programs in which rung k reads a bit written
  // by an earlier rung j < k, within one Scan_Cycle rung k observes the value written by
  // rung j during that same Scan_Cycle.
  // **Validates: Requirements 2.4**
  it('Property 6: Earlier rung writes are visible to later rungs', () => {
    fc.assert(
      fc.property(writeReadCaseArbitrary, ({ program, state, input, target, writerIndex, readerIndex, writer }) => {
        const { snapshot, nextState } = stepScanCycle(program, state, input);

        // Independent oracle for the writer rung: its condition comes from the latched input
        // image (or is TRUE for an empty network), and the coil semantics are fixed.
        const writerEntry = snapshot.rungs[writerIndex];
        expect(writerEntry?.id).toBe('RW');
        const writerTrace = writerEntry?.outputs[0];
        expect(writerTrace?.target).toBe(target);
        const before = writerTrace !== undefined && 'bit' in writerTrace.before ? writerTrace.before.bit : -1;
        const condition = writer.input === null ? true : contactEnergized(writer.kind, input[writer.input] ?? 0);
        const expectedWritten = coilResult(writer.op, condition, before === 1 ? 1 : 0);
        expect(writerTrace?.after).toEqual({ bit: expectedWritten });

        // The reader rung's first Contact examines the target bit. It must see the value of
        // the last write before it in this scan (the writer, or a later intermediate rung),
        // never the pre-scan value from `state`.
        const readerEntry = snapshot.rungs[readerIndex];
        expect(readerEntry?.id).toBe('RR');
        const observed = readerEntry?.contacts[0];
        expect(observed?.ref).toEqual({ sort: 'tag', name: target });
        const lastWritten = lastWriteBefore(snapshot, target, readerIndex);
        expect(lastWritten).not.toBeNull();
        expect(observed?.bitValue).toBe(lastWritten);

        // When no rung between the writer and the reader writes the target, the reader sees
        // exactly the writer's value.
        if (lastWriteBefore(snapshot, target, readerIndex, writerIndex + 1) === null) {
          expect(observed?.bitValue).toBe(expectedWritten);
        }

        // Every bit-tag Contact in every rung reads the in-scan working value.
        const current: Record<string, Bit> = { ...state.bits };
        for (const entry of snapshot.rungs) {
          for (const c of entry.contacts) {
            if (c.ref.sort === 'tag' && Object.prototype.hasOwnProperty.call(current, c.ref.name)) {
              expect(c.bitValue).toBe(current[c.ref.name]);
            }
          }
          for (const o of entry.outputs) {
            if ('bit' in o.after) current[o.target] = o.after.bit;
          }
        }
        expect(nextState.bits).toEqual(current);
      }),
      { numRuns: 200, seed: 20240506 },
    );
  });

  // Feature: plc-verifier, Property 8: For all Rungs with multiple Output_Instructions, every
  // Output_Instruction in that Rung acts on the single Rung_Condition computed before any of
  // them execute.
  // **Validates: Requirements 2.7**
  it('Property 8: One Rung_Condition drives all of a rung\'s outputs', () => {
    fc.assert(
      fc.property(selfFeedbackCaseArbitrary, ({ program, state, input, rungIndex }) => {
        const { snapshot } = stepScanCycle(program, state, input);

        // Rebuild the working bits and timers just before each rung from the recorded
        // outputs of earlier rungs, then check every rung with more than one output.
        const bits: Record<string, Bit> = { ...state.bits };
        const timers: Record<string, TimerState> = { ...state.timers };
        const presets = new Map(program.timers.map((t) => [t.name, t.preset]));
        const read = (ref: TagRef): Bit => {
          if (ref.sort === 'timer') return (timers[ref.name] as TimerState)[ref.status];
          if (program.inputs.includes(ref.name)) return input[ref.name] as Bit;
          return bits[ref.name] as Bit;
        };

        let checkedSelfFeedback = false;
        program.rungs.forEach((rung, i) => {
          const entry = snapshot.rungs[i];
          expect(entry?.id).toBe(rung.id);
          if (entry === undefined) return;

          // Independent oracle: the condition from the pre-rung working values.
          const expectedCondition = referencePath(rung.network.path, read);
          expect(entry.condition).toBe(expectedCondition);

          // Every recorded Contact value is the pre-rung value (no re-reading after a write).
          const expectedContacts: Bit[] = [];
          collectContactValues(rung.network.path, read, expectedContacts);
          expect(entry.contacts.map((c) => c.bitValue)).toEqual(expectedContacts);

          // Each output, in order, applies the same pre-computed condition.
          expect(entry.outputs).toHaveLength(rung.outputs.length);
          rung.outputs.forEach((instr, k) => {
            const trace = entry.outputs[k];
            if (trace === undefined) return;
            if (instr.op === 'TON') {
              const prev = timers[instr.timer] as TimerState;
              const next = tonResult(prev, presets.get(instr.timer) ?? prev.preset, expectedCondition);
              expect(trace.before).toEqual({ EN: prev.EN, TT: prev.TT, DN: prev.DN, acc: prev.acc });
              expect(trace.after).toEqual({ EN: next.EN, TT: next.TT, DN: next.DN, acc: next.acc });
              timers[instr.timer] = next;
            } else {
              const before = bits[instr.target] as Bit;
              const after = coilResult(instr.op, expectedCondition, before);
              expect(trace.before).toEqual({ bit: before });
              expect(trace.after).toEqual({ bit: after });
              bits[instr.target] = after;
            }
          });
          if (i === rungIndex) checkedSelfFeedback = true;
        });
        expect(checkedSelfFeedback).toBe(true);
      }),
      { numRuns: 200, seed: 20240508 },
    );
  });

  // Feature: plc-verifier, Property 10: For all valid Programs, PLC_States, and Input_Vectors,
  // the supplied Program, PLC_State, and Input_Vector are deep-equal to their pre-call values
  // after stepScanCycle returns.
  // **Validates: Requirements 2.8**
  it('Property 10: Scan cycle is pure (no input mutation)', () => {
    fc.assert(
      fc.property(scanCaseArbitrary, ({ program, state, input }) => {
        const programBefore = structuredClone(program);
        const stateBefore = structuredClone(state);
        const inputBefore = structuredClone(input);

        stepScanCycle(program, state, input);

        expect(program).toStrictEqual(programBefore);
        expect(state).toStrictEqual(stateBefore);
        expect(input).toStrictEqual(inputBefore);
      }),
      { numRuns: 100, seed: 20240510 },
    );
  });

  // Feature: plc-verifier, Property 11: For all valid Programs, PLC_States, and Input_Vectors,
  // nextState.scan equals the input PLC_State's scan plus 1.
  // **Validates: Requirements 2.9**
  it('Property 11: Scan counter increments by one', () => {
    fc.assert(
      fc.property(scanCaseArbitrary, ({ program, state, input }) => {
        const result = stepScanCycle(program, state, input);
        expect(result.nextState.scan).toBe(state.scan + 1);
      }),
      { numRuns: 100, seed: 20240511 },
    );
  });

  // Feature: plc-verifier, Property 12: For all valid Programs, PLC_States, and Input_Vectors,
  // two calls to stepScanCycle with identical arguments produce deep-equal Scan_Results.
  // **Validates: Requirements 2.10**
  it('Property 12: Scan cycle is deterministic', () => {
    fc.assert(
      fc.property(scanCaseArbitrary, ({ program, state, input }) => {
        const first = stepScanCycle(program, state, input);
        const second = stepScanCycle(program, state, input);
        expect(second).toStrictEqual(first);

        // A structurally equal clone has its own cache entry, so the digest and the
        // validation result are recomputed from scratch rather than reused.
        const programClone = structuredClone(program);
        const stateClone = structuredClone(state);
        const inputClone = structuredClone(input);
        const third = stepScanCycle(programClone, stateClone, inputClone);
        expect(third).toStrictEqual(first);
      }),
      { numRuns: 100, seed: 20240512 },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 8 helpers
// ---------------------------------------------------------------------------

/** Reference series/branch semantics, independent of the evaluator under test. */
function referencePath(path: SeriesPath, read: (ref: TagRef) => Bit): boolean {
  return path.elements.every((el) =>
    el.type === 'contact'
      ? contactEnergized(el.contact.kind, read(el.contact.ref))
      : el.branch.paths.some((p) => referencePath(p, read)),
  );
}

/** Referenced bit value of every Contact, left to right, depth first. */
function collectContactValues(path: SeriesPath, read: (ref: TagRef) => Bit, out: Bit[]): void {
  for (const el of path.elements) {
    if (el.type === 'contact') out.push(read(el.contact.ref));
    else for (const p of el.branch.paths) collectContactValues(p, read, out);
  }
}

function tonResult(prev: TimerState, preset: number, condition: boolean): TimerState {
  if (!condition) return { EN: 0, TT: 0, DN: 0, acc: 0, preset };
  const acc = Math.min(prev.acc + 1, preset);
  const DN: Bit = acc === preset ? 1 : 0;
  return { EN: 1, TT: DN === 1 ? 0 : 1, DN, acc, preset };
}

interface SelfFeedbackCase extends ProgramState {
  readonly input: InputVector;
  /** Index of the inserted rung `RS` that reads and writes the same bit. */
  readonly rungIndex: number;
}

/**
 * A valid Program with an inserted rung `RS` whose first Contact examines bit `target` and
 * whose outputs write `target` before at least one further output. An evaluator that
 * re-computed the Rung_Condition after each output would see the new `target` value and
 * diverge on the later outputs.
 */
const selfFeedbackCaseArbitrary: fc.Arbitrary<SelfFeedbackCase> = validProgramArbitrary({ maxRungs: 6 })
  .chain((base) => {
    const pool = { inputs: base.inputs, bits: base.bits, timers: base.timers.map((t) => t.name) };
    const coil = fc
      .tuple(fc.constantFrom<CoilOp>('OTE', 'OTL', 'OTU'), fc.constantFrom(...base.bits))
      .map(([op, target]): OutputInstruction => ({ op, target }));
    const anyOutput: fc.Arbitrary<OutputInstruction> =
      pool.timers.length === 0
        ? coil
        : fc.oneof(
            { weight: 3, arbitrary: coil },
            { weight: 1, arbitrary: fc.constantFrom(...pool.timers).map((timer): OutputInstruction => ({ op: 'TON', timer })) },
          );
    return fc
      .record({
        target: fc.constantFrom(...base.bits),
        kind: fc.constantFrom<ContactKind>('XIC', 'XIO'),
        rest: networkArbitrary(pool, 1),
        writeOp: fc.constantFrom<CoilOp>('OTE', 'OTL', 'OTU'),
        prefix: fc.array(anyOutput, { maxLength: 1 }),
        // Later outputs: either re-write the target (most sensitive) or any other output.
        // `null` means "another coil on the target" with the paired op.
        suffix: fc.array(
          fc.tuple(fc.option(anyOutput, { nil: null }), fc.constantFrom<CoilOp>('OTE', 'OTL', 'OTU')),
          { minLength: 1, maxLength: 2 },
        ),
        position: fc.integer({ min: 0, max: base.rungs.length }),
      })
      .map(({ target, kind, rest, writeOp, prefix, suffix, position }) => {
        const later = suffix.map(([out, op]): OutputInstruction => out ?? { op, target });
        const rung: Rung = {
          id: 'RS',
          network: {
            path: {
              elements: [
                { type: 'contact', contact: { kind, ref: { sort: 'tag', name: target } } },
                ...rest.path.elements,
              ],
            },
          },
          outputs: [...prefix, { op: writeOp, target }, ...later],
        };
        const program: Program = {
          ...base,
          rungs: [...base.rungs.slice(0, position), rung, ...base.rungs.slice(position)],
        };
        return { program, rungIndex: position };
      });
  })
  .chain((c) =>
    reachableStateArbitrary(c.program, step).chain(({ state, inputs }) =>
      inputVectorArbitrary(c.program).map((input): SelfFeedbackCase => ({ ...c, state, inputs, input })),
    ),
  );

// ---------------------------------------------------------------------------
// Property 6 helpers
// ---------------------------------------------------------------------------

function contactEnergized(kind: ContactKind, value: Bit): boolean {
  return kind === 'XIC' ? value === 1 : value === 0;
}

function coilResult(op: CoilOp, condition: boolean, before: Bit): Bit {
  switch (op) {
    case 'OTE':
      return condition ? 1 : 0;
    case 'OTL':
      return condition ? 1 : before;
    case 'OTU':
      return condition ? 0 : before;
  }
}

/** Value written to `tag` by the last coil in rungs `from..end-1`, or null if none wrote it. */
function lastWriteBefore(snapshot: RungTraceSnapshot, tag: string, end: number, from = 0): Bit | null {
  let value: Bit | null = null;
  for (const entry of snapshot.rungs.slice(from, end)) {
    for (const o of entry.outputs) {
      if (o.target === tag && 'bit' in o.after) value = o.after.bit;
    }
  }
  return value;
}

interface WriterSpec {
  readonly op: CoilOp;
  /** Input tag examined by the writer's single Contact, or null for an empty network. */
  readonly input: string | null;
  readonly kind: ContactKind;
}

interface WriteReadCase extends ProgramState {
  readonly input: InputVector;
  readonly target: string;
  readonly writerIndex: number;
  readonly readerIndex: number;
  readonly writer: WriterSpec;
}

/**
 * A valid Program with a writer rung `RW` (one coil on bit `target`) inserted before a reader
 * rung `RR` whose first Contact examines `target`. Random base rungs may sit before, between,
 * and after the two, so other rungs can also write `target` in the same scan.
 */
const writeReadCaseArbitrary: fc.Arbitrary<WriteReadCase> = validProgramArbitrary({ maxRungs: 6 })
  .chain((base) => {
    const pool = { inputs: base.inputs, bits: base.bits, timers: base.timers.map((t) => t.name) };
    const n = base.rungs.length;
    return fc
      .record({
        target: fc.constantFrom(...base.bits),
        writer: fc.record({
          op: fc.constantFrom<CoilOp>('OTE', 'OTL', 'OTU'),
          input: fc.option(fc.constantFrom(...base.inputs), { nil: null }),
          kind: fc.constantFrom<ContactKind>('XIC', 'XIO'),
        }),
        readerKind: fc.constantFrom<ContactKind>('XIC', 'XIO'),
        readerRest: networkArbitrary(pool, 1),
        readerOut: fc.constantFrom(...base.bits).chain((t) =>
          fc.constantFrom<CoilOp>('OTE', 'OTL', 'OTU').map((op) => ({ op, target: t })),
        ),
        positions: fc
          .integer({ min: 0, max: n })
          .chain((j) => fc.integer({ min: j, max: n }).map((k) => ({ j, k }))),
      })
      .map(({ target, writer, readerKind, readerRest, readerOut, positions }) => {
        const writerElements: ContactElement[] =
          writer.input === null
            ? []
            : [{ type: 'contact', contact: { kind: writer.kind, ref: { sort: 'tag', name: writer.input } } }];
        const writerRung: Rung = {
          id: 'RW',
          network: { path: { elements: writerElements } },
          outputs: [{ op: writer.op, target }],
        };
        const readerRung: Rung = {
          id: 'RR',
          network: {
            path: {
              elements: [
                { type: 'contact', contact: { kind: readerKind, ref: { sort: 'tag', name: target } } },
                ...readerRest.path.elements,
              ],
            },
          },
          outputs: [readerOut],
        };
        const { j, k } = positions;
        const program: Program = {
          ...base,
          rungs: [
            ...base.rungs.slice(0, j),
            writerRung,
            ...base.rungs.slice(j, k),
            readerRung,
            ...base.rungs.slice(k),
          ],
        };
        // Writer sits at index j; the reader follows the (k - j) intermediate rungs.
        return { program, target, writer, writerIndex: j, readerIndex: k + 1 };
      });
  })
  .chain((c) =>
    reachableStateArbitrary(c.program, step).chain(({ state, inputs }) =>
      inputVectorArbitrary(c.program).map((input): WriteReadCase => ({ ...c, state, inputs, input })),
    ),
  );

