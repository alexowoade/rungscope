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
import { tagLabel } from './plainEnglish';
import type { PlantMapping } from './plantMapping';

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
  /** `ghost` is a bypassed contact: drawn dashed, always passes power, and has no trace entry. */
  readonly kind: 'contact' | 'output' | 'ghost';
  readonly contactIndex?: number;
  /**
   * `contact` and `ghost` boxes: the contact's canonical ordinal within the rung (left to right,
   * depth first, ghosts included). The live editor addresses contacts by it.
   */
  readonly ordinal?: number;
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
  /** Minimum space left of the left rail for the rung index and id (Req 6.7); grows with the id. */
  labelWidth: 112,
  rungGap: 16,
  /** Minimum contact box width; the layout widens every contact box to fit its longest label. */
  contactBoxWidth: 88,
  /** Minimum output box width; the layout widens every output box to fit its longest label. */
  outputBoxWidth: 128,
  boxHeight: 68,
  /** Horizontal wire room per box cell (split evenly on both sides of the box). */
  hGap: 32,
  /** Vertical room per row (split evenly above and below the box). */
  vGap: 16,
} as const;

const M = LADDER_METRICS;
const ROW_H = M.boxHeight + M.vGap;

// ---------------------------------------------------------------------------
// Deterministic text metrics (no canvas measureText: the layout stays pure)
// ---------------------------------------------------------------------------

/** Font sizes (CSS px) the Ladder_Renderer draws labels at; the layout sizes boxes from them. */
export const LADDER_FONTS = {
  /** Mnemonic-only title (`][`, `( )`, ...). */
  mnemonic: 16,
  /** Longer title such as `TON Purge_TMR`. */
  longTitle: 12,
  detail: 11,
  sub: 9,
  railIndex: 12,
  railId: 10,
} as const;

/** Horizontal padding between a box edge and its text, per side. */
export const BOX_TEXT_PAD = 6;
/** Horizontal padding between the canvas edge / rail and rung header text, per side. */
export const RUNG_LABEL_PAD = 8;

/** Monospace advance as a fraction of the font size (6/10 em). */
const CHAR_ADVANCE_TENTHS = 6;

/** Estimated width in px of `text` in a monospace font of `fontPx`. Integer math, so exact. */
export function estimateTextWidth(text: string, fontPx: number): number {
  return Math.ceil((text.length * fontPx * CHAR_ADVANCE_TENTHS) / 10);
}

/** The largest font size <= `nominalPx` (floor 1) whose estimated width fits `maxWidth`. */
export function fitFontPx(text: string, nominalPx: number, maxWidth: number): number {
  for (let px = nominalPx; px > 1; px -= 1) {
    if (estimateTextWidth(text, px) <= maxWidth) {
      return px;
    }
  }
  return 1;
}

/** Title font: the big relay symbol for a bare mnemonic, smaller when a timer name follows. */
export function titleFontPx(title: string): number {
  return title.length > 4 ? LADDER_FONTS.longTitle : LADDER_FONTS.mnemonic;
}

/** Title text of an output box: `TON <timer>` for timers, else the mnemonic alone. */
export function outputTitle(mnemonic: string, timerName: string | undefined): string {
  return timerName === undefined ? mnemonic : `${mnemonic} ${timerName}`;
}

/**
 * Greedy word wrap into lines whose estimated width fits `maxWidth` at `fontPx`. A word longer
 * than a line is split by characters, so no line ever exceeds `maxWidth` (except a single
 * character wider than `maxWidth`, which is still emitted whole).
 */
export function wrapText(text: string, fontPx: number, maxWidth: number): string[] {
  let maxChars = Math.max(1, Math.floor((Math.floor(maxWidth) * 10) / (fontPx * CHAR_ADVANCE_TENTHS)));
  while (maxChars > 1 && estimateTextWidth('x'.repeat(maxChars), fontPx) > maxWidth) {
    maxChars -= 1;
  }
  const lines: string[] = [];
  let current = '';
  for (const word of text.split(' ')) {
    let rest = word;
    while (rest.length > maxChars) {
      if (current.length > 0) {
        lines.push(current);
        current = '';
      }
      lines.push(rest.slice(0, maxChars));
      rest = rest.slice(maxChars);
    }
    if (rest.length === 0) {
      continue;
    }
    if (current.length === 0) {
      current = rest;
    } else if (current.length + 1 + rest.length <= maxChars) {
      current = `${current} ${rest}`;
    } else {
      lines.push(current);
      current = rest;
    }
  }
  if (current.length > 0) {
    lines.push(current);
  }
  return lines;
}

/** Wrapped sub-label: font size and lines, every line fitting `innerWidth`. */
export interface SubLabelFit {
  readonly fontPx: number;
  readonly lines: readonly string[];
}

/** Sub-label lines allowed at each font size: two at the nominal size, three when shrunk. */
function subLineLimit(fontPx: number): number {
  return fontPx >= LADDER_FONTS.sub ? 2 : 3;
}

/**
 * Fits a plain-English sub-label into `innerWidth` without truncating it: wraps at the nominal
 * size (at most two lines), then shrinks the font and allows a third line.
 */
export function fitSubLabel(text: string, innerWidth: number): SubLabelFit {
  let last: SubLabelFit = { fontPx: LADDER_FONTS.sub, lines: [] };
  for (let px: number = LADDER_FONTS.sub; px >= 5; px -= 1) {
    last = { fontPx: px, lines: wrapText(text, px, innerWidth) };
    if (last.lines.length <= subLineLimit(px)) {
      return last;
    }
  }
  return last;
}

/** Smallest inner width at which `text` wraps into at most two lines at the nominal sub size. */
function subInnerWidthNeeded(text: string): number {
  const full = estimateTextWidth(text, LADDER_FONTS.sub);
  let width = 0;
  for (const word of text.split(' ')) {
    width = Math.max(width, estimateTextWidth(word, LADDER_FONTS.sub));
  }
  for (; width < full; width += 1) {
    if (wrapText(text, LADDER_FONTS.sub, width).length <= subLineLimit(LADDER_FONTS.sub)) {
      return width;
    }
  }
  return full;
}

/** Inner text width a box needs for a title, a detail line, and a sub-label. */
function innerWidthNeeded(title: string, detail: string, sub: string): number {
  return Math.max(
    estimateTextWidth(title, titleFontPx(title)),
    estimateTextWidth(detail, LADDER_FONTS.detail),
    subInnerWidthNeeded(sub),
  );
}

/** Req 6.6: compact plain-English sub-label of a contact. */
export function contactSubLabel(contact: Contact, mapping: PlantMapping): string {
  const name = tagLabel(contact.ref.name, mapping);
  return contact.kind === 'XIC' ? `if ${name} ON` : `if ${name} OFF`;
}

/** Req 6.6: compact plain-English sub-label of an output instruction. */
export function outputSubLabel(output: OutputInstruction, mapping: PlantMapping): string {
  switch (output.op) {
    case 'OTE':
      return `${tagLabel(output.target, mapping)} follows rung`;
    case 'OTL':
      return `latch ${tagLabel(output.target, mapping)}`;
    case 'OTU':
      return `unlatch ${tagLabel(output.target, mapping)}`;
    case 'TON':
      return `delay ${tagLabel(output.timer, mapping)}`;
  }
}

/** Box width whose inner area (width minus padding) holds `inner`, never below `minimum`. */
function boxWidthFor(inner: number, minimum: number): number {
  return Math.max(minimum, inner + 2 * BOX_TEXT_PAD);
}

/** Uniform per-kind box widths for one Program, so series columns stay aligned. */
interface BoxDims {
  readonly contactW: number;
  readonly outputW: number;
  readonly cellW: number;
  readonly outCellW: number;
}

function forEachContact(path: SeriesPath, visit: (contact: Contact) => void): void {
  for (const element of path.elements) {
    if (element.type === 'contact') {
      visit(element.contact);
    } else {
      for (const p of element.branch.paths) {
        forEachContact(p, visit);
      }
    }
  }
}

function computeBoxDims(program: Program, mapping: PlantMapping): BoxDims {
  let contactInner = 0;
  let outputInner = 0;
  for (const rung of program.rungs) {
    forEachContact(rung.network.path, (contact) => {
      contactInner = Math.max(
        contactInner,
        innerWidthNeeded(
          mnemonicFor(contact),
          formatTagRef(contact.ref),
          contactSubLabel(contact, mapping),
        ),
      );
    });
    for (const output of rung.outputs) {
      const sub = outputSubLabel(output, mapping);
      if (output.op === 'TON') {
        const preset = program.timers.find((t) => t.name === output.timer)?.preset ?? 0;
        const text = timerBoxText(output.timer, preset, preset);
        outputInner = Math.max(
          outputInner,
          innerWidthNeeded(outputTitle(mnemonicFor(output), text.name), text.counts, sub),
        );
      } else {
        outputInner = Math.max(
          outputInner,
          innerWidthNeeded(mnemonicFor(output), outputTagLabel(output), sub),
        );
      }
    }
  }
  const contactW = boxWidthFor(contactInner, M.contactBoxWidth);
  const outputW = boxWidthFor(outputInner, M.outputBoxWidth);
  return { contactW, outputW, cellW: contactW + M.hGap, outCellW: outputW + M.hGap };
}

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
  readonly dims: BoxDims;
  readonly boxes: SymbolBox[];
  readonly wires: WireSegment[];
  /** Canonical ordinals of this rung's bypassed contacts. */
  readonly ghosts: ReadonlySet<number>;
  /** Next trace index: counts real contacts only. */
  nextContact: number;
  /** Next canonical ordinal: counts every contact, ghosts included. */
  nextOrdinal: number;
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
      const ordinal = ctx.nextOrdinal;
      ctx.nextOrdinal += 1;
      const boxX = cx + M.hGap / 2;
      if (ctx.ghosts.has(ordinal)) {
        // Bypassed: a dashed stub that never changes whether power reaches the next element.
        ctx.boxes.push({
          rungIndex: ctx.rungIndex,
          kind: 'ghost',
          ordinal,
          x: boxX,
          y: y + M.vGap / 2,
          width: ctx.dims.contactW,
          height: M.boxHeight,
          mnemonic: '- -',
          tagLabel: formatTagRef(element.contact.ref),
        });
        ctx.wires.push(makeWire(ctx.rungIndex, cx, midY, boxX, midY, cur));
        ctx.wires.push(
          makeWire(ctx.rungIndex, boxX + ctx.dims.contactW, midY, cx + ctx.dims.cellW, midY, cur),
        );
        cx += ctx.dims.cellW;
        continue;
      }
      const contactIndex = ctx.nextContact;
      ctx.nextContact += 1;
      ctx.boxes.push({
        rungIndex: ctx.rungIndex,
        kind: 'contact',
        contactIndex,
        ordinal,
        x: boxX,
        y: y + M.vGap / 2,
        width: ctx.dims.contactW,
        height: M.boxHeight,
        mnemonic: mnemonicFor(element.contact),
        tagLabel: formatTagRef(element.contact.ref),
      });
      ctx.wires.push(makeWire(ctx.rungIndex, cx, midY, boxX, midY, cur));
      cur = seriesWith(cur, [[contactIndex]]);
      ctx.wires.push(
        makeWire(ctx.rungIndex, boxX + ctx.dims.contactW, midY, cx + ctx.dims.cellW, midY, cur),
      );
      cx += ctx.dims.cellW;
    } else {
      const placed = placeBranch(ctx, element.branch, cx, y, cur);
      cur = placed.out;
      rows = Math.max(rows, placed.rows);
      cx += placed.cols * ctx.dims.cellW;
    }
  }
  return { cols: (cx - x) / ctx.dims.cellW, rows, out: cur };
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
    ctx.wires.push(makeWire(ctx.rungIndex, x, midY, x + ctx.dims.cellW, midY, []));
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
  const rightX = x + cols * ctx.dims.cellW;
  const out: number[][] = [];

  placed.forEach((p, i) => {
    const midY = (tops[i] as number) + ROW_H / 2;
    const endX = x + p.cols * ctx.dims.cellW;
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
export function computeLadderLayout(
  program: Program,
  mapping: PlantMapping = [],
  /**
   * Bypassed contacts per rung id (canonical ordinals). `program` is then the editor's shadow
   * Program, which still contains them; they are laid out as ghost boxes.
   */
  ghosts: ReadonlyMap<string, ReadonlySet<number>> = new Map(),
): LadderLayout {
  const dims = computeBoxDims(program, mapping);
  let maxCols = 0;
  let headerInner = 0;
  program.rungs.forEach((rung, i) => {
    maxCols = Math.max(maxCols, measurePathCols(rung.network.path));
    headerInner = Math.max(
      headerInner,
      estimateTextWidth(`R${i}`, LADDER_FONTS.railIndex),
      estimateTextWidth(rung.id, LADDER_FONTS.railId),
    );
  });
  const leftRailX = Math.max(M.labelWidth, headerInner + 2 * RUNG_LABEL_PAD);
  const outBusX = leftRailX + maxCols * dims.cellW;
  const rightRailX = outBusX + dims.outCellW;

  const rungs: RungGeometry[] = [];
  let y: number = M.topMargin;

  program.rungs.forEach((rung, rungIndex) => {
    const ctx: RungContext = {
      rungIndex,
      dims,
      boxes: [],
      wires: [],
      ghosts: ghosts.get(rung.id) ?? new Set(),
      nextContact: 0,
      nextOrdinal: 0,
    };
    const net = placePath(ctx, rung.network.path, leftRailX, y, ALWAYS);
    const midY = y + ROW_H / 2;
    const netEndX = leftRailX + net.cols * dims.cellW;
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
        width: dims.outputW,
        height: M.boxHeight,
        mnemonic: mnemonicFor(output),
        tagLabel: outputTagLabel(output),
      });
      ctx.wires.push(makeWire(rungIndex, outBusX, rowMid, boxX, rowMid, net.out));
      ctx.wires.push(
        makeWire(rungIndex, boxX + dims.outputW, rowMid, rightRailX, rowMid, net.out),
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
