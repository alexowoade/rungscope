/**
 * Live-editor Reset: after `CYCLE_CONTACT` or `MOVE_RUNG`, `RESET_EDITS` must restore the exact
 * pristine Preset program and yield the original receipt hash (`circuitDigest`) byte-for-byte,
 * for all Presets and both Variants.
 */

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { circuitDigest } from '../../src/plc/index';
import type { Program, SeriesPath } from '../../src/plc/index';
import { PRESET_REGISTRY } from '../../src/presets/index';
import type { Preset } from '../../src/presets/index';
import {
  activeProgram,
  activeResultKey,
  applySessionCommand,
  createInitialSessionState,
  digestBadgeText,
} from '../../src/ui/session';
import type { SessionCommand, SessionState, Variant } from '../../src/ui/session';

function countContacts(path: SeriesPath): number {
  let n = 0;
  for (const element of path.elements) {
    n += element.type === 'contact' ? 1 : element.branch.paths.reduce((s, p) => s + countContacts(p), 0);
  }
  return n;
}

function firstRungWithContact(program: Program): string {
  const rung = program.rungs.find((r) => countContacts(r.network.path) > 0);
  if (rung === undefined) throw new Error('preset has no rung with a contact');
  return rung.id;
}

function apply(state: SessionState, command: SessionCommand): SessionState {
  return applySessionCommand(state, PRESET_REGISTRY, command);
}

/** A fresh session on `preset`/`variant` with its initial BFS receipt stored. */
function startVerified(preset: Preset, variant: Variant): SessionState {
  let state = apply(createInitialSessionState(PRESET_REGISTRY), {
    type: 'SELECT_PRESET',
    presetId: preset.meta.id,
  });
  if (variant === 'FIXED') state = apply(state, { type: 'TOGGLE_FIX' });
  return apply(state, { type: 'RUN_VERIFY' });
}

function receiptOf(state: SessionState, preset: Preset) {
  const stored = state.results.get(activeResultKey(state, preset));
  if (stored === undefined) throw new Error('no stored receipt');
  return stored.receipt;
}

/** Receipt fields that must repeat exactly; `elapsedMs` is wall-clock and excluded. */
function stableReceipt(state: SessionState, preset: Preset) {
  const { elapsedMs: _elapsed, ...rest } = receiptOf(state, preset);
  void _elapsed;
  return rest;
}

const CASES = PRESET_REGISTRY.flatMap((preset) =>
  (['FAULTY', 'FIXED'] as const).map((variant) => ({ preset, variant, name: `${preset.meta.id} ${variant}` })),
);

describe('RESET_EDITS restores the pristine preset receipt hash', () => {
  it('covers all three presets', () => {
    expect(PRESET_REGISTRY).toHaveLength(3);
  });

  describe.each(CASES)('$name', ({ preset, variant }) => {
    const pristine = variant === 'FIXED' ? preset.fixed : preset.faulty;
    const pristineDigest = circuitDigest(pristine);

    function expectRestored(
      initial: SessionState,
      edited: SessionState,
      reset: SessionState,
      sameReceiptObject = true,
    ): void {
      // The edit really changed the circuit.
      expect(edited.activeCircuit).toBeDefined();
      expect(receiptOf(edited, preset).circuitDigest).not.toBe(pristineDigest);
      // Reset restores the exact pristine program object and receipt.
      expect(reset.activeCircuit).toBeUndefined();
      expect(activeProgram(reset, preset)).toBe(pristine);
      expect(circuitDigest(pristine)).toBe(pristineDigest);
      expect(receiptOf(reset, preset).circuitDigest).toBe(receiptOf(initial, preset).circuitDigest);
      expect(receiptOf(reset, preset).circuitDigest).toBe(pristineDigest);
      expect(stableReceipt(reset, preset)).toEqual(stableReceipt(initial, preset));
      expect(reset.activeTimeline).toEqual(initial.activeTimeline);
      // The stored pristine receipt is reused, so even elapsedMs is byte-identical.
      if (sameReceiptObject) expect(receiptOf(reset, preset)).toBe(receiptOf(initial, preset));
      expect(reset.variant).toBe(variant);
      expect(reset.proofDelta).toEqual(initial.proofDelta);
      expect(digestBadgeText(activeProgram(reset, preset), reset.variant).tooltip).toBe(pristineDigest);
    }

    it('CYCLE_CONTACT (XIC -> XIO) then RESET_EDITS', () => {
      const initial = startVerified(preset, variant);
      const rungId = firstRungWithContact(pristine);
      const edited = apply(initial, { type: 'CYCLE_CONTACT', rungId, contactOrdinal: 0 });
      expectRestored(initial, edited, apply(edited, { type: 'RESET_EDITS' }));
    });

    it('CYCLE_CONTACT through BYPASS then RESET_EDITS', () => {
      const initial = startVerified(preset, variant);
      const rungId = firstRungWithContact(pristine);
      let edited = initial;
      for (let i = 0; i < 2; i += 1) {
        edited = apply(edited, { type: 'CYCLE_CONTACT', rungId, contactOrdinal: 0 });
      }
      expectRestored(initial, edited, apply(edited, { type: 'RESET_EDITS' }));
    });

    it('MOVE_RUNG then RESET_EDITS', () => {
      const initial = startVerified(preset, variant);
      const first = pristine.rungs[0];
      expect(pristine.rungs.length).toBeGreaterThan(1);
      if (first === undefined) return;
      const edited = apply(initial, { type: 'MOVE_RUNG', rungId: first.id, direction: 'DOWN' });
      expectRestored(initial, edited, apply(edited, { type: 'RESET_EDITS' }));
    });

    it('CYCLE_CONTACT, MOVE_RUNG, then RESET_EDITS without a prior RUN_VERIFY', () => {
      const selected = apply(createInitialSessionState(PRESET_REGISTRY), {
        type: 'SELECT_PRESET',
        presetId: preset.meta.id,
      });
      const start = variant === 'FIXED' ? apply(selected, { type: 'TOGGLE_FIX' }) : selected;
      const rungId = firstRungWithContact(pristine);
      const first = pristine.rungs[0];
      if (first === undefined) return;
      let edited = apply(start, { type: 'CYCLE_CONTACT', rungId, contactOrdinal: 0 });
      edited = apply(edited, { type: 'MOVE_RUNG', rungId: first.id, direction: 'DOWN' });
      const reset = apply(edited, { type: 'RESET_EDITS' });
      const baseline = apply(start, { type: 'RUN_VERIFY' });
      expectRestored(baseline, edited, reset, false);
    });
  });
});

describe('RESET_EDITS after arbitrary edit sequences (seeded property)', () => {
  const editArb = fc.oneof(
    fc.record({
      kind: fc.constant('cycle' as const),
      rung: fc.nat(8),
      ordinal: fc.nat(4),
    }),
    fc.record({
      kind: fc.constant('move' as const),
      rung: fc.nat(8),
      direction: fc.constantFrom('UP' as const, 'DOWN' as const),
    }),
  );

  it('always restores the pristine program and the original receipt digest', () => {
    fc.assert(
      fc.property(
        fc.nat(PRESET_REGISTRY.length - 1),
        fc.constantFrom<Variant>('FAULTY', 'FIXED'),
        fc.array(editArb, { minLength: 1, maxLength: 6 }),
        (presetIndex, variant, edits) => {
          const preset = PRESET_REGISTRY[presetIndex];
          if (preset === undefined) return;
          const pristine = variant === 'FIXED' ? preset.fixed : preset.faulty;
          const initial = startVerified(preset, variant);
          let state = initial;
          for (const edit of edits) {
            const current = activeProgramShadow(state, pristine);
            const rung = current.rungs[edit.rung % current.rungs.length];
            if (rung === undefined) continue;
            state = apply(
              state,
              edit.kind === 'cycle'
                ? { type: 'CYCLE_CONTACT', rungId: rung.id, contactOrdinal: edit.ordinal }
                : { type: 'MOVE_RUNG', rungId: rung.id, direction: edit.direction },
            );
          }
          const reset = apply(state, { type: 'RESET_EDITS' });
          expect(reset.activeCircuit).toBeUndefined();
          expect(activeProgram(reset, preset)).toBe(pristine);
          expect(receiptOf(reset, preset).circuitDigest).toBe(receiptOf(initial, preset).circuitDigest);
          expect(stableReceipt(reset, preset)).toEqual(stableReceipt(initial, preset));
        },
      ),
      { seed: 20260507, numRuns: 60 },
    );
  });
});

function activeProgramShadow(state: SessionState, fallback: Program): Program {
  return state.activeCircuit?.shadow ?? fallback;
}
