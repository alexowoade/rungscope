/**
 * Plain_English_Describer: pure, deterministic sentences that explain ladder instructions
 * in everyday words. No DOM, no clock, no randomness; identical inputs give identical text.
 *
 * Requirements: 8.1, 8.2, 8.3, 8.4, 8.6
 */

import type {
  Bit,
  Contact,
  ContactElement,
  OutputInstruction,
  PlcState,
  Program,
  SeriesPath,
  TagRef,
  TimerDecl,
  TimerStatusBit,
} from '../plc';
import type { PlantMapping } from './plantMapping';
import { plantLabelFor } from './plantMapping';

/**
 * The fields of a Ladder_Layout `SymbolBox` that the tooltip needs. Declared structurally so a
 * `SymbolBox` is assignable here without this module depending on `ladderLayout.ts`.
 */
export interface TooltipSymbolBox {
  readonly rungIndex: number;
  readonly contactIndex?: number;
  readonly outputIndex?: number;
  readonly mnemonic: string;
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

/** Req 8.2: the Plant_Mapping label when present, else the tag name with underscores as spaces. */
export function tagLabel(tagName: string, mapping: PlantMapping): string {
  const label = plantLabelFor(tagName, mapping);
  if (label !== undefined) {
    return label;
  }
  return tagName.split('_').join(' ');
}

/** Req 8.3: EN is "enabled", TT is "timing", DN is "done". */
export function timerStatusLabel(status: TimerStatusBit): 'enabled' | 'timing' | 'done' {
  switch (status) {
    case 'EN':
      return 'enabled';
    case 'TT':
      return 'timing';
    case 'DN':
      return 'done';
  }
}

/** Names the thing a TagRef points at, e.g. "Safety Gate" or "the done bit of timer Delay". */
function refSubject(ref: TagRef, mapping: PlantMapping): string {
  if (ref.sort === 'timer') {
    return `the ${timerStatusLabel(ref.status)} bit of timer ${tagLabel(ref.name, mapping)}`;
  }
  return tagLabel(ref.name, mapping);
}

/** Req 8.1 for XIC and XIO. */
export function describeContact(contact: Contact, mapping: PlantMapping): string {
  const subject = refSubject(contact.ref, mapping);
  if (contact.kind === 'XIC') {
    return `Power passes while ${subject} is ON.`;
  }
  return `Power passes while ${subject} is OFF.`;
}

/** Req 8.1 for OTE, OTL, OTU, and TON. `timer` is the declaration of a TON's timer, if known. */
export function describeOutput(
  output: OutputInstruction,
  timer: TimerDecl | undefined,
  mapping: PlantMapping,
): string {
  switch (output.op) {
    case 'OTE': {
      const t = tagLabel(output.target, mapping);
      return `${t} is turned ON while the rung has power and OFF otherwise.`;
    }
    case 'OTL': {
      const t = tagLabel(output.target, mapping);
      return `${t} is latched ON when the rung has power and stays ON until it is unlatched.`;
    }
    case 'OTU': {
      const t = tagLabel(output.target, mapping);
      return `${t} is unlatched OFF when the rung has power and is otherwise unchanged.`;
    }
    case 'TON': {
      const t = tagLabel(output.timer, mapping);
      const after = timer === undefined ? 'its preset number of scans' : `${timer.preset} scans`;
      return (
        `Timer ${t} counts one scan per cycle while the rung has power, ` +
        `reports done after ${after}, and resets to zero when power is lost.`
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Tooltip assembly (Req 8.4)
// ---------------------------------------------------------------------------

/** Flattens a contact network in the engine's trace order (left to right, depth first). */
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

function bitText(value: Bit): string {
  return value === 1 ? 'ON (1)' : 'OFF (0)';
}

function readTag(state: PlcState, name: string): Bit | undefined {
  if (hasOwn(state.inputImage, name)) {
    return state.inputImage[name];
  }
  if (hasOwn(state.bits, name)) {
    return state.bits[name];
  }
  return undefined;
}

function readRefValue(state: PlcState, ref: TagRef): string {
  if (ref.sort === 'timer') {
    if (!hasOwn(state.timers, ref.name)) {
      return 'unknown';
    }
    const t = state.timers[ref.name];
    return t === undefined ? 'unknown' : bitText(t[ref.status]);
  }
  const v = readTag(state, ref.name);
  return v === undefined ? 'unknown' : bitText(v);
}

function readTimerValue(state: PlcState, name: string): string {
  if (!hasOwn(state.timers, name)) {
    return 'unknown';
  }
  const t = state.timers[name];
  if (t === undefined) {
    return 'unknown';
  }
  return `ACC=${t.acc}/PRE=${t.preset} (EN=${t.EN} TT=${t.TT} DN=${t.DN})`;
}

/**
 * Req 8.4: text containing the symbol's mnemonic, its plain-English description, and the
 * current value of the tag it references in `state`. Total: a box that does not resolve to an
 * instruction of `program` yields the mnemonic with a "no instruction" note.
 */
export function describeTooltip(
  kind: 'contact' | 'output',
  box: TooltipSymbolBox,
  program: Program,
  mapping: PlantMapping,
  state: PlcState,
): string {
  const rung = program.rungs[box.rungIndex];
  if (rung !== undefined) {
    if (kind === 'contact' && box.contactIndex !== undefined) {
      const contacts: Contact[] = [];
      collectContacts(rung.network.path, contacts);
      const contact = contacts[box.contactIndex];
      if (contact !== undefined) {
        return (
          `${box.mnemonic}: ${describeContact(contact, mapping)} ` +
          `Current value: ${readRefValue(state, contact.ref)}.`
        );
      }
    } else if (kind === 'output' && box.outputIndex !== undefined) {
      const output = rung.outputs[box.outputIndex];
      if (output !== undefined) {
        if (output.op === 'TON') {
          const decl = program.timers.find((t) => t.name === output.timer);
          return (
            `${box.mnemonic}: ${describeOutput(output, decl, mapping)} ` +
            `Current value: ${readTimerValue(state, output.timer)}.`
          );
        }
        const value = readTag(state, output.target);
        return (
          `${box.mnemonic}: ${describeOutput(output, undefined, mapping)} ` +
          `Current value: ${value === undefined ? 'unknown' : bitText(value)}.`
        );
      }
    }
  }
  return `${box.mnemonic}: no matching instruction.`;
}
