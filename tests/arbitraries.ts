/**
 * Shared fast-check generators for the plc-verifier test suites.
 *
 * Requirement 15.3: valid Programs with 1-8 input tags, 1-6 bit tags, 0-2 Timers with
 * presets 1-5, and 1-8 Rungs containing series and parallel Contacts.
 *
 * Everything here is deterministic given the fast-check seed. Tag names use disjoint
 * prefixes (`I`, `B`, `T`) so generated declarations never collide, and every reference
 * is drawn from the declared pool, so `validProgramArbitrary` output always passes
 * `validateProgram`.
 *
 * Size options let BFS/fuzzer property tests ask for smaller Programs to stay fast.
 */

import fc from 'fast-check';
import type {
  Bit,
  CoilOp,
  Contact,
  ContactElement,
  ContactNetwork,
  InputVector,
  OutputInstruction,
  PlcState,
  Program,
  Rung,
  SeriesPath,
  TagRef,
  TimerDecl,
  TimerState,
  TimerStatusBit,
} from '../src/plc/types';
import type { ValidationErrorCode } from '../src/plc/validate';
import type { Invariant } from '../src/verifier/invariant';

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface ProgramArbitraryOptions {
  /** Input tag count range. Clamped to 1..8. Default 1..8. */
  readonly minInputs?: number;
  readonly maxInputs?: number;
  /** Bit tag count range. Clamped to 1..6. Default 1..6. */
  readonly minBits?: number;
  readonly maxBits?: number;
  /** Timer count range. Clamped to 0..2. Default 0..2. */
  readonly minTimers?: number;
  readonly maxTimers?: number;
  /** Maximum Timer preset. Clamped to 1..5. Default 5. */
  readonly maxPreset?: number;
  /** Rung count range. Clamped to 1..8. Default 1..8. */
  readonly minRungs?: number;
  readonly maxRungs?: number;
  /** Nesting depth of parallel Branches. Default 2. */
  readonly maxBranchDepth?: number;
}

interface ResolvedOptions {
  readonly minInputs: number;
  readonly maxInputs: number;
  readonly minBits: number;
  readonly maxBits: number;
  readonly minTimers: number;
  readonly maxTimers: number;
  readonly maxPreset: number;
  readonly minRungs: number;
  readonly maxRungs: number;
  readonly maxBranchDepth: number;
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Math.trunc(value)));
}

function resolveOptions(o: ProgramArbitraryOptions): ResolvedOptions {
  const maxInputs = clamp(o.maxInputs ?? 8, 1, 8);
  const maxBits = clamp(o.maxBits ?? 6, 1, 6);
  const maxTimers = clamp(o.maxTimers ?? 2, 0, 2);
  const maxRungs = clamp(o.maxRungs ?? 8, 1, 8);
  return {
    minInputs: clamp(o.minInputs ?? 1, 1, maxInputs),
    maxInputs,
    minBits: clamp(o.minBits ?? 1, 1, maxBits),
    maxBits,
    minTimers: clamp(o.minTimers ?? 0, 0, maxTimers),
    maxTimers,
    maxPreset: clamp(o.maxPreset ?? 5, 1, 5),
    minRungs: clamp(o.minRungs ?? 1, 1, maxRungs),
    maxRungs,
    maxBranchDepth: clamp(o.maxBranchDepth ?? 2, 0, 4),
  };
}

// ---------------------------------------------------------------------------
// Declarations and reference pools
// ---------------------------------------------------------------------------

/** Declared tags of a Program, used to draw references for rungs. */
export interface TagPool {
  readonly inputs: readonly string[];
  readonly bits: readonly string[];
  readonly timers: readonly string[];
}

const TIMER_STATUS_BITS: readonly TimerStatusBit[] = ['EN', 'TT', 'DN'];
const COIL_OPS: readonly CoilOp[] = ['OTE', 'OTL', 'OTU'];

function names(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => `${prefix}${i}`);
}

/** Every TagRef a Contact may read in a Program with the given pool. */
export function contactRefs(pool: TagPool): readonly TagRef[] {
  const refs: TagRef[] = [];
  for (const name of pool.inputs) refs.push({ sort: 'tag', name });
  for (const name of pool.bits) refs.push({ sort: 'tag', name });
  for (const name of pool.timers) {
    for (const status of TIMER_STATUS_BITS) refs.push({ sort: 'timer', name, status });
  }
  return refs;
}

function poolOf(program: Program): TagPool {
  return {
    inputs: program.inputs,
    bits: program.bits,
    timers: program.timers.map((t) => t.name),
  };
}

// ---------------------------------------------------------------------------
// Contact networks and outputs
// ---------------------------------------------------------------------------

function contactArbitrary(refs: readonly TagRef[]): fc.Arbitrary<Contact> {
  return fc
    .tuple(fc.constantFrom<'XIC' | 'XIO'>('XIC', 'XIO'), fc.constantFrom(...refs))
    .map(([kind, ref]) => ({ kind, ref }));
}

function seriesPathArbitrary(
  refs: readonly TagRef[],
  depth: number,
  maxElements: number,
): fc.Arbitrary<SeriesPath> {
  const contactEl: fc.Arbitrary<ContactElement> = contactArbitrary(refs).map((contact) => ({
    type: 'contact',
    contact,
  }));
  const element: fc.Arbitrary<ContactElement> =
    depth <= 0
      ? contactEl
      : fc.oneof(
          { weight: 3, arbitrary: contactEl },
          {
            weight: 1,
            arbitrary: fc
              .array(seriesPathArbitrary(refs, depth - 1, 3), { minLength: 1, maxLength: 3 })
              .map((paths): ContactElement => ({ type: 'branch', branch: { paths } })),
          },
        );
  return fc
    .array(element, { minLength: 0, maxLength: maxElements })
    .map((elements) => ({ elements }));
}

/** Contact_Network over the pool. May be empty (Req 2.6) and may contain nested Branches. */
export function networkArbitrary(pool: TagPool, maxBranchDepth = 2): fc.Arbitrary<ContactNetwork> {
  return seriesPathArbitrary(contactRefs(pool), maxBranchDepth, 4).map((path) => ({ path }));
}

function coilArbitrary(bits: readonly string[]): fc.Arbitrary<OutputInstruction> {
  return fc
    .tuple(fc.constantFrom(...COIL_OPS), fc.constantFrom(...bits))
    .map(([op, target]): OutputInstruction => ({ op, target }));
}

function outputArbitrary(pool: TagPool): fc.Arbitrary<OutputInstruction> {
  const coil = coilArbitrary(pool.bits);
  if (pool.timers.length === 0) return coil;
  const ton = fc
    .constantFrom(...pool.timers)
    .map((timer): OutputInstruction => ({ op: 'TON', timer }));
  return fc.oneof({ weight: 3, arbitrary: coil }, { weight: 1, arbitrary: ton });
}

function rungBodyArbitrary(
  pool: TagPool,
  maxBranchDepth: number,
): fc.Arbitrary<Omit<Rung, 'id'>> {
  return fc
    .tuple(
      networkArbitrary(pool, maxBranchDepth),
      fc.array(outputArbitrary(pool), { minLength: 1, maxLength: 3 }),
    )
    .map(([network, outputs]) => ({ network, outputs }));
}

// ---------------------------------------------------------------------------
// Valid Programs
// ---------------------------------------------------------------------------

/** Valid Programs per Requirement 15.3. Every generated value passes `validateProgram`. */
export function validProgramArbitrary(options: ProgramArbitraryOptions = {}): fc.Arbitrary<Program> {
  const o = resolveOptions(options);
  return fc
    .tuple(
      fc.integer({ min: o.minInputs, max: o.maxInputs }),
      fc.integer({ min: o.minBits, max: o.maxBits }),
      fc.array(fc.integer({ min: 1, max: o.maxPreset }), {
        minLength: o.minTimers,
        maxLength: o.maxTimers,
      }),
    )
    .chain(([nInputs, nBits, presets]) => {
      const timers: TimerDecl[] = presets.map((preset, i) => ({ name: `T${i}`, preset }));
      const pool: TagPool = {
        inputs: names('I', nInputs),
        bits: names('B', nBits),
        timers: timers.map((t) => t.name),
      };
      return fc
        .array(rungBodyArbitrary(pool, o.maxBranchDepth), {
          minLength: o.minRungs,
          maxLength: o.maxRungs,
        })
        .map(
          (bodies): Program => ({
            inputs: pool.inputs,
            bits: pool.bits,
            timers,
            rungs: bodies.map((body, i) => ({ id: `R${i}`, ...body })),
          }),
        );
    });
}

/**
 * Valid Programs in which at least two Rungs write the same bit tag (dual coil, Req 1.11).
 * Two extra rungs are appended, each writing a coil to the same declared bit.
 */
export function dualCoilProgramArbitrary(
  options: ProgramArbitraryOptions = {},
): fc.Arbitrary<Program> {
  const o = resolveOptions({ ...options, maxRungs: Math.min(options.maxRungs ?? 6, 6) });
  return validProgramArbitrary(o).chain((program) => {
    const pool = poolOf(program);
    return fc
      .tuple(
        fc.constantFrom(...program.bits),
        networkArbitrary(pool, o.maxBranchDepth),
        networkArbitrary(pool, o.maxBranchDepth),
        fc.constantFrom(...COIL_OPS),
        fc.constantFrom(...COIL_OPS),
      )
      .map(([target, netA, netB, opA, opB]): Program => ({
        ...program,
        rungs: [
          ...program.rungs,
          { id: 'RDC0', network: netA, outputs: [{ op: opA, target }] },
          { id: 'RDC1', network: netB, outputs: [{ op: opB, target }] },
        ],
      }));
  });
}

// ---------------------------------------------------------------------------
// Corrupted Programs
// ---------------------------------------------------------------------------

/** A Program with exactly one injected structural error and the code it should trigger. */
export interface CorruptedProgram {
  readonly program: Program;
  readonly expectedCode: ValidationErrorCode;
}

const EMPTY_NETWORK: ContactNetwork = { path: { elements: [] } };

function appendRung(program: Program, rung: Rung): Program {
  return { ...program, rungs: [...program.rungs, rung] };
}

/**
 * Takes a valid Program and injects one structural error. The injected error is chosen so
 * it does not cause any other error code, so `expectedCode` is the only code reported.
 */
export function corruptedProgramArbitrary(
  options: ProgramArbitraryOptions = {},
): fc.Arbitrary<CorruptedProgram> {
  return fc
    .tuple(
      validProgramArbitrary(options),
      fc.constantFrom<ValidationErrorCode>(
        'UNKNOWN_TAG',
        'WRITE_TO_READONLY',
        'DUPLICATE_RUNG_ID',
        'DUPLICATE_TAG',
        'INVALID_TIMER_PRESET',
        'EMPTY_OUTPUT',
        'TOO_MANY_INPUTS',
      ),
      fc.boolean(),
      fc.constantFrom(0, -1, -3, 1.5, 2.25),
      fc.integer({ min: 9, max: 12 }),
    )
    .map(([program, code, flag, badPreset, inputCount]): CorruptedProgram => {
      const firstBit = program.bits[0] ?? 'B0';
      const firstInput = program.inputs[0] ?? 'I0';
      switch (code) {
        case 'UNKNOWN_TAG': {
          // Either a contact or a coil names an undeclared tag.
          const rung: Rung = flag
            ? {
                id: 'RX',
                network: {
                  path: {
                    elements: [
                      { type: 'contact', contact: { kind: 'XIC', ref: { sort: 'tag', name: 'ZZ_UNDECLARED' } } },
                    ],
                  },
                },
                outputs: [{ op: 'OTE', target: firstBit }],
              }
            : { id: 'RX', network: EMPTY_NETWORK, outputs: [{ op: 'OTE', target: 'ZZ_UNDECLARED' }] };
          return { program: appendRung(program, rung), expectedCode: code };
        }
        case 'WRITE_TO_READONLY': {
          // Coil targets an input tag, or a declared Timer when one exists.
          const timer = program.timers[0];
          const target = flag && timer !== undefined ? timer.name : firstInput;
          const rung: Rung = { id: 'RX', network: EMPTY_NETWORK, outputs: [{ op: 'OTL', target }] };
          return { program: appendRung(program, rung), expectedCode: code };
        }
        case 'DUPLICATE_RUNG_ID': {
          const first = program.rungs[0];
          const id = first !== undefined ? first.id : 'R0';
          const rung: Rung = { id, network: EMPTY_NETWORK, outputs: [{ op: 'OTE', target: firstBit }] };
          return { program: appendRung(program, rung), expectedCode: code };
        }
        case 'DUPLICATE_TAG':
          // Re-declare an input name as a bit tag (cross-category duplicate).
          return { program: { ...program, bits: [...program.bits, firstInput] }, expectedCode: code };
        case 'INVALID_TIMER_PRESET':
          return {
            program: { ...program, timers: [...program.timers, { name: 'TX', preset: badPreset }] },
            expectedCode: code,
          };
        case 'EMPTY_OUTPUT':
          return {
            program: appendRung(program, { id: 'RX', network: EMPTY_NETWORK, outputs: [] }),
            expectedCode: code,
          };
        case 'TOO_MANY_INPUTS': {
          const extra = names('IX', inputCount - program.inputs.length);
          return { program: { ...program, inputs: [...program.inputs, ...extra] }, expectedCode: code };
        }
      }
    });
}

// ---------------------------------------------------------------------------
// Input vectors and reachable states
// ---------------------------------------------------------------------------

/** An Input_Vector assigning a Bit to every declared input tag of `program`. */
export function inputVectorArbitrary(program: Program): fc.Arbitrary<InputVector> {
  const n = program.inputs.length;
  return fc
    .array(fc.constantFrom<Bit>(0, 1), { minLength: n, maxLength: n })
    .map((bits): InputVector => {
      const v: Record<string, Bit> = {};
      program.inputs.forEach((name, i) => {
        v[name] = bits[i] ?? 0;
      });
      return v;
    });
}

/** A sequence of Input_Vectors for `program`. */
export function inputSequenceArbitrary(
  program: Program,
  minLength = 0,
  maxLength = 8,
): fc.Arbitrary<readonly InputVector[]> {
  return fc.array(inputVectorArbitrary(program), { minLength, maxLength });
}

/**
 * Zeroed PLC_State for `program`, built locally so this module does not depend on
 * `src/plc/state.ts`. Matches Requirement 2.1.
 */
export function zeroState(program: Program): PlcState {
  const inputImage: Record<string, Bit> = {};
  for (const name of program.inputs) inputImage[name] = 0;
  const bits: Record<string, Bit> = {};
  for (const name of program.bits) bits[name] = 0;
  const timers: Record<string, TimerState> = {};
  for (const t of program.timers) timers[t.name] = { EN: 0, TT: 0, DN: 0, acc: 0, preset: t.preset };
  return { inputImage, bits, timers, scan: 0 };
}

/** One scan step, e.g. `(p, s, i) => stepScanCycle(p, s, i).nextState`. */
export type StepFn = (program: Program, state: PlcState, input: InputVector) => PlcState;

export interface ProgramState {
  readonly program: Program;
  /** Reachable state obtained by applying `inputs` from the initial state. */
  readonly state: PlcState;
  /** The input sequence that produced `state`. */
  readonly inputs: readonly InputVector[];
}

/** Reachable PLC_State of `program`, produced by running a random input sequence. */
export function reachableStateArbitrary(
  program: Program,
  step: StepFn,
  maxSteps = 8,
): fc.Arbitrary<Omit<ProgramState, 'program'>> {
  return inputSequenceArbitrary(program, 0, maxSteps).map((inputs) => {
    let state = zeroState(program);
    for (const input of inputs) state = step(program, state, input);
    return { state, inputs };
  });
}

/**
 * A valid Program paired with a reachable PLC_State. The scan evaluator is injected so this
 * module stays independent of `src/plc/scan.ts`.
 */
export function programStateArbitrary(
  step: StepFn,
  options: ProgramArbitraryOptions = {},
  maxSteps = 8,
): fc.Arbitrary<ProgramState> {
  return validProgramArbitrary(options).chain((program) =>
    reachableStateArbitrary(program, step, maxSteps).map(({ state, inputs }) => ({
      program,
      state,
      inputs,
    })),
  );
}

// ---------------------------------------------------------------------------
// Single-field mutators (Property 25)
// ---------------------------------------------------------------------------

export type MutationKind = 'instruction-type' | 'referenced-tag' | 'rung-order' | 'timer-preset';

export interface ProgramMutation {
  readonly kind: MutationKind;
  readonly description: string;
  readonly original: Program;
  /** Valid Program differing from `original` in exactly one semantic field. */
  readonly mutated: Program;
}

interface MutationCandidate {
  readonly kind: MutationKind;
  readonly description: string;
  readonly apply: () => Program;
}

/** Rebuilds a path, replacing the contact at depth-first index `target` via `fn`. */
function mapContactAt(
  path: SeriesPath,
  target: number,
  fn: (c: Contact) => Contact,
  counter: { n: number },
): SeriesPath {
  return {
    elements: path.elements.map((el): ContactElement => {
      if (el.type === 'contact') {
        const idx = counter.n++;
        return idx === target ? { type: 'contact', contact: fn(el.contact) } : el;
      }
      return {
        type: 'branch',
        branch: { paths: el.branch.paths.map((p) => mapContactAt(p, target, fn, counter)) },
      };
    }),
  };
}

function collectContacts(path: SeriesPath, out: Contact[]): void {
  for (const el of path.elements) {
    if (el.type === 'contact') out.push(el.contact);
    else for (const p of el.branch.paths) collectContacts(p, out);
  }
}

function sameRef(a: TagRef, b: TagRef): boolean {
  if (a.sort === 'tag' && b.sort === 'tag') return a.name === b.name;
  if (a.sort === 'timer' && b.sort === 'timer') return a.name === b.name && a.status === b.status;
  return false;
}

function replaceRung(program: Program, index: number, rung: Rung): Program {
  return { ...program, rungs: program.rungs.map((r, i) => (i === index ? rung : r)) };
}

function replaceOutput(program: Program, ri: number, oi: number, out: OutputInstruction): Program {
  const rung = program.rungs[ri];
  if (rung === undefined) return program;
  return replaceRung(program, ri, {
    ...rung,
    outputs: rung.outputs.map((o, i) => (i === oi ? out : o)),
  });
}

/** Every valid single-field mutation of `program`. Never empty: each Rung has an output. */
export function mutationCandidates(program: Program): readonly MutationCandidate[] {
  const out: MutationCandidate[] = [];
  const refs = contactRefs(poolOf(program));

  program.rungs.forEach((rung, ri) => {
    // Contacts: flip XIC/XIO, or retarget to another declared reference.
    const contacts: Contact[] = [];
    collectContacts(rung.network.path, contacts);
    contacts.forEach((contact, ci) => {
      const withContact = (fn: (c: Contact) => Contact) => (): Program =>
        replaceRung(program, ri, {
          ...rung,
          network: { path: mapContactAt(rung.network.path, ci, fn, { n: 0 }) },
        });
      out.push({
        kind: 'instruction-type',
        description: `rung ${rung.id} contact ${ci} kind flip`,
        apply: withContact((c) => ({ ...c, kind: c.kind === 'XIC' ? 'XIO' : 'XIC' })),
      });
      for (const ref of refs) {
        if (sameRef(ref, contact.ref)) continue;
        out.push({
          kind: 'referenced-tag',
          description: `rung ${rung.id} contact ${ci} ref change`,
          apply: withContact((c) => ({ ...c, ref })),
        });
      }
    });

    // Outputs: change opcode or target.
    rung.outputs.forEach((output, oi) => {
      if (output.op === 'TON') {
        const bit = program.bits[0];
        if (bit !== undefined) {
          out.push({
            kind: 'instruction-type',
            description: `rung ${rung.id} output ${oi} TON -> OTE`,
            apply: () => replaceOutput(program, ri, oi, { op: 'OTE', target: bit }),
          });
        }
        for (const t of program.timers) {
          if (t.name === output.timer) continue;
          out.push({
            kind: 'referenced-tag',
            description: `rung ${rung.id} output ${oi} timer -> ${t.name}`,
            apply: () => replaceOutput(program, ri, oi, { op: 'TON', timer: t.name }),
          });
        }
        return;
      }
      for (const op of COIL_OPS) {
        if (op === output.op) continue;
        out.push({
          kind: 'instruction-type',
          description: `rung ${rung.id} output ${oi} ${output.op} -> ${op}`,
          apply: () => replaceOutput(program, ri, oi, { op, target: output.target }),
        });
      }
      for (const bit of program.bits) {
        if (bit === output.target) continue;
        out.push({
          kind: 'referenced-tag',
          description: `rung ${rung.id} output ${oi} target -> ${bit}`,
          apply: () => replaceOutput(program, ri, oi, { op: output.op, target: bit }),
        });
      }
    });
  });

  // Rung order: swap adjacent rungs (ids are unique, so the order always changes).
  for (let i = 0; i + 1 < program.rungs.length; i++) {
    out.push({
      kind: 'rung-order',
      description: `swap rungs ${i} and ${i + 1}`,
      apply: () => {
        const rungs = [...program.rungs];
        const a = rungs[i];
        const b = rungs[i + 1];
        if (a !== undefined && b !== undefined) {
          rungs[i] = b;
          rungs[i + 1] = a;
        }
        return { ...program, rungs };
      },
    });
  }

  // Timer preset: +1, and -1 when it stays positive.
  program.timers.forEach((t, ti) => {
    const deltas = t.preset > 1 ? [1, -1] : [1];
    for (const d of deltas) {
      out.push({
        kind: 'timer-preset',
        description: `timer ${t.name} preset ${t.preset} -> ${t.preset + d}`,
        apply: () => ({
          ...program,
          timers: program.timers.map((x, i) => (i === ti ? { ...x, preset: x.preset + d } : x)),
        }),
      });
    }
  });

  return out;
}

/** A valid Program paired with one single-field mutation of it. */
export function programMutationArbitrary(
  options: ProgramArbitraryOptions = {},
): fc.Arbitrary<ProgramMutation> {
  return validProgramArbitrary(options).chain((original) =>
    fc.constantFrom(...mutationCandidates(original)).map(
      (c): ProgramMutation => ({
        kind: c.kind,
        description: c.description,
        original,
        mutated: c.apply(),
      }),
    ),
  );
}

// ---------------------------------------------------------------------------
// Invariants (Req 15.3)
// ---------------------------------------------------------------------------

export interface InvariantArbitraryOptions {
  /** Maximum operator nesting depth above the leaf refs. Clamped to 0..4. Default 2. */
  readonly maxDepth?: number;
  /** Maximum operand count for AND / OR / MUTEX. Clamped to 2..4. Default 3. */
  readonly maxOperands?: number;
}

/**
 * Invariants over `program`'s declared input tags, bit tags, and Timer status bits, using
 * every node type (`ref`, `and`, `or`, `mutex`, `not`, `implies`). Every leaf is drawn from
 * the declared pool, so the result always passes `validateInvariant(program, inv)`.
 * Depth and arity are bounded so evaluation stays cheap inside BFS property tests.
 */
export function invariantArbitrary(
  program: Program,
  options: InvariantArbitraryOptions = {},
): fc.Arbitrary<Invariant> {
  const maxDepth = clamp(options.maxDepth ?? 2, 0, 4);
  const maxOperands = clamp(options.maxOperands ?? 3, 2, 4);
  const refs = contactRefs(poolOf(program));
  const leaf: fc.Arbitrary<Invariant> = fc
    .constantFrom(...refs)
    .map((ref): Invariant => ({ node: 'ref', ref }));

  const build = (depth: number): fc.Arbitrary<Invariant> => {
    if (depth <= 0) return leaf;
    const sub = build(depth - 1);
    const nary = (node: 'and' | 'or' | 'mutex', minLength: number): fc.Arbitrary<Invariant> =>
      fc
        .array(sub, { minLength, maxLength: maxOperands })
        .map((operands): Invariant => ({ node, operands }));
    return fc.oneof(
      { weight: 2, arbitrary: leaf },
      { weight: 1, arbitrary: nary('and', 1) },
      { weight: 1, arbitrary: nary('or', 1) },
      { weight: 1, arbitrary: nary('mutex', 2) },
      { weight: 1, arbitrary: sub.map((operand): Invariant => ({ node: 'not', operand })) },
      {
        weight: 1,
        arbitrary: fc
          .tuple(sub, sub)
          .map(([left, right]): Invariant => ({ node: 'implies', left, right })),
      },
    );
  };
  return build(maxDepth);
}
