/**
 * FMEA sweep budget: every fault case on every preset circuit stays inside the BFS bounds and
 * completes in under 500 ms. Runs in the isolated `perf` project (see vitest.config.ts).
 *
 * Requirements: 5.4, 5.10, 10.3
 */

import { describe, expect, it } from 'vitest';
import { PRESET_REGISTRY } from '../../src/presets/registry';
import { DEFAULT_BOUNDS } from '../../src/verifier/bfs';
import { runFmeaSweep } from '../../src/verifier/fmea';

const BUDGET_MS = 500;

describe('FMEA sweep budget', () => {
  for (const preset of PRESET_REGISTRY) {
    for (const [label, program] of [['faulty', preset.faulty], ['fixed', preset.fixed]] as const) {
      it(`${preset.meta.id} (${label}): each case within bounds and ${String(BUDGET_MS)} ms`, () => {
        const result = runFmeaSweep(program, preset.invariant, DEFAULT_BOUNDS);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.rows).toHaveLength(program.inputs.length * 2);
        for (const row of result.rows) {
          expect(row.exploredStates).toBeLessThanOrEqual(DEFAULT_BOUNDS.maxStates);
          expect(row.depthReached).toBeLessThanOrEqual(DEFAULT_BOUNDS.maxDepth);
          expect(row.elapsedMs).toBeLessThan(BUDGET_MS);
        }
      });
    }
  }
});
