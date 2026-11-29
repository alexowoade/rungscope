/**
 * Ladder_Renderer: draws a `LadderLayout` plus one `RungTraceSnapshot` onto a 2D canvas context.
 *
 * Every color and highlight decision is a small exported pure function of engine telemetry
 * (`ContactTrace.energized`, `RungTraceEntry.condition`, `OutputTrace.after`, `BlameReport`), so it
 * can be property-tested without a canvas. Nothing here re-evaluates the ladder: energization is
 * read from the engine's per-rung trace of the selected cycle.
 *
 * Only `drawLadder` and `prepareLadderCanvas` touch a canvas; they take the context or element
 * as a parameter and never reach for globals.
 *
 * Requirements: 6.4, 6.5, 6.6, 6.7, 6.12, 7.1, 7.2, 7.3, 7.4, 7.5, 7.6, 7.7, 7.8, 7.9, 7.11
 */

import type {
  Contact,
  ContactElement,
  ContactTrace,
  OutputTrace,
  PlcState,
  Program,
  RungTraceEntry,
  RungTraceSnapshot,
  SeriesPath,
} from '../plc/index';
import type { BlameReport } from '../verifier/index';
import { backingStoreSize } from './canvasSizing';
import {
  BOX_TEXT_PAD,
  LADDER_FONTS,
  RUNG_LABEL_PAD,
  contactSubLabel,
  fitFontPx,
  fitSubLabel,
  outputSubLabel,
  outputTitle,
  timerBoxText,
  titleFontPx,
} from './ladderLayout';
import type { LadderLayout, SymbolBox, WireSegment } from './ladderLayout';
import { PALETTE } from './palette';
import { describeTooltip } from './plainEnglish';
import type { PlantMapping } from './plantMapping';
import type { ActiveTimeline } from './session';

/** Shown in place of the ladder when the browser gives no 2D context (Req 1.9). */
export const LADDER_FALLBACK_MESSAGE =
  'Ladder diagram unavailable: this browser did not provide a 2D canvas context.';

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/**
 * Req 7.1: the trace snapshot drawn at Selected_Cycle `k`. T=0 has no snapshot (undefined);
 * T=k with k >= 1 reads Active_Timeline step k-1. Out-of-range or non-integer `k` gives undefined.
 */
export function snapshotForCycle(
  timeline: ActiveTimeline,
  selectedCycle: number,
): RungTraceSnapshot | undefined {
  if (!Number.isInteger(selectedCycle) || selectedCycle < 1) {
    return undefined;
  }
  return timeline.steps[selectedCycle - 1]?.snapshot;
}

/** Req 7.3: phosphor green when energized, dim green otherwise. */
export function contactColor(energized: boolean): string {
  return energized ? PALETTE.phosphor : PALETTE.dimPhosphor;
}

/**
 * Req 7.4: true when power reaches a wire. Every index in `dependsOnContacts` must name an
 * energized contact, and when `dependsOnAnyOf` is present at least one alternative must have all
 * its contacts energized (an empty alternative is satisfied; an empty list never is).
 * An index outside `contacts` counts as not energized.
 */
export function wireIsPowered(
  contacts: readonly ContactTrace[],
  dependsOnContacts: readonly number[],
  dependsOnAnyOf?: readonly (readonly number[])[],
): boolean {
  const energized = (i: number): boolean => contacts[i]?.energized === true;
  if (!dependsOnContacts.every(energized)) {
    return false;
  }
  if (dependsOnAnyOf === undefined) {
    return true;
  }
  return dependsOnAnyOf.some((alt) => alt.every(energized));
}

/** Req 7.5: right rail segment of a rung. */
export function railColor(rungCondition: boolean): string {
  return rungCondition ? PALETTE.phosphor : PALETTE.dimPhosphor;
}

/**
 * Req 7.6: OTE is green when `after.bit` is 1; OTL and OTU when the rung condition is true;
 * TON when `after.EN` is 1.
 */
export function outputColor(output: OutputTrace, rungCondition: boolean): string {
  let on: boolean;
  if (output.op === 'TON') {
    on = output.after.EN === 1;
  } else if (output.op === 'OTE') {
    on = output.after.bit === 1;
  } else {
    on = rungCondition;
  }
  return on ? PALETTE.phosphor : PALETTE.dimPhosphor;
}

/** Req 7.8: a rung is blamed when some entry names it (`rungIndex >= 0`). */
export function isBlamedRung(rungIndex: number, blame: BlameReport | undefined): boolean {
  if (blame === undefined || rungIndex < 0) {
    return false;
  }
  return blame.entries.some((e) => e.rungIndex >= 0 && e.rungIndex === rungIndex);
}

/**
 * Req 7.9: a contact is blamed when an entry naming its rung lists it in `contacts`.
 * `BlameEntry.contacts` is the blamed rung's `RungTraceEntry.contacts`, so `contactIndex` indexes it.
 */
export function isBlamedContact(
  rungIndex: number,
  contactIndex: number,
  blame: BlameReport | undefined,
): boolean {
  if (blame === undefined || rungIndex < 0 || contactIndex < 0) {
    return false;
  }
  return blame.entries.some(
    (e) => e.rungIndex >= 0 && e.rungIndex === rungIndex && contactIndex < e.contacts.length,
  );
}

/** Req 7.11: visually hidden summary: selected cycle, total cycles, ids of energized rungs. */
export function accessibleSummary(timeline: ActiveTimeline, selectedCycle: number): string {
  const total = timeline.steps.length;
  const snapshot = snapshotForCycle(timeline, selectedCycle);
  const ids =
    snapshot === undefined ? [] : snapshot.rungs.filter((r) => r.condition).map((r) => r.id);
  const energized = ids.length === 0 ? 'none' : ids.join(', ');
  return `Selected cycle T=${selectedCycle} of ${total} cycles. Energized rungs: ${energized}.`;
}

/**
 * Hit test in layout (CSS-pixel) coordinates. Edges are inclusive. Boxes never overlap, so the
 * first match in rung then box order is the only one.
 */
export function hitTestSymbolBox(
  layout: LadderLayout,
  x: number,
  y: number,
): SymbolBox | undefined {
  const box = hitTestAnyBox(layout, x, y);
  return box === undefined || box.kind === 'ghost' ? undefined : box;
}

/** Like `hitTestSymbolBox`, but also matches ghost (bypassed) boxes. */
function hitTestAnyBox(layout: LadderLayout, x: number, y: number): SymbolBox | undefined {
  for (const rung of layout.rungs) {
    for (const box of rung.symbolBoxes) {
      if (x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height) {
        return box;
      }
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Compact plain-English sub-labels (Req 6.6)
// ---------------------------------------------------------------------------

function collectContacts(path: SeriesPath, out: Contact[]): void {
  for (const element of path.elements) {
    collectElement(element, out);
  }
}

function collectElement(element: ContactElement, out: Contact[]): void {
  if (element.type === 'contact') {
    out.push(element.contact);
    return;
  }
  for (const p of element.branch.paths) {
    collectContacts(p, out);
  }
}

/** Short plain-English text for a symbol box; empty when the box does not resolve. */
function subLabelFor(box: SymbolBox, program: Program, mapping: PlantMapping): string {
  const rung = program.rungs[box.rungIndex];
  if (rung === undefined) {
    return '';
  }
  if (box.kind === 'contact' && box.contactIndex !== undefined) {
    const contacts: Contact[] = [];
    collectContacts(rung.network.path, contacts);
    const contact = contacts[box.contactIndex];
    return contact === undefined ? '' : contactSubLabel(contact, mapping);
  }
  if (box.kind === 'output' && box.outputIndex !== undefined) {
    const output = rung.outputs[box.outputIndex];
    return output === undefined ? '' : outputSubLabel(output, mapping);
  }
  return '';
}

// ---------------------------------------------------------------------------
// Canvas drawing
// ---------------------------------------------------------------------------

export interface DrawLadderOptions {
  /** Plant_Mapping for plain-English sub-labels. Default: none (tag names with spaces). */
  readonly mapping?: PlantMapping;
  /** Device pixel ratio used to size the backing store (Req 6.12). Default 1. */
  readonly dpr?: number;
  /** Rung outlined after a click on the Blame_Readout; distinct from the blame coloring. */
  readonly highlightedRungIndex?: number;
}

const FONT_FAMILY = 'monospace';
const GLOW_BLUR = 8;

/**
 * Draws one line of text at the largest font size (<= `nominalPx`) whose estimated width fits
 * `maxWidth`. Labels are shrunk to fit, never truncated or ellipsized, and `fillText` gets no
 * `maxWidth` argument (which would squash glyphs instead).
 */
function drawFittedText(
  ctx: CanvasRenderingContext2D,
  text: string,
  nominalPx: number,
  bold: boolean,
  maxWidth: number,
  x: number,
  y: number,
): void {
  const px = fitFontPx(text, nominalPx, maxWidth);
  ctx.font = `${bold ? 'bold ' : ''}${px}px ${FONT_FAMILY}`;
  ctx.fillText(text, x, y);
}

/** Baselines (offset from box top) of a sub-label of `count` lines. */
function subLineOffsets(count: number): number[] {
  if (count <= 1) return [52];
  if (count === 2) return [48, 58];
  return Array.from({ length: count }, (_, i) => 46 + i * 8);
}

function setGlow(ctx: CanvasRenderingContext2D, color: string): void {
  if (color === PALETTE.dimPhosphor) {
    ctx.shadowBlur = 0;
    return;
  }
  ctx.shadowColor = color;
  ctx.shadowBlur = GLOW_BLUR;
}

function clearGlow(ctx: CanvasRenderingContext2D): void {
  ctx.shadowBlur = 0;
}

function drawWire(
  ctx: CanvasRenderingContext2D,
  wire: WireSegment,
  entry: RungTraceEntry | undefined,
): void {
  // T=0 (no entry): every wire is drawn de-energized (Req 7.2).
  const powered =
    entry !== undefined &&
    wireIsPowered(entry.contacts, wire.dependsOnContacts, wire.dependsOnAnyOf);
  const color = contactColor(powered);
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  setGlow(ctx, color);
  ctx.beginPath();
  ctx.moveTo(wire.x1, wire.y1);
  ctx.lineTo(wire.x2, wire.y2);
  ctx.stroke();
  clearGlow(ctx);
}

function drawBox(
  ctx: CanvasRenderingContext2D,
  box: SymbolBox,
  color: string,
  lines: { readonly title: string; readonly detail: string; readonly sub: string },
): void {
  ctx.fillStyle = PALETTE.crtGlass;
  ctx.fillRect(box.x, box.y, box.width, box.height);
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 2;
  setGlow(ctx, color);
  ctx.strokeRect(box.x, box.y, box.width, box.height);
  clearGlow(ctx);

  const maxWidth = box.width - 2 * BOX_TEXT_PAD;
  const cx = box.x + box.width / 2;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  drawFittedText(ctx, lines.title, titleFontPx(lines.title), true, maxWidth, cx, box.y + 15);
  drawFittedText(ctx, lines.detail, LADDER_FONTS.detail, false, maxWidth, cx, box.y + 34);

  const sub = fitSubLabel(lines.sub, maxWidth);
  ctx.font = `${sub.fontPx}px ${FONT_FAMILY}`;
  const offsets = subLineOffsets(sub.lines.length);
  sub.lines.forEach((line, i) => {
    ctx.fillText(line, cx, box.y + (offsets[i] ?? 52));
  });
}

function drawContactBox(
  ctx: CanvasRenderingContext2D,
  box: SymbolBox,
  entry: RungTraceEntry | undefined,
  blamed: boolean,
  sub: string,
): void {
  const trace = box.contactIndex === undefined ? undefined : entry?.contacts[box.contactIndex];
  const color = blamed ? PALETTE.fault : contactColor(trace?.energized === true);
  drawBox(ctx, box, color, { title: box.mnemonic, detail: box.tagLabel, sub });
}

/** A bypassed contact: dashed outline and its tag, no mnemonic glyph and no plain-English line. */
function drawGhostBox(ctx: CanvasRenderingContext2D, box: SymbolBox): void {
  ctx.strokeStyle = PALETTE.dimPhosphor;
  ctx.fillStyle = PALETTE.dimPhosphor;
  ctx.lineWidth = 2;
  ctx.setLineDash([6, 4]);
  ctx.strokeRect(box.x, box.y, box.width, box.height);
  ctx.setLineDash([]);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const cx = box.x + box.width / 2;
  const maxWidth = box.width - 2 * BOX_TEXT_PAD;
  drawFittedText(ctx, 'BYPASS', LADDER_FONTS.detail, true, maxWidth, cx, box.y + 22);
  drawFittedText(ctx, box.tagLabel, LADDER_FONTS.detail, false, maxWidth, cx, box.y + 42);
}

function drawOutputBox(
  ctx: CanvasRenderingContext2D,
  box: SymbolBox,
  program: Program,
  entry: RungTraceEntry | undefined,
  blamed: boolean,
  sub: string,
): void {
  const trace = box.outputIndex === undefined ? undefined : entry?.outputs[box.outputIndex];
  const instr =
    box.outputIndex === undefined ? undefined : program.rungs[box.rungIndex]?.outputs[box.outputIndex];

  let base: string = PALETTE.dimPhosphor;
  if (trace !== undefined) {
    base = outputColor(trace, entry?.condition === true);
  }
  const color = blamed ? PALETTE.fault : base;

  if (instr !== undefined && instr.op === 'TON') {
    // Req 6.5, 7.7: ACC from `after.acc` (0 at T=0), PRE from the TimerDecl.
    const acc = trace !== undefined && trace.op === 'TON' ? trace.after.acc : 0;
    const preset = program.timers.find((t) => t.name === instr.timer)?.preset ?? 0;
    const text = timerBoxText(instr.timer, acc, preset);
    drawBox(ctx, box, color, {
      title: outputTitle(box.mnemonic, text.name),
      detail: text.counts,
      sub,
    });
    return;
  }
  drawBox(ctx, box, color, { title: box.mnemonic, detail: box.tagLabel, sub });
}

/**
 * Draws the ladder in layout (CSS-pixel) coordinates scaled by `options.dpr`.
 *
 * `snapshot` is `snapshotForCycle(...)` for the Selected_Cycle; `undefined` draws T=0: all
 * contacts, wires, and outputs de-energized, TON `ACC` 0, left rail energized (Req 7.2).
 * Pass `blame` only while the Selected_Cycle is a Violating_Cycle; it paints the blamed rung
 * labels, outputs, and contacts in `PALETTE.fault` (Req 7.8, 7.9).
 */
export function drawLadder(
  ctx: CanvasRenderingContext2D,
  layout: LadderLayout,
  program: Program,
  snapshot: RungTraceSnapshot | undefined,
  blame: BlameReport | undefined,
  options: DrawLadderOptions = {},
): void {
  const mapping = options.mapping ?? [];
  const dpr = options.dpr ?? 1;

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = PALETTE.crtGlass;
  ctx.fillRect(0, 0, layout.width, layout.height);

  // Left rail is always energized (Req 7.2).
  const top = layout.rungs[0]?.y ?? 0;
  const lastRung = layout.rungs[layout.rungs.length - 1];
  const bottom = lastRung === undefined ? top : lastRung.y + lastRung.height;
  ctx.strokeStyle = PALETTE.phosphor;
  ctx.lineWidth = 3;
  setGlow(ctx, PALETTE.phosphor);
  ctx.beginPath();
  ctx.moveTo(layout.leftRailX, top);
  ctx.lineTo(layout.leftRailX, bottom);
  ctx.stroke();
  clearGlow(ctx);

  for (const rung of layout.rungs) {
    const entry = snapshot?.rungs[rung.index];
    const rungBlamed = isBlamedRung(rung.index, blame);

    // Right rail segment (Req 7.5).
    const rail = railColor(entry?.condition === true);
    ctx.strokeStyle = rail;
    ctx.lineWidth = 3;
    setGlow(ctx, rail);
    ctx.beginPath();
    ctx.moveTo(layout.rightRailX, rung.y);
    ctx.lineTo(layout.rightRailX, rung.y + rung.height);
    ctx.stroke();
    clearGlow(ctx);

    for (const wire of rung.wires) {
      drawWire(ctx, wire, entry);
    }

    // Rung index and id at the left (Req 6.7).
    ctx.fillStyle = rungBlamed
      ? PALETTE.fault
      : entry?.condition === true
        ? PALETTE.phosphor
        : PALETTE.dimPhosphor;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    const labelWidth = layout.leftRailX - 2 * RUNG_LABEL_PAD;
    drawFittedText(
      ctx,
      `R${rung.index}`,
      LADDER_FONTS.railIndex,
      true,
      labelWidth,
      RUNG_LABEL_PAD,
      rung.y + 22,
    );
    drawFittedText(
      ctx,
      rung.id,
      LADDER_FONTS.railId,
      false,
      labelWidth,
      RUNG_LABEL_PAD,
      rung.y + 40,
    );

    if (options.highlightedRungIndex === rung.index) {
      ctx.strokeStyle = PALETTE.warning;
      ctx.lineWidth = 2;
      setGlow(ctx, PALETTE.warning);
      ctx.strokeRect(2, rung.y - 2, layout.width - 4, rung.height + 4);
      clearGlow(ctx);
    }

    for (const box of rung.symbolBoxes) {
      if (box.kind === 'ghost') {
        drawGhostBox(ctx, box);
        continue;
      }
      const sub = subLabelFor(box, program, mapping);
      if (box.kind === 'contact') {
        const blamed =
          box.contactIndex !== undefined && isBlamedContact(rung.index, box.contactIndex, blame);
        drawContactBox(ctx, box, entry, blamed, sub);
      } else {
        drawOutputBox(ctx, box, program, entry, rungBlamed, sub);
      }
    }
  }
}

/**
 * Sizes the canvas backing store to `layout` times `dpr` (Req 6.12) and fixes its CSS size to the
 * layout size. Returns the 2D context, or `undefined` when the browser provides none, in which
 * case the caller shows `LADDER_FALLBACK_MESSAGE`.
 */
export function prepareLadderCanvas(
  canvas: HTMLCanvasElement,
  layout: LadderLayout,
  dpr: number,
): CanvasRenderingContext2D | undefined {
  const { widthPx, heightPx } = backingStoreSize(layout.width, layout.height, dpr);
  canvas.width = widthPx;
  canvas.height = heightPx;
  canvas.style.width = `${layout.width}px`;
  canvas.style.height = `${layout.height}px`;
  return canvas.getContext('2d') ?? undefined;
}

// ---------------------------------------------------------------------------
// Hover wiring (Req 8.4, 8.5)
// ---------------------------------------------------------------------------

/** What the hover handler needs at the moment the pointer moves; read fresh on every event. */
export interface LadderHoverContext {
  readonly layout: LadderLayout;
  readonly program: Program;
  readonly mapping: PlantMapping;
  /** PLC_State at the Selected_Cycle (the initial state at T=0). */
  readonly state: PlcState;
}

/** Horizontal and vertical offset of the tooltip from the pointer, in CSS pixels. */
const TOOLTIP_OFFSET = 12;

/**
 * Wires the Ladder_Tooltip to the Ladder_Canvas.
 *
 * On `pointermove` over a symbol box, shows `describeTooltip` text (mnemonic, plain-English
 * description, current tag value) in `tooltip` next to the pointer, positioned in the canvas's
 * coordinate space (Req 8.4). On `pointermove` over no box, on `pointerleave`, or when
 * `getContext` returns `undefined`, hides it (Req 8.5).
 *
 * Pointer coordinates are mapped into layout (CSS-pixel) space by the canvas's bounding rect, so
 * a canvas displayed at a size other than the layout size still hits the right box.
 * Returns a function that removes both listeners and hides the tooltip.
 */
export function wireLadderHover(
  canvas: HTMLCanvasElement,
  tooltip: HTMLElement,
  getContext: () => LadderHoverContext | undefined,
): () => void {
  const hide = (): void => {
    tooltip.hidden = true;
    tooltip.textContent = '';
  };

  const onMove = (event: Event): void => {
    const ctx = getContext();
    if (ctx === undefined) {
      hide();
      return;
    }
    const pointer = event as PointerEvent;
    const rect = canvas.getBoundingClientRect();
    const localX = pointer.clientX - rect.left;
    const localY = pointer.clientY - rect.top;
    const scaleX = rect.width > 0 ? ctx.layout.width / rect.width : 1;
    const scaleY = rect.height > 0 ? ctx.layout.height / rect.height : 1;
    const box = hitTestSymbolBox(ctx.layout, localX * scaleX, localY * scaleY);
    if (box === undefined || box.kind === 'ghost') {
      hide();
      return;
    }
    tooltip.textContent = describeTooltip(box.kind, box, ctx.program, ctx.mapping, ctx.state);
    tooltip.style.left = `${localX + TOOLTIP_OFFSET}px`;
    tooltip.style.top = `${localY + TOOLTIP_OFFSET}px`;
    tooltip.hidden = false;
  };

  canvas.addEventListener('pointermove', onMove);
  canvas.addEventListener('pointerleave', hide);
  return () => {
    canvas.removeEventListener('pointermove', onMove);
    canvas.removeEventListener('pointerleave', hide);
    hide();
  };
}

// ---------------------------------------------------------------------------
// Click wiring (live editor)
// ---------------------------------------------------------------------------

/** A click on a contact or on a bypassed contact's ghost, addressed by canonical ordinal. */
export interface LadderClick {
  readonly kind: 'contact' | 'ghost';
  readonly rungId: string;
  readonly contactOrdinal: number;
}

/**
 * Wires clicks on the Ladder_Canvas: a click on a contact or ghost box reports it to `onClick`.
 * `getLayout` is read fresh on every event; pointer coordinates map into layout space exactly as
 * in `wireLadderHover`. Returns a function that removes the listener.
 */
export function wireLadderClick(
  canvas: HTMLCanvasElement,
  getLayout: () => LadderLayout | undefined,
  onClick: (click: LadderClick) => void,
): () => void {
  const handler = (event: Event): void => {
    const layout = getLayout();
    if (layout === undefined) return;
    const pointer = event as MouseEvent;
    const rect = canvas.getBoundingClientRect();
    const scaleX = rect.width > 0 ? layout.width / rect.width : 1;
    const scaleY = rect.height > 0 ? layout.height / rect.height : 1;
    const box = hitTestAnyBox(
      layout,
      (pointer.clientX - rect.left) * scaleX,
      (pointer.clientY - rect.top) * scaleY,
    );
    if (box === undefined || box.ordinal === undefined) return;
    if (box.kind !== 'contact' && box.kind !== 'ghost') return;
    const rung = layout.rungs[box.rungIndex];
    if (rung === undefined) return;
    onClick({ kind: box.kind, rungId: rung.id, contactOrdinal: box.ordinal });
  };
  canvas.addEventListener('click', handler);
  return () => canvas.removeEventListener('click', handler);
}
