import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createInitialState } from '../../src/plc/state';
import type { PlcState, Program, TagRef } from '../../src/plc/types';
import { analyzeBlame, blamedTagRefs, type BlameEntry } from '../../src/verifier/blame';
import { verifyProgramBFS, type BfsSuccess } from '../../src/verifier/bfs';
import { invariantTagRefs, renderInvariant, type Invariant } from '../../src/verifier/invariant';
import { replayTrace, type CounterexampleTrace } from '../../src/verifier/replay';
import { inputSequenceArbitrary, invariantArbitrary, validProgramArbitrary } from '../arbitraries';

const tag = (name: string): TagRef => ({ sort: 'tag', name });
const ref = (name: string): Invariant => ({ node: 'ref', ref: tag(name) });
const xic = (name: string) => ({ type: 'contact', contact: { kind: 'XIC', ref: tag(name) } }) as const;
const xio = (name: string) => ({ type: 'contact', contact: { kind: 'XIO', ref: tag(name) } }) as const;

function expectViolation(program: Program, invariant: Invariant): BfsSuccess {
  const result = verifyProgramBFS(program, invariant);
  if (!result.ok) throw new Error(`unexpected validation errors: ${JSON.stringify(result.errors)}`);
  expect(result.receipt.verdict).toBe('VIOLATION');
  return result;
}

/** Forward rung is interlocked against reverse, but the reverse rung has no interlock. */
const reversingMotor: Program = {
  inputs: ['Start_Fwd', 'Start_Rev'],
  bits: ['Motor_Fwd', 'Motor_Rev'],
  timers: [],
  rungs: [
    {
      id: 'fwd_motor',
      network: { path: { elements: [xic('Start_Fwd'), xio('Motor_Rev')] } },
      outputs: [{ op: 'OTE', target: 'Motor_Fwd' }],
    },
    {
      id: 'rev_motor',
      network: { path: { elements: [xic('Start_Rev')] } },
      outputs: [{ op: 'OTE', target: 'Motor_Rev' }],
    },
  ],
};
const motorMutex: Invariant = { node: 'mutex', operands: [ref('Motor_Fwd'), ref('Motor_Rev')] };

describe('analyzeBlame (examples)', () => {
  it('attaches a Blame_Report to a BFS VIOLATION with the expected sentences (Req 10.1, 10.6)', () => {
    const result = expectViolation(reversingMotor, motorMutex);
    expect(result.trace).toHaveLength(1);
    expect(result.blame).toBeDefined();
    const blame = result.blame!;

    const fwd =
      'Scan 1, rung 0 (fwd_motor): OTE Motor_Fwd set TRUE because XIC Start_Fwd was TRUE and XIO Motor_Rev was TRUE.';
    const rev = 'Scan 1, rung 1 (rev_motor): OTE Motor_Rev set TRUE because XIC Start_Rev was TRUE.';
    expect(blame.entries.map((e) => e.sentence)).toEqual([fwd, rev]);
    expect(blame.entries.map((e) => [e.scan, e.rungIndex, e.rungId, e.op, e.tag, e.value])).toEqual([
      [1, 0, 'fwd_motor', 'OTE', 'Motor_Fwd', 1],
      [1, 1, 'rev_motor', 'OTE', 'Motor_Rev', 1],
    ]);
    expect(blame.summary).toBe(`Invariant MUTEX(Motor_Fwd, Motor_Rev) violated at scan 1. ${fwd} ${rev}`);
    // The BFS-attached report equals a direct call on the same trace.
    expect(analyzeBlame(result.trace, motorMutex)).toEqual(blame);
  });

  it('blames a Timer status bit with the timer name in tag and the bit in status', () => {
    const program: Program = {
      inputs: ['Run'],
      bits: [],
      timers: [{ name: 'T1', preset: 2 }],
      rungs: [{ id: 'timing', network: { path: { elements: [xic('Run')] } }, outputs: [{ op: 'TON', timer: 'T1' }] }],
    };
    const invariant: Invariant = { node: 'not', operand: { node: 'ref', ref: { sort: 'timer', name: 'T1', status: 'DN' } } };
    const blame = expectViolation(program, invariant).blame!;

    expect(blame.entries).toHaveLength(1);
    const entry = blame.entries[0]!;
    expect(entry).toMatchObject({ scan: 2, rungIndex: 0, rungId: 'timing', op: 'TON', tag: 'T1', status: 'DN', value: 1 });
    expect(entry.sentence).toBe('Scan 2, rung 0 (timing): TON T1 set DN TRUE because XIC Run was TRUE.');
  });

  it('blames an input tag with an INPUT entry naming the final Input_Vector value (Req 10.4)', () => {
    const program: Program = {
      inputs: ['Estop'],
      bits: ['Lamp'],
      timers: [],
      rungs: [{ id: 'lamp', network: { path: { elements: [xic('Estop')] } }, outputs: [{ op: 'OTE', target: 'Lamp' }] }],
    };
    const invariant: Invariant = { node: 'not', operand: ref('Estop') };
    const blame = expectViolation(program, invariant).blame!;

    expect(blame.entries).toEqual([
      {
        scan: 1,
        rungIndex: -1,
        rungId: '',
        op: 'INPUT',
        tag: 'Estop',
        value: 1,
        contacts: [],
        sentence: 'Scan 1: input Estop was TRUE in the applied Input_Vector.',
      },
    ]);
  });

  it('attributes a latched bit to the earlier scan where it last changed, ordered by scan (Req 10.5, 10.7)', () => {
    const program: Program = {
      inputs: ['Go', 'Set'],
      bits: ['Latched', 'Out'],
      timers: [],
      rungs: [
        { id: 'latch', network: { path: { elements: [xic('Set')] } }, outputs: [{ op: 'OTL', target: 'Latched' }] },
        { id: 'drive', network: { path: { elements: [xic('Go')] } }, outputs: [{ op: 'OTE', target: 'Out' }] },
      ],
    };
    const invariant: Invariant = { node: 'not', operand: { node: 'and', operands: [ref('Latched'), ref('Out')] } };
    const trace = replayTrace(program, [
      { Go: 0, Set: 1 },
      { Go: 1, Set: 0 },
    ]);
    const blame = analyzeBlame(trace, invariant);

    expect(blame.entries.map((e) => e.sentence)).toEqual([
      'Scan 1, rung 0 (latch): OTL Latched set TRUE because XIC Set was TRUE.',
      'Scan 2, rung 1 (drive): OTE Out set TRUE because XIC Go was TRUE.',
    ]);
    expect(blame.summary.startsWith('Invariant NOT(AND(Latched, Out)) violated at scan 2.')).toBe(true);
  });

  it('returns no entries for an empty trace (violation in the initial state)', () => {
    const blame = analyzeBlame([], { node: 'ref', ref: tag('Motor_Fwd') });
    expect(blame.entries).toEqual([]);
    expect(blame.summary).toBe('Invariant Motor_Fwd is violated in the initial state before any scan ran.');
  });
});

// ---------------------------------------------------------------------------
// Property tests
// ---------------------------------------------------------------------------

/** Key of a TagRef, independent of the implementation's formatting helpers. */
function keyOf(r: TagRef): string {
  return r.sort === 'tag' ? `tag:${r.name}` : `timer:${r.name}.${r.status}`;
}

/** Truth value of every TagRef in a PLC_State, keyed by `keyOf`. */
function valuationOf(program: Program, state: PlcState): Map<string, boolean> {
  const v = new Map<string, boolean>();
  for (const name of program.inputs) v.set(`tag:${name}`, state.inputImage[name] === 1);
  for (const name of program.bits) v.set(`tag:${name}`, state.bits[name] === 1);
  for (const t of program.timers) {
    const ts = state.timers[t.name];
    for (const s of ['EN', 'TT', 'DN'] as const) v.set(`timer:${t.name}.${s}`, ts?.[s] === 1);
  }
  return v;
}

/** Reference boolean evaluation over a valuation (independent of `evaluateInvariant`). */
function refEval(inv: Invariant, v: ReadonlyMap<string, boolean>): boolean {
  switch (inv.node) {
    case 'ref':
      return v.get(keyOf(inv.ref)) === true;
    case 'and':
      return inv.operands.every((o) => refEval(o, v));
    case 'or':
      return inv.operands.some((o) => refEval(o, v));
    case 'mutex':
      return inv.operands.filter((o) => refEval(o, v)).length <= 1;
    case 'not':
      return !refEval(inv.operand, v);
    case 'implies':
      return !refEval(inv.left, v) || refEval(inv.right, v);
  }
}

/**
 * Reference culprit set: the referenced tags whose values force `inv` away from `want`.
 * AND/OR/MUTEX blame the operands that hold the "wrong" value for the wanted outcome; NOT
 * flips the wish; a violated IMPLIES blames its TRUE left and FALSE right, a satisfied
 * IMPLIES (wanted FALSE) blames a FALSE left and/or a TRUE right.
 */
function refCulprits(inv: Invariant, v: ReadonlyMap<string, boolean>, want: boolean): Set<string> {
  const out = new Set<string>();
  const add = (s: Set<string>): void => s.forEach((k) => out.add(k));
  switch (inv.node) {
    case 'ref':
      out.add(keyOf(inv.ref));
      break;
    case 'and':
      // Wanted TRUE (is FALSE): the FALSE operands. Wanted FALSE (is TRUE): every operand.
      for (const o of inv.operands) if (refEval(o, v) === !want) add(refCulprits(o, v, want));
      break;
    case 'or':
      // Wanted TRUE (is FALSE): every operand. Wanted FALSE (is TRUE): the TRUE operands.
      for (const o of inv.operands) if (refEval(o, v) === !want) add(refCulprits(o, v, want));
      break;
    case 'mutex':
      // Wanted TRUE (>= 2 TRUE): the TRUE operands. Wanted FALSE (<= 1 TRUE): the FALSE ones.
      for (const o of inv.operands) if (refEval(o, v) === want) add(refCulprits(o, v, !want));
      break;
    case 'not':
      add(refCulprits(inv.operand, v, !want));
      break;
    case 'implies':
      if (want) {
        add(refCulprits(inv.left, v, false));
        add(refCulprits(inv.right, v, true));
      } else {
        if (!refEval(inv.left, v)) add(refCulprits(inv.left, v, true));
        if (refEval(inv.right, v)) add(refCulprits(inv.right, v, false));
      }
      break;
  }
  return out;
}

/** Keys of every tag (or Timer status bit) written by some Output_Instruction in the trace. */
function writtenKeys(trace: CounterexampleTrace): Set<string> {
  const out = new Set<string>();
  for (const step of trace) {
    for (const rung of step.snapshot.rungs) {
      for (const o of rung.outputs) {
        if (o.op === 'TON') for (const s of ['EN', 'TT', 'DN'] as const) out.add(`timer:${o.target}.${s}`);
        else out.add(`tag:${o.target}`);
      }
    }
  }
  return out;
}

function entryKey(e: BlameEntry): string {
  return e.op === 'TON' ? `timer:${e.tag}.${e.status ?? ''}` : `tag:${e.tag}`;
}

const smallPrograms = validProgramArbitrary({ maxInputs: 3, maxBits: 3, maxTimers: 1, maxRungs: 4 });

describe('analyzeBlame (properties)', () => {
  // Feature: plc-verifier, Property 38: Blame identifies the causal invariant tags
  // **Validates: Requirements 10.3**
  it('Property 38: blamed tags are exactly the Invariant tags whose final values force FALSE', () => {
    fc.assert(
      fc.property(
        smallPrograms.chain((program) =>
          invariantArbitrary(program, { maxDepth: 2, maxOperands: 3 }).map((invariant) => ({ program, invariant })),
        ),
        ({ program, invariant }) => {
          const result = verifyProgramBFS(program, invariant, { maxDepth: 6, maxStates: 200 });
          if (!result.ok) throw new Error(`unexpected validation errors: ${JSON.stringify(result.errors)}`);
          fc.pre(result.receipt.verdict === 'VIOLATION');
          const trace = result.trace;
          const finalState = trace[trace.length - 1]?.state ?? createInitialState(program);
          const v = valuationOf(program, finalState);
          expect(refEval(invariant, v)).toBe(false);

          // Blamed set matches the independent reference, without duplicates.
          const blamed = blamedTagRefs(invariant, finalState).map(keyOf);
          const expected = refCulprits(invariant, v, true);
          expect(new Set(blamed).size).toBe(blamed.length);
          expect(new Set(blamed)).toEqual(expected);
          expect(blamed.length).toBeGreaterThan(0);

          // Every blamed tag is referenced by the Invariant.
          const referenced = new Set(invariantTagRefs(invariant).map(keyOf));
          for (const k of blamed) expect(referenced.has(k)).toBe(true);

          // Causality: holding the blamed tags at their final values keeps the Invariant FALSE
          // whatever values the other referenced tags take.
          const free = [...referenced].filter((k) => !expected.has(k)).sort();
          for (let m = 0; m < 2 ** free.length; m++) {
            const alt = new Map(v);
            free.forEach((k, i) => alt.set(k, ((m >> i) & 1) === 1));
            expect(refEval(invariant, alt)).toBe(false);
          }

          // The report has one entry per blamed tag that is an input or was written in the trace.
          if (trace.length > 0) {
            const inputs = new Set(program.inputs.map((n) => `tag:${n}`));
            const written = writtenKeys(trace);
            const report = analyzeBlame(trace, invariant);
            const entryKeys = report.entries.map(entryKey);
            expect(new Set(entryKeys).size).toBe(entryKeys.length);
            expect(new Set(entryKeys)).toEqual(
              new Set(blamed.filter((k) => inputs.has(k) || written.has(k))),
            );
          }
        },
      ),
      { numRuns: 150, seed: 38 },
    );
  });
});

/** Display name of a TagRef, independent of the implementation's helpers. */
function displayRef(r: TagRef): string {
  return r.sort === 'tag' ? r.name : `${r.name}.${r.status}`;
}

const tf = (b: boolean): string => (b ? 'TRUE' : 'FALSE');

describe('analyzeBlame (sentence content)', () => {
  // Feature: plc-verifier, Property 39: Blame entry sentence content
  // **Validates: Requirements 10.6**
  it('Property 39: each sentence states scan, rung index, rung id, instruction, tag, value, and every contact', () => {
    fc.assert(
      fc.property(
        smallPrograms.chain((program) =>
          invariantArbitrary(program, { maxDepth: 2, maxOperands: 3 }).map((invariant) => ({ program, invariant })),
        ),
        ({ program, invariant }) => {
          const result = verifyProgramBFS(program, invariant, { maxDepth: 6, maxStates: 200 });
          if (!result.ok) throw new Error(`unexpected validation errors: ${JSON.stringify(result.errors)}`);
          fc.pre(result.receipt.verdict === 'VIOLATION' && result.trace.length > 0);
          const entries = result.blame?.entries ?? [];

          for (const e of entries) {
            const s = e.sentence;
            expect(s.endsWith('.')).toBe(true);
            if (e.op === 'INPUT') {
              expect(s).toBe(`Scan ${e.scan}: input ${e.tag} was ${tf(e.value === 1)} in the applied Input_Vector.`);
              continue;
            }
            // Scan index, rung index, rung id, instruction, target tag, and resulting value.
            const field = e.status === undefined ? '' : `${e.status} `;
            const head = `Scan ${e.scan}, rung ${e.rungIndex} (${e.rungId}): ${e.op} ${e.tag} set ${field}${tf(e.value === 1)} because `;
            expect(s.startsWith(head)).toBe(true);

            // Every contact appears, in order, with its instruction, tag, and energization value.
            const reason = s.slice(head.length, -1);
            if (e.contacts.length === 0) {
              expect(reason).toBe('the rung has no contacts and is always energized');
            } else {
              const clauses = e.contacts.map((c) => `${c.kind} ${displayRef(c.ref)} was ${tf(c.energized)}`);
              expect(reason).toBe(clauses.join(' and '));
            }
          }
        },
      ),
      { numRuns: 150, seed: 39 },
    );
  });
});

describe('analyzeBlame (ordering)', () => {
  // Feature: plc-verifier, Property 40: Blame ordering
  // **Validates: Requirements 10.7**
  it('Property 40: entries are ordered by ascending scan index, then ascending rung index', () => {
    // Traces come from random Input_Vector sequences (not only minimal BFS traces), so
    // culprits are often written in different scans and reports carry several entries.
    let multiEntry = 0;
    let multiScan = 0;
    fc.assert(
      fc.property(
        smallPrograms.chain((program) =>
          fc.record({
            program: fc.constant(program),
            invariant: invariantArbitrary(program, { maxDepth: 2, maxOperands: 3 }),
            inputs: inputSequenceArbitrary(program, 1, 6),
          }),
        ),
        ({ invariant, program, inputs }) => {
          const trace = replayTrace(program, inputs);
          const { entries } = analyzeBlame(trace, invariant);
          if (entries.length >= 2) multiEntry++;
          if (new Set(entries.map((e) => e.scan)).size >= 2) multiScan++;
          for (let i = 1; i < entries.length; i++) {
            const prev = entries[i - 1]!;
            const cur = entries[i]!;
            expect(prev.scan).toBeLessThanOrEqual(cur.scan);
            if (prev.scan === cur.scan) expect(prev.rungIndex).toBeLessThanOrEqual(cur.rungIndex);
          }
        },
      ),
      { numRuns: 200, seed: 40 },
    );
    // The ordering check must not pass vacuously.
    expect(multiEntry).toBeGreaterThanOrEqual(10);
    expect(multiScan).toBeGreaterThanOrEqual(3);
  });
});

describe('analyzeBlame (summary)', () => {
  // Feature: plc-verifier, Property 41: Blame summary composition
  // **Validates: Requirements 10.8**
  it('Property 41: summary names the rendered Invariant and concatenates entry sentences in order', () => {
    let multiEntry = 0;
    fc.assert(
      fc.property(
        smallPrograms.chain((program) =>
          fc.record({
            program: fc.constant(program),
            invariant: invariantArbitrary(program, { maxDepth: 2, maxOperands: 3 }),
            inputs: inputSequenceArbitrary(program, 1, 6),
          }),
        ),
        ({ invariant, program, inputs }) => {
          const trace = replayTrace(program, inputs);
          const report = analyzeBlame(trace, invariant);
          const rendered = renderInvariant(invariant);
          const renderedAt = report.summary.indexOf(rendered);
          expect(renderedAt).toBeGreaterThanOrEqual(0);
          if (report.entries.length === 0) return;
          if (report.entries.length >= 2) multiEntry++;

          // The sentences appear in entry order, as one contiguous block after the Invariant.
          const joined = report.entries.map((e) => e.sentence).join(' ');
          const joinedAt = report.summary.indexOf(joined, renderedAt + rendered.length);
          expect(joinedAt).toBeGreaterThanOrEqual(renderedAt + rendered.length);
        },
      ),
      { numRuns: 200, seed: 41 },
    );
    // The concatenation check must not pass vacuously.
    expect(multiEntry).toBeGreaterThanOrEqual(10);
  });
});

describe('analyzeBlame (determinism)', () => {
  // Feature: plc-verifier, Property 42: Blame determinism
  // **Validates: Requirements 10.9**
  it('Property 42: two runs on the same (or structurally cloned) trace and Invariant produce deep-equal reports', () => {
    let nonEmpty = 0;
    fc.assert(
      fc.property(
        smallPrograms.chain((program) =>
          fc.record({
            program: fc.constant(program),
            invariant: invariantArbitrary(program, { maxDepth: 2, maxOperands: 3 }),
            inputs: inputSequenceArbitrary(program, 1, 6),
          }),
        ),
        ({ invariant, program, inputs }) => {
          const trace = replayTrace(program, inputs);
          const first = analyzeBlame(trace, invariant);
          const second = analyzeBlame(trace, invariant);
          expect(second).toEqual(first);

          // Fresh, structurally identical inputs must give the same report, so the result
          // depends only on trace/Invariant content and not on object identity or caching.
          const cloned = analyzeBlame(structuredClone(trace), structuredClone(invariant));
          expect(cloned).toEqual(first);
          expect(cloned.summary).toBe(first.summary);
          expect(cloned.entries.map((e) => e.sentence)).toEqual(first.entries.map((e) => e.sentence));
          if (first.entries.length > 0) nonEmpty++;
        },
      ),
      { numRuns: 200, seed: 42 },
    );
    // Determinism must be checked on reports that actually contain entries.
    expect(nonEmpty).toBeGreaterThanOrEqual(10);
  });
});

/** Value of a bit tag or Timer status bit in a PLC_State. */
function valueIn(state: PlcState, r: TagRef): number | undefined {
  return r.sort === 'tag' ? state.bits[r.name] : state.timers[r.name]?.[r.status];
}

/** The written value of `r` reported by an OutputTrace, or undefined if it does not write `r`. */
function afterOf(o: CounterexampleTrace[number]['snapshot']['rungs'][number]['outputs'][number], r: TagRef): number | undefined {
  if (r.sort === 'tag') return o.op !== 'TON' && o.target === r.name ? o.after.bit : undefined;
  return o.op === 'TON' && o.target === r.name ? o.after[r.status] : undefined;
}

describe('analyzeBlame (grounding)', () => {
  // Feature: plc-verifier, Property 43: Blame grounding
  // **Validates: Requirements 10.2, 10.4, 10.5, 10.10**
  it('Property 43: every entry matches the snapshot of its named scan and the scan where the tag last changed', () => {
    let rungEntries = 0;
    let earlierScan = 0;
    let inputEntries = 0;
    fc.assert(
      fc.property(
        smallPrograms.chain((program) =>
          fc.record({
            program: fc.constant(program),
            invariant: invariantArbitrary(program, { maxDepth: 2, maxOperands: 3 }),
            inputs: inputSequenceArbitrary(program, 1, 6),
          }),
        ),
        ({ invariant, program, inputs }) => {
          const trace = replayTrace(program, inputs);
          const last = trace[trace.length - 1]!;
          const { entries } = analyzeBlame(trace, invariant);
          const initial = createInitialState(program);

          for (const e of entries) {
            if (e.op === 'INPUT') {
              inputEntries++;
              // Input entries name the final Input_Vector value at the final scan.
              expect(program.inputs).toContain(e.tag);
              expect(e.scan).toBe(last.snapshot.scan);
              expect(e.value).toBe(last.input[e.tag]);
              expect(e.value).toBe(last.state.inputImage[e.tag]);
              expect(e.rungIndex).toBe(-1);
              expect(e.contacts).toEqual([]);
              continue;
            }

            rungEntries++;
            const r: TagRef =
              e.op === 'TON'
                ? { sort: 'timer', name: e.tag, status: e.status ?? 'EN' }
                : { sort: 'tag', name: e.tag };
            if (e.op === 'TON') expect(e.status).toBeDefined();
            else expect(e.status).toBeUndefined();

            // The named scan exists in the trace and its snapshot holds the named rung.
            const stepIndex = trace.findIndex((s) => s.snapshot.scan === e.scan);
            expect(stepIndex).toBeGreaterThanOrEqual(0);
            const step = trace[stepIndex]!;
            const rung = step.snapshot.rungs[e.rungIndex];
            expect(rung).toBeDefined();
            expect(rung!.index).toBe(e.rungIndex);
            expect(rung!.id).toBe(e.rungId);
            expect(e.contacts).toEqual(rung!.contacts);

            // The rung has an output with the named op and target, and the last such write in
            // the rung produced the named value.
            const writes = rung!.outputs.filter((o) => o.op === e.op && afterOf(o, r) !== undefined);
            expect(writes.length).toBeGreaterThan(0);
            expect(afterOf(writes[writes.length - 1]!, r)).toBe(e.value);

            // It is the last rung in that scan to write the tag, and the value matches both the
            // end of the named scan and the final state.
            const laterWriter = step.snapshot.rungs
              .slice(e.rungIndex + 1)
              .some((rg) => rg.outputs.some((o) => afterOf(o, r) !== undefined));
            expect(laterWriter).toBe(false);
            expect(valueIn(step.state, r)).toBe(e.value);
            expect(valueIn(last.state, r)).toBe(e.value);

            // Attribution: the scan at which the value last changed, or, if it never changed,
            // the last scan in which anything wrote it.
            let lastChange = -1;
            let lastWrite = -1;
            for (let i = 0; i < trace.length; i++) {
              const prev = i === 0 ? initial : trace[i - 1]!.state;
              const cur = trace[i]!;
              if (valueIn(prev, r) !== valueIn(cur.state, r)) lastChange = i;
              if (cur.snapshot.rungs.some((rg) => rg.outputs.some((o) => afterOf(o, r) !== undefined))) lastWrite = i;
            }
            expect(stepIndex).toBe(lastChange >= 0 ? lastChange : lastWrite);
            if (stepIndex < trace.length - 1) earlierScan++;
          }
        },
      ),
      { numRuns: 200, seed: 43 },
    );
    // Grounding must be checked on rung entries, earlier-scan attributions, and input entries.
    expect(rungEntries).toBeGreaterThanOrEqual(20);
    expect(earlierScan).toBeGreaterThanOrEqual(3);
    expect(inputEntries).toBeGreaterThanOrEqual(3);
  });
});
