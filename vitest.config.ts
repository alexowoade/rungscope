import { defineConfig } from 'vitest/config';

/**
 * Two project groups run one after the other:
 * - `unit` runs every suite except the timed suites below, in parallel.
 * - `perf` runs the suites with 500 ms wall-clock assertions (BFS budget, Req 8.11; preset
 *   verification, Req 13.7, 13.8) after `unit` finishes, one file at a time, so the budgets are
 *   measured without CPU contention from parallel PBT workers or from each other.
 */
const PERF_TESTS = [
  'tests/verifier/perf.test.ts',
  'tests/presets/presets.test.ts',
  'tests/verifier/fmea.perf.test.ts',
];

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['tests/**/*.test.ts'],
          exclude: PERF_TESTS,
          // Vitest blanks CSS modules (even `?raw`) unless included; the style guards read the real file.
          css: { include: [/src\/style\.css/] },
          sequence: { groupOrder: 0 },
        },
      },
      {
        test: {
          name: 'perf',
          include: PERF_TESTS,
          fileParallelism: false,
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
