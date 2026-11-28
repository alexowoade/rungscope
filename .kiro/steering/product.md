---
inclusion: always
---
# RungScope — Product Steering

## Core Purpose
RungScope is a Resurrection-category browser instrument that revives 1970s industrial PLC ladder logic and retro Tektronix-style CRT oscilloscope diagnostics by pairing them with a deterministic verification engine.

## Non-Negotiable Technical Proof
- Compile classic relay-rung ladder logic (`XIC`, `XIO`, `OTE`, `OTL`, `OTU`, `TON`) into a deterministic scan-cycle state machine with per-rung energization telemetry.
- Run a bounded BFS model checker and live in-browser `fast-check` adversarial fuzzer/shrinker that catch real industrial race conditions and safety invariant violations in under 500ms.
- Emit a deterministic Verification Receipt with a SHA-256 circuit digest, explored state count, depth reached, and elapsed time.
- Render counterexample traces on a phosphor-green HTML5 Canvas CRT oscilloscope synchronized with a cycle-by-cycle ladder rung highlighter.

## Hard Constraints
- 100% client-side in-browser execution: zero backend, zero runtime LLM calls, zero login walls.
- 100% deterministic: identical circuit, initial state, and seed must produce identical state graphs, counterexamples, and SHA-256 digests.
