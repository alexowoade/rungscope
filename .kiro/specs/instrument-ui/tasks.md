# Implementation Plan: instrument-ui

## Overview

This plan wires the frozen RungScope engine (`src/plc/`, `src/verifier/`, `src/presets/`) to a
single-viewport 1970s-bench-instrument UI, built bottom-up: shared pure palette/sizing helpers
first, then the `Session_Controller` and `Timeline_Controller` pure reducers, then the remaining
pure layout/formatter modules (`Ladder_Layout`, `Waveform_Layout`, `Plain_English_Describer`,
`Plant_Mapping`, `Receipt_Formatter`, `decideAudioCue`, `computeProofDelta`), then the Fuzz Web
Worker protocol and client, then the impure Canvas/Audio renderers, then the DOM panels, then
`app.ts`/`main.ts` wiring, and finally the static purity/determinism guard and end-to-end
regression tests. No file under `src/plc/`, `src/verifier/`, `src/presets/`, or the
`plc-verifier` spec is touched by any task in this plan (Requirement 18.1). Every implementation
step is followed immediately by the property and unit tests that lock it in.

## Tasks

- [x] 1. Shared pure utilities and scaffolding
  - [x] 1.1 Create `src/ui/`, `src/crt/`, `src/workers/` structure; implement `src/ui/palette.ts` and `src/ui/canvasSizing.ts`
    - `PALETTE` with the literal hex values of Requirement 1.5
    - `backingStoreSize(cssWidth, cssHeight, dpr)` returning `{ widthPx, heightPx }`
    - _Requirements: 1.5, 1.6, 6.12, 9.1_
  - [x] 1.2 Write property test for the canvas backing-store sizing formula in `tests/ui/canvasSizing.test.ts`
    - **Property 35: Canvas backing-store sizing formula**
    - **Validates: Requirements 6.12, 9.1**
  - [x] 1.3 Write a unit test in `tests/ui/assets.test.ts` asserting `index.html` and `src/style.css` reference no external origin
    - _Requirements: 1.7_

- [x] 2. Session_Controller — state types, initial state, preset selection, fix toggle
  - [x] 2.1 Create `src/ui/session.ts` with `SessionState`, `ActiveTimeline`, `FuzzTelemetry`, `SessionCommand`, `createInitialSessionState`, and `applySessionCommand` handling for `SELECT_PRESET` and `TOGGLE_FIX`
    - `SELECT_PRESET` sets `variant` to `FAULTY`, `activeTimeline` to source `NONE`, clears `fuzzTelemetry` to `IDLE`, clears `proofDelta`, and cancels an in-progress fuzz run by invalidating its `requestId`
    - `TOGGLE_FIX` flips `variant` and also cancels an in-progress fuzz run (the replay/restore and Proof_Delta behavior is added in Task 5)
    - _Requirements: 2.2, 2.3, 2.4, 2.5, 2.8, 13.8_
  - [x] 2.2 Write a unit test for the fixed startup scenario in `tests/ui/session.test.ts`
    - `createInitialSessionState` selects the first Preset, `FAULTY`, source `NONE`, T=0
    - _Requirements: 1.2_
  - [x] 2.3 Write property test for preset selection reset
    - **Property 1: Preset selection resets derived session state**
    - **Validates: Requirements 2.2, 13.8**
  - [x] 2.4 Write property test for fuzz cancellation on preset/variant change
    - **Property 2: Changing preset or variant cancels an in-progress fuzz run**
    - **Validates: Requirements 2.3, 2.8**
  - [x] 2.5 Write property test for the fix toggle
    - **Property 3: Fix toggle flips the Variant**
    - **Validates: Requirements 2.4, 2.5**

- [x] 3. Session_Controller — BFS verify handling
  - [x] 3.1 Add `RUN_VERIFY` to `applySessionCommand` in `src/ui/session.ts`
    - Calls `verifyProgramBFS(activeProgram, invariant, DEFAULT_BOUNDS)`; on success stores `{receipt, trace, blame}` keyed by `` `${presetId}:${variant}` ``; on Verdict `VIOLATION` with Variant `FAULTY`, sets `activeTimeline` to the trace with source `BFS` and records the finding in `lastFaultyFindings`; on `SAFE`/`BOUNDED_SAFE`, leaves `activeTimeline` unchanged; on `ok: false` or a thrown error, sets `lastVerifyError` and leaves `activeTimeline`/`results` unchanged
    - _Requirements: 4.1, 4.4, 4.5, 4.6, 4.7, 4.8_
  - [x] 3.2 Write property test for applying the BFS result
    - **Property 6: Verify applies the BFS result consistently**
    - **Validates: Requirements 4.1, 4.4, 4.5**
  - [x] 3.3 Write property test for invalid Verify input
    - **Property 8: Invalid Verify input leaves session state unchanged**
    - **Validates: Requirements 4.6**
  - [x] 3.4 Write property test for per-preset/variant result persistence
    - **Property 9: Verification results persist per preset and variant across switches**
    - **Validates: Requirements 4.8**
  - [x] 3.5 Write a unit test for the thrown-error path in `tests/ui/session.test.ts`
    - Use a test-only seam (substituted bounds) to force `verifyProgramBFS` to throw and assert `lastVerifyError.kind === 'THROWN'` with `activeTimeline`/`results` unchanged
    - _Requirements: 4.7_

- [x] 4. proofDelta.ts — pure Proof_Delta computation
  - [x] 4.1 Create `src/ui/proofDelta.ts` with `VariantSummary`, `ReplayOutcome`, `ProofDelta`, `computeProofDelta`, and `proofDeltaHeading`
    - `computeProofDelta(faultyResult, fixedResult, replayTimeline, invariant)` is pure, reads no clock and no randomness
    - `proofDeltaHeading` returns "FIX HOLDS" in phosphor green or "FIX FAILS" in `#ff3b30` per Requirement 13.4/13.6
    - _Requirements: 13.2, 13.3, 13.4, 13.5, 13.6, 13.9, 13.10_
  - [x] 4.2 Write property test for the Proof Delta banner heading
    - **Property 18: Proof Delta banner heading follows the verdict and replay combination**
    - **Validates: Requirements 13.3, 13.4, 13.5, 13.6**
  - [x] 4.3 Write property test for Proof Delta determinism
    - **Property 19: Proof Delta is deterministic**
    - **Validates: Requirements 13.10**

- [x] 5. Session_Controller — timeline sourcing via replay/restore and Proof_Delta wiring
  - [x] 5.1 Add `lastFaultyFindings` tracking and the full `TOGGLE_FIX` timeline-sourcing rule to `src/ui/session.ts`
    - `TOGGLE_FIX` to `FIXED`: if a faulty finding is remembered for the Active_Preset, set `activeTimeline` to `replayTrace(preset.fixed, inputs)` with source `FIXED_REPLAY`; otherwise run `verifyProgramBFS` on `preset.faulty` first, record the finding on `VIOLATION`, then apply the same rule; then ensure both Variants have a `StoredVerificationResult` (running `verifyProgramBFS` with `DEFAULT_BOUNDS` for whichever is missing) and set `proofDelta` via `computeProofDelta`
    - `TOGGLE_FIX` to `FAULTY`: restore the remembered finding's trace with its original source, or leave the timeline at `NONE`
    - `lastFaultyFindings` follows last-write-wins per preset and is never cleared by `SELECT_PRESET`/`TOGGLE_FIX`
    - _Requirements: 11.1, 11.3, 11.4, 11.5, 11.6, 11.7, 11.8, 13.1_
  - [x] 5.2 Write property test for timeline sourcing of NONE and FUZZ results
    - **Property 10: Active timeline sourcing for NONE, FUZZ, and FIXED results**
    - **Validates: Requirements 11.1, 11.3, 11.4**
  - [x] 5.3 Write property test for variant-toggle timeline sourcing
    - **Property 11: Variant toggle sources the timeline via replay or restoration**
    - **Validates: Requirements 11.5, 11.6, 11.7**
  - [x] 5.4 Write property test for last-faulty-finding last-write-wins
    - **Property 12: Last faulty finding per preset follows last-write-wins**
    - **Validates: Requirements 11.8**
  - [x] 5.5 Write property test for stimulus-equivalence using the three real Presets
    - **Property 13: Stimulus-equivalence between faulty and fixed replay**
    - **Validates: Requirements 11.10**
  - [x] 5.6 Write property test for well-formed Proof_Delta computation on toggle
    - **Property 17: Toggling to FIXED computes a well-formed Proof_Delta**
    - **Validates: Requirements 13.1, 13.2**

- [x] 6. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 7. Session_Controller — Blame readout selectors
  - [x] 7.1 Add blame-derivation selectors to `src/ui/session.ts`
    - `BFS`-sourced timelines use the stored result's `blame`; `FUZZ`-sourced timelines compute `analyzeBlame(trace, invariant)`; `NONE` and non-violating `FIXED_REPLAY` timelines produce the fixed informational texts of Requirements 12.4/12.5
    - _Requirements: 12.2, 12.3_
  - [x] 7.2 Write property test for blame readout pass-through
    - **Property 14: Blame readout is a faithful pass-through**
    - **Validates: Requirements 12.1, 12.6**
  - [x] 7.3 Write property test for blame-source selection
    - **Property 15: Blame source selection matches the Active_Timeline source**
    - **Validates: Requirements 12.2, 12.3**
  - [x] 7.4 Write property test for the non-violating replay text
    - **Property 16: Non-violating replay text names the invariant and length**
    - **Validates: Requirements 12.5**

- [x] 8. Session_Controller — fuzz protocol command handling
  - [x] 8.1 Add `FUZZ_SEED`, `buildFuzzRequest`, `BEGIN_FUZZ`, `FUZZ_RESULT`, `FUZZ_FAILURE`, and `FUZZ_TICK` to `src/ui/session.ts`
    - `buildFuzzRequest` returns `{ program, invariant, config: { seed: 42, runs: DEFAULT_FUZZ_RUNS, maxLen: DEFAULT_FUZZ_MAX_LEN } }`; `BEGIN_FUZZ` sets `fuzzTelemetry.status` to `RUNNING` with the given `requestId`/`nowMs`; `FUZZ_RESULT`/`FUZZ_FAILURE` whose `requestId` is not the current one are no-ops; a `FuzzErrorResult` records its validation errors
    - _Requirements: 14.4, 14.5, 14.8, 14.10, 15.2, 15.4, 15.9_
  - [x] 8.2 Write property test for fuzz request construction and the RUNNING transition
    - **Property 20: Fuzz request construction and RUNNING transition**
    - **Validates: Requirements 14.4**
  - [x] 8.3 Write property test for stale-response discarding
    - **Property 21: Stale fuzz responses are discarded**
    - **Validates: Requirements 14.5**
  - [x] 8.4 Write property test for fuzz error surfacing
    - **Property 22: Fuzz error surfaces set ERROR and show the error content**
    - **Validates: Requirements 14.8, 14.10**
  - [x] 8.5 Write property test for telemetry fields per outcome
    - **Property 24: Fuzz result stores the correct telemetry fields per outcome**
    - **Validates: Requirements 15.2, 15.4**
  - [x] 8.6 Write property test for elapsed-time computation
    - **Property 26: Elapsed fuzz time is two clock readings apart**
    - **Validates: Requirements 15.9**

- [x] 9. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 10. Session_Controller — Bezel/Digest/Diagnostic/Fuzz-readout/Export selectors
  - [x] 10.1 Add pure derived-state selectors to `src/ui/session.ts`
    - `bezelText(preset, variant)`, `digestBadgeText(program, variant)`, `isFuzzButtonDisabled(status)`, `fuzzTelemetryText(telemetry)`, `isExportDisabled(state)`, `diagnosticSummary(receipt)`
    - _Requirements: 2.9, 3.1, 3.2, 3.3, 3.4, 4.2, 4.3, 14.7, 15.1, 15.3, 15.5, 15.6, 17.2_
  - [x] 10.2 Write property test for bezel text
    - **Property 4: Bezel text matches the active preset's metadata**
    - **Validates: Requirements 2.9**
  - [x] 10.3 Write property test for the digest badge
    - **Property 5: Digest badge always reflects the active program**
    - **Validates: Requirements 3.1, 3.2, 3.3, 3.4**
  - [x] 10.4 Write property test for the diagnostic strip formatter
    - **Property 7: Diagnostic strip formatter faithfully reports a receipt**
    - **Validates: Requirements 4.2, 4.3**
  - [x] 10.5 Write property test for fuzz button enablement and telemetry text
    - **Property 23: Fuzz button enablement and telemetry readout formatter**
    - **Validates: Requirements 14.7, 15.1, 15.3, 15.5, 15.6**
  - [x] 10.6 Write property test for fuzz telemetry determinism using the real `fuzzProgram` with a fixed seed
    - **Property 25: Fuzz telemetry determinism**
    - **Validates: Requirements 15.8**

- [x] 11. Session_Controller — thin stateful wrapper class
  - [x] 11.1 Add the `SessionController` class to `src/ui/session.ts`
    - `getState`, `subscribe`, `dispatch` (delegating to `applySessionCommand`), `buildFuzzRequest`
    - _Requirements: 19.1_
  - [x] 11.2 Write a unit test for `SessionController` wiring in `tests/ui/session.test.ts`
    - Subscribers are notified after `dispatch`; `dispatch` results equal calling `applySessionCommand` directly
    - _Requirements: 19.1_

- [x] 12. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 13. Timeline_Controller
  - [x] 13.1 Create `src/ui/timeline.ts` with `TimelineState`, `TimelineCommand`, `createTimelineState`, `applyTimelineCommand`, and `scrubColumnFromX`
    - `PLAYBACK_PERIOD_MS = 250`; commands `REPLACE`, `STEP_FORWARD`, `STEP_BACK`, `PLAY`, `PAUSE`, `SCRUB`, `TICK`
    - _Requirements: 10.2, 10.3, 10.4, 10.5, 10.6, 10.7, 10.8, 10.9, 10.10, 10.11, 10.15, 10.16, 10.17, 10.18_
  - [x] 13.2 Write property test for the bounds invariant
    - **Property 46: Timeline bounds invariant**
    - **Validates: Requirements 10.2**
  - [x] 13.3 Write property test for the step round-trip
    - **Property 47: Step round-trip**
    - **Validates: Requirements 10.17**
  - [x] 13.4 Write property test for discrete command semantics
    - **Property 48: Discrete command semantics**
    - **Validates: Requirements 10.3, 10.4, 10.5, 10.6, 10.7, 10.10, 10.15**
  - [x] 13.5 Write property test for tick advancement
    - **Property 49: Tick advances deterministically and stops at the end**
    - **Validates: Requirements 10.8, 10.9**
  - [x] 13.6 Write property test for the click-to-scrub coordinate formula
    - **Property 50: Click-to-scrub coordinate formula**
    - **Validates: Requirements 10.11**
  - [x] 13.7 Write property test for timeline replacement
    - **Property 51: Timeline replacement resets cycle and playing**
    - **Validates: Requirements 10.16**
  - [x] 13.8 Add the `TimelineController` class to `src/ui/timeline.ts`
    - `getState`, `subscribe`, `dispatch` (delegating to `applyTimelineCommand`)
    - _Requirements: 19.2_
  - [x] 13.9 Write a unit test for `TimelineController` wiring in `tests/ui/timeline.test.ts`
    - _Requirements: 19.2_

- [x] 14. plantMapping.ts — Plant_Mapping
  - [x] 14.1 Create `src/ui/plantMapping.ts` with `PLANT_MAPPINGS`, `plantLabelFor`, `plantIndicatorStates`, `isViolatingCycle`, and a Hazard_Banner text helper
    - One mapping per Preset id naming "Safety Gate"/"Conveyor Motor" (conveyor), "Over-Temp Sensor"/"Heater"/"Flow Valve" (thermal), "E-Stop" and a motor indicator (e-stop), covering every tag of `invariantTagRefs(preset.invariant)`
    - _Requirements: 5.1, 5.2, 5.3, 5.4, 5.6, 5.9_
  - [x] 14.2 Write a unit test asserting required indicator names and `invariantTagRefs` coverage for each Preset
    - _Requirements: 5.2, 5.3_
  - [x] 14.3 Write property test for the plant indicator formatter
    - **Property 27: Plant indicator formatter reflects state and conveys it as text**
    - **Validates: Requirements 5.1, 5.4, 5.6, 5.9**
  - [x] 14.4 Write property test for danger-iff-violation
    - **Property 28: Danger-iff-violation**
    - **Validates: Requirements 5.5, 5.6, 5.7, 5.8**

- [x] 15. plainEnglish.ts — Plain_English_Describer
  - [x] 15.1 Create `src/ui/plainEnglish.ts` with `describeContact`, `describeOutput`, `tagLabel`, `timerStatusLabel`, and `describeTooltip`
    - _Requirements: 8.1, 8.2, 8.3, 8.4_
  - [x] 15.2 Write property test for describer correctness, totality, and determinism
    - **Property 40: Plain_English_Describer correctness, totality, and determinism**
    - **Validates: Requirements 8.1, 8.2, 8.3, 8.6**
  - [x] 15.3 Write property test for tooltip assembly
    - **Property 41: Tooltip content assembly**
    - **Validates: Requirements 8.4**
  - [x] 15.4 Write unit tests covering all six opcodes (`XIC`, `XIO`, `OTE`, `OTL`, `OTU`, `TON`) and all three Timer status bits (`EN`, `TT`, `DN`)
    - _Requirements: 19.6_

- [x] 16. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 17. ladderLayout.ts — Ladder_Layout
  - [x] 17.1 Create `src/ui/ladderLayout.ts` with `SymbolBox`, `WireSegment`, `RungGeometry`, `LadderLayout`, `computeLadderLayout`, `mnemonicFor`, and a `timerBoxText` helper
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 6.7, 6.8, 6.9, 6.10, 7.7_
  - [x] 17.2 Write property test for layout ordering
    - **Property 29: Ladder layout ordering**
    - **Validates: Requirements 6.1, 6.2, 6.3**
  - [x] 17.3 Write property test for mnemonic and TON ACC/PRE text
    - **Property 30: Mnemonic and TON ACC/PRE text correctness**
    - **Validates: Requirements 6.4, 6.5, 7.7**
  - [x] 17.4 Write property test for required labels
    - **Property 31: Every symbol and rung header carries required labels**
    - **Validates: Requirements 6.6, 6.7**
  - [x] 17.5 Write property test for completeness and non-overlap
    - **Property 32: Ladder layout completeness and non-overlap**
    - **Validates: Requirements 6.8**
  - [x] 17.6 Write property test for contact order against real `RungTraceEntry` values from the three Presets plus generated Programs
    - **Property 33: Contact order matches the engine's trace order**
    - **Validates: Requirements 6.9**
  - [x] 17.7 Write property test for `computeLadderLayout` determinism
    - **Property 34: Pure layout determinism (Ladder_Layout half)**
    - **Validates: Requirements 6.10**

- [x] 18. waveformLayout.ts — Waveform_Layout
  - [x] 18.1 Create `src/crt/waveformLayout.ts` with `Channel`, `WaveformLayout`, `computeWaveformLayout`, `playheadX`, `firstViolatingCycle`, `faultCursorX`, and `columnWidthFor`
    - _Requirements: 9.4, 9.5, 9.6, 9.9, 9.10, 9.13, 9.14, 9.15_
  - [x] 18.2 Write property test for channel order and value sourcing
    - **Property 42: Waveform channel order and value sourcing**
    - **Validates: Requirements 9.4, 9.6**
  - [x] 18.3 Write property test for polyline shape and bounds
    - **Property 43: Waveform polyline shape and bounds**
    - **Validates: Requirements 9.5, 9.13**
  - [x] 18.4 Write property test for playhead and fault cursor positions
    - **Property 44: Playhead and fault cursor column positions**
    - **Validates: Requirements 9.9, 9.10**
  - [x] 18.5 Write property test for column width fit over N=0..15
    - **Property 45: Column width fits the plot for every timeline length up to 15**
    - **Validates: Requirements 9.15**
  - [x] 18.6 Write property test for `computeWaveformLayout` determinism
    - **Property 34: Pure layout determinism (Waveform_Layout half)**
    - **Validates: Requirements 9.14**

- [x] 19. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 20. receiptFormatter.ts — Receipt_Formatter
  - [x] 20.1 Create `src/ui/receiptFormatter.ts` with `ExportedReceipt`, `buildExportedReceipt`, `formatReceiptJson`, `parseReceiptJson`, `formatReceiptMarkdown`, and `receiptFileBaseName`
    - _Requirements: 17.3, 17.4, 17.5, 17.6, 17.7, 17.8, 17.9, 17.11, 17.13_
  - [x] 20.2 Write property test for export enablement and receipt shape
    - **Property 54: Export enablement and receipt shape**
    - **Validates: Requirements 17.2, 17.3, 17.4, 17.5, 17.6**
  - [x] 20.3 Write property test for exact JSON formatting
    - **Property 55: JSON formatting is exact**
    - **Validates: Requirements 17.7**
  - [x] 20.4 Write property test for Markdown structure
    - **Property 56: Markdown structure is present**
    - **Validates: Requirements 17.8**
  - [x] 20.5 Write property test for the receipt round-trip
    - **Property 57: Receipt round-trip**
    - **Validates: Requirements 17.10**
  - [x] 20.6 Write property test for malformed-input parsing
    - **Property 58: Receipt parsing never throws on malformed input**
    - **Validates: Requirements 17.11**
  - [x] 20.7 Write property test for deterministic, timestamp-free formatting
    - **Property 59: Receipt formatting is deterministic and timestamp-free**
    - **Validates: Requirements 17.12**
  - [x] 20.8 Write property test for file naming
    - **Property 60: Receipt file naming**
    - **Validates: Requirements 17.13**
  - [x] 20.9 Write property test for end-to-end receipt determinism across two parallel `SessionController`s
    - **Property 61: End-to-end receipt determinism**
    - **Validates: Requirements 18.7**

- [x] 21. audioCue.ts — decideAudioCue
  - [x] 21.1 Create `src/ui/audioCue.ts` with `decideAudioCue` and `muteLabel`
    - _Requirements: 16.4_
  - [x] 21.2 Write property test for `decideAudioCue` correctness
    - **Property 52: `decideAudioCue` correctness**
    - **Validates: Requirements 16.2, 16.5, 16.6, 16.7**

- [x] 22. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 23. Fuzz_Protocol types
  - [x] 23.1 Create `src/workers/protocol.ts` with `FuzzRequestMessage`, `FuzzStartedMessage`, `FuzzResultMessage`, `FuzzFailureMessage`, and `FuzzResponseMessage`
    - _Requirements: 14.3_

- [x] 24. Fuzz_Worker
  - [x] 24.1 Create `src/workers/fuzzWorker.ts`
    - On a `FuzzRequestMessage`, post `started`, run `fuzzProgram` synchronously, and post `result`, or catch a thrown error and post `failure`; type the Worker global scope with a local `/// <reference lib="webworker" />` confined to this file so the project-wide `tsconfig.json` `lib` list is untouched; the only module outside tests importing `fuzzProgram`
    - _Requirements: 14.1, 14.2, 14.11_
  - [x] 24.2 Write a unit test in `tests/workers/fuzzWorker.test.ts` using a simulated `self`/`postMessage` harness
    - Asserts the `started` → `result`/`failure` message sequence and the exact protocol shapes
    - _Requirements: 14.1, 14.2, 14.3_

- [x] 25. Fuzz_Client
  - [x] 25.1 Create `src/ui/fuzzClient.ts` with the `FuzzClient` class (`supported`, `post`, `cancel`)
    - Discards responses whose `requestId` is not the latest; wraps `new Worker(...)` construction in `try/catch` to set `supported`; `cancel()` terminates the Worker and clears it for the next request
    - _Requirements: 14.5, 14.6, 14.9_
  - [x] 25.2 Write unit tests in `tests/ui/fuzzClient.test.ts` using a fake Worker
    - Request posting, stale-response discarding, cancellation, `failure` responses, and the unsupported-Worker case
    - _Requirements: 14.5, 14.6, 14.9, 19.9_

- [x] 26. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 27. ladderRenderer.ts — Ladder_Renderer
  - [x] 27.1 Create `src/ui/ladderRenderer.ts` with the pure helpers `contactColor`, `wireIsPowered`, `railColor`, `outputColor`, `isBlamedRung`, `isBlamedContact`, `accessibleSummary`, `snapshotForCycle`, plus `drawLadder` and `hitTestSymbolBox`
    - _Requirements: 7.1, 7.3, 7.4, 7.5, 7.6, 7.8, 7.9, 7.11_
  - [x] 27.2 Write property test for trace-step selection
    - **Property 36: Selected cycle reads the correct trace step**
    - **Validates: Requirements 7.1**
  - [x] 27.3 Write property test for energization color mapping
    - **Property 37: Energization color mapping**
    - **Validates: Requirements 7.3, 7.4, 7.5, 7.6**
  - [x] 27.4 Write property test for blame highlighting
    - **Property 38: Blame highlighting marks exactly the named rungs and contacts**
    - **Validates: Requirements 7.8, 7.9**
  - [x] 27.5 Write property test for the accessible summary
    - **Property 39: Accessible ladder summary content**
    - **Validates: Requirements 7.11**
  - [x] 27.6 Write unit tests for `drawLadder` and hover wiring
    - T=0 draws every element de-energized with `ACC=0`; a Selected_Cycle change redraws before the next animation frame; a missing 2D context renders a named fallback message and leaves other regions operational; hover shows/hides the Ladder_Tooltip
    - _Requirements: 7.2, 7.10, 1.9, 8.4, 8.5_

- [x] 28. crt/renderer.ts — CRT_Renderer
  - [x] 28.1 Create `src/crt/renderer.ts` drawing the graticule, Channel polylines, scanlines, Playhead, Fault_Cursor, and sweep head, using `backingStoreSize`, `PALETTE`, and `computeWaveformLayout`, scheduled with `requestAnimationFrame`
    - _Requirements: 9.1, 9.2, 9.3, 9.7, 9.8, 9.11, 9.12_
  - [x] 28.2 Write unit tests for sizing, redraw-on-resize, and scheduling
    - Backing store resizes and redraws on CSS size/DPR change; graticule divisions, polyline color/glow, and scanline alpha; brighter sweep head while playing; redraw scheduling continues while `Fuzz_Telemetry.status === 'RUNNING'`; all N+1 columns fit without horizontal scroll for every N in 0..15; missing 2D context renders a named fallback message
    - _Requirements: 9.1, 9.2, 9.3, 9.7, 9.8, 9.11, 9.12, 9.15, 1.9_

- [x] 29. audioEngine.ts — Audio_Engine
  - [x] 29.1 Create `src/ui/audioEngine.ts` with the `AudioEngine` class (`available`, `unmute`, `mute`, `playCue`)
    - Synthesizes both cues from oscillator/gain nodes with zero audio asset files; `unmute` creates or resumes the `AudioContext`
    - _Requirements: 16.3, 16.10_
  - [x] 29.2 Write property test for synthesis parameter bounds against a fake Web Audio graph
    - **Property 53: Audio cue synthesis parameter bounds**
    - **Validates: Requirements 16.8, 16.9**
  - [x] 29.3 Write unit tests for muted startup and the unavailable-constructor case
    - No `AudioContext` created before `unmute`; `available` is `false` and output stays disabled when no `AudioContext` constructor exists
    - _Requirements: 16.1, 16.11_

- [x] 30. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 31. Bezel_Bar, Plant_Panel, Diagnostic_Strip DOM panels
  - [x] 31.1 Create `src/ui/bezel.ts`
    - Preset_Selector, Verify_Button, Fuzz_Button, Fix_Toggle, Export_Buttons, Mute_Toggle, Digest_Badge, wired to the `session.ts` selectors; downloads via a Blob object URL with its media type, revoking the URL after download starts
    - _Requirements: 2.1, 2.6, 2.7, 16.2, 17.1, 17.14_
  - [x] 31.2 Create `src/ui/plantPanel.ts`
    - Renders one row per `plantIndicatorStates` entry and the Hazard_Banner text, wired to `plantMapping.ts`
    - _Requirements: 5.1, 5.5, 5.6, 5.7, 5.9_
  - [x] 31.3 Create `src/ui/diagnosticStrip.ts`
    - Blame_Readout, Proof_Delta_Banner (hidden while `FAULTY`), Fuzz_Telemetry_Readout, wired to `session.ts` selectors and `proofDelta.ts`
    - _Requirements: 12.4, 12.7, 13.7_
  - [x] 31.4 Write jsdom unit tests across `tests/ui/bezel.test.ts`, `tests/ui/plantPanel.test.ts`, and `tests/ui/diagnosticStrip.test.ts`
    - Preset list order/labels; Fix_Toggle label swap; hazard/fix metadata text; Export_Buttons labels and disabled state; Mute_Toggle text and `aria-pressed`, disabled with "Audio unavailable" title when unsupported; `AudioContext` created/resumed inside the Mute_Toggle click handler; Digest_Badge tooltip and accessible name; Blame_Readout red border while violating; Proof_Delta_Banner visibility while `FAULTY`; download via Blob object URL
    - _Requirements: 2.1, 2.6, 2.7, 3.2, 12.4, 12.7, 13.7, 16.2, 16.3, 16.11, 17.1, 17.14_

- [x] 32. keyboard.ts
  - [x] 32.1 Create `src/ui/keyboard.ts` with `isTextEntryFocused` and `wireArrowKeys`
    - _Requirements: 10.12, 10.13, 10.14_
  - [x] 32.2 Write unit tests in `tests/ui/keyboard.test.ts`
    - Right/Left Arrow dispatch Step Forward/Step Back and suppress the browser default; arrow keys are left to the focused element while focus is in a select, text input, or textarea
    - _Requirements: 10.12, 10.13, 10.14_

- [x] 33. src/style.css
  - [x] 33.1 Implement the instrument shell layout in `src/style.css`
    - Five regions, no page-level scrollbar at or above the Reference_Viewport, vertical page scroll below it, Ladder_Panel internal vertical scroll, and the palette hex values matching `src/ui/palette.ts`
    - _Requirements: 1.3, 1.4, 1.5, 6.11_
  - [x] 33.2 Write a unit test in `tests/ui/styleGuard.test.ts`
    - Scans `src/style.css` for the declared palette hex values and the viewport breakpoint
    - _Requirements: 1.5_

- [x] 34. app.ts — mountInstrument wiring
  - [x] 34.1 Create `src/ui/app.ts` with `mountInstrument(root: HTMLElement): void`
    - Constructs `SessionController`, `TimelineController`, `FuzzClient`, `AudioEngine`; subscribes each panel; issues a `REPLACE` Timeline command on every `SessionState.activeTimeline` identity change; wraps each panel's mount call so a canvas failure in one panel does not stop the others; calls `FuzzClient.cancel()` from the same command path as `SELECT_PRESET`/`TOGGLE_FIX`; disables the Fuzz_Button and shows "Fuzzing unavailable: module Web Workers are not supported" when `FuzzClient.supported` is `false`
    - _Requirements: 1.1, 14.6, 14.9_
  - [x] 34.2 Write jsdom unit tests in `tests/ui/app.test.ts`
    - Mounting populates all five regions; a missing 2D context in one panel leaves the other regions operational; the Cycle_Scrubber and CRT_Renderer keep processing while `Fuzz_Telemetry.status === 'RUNNING'`; a CRT_Panel click sets the Selected_Cycle via `scrubColumnFromX`; the Cycle_Scrubber shows "T = t / N"
    - _Requirements: 1.1, 9.2, 10.1, 14.12_

- [x] 35. main.ts — bootstrap
  - [x] 35.1 Rewrite `src/main.ts` to look up `#app`, throw naming `#app` when missing, and call `mountInstrument`
    - _Requirements: 1.8_
  - [x] 35.2 Write a unit test in `tests/ui/main.test.ts`
    - A missing `#app` throws an `Error` whose message names `#app`; a present `#app` mounts without throwing
    - _Requirements: 1.8_

- [x] 36. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 37. Static purity and determinism guard for the new UI code
  - [x] 37.1 Create `tests/ui/purity.test.ts` extending the `tests/purity.test.ts` lexing technique
    - No DOM identifiers in `session.ts`, `timeline.ts`, `ladderLayout.ts`, `plainEnglish.ts`, `plantMapping.ts`, `receiptFormatter.ts`, `audioCue.ts`, `proofDelta.ts`, `src/crt/waveformLayout.ts` (Requirement 18.3); the Engine_API is imported only via `src/plc/index.ts`, `src/verifier/index.ts`, `src/presets/index.ts` across `src/main.ts`, `src/ui/`, `src/crt/`, `src/workers/` (Requirement 18.2); `fuzzProgram` is imported only inside `src/workers/fuzzWorker.ts` or test files (Requirements 14.2, 14.11); no `Math.random`/`Date.now` (Requirement 18.4); no `fetch`/`XMLHttpRequest`/`WebSocket`/`EventSource`/`sendBeacon` (Requirement 18.5); no `any`/`as any`/`@ts-ignore`/`@ts-nocheck` (Requirement 18.6); `src/ui/session.ts` imports no `../plc/scan` (Requirement 11.9)
    - _Requirements: 11.9, 14.2, 14.11, 18.2, 18.3, 18.4, 18.5, 18.6, 19.10_
  - [x] 37.2 Write a unit test in `tests/ui/packageConfig.test.ts` asserting `package.json` `dependencies` contains only `fast-check`
    - _Requirements: 1.6_

- [x] 38. End-to-end per-preset Session_Controller regression tests
  - [x] 38.1 Write, in `tests/ui/presetRegression.test.ts`, one end-to-end test per Preset
    - Run `RUN_VERIFY` on `FAULTY`, apply `TOGGLE_FIX`, and assert a faulty Verdict of `VIOLATION`, a fixed Verdict other than `VIOLATION`, and a replay that holds in all cycles
    - _Requirements: 19.8_

- [x] 39. Build and bundling regression test
  - [x] 39.1 Write a test in `tests/build.test.ts` that runs the project build and asserts the Fuzz_Worker is emitted as a separate chunk file referencing the worker entry
    - _Requirements: 19.13_

- [x] 40. Final checkpoint - Ensure all tests pass
  - Run `vitest run` and confirm the existing 173 tests plus every new test pass, with the new `unit` project-group tests adding under 5 seconds; run `tsc --noEmit` with zero errors; run `vite build` and confirm it completes without error; confirm `tests/purity.test.ts` still passes unmodified. Ask the user if questions arise.
  - _Requirements: 18.8, 19.11, 19.12, 19.13, 19.14_

- [x] 41. Polish: default to `thermal-interlock-race` and auto-verify on load
  - Make `thermal-interlock-race` the default preset (FAULTY variant) at startup, and run BFS Verify automatically in `mountInstrument` (after the panels are built) so the CRT waveforms, energized ladder rails, blamed rung R5 and the DANGER banner show without a click. Do not change `createInitialSessionState(registry)` semantics for other callers unless needed; prefer an explicit default preset id option (e.g. `DEFAULT_PRESET_ID`) plus a startup `SELECT_PRESET` and `RUN_VERIFY` dispatch in `app.ts`. Select the violating cycle (last cycle of the counterexample) after auto-verify so DANGER is visible immediately (decide and document: selected cycle = violating cycle). Update only the UI tests whose initial-state assertions change (`tests/ui/app.test.ts`, `tests/ui/session.test.ts` fixed-startup test if the initial state changes).
  - _Requirements: 1.2, 4.1, 5.5, 9.9_

- [x] 42. Polish: fix plant banner and diagnostic strip clipping at 1280x720
  - In `src/ui/plantPanel.ts` / `src/style.css`, let the DANGER banner heading and detail text wrap (no `nowrap`/ellipsis, `overflow-wrap`, `min-width: 0`, flexible row height) so it never clips mid-sentence. In `src/ui/diagnosticStrip.ts` / `src/style.css`, fix container height/overflow so every Causal Blame bullet is fully visible: panels scroll internally (`overflow-y: auto`, `min-height: 0`) and the strip's grid row gets enough height; at 1280x720 no bullet is cut at the strip edge. Keep `tests/ui/styleGuard.test.ts` guards passing (palette-only hex colors, no external URLs, scanline alpha <= 0.15, no unconditional overflow:hidden on html/body); add a style guard assertion for the new rules if sensible.
  - _Requirements: 1.3, 1.4, 5.5, 12.1_

- [x] 43. Polish: ladder boxes render full labels without ellipsis
  - In `src/ui/ladderLayout.ts` / `src/ui/ladderRenderer.ts`, size box widths from the label text (e.g. `TON Purge_Timer`, `ACC n PRE m`) or wrap/shrink-to-fit so no label is truncated with an ellipsis. Preserve layout invariants (ordering, completeness, non-overlap, determinism) and the SymbolBox/TooltipSymbolBox compatibility; keep the layout pure (no canvas measureText in `ladderLayout.ts`; use a deterministic character-width estimate). Update ladder layout/renderer tests only where geometry assertions change, and add a test that the longest preset labels (`TON Purge_Timer`) fit within their box widths.
  - _Requirements: 6.5, 6.8, 7.7_

- [x] 44. Polish: per-preset verdict regression and receipt field-name guard
  - Investigation result: all three presets already yield VIOLATION in faulty mode and SAFE in fixed mode; `dual-coil-conveyor-hazard` FAULTY is a legitimate 1-cycle counterexample (Jog_PB=1 with Guard_Closed=0 energizes the jog rung R5), so the receipt shows `exploredStates` 1 and `depthReached` 1 (BFS finds the violation on its first expansion). Add `tests/ui/presetVerdicts.test.ts` asserting, for each preset through `SessionController`: faulty RUN_VERIFY gives VIOLATION with counterexample length >= 1 and non-empty trace; toggling the fix gives a SAFE (or BOUNDED_SAFE) fixed result with `fixHolds` true. Also add a guard that the exported receipt and `VerificationReceipt` keep the field names `exploredStates`, `depthReached`, `maxDepth`, `boundHit`, `truncated` (do not rename any receipt fields).
  - _Requirements: 4.1, 13.1, 17.4_

- [x] 45. Polish checkpoint - run `npm test && npm run build`
  - Run `npm test && npm run build`; everything must pass.

## Notes

- Tasks marked with `*` are optional and can be skipped for a faster MVP; Requirement 19's test-coverage clauses are satisfied only when those test tasks are completed.
- No task in this plan creates, modifies, or deletes any file under `src/plc/`, `src/verifier/`, `src/presets/`, or the `plc-verifier` spec (Requirement 18.1); the Engine_API is consumed only through `src/plc/index.ts`, `src/verifier/index.ts`, and `src/presets/index.ts`.
- Every property test runs at least 100 iterations with a fixed seed and carries the tag comment `Feature: instrument-ui, Property {number}: {property text}`.
- Property 34 and Property 35 each validate a layout/sizing determinism or formula requirement shared by two modules; Property 34 is tested once against `computeLadderLayout` (Task 17.7) and once against `computeWaveformLayout` (Task 18.6).
- Each task references specific requirements for traceability; checkpoints keep validation incremental.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "2.1", "4.1"] },
    { "id": 1, "tasks": ["1.2", "1.3", "3.1", "4.2", "2.2"] },
    { "id": 2, "tasks": ["2.3", "4.3", "5.1"] },
    { "id": 3, "tasks": ["2.4"] },
    { "id": 4, "tasks": ["2.5"] },
    { "id": 5, "tasks": ["3.2"] },
    { "id": 6, "tasks": ["3.3"] },
    { "id": 7, "tasks": ["3.4"] },
    { "id": 8, "tasks": ["3.5"] },
    { "id": 9, "tasks": ["5.2"] },
    { "id": 10, "tasks": ["5.3"] },
    { "id": 11, "tasks": ["5.4"] },
    { "id": 12, "tasks": ["5.5"] },
    { "id": 13, "tasks": ["5.6"] },
    { "id": 14, "tasks": ["6"] },
    { "id": 15, "tasks": ["7.1"] },
    { "id": 16, "tasks": ["7.2", "8.1"] },
    { "id": 17, "tasks": ["7.3"] },
    { "id": 18, "tasks": ["7.4"] },
    { "id": 19, "tasks": ["8.2"] },
    { "id": 20, "tasks": ["8.3"] },
    { "id": 21, "tasks": ["8.4"] },
    { "id": 22, "tasks": ["8.5"] },
    { "id": 23, "tasks": ["8.6"] },
    { "id": 24, "tasks": ["9"] },
    { "id": 25, "tasks": ["10.1"] },
    { "id": 26, "tasks": ["10.2", "11.1"] },
    { "id": 27, "tasks": ["10.3"] },
    { "id": 28, "tasks": ["10.4"] },
    { "id": 29, "tasks": ["10.5"] },
    { "id": 30, "tasks": ["10.6"] },
    { "id": 31, "tasks": ["11.2"] },
    { "id": 32, "tasks": ["12"] },
    { "id": 33, "tasks": ["13.1", "14.1", "15.1"] },
    { "id": 34, "tasks": ["13.2", "14.2", "15.2"] },
    { "id": 35, "tasks": ["13.3", "14.3", "15.3"] },
    { "id": 36, "tasks": ["13.4", "14.4", "15.4"] },
    { "id": 37, "tasks": ["13.5"] },
    { "id": 38, "tasks": ["13.6"] },
    { "id": 39, "tasks": ["13.7"] },
    { "id": 40, "tasks": ["13.8"] },
    { "id": 41, "tasks": ["13.9"] },
    { "id": 42, "tasks": ["16"] },
    { "id": 43, "tasks": ["17.1", "18.1"] },
    { "id": 44, "tasks": ["17.2", "18.2"] },
    { "id": 45, "tasks": ["17.3", "18.3"] },
    { "id": 46, "tasks": ["17.4", "18.4"] },
    { "id": 47, "tasks": ["17.5", "18.5"] },
    { "id": 48, "tasks": ["17.6", "18.6"] },
    { "id": 49, "tasks": ["17.7"] },
    { "id": 50, "tasks": ["19"] },
    { "id": 51, "tasks": ["20.1", "21.1"] },
    { "id": 52, "tasks": ["20.2", "21.2"] },
    { "id": 53, "tasks": ["20.3"] },
    { "id": 54, "tasks": ["20.4"] },
    { "id": 55, "tasks": ["20.5"] },
    { "id": 56, "tasks": ["20.6"] },
    { "id": 57, "tasks": ["20.7"] },
    { "id": 58, "tasks": ["20.8"] },
    { "id": 59, "tasks": ["20.9"] },
    { "id": 60, "tasks": ["22"] },
    { "id": 61, "tasks": ["23.1"] },
    { "id": 62, "tasks": ["24.1", "25.1"] },
    { "id": 63, "tasks": ["24.2", "25.2"] },
    { "id": 64, "tasks": ["26"] },
    { "id": 65, "tasks": ["27.1", "28.1", "29.1"] },
    { "id": 66, "tasks": ["27.2", "28.2", "29.2"] },
    { "id": 67, "tasks": ["27.3", "29.3"] },
    { "id": 68, "tasks": ["27.4"] },
    { "id": 69, "tasks": ["27.5"] },
    { "id": 70, "tasks": ["27.6"] },
    { "id": 71, "tasks": ["30"] },
    { "id": 72, "tasks": ["31.1", "31.2", "31.3", "32.1", "33.1"] },
    { "id": 73, "tasks": ["31.4", "32.2", "33.2"] },
    { "id": 74, "tasks": ["34.1"] },
    { "id": 75, "tasks": ["34.2", "35.1"] },
    { "id": 76, "tasks": ["35.2"] },
    { "id": 77, "tasks": ["36"] },
    { "id": 78, "tasks": ["37.1", "37.2", "38.1", "39.1"] },
    { "id": 79, "tasks": ["40"] },
    { "id": 80, "tasks": ["41"] },
    { "id": 81, "tasks": ["42", "43"] },
    { "id": 82, "tasks": ["44"] },
    { "id": 83, "tasks": ["45"] }
  ]
}
```
