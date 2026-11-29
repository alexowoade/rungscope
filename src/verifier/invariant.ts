/**
 * Safety Invariants: AST, boolean evaluation, rendering, and validation against a Program.
 *
 * Pure TypeScript, no DOM. Every function is deterministic: traversal order is the
 * Invariant's own operand order, and messages are built only from Invariant/Program content.
 *
 * Requirements: 7.1, 7.2, 7.3, 7.4, 7.5
 */

import type { Bit, PlcState, Program, TagRef } from '../plc/types';
import type { ValidationError, ValidationResult } from '../plc/validate';

/**
 * Invariant AST (Req 7.1).
 * - `ref`: TRUE when the referenced input tag, bit tag, or Timer status bit is 1.
 * - `and` / `or`: n-ary; empty `and` is TRUE, empty `or` is FALSE.
 * - `mutex`: n-ary; TRUE when at most one operand is TRUE.
 * - `not`: unary negation.
 * - `implies`: binary, `NOT left OR right`.
 */
export type Invariant =
  | { readonly node: 'ref'; readonly ref: TagRef }
  | { readonly node: 'and' | 'or' | 'mutex'; readonly operands: readonly Invariant[] }
  | { readonly node: 'not'; readonly operand: Invariant }
  | { readonly node: 'implies'; readonly left: Invariant; readonly right: Invariant };

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

/** Display name of a TagRef: `Tag` or `Timer.STATUS`. */
export function formatTagRef(ref: TagRef): string {
  return ref.sort === 'tag' ? ref.name : `${ref.name}.${ref.status}`;
}

/**
 * Reads a TagRef from a PLC_State. Plain tags resolve against the input image first,
 * then the bit tags, matching the scan-cycle evaluator. Throws naming the tag if absent.
 */
function readRef(state: PlcState, ref: TagRef): Bit {
  if (ref.sort === 'timer') {
    if (!hasOwn(state.timers, ref.name)) {
      throw new Error(`Invariant references unknown timer "${ref.name}".`);
    }
    const timer = state.timers[ref.name];
    if (timer === undefined) {
      throw new Error(`Invariant references unknown timer "${ref.name}".`);
    }
    return timer[ref.status];
  }
  if (hasOwn(state.inputImage, ref.name)) {
    const v = state.inputImage[ref.name];
    if (v !== undefined) return v;
  }
  if (hasOwn(state.bits, ref.name)) {
    const v = state.bits[ref.name];
    if (v !== undefined) return v;
  }
  throw new Error(`Invariant references unknown tag "${ref.name}".`);
}

/** Evaluates an Invariant against a PLC_State with standard boolean semantics (Req 7.2, 7.5). */
export function evaluateInvariant(inv: Invariant, state: PlcState): boolean {
  switch (inv.node) {
    case 'ref':
      return readRef(state, inv.ref) === 1;
    case 'and':
      for (const op of inv.operands) {
        if (!evaluateInvariant(op, state)) return false;
      }
      return true;
    case 'or':
      for (const op of inv.operands) {
        if (evaluateInvariant(op, state)) return true;
      }
      return false;
    case 'mutex': {
      let trueCount = 0;
      for (const op of inv.operands) {
        if (evaluateInvariant(op, state)) {
          trueCount += 1;
          if (trueCount > 1) return false;
        }
      }
      return true;
    }
    case 'not':
      return !evaluateInvariant(inv.operand, state);
    case 'implies':
      return !evaluateInvariant(inv.left, state) || evaluateInvariant(inv.right, state);
  }
}

/**
 * Renders an Invariant as a human-readable string using tag names and the operator
 * names AND, OR, NOT, IMPLIES, MUTEX (Req 7.4). Operators use prefix call syntax,
 * e.g. `NOT(AND(Motor_Fwd, Motor_Rev))`, so the rendering is unambiguous for any arity.
 */
export function renderInvariant(inv: Invariant): string {
  switch (inv.node) {
    case 'ref':
      return formatTagRef(inv.ref);
    case 'and':
      return `AND(${inv.operands.map(renderInvariant).join(', ')})`;
    case 'or':
      return `OR(${inv.operands.map(renderInvariant).join(', ')})`;
    case 'mutex':
      return `MUTEX(${inv.operands.map(renderInvariant).join(', ')})`;
    case 'not':
      return `NOT(${renderInvariant(inv.operand)})`;
    case 'implies':
      return `IMPLIES(${renderInvariant(inv.left)}, ${renderInvariant(inv.right)})`;
  }
}

function collectTagRefs(inv: Invariant, out: TagRef[]): void {
  switch (inv.node) {
    case 'ref':
      out.push(inv.ref);
      return;
    case 'and':
    case 'or':
    case 'mutex':
      for (const op of inv.operands) collectTagRefs(op, out);
      return;
    case 'not':
      collectTagRefs(inv.operand, out);
      return;
    case 'implies':
      collectTagRefs(inv.left, out);
      collectTagRefs(inv.right, out);
      return;
  }
}

/**
 * Distinct TagRefs referenced by an Invariant, in first-occurrence order
 * (left to right, depth first). Used by the Blame_Analyzer.
 */
export function invariantTagRefs(inv: Invariant): readonly TagRef[] {
  const all: TagRef[] = [];
  collectTagRefs(inv, all);
  const seen = new Set<string>();
  const out: TagRef[] = [];
  for (const ref of all) {
    const key = `${ref.sort}:${formatTagRef(ref)}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(ref);
    }
  }
  return out;
}

/**
 * Checks that every TagRef in the Invariant names a declared tag of the Program (Req 7.3).
 * Plain refs must name an input or bit tag; timer refs must name a declared Timer.
 * Each unknown reference is reported once as `UNKNOWN_TAG`, in first-occurrence order.
 */
export function validateInvariant(program: Program, inv: Invariant): ValidationResult {
  const tagSet = new Set<string>([...program.inputs, ...program.bits]);
  const timerSet = new Set<string>(program.timers.map((t) => t.name));
  const errors: ValidationError[] = [];
  for (const ref of invariantTagRefs(inv)) {
    const known = ref.sort === 'tag' ? tagSet.has(ref.name) : timerSet.has(ref.name);
    if (!known) {
      errors.push({
        code: 'UNKNOWN_TAG',
        tag: ref.name,
        message: `Invariant references undeclared tag "${formatTagRef(ref)}".`,
      });
    }
  }
  return errors.length === 0 ? { valid: true } : { valid: false, errors };
}
