/**
 * Proof_Delta: pure comparison of the faulty and fixed Verification_Results (no DOM, no clock,
 * no randomness). `elapsedMs` is deliberately excluded so the result is deterministic.
 *
 * Requirements: 13.2, 13.3, 13.4, 13.5, 13.6, 13.9, 13.10
 */

import { evaluateInvariant } from '../verifier/index';
import type {
  BoundHit,
  CounterexampleTrace,
  Invariant,
  Verdict,
  VerificationReceipt,
} from '../verifier/index';
import { PALETTE } from './palette';

export interface VariantSummary {
  readonly verdict: Verdict;
  readonly circuitDigest: string;
  readonly exploredStates: number;
  readonly depthReached: number;
  /** Explored bound, shown next to the heading for BOUNDED_SAFE (Requirement 13.5). */
  readonly maxDepth: number;
  readonly maxStates: number;
  readonly boundHit: BoundHit;
  readonly counterexampleLength: number;
}

export type ReplayOutcome =
  | { readonly kind: 'HOLDS'; readonly cycles: number }
  | { readonly kind: 'VIOLATED'; readonly atCycle: number };

export interface ProofDelta {
  readonly faulty: VariantSummary;
  readonly fixed: VariantSummary;
  readonly replay: ReplayOutcome;
  /** Requirements 13.4, 13.6. */
  readonly fixHolds: boolean;
}

/**
 * The part of a stored Verification_Result that `computeProofDelta` reads. Structurally
 * compatible with `StoredVerificationResult` in `session.ts` (not imported, to avoid a cycle).
 */
export interface ProofDeltaInput {
  readonly receipt: VerificationReceipt;
  readonly trace: CounterexampleTrace;
}

function summarize(receipt: VerificationReceipt): VariantSummary {
  return {
    verdict: receipt.verdict,
    circuitDigest: receipt.circuitDigest,
    exploredStates: receipt.exploredStates,
    depthReached: receipt.depthReached,
    maxDepth: receipt.maxDepth,
    maxStates: receipt.maxStates,
    boundHit: receipt.boundHit,
    counterexampleLength: receipt.counterexampleLength,
  };
}

/** Checks the Invariant on each replayed step's state; step i is cycle i + 1 (Requirement 13.2). */
function replayOutcome(replayTimeline: CounterexampleTrace, invariant: Invariant): ReplayOutcome {
  for (let i = 0; i < replayTimeline.length; i++) {
    const step = replayTimeline[i];
    if (step !== undefined && !evaluateInvariant(invariant, step.state)) {
      return { kind: 'VIOLATED', atCycle: i + 1 };
    }
  }
  return { kind: 'HOLDS', cycles: replayTimeline.length };
}

/** Requirements 13.2, 13.9, 13.10. */
export function computeProofDelta(
  faultyResult: ProofDeltaInput,
  fixedResult: ProofDeltaInput,
  replayTimeline: CounterexampleTrace,
  invariant: Invariant,
): ProofDelta {
  const faulty = summarize(faultyResult.receipt);
  const fixed = summarize(fixedResult.receipt);
  const replay = replayOutcome(replayTimeline, invariant);
  const fixHolds =
    faulty.verdict === 'VIOLATION' && fixed.verdict !== 'VIOLATION' && replay.kind === 'HOLDS';
  return { faulty, fixed, replay, fixHolds };
}

/** Banner heading text and color (Requirements 13.4, 13.6). */
export function proofDeltaHeading(delta: ProofDelta): {
  readonly text: string;
  readonly color: string;
} {
  if (delta.fixed.verdict === 'VIOLATION' || delta.replay.kind === 'VIOLATED') {
    return { text: 'FIX FAILS', color: PALETTE.fault };
  }
  if (delta.faulty.verdict === 'VIOLATION') {
    return { text: 'FIX HOLDS', color: PALETTE.phosphor };
  }
  return { text: 'NO FAULT TO FIX', color: PALETTE.warning };
}
