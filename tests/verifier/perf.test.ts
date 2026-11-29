/**
 * Performance budget of the BFS model checker (Req 8.11): exploring 10,000 distinct states
 * must finish within 500 ms on Node 20 under Vitest.
 *
 * The fixture has 8 inputs, so every expanded state has 256 successors, and its reachable state
 * space exceeds 10,000, so default bounds stop it at `maxStates`. That is the most work default
 * bounds allow: 10,000 states x 256 Input_Vectors. One untimed warm-up run lets V8 compile the
 * hot closures first; the timed run is the receipt's own `elapsedMs` from the default clock.
 *
 * Requirements: 8.11
 */

import { describe, expect, it } from 'vitest';
import { verifyProgramBFS, type VerificationReceipt } from '../../src/verifier/bfs';
import { PERF_INVARIANT, PERF_PROGRAM } from './perfProgram';

const BUDGET_MS = 500;

function run(): VerificationReceipt {
  const result = verifyProgramBFS(PERF_PROGRAM, PERF_INVARIANT);
  if (!result.ok) throw new Error(`Unexpected validation errors: ${JSON.stringify(result.errors)}`);
  return result.receipt;
}

describe('verifyProgramBFS performance', () => {
  it('explores 10,000 states of an 8-input Program within 500 ms', { timeout: 20_000 }, () => {
    const warmUp = run();
    const receipt = run();
    console.info(
      `[perf] BFS 8 inputs, ${receipt.exploredStates} states, depth ${receipt.depthReached}: ` +
        `warm-up ${warmUp.elapsedMs.toFixed(1)} ms, timed ${receipt.elapsedMs.toFixed(1)} ms`,
    );

    expect(PERF_PROGRAM.inputs).toHaveLength(8);
    expect(receipt.verdict).toBe('BOUNDED_SAFE');
    expect(receipt.boundHit).toBe('MAX_STATES');
    expect(receipt.exploredStates).toBe(10_000);
    expect(receipt.maxStates).toBe(10_000);
    expect(receipt.maxDepth).toBe(15);
    expect(receipt.elapsedMs).toBeLessThan(BUDGET_MS);
  });
});
