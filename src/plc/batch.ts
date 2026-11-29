/**
 * Bit-sliced successor batch: one scan of a source state under every Input_Vector at once.
 *
 * The BFS model checker expands each state over all `2^n` Input_Vectors. Every one of those
 * scans starts from the same bit and Timer values and differs only in the input image, so the
 * batch runs them together: each slot holds a row of `words` 32-bit words, and bit `m % 32` of
 * word `m >>> 5` is the slot's value in lane `m`, the scan under Input_Vector `m` (bit `i` of `m`
 * is input tag `i` in sorted order, the same convention as `inputBits` in `kernel.ts`).
 *
 * - Input rows are fixed lane patterns written once at construction.
 * - Bit and Timer status rows start as all-0 or all-1 copies of the source slot.
 * - Contacts, series paths, and Branches become word-wise AND/OR/NOT over rows.
 * - OTE/OTL/OTU update a row with the Rung_Condition row in program order (last writer wins).
 * - A Timer's `acc` is held one-hot: row `v` marks the lanes whose `acc` equals `v`, so TON's
 *   `min(acc + 1, preset)` is a row shift and `DN` is `on AND row[preset]`.
 * The result per lane is exactly the state `stepInto(src, dst, m)` produces; the kernel
 * equivalence property test checks this lane by lane.
 *
 * Pure, isomorphic TypeScript: closures built once (no `eval`/`new Function`), no DOM, no
 * clocks, no randomness, and no allocation in `expand`.
 */

import type { Program, SeriesPath, TagRef } from './types';

export interface SuccessorBatch {
  /** Number of lanes, `2^inputCount` (one per Input_Vector). */
  readonly laneCount: number;
  /** 32-bit words per row. */
  readonly words: number;
  /** Row storage. The row of slot `j` (input, bit, or Timer status) starts at `j * words`. */
  readonly rows: Int32Array;
  /**
   * State_Key per lane after `expand`, identical to `kernel.encode` of that lane's slots.
   * `null` when State_Keys are strings (radix product at least 2^53); use `laneSlots` then.
   */
  readonly keys: Float64Array | null;
  /** Runs one scan of `src` under every Input_Vector. `src` is not modified. */
  expand(src: Int32Array): void;
  /** Writes lane `lane`'s slots (as `stepInto` would) into `dst` starting at `offset`. */
  laneSlots(lane: number, dst: Int32Array, offset: number): void;
}

export interface BatchSpec {
  readonly program: Program;
  readonly slotCount: number;
  readonly inputCount: number;
  /** Bit tag name -> slot. */
  readonly bitSlot: ReadonlyMap<string, number>;
  /** Timer name -> EN slot (TT, DN, acc follow). */
  readonly timerBase: ReadonlyMap<string, number>;
  /** Slot of any contact TagRef. */
  readonly resolve: (ref: TagRef) => number;
  /** State_Key weight per slot when keys are numeric, else `null`. */
  readonly multipliers: Float64Array | null;
}

/** A compiled boolean row: `run` (if any) fills the row at offset `off` in `rows`. */
interface Node {
  readonly off: number;
  readonly run: (() => void) | null;
}

/** Lane patterns of input `i < 5` inside one 32-lane word. */
const LOW_INPUT_PATTERN = [0xaaaaaaaa | 0, 0xcccccccc | 0, 0xf0f0f0f0 | 0, 0xff00ff00 | 0, 0xffff0000 | 0];

export function buildSuccessorBatch(spec: BatchSpec): SuccessorBatch {
  const { program, slotCount, inputCount, bitSlot, timerBase, resolve, multipliers } = spec;
  const laneCount = 2 ** inputCount;
  const W = Math.max(1, laneCount >>> 5);

  // Row allocation: slot rows, then one-hot acc rows, constants, and temporaries.
  let nextRow = slotCount;
  const allocRow = (): number => (nextRow++) * W;

  const presetOf = new Map<string, number>();
  for (const t of program.timers) presetOf.set(t.name, t.preset);
  // Timer EN slot -> offsets of its one-hot acc rows (index = acc value).
  const accRowsOf = new Map<number, number[]>();
  for (const [name, base] of timerBase) {
    const preset = presetOf.get(name) as number;
    const rowsForTimer: number[] = [];
    for (let v = 0; v <= preset; v++) rowsForTimer.push(allocRow());
    accRowsOf.set(base, rowsForTimer);
  }
  const trueRow = allocRow();
  const falseRow = allocRow();

  // ----- Condition compilation (closures are attached after `rows` exists) -----
  type Build = (rows: Int32Array) => Node;
  const passThrough = (off: number): Build => () => ({ off, run: null });

  /** Series of plain contacts: AND over rows, XIO rows inverted via XOR with -1. */
  const contactSeries = (slots: readonly number[], flips: readonly number[]): Build => {
    if (slots.length === 1 && flips[0] === 0) return passThrough((slots[0] as number) * W);
    const t = allocRow();
    const offs = slots.map((s) => s * W);
    const n = offs.length;
    if (n === 1) {
      const a = offs[0] as number;
      return (rows) => ({
        off: t,
        run: () => {
          for (let w = 0; w < W; w++) rows[t + w] = ~(rows[a + w] as number);
        },
      });
    }
    if (n === 2) {
      const a = offs[0] as number;
      const b = offs[1] as number;
      const fa = flips[0] as number;
      const fb = flips[1] as number;
      return (rows) => ({
        off: t,
        run: () => {
          for (let w = 0; w < W; w++) {
            rows[t + w] = ((rows[a + w] as number) ^ fa) & ((rows[b + w] as number) ^ fb);
          }
        },
      });
    }
    const ol = Int32Array.from(offs);
    const fl = Int32Array.from(flips);
    return (rows) => ({
      off: t,
      run: () => {
        for (let w = 0; w < W; w++) {
          let x = -1;
          for (let i = 0; i < n; i++) x &= (rows[(ol[i] as number) + w] as number) ^ (fl[i] as number);
          rows[t + w] = x;
        }
      },
    });
  };

  /** AND (`isOr` false) or OR (`isOr` true) over child nodes, children run first in order. */
  const fold = (children: readonly Build[], isOr: boolean): Build => {
    if (children.length === 1) return children[0] as Build;
    const t = allocRow();
    return (rows) => {
      const nodes = children.map((c) => c(rows));
      const runs = nodes.flatMap((nd) => (nd.run === null ? [] : [nd.run]));
      const offs = Int32Array.from(nodes.map((nd) => nd.off));
      const n = offs.length;
      return {
        off: t,
        run: () => {
          for (const r of runs) r();
          for (let w = 0; w < W; w++) {
            let x = isOr ? 0 : -1;
            if (isOr) {
              for (let i = 0; i < n; i++) x |= rows[(offs[i] as number) + w] as number;
            } else {
              for (let i = 0; i < n; i++) x &= rows[(offs[i] as number) + w] as number;
            }
            rows[t + w] = x;
          }
        },
      };
    };
  };

  const compilePath = (path: SeriesPath): Build => {
    if (path.elements.length === 0) return passThrough(trueRow);
    const parts: Build[] = [];
    let slots: number[] = [];
    let flips: number[] = [];
    const flush = (): void => {
      if (slots.length > 0) parts.push(contactSeries(slots, flips));
      slots = [];
      flips = [];
    };
    for (const el of path.elements) {
      if (el.type === 'contact') {
        slots.push(resolve(el.contact.ref));
        flips.push(el.contact.kind === 'XIC' ? 0 : -1);
      } else {
        flush();
        const paths = el.branch.paths;
        parts.push(paths.length === 0 ? passThrough(falseRow) : fold(paths.map(compilePath), true));
      }
    }
    flush();
    return fold(parts, false);
  };

  // ----- Rungs -----
  type RungBuild = (rows: Int32Array) => () => void;
  const firstTempRow = slotCount * W;
  const rungBuilds: RungBuild[] = program.rungs.map((rung): RungBuild => {
    const condBuild = compilePath(rung.network.path);
    const hasTon = rung.outputs.some((o) => o.op === 'TON');
    // If the condition is a raw slot row that an output of this Rung may overwrite, the
    // Rung_Condition is snapshotted first so every output sees the value computed once (Req 2.7).
    const snapshot = rung.outputs.length > 1 || hasTon ? allocRow() : -1;
    const outs = rung.outputs.map((o) =>
      o.op === 'TON'
        ? { op: o.op, base: timerBase.get(o.timer) as number }
        : { op: o.op, base: bitSlot.get(o.target) as number },
    );
    return (rows) => {
      const cond = condBuild(rows);
      let c = cond.off;
      const condRun = cond.run;
      const copyCond = snapshot >= 0 && c < firstTempRow;
      const src = c;
      if (copyCond) c = snapshot;
      const actions = outs.map((o): (() => void) => {
        const a = o.base * W;
        switch (o.op) {
          case 'OTE':
            return () => {
              for (let w = 0; w < W; w++) rows[a + w] = rows[c + w] as number;
            };
          case 'OTL':
            return () => {
              for (let w = 0; w < W; w++) rows[a + w] = (rows[a + w] as number) | (rows[c + w] as number);
            };
          case 'OTU':
            return () => {
              for (let w = 0; w < W; w++) rows[a + w] = (rows[a + w] as number) & ~(rows[c + w] as number);
            };
          case 'TON': {
            const tt = a + W;
            const dn = a + 2 * W;
            const acc = accRowsOf.get(o.base) as number[];
            const P = acc.length - 1;
            const accP = acc[P] as number;
            const acc0 = acc[0] as number;
            return () => {
              for (let w = 0; w < W; w++) {
                const on = rows[c + w] as number;
                // Descending so each row reads the old value of the row below it.
                rows[accP + w] = on & ((rows[(acc[P - 1] as number) + w] as number) | (rows[accP + w] as number));
                for (let v = P - 1; v >= 1; v--) {
                  rows[(acc[v] as number) + w] = on & (rows[(acc[v - 1] as number) + w] as number);
                }
                rows[acc0 + w] = ~on;
                const done = on & (rows[accP + w] as number);
                rows[a + w] = on;
                rows[tt + w] = on & ~done;
                rows[dn + w] = done;
              }
            };
          }
        }
      });
      const single = actions.length === 1 ? (actions[0] as () => void) : null;
      return () => {
        if (condRun !== null) condRun();
        if (copyCond) for (let w = 0; w < W; w++) rows[c + w] = rows[src + w] as number;
        if (single !== null) single();
        else for (const act of actions) act();
      };
    };
  });

  // ----- Storage and wiring -----
  const rows = new Int32Array(nextRow * W);
  for (let w = 0; w < W; w++) {
    rows[trueRow + w] = -1;
    rows[falseRow + w] = 0;
  }
  for (let i = 0; i < inputCount; i++) {
    for (let w = 0; w < W; w++) {
      rows[i * W + w] = i < 5 ? (LOW_INPUT_PATTERN[i] as number) : ((w >>> (i - 5)) & 1) === 1 ? -1 : 0;
    }
  }
  const rungRuns = rungBuilds.map((b) => b(rows));
  const rungCount = rungRuns.length;

  // Broadcast plan: plain 0/1 slots (bits and Timer status) and acc slots.
  const plainSlots: number[] = [];
  const accSlots: number[] = [];
  const accRowList: number[][] = [];
  for (let j = inputCount; j < slotCount; j++) plainSlots.push(j);
  for (const [base, accRows] of accRowsOf) {
    plainSlots.splice(plainSlots.indexOf(base + 3), 1);
    accSlots.push(base + 3);
    accRowList.push(accRows);
  }
  const plain = Int32Array.from(plainSlots);

  // Key contributions: (row offset, weight) for every plain slot and every acc value >= 1.
  const keys = multipliers === null ? null : new Float64Array(W * 32);
  const contribOff: number[] = [];
  const contribWeight: number[] = [];
  if (multipliers !== null) {
    for (const j of plainSlots) {
      contribOff.push(j * W);
      contribWeight.push(multipliers[j] as number);
    }
    accSlots.forEach((slot, k) => {
      const accRows = accRowList[k] as number[];
      for (let v = 1; v < accRows.length; v++) {
        contribOff.push(accRows[v] as number);
        contribWeight.push((multipliers[slot] as number) * v);
      }
    });
  }
  const cOff = Int32Array.from(contribOff);
  const cWeight = Float64Array.from(contribWeight);
  const cCount = cOff.length;

  // Per-word sum of weights from rows that are TRUE in every lane of that word.
  const wordBase = new Float64Array(W);

  function computeKeys(k: Float64Array): void {
    k.fill(0);
    wordBase.fill(0);
    for (let c = 0; c < cCount; c++) {
      const off = cOff[c] as number;
      const weight = cWeight[c] as number;
      for (let w = 0; w < W; w++) {
        let x = rows[off + w] as number;
        if (x === 0) continue;
        if (x === -1) {
          wordBase[w] = (wordBase[w] as number) + weight;
          continue;
        }
        const base = w << 5;
        while (x !== 0) {
          const low = x & -x;
          const idx = base + 31 - Math.clz32(low);
          k[idx] = (k[idx] as number) + weight;
          x ^= low;
        }
      }
    }
    for (let w = 0; w < W; w++) {
      const add = wordBase[w] as number;
      if (add === 0) continue;
      const base = w << 5;
      for (let b = 0; b < 32; b++) k[base + b] = (k[base + b] as number) + add;
    }
  }

  return {
    laneCount,
    words: W,
    rows,
    keys,
    expand(src) {
      for (let p = 0; p < plain.length; p++) {
        const j = plain[p] as number;
        const v = src[j] === 1 ? -1 : 0;
        const off = j * W;
        for (let w = 0; w < W; w++) rows[off + w] = v;
      }
      for (let k = 0; k < accSlots.length; k++) {
        const value = src[accSlots[k] as number] as number;
        const accRows = accRowList[k] as number[];
        for (let v = 0; v < accRows.length; v++) {
          const off = accRows[v] as number;
          const fillValue = v === value ? -1 : 0;
          for (let w = 0; w < W; w++) rows[off + w] = fillValue;
        }
      }
      for (let r = 0; r < rungCount; r++) (rungRuns[r] as () => void)();
      if (keys !== null) computeKeys(keys);
    },
    laneSlots(lane, dst, offset) {
      const w = lane >>> 5;
      const b = lane & 31;
      for (let j = 0; j < slotCount; j++) {
        dst[offset + j] = ((rows[j * W + w] as number) >>> b) & 1;
      }
      for (let k = 0; k < accSlots.length; k++) {
        const accRows = accRowList[k] as number[];
        let value = 0;
        for (let v = 0; v < accRows.length; v++) {
          if ((((rows[(accRows[v] as number) + w] as number) >>> b) & 1) === 1) value = v;
        }
        dst[offset + (accSlots[k] as number)] = value;
      }
    },
  };
}
