---
inclusion: always
---
# Project Structure

- `src/plc/` — Ladder logic AST, parser, and deterministic scan-cycle evaluator (pure TypeScript, zero DOM imports).
- `src/verifier/` — Bounded BFS model checker, safety invariant checker, and `fast-check` property-based fuzzer/shrinker (pure TypeScript, zero DOM imports).
- `src/crt/` — HTML5 Canvas CRT oscilloscope trace renderer and phosphor sweep effects.
- `src/presets/` — Pre-built industrial ladder logic circuits (faulty and fixed pairs).
- `tests/` — Vitest unit tests and `fast-check` PBT suites mirroring `src/plc/` and `src/verifier/`.
