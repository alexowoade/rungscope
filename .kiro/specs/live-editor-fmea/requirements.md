# Requirements Document

## Introduction

This feature adds five deterministic upgrades to the RungScope instrument, built on top of the existing `src/plc`, `src/verifier`, and `src/ui` modules:

1. A live ladder editor: click a contact to cycle its polarity, reorder rungs, and re-verify immediately.
2. IEC 61131-3 Instruction List (IL) import and export with a lossless round-trip, plus an "IL Code" drawer.
3. A Sensor Fault Sweep (FMEA) that applies stuck-at-0 and stuck-at-1 faults to every external input and reports a fault matrix.
4. An inline SVG Plant Mimic synchronized to the scrubber, plus cross-highlighting from the Causal Blame readout to the ladder and CRT.
5. A shareable proof link carrying the active circuit in the URL hash.

All new logic in `src/plc` and `src/verifier` stays pure and deterministic. The existing `verifyProgramBFS` function, the `Verification_Receipt` field names (`exploredStates`, `depthReached`, `maxDepth`, `boundHit`, `truncated`), and all existing tests remain unchanged.

## Glossary

- **RungScope_App**: The browser application assembled from `src/ui`, `src/crt`, `src/plc`, `src/verifier`, and `src/presets`.
- **Program**: The existing ladder AST in `src/plc/types.ts` (`inputs`, `bits`, `timers`, `rungs`). It has no invariant field and no constant-contact kind.
- **Invariant**: The existing safety invariant AST in `src/verifier/invariant.ts`.
- **Circuit**: A Program together with its Invariant.
- **Preset**: One of the three built-in Circuits in `src/presets`, in faulty or fixed form.
- **Verifier**: The existing `verifyProgramBFS` function in `src/verifier/bfs.ts`, with `DEFAULT_BOUNDS` of `maxDepth` 15 and `maxStates` 10000.
- **Verdict**: One of `SAFE`, `VIOLATION`, or `BOUNDED_SAFE`.
- **Verification_Receipt**: The existing receipt containing the SHA-256 circuit digest, `exploredStates`, `depthReached`, `maxDepth`, `boundHit`, `truncated`, and elapsed time.
- **Ladder_Editor**: The UI component that lets the user mutate the displayed Circuit by clicking contacts and reordering rungs.
- **Edit_Session**: The mutable UI-side state holding the working Circuit, the source Preset, and the Bypass_Overlay.
- **Bypass**: A contact state meaning the contact is always TRUE. In the Program, a bypassed contact is removed from its series path.
- **Bypass_Overlay**: UI-only state, keyed by rung id, that remembers the position of each bypassed contact so the Ladder_Editor can draw it as a dashed ghost wire and cycle it back to XIC.
- **Preset_Badge**: The UI element showing the name of the active Preset or the label MODIFIED.
- **IL_Codec**: The module `src/plc/iecIl.ts` that serializes a Circuit to IL text and parses IL text to a Circuit. It is the only IL parser and serializer in the system.
- **IL_Text**: IEC 61131-3 Instruction List text using the instructions LD, LDN, AND, ANDN, OR, ORN, ST, S, R, TON, the parenthesized modifiers `AND(`, `OR(`, and `)`, and an INVARIANT_Header.
- **INVARIANT_Header**: The IL_Text line beginning with `INVARIANT` that carries the rendered Invariant.
- **IL_Drawer**: The collapsible "IL Code" UI panel for viewing, editing, applying, and pasting IL_Text.
- **FMEA_Engine**: The module `src/verifier/fmea.ts` that performs the Sensor Fault Sweep.
- **Fault_Case**: One pairing of an external input name with a stuck value of 0 or 1.
- **Faulted_Program**: A Program derived from the original Program by replacing every contact that references the faulted input with a constant TRUE or constant FALSE.
- **Constant_TRUE**: An empty series path, which the evaluators in `src/plc/scan.ts` and `src/plc/kernel.ts` both evaluate as TRUE.
- **Constant_FALSE**: A branch with zero paths, which the evaluators in `src/plc/scan.ts` and `src/plc/kernel.ts` both evaluate as FALSE.
- **Fault_Matrix**: The structured FMEA_Engine result: one row per Fault_Case with input name, stuck value, Verdict, depth, optional counterexample, and Wiring_Guidance.
- **Wiring_Guidance**: A deterministic text recommendation of fail-safe sensor wiring for a Fault_Case whose Verdict is VIOLATION.
- **FMEA_Panel**: The "Sensor Fault Sweep (FMEA)" button and compact results table in the diagnostic area.
- **Scrubber**: The existing CRT cycle scrubber that selects scan cycle T=k of a counterexample.
- **CRT**: The HTML5 Canvas oscilloscope renderer in `src/crt`.
- **Plant_Status_Panel**: The existing UI panel showing plant state mapped from the PLC state.
- **Plant_Mimic**: The module `src/ui/plantMimic.ts` that renders an inline phosphor-styled SVG inside the Plant_Status_Panel.
- **Blame_Readout**: The existing Causal Blame readout produced from `analyzeBlame` in `src/verifier/blame.ts`.
- **Share_Codec**: The module `src/ui/shareUrl.ts` that encodes and decodes the share URL hash.
- **Share_Link**: A URL whose hash is `#rung=<base64url of IL_Text>`.

## Requirements

### Requirement 1: Click-to-mutate contacts with live re-verification

**User Story:** As a controls engineer, I want to click a contact to change its polarity and see the verdict update immediately, so that I can test what-if edits without leaving the instrument.

#### Acceptance Criteria

1. WHEN the user clicks a contact on the displayed ladder, THE Ladder_Editor SHALL cycle that contact through the order XIC, XIO, BYPASS, then back to XIC.
2. WHEN a contact changes to XIO or XIC, THE Ladder_Editor SHALL update the Program with the new `kind` and an unchanged `ref`.
3. WHEN a contact changes to BYPASS, THE Ladder_Editor SHALL remove the contact from its series path in the Program and record the contact position in the Bypass_Overlay under the rung id.
4. WHILE a contact is bypassed, THE Ladder_Editor SHALL draw the contact as a dashed ghost wire at its recorded position.
5. WHEN a bypassed contact is clicked, THE Ladder_Editor SHALL reinsert the contact as XIC at its recorded position.
6. WHEN any contact edit completes, THE RungScope_App SHALL run the Verifier on the edited Program and Invariant and update the Verdict, Verification_Receipt, counterexample, and CRT in place.
7. WHEN a contact edit completes, THE Preset_Badge SHALL display MODIFIED.
8. WHILE the Preset_Badge displays MODIFIED, THE RungScope_App SHALL display a Reset button.
9. WHEN the user clicks the Reset button, THE RungScope_App SHALL restore the source Preset Program, clear the Bypass_Overlay, restore the Preset_Badge to the Preset name, and re-run the Verifier.
10. WHEN the user selects a different Preset, THE RungScope_App SHALL discard the Edit_Session edits and Bypass_Overlay.

### Requirement 2: Rung reorder

**User Story:** As a controls engineer, I want to move rungs up and down, so that I can see how scan priority changes the verdict.

#### Acceptance Criteria

1. THE Ladder_Editor SHALL display one compact ▲ button and one compact ▼ button for each rung.
2. WHEN the user clicks the ▲ button of a rung that is not the first rung, THE Ladder_Editor SHALL swap that rung with the rung immediately above it in `Program.rungs`.
3. WHEN the user clicks the ▼ button of a rung that is not the last rung, THE Ladder_Editor SHALL swap that rung with the rung immediately below it in `Program.rungs`.
4. WHILE a rung is the first rung, THE Ladder_Editor SHALL disable the ▲ button of that rung.
5. WHILE a rung is the last rung, THE Ladder_Editor SHALL disable the ▼ button of that rung.
6. WHEN a rung moves, THE Ladder_Editor SHALL keep every rung `id` and every Bypass_Overlay entry attached to the same rung.
7. WHEN a rung reorder completes, THE RungScope_App SHALL run the Verifier on the reordered Program, update the Preset_Badge to MODIFIED, and display the Reset button.

### Requirement 3: IL serialization and parsing

**User Story:** As a controls engineer, I want to export and import circuits as IEC 61131-3 Instruction List, so that I can exchange ladder logic with other tools as text.

#### Acceptance Criteria

1. THE IL_Codec SHALL serialize any valid Circuit to IL_Text using the instructions LD, LDN, AND, ANDN, OR, ORN, ST, S, R, and TON, the modifiers `AND(`, `OR(`, and `)`, and one INVARIANT_Header.
2. THE IL_Codec SHALL serialize every Program, including Programs containing branches nested to any depth, without returning an error.
3. THE IL_Codec SHALL encode declarations of inputs, bits, timers with presets, and rung ids in IL_Text so that parsing needs no information outside the IL_Text.
4. THE IL_Codec SHALL encode the Invariant in the INVARIANT_Header using the syntax produced by `renderInvariant`.
5. WHEN IL_Text produced by the IL_Codec serializer is parsed, THE IL_Codec SHALL return a Circuit deep-equal to the serialized Circuit, including declaration order, rung order, rung ids, contact kinds, nested branch structure, empty series paths, and branches with zero paths.
6. WHEN IL_Text is parsed and then serialized, THE IL_Codec SHALL return IL_Text identical to the IL_Text produced by serializing the parsed Circuit directly.
7. WHEN the same Circuit is serialized twice, THE IL_Codec SHALL return byte-identical IL_Text.
8. IF IL_Text contains a syntax error, THEN THE IL_Codec SHALL return a failure result listing each error with its 1-based line number and a message naming the offending token.
9. IF IL_Text has an unbalanced `AND(`, `OR(`, or `)`, THEN THE IL_Codec SHALL return a failure result with the line number of the unmatched modifier.
10. IF parsed IL_Text produces a Circuit that fails `validateProgram` or `validateInvariant`, THEN THE IL_Codec SHALL return a failure result carrying the validation errors.
11. THE IL_Codec SHALL contain no DOM, Node-only, `Math.random`, `Date.now`, or `performance.now` references.

### Requirement 4: IL Code drawer

**User Story:** As a controls engineer, I want a drawer where I can read, edit, and paste IL, so that I can author circuits as text and apply them to the instrument.

#### Acceptance Criteria

1. THE IL_Drawer SHALL be collapsed by default and SHALL expand and collapse when the user activates its header control.
2. WHILE the IL_Drawer is expanded, THE IL_Drawer SHALL display the IL_Text of the active Circuit in an editable text area.
3. WHEN the active Circuit changes through a Ladder_Editor edit, Reset, or Preset selection, THE IL_Drawer SHALL refresh its text area with the IL_Text of the new Circuit.
4. WHEN the user activates the Apply control, THE IL_Drawer SHALL parse the text area content with the IL_Codec.
5. WHEN the IL_Codec parse succeeds, THE RungScope_App SHALL replace the active Circuit with the parsed Circuit, clear the Bypass_Overlay, set the Preset_Badge to MODIFIED, and run the Verifier.
6. IF the IL_Codec parse fails, THEN THE IL_Drawer SHALL display every error with its line number and SHALL keep the previous active Circuit unchanged.

### Requirement 5: FMEA sensor fault sweep engine

**User Story:** As a safety engineer, I want every external input tested for stuck-at-0 and stuck-at-1 faults, so that I can see which sensor failures defeat the safety invariant.

#### Acceptance Criteria

1. WHEN the FMEA_Engine receives a Circuit, THE FMEA_Engine SHALL create exactly two Fault_Cases, stuck-at-0 and stuck-at-1, for each name in `Program.inputs`, ordered by input declaration order and then stuck value 0 before 1.
2. WHEN the FMEA_Engine builds a Faulted_Program for a Fault_Case, THE FMEA_Engine SHALL replace each contact that references the faulted input with Constant_TRUE when the contact is TRUE at the stuck value, and with Constant_FALSE otherwise.
3. THE FMEA_Engine SHALL leave rung ids, rung order, outputs, bits, timers, and the Invariant of the Circuit unchanged in every Faulted_Program.
4. THE FMEA_Engine SHALL evaluate each Faulted_Program by calling the Verifier unchanged, with `DEFAULT_BOUNDS` unless the caller supplies bounds.
5. WHEN the Verifier returns for a Fault_Case, THE FMEA_Engine SHALL record the Verdict, `depthReached`, `exploredStates`, `boundHit`, and `truncated` in the Fault_Matrix row for that Fault_Case.
6. WHEN the Verdict of a Fault_Case is VIOLATION, THE FMEA_Engine SHALL include the counterexample and the Faulted_Program in the Fault_Matrix row.
7. WHEN the Verdict of a Fault_Case is VIOLATION, THE FMEA_Engine SHALL include Wiring_Guidance in the row that names the input, the stuck value, and a fail-safe wiring recommendation.
8. WHEN the Verdict of a Fault_Case is SAFE or BOUNDED_SAFE, THE FMEA_Engine SHALL set the Wiring_Guidance of the row to a fixed text stating that no change is required for that Verdict.
9. THE FMEA_Engine SHALL return identical Fault_Matrix content, excluding elapsed time, for identical Circuit and bounds inputs.
10. THE FMEA_Engine SHALL run each Fault_Case within the `maxStates` and `maxDepth` bounds so that each Verifier call completes within 500 ms.
11. THE FMEA_Engine SHALL contain no DOM, Node-only, `Math.random`, `Date.now`, or `performance.now` references.

### Requirement 6: FMEA UI and counterexample loading

**User Story:** As a safety engineer, I want a one-click sweep and a results table, so that I can inspect the failing fault and replay it on the oscilloscope.

#### Acceptance Criteria

1. THE FMEA_Panel SHALL display a button labeled "Sensor Fault Sweep (FMEA)" in the diagnostic area.
2. WHEN the user activates the button, THE FMEA_Panel SHALL run the FMEA_Engine on the active Circuit and display one table row per Fault_Case with the columns input, stuck value, Verdict, and depth.
3. WHEN the FMEA_Panel displays a row whose Verdict is VIOLATION, THE FMEA_Panel SHALL display the Wiring_Guidance of that row.
4. WHEN the user clicks a row whose Verdict is VIOLATION, THE RungScope_App SHALL load the counterexample of that row onto the Scrubber and the CRT and SHALL label the view with the input name and stuck value.
5. WHEN the user clicks a row whose Verdict is SAFE or BOUNDED_SAFE, THE FMEA_Panel SHALL keep the current Scrubber and CRT content unchanged.
6. WHEN the active Circuit changes after a sweep, THE FMEA_Panel SHALL mark the displayed results as stale.

### Requirement 7: Plant mimic synchronized to the scrubber

**User Story:** As an operator-minded reviewer, I want a small animated plant diagram that follows the scrubber, so that I can see the physical consequence of a violation.

#### Acceptance Criteria

1. THE Plant_Mimic SHALL render inline SVG with phosphor-green strokes inside the Plant_Status_Panel for each of the three Presets.
2. WHERE the active Preset is the conveyor Preset, THE Plant_Mimic SHALL draw conveyor rollers and a hinged guard gate.
3. WHERE the active Preset is the thermal vessel Preset, THE Plant_Mimic SHALL draw a vessel, a purge valve, a preheat level indicator, and heater coils.
4. WHERE the active Preset is the motor Preset, THE Plant_Mimic SHALL draw a motor shaft, a mushroom E-Stop, and a timer dial.
5. WHEN the Scrubber selects scan cycle T=k, THE Plant_Mimic SHALL redraw every element from the PLC state at cycle k.
6. WHEN the Scrubber selects the cycle at which the Invariant is violated, THE Plant_Mimic SHALL flash the violating elements red.
7. WHEN the Scrubber selects a cycle other than the violating cycle, THE Plant_Mimic SHALL draw all elements in phosphor green without the red flash.
8. IF the active Circuit matches no Preset tag set, THEN THE Plant_Status_Panel SHALL hide the Plant_Mimic and show the existing tag-based status view.
9. THE Plant_Mimic SHALL produce identical SVG markup for identical PLC state and cycle inputs.

### Requirement 8: Blame cross-highlighting

**User Story:** As a diagnostician, I want to click the blamed rung and see it on the ladder and the CRT, so that I can connect the cause to the waveform.

#### Acceptance Criteria

1. WHEN the user clicks a blamed rung in the Blame_Readout, THE RungScope_App SHALL highlight that rung on the ladder.
2. WHEN the user clicks a blamed rung in the Blame_Readout, THE RungScope_App SHALL highlight the CRT channel of the output tag written by that rung.
3. WHEN the user clicks a different blamed rung, THE RungScope_App SHALL move both highlights to the newly clicked rung and channel.
4. WHEN the user clicks the highlighted blamed rung again, THE RungScope_App SHALL remove both highlights.
5. WHEN the active Circuit, counterexample, or Preset changes, THE RungScope_App SHALL remove both highlights.

### Requirement 9: Shareable proof link

**User Story:** As a reviewer, I want to copy a link that reproduces my circuit and its verdict, so that I can send the proof to a colleague.

#### Acceptance Criteria

1. THE Share_Codec SHALL encode a Circuit as the string `#rung=` followed by the unpadded base64url encoding of the UTF-8 bytes of the IL_Text produced by the IL_Codec, including the INVARIANT_Header.
2. THE Share_Codec SHALL decode a Share_Link hash by base64url-decoding the `rung` value and passing the resulting IL_Text to the IL_Codec parser.
3. WHEN a Circuit is encoded and the result is decoded, THE Share_Codec SHALL return a Circuit deep-equal to the encoded Circuit.
4. WHEN the user activates the "Copy Proof Link" button, THE RungScope_App SHALL build a Share_Link from the active Circuit, including live ladder edits and applied IL_Text, and copy the full URL to the clipboard.
5. IF the clipboard write is unavailable or rejected, THEN THE RungScope_App SHALL display the full URL in a selectable text field.
6. WHEN the page loads with a hash containing a valid `rung` value, THE RungScope_App SHALL replace the default Circuit with the decoded Circuit, set the Preset_Badge to MODIFIED unless the decoded Circuit equals a Preset Circuit, and run the Verifier.
7. IF the page loads with a `rung` value that is not valid base64url or whose IL_Text fails to parse, THEN THE RungScope_App SHALL load the default Preset and display an error message including the first IL_Codec error and its line number.
8. WHEN the same Share_Link is loaded twice, THE RungScope_App SHALL produce the same Verdict and the same Verification_Receipt digest, `exploredStates`, `depthReached`, `maxDepth`, `boundHit`, and `truncated` values.
9. THE Share_Codec SHALL contain no network calls, so that the entire proof round-trip executes client-side.

### Requirement 10: Compatibility, determinism, and budget

**User Story:** As a maintainer, I want the upgrades to preserve existing guarantees, so that current receipts, tests, and performance budgets still hold.

#### Acceptance Criteria

1. THE RungScope_App SHALL keep the Verifier signature, the BFS behavior, and the Verification_Receipt field names `exploredStates`, `depthReached`, `maxDepth`, `boundHit`, and `truncated` unchanged.
2. THE RungScope_App SHALL keep every file under `src/plc` and `src/verifier`, including `iecIl.ts` and `fmea.ts`, free of DOM imports.
3. WHEN a Ladder_Editor edit, reorder, Reset, IL apply, or Share_Link load triggers verification, THE Verifier SHALL complete within 500 ms for up to 10000 states.
4. IF a Verifier run reaches `maxStates` or `maxDepth`, THEN THE RungScope_App SHALL report `truncated` and `boundHit` in the Verification_Receipt as the Verifier returned them.
5. THE RungScope_App SHALL produce identical state graphs, counterexamples, and SHA-256 digests for identical Circuit, initial state, and seed inputs.
6. THE RungScope_App SHALL run all five upgrades client-side with no backend call and no runtime LLM call.
7. THE existing test suite SHALL pass without modification of existing assertions.
