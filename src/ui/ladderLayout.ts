/**
 * Ladder_Layout: pure, deterministic geometry for the ladder diagram. Converts a Program into
 * rails, wires, symbol boxes, and per-rung bounds in CSS-pixel coordinates at a nominal canvas
 * size. No DOM, no clock, no randomness: identical Programs give deep-equal layouts.
 *
 * Coordinates: x grows right, y grows down. The Ladder_Renderer scales by `backingStoreSize`.
 *
 * Requirements: 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 6.7, 6.8, 6.9, 6.10, 7.7
 */

import type {
  Branch,
  Contact,
  OutputInstruction,
  Program,
  SeriesPath,
} from '../plc/index';
import { formatTagRef } from '../verifier/index';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * One drawn instruction. Structurally a superset of `TooltipSymbolBox` in `plainEnglish.ts`.
 * `contactIndex` is the position in the matching `RungTraceEntry.contacts[]` (Req 6.9);
 * `outputIndex` is the position in `Rung.outputs[]`.
 */
export interface SymbolBox {
  readonly rungIndex: number;
  readonly kind: 'contact' | 'output';
  readonly contactIndex?: number;
  readonly outputIndex?: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** `][`, `]/[`, `( )`, `(L)`, `(U)`, or `TON` for the labeled timer box (Req 6.4). */
  readonly mnemonic: string;
  /** Tag name drawn under the mnemonic (Req 6.6): `Tag`, `Timer.STATUS` for a timer-bit contact,
   *  the coil target, or the TON's timer name. */
  readonly tagLabel: string;
}

/**
 * A straight horizontal or vertical wire. It carries power when
 *   - every contact in `dependsOnContacts` is energized, and
 *   - `dependsOnAnyOf` is absent, or at least one of its alternatives has every listed contact
 *     energized (an empty `dependsOnAnyOf` array means the wire can never carry power).
 * All values index into that rung's `RungTraceEntry.contacts[]`. `dependsOnAnyOf` appears only
 * where a preceding Branch makes power an OR of paths (Req 7.4).
 */
export interface WireSegment {
  readonly rungIndex: number;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly dependsOnContacts: readonly number[];
  readonly dependsOnAnyOf?: readonly (readonly number[])[];
}

export interface RungGeometry {
  readonly index: number;
  readonly id: string;
  readonly y: number;
  readonly height: number;
  readonly symbolBoxes: readonly SymbolBox[];
  readonly wires: readonly WireSegment[];
}

export interface LadderLayout {
  readonly rungs: readonly RungGeometry[];
  readonly width: number;
  readonly height: number;
  readonly leftRailX: number;
  readonly rightRailX: number;
}

/** Text of a TON box: the timer name and the ACC/PRE line (Req 6.5, 7.7). */
export interface TimerBoxText {
  readonly name: string;
  readonly counts: string;
}

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

export const LADDER_METRICS = {
  topMargin: 16,
  bottomMargin: 16,
  rightMargin: 24,
  /** Space left of the left rail for the rung index and id (Req 6.7). */
  labelWidth: 112,
  rungGap: 16,
  contactBoxWidth: 88,
  outputBoxWidth: 128,
  boxHeight: 68,
  /** Horizontal wire room per box cell (split evenly on both sides of the box). */
  hGap: 32,
  /** Vertical room per row (split evenly above and below the box). */
  vGap: 16,
} as const;

const M = LADDER_METRICS;
const CELL_W = M.contactBoxWidth + M.hGap;
const OUT_CELL_W = M.outputBoxWidth + M.hGap;
const ROW_H = M.boxHeight + M.vGap;

// ---------------------------------------------------------------------------
// Labels (Req 6.4, 6.5, 7.7)
// ---------------------------------------------------------------------------

/** Req 6.4: classic relay symbol for a contact or output; `TON` for the timer box. */
export function mnemonicFor(instr: Contact | OutputInstruction): string {
  if ('kind' in instr) {
    return instr.kind === 'XIC' ? '][' : ']/[';
  }
  switch (instr.op) {
    case 'OTE':
      return '( )';
    case 'OTL':
      return '(L)';
    case 'OTU':
      return '(U)';
    case 'TON':
      return 'TON';
  }
}

/** Req 6.5, 7.7: `name` is the Timer name; `counts` is `ACC <acc> PRE <preset>`. */
export function timerBoxText(timerName: string, acc: number, preset: number): TimerBoxText {
  return { name: timerName, counts: `ACC ${acc} PRE ${preset}` };
}

// ---------------------------------------------------------------------------
// Power reach as a disjunction of contact sets
// ---------------------------------------------------------------------------

/** Disjunctive normal form: power arrives when some alternative has all its contacts energized. */
type Alts = readonly (readonly number[])[];

const ALWAYS: Alts = [[]];

function seriesWith(alts: Alts, add: Alts): Alts {
  const out: number[][] = [];
  for (const a of alts) {
    for (const b of add) {
      out.push([...a, ...b].sort((p, q) => p - q));
    }
  }
  return out;
}

function makeWire(
  rungIndex: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  alts: Alts,
): WireSegment {
  const first = alts[0];
  if (alts.length === 1 && first !== undefined) {
    return { rungIndex, x1, y1, x2, y2, dependsOnContacts: first };
  }
  if (first === undefined) {
    return { rungIndex, x1, y1, x2, y2, dependsOnContacts: [], dependsOnAnyOf: [] };
  }
  const common = first.filter((c) => alts.every((a) => a.includes(c)));
  const rest = alts.map((a) => a.filter((c) => !common.includes(c)));
  return { rungIndex, x1, y1, x2, y2, dependsOnContacts: common, dependsOnAnyOf: rest };
}

// ---------------------------------------------------------------------------
// Network layout
// ---------------------------------------------------------------------------

interface RungContext {
  readonly rungIndex: number;
  readonly boxes: SymbolBox[];
  readonly wires: WireSegment[];
  nextContact: number;
}

interface Placed {
  readonly cols: number;
  readonly rows: number;
  readonly out: Alts;
}

function measurePathCols(path: SeriesPath): number {
  let cols = 0;
  for (const element of path.elements) {
    cols += element.type === 'contact' ? 1 : measureBranchCols(element.branch);
  }
  return cols;
}

function measureBranchCols(branch: Branch): number {
  let widest = 1;
  for (const p of branch.paths) {
    widest = Math.max(widest, measurePathCols(p));
  }
  return widest;
}

/** Places a series path with its top row at `y`, starting at `x`, fed by `input`. */
function placePath(ctx: RungContext, path: SeriesPath, x: number, y: number, input: Alts): Placed {
  const midY = y + ROW_H / 2;
  let cx = x;
  let rows = 1;
  let cur = input;
  for (const element of path.elements) {
    if (element.type === 'contact') {
      const contactIndex = ctx.nextContact;
      ctx.nextContact += 1;
      const boxX = cx + M.hGap / 2;
      ctx.boxes.push({
        rungIndex: ctx.rungIndex,
        kind: 'contact',
        contactIndex,
        x: boxX,
        y: y + M.vGap / 2,
        width: M.contactBoxWidth,
        height: M.boxHeight,
        mnemonic: mnemonicFor(element.contact),
        tagLabel: formatTagRef(element.contact.ref),
      });
      ctx.wires.push(makeWire(ctx.rungIndex, cx, midY, boxX, midY, cur));
      cur = seriesWith(cur, [[contactIndex]]);
      ctx.wires.push(
        makeWire(ctx.rungIndex, boxX + M.contactBoxWidth, midY, cx + CELL_W, midY, cur),
      );
      cx += CELL_W;
    } else {
      const placed = placeBranch(ctx, element.branch, cx, y, cur);
      cur = placed.out;
      rows = Math.max(rows, placed.rows);
      cx += placed.cols * CELL_W;
    }
  }
  return { cols: (cx - x) / CELL_W, rows, out: cur };
}

/** Places parallel paths stacked from `y` downward, joined by connectors on both sides. */
function placeBranch(
  ctx: RungContext,
  branch: Branch,
  x: number,
  y: number,
  input: Alts,
): Placed {
  if (branch.paths.length === 0) {
    // A Branch with no paths evaluates FALSE: an unpowered stub keeps the rung connected.
    const midY = y + ROW_H / 2;
    ctx.wires.push(makeWire(ctx.rungIndex, x, midY, x + CELL_W, midY, []));
    return { cols: 1, rows: 1, out: [] };
  }

  const placed: Placed[] = [];
  const tops: number[] = [];
  let top = y;
  for (const p of branch.paths) {
    const result = placePath(ctx, p, x, top, input);
    placed.push(result);
    tops.push(top);
    top += result.rows * ROW_H;
  }

  let cols = 1;
  for (const p of placed) {
    cols = Math.max(cols, p.cols);
  }
  const rightX = x + cols * CELL_W;
  const out: number[][] = [];

  placed.forEach((p, i) => {
    const midY = (tops[i] as number) + ROW_H / 2;
    const endX = x + p.cols * CELL_W;
    if (endX < rightX) {
      ctx.wires.push(makeWire(ctx.rungIndex, endX, midY, rightX, midY, p.out));
    }
    for (const alt of p.out) {
      out.push([...alt]);
    }
  });

  for (let i = 0; i + 1 < placed.length; i += 1) {
    const upper = (tops[i] as number) + ROW_H / 2;
    const lower = (tops[i + 1] as number) + ROW_H / 2;
    ctx.wires.push(makeWire(ctx.rungIndex, x, upper, x, lower, input));
    ctx.wires.push(makeWire(ctx.rungIndex, rightX, upper, rightX, lower, out));
  }

  return { cols, rows: (top - y) / ROW_H, out };
}

function outputTagLabel(output: OutputInstruction): string {
  return output.op === 'TON' ? output.timer : output.target;
}

// ---------------------------------------------------------------------------
// Program layout (Req 6.1, 6.2, 6.3, 6.8, 6.9, 6.10)
// ---------------------------------------------------------------------------

/**
 * Lays out `program`: rungs top to bottom between the rails; contacts of each series path left
 * to right with Branch paths stacked; outputs stacked at the right end of each rung.
 * One symbol box per Contact and per Output_Instruction; boxes never overlap.
 */
export function computeLadderLayout(program: Program): LadderLayout {
  let maxCols = 0;
  for (const rung of program.rungs) {
    maxCols = Math.max(maxCols, measurePathCols(rung.network.path));
  }
  const leftRailX = M.labelWidth;
  const outBusX = leftRailX + maxCols * CELL_W;
  const rightRailX = outBusX + OUT_CELL_W;

  const rungs: RungGeometry[] = [];
  let y: number = M.topMargin;

  program.rungs.forEach((rung, rungIndex) => {
    const ctx: RungContext = { rungIndex, boxes: [], wires: [], nextContact: 0 };
    const net = placePath(ctx, rung.network.path, leftRailX, y, ALWAYS);
    const midY = y + ROW_H / 2;
    const netEndX = leftRailX + net.cols * CELL_W;
    const outputs = rung.outputs;

    if (netEndX < outBusX) {
      ctx.wires.push(makeWire(rungIndex, netEndX, midY, outBusX, midY, net.out));
    }

    if (outputs.length === 0) {
      ctx.wires.push(makeWire(rungIndex, outBusX, midY, rightRailX, midY, net.out));
    }

    outputs.forEach((output, outputIndex) => {
      const rowTop = y + outputIndex * ROW_H;
      const rowMid = rowTop + ROW_H / 2;
      const boxX = outBusX + M.hGap / 2;
      ctx.boxes.push({
        rungIndex,
        kind: 'output',
        outputIndex,
        x: boxX,
        y: rowTop + M.vGap / 2,
        width: M.outputBoxWidth,
        height: M.boxHeight,
        mnemonic: mnemonicFor(output),
        tagLabel: outputTagLabel(output),
      });
      ctx.wires.push(makeWire(rungIndex, outBusX, rowMid, boxX, rowMid, net.out));
      ctx.wires.push(
        makeWire(rungIndex, boxX + M.outputBoxWidth, rowMid, rightRailX, rowMid, net.out),
      );
      if (outputIndex > 0) {
        ctx.wires.push(makeWire(rungIndex, outBusX, rowMid - ROW_H, outBusX, rowMid, net.out));
      }
    });

    const rows = Math.max(1, net.rows, outputs.length);
    const height = rows * ROW_H;
    rungs.push({
      index: rungIndex,
      id: rung.id,
      y,
      height,
      symbolBoxes: ctx.boxes,
      wires: ctx.wires,
    });
    y += height + M.rungGap;
  });

  const contentBottom = rungs.length === 0 ? M.topMargin : y - M.rungGap;
  return {
    rungs,
    width: rightRailX + M.rightMargin,
    height: contentBottom + M.bottomMargin,
    leftRailX,
    rightRailX,
  };
}
