/**
 * End-to-end per-Preset regression tests (task 38.1, Requirement 19.8).
 *
 * Each of the three real Presets is driven through the real pipeline: `SessionController` over
 * `applySessionCommand`, the real `verifyProgramBFS`, `replayTrace`, `analyzeBlame`, and
 * `fuzzProgram` (answered synchronously by an in-process `FuzzPort`, with no Worker). Nothing is
 * mocked. Plant mapping and receipt formatting are read from the resulting session state.
 */

import { describe, expect, it } from 'vitest';
import { PRESET_REGISTRY } from '../../src/presets/index';
import type { Preset } from '../../src/presets/index';
import { evaluateInvariant, fuzzProgram, replayTrace } from '../../src/verifier/index';
import type { Clock, CounterexampleTrace } from '../../src/verifier/index';
import {
  hazardBannerContent,
  isViolatingCycle,
  plantIndicatorStates,
  plantMappingFor,
  dangerTagsFor,
  HAZARD_DANGER_TEXT,
} from '../../src/ui/plantMapping';
import { proofDeltaHeading } from '../../src/ui/proofDelta';
import {
  buildExportedReceipt,
  formatReceiptJson,
  parseReceiptJson,
} from '../../src/ui/receiptFormatter';
import type { ExportedReceipt } from '../../src/ui/receiptFormatter';
import {
  FUZZ_SEED,
  SessionController,
  isExportDisabled,
  resultKey,
  selectBlameReadout,
} from '../../src/ui/session';
import type {
  FuzzPort,
  FuzzPortHandlers,
  FuzzRequestEnvelope,
  SessionState,
  StoredVerificationResult,
} from '../../src/ui/session';
import { applyTimelineCommand, createTimelineState } from '../../src/ui/timeline';
import { firstViolatingCycle } from './domFixtures';

const BFS_BUDGET_MS = 500;

class FixedClock implements Clock {
  now(): number {
    return 1000;
  }
}

/** Answers each request synchronously with the real `fuzzProgram`. */
class SynchronousFuzzPort implements FuzzPort {
  post(request: FuzzRequestEnvelope, handlers: FuzzPortHandlers): void {
    handlers.onResult(
      request.requestId,
      fuzzProgram(request.program, request.invariant, request.config),
    );
  }
  cancel(): void {}
}

/**
 * Independently replays `trace`'s inputs through the scan-cycle evaluator and proves the reported
 * trace is genuine: identical states, and the invariant fails at the last cycle.
 */
function expectGenuineViolation(preset: Preset, trace: CounterexampleTrace): void {
  const replayed = replayTrace(
    preset.faulty,
    trace.map((step) => step.input),
  );
  expect(replayed.map((step) => step.state)).toEqual(trace.map((step) => step.state));
  expect(replayed.some((step) => !evaluateInvariant(preset.invariant, step.state))).toBe(true);
}

interface Scenario {
  readonly afterVerify: SessionState;
  readonly afterFix: SessionState;
  readonly afterFuzz: SessionState;
  readonly exported: ExportedReceipt;
  readonly exportedText: string;
}

function storedResult(
  state: SessionState,
  preset: Preset,
  variant: 'FAULTY' | 'FIXED',
): StoredVerificationResult {
  const stored = state.results.get(resultKey(preset.meta.id, variant));
  if (stored === undefined) throw new Error(`no ${variant} result for ${preset.meta.id}`);
  return stored;
}

/** select preset -> Verify (faulty) -> apply fix -> back to faulty -> Fuzz -> export receipt. */
function runScenario(preset: Preset): Scenario {
  const controller = new SessionController(PRESET_REGISTRY, {
    clock: new FixedClock(),
    fuzzPort: new SynchronousFuzzPort(),
  });
  controller.dispatch({ type: 'SELECT_PRESET', presetId: preset.meta.id });
  controller.dispatch({ type: 'RUN_VERIFY' });
  const afterVerify = controller.getState();
  controller.dispatch({ type: 'TOGGLE_FIX' });
  const afterFix = controller.getState();
  controller.dispatch({ type: 'TOGGLE_FIX' });
  controller.requestFuzz();
  const afterFuzz = controller.getState();

  const faulty = storedResult(afterFuzz, preset, 'FAULTY');
  const exported = buildExportedReceipt(
    preset,
    'FAULTY',
    faulty,
    afterFuzz.fuzzTelemetry,
    afterFix.proofDelta,
  );
  return { afterVerify, afterFix, afterFuzz, exported, exportedText: formatReceiptJson(exported) };
}

describe.each(PRESET_REGISTRY.map((preset) => [preset.meta.id, preset] as const))(
  'preset regression: %s',
  (_id, preset) => {
    const scenario = runScenario(preset);

    it('Verify finds the violation within the 500 ms budget', () => {
      const { receipt } = storedResult(scenario.afterVerify, preset, 'FAULTY');
      expect(receipt.verdict).toBe('VIOLATION');
      expect(receipt.truncated).toBe(false);
      expect(receipt.counterexampleLength).toBeGreaterThan(0);
      expect(receipt.elapsedMs).toBeLessThan(BFS_BUDGET_MS);
      expect(scenario.afterVerify.lastVerifyError).toBeUndefined();
      expect(scenario.afterVerify.activeTimeline.source).toBe('BFS');
      expectGenuineViolation(preset, scenario.afterVerify.activeTimeline.steps);
    });

    it('shows a non-empty blame readout for the counterexample', () => {
      const readout = selectBlameReadout(scenario.afterVerify, PRESET_REGISTRY);
      expect(readout.kind).toBe('BLAME');
      if (readout.kind !== 'BLAME') return;
      expect(readout.summary.length).toBeGreaterThan(0);
      expect(readout.lines.length).toBeGreaterThan(0);
      expect(readout.lines.every((line) => line.length > 0)).toBe(true);
    });

    it('raises DANGER exactly at the violating cycle through the plant mapping', () => {
      const state = scenario.afterVerify;
      const steps = state.activeTimeline.steps;
      const violating = firstViolatingCycle(state);
      expect(violating).toBe(steps.length); // BFS counterexamples end at the first violation

      const mapping = plantMappingFor(preset.meta.id);
      steps.forEach((step, index) => {
        const isViolation = index + 1 === violating;
        expect(isViolatingCycle(preset.invariant, step.state)).toBe(isViolation);
        const banner = hazardBannerContent(preset.invariant, step.state, preset.meta.consequence);
        expect(banner.violating).toBe(isViolation);
        expect(banner.heading === HAZARD_DANGER_TEXT).toBe(isViolation);
        const danger = dangerTagsFor(preset.invariant, step.state);
        const indicators = plantIndicatorStates(mapping, step.state, danger);
        expect(indicators.some((i) => i.danger)).toBe(isViolation);
      });
      const last = steps[steps.length - 1];
      expect(last?.state).toBeDefined();
      expect(hazardBannerContent(preset.invariant, last!.state, preset.meta.consequence).detail).toBe(
        preset.meta.consequence,
      );
    });

    it('sizes the timeline to the counterexample and lets the scrubber reach every cycle', () => {
      const { receipt, trace } = storedResult(scenario.afterVerify, preset, 'FAULTY');
      const timeline = scenario.afterVerify.activeTimeline;
      expect(timeline.steps.length).toBe(receipt.counterexampleLength);
      expect(timeline.steps).toBe(trace);

      let t = createTimelineState(timeline.steps.length);
      expect(t.selectedCycle).toBe(0);
      for (let i = 0; i < timeline.steps.length; i += 1) {
        t = applyTimelineCommand(t, { type: 'STEP_FORWARD' });
      }
      expect(t.selectedCycle).toBe(timeline.steps.length);
      t = applyTimelineCommand(t, { type: 'STEP_FORWARD' });
      expect(t.selectedCycle).toBe(timeline.steps.length);
    });

    it('apply fix: FIX HOLDS with a replay that holds in every cycle', () => {
      const state = scenario.afterFix;
      const faulty = storedResult(state, preset, 'FAULTY');
      const fixed = storedResult(state, preset, 'FIXED');
      expect(faulty.receipt.verdict).toBe('VIOLATION');
      expect(fixed.receipt.verdict).not.toBe('VIOLATION');

      expect(state.variant).toBe('FIXED');
      expect(state.activeTimeline.source).toBe('FIXED_REPLAY');
      expect(state.activeTimeline.variant).toBe('FIXED');
      expect(state.activeTimeline.steps.length).toBe(faulty.trace.length);
      // The fixed circuit sees exactly the stimulus that broke the faulty one.
      expect(state.activeTimeline.steps.map((s) => s.input)).toEqual(
        faulty.trace.map((s) => s.input),
      );
      expect(state.activeTimeline.steps.every((s) => !isViolatingCycle(preset.invariant, s.state))).toBe(
        true,
      );

      const delta = state.proofDelta;
      expect(delta).toBeDefined();
      if (delta === undefined) return;
      expect(delta.fixHolds).toBe(true);
      expect(delta.replay).toEqual({ kind: 'HOLDS', cycles: faulty.trace.length });
      expect(delta.faulty.verdict).toBe('VIOLATION');
      expect(delta.fixed.verdict).toBe(fixed.receipt.verdict);
      expect(delta.faulty.circuitDigest).not.toBe(delta.fixed.circuitDigest);
      expect(proofDeltaHeading(delta).text).toBe('FIX HOLDS');

      const readout = selectBlameReadout(state, PRESET_REGISTRY);
      expect(readout.kind).toBe('INFO');
    });

    it('fuzz with seed 42 finds a violation', () => {
      const state = scenario.afterFuzz;
      expect(state.variant).toBe('FAULTY');
      const t = state.fuzzTelemetry;
      expect(t.status).toBe('VIOLATION_FOUND');
      expect(t.seed).toBe(FUZZ_SEED);
      expect(FUZZ_SEED).toBe(42);
      expect(t.shrunkLength).toBeGreaterThan(0);
      expect(t.shrunkLength).toBeLessThanOrEqual(t.initialLength ?? Infinity);

      expect(state.activeTimeline.source).toBe('FUZZ');
      expect(state.activeTimeline.steps.length).toBe(t.shrunkLength);
      expect(
        state.activeTimeline.steps.some((s) => isViolatingCycle(preset.invariant, s.state)),
      ).toBe(true);
      expectGenuineViolation(preset, state.activeTimeline.steps);
      const readout = selectBlameReadout(state, PRESET_REGISTRY);
      expect(readout.kind).toBe('BLAME');
    });

    it('exports a receipt that round-trips through JSON and is deterministic across two runs', () => {
      expect(isExportDisabled(scenario.afterFuzz, PRESET_REGISTRY)).toBe(false);
      const { exported, exportedText } = scenario;
      expect(exported.presetId).toBe(preset.meta.id);
      expect(exported.verdict).toBe('VIOLATION');
      expect(exported.circuitDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(exported.fuzz).toMatchObject({ seed: FUZZ_SEED });
      expect(exported.proofDelta?.fixHolds).toBe(true);
      expect(exported.counterexample.length).toBe(exported.counterexampleLength);

      const parsed = parseReceiptJson(exportedText);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.receipt).toEqual(exported);
      expect(formatReceiptJson(parsed.receipt)).toBe(exportedText);

      // A second, independent run differs only in the wall-clock elapsedMs of the BFS receipt.
      const again = runScenario(preset).exported;
      const normalize = (r: ExportedReceipt): ExportedReceipt => ({ ...r, elapsedMs: 0 });
      expect(formatReceiptJson(normalize(again))).toBe(formatReceiptJson(normalize(exported)));
      expect(again.circuitDigest).toBe(exported.circuitDigest);
    });
  },
);
