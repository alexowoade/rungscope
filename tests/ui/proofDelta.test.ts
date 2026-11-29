/**
 * Property 19: Proof Delta is deterministic.
 *
 * Calling `computeProofDelta` twice with identical arguments yields deep-equal results, and the
 * result does not depend on `elapsedMs` (the only wall-clock field of a receipt). Checked over
 * generated receipts with a trivial invariant and over the real presets with replay timelines
 * built from generated input sequences.
 *
 * **Validates: Requirements 13.10**
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { PRESET_REGISTRY } from '../../src/presets/index';
import type { Bit, InputVector } from '../../src/plc/index';
import { replayTrace, verifyProgramBFS } from '../../src/verifier/index';
import type {
  BoundHit,
  Invariant,
  Verdict,
  VerificationReceipt,
} from '../../src/verifier/index';
import { computeProofDelta } from '../../src/ui/proofDelta';

const SEED = 1919;
const NUM_RUNS = 100;

const verdictArb: fc.Arbitrary<Verdict> = fc.constantFrom('SAFE', 'VIOLATION', 'BOUNDED_SAFE');
const boundHitArb: fc.Arbitrary<BoundHit> = fc.constantFrom('NONE', 'MAX_DEPTH', 'MAX_STATES');

const digestArb: fc.Arbitrary<string> = fc.string({
  unit: fc.constantFrom(...'0123456789abcdef'.split('')),
  minLength: 64,
  maxLength: 64,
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

const trivialInvariant: Invariant = { node: 'and', operands: [] };

describe('Property 19: Proof Delta is deterministic', () => {
  it('identical arguments give deep-equal results, independent of elapsedMs (generated receipts)', () => {
    fc.assert(
      fc.property(
        receiptArb,
        receiptArb,
        fc.nat({ max: 5000 }),
        fc.nat({ max: 5000 }),
        (faultyReceipt, fixedReceipt, faultyMs, fixedMs) => {
          const first = computeProofDelta(
            { receipt: faultyReceipt, trace: [] },
            { receipt: fixedReceipt, trace: [] },
            [],
            trivialInvariant,
          );
          const second = computeProofDelta(
            { receipt: faultyReceipt, trace: [] },
            { receipt: fixedReceipt, trace: [] },
            [],
            trivialInvariant,
          );
          expect(second).toEqual(first);

          // Same receipts with different wall-clock readings produce the same Proof_Delta.
          const reclocked = computeProofDelta(
            { receipt: { ...faultyReceipt, elapsedMs: faultyMs }, trace: [] },
            { receipt: { ...fixedReceipt, elapsedMs: fixedMs }, trace: [] },
            [],
            trivialInvariant,
          );
          expect(reclocked).toEqual(first);
          expect(JSON.stringify(first)).not.toContain('elapsedMs');
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  describe.each(PRESET_REGISTRY.map((preset) => [preset.meta.id, preset] as const))(
    'preset %s (real engine)',
    (_id, preset) => {
      const faultyRun = verifyProgramBFS(preset.faulty, preset.invariant);
      const fixedRun = verifyProgramBFS(preset.fixed, preset.invariant);

      const bitArb: fc.Arbitrary<Bit> = fc.constantFrom<Bit>(0, 1);
      const inputVectorArb: fc.Arbitrary<InputVector> = fc
        .tuple(...preset.fixed.inputs.map(() => bitArb))
        .map((bits) => Object.fromEntries(preset.fixed.inputs.map((name, i) => [name, bits[i]])));

      it('is deterministic over generated replay timelines on either variant', () => {
        if (!faultyRun.ok || !fixedRun.ok) throw new Error('preset failed validation');
        fc.assert(
          fc.property(
            fc.array(inputVectorArb, { maxLength: 8 }),
            fc.boolean(),
            fc.nat({ max: 5000 }),
            (inputs, useFixed, otherMs) => {
              const timeline = replayTrace(useFixed ? preset.fixed : preset.faulty, inputs);
              const first = computeProofDelta(faultyRun, fixedRun, timeline, preset.invariant);
              const second = computeProofDelta(faultyRun, fixedRun, timeline, preset.invariant);
              expect(second).toEqual(first);

              const reclocked = computeProofDelta(
                { ...faultyRun, receipt: { ...faultyRun.receipt, elapsedMs: otherMs } },
                { ...fixedRun, receipt: { ...fixedRun.receipt, elapsedMs: otherMs + 1 } },
                timeline,
                preset.invariant,
              );
              expect(reclocked).toEqual(first);
            },
          ),
          { seed: SEED, numRuns: NUM_RUNS },
        );
      });

      it('is deterministic across two independent BFS runs of the same presets', () => {
        if (!faultyRun.ok || !fixedRun.ok) throw new Error('preset failed validation');
        const faultyAgain = verifyProgramBFS(preset.faulty, preset.invariant);
        const fixedAgain = verifyProgramBFS(preset.fixed, preset.invariant);
        if (!faultyAgain.ok || !fixedAgain.ok) throw new Error('preset failed validation');
        const inputs = faultyRun.trace.map((step) => step.input);
        const timeline = replayTrace(preset.fixed, inputs);
        const a = computeProofDelta(faultyRun, fixedRun, timeline, preset.invariant);
        const b = computeProofDelta(
          faultyAgain,
          fixedAgain,
          replayTrace(preset.fixed, inputs),
          preset.invariant,
        );
        expect(b).toEqual(a);
      });
    },
  );
});
