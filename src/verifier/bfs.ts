/**
 * Bounded breadth-first model checker: `verifyProgramBFS`.
 *
 * Exploration runs on the compiled integer-slot kernel (`compileKernel`), the hot path. Each
 * dequeued state is expanded with the kernel's bit-sliced batch (`createBatch`), which scans the
 * state under all 2^n Input_Vectors at once and yields every successor's State_Key; lanes are
 * then visited in ascending Input_Vector order, so results equal one-at-a-time stepping. The
 * counterexample, when one exists, is rebuilt through `replayTrace`, so every trace step the
 * caller sees comes from the reference evaluator `stepScanCycle`. The Blame_Report is computed
 * from that rebuilt trace with `analyzeBlame`.
 *
 * Search model:
 * - Depth 0 is the initial PLC_State; a successor of a depth-d state has depth d + 1.
 * - States are admitted in BFS discovery order into a flat slot pool, so the FIFO queue is just
 *   a read index over the pool. Each admitted state stores a parent index and the input bits
 *   that produced it, which is enough to rebuild the path.
 * - Every dequeued state with depth < maxDepth is expanded over all 2^n Input_Vectors in
 *   ascending binary order, input tags sorted by name (Req 8.4). Because the queue is in
 *   nondecreasing depth order and expansion order is fixed, the first violation found is at the
 *   minimum depth (Req 8.7) and the result is deterministic (Req 8.12).
 * - Dedup uses the kernel State_Key (bit and Timer slots; input image and scan counter excluded),
 *   so each key is expanded at most once (Req 8.5).
 * - The Invariant is checked on the initial state and on every newly discovered state (Req 8.3).
 *   When the Invariant reads an input tag, it is also checked on successors whose key was already
 *   seen: such a successor has the same bits and Timers but a different input image, and the
 *   Invariant can tell them apart (for example an over-temperature input and a heater coil).
 *   Successor states are unaffected by the input image, so dedup stays exact.
 * - Bounds (Req 8.9, 8.10): admitting a new state when `maxStates` states are already admitted
 *   stops the search with `MAX_STATES`. A state at depth `maxDepth` is not expanded; it is only
 *   probed for an unseen successor, and the first such successor stops the search with
 *   `MAX_DEPTH`. A successor that violates the Invariant is reported even when it would have
 *   been the (maxStates + 1)-th state; it is not counted in `exploredStates`.
 * - No wall-clock value steers the search. The clock is read once before and once after, only to
 *   fill `elapsedMs` (Req 11.4).
 *
 * Pure, isomorphic TypeScript: no DOM, no Node built-ins, no randomness.
 *
 * Requirements: 8.1-8.10, 8.12, 8.13, 10.1, 11.1-11.5
 */

import { circuitDigest, getValidation } from '../plc/digest';
import { compileKernel, type CompiledKernel } from '../plc/kernel';
import type { Bit, InputVector, Program } from '../plc/types';
import type { ValidationError } from '../plc/validate';
import { analyzeBlame, type BlameReport } from './blame';
import { defaultClock, type Clock } from './clock';
import { evaluateInvariant, renderInvariant, validateInvariant, type Invariant } from './invariant';
import { replayTrace, type CounterexampleTrace } from './replay';

export { replayTrace } from './replay';
export type { CounterexampleTrace, TraceStep } from './replay';

export type Verdict = 'SAFE' | 'VIOLATION' | 'BOUNDED_SAFE';
export type BoundHit = 'NONE' | 'MAX_DEPTH' | 'MAX_STATES';

export interface BfsBounds {
  readonly maxDepth: number;
  readonly maxStates: number;
}

/** Default bounds (Req 8.2). */
export const DEFAULT_BOUNDS: BfsBounds = Object.freeze({ maxDepth: 15, maxStates: 10000 });

/**
 * Verification_Receipt (Req 11.1).
 *
 * Invariant: `truncated === (boundHit !== 'NONE')`. Equivalently, `truncated` is `true` exactly
 * when the verdict is `BOUNDED_SAFE`, and `false` for `SAFE` and `VIOLATION` (Req 11.5).
 */
export interface VerificationReceipt {
  readonly verdict: Verdict;
  readonly circuitDigest: string;
  /** `renderInvariant` output. */
  readonly invariant: string;
  /** Distinct State_Keys admitted, at most `maxStates` (Req 8.10). */
  readonly exploredStates: number;
  /** Greatest Depth of any discovered state (Req 11.2). */
  readonly depthReached: number;
  /** Wall-clock duration; the only field excluded from determinism checks. */
  readonly elapsedMs: number;
  readonly maxDepth: number;
  readonly maxStates: number;
  readonly boundHit: BoundHit;
  /** `true` exactly when `boundHit !== 'NONE'`. */
  readonly truncated: boolean;
  /** Counterexample_Trace length; 0 when no violation exists. */
  readonly counterexampleLength: number;
}

export interface BfsSuccess {
  readonly ok: true;
  readonly receipt: VerificationReceipt;
  /** Empty unless the verdict is `VIOLATION` (and also empty for a depth-0 violation). */
  readonly trace: CounterexampleTrace;
  /** Present exactly when the verdict is `VIOLATION` (Req 10.1). */
  readonly blame?: BlameReport;
}

export interface BfsErrorResult {
  readonly ok: false;
  readonly errors: readonly ValidationError[];
}

export type BfsResult = BfsSuccess | BfsErrorResult;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function resolveBounds(bounds: Partial<BfsBounds> | undefined): BfsBounds {
  const maxDepth = bounds?.maxDepth ?? DEFAULT_BOUNDS.maxDepth;
  const maxStates = bounds?.maxStates ?? DEFAULT_BOUNDS.maxStates;
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 0) {
    throw new RangeError(`maxDepth must be a non-negative integer, got ${String(maxDepth)}.`);
  }
  if (!Number.isSafeInteger(maxStates) || maxStates < 1) {
    throw new RangeError(`maxStates must be a positive integer, got ${String(maxStates)}.`);
  }
  return { maxDepth, maxStates };
}

export type SlotPredicate = (s: Int32Array) => boolean;

export interface CompiledInvariant {
  readonly holds: SlotPredicate;
  /** Whether any referenced slot is an input slot (outside the State_Key). */
  readonly readsInput: boolean;
}

/**
 * Compiles an Invariant into a predicate over kernel slots (same semantics as evaluateInvariant).
 * Also used by the Fuzzer (`fuzz.ts`) so both verifiers check the same predicate.
 */
export function compileInvariant(inv: Invariant, kernel: CompiledKernel): CompiledInvariant {
  let readsInput = false;
  const build = (node: Invariant): SlotPredicate => {
    switch (node.node) {
      case 'ref': {
        const slot = kernel.slotIndex(node.ref);
        if (slot < kernel.inputCount) readsInput = true;
        return (s) => s[slot] === 1;
      }
      case 'and': {
        const ops = node.operands.map(build);
        return (s) => {
          for (const op of ops) if (!op(s)) return false;
          return true;
        };
      }
      case 'or': {
        const ops = node.operands.map(build);
        return (s) => {
          for (const op of ops) if (op(s)) return true;
          return false;
        };
      }
      case 'mutex': {
        const ops = node.operands.map(build);
        return (s) => {
          let count = 0;
          for (const op of ops) {
            if (op(s) && ++count > 1) return false;
          }
          return true;
        };
      }
      case 'not': {
        const op = build(node.operand);
        return (s) => !op(s);
      }
      case 'implies': {
        const l = build(node.left);
        const r = build(node.right);
        return (s) => !l(s) || r(s);
      }
    }
  };
  const holds = build(inv);
  return { holds, readsInput };
}

/** Per-word Invariant over batch rows: bit `b` of the result is lane `32 * w + b`'s value. */
type WordPredicate = (rows: Int32Array, w: number) => number;

/** Compiles an Invariant over `SuccessorBatch` rows (same semantics as `compileInvariant`). */
function compileBatchInvariant(inv: Invariant, kernel: CompiledKernel, words: number): WordPredicate {
  const build = (node: Invariant): WordPredicate => {
    switch (node.node) {
      case 'ref': {
        const off = kernel.slotIndex(node.ref) * words;
        return (r, w) => r[off + w] as number;
      }
      case 'and': {
        const ops = node.operands.map(build);
        return (r, w) => {
          let x = -1;
          for (const op of ops) x &= op(r, w);
          return x;
        };
      }
      case 'or': {
        const ops = node.operands.map(build);
        return (r, w) => {
          let x = 0;
          for (const op of ops) x |= op(r, w);
          return x;
        };
      }
      case 'mutex': {
        // A lane fails when a second operand is TRUE after one already was.
        const ops = node.operands.map(build);
        return (r, w) => {
          let seen = 0;
          let twice = 0;
          for (const op of ops) {
            const x = op(r, w);
            twice |= seen & x;
            seen |= x;
          }
          return ~twice;
        };
      }
      case 'not': {
        const op = build(node.operand);
        return (r, w) => ~op(r, w);
      }
      case 'implies': {
        const l = build(node.left);
        const rr = build(node.right);
        return (r, w) => ~l(r, w) | rr(r, w);
      }
    }
  };
  return build(inv);
}

interface VisitedSet {
  has(key: number | string): boolean;
  add(key: number | string): void;
}

/** Largest State_Key space for which a direct-indexed byte table is used instead of a Set. */
const DIRECT_TABLE_LIMIT = 1 << 22;

/**
 * Open-addressing (linear probing) set of non-negative integer keys below 2^53, stored in a
 * Float64Array with -1 as the empty marker. At most `maxKeys` keys are ever added (BFS admits
 * at most `maxStates` states), so the table is sized once to a power of two of at least twice
 * that and never resizes. The hash is a fixed integer mix: deterministic, no randomness.
 */
function createNumericHashSet(maxKeys: number): VisitedSet {
  let size = 16;
  while (size < maxKeys * 2) size *= 2;
  const mask = size - 1;
  const table = new Float64Array(size).fill(-1);
  const slotFor = (key: number): number => {
    const lo = key >>> 0;
    const hi = Math.floor(key / 4294967296) | 0;
    let h = Math.imul(lo ^ Math.imul(hi, 0x9e3779b1), 0x85ebca6b);
    h ^= h >>> 15;
    h = Math.imul(h, 0xc2b2ae35);
    h ^= h >>> 13;
    let i = h & mask;
    for (;;) {
      const v = table[i] as number;
      if (v === key || v === -1) return i;
      i = (i + 1) & mask;
    }
  };
  return {
    has: (key) => table[slotFor(key as number)] === key,
    add: (key) => {
      table[slotFor(key as number)] = key as number;
    },
  };
}

function createVisitedSet(kernel: CompiledKernel, maxStates: number): VisitedSet {
  let product = 1;
  for (let i = kernel.inputCount; i < kernel.slotCount; i++) {
    product *= kernel.radices[i] as number;
    if (product > DIRECT_TABLE_LIMIT) break;
  }
  if (product <= DIRECT_TABLE_LIMIT) {
    // Numeric keys are exactly 0..product-1, so a byte table is an exact set.
    const table = new Uint8Array(product);
    return {
      has: (key) => table[key as number] === 1,
      add: (key) => {
        table[key as number] = 1;
      },
    };
  }
  if (kernel.encode(kernel.initialSlots()) === 0) {
    // Numeric State_Keys (the initial state encodes to the number 0, not the string "0").
    return createNumericHashSet(maxStates);
  }
  const set = new Set<number | string>();
  return {
    has: (key) => set.has(key),
    add: (key) => {
      set.add(key);
    },
  };
}

function inputVectorFromBits(tags: readonly string[], m: number): InputVector {
  const v: Record<string, Bit> = {};
  for (let i = 0; i < tags.length; i++) {
    v[tags[i] as string] = ((m >>> i) & 1) === 1 ? 1 : 0;
  }
  return v;
}

// ---------------------------------------------------------------------------
// verifyProgramBFS
// ---------------------------------------------------------------------------

/**
 * Explores the Program's Reachable_States breadth-first within `bounds` and checks `invariant`
 * on each discovered state (Req 8, 11).
 *
 * Returns `{ ok: false, errors }` without exploring if the Program fails validation or the
 * Invariant references an undeclared tag (Req 8.13).
 *
 * @throws RangeError if a supplied bound is not an integer in range
 *         (`maxDepth >= 0`, `maxStates >= 1`).
 */
export function verifyProgramBFS(
  program: Program,
  invariant: Invariant,
  bounds?: Partial<BfsBounds>,
  clock: Clock = defaultClock,
): BfsResult {
  const programCheck = getValidation(program);
  const invariantCheck = validateInvariant(program, invariant);
  const errors: ValidationError[] = [];
  if (!programCheck.valid) errors.push(...programCheck.errors);
  if (!invariantCheck.valid) errors.push(...invariantCheck.errors);
  if (errors.length > 0) return { ok: false, errors };

  const { maxDepth, maxStates } = resolveBounds(bounds);
  const startMs = clock.now();

  const kernel = compileKernel(program);
  const { holds, readsInput } = compileInvariant(invariant, kernel);
  const visited = createVisitedSet(kernel, maxStates);
  const n = kernel.slotCount;
  const vectorCount = 2 ** kernel.inputCount;

  // Admitted states in BFS order. The queue is the range [head, count) of this pool.
  let capacity = Math.min(maxStates, 1024);
  let pool = new Int32Array(capacity * n);
  let parentOf = new Int32Array(capacity);
  let inputOf = new Int32Array(capacity);
  let depthOf = new Int32Array(capacity);

  const grow = (): void => {
    const next = Math.min(maxStates, capacity * 2);
    const p = new Int32Array(next * n);
    p.set(pool);
    pool = p;
    const pa = new Int32Array(next);
    pa.set(parentOf);
    parentOf = pa;
    const io = new Int32Array(next);
    io.set(inputOf);
    inputOf = io;
    const de = new Int32Array(next);
    de.set(depthOf);
    depthOf = de;
    capacity = next;
  };

  const initial = kernel.initialSlots();
  pool.set(initial, 0);
  parentOf[0] = -1;
  inputOf[0] = 0;
  depthOf[0] = 0;
  visited.add(kernel.encode(initial));
  let count = 1;
  let depthReached = 0;
  let boundHit: BoundHit = 'NONE';

  // Violating transition: from admitted state `violParent` (or the initial state itself when
  // `violParent === -1` and `violated`) under input bits `violInput`.
  let violated = !holds(initial);
  let violParent = -1;
  let violInput = 0;

  // All 2^n successors of a state are computed together by the bit-sliced batch, lane m being
  // Input_Vector m. Lanes are then visited in ascending m, so the search order (and every
  // result) is the same as stepping each Input_Vector one at a time.
  const batch = kernel.createBatch();
  const words = batch.words;
  const rows = batch.rows;
  const keys = batch.keys;
  const batchHolds = compileBatchInvariant(invariant, kernel, words);
  const holdMask = new Int32Array(words);
  const scratch = new Int32Array(n);
  /** State_Key of lane m (string keys decode the lane first). */
  const laneKey = (m: number): number | string => {
    if (keys !== null) return keys[m] as number;
    batch.laneSlots(m, scratch, 0);
    return kernel.encode(scratch);
  };
  let head = 0;

  search: while (!violated && head < count) {
    const idx = head++;
    const depth = depthOf[idx] as number;
    // A view into the current pool. If the pool grows below, this view still reads the
    // old buffer, whose contents for `idx` are unchanged.
    const src = pool.subarray(idx * n, idx * n + n);
    batch.expand(src);

    if (depth >= maxDepth) {
      // Every state of depth < maxDepth has been expanded. Probe for any unexplored successor.
      for (let m = 0; m < vectorCount; m++) {
        if (!visited.has(laneKey(m))) {
          boundHit = 'MAX_DEPTH';
          break search;
        }
      }
      continue;
    }

    for (let w = 0; w < words; w++) holdMask[w] = batchHolds(rows, w);
    const childDepth = depth + 1;
    // Neighbouring lanes often reach the same successor. A lane whose key equals the previous
    // lane's key is not new: that key was either already visited or admitted one lane earlier.
    let prevKey: number | string = -1;
    for (let m = 0; m < vectorCount; m++) {
      const key = keys !== null ? (keys[m] as number) : laneKey(m);
      const isNew = key !== prevKey && !visited.has(key);
      prevKey = key;
      if ((isNew || readsInput) && (((holdMask[m >>> 5] as number) >>> (m & 31)) & 1) === 0) {
        violated = true;
        violParent = idx;
        violInput = m;
        if (childDepth > depthReached) depthReached = childDepth;
        break search;
      }
      if (!isNew) continue;
      if (count >= maxStates) {
        boundHit = 'MAX_STATES';
        break search;
      }
      if (count >= capacity) grow();
      batch.laneSlots(m, pool, count * n);
      parentOf[count] = idx;
      inputOf[count] = m;
      depthOf[count] = childDepth;
      visited.add(key);
      count++;
      if (childDepth > depthReached) depthReached = childDepth;
    }
  }

  let trace: CounterexampleTrace = [];
  let blame: BlameReport | undefined;
  if (violated) {
    // Rebuild the input sequence from parent pointers, then replay through stepScanCycle.
    const bitsSeq: number[] = [];
    if (violParent >= 0) {
      bitsSeq.push(violInput);
      for (let i = violParent; i > 0; i = parentOf[i] as number) {
        bitsSeq.push(inputOf[i] as number);
      }
      bitsSeq.reverse();
    }
    const inputs = bitsSeq.map((m) => inputVectorFromBits(kernel.inputTags, m));
    trace = replayTrace(program, inputs);
    const finalState = trace.length > 0 ? trace[trace.length - 1]?.state : undefined;
    if (finalState !== undefined && evaluateInvariant(invariant, finalState)) {
      throw new Error('Internal error: kernel and stepScanCycle disagree on the counterexample.');
    }
    blame = analyzeBlame(trace, invariant);
  }

  const verdict: Verdict = violated ? 'VIOLATION' : boundHit === 'NONE' ? 'SAFE' : 'BOUNDED_SAFE';
  const receipt: VerificationReceipt = {
    verdict,
    circuitDigest: circuitDigest(program),
    invariant: renderInvariant(invariant),
    exploredStates: count,
    depthReached,
    elapsedMs: Math.max(0, clock.now() - startMs),
    maxDepth,
    maxStates,
    boundHit,
    truncated: boundHit !== 'NONE',
    counterexampleLength: trace.length,
  };
  return blame === undefined ? { ok: true, receipt, trace } : { ok: true, receipt, trace, blame };
}
