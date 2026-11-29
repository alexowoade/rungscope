/**
 * Blame_Analyzer: deterministic, plain-English causal explanation of an Invariant violation.
 *
 * Every Blame_Entry is derived only from the Counterexample_Trace (its Input_Vectors,
 * PLC_States, and Rung_Trace_Snapshots) and the Invariant (Req 10.2). No clocks, no
 * randomness, no locale-dependent string comparison.
 *
 * Algorithm:
 * 1. Culprit tags (Req 10.3): walk the Invariant against the final PLC_State and collect the
 *    referenced tags whose values force the Invariant to FALSE (see `collectCulprits`).
 * 2. For each culprit (Req 10.4, 10.5):
 *    - input tag: an `INPUT` entry naming the value in the final Input_Vector;
 *    - bit tag or Timer status bit: find the last scan in which the value changed and blame the
 *      last Output_Instruction in that scan that wrote it (its `after` value equals the final
 *      value). If the value never changed, blame the last writer anywhere in the trace. If no
 *      instruction in the trace ever wrote the tag, no entry is produced for it.
 * 3. Sort entries by scan, then rung index, then output position, then tag (Req 10.7), render
 *    one sentence each (Req 10.6), and build the summary (Req 10.8).
 *
 * Scan indices are the `scan` counters recorded in the Rung_Trace_Snapshots (step 0 is scan 1),
 * so each entry names the snapshot it is grounded in (Req 10.10).
 *
 * Requirements: 10.2, 10.3, 10.4, 10.5, 10.6, 10.7, 10.8, 10.9, 10.10
 */

import type {
  Bit,
  ContactTrace,
  OutputOp,
  OutputTrace,
  PlcState,
  TagRef,
  TimerStatusBit,
} from '../plc/types';
import { evaluateInvariant, formatTagRef, renderInvariant, type Invariant } from './invariant';
import type { CounterexampleTrace } from './replay';

/** One causal statement (Req 10.6). */
export interface BlameEntry {
  /** Scan counter of the Rung_Trace_Snapshot this entry is grounded in. */
  readonly scan: number;
  /** Zero-based rung index, or -1 for `INPUT` entries. */
  readonly rungIndex: number;
  /** Rung id, or '' for `INPUT` entries. */
  readonly rungId: string;
  readonly op: OutputOp | 'INPUT';
  /** Bit tag, input tag, or Timer name, exactly as it appears in the snapshot. */
  readonly tag: string;
  /** For TON entries, the blamed Timer status bit. */
  readonly status?: TimerStatusBit;
  /** Resulting value of the blamed tag (or status bit). */
  readonly value: Bit;
  /** Contact telemetry of the blamed rung in the named scan (empty for `INPUT`). */
  readonly contacts: readonly ContactTrace[];
  readonly sentence: string;
}

/** Output of the Blame_Analyzer. */
export interface BlameReport {
  readonly entries: readonly BlameEntry[];
  readonly summary: string;
}

// ---------------------------------------------------------------------------
// Step 1: culprit tags
// ---------------------------------------------------------------------------

/**
 * Pushes onto `out` the TagRefs responsible for `inv` evaluating to `!want` in `state`.
 * Precondition: `evaluateInvariant(inv, state) !== want`.
 *
 * - ref: the ref itself.
 * - AND wanted TRUE: the FALSE operands. AND wanted FALSE: all (TRUE) operands.
 * - OR wanted TRUE: all (FALSE) operands. OR wanted FALSE: the TRUE operands.
 * - MUTEX wanted TRUE: the TRUE operands. MUTEX wanted FALSE: the FALSE operands.
 * - NOT: the operand with the opposite wish.
 * - IMPLIES wanted TRUE: left (TRUE) and right (FALSE). Wanted FALSE: a FALSE left and/or a
 *   TRUE right.
 */
function collectCulprits(inv: Invariant, state: PlcState, want: boolean, out: TagRef[]): void {
  switch (inv.node) {
    case 'ref':
      out.push(inv.ref);
      return;
    case 'and':
    case 'or':
    case 'mutex': {
      // Operands whose current value equals `pick` are blamed, each needing `!pick`.
      const pick = inv.node === 'mutex' ? want : !want;
      for (const op of inv.operands) {
        const v = evaluateInvariant(op, state);
        if (v === pick) collectCulprits(op, state, !pick, out);
      }
      return;
    }
    case 'not':
      collectCulprits(inv.operand, state, !want, out);
      return;
    case 'implies': {
      const l = evaluateInvariant(inv.left, state);
      const r = evaluateInvariant(inv.right, state);
      if (want) {
        // Violated: left TRUE and right FALSE.
        collectCulprits(inv.left, state, false, out);
        collectCulprits(inv.right, state, true, out);
      } else {
        if (!l) collectCulprits(inv.left, state, true, out);
        if (r) collectCulprits(inv.right, state, false, out);
      }
      return;
    }
  }
}

function refKey(ref: TagRef): string {
  return `${ref.sort}:${formatTagRef(ref)}`;
}

/** Distinct culprit TagRefs, first-occurrence order. Empty when the Invariant holds. */
export function blamedTagRefs(inv: Invariant, finalState: PlcState): readonly TagRef[] {
  if (evaluateInvariant(inv, finalState)) return [];
  const all: TagRef[] = [];
  collectCulprits(inv, finalState, true, all);
  const seen = new Set<string>();
  const out: TagRef[] = [];
  for (const ref of all) {
    const k = refKey(ref);
    if (!seen.has(k)) {
      seen.add(k);
      out.push(ref);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Step 2: locate the responsible instruction
// ---------------------------------------------------------------------------

interface Write {
  readonly stepIndex: number;
  readonly rungPos: number; // position of the rung entry within the snapshot
  readonly outputIndex: number;
  readonly before: Bit;
  readonly after: Bit;
}

/** Extracts before/after of `ref` from an OutputTrace if that output writes it. */
function writeOf(out: OutputTrace, ref: TagRef): { before: Bit; after: Bit } | undefined {
  if (ref.sort === 'tag') {
    if (out.op === 'TON' || out.target !== ref.name) return undefined;
    return { before: out.before.bit, after: out.after.bit };
  }
  if (out.op !== 'TON' || out.target !== ref.name) return undefined;
  return { before: out.before[ref.status], after: out.after[ref.status] };
}

/**
 * The write responsible for the final value of `ref`, or undefined if nothing wrote it.
 * Scans are compared end-to-end: the value at the end of scan s is the `after` of the last
 * writer in s, or unchanged when s has no writer. The value at the start of the first scan
 * with a writer is that writer's `before`.
 */
function responsibleWrite(trace: CounterexampleTrace, ref: TagRef): Write | undefined {
  let current: Bit | undefined; // value known at end of the latest scan seen with a write
  let lastChange: Write | undefined;
  let lastAny: Write | undefined;
  for (let stepIndex = 0; stepIndex < trace.length; stepIndex++) {
    const step = trace[stepIndex];
    if (step === undefined) continue;
    let lastInScan: Write | undefined;
    let startValue: Bit | undefined = current;
    const rungs = step.snapshot.rungs;
    for (let rungPos = 0; rungPos < rungs.length; rungPos++) {
      const outputs = rungs[rungPos]?.outputs ?? [];
      for (let outputIndex = 0; outputIndex < outputs.length; outputIndex++) {
        const out = outputs[outputIndex];
        if (out === undefined) continue;
        const w = writeOf(out, ref);
        if (w === undefined) continue;
        if (startValue === undefined) startValue = w.before;
        lastInScan = { stepIndex, rungPos, outputIndex, before: w.before, after: w.after };
      }
    }
    if (lastInScan !== undefined) {
      if (startValue !== lastInScan.after) lastChange = lastInScan;
      current = lastInScan.after;
      lastAny = lastInScan;
    }
  }
  return lastChange ?? lastAny;
}

// ---------------------------------------------------------------------------
// Step 3: rendering
// ---------------------------------------------------------------------------

function tf(b: boolean): string {
  return b ? 'TRUE' : 'FALSE';
}

function contactClause(c: ContactTrace): string {
  return `${c.kind} ${formatTagRef(c.ref)} was ${tf(c.energized)}`;
}

function rungSentence(
  scan: number,
  rungIndex: number,
  rungId: string,
  op: OutputOp,
  tag: string,
  status: TimerStatusBit | undefined,
  value: Bit,
  contacts: readonly ContactTrace[],
): string {
  const field = status === undefined ? '' : `${status} `;
  const what = `${op} ${tag} set ${field}${tf(value === 1)}`;
  const why =
    contacts.length === 0
      ? 'the rung has no contacts and is always energized'
      : contacts.map(contactClause).join(' and ');
  return `Scan ${scan}, rung ${rungIndex} (${rungId}): ${what} because ${why}.`;
}

function inputSentence(scan: number, tag: string, value: Bit): string {
  return `Scan ${scan}: input ${tag} was ${tf(value === 1)} in the applied Input_Vector.`;
}

interface Sortable {
  readonly entry: BlameEntry;
  readonly outputIndex: number;
}

function compareSortable(a: Sortable, b: Sortable): number {
  const ea = a.entry;
  const eb = b.entry;
  if (ea.scan !== eb.scan) return ea.scan - eb.scan;
  if (ea.rungIndex !== eb.rungIndex) return ea.rungIndex - eb.rungIndex;
  if (a.outputIndex !== b.outputIndex) return a.outputIndex - b.outputIndex;
  const ka = `${ea.tag}.${ea.status ?? ''}`;
  const kb = `${eb.tag}.${eb.status ?? ''}`;
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Produces a Blame_Report for a Counterexample_Trace and the Invariant it violates (Req 10).
 *
 * Edge cases: an empty trace (violation in the initial state) and a trace whose final state
 * satisfies the Invariant both yield zero entries and an explanatory summary.
 */
export function analyzeBlame(trace: CounterexampleTrace, invariant: Invariant): BlameReport {
  const rendered = renderInvariant(invariant);
  const last = trace[trace.length - 1];
  if (last === undefined) {
    return {
      entries: [],
      summary: `Invariant ${rendered} is violated in the initial state before any scan ran.`,
    };
  }
  const finalState = last.state;
  if (evaluateInvariant(invariant, finalState)) {
    return {
      entries: [],
      summary: `Invariant ${rendered} holds at scan ${last.snapshot.scan}; nothing to blame.`,
    };
  }

  const items: Sortable[] = [];
  for (const ref of blamedTagRefs(invariant, finalState)) {
    if (ref.sort === 'tag' && Object.prototype.hasOwnProperty.call(last.input, ref.name)) {
      const value = last.input[ref.name];
      if (value === undefined) continue;
      const scan = last.snapshot.scan;
      items.push({
        outputIndex: -1,
        entry: {
          scan,
          rungIndex: -1,
          rungId: '',
          op: 'INPUT',
          tag: ref.name,
          value,
          contacts: [],
          sentence: inputSentence(scan, ref.name, value),
        },
      });
      continue;
    }
    const w = responsibleWrite(trace, ref);
    if (w === undefined) continue;
    const step = trace[w.stepIndex];
    const rung = step?.snapshot.rungs[w.rungPos];
    const out = rung?.outputs[w.outputIndex];
    if (step === undefined || rung === undefined || out === undefined) continue;
    const status = ref.sort === 'timer' ? ref.status : undefined;
    const scan = step.snapshot.scan;
    const base = {
      scan,
      rungIndex: rung.index,
      rungId: rung.id,
      op: out.op,
      tag: out.target,
      value: w.after,
      contacts: rung.contacts,
      sentence: rungSentence(scan, rung.index, rung.id, out.op, out.target, status, w.after, rung.contacts),
    };
    items.push({
      outputIndex: w.outputIndex,
      entry: status === undefined ? base : { ...base, status },
    });
  }

  items.sort(compareSortable);
  const entries = items.map((i) => i.entry);
  const finalScan = last.snapshot.scan;
  const head = `Invariant ${rendered} violated at scan ${finalScan}.`;
  const summary =
    entries.length === 0
      ? `${head} No instruction in the trace wrote the offending tags; they hold their initial values.`
      : `${head} ${entries.map((e) => e.sentence).join(' ')}`;
  return { entries, summary };
}
