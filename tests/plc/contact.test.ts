import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { stepScanCycle } from '../../src/plc/scan';
import type {
  Bit,
  ContactElement,
  ContactNetwork,
  InputVector,
  PlcState,
  Program,
  SeriesPath,
  TagRef,
} from '../../src/plc/types';
import {
  inputVectorArbitrary,
  networkArbitrary,
  programStateArbitrary,
  type StepFn,
} from '../arbitraries';

const step: StepFn = (p, s, i) => stepScanCycle(p, s, i).nextState;

// ---------------------------------------------------------------------------
// Independent reference semantics (written without reference to src/plc/scan.ts)
// ---------------------------------------------------------------------------

interface RefEnv {
  readonly inputs: ReadonlySet<string>;
  readonly input: InputVector;
  readonly state: PlcState;
}

function refValue(env: RefEnv, ref: TagRef): Bit {
  if (ref.sort === 'timer') {
    const t = env.state.timers[ref.name];
    if (t === undefined) throw new Error(`missing timer ${ref.name}`);
    return t[ref.status];
  }
  const v = env.inputs.has(ref.name) ? env.input[ref.name] : env.state.bits[ref.name];
  if (v === undefined) throw new Error(`missing tag ${ref.name}`);
  return v;
}

function refElement(env: RefEnv, el: ContactElement): boolean {
  if (el.type === 'contact') {
    const v = refValue(env, el.contact.ref);
    return el.contact.kind === 'XIC' ? v === 1 : v === 0;
  }
  // Branch: TRUE exactly when at least one path is TRUE.
  return el.branch.paths.some((p) => refPath(env, p));
}

/** Series path: TRUE exactly when every element is TRUE (empty => TRUE). */
function refPath(env: RefEnv, path: SeriesPath): boolean {
  return path.elements.every((el) => refElement(env, el));
}

// ---------------------------------------------------------------------------
// Generator: a probe network placed as rung 0 of a Program with a reachable state
// ---------------------------------------------------------------------------

interface ProbeCase {
  readonly program: Program;
  readonly state: PlcState;
  readonly input: InputVector;
  readonly network: ContactNetwork;
}

/**
 * The probe rung is prepended so its Rung_Condition depends only on the supplied
 * PLC_State and Input_Vector (no earlier in-scan writes), making the reference
 * evaluation independent of the evaluator's write ordering.
 */
const probeCaseArbitrary: fc.Arbitrary<ProbeCase> = programStateArbitrary(step, {}, 6).chain(
  ({ program, state }) => {
    const pool = {
      inputs: program.inputs,
      bits: program.bits,
      timers: program.timers.map((t) => t.name),
    };
    return fc
      .tuple(networkArbitrary(pool, 3), inputVectorArbitrary(program))
      .map(([network, input]): ProbeCase => {
        const target = program.bits[0] ?? 'B0';
        return {
          program: {
            ...program,
            rungs: [{ id: 'RPROBE', network, outputs: [{ op: 'OTE', target }] }, ...program.rungs],
          },
          state,
          input,
          network,
        };
      });
  },
);

describe('contact network semantics', () => {
  it('Property 7: contact network matches boolean reference semantics', () => {
    // Feature: plc-verifier, Property 7: For all Contact_Networks and PLC_States, the evaluator's
    // Rung_Condition equals an independent reference evaluation in which a series path is TRUE
    // exactly when all its elements are TRUE and a Branch is TRUE exactly when at least one of
    // its paths is TRUE.
    // **Validates: Requirements 2.5**
    fc.assert(
      fc.property(probeCaseArbitrary, ({ program, state, input, network }) => {
        const env: RefEnv = { inputs: new Set(program.inputs), input, state };
        const expected = refPath(env, network.path);
        const { snapshot } = stepScanCycle(program, state, input);
        const probe = snapshot.rungs[0];
        expect(probe?.id).toBe('RPROBE');
        expect(probe?.condition).toBe(expected);
      }),
      { numRuns: 200, seed: 7007 },
    );
  });
});
