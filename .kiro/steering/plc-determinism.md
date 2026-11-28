---
inclusion: fileMatch
fileMatchPattern: "src/{plc,verifier,presets}/**/*.ts"
---
# PLC & Verifier Determinism Rules

- **Zero DOM or Node-only APIs:** All files under `src/plc/`, `src/verifier/`, and `src/presets/` must be pure, isomorphic TypeScript so they run identically in Vitest, browser main thread, Web Workers, and our local MCP server.
- **No nondeterminism:** Never use `Math.random()`, `Date.now()`, or `performance.now()` inside scan-cycle evaluation or BFS state transitions. Measure wall-clock elapsed time only outside the core transition function.
- **Strict scan-cycle semantics:** Snapshot external inputs first, then execute rungs strictly top-to-bottom and left-to-right so intra-scan overwrite bugs (dual-coil conflicts) and latch/unlatch races behave authentically like 1970s hardware PLCs.
- **Discrete timer ticks:** Model `TON` on-delay timers using deterministic integer scan ticks (`acc` incrementing up to `preset`), never wall-clock milliseconds.
- **Bounded safety:** BFS must strictly enforce `maxStates` (default 10,000) and `maxDepth` (default 15) and report `truncated: true` cleanly instead of hanging.
