/**
 * Build regression: `vite build` must emit the Fuzz_Worker as its own file, referenced from the
 * main entry bundle, and must not inline the worker module (or `fuzzProgram`'s fast-check code)
 * into the main-thread bundle. This catches a regression to inline / classic worker construction.
 *
 * Runs the real Vite production build through its JS API with `write: false`, so `dist/` is
 * never touched. (`npm run build` additionally runs `tsc --noEmit`, which is a separate check.)
 *
 * Requirements: 19.13
 */
import { describe, expect, it } from 'vitest';
import { build } from 'vite';

type BuildOutput = Awaited<ReturnType<typeof build>>;
type OutputFile = Extract<BuildOutput, { output: unknown }>['output'][number];

const PROJECT_ROOT = decodeURIComponent(new URL('..', import.meta.url).pathname);
const BUILD_TIMEOUT_MS = 60_000;

/** Text of an emitted file, whether Rolldown classed it as a chunk or an asset. */
function textOf(file: OutputFile): string {
  if (file.type === 'chunk') return file.code;
  return typeof file.source === 'string' ? file.source : new TextDecoder().decode(file.source);
}

async function runBuild(): Promise<readonly OutputFile[]> {
  const result = await build({
    root: PROJECT_ROOT,
    logLevel: 'silent',
    build: { write: false },
  });
  const outputs = Array.isArray(result) ? result : [result];
  const files: OutputFile[] = [];
  for (const out of outputs) {
    if (!('output' in out)) throw new Error('vite build returned a watcher, expected build output');
    files.push(...out.output);
  }
  return files;
}

describe('vite build output', () => {
  it(
    'emits the Fuzz_Worker as a separate file referenced by the main entry bundle',
    async () => {
      const files = await runBuild();

      const mainEntry = files.find((f) => f.type === 'chunk' && f.isEntry);
      expect(mainEntry, 'main entry chunk').toBeDefined();
      if (mainEntry === undefined) return;

      // A separate worker file, distinct from the main entry bundle.
      const workerFiles = files.filter((f) => /(^|\/)fuzzWorker-[^/]*\.js$/.test(f.fileName));
      expect(workerFiles).toHaveLength(1);
      const worker = workerFiles[0];
      if (worker === undefined) return;
      expect(worker.fileName).not.toBe(mainEntry.fileName);

      const mainText = textOf(mainEntry);
      const workerText = textOf(worker);

      // The main bundle constructs a module Worker pointing at the emitted worker file.
      const workerUrl = `new URL(\`/${worker.fileName}\``;
      expect(mainText).toContain(workerUrl);
      expect(mainText).toMatch(/new Worker\(new URL\(/);
      expect(mainText).toContain('type:`module`');

      // The worker file holds the fuzzing code: the fast-check runner and the Worker-scope wiring.
      expect(workerText).toContain('Property failed after');
      expect(workerText).toContain('WorkerGlobalScope');

      // The main-thread bundle does not inline the worker module or fuzzProgram's dependencies.
      expect(mainText).not.toContain('Property failed after');
      expect(mainText).not.toContain('WorkerGlobalScope');
    },
    BUILD_TIMEOUT_MS,
  );
});
