# Implementation Plan: Live Editor + FMEA

## Overview

Implementation is TypeScript (`strict`, no `any`), Vite vanilla-ts, `vitest` + `fast-check`. The plan builds the three new pure modules first (`src/plc/iecIl.ts`, `src/verifier/fmea.ts`, `src/ui/shareUrl.ts`) with their focused tests, then extends the session reducer, renderers, and panels, and finishes by wiring everything in `src/ui/app.ts`.

Testing scope is deliberately narrow. Tests exist only for `iecIl.ts` (round-trip and parser errors), `fmea.ts` (fault matrix accuracy and budget), and `shareUrl.ts` (encode/decode round-trip). There are no jsdom DOM tests and no new tests for the session reducer, renderers, panels, or mimic.

Test runs during iteration use a targeted file and `--maxWorkers=2`, for example `npx vitest --run --maxWorkers=2 tests/plc/iecIl.test.ts`. The full `npm test && npm run build` runs exactly once, in the final task.

## Tasks

- [x] 1. Implement the IL codec (`src/plc/iecIl.ts`)
  - [x] 1.1 Implement `serializeCircuitToIl` and `parseIlToCircuit`
    - Create `src/plc/iecIl.ts` (pure, no DOM, no `Math.random`/`Date.now`/`performance.now`) exporting `IlError`, `IlResult`, `serializeCircuitToIl`, `parseIlToCircuit`.
    - Serializer: fixed-order `INPUTS`/`BITS`/`TIMERS` headers (omitted when empty), one `RUNG <id>` block per rung, outputs as `ST`/`S`/`R`/`TON`, and one `INVARIANT ` line using `renderInvariant`.
    - Network encoding per the design grammar: `LD`/`LDN` in LOAD position, `AND`/`ANDN` in CONTINUE position, every Branch as `AND(...)`, further paths as `OR(...)` (bare `OR`/`ORN <ref>` for a single plain contact path, `OR TRUE` for an empty path), empty series path as `LD TRUE`, zero-path branch as `AND(LD FALSE)`. Timer refs use `formatTagRef` (`Name.STATUS`).
    - Parser: line-by-line tokenizer plus a recursive-descent reader for the `renderInvariant` prefix-call grammar. Collect every syntax error (unknown mnemonic, unbalanced `AND(`/`OR(`/`)` with the line of the unmatched modifier, malformed declaration, `RESERVED_NAME` for `TRUE`/`FALSE`) with 1-based line and offending token. Run `validateProgram`/`validateInvariant` before returning `ok: true`, mapping `ValidationError`s to `IlError`s at the owning `RUNG` line (line 1 for program-wide errors). Never throw and never return a partial circuit.
    - Export from `src/plc/index.ts` only if the existing barrel convention requires it.
    - Run `npx tsc --noEmit` to confirm the module type-checks.
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 3.8, 3.9, 3.10, 3.11, 10.2_

  - [x] 1.2 Write property test for IL round trip
    - Create `tests/plc/iecIl.test.ts`. Use `validProgramArbitrary` and `invariantArbitrary` from `tests/arbitraries.ts` (nested branches, empty paths, zero-path branches), at least 100 runs, tagged `Feature: live-editor-fmea, Property 1: IL round trip`.
    - Assert `parseIlToCircuit(serializeCircuitToIl(p, i))` is `ok: true` with deep-equal program and invariant.
    - Run: `npx vitest --run --maxWorkers=2 tests/plc/iecIl.test.ts`.
    - **Property 1: IL round trip**
    - **Validates: Requirements 3.2, 3.3, 3.4, 3.5**

  - [x] 1.3 Write property test for IL serialization determinism
    - Add to `tests/plc/iecIl.test.ts`, tagged `Feature: live-editor-fmea, Property 2: IL serialization determinism`.
    - Assert two serializations of one Circuit are byte-identical, and that serialize → parse → serialize equals the first serialization.
    - Run: `npx vitest --run --maxWorkers=2 tests/plc/iecIl.test.ts`.
    - **Property 2: IL serialization determinism**
    - **Validates: Requirements 3.6, 3.7**

  - [x] 1.4 Write unit tests for IL parser errors
    - Add to `tests/plc/iecIl.test.ts`: unknown mnemonic (exact line and token in message), unbalanced `AND(`, `OR(`, and stray `)` (line of the unmatched modifier), malformed declaration line, `TRUE`/`FALSE` reserved-name rejection, validator error forwarding (e.g. `DUPLICATE_TAG` at line 1, rung-level error at its `RUNG` line), multiple errors reported together, and `LD Start_PB` vs `AND(LD Start_PB)` parsing to distinct ASTs.
    - Run: `npx vitest --run --maxWorkers=2 tests/plc/iecIl.test.ts`.
    - _Requirements: 3.8, 3.9, 3.10_

- [x] 2. Implement the FMEA sweep engine (`src/verifier/fmea.ts`)
  - [x] 2.1 Implement `buildFaultedProgram` and `runFmeaSweep`
    - Create `src/verifier/fmea.ts` (pure, no DOM, no nondeterminism) exporting `FaultCase`, `FaultMatrixRow`, `buildFaultedProgram`, `runFmeaSweep`.
    - `buildFaultedProgram`: recursively rewrite only `rung.network.path`. A contact on the faulted input that is TRUE at the stuck value (`(kind === 'XIC') === (stuck === 1)`) is removed from its series array. Otherwise it is replaced in place by `{ type: 'branch', branch: { paths: [] } }`. Never mutate the input; copy `inputs`, `bits`, `timers`, rung ids, rung order, and `outputs` unchanged.
    - `runFmeaSweep`: build `2 × inputs.length` cases in declaration order (stuck 0 before 1), call `verifyProgramBFS(faulted, invariant, bounds ?? DEFAULT_BOUNDS)` unchanged, and record verdict, `depthReached`, `exploredStates`, `boundHit`, `truncated`. For `VIOLATION` rows include `counterexample`, `faultedProgram`, and the stuck-at/wiring `wiringGuidance` template. For `SAFE`/`BOUNDED_SAFE` use the fixed "No wiring change required" string.
    - Surface a verifier `ok: false` the same way `applyRunVerify` does, without throwing.
    - Run `npx tsc --noEmit` to confirm the module type-checks.
    - _Requirements: 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.7, 5.8, 5.9, 5.10, 5.11, 10.1, 10.2_

  - [x] 2.2 Write property test for fault case cardinality and order
    - Create `tests/verifier/fmea.test.ts`, tagged `Feature: live-editor-fmea, Property 3: Fault case cardinality and order`, at least 100 runs over `validProgramArbitrary`. Use small `bounds` (for example `maxDepth` 3, `maxStates` 200) so the property stays fast.
    - Assert exactly `2n` rows, every input twice (stuck 0 then 1), in `Program.inputs` order.
    - Run: `npx vitest --run --maxWorkers=2 tests/verifier/fmea.test.ts`.
    - **Property 3: Fault case cardinality and order**
    - **Validates: Requirements 5.1**

  - [x] 2.3 Write property test for the faulted-program rewrite
    - Add to `tests/verifier/fmea.test.ts`, tagged `Feature: live-editor-fmea, Property 4: Faulted program is a safe, local rewrite`. Add one small `FaultCase` arbitrary (an input name from the generated Program's `inputs`, paired with `0 | 1`).
    - Assert `inputs`, `bits`, `timers`, rung ids, rung order, and `outputs` are deep-equal to the original and that the original Program is not mutated. Assert behavior under `stepScanCycle`: each rung's network value in the faulted program equals the original network evaluated with the faulted input forced to the stuck value, for reachable states.
    - Run: `npx vitest --run --maxWorkers=2 tests/verifier/fmea.test.ts`.
    - **Property 4: Faulted program is a safe, local rewrite**
    - **Validates: Requirements 5.2, 5.3**

  - [x] 2.4 Write unit tests for fault matrix accuracy
    - Add to `tests/verifier/fmea.test.ts`: hand-built Program checks that XIC/XIO contacts at stuck-at-0/1 are removed (TRUE) or replaced by a zero-path branch (FALSE) including nested branches and a rung reduced to an empty path. Add a sweep over each Preset's faulty and fixed Circuit and assert the verdict, `depthReached`, `exploredStates`, `boundHit`, `truncated` in each row equal a direct `verifyProgramBFS` call on `buildFaultedProgram`'s result. Also cover: counterexample and `faultedProgram` present iff `VIOLATION`, exact `wiringGuidance` text for both stuck values and for SAFE/BOUNDED_SAFE rows, and two sweeps of the same inputs being equal ignoring elapsed time.
    - Run: `npx vitest --run --maxWorkers=2 tests/verifier/fmea.test.ts`.
    - _Requirements: 5.2, 5.3, 5.5, 5.6, 5.7, 5.8, 5.9_

  - [x] 2.5 Write budget test for the FMEA sweep
    - Create `tests/verifier/fmea.perf.test.ts` and add it to `PERF_TESTS` in `vitest.config.ts` so the wall-clock assertion runs in the isolated `perf` project like the existing timed suites.
    - For every Preset Circuit, run the sweep with `DEFAULT_BOUNDS` and assert each row's `exploredStates <= maxStates`, `depthReached <= maxDepth`, and that each per-case `verifyProgramBFS` call completes in under 500 ms. Do not change existing entries or assertions.
    - Run: `npx vitest --run --maxWorkers=2 tests/verifier/fmea.perf.test.ts`.
    - _Requirements: 5.4, 5.10, 10.3_

- [x] 3. Implement the share codec (`src/ui/shareUrl.ts`)
  - [x] 3.1 Implement `encodeShareHash` and `decodeShareHash`
    - Create `src/ui/shareUrl.ts` (pure: no DOM, no `location`, no clipboard, no network). Hand-roll unpadded base64url over UTF-8 bytes (reuse `src/plc/utf8.ts` if it exposes an encode/decode pair, otherwise implement locally in the same style).
    - `encodeShareHash` returns `#rung=` + base64url of `serializeCircuitToIl(program, invariant)`. `decodeShareHash` accepts a hash string, extracts `rung`, decodes it, and calls `parseIlToCircuit`. Invalid base64url, invalid UTF-8, a missing `rung` key, and IL parse failures all return `ok: false` with `{ line, message }` errors. Never throw.
    - Run `npx tsc --noEmit` to confirm the module type-checks.
    - _Requirements: 9.1, 9.2, 9.9_

  - [x] 3.2 Write property test for share link round trip
    - Create `tests/ui/shareUrl.test.ts` (pure, no DOM), tagged `Feature: live-editor-fmea, Property 5: Share link round trip`, at least 100 runs over `validProgramArbitrary` and `invariantArbitrary`.
    - Assert `decodeShareHash(encodeShareHash(p, i))` is `ok: true` with deep-equal program and invariant, and that the hash matches `^#rung=[A-Za-z0-9_-]*$` (unpadded, URL-safe).
    - Run: `npx vitest --run --maxWorkers=2 tests/ui/shareUrl.test.ts`.
    - **Property 5: Share link round trip**
    - **Validates: Requirements 9.1, 9.2, 9.3**

  - [x] 3.3 Write unit tests for share decode failures
    - Add to `tests/ui/shareUrl.test.ts`: non-base64url characters, a truncated payload, a hash without `rung=`, a non-ASCII circuit (multi-byte UTF-8 rung id rejected or round-tripped consistently with the validator), valid base64url whose IL fails to parse (first error carries its line number), and two decodes of the same hash returning equal results.
    - Run: `npx vitest --run --maxWorkers=2 tests/ui/shareUrl.test.ts`.
    - _Requirements: 9.7, 9.8_

- [x] 4. Checkpoint - pure modules complete
  - Run `npx tsc --noEmit` and `npx vitest --run --maxWorkers=2 tests/plc/iecIl.test.ts tests/verifier/fmea.test.ts tests/ui/shareUrl.test.ts`. Confirm `tests/purity.test.ts` still passes for the two new `src/plc`/`src/verifier` files.
  - Ensure all tests pass, ask the user if questions arise.

- [x] 5. Extend the session reducer (`src/ui/session.ts`)
  - [x] 5.1 Add active-circuit state, selectors, and editor transitions
    - Add `BypassEntry`, `activeCircuit?`, and `bypassOverlay` (a `ReadonlyMap` keyed by rung id) to `SessionState`, with an empty overlay in the initial state.
    - Add `activeProgram`, `activeInvariant`, and `presetBadgeText` selectors. Switch the existing direct reads of `preset.faulty`/`preset.fixed`/`preset.invariant` in `session.ts` (and in `app.ts`, `bezel.ts`, `plantPanel.ts` only as far as needed to compile) to the selectors.
    - Add `CYCLE_CONTACT` (XIC → XIO → BYPASS → XIC; on BYPASS remove the contact and record the canonical ordinal via the fixed-point rule), `RESTORE_BYPASS` (reinsert XIC at the displayed ordinal derived from the canonical one), `MOVE_RUNG` (swap adjacent rungs; no-op at the ends; overlay untouched), and `RESET_EDITS`. `SELECT_PRESET` discards `activeCircuit` and the overlay. After each edit, run `verifyProgramBFS` exactly as `RUN_VERIFY` does and store the receipt and trace the same way.
    - Run `npx tsc --noEmit` and the existing session tests: `npx vitest --run --maxWorkers=2 tests/ui/session.test.ts tests/ui/sessionSelectors.test.ts`. Do not edit existing assertions.
    - _Requirements: 1.1, 1.2, 1.3, 1.5, 1.6, 1.7, 1.9, 1.10, 2.2, 2.3, 2.6, 2.7, 10.1, 10.5_

  - [x] 5.2 Add IL, share, and FMEA session commands
    - Add `APPLY_IL` (parse with `parseIlToCircuit`; on success replace `activeCircuit`, clear the overlay, re-verify; on failure leave state unchanged), `LOAD_CIRCUIT` (with `markModified`; unmodified when the Circuit digest equals a Preset's), `SHARE_LINK_ERROR` (reuse `lastVerifyError`), and `LOAD_FMEA_TRACE` (new `'FMEA'` `TimelineSource`, handled by `selectBlameReadout` exactly like `'FUZZ'`, carrying the input/stuck label).
    - Run `npx tsc --noEmit` and the existing session tests: `npx vitest --run --maxWorkers=2 tests/ui/session.test.ts tests/ui/sessionSelectors.test.ts`.
    - _Requirements: 1.6, 1.7, 4.5, 4.6, 6.4, 9.6, 9.7, 9.8, 10.3, 10.4_

- [x] 6. Extend ladder layout, ladder renderer, and CRT renderer
  - [x] 6.1 Add ghost wires, click hit-testing, and rung highlight
    - In `src/ui/ladderLayout.ts`, accept an optional `bypassOverlay` and splice a `kind: 'ghost'` `SymbolBox` at each entry's displayed ordinal (same metrics as a contact box, carrying `ref`).
    - In `src/ui/ladderRenderer.ts`, draw ghost boxes as a dashed outline with the tag label and no mnemonic glyph, add an optional `highlightedRungIndex` outline (distinct from `blame`), extend `hitTestSymbolBox` to match ghost boxes, and add `wireLadderClick` (sibling of `wireLadderHover`) reporting `{ kind: 'contact' | 'ghost'; rungId; contactIndex }`.
    - Keep the zero-DOM-import boundaries of `ladderLayout.ts`. Run `npx tsc --noEmit` and the existing suites: `npx vitest --run --maxWorkers=2 tests/ui/ladderLayout.test.ts tests/ui/ladderRenderer.test.ts`.
    - _Requirements: 1.4, 1.5, 8.1_

  - [x] 6.2 Add CRT channel highlight
    - In `src/crt/renderer.ts`, add optional `highlightedChannelTag?: string` to `CrtView`. When it matches a channel's `tag`, outline and glow that row's label and waveform distinctly. Leave rendering unchanged when it is absent.
    - Run `npx tsc --noEmit` and `npx vitest --run --maxWorkers=2 tests/crt/renderer.test.ts`.
    - _Requirements: 8.2, 8.3, 8.4_

- [x] 7. Implement the plant mimic
  - [x] 7.1 Create `src/ui/plantMimic.ts`
    - Pure SVG string builder exporting `MimicView`, `MIMIC_REQUIRED_TAGS`, `mimicSupported`, and `renderMimicSvg`. Phosphor-green strokes; conveyor (rollers, hinged guard gate), thermal vessel (vessel, purge valve, preheat level, heater coils), and motor (shaft, mushroom E-Stop, timer dial) diagrams driven by the `PlcState` at the selected cycle. When `violating` is true, draw the violating elements red; otherwise draw everything green. Use the tag names already in `PLANT_MAPPINGS`. Identical view yields identical string, with no DOM and no randomness.
    - Run `npx tsc --noEmit`.
    - _Requirements: 7.1, 7.2, 7.3, 7.4, 7.5, 7.6, 7.7, 7.8, 7.9_

  - [x] 7.2 Wire the mimic into `src/ui/plantPanel.ts`
    - Call `mimicSupported` once per render. When supported, render a `<div class="rs-plant__mimic">` whose `innerHTML` is the `renderMimicSvg` string for the scrubbed cycle (with `violating` set from the violating cycle). When unsupported, show the existing `<ul class="rs-plant__list">`.
    - Add the minimal `src/style.css` rules for `.rs-plant__mimic`, keeping `tests/ui/styleGuard.test.ts` rules satisfied.
    - Run `npx tsc --noEmit` and `npx vitest --run --maxWorkers=2 tests/ui/plantPanel.test.ts tests/ui/styleGuard.test.ts`.
    - _Requirements: 7.1, 7.5, 7.6, 7.7, 7.8_

- [x] 8. Extend the diagnostic strip (`src/ui/diagnosticStrip.ts`)
  - Add the "Sensor Fault Sweep (FMEA)" panel: a button that calls `runFmeaSweep` on the active Program and Invariant and renders one row per `FaultMatrixRow` (input, stuck, verdict, depth) with `wiringGuidance` under `VIOLATION` rows. `VIOLATION` rows are clickable and call a new `onLoadFmeaTrace` callback. `SAFE`/`BOUNDED_SAFE` rows are not clickable. Add a `stale` class when the active Circuit identity changes after a sweep, without re-running it.
  - Add `data-rung-index` and `data-tag` to Blame_Readout lines, a click handler calling a new `onBlameRungClick(rungIndex, tag)` prop only when `readout.kind === 'BLAME'` and `rungIndex >= 0`, and a `--selected` class from a new `clickedRungIndex` prop on `DiagnosticStripView`.
  - Add the minimal `src/style.css` rules for the panel and selected line, keeping `tests/ui/styleGuard.test.ts` rules satisfied.
  - Run `npx tsc --noEmit` and the existing suite: `npx vitest --run --maxWorkers=2 tests/ui/diagnosticStrip.test.ts tests/ui/styleGuard.test.ts`.
  - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 8.1, 8.3, 8.4_

- [x] 9. Wire everything in `src/ui/app.ts`
  - [x] 9.1 Live editor, reorder, Reset, and badge
    - Switch every Circuit read to `activeProgram`/`activeInvariant`. Pass `bypassOverlay` to `computeLadderLayout`, call `wireLadderClick` and dispatch `CYCLE_CONTACT` or `RESTORE_BYPASS`. Render ▲/▼ `<button>`s per rung in the label gutter (dispatch `MOVE_RUNG`; disable ▲ on the first rung and ▼ on the last). Show the Reset button exactly while `session.activeCircuit !== undefined` (dispatch `RESET_EDITS`). Drive the Preset_Badge in `src/ui/bezel.ts` from `presetBadgeText`.
    - Add the minimal `src/style.css` rules, keeping `tests/ui/styleGuard.test.ts` rules satisfied.
    - Run `npx tsc --noEmit` and the existing suites: `npx vitest --run --maxWorkers=2 tests/ui/app.test.ts tests/ui/bezel.test.ts tests/ui/styleGuard.test.ts`.
    - _Requirements: 1.1, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 1.10, 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7_

  - [x] 9.2 IL drawer and share link
    - Add the collapsed-by-default IL Drawer `<section>` with an editable `<textarea>` seeded from `serializeCircuitToIl(activeProgram, activeInvariant)` and refreshed whenever `activeCircuit`, Preset, or variant changes. The Apply button runs `parseIlToCircuit` and dispatches `APPLY_IL` on success, or lists every `IlError` (line and message) inline on failure without touching the session.
    - Add the "Copy Proof Link" button: build `encodeShareHash`, write it with `history.replaceState` and `navigator.clipboard.writeText`, and fall back to a selectable `<input readonly>` when the clipboard is absent or rejects. On startup, when `location.hash` starts with `#rung=`, call `decodeShareHash`. On success dispatch `LOAD_CIRCUIT` (`markModified` false only when `circuitDigest` matches a Preset) before the first verify. On failure keep the default Preset and dispatch `SHARE_LINK_ERROR` with `` `${first.message} (line ${first.line})` ``.
    - Add the minimal `src/style.css` rules, keeping `tests/ui/styleGuard.test.ts` rules satisfied.
    - Run `npx tsc --noEmit` and the existing suites: `npx vitest --run --maxWorkers=2 tests/ui/app.test.ts tests/ui/main.test.ts tests/ui/styleGuard.test.ts`.
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 9.4, 9.5, 9.6, 9.7, 9.8_

  - [x] 9.3 FMEA trace loading, blame cross-highlight, and mimic data flow
    - Pass `onLoadFmeaTrace` to the diagnostic strip, dispatching `LOAD_FMEA_TRACE` and showing the "input name and stuck value" label in the existing scrubber readout text. Keep the current scrubber and CRT untouched for non-violation rows.
    - Add a local `clickedRungIndex` toggled by `onBlameRungClick`. Derive `highlightedRungIndex` for the ladder and `highlightedChannelTag` (the output tag written by that rung) for the CRT. Clicking the same rung again clears both, and clicking another rung moves both. Clear both whenever `session.activeTimeline` changes identity or the Circuit/Preset changes.
    - Feed the scrubbed cycle's `PlcState` and the violating-cycle flag into `plantPanel` so the mimic redraws on every scrub.
    - Run `npx tsc --noEmit` and the existing suites: `npx vitest --run --maxWorkers=2 tests/ui/app.test.ts tests/ui/plantPanel.test.ts tests/ui/timeline.test.ts`.
    - _Requirements: 6.4, 6.5, 7.5, 7.6, 7.7, 8.1, 8.2, 8.3, 8.4, 8.5_

- [x] 10. Final checkpoint - full test suite and build
  - Run `npm test && npm run build` once. Fix any failure without editing existing test assertions.
  - Ensure all tests pass, ask the user if questions arise.
  - _Requirements: 10.1, 10.2, 10.3, 10.5, 10.6, 10.7_

## Notes

- Test sub-tasks in this plan are required, not optional. They cover only `iecIl.ts`, `fmea.ts`, and `shareUrl.ts`; no jsdom DOM test files are added.
- Targeted vitest runs during iteration use `--maxWorkers=2`. `npm test && npm run build` runs once, in task 10.
- Existing tests that touch modified UI files are re-run in targeted form in tasks 5 to 9 to catch regressions early; their assertions must not be edited.
- Each property test references its design property number and the requirements clauses it validates.
- `src/plc/iecIl.ts` and `src/verifier/fmea.ts` are covered by the existing purity guards (`tests/purity.test.ts`).

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "2.1"] },
    { "id": 1, "tasks": ["1.2", "2.2", "2.5", "3.1"] },
    { "id": 2, "tasks": ["1.3", "2.3", "3.2"] },
    { "id": 3, "tasks": ["1.4", "2.4", "3.3"] },
    { "id": 4, "tasks": ["4"] },
    { "id": 5, "tasks": ["5.1", "6.2", "7.1", "8"] },
    { "id": 6, "tasks": ["5.2", "6.1", "7.2"] },
    { "id": 7, "tasks": ["9.1"] },
    { "id": 8, "tasks": ["9.2"] },
    { "id": 9, "tasks": ["9.3"] },
    { "id": 10, "tasks": ["10"] }
  ]
}
```
