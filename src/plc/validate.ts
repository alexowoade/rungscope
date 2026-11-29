/**
 * Program_Validator: structural checks run before any scan-cycle execution.
 *
 * Pure TypeScript, no DOM. Error messages are built only from Program content and
 * errors are emitted in a fixed traversal order, so results are deterministic.
 *
 * Requirements: 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 1.10, 1.11
 */

import type { ContactElement, Program, SeriesPath, TagRef } from './types';

/** Maximum number of declared input tags (keeps BFS fan-out at 2^8 per state). */
export const MAX_INPUTS = 8;

export type ValidationErrorCode =
  | 'UNKNOWN_TAG'
  | 'WRITE_TO_READONLY'
  | 'DUPLICATE_RUNG_ID'
  | 'DUPLICATE_TAG'
  | 'INVALID_TIMER_PRESET'
  | 'EMPTY_OUTPUT'
  | 'TOO_MANY_INPUTS';

export interface ValidationError {
  readonly code: ValidationErrorCode;
  readonly message: string;
  readonly rungId?: string;
  readonly tag?: string;
}

export type ValidationResult =
  | { readonly valid: true }
  | { readonly valid: false; readonly errors: readonly ValidationError[] };

/** Collects every TagRef in a series path, left to right, depth first. */
function collectRefs(path: SeriesPath, out: TagRef[]): void {
  for (const element of path.elements) {
    collectElementRefs(element, out);
  }
}

function collectElementRefs(element: ContactElement, out: TagRef[]): void {
  if (element.type === 'contact') {
    out.push(element.contact.ref);
    return;
  }
  for (const path of element.branch.paths) {
    collectRefs(path, out);
  }
}

function formatRef(ref: TagRef): string {
  return ref.sort === 'tag' ? ref.name : `${ref.name}.${ref.status}`;
}

/**
 * Validates a Program. Returns `{ valid: true }` or `{ valid: false, errors }` with a
 * non-empty error list. Multiple Rungs writing the same bit tag (dual coils) are accepted.
 */
export function validateProgram(program: Program): ValidationResult {
  const errors: ValidationError[] = [];

  // TOO_MANY_INPUTS (Req 1.10)
  const inputCount = program.inputs.length;
  if (inputCount > MAX_INPUTS) {
    errors.push({
      code: 'TOO_MANY_INPUTS',
      message: `Program declares ${inputCount} input tags; the limit is ${MAX_INPUTS}.`,
    });
  }

  // DUPLICATE_TAG across inputs, bits, and timers (Req 1.7). Each name reported once,
  // in order of its second declaration.
  const declared = new Set<string>();
  const reportedDuplicates = new Set<string>();
  const allNames: string[] = [
    ...program.inputs,
    ...program.bits,
    ...program.timers.map((t) => t.name),
  ];
  for (const name of allNames) {
    if (declared.has(name)) {
      if (!reportedDuplicates.has(name)) {
        reportedDuplicates.add(name);
        errors.push({
          code: 'DUPLICATE_TAG',
          tag: name,
          message: `Tag "${name}" is declared more than once.`,
        });
      }
    } else {
      declared.add(name);
    }
  }

  // INVALID_TIMER_PRESET (Req 1.8)
  for (const timer of program.timers) {
    if (!Number.isInteger(timer.preset) || timer.preset <= 0) {
      errors.push({
        code: 'INVALID_TIMER_PRESET',
        tag: timer.name,
        message: `Timer "${timer.name}" has preset ${String(timer.preset)}; the preset must be a positive integer.`,
      });
    }
  }

  const inputSet = new Set<string>(program.inputs);
  const bitSet = new Set<string>(program.bits);
  const timerSet = new Set<string>(program.timers.map((t) => t.name));

  // Per-rung checks, in rung order.
  const seenRungIds = new Set<string>();
  const reportedRungIds = new Set<string>();
  for (const rung of program.rungs) {
    // DUPLICATE_RUNG_ID (Req 1.6)
    if (seenRungIds.has(rung.id)) {
      if (!reportedRungIds.has(rung.id)) {
        reportedRungIds.add(rung.id);
        errors.push({
          code: 'DUPLICATE_RUNG_ID',
          rungId: rung.id,
          message: `Rung id "${rung.id}" is used by more than one rung.`,
        });
      }
    } else {
      seenRungIds.add(rung.id);
    }

    // UNKNOWN_TAG in contacts (Req 1.2, 1.4)
    const refs: TagRef[] = [];
    collectRefs(rung.network.path, refs);
    for (const ref of refs) {
      const known =
        ref.sort === 'tag'
          ? inputSet.has(ref.name) || bitSet.has(ref.name)
          : timerSet.has(ref.name);
      if (!known) {
        errors.push({
          code: 'UNKNOWN_TAG',
          rungId: rung.id,
          tag: ref.name,
          message: `Rung "${rung.id}" contact references undeclared tag "${formatRef(ref)}".`,
        });
      }
    }

    // EMPTY_OUTPUT (Req 1.9)
    if (rung.outputs.length === 0) {
      errors.push({
        code: 'EMPTY_OUTPUT',
        rungId: rung.id,
        message: `Rung "${rung.id}" has no output instructions.`,
      });
    }

    // Output targets (Req 1.4, 1.5). Dual-coil writes are allowed (Req 1.11).
    for (const output of rung.outputs) {
      if (output.op === 'TON') {
        if (!timerSet.has(output.timer)) {
          errors.push({
            code: 'UNKNOWN_TAG',
            rungId: rung.id,
            tag: output.timer,
            message: `Rung "${rung.id}" TON references undeclared timer "${output.timer}".`,
          });
        }
        continue;
      }
      const target = output.target;
      if (inputSet.has(target) || timerSet.has(target)) {
        const kind = inputSet.has(target) ? 'input tag' : 'timer';
        errors.push({
          code: 'WRITE_TO_READONLY',
          rungId: rung.id,
          tag: target,
          message: `Rung "${rung.id}" ${output.op} writes read-only ${kind} "${target}".`,
        });
      } else if (!bitSet.has(target)) {
        errors.push({
          code: 'UNKNOWN_TAG',
          rungId: rung.id,
          tag: target,
          message: `Rung "${rung.id}" ${output.op} references undeclared tag "${target}".`,
        });
      }
    }
  }

  return errors.length === 0 ? { valid: true } : { valid: false, errors };
}
