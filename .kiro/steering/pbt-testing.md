---
inclusion: fileMatch
fileMatchPattern: "tests/**/*.ts"
---
# Property-Based Testing Standards

- Use `vitest` and `fast-check` for all core engine and verifier properties.
- Every property test must be deterministic and reproducible (support explicit seeds on failure).
- Every BFS or fuzzer counterexample trace MUST be independently replayed step-by-step through the scan-cycle evaluator to prove the reported trace genuinely violates the invariant.
- Keep unit and PBT suites fast (under 5 seconds total) so PostFileSave hooks stay snappy.
