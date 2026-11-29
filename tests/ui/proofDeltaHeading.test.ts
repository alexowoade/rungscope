/**
 * Property 18: the Proof Delta banner heading follows the verdict and replay combination.
 *
 * `proofDeltaHeading` is pure, so the property is checked over generated `ProofDelta` values.
 * The banner's BOUNDED_SAFE bound display (Requirement 13.5) is carried by `VariantSummary`
 * (`maxDepth`, `maxStates`, `boundHit`); `computeProofDelta` is checked to copy those fields from
 * the fixed receipt. Real presets cover the end-to-end combinations.
 *
 * **Validates: Requirements 13.3, 13.4, 13.5, 13.6**
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { PRESET_REGISTRY } from '../../src/presets/index';
import { replayTrace, verifyProgramBFS } from '../../src/verifier/index';
import type {
  BoundHit,
  Invariant,
  Verdict,
  VerificationReceipt,
} from '../../src/verifier/index';
import { PALETTE } from '../../src/ui/palette';
import {
  computeProofDelta,
  proofDeltaHeading,
  type ProofDelta,
  type ReplayOutcome,
  type VariantSummary,
} from '../../src/ui/proofDelta';

const SEED = 1818;
const NUM_RUNS = 200;

const verdictArb: fc.Arbitrary<Verdict> = fc.constantFrom('SAFE', 'VIOLATION', 'BOUNDED_SAFE');
const boundHitArb: fc.Arbitrary<BoundHit> = fc.constantFrom('NONE', 'MAX_DEPTH', 'MAX_STATES');

const digestArb: fc.Arbitrary<string> = fc.string({
  unit: fc.constantFrom(...'0123456789abcdef'.split('')),
  minLength: 64,
  maxLength: 64,
});

const variantSummaryArb: fc.Arbitrary<VariantSummary> = fc.record({
  verdict: verdictArb,
  circuitDigest: digestArb,
  exploredStates: fc.nat({ max: 10000 }),
  depthReached: fc.nat({ max: 15 }),
  maxDepth: fc.nat({ max: 100 }),
  maxStates: fc.integer({ min: 1, max: 100000 }),
  boundHit: boundHitArb,
  counterexampleLength: fc.nat({ max: 15 }),
});

const replayArb: fc.Arbitrary<ReplayOutcome> = fc.oneof(
  fc.nat({ max: 20 }).map((cycles): ReplayOutcome => ({ kind: 'HOLDS', cycles })),
  fc.integer({ min: 1, max: 20 }).map((atCycle): ReplayOutcome => ({ kind: 'VIOLATED', atCycle })),
);

const proofDeltaArb: fc.Arbitrary<ProofDelta> = fc.record({
  faulty: variantSummaryArb,
  fixed: variantSummaryArb,
  replay: replayArb,
  fixHolds: fc.boolean(),
});

const receiptArb: fc.Arbitrary<VerificationReceipt> = fc.record({
  verdict: verdictArb,
  circuitDigest: digestArb,
  invariant: fc.string(),
  exploredStates: fc.nat({ max: 10000 }),
  depthReached: fc.nat({ max: 15 }),
  elapsedMs: fc.nat({ max: 1000 }),
  maxDepth: fc.nat({ max: 100 }),
  maxStates: fc.integer({ min: 1, max: 100000 }),
  boundHit: boundHitArb,
  truncated: fc.boolean(),
  counterexampleLength: fc.nat({ max: 15 }),
});

describe('Property 18: Proof Delta banner heading', () => {
  it('FIX HOLDS (phosphor) exactly when faulty is VIOLATION, fixed is not, and replay HOLDS', () => {
    fc.assert(
      fc.property(proofDeltaArb, (delta) => {
        const heading = proofDeltaHeading(delta);
        const holds =
          delta.faulty.verdict === 'VIOLATION' &&
          (delta.fixed.verdict === 'SAFE' || delta.fixed.verdict === 'BOUNDED_SAFE') &&
          delta.replay.kind === 'HOLDS';
        expect(heading.text === 'FIX HOLDS').toBe(holds);
        if (holds) expect(heading.color).toBe(PALETTE.phosphor);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('FIX FAILS (#ff3b30) exactly when fixed is VIOLATION or replay is VIOLATED', () => {
    fc.assert(
      fc.property(proofDeltaArb, (delta) => {
        const heading = proofDeltaHeading(delta);
        const fails = delta.fixed.verdict === 'VIOLATION' || delta.replay.kind === 'VIOLATED';
        expect(heading.text === 'FIX FAILS').toBe(fails);
        if (fails) {
          expect(heading.color).toBe('#ff3b30');
          expect(heading.color).toBe(PALETTE.fault);
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('is neutral "NO FAULT TO FIX" in the warning color when neither verdict nor replay indicates a fault', () => {
    fc.assert(
      fc.property(proofDeltaArb, (delta) => {
        const heading = proofDeltaHeading(delta);
        const neutral =
          delta.faulty.verdict !== 'VIOLATION' &&
          delta.fixed.verdict !== 'VIOLATION' &&
          delta.replay.kind === 'HOLDS';
        expect(heading.text === 'NO FAULT TO FIX').toBe(neutral);
        if (neutral) expect(heading.color).toBe(PALETTE.warning);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('always yields exactly one of the three headings with its matching color, independent of fixHolds', () => {
    const expected = new Map<string, string>([
      ['FIX HOLDS', PALETTE.phosphor],
      ['FIX FAILS', PALETTE.fault],
      ['NO FAULT TO FIX', PALETTE.warning],
    ]);
    fc.assert(
      fc.property(proofDeltaArb, (delta) => {
        const heading = proofDeltaHeading(delta);
        expect(expected.get(heading.text)).toBe(heading.color);
        expect(proofDeltaHeading({ ...delta, fixHolds: !delta.fixHolds })).toEqual(heading);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('computeProofDelta: fixHolds agrees with the FIX HOLDS heading, and the fixed bound is carried for BOUNDED_SAFE', () => {
    const trivialInvariant: Invariant = { node: 'and', operands: [] };
    fc.assert(
      fc.property(receiptArb, receiptArb, (faultyReceipt, fixedReceipt) => {
        const delta = computeProofDelta(
          { receipt: faultyReceipt, trace: [] },
          { receipt: fixedReceipt, trace: [] },
          [],
          trivialInvariant,
        );
        expect(delta.fixHolds).toBe(proofDeltaHeading(delta).text === 'FIX HOLDS');
        expect(delta.fixed.verdict).toBe(fixedReceipt.verdict);
        expect(delta.fixed.maxDepth).toBe(fixedReceipt.maxDepth);
        expect(delta.fixed.maxStates).toBe(fixedReceipt.maxStates);
        expect(delta.fixed.boundHit).toBe(fixedReceipt.boundHit);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it('BOUNDED_SAFE fixed variant with a violating faulty variant and holding replay is FIX HOLDS with the bound preserved', () => {
    const delta: ProofDelta = {
      faulty: {
        verdict: 'VIOLATION',
        circuitDigest: 'a'.repeat(64),
        exploredStates: 12,
        depthReached: 3,
        maxDepth: 15,
        maxStates: 10000,
        boundHit: 'NONE',
        counterexampleLength: 3,
      },
      fixed: {
        verdict: 'BOUNDED_SAFE',
        circuitDigest: 'b'.repeat(64),
        exploredStates: 10000,
        depthReached: 9,
        maxDepth: 15,
        maxStates: 10000,
        boundHit: 'MAX_STATES',
        counterexampleLength: 0,
      },
      replay: { kind: 'HOLDS', cycles: 3 },
      fixHolds: true,
    };
    expect(proofDeltaHeading(delta)).toEqual({ text: 'FIX HOLDS', color: PALETTE.phosphor });
    expect(delta.fixed.maxDepth).toBe(15);
    expect(delta.fixed.maxStates).toBe(10000);
  });

  describe.each(PRESET_REGISTRY.map((preset) => [preset.meta.id, preset] as const))(
    'preset %s (real engine)',
    (_id, preset) => {
      const faultyRun = verifyProgramBFS(preset.faulty, preset.invariant);
      const fixedRun = verifyProgramBFS(preset.fixed, preset.invariant);

      it('shows FIX HOLDS when the fixed circuit survives the faulty stimulus', () => {
        if (!faultyRun.ok || !fixedRun.ok) throw new Error('preset failed validation');
        expect(faultyRun.receipt.verdict).toBe('VIOLATION');
        const inputs = faultyRun.trace.map((step) => step.input);
        const timeline = replayTrace(preset.fixed, inputs);
        const delta = computeProofDelta(faultyRun, fixedRun, timeline, preset.invariant);
        expect(delta.replay.kind).toBe('HOLDS');
        expect(proofDeltaHeading(delta)).toEqual({ text: 'FIX HOLDS', color: PALETTE.phosphor });
      });

      it('shows FIX FAILS when the faulty stimulus still violates on replay', () => {
        if (!faultyRun.ok || !fixedRun.ok) throw new Error('preset failed validation');
        const inputs = faultyRun.trace.map((step) => step.input);
        // Replaying the stimulus on the faulty circuit stands in for a fix that did not work.
        const timeline = replayTrace(preset.faulty, inputs);
        const delta = computeProofDelta(faultyRun, fixedRun, timeline, preset.invariant);
        expect(delta.replay.kind).toBe('VIOLATED');
        expect(proofDeltaHeading(delta)).toEqual({ text: 'FIX FAILS', color: PALETTE.fault });
      });

      it('shows NO FAULT TO FIX when the "faulty" side is itself safe', () => {
        if (!fixedRun.ok) throw new Error('preset failed validation');
        const delta = computeProofDelta(fixedRun, fixedRun, [], preset.invariant);
        expect(delta.faulty.verdict).not.toBe('VIOLATION');
        expect(proofDeltaHeading(delta)).toEqual({
          text: 'NO FAULT TO FIX',
          color: PALETTE.warning,
        });
      });
    },
  );
});
