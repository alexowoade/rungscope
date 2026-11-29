/**
 * Per-Preset verdict regression and receipt field-name guard (task 44).
 *
 * Every Preset is driven through the real `SessionController` (real BFS, real replay, no mocks).
 * The faulty variant must yield a genuine VIOLATION and the fixed variant must not; the engine's
 * `VerificationReceipt` and the exported receipt JSON must keep their field names.
 *
 * Requirements: 4.1, 13.1, 17.4
 */

import { describe, expect, it } from 'vitest';
import { PRESET_REGISTRY } from '../../src/presets/index';
import type { Preset } from '../../src/presets/index';
import { DEFAULT_BOUNDS, evaluateInvariant, replayTrace, verifyProgramBFS } from '../../src/verifier/index';
import type { BfsSuccess } from '../../src/verifier/index';
import { buildExportedReceipt, formatReceiptJson } from '../../src/ui/receiptFormatter';
import { SessionController, resultKey } from '../../src/ui/session';
import type { SessionState, StoredVerificationResult } from '../../src/ui/session';

/** Facts established by investigation; re-verified here against the real engine. */
interface Expected {
  readonly exploredStates: number;
  readonly depthReached: number;
  readonly counterexampleLength: number;
  readonly blameRungIndex: number;
  readonly blameRungId: string;
}

const EXPECTED: Readonly<Record<string, Expected>> = {
  'dual-coil-conveyor-hazard': {
    exploredStates: 1,
    depthReached: 1,
    counterexampleLength: 1,
    blameRungIndex: 5,
    blameRungId: 'jog',
  },
  'thermal-interlock-race': {
    exploredStates: 11,
    depthReached: 5,
    counterexampleLength: 5,
    blameRungIndex: 5,
    blameRungId: 'heater_unlatch',
  },
  'estop-timer-trap': {
    exploredStates: 4,
    depthReached: 3,
    counterexampleLength: 3,
    blameRungIndex: 4,
    blameRungId: 'motor_run',
  },
};

function stored(state: SessionState, preset: Preset, variant: 'FAULTY' | 'FIXED'): StoredVerificationResult {
  const result = state.results.get(resultKey(preset.meta.id, variant));
  if (result === undefined) throw new Error(`no ${variant} result stored for ${preset.meta.id}`);
  return result;
}

function bfs(preset: Preset, variant: 'FAULTY' | 'FIXED'): BfsSuccess {
  const result = verifyProgramBFS(
    variant === 'FAULTY' ? preset.faulty : preset.fixed,
    preset.invariant,
    DEFAULT_BOUNDS,
  );
  if (!result.ok) throw new Error(`BFS rejected ${preset.meta.id} ${variant}`);
  return result;
}

describe('preset verdict regression (SessionController)', () => {
  it('registry contains exactly the three expected presets', () => {
    expect(PRESET_REGISTRY.map((p) => p.meta.id).sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  describe.each(PRESET_REGISTRY.map((preset) => [preset.meta.id, preset] as const))('%s', (id, preset) => {
    const expected = EXPECTED[id];

    it('faulty RUN_VERIFY yields a genuine, replayable VIOLATION', () => {
      const controller = new SessionController(PRESET_REGISTRY);
      controller.dispatch({ type: 'SELECT_PRESET', presetId: id });
      controller.dispatch({ type: 'RUN_VERIFY' });
      const state = controller.getState();
      expect(state.lastVerifyError).toBeUndefined();

      const { receipt, trace, blame } = stored(state, preset, 'FAULTY');
      expect(receipt.verdict).toBe('VIOLATION');
      expect(receipt.truncated).toBe(false);
      expect(receipt.boundHit).toBe('NONE');
      expect(receipt.exploredStates).toBeGreaterThanOrEqual(1);
      expect(receipt.depthReached).toBeGreaterThanOrEqual(1);
      expect(trace.length).toBeGreaterThanOrEqual(1);
      expect(trace.length).toBe(receipt.counterexampleLength);

      // Independent replay: identical states, and the invariant fails in the final state.
      const replayed = replayTrace(
        preset.faulty,
        trace.map((step) => step.input),
      );
      expect(replayed.map((s) => s.state)).toEqual(trace.map((s) => s.state));
      const last = replayed[replayed.length - 1];
      expect(last).toBeDefined();
      expect(evaluateInvariant(preset.invariant, last!.state)).toBe(false);

      // The timeline shown is the BFS trace.
      expect(state.activeTimeline.source).toBe('BFS');
      expect(state.activeTimeline.variant).toBe('FAULTY');
      expect(state.activeTimeline.steps).toBe(trace);

      // Facts from the investigation.
      expect(receipt.exploredStates).toBe(expected!.exploredStates);
      expect(receipt.depthReached).toBe(expected!.depthReached);
      expect(receipt.counterexampleLength).toBe(expected!.counterexampleLength);
      expect(
        blame?.entries.some(
          (e) => e.rungIndex === expected!.blameRungIndex && e.rungId === expected!.blameRungId,
        ),
      ).toBe(true);
    });

    it('TOGGLE_FIX stores a non-VIOLATION fixed result and fixHolds is true', () => {
      const controller = new SessionController(PRESET_REGISTRY);
      controller.dispatch({ type: 'SELECT_PRESET', presetId: id });
      controller.dispatch({ type: 'RUN_VERIFY' });
      controller.dispatch({ type: 'TOGGLE_FIX' });
      const state = controller.getState();

      expect(state.variant).toBe('FIXED');
      const fixed = stored(state, preset, 'FIXED');
      expect(['SAFE', 'BOUNDED_SAFE']).toContain(fixed.receipt.verdict);
      expect(fixed.receipt.verdict).not.toBe('VIOLATION');
      expect(fixed.receipt.counterexampleLength).toBe(0);
      expect(state.proofDelta?.fixHolds).toBe(true);
      expect(state.proofDelta?.faulty.verdict).toBe('VIOLATION');
      expect(state.proofDelta?.fixed.verdict).toBe(fixed.receipt.verdict);
      expect(state.activeTimeline.source).toBe('FIXED_REPLAY');
      // The faulty counterexample inputs, replayed against the fixed circuit, never violate.
      const faultyTrace = stored(state, preset, 'FAULTY').trace;
      expect(state.activeTimeline.steps.length).toBe(faultyTrace.length);
      expect(state.activeTimeline.steps.every((s) => evaluateInvariant(preset.invariant, s.state))).toBe(true);
    });

    it('TOGGLE_FIX without a prior Verify still verifies the faulty variant first', () => {
      const controller = new SessionController(PRESET_REGISTRY);
      controller.dispatch({ type: 'SELECT_PRESET', presetId: id });
      controller.dispatch({ type: 'TOGGLE_FIX' });
      const state = controller.getState();
      expect(stored(state, preset, 'FAULTY').receipt.verdict).toBe('VIOLATION');
      expect(state.proofDelta?.fixHolds).toBe(true);
    });

    it('toggling back restores the VIOLATION timeline', () => {
      const controller = new SessionController(PRESET_REGISTRY);
      controller.dispatch({ type: 'SELECT_PRESET', presetId: id });
      controller.dispatch({ type: 'RUN_VERIFY' });
      const before = controller.getState().activeTimeline;
      controller.dispatch({ type: 'TOGGLE_FIX' });
      controller.dispatch({ type: 'TOGGLE_FIX' });
      const after = controller.getState();

      expect(after.variant).toBe('FAULTY');
      expect(after.activeTimeline.source).toBe('BFS');
      expect(after.activeTimeline.variant).toBe('FAULTY');
      expect(after.activeTimeline.steps).toEqual(before.steps);
      const last = after.activeTimeline.steps[after.activeTimeline.steps.length - 1];
      expect(last).toBeDefined();
      expect(evaluateInvariant(preset.invariant, last!.state)).toBe(false);
    });
  });
});

// ---------------------------------------------------------------------------
// Receipt field-name guard
// ---------------------------------------------------------------------------

/** The exact `VerificationReceipt` keys emitted by `verifyProgramBFS` today. */
const ENGINE_RECEIPT_KEYS = [
  'boundHit',
  'circuitDigest',
  'counterexampleLength',
  'depthReached',
  'elapsedMs',
  'exploredStates',
  'invariant',
  'maxDepth',
  'maxStates',
  'truncated',
  'verdict',
];

/** Exported receipt keys in serialization order (no fuzz, no proofDelta). */
const EXPORTED_BASE_KEYS = [
  'schemaVersion',
  'presetId',
  'presetTitle',
  'variant',
  'circuitDigest',
  'verdict',
  'invariant',
  'exploredStates',
  'depthReached',
  'maxDepth',
  'maxStates',
  'boundHit',
  'truncated',
  'counterexampleLength',
  'elapsedMs',
  'counterexample',
  'blameSummary',
];

describe('receipt field-name guard', () => {
  const combos = PRESET_REGISTRY.flatMap((preset) =>
    (['FAULTY', 'FIXED'] as const).map((variant) => [`${preset.meta.id} ${variant}`, preset, variant] as const),
  );

  it.each(combos)('engine VerificationReceipt keeps its exact key set: %s', (_label, preset, variant) => {
    const { receipt } = bfs(preset, variant);
    expect(Object.keys(receipt).sort()).toEqual(ENGINE_RECEIPT_KEYS);
    // Named fields the instrument UI depends on.
    for (const key of ['exploredStates', 'depthReached', 'maxDepth', 'boundHit', 'truncated']) {
      expect(receipt).toHaveProperty(key);
    }
    expect(receipt.truncated).toBe(receipt.boundHit !== 'NONE');
  });

  it('a depth-bounded run reports boundHit and truncated under the same names', () => {
    const fixed = PRESET_REGISTRY[1];
    expect(fixed).toBeDefined();
    const result = verifyProgramBFS(fixed!.fixed, fixed!.invariant, { maxDepth: 1, maxStates: 10000 });
    if (!result.ok) throw new Error('BFS rejected bounded run');
    expect(Object.keys(result.receipt).sort()).toEqual(ENGINE_RECEIPT_KEYS);
    expect(result.receipt.verdict).toBe('BOUNDED_SAFE');
    expect(result.receipt.truncated).toBe(true);
    expect(result.receipt.boundHit).toBe('MAX_DEPTH');
    expect(result.receipt.maxDepth).toBe(1);
  });

  it.each(combos)('exported receipt JSON uses the engine field names unchanged: %s', (_label, preset, variant) => {
    const controller = new SessionController(PRESET_REGISTRY);
    controller.dispatch({ type: 'SELECT_PRESET', presetId: preset.meta.id });
    controller.dispatch({ type: 'RUN_VERIFY' });
    controller.dispatch({ type: 'TOGGLE_FIX' });
    const state = controller.getState();
    const result = stored(state, preset, variant);

    const exported = buildExportedReceipt(preset, variant, result);
    const parsed = JSON.parse(formatReceiptJson(exported)) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(EXPORTED_BASE_KEYS);

    // Each engine receipt field appears in the export under the same name with the same value.
    for (const key of ENGINE_RECEIPT_KEYS) {
      expect(parsed).toHaveProperty(key);
      expect(parsed[key]).toEqual((result.receipt as unknown as Record<string, unknown>)[key]);
    }
  });

  it('exported receipt with proofDelta keeps the summary field names', () => {
    const preset = PRESET_REGISTRY[0];
    expect(preset).toBeDefined();
    const controller = new SessionController(PRESET_REGISTRY);
    controller.dispatch({ type: 'RUN_VERIFY' });
    controller.dispatch({ type: 'TOGGLE_FIX' });
    const state = controller.getState();
    const exported = buildExportedReceipt(
      preset!,
      'FIXED',
      stored(state, preset!, 'FIXED'),
      undefined,
      state.proofDelta,
    );
    const parsed = JSON.parse(formatReceiptJson(exported)) as {
      proofDelta: { faulty: Record<string, unknown>; fixed: Record<string, unknown> };
    };
    expect(Object.keys(parsed)).toEqual([...EXPORTED_BASE_KEYS, 'proofDelta']);
    const summaryKeys = [
      'verdict',
      'circuitDigest',
      'exploredStates',
      'depthReached',
      'maxDepth',
      'maxStates',
      'boundHit',
      'counterexampleLength',
    ];
    expect(Object.keys(parsed.proofDelta.faulty)).toEqual(summaryKeys);
    expect(Object.keys(parsed.proofDelta.fixed)).toEqual(summaryKeys);
  });
});
