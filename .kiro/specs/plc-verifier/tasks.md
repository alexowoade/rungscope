# Implementation Plan: plc-verifier

## Overview

Build the RungScope verification core in strict TypeScript, bottom-up: AST types, SHA-256, validation, canonical serialization and digest, the reference scan-cycle evaluator, the compiled kernel, invariants, BFS model checking with replay and blame, the `fast-check` fuzzer, the three presets, and finally the public barrel exports and the purity test. Each implementation step is followed by the unit and property tests that lock it in, so errors surface close to the code that caused them. All code lives in `src/plc/`, `src/verifier/`, `src/presets/`, and `tests/`, with zero DOM imports in `src/plc/` and `src/verifier/`.

## Tasks

- [x] 1. Set up core types and runtime dependency
  - [x] 1.1 Create `src/plc/types.ts` with the ladder AST, state, and trace types
    - Define `Bit`, `ContactKind`, `TimerStatusBit`, `TagRef`, `Contact`, `ContactElement`, `SeriesPath`, `Branch`, `ContactNetwork`, `OutputInstruction`, `Rung`, `TimerDecl`, `Program`
    - Define `TimerState`, `PlcState`, `InputVector`, `ContactTrace`, `OutputSnapshot`, `OutputTrace`, `RungTraceEntry`, `RungTraceSnapshot`, `ScanResult`
    - All fields `readonly`, no `any`, no DOM types
    - _Requirements: 1.1, 1.2, 14.4, 14.5_
  - [x] 1.2 Move `fast-check` from `devDependencies` to `dependencies` in `package.json`
    - The fuzzer in `src/verifier/fuzz.ts` imports `fast-check` at runtime in the browser bundle
    - Keep the existing version range `^4.11.0`
    - _Requirements: 12.1_

- [x] 2. Implement SHA-256 and UTF-8 encoding
  - [x] 2.1 Create `src/plc/utf8.ts` and `src/plc/sha256.ts`
    - `utf8Encode(text): Uint8Array` hand-written, handling surrogate pairs, without `TextEncoder`
    - `sha256Hex(bytes): string` per FIPS 180-4, synchronous, returns 64-char lowercase hex
    - No Web Crypto, Node built-ins, or DOM APIs
    - _Requirements: 6.1, 6.2_
  - [x] 2.2 Write unit tests in `tests/plc/sha256.test.ts`
    - Assert FIPS 180-4 digests for `""`, `"abc"`, and the 448-bit message
    - Assert `utf8Encode` output for ASCII, 2-byte, 3-byte, and 4-byte (surrogate pair) characters
    - _Requirements: 6.2, 15.4_

- [x] 3. Implement program validation and shared test generators
  - [x] 3.1 Create `src/plc/validate.ts` with `validateProgram`
    - Return `{ valid: true }` or `{ valid: false, errors }` with `code`, `message`, and `rungId`/`tag` where applicable
    - Detect `UNKNOWN_TAG`, `WRITE_TO_READONLY` (coil targeting an input tag or a Timer name), `DUPLICATE_RUNG_ID`, `DUPLICATE_TAG` (across inputs, bits, timers), `INVALID_TIMER_PRESET` (non-positive or non-integer), `EMPTY_OUTPUT`, `TOO_MANY_INPUTS` (count > 8, message states count and limit 8)
    - Accept dual-coil writes
    - Build messages only from Program content so results are deterministic
    - _Requirements: 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 1.10, 1.11_
  - [x] 3.2 Create `tests/arbitraries.ts` with Program generators
    - `validProgramArbitrary`: 1–8 inputs, 1–6 bits, 0–2 Timers with presets 1–5, 1–8 Rungs with series and parallel Contacts over declared tags and Timer status bits, OTE/OTL/OTU/TON outputs, including empty Contact_Networks
    - `corruptedProgramArbitrary` that injects one structural error per generated Program
    - `dualCoilProgramArbitrary`, a `programStateArbitrary` that produces reachable states by running random input sequences, an `inputVectorArbitrary(program)`, and single-field mutators (instruction type, referenced tag, rung order, Timer preset)
    - _Requirements: 15.3_
  - [x] 3.3 Write unit tests in `tests/plc/validate.test.ts` for each error code
    - One example per code; `INVALID_TIMER_PRESET` for 0, -1, and 1.5; `TOO_MANY_INPUTS` with 9 inputs
    - _Requirements: 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 1.10, 15.4_
  - [x] 3.4 Write property test for validation result shape
    - **Property 1: Validation result is always well-formed**
    - **Validates: Requirements 1.3**
  - [x] 3.5 Write property test for dual-coil acceptance
    - **Property 2: Dual-coil writes are accepted**
    - **Validates: Requirements 1.11**

- [x] 4. Implement canonical serialization and Circuit_Digest
  - [x] 4.1 Create `src/plc/canonical.ts` with `serializeProgram` and `deserializeProgram`
    - Sorted object keys; inputs, bits, and timers sorted by name within each category
    - Preserve rung order, contact order, branch structure, and output order
    - `deserializeProgram` reconstructs a typed Program and throws on malformed text
    - _Requirements: 6.3, 6.4, 6.8_
  - [x] 4.2 Create `src/plc/digest.ts` with `circuitDigest` and the per-Program `WeakMap` cache
    - `circuitDigest = sha256Hex(utf8Encode(serializeProgram(program)))`
    - Cache validation result, canonical string, and digest per Program object without mutating the Program
    - Export a cached `getValidation(program)` helper for use by `stepScanCycle`, BFS, and the fuzzer
    - _Requirements: 6.5, 6.6, 2.8_
  - [x] 4.3 Write unit tests in `tests/plc/canonical.test.ts`
    - Digest of a fixed example Program equals `sha256Hex(utf8Encode(serializeProgram(p)))`
    - `deserializeProgram` rejects malformed text
    - _Requirements: 6.5, 6.8_
  - [x] 4.4 Write property test for order-independent serialization
    - **Property 23: Canonical serialization ignores key and declaration order**
    - **Validates: Requirements 6.3**
  - [x] 4.5 Write property test for digest determinism
    - **Property 24: Digest determinism**
    - **Validates: Requirements 6.6**
  - [x] 4.6 Write property test for digest sensitivity
    - **Property 25: Digest sensitivity**
    - **Validates: Requirements 6.4, 6.7**
  - [x] 4.7 Write property test for serialization round-trip
    - **Property 26: Serialization round-trip**
    - **Validates: Requirements 6.4, 6.8, 6.9**

- [x] 5. Implement initial state and the reference scan-cycle evaluator
  - [x] 5.1 Create `src/plc/state.ts`
    - `createInitialState(program)` with all bits, input image, Timer `EN`/`TT`/`DN`/`acc` at 0 and `scan` 0
    - `assertInputVector(program, v)` throws naming the omitted or undeclared tag
    - `enumerateInputVectors(program)` yields `2^n` vectors in ascending binary order, input tags sorted by name, bit `i` = tag `i`
    - _Requirements: 2.1, 2.11, 8.4_
  - [x] 5.2 Create `src/plc/scan.ts` with `stepScanCycle` for contacts, rungs, coils, and telemetry
    - Throw with validator error codes on invalid Program; check the Input_Vector via `assertInputVector`
    - Latch the input image, evaluate rungs top to bottom on a working copy so earlier writes are visible to later rungs
    - Evaluate series paths (AND) and Branches (OR); empty network is TRUE; compute each Rung_Condition once before its outputs
    - Apply OTE, OTL, OTU in listed order with last-writer-wins
    - Record the Rung_Trace_Snapshot: per rung index, id, condition, per-contact kind/ref/bit value/energization, per-output before/after values; `snapshot.scan = nextState.scan`
    - Return `nextState` (scan + 1), snapshot, and cached `circuitDigest`; never mutate inputs
    - _Requirements: 2.2, 2.3, 2.4, 2.5, 2.6, 2.7, 2.8, 2.9, 2.10, 2.12, 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 5.1, 5.2, 5.3, 5.4_
  - [x] 5.3 Add TON timer semantics to `src/plc/scan.ts`
    - TRUE condition: `EN=1`, `acc=min(acc+1, preset)`, `DN = (acc == preset)`, `TT = EN && !DN`
    - FALSE condition: `EN`, `TT`, `DN`, `acc` all 0
    - Record TON before/after `EN`, `TT`, `DN`, `acc` in the snapshot
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 5.3_
  - [x] 5.4 Write unit tests in `tests/plc/state.test.ts` for input vector checks
    - Omitted tag and undeclared tag each throw an error naming the tag
    - _Requirements: 2.11_
  - [x] 5.5 Write property test for the initial state
    - **Property 3: Initial state is fully zeroed**
    - **Validates: Requirements 2.1**
  - [x] 5.6 Write unit tests in `tests/plc/scan.test.ts` for scan edge cases
    - Empty Contact_Network yields TRUE; invalid Program throws with error codes; bad Input_Vector throws naming the tag
    - _Requirements: 2.6, 2.11, 2.12_
  - [x] 5.7 Write property test for scan result shape
    - **Property 4: Scan result shape and digest**
    - **Validates: Requirements 2.2**
  - [x] 5.8 Write property test for input latching
    - **Property 5: Input image is latched to the supplied vector**
    - **Validates: Requirements 2.3**
  - [x] 5.9 Write property test for in-scan write visibility
    - **Property 6: Earlier rung writes are visible to later rungs**
    - **Validates: Requirements 2.4**
  - [x] 5.10 Write property test for single Rung_Condition per rung
    - **Property 8: One Rung_Condition drives all of a rung's outputs**
    - **Validates: Requirements 2.7**
  - [x] 5.11 Write property test for scan purity
    - **Property 10: Scan cycle is pure (no input mutation)**
    - **Validates: Requirements 2.8**
  - [x] 5.12 Write property test for the scan counter
    - **Property 11: Scan counter increments by one**
    - **Validates: Requirements 2.9**
  - [x] 5.13 Write property test for scan determinism
    - **Property 12: Scan cycle is deterministic**
    - **Validates: Requirements 2.10**
  - [x] 5.14 Write property test in `tests/plc/contact.test.ts` for contact network semantics
    - **Property 7: Contact network matches boolean reference semantics**
    - **Validates: Requirements 2.5**
  - [x] 5.15 Write property test in `tests/plc/outputs.test.ts` for OTE
    - **Property 13: OTE writes the rung condition**
    - **Validates: Requirements 3.1**
  - [x] 5.16 Write property test for latch and unlatch
    - **Property 14: Latch and unlatch semantics**
    - **Validates: Requirements 3.2, 3.3, 3.4, 3.5**
  - [x] 5.17 Write property test for last-writer-wins
    - **Property 15: Last writer wins within a scan**
    - **Validates: Requirements 3.6**
  - [x] 5.18 Write property test for latch retention
    - **Property 16: Latch retention**
    - **Validates: Requirements 3.7**
  - [x] 5.19 Write property test in `tests/plc/timers.test.ts` for the TON transition rule
    - **Property 17: TON transition rule**
    - **Validates: Requirements 4.1, 4.2, 4.3, 4.4**
  - [x] 5.20 Write property test for timer bounds
    - **Property 18: Timer bounds invariant**
    - **Validates: Requirements 4.5**
  - [x] 5.21 Write property test for timer status bits
    - **Property 19: Timer status invariant**
    - **Validates: Requirements 4.6**
  - [x] 5.22 Write property test for timer delay
    - **Property 20: Timer delay**
    - **Validates: Requirements 4.7**
  - [x] 5.23 Write property test in `tests/plc/snapshot.test.ts` for snapshot structure
    - **Property 21: Snapshot is one ordered entry per rung with correct scan**
    - **Validates: Requirements 5.1, 5.4**
  - [x] 5.24 Write property test for snapshot consistency
    - **Property 22: Snapshot consistency**
    - **Validates: Requirements 5.2, 5.3, 5.5**

- [x] 6. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 7. Implement the compiled kernel
  - [x] 7.1 Create `src/plc/kernel.ts` with `compileKernel`
    - Slot layout: inputs sorted by name, bits sorted by name, then per Timer (sorted by name) `EN`, `TT`, `DN`, `acc`; radices 2 or `preset + 1`
    - `step(slots, inputBits)` returns a new `Int32Array` with semantics identical to `stepScanCycle` and no telemetry
    - `encode(slots)` returns the mixed-radix State_Key over bit and timer slots only (excludes input image and scan counter); number when the radix product is below `2^53`, decimal string otherwise
    - `initialSlots()` and a `decodeSlots(slots)` helper that returns bit and timer values for comparison with `PlcState`
    - Memoize compiled kernels per Program in a `WeakMap`
    - _Requirements: 8.1, 8.5, 8.11_
  - [x] 7.2 Write property test in `tests/plc/kernel.test.ts` for kernel equivalence
    - **Property 9: Kernel and reference evaluator agree**
    - **Validates: Requirements 2.5, 3.1, 4.1, 8.1**

- [x] 8. Implement invariants and the clock
  - [x] 8.1 Create `src/verifier/invariant.ts`
    - `Invariant` union with `ref`, `and`, `or`, `mutex`, `not`, `implies` nodes
    - `evaluateInvariant` with `IMPLIES(a,b) = NOT a OR b` and `MUTEX` TRUE when at most one operand is TRUE
    - `renderInvariant` using tag names and `AND`, `OR`, `NOT`, `IMPLIES`, `MUTEX`
    - `validateInvariant(program, inv)` reporting `UNKNOWN_TAG` naming the tag; `invariantTagRefs(inv)`
    - _Requirements: 7.1, 7.2, 7.3, 7.4, 7.5_
  - [x] 8.2 Create `src/verifier/clock.ts`
    - `Clock` interface and `defaultClock` reading `performance.now()` through `globalThis` without DOM lib types
    - _Requirements: 11.4, 14.1_
  - [x] 8.3 Add `invariantArbitrary(program)` to `tests/arbitraries.ts`
    - Generate Invariants over a Program's declared tags and Timer status bits using every node type
    - _Requirements: 15.3_
  - [x] 8.4 Write unit tests in `tests/verifier/invariant.test.ts`
    - Construct and evaluate each node type; unknown-tag Invariant yields `UNKNOWN_TAG` naming the tag
    - _Requirements: 7.1, 7.3_
  - [x] 8.5 Write property test for invariant boolean semantics
    - **Property 27: Invariant boolean semantics**
    - **Validates: Requirements 7.2**
  - [x] 8.6 Write property test for invariant rendering
    - **Property 28: Rendered invariant names its tags and operators**
    - **Validates: Requirements 7.4**
  - [x] 8.7 Write property test for binary MUTEX
    - **Property 29: Binary MUTEX equals NOT-AND**
    - **Validates: Requirements 7.5**

- [x] 9. Implement replay, blame analysis, and the BFS model checker
  - [x] 9.1 Create `src/verifier/replay.ts` with `replayTrace` and the trace types
    - Define `TraceStep` and `CounterexampleTrace` here (re-exported by `bfs.ts`) to avoid a circular import with `blame.ts`
    - Apply Input_Vectors in order via `stepScanCycle` from `createInitialState`
    - _Requirements: 9.1_
  - [x] 9.2 Create `src/verifier/blame.ts` with `analyzeBlame`
    - Identify Invariant-referenced tags whose final values make the Invariant FALSE
    - For bit and timer tags, find the last Output_Instruction and scan at which the value last changed; for input tags, name the value in the final Input_Vector
    - Render each entry as one sentence with scan index, rung index, rung id, instruction, target tag, resulting value, and each Contact's instruction, tag, and energization
    - Order entries by scan then rung index; summary contains the rendered Invariant followed by the sentences in order
    - Derive everything from the trace and Invariant only
    - _Requirements: 10.2, 10.3, 10.4, 10.5, 10.6, 10.7, 10.8, 10.9, 10.10_
  - [x] 9.3 Create `src/verifier/bfs.ts` with `verifyProgramBFS` and `DEFAULT_BOUNDS`
    - Validate Program and Invariant first; return `{ ok: false, errors }` without exploring on failure
    - Defaults `maxDepth` 15, `maxStates` 10000 with partial overrides
    - Check the Invariant on the initial state (violation yields depth 0); FIFO queue of kernel states; enumerate input vectors in ascending order; dedup by State_Key; parent map for path reconstruction
    - Stop on first violation and rebuild the trace with `replayTrace`; attach `analyzeBlame` output
    - Return `SAFE`, `VIOLATION`, or `BOUNDED_SAFE` with `boundHit` `NONE`, `MAX_DEPTH`, or `MAX_STATES`; never use wall-clock time to steer search
    - Build the Verification_Receipt with verdict, digest, rendered Invariant, explored states (≤ `maxStates`), depth reached, `elapsedMs` from the injected clock, bounds, bound-hit reason, and counterexample length
    - Re-export `replayTrace` and trace types
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 8.5, 8.6, 8.7, 8.8, 8.9, 8.10, 8.12, 8.13, 10.1, 11.1, 11.2, 11.3, 11.4, 11.5_
  - [x] 9.4 Write unit tests in `tests/verifier/bfs.test.ts`
    - Default bounds and overrides; violation at the initial state yields depth 0; fully explored safe Program yields `SAFE`; tiny bounds yield `BOUNDED_SAFE` with the right `boundHit`; invalid Program or Invariant yields `{ ok: false }` with no exploration
    - _Requirements: 8.2, 8.3, 8.8, 8.9, 8.13_
  - [x] 9.5 Write property test for input vector enumeration
    - **Property 30: Input vector enumeration order**
    - **Validates: Requirements 8.4**
  - [x] 9.6 Write property test for State_Key injectivity
    - **Property 31: State keys are injective and dedup exploration**
    - **Validates: Requirements 8.5**
  - [x] 9.7 Write property test for minimal-depth violations
    - **Property 32: Violation trace is minimal depth**
    - **Validates: Requirements 8.1, 8.6, 8.7**
  - [x] 9.8 Write property test for the state bound
    - **Property 33: Explored state count respects the bound**
    - **Validates: Requirements 8.10**
  - [x] 9.9 Write property test for model checker determinism
    - **Property 34: Model checker is deterministic**
    - **Validates: Requirements 8.12**
  - [x] 9.10 Write unit test in `tests/verifier/replay.test.ts`
    - Replay a fixed input sequence and compare against manual `stepScanCycle` calls
    - _Requirements: 9.1_
  - [x] 9.11 Write property test for first violation at the end of BFS traces
    - **Property 37: First violation only at the end (BFS)**
    - **Validates: Requirements 9.4**
  - [x] 9.12 Write unit test in `tests/verifier/blame.test.ts`
    - A fixed violating Program yields a Blame_Report attached to the BFS result with the expected sentence text
    - _Requirements: 10.1, 10.6_
  - [x] 9.13 Write property test for blamed tags
    - **Property 38: Blame identifies the causal invariant tags**
    - **Validates: Requirements 10.3**
  - [x] 9.14 Write property test for blame sentence content
    - **Property 39: Blame entry sentence content**
    - **Validates: Requirements 10.6**
  - [x] 9.15 Write property test for blame ordering
    - **Property 40: Blame ordering**
    - **Validates: Requirements 10.7**
  - [x] 9.16 Write property test for blame summary
    - **Property 41: Blame summary composition**
    - **Validates: Requirements 10.8**
  - [x] 9.17 Write property test for blame determinism
    - **Property 42: Blame determinism**
    - **Validates: Requirements 10.9**
  - [x] 9.18 Write property test for blame grounding
    - **Property 43: Blame grounding**
    - **Validates: Requirements 10.2, 10.4, 10.5, 10.10**
  - [x] 9.19 Write property test in `tests/verifier/receipt.test.ts` for receipt consistency
    - **Property 44: Receipt is complete and consistent**
    - **Validates: Requirements 11.1, 11.2, 11.3, 11.5**
  - [x] 9.20 Write performance integration test in `tests/verifier/perf.test.ts`
    - A near-worst-case Program (8 inputs, timers) explored to the 10,000-state bound completes within 500 ms, measured once via the clock
    - _Requirements: 8.11_

- [x] 10. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 11. Implement the fast-check fuzzer
  - [x] 11.1 Create `src/verifier/fuzz.ts` with `fuzzProgram`
    - Validate Program and Invariant first; return `{ ok: false, errors }` without fuzzing on failure
    - Defaults: 200 runs, `maxLen` 15; generate Input_Vector sequences of length 1..`maxLen` with `fc.check(property, { seed, numRuns })`
    - Run sequences through the kernel; capture the first failing sequence's violating length inside the predicate before shrinking; read the shrunk sequence from `RunDetails.counterexample`
    - Truncate the shrunk sequence at the first violating scan and rebuild the trace with `replayTrace`
    - Never use `interruptAfterTimeLimit`, `Math.random`, or wall-clock values in results
    - _Requirements: 12.1, 12.2, 12.3, 12.4, 12.5, 12.8, 12.9, 14.3_
  - [x] 11.2 Write unit tests in `tests/verifier/fuzz.test.ts`
    - Omitted config uses 200 runs and `maxLen` 15; safe Program yields `NO_VIOLATION_FOUND` with seed and runs; invalid Program or Invariant yields `{ ok: false }`
    - _Requirements: 12.2, 12.5, 12.9_
  - [x] 11.3 Write property test for shrink monotonicity
    - **Property 45: Fuzzer shrink monotonicity**
    - **Validates: Requirements 12.3, 12.4, 12.6**
  - [x] 11.4 Write property test for the BFS minimality cross-check
    - **Property 46: Fuzzer is never shorter than BFS minimum**
    - **Validates: Requirements 12.7**
  - [x] 11.5 Write property test for fuzzer determinism
    - **Property 47: Fuzzer is deterministic**
    - **Validates: Requirements 12.1, 12.8**
  - [x] 11.6 Write property test in `tests/verifier/replay.test.ts` for replay fidelity of BFS and fuzzer traces
    - **Property 35: Replay fidelity**
    - **Validates: Requirements 9.2**
  - [x] 11.7 Write property test for replay ending in a violation for BFS and fuzzer traces
    - **Property 36: Replay ends in a violation**
    - **Validates: Requirements 8.6, 9.3**

- [x] 12. Implement the industrial presets
  - [x] 12.1 Create `src/presets/registry.ts` with `PRESET_REGISTRY`
    - Exactly three Presets in order: `dual-coil-conveyor-hazard`, `thermal-interlock-race`, `estop-timer-trap`
    - Each with faulty Program, fixed Program, Invariant, and non-empty metadata (id, title, hazard, consequence, fix)
    - Faulty and fixed Programs share the same input tags and both validate; the faulty version differs from the fixed version in the rung(s) that cause the violation
    - Design circuits so faulty yields BFS `VIOLATION` within 15 scans and fixed yields `SAFE`/`BOUNDED_SAFE` under default bounds, and fuzzing with seed 42 finds the faulty violation
    - _Requirements: 13.1, 13.2, 13.3, 13.4, 13.5, 13.6, 13.9, 13.11_
  - [x] 12.2 Write integration tests in `tests/presets/presets.test.ts`
    - One test per Preset: faulty BFS `VIOLATION` and fixed `SAFE`/`BOUNDED_SAFE` each within 500 ms, faulty trace length 1–15, replay validity, `fuzzProgram` seed 42 yields `VIOLATION` (faulty) and `NO_VIOLATION_FOUND` (fixed); registry ids and order
    - _Requirements: 13.1, 13.2, 13.7, 13.8, 13.9, 13.10, 15.5_
  - [x] 12.3 Write property test for preset validity and shared inputs
    - **Property 48: Preset faulty/fixed validity and shared inputs**
    - **Validates: Requirements 13.6**
  - [x] 12.4 Write property test for preset blame
    - **Property 49: Preset blame names a differing rung**
    - **Validates: Requirements 13.11**

- [x] 13. Wire public modules and enforce purity
  - [x] 13.1 Create barrel exports `src/plc/index.ts`, `src/verifier/index.ts`, and `src/presets/index.ts`
    - Export the public API: types, `validateProgram`, `createInitialState`, `enumerateInputVectors`, `stepScanCycle`, `serializeProgram`, `deserializeProgram`, `circuitDigest`, `sha256Hex`, invariant functions, `verifyProgramBFS`, `DEFAULT_BOUNDS`, `replayTrace`, `analyzeBlame`, `fuzzProgram`, `defaultClock`, `PRESET_REGISTRY`
    - Keep `src/main.ts` unchanged (UI wiring is out of scope)
    - _Requirements: 14.1, 14.4_
  - [x] 13.2 Write `tests/purity.test.ts`
    - Scan every file under `src/plc/` and `src/verifier/` for `window`, `document`, `TextEncoder`, Canvas/DOM identifiers, imports from `src/crt/`, `fetch`, `XMLHttpRequest`, `http`, `Math.random`, `Date`, and `: any`/`as any`; fail on any match
    - _Requirements: 14.1, 14.2, 14.3, 14.4_

- [x] 14. Final checkpoint - Ensure all tests pass
  - Run `npm test` (`vitest run`) and `tsc --noEmit`; ensure all tests pass with zero type errors, ask the user if questions arise.
  - _Requirements: 14.4, 15.6_

## Notes

- Tasks marked with `*` are optional and can be skipped for a faster MVP. Requirements 15.1, 15.2, 15.4, and 15.5 are satisfied only when those test tasks are completed.
- Task 3.2 (`tests/arbitraries.ts`) is not optional because Requirement 15.3 requires it and most property tests depend on it.
- Every property test runs at least 100 iterations with a fixed seed and carries the tag comment `Feature: plc-verifier, Property {number}: {property text}`.
- Property tests should use the compiled kernel or small bounds where possible to keep the whole suite near 5 seconds.
- Each task references specific requirements for traceability; checkpoints keep validation incremental.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "1.2"] },
    { "id": 1, "tasks": ["2.1", "3.1"] },
    { "id": 2, "tasks": ["2.2", "3.2", "4.1", "5.1"] },
    { "id": 3, "tasks": ["3.3", "4.2"] },
    { "id": 4, "tasks": ["3.4", "4.3", "5.2"] },
    { "id": 5, "tasks": ["3.5", "4.4", "5.3"] },
    { "id": 6, "tasks": ["4.5", "5.4", "5.6", "5.14", "5.15", "5.19", "5.23"] },
    { "id": 7, "tasks": ["4.6", "5.5", "5.7", "5.16", "5.20", "5.24"] },
    { "id": 8, "tasks": ["4.7", "5.8", "5.17", "5.21"] },
    { "id": 9, "tasks": ["5.9", "5.18", "5.22"] },
    { "id": 10, "tasks": ["5.10"] },
    { "id": 11, "tasks": ["5.11"] },
    { "id": 12, "tasks": ["5.12"] },
    { "id": 13, "tasks": ["5.13"] },
    { "id": 14, "tasks": ["6"] },
    { "id": 15, "tasks": ["7.1", "8.1", "8.2"] },
    { "id": 16, "tasks": ["7.2", "8.3", "9.1"] },
    { "id": 17, "tasks": ["8.4", "9.2"] },
    { "id": 18, "tasks": ["8.5", "9.3"] },
    { "id": 19, "tasks": ["8.6", "9.4", "9.10", "9.12", "9.19", "9.20"] },
    { "id": 20, "tasks": ["8.7", "9.5", "9.11", "9.13"] },
    { "id": 21, "tasks": ["9.6", "9.14"] },
    { "id": 22, "tasks": ["9.7", "9.15"] },
    { "id": 23, "tasks": ["9.8", "9.16"] },
    { "id": 24, "tasks": ["9.9", "9.17"] },
    { "id": 25, "tasks": ["9.18"] },
    { "id": 26, "tasks": ["10"] },
    { "id": 27, "tasks": ["11.1", "12.1"] },
    { "id": 28, "tasks": ["11.2", "11.6", "12.2", "13.1"] },
    { "id": 29, "tasks": ["11.3", "11.7", "12.3", "13.2"] },
    { "id": 30, "tasks": ["11.4", "12.4"] },
    { "id": 31, "tasks": ["11.5"] },
    { "id": 32, "tasks": ["14"] }
  ]
}
```
