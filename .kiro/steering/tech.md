---
inclusion: always
---
# Technical Stack & Conventions

- **Language:** Strict TypeScript (`strict: true`), no `any`.
- **Build:** Vite (`vanilla-ts`), zero heavy UI frameworks.
- **Verification & Testing:** `vitest` + `fast-check` for property-based testing.
- **Graphics:** Native HTML5 2D Canvas for the CRT oscilloscope and ladder rung renderer.
- **Performance Budget:** Bounded BFS model checker must complete within 500ms for up to 10,000 states and cap state-space exploration cleanly to prevent browser hangs.
