/**
 * Wall-clock boundary for the verifier.
 *
 * This is the only module in src/plc/ and src/verifier/ that reads real time.
 * Its value flows only into reported `elapsedMs` and never steers BFS or
 * fuzzing. The scan-cycle evaluator and the kernel must not import it.
 *
 * Isomorphic: reads `performance.now()` through `globalThis` with a local
 * structural type, so it needs no DOM lib types or Node built-ins and runs in
 * browsers, Web Workers, and Node/Vitest.
 */

export interface Clock {
  /** Monotonic time in milliseconds. Only differences between calls are meaningful. */
  now(): number;
}

interface MonotonicSource {
  readonly now: () => number;
}

function resolveMonotonicSource(): MonotonicSource | undefined {
  const host = globalThis as { readonly performance?: { readonly now?: unknown } };
  const perf = host.performance;
  if (perf !== undefined && typeof perf.now === 'function') {
    const now = perf.now as (this: unknown) => unknown;
    return {
      now: (): number => {
        const t = now.call(perf);
        return typeof t === 'number' ? t : 0;
      },
    };
  }
  return undefined;
}

const source = resolveMonotonicSource();

/**
 * Default clock backed by `performance.now()`. Returns 0 when no monotonic
 * source exists, so elapsed time reports as 0 instead of throwing.
 */
export const defaultClock: Clock = {
  now: (): number => (source === undefined ? 0 : source.now()),
};
