import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { stepScanCycle } from '../../src/plc/scan';
import {
  invariantArbitrary,
  programStateArbitrary,
  validProgramArbitrary,
  type StepFn,
} from '../arbitraries';
import type { PlcState, Program, TagRef, TimerStatusBit } from '../../src/plc/types';
import {
  evaluateInvariant,
  renderInvariant,
  validateInvariant,
  type Invariant,
} from '../../src/verifier/invariant';

/** Small valid Program: two inputs, two bits, one timer. */
const program: Program = {
  inputs: ['Start', 'Stop'],
  bits: ['Motor_Fwd', 'Motor_Rev'],
  timers: [{ name: 'T1', preset: 3 }],
  rungs: [
    {
      id: 'R0',
      network: {
        path: {
          elements: [{ type: 'contact', contact: { kind: 'XIC', ref: { sort: 'tag', name: 'Start' } } }],
        },
      },
      outputs: [{ op: 'OTE', target: 'Motor_Fwd' }],
    },
  ],
};

/** Hand-built PLC_State for direct evaluation. */
function makeState(
  inputs: { Start: 0 | 1; Stop: 0 | 1 },
  bits: { Motor_Fwd: 0 | 1; Motor_Rev: 0 | 1 },
  timerDN: 0 | 1 = 0,
): PlcState {
  return {
    inputImage: inputs,
    bits,
    timers: {
      T1: { EN: timerDN, TT: 0, DN: timerDN, acc: timerDN === 1 ? 3 : 0, preset: 3 },
    },
    scan: 0,
  };
}

const tag = (name: string): Invariant => ({ node: 'ref', ref: { sort: 'tag', name } });
const timer = (name: string, status: TimerStatusBit): Invariant => ({
  node: 'ref',
  ref: { sort: 'timer', name, status },
});

const fwd = tag('Motor_Fwd');
const rev = tag('Motor_Rev');

describe('Invariant node evaluation (Req 7.1)', () => {
  const both = makeState({ Start: 1, Stop: 0 }, { Motor_Fwd: 1, Motor_Rev: 1 }, 1);
  const onlyFwd = makeState({ Start: 0, Stop: 1 }, { Motor_Fwd: 1, Motor_Rev: 0 });
  const none = makeState({ Start: 0, Stop: 0 }, { Motor_Fwd: 0, Motor_Rev: 0 });

  it('ref reads input tags, bit tags, and timer status bits', () => {
    expect(evaluateInvariant(tag('Start'), both)).toBe(true);
    expect(evaluateInvariant(tag('Stop'), both)).toBe(false);
    expect(evaluateInvariant(fwd, onlyFwd)).toBe(true);
    expect(evaluateInvariant(rev, onlyFwd)).toBe(false);
    expect(evaluateInvariant(timer('T1', 'DN'), both)).toBe(true);
    expect(evaluateInvariant(timer('T1', 'TT'), both)).toBe(false);
    expect(evaluateInvariant(timer('T1', 'DN'), none)).toBe(false);
  });

  it('and is TRUE only when every operand is TRUE', () => {
    const inv: Invariant = { node: 'and', operands: [fwd, rev] };
    expect(evaluateInvariant(inv, both)).toBe(true);
    expect(evaluateInvariant(inv, onlyFwd)).toBe(false);
    expect(evaluateInvariant({ node: 'and', operands: [] }, none)).toBe(true);
  });

  it('or is TRUE when any operand is TRUE', () => {
    const inv: Invariant = { node: 'or', operands: [fwd, rev] };
    expect(evaluateInvariant(inv, onlyFwd)).toBe(true);
    expect(evaluateInvariant(inv, none)).toBe(false);
    expect(evaluateInvariant({ node: 'or', operands: [] }, both)).toBe(false);
  });

  it('mutex is TRUE when at most one operand is TRUE', () => {
    const inv: Invariant = { node: 'mutex', operands: [fwd, rev] };
    expect(evaluateInvariant(inv, none)).toBe(true);
    expect(evaluateInvariant(inv, onlyFwd)).toBe(true);
    expect(evaluateInvariant(inv, both)).toBe(false);
    const three: Invariant = { node: 'mutex', operands: [fwd, rev, tag('Start')] };
    expect(evaluateInvariant(three, makeState({ Start: 1, Stop: 0 }, { Motor_Fwd: 0, Motor_Rev: 0 }))).toBe(true);
    expect(evaluateInvariant(three, makeState({ Start: 1, Stop: 0 }, { Motor_Fwd: 1, Motor_Rev: 0 }))).toBe(false);
  });

  it('not negates its operand', () => {
    expect(evaluateInvariant({ node: 'not', operand: fwd }, onlyFwd)).toBe(false);
    expect(evaluateInvariant({ node: 'not', operand: rev }, onlyFwd)).toBe(true);
  });

  it('implies is NOT left OR right', () => {
    const inv: Invariant = { node: 'implies', left: fwd, right: tag('Stop') };
    // left TRUE, right TRUE
    expect(evaluateInvariant(inv, onlyFwd)).toBe(true);
    // left TRUE, right FALSE
    expect(evaluateInvariant(inv, both)).toBe(false);
    // left FALSE
    expect(evaluateInvariant(inv, none)).toBe(true);
  });

  it('evaluates a nested safety invariant', () => {
    // NOT(AND(Motor_Fwd, Motor_Rev)): the classic forward/reverse interlock.
    const interlock: Invariant = { node: 'not', operand: { node: 'and', operands: [fwd, rev] } };
    expect(evaluateInvariant(interlock, onlyFwd)).toBe(true);
    expect(evaluateInvariant(interlock, both)).toBe(false);
  });
});

describe('validateInvariant (Req 7.3)', () => {
  it('accepts an Invariant over declared tags and timer status bits', () => {
    const inv: Invariant = {
      node: 'implies',
      left: timer('T1', 'DN'),
      right: { node: 'mutex', operands: [fwd, rev, tag('Start')] },
    };
    expect(validateInvariant(program, inv)).toEqual({ valid: true });
  });

  it('reports UNKNOWN_TAG naming an undeclared plain tag', () => {
    const inv: Invariant = { node: 'and', operands: [fwd, tag('Ghost')] };
    const result = validateInvariant(program, inv);
    expect(result.valid).toBe(false);
    if (result.valid) return;
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.code).toBe('UNKNOWN_TAG');
    expect(result.errors[0]?.tag).toBe('Ghost');
    expect(result.errors[0]?.message).toContain('Ghost');
  });

  it('reports UNKNOWN_TAG naming an undeclared timer', () => {
    const result = validateInvariant(program, { node: 'not', operand: timer('T9', 'DN') });
    expect(result.valid).toBe(false);
    if (result.valid) return;
    expect(result.errors[0]?.code).toBe('UNKNOWN_TAG');
    expect(result.errors[0]?.tag).toBe('T9');
    expect(result.errors[0]?.message).toContain('T9');
  });

  it('treats a timer name used as a plain tag as unknown', () => {
    const ref: TagRef = { sort: 'tag', name: 'T1' };
    const result = validateInvariant(program, { node: 'ref', ref });
    expect(result.valid).toBe(false);
    if (result.valid) return;
    expect(result.errors[0]?.tag).toBe('T1');
  });

  it('reports each distinct unknown tag once, in first-occurrence order', () => {
    const inv: Invariant = {
      node: 'or',
      operands: [tag('Ghost'), tag('Phantom'), { node: 'not', operand: tag('Ghost') }],
    };
    const result = validateInvariant(program, inv);
    expect(result.valid).toBe(false);
    if (result.valid) return;
    expect(result.errors.map((e) => e.tag)).toEqual(['Ghost', 'Phantom']);
  });
});

// ---------------------------------------------------------------------------
// Property 27
// ---------------------------------------------------------------------------

const step: StepFn = (p, s, i) => stepScanCycle(p, s, i).nextState;

/** Independent reference: reads values directly and uses array combinators, not the evaluator's loops. */
function referenceValue(inv: Invariant, state: PlcState): boolean {
  switch (inv.node) {
    case 'ref': {
      const r = inv.ref;
      if (r.sort === 'timer') return state.timers[r.name]?.[r.status] === 1;
      const v = r.name in state.inputImage ? state.inputImage[r.name] : state.bits[r.name];
      return v === 1;
    }
    case 'and':
      return inv.operands.map((o) => referenceValue(o, state)).every((b) => b);
    case 'or':
      return inv.operands.map((o) => referenceValue(o, state)).some((b) => b);
    case 'mutex':
      return inv.operands.filter((o) => referenceValue(o, state)).length <= 1;
    case 'not':
      return !referenceValue(inv.operand, state);
    case 'implies':
      return !referenceValue(inv.left, state) || referenceValue(inv.right, state);
  }
}

describe('Invariant properties', () => {
  // Feature: plc-verifier, Property 27: Invariant boolean semantics
  // For all Invariants and PLC_States, evaluateInvariant returns the value of an independent
  // reference boolean evaluation, with IMPLIES(a,b) = NOT a OR b and MUTEX TRUE exactly when
  // at most one operand is TRUE.
  // **Validates: Requirements 7.2**
  it('Property 27: evaluateInvariant matches reference boolean semantics', () => {
    fc.assert(
      fc.property(
        programStateArbitrary(step, { maxRungs: 4 }, 6).chain(({ program, state }) =>
          fc.tuple(fc.constant(state), invariantArbitrary(program, { maxDepth: 3 })),
        ),
        ([state, inv]) => {
          expect(evaluateInvariant(inv, state)).toBe(referenceValue(inv, state));
        },
      ),
      { numRuns: 200, seed: 27 },
    );
  });
});

/** Independent walk collecting referenced tag names and operator names used. */
function collectNamesAndOps(inv: Invariant, names: Set<string>, ops: Set<string>): void {
  switch (inv.node) {
    case 'ref':
      names.add(inv.ref.name);
      return;
    case 'and':
    case 'or':
    case 'mutex':
      ops.add(inv.node.toUpperCase());
      inv.operands.forEach((o) => collectNamesAndOps(o, names, ops));
      return;
    case 'not':
      ops.add('NOT');
      collectNamesAndOps(inv.operand, names, ops);
      return;
    case 'implies':
      ops.add('IMPLIES');
      collectNamesAndOps(inv.left, names, ops);
      collectNamesAndOps(inv.right, names, ops);
      return;
  }
}

describe('Invariant rendering properties', () => {
  // Feature: plc-verifier, Property 28: Rendered invariant names its tags and operators
  // For all Invariants, renderInvariant produces a string containing the name of every
  // referenced tag and the operator name of every operator used.
  // **Validates: Requirements 7.4**
  it('Property 28: renderInvariant names every referenced tag and operator', () => {
    fc.assert(
      fc.property(
        validProgramArbitrary({ maxRungs: 4 }).chain((p) => invariantArbitrary(p, { maxDepth: 3 })),
        (inv) => {
          const rendered = renderInvariant(inv);
          const names = new Set<string>();
          const ops = new Set<string>();
          collectNamesAndOps(inv, names, ops);
          for (const name of names) expect(rendered).toContain(name);
          for (const op of ops) expect(rendered).toContain(op);
        },
      ),
      { numRuns: 200, seed: 28 },
    );
  });
});

describe('Binary MUTEX properties', () => {
  // Feature: plc-verifier, Property 29: Binary MUTEX equals NOT-AND
  // For all PLC_States and operand pairs (a, b), MUTEX(a, b) evaluates equal to NOT (a AND b).
  // **Validates: Requirements 7.5**
  it('Property 29: MUTEX(a, b) equals NOT(AND(a, b))', () => {
    fc.assert(
      fc.property(
        programStateArbitrary(step, { maxRungs: 4 }, 6).chain(({ program, state }) =>
          fc.tuple(
            fc.constant(state),
            invariantArbitrary(program, { maxDepth: 2 }),
            invariantArbitrary(program, { maxDepth: 2 }),
          ),
        ),
        ([state, a, b]) => {
          const mutex: Invariant = { node: 'mutex', operands: [a, b] };
          const notAnd: Invariant = { node: 'not', operand: { node: 'and', operands: [a, b] } };
          expect(evaluateInvariant(mutex, state)).toBe(evaluateInvariant(notAnd, state));
        },
      ),
      { numRuns: 200, seed: 29 },
    );
  });
});
